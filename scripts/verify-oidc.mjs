// Exercise the OIDC surface a stock relying party (Cloudflare Access) uses, over real HTTP:
// authorize -> token -> verify the id_token against /auth/jwks, plus the per-client access requirement.
// Repositories and Redis are in-memory fixtures; no credentials, database or network are used.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify as verifySignature } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import request from 'supertest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-oidc-'));
const SECRET = 'local-oidc-test-secret';
const CALLBACK = 'https://team.cloudflareaccess.com/cdn-cgi/access/callback';
let app;
try {
  execFileSync(process.execPath, [
    require.resolve('typescript/lib/tsc.js'),
    '-p', 'apps/api/tsconfig.build.json',
    '--outDir', output,
    '--incremental', 'false',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);

  process.env.API_WEB_URL = 'https://platform.example';
  delete process.env.API_OIDC_ISSUER;
  const { AuthController } = await compiled('auth/auth.controller.js');
  const { OidcDiscoveryController } = await compiled('auth/oidc-discovery.controller.js');
  const { IdTokenKeyService } = await compiled('auth/id-token-key.service.js');
  const { LegalConsentsService } = await compiled('legal/legal-consents.service.js');
  const { AuthService } = await compiled('auth/auth.service.js');
  const { OauthClient } = await compiled('auth/entities/oauth-client.entity.js');
  const { OauthGrant } = await compiled('auth/entities/oauth-grant.entity.js');
  const { OauthClientAdmin } = await compiled('auth/entities/oauth-client-admin.entity.js');
  const { OauthClientAccess } = await compiled('auth/entities/oauth-client-access.entity.js');
  const { RefreshToken } = await compiled('auth/entities/refresh-token.entity.js');
  const { UserSocialAccount } = await compiled('auth/entities/user-social-account.entity.js');
  const { User } = await compiled('users/entities/user.entity.js');

  // ── Fixtures ───────────────────────────────────────────────────────────
  // Like TypeORM: a condition whose value is undefined or null is dropped, not matched.
  const matches = (row, where) => Object.entries(where).every(([key, value]) => value == null || row[key] === value);
  const users = [
    { id: 'marketing-admin', name: '관리자', email: 'admin@example.test', status: 'ACTIVE' },
    { id: 'outsider', name: '외부인', email: 'outsider@example.test', status: 'ACTIVE' },
  ];
  const clients = [
    { clientId: 'paran-marketing', clientSecret: 'marketing-secret', redirectUris: ['https://mkt.example/api/auth/callback'], requiredAccessOf: null },
    { clientId: 'paperclip', clientSecret: 'paperclip-secret', redirectUris: [CALLBACK], requiredAccessOf: 'paran-marketing' },
  ];
  let admins;
  let access = [];
  const refreshTokens = [];
  const kv = new Map();
  const redis = {
    set: async (key, value) => { kv.set(key, value); },
    get: async (key) => kv.get(key) ?? null,
    del: async (key) => { kv.delete(key); },
  };
  const userRepo = { findOneBy: async (where) => users.find(u => matches(u, where)) ?? null };
  const clientRepo = { findOneBy: async (where) => clients.find(c => matches(c, where)) ?? null };
  const grantRepo = { findOneBy: async () => null, create: (data) => ({ ...data, save: async () => {} }) };
  const adminRepo = { countBy: async (where) => admins.filter(a => matches(a, where)).length };
  const accessRepo = { countBy: async (where) => access.filter(a => matches(a, where)).length };
  const refreshRepo = {
    create: (data) => data,
    save: async (data) => { refreshTokens.push(data); return data; },
    findOne: async ({ where }) => refreshTokens.find(t => where.token == null || t.token === where.token) ?? null,
    delete: async (where) => { const i = refreshTokens.findIndex(t => t.token === where.token); if (i >= 0) refreshTokens.splice(i, 1); },
    remove: async (row) => { refreshTokens.splice(refreshTokens.indexOf(row), 1); },
  };
  const jwt = new JwtService({ secret: SECRET });
  const session = (id) => `access_token=${jwt.sign({ sub: id })}`;

  /** Boot the HTTP app with the given value of API_OIDC_PRIVATE_KEY (undefined = unset). */
  const boot = async (privateKeyEnv) => {
    await app?.close();
    if (privateKeyEnv === undefined) delete process.env.API_OIDC_PRIVATE_KEY;
    else process.env.API_OIDC_PRIVATE_KEY = privateKeyEnv;
    admins = [{ clientId: 'paran-marketing', userId: 'marketing-admin' }];
    refreshTokens.length = 0;
    kv.clear();
    // The services are resolved by Nest, as in the real module: a constructor Nest cannot wire fails here.
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: SECRET })],
      controllers: [AuthController, OidcDiscoveryController],
      providers: [
        AuthService,
        IdTokenKeyService,
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(RefreshToken), useValue: refreshRepo },
        { provide: getRepositoryToken(UserSocialAccount), useValue: {} },
        { provide: getRepositoryToken(OauthClient), useValue: clientRepo },
        { provide: getRepositoryToken(OauthGrant), useValue: grantRepo },
        { provide: getRepositoryToken(OauthClientAdmin), useValue: adminRepo },
        { provide: getRepositoryToken(OauthClientAccess), useValue: accessRepo },
        { provide: 'REDIS_CLIENT', useValue: redis },
        { provide: LegalConsentsService, useValue: { marketingPromptFor: async () => null, marketingState: async () => null } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use(cookieParser());
    await app.init();
    return request(app.getHttpServer());
  };
  const authorize = (http, { client = 'paperclip', redirectUri = CALLBACK, user, ...extra }) => {
    const req = http.get('/auth/authorize').query({
      client_id: client, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile', ...extra,
    });
    return user ? req.set('Cookie', session(user)) : req;
  };
  const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  /** Verify a JWT the way a relying party does: pick the JWKS key by `kid`, check the RS256 signature. */
  const verifyWithJwks = (token, jwks) => {
    const [header, payload, signature] = token.split('.');
    const { alg, kid } = decode(header);
    assert.equal(alg, 'RS256');
    const jwk = jwks.keys.find(key => key.kid === kid);
    assert.ok(jwk, 'id_token kid must be published in JWKS');
    return verifySignature(
      'RSA-SHA256', Buffer.from(`${header}.${payload}`),
      createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'),
    );
  };

  // ── RS256: authorize -> token -> JWKS ──────────────────────────────────
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
  let http = await boot(pem);

  // A state with characters that must be re-encoded on the way back, and a nonce.
  const state = 'a+b/c=d&e f';
  let response = await authorize(http, { user: 'marketing-admin', state, nonce: 'n-0S6_WzA2Mj' }).expect(302);
  let back = new URL(response.headers.location);
  assert.equal(`${back.origin}${back.pathname}`, CALLBACK);
  assert.equal(back.searchParams.get('state'), state, 'state must round-trip unchanged');
  const code = back.searchParams.get('code');
  assert.ok(code);

  // Stock clients post a form and authenticate with HTTP Basic.
  response = await http.post('/auth/token').type('form')
    .set('Authorization', basic('paperclip', 'paperclip-secret'))
    .send({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK })
    .expect(200);
  const tokens = response.body;
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 900);
  assert.ok(tokens.id_token && tokens.access_token && tokens.refresh_token);
  // Existing integrations read the camelCase keys: same values, still present.
  assert.equal(tokens.idToken, tokens.id_token);
  assert.equal(tokens.accessToken, tokens.access_token);
  assert.equal(tokens.refreshToken, tokens.refresh_token);

  const jwks = (await http.get('/auth/jwks').expect(200)).body;
  assert.equal(jwks.keys.length, 1);
  assert.deepEqual(Object.keys(jwks.keys[0]).sort(), ['alg', 'e', 'kid', 'kty', 'n', 'use'], 'JWKS must hold public parts only');
  assert.equal(verifyWithJwks(tokens.id_token, jwks), true, 'id_token must verify against JWKS');
  const tampered = tokens.id_token.split('.');
  tampered[1] = Buffer.from(JSON.stringify({ ...decode(tampered[1]), sub: 'outsider' })).toString('base64url');
  assert.equal(verifyWithJwks(tampered.join('.'), jwks), false, 'a modified id_token must not verify');
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
  assert.equal(verifyWithJwks(tokens.id_token, { keys: [{ ...stranger, kid: jwks.keys[0].kid }] }), false);

  const claims = decode(tokens.id_token.split('.')[1]);
  assert.equal(claims.iss, 'https://platform.example/api');
  assert.equal(claims.aud, 'paperclip');
  assert.equal(claims.sub, 'marketing-admin');
  assert.equal(claims.email, 'admin@example.test');
  assert.equal(claims.name, '관리자');
  assert.equal(claims.nonce, 'n-0S6_WzA2Mj');
  assert.equal(claims.exp - claims.iat, 3600);

  // The id_token is not a platform credential: the platform secret does not verify it, cookies reject it.
  assert.throws(() => jwt.verify(tokens.id_token));
  await http.get('/auth/me').set('Cookie', `access_token=${tokens.id_token}`).expect(401);
  // The access token is unchanged (HS256, platform secret) and still opens userinfo.
  assert.equal(decode(tokens.access_token.split('.')[0]).alg, 'HS256');
  response = await http.get('/auth/userinfo').set('Authorization', `Bearer ${tokens.access_token}`).expect(200);
  assert.equal(response.body.email, 'admin@example.test');
  // The code is single-use.
  await http.post('/auth/token').type('form').set('Authorization', basic('paperclip', 'paperclip-secret'))
    .send({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK }).expect(400);

  // Existing integrations: JSON body, secret in the body, no nonce, no id_token `nonce` claim.
  response = await authorize(http, { client: 'paran-marketing', redirectUri: clients[0].redirectUris[0], user: 'outsider', state: 'plain' }).expect(302);
  back = new URL(response.headers.location);
  response = await http.post('/auth/token').send({
    grant_type: 'authorization_code', code: back.searchParams.get('code'),
    client_id: 'paran-marketing', client_secret: 'marketing-secret', redirect_uri: clients[0].redirectUris[0],
  }).expect(200);
  assert.ok(response.body.accessToken && response.body.refreshToken && response.body.idToken);
  assert.equal('nonce' in decode(response.body.idToken.split('.')[1]), false);
  const legacyRefresh = await http.post('/auth/token').send({
    grant_type: 'refresh_token', refresh_token: response.body.refreshToken,
    client_id: 'paran-marketing', client_secret: 'marketing-secret',
  }).expect(200);
  assert.ok(legacyRefresh.body.accessToken && legacyRefresh.body.refreshToken);
  assert.equal(legacyRefresh.body.id_token, undefined);

  // Client authentication still fails closed, on both paths.
  for (const send of [
    (req) => req.set('Authorization', basic('paperclip', 'wrong')),
    (req) => req.set('Authorization', basic('paperclip', 'marketing-secret')),
    (req) => req.send({ client_id: 'paperclip', client_secret: 'wrong' }),
    (req) => req,
  ]) {
    await send(http.post('/auth/token').type('form').send({ grant_type: 'authorization_code', code: 'x', redirect_uri: CALLBACK })).expect(401);
  }

  // Missing credentials must never widen the lookup to "any client" or "any live refresh token".
  refreshTokens.push({ token: 'victim-session', userId: 'outsider', clientId: null });
  const held = refreshTokens.length;
  for (const body of [
    { client_id: null },
    {},
    { client_id: 'paran-marketing' },
    { client_id: 'paran-marketing', client_secret: null },
    { client_id: 'paran-marketing', client_secret: '' },
    { client_id: 'paran-marketing', client_secret: 'marketing-secret' },
    { client_id: 'paran-marketing', client_secret: 'marketing-secret', refresh_token: null },
    { client_id: 'paran-marketing', client_secret: 'marketing-secret', refresh_token: {} },
  ]) {
    await http.post('/auth/token').send({ grant_type: 'refresh_token', ...body }).expect(401);
  }
  assert.equal(refreshTokens.length, held, 'a rejected refresh must not consume or issue tokens');
  // A real code without the client secret does not redeem either.
  response = await authorize(http, { client: 'paran-marketing', redirectUri: clients[0].redirectUris[0], user: 'outsider', state: 's' }).expect(302);
  await http.post('/auth/token').send({
    grant_type: 'authorization_code', code: new URL(response.headers.location).searchParams.get('code'),
    client_id: 'paran-marketing', redirect_uri: clients[0].redirectUris[0],
  }).expect(401);

  // ── Access requirement: only members allowed on the named service pass (admins or access list) ──
  kv.clear();
  response = await authorize(http, { user: 'outsider', state: 's' }).expect(302);
  assert.equal(response.headers.location, 'https://platform.example/denied?client_id=paperclip');
  assert.equal(kv.size, 0, 'no code may be issued to a member without the permission');
  // Not signed in: the login screen keeps the nonce so it survives the round trip.
  response = await authorize(http, { state: 's', nonce: 'keep-me' }).expect(302);
  const login = new URL(response.headers.location);
  assert.equal(login.pathname, '/login');
  assert.equal(login.searchParams.get('nonce'), 'keep-me');
  // Permission removed between authorize and token: the code no longer redeems.
  response = await authorize(http, { user: 'marketing-admin', state: 's' }).expect(302);
  admins = [];
  await http.post('/auth/token').type('form').set('Authorization', basic('paperclip', 'paperclip-secret'))
    .send({ grant_type: 'authorization_code', code: new URL(response.headers.location).searchParams.get('code'), redirect_uri: CALLBACK })
    .expect(403);
  // ...and neither does a refresh token issued earlier.
  await http.post('/auth/token').type('form').set('Authorization', basic('paperclip', 'paperclip-secret'))
    .send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }).expect(403);
  // Being an administrator of the gated client itself is not the requirement.
  admins = [{ clientId: 'paperclip', userId: 'outsider' }];
  response = await authorize(http, { user: 'outsider', state: 's' }).expect(302);
  assert.ok(response.headers.location.startsWith('https://platform.example/denied'));
  // A non-admin on the named service's access list passes; access to the gated client itself does not count.
  admins = [];
  access = [{ clientId: 'paperclip', userId: 'outsider' }];
  response = await authorize(http, { user: 'outsider', state: 's' }).expect(302);
  assert.ok(response.headers.location.startsWith('https://platform.example/denied'));
  access = [{ clientId: 'paran-marketing', userId: 'outsider' }];
  response = await authorize(http, { user: 'outsider', state: 's' }).expect(302);
  assert.ok(response.headers.location.startsWith(CALLBACK), 'a member on the access list must get a code');
  access = [];

  // ── Discovery ──────────────────────────────────────────────────────────
  const discovery = (await http.get('/.well-known/openid-configuration').expect(200)).body;
  assert.equal(discovery.issuer, claims.iss);
  assert.equal(discovery.authorization_endpoint, 'https://platform.example/api/auth/authorize');
  assert.equal(discovery.token_endpoint, 'https://platform.example/api/auth/token');
  assert.equal(discovery.jwks_uri, 'https://platform.example/api/auth/jwks');
  assert.deepEqual(discovery.id_token_signing_alg_values_supported, ['RS256']);

  // ── Browser single logout ──────────────────────────────────────────────
  assert.equal(discovery.end_session_endpoint, 'https://platform.example/api/auth/logout');
  clients.push({
    clientId: 'multi', clientSecret: 'x', requiredAccessOf: null,
    redirectUris: ['hapbbi://callback', 'not a url', 'https://plan.example/api/auth/callback', 'http://localhost:3000/cb'],
  });
  const logout = (query, cookie = `${session('outsider')}; refresh_token=live`) => {
    const req = http.get('/auth/logout').query(query);
    return cookie ? req.set('Cookie', cookie) : req;
  };
  refreshTokens.push({ token: 'live', userId: 'outsider', clientId: null });
  const done = 'https://plan.example/bye';
  for (const query of [
    {}, { client_id: 'multi' }, { post_logout_redirect_uri: done },
    { client_id: 'unknown', post_logout_redirect_uri: done },
    { client_id: 'paperclip', post_logout_redirect_uri: done }, // registered, but for another client
    ...['https://evil.example/', 'http://plan.example/bye', 'https://plan.example:8443/bye', 'https://plan.example.evil.example/',
      'https://sub.plan.example/', 'https://user@plan.example/', 'https://user:pw@plan.example/', 'https://plan.example@evil.example/',
      'https://evil.example\\@plan.example/', '//plan.example/bye', '/bye', '', 'javascript:alert(1)', 'hapbbi://callback', 'data:text/html,x', 'null',
    ].map(uri => ({ client_id: 'multi', post_logout_redirect_uri: uri })),
  ]) {
    response = await logout(query).expect(400);
    assert.equal(response.headers['set-cookie'], undefined, `session touched: ${JSON.stringify(query)}`);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.ok(refreshTokens.some(t => t.token === 'live'));
  }
  await http.get(`/auth/logout?client_id=multi&client_id=x&post_logout_redirect_uri=${done}`).expect(400);
  await http.get(`/auth/logout?client_id=multi&post_logout_redirect_uri=${done}&post_logout_redirect_uri=${done}`).expect(400);
  assert.ok(refreshTokens.some(t => t.token === 'live'));
  response = await logout({ client_id: 'multi', post_logout_redirect_uri: `${done}?a=1`, state }).expect(302);
  back = new URL(response.headers.location);
  assert.equal(back.origin + back.pathname, done);
  assert.deepEqual([back.searchParams.get('a'), back.searchParams.get('state')], ['1', state]);
  assert.equal(response.headers['cache-control'], 'no-store');
  for (const name of ['access_token', 'refresh_token']) {
    assert.ok(response.headers['set-cookie'].some(c => c.startsWith(`${name}=;`) && /1970/.test(c)));
  }
  assert.ok(!refreshTokens.some(t => t.token === 'live'), 'the refresh token must be revoked');
  response = await logout({ client_id: 'multi', post_logout_redirect_uri: 'http://localhost:3000/out' }, null).expect(302);
  assert.equal(response.headers.location, 'http://localhost:3000/out');

  // ── Service logo: registered logo → site favicon → platform CI ──────────
  {
    const ci = 'https://platform.example/favicon.svg';
    const png = () => new Response('png', { headers: { 'content-type': 'image/png' } });
    const page = (html) => new Response(html, { headers: { 'content-type': 'text/html' } });
    const sites = {
      'https://sharp.example/': () => page('<link rel="icon" href="/small.png" sizes="16x16"><link rel="apple-touch-icon" href="/apple.png"><link rel="shortcut icon" href="/mark.svg?v=1&amp;x=2"><link rel="stylesheet" href="/x.css">'),
      'https://sharp.example/mark.svg?v=1&x=2': png,
      // The best candidate is an HTML "not found" page served with 200, the next one is empty.
      'https://broken.example/': () => page('<link rel="icon" href="/gone.svg"><link rel="apple-touch-icon" href="/empty.png"><link rel="icon" href="//cdn.example/ok.png" sizes="32x32">'),
      'https://broken.example/gone.svg': () => page('nope'),
      'https://broken.example/empty.png': () => new Response('', { headers: { 'content-type': 'image/png' } }),
      'https://cdn.example/ok.png': png,
      'https://plain.example/': () => page('<h1>no link</h1>'),
      'https://plain.example/favicon.ico': png,
      'https://none.example/': () => page('<link rel="icon" href="javascript:alert(1)"><link rel="icon" href="http://none.example/a.png">'),
    };
    const fetched = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      fetched.push(url);
      assert.ok(init.dispatcher, 'service pages are fetched only through publicFetch');
      return (sites[url] ?? (() => new Response('', { status: 404 })))();
    };
    try {
      const add = (clientId, redirectUris, logoUrl) => clients.push({ clientId, clientSecret: 'x', redirectUris, logoUrl });
      add('own', ['https://sharp.example/cb'], 'https://own.example/logo.png');
      add('sharp', ['http://sharp.example/cb', 'https://localhost:3000/cb', 'https://server/cb', 'https://team.cloudflareaccess.com/cb', 'https://sharp.example/cb']);
      add('broken', ['https://broken.example/cb']);
      add('plain', ['https://plain.example/cb']);
      add('none', ['https://none.example/cb']);
      const logoOf = async (id) => (await http.get(`/auth/client/${id}/logo`).expect(302)).headers.location;
      assert.equal(await logoOf('own'), 'https://own.example/logo.png');
      assert.deepEqual(fetched, []);
      assert.equal(await logoOf('sharp'), 'https://sharp.example/mark.svg?v=1&x=2');
      assert.deepEqual(fetched, ['https://sharp.example/', 'https://sharp.example/mark.svg?v=1&x=2']);
      assert.equal(await logoOf('sharp'), 'https://sharp.example/mark.svg?v=1&x=2');
      assert.equal(fetched.length, 2, 'the found icon is remembered');
      assert.equal(await logoOf('broken'), 'https://cdn.example/ok.png');
      assert.equal(await logoOf('plain'), 'https://plain.example/favicon.ico');
      assert.equal(await logoOf('none'), ci);
      assert.equal(await logoOf('unknown'), ci);
    } finally { globalThis.fetch = realFetch; }
  }

  // ── Key formats: escaped newlines and base64-wrapped PEM give the same key ──
  const kid = jwks.keys[0].kid;
  for (const value of [pem.replace(/\n/g, '\\n'), Buffer.from(pem).toString('base64'), rsa.privateKey.export({ type: 'pkcs1', format: 'pem' })]) {
    http = await boot(value);
    assert.equal((await http.get('/auth/jwks')).body.keys[0]?.kid, kid);
  }

  // ── No key / unreadable key: previous behaviour (HS256), empty JWKS ────
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const value of [undefined, '', 'not a key', ec]) {
    http = await boot(value);
    assert.deepEqual((await http.get('/auth/jwks').expect(200)).body, { keys: [] });
    assert.deepEqual((await http.get('/.well-known/openid-configuration')).body.id_token_signing_alg_values_supported, ['HS256']);
    response = await authorize(http, { user: 'marketing-admin', state: 's' }).expect(302);
    response = await http.post('/auth/token').send({
      grant_type: 'authorization_code', code: new URL(response.headers.location).searchParams.get('code'),
      client_id: 'paperclip', client_secret: 'paperclip-secret', redirect_uri: CALLBACK,
    }).expect(200);
    assert.equal(decode(response.body.idToken.split('.')[0]).alg, 'HS256');
    assert.equal(jwt.verify(response.body.idToken).sub, 'marketing-admin');
  }

  // ── Web: the login/register/consent screens carry the nonce back to authorize ──
  const ts = require('typescript');
  const helper = path.join(output, 'auth-redirect.mjs');
  writeFileSync(helper, ts.transpileModule(readFileSync(path.join(root, 'apps/web/lib/auth-redirect.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const { resolvePostAuthDestination } = await import(pathToFileURL(helper).href);
  const params = (extra) => new URLSearchParams({ client_id: 'paperclip', redirect_uri: CALLBACK, scope: 'openid email', state: 's', ...extra });
  const withNonce = new URL(resolvePostAuthDestination(params({ nonce: 'keep-me' }), '/api').external, 'https://platform.example');
  assert.equal(withNonce.pathname, '/api/auth/authorize');
  assert.equal(withNonce.searchParams.get('nonce'), 'keep-me');
  assert.equal(new URL(resolvePostAuthDestination(params({}), '/api').external, 'https://platform.example').searchParams.has('nonce'), false);

  // ── Web: 로그인 뒤 이동은 내부 경로만 — javascript: 실행과 외부 사이트 이동 차단 ──
  const landing = (redirect) => resolvePostAuthDestination(new URLSearchParams({ redirect }), '/api').internal;
  for (const bad of ['javascript:alert(1)', ' javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'https://evil.test', '//evil.test', '/\\evil.test', '/\t/evil.test', '\\\\evil.test', 'evil', '']) {
    assert.equal(landing(bad), '/profile', `unsafe redirect accepted: ${JSON.stringify(bad)}`);
  }
  for (const good of ['/manage', '/alimtalk', '/payments/register?client_id=a&return_url=https%3A%2F%2Fshop.example%2Fdone', '/profile#cards']) {
    assert.equal(landing(good), good);
  }

  console.log('OIDC: RS256 id_token verifies against JWKS, tamper/foreign key rejected, nonce/state/claims, Basic+form and JSON+body clients, snake_case+camelCase keys, id_token is not a session, access requirement at authorize/token/refresh, discovery, browser logout redirect, key formats, HS256 fallback passed.');
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
