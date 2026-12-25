// Browser smoke tests in a disposable Next.js checkout. All API calls are mocked.
// Run with EMAIL_TEST_PLAYWRIGHT pointing to an installed Playwright package.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.EMAIL_TEST_PLAYWRIGHT || 'playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(path.join(root, '.verify-email-ui-'));
let server, browser;
let logs = '';
try {
  cpSync(path.join(root, 'apps/web'), sandbox, { recursive: true, filter: source => {
    const name = path.basename(source);
    return !['node_modules', '.next', 'tsconfig.tsbuildinfo'].includes(name) && !name.startsWith('.env');
  } });
  symlinkSync(path.join(root, 'node_modules'), path.join(sandbox, 'node_modules'), 'dir');
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  server = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: sandbox, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', API_PROXY_TARGET: 'http://127.0.0.1:1' },
  });
  server.stdout.on('data', data => { logs += data.toString(); });
  server.stderr.on('data', data => { logs += data.toString(); });
  const origin = 'http://127.0.0.1:' + port;
  for (let attempt = 0; ; attempt++) {
    try { const response = await fetch(origin + '/login'); if (response.ok) break; }
    catch {}
    if (attempt >= 90 || server.exitCode !== null) throw new Error('Next failed to start: ' + logs.slice(-4000));
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  browser = await chromium.launch({
    headless: true, args: ['--no-sandbox'], executablePath: process.env.EMAIL_TEST_CHROME || undefined,
  });
  const account = {
    id: 'test-user', name: '테스트', nickname: '테스트', gender: 'U',
    birthDate: '1990-01-01', phone: '01012345678', email: 'member@example.test',
    loginEmail: null, roles: ['USER'], createdAt: '2026-01-01T00:00:00Z',
  };

  async function context(initial = {}) {
    const state = { loggedIn: false, enabled: true, user: { ...account }, requests: [], ...initial };
    const ctx = await browser.newContext();
    await ctx.route('**/api/**', async route => {
      const req = route.request(), url = new URL(req.url());
      const endpoint = url.pathname.slice('/api'.length);
      let status = 200, body = {};
      if (endpoint === '/auth/me' && req.method() === 'PATCH') {
        const data = req.postDataJSON();
        (state.saves ??= []).push(data);
        // 확인하지 않은 새 번호는 거절한다
        if (data.phone !== '+82' + state.user.phone.slice(1)) {
          status = 409; body = { code: 'PHONE_VERIFICATION_REQUIRED', message: '새 번호를 문자로 확인해야 바꿀 수 있습니다.' };
        } else { const { phone, ...rest } = data; Object.assign(state.user, rest); body = state.user; }
      } else if (endpoint === '/auth/me') { status = state.loggedIn ? 200 : 401; body = state.loggedIn ? state.user : {}; }
      else if (endpoint === '/auth/refresh') status = 401;
      else if (endpoint === '/auth/email/status') body = { enabled: state.enabled, turnstileSiteKey: state.siteKey ?? null };
      else if (endpoint === '/auth/sms/status') body = { enabled: state.smsEnabled === true, turnstileSiteKey: state.siteKey ?? null };
      else if (endpoint.endsWith('/request') && /^\/auth\/(email|sms)\//.test(endpoint)) {
        state.requests.push({ endpoint, body: req.postDataJSON() });
        body = { challengeId: 'a'.repeat(64), expiresIn: 300, retryAfter: state.retryAfter ?? 60 };
      } else if (endpoint.endsWith('/verify') && /^\/auth\/(email|sms)\//.test(endpoint)) {
        const data = req.postDataJSON();
        state.verified = { endpoint, body: data };
        if (data.code !== '123456') { status = 400; body = { message: '인증코드가 올바르지 않습니다.' }; }
        else {
          state.loggedIn = true;
          if (endpoint === '/auth/sms/link/verify') state.user.phone = data.loginPhone.replace(/\D/g, '');
          if (endpoint === '/auth/email/link/verify') state.user.loginEmail = data.email;
          body = { message: '인증되었습니다.' };
        }
      } else if (endpoint === '/auth/email/link' && req.method() === 'DELETE') {
        state.user.loginEmail = null; body = { message: '해제되었습니다.' };
      } else if (endpoint === '/legal/documents') {
        body = { services: [{ id: 'hapbbi', name: '햅삐플랜', documents: [
          { id: 'terms', title: '이용약관', kind: 'agree', merged: false },
          { id: 'privacy', title: '개인정보처리방침', kind: 'notice', merged: true },
        ] }] };
      } else if (endpoint === '/legal/consents' && req.method() === 'POST') {
        (state.consents ??= []).push(req.postDataJSON());
        status = state.consentStatus ?? 201; body = { ok: true };
      } else if (endpoint === '/legal/consents') {
        body = { marketing: [], marketingPrompt: { service: 'park050', serviceName: '주차안심 050', label: '혜택 수신' } };
      } else if (endpoint === '/legal/marketing') {
        (state.marketing ??= []).push(req.postDataJSON()); status = 201;
      } else if (endpoint.startsWith('/auth/client/')) body = { clientId: 'demo', clientName: '연동 서비스' };
      else body = [];
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    // Cloudflare 스크립트 대역. 자리마다 다른 토큰을 주고, 시험 코드가 늦추거나 실패시킬 수 있다
    await ctx.route('https://challenges.cloudflare.com/**', async route => {
      if (state.blockTurnstile) { await route.abort(); return; }
      const onload = new URL(route.request().url()).searchParams.get('onload');
      await route.fulfill({ contentType: 'application/javascript', body: `
        (() => {
          let issued = 0; const widgets = {};
          const issue = id => setTimeout(() => widgets[id]?.callback('human-' + (++issued)), 300);
          window.turnstile = {
            render(el, options) { const id = 'w' + Object.keys(widgets).length; widgets[id] = options; window.turnstileOptions = options; issue(id); return id; },
            reset(id) { issue(id ?? 'w0'); }, remove(id) { delete widgets[id]; },
            execute() {}, getResponse() {}, isExpired() { return false; }, ready(fn) { fn(); },
          };
          window[${JSON.stringify(onload)}]?.();
        })();` });
    });
    return { ctx, state, page: await ctx.newPage() };
  }

  const first = await context();
  await first.page.goto(origin + '/login?redirect=%2Fprofile');
  await first.page.getByLabel('이메일', { exact: true }).fill('member@example.test');
  await first.page.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  const code = first.page.getByLabel('6자리 인증코드');
  await code.fill('000000');
  await first.page.getByRole('button', { name: '이메일로 로그인', exact: true }).click();
  await first.page.getByText('인증코드가 올바르지 않습니다.', { exact: true }).waitFor();
  assert.match(await first.page.getByText('인증코드가 올바르지 않습니다.', { exact: true }).innerText(), /올바르지/);
  await code.fill('123456');
  await first.page.getByRole('button', { name: '이메일로 로그인', exact: true }).click();
  await first.page.waitForURL(origin + '/profile');
  assert.equal(first.state.requests[0].body.email, 'member@example.test');
  console.log('Browser: request, wrong-code error, verification, auth refresh, and return to profile passed.');

  const form = first.page.locator('form').filter({ has: first.page.getByRole('button', { name: '인증코드 받기', exact: true }) });
  await form.getByLabel('이메일', { exact: true }).fill('linked@example.test');
  await form.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await first.page.getByLabel('6자리 인증코드').fill('123456');
  await first.page.getByRole('button', { name: '인증하고 연결하기', exact: true }).click();
  await first.page.getByText('이메일 로그인이 연결되었습니다.', { exact: true }).waitFor();
  assert.equal(first.state.user.loginEmail, 'linked@example.test');
  await first.page.getByRole('button', { name: '이메일 변경', exact: true }).click();
  const changeForm = first.page.locator('form').filter({ has: first.page.getByRole('button', { name: '인증코드 받기', exact: true }) });
  await changeForm.getByLabel('이메일', { exact: true }).fill('changed@example.test');
  await changeForm.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await first.page.getByLabel('6자리 인증코드').fill('123456');
  await first.page.getByRole('button', { name: '인증하고 연결하기', exact: true }).click();
  await first.page.getByText('이메일 로그인이 연결되었습니다.', { exact: true }).waitFor();
  assert.equal(first.state.user.loginEmail, 'changed@example.test');
  first.page.once('dialog', dialog => dialog.accept());
  await first.page.getByRole('button', { name: '연결 해제', exact: true }).click();
  await first.page.getByText('이메일 로그인 연결을 해제했습니다.', { exact: true }).waitFor();
  assert.equal(first.state.user.loginEmail, null);
  await first.ctx.close();
  console.log('Browser: profile email enrollment, replacement, and unlink passed.');

  const signup = await context({ user: { ...account, name: '', nickname: '' } });
  const params = new URLSearchParams({ client_id: 'demo', redirect_uri: 'https://client.example/callback', scope: 'openid profile', state: 'preserve-me' });
  await signup.page.goto(origin + '/login?' + params);
  await signup.page.getByLabel('이메일', { exact: true }).fill('new@example.test');
  await signup.page.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await signup.page.getByLabel('6자리 인증코드').fill('123456');
  await signup.page.getByRole('button', { name: '이메일로 로그인', exact: true }).click();
  await signup.page.waitForURL(url => url.pathname === '/register');
  const destination = new URL(signup.page.url());
  for (const [name, value] of params) assert.equal(destination.searchParams.get(name), value);
  await signup.ctx.close();
  console.log('Browser: new signup preserves all SSO parameters during profile completion.');

  const human = await context({ siteKey: 'site-key', retryAfter: 1 });
  await human.page.goto(origin + '/login');
  await human.page.getByLabel('이메일', { exact: true }).fill('human@example.test');
  assert.equal(await human.page.getByRole('button', { name: '보안 확인 중…' }).isDisabled(), true);
  await human.page.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await human.page.getByLabel('6자리 인증코드').waitFor();
  assert.equal(await human.page.evaluate(() => window.turnstileOptions.action), 'email-login');
  assert.equal(await human.page.evaluate(() => window.turnstileOptions.sitekey), 'site-key');
  await human.page.getByRole('button', { name: '코드 재전송', exact: true }).click();
  await human.page.waitForFunction(() => document.body.innerText.includes('초 후 재전송'));
  assert.deepEqual(human.state.requests.map(r => r.body.turnstileToken), ['human-1', 'human-2'],
    'Each request must carry its own single-use token');
  await human.ctx.close();

  const blocked = await context({ siteKey: 'site-key', blockTurnstile: true });
  await blocked.page.goto(origin + '/login');
  await blocked.page.getByText('보안 확인을 불러오지 못했습니다.', { exact: false }).waitFor();
  assert.equal(await blocked.page.getByRole('button', { name: '인증코드 받기', exact: true }).isDisabled(), true);
  assert.equal(await blocked.page.getByRole('button', { name: 'Google로 시작하기' }).isEnabled(), true);
  await blocked.ctx.close();
  console.log('Browser: human check gates the send button, renews its token for resend, and explains a blocked script.');

  // 문자 로그인: 이메일 설정이 꺼져 있어도 쓸 수 있고, SSO 파라미터가 authorize 까지 이어진다
  const sms = await context({ smsEnabled: true, enabled: false, siteKey: 'site-key' });
  let authorized;
  await sms.ctx.route('**/api/auth/authorize**', async route => {
    authorized = new URL(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: 'authorized' });
  });
  await sms.page.goto(origin + '/login?' + params);
  await sms.page.getByRole('button', { name: '휴대폰 문자로 로그인', exact: true }).click();
  await sms.page.getByLabel('휴대폰 번호', { exact: true }).fill('010-1234-5678');
  await sms.page.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await sms.page.getByText('문자로 보낸 코드를 입력해주세요.', { exact: false }).waitFor();
  assert.equal(await sms.page.evaluate(() => window.turnstileOptions.action), 'sms-login');
  if (process.env.SMS_UI_SCREENSHOT) await sms.page.screenshot({ path: process.env.SMS_UI_SCREENSHOT });
  await sms.page.getByLabel('6자리 인증코드').fill('123456');
  await sms.page.getByRole('button', { name: '문자로 로그인', exact: true }).click();
  await sms.page.waitForURL(url => url.pathname === '/api/auth/authorize');
  for (const [name, value] of params) assert.equal(authorized.searchParams.get(name), value);
  assert.equal(sms.state.requests[0].endpoint, '/auth/sms/request');
  assert.equal(sms.state.requests[0].body.loginPhone, '010-1234-5678');
  assert.equal(sms.state.verified.endpoint, '/auth/sms/verify');
  assert.deepEqual(sms.state.verified.body, { loginPhone: '010-1234-5678', challengeId: 'a'.repeat(64), code: '123456' });
  await sms.ctx.close();

  // 이미 적힌 번호를 바꾸면 새 번호를 확인한 뒤 이어서 저장한다(가입 정보·내 정보)
  for (const { url, submit, email } of [
    { url: '/register?' + params, submit: '가입 완료', email: '' },
    { url: '/profile', submit: '변경사항 저장', email: 'member@example.test' },
  ]) {
    const change = await context({ smsEnabled: true, loggedIn: true, siteKey: 'site-key', user: { ...account, email } });
    await change.ctx.route('**/api/auth/authorize**', route => route.fulfill({ contentType: 'text/html', body: 'authorized' }));
    if (url === '/profile') await change.page.setViewportSize({ width: 390, height: 844 });
    await change.page.goto(origin + url);
    await change.page.locator('#phone').fill('010-9999-0002');
    await change.page.locator('#email').fill('new@example.test');
    await change.page.getByRole('button', { name: submit, exact: true }).click();
    const dialog = change.page.getByRole('dialog');
    await dialog.getByText('새 번호 확인', { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel('휴대폰 번호', { exact: true }).inputValue(), '010-9999-0002');
    assert.equal(await dialog.getByLabel('휴대폰 번호', { exact: true }).getAttribute('readonly'), '');
    await dialog.getByRole('button', { name: '인증코드 받기', exact: true }).click();
    await dialog.getByLabel('6자리 인증코드').fill('123456');
    if (process.env.PHONE_UI_SCREENSHOT) await change.page.screenshot({ path: `${process.env.PHONE_UI_SCREENSHOT}${new URL(origin + url).pathname.slice(1)}.png` });
    assert.equal(change.state.saves.length, 1, '확인 전에는 다시 저장하지 않는다');
    await dialog.getByRole('button', { name: '인증하고 번호 변경', exact: true }).click();
    if (url === '/profile') await change.page.getByText('정보가 성공적으로 수정되었습니다.', { exact: true }).waitFor();
    else await change.page.waitForURL(target => target.pathname === '/api/auth/authorize');
    assert.equal(change.state.requests[0].endpoint, '/auth/sms/link/request');
    assert.equal(change.state.verified.endpoint, '/auth/sms/link/verify');
    assert.deepEqual(change.state.saves.map(save => [save.phone, save.email]), Array(2).fill(['+821099990002', 'new@example.test']));
    await change.ctx.close();
  }
  console.log('Browser: a changed phone number is confirmed by SMS before it is saved, on signup and profile.');

  const smsOff = await context();
  await smsOff.page.goto(origin + '/login');
  await smsOff.page.getByLabel('이메일', { exact: true }).waitFor();
  await smsOff.page.waitForLoadState('networkidle');
  assert.equal(await smsOff.page.getByRole('button', { name: '휴대폰 문자로 로그인' }).count(), 0);
  await smsOff.ctx.close();
  console.log('Browser: SMS login works through SSO, uses its own human-check action, and is hidden when not configured.');

  // 이미 가입한 사람이 다른 소셜로 들어오면 전에 쓰던 수단을 알려 준다. 주소에 넣은 모르는 값은 보이지 않는다
  const exists = await context();
  await exists.page.goto(origin + '/login?' + params + '&social_error=exists&methods=naver,%3Cb%3Efake,toString');
  const notice = exists.page.getByText('이미 가입된 회원입니다.', { exact: false });
  await notice.waitFor();
  assert.match(await notice.textContent(), /로그인 수단\(네이버\)으로/);
  let started;
  await exists.ctx.route('**/api/auth/naver**', async route => {
    started = new URL(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: 'naver' });
  });
  await exists.page.getByRole('button', { name: '네이버로 시작하기' }).click();
  await exists.page.waitForURL(url => url.pathname === '/api/auth/naver');
  const back = new URL(started.searchParams.get('redirect'));
  for (const [name, value] of params) assert.equal(back.searchParams.get(name), value);
  assert.equal(back.searchParams.has('social_error') || back.searchParams.has('methods'), false);
  await exists.ctx.close();
  console.log('Browser: a duplicate social signup names the existing login method and keeps SSO parameters.');

  // 약관 동의 기록: 안내를 보고 누른 때만, 보여 준 문서만 적는다
  const platformDocs = [{ service: 'platform', document: 'terms' }, { service: 'platform', document: 'privacy' }];
  const authorizeStub = ctx => ctx.route('**/api/auth/authorize**', route => route.fulfill({ contentType: 'text/html', body: 'authorized' }));
  const toAuthorize = url => url.pathname === '/api/auth/authorize';
  const hapbbiParams = new URLSearchParams({ ...Object.fromEntries(params), client_id: 'hapbbi' });

  const social = await context();
  await authorizeStub(social.ctx);
  await social.ctx.route('**/api/auth/kakao**', async route => { // 카카오를 다녀와 로그인된 것으로 친다
    social.state.loggedIn = true;
    await route.fulfill({ status: 302, headers: { location: new URL(route.request().url()).searchParams.get('redirect') } });
  });
  await social.page.goto(origin + '/login?' + hapbbiParams);
  const ownTerms = social.page.getByRole('link', { name: '햅삐플랜 이용약관' });
  await ownTerms.waitFor();
  assert.equal(await ownTerms.getAttribute('href'), '/legal/hapbbi/terms');
  await social.page.getByRole('button', { name: '카카오로 시작하기' }).click();
  await social.page.waitForURL(toAuthorize);
  assert.deepEqual(social.state.consents, [{
    documents: [platformDocs[0], { service: 'hapbbi', document: 'terms' }, platformDocs[1]], method: 'login',
  }]);
  // 이미 로그인돼 있어 안내를 보지 않고 지나가면 적지 않는다
  await social.page.goto(origin + '/login?' + hapbbiParams);
  await social.page.waitForURL(toAuthorize);
  assert.equal(social.state.consents.length, 1);
  await social.ctx.close();

  // 기록이 실패해도 로그인은 막지 않는다
  const unrecorded = await context({ consentStatus: 500 });
  await unrecorded.page.goto(origin + '/login');
  await unrecorded.page.getByLabel('이메일', { exact: true }).fill('member@example.test');
  await unrecorded.page.getByRole('button', { name: '인증코드 받기', exact: true }).click();
  await unrecorded.page.getByLabel('6자리 인증코드').fill('123456');
  await unrecorded.page.getByRole('button', { name: '이메일로 로그인', exact: true }).click();
  await unrecorded.page.waitForURL(origin + '/profile');
  assert.deepEqual(unrecorded.state.consents, [{ documents: platformDocs, method: 'login' }]);
  await unrecorded.ctx.close();

  // 가입 완료·서비스 첫 연결은 적힌 뒤에만 넘어간다
  const joining = await context({ loggedIn: true, consentStatus: 500, user: { ...account, email: '' } });
  await authorizeStub(joining.ctx);
  await joining.page.goto(origin + '/register?' + params);
  await joining.page.locator('#email').fill('new@example.test');
  await joining.page.getByRole('button', { name: '가입 완료', exact: true }).click();
  await joining.page.getByText('약관 동의를 저장하지 못했습니다.', { exact: false }).waitFor();
  joining.state.consentStatus = 201;
  await joining.page.getByRole('button', { name: '가입 완료', exact: true }).click();
  await joining.page.waitForURL(toAuthorize);
  assert.deepEqual(joining.state.consents.at(-1), { documents: platformDocs, method: 'signup' });
  await joining.ctx.close();

  const connecting = await context({ loggedIn: true });
  await authorizeStub(connecting.ctx);
  await connecting.page.goto(origin + '/consent?' + new URLSearchParams({ ...Object.fromEntries(params), client_id: 'park050' }));
  await connecting.page.getByRole('checkbox', { name: '(필수) 이용약관' }).check();
  await connecting.page.getByRole('checkbox', { name: '(필수) 개인정보처리방침' }).check();
  assert.equal(connecting.state.consents, undefined);
  await connecting.page.getByRole('button', { name: '계속', exact: true }).click();
  await connecting.page.waitForURL(toAuthorize);
  assert.deepEqual(connecting.state.consents, [{
    documents: [platformDocs[0], { service: 'park050', document: 'privacy' }], method: 'sso_connect',
  }]);
  assert.equal(connecting.state.marketing[0].agreed, false);
  await connecting.ctx.close();
  console.log('Browser: terms consent is recorded only for documents shown and acted on.');

  // 서비스 로고: 서비스가 없으면 CI, 있으면 API 가 고른 그림, 그 그림이 깨지면 CI
  const loginLogo = async (query, logo) => {
    const { ctx, page } = await context();
    if (logo) await ctx.route('**/api/auth/client/*/logo', route => route.fulfill(logo));
    await page.goto(origin + '/login' + query);
    const img = page.locator('img[alt="' + (query ? '연동 서비스' : '파란대나무숲') + '"]');
    await img.waitFor();
    await page.waitForFunction(el => el.complete && el.naturalWidth > 0, await img.elementHandle());
    const src = await img.getAttribute('src');
    assert.equal(await page.getByText('ID', { exact: true }).count(), 0);
    if (process.env.LOGO_UI_SCREENSHOT) await page.screenshot({ path: `${process.env.LOGO_UI_SCREENSHOT}${query ? (logo ? 'service' : 'broken') : 'platform'}.png` });
    await ctx.close();
    return src;
  };
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="14" fill="#e4572e"/></svg>';
  assert.equal(await loginLogo(''), '/favicon.svg');
  assert.match(await loginLogo('?client_id=demo', { contentType: 'image/svg+xml', body: icon }), /\/api\/auth\/client\/demo\/logo$/);
  assert.equal(await loginLogo('?client_id=demo'), '/favicon.svg');
  console.log('Browser: the login logo is the platform CI by default, the service icon when given, and the CI again if it breaks.');

  const disabled = await context({ enabled: false });
  await disabled.page.goto(origin + '/login');
  await disabled.page.getByText('현재 이메일 인증을 사용할 수 없습니다. 다른 로그인 수단을 이용해주세요.').waitFor();
  assert.equal(await disabled.page.getByRole('button', { name: 'Google로 시작하기' }).count(), 1);
  await disabled.ctx.close();
  console.log('Browser: disabled configuration leaves social login available. All UI checks passed.');
} finally {
  await browser?.close();
  if (server?.pid && server.exitCode === null) {
    process.kill(-server.pid, 'SIGTERM');
    await new Promise(resolve => server.once('exit', resolve));
  }
  if (path.dirname(sandbox) === root && path.basename(sandbox).startsWith('.verify-email-ui-')) {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
