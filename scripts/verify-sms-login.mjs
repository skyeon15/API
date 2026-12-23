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
  const none = (await signIn('01099990000', 404)).response.body.message;
  const count = async () => Number((await seedSource.query('SELECT count(*) FROM users'))[0].count);
  const total = await count();
  await signIn('01099990001', 404);
  assert.equal(await count(), total, '신규 가입을 시키지 않는다');

  // 대상 밖의 미확인 회원은 없는 것과 같다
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
    assert.equal((await signIn(phone, 404)).response.body.message, none);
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
  assert.match((await signIn('01055550001', 403)).response.body.message, /관리자/);
  assert.equal((await row(admin)).phoneVerified, false);
  passed('회원: 0명 안내(가입 없음), 미확인 번호 제외, 중복 번호 거절, 정지·탈퇴 401, 관리자 403');

  // 발송 응답은 회원 상태와 무관하게 같다
  const shapes = new Set();
  for (const phone of ['01011110001', '01099990000', '01022220001', '01033330001', '01044440001', '01055550001']) {
    await reset();
    const { response } = await send(client(), phone);
    shapes.add(JSON.stringify([response.status, { ...response.body, challengeId: response.body.challengeId.length }]));
  }
  assert.equal(shapes.size, 1);
  passed('발송 응답: 가입·중복·정지·관리자 여부가 드러나지 않는다');

  // ── 이관 뒤 번호 변경 ──
  {
    const id = await member({ phone: '01066660001', metadata: imported() });
    const browser = client();
    browser.jar.set('access_token', jwt.sign({ sub: id }));
    await call(browser, 'patch', '/auth/me', { phone: '010-6666-0001', company: '회사' }, 200); // 같은 번호는 변경이 아니다
    assert.equal((await row(id)).metadata.phoneChangedAt, undefined);
    await call(browser, 'patch', '/auth/me', { phone: '010-6666-0002', metadata: { memberImports: [] }, phoneVerified: true }, 200);
    let after = await row(id);
    assert.deepEqual([after.phone, after.phoneVerified], ['01066660002', false]);
    assert.ok(after.metadata.phoneChangedAt);
    assert.equal(after.metadata.memberImports.length, 1, '이관 표식은 남는다');
    await signIn('01066660002', 404); // 새로 적은 번호의 주인은 들어가지 못한다
    await call(browser, 'patch', '/auth/me', { phone: '010-6666-0001' }, 200);
    await signIn('01066660001', 404); // 되돌려 적어도 본인이 적은 번호다
    // metadata 가 비어 있던 회원과, 문자로 확인한 뒤 번호를 바꾼 회원
    const plain = await member({ phone: '01066660003', verified: true });
    browser.jar.set('access_token', jwt.sign({ sub: plain }));
    await call(browser, 'patch', '/auth/me', { phone: '010-6666-0004' }, 200);
    after = await row(plain);
    assert.equal(after.phoneVerified, false);
    assert.ok(after.metadata.phoneChangedAt);
    await signIn('01066660004', 404);
  }
  passed('번호 변경: 이관 회원이 번호를 고치면 표식은 남고 문자 로그인 대상에서 빠진다');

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
