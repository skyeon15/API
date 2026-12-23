// 회원별 API 권한 검증. 격리 PostgreSQL·Redis(Docker)에 실제 마이그레이션을 올리고 AppModule 전체를 띄운다.
// 기존 키 이관, 권한 없는 회원·SSO 토큰·관리자 소유 키의 우회 시도, 권한 회수를 실제 HTTP 로 확인한다.
// 외부 호출(알리고·PayApp·Stripe)은 하지 않는다. 실행: node scripts/verify-api-grants.mjs
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DataSource } from 'typeorm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-api-grants-'));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const pg = `pds-grants-test-pg-${process.pid}`;
const redis = `pds-grants-test-redis-${process.pid}`;
const retry = async (fn) => {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (error) { if (i >= 240) throw error; await sleep(250); }
  }
};

let app, seedSource;
try {
  docker('run', '-d', '--rm', '--name', pg, '--tmpfs', '/var/lib/postgresql/data', '-e', 'POSTGRES_PASSWORD=t', '-e', 'POSTGRES_DB=pds', '-p', '127.0.0.1::5432', 'postgres:17-alpine');
  docker('run', '-d', '--rm', '--name', redis, '-p', '127.0.0.1::6379', 'redis:7-alpine');
  const portOf = (name, port) => docker('port', name, String(port)).split(':').at(-1);
  // 🔴 개발과 운영이 DB 를 함께 쓴다. 주변 환경변수가 무엇이든 여기서 만든 격리 DB 만 본다.
  Object.assign(process.env, {
    API_DB_HOST: '127.0.0.1', API_DB_PORT: portOf(pg, 5432), API_DB_NAME: 'pds', API_DB_USER: 'postgres', API_DB_PASSWORD: 't',
    API_REDIS_HOST: '127.0.0.1', API_REDIS_PORT: portOf(redis, 6379), API_REDIS_USERNAME: '', API_REDIS_PASSWORD: '', API_REDIS_DB: '0',
    API_JWT_SECRET: 'grants-test-secret-at-least-32-characters', API_STRIPE_SECRET_KEY: 'sk_test_unused', API_WEB_URL: 'https://platform.example',
  });

  execFileSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p', 'apps/api/tsconfig.build.json',
    '--outDir', output, '--incremental', 'false'], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);

  await retry(() => docker('exec', pg, 'psql', '-U', 'postgres', '-d', 'pds', '-h', '127.0.0.1', '-tAc', 'select 1'));
  // 이 마이그레이션 직전 상태를 만들고 기존 키를 심는다. 나머지는 앱이 부팅하며 스스로 올린다.
  const before = readdirSync(path.join(output, 'migrations')).filter((f) => f.endsWith('.js') && !f.startsWith('1800000000000'));
  seedSource = new DataSource({
    type: 'postgres', host: '127.0.0.1', port: Number(process.env.API_DB_PORT), username: 'postgres', password: 't', database: 'pds',
    migrations: before.map((f) => path.join(output, 'migrations', f)), migrationsTransactionMode: 'each',
  });
  await seedSource.initialize();
  await seedSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  await seedSource.runMigrations();

  const id = (n) => `30000000-0000-4000-8000-00000000000${n}`;
  const admin = id(1), member = id(2), partner = id(3), blocked = id(4);
  for (const [userId, roles, status] of [[admin, '{USER,ADMIN}', 'ACTIVE'], [member, '{USER}', 'ACTIVE'], [partner, '{USER}', 'ACTIVE'], [blocked, '{USER}', 'BLOCKED']]) {
    await seedSource.query('INSERT INTO users (id, name, email, roles, status) VALUES ($1, $2, $3, $4, $5)',
      [userId, `u${userId.at(-1)}`, `u${userId.at(-1)}@example.test`, roles, status]);
  }
  const seedKey = (key, userId, services, isActive = true) => seedSource.query(
    'INSERT INTO api_keys (key, name, "userId", "allowedServices", "isActive") VALUES ($1, $1, $2, $3, $4)', [key, userId, services, isActive]);
  await seedKey('admin-key', admin, ['alimtalk', 'payment', 'mail']);
  await seedKey('admin-old-key', admin, ['wrua', 'mail'], false);
  await seedKey('partner-key', partner, ['payment']);
  await seedKey('blocked-key', blocked, ['payment']);
  await seedKey('empty-key', member, []);

  process.chdir(path.join(root, 'apps/api')); // 약관 원본(legal/)을 읽는다
  const { AppModule } = await compiled('app.module.js');
  const { JwtService } = await import('@nestjs/jwt');
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = module.createNestApplication({ logger: ['error'], rawBody: true });
  app.use(cookieParser());
  await app.init();
  const http = request(app.getHttpServer());
  const jwt = new JwtService({ secret: 'grants-test-secret-at-least-32-characters' });
  const session = (sub) => `access_token=${jwt.sign({ sub })}`;
  const sso = (sub) => `access_token=${jwt.sign({ sub, typ: 'sso', aud: 'store', scope: 'openid' })}`;
  const call = (method, url, { cookie, key, body } = {}) => {
    let req = http[method](url);
    if (cookie) req = req.set('Cookie', cookie);
    if (key) req = req.set('Authorization', `Bearer ${key}`);
    return body === undefined ? req : req.send(body);
  };
  const granted = async (userId) => (await seedSource.query(
    'SELECT service FROM api_service_grants WHERE "userId" = $1 ORDER BY service', [userId])).map((row) => row.service);

  // 1) 이관: 기존 키(비활성 포함)의 서비스가 소유자 권한으로 옮겨지고 연동이 그대로 된다
  assert.deepEqual(await granted(admin), ['alimtalk', 'mail', 'payment', 'wrua']);
  assert.deepEqual(await granted(partner), ['payment']);
  assert.deepEqual(await granted(member), []);
  await call('get', '/profile/payments/transactions', { key: 'partner-key' }).expect(200);
  await call('get', '/alimtalk/channels', { key: 'admin-key' }).expect(200);
  await call('get', '/mail/webhooks', { key: 'admin-key' }).expect(200);
  await call('get', '/alimtalk/channels', { key: 'partner-key' }).expect(403);
  await call('get', '/profile/payments/transactions', { key: 'blocked-key' }).expect(403);

  // 2) 권한 없는 회원: 기본 기능은 되고 서비스용 기능은 403 (401 이면 웹이 로그아웃시킨다)
  const mine = { cookie: session(member) };
  for (const url of ['/profile/me', '/profile/api-keys', '/profile/api-services', '/profile/payments', '/profile/payments/transactions', '/auth/me']) {
    await call('get', url, mine).expect(200);
  }
  await call('post', '/sso/payments/methods', { ...mine, body: { clientId: 'none' } }).expect((res) => assert.notEqual(res.status, 403));
  for (const [method, url] of [
    ['get', '/alimtalk/channels'], ['get', '/alimtalk/templates/live'], ['post', '/alimtalk/send'], ['get', '/profile/sellers'],
    ['post', '/profile/sellers'], ['post', '/profile/payments/charge'], ['post', '/profile/payments/request'], ['get', '/profile/cash-receipts'],
    ['post', '/profile/stripe/charge'], ['post', '/profile/stripe/payment-intent'], ['get', '/service/stripe/webhooks'], ['post', '/service/stripe/webhooks'],
    ['post', '/sso/payments/charge'], ['get', '/auth/clients'], ['get', '/auth/api-grants'], ['put', '/auth/api-grants'],
  ]) await call(method, url, { ...mine, body: method === 'get' ? undefined : {} }).expect(403);

  // 3) 구매자가 자기 결제를 스스로 환불하지 못한다
  const [{ id: txId }] = await seedSource.query(`
    INSERT INTO payment_transactions ("userId", provider, "orderId", amount, "goodName", "buyerName", "buyerPhone", "payMethod", status, "stripePaymentIntentId")
    VALUES ($1, 'stripe', 'order-1', 1000, '상품', '구매자', '01000000000', 'payrequest', 'paid', 'pi_test') RETURNING id`, [member]);
  await call('post', `/profile/stripe/transactions/${txId}/refund`, { ...mine, body: {} }).expect(403);
  await call('post', `/profile/payments/transactions/${txId}/cancel`, { ...mine, body: {} }).expect(403);

  // 4) 키 권한은 스스로 켤 수 없다
  const created = (await call('post', '/profile/api-keys', { ...mine, body: { name: 'k' } }).expect(201)).body;
  const patch = (services, cookie = session(member)) => call('patch', `/profile/api-keys/${created.id}`, { cookie, body: { allowedServices: services } });
  await patch(['mail']).expect(403);
  await patch(['nope']).expect(400);
  await patch([{ mail: 1 }]).expect(400);
  await call('get', '/mail/webhooks', { key: created.key }).expect(403);
  // DB 값이 어긋나 키에만 켜져 있어도 막힌다
  await seedSource.query(`UPDATE api_keys SET "allowedServices" = '{mail}' WHERE id = $1`, [created.id]);
  await call('get', '/mail/webhooks', { key: created.key }).expect(403);
  await patch([]).expect(200);

  // 5) SSO 토큰은 쿠키로도, 자기 API 키와 함께 보내도 세션이 아니다
  for (const extra of [{}, { key: 'partner-key' }]) {
    for (const [method, url] of [['get', '/profile/me'], ['get', '/profile/api-keys'], ['post', '/profile/api-keys'], ['get', '/profile/api-services'], ['get', '/auth/clients']]) {
      await call(method, url, { cookie: sso(admin), ...extra, body: method === 'post' ? { name: 'x' } : undefined }).expect(401);
    }
  }
  assert.equal(Number((await seedSource.query('SELECT count(*) FROM api_keys WHERE "userId" = $1', [admin]))[0].count), 2);

  // 6) 관리자 소유 키로도 관리 기능은 열리지 않는다. 관리자 로그인으로는 열린다
  for (const url of ['/auth/clients', '/auth/api-grants', '/profile/api-keys']) {
    await call('get', url, { key: 'admin-key' }).expect(401);
    await call('get', url, { cookie: session(admin) }).expect(200);
  }

  // 7) 관리자가 열어 주면 그 서비스만 쓰고, 거두면 이미 발급된 키도 바로 막힌다
  const put = (body) => call('put', '/auth/api-grants', { cookie: session(admin), body });
  for (const bad of [undefined, {}, { services: ['mail'] }, { userId: '', services: ['mail'] }, { userId: null, email: null, services: ['mail'] },
    { userId: { a: 1 }, services: ['mail'] }, { email: 'none@example.test', services: ['mail'] }, { userId: member, services: ['nope'] }, { userId: member, services: 'mail' }]) {
    await put(bad).expect(400);
  }
  assert.deepEqual(await granted(admin), ['alimtalk', 'mail', 'payment', 'wrua'], '잘못된 요청이 다른 회원을 건드리면 안 된다');
  await put({ email: 'u2@example.test', services: ['mail', 'mail', 'alimtalk'] }).expect(200);
  assert.deepEqual((await call('get', '/profile/api-services', mine).expect(200)).body.sort(), ['alimtalk', 'mail']);
  await patch(['mail']).expect(200);
  await call('get', '/mail/webhooks', { key: created.key }).expect(200);
  await call('get', '/alimtalk/channels', { key: created.key }).expect(403);
  await call('get', '/alimtalk/channels', mine).expect(200);
  await patch(['mail', 'payment']).expect(403);

  // 8) 알림톡 권한이 있어도 남의 채널은 못 본다·못 바꾼다
  const channel = async (senderKey, owner) => (await seedSource.query(
    `INSERT INTO alimtalk_channels ("senderKey", "plusId", name, "categoryCode", "createdByUserId") VALUES ($1, '@x', $1, '001', $2) RETURNING id`, [senderKey, owner]))[0].id;
  const adminChannel = await channel('sender-admin', admin);
  await call('get', '/alimtalk/templates/live', mine).expect(200).expect((res) => assert.deepEqual(res.body.list, []));
  await call('get', `/alimtalk/templates/live?channelId=${adminChannel}`, mine).expect(404);
  await call('delete', `/alimtalk/templates/T1?type=kakao&channelId=${adminChannel}`, mine).expect((res) => assert.ok([400, 404].includes(res.status), String(res.status)));
  const memberChannel = await channel('sender-member', member);
  await call('patch', `/alimtalk/channels/${memberChannel}`, { ...mine, body: { id: adminChannel, senderKey: 'stolen', createdByUserId: admin, name: 'renamed' } }).expect(200);
  assert.deepEqual(await seedSource.query('SELECT id, "senderKey", name, "createdByUserId" FROM alimtalk_channels ORDER BY "senderKey"'), [
    { id: adminChannel, senderKey: 'sender-admin', name: 'sender-admin', createdByUserId: admin },
    { id: memberChannel, senderKey: 'sender-member', name: 'renamed', createdByUserId: member },
  ]);

  await put({ userId: member, services: ['alimtalk'] }).expect(200);
  await call('get', '/mail/webhooks', { key: created.key }).expect(403);
  await put({ userId: member, services: [] }).expect(200);
  assert.deepEqual(await granted(member), []);
  await call('get', '/alimtalk/channels', mine).expect(403);
  assert.deepEqual(await granted(admin), ['alimtalk', 'mail', 'payment', 'wrua']);

  console.log('API grants: backfill, member/SSO/admin-key bypass attempts, self-refund, key scoping, channel ownership and revocation passed.');
} finally {
  await app?.close().catch(() => {});
  await seedSource?.destroy().catch(() => {});
  for (const name of [pg, redis]) try { docker('rm', '-f', name); } catch { /* 이미 내려갔다 */ }
  rmSync(output, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
