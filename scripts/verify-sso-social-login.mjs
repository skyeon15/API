// Exercise POST /sso/social-login over real HTTP with repository fixtures.
// Provider calls are answered by an axios adapter; no credentials, database or network are used.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import axios from 'axios';
import request from 'supertest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-sso-social-login-'));
const originalAdapter = axios.defaults.adapter;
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
  const { AuthService } = await compiled('auth/auth.service.js');
  const { SocialTokenService } = await compiled('auth/social-token.service.js');
  const { SsoSocialLoginController } = await compiled('auth/sso-social-login.controller.js');
  const { OauthClient } = await compiled('auth/entities/oauth-client.entity.js');

  process.env.API_KAKAO_APP_ID = '1001';
  process.env.API_GOOGLE_CLIENT_ID = 'platform-web.apps.example';
  process.env.API_GOOGLE_TOKEN_AUDIENCES = 'service-android.apps.example, service-ios.apps.example';
  process.env.API_APPLE_CLIENT_IDS = 'com.example.service';

  // ── Provider fixtures ──────────────────────────────────────────────────
  const apple = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = new JwtService({ secret: 'local-sso-social-login-test-secret' });
  const appleToken = (claims, key = apple.privateKey) => new JwtService({}).sign(
    { iss: 'https://appleid.apple.com', aud: 'com.example.service', sub: 'apple-user', ...claims },
    { privateKey: key.export({ type: 'pkcs8', format: 'pem' }), algorithm: 'RS256', keyid: 'apple-key',
      ...(claims.exp ? {} : { expiresIn: 300 }) },
  );
  let provider;
  const calls = [];
  axios.defaults.adapter = async (config) => {
    const url = axios.getUri(config).split('?')[0];
    calls.push(url);
    const reply = (status, data) => {
      const response = { status, data, headers: {}, config, statusText: '' };
      if (status >= 400) throw new axios.AxiosError('fixture', String(status), config, null, response);
      return response;
    };
    if (provider.down) return reply(500, {});
    if (provider.rejected) return reply(401, {});
    if (url === 'https://kapi.kakao.com/v1/user/access_token_info') return reply(200, { app_id: provider.kakaoAppId });
    if (url === 'https://kapi.kakao.com/v2/user/me') {
      return reply(200, { id: 777, kakao_account: {
        email: 'kakao@example.test', name: '카카오 회원', phone_number: '+82 10-1234-5678',
        profile: { nickname: '닉' }, ci: provider.ci,
      } });
    }
    if (url === 'https://openapi.naver.com/v1/nid/me') {
      return reply(200, { response: { id: 'naver-user', email: 'naver@example.test', name: '네이버 회원', mobile: '010-2222-3333' } });
    }
    if (url === 'https://oauth2.googleapis.com/tokeninfo') return reply(200, { aud: provider.googleAud });
    if (url === 'https://www.googleapis.com/oauth2/v3/userinfo') {
      return reply(200, { sub: 'google-user', email: 'google@example.test', name: 'Google Member' });
    }
    if (url === 'https://appleid.apple.com/auth/keys') {
      return reply(200, { keys: [{ ...apple.publicKey.export({ format: 'jwk' }), kid: 'apple-key', alg: 'RS256', use: 'sig' }] });
    }
    throw new Error(`unexpected provider call: ${url}`);
  };

  // ── Repository fixtures ────────────────────────────────────────────────
  const users = [];
  const accounts = [];
  const grants = [];
  const clients = [
    { clientId: 'internal', clientSecret: 'internal-secret', autoGrant: true, allowedScopes: ['openid', 'profile', 'phone'] },
    { clientId: 'external', clientSecret: 'external-secret', autoGrant: false, allowedScopes: ['openid', 'profile'] },
  ];
  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);
  const manager = {
    findOne: async (entity, { where }) =>
      (entity.name === 'User' ? users : accounts).find(row => matches(row, where)) ?? null,
    find: async (_entity, { where }) => accounts.filter(row => matches(row, where)),
    delete: async (_entity, where) => {
      for (let i = accounts.length - 1; i >= 0; i--) if (matches(accounts[i], where)) accounts.splice(i, 1);
    },
    create: (_entity, data) => ({ ...data }),
    save: async (data) => { accounts.push(data); return data; },
  };
  const userRepo = {
    manager: { transaction: (work) => work(manager) },
    findOneBy: async (where) => users.find(user =>
      (Array.isArray(where) ? where : [where]).some(condition => matches(user, condition)),
    ) ?? null,
    create: (data) => ({ ...data }),
    save: async (data) => {
      const user = { id: `user-${users.length + 1}`, status: 'ACTIVE', ...data };
      user.save = async () => user;
      users.push(user);
      return user;
    },
  };
  const socialRepo = {
    findOne: async ({ where }) => {
      const account = accounts.find(row => matches(row, where));
      return account ? { ...account, user: users.find(user => user.id === account.userId), save: async () => {} } : null;
    },
    find: async ({ where }) => accounts.filter(row => matches(row, where)),
    create: (data) => ({ ...data }),
    save: async (data) => { accounts.push(data); return data; },
  };
  const grantRepo = {
    findOneBy: async (where) => grants.find(row => matches(row, where)) ?? null,
    findOne: async ({ where }) => grants.find(row => matches(row, where)) ?? null,
    create: (data) => ({ ...data, save: async function save() { if (!grants.includes(this)) grants.push(this); } }),
  };
  const clientRepo = { findOneBy: async (where) => clients.find(row => matches(row, where)) ?? null };
  const service = new AuthService(userRepo, {}, socialRepo, clientRepo, grantRepo, {}, jwt, {});
  const module = await Test.createTestingModule({
    controllers: [SsoSocialLoginController],
    providers: [
      { provide: AuthService, useValue: service },
      { provide: SocialTokenService, useValue: new SocialTokenService(service) },
      { provide: getRepositoryToken(OauthClient), useValue: clientRepo },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  await app.init();
  const http = request(app.getHttpServer());
  const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  const reset = () => {
    users.length = accounts.length = grants.length = calls.length = 0;
    provider = { kakaoAppId: 1001, googleAud: 'service-android.apps.example' };
  };
  const snapshot = () => JSON.stringify({ users, accounts, grants });
  const login = (body, status, authorization = basic('internal', 'internal-secret')) => {
    const req = http.post('/sso/social-login').send(body);
    return (authorization ? req.set('Authorization', authorization) : req).expect(status);
  };
  const rejected = async (label, body, status, authorization) => {
    const before = snapshot();
    const response = await login(body, status, authorization);
    assert.equal(snapshot(), before, `${label}: rejection must not create users, links or grants`);
    return response;
  };
  const kakao = { provider: 'kakao', accessToken: 'kakao-token' };

  // Service authentication comes first: no provider is contacted without it.
  reset();
  await rejected('no credentials', kakao, 401, null);
  await rejected('wrong secret', kakao, 401, basic('internal', 'wrong'));
  await rejected('unknown client', kakao, 401, basic('nobody', 'internal-secret'));
  assert.equal(calls.length, 0);
  await rejected('unknown provider', { provider: 'phone', accessToken: 'x' }, 400);
  await rejected('missing token', { provider: 'kakao' }, 400);
  await rejected('apple without id token', { provider: 'apple', accessToken: 'x' }, 400);

  // Kakao: a first token creates the member, the link and this service's consent record.
  reset();
  const created = await login(kakao, 200);
  assert.equal(created.headers['cache-control'], 'private, no-store');
  assert.deepEqual(created.body, { sub: 'user-1', name: '카카오 회원', nickname: '닉', birthdate: null, phone_number: '01012345678' });
  assert.equal(created.body.email, undefined, 'email is outside this client\'s allowed scopes');
  assert.deepEqual(accounts.map(a => [a.provider, a.providerUserId, a.userId]), [['kakao', '777', 'user-1']]);
  assert.deepEqual(grants.map(g => [g.userId, g.clientId, g.grantedScopes.join(' ')]), [['user-1', 'internal', 'openid profile phone']]);
  // A second login with the same identity returns the same member without duplicates.
  assert.equal((await login(kakao, 200)).body.sub, 'user-1');
  assert.equal(users.length, 1);
  assert.equal(accounts.length, 1);
  assert.equal(grants.length, 1);

  // Tokens issued to another application are refused before the profile is read.
  reset();
  provider.kakaoAppId = 2002;
  await rejected('foreign kakao app', kakao, 401);
  assert.deepEqual(calls, ['https://kapi.kakao.com/v1/user/access_token_info']);
  reset();
  provider.googleAud = 'someone-else.apps.example';
  await rejected('foreign google client', { provider: 'google', accessToken: 'google-token' }, 401);
  assert.deepEqual(calls, ['https://oauth2.googleapis.com/tokeninfo']);

  // An empty allow-list refuses instead of accepting every application.
  for (const [env, body] of [
    ['API_KAKAO_APP_ID', kakao],
    ['API_APPLE_CLIENT_IDS', { provider: 'apple', idToken: appleToken({}) }],
  ]) {
    reset();
    const saved = process.env[env];
    delete process.env[env];
    await rejected(`${env} unset`, body, 503);
    assert.equal(calls.length, 0);
    process.env[env] = saved;
  }

  // Google (per-app client) and Naver.
  reset();
  for (const aud of ['platform-web.apps.example', 'service-ios.apps.example']) {
    provider.googleAud = aud;
    const google = await login({ provider: 'google', accessToken: 'google-token' }, 200);
    assert.equal(google.body.sub, 'user-1');
    assert.equal(google.body.name, 'Google Member');
  }
  assert.equal((await login({ provider: 'naver', accessToken: 'naver-token' }, 200)).body.sub, 'user-2');
  assert.deepEqual(accounts.map(a => a.provider), ['google', 'naver']);

  // Apple: signature, issuer, audience and expiry are all checked.
  reset();
  const appleLogin = await login({ provider: 'apple', idToken: appleToken({ email: 'apple@example.test', email_verified: 'true' }), name: '애플 회원' }, 200);
  assert.equal(appleLogin.body.sub, 'user-1');
  assert.equal(appleLogin.body.name, '애플 회원');
  assert.equal(users[0].email, 'apple@example.test');
  assert.deepEqual(accounts.map(a => [a.provider, a.providerUserId]), [['apple', 'apple-user']]);
  for (const [label, token] of [
    ['foreign bundle', appleToken({ aud: 'com.other.app' })],
    ['wrong issuer', appleToken({ iss: 'https://evil.example' })],
    ['foreign signing key', appleToken({}, stranger.privateKey)],
    ['expired', appleToken({ exp: Math.floor(Date.now() / 1000) - 60, iat: Math.floor(Date.now() / 1000) - 600 })],
    ['not a token', 'not-a-jwt'],
  ]) {
    await rejected(`apple ${label}`, { provider: 'apple', idToken: token }, 401);
  }
  // An unverified Apple e-mail is not stored as the member's e-mail.
  reset();
  await login({ provider: 'apple', idToken: appleToken({ sub: 'apple-2', email: 'unverified@example.test' }) }, 200);
  assert.equal(users[0].email, undefined);

  // Provider failures: a rejected token is 401, an outage is 502.
  reset();
  provider.rejected = true;
  for (const name of ['kakao', 'naver', 'google']) await rejected(`${name} rejected`, { provider: name, accessToken: 't' }, 401);
  reset();
  provider.down = true;
  for (const name of ['kakao', 'naver', 'google']) await rejected(`${name} outage`, { provider: name, accessToken: 't' }, 502);

  // Only services registered to skip the consent screen may use the exchange.
  reset();
  await rejected('consent required', kakao, 403, basic('external', 'external-secret'));

  // Same member rules as the browser login: inactive owners and e-mail/CI merging are refused.
  for (const status of ['WITHDRAWN', 'BLOCKED']) {
    reset();
    users.push({ id: 'inactive', status, save: async () => {} });
    accounts.push({ provider: 'kakao', providerUserId: '777', userId: 'inactive' });
    await rejected(status, kakao, 401);
  }
  reset();
  users.push({ id: 'existing', status: 'ACTIVE', email: 'kakao@example.test' });
  assert.match((await rejected('email conflict', kakao, 400)).body.message, /기존 로그인 수단/);
  reset();
  provider.ci = 'shared-ci';
  users.push({ id: 'existing', status: 'ACTIVE', ci: 'shared-ci' });
  await rejected('ci conflict', kakao, 400);
  reset();
  users.push({ id: 'existing', status: 'ACTIVE', phone: '01012345678', phoneVerified: false });
  accounts.push({ provider: 'naver', providerUserId: 'n1', userId: 'existing' });
  const phoneConflict = (await rejected('phone conflict', kakao, 400)).body;
  assert.deepEqual([phoneConflict.code, phoneConflict.methods], ['ACCOUNT_EXISTS', ['naver']]);

  // --- Resolve: the same checks as login, but it never writes ---
  const resolve = async (label, body, status, authorization = basic('internal', 'internal-secret')) => {
    const before = snapshot();
    const req = http.post('/sso/social-login/resolve').send(body);
    const response = await (authorization ? req.set('Authorization', authorization) : req).expect(status);
    assert.equal(snapshot(), before, `resolve ${label}: nothing may be written`);
    return response;
  };
  reset();
  await resolve('no credentials', kakao, 401, null);
  await resolve('wrong secret', kakao, 401, basic('internal', 'wrong'));
  await resolve('unknown provider', { provider: 'phone', accessToken: 'x' }, 400);
  await resolve('missing token', { provider: 'kakao' }, 400);
  assert.equal(calls.length, 0);
  await resolve('consent-screen service', kakao, 403, basic('external', 'external-secret'));
  provider.kakaoAppId = 2002;
  await resolve('foreign kakao app', kakao, 401);
  provider.kakaoAppId = 1001;
  provider.down = true;
  await resolve('provider outage', kakao, 502);
  // Unlinked: null, even when e-mail, CI and phone all match an existing member of this service.
  reset();
  provider.ci = 'shared-ci';
  const unlinked = await resolve('unlinked', kakao, 200);
  assert.deepEqual(unlinked.body, { sub: null });
  assert.equal(unlinked.headers['cache-control'], 'private, no-store');
  users.push({ id: 'existing', status: 'ACTIVE', email: 'kakao@example.test', ci: 'shared-ci', phone: '01012345678' });
  grants.push({ userId: 'existing', clientId: 'internal', status: 'ACTIVE', grantedScopes: ['openid'] });
  assert.deepEqual((await resolve('contact match only', kakao, 200)).body, { sub: null });
  // Linked member of this service: only the member number, and empty profile fields stay empty.
  accounts.push({ provider: 'kakao', providerUserId: '777', userId: 'existing' });
  assert.deepEqual((await resolve('linked', kakao, 200)).body, { sub: 'existing' });
  // Without live consent the answer is the same as for an unknown account.
  grants[0].status = 'REVOKED';
  assert.deepEqual((await resolve('revoked consent', kakao, 200)).body, { sub: null });
  grants[0] = { ...grants[0], status: 'ACTIVE', clientId: 'external' };
  assert.deepEqual((await resolve('member of another service', kakao, 200)).body, { sub: null });
  grants[0].clientId = 'internal';
  for (const status of ['WITHDRAWN', 'BLOCKED']) {
    users[0].status = status;
    await resolve(status, kakao, 401);
  }

  // --- Linking another account to a member the service has already signed in ---
  const MEMBER = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const link = (body, status, authorization = basic('internal', 'internal-secret')) => {
    const req = http.post('/sso/social-login/link').send(body);
    return (authorization ? req.set('Authorization', authorization) : req).expect(status);
  };
  const seedMembers = () => {
    reset();
    for (const id of [MEMBER, OTHER]) { const user = { id, status: 'ACTIVE', name: '기존 회원' }; user.save = async () => user; users.push(user); }
    grants.push({ userId: MEMBER, clientId: 'internal', status: 'ACTIVE', grantedScopes: ['openid'], save: async () => {} });
  };
  const appleLink = () => ({ sub: MEMBER, provider: 'apple', idToken: appleToken({ email: 'hidden@privaterelay.example', email_verified: 'true' }) });

  // Apple is attached to the existing member; no new member appears and nothing is overwritten.
  seedMembers();
  assert.deepEqual((await link(appleLink(), 200)).body, { sub: MEMBER, provider: 'apple' });
  assert.deepEqual(accounts.map(a => [a.userId, a.provider, a.providerUserId]), [[MEMBER, 'apple', 'apple-user']]);
  assert.equal(users.length, 2);
  assert.equal(users[0].email, undefined, 'linking does not rewrite the member profile');
  // The next Apple sign-in in the app now resolves to that member.
  assert.equal((await login({ provider: 'apple', idToken: appleToken({}) }, 200)).body.sub, MEMBER);
  // Repeating the link is a no-op.
  await link(appleLink(), 200);
  assert.equal(accounts.length, 1);

  // Same audience checks as login.
  seedMembers();
  await link({ sub: MEMBER, provider: 'apple', idToken: appleToken({ aud: 'com.other.app' }) }, 401);
  await link({ sub: MEMBER, provider: 'kakao', accessToken: 'kakao-token' }, 200);
  provider.kakaoAppId = 9999;
  await link({ sub: MEMBER, provider: 'kakao', accessToken: 'kakao-token' }, 401);

  // An account owned by another member is refused and stays where it was.
  seedMembers();
  accounts.push({ userId: OTHER, provider: 'apple', providerUserId: 'apple-user' });
  await link(appleLink(), 409);
  assert.deepEqual(accounts.map(a => a.userId), [OTHER]);
  // One account per provider.
  seedMembers();
  accounts.push({ userId: MEMBER, provider: 'apple', providerUserId: 'older-apple' });
  await link(appleLink(), 409);
  assert.equal(accounts.length, 1);

  // A service can only touch its own members, and must be a consent-skipping service.
  seedMembers();
  const before = snapshot();
  await link({ ...appleLink(), sub: OTHER }, 404);
  grants.push({ userId: OTHER, clientId: 'internal', status: 'REVOKED' });
  await link({ ...appleLink(), sub: OTHER }, 404);
  grants.pop();
  await link(appleLink(), 403, basic('external', 'external-secret'));
  await link(appleLink(), 401, null);
  await link(appleLink(), 401, basic('internal', 'wrong'));
  await link({ ...appleLink(), sub: 'not-a-uuid' }, 400);
  await link({ ...appleLink(), provider: 'phone' }, 400);
  assert.equal(snapshot(), before, 'refused link requests change nothing');
  // Inactive members cannot gain a login method.
  seedMembers();
  users[0].status = 'WITHDRAWN';
  await link(appleLink(), 401);
  assert.equal(accounts.length, 0);

  // --- Unlinking from the service's own screen ---
  const unlink = (body, status, authorization = basic('internal', 'internal-secret')) => {
    const req = http.post('/sso/social-login/unlink').send(body);
    return (authorization ? req.set('Authorization', authorization) : req).expect(status);
  };
  seedMembers();
  accounts.push(
    { userId: MEMBER, provider: 'kakao', providerUserId: '777' },
    { userId: MEMBER, provider: 'apple', providerUserId: 'apple-user' },
    { userId: OTHER, provider: 'apple', providerUserId: 'other-apple' },
  );
  assert.deepEqual((await unlink({ sub: MEMBER, provider: 'apple' }, 200)).body, { sub: MEMBER, provider: 'apple' });
  assert.deepEqual(accounts.map(a => [a.userId, a.provider]), [[MEMBER, 'kakao'], [OTHER, 'apple']]);
  // Not linked: nothing to do, still fine.
  await unlink({ sub: MEMBER, provider: 'apple' }, 200);
  // The last login method stays.
  await unlink({ sub: MEMBER, provider: 'kakao' }, 400);
  assert.equal(accounts.filter(a => a.userId === MEMBER).length, 1);
  // Same boundaries as link.
  await unlink({ sub: OTHER, provider: 'apple' }, 404);
  await unlink({ sub: MEMBER, provider: 'kakao' }, 403, basic('external', 'external-secret'));
  await unlink({ sub: MEMBER, provider: 'kakao' }, 401, null);
  await unlink({ sub: 'x', provider: 'kakao' }, 400);
  assert.equal(accounts.length, 2);

  console.log('SSO social login, resolve, link and unlink: service auth, per-provider audience checks, Apple token verification, member creation/reuse, consent record, provider failures and member rules passed.');
} finally {
  axios.defaults.adapter = originalAdapter;
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
