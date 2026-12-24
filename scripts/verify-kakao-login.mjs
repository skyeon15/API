// Exercise the real HTTP redirects with fixtures, without social credentials or a database.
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
const output = mkdtempSync(path.join(root, '.verify-kakao-login-'));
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
  const { CONFIG } = await compiled('common/constants.js');
  CONFIG.KAKAO.CLIENT_ID = 'fixture-kakao-client';
  CONFIG.WEB_URL = 'https://platform.example';
  const profileCalls = [];
  const module = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: 'local-test-only-secret' })],
    controllers: [AuthController],
    providers: [
      {
        provide: AuthService,
        useValue: {
          getKakaoProfile: async (code, callbackUrl) => {
            profileCalls.push({ code, callbackUrl });
            return { providerUserId: 'fixture-kakao-user' };
          },
          findOrCreateSocialUser: async () => ({ id: 'fixture-user' }),
          issueRefreshToken: async () => 'fixture-refresh-token',
        },
      },
      { provide: getRepositoryToken(OauthClient), useValue: {} },
      // authorize 의 약관 동의 관문. 이 검증은 관문을 다루지 않으므로 «받을 문서 없음»으로 둔다
      { provide: LegalConsentsService, useValue: { marketingPromptFor: async () => null } },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.use(cookieParser());
  await app.init();
  const http = request(app.getHttpServer());
  const forwarded = {
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': 'platform.example',
  };
  const callbackUrl = 'https://platform.example/api/auth/kakao/callback';
  const scope = 'openid profile email phone address payment';

  const redirects = [
    undefined,
    'https://platform.example/profile',
    'https://platform.example/login?redirect=%2Fcheckout%3Fgift%3Dfixture%26country%3DJP&label=%EC%A6%9D%EC%A0%95%20%2B%20%25#login',
  ];
  for (const [locale, next] of [
    ['ko', '/tracker'],
    ['ko', '/checkout?gift=fixture&country=KR'],
    ['en', '/en/checkout?gift=fixture&country=US'],
    ['ja', '/ja/checkout?gift=fixture&country=JP'],
  ]) {
    const authorize = await http.get('/auth/authorize').query({
      client_id: 'fixture-store',
      redirect_uri: 'https://store.example/api/auth/callback',
      response_type: 'code',
      scope,
      state: `fixture-${locale}`,
    }).set(forwarded).expect(302);
    const login = new URL(authorize.headers.location);
    assert.equal(login.searchParams.get('scope'), scope);
    // Preserve the SSO query just as the login page's social button does.
    login.searchParams.set('redirect', next);
    redirects.push(login.toString());
  }

  for (const redirect of redirects) {
    const response = await http.get('/auth/kakao')
      .query(redirect ? { redirect } : {})
      .set({ ...forwarded, Origin: 'https://platform.example' })
      .expect(302);
    const kakao = new URL(response.headers.location);
    const expectedRedirect = redirect ?? 'https://platform.example/profile';
    assert.equal(kakao.origin + kakao.pathname, 'https://kauth.kakao.com/oauth/authorize');
    assert.equal(kakao.searchParams.get('client_id'), 'fixture-kakao-client');
    assert.equal(kakao.searchParams.get('redirect_uri'), callbackUrl);
    assert.equal(kakao.searchParams.get('response_type'), 'code');
    assert.equal(kakao.searchParams.get('scope'), null, 'SSO scope must not become Kakao consent');
    // The return address stays in this browser's signed cookie; Kakao only sees an opaque state.
    const [state, ...rest] = kakao.searchParams.getAll('state');
    assert.match(state, /^[0-9a-f]{32}$/);
    assert.equal(rest.length, 0);
    const stateCookie = response.headers['set-cookie'][0].split(';')[0];
    assert.deepEqual([...kakao.searchParams.keys()].sort(), [
      'client_id', 'redirect_uri', 'response_type', 'state',
    ]);
    const callback = await http.get('/auth/kakao/callback').query({
      code: 'fixture-code',
      state,
    }).set(forwarded).set('Cookie', stateCookie).expect(302);
    assert.equal(callback.headers.location, expectedRedirect);
    assert.equal(callback.headers['set-cookie'].filter(c => /^(access|refresh)_token=/.test(c)).length, 2);
  }
  assert.equal(profileCalls.length, redirects.length);
  assert.ok(profileCalls.every(call => call.code === 'fixture-code' && call.callbackUrl === callbackUrl));

  // Login CSRF: a callback this browser did not start must not sign anyone in, for any provider.
  for (const provider of ['kakao', 'naver', 'google']) {
    const begin = async (redirect) => {
      const res = await http.get(`/auth/${provider}`).query({ redirect }).set(forwarded).expect(302);
      return { state: new URL(res.headers.location).searchParams.get('state'), cookie: res.headers['set-cookie'][0].split(';')[0] };
    };
    const mine = await begin('https://platform.example/profile');
    const theirs = await begin('https://platform.example/profile');
    const otherProvider = provider === 'kakao' ? 'naver' : 'kakao';
    const before = profileCalls.length;
    for (const [route, state, cookie] of [
      [provider, theirs.state, undefined],
      [provider, theirs.state, mine.cookie],
      [provider, undefined, mine.cookie],
      [provider, mine.state, 'social_state=forged'],
      [otherProvider, mine.state, mine.cookie],
    ]) {
      const req = http.get(`/auth/${route}/callback`).query({ code: 'attacker-code', ...(state && { state }) }).set(forwarded);
      const res = await (cookie ? req.set('Cookie', cookie) : req).expect(302);
      assert.equal(res.headers.location, 'https://platform.example/login?social_error=expired');
      assert.ok(!(res.headers['set-cookie'] ?? []).some(c => c.startsWith('access_token=')));
    }
    assert.equal(profileCalls.length, before, 'a rejected callback must not reach the provider');
    // A rejected callback still returns to the login screen it started from, SSO query included, but never signs in.
    const sso = await begin(`https://platform.example/login?client_id=svc&redirect_uri=${encodeURIComponent('https://svc.example/cb')}&state=s1`);
    const jwt = app.get(JwtService);
    const { exp, iat, ...claims } = jwt.decode(sso.cookie.slice('social_state='.length));
    const expired = `social_state=${jwt.sign(claims, { expiresIn: -1 })}`;
    for (const [state, cookie] of [[sso.state, expired], [theirs.state, sso.cookie]]) {
      const res = await http.get(`/auth/${provider}/callback`).query({ code: 'c', state }).set(forwarded).set('Cookie', cookie).expect(302);
      const back = new URL(res.headers.location);
      assert.equal(back.origin + back.pathname, 'https://platform.example/login');
      assert.equal(back.searchParams.get('client_id'), 'svc');
      assert.equal(back.searchParams.get('state'), 's1');
      assert.equal(back.searchParams.get('social_error'), 'expired');
      assert.ok(!(res.headers['set-cookie'] ?? []).some(c => c.startsWith('access_token=')));
    }
    assert.equal(profileCalls.length, before);
    // Open redirect: anything outside the platform falls back to the profile page.
    for (const bad of ['https://evil.example/x', '//evil.example', '/\\evil.example', 'javascript:alert(1)',
      'https://platform.example.evil.example/', 'https://platform.example@evil.example/']) {
      const { cookie } = await begin(bad);
      const payload = JSON.parse(Buffer.from(cookie.split('.')[1], 'base64url'));
      assert.equal(payload.redirect, 'https://platform.example/profile', bad);
      assert.equal(payload.sub, undefined, 'the state token must not work as a session');
    }
  }
  console.log(`Kakao login: ${redirects.length} authorization/callback flows passed; SSO scope stays inside state.`);
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
