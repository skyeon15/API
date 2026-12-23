// 햅삐플랜 회원을 플랫폼 회원으로 일괄 이관한다. pg 와 node 내장 모듈만 쓰는 단일 파일이다.
//
// 실행(운영 이미지에는 scripts 가 없다 — 파일을 복사해 /app/apps/api 에서 돌린다):
//   node import-hapbbi-members.mjs --client-id <clientId> members.jsonl            # 미리보기(READ ONLY)
//   node import-hapbbi-members.mjs --client-id <clientId> --apply members.jsonl    # 적용
//   입력 파일을 생략하거나 `-` 로 주면 표준입력에서 읽는다.
//   스크립트 자체를 표준입력으로 넣을 때는 입력 파일 경로가 꼭 있어야 한다:
//     node --input-type=module - --client-id <clientId> /tmp/members.jsonl < import-hapbbi-members.mjs
//   DB 는 API_DB_HOST·PORT·NAME·USER·PASSWORD. `docker exec` 셸에는 이 값이 없으므로 `doppler run --` 으로 감싼다.
//
// 출력: 표준출력 = 사람별 JSON Lines { externalId, action, reason, sub }, 표준오류 = 건수 요약.
//   🔴 이름·전화·이메일·CI·소셜 번호는 출력·오류 어디에도 싣지 않는다(pg 오류의 detail 에도 값이 들어 있다).
//   종료 코드: 0 정상(review 가 있어도 0), 1 실패(적용이었다면 전부 롤백).
//
// 이관 표식: 무언가를 쓴 회원의 users.metadata.memberImports 배열에 한 항목을 더한다.
//   { source: clientId, batchId, externalId, action, socials: [붙인 수단], grant: 'created'|'extended'|null, addedScopes, at }
//   붙인 소셜 행의 rawProfile 에도 { memberImport: { source, batchId } } 가 있지만 첫 소셜 로그인이 덮어쓴다.
//   그래서 되돌릴 때 기준은 users.metadata 다.
//
// 되돌리기 조건(명령은 만들지 않았다. 배치 ID 는 적용할 때 표준오류에 나온다):
//   - 새로 만든 회원: memberImports 에 그 batchId 이면서 action = 'create' 인 항목이 있는 행.
//       SELECT id FROM users WHERE metadata @> '{"memberImports":[{"batchId":"<배치>","action":"create"}]}'
//     🔴 users 삭제는 결제·카드·동의까지 함께 지운다(ON DELETE CASCADE). 이관 뒤 쓰인 계정은 빼야 한다 —
//     payment_transactions·payment_methods·refresh_tokens 가 없고, 다른 서비스의 oauth_grants 가 없고,
//     loginEmail 이 비어 있고, user_social_accounts 의 syncedAt 이 전부 NULL(이관 뒤 소셜 로그인 없음)일 것.
//   - 기존 회원(action = 'linked'|'match'): 항목의 socials 에 적힌 수단의 소셜 행과, grant = 'created' 인
//     source 서비스의 동의만 지운다('extended' 면 addedScopes 만 뺀다). 회원 행은 지우지 않는다.
//
// 재실행: 같은 입력을 다시 넣어도 더 쓰지 않는다. 소셜이 없는 회원은 표식(source + externalId)으로 찾는다.
//   탈퇴하면 표식도 지워지므로, 시간이 지난 뒤에는 앞서 받은 sub 를 채운 입력으로 돌린다.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const PROVIDERS = ['kakao', 'naver', 'google', 'apple'];
const LOCK_KEY = 'pds:member-import';

/** 메시지를 그대로 보여 줘도 되는 오류(개인정보 없음). 그 밖의 오류는 코드만 보여 준다. */
class SafeError extends Error {}

// ── 입력 ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const options = { apply: false, clientId: null, file: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--client-id') options.clientId = argv[++i];
    else if (arg.startsWith('--') || options.file) throw new SafeError('알 수 없는 인자가 있습니다.');
    else options.file = arg;
  }
  if (!options.clientId || options.clientId.startsWith('--')) {
    throw new SafeError('--client-id <clientId> 가 필요합니다.');
  }
  return options;
}

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** 형식이 어긋나면 null. 값은 다듬기만 하고 해석하지 않는다. */
function parseMember(line) {
  let raw;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!raw || typeof raw !== 'object' || !Number.isSafeInteger(raw.externalId)) return null;
  const member = { externalId: raw.externalId };
  for (const key of ['sub', 'name', 'phone', 'birthDate', 'gender', 'ci', 'email']) {
    const value = raw[key] ?? null;
    if (value !== null && typeof value !== 'string') return null;
    member[key] = value?.trim() || null;
  }
  if (member.birthDate && !isDate(member.birthDate)) return null;
  if (member.gender && !['MALE', 'FEMALE'].includes(member.gender)) return null;
  if (!Array.isArray(raw.socials)) return null;
  member.socials = [];
  for (const social of raw.socials) {
    if (!PROVIDERS.includes(social?.provider)) return null;
    if (typeof social.providerUserId !== 'string' || !social.providerUserId.trim()) return null;
    member.socials.push({ provider: social.provider, providerUserId: social.providerUserId.trim() });
  }
  member.sub = member.sub?.toLowerCase() ?? null;
  return member;
}

function readMembers(file) {
  const text = readFileSync(!file || file === '-' ? 0 : file, 'utf8').replace(/^\uFEFF/, '');
  const members = [];
  const badLines = [];
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    const member = parseMember(line);
    if (member) members.push(member);
    else badLines.push(index + 1);
  });
  if (badLines.length) throw new SafeError(`입력 형식이 틀린 줄: ${badLines.join(', ')}`);
  if (!members.length) throw new SafeError('입력이 비어 있습니다.');
  return members;
}

/**
 * common/utils/phone.util.ts 의 parsePhone 과 같은 저장 형식(국내 휴대전화 01012345678)으로 맞춘다.
 * 입력이 숫자뿐이라 해외 번호는 나라를 알 수 없다 — 국내 휴대전화가 아니면 null 이고 사람이 본다.
 */
function normalizePhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '').replace(/^82(?=0?1)/, '0').replace(/^00/, '0');
  return /^(010\d{8}|01[16789]\d{7,8})$/.test(digits) ? digits : null;
}
/** 겹침 비교용. 국내 휴대전화가 아니어도 숫자가 같으면 겹친 것으로 본다. */
const phoneKey = (value) => normalizePhone(value) ?? (String(value ?? '').replace(/\D/g, '') || null);
const emailKey = (value) => value?.trim().toLowerCase() || null;
const socialKey = (social) => `${social.provider}:${social.providerUserId}`;

// ── 분류 ────────────────────────────────────────────────────────────────

function push(map, key, value) {
  if (key === null || key === undefined) return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

async function loadPlatform(db, clientId) {
  const users = (await db.query(
    'SELECT id, status, ci, email, "loginEmail", phone, metadata FROM users',
  )).rows;
  const socials = (await db.query(
    'SELECT "userId", provider::text AS provider, "providerUserId" FROM user_social_accounts',
  )).rows;
  const grants = (await db.query(
    'SELECT "userId", "grantedScopes", status::text AS status FROM oauth_grants WHERE "clientId" = $1', [clientId],
  )).rows;

  const state = {
    users: new Map(users.map((user) => [user.id, user])),
    grants: new Map(grants.map((grant) => [grant.userId, grant])),
    owners: new Map(socials.map((social) => [socialKey(social), social.userId])),
    providers: new Map(), // userId → Map(provider → providerUserId)
    imported: new Map(), // externalId → 앞서 이관한 회원들
    emails: new Map(), cis: new Map(), phones: new Map(), // 값 → 회원들
  };
  for (const social of socials) {
    if (!state.providers.has(social.userId)) state.providers.set(social.userId, new Map());
    state.providers.get(social.userId).set(social.provider, social.providerUserId);
  }
  for (const user of users) {
    push(state.emails, emailKey(user.email), user.id);
    push(state.emails, emailKey(user.loginEmail), user.id);
    push(state.cis, user.ci || null, user.id);
    push(state.phones, phoneKey(user.phone), user.id);
    for (const mark of importMarks(user)) {
      if (mark.source === clientId) push(state.imported, mark.externalId, user.id);
    }
  }
  return state;
}

function importMarks(user) {
  const marks = user.metadata?.memberImports;
  return Array.isArray(marks) ? marks : [];
}

/** 입력 줄마다 { member, action, reason, target, addSocials, grant } 를 정한다. 아무것도 쓰지 않는다. */
function classify(members, state, client) {
  // 입력 안에서 서로 겹치는 값
  const seen = { externalId: new Map(), sub: new Map(), email: new Map(), ci: new Map(), phone: new Map(), social: new Map() };
  members.forEach((member, index) => {
    push(seen.externalId, member.externalId, index);
    push(seen.sub, member.sub, index);
    push(seen.email, emailKey(member.email), index);
    push(seen.ci, member.ci, index);
    push(seen.phone, phoneKey(member.phone), index);
    for (const social of member.socials) push(seen.social, socialKey(social), index);
  });
  const repeated = (name, key) => (seen[name].get(key)?.size ?? 0) > 1;

  // 이 줄이 가리키는 플랫폼 회원: 넘겨받은 sub, 앞선 이관 표식, 소셜 계정의 주인
  const candidates = members.map((member) => {
    const ids = new Set(state.imported.get(member.externalId));
    if (member.sub) ids.add(member.sub);
    for (const social of member.socials) {
      const owner = state.owners.get(socialKey(social));
      if (owner) ids.add(owner);
    }
    return ids;
  });
  const claimed = new Map();
  candidates.forEach((ids, index) => ids.forEach((id) => push(claimed, id, index)));

  return members.map((member, index) => {
    const reasons = new Set();
    const ids = [...candidates[index]];
    const target = ids.length === 1 ? ids[0] : null;
    const user = target ? state.users.get(target) : null;

    if (repeated('externalId', member.externalId)) reasons.add('input_duplicate_external_id');
    if (member.sub && repeated('sub', member.sub)) reasons.add('input_duplicate_sub');
    if (repeated('email', emailKey(member.email))) reasons.add('input_duplicate_email');
    if (repeated('ci', member.ci)) reasons.add('input_duplicate_ci');
    if (repeated('phone', phoneKey(member.phone))) reasons.add('input_duplicate_phone');
    if (member.socials.some((social) => repeated('social', socialKey(social)))) reasons.add('input_duplicate_social');
    if (new Set(member.socials.map((social) => social.provider)).size !== member.socials.length) {
      reasons.add('input_duplicate_provider');
    }

    if (ids.length > 1) reasons.add('identity_split');
    for (const id of ids) {
      const found = state.users.get(id);
      if (!found) { reasons.add('sub_not_found'); continue; }
      if (found.status !== 'ACTIVE') reasons.add('inactive_member');
      if (claimed.get(id).size > 1 || importMarks(found).some(
        (mark) => mark.source === client.clientId && mark.externalId !== member.externalId,
      )) reasons.add('member_shared');
    }

    const usedByOther = (map, key) => [...(map.get(key) ?? [])].some((id) => id !== target);
    if (usedByOther(state.emails, emailKey(member.email))) reasons.add('email_conflict');
    if (usedByOther(state.cis, member.ci)) reasons.add('ci_conflict');
    if (usedByOther(state.phones, phoneKey(member.phone))) reasons.add('phone_conflict');

    const addSocials = member.socials.filter((social) => !state.owners.has(socialKey(social)));
    if (user) {
      if (user.ci && member.ci && user.ci !== member.ci) reasons.add('ci_mismatch');
      // 플랫폼은 회원당 같은 종류의 소셜 계정을 하나만 둔다(linkSocialAccount).
      const linked = state.providers.get(target);
      if (addSocials.some((social) => linked?.has(social.provider))) reasons.add('social_mismatch');
    } else if (!ids.length && member.phone && !normalizePhone(member.phone)) {
      reasons.add('invalid_phone');
    }

    if (reasons.size) return { member, action: 'review', reason: [...reasons].join(','), target: null };
    if (!user) {
      return { member, action: 'create', reason: 'no_overlap', target: null, addSocials, grant: planGrant(null, client) };
    }
    const action = member.sub ? 'linked' : 'match';
    const grant = state.grants.get(target);
    // 철회한 동의는 되살리지 않는다. 서비스가 손댈 수 없는 회원이므로 소셜도 붙이지 않는다(assertClientMember).
    if (grant?.status === 'REVOKED') return { member, action, reason: 'grant_revoked', target, addSocials: [], grant: null };
    const reason = member.sub ? 'sub_valid' : state.imported.has(member.externalId) ? 'already_imported' : 'social_match';
    return { member, action, reason, target, addSocials, grant: planGrant(grant, client) };
  });
}

/** updateGrant 와 같은 규칙: 없으면 만들고, 있으면 빠진 범위만 더한다. */
function planGrant(grant, client) {
  if (!grant) return { type: 'created', scopes: client.scopes, addedScopes: client.scopes };
  const current = splitScopes(grant.grantedScopes);
  const addedScopes = client.scopes.filter((scope) => !current.includes(scope));
  return addedScopes.length ? { type: 'extended', scopes: [...current, ...addedScopes], addedScopes } : null;
}
const splitScopes = (value) => String(value ?? '').split(',').filter(Boolean);

// ── 적용 ────────────────────────────────────────────────────────────────

async function write(db, plan, client, batchId) {
  if (plan.action === 'review') return;
  const { member, addSocials, grant } = plan;
  if (plan.action !== 'create' && !addSocials.length && !grant) return;

  if (plan.action === 'create') {
    // findOrCreateSocialUser 가 만드는 회원과 같은 모양. 전화·이메일은 이관 값이라
    // phoneVerified 는 false, loginEmail 은 비운다. 모르는 성별은 비워 첫 소셜 로그인이 채우게 둔다.
    const inserted = await db.query(
      `INSERT INTO users (name, email, ci, phone, "phoneVerified", gender, "birthDate")
       VALUES ($1, $2, $3, $4, false, $5, $6) RETURNING id`,
      [member.name ?? '', member.email, member.ci, normalizePhone(member.phone),
        { MALE: 'M', FEMALE: 'F' }[member.gender] ?? null, member.birthDate],
    );
    plan.target = inserted.rows[0].id;
  }
  for (const social of addSocials) {
    // syncedAt 은 비워 둔다 — 제공자에서 받은 프로필이 아니다. 첫 로그인이 채운다.
    await db.query(
      `INSERT INTO user_social_accounts ("userId", provider, "providerUserId", "rawProfile") VALUES ($1, $2, $3, $4)`,
      [plan.target, social.provider, social.providerUserId,
        JSON.stringify({ memberImport: { source: client.clientId, batchId } })],
    );
  }
  if (grant?.type === 'created') {
    await db.query('INSERT INTO oauth_grants ("userId", "clientId", "grantedScopes") VALUES ($1, $2, $3)',
      [plan.target, client.clientId, grant.scopes.join(',')]);
  } else if (grant) {
    await db.query(
      `UPDATE oauth_grants SET "grantedScopes" = $3, "updatedAt" = now()
       WHERE "userId" = $1 AND "clientId" = $2 AND status = 'ACTIVE'`,
      [plan.target, client.clientId, grant.scopes.join(',')]);
  }
  const mark = {
    source: client.clientId, batchId, externalId: member.externalId, action: plan.action,
    socials: addSocials.map((social) => social.provider),
    grant: grant?.type ?? null, addedScopes: grant?.addedScopes ?? [], at: new Date().toISOString(),
  };
  await db.query(
    `UPDATE users SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{memberImports}',
       COALESCE(metadata -> 'memberImports', '[]'::jsonb) || $2::jsonb) WHERE id = $1`,
    [plan.target, JSON.stringify([mark])]);
}

// ── 실행 ────────────────────────────────────────────────────────────────

function connect() {
  const names = ['API_DB_HOST', 'API_DB_PORT', 'API_DB_NAME', 'API_DB_USER', 'API_DB_PASSWORD'];
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length) throw new SafeError(`환경변수가 없습니다: ${missing.join(', ')}`);
  // 파일이 어디에 있든, 표준입력으로 들어와도 실행한 폴더(/app/apps/api) 기준으로 pg 를 찾는다.
  const { Client } = createRequire(path.join(process.cwd(), 'noop.js'))('pg');
  return new Client({
    host: process.env.API_DB_HOST, port: Number(process.env.API_DB_PORT), database: process.env.API_DB_NAME,
    user: process.env.API_DB_USER, password: process.env.API_DB_PASSWORD,
  });
}

async function loadClient(db, clientId) {
  const row = (await db.query(
    'SELECT "allowedScopes", "autoGrant" FROM oauth_clients WHERE "clientId" = $1', [clientId])).rows[0];
  if (!row) throw new SafeError('--client-id 에 해당하는 서비스가 없습니다.');
  // 동의 화면 없이 동의를 적는 일이라 /sso/social-login 과 같은 조건을 요구한다.
  if (!row.autoGrant) throw new SafeError('동의 화면을 생략하도록 등록된(autoGrant) 서비스가 아닙니다.');
  return { clientId, scopes: splitScopes(row.allowedScopes) };
}

function summarize(plans, { apply, batchId }) {
  const count = (items) => items.reduce((all, key) => ({ ...all, [key]: (all[key] ?? 0) + 1 }), {});
  const writes = plans.filter((plan) => plan.action !== 'review');
  return JSON.stringify({
    mode: apply ? 'apply' : 'preview', batchId: apply ? batchId : null, total: plans.length,
    actions: count(plans.map((plan) => plan.action)),
    reasons: count(plans.flatMap((plan) => plan.reason.split(',').map((reason) => `${plan.action}:${reason}`))),
    [apply ? 'written' : 'planned']: {
      users: writes.filter((plan) => plan.action === 'create').length,
      socials: writes.reduce((sum, plan) => sum + plan.addSocials.length, 0),
      grantsCreated: writes.filter((plan) => plan.grant?.type === 'created').length,
      grantsExtended: writes.filter((plan) => plan.grant?.type === 'extended').length,
    },
  }, null, 2);
}

async function main() {
  const options = parseArgs(process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === '-')));
  const members = readMembers(options.file);
  const batchId = randomUUID();
  const db = connect();
  db.on('error', () => {}); // 끊기면 진행 중인 질의가 실패로 알린다
  await db.connect();
  let plans;
  try {
    await db.query(options.apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (options.apply) {
      const lock = await db.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [LOCK_KEY]);
      if (!lock.rows[0].ok) throw new SafeError('다른 이관이 실행 중입니다.');
      // 분류와 쓰기 사이에 가입·연결이 끼어들지 못하게 한다(전화번호는 유니크 제약이 없다). 읽기는 막지 않는다.
      await db.query(`SET LOCAL lock_timeout = '10s'`);
      await db.query('LOCK TABLE users, user_social_accounts, oauth_grants IN SHARE ROW EXCLUSIVE MODE');
    }
    const client = await loadClient(db, options.clientId);
    plans = classify(members, await loadPlatform(db, options.clientId), client);
    if (options.apply) for (const plan of plans) await write(db, plan, client, batchId);
    await db.query(options.apply ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await db.end().catch(() => {});
  }
  // 커밋된 뒤에만 결과를 낸다.
  process.stdout.write(plans.map((plan) => `${JSON.stringify({
    externalId: plan.member.externalId, action: plan.action, reason: plan.reason, sub: plan.target,
  })}\n`).join(''));
  process.stderr.write(`${summarize(plans, { ...options, batchId })}\n`);
}

main().catch((error) => {
  // 🔴 원본 메시지는 찍지 않는다. pg 의 message·detail 에는 겹친 이메일·번호가 그대로 들어 있다.
  const text = error instanceof SafeError ? error.message
    : `실패했습니다(code=${error?.code ?? error?.name ?? 'unknown'}${error?.constraint ? `, constraint=${error.constraint}` : ''}).`;
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
});
