// Exercise real social callbacks with session cookies and repository fixtures.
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
const output = mkdtempSync(path.join(root, '.verify-social-login-'));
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

  const users = [];
  const accounts = [];
  const refreshTokens = [];
  let writes = 0;
  let profile;
  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);
  const userRepo = {
    findOneBy: async (where) => users.find(user =>
      (Array.isArray(where) ? where : [where]).some(condition => matches(user, condition)),
    ) ?? null,
    create: (data) => ({ ...data }),
    save: async (data) => {
      writes++;
      const user = { id: `new-user-${users.length}`, ...data };
      user.save = async () => { writes++; return user; };
      users.push(user);
      return user;
    },
  };
  const socialRepo = {
    findOne: async ({ where }) => {
      const account = accounts.find(row => matches(row, where));
      return account ? { ...account, user: users.find(user => user.id === account.userId),
        save: async () => { writes++; },
      } : null;
    },
    find: async ({ where }) => accounts.filter(row => matches(row, where)),
    create: (data) => ({ ...data }),
    save: async (data) => { writes++; accounts.push(data); return data; },
  };
  const refreshRepo = {
    create: (data) => data,
    save: async (data) => { refreshTokens.push(data); return data; },
  };
  const jwt = new JwtService({ secret: 'local-social-login-test-secret' });
  const service = new AuthService(userRepo, refreshRepo, socialRepo, {}, {}, {}, jwt, {});
  for (const method of ['getKakaoProfile', 'getNaverProfile', 'getGoogleProfile']) {
    service[method] = async () => profile;
  }
  const module = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: 'local-social-login-test-secret' })],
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
    users.length = accounts.length = refreshTokens.length = writes = 0;
    profile = {
      providerUserId: 'incoming-social-id', name: 'Incoming User',
      email: 'incoming@example.test', phone: '01012345678', birthDate: '1990-01-02',
    };
  };
  const seedUser = (id, data = {}) => {
    const user = { id, name: 'Existing User', email: `${id}@example.test`, phone: null,
      birthDate: null, status: 'ACTIVE', ...data };
    user.save = async () => { writes++; return user; };
    users.push(user);
    return user;
  };
  const snapshot = () => JSON.stringify({ users, accounts, refreshTokens, writes });
  const callback = async (provider, sessionId, status = 302, redirect = 'https://platform.example/profile') => {
    const forwarded = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'platform.example' };
    // The callback only counts in the browser that started the login.
    const started = await http.get(`/auth/${provider}`)
      .query({ redirect }).set(forwarded).expect(302);
    const state = new URL(started.headers.location).searchParams.get('state');
    const cookies = [started.headers['set-cookie'][0].split(';')[0]];
    if (sessionId) cookies.push(`access_token=${jwt.sign({ sub: sessionId })}`);
    return http.get(`/auth/${provider}/callback`).query({ code: 'fixture-code', state })
      .set(forwarded).set('Cookie', cookies.join('; ')).expect(status);
  };
  // The used state cookie is cleared, but no session may be issued.
  const assertNoSession = (response, message) => assert.ok(
    !(response.headers['set-cookie'] ?? []).some(cookie => /^(access|refresh)_token=/.test(cookie)), message);
  const assertSession = (response, userId) => {
    assert.equal(response.headers.location, 'https://platform.example/profile');
    const cookies = response.headers['set-cookie'];
    const access = cookies.find(cookie => cookie.startsWith('access_token='));
    assert.equal(jwt.verify(decodeURIComponent(access.split(';')[0].slice('access_token='.length))).sub, userId);
    assert.equal(refreshTokens.at(-1).userId, userId);
  };

  for (const provider of ['kakao', 'naver', 'google']) {
    // Reproduce the incident: another social identity arrives with an existing session.
    reset();
    const sessionUser = seedUser('session-user');
    const original = JSON.stringify(sessionUser);
    const response = await callback(provider, sessionUser.id);
    assert.equal(JSON.stringify(sessionUser), original, `${provider}: session user's profile must remain untouched`);
    assert.equal(users.length, 2);
    assert.equal(accounts.length, 1);
    const newUser = users[1];
    assert.equal(newUser.email, profile.email);
    assert.equal(newUser.phone, profile.phone);
    assert.equal(newUser.birthDate, profile.birthDate);
    assert.equal(accounts[0].userId, newUser.id);
    assert.equal(accounts[0].provider, provider);
    assert.equal(accounts[0].providerUserId, profile.providerUserId);
    assertSession(response, newUser.id);

    // An existing social login switches to its owner even if a different session is present.
    reset();
    const other = seedUser('session-user');
    const owner = seedUser('social-owner', { email: profile.email });
    accounts.push({ provider, providerUserId: profile.providerUserId, userId: owner.id });
    const previous = JSON.stringify(other);
    assertSession(await callback(provider, other.id), owner.id);
    assert.equal(JSON.stringify(other), previous);
    assert.equal(users.length, 2);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].userId, owner.id);
  }

  // Withdrawn or blocked owners cannot come back through an existing social link.
  for (const status of ['WITHDRAWN', 'BLOCKED']) {
    for (const provider of ['kakao', 'naver', 'google']) {
      reset();
      const owner = seedUser('inactive-owner', { status });
      accounts.push({ provider, providerUserId: profile.providerUserId, userId: owner.id });
      const before = snapshot();
      const response = await callback(provider, undefined, 401);
      assertNoSession(response, `${status}/${provider}: no session cookie`);
      assert.equal(snapshot(), before, `${status}/${provider}: rejection must not issue tokens or modify data`);
    }
  }

  // Preserve users that already have several social identities linked.
  reset();
  const legacy = seedUser('legacy-user', { email: profile.email, phone: '01087654321', birthDate: '1980-03-04' });
  for (const provider of ['kakao', 'naver', 'google']) {
    accounts.push({ provider, providerUserId: profile.providerUserId, userId: legacy.id });
  }
  const originalLinks = JSON.stringify(accounts);
  for (const provider of ['kakao', 'naver', 'google']) assertSession(await callback(provider), legacy.id);
  assert.equal(JSON.stringify(accounts), originalLinks);
  assert.equal(users.length, 1);
  assert.equal(legacy.phone, '01087654321');
  assert.equal(legacy.birthDate, '1980-03-04');

  // Neither matching email, CI nor phone may turn a new social identity into an account link.
  // The browser goes back to the login page it started from, which names the way in.
  const loginPage = 'https://platform.example/login?client_id=shop&state=a%2Bb';
  for (const conflict of ['email', 'ci', 'email-with-different-ci', 'phone', 'unverified-phone', 'blocked-phone']) {
    reset();
    seedUser('existing-user', conflict === 'ci' ? { ci: 'shared-ci' }
      : conflict.endsWith('phone') ? { phone: profile.phone, phoneVerified: conflict === 'phone',
        status: conflict === 'blocked-phone' ? 'BLOCKED' : 'ACTIVE' }
      : { email: profile.email });
    accounts.push({ provider: 'kakao', providerUserId: 'other-id', userId: 'existing-user' });
    if (conflict === 'ci') profile.ci = 'shared-ci';
    if (conflict === 'email-with-different-ci') profile.ci = 'new-ci';
    const before = snapshot();
    const response = await callback('naver', 'existing-user', 302, loginPage);
    const back = new URL(response.headers.location);
    assert.equal(back.origin + back.pathname, 'https://platform.example/login');
    assert.deepEqual(Object.fromEntries(back.searchParams),
      { client_id: 'shop', state: 'a+b', social_error: 'exists', methods: 'kakao' });
    assertNoSession(response);
    assert.equal(snapshot(), before, `${conflict}: rejection must not modify users or links`);
  }

  // Members without a social account are pointed to email, or to SMS when that is all they have.
  for (const [data, methods] of [
    [{ loginEmail: 'a@example.test', phoneVerified: true }, 'email'],
    [{ phoneVerified: true }, 'sms'],
    [{ metadata: { memberImports: [{ source: 'hapbbi', action: 'create' }] } }, 'sms'],
    [{ phoneVerified: false }, ''],
  ]) {
    reset();
    seedUser('existing-user', { phone: profile.phone, ...data });
    const back = new URL((await callback('kakao')).headers.location);
    assert.equal(back.pathname, '/login');
    assert.equal(back.searchParams.get('methods'), methods);
    assert.equal(users.length, 1);
  }

  // New Google users with no phone, birthday or email can still enter profile completion.
  reset();
  profile = { providerUserId: 'minimal-google-id' };
  assertSession(await callback('google'), users[0].id);
  assert.equal(users[0].name, '');
  assert.equal(users[0].phoneVerified, false);
  console.log('Social login: all 3 providers ignore unrelated sessions; existing links preserved; withdrawn/blocked owners rejected; same email/CI/phone rejected with a pointer to the existing login; new signup passed.');
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
