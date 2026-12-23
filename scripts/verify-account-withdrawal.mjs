// 회원 탈퇴 검증: 실제 마이그레이션을 올린 격리 PostgreSQL(Docker)에서
// 개인정보 파기·분리보관·토큰/연결 정리·운영 계정 차단·수동 탈퇴 마무리·연동 서비스 목록을 확인한다.
// PG(PayApp·Stripe) 호출은 대체한다. 실행: node scripts/verify-account-withdrawal.mjs
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DataSource } from 'typeorm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-account-withdrawal-'));
const container = `pds-withdrawal-test-pg-${process.pid}`;
const port = 56000 + (process.pid % 1000);
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

let source;
try {
  docker('run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_PASSWORD=t', '-e', 'POSTGRES_DB=pds',
    '-p', `127.0.0.1:${port}:5432`, 'postgres:17-alpine');
  // 첫 기동은 initdb 뒤 한 번 재시작하므로 넉넉히 기다린다.
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    try {
      docker('exec', container, 'psql', '-U', 'postgres', '-d', 'pds', '-h', '127.0.0.1', '-tAc', 'select 1');
      ready = true;
    } catch { await new Promise((r) => setTimeout(r, 2000)); }
  }
  assert.ok(ready, 'test PostgreSQL did not start');

  execFileSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p',
    'apps/api/tsconfig.build.json', '--outDir', output, '--incremental', 'false'],
  { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);

  const entityFiles = {
    ApiKey: 'admin/entities/api-key.entity.js', User: 'users/entities/user.entity.js',
    PaymentMethod: 'users/entities/payment-method.entity.js',
    PaymentMethodUsage: 'users/entities/payment-method-usage.entity.js',
    ServiceCustomer: 'users/entities/service-customer.entity.js',
    ServiceWebhook: 'users/entities/service-webhook.entity.js',
    PayappSeller: 'users/entities/payapp-seller.entity.js',
    PaymentTransaction: 'users/entities/payment-transaction.entity.js',
    CashReceipt: 'users/entities/cash-receipt.entity.js',
    VerificationCode: 'users/entities/verification-code.entity.js',
    WithdrawnUserArchive: 'users/entities/withdrawn-user-archive.entity.js',
    RefreshToken: 'auth/entities/refresh-token.entity.js',
    UserSocialAccount: 'auth/entities/user-social-account.entity.js',
    OauthClient: 'auth/entities/oauth-client.entity.js', OauthGrant: 'auth/entities/oauth-grant.entity.js',
    OauthClientAdmin: 'auth/entities/oauth-client-admin.entity.js',
    OauthClientAccess: 'auth/entities/oauth-client-access.entity.js',
    AuditLog: 'audit/entities/audit-log.entity.js',
    AlimtalkChannel: 'alimtalk/entities/channel.entity.js',
    AlimtalkTemplate: 'alimtalk/entities/template.entity.js',
    AlimtalkMessage: 'alimtalk/entities/message.entity.js',
  };
  const E = {};
  for (const [name, file] of Object.entries(entityFiles)) E[name] = (await compiled(file))[name];

  // AdminJS(databases: [dataSource])가 모든 엔티티를 자동 등록하며 Model.getRepository() 를 부른다.
  for (const [name, Entity] of Object.entries(E)) {
    assert.equal(typeof Entity.getRepository, 'function', `${name} must extend BaseEntity (AdminJS boot)`);
  }

  source = new DataSource({
    type: 'postgres', host: '127.0.0.1', port, username: 'postgres', password: 't', database: 'pds',
    entities: Object.values(E), migrations: [path.join(output, 'migrations/*.js')],
    migrationsTransactionMode: 'each',
  });
  await source.initialize();
  await source.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  await source.runMigrations();

  const { AccountWithdrawalService } = await compiled('users/account-withdrawal.service.js');
  const { SsoMembersController } = await compiled('auth/sso-members.controller.js');
  const released = { payapp: [], stripeDetach: [], stripeCustomer: [] };
  const payments = { deleteCard: async (card) => { released.payapp.push(card.billingKey); } };
  const stripe = {
    detachQuietly: async (id) => { released.stripeDetach.push(id); },
    deleteCustomerQuietly: async (id) => { released.stripeCustomer.push(id); },
  };
  const service = new AccountWithdrawalService(source, payments, stripe);
  const m = source.manager;

  const ids = {
    plain: '20000000-0000-4000-8000-000000000001',
    payer: '20000000-0000-4000-8000-000000000002',
    seller: '20000000-0000-4000-8000-000000000003',
    manual: '20000000-0000-4000-8000-000000000004',
    other: '20000000-0000-4000-8000-000000000005',
  };
  const seedUser = (id, extra = {}) => m.insert(E.User, {
    id, name: `이름-${id.slice(-1)}`, email: `u${id.slice(-1)}@example.test`, loginEmail: `l${id.slice(-1)}@example.test`,
    phone: '01012345678', phoneVerified: true, ci: `ci-${id}`, birthDate: '1990-01-01', gender: 'M',
    zipCode: '12345', address: '서울', detailAddress: '101호', addressCountry: 'KR', company: '회사',
    nickname: '닉', stripeCustomerId: `cus_${id.slice(-1)}`, metadata: { a: 1 }, ...extra,
  });
  for (const id of Object.values(ids)) await seedUser(id);
  // 계정 병합으로 WITHDRAWN 이 된 옛 계정(탈퇴가 아니다)
  const mergedId = '20000000-0000-4000-8000-000000000006';
  await seedUser(mergedId, { status: 'WITHDRAWN', metadata: { mergedIntoUserId: ids.other } });
  await m.insert(E.OauthClient, [
    { clientId: 'store-a', clientSecret: 'secret-a', clientName: '상점 A', redirectUris: 'https://a.test/cb' },
    { clientId: 'store-b', clientSecret: 'secret-b', clientName: '상점 B', redirectUris: 'https://b.test/cb' },
  ]);
  for (const id of Object.values(ids)) {
    await m.insert(E.OauthGrant, { userId: id, clientId: 'store-a', grantedScopes: ['openid'] });
    await m.insert(E.RefreshToken, { token: `rt-${id}`, userId: id, expiresAt: new Date(Date.now() + 86400000) });
    await m.insert(E.UserSocialAccount, { userId: id, provider: 'naver', providerUserId: `naver-${id}` });
  }
  await m.insert(E.OauthGrant, { userId: ids.other, clientId: 'store-b', grantedScopes: ['openid'] });
  // 접근 허용만 받은 회원은 운영 계정이 아니다 — 탈퇴를 막지 않고 허용 행만 지운다.
  await m.insert(E.OauthClientAccess, [
    { userId: ids.plain, clientId: 'store-a' }, { userId: ids.other, clientId: 'store-a' },
  ]);
  assert.equal((await m.findOneBy(E.OauthClient, { clientId: 'store-a' })).requireApproval, false);
  await m.insert(E.PaymentMethod, [
    { userId: ids.plain, provider: 'payapp', cardName: '카드', cardNo: '1234', billingKey: 'bill-plain' },
    { userId: ids.payer, provider: 'stripe', cardName: '카드', cardNo: '4242', billingKey: 'pm_payer' },
  ]);
  await m.insert(E.PayappSeller, { userId: ids.seller, sellerId: 'seller1', linkKey: 'k', linkVal: 'v' });
  // 연동 서비스 고객으로 낸 결제 — externalUserId 로만 이어져 있다.
  await m.insert(E.PaymentTransaction, {
    userId: ids.other, externalUserId: ids.payer, provider: 'stripe', orderId: 'order-1',
    amount: 1000, goodName: '상품', buyerName: '구매자', buyerPhone: '01000000000', payMethod: 'payrequest',
    status: 'paid',
  });

  // 1) 미리보기
  const pv = await service.preview(ids.plain);
  assert.deepEqual(pv.services, [{ clientId: 'store-a', clientName: '상점 A' }]);
  assert.equal(pv.cards, 1);
  assert.equal(pv.keepsPaymentRecords, false);
  assert.equal(pv.blockedReason, null);
  assert.equal((await service.preview(ids.payer)).keepsPaymentRecords, true);
  assert.match((await service.preview(ids.seller)).blockedReason, /운영 권한/);

  // 2) 결제 기록 없는 회원: 계정에서는 지우고 최소 연락처는 분리보관(연동 서비스 주문이 있을 수 있다)
  await service.withdraw(ids.plain);
  const plain = await m.findOneBy(E.User, { id: ids.plain });
  assert.equal(plain.status, 'WITHDRAWN');
  assert.ok(plain.withdrawnAt);
  assert.equal(plain.name, '탈퇴한 회원');
  for (const key of ['email', 'loginEmail', 'phone', 'ci', 'birthDate', 'gender', 'zipCode', 'address',
    'detailAddress', 'addressCountry', 'company', 'nickname', 'stripeCustomerId', 'metadata']) {
    assert.equal(plain[key], null, `plain.${key} must be erased`);
  }
  assert.equal(plain.phoneVerified, false);
  const plainArchive = await m.findOneBy(E.WithdrawnUserArchive, { userId: ids.plain });
  assert.ok(plainArchive, '결제 기록이 없어도 분리보관한다');
  assert.equal(plainArchive.reason, 'service_records');
  assert.ok(plainArchive.name && plainArchive.name !== '탈퇴한 회원');
  assert.equal(await m.countBy(E.RefreshToken, { userId: ids.plain }), 0);
  assert.equal(await m.countBy(E.UserSocialAccount, { userId: ids.plain }), 0);
  assert.equal((await m.findOneBy(E.OauthGrant, { userId: ids.plain })).status, 'REVOKED');
  assert.equal(await m.countBy(E.OauthClientAccess, { userId: ids.plain }), 0);
  assert.equal(await m.countBy(E.OauthClientAccess, { userId: ids.other }), 1, '남의 접근 허용은 그대로');
  assert.equal((await m.findOneBy(E.PaymentMethod, { userId: ids.plain })).isActive, false);
  assert.deepEqual(released.payapp, ['bill-plain']);
  assert.deepEqual(released.stripeCustomer, ['cus_1']);
  await assert.rejects(service.withdraw(ids.plain), /탈퇴할 수 없는 계정 상태/);

  // 3) 결제 기록 있는 회원: 최소 연락처 분리보관(5년), Stripe Customer 유지
  await service.withdraw(ids.payer);
  const archive = await m.findOneBy(E.WithdrawnUserArchive, { userId: ids.payer });
  assert.equal(archive.name, '이름-2');
  assert.equal(archive.email, 'u2@example.test');
  assert.equal(archive.phone, '01012345678');
  assert.equal(archive.reason, 'payment_records');
  const years = (archive.retainUntil - archive.createdAt) / (365.25 * 86400000);
  assert.ok(years > 4.99 && years < 5.01, `retention ${years}y`);
  const payer = await m.findOneBy(E.User, { id: ids.payer });
  assert.equal(payer.email, null);
  assert.equal(payer.stripeCustomerId, 'cus_2');
  assert.deepEqual(released.stripeDetach, ['pm_payer']);
  assert.ok(!released.stripeCustomer.includes('cus_2'));

  // 4) 운영 계정은 본인 탈퇴 불가, 아무것도 바뀌지 않는다
  await assert.rejects(service.withdraw(ids.seller), /운영 권한/);
  assert.equal((await m.findOneBy(E.User, { id: ids.seller })).status, 'ACTIVE');
  assert.equal(await m.countBy(E.RefreshToken, { userId: ids.seller }), 1);

  // 5) AdminJS 에서 상태만 바꾼 계정은 주기 점검이 마무리한다. 기한 지난 분리보관은 파기한다.
  await m.update(E.User, { id: ids.manual }, { status: 'WITHDRAWN' });
  await m.update(E.WithdrawnUserArchive, { userId: ids.payer }, { retainUntil: new Date(Date.now() - 1000) });
  await service.sweep();
  const manual = await m.findOneBy(E.User, { id: ids.manual });
  assert.ok(manual.withdrawnAt);
  assert.equal(manual.email, null);
  assert.equal(await m.countBy(E.RefreshToken, { userId: ids.manual }), 0);
  assert.equal(await m.countBy(E.WithdrawnUserArchive, { userId: ids.payer }), 0);
  const merged = await m.findOneBy(E.User, { id: mergedId });
  assert.equal(merged.withdrawnAt, null, '병합된 옛 계정은 탈퇴 처리하지 않는다');
  assert.equal(merged.email, 'u6@example.test');
  assert.equal(await m.countBy(E.WithdrawnUserArchive, { userId: mergedId }), 0);

  // 6) 연동 서비스 목록: 자기 서비스 회원만, 커서로 이어 받기
  const controller = new SsoMembersController(
    m.getRepository(E.OauthClient), m.getRepository(E.OauthGrant), m.getRepository(E.OauthClientAdmin));
  const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  const first = await controller.withdrawn(basic('store-a', 'secret-a'), undefined, '2');
  assert.equal(first.items.length, 2);
  const second = await controller.withdrawn(basic('store-a', 'secret-a'), first.items[1].cursor, '2');
  const all = [...first.items, ...second.items].map((i) => i.id);
  assert.deepEqual([...all].sort(), [ids.plain, ids.payer, ids.manual].sort());
  assert.equal(new Set(all).size, 3);
  const end = await controller.withdrawn(basic('store-a', 'secret-a'), second.items.at(-1).cursor, '2');
  assert.equal(end.items.length, 0);
  assert.equal((await controller.withdrawn(basic('store-b', 'secret-b'))).items.length, 0);
  await assert.rejects(controller.withdrawn(basic('store-a', 'wrong')), /서비스 인증/);
  await assert.rejects(controller.withdrawn(basic('store-a', 'secret-a'), 'bad'), /after 형식/);

  console.log('Account withdrawal: merged accounts skipped, always 5-year archive (service_records/payment_records), operator block, manual sweep, archive purge, service withdrawn feed passed.');
} finally {
  await source?.destroy().catch(() => {});
  try { docker('rm', '-f', container); } catch { /* already gone */ }
  rmSync(output, { recursive: true, force: true });
}
