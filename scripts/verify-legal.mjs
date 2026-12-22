// 약관 조회, 동의 기록, 마케팅 수신 동의, authorize 의 동의 관문을 실제 HTTP 로 확인한다.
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
  const consentRows = [];
  const consentRepo = {
    find: async ({ where }) => consentRows.filter((r) => matches(r, where)),
    createQueryBuilder: () => {
      let values = [];
      const qb = {
        insert: () => qb,
        values: (rows) => ((values = rows), qb),
        orIgnore: () => qb,
        execute: async () => {
          for (const row of values) {
            const { userId, service, document, version } = row;
            if (!consentRows.some((r) => matches(r, { userId, service, document, version }))) {
              consentRows.push({ ...row, createdAt: new Date() });
            }
          }
        },
      };
      return qb;
    },
  };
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
      assert.equal(res.body.version, doc.currentVersion);
      assert.ok(res.body.markdown.length > 100, `${service.id}/${doc.id} 본문`);
      assert.ok(!/email-protection|\[object Object\]/.test(res.body.markdown));
    }
  }
  const en = await http.get('/legal/documents/bbforest-shop/privacy?locale=en').expect(200);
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

  const before = await http.get('/legal/consents?service=park050').set('Cookie', session).expect(200);
  assert.deepEqual(
    before.body.pending.map((d) => `${d.service}/${d.document}`).sort(),
    ['park050/privacy', 'platform/privacy', 'platform/terms'],
  );
  assert.equal(before.body.marketingPrompt.service, 'park050');

  const toDocs = (pending) => pending.map((d) => ({ service: d.service, id: d.document, version: d.version }));
  await http.post('/legal/consents').set('Cookie', ssoToken)
    .send({ method: 'sso_connect', documents: toDocs(before.body.pending) }).expect(401);
  await http.post('/legal/consents').set('Cookie', session)
    .send({ method: 'nope', documents: toDocs(before.body.pending) }).expect(400);
  await http.post('/legal/consents').set('Cookie', session)
    .send({ method: 'sso_connect', documents: [{ service: 'platform', id: 'terms', version: '1999-01-01' }] })
    .expect(404);
  assert.equal(consentRows.length, 0, '거절된 요청은 아무것도 적지 않는다');

  await http.post('/legal/consents').set('Cookie', session).set('User-Agent', 'verify-agent')
    .send({
      method: 'sso_connect',
      documents: toDocs(before.body.pending),
      marketing: { service: 'park050', agreed: true },
    }).expect(201);
  assert.equal(consentRows.length, 3);
  assert.ok(consentRows.every((r) => r.userId === 'user-1' && r.method === 'sso_connect' && r.userAgent === 'verify-agent'));
  assert.equal(consentRows.find((r) => r.document === 'terms').kind, 'agree');
  assert.equal(consentRows.find((r) => r.service === 'park050').kind, 'notice');

  // 같은 판을 다시 보내도 처음 기록이 그대로다
  await http.post('/legal/consents').set('Cookie', session)
    .send({ method: 'sso_connect', documents: toDocs(before.body.pending) }).expect(201);
  assert.equal(consentRows.length, 3);

  const passed = await authorize('park050', session).expect(302);
  assert.equal(passed.headers.location, 'https://svc.example/cb?code=issued-code&state=st4te');

  // 다른 서비스에 처음 가면 그 서비스 문서만 다시 받는다
  const shop = await http.get('/legal/consents?service=bbforest-shop').set('Cookie', session).expect(200);
  assert.deepEqual(shop.body.pending.map((d) => `${d.service}/${d.document}`), ['bbforest-shop/privacy']);
  assert.match((await authorize('bbforest-shop', session).expect(302)).headers.location, /\/consent\?/);

  // 자기 화면에서 동의를 받는 서비스와 목록에 없는 서비스는 묻지 않는다
  for (const clientId of ['hapbbi', 'ririring']) {
    const res = await authorize(clientId, session).expect(302);
    assert.match(res.headers.location, /^https:\/\/svc\.example\/cb\?code=/, clientId);
  }
  // …플랫폼 문서에 동의한 적 없는 회원은 그런 서비스라도 플랫폼 문서를 먼저 받는다
  const other = `access_token=${jwt.sign({ sub: 'user-2' })}`;
  assert.match((await authorize('hapbbi', other).expect(302)).headers.location, /\/consent\?/);
  const otherPending = await http.get('/legal/consents?service=hapbbi').set('Cookie', other).expect(200);
  assert.deepEqual(
    otherPending.body.pending.map((d) => `${d.service}/${d.document}`).sort(),
    ['platform/privacy', 'platform/terms'],
  );
  assert.equal(otherPending.body.marketingPrompt, null);

  // ── 마케팅 수신 동의 ───────────────────────────────────────────────
  const after = await http.get('/legal/consents?service=park050').set('Cookie', session).expect(200);
  assert.equal(after.body.pending.length, 0);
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

  console.log('verify-legal: ok');
} finally {
  await app?.close();
  rmSync(output, { recursive: true, force: true });
}
