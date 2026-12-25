// 국내 휴대폰 문자 로그인 검증. 격리 PostgreSQL·Redis(Docker)에 실제 마이그레이션을 올리고 AppModule 전체를 띄운다.
// 🔴 문자는 보내지 않는다 — axios 어댑터를 대역으로 바꿔 알리고 요청을 가로채고, 그 밖의 외부 호출은 실패시킨다.
// 요청·외부 호출 로그에 번호와 코드가 남지 않는지 보려고 본 시험을 자식 프로세스로 돌려 출력을 검사한다.
// 실행: node scripts/verify-sms-login.mjs
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');

if (process.argv[2] !== '--child') {
  const child = spawnSync(process.execPath, [self, '--child'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const lines = child.stdout.split('\n').filter((line) => line.startsWith('✔ '));
  console.log(lines.join('\n'));
  if (child.status !== 0) {
    console.error(child.stderr.slice(-6000) || child.stdout.slice(-6000));
    process.exit(1);
  }
  // 로그 한 건 단위로 나눈다. /auth/me 는 본인 정보를 그대로 주고받는 별개 기능이라 뺀다
  const entries = `${child.stdout}\n${child.stderr}`.split(/\n(?=\S)/).filter((entry) => !entry.includes('"/auth/me"'));
  const logged = (pattern) => entries.some((entry) => pattern.test(entry));
  assert.ok(logged(/auth\/sms\/request/), '요청 로그가 켜져 있어야 이 검사가 뜻이 있다');
  assert.ok(logged(/apis\.aligo\.in\/send/), '외부 호출 로그가 켜져 있어야 이 검사가 뜻이 있다');
  // 무작위 16진 문자열 속 숫자는 번호로 보지 않는다
  assert.ok(!logged(/(?<![0-9a-z])01[016789]-?\d{3,4}-?\d{4}(?![0-9a-z])/), '로그에 전화번호가 남았다');
  assert.ok(!logged(/인증번호 \d{6}|"?code"?: "?\d{6}/), '로그에 인증번호가 남았다');
  assert.ok(logged(/sso\/phone-login\/signup/), '서비스용 문자 로그인 요청도 기록되어야 한다');
  assert.ok(!logged(/"?(binding|signupTicket|challengeId)"?: "?[a-f0-9]{64}/), '로그에 요청 묶음 값이나 가입표가 남았다');
  assert.ok(!logged(/plan-secret|cGxhbi/), '로그에 서비스 시크릿이 남았다');
  assert.ok(!logged(/aligo-test-key/), '로그에 알리고 키가 남았다');
  console.log('✔ 로그: 요청·외부 호출 기록에 번호·코드·알리고 키가 남지 않는다');
  console.log('문자 로그인 검증 통과. 실제 문자는 보내지 않았다.');
  process.exit(0);
}

const { default: axios } = await import('axios');
const { default: cookieParser } = await import('cookie-parser');
const { default: request } = await import('supertest');
const { Test } = await import('@nestjs/testing');
const { DataSource } = await import('typeorm');
const { Redis } = await import('ioredis');

const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-sms-login-'));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const pg = `pds-sms-test-pg-${process.pid}`;
const redisName = `pds-sms-test-redis-${process.pid}`;
const retry = async (fn) => {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (error) { if (i >= 240) throw error; await sleep(250); }
  }
};
const passed = (text) => console.log(`✔ ${text}`);
const origin = 'https://platform.example';

let app, redis, seedSource, failed;
try {
  docker('run', '-d', '--rm', '--name', pg, '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=t', '-e', 'POSTGRES_DB=pds', '-p', '127.0.0.1::5432', 'postgres:17-alpine');
  docker('run', '-d', '--rm', '--name', redisName, '-p', '127.0.0.1::6379', 'redis:7-alpine');
  const portOf = (name, port) => docker('port', name, String(port)).split(':').at(-1);
  // 🔴 개발과 운영이 DB 를 함께 쓴다. 주변 환경변수가 무엇이든 여기서 만든 격리 DB 만 본다.
  Object.assign(process.env, {
    API_DB_HOST: '127.0.0.1', API_DB_PORT: portOf(pg, 5432), API_DB_NAME: 'pds', API_DB_USER: 'postgres', API_DB_PASSWORD: 't',
    API_REDIS_HOST: '127.0.0.1', API_REDIS_PORT: portOf(redisName, 6379), API_REDIS_USERNAME: '', API_REDIS_PASSWORD: '', API_REDIS_DB: '0',
    API_REDIS_PREFIX: 'sms-test:', API_JWT_SECRET: 'sms-test-secret-at-least-32-characters!', API_EMAIL_OTP_SECRET: '',
    API_STRIPE_SECRET_KEY: 'sk_test_unused', API_WEB_URL: origin, API_NODE_ENV: 'production',
    API_ALIGO_API_KEY: 'aligo-test-key', API_ALIGO_USER_ID: 'aligo-test-user', API_ALIGO_SENDER: '0212345678',
    API_TURNSTILE_SITE_KEY: '', API_TURNSTILE_SECRET_KEY: '', API_SMS_OTP_HOURLY_LIMIT: '',
  });

  execFileSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p', 'apps/api/tsconfig.build.json',
    '--outDir', output, '--incremental', 'false'], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);

  await retry(() => docker('exec', pg, 'psql', '-U', 'postgres', '-d', 'pds', '-h', '127.0.0.1', '-tAc', 'select 1'));
  await retry(() => docker('exec', redisName, 'redis-cli', 'ping'));
  seedSource = new DataSource({
    type: 'postgres', host: '127.0.0.1', port: Number(process.env.API_DB_PORT), username: 'postgres', password: 't', database: 'pds',
  });
  await seedSource.initialize();
  await seedSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');

  // ── 외부 호출 대역 ──
  const { setupAxiosLogger } = await compiled('common/axios-logger.js');
  setupAxiosLogger(); // main.ts 와 같다
  const sent = [];
  let delivery = () => ({ result_code: '1', message: 'success', msg_id: '1', success_cnt: 1, error_cnt: 0 });
  axios.defaults.adapter = async (config) => {
    assert.equal(config.url, 'https://apis.aligo.in/send/', '알리고 문자 말고는 부르지 않는다');
    const form = new URLSearchParams(config.data);
    sent.push({
      to: form.get('receiver'), text: form.get('msg'), type: form.get('msg_type'), key: form.get('key'),
      user: form.get('user_id'), sender: form.get('sender'), code: form.get('msg').match(/인증번호 (\d{6})/)[1],
    });
    return { data: await delivery(), status: 200, statusText: 'OK', headers: {}, config };
  };
  let human = () => { throw new Error('사람 확인이 꺼져 있는데 불렀다'); };
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    return new Response(JSON.stringify(await human()));
  };

  process.chdir(path.join(root, 'apps/api')); // 약관 원본(legal/)을 읽는다
  const { AppModule } = await compiled('app.module.js');
  const { clientIpMiddleware } = await compiled('common/utils/client-ip.util.js');
  const { JwtService } = await import('@nestjs/jwt');
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = module.createNestApplication({ rawBody: true });
  app.set('trust proxy', true);
  app.use(clientIpMiddleware);
  app.use(cookieParser());
  const { Logger } = await import('nestjs-pino');
  app.useLogger(app.get(Logger)); // 외부 호출 로그까지 운영과 같은 길로 내보낸다
  await app.init();
  const http = request(app.getHttpServer());
  const jwt = new JwtService({ secret: process.env.API_JWT_SECRET });
  redis = new Redis({ host: '127.0.0.1', port: Number(process.env.API_REDIS_PORT), keyPrefix: 'sms-test:' });

  // ── 도우미 ──
  const reset = () => redis.flushdb();
  const forget = async (pattern) => {
    for (const key of await redis.keys(`sms-test:sms-auth:${pattern}`)) await redis.del(key.replace('sms-test:', ''));
  };
  const client = (ip = '192.0.2.1') => ({ jar: new Map(), ip });
  async function call(browser, method, url, body, expected, headers = {}) {
    let req = http[method](url).set({ Origin: origin, 'X-Forwarded-For': browser.ip, ...headers })
      .set('Cookie', [...browser.jar].map(([k, v]) => `${k}=${v}`));
    const response = await (body === undefined ? req : req.send(body));
    assert.equal(response.status, expected, `${method} ${url} → ${response.status} ${response.body?.message ?? ''}`);
    for (const cookie of response.headers['set-cookie'] || []) {
      const [name, value] = cookie.split(';')[0].split('=');
      if (value) browser.jar.set(name, value); else browser.jar.delete(name);
    }
    return response;
  }
  async function send(browser, phone, expected = 201) {
    const before = sent.length;
    const response = await call(browser, 'post', '/auth/sms/request', { loginPhone: phone }, expected);
    if (expected !== 201) return response;
    assert.equal(sent.length, before + 1);
    return { response, payload: { loginPhone: phone, challengeId: response.body.challengeId, code: sent.at(-1).code } };
  }
  const verify = (browser, payload, expected = 201) => call(browser, 'post', '/auth/sms/verify', payload, expected);
  const other = (code) => (code === '000000' ? '000001' : '000000');
  let serial = 0;
  async function member({ phone, verified = false, status = 'ACTIVE', roles = '{USER}', metadata = null, loginEmail = null }) {
    const [row] = await seedSource.query(
      `INSERT INTO users (name, nickname, email, phone, "phoneVerified", status, roles, metadata, "loginEmail")
       VALUES ('회원', '회원', $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [`m${++serial}@example.test`, phone, verified, status, roles, metadata && JSON.stringify(metadata), loginEmail]);
    return row.id;
  }
  const row = async (id) => (await seedSource.query('SELECT * FROM users WHERE id = $1', [id]))[0];
  const imported = (extra = {}) => ({ memberImports: [{ source: 'hapbbi', batchId: 'b', externalId: 1, action: 'create', ...extra }] });
  /** 새 브라우저로 코드를 받아 확인까지 하고, 로그인됐는지 여부가 응답과 맞는지 본다 */
  async function signIn(phone, expected = 201) {
    await reset();
    const browser = client();
    const { payload } = await send(browser, phone);
    const response = await verify(browser, payload, expected);
    assert.equal(browser.jar.has('access_token'), expected === 201);
    return { browser, response, userId: expected === 201 ? jwt.verify(browser.jar.get('access_token')).sub : null };
  }

  // ── 정상 로그인 ──
  assert.deepEqual((await http.get('/auth/sms/status').expect(200)).body, { enabled: true, turnstileSiteKey: null });
  const alice = await member({ phone: '01011110001', verified: true });
  const imp = await member({ phone: '01011110002', metadata: imported() });
  {
    const browser = client();
    const { response, payload } = await send(browser, ' +82 10-1111-0001 ');
    assert.deepEqual(Object.keys(response.body).sort(), ['challengeId', 'expiresIn', 'retryAfter']);
    assert.equal(response.headers['cache-control'], 'no-store');
    const sms = sent.at(-1);
    assert.deepEqual([sms.to, sms.type, sms.key, sms.user, sms.sender],
      ['01011110001', 'SMS', 'aligo-test-key', 'aligo-test-user', '0212345678']);
    assert.ok([...sms.text].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0) <= 90, '단문 한도 90바이트를 넘는다');
    await verify(client(), payload, 400); // 요청한 브라우저에 묶인다
    await verify(browser, { ...payload, code: other(payload.code) }, 400);
    await verify(browser, { ...payload, loginPhone: '01011110002' }, 400); // 다른 번호로 바꿔 넣지 못한다
    const done = await verify(browser, { ...payload, loginPhone: '010-1111-0001' });
    assert.equal(jwt.verify(browser.jar.get('access_token')).sub, alice);
    for (const name of ['access_token', 'refresh_token']) {
      const cookie = done.headers['set-cookie'].find((c) => c.startsWith(`${name}=`));
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Secure/);
      assert.doesNotMatch(cookie, /Max-Age|Expires/);
    }
    await verify(browser, payload, 400); // 1회용
  }
  {
    // 약관 동의 기록: 실제 표에 한 번만 적히고 다시 보내도 처음 기록이 남는다
    const { browser } = await signIn('01011110001');
    const documents = [{ service: 'platform', document: 'terms' }, { service: 'park050', document: 'privacy' }];
    await call(browser, 'post', '/legal/consents', { documents, method: 'login' }, 201);
    const consents = () => seedSource.query('SELECT * FROM legal_consents WHERE "userId" = $1 ORDER BY document', [alice]);
    const first = await consents();
    assert.deepEqual(first.map((r) => [r.service, r.document, r.method, r.ip]),
      [['platform', 'privacy', 'login', '192.0.2.1'], ['platform', 'terms', 'login', '192.0.2.1']]);
    await call(browser, 'post', '/legal/consents', { documents, method: 'signup' }, 201);
    assert.deepEqual(await consents(), first);
  }
  const importedLogin = await signIn('01011110002');
  assert.equal(importedLogin.userId, imp);
  assert.equal((await row(imp)).phoneVerified, true, '확인된 번호로 올린다');
  assert.equal((await row(imp)).metadata.memberImports.length, 1);
  passed('정상 로그인: 번호 형식 통일, 브라우저·번호 묶음, 오답 거절, 1회용, 세션 쿠키, 이관 회원 번호 확인');

  // ── 코드 수명 ──
  await reset();
  {
    let browser = client();
    let { payload } = await send(browser, '01011110001');
    const parallel = await Promise.all([1, 2].map(() => http.post('/auth/sms/verify').set('Origin', origin)
      .set('Cookie', [...browser.jar].map(([k, v]) => `${k}=${v}`)).send(payload)));
    assert.deepEqual(parallel.map((r) => r.status).sort(), [201, 400]);

    await reset();
    ({ payload } = await send(browser = client(), '01011110001'));
    for (let i = 0; i < 5; i++) await verify(browser, { ...payload, code: other(payload.code) }, 400);
    await verify(browser, payload, 400);

    await reset();
    ({ payload } = await send(browser = client(), '01011110001'));
    await redis.expire(`sms-auth:challenge:${payload.challengeId}`, -1);
    await verify(browser, payload, 400);

    await reset();
    const old = (await send(browser = client(), '01011110001')).payload;
    const wait = await send(browser, '01011110001', 429);
    assert.ok(wait.body.retryAfter > 0 && wait.body.retryAfter <= 60);
    await forget('cooldown:*');
    const latest = (await send(browser, '01011110001')).payload;
    await verify(browser, old, 400);
    await verify(browser, latest);

    // 문자 코드와 이메일 코드는 서로 통하지 않는다
    await reset();
    ({ payload } = await send(browser = client(), '01011110001'));
    browser.jar.set('email_login_challenge', browser.jar.get('sms_login_challenge'));
    await call(browser, 'post', '/auth/email/verify', { email: 'a@example.test', challengeId: payload.challengeId, code: payload.code },
      503); // 이 시험에서는 메일 발송 설정이 없다
    await verify(browser, { ...payload, code: [payload.code] }, 400);
    await verify(browser, { ...payload, challengeId: { $ne: 1 } }, 400);
  }
  passed('코드: 동시 사용 1건만 성공, 5회 오답 잠금, 만료, 재발송 간격, 새 코드가 옛 코드를 대체');

  // ── 번호 형식 ──
  await reset();
  {
    const before = sent.length;
    for (const phone of ['+14155550123', '+81 90-1234-5678', '02-1234-5678', '070-4138-3114', '1588-1234', '0101234', '', undefined, null,
      ['01011110001'], { $ne: 1 }, 1011110001, `01011110001${' '.repeat(50)}`]) {
      const response = await send(client(), phone, 400);
      assert.match(response.body.message, /해외 번호는 소셜 계정이나 이메일/);
    }
    assert.equal(sent.length, before);
    assert.equal((await redis.keys('*')).length, 0, '거절한 번호는 한도를 쓰지 않는다');
  }
  passed('번호: 해외·유선·잘못된 번호는 문자를 보내지 않고 안내와 함께 거절');

  // ── 회원 찾기 ──
  // 번호를 쓰는 계정이 하나도 없으면 가입시킨다. 이름 등은 /register 가 받는다
  const count = async () => Number((await seedSource.query('SELECT count(*) FROM users'))[0].count);
  const total = await count();
  {
    const { browser, userId } = await signIn('01099990000');
    let created = await row(userId);
    assert.deepEqual([created.phone, created.phoneVerified, created.name, created.email, created.loginEmail, created.status],
      ['01099990000', true, '', null, null, 'ACTIVE']);
    assert.equal((await signIn('01099990000')).userId, userId, '다시 들어오면 같은 회원이다');
    assert.equal(await count(), total + 1);
    // /register 는 번호를 E.164 로 보낸다. 같은 번호면 확인 상태가 남는다
    const form = { name: '새회원', nickname: '', email: 'new@example.test', birthDate: '1990-01-01', gender: 'U' };
    await call(browser, 'patch', '/auth/me', { ...form, phone: '+821099990000' }, 200);
    created = await row(userId);
    assert.deepEqual([created.name, created.nickname, created.phoneVerified], ['새회원', '새회원', true]);
    await call(browser, 'post', '/auth/refresh', {}, 201);
    // 새 번호를 확인해야 바뀐다. 거절되면 다른 칸도 저장하지 않는다
    const refused = await call(browser, 'patch', '/auth/me', { ...form, name: '바뀜', phone: '+821099990002' }, 409);
    assert.equal(refused.body.code, 'PHONE_VERIFICATION_REQUIRED');
    assert.match((await call(browser, 'patch', '/auth/me', { phone: '+14155550123' }, 400)).body.message, /국내 휴대폰/);
    created = await row(userId);
    assert.deepEqual([created.phone, created.phoneVerified, created.name], ['01099990000', true, '새회원']);
  }

  // 확인되지 않은 번호의 계정만 있으면 들여보내지도 새로 가입시키지도 않는다
  const outsiders = {
    '01022220001': {},
    '01022220002': { metadata: imported({ action: 'linked' }) }, // 이관이 번호를 옮긴 회원이 아니다
    '01022220003': { metadata: imported({ action: 'match' }) },
    '01022220004': { metadata: imported({ source: 'other' }) },
    '01022220005': { metadata: { memberImports: 'broken' } },
    '01022220006': { metadata: { ...imported(), phoneChangedAt: '2026-12-24T00:00:00Z' } },
  };
  for (const [phone, data] of Object.entries(outsiders)) {
    const id = await member({ phone, ...data });
    const before = await count();
    assert.match((await signIn(phone, 404)).response.body.message, /확인된 번호가 아니라/);
    assert.equal(await count(), before);
    assert.equal((await row(id)).phoneVerified, false);
  }
  // 미확인 회원이 같은 번호를 적어 두어도 확인된 주인의 로그인을 막지 못한다
  await member({ phone: '01011110001' });
  assert.equal((await signIn('01011110001')).userId, alice);

  // 같은 번호의 대상 회원이 둘이면 아무도 고르지 않는다
  const twins = [await member({ phone: '01033330001', verified: true }), await member({ phone: '01033330001', metadata: imported() })];
  assert.match((await signIn('01033330001', 409)).response.body.message, /여러 개/);
  assert.equal((await row(twins[1])).phoneVerified, false);

  // 정지·탈퇴 회원은 기존 로그인과 같은 401. 병합된 옛 계정이 남아 있으면 살아 있는 쪽으로 들어간다
  await member({ phone: '01044440001', verified: true, status: 'BLOCKED' });
  await member({ phone: '01044440002', verified: true, status: 'WITHDRAWN' });
  for (const phone of ['01044440001', '01044440002']) {
    assert.equal((await signIn(phone, 401)).response.body.message, '로그인할 수 없는 계정입니다.');
  }
  await member({ phone: '01044440003', verified: true, status: 'WITHDRAWN', metadata: { mergedIntoUserId: alice } });
  const survivor = await member({ phone: '01044440003', verified: true });
  assert.equal((await signIn('01044440003')).userId, survivor);

  const admin = await member({ phone: '01055550001', metadata: imported(), roles: '{USER,ADMIN}' });
  assert.equal((await signIn('01055550001')).userId, admin, '관리자도 문자로 들어온다');
  assert.equal((await row(admin)).phoneVerified, true);
  passed('회원: 0명이면 가입, 미확인 번호 제외, 중복 번호 거절, 정지·탈퇴 401, 관리자 허용');

  // 발송 응답은 회원 상태와 무관하게 같다
  const shapes = new Set();
  for (const phone of ['01011110001', '01099990009', '01022220001', '01033330001', '01044440001', '01055550001']) {
    await reset();
    const { response } = await send(client(), phone);
    shapes.add(JSON.stringify([response.status, { ...response.body, challengeId: response.body.challengeId.length }]));
  }
  assert.equal(shapes.size, 1);
  passed('발송 응답: 가입·중복·정지·관리자 여부가 드러나지 않는다');

  // ── 번호를 직접 적는 경우 ──
  {
    const browser = client();
    // 이미 번호가 있으면 다른 로그인 수단이 있어도, 확인 전 번호여도 문자 확인 없이는 바뀌지 않는다
    const linked = await member({ phone: '01066660001', metadata: imported(), loginEmail: 'i1@example.test' });
    const social = await member({ phone: '01066660003' });
    await seedSource.query(`INSERT INTO user_social_accounts ("userId", provider, "providerUserId") VALUES ($1, 'kakao', 'k-phone')`, [social]);
    for (const id of [linked, social]) {
      browser.jar.set('access_token', jwt.sign({ sub: id }));
      const before = await row(id);
      await call(browser, 'patch', '/auth/me', { phone: before.phone, company: '회사' }, 200); // 같은 번호는 변경이 아니다
      const refused = await call(browser, 'patch', '/auth/me',
        { phone: '010-6666-0002', company: '바뀜', metadata: { memberImports: [] }, phoneVerified: true }, 409);
      assert.equal(refused.body.code, 'PHONE_VERIFICATION_REQUIRED');
      assert.match((await call(browser, 'patch', '/auth/me', { phone: '+14155550123' }, 400)).body.message, /국내 휴대폰/);
      const after = await row(id);
      assert.deepEqual([after.phone, after.company, after.phoneVerified, after.metadata], [before.phone, '회사', before.phoneVerified, before.metadata]);
    }
    // 비어 있던 번호는 해외 번호까지 바로 적을 수 있지만 확인된 번호가 아니다
    for (const phone of ['+14155550123', '01066660004']) {
      const id = await member({ phone: null, metadata: imported(), loginEmail: `first${phone.slice(-4)}@example.test` });
      browser.jar.set('access_token', jwt.sign({ sub: id }));
      await call(browser, 'patch', '/auth/me', { phone }, 200);
      const after = await row(id);
      assert.deepEqual([after.phone, after.phoneVerified, after.metadata.memberImports.length], [phone, false, 1]);
      assert.ok(after.metadata.phoneChangedAt);
    }
    await signIn('01066660004', 404); // 적은 번호의 주인은 들어가지 못한다
  }
  passed('직접 입력: 이미 적힌 번호는 누구도 확인 없이 못 바꾸고, 처음 적는 번호는 미확인으로 저장된다');

  // ── 문자 확인을 거친 번호 변경 ──
  {
    await reset();
    const id = await member({ phone: '01067770001', metadata: imported() });
    const session = (userId) => { const b = client(); b.jar.set('access_token', jwt.sign({ sub: userId })); return b; };
    const browser = session(id);
    const link = async (from, phone) => {
      const response = await call(from, 'post', '/auth/sms/link/request', { loginPhone: phone }, 201);
      return { loginPhone: phone, challengeId: response.body.challengeId, code: sent.at(-1).code };
    };
    const confirm = (from, payload, expected = 201) => call(from, 'post', '/auth/sms/link/verify', payload, expected);
    await call(client(), 'post', '/auth/sms/link/request', { loginPhone: '01067770002' }, 401);
    await call(browser, 'patch', '/auth/me', { phone: '010-6777-0002' }, 409);

    let payload = await link(browser, '010-6777-0002');
    assert.match(sent.at(-1).text, /번호 변경 인증번호/);
    assert.ok([...sent.at(-1).text].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0) <= 90);
    // 로그인 코드로도, 다른 회원의 세션으로도, 다른 번호로도 쓸 수 없다
    browser.jar.set('sms_login_challenge', browser.jar.get('sms_link_challenge'));
    await verify(browser, payload, 400);
    const thief = session(alice);
    thief.jar.set('sms_link_challenge', browser.jar.get('sms_link_challenge'));
    await confirm(thief, payload, 400);
    await confirm(browser, { ...payload, loginPhone: '01067770003' }, 400);
    assert.equal((await row(id)).phone, '01067770001');
    await confirm(browser, payload);
    let after = await row(id);
    assert.deepEqual([after.phone, after.phoneVerified, after.metadata.memberImports.length], ['01067770002', true, 1]);
    assert.ok(after.metadata.phoneChangedAt);
    await confirm(browser, payload, 400); // 1회용
    await call(browser, 'patch', '/auth/me', { phone: '010-6777-0002', company: '회사' }, 200); // 이어서 저장된다
    assert.equal((await signIn('01067770002')).userId, id, '새 번호로 다시 들어온다');

    // 다른 계정에 적힌 번호로는 바꾸지 못한다. 옛 번호는 비어 새로 가입할 수 있다
    await reset();
    payload = await link(browser, '01011110001');
    assert.match((await confirm(browser, payload, 409)).body.message, /다른 계정/);
    assert.equal((await row(id)).phone, '01067770002');
    assert.notEqual((await signIn('01067770001')).userId, id);

    // 정지된 회원은 바꾸지 못한다
    await reset();
    payload = await link(browser, '01067770004');
    await seedSource.query(`UPDATE users SET status = 'BLOCKED' WHERE id = $1`, [id]);
    await confirm(browser, payload, 401);
    assert.equal((await row(id)).phone, '01067770002');
  }
  passed('번호 변경: 새 번호 확인 뒤에만 변경, 용도·회원·번호 묶음, 중복 번호·정지 거절, 새 번호로 재로그인');

  // ── 세션 ──
  {
    const { browser, userId } = await signIn('01011110002');
    const token = () => seedSource.query('SELECT * FROM refresh_tokens WHERE token = $1', [browser.jar.get('refresh_token')]).then((r) => r[0]);
    const first = await token();
    const life = first.sessionExpiresAt.getTime() - Date.now();
    assert.ok(life > 59 * 60_000 && life <= 60 * 60_000, '이메일 로그인과 같은 1시간 세션');
    await call(browser, 'post', '/auth/refresh', {}, 201);
    assert.equal((await token()).sessionExpiresAt.getTime(), first.sessionExpiresAt.getTime(), '갱신해도 늘어나지 않는다');
    assert.equal((await call(browser, 'get', '/auth/me', undefined, 200)).body.id, userId);
    const replay = client();
    replay.jar.set('refresh_token', first.token);
    await call(replay, 'post', '/auth/refresh', {}, 401);

    // SSO: 문자로 연 세션으로 authorize 가 코드를 내준다
    await seedSource.query(`INSERT INTO oauth_clients ("clientId", "clientSecret", "clientName", "redirectUris", "autoGrant")
      VALUES ('sms-demo', 'secret', '데모', 'https://client.example/cb', true)`);
    const query = 'client_id=sms-demo&redirect_uri=https%3A%2F%2Fclient.example%2Fcb&response_type=code&scope=openid&state=a%2Bb';
    const toLogin = new URL((await call(client(), 'get', `/auth/authorize?${query}`, undefined, 302)).headers.location);
    assert.equal(toLogin.pathname, '/login');
    assert.equal(toLogin.searchParams.get('state'), 'a+b');
    const back = new URL((await call(browser, 'get', `/auth/authorize?${query}`, undefined, 302)).headers.location);
    assert.equal(back.origin, 'https://client.example');
    assert.equal(back.searchParams.get('state'), 'a+b');
    const tokens = await http.post('/auth/token').send({
      grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: 'sms-demo', client_secret: 'secret',
      redirect_uri: 'https://client.example/cb',
    }).expect(200);
    assert.equal(jwt.verify(tokens.body.accessToken).sub, userId);

    // 문자 수단은 «마지막 로그인 수단» 판정에 세지 않는다
    await seedSource.query(`INSERT INTO user_social_accounts ("userId", provider, "providerUserId") VALUES ($1, 'kakao', 'k1')`, [userId]);
    await call(browser, 'delete', '/auth/social/kakao', {}, 400);

    // 번호를 바꾸거나 정지되면 갱신이 끊긴다
    await seedSource.query(`UPDATE users SET status = 'BLOCKED' WHERE id = $1`, [userId]);
    await call(browser, 'post', '/auth/refresh', {}, 401);
    await seedSource.query(`UPDATE users SET status = 'ACTIVE', "phoneVerified" = false WHERE id = $1`, [userId]);
    await call(browser, 'post', '/auth/refresh', {}, 401);
  }
  passed('세션: 1시간 절대 만료, 갱신 회전, SSO authorize·토큰 교환, 마지막 수단 해제 거절, 정지·번호 변경 시 갱신 거절');

  // ── 서비스 서버용 문자 로그인(/sso/phone-login) ──
  {
    const LONG = '아주아주긴서비스이름입니다그래서잘려야합니다';
    await seedSource.query(`INSERT INTO oauth_clients ("clientId", "clientSecret", "clientName", "redirectUris", "autoGrant", "allowedScopes") VALUES
      ('plan', 'plan-secret', '햅삐플랜', 'https://plan.example/cb', true, 'openid,profile,email,phone'),
      ('other', 'other-secret', '${LONG}', 'https://other.example/cb', true, 'openid,profile'),
      ('consent', 'consent-secret', '동의필요', 'https://consent.example/cb', false, 'openid')`);
    const basic = (id, secret = `${id}-secret`) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
    const clientIp = '203.0.113.5';
    const api = async (action, body, expected = 200, authorization = basic('plan')) => {
      const response = await http.post(`/sso/phone-login/${action}`).set(authorization ? { Authorization: authorization } : {}).send(body);
      assert.equal(response.status, expected, `${action} → ${response.status} ${response.body?.message ?? ''}`);
      assert.equal(response.headers['set-cookie'], undefined, '세션을 만들지 않는다');
      if (expected === 200) assert.equal(response.headers['cache-control'], 'private, no-store');
      return response.body;
    };
    const start = async (loginPhone, auth) => {
      await reset();
      const { challengeId, binding, ...rest } = await api('request', { loginPhone, clientIp }, 200, auth);
      assert.deepEqual(rest, { expiresIn: 300, retryAfter: 60 });
      return { loginPhone, clientIp, challengeId, binding, code: sent.at(-1).code };
    };
    const login = async (phone, expected) => api('verify', await start(phone), expected);
    const grants = (id) => seedSource.query('SELECT "clientId", "grantedScopes", status FROM oauth_grants WHERE "userId" = $1', [id]);
    const sessions = async () => Number((await seedSource.query('SELECT count(*) FROM refresh_tokens'))[0].count);
    const openSessions = await sessions();

    // 인증·입력 확인은 문자를 보내기 전에 끝난다
    await reset();
    let before = sent.length;
    const ask = { loginPhone: '01011110001', clientIp };
    for (const action of ['request', 'verify', 'signup']) {
      await api(action, ask, 401, null);
      await api(action, ask, 401, basic('plan', 'wrong'));
      await api(action, ask, 403, basic('consent'));
    }
    for (const ip of [undefined, '', 'nope', ['203.0.113.5'], '203.0.113.5, 1.1.1.1']) await api('request', { ...ask, clientIp: ip }, 400);
    await api('request', { ...ask, loginPhone: '+14155550123' }, 400);
    assert.equal(sent.length, before);
    assert.equal((await redis.keys('*')).length, 0);

    // 발신 이름: 서비스 이름을 싣고 단문 한도를 지킨다
    const bytes = (text) => [...text].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
    await start('01011110001');
    assert.match(sent.at(-1).text, /^\[햅삐플랜\] 로그인 인증번호 \d{6}\n/);
    await start('01011110001', basic('other'));
    assert.match(sent.at(-1).text, /^\[아주아주긴서비스이름입\] 로그인/);
    assert.ok(bytes(sent.at(-1).text) <= 90);

    // 기존 회원: 동의를 기록하고 동의 범위 프로필만 준다
    let ticket = await start('01011110001');
    await api('verify', { ...ticket, binding: 'a'.repeat(64) }, 400);
    await api('verify', { ...ticket, code: other(ticket.code) }, 400);
    await api('verify', { ...ticket, loginPhone: '01011110002' }, 400);
    await api('verify', ticket, 400, basic('other')); // 다른 서비스가 쓰지 못한다
    const asBrowser = client();
    asBrowser.jar.set('sms_login_challenge', ticket.binding);
    await verify(asBrowser, ticket, 400); // 웹 로그인과도 섞이지 않는다
    const profile = await api('verify', ticket);
    assert.deepEqual(Object.keys(profile).sort(), ['birthdate', 'email', 'name', 'nickname', 'phone_number', 'picture', 'sub']);
    assert.deepEqual([profile.sub, profile.phone_number], [alice, '01011110001']);
    assert.deepEqual(await grants(alice), [{ clientId: 'plan', grantedScopes: 'openid,profile,email,phone', status: 'ACTIVE' }]);
    await api('verify', ticket, 400);
    const web = client(); // 웹에서 받은 코드도 서비스 쪽에서 통하지 않는다
    await reset();
    const webCode = (await send(web, '01011110001')).payload;
    await api('verify', { ...webCode, clientIp, binding: web.jar.get('sms_login_challenge') }, 400);
    const fresh = await member({ phone: '01012120001', metadata: imported() });
    assert.equal((await login('01012120001')).sub, fresh);
    assert.equal((await row(fresh)).phoneVerified, true);

    // 회원 규칙은 웹과 같다
    assert.equal((await login('01033330001', 409)).code, undefined);
    await login('01044440001', 401);
    await login('01044440002', 401);
    await login('01055550001');
    const typed = await member({ phone: '01012120002', loginEmail: 'typed@example.test' });
    await seedSource.query(`INSERT INTO user_social_accounts ("userId", provider, "providerUserId") VALUES ($1, 'naver', 'n-typed')`, [typed]);
    const exists = await login('01012120002', 409);
    assert.deepEqual([exists.code, exists.methods, exists.signupTicket], ['ACCOUNT_EXISTS', ['naver', 'email'], undefined]);
    assert.deepEqual(await grants(typed), []);

    // 가입표
    before = await count();
    const fresh1 = await login('01012130001');
    assert.deepEqual(Object.keys(fresh1).sort(), ['signupTicket', 'sub']);
    assert.equal(fresh1.sub, null);
    assert.equal(await count(), before, '확인만으로는 가입되지 않는다');
    const [key] = await redis.keys('sms-test:sms-auth:ticket:*');
    assert.ok(!key.includes(fresh1.signupTicket));
    const ttl = await redis.ttl(key.replace('sms-test:', ''));
    assert.ok(ttl > 590 && ttl <= 600);
    const join = { signupTicket: fresh1.signupTicket, name: ' 새 손님 ', birthDate: '1991-02-03', email: 'm1@example.test' };
    for (const bad of [{ name: '' }, { name: '  ' }, { name: ['x'] }, { name: 'x'.repeat(51) }, { birthDate: '1991-02-30' }, { birthDate: '19910203' }, { birthDate: '2999-01-01' }, { birthDate: {} }]) {
      await api('signup', { ...join, ...bad }, 400);
    }
    for (const bad of [undefined, 'a'.repeat(64), { $ne: 1 }]) await api('signup', { ...join, signupTicket: bad }, 400);
    await api('signup', join, 400, basic('other')); // 다른 서비스의 표는 쓰지도 없애지도 못한다
    const joined = await api('signup', { ...join, roles: ['ADMIN'], phone: '바꿔치기' });
    assert.deepEqual([joined.name, joined.birthdate, joined.phone_number, joined.email ?? null], ['새 손님', '1991-02-03', '01012130001', null]);
    const created = await row(joined.sub);
    assert.deepEqual([created.phone, created.phoneVerified, created.email, created.loginEmail, created.roles],
      ['01012130001', true, null, null, ['USER']], '확인되지 않은 이메일은 저장하지 않는다');
    assert.equal((await grants(joined.sub))[0].status, 'ACTIVE');
    await api('signup', join, 400); // 1회용
    assert.equal((await login('01012130001')).sub, joined.sub);
    assert.equal((await signIn('01012130001')).userId, joined.sub, '웹에서도 같은 회원이다');
    await seedSource.query(`DELETE FROM refresh_tokens WHERE "userId" = $1`, [joined.sub]);

    // 같은 표 둘, 같은 번호의 다른 표 둘 — 어느 쪽이든 회원은 하나만 생긴다
    const race = async (bodies) => (await Promise.all(bodies.map((body) => http.post('/sso/phone-login/signup')
      .set('Authorization', basic('plan')).send(body)))).map((r) => r.status).sort();
    const same = { name: '하나', signupTicket: (await login('01012130002')).signupTicket };
    assert.deepEqual(await race([same, same, same]), [200, 400, 400]);
    const first = (await login('01012130003')).signupTicket;
    const second = await start('01012130003'); // reset 이 표를 지우므로 두 번째 뒤에 되살린다
    const secondTicket = (await api('verify', second)).signupTicket;
    const [live] = await redis.keys('sms-test:sms-auth:ticket:*');
    assert.ok(live);
    const { SmsAuthService: Sms } = await compiled('auth/sms-auth.service.js');
    const extra = await app.get(Sms).issueSignupTicket({ clientId: 'plan', clientName: '' }, '01012130003');
    await api('signup', { name: '둘', signupTicket: first }, 400);
    assert.deepEqual(await race([{ name: '둘', signupTicket: secondTicket }, { name: '둘', signupTicket: extra }]), [200, 409]);
    for (const phone of ['01012130002', '01012130003']) {
      assert.equal(Number((await seedSource.query('SELECT count(*) FROM users WHERE phone = $1', [phone]))[0].count), 1);
    }
    // 표를 받은 사이 다른 회원이 그 번호를 적었다
    const late = (await login('01012130004')).signupTicket;
    await member({ phone: '01012130004' });
    assert.equal((await api('signup', { name: '늦음', signupTicket: late }, 409)).code, 'ACCOUNT_EXISTS');
    const expired = (await login('01012130005')).signupTicket;
    for (const k of await redis.keys('sms-test:sms-auth:ticket:*')) await redis.expire(k.replace('sms-test:', ''), -1);
    await api('signup', { name: '만료', signupTicket: expired }, 400);
    assert.equal(await sessions(), openSessions, '세션을 만들지 않는다');

    // 한도·미설정은 웹과 같다. 접속자 한도는 서비스가 알려 준 IP 로 센다
    await start('01011110001');
    assert.ok((await api('request', ask, 429)).retryAfter > 0);
    await reset();
    for (let i = 0; i < 20; i++) await api('request', { loginPhone: `0108877${String(i).padStart(4, '0')}`, clientIp });
    await api('request', { loginPhone: '01088779999', clientIp }, 429);
    await api('request', { loginPhone: '01088779999', clientIp: '203.0.113.6' });
    const saved = process.env.API_ALIGO_API_KEY;
    process.env.API_ALIGO_API_KEY = '';
    await api('request', { loginPhone: '01088779998', clientIp }, 503);
    process.env.API_ALIGO_API_KEY = saved;
  }
  passed('서비스 서버용: 인증·autoGrant, 서비스별 코드 분리, 회원 규칙, 가입표(1회용·서비스 묶음·만료), 동시 가입 1건, 이메일 미저장, 한도');

  // ── 발송 제한 ──
  await reset();
  {
    let n = 0;
    const fresh = () => client(`192.0.2.${(++n % 250) + 1}`);
    for (let i = 0; i < 5; i++) { await forget('cooldown:*'); await send(fresh(), '01077770001'); }
    await forget('cooldown:*');
    let before = sent.length;
    const hourly = await send(fresh(), '01077770001', 429); // 번호당 1시간 5건(접속자를 바꿔도)
    assert.ok(hourly.body.retryAfter > 60 && hourly.body.retryAfter <= 3600);
    await forget('send-sms:*');
    for (let i = 0; i < 5; i++) { await forget('cooldown:*'); await send(fresh(), '01077770001'); }
    await forget('send-sms:*');
    await forget('cooldown:*');
    const daily = await send(fresh(), '01077770001', 429); // 번호당 하루 10건
    assert.ok(daily.body.retryAfter > 3600 && daily.body.retryAfter <= 86400);
    await send(fresh(), '01077770002');
    assert.equal(sent.length, before + 6);

    await reset();
    const one = client('198.51.100.7');
    for (let i = 0; i < 20; i++) await send(one, `0108888${String(i).padStart(4, '0')}`);
    before = sent.length;
    await send(one, '01088889999', 429); // 접속자당 1시간 20건
    await call(one, 'post', '/auth/sms/request', { loginPhone: '01088889999' }, 429,
      { 'X-Forwarded-For': '203.0.113.9, 198.51.100.7', 'CF-Connecting-IP': '198.51.100.7' }); // 주소를 꾸며도 같다
    assert.equal(sent.length, before);

    await reset();
    process.env.API_SMS_OTP_HOURLY_LIMIT = '2';
    await send(fresh(), '01088880001');
    await send(fresh(), '01088880002');
    await send(fresh(), '01088880003', 429);
    process.env.API_SMS_OTP_HOURLY_LIMIT = '';

    await reset();
    const guesser = client();
    const { payload } = await send(guesser, '01011110001');
    for (let i = 0; i < 30; i++) await verify(guesser, { ...payload, challengeId: 'a'.repeat(64) }, 400);
    await verify(guesser, payload, 429);
  }
  passed('발송 제한: 번호별(시간·하루)·접속자별·전체 한도와 확인 횟수 제한');

  // ── 막기·장애 ──
  await reset();
  {
    const before = sent.length;
    const body = { loginPhone: '01011110001' };
    await call(client(), 'post', '/auth/sms/request', body, 403, { Origin: 'https://attacker.example' });
    await call(client(), 'post', '/auth/sms/request', body, 403, { 'Sec-Fetch-Site': 'cross-site' });
    await http.post('/auth/sms/request').set('Origin', origin).type('form').send(body).expect(400);
    process.env.API_TURNSTILE_SITE_KEY = 'site';
    process.env.API_TURNSTILE_SECRET_KEY = 'secret';
    assert.equal((await http.get('/auth/sms/status')).body.turnstileSiteKey, 'site');
    await call(client(), 'post', '/auth/sms/request', body, 400);
    const answer = { success: true, hostname: 'platform.example' };
    human = () => ({ ...answer, action: 'email-login' }); // 메일용 확인으로 문자를 못 보낸다
    await call(client(), 'post', '/auth/sms/request', { ...body, turnstileToken: 't' }, 400);
    human = () => { throw new Error('network down'); };
    await call(client(), 'post', '/auth/sms/request', { ...body, turnstileToken: 't' }, 503);
    assert.equal(sent.length, before);
    assert.equal((await redis.keys('*')).length, 0);
    human = () => ({ ...answer, action: 'sms-login' });
    await call(client(), 'post', '/auth/sms/request', { ...body, turnstileToken: 't' }, 201);
    process.env.API_TURNSTILE_SITE_KEY = process.env.API_TURNSTILE_SECRET_KEY = '';

    for (const failure of [
      () => ({ result_code: '-101', message: '인증오류입니다.' }), () => '<html>점검 중</html>', () => { throw new Error('timeout'); },
    ]) {
      await reset();
      delivery = failure;
      const response = await send(client(), '01011110001', 503);
      assert.match(response.body.message, /문자를 보내지 못했습니다/);
      assert.equal((await redis.keys('sms-test:sms-auth:challenge:*')).length, 0);
      assert.equal((await redis.keys('sms-test:sms-auth:cooldown:*')).length, 1, '실패해도 연달아 보내지 못한다');
    }
    delivery = () => ({ result_code: '1', message: 'success' });

    await reset();
    for (const name of ['API_ALIGO_API_KEY', 'API_ALIGO_USER_ID']) {
      const saved = process.env[name];
      process.env[name] = '';
      const calls = sent.length;
      assert.equal((await http.get('/auth/sms/status')).body.enabled, false);
      await send(client(), '01011110001', 503);
      assert.equal(sent.length, calls);
      process.env[name] = saved;
    }
    const { SmsAuthService } = await compiled('auth/sms-auth.service.js');
    const offline = redis.duplicate({ lazyConnect: true });
    const calls = sent.length;
    await assert.rejects(() => new SmsAuthService(offline, { sendSms: () => assert.fail() }).requestCode('01011110001', '127.0.0.1'),
      (error) => error.getStatus() === 503);
    offline.disconnect();
    assert.equal(sent.length, calls);
  }
  passed('막기·장애: 다른 출처, 사람 확인, 발송 실패, 미설정, Redis 장애 모두 거부');
} catch (error) {
  failed = error;
  console.error(error);
} finally {
  redis?.disconnect();
  await app?.close().catch(() => {});
  if (seedSource?.isInitialized) await seedSource.destroy();
  for (const name of [pg, redisName]) { try { docker('rm', '-f', name); } catch {} }
  if (path.dirname(output) === root && path.basename(output).startsWith('.verify-sms-login-')) {
    rmSync(output, { recursive: true, force: true });
  }
}
await sleep(500); // 로그 전송기(pino-pretty)가 남은 줄을 쓰게 둔다
process.exit(failed ? 1 : 0);
