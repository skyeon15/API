// 회원이 적은 주소로 나가는 요청이 내부망에 닿지 않는지, 서명키 없이는 서버가 뜨지 않는지 확인한다.
// 로컬 서버와 가짜 DNS 만 쓴다(외부 네트워크·DB 없음).
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { isIP } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const output = mkdtempSync(path.join(root, '.verify-public-fetch-'));
let server;
try {
  execFileSync(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p',
    'apps/api/tsconfig.build.json', '--outDir', output, '--incremental', 'false'], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(output, 'package.json'), JSON.stringify({ type: 'module' }));

  // 이름마다 정해 둔 주소로 답하는 가짜 DNS. 모듈이 lookup 을 가져가기 전에 바꿔야 한다
  const table = { 'internal.example': ['127.0.0.1'], 'mixed.example': ['93.184.215.14', '10.0.0.5'], 'public.example': ['93.184.215.14'] };
  const looked = [];
  dns.lookup = (host, options, callback) => {
    if (isIP(host)) return callback(null, host, isIP(host)); // server.listen 용
    looked.push(host);
    const found = table[host];
    if (!found) return callback(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
    callback(null, found.map(address => ({ address, family: 4 })));
  };
  syncBuiltinESMExports();
  const compiled = file => import(pathToFileURL(path.join(output, file)).href);
  const { publicFetch, publicLookup, isPublicAddress, isInternalHost } = await compiled('common/utils/public-fetch.util.js');

  let hits = 0;
  server = http.createServer((_req, res) => { hits++; res.end('internal secret'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'internal secret'); // 서버는 살아 있다
  hits = 0;
  for (const host of ['127.0.0.1', '2130706433', '0x7f.1', '127.1', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', 'localhost', 'internal.example', 'mixed.example']) {
    await assert.rejects(publicFetch(`http://${host}:${port}`), error => /내부 주소/.test(error.cause?.message), host);
  }
  assert.equal(hits, 0, 'No blocked request may reach the internal server');
  assert.ok(looked.includes('internal.example'), 'Names are checked after resolution');

  for (const bad of ['10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254', '100.77.160.37', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'nonsense']) assert.equal(isPublicAddress(bad), false, bad);
  for (const good of ['8.8.8.8', '104.16.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(good), true, good);
  for (const [host, internal] of [['localhost', true], ['a.localhost', true], ['LOCALHOST.', true], ['[::1]', true], ['10.0.0.1', true], ['service.example', false], ['8.8.8.8', false]]) {
    assert.equal(isInternalHost(host), internal, host);
  }
  const resolve = (host, options = {}) => new Promise((done, fail) => publicLookup(host, options, (error, ...rest) => error ? fail(error) : done(rest)));
  assert.deepEqual(await resolve('public.example'), ['93.184.215.14', 4]);
  assert.deepEqual(await resolve('public.example', { all: true }), [[{ address: '93.184.215.14', family: 4 }]]);
  await assert.rejects(resolve('missing.example'), /ENOTFOUND/);
  console.log('Outbound: literal, encoded, IPv6, resolved and mixed-answer internal addresses never receive a request.');

  const { ServiceWebhookService } = await compiled('users/service-webhook.service.js');
  const saved = [];
  const repo = { create: row => row, save: async row => (saved.push(row), row), findBy: async () => [] , update: async (_id, row) => saved.push(row) };
  const webhooks = new ServiceWebhookService(repo);
  for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://2130706433/x', 'https://[::1]/x', 'https://100.77.160.37/x', 'http://service.example/x']) {
    await assert.rejects(webhooks.create('u', { url }, []), error => error.getStatus() === 400, url);
  }
  assert.equal((await webhooks.create('u', { url: 'https://service.example/x' }, [])).url, 'https://service.example/x');
  console.log('Webhook registration: internal callback addresses are refused.');

  const { jwtSecret } = await compiled('common/utils/jwt-secret.util.js');
  for (const value of [undefined, '', 'pds-jwt-secret', 'x'.repeat(31)]) {
    if (value === undefined) delete process.env.API_JWT_SECRET; else process.env.API_JWT_SECRET = value;
    assert.throws(jwtSecret, /API_JWT_SECRET/);
  }
  process.env.API_JWT_SECRET = 'x'.repeat(32);
  assert.equal(jwtSecret(), 'x'.repeat(32));
  console.log('JWT secret: missing, empty, short and former default values are refused.');
} finally {
  server?.close();
  rmSync(output, { recursive: true, force: true });
}
