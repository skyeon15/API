// Exercise "link another social account while signed in" through the real controller.
// No social credentials, production database, or external requests are used.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import request from 'supertest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-social-link-'));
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
  const { AuthController } = await compiled('auth/auth.controller.js');
  const { LegalConsentsService } = await compiled('legal/legal-consents.service.js');
  const { AuthService } = await compiled('auth/auth.service.js');
  const { OauthClient } = await compiled('auth/entities/oauth-client.entity.js');
  const { User } = await compiled('users/entities/user.entity.js');

  const users = [];
  const accounts = [];
  const refreshTokens = [];
  let profile;
  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);
  const manager = {
    findOne: async (entity, { where }) =>
      (entity === User ? users : accounts).find(row => matches(row, where)) ?? null,
    create: (_entity, data) => ({ ...data }),
    save: async (data) => { accounts.push(data); return data; },
  };
  const userRepo = {
    manager: { transaction: (work) => work(manager) },
    findOneBy: async (where) => users.find(user =>
      (Array.isArray(where) ? where : [where]).some(condition => matches(user, condition)),
    ) ?? null,
    create: (data) => ({ ...data }),
    save: async (data) => { const user = { id: `new-user-${users.length}`, status: 'ACTIVE', ...data }; users.push(user); return user; },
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
  const refreshRepo = { create: (data) => data, save: async (data) => { refreshTokens.push(data); return data; } };
  const jwt = new JwtService({ secret: 'local-social-link-test-secret' });
  const service = new AuthService(userRepo, refreshRepo, socialRepo, {}, {}, {}, jwt, {});
  for (const method of ['getKakaoProfile', 'getNaverProfile', 'getGoogleProfile']) {
    service[method] = async () => profile;
  }
  const module = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: 'local-social-link-test-secret' })],
    controllers: [AuthController],
    providers: [
      { provide: AuthService, useValue: service },
      { provide: getRepositoryToken(OauthClient), useValue: {} },
      // authorize 의 약관 동의 관문. 이 검증은 관문을 다루지 않으므로 «받을 문서 없음»으로 둔다
      { provide: LegalConsentsService, useValue: { marketingPromptFor: async () => null } },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.use(cookieParser());
  await app.init();
  const http = request(app.getHttpServer());

  const reset = () => {
    users.length = accounts.length = refreshTokens.length = 0;
    profile = { providerUserId: 'incoming-social-id', name: 'Incoming', email: 'incoming@example.test' };
  };
  const seedUser = (id, data = {}) => {
    const user = { id, name: 'Member', email: `${id}@example.test`, status: 'ACTIVE', ...data };
    users.push(user);
    return user;
  };
  const session = (id) => `access_token=${jwt.sign({ sub: id })}`;
  const cookieValue = (response, name) => {
    const cookie = (response.headers['set-cookie'] ?? []).find(c => c.startsWith(`${name}=`));
    return cookie ? cookie.split(';')[0] : null;
  };
  const start = (provider, cookie) => {
    const req = http.post(`/auth/social/link/${provider}`);
    return cookie ? req.set('Cookie', cookie) : req;
  };
  const forwarded = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'platform.example' };
  const callback = async (provider, cookies, status = 302) => {
    const begun = await http.get(`/auth/${provider}`)
      .query({ redirect: 'https://platform.example/profile' }).set(forwarded).expect(302);
    return http.get(`/auth/${provider}/callback`)
      .query({ code: 'fixture-code', state: new URL(begun.headers.location).searchParams.get('state') })
      .set(forwarded)
      .set('Cookie', [...cookies, cookieValue(begun, 'social_state')].filter(Boolean).join('; '))
      .expect(status);
  };
  const landing = (response) => new URL(response.headers.location);

  // Starting requires a signed-in browser and a provider with a web flow.
  reset();
  seedUser('member');
  await start('kakao').expect(401);
  await start('apple', session('member')).expect(400);
  await start('phone', session('member')).expect(400);

  for (const provider of ['kakao', 'naver', 'google']) {
    // Linking adds the account to the signed-in member and does not sign anyone in.
    reset();
    seedUser('member');
    const started = await start(provider, session('member')).expect(201);
    const marker = cookieValue(started, 'social_link');
    assert.ok(marker, `${provider}: marker cookie`);
    // The marker must never work as a session.
    await http.get('/auth/social').set('Cookie', `access_token=${marker.split('=')[1]}`).expect(401);

    let response = await callback(provider, [session('member'), marker]);
    assert.equal(landing(response).pathname, '/profile');
    assert.equal(landing(response).searchParams.get('social_linked'), provider);
    assert.deepEqual(accounts.map(a => [a.userId, a.provider, a.providerUserId]), [['member', provider, 'incoming-social-id']]);
    assert.equal(users.length, 1, `${provider}: no new member`);
    assert.equal(cookieValue(response, 'access_token'), null, `${provider}: linking issues no session`);
    assert.equal(cookieValue(response, 'social_link'), 'social_link=', `${provider}: marker is single use`);

    // Without the marker the same callback is an ordinary login as that member.
    response = await callback(provider, []);
    assert.equal(jwt.verify(decodeURIComponent(cookieValue(response, 'access_token').split('=')[1])).sub, 'member');

    // Linking again is a no-op, not a duplicate row.
    response = await callback(provider, [session('member'), marker]);
    assert.equal(landing(response).searchParams.get('social_linked'), provider);
    assert.equal(accounts.length, 1);

    // An account that already belongs to another member is refused and not moved.
    reset();
    seedUser('member');
    seedUser('owner');
    accounts.push({ userId: 'owner', provider, providerUserId: 'incoming-social-id' });
    response = await callback(provider, [session('member'), marker]);
    assert.equal(landing(response).searchParams.get('social_error'), '이미 다른 회원에 연결된 계정입니다.');
    assert.deepEqual(accounts.map(a => a.userId), ['owner']);
    assert.equal(cookieValue(response, 'access_token'), null, `${provider}: a refused link must not sign in as the owner`);

    // A second account of the same provider is refused.
    reset();
    seedUser('member');
    accounts.push({ userId: 'member', provider, providerUserId: 'older-social-id' });
    response = await callback(provider, [session('member'), marker]);
    assert.match(landing(response).searchParams.get('social_error'), /이미 연결되어/);
    assert.equal(accounts.length, 1);

    // A withdrawn member cannot gain a login method.
    reset();
    seedUser('member', { status: 'WITHDRAWN' });
    response = await callback(provider, [marker]);
    assert.ok(landing(response).searchParams.get('social_error'));
    assert.equal(accounts.length, 0);

    // A marker for another provider, a forged marker, or a browser now signed in as
    // someone else falls back to ordinary login: nothing is linked to `member`.
    for (const [label, cookies] of [
      ['other provider', [session('member'), cookieValue(await start(provider === 'kakao' ? 'naver' : 'kakao', session('member')), 'social_link')]],
      ['forged', [session('member'), `social_link=${new JwtService({ secret: 'wrong' }).sign({ typ: 'social-link', uid: 'member', provider })}`]],
      ['session token as marker', [session('member'), `social_link=${jwt.sign({ sub: 'member' })}`]],
      ['different session', [session('someone-else'), marker]],
    ]) {
      reset();
      seedUser('member');
      seedUser('someone-else');
      response = await callback(provider, cookies);
      assert.equal(landing(response).searchParams.get('social_linked'), null, `${provider}: ${label}`);
      assert.ok(!accounts.some(a => a.userId === 'member'), `${provider}: ${label} must not link`);
    }
  }

  // Logging out drops a pending marker.
  const loggedOut = await http.post('/auth/logout').expect(201);
  assert.equal(cookieValue(loggedOut, 'social_link'), 'social_link=');

  console.log('Social link: sign-in required, marker is not a session, link/no-op/conflict/duplicate/withdrawn, fallbacks to login, logout clears marker passed.');
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
