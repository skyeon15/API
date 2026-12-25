// 약관 조회, 문서 합치기, 마케팅 수신 동의, authorize 의 수신 동의 관문을 실제 HTTP 로 확인한다.
// 문서는 저장소의 apps/api/legal 을 그대로 읽고, DB 는 메모리 대역이다(네트워크·DB 없음).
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
const output = mkdtempSync(path.join(root, '.verify-legal-'));
let app;
try {
  execFileSync(process.execPath, [
    require.resolve('typescript/lib/tsc.js'),
    '-p', 'apps/api/tsconfig.build.json',
    '--outDir', output,
    '--incremental', 'false',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  // LegalDocumentsService 는 process.cwd()/legal 을 읽는다
  process.chdir(path.join(root, 'apps/api'));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);
  const { AuthController } = await compiled('auth/auth.controller.js');
  const { AuthService } = await compiled('auth/auth.service.js');
  const { OauthClient } = await compiled('auth/entities/oauth-client.entity.js');
  const { LegalController } = await compiled('legal/legal.controller.js');
  const { LegalDocumentsService } = await compiled('legal/legal-documents.service.js');
  const { LegalConsentsService } = await compiled('legal/legal-consents.service.js');
  const { LegalConsent } = await compiled('legal/entities/legal-consent.entity.js');
  const { MarketingConsent } = await compiled('legal/entities/marketing-consent.entity.js');
  const { CONFIG } = await compiled('common/constants.js');
  CONFIG.WEB_URL = 'https://platform.example';

  const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
  const marketingRows = [];
  let tick = 0;
  const newestFirst = (rows) => [...rows].sort((a, b) => b.createdAt - a.createdAt);
  const marketingRepo = {
    create: (row) => row,
    save: async (row) => {
      const saved = { ...row, createdAt: new Date(Date.now() + ++tick) };
      marketingRows.push(saved);
      return saved;
    },
    find: async ({ where }) => newestFirst(marketingRows.filter((r) => matches(r, where))),
    findOne: async ({ where }) => newestFirst(marketingRows.filter((r) => matches(r, where)))[0] ?? null,
  };

  // 유니크(userId, service, document, version) + ON CONFLICT DO NOTHING 의 대역
  const consentRows = [];
  const consentRepo = {
    createQueryBuilder: () => {
      let values;
      const qb = {
        insert: () => qb, values: (v) => { values = v; return qb; }, orIgnore: () => qb,
        execute: async () => {
          for (const row of values) {
            const key = ({ userId, service, document, version }) => [userId, service, document, version].join();
            if (!consentRows.some((r) => key(r) === key(row))) consentRows.push(row);
          }
        },
      };
      return qb;
    },
  };

  const module = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: 'local-test-only-secret' })],
    controllers: [AuthController, LegalController],
    providers: [
      LegalDocumentsService,
      LegalConsentsService,
      { provide: getRepositoryToken(LegalConsent), useValue: consentRepo },
      { provide: getRepositoryToken(MarketingConsent), useValue: marketingRepo },
      { provide: getRepositoryToken(OauthClient), useValue: {} },
      { provide: AuthService, useValue: { authorize: async () => 'issued-code' } },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.use(cookieParser());
  await app.init();
  const http = request(app.getHttpServer());
  const jwt = module.get(JwtService);
  const session = `access_token=${jwt.sign({ sub: 'user-1' })}`;
  const ssoToken = `access_token=${jwt.sign({ sub: 'user-1', typ: 'sso', aud: 'park050', scope: 'openid' })}`;

  // ── 문서 조회(공개) ────────────────────────────────────────────────
  const list = await http.get('/legal/documents').expect(200);
  const ids = list.body.services.map((s) => s.id);
  for (const id of ['platform', 'bbforest-shop', 'hapbbi', 'park050', 'eke-bot']) {
    assert.ok(ids.includes(id), `목록에 ${id} 가 있어야 한다`);
  }
  for (const service of list.body.services) {
    for (const doc of service.documents) {
      const res = await http.get(`/legal/documents/${service.id}/${doc.id}`).expect(200);
      // 합쳐진 문서는 현행판이 대상 문서다
      if (doc.merged) assert.equal(res.body.service.id, doc.mergedInto.service);
      else assert.equal(res.body.version, doc.currentVersion);
      assert.ok(res.body.markdown.length > 100, `${service.id}/${doc.id} 본문`);
      assert.ok(!/email-protection|\[object Object\]/.test(res.body.markdown));
      // 공통 값(legal/common.json)이 채워져 나간다 — 지난 판·예고판도 `{{…}}` 가 남으면 안 된다
      for (const { version } of doc.versions) {
        const past = await http
          .get(`/legal/documents/${service.id}/${doc.id}?version=${version}`)
          .expect(200);
        assert.ok(!past.body.markdown.includes('{{'), `${service.id}/${doc.id}/${version} 공통 값`);
      }
    }
  }
  const platformPrivacy = await http.get('/legal/documents/platform/privacy').expect(200);
  assert.match(platformPrivacy.body.markdown, /^파란대나무숲\(주\)/);
  assert.match(platformPrivacy.body.markdown, /개인정보침해신고센터/);
  // 번역본: 지난 판은 번역본이 그대로 열리고, 통합본은 번역본이 없어 한국어 원본이 나온다
  const en = await http.get('/legal/documents/bbforest-shop/privacy?version=2026-10-05&locale=en').expect(200);
  assert.equal(en.body.locale, 'en');
  assert.match(en.body.markdown, /Personal Information Protection Act/);
  const noTranslation = await http.get('/legal/documents/park050/privacy?locale=en').expect(200);
  assert.equal(noTranslation.body.locale, 'ko', '번역본이 없으면 한국어 원본');
  await http.get('/legal/documents/platform/nope').expect(404);
  await http.get('/legal/documents/platform/terms?version=1999-01-01').expect(404);

  // ── 동의 관문 ──────────────────────────────────────────────────────
  const authorize = (clientId, cookie) => {
    const req = http.get('/auth/authorize').query({
      client_id: clientId, redirect_uri: 'https://svc.example/cb', response_type: 'code',
      scope: 'openid profile', state: 'st4te',
    });
    return cookie ? req.set('Cookie', cookie) : req;
  };
  const loggedOut = await authorize('park050').expect(302);
  assert.match(loggedOut.headers.location, /^https:\/\/platform\.example\/login\?/);

  const gated = await authorize('park050', session).expect(302);
  const gateUrl = new URL(gated.headers.location);
  assert.equal(gateUrl.origin + gateUrl.pathname, 'https://platform.example/consent');
  assert.equal(gateUrl.searchParams.get('client_id'), 'park050');
  assert.equal(gateUrl.searchParams.get('state'), 'st4te');

  await http.get('/legal/consents').expect(401);
  await http.get('/legal/consents').set('Cookie', ssoToken).expect(401);

  // 관문이 묻는 것은 마케팅 수신 동의 한 가지다(약관 기록이 없다고 멈춰 세우지 않는다)
  const before = await http.get('/legal/consents?service=park050').set('Cookie', session).expect(200);
  assert.equal(before.body.pending, undefined);
  assert.equal(before.body.marketingPrompt.service, 'park050');
  assert.deepEqual(before.body.marketing, []);

  // ── 약관·방침 동의 기록 ────────────────────────────────────────────
  const consent = (body, cookie = session) => http.post('/legal/consents').set('Cookie', cookie)
    .set('User-Agent', 'verify-agent').send(body);
  const shown = [{ service: 'platform', document: 'terms' }, { service: 'park050', document: 'privacy' }];
  await http.post('/legal/consents').send({ documents: shown, method: 'login' }).expect(401);
  await consent({ documents: shown, method: 'login' }, ssoToken).expect(401);
  for (const body of [
    {}, { documents: [], method: 'login' }, { documents: shown }, { documents: shown, method: 'nope' },
    { documents: [null], method: 'login' }, { documents: 'terms', method: 'login' },
    { documents: Array(11).fill(shown[0]), method: 'login' },
  ]) await consent(body).expect(400);
  await consent({ documents: [...shown, { service: 'platform', document: 'nope' }], method: 'login' }).expect(404);
  assert.equal(consentRows.length, 0, '거절된 요청은 아무것도 적지 않는다');

  // 판은 화면이 보낸 값이 아니라 서버의 현행판이고, 합쳐진 방침은 실제 문서로 적는다
  await consent({
    documents: [{ ...shown[0], version: '1999-01-01', kind: 'x', userId: 'user-9' }, shown[1]], method: 'sso_connect',
  }).expect(201);
  const currentOf = (service, id) => list.body.services.find((s) => s.id === service)
    .documents.find((d) => d.id === id).currentVersion;
  assert.deepEqual(consentRows.map((r) => [r.userId, r.service, r.document, r.version, r.kind, r.method, r.userAgent]), [
    ['user-1', 'platform', 'terms', currentOf('platform', 'terms'), 'agree', 'sso_connect', 'verify-agent'],
    ['user-1', 'platform', 'privacy', currentOf('platform', 'privacy'), 'notice', 'sso_connect', 'verify-agent'],
  ]);
  // 같은 판은 처음 기록이 남고, 서비스 전용 약관만 늘어난다
  await consent({ documents: [...shown, { service: 'hapbbi', document: 'terms' }], method: 'login' }).expect(201);
  assert.deepEqual(consentRows.map((r) => [r.service, r.document, r.method]), [
    ['platform', 'terms', 'sso_connect'], ['platform', 'privacy', 'sso_connect'], ['hapbbi', 'terms', 'login'],
  ]);


  await http.post('/legal/marketing').set('Cookie', session)
    .send({ service: 'park050', agreed: true, method: 'nope' }).expect(400);
  assert.equal(marketingRows.length, 0, '거절된 요청은 아무것도 적지 않는다');
  await http.post('/legal/marketing').set('Cookie', session).set('User-Agent', 'verify-agent')
    .send({ service: 'park050', agreed: true, method: 'sso_connect' }).expect(201);
  assert.equal(marketingRows.length, 1);
  assert.equal(marketingRows[0].userAgent, 'verify-agent');

  const passed = await authorize('park050', session).expect(302);
  assert.equal(passed.headers.location, 'https://svc.example/cb?code=issued-code&state=st4te');

  // 수신 동의를 받는 다른 서비스에 처음 가면 그 서비스 것만 다시 묻는다
  assert.match((await authorize('bbforest-shop', session).expect(302)).headers.location, /\/consent\?/);

  // 수신 동의를 받지 않는 서비스와 목록에 없는 서비스는 처음 온 회원도 그대로 지나간다
  const other = `access_token=${jwt.sign({ sub: 'user-2' })}`;
  for (const clientId of ['hapbbi', 'eke-bot', 'ririring']) {
    const res = await authorize(clientId, other).expect(302);
    assert.match(res.headers.location, /^https:\/\/svc\.example\/cb\?code=/, clientId);
  }
  const otherState = await http.get('/legal/consents?service=hapbbi').set('Cookie', other).expect(200);
  assert.equal(otherState.body.marketingPrompt, null);

  // ── 마케팅 수신 동의 ───────────────────────────────────────────────
  const after = await http.get('/legal/consents?service=park050').set('Cookie', session).expect(200);
  assert.equal(after.body.marketingPrompt, null, '이미 답한 수신 동의는 다시 묻지 않는다');
  assert.deepEqual(after.body.marketing.map((m) => [m.service, m.agreed]), [['park050', true]]);

  const off = await http.post('/legal/marketing').set('Cookie', session)
    .send({ service: 'park050', agreed: false }).expect(201);
  assert.equal(off.body.agreed, false);
  await http.post('/legal/marketing').set('Cookie', session)
    .send({ service: 'park050', agreed: false }).expect(201);
  assert.equal(marketingRows.length, 2, '같은 상태를 다시 보내면 이력이 늘지 않는다');
  assert.deepEqual(marketingRows.map((r) => [r.agreed, r.method]), [[true, 'sso_connect'], [false, 'settings']]);
  await http.post('/legal/marketing').set('Cookie', session)
    .send({ service: 'hapbbi', agreed: true }).expect(400);
  await http.post('/legal/marketing').set('Cookie', ssoToken)
    .send({ service: 'park050', agreed: true }).expect(401);

  // ── 문서 합치기(mergedInto) ────────────────────────────────────────
  const docs = module.get(LegalDocumentsService);
  const summaryOf = async (serviceId, docId) =>
    (await http.get('/legal/documents').expect(200)).body.services
      .find((s) => s.id === serviceId).documents.find((d) => d.id === docId);
  const mergeAt = (await summaryOf('park050', 'privacy')).mergedInto;
  assert.deepEqual(
    { service: mergeAt.service, document: mergeAt.document },
    { service: 'platform', document: 'privacy' },
  );
  const realToday = docs.today.bind(docs);
  const dayBefore = new Date(new Date(`${mergeAt.since}T00:00:00Z`).getTime() - 86400000)
    .toISOString().slice(0, 10);
  try {
    // 통합 전날: 서비스 문서가 아직 제 본문이다
    docs.today = () => dayBefore;
    assert.equal((await summaryOf('park050', 'privacy')).merged, false);
    const own = await http.get('/legal/documents/park050/privacy').expect(200);
    assert.equal(own.body.service.id, 'park050');
    // 통합 시행일: 서비스 문서의 현행판이 통합본이고, 지난 판은 판 번호로 계속 열린다
    docs.today = () => mergeAt.since;
    assert.equal((await summaryOf('park050', 'privacy')).merged, true);
    const unified = await http.get('/legal/documents/platform/privacy').expect(200);
    assert.equal(unified.body.version, mergeAt.since);
    for (const serviceId of ['park050', 'bbforest-shop', 'hapbbi', 'eke-bot']) {
      const res = await http.get(`/legal/documents/${serviceId}/privacy`).expect(200);
      assert.equal(res.body.service.id, 'platform', serviceId);
      assert.equal(res.body.markdown, unified.body.markdown, serviceId);
    }
    const old = await http.get(`/legal/documents/park050/privacy?version=${own.body.version}`).expect(200);
    assert.equal(old.body.markdown, own.body.markdown);
  } finally {
    docs.today = realToday;
  }

  console.log('verify-legal: ok');
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
