// 햅삐 회원 일괄 이관 검증: 실제 마이그레이션을 올린 격리 PostgreSQL(Docker)에서
// 분류·미리보기 무변경·적용·재실행·전체 롤백·개인정보 미출력과, 이관한 회원의 소셜 로그인을 확인한다.
// 실행: node scripts/verify-import-hapbbi-members.mjs
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DataSource } from 'typeorm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const script = path.join(root, 'apps/api/scripts/import-hapbbi-members.mjs');
const output = mkdtempSync(path.join(root, '.verify-import-hapbbi-'));
const container = `pds-import-test-pg-${process.pid}`;
const port = 57000 + (process.pid % 1000);
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

let source;
try {
  // 컴파일과 DB 기동을 함께 돌린다. 버리는 DB 라 데이터는 메모리에 두고 디스크 동기화를 끈다.
  const compiling = promisify(execFile)(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p',
    'apps/api/tsconfig.build.json', '--outDir', output, '--incremental', 'false'], { cwd: root })
    .then(() => null, (error) => error);
  docker('run', '-d', '--rm', '--name', container, '-e', 'POSTGRES_PASSWORD=t', '-e', 'POSTGRES_DB=pds',
    '--tmpfs', '/var/lib/postgresql/data', '-p', `127.0.0.1:${port}:5432`, 'postgres:17-alpine',
    '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off');
  let ready = false;
  for (let i = 0; i < 300 && !ready; i++) {
    try {
      execFileSync('docker', ['exec', container, 'psql', '-U', 'postgres', '-d', 'pds', '-h', '127.0.0.1', '-tAc', 'select 1'],
        { stdio: 'ignore' });
      ready = true;
    } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  const compileError = await compiling;
  assert.equal(compileError, null, compileError?.stdout);
  assert.ok(ready, 'test PostgreSQL did not start');
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));
  const compiled = (file) => import(pathToFileURL(path.join(output, file)).href);
  const { User } = await compiled('users/entities/user.entity.js');
  const { UserSocialAccount } = await compiled('auth/entities/user-social-account.entity.js');
  const { OauthClient } = await compiled('auth/entities/oauth-client.entity.js');
  const { OauthGrant } = await compiled('auth/entities/oauth-grant.entity.js');
  const { AuthService } = await compiled('auth/auth.service.js');
  const { parsePhone } = await compiled('common/utils/phone.util.js');

  source = new DataSource({
    type: 'postgres', host: '127.0.0.1', port, username: 'postgres', password: 't', database: 'pds',
    entities: [User, UserSocialAccount, OauthClient, OauthGrant],
    migrations: [path.join(output, 'migrations/*.js')], migrationsTransactionMode: 'each',
  });
  await source.initialize();
  await source.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  await source.runMigrations();
  const m = source.manager;

  // ── 플랫폼에 이미 있는 회원 ─────────────────────────────────────────────
  const id = (n) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const user = (n, extra = {}) => m.insert(User, { id: id(n), name: `기존회원${n}`, ...extra });
  const social = (n, provider, providerUserId) =>
    m.insert(UserSocialAccount, { userId: id(n), provider, providerUserId, rawProfile: { original: true } });
  const grant = (n, clientId, grantedScopes, status = 'ACTIVE') =>
    m.insert(OauthGrant, { userId: id(n), clientId, grantedScopes, status });
  await m.insert(OauthClient, [
    { clientId: 'svc', clientSecret: 's', clientName: '서비스', redirectUris: ['https://a.test/cb'],
      allowedScopes: ['openid', 'profile', 'phone'], autoGrant: true },
    { clientId: 'consent', clientSecret: 's', clientName: '동의 필요', redirectUris: ['https://b.test/cb'], autoGrant: false },
  ]);
  await user(1, { email: 'linked@secret.test', metadata: { keep: 'me' } });
  await social(1, 'kakao', 'secret-k1');
  await grant(1, 'svc', ['openid', 'email']);
  await user(2); await social(2, 'naver', 'secret-n2');
  await user(3); await social(3, 'google', 'secret-g3'); await grant(3, 'svc', ['openid'], 'REVOKED');
  await user(4); await social(4, 'kakao', 'secret-k4');
  await user(5); await social(5, 'naver', 'secret-n5');
  await user(6, { status: 'BLOCKED' }); await social(6, 'kakao', 'secret-k6');
  await user(7, { email: 'Taken@secret.test' });
  await user(8, { ci: 'secret-ci-8' });
  await user(9, { phone: '01099990009' });
  await user(10, { loginEmail: 'login@secret.test' });
  await user(11); await social(11, 'kakao', 'secret-k11'); await social(11, 'naver', 'secret-n11');
  await user(12, { ci: 'secret-ci-12' }); await social(12, 'kakao', 'secret-k12');
  await user(13, { status: 'WITHDRAWN' });

  // ── 입력 ───────────────────────────────────────────────────────────────
  const row = (externalId, extra = {}) => ({
    externalId, sub: null, name: `비밀이름${externalId}`, phone: null, birthDate: null, gender: null,
    ci: null, email: null, socials: [], ...extra,
  });
  const s = (provider, providerUserId) => ({ provider, providerUserId });
  const cases = [
    [row(101, { sub: id(1), email: 'LINKED@secret.test', socials: [s('kakao', 'secret-k1'), s('naver', 'secret-n1')] }), 'linked', 'sub_valid'],
    [row(102, { socials: [s('naver', 'secret-n2'), s('google', 'secret-g2')] }), 'match', 'social_match'],
    [row(103, { socials: [s('google', 'secret-g3'), s('naver', 'secret-n3')] }), 'match', 'grant_revoked'],
    [row(104, { phone: '01055550104', birthDate: '1990-02-28', gender: 'FEMALE', ci: 'secret-ci-104',
      email: 'new104@secret.test', socials: [s('kakao', 'secret-k104'), s('apple', 'secret-a104')] }), 'create', 'no_overlap'],
    [row(105, { phone: '01055550105', gender: 'MALE' }), 'create', 'no_overlap'],
    [row(106, { name: null }), 'create', 'no_overlap'],
    // 사람이 봐야 하는 것
    [row(201, { socials: [s('kakao', 'secret-k4'), s('naver', 'secret-n5')] }), 'review', 'identity_split,member_shared'],
    [row(202, { sub: id(4), socials: [s('naver', 'secret-n202'), s('google', 'secret-g202')] }), 'review', 'member_shared'],
    [row(203, { socials: [s('kakao', 'secret-k6')] }), 'review', 'inactive_member'],
    [row(204, { email: 'taken@SECRET.test' }), 'review', 'email_conflict'],
    [row(205, { ci: 'secret-ci-8', socials: [s('kakao', 'secret-k205')] }), 'review', 'ci_conflict'],
    [row(206, { phone: '01099990009' }), 'review', 'phone_conflict'],
    [row(207, { email: 'login@secret.test' }), 'review', 'email_conflict'],
    [row(208, { socials: [s('kakao', 'secret-k11')] }), 'review', 'member_shared'],
    [row(209, { socials: [s('naver', 'secret-n11')] }), 'review', 'member_shared'],
    [row(210, { sub: id(12), ci: 'secret-other', socials: [s('kakao', 'secret-k999')] }), 'review', 'ci_mismatch,social_mismatch'],
    [row(211, { sub: id(13) }), 'review', 'inactive_member'],
    [row(212, { sub: id(99) }), 'review', 'sub_not_found'],
    [row(213, { phone: '01055550213' }), 'review', 'input_duplicate_phone'],
    [row(214, { phone: '01055550213' }), 'review', 'input_duplicate_phone'],
    [row(215, { email: 'dup@secret.test' }), 'review', 'input_duplicate_email'],
    [row(216, { email: 'DUP@secret.test' }), 'review', 'input_duplicate_email'],
    [row(217, { ci: 'secret-dup-ci' }), 'review', 'input_duplicate_ci'],
    [row(218, { ci: 'secret-dup-ci' }), 'review', 'input_duplicate_ci'],
    [row(219, { socials: [s('google', 'secret-dup')] }), 'review', 'input_duplicate_social'],
    [row(220, { socials: [s('google', 'secret-dup')] }), 'review', 'input_duplicate_social'],
    [row(221, { name: '가' }), 'review', 'input_duplicate_external_id'],
    [row(221, { name: '나' }), 'review', 'input_duplicate_external_id'],
    [row(222, { socials: [s('kakao', 'secret-x1'), s('kakao', 'secret-x2')] }), 'review', 'input_duplicate_provider'],
    [row(223, { phone: '0215' }), 'review', 'invalid_phone'],
  ];
  const input = path.join(output, 'members.jsonl');
  const save = (rows) => writeFileSync(input, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
  const env = { ...process.env, API_DB_HOST: '127.0.0.1', API_DB_PORT: String(port), API_DB_NAME: 'pds',
    API_DB_USER: 'postgres', API_DB_PASSWORD: 't' };
  // 어떤 실행에서도 개인정보가 새지 않는지 매번 본다.
  const run = (args, { status = 0, stdin, nodeArgs = [script] } = {}) => {
    const result = spawnSync(process.execPath, [...nodeArgs, ...args],
      { cwd: path.join(root, 'apps/api'), env, encoding: 'utf8', input: stdin ?? '' });
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /secret|비밀이름|기존회원|0105555|0109999/i, 'personal data leaked');
    return { ...result, rows: result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
  };
  const base = ['--client-id', 'svc'];
  const dump = async () => JSON.stringify([
    await source.query('SELECT * FROM users ORDER BY id'),
    await source.query('SELECT * FROM user_social_accounts ORDER BY id'),
    await source.query('SELECT * FROM oauth_grants ORDER BY id'),
  ]);
  const expected = cases.map(([item, action, reason]) => [item.externalId, action, reason]);
  const verdicts = (rows) => rows.map((item) => [item.externalId, item.action, item.reason]);

  // 1) 미리보기: 분류는 다 나오고 아무것도 바뀌지 않는다
  save(cases.map(([item]) => item));
  const original = await dump();
  const preview = run([...base, input]);
  assert.deepEqual(verdicts(preview.rows), expected);
  assert.equal(await dump(), original, 'preview must not write');
  for (const item of preview.rows) {
    assert.deepEqual(Object.keys(item), ['externalId', 'action', 'reason', 'sub']);
    assert.equal(item.sub !== null, ['linked', 'match'].includes(item.action), `${item.externalId} sub`);
  }
  // 표준입력으로 넣은 데이터, 표준입력으로 넣은 스크립트도 같은 결과
  assert.equal(run(base, { stdin: readFileSync(input, 'utf8') }).stdout, preview.stdout);
  assert.equal(run([...base, input], { stdin: readFileSync(script, 'utf8'), nodeArgs: ['--input-type=module', '-'] }).stdout,
    preview.stdout);

  // 2) 거절: 인자·입력·서비스
  run([input], { status: 1 });
  run(['--client-id', 'nobody', '--apply', input], { status: 1 });
  run(['--client-id', 'consent', '--apply', input], { status: 1 });
  run([...base, '--aply', input], { status: 1 });
  const bad = run([...base, '--apply'], { status: 1, stdin: `${JSON.stringify(row(1))}\n{"name":"비밀이름` });
  assert.match(bad.stderr, /틀린 줄: 2\n/);
  run([...base, '--apply'], { status: 1, stdin: JSON.stringify(row(1, { birthDate: '1990-02-30' })) });
  assert.equal(await dump(), original);

  // 3) 다른 이관이 돌고 있으면 시작하지 않는다
  const other = source.createQueryRunner();
  await other.startTransaction();
  await other.query(`SELECT pg_advisory_xact_lock(hashtext('pds:member-import'))`);
  assert.match(run([...base, '--apply', input], { status: 1 }).stderr, /다른 이관/);
  await other.rollbackTransaction();
  await other.release();

  // 4) 중간에 실패하면 앞서 쓴 것까지 전부 되돌리고, 오류에 값이 실리지 않는다
  await source.query(`ALTER TABLE users ADD CONSTRAINT "CK_test" CHECK (phone IS DISTINCT FROM '01055550105')`);
  const failed = run([...base, '--apply', input], { status: 1 });
  assert.match(failed.stderr, /code=23514, constraint=CK_test/);
  assert.equal(failed.stdout, '');
  assert.equal(await dump(), original, 'a failed apply must leave nothing behind');
  await source.query('ALTER TABLE users DROP CONSTRAINT "CK_test"');

  // 5) 적용
  const reviewOnly = JSON.stringify((await m.find(User, { order: { id: 'ASC' } })).filter((item) => ![id(1), id(2)].includes(item.id)));
  const applied = run([...base, '--apply', input]);
  assert.deepEqual(verdicts(applied.rows), expected);
  const summary = JSON.parse(applied.stderr);
  assert.deepEqual(summary.written, { users: 3, socials: 4, grantsCreated: 4, grantsExtended: 1 });
  const subs = Object.fromEntries(applied.rows.map((item) => [item.externalId, item.sub]));
  assert.equal(await m.count(User), 13 + 3);
  // review·grant_revoked 대상이던 기존 회원은 한 칸도 바뀌지 않는다
  const created = [104, 105, 106].map((key) => subs[key]);
  assert.equal(JSON.stringify((await m.find(User, { order: { id: 'ASC' } }))
    .filter((item) => ![id(1), id(2), ...created].includes(item.id))), reviewOnly);
  assert.ok(applied.rows.filter((item) => item.action === 'review').every((item) => item.sub === null));

  const socialsOf = async (userId) => (await m.find(UserSocialAccount, { where: { userId }, order: { provider: 'ASC' } }))
    .map((item) => `${item.provider}:${item.providerUserId}`).sort();
  const grantOf = (userId) => m.findOneBy(OauthGrant, { userId, clientId: 'svc' });
  // linked: 빠진 소셜만 붙고, 기존 동의에 빠진 범위만 더해지며, 프로필과 기존 metadata 는 그대로
  assert.deepEqual(await socialsOf(id(1)), ['kakao:secret-k1', 'naver:secret-n1']);
  assert.deepEqual((await grantOf(id(1))).grantedScopes, ['openid', 'email', 'profile', 'phone']);
  const one = await m.findOneBy(User, { id: id(1) });
  assert.equal(one.name, '기존회원1');
  assert.equal(one.email, 'linked@secret.test');
  assert.equal(one.metadata.keep, 'me');
  const { at, ...mark } = one.metadata.memberImports[0];
  assert.ok(at);
  assert.deepEqual(mark, { source: 'svc', batchId: summary.batchId, externalId: 101, action: 'linked',
    socials: ['naver'], grant: 'extended', addedScopes: ['profile', 'phone'] });
  // match
  assert.equal(subs[102], id(2));
  assert.deepEqual(await socialsOf(id(2)), ['google:secret-g2', 'naver:secret-n2']);
  assert.deepEqual((await grantOf(id(2))).grantedScopes, ['openid', 'profile', 'phone']);
  // 철회한 동의는 그대로, 소셜도 붙이지 않는다
  assert.equal((await grantOf(id(3))).status, 'REVOKED');
  assert.deepEqual((await grantOf(id(3))).grantedScopes, ['openid']);
  assert.deepEqual(await socialsOf(id(3)), ['google:secret-g3']);
  // create
  const made = await m.findOneBy(User, { id: subs[104] });
  assert.equal(made.phone, '01055550104');
  assert.equal(made.phoneVerified, false);
  assert.equal(made.loginEmail, null);
  assert.equal(made.gender, 'F');
  assert.equal(made.birthDate, '1990-02-28');
  assert.deepEqual(await socialsOf(made.id), ['apple:secret-a104', 'kakao:secret-k104']);
  assert.equal((await m.findOneBy(User, { id: subs[106] })).name, '');
  assert.deepEqual(await socialsOf(subs[105]), []);
  for (const userId of created) assert.equal((await grantOf(userId)).status, 'ACTIVE');
  // 주석에 적은 되돌리기 조건이 새로 만든 회원만 정확히 집는다
  const marked = await source.query(`SELECT id FROM users WHERE metadata @> $1::jsonb`,
    [JSON.stringify({ memberImports: [{ batchId: summary.batchId, action: 'create' }] })]);
  assert.deepEqual(marked.map((item) => item.id).sort(), [...created].sort());

  // 6) 재실행: 같은 입력이면 더 쓰지 않고 같은 회원 번호를 준다(소셜 없는 회원 포함)
  const settled = await dump();
  const again = run([...base, '--apply', input]);
  assert.equal(await dump(), settled, 'a rerun must not write');
  assert.deepEqual(Object.fromEntries(again.rows.map((item) => [item.externalId, item.sub])), subs);
  assert.deepEqual(JSON.parse(again.stderr).written, { users: 0, socials: 0, grantsCreated: 0, grantsExtended: 0 });
  // 받은 sub 를 채워 다시 넣어도 마찬가지
  save(cases.map(([item]) => ({ ...item, sub: subs[item.externalId] ?? item.sub })));
  const filled = run([...base, '--apply', input]);
  assert.equal(await dump(), settled);
  assert.deepEqual(filled.rows.filter((item) => created.includes(item.sub)).map((item) => item.action), ['linked', 'linked', 'linked']);
  // 나눠 넣어도 이미 다른 사람에게 이어진 회원은 다시 잇지 않는다
  save([row(999, { sub: subs[105] })]);
  assert.deepEqual(verdicts(run([...base, '--apply', input]).rows), [[999, 'review', 'member_shared']]);
  assert.equal(await dump(), settled);

  // 7) 플랫폼이 직접 만든 회원과 같은 모양이고, 이관한 회원이 그대로 소셜 로그인된다
  const service = new AuthService(m.getRepository(User), {}, m.getRepository(UserSocialAccount),
    m.getRepository(OauthClient), m.getRepository(OauthGrant), {}, {}, {});
  const client = await m.findOneBy(OauthClient, { clientId: 'svc' });
  const log = console.log;
  console.log = () => {};
  try {
    const native = await m.findOneBy(User, { id: (await service.findOrCreateSocialUser('kakao', 'secret-native', {
      name: '비밀이름', phone: parsePhone('010-5555-7777'), gender: 'F', birthDate: '1990-02-28',
      ci: 'secret-native-ci', email: 'native@secret.test' })).id });
    const shape = (item) => Object.fromEntries(Object.entries(item).map(([key, value]) =>
      [key, value === null ? null : Array.isArray(value) || typeof value === 'boolean' ? value : typeof value]));
    assert.deepEqual({ ...shape(made), phoneVerified: true, metadata: null }, shape(native));
    assert.equal(await service.findSocialMember(client, 'kakao', 'secret-k104'), made.id);
    assert.equal(await service.findSocialMember(client, 'google', 'secret-g3'), null, 'revoked consent');
    assert.equal((await service.loginWithSocialProfile(client, 'kakao', { providerUserId: 'secret-k104' })).sub, made.id);
  } finally { console.log = log; }

  // 8) 스크립트의 전화번호 규칙은 parsePhone 이 그대로 저장하는 값만 통과시킨다
  const text = readFileSync(script, 'utf8');
  const normalizePhone = new Function(`${text.match(/function normalizePhone[\s\S]*?\n}/)[0]}; return normalizePhone;`)();
  for (const value of ['01012345678', '821012345678', '8201012345678', '0111234567', '01612345678', '01912345678']) {
    assert.equal(normalizePhone(value), parsePhone(value), value);
  }
  for (const value of ['0215', '0212345678', '0101234567', '010123456789', '14155550123', '', null]) assert.equal(normalizePhone(value), null);

  console.log('Member import: classification, read-only preview, atomic apply, idempotent rerun, revoked consent, rollback marker, no personal data in output, and social login after import passed.');
} finally {
  await source?.destroy().catch(() => {});
  try { docker('rm', '-f', container); } catch { /* already gone */ }
  rmSync(output, { recursive: true, force: true });
}
