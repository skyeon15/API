// Real HTTP and a real PostgreSQL table built by the actual migration.
// The Docker container is disposable, bound to localhost, and removed in finally.
// The mail provider and service callbacks are mocked: this test never sends mail
// or loads production secrets.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHmac, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import request from 'supertest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-mail-'));
const originalFetch = globalThis.fetch;
const container = 'pds-mail-test-pg-' + process.pid;
let app, database, started = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const webhookKey = Buffer.from('local-mail-webhook-signing-key');
process.env.API_RESEND_API_KEY = 're_local_test_key';
process.env.API_RESEND_WEBHOOK_SECRET = 'whsec_' + webhookKey.toString('base64');

try {
  execFileSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p',
    'apps/api/tsconfig.build.json', '--outDir', output, '--incremental', 'false'],
  { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = file => import(pathToFileURL(path.join(output, file)).href);
  const { MailMessage } = await compiled('mail/entities/mail-message.entity.js');
  const { MailService } = await compiled('mail/mail.service.js');
  const { MailController } = await compiled('mail/mail.controller.js');
  const { MailWebhookController } = await compiled('mail/mail-webhook.controller.js');
  const { MAIL_PROVIDER } = await compiled('mail/providers/mail-provider.js');
  const { ResendMailProvider } = await compiled('mail/providers/resend.provider.js');
  const { ServiceWebhookService } = await compiled('users/service-webhook.service.js');
  const { ServiceWebhook } = await compiled('users/entities/service-webhook.entity.js');
  const { ApiKey } = await compiled('admin/entities/api-key.entity.js');
  const { ApiServiceGrant } = await compiled('admin/entities/api-service-grant.entity.js');
  const { AddMailMessages1794000000000 } = await compiled('migrations/1794000000000-AddMailMessages.js');
  // Importing the module file catches circular-import failures that tsc cannot see.
  await compiled('mail/mail.module.js');

  docker(['run', '-d', '--rm', '--name', container, '--memory', '256m',
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=isolated-mail-test', 'postgres:17-alpine']);
  started = true;
  const port = Number(docker(['port', container, '5432']).split(':').at(-1));
  for (let attempt = 0; ; attempt++) {
    try { docker(['exec', container, 'pg_isready', '-h', '127.0.0.1']); break; }
    catch (error) { if (attempt >= 240) throw error; await sleep(250); }
  }
  database = new DataSource({
    type: 'postgres', host: '127.0.0.1', port, username: 'postgres',
    password: 'isolated-mail-test', database: 'postgres',
    entities: [MailMessage], synchronize: false, connectTimeoutMS: 1000,
  });
  for (let attempt = 0; ; attempt++) {
    try { await database.initialize(); break; }
    catch (error) { if (attempt >= 40) throw error; await sleep(250); }
  }
  await database.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  const runner = database.createQueryRunner();
  await new AddMailMessages1794000000000().up(runner);
  await runner.release();
  const messages = database.getRepository(MailMessage);

  // API keys and callback rows live in memory; only mail_messages needs the real schema.
  const owner = randomUUID(), other = randomUUID();
  const keys = [
    { key: 'mail-key', isActive: true, allowedServices: ['mail'], userId: owner },
    { key: 'other-mail-key', isActive: true, allowedServices: ['mail'], userId: other },
    { key: 'alimtalk-key', isActive: true, allowedServices: ['alimtalk'], userId: owner },
    { key: 'ungranted-key', isActive: true, allowedServices: ['mail'], userId: randomUUID() },
    { key: 'ownerless-key', isActive: true, allowedServices: ['mail'], userId: null },
  ];
  const grants = [owner, other].flatMap(userId => ['mail', 'alimtalk'].map(service => ({ userId, service })));
  const hooks = [];
  const match = where => row => Object.entries(where).every(([name, value]) => row[name] === value);
  const hookRepo = {
    create: value => value,
    save: async value => { const row = { id: randomUUID(), createdAt: new Date(), ...value }; hooks.push(row); return row; },
    find: async ({ where }) => hooks.filter(match(where)),
    findBy: async where => hooks.filter(match(where)),
    findOneBy: async where => hooks.find(match(where)) ?? null,
    remove: async row => { hooks.splice(hooks.indexOf(row), 1); },
    update: async (id, patch) => { Object.assign(hooks.find(row => row.id === id), patch); },
  };
  const module = await Test.createTestingModule({
    controllers: [MailController, MailWebhookController],
    providers: [
      MailService, ServiceWebhookService,
      { provide: MAIL_PROVIDER, useClass: ResendMailProvider },
      { provide: getRepositoryToken(MailMessage), useValue: messages },
      { provide: getRepositoryToken(ServiceWebhook), useValue: hookRepo },
      { provide: getRepositoryToken(ApiKey), useValue: { findOne: async ({ where }) => keys.find(match(where)) ?? null } },
      { provide: getRepositoryToken(ApiServiceGrant), useValue: { exists: async ({ where }) => grants.some(row => row.userId === where.userId && row.service === where.service) } },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false, rawBody: true });
  const { mailBodyParser } = await compiled('mail/mail-body-parser.js');
  app.use('/mail/send', mailBodyParser); // Same order as main.ts.
  await app.init();
  const http = request(app.getHttpServer());

  const provider = [], callbacks = [], remote = new Map();
  let delivery = 200;
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://service.example/')) {
      callbacks.push({ url, headers: init.headers, body: init.body });
      return new Response('{}');
    }
    assert.equal(init.headers.Authorization, 'Bearer re_local_test_key');
    if (init.method === 'POST') {
      assert.equal(url, 'https://api.resend.com/emails', 'No unexpected external requests');
      provider.push({ key: init.headers['Idempotency-Key'], body: JSON.parse(init.body) });
      if (delivery === 'timeout') throw new Error('Simulated timeout');
      if (delivery !== 200) return new Response(JSON.stringify({ message: 'Simulated rejection' }), { status: delivery });
      const id = randomUUID();
      remote.set(id, { id, last_event: 'sent', message_id: `<${id}@mail.example>` });
      return new Response(JSON.stringify({ id }));
    }
    assert.ok(url.startsWith('https://api.resend.com/emails/'), 'No unexpected external requests');
    const found = remote.get(decodeURIComponent(url.split('/').at(-1)));
    return new Response(JSON.stringify(found ?? { message: 'not found' }), { status: found ? 200 : 404 });
  };
  const send = (body, expected = 201, key = 'mail-key') =>
    http.post('/mail/send').set('Authorization', 'Bearer ' + key).send(body).expect(expected);
  const get = (id, expected = 200, key = 'mail-key') =>
    http.get('/mail/messages/' + id).set('Authorization', 'Bearer ' + key).expect(expected);
  const mail = { from: 'Test <no-reply@example.test>', to: 'user@example.test', subject: 'Hello', text: 'Body' };

  await http.post('/mail/send').send(mail).expect(401);
  await send(mail, 401, 'unknown-key');
  await send(mail, 403, 'alimtalk-key');
  await send(mail, 403, 'ownerless-key');
  await send(mail, 403, 'ungranted-key'); // The key enables mail but its owner was never granted it.
  for (const bad of [{ ...mail, to: [] }, { ...mail, text: undefined }, { ...mail, from: 'not-an-address' },
    { ...mail, subject: 'Injected\r\nBcc: x@example.test' }, { ...mail, to: Array(51).fill('a@example.test') },
    { ...mail, headers: { 'X-Test': 'a\nb' } }]) await send(bad, 400);
  assert.equal(provider.length, 0, 'Rejected requests never reach the provider');
  console.log('Access: API key with the mail service only; malformed requests are refused before sending.');

  const first = (await send({
    ...mail, to: ['a@example.test', 'b@example.test'], cc: 'c@example.test', replyTo: 'reply@example.test',
    html: '<p>Body</p>', headers: { 'In-Reply-To': '<parent@example.test>' }, idempotencyKey: 'order-1',
    attachments: [{ filename: 'logo.png', content: Buffer.alloc(300_000, 1).toString('base64'), contentId: 'logo' }],
  })).body;
  assert.equal(first.status, 'accepted');
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'error', 'id', 'lastEventAt', 'messageId', 'sentAt', 'status']);
  assert.equal(provider[0].key, `${owner}/order-1`);
  assert.deepEqual(provider[0].body.to, ['a@example.test', 'b@example.test']);
  assert.deepEqual(provider[0].body.reply_to, ['reply@example.test']);
  assert.equal(provider[0].body.attachments[0].content_id, 'logo');
  assert.equal(provider[0].body.headers['In-Reply-To'], '<parent@example.test>');
  let row = await messages.findOneByOrFail({ id: first.id });
  assert.equal(row.attachments[0].size, 300_000);
  assert.ok(!JSON.stringify(first).includes(row.providerId), 'The provider id stays inside the platform');

  const repeated = (await send({ ...mail, idempotencyKey: 'order-1' })).body;
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.duplicated, true);
  assert.equal(provider.length, 1, 'A repeated key is not sent again');
  // The same key from another service is a different mail.
  assert.notEqual((await send({ ...mail, idempotencyKey: 'order-1' }, 201, 'other-mail-key')).body.id, first.id);
  assert.equal(provider.at(-1).key, `${other}/order-1`);
  const byHeader = () => http.post('/mail/send').set({ Authorization: 'Bearer mail-key', 'Idempotency-Key': 'header-1' }).send(mail).expect(201);
  assert.equal((await byHeader()).body.id, (await byHeader()).body.id, 'The key may also come as a header');
  assert.equal(provider.at(-1).key, `${owner}/header-1`);
  console.log('Sending: provider mapping, large attachments, and per-service idempotency passed.');

  delivery = 422;
  const rejected = (await send({ ...mail, idempotencyKey: 'order-2' }, 422)).body;
  assert.equal(rejected.status, 'failed');
  delivery = 503;
  assert.equal((await send({ ...mail, idempotencyKey: 'order-2' }, 502)).body.id, rejected.id);
  delivery = 'timeout';
  assert.equal((await send({ ...mail, idempotencyKey: 'order-2' }, 502)).body.status, 'uncertain');
  delivery = 200;
  const retried = (await send({ ...mail, idempotencyKey: 'order-2' })).body;
  assert.equal(retried.id, rejected.id, 'A retry reuses the record');
  assert.equal(new Set(provider.slice(-4).map(call => call.key)).size, 1, 'Retries reuse the provider key');
  const saved = process.env.API_RESEND_API_KEY;
  delete process.env.API_RESEND_API_KEY;
  await send(mail, 503);
  process.env.API_RESEND_API_KEY = saved;
  console.log('Failures: 422 means not sent, 502/503 mean uncertain, and retries cannot double-send.');

  const secret = (await send({ ...mail, text: 'code 123456', storeContent: false })).body;
  assert.equal((await get(secret.id)).body.text, null);
  let view = (await get(first.id)).body;
  assert.equal(view.html, '<p>Body</p>');
  assert.deepEqual(view.to, ['a@example.test', 'b@example.test']);
  assert.equal(view.messageId, `<${row.providerId}@mail.example>`, 'Message-ID is captured on lookup');
  await get(first.id, 404, 'other-mail-key');
  await get('not-a-uuid', 404);
  const legacyId = randomUUID();
  remote.set(legacyId, { id: legacyId, last_event: 'delivered', to: ['old@example.test'], subject: 'Old', text: 'Old body', created_at: '2026-01-01T00:00:00Z' });
  view = (await get(legacyId)).body;
  assert.deepEqual([view.legacy, view.status, view.text, view.to[0]], [true, 'delivered', 'Old body', 'old@example.test']);
  console.log('Lookup: stored content, opt-out of storage, service isolation, and pre-migration mail passed.');

  const hookRequest = body => http.post('/mail/webhooks').set('Authorization', 'Bearer mail-key').send(body);
  await hookRequest({ url: 'https://service.example/mail', events: [] }).expect(400);
  await hookRequest({ url: 'https://service.example/mail', events: ['payment.paid'] }).expect(400);
  await hookRequest({ url: 'http://service.example/mail', events: ['mail.delivered'] }).expect(400);
  const hook = (await hookRequest({ url: 'https://service.example/mail', events: ['mail.delivered', 'mail.accepted'] }).expect(201)).body;
  // A payment callback registered for "everything" must not start receiving mail events.
  hooks.push({ id: randomUUID(), userId: owner, url: 'https://service.example/payments', secret: 'x', events: [], isActive: true });
  const listed = (await http.get('/mail/webhooks').set('Authorization', 'Bearer mail-key').expect(200)).body;
  assert.ok(listed.length === 2 && listed.every(item => !('secret' in item)));

  const event = (type, emailId, at, id = randomUUID(), time = Math.floor(Date.now() / 1000)) => {
    const body = JSON.stringify({ type, created_at: at, data: { email_id: emailId, message_id: `<${emailId}@mail.example>` } });
    const signature = createHmac('sha256', webhookKey).update(`${id}.${time}.${body}`).digest('base64');
    return http.post('/webhooks/mail').set({ 'Content-Type': 'application/json', 'svix-id': id, 'svix-timestamp': String(time), 'svix-signature': 'v1,' + signature }).send(body);
  };
  const body = JSON.stringify({ type: 'email.delivered', created_at: '2026-12-19T00:00:10Z', data: { email_id: row.providerId } });
  await http.post('/webhooks/mail').set({ 'Content-Type': 'application/json', 'svix-id': 'x', 'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,AAAA' }).send(body).expect(400);
  await event('email.delivered', row.providerId, '2026-12-19T00:00:10Z', randomUUID(), Math.floor(Date.now() / 1000) - 3600).expect(400);
  await event('email.delivered', row.providerId, '2026-12-19T00:00:10Z', 'msg_delivered').expect(200);
  await event('email.sent', row.providerId, '2026-12-19T00:00:05Z').expect(200); // Arrives late.
  await event('email.opened', row.providerId, '2026-12-19T00:00:20Z').expect(200); // Not tracked.
  await event('email.bounced', randomUUID(), '2026-12-19T00:00:20Z').expect(200); // Not ours.
  row = await messages.findOneByOrFail({ id: first.id });
  assert.equal(row.status, 'delivered', 'A late "sent" does not undo "delivered"');
  for (let attempt = 0; callbacks.length < 2 && attempt < 40; attempt++) await sleep(50);
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks.every(call => call.url === 'https://service.example/mail'));
  const delivered = callbacks.find(call => call.headers['x-pds-event'] === 'mail.delivered');
  assert.ok(ServiceWebhookService.verify(hook.secret, delivered.body, delivered.headers['x-pds-signature']));
  assert.deepEqual(JSON.parse(delivered.body), {
    id: 'evt_msg_delivered', event: 'mail.delivered', createdAt: '2026-12-19T00:00:10.000Z',
    data: { id: first.id, status: 'delivered', messageId: `<${row.providerId}@mail.example>`, idempotencyKey: 'order-1', occurredAt: '2026-12-19T00:00:10.000Z' },
  });
  await http.delete('/mail/webhooks/' + hook.id).set('Authorization', 'Bearer other-mail-key').expect(404);
  await http.delete('/mail/webhooks/' + hook.id).set('Authorization', 'Bearer mail-key').expect(200);
  console.log('Delivery status: signed provider webhooks, ordering, and signed service callbacks passed.');
  console.log('PASS');
} finally {
  globalThis.fetch = originalFetch;
  await app?.close().catch(() => {});
  await database?.destroy().catch(() => {});
  if (started) try { docker(['rm', '-f', container]); } catch {}
  rmSync(output, { recursive: true, force: true });
}
