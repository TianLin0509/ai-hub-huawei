'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const pool = require('../core/lan-pool');
const { LanPoolGateway } = require('../main/lan-pool-gateway');
const { LanPoolService } = require('../main/lan-pool-service');
const model = pool.MODEL_IDS[0];
function temp(t) { const p = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lan-pool-')); t.after(() => fs.rmSync(p, { recursive: true, force: true })); return p; }
async function settledMember(f, member) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const row = f.gateway.status().members.find(m => m.id === member.id);
    if (row?.active === 0) return row;
    assert.ok(Date.now() < deadline, '服务端未完成请求结算：' + JSON.stringify(row));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function fixture(t, options = {}) {
  const dataDir = temp(t); pool.write(dataDir, { host: { enabled: true, members: [] } });
  const a = pool.addMember(dataDir, { name: '同事甲', ...options }), b = pool.addMember(dataDir, { name: '同事乙' });
  const calls = [], open = new Set(); let delay = 0, linger = 0, streamError = false, extra = '';
  const upstream = http.createServer(async (req, res) => {
    let text = ''; for await (const c of req) text += c;
    calls.push({ url: req.url, key: req.headers.authorization, body: JSON.parse(text) });
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    if (delay) await new Promise(r => setTimeout(r, delay));
    if (streamError) res.write('data: {"error":{"message":"synthetic error"}}\n\n');
    if (extra) res.write(extra);
    res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    if (linger) await new Promise(r => setTimeout(r, linger));
    res.end();
  });
  upstream.on('connection', s => { open.add(s); s.once('close', () => open.delete(s)); });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const gateway = new LanPoolGateway({ dataDir, host: '127.0.0.1', getEndpoint: () => ({ port: upstream.address().port, key: 'localOnlyKey'.repeat(4) }),
    getSnapshot: async () => ({ ok: true, shared: true, rows: [], models: pool.MODEL_IDS, ready: true }) });
  await gateway.start(0);
  t.after(async () => { await gateway.stop(); for (const s of open) s.destroy(); await new Promise(r => upstream.close(r)); });
  const origin = `http://127.0.0.1:${gateway.status().port}`;
  const call = (secret, url = '/v1/chat/completions', extra = {}) => fetch(origin + url, {
    method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', ...extra.headers },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: '测试' }], stream: true }), ...extra,
  });
  return { dataDir, a, b, calls, gateway, origin, call, setDelay: n => { delay = n; }, setLinger: n => { linger = n; }, setStreamError: v => { streamError = v; }, setExtra: v => { extra = v; } };
}

test('member secrets are hashed, names stay local, and identical session tags have separate namespaces', t => {
  const dir = temp(t); const a = pool.addMember(dir, { name: '甲' }), b = pool.addMember(dir, { name: '乙' });
  assert.equal(JSON.stringify(pool.read(dir)).includes(a.secret), false);
  assert.equal(JSON.stringify(pool.publicSettings(dir)).includes('secretHash'), false);
  assert.notEqual(pool.authenticate(dir, a.secret + '.same').tag, pool.authenticate(dir, b.secret + '.same').tag);
  assert.equal(pool.authenticate(dir, 'bad'), null); assert.equal(pool.authenticate(dir, a.secret + '.x.y'), null);
  pool.revoke(dir, a.member.id); assert.equal(pool.authenticate(dir, a.secret), null); assert.ok(pool.authenticate(dir, b.secret));
});

test('quota snapshot is an allowlist, deduplicates, keeps timestamps and model-specific windows', t => {
  const raw = { rows: [{ id: 'private-id', label: 'private name', state: 'ready', note: 'sensitive', path: 'C:/private',
    usage: { at: 1000, modelsAt: 2000, secret: 'do-not-export', models: [{ name: model + '-Auto', day: { pct: 35, used: '35K', total: '100K', password: 'no' } }] } },
  { id: 'same', sameAsPersonal: true }, { id: 'absent', present: false }] };
  const result = pool.quotaSnapshot(raw, { accounts: [{ id: 'private-id', sessions: 2, models: [model], modelsAuthoritative: true }] }, 3000);
  assert.equal(result.rows.length, 1); assert.equal(result.rows[0].usage.models[0].day.pct, 35);
  assert.equal(result.rows[0].usage.models[0].name, model); assert.equal(result.rows[0].usage.models[0].day.used, '35K');
  assert.equal(result.rows[0].usage.modelsAt, 2000); assert.equal(result.rows[0].activeSessions, 2);
  const text = JSON.stringify(result); for (const secret of ['private-id', 'private name', 'sensitive', 'C:/private', 'do-not-export', 'password']) assert.ok(!text.includes(secret), secret);
});

test('public addresses, ambiguous connection URLs and invalid ports are refused', () => {
  for (const u of ['http://8.8.8.8:18766', 'http://example.com', 'http://192.168.1.1/x', 'http://a:b@10.0.0.1', 'http://10.0.0.1?q=x']) assert.throws(() => pool.address(u));
  assert.equal(pool.address('http://192.168.0.1:18766/'), 'http://192.168.0.1:18766');
  assert.equal(pool.address('http://100.100.96.100:18766'), 'http://100.100.96.100:18766');
  assert.throws(() => pool.bindAddress('0.0.0.0'));
  assert.throws(() => pool.port(80)); assert.throws(() => pool.port(70000));
});

test('only authenticated model/snapshot routes are reachable, with no admin access or browser origin', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('bad')).status, 401);
  for (const p of ['/admin/shutdown', '/admin/status', '/session/send', '/v1/chat/completions?x=1']) assert.equal((await f.call(f.a.secret, p)).status, 404);
  assert.equal((await f.call(f.a.secret, undefined, { headers: { authorization: 'Bearer ' + f.a.secret, 'content-type': 'application/json', origin: 'http://evil.example' } })).status, 403);
  const snapshot = await pool.fetchSnapshot({ address: f.origin, key: f.a.secret }); assert.equal(snapshot.shared, true);
  assert.equal(f.calls.length, 0);
});

test('three protocols stream verbatim, and upstream receives local key plus person/session namespace', async t => {
  const f = await fixture(t);
  for (const route of ['/v1/messages', '/v1/responses', '/v1/chat/completions']) {
    const response = await f.call(f.a.secret + '.session', route); assert.equal(response.status, 200);
    assert.match(await response.text(), /你好/);
  }
  await (await f.call(f.b.secret + '.session')).text();
  assert.equal(f.calls.length, 4); assert.equal(f.calls[0].key, f.calls[2].key); assert.notEqual(f.calls[0].key, f.calls[3].key);
  assert.equal(f.calls[0].key.includes(f.a.secret), false);
  assert.equal(f.gateway.status().members.find(m => m.id === f.a.member.id).succeeded, 3);
  const beta = await f.call(f.a.secret, '/v1/messages?beta=true'); assert.equal(beta.status, 200); await beta.text();
});

test('a slow response retains its concurrency slot; other colleagues can continue', async t => {
  const f = await fixture(t, { maxConcurrent: 1 }); f.setDelay(150);
  const first = await f.call(f.a.secret);
  const blocked = await f.call(f.a.secret); assert.equal(blocked.status, 429); assert.equal(blocked.headers.get('retry-after'), '10');
  const other = await f.call(f.b.secret); assert.equal(other.status, 200);
  await Promise.all([first.text(), other.text()]); assert.equal((await f.call(f.a.secret)).status, 200);
});

test('revoking a member aborts its live stream and does not revoke another person', async t => {
  const f = await fixture(t); f.setDelay(200);
  const active = await f.call(f.a.secret); const reading = active.text().catch(() => 'aborted');
  pool.revoke(f.dataDir, f.a.member.id); f.gateway.kick(f.a.member.id);
  assert.equal(await reading, 'aborted'); assert.equal((await f.call(f.a.secret)).status, 401);
  const other = await f.call(f.b.secret); assert.equal(other.status, 200); await other.text();
});

test('member request rate limits are independent', async t => {
  const f = await fixture(t, { rpm: 1 }); await (await f.call(f.a.secret)).text();
  assert.equal((await f.call(f.a.secret)).status, 429); const other = await f.call(f.b.secret); assert.equal(other.status, 200); await other.text();
});

test('a DSH client leaving after DONE counts as success, while an SSE error at HTTP 200 counts as failure', async t => {
  const f = await fixture(t); f.setLinger(120);
  const response = await f.call(f.a.secret); const reader = response.body.getReader(); let text = '';
  while (!text.includes('[DONE]')) { const { value, done } = await reader.read(); if (done) break; text += Buffer.from(value).toString('utf8'); }
  await reader.cancel();
  // Fetch cancellation only acknowledges the local reader; the server observes
  // the socket closing on a later turn. Wait for settlement, never for a success.
  const a = await settledMember(f, f.a.member);
  assert.equal(a.succeeded, 1); assert.equal(a.failed, 0); assert.equal(a.requests, 1);
  f.setLinger(0); f.setStreamError(true); await (await f.call(f.b.secret)).text();
  const b = await settledMember(f, f.b.member);
  assert.equal(b.succeeded, 0); assert.equal(b.failed, 1); assert.equal(b.requests, 1);
});

test('client failure preserves dated readings and blocks launching without falling back to local credentials', async t => {
  const f = await fixture(t); const dir = temp(t);
  const proxy = { state: 'running' }; const s = new LanPoolService({ dataDir: dir, proxyService: proxy });
  await s.connect({ address: f.origin, key: f.a.secret });
  assert.equal(s.client().key, f.a.secret); assert.equal(s.settings().client.key, undefined);
  await f.gateway.stop(); const offline = await s.snapshot({ force: true });
  assert.equal(offline.connection, 'offline'); assert.equal(offline.ready, false); assert.equal(offline.shared, true);
  await assert.rejects(s.connect({ address: f.origin, key: 'a'.repeat(48) })); assert.equal(s.client().key, f.a.secret);
});

test('expired account logins are shown as needing the host to log in, rather than as rate limiting', () => {
  const snapshot = pool.quotaSnapshot({ rows: [{ id: 'login', state: 'ready' }] }, { accounts: [{ id: 'login', coolingUntil: Date.now() + 60000, coolingReason: 'credential' }] });
  assert.equal(snapshot.rows[0].state, 'login-required'); assert.equal(snapshot.rows[0].avoid, null);
});

test('a disconnected shared panel still shows its last percentage even without a local CLI installation', () => {
  const { quotaView, renderQuota } = require('../renderer/codeagent-quota-panel-view');
  const now = Date.now();
  const view = quotaView({ shared: true, connection: 'offline', message: '口令已撤销', rows: [{ id: 'shared-1', label: '共享号 1', state: 'login-required',
    usage: { at: now, models: [{ name: model, day: { pct: 35 } }] } }] }, { installed: false, now });
  assert.equal(view.visible, true); assert.equal(view.installed, true); assert.equal(view.usable, 0);
  assert.match(renderQuota(view, { now }), /65%/); assert.match(renderQuota(view, { now }), /口令已撤销/);
});

test('host sharing can always be stopped after its network interface disappears', async t => {
  const dir = temp(t); pool.write(dir, { host: { enabled: true, port: 18766, bindAddress: '192.168.254.254', members: [] } });
  const service = new LanPoolService({ dataDir: dir, proxyService: { syncWithConfig() {} } });
  await service.configureHost({ enabled: false }); assert.equal(pool.read(dir).host.enabled, false);
});

test('connecting and disconnecting restores previous API configuration and preserves later manual API edits', async t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage'));
  const f = await fixture(t), dir = temp(t), handlers = new Map();
  let config = { providers: { claude: { backend: 'api', base_url: 'https://example.test', api_key: 'synthetic-old-key', model: 'synthetic-previous-model',
    api_profiles: [{ id: 'one', apiKey: 'synthetic-one-key' }, { id: 'two', apiKey: 'synthetic-two-key' }] },
    codex: { backend: 'api', api_key: 'synthetic-codex-key', own_api: { api_key: 'synthetic-stash-key' } } },
    acp: { companyApi: { baseURL: 'https://dsh.test', apiKey: 'synthetic-dsh-key', model: 'synthetic-dsh-model' } } };
  const previous = JSON.stringify(config.providers.claude);
  const previousDsh = { ...config.acp.companyApi };
  const proxyService = { syncWithConfig: async () => {}, state: 'stopped' };
  const service = new LanPoolService({ dataDir: dir, proxyService });
  require('../main/ipc/lan-pool-handlers').registerLanPoolIpc({ handle: (name, fn) => handlers.set(name, fn) }, { service,
    readConfig: () => config, saveConfig: v => { config = v; }, clearConfig() {}, changed() {}, proxyService });
  const connected = await handlers.get('lan-pool:connect')({}, { address: f.origin, key: f.a.secret }); assert.equal(connected.ok, true);
  assert.equal(config.providers.claude.backend, 'proxy'); assert.equal(service.clientProxyStatus().shared, true);
  const disk = fs.readFileSync(path.join(dir, 'lan-pool', 'settings.json'), 'utf8');
  for (const secret of ['synthetic-old-key', 'synthetic-one-key', 'synthetic-two-key', 'synthetic-codex-key', 'synthetic-stash-key', 'synthetic-dsh-key']) assert.equal(disk.includes(secret), false);
  assert.match(disk, /encrypted_api_key/); assert.match(disk, /encryptedApiKey/);
  config.providers.codex = { backend: 'api', base_url: 'https://manual.example.test', api_key: 'synthetic-new-key' };
  const disconnected = await handlers.get('lan-pool:disconnect')({}); assert.equal(disconnected.ok, true);
  assert.deepEqual(config.providers.claude, JSON.parse(previous)); assert.equal(config.providers.codex.api_key, 'synthetic-new-key');
  assert.equal(service.client(), null); assert.deepEqual(config.acp.companyApi, previousDsh);
});

test('共享恢复点直接经 service.connect 保存也加密，重连保留原恢复点且不泄露 Key', async t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage'));
  const f = await fixture(t), dir = temp(t);
  const service = new LanPoolService({ dataDir: dir, proxyService: { state: 'stopped' } });
  const previous = { claude: { api_key: 'fixture-lan-original', api_profiles: [{ apiKey: 'fixture-lan-second' }] },
    codex: { api_key: 'fixture-lan-codex', own_api: { api_key: 'fixture-lan-codex-stash' } },
    dsh: { apiKey: 'fixture-lan-dsh', own_api: { api_key: 'fixture-lan-stash' } } };
  await service.connect({ address: f.origin, key: f.a.secret }, { previous });
  await service.connect({ address: f.origin, key: f.b.secret }, { previous: { claude: { api_key: 'fixture-lan-replacement' } } });
  const disk = fs.readFileSync(path.join(dir, 'lan-pool', 'settings.json'), 'utf8');
  assert.doesNotMatch(disk, /fixture-lan-/);
  assert.deepEqual(pool.openPrevious(pool.read(dir).client.previous), previous);
  assert.equal(previous.claude.api_key, 'fixture-lan-original');
});

test('共享池加密不可用时不落盘、不切换本机线路，保留原配置', async t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => null);
  const f = await fixture(t), dir = temp(t), handlers = new Map();
  pool.write(dir, { host: { enabled: false, members: [] }, client: null });
  const file = path.join(dir, 'lan-pool', 'settings.json'), previousDisk = fs.readFileSync(file, 'utf8');
  const config = { providers: { claude: { backend: 'api', api_key: 'fixture-lan-original' } } };
  let saves = 0;
  const service = new LanPoolService({ dataDir: dir, proxyService: { state: 'stopped' } });
  require('../main/ipc/lan-pool-handlers').registerLanPoolIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    service, readConfig: () => config, saveConfig: () => { saves++; }, clearConfig() {}, changed() {}, proxyService: { syncWithConfig() {} },
  });
  const result = await handlers.get('lan-pool:connect')({}, { address: f.origin, key: f.a.secret });
  assert.equal(result.ok, false); assert.match(result.error, /加密不可用/);
  assert.equal(saves, 0); assert.equal(config.providers.claude.backend, 'api');
  assert.equal(fs.readFileSync(file, 'utf8'), previousDisk);
});

test('共享池旧明文恢复点可断开恢复；后续任何共享设置写入都清除旧明文字段', t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage'));
  const dir = temp(t);
  const previous = { claude: { api_key: 'fixture-old-lan-key' }, codex: null, dsh: { apiKey: 'fixture-old-lan-dsh' } };
  const state = { client: { enabled: true, previous } };
  const file = path.join(dir, 'lan-pool', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(pool.openPrevious(pool.read(dir).client.previous), previous);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixture-old-lan-/);
  pool.write(dir, pool.read(dir));
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixture-old-lan-/);
  assert.deepEqual(pool.openPrevious(pool.read(dir).client.previous), previous);
});

test('非 Electron 进程读取共享状态不解密恢复点、不误报补 Key，也不改动密文', t => {
  const secrets = require('../core/own-api-secrets');
  t.mock.method(secrets, 'safeStorage', () => require('./helpers/fake-safe-storage'));
  const dir = temp(t);
  pool.write(dir, { client: { enabled: true, address: 'http://10.0.0.1:18766', key: 'a'.repeat(48),
    previous: { claude: { backend: 'api', api_key: 'fixture-node-read-key' } } } });
  const file = path.join(dir, 'lan-pool', 'settings.json'), before = fs.readFileSync(file, 'utf8');
  t.mock.method(secrets, 'safeStorage', () => null);
  const view = pool.publicSettings(dir);
  assert.deepEqual(view.client, { address: 'http://10.0.0.1:18766', connected: true, keySet: true });
  assert.doesNotMatch(JSON.stringify(view), /apiKeyNeedsInput|api_keyNeedsInput|fixture-node-read-key|encrypted_api_key/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('Claude and Codex routes use the LAN host and bypass system proxies; DSH uses the same dedicated key', t => {
  const dir = temp(t), key = 'a'.repeat(48); pool.write(dir, { client: { enabled: true, address: 'http://10.0.0.1:18766', key } });
  const proxy = require('../core/company-model-proxy');
  const claude = {}; proxy.applyClaudeEnv(claude, { dataDir: dir, sessionId: 'same', model });
  assert.equal(claude.ANTHROPIC_BASE_URL, 'http://10.0.0.1:18766'); assert.ok(claude.NO_PROXY.includes('10.0.0.1')); assert.equal(claude.ANTHROPIC_AUTH_TOKEN, key + '.same');
  const codex = {}; proxy.applyCodexEnv(codex, { dataDir: dir, sessionId: 'same', model, projectDir: dir });
  assert.ok(codex.NO_PROXY.includes('10.0.0.1')); assert.match(fs.readFileSync(path.join(codex.CODEX_HOME, 'config.toml'), 'utf8'), /10\.0\.0\.1:18766\/v1/);
  assert.equal(proxy.dshRoute({ dataDir: dir, sessionId: 'same', model }).key, key + '.same');
});

test('5.5.15 launch cards show shared per-model availability and direct colleagues to the host', () => {
  const cards = require('../renderer/launch-model-cards');
  const status = { shared: true, state: 'running', accounts: [
    { id: 'shared1', models: [model], modelsAuthoritative: true },
    { id: 'shared2', models: [pool.MODEL_IDS[1]], modelsAuthoritative: true },
    { id: 'shared3', paused: true, models: [model], modelsAuthoritative: true },
  ] };
  assert.equal(cards.proxyBadge(status, model).text, '共享可用 · 1 个号');
  assert.equal(cards.proxyBadge({ ...status, state: 'not-ready', message: '共享主机离线' }, model).text, '共享主机暂不可用');
  const route = require('../renderer/company-route-view'); route.updateStatus(status);
  const info = route.routeInfo({ id: 'shared-session', kind: 'claude', companyRoute: 'proxy', currentModel: { id: model } });
  assert.equal(info.source, '共享号池'); assert.match(info.title, /共享主机/); assert.doesNotMatch(info.title, /第一次回答/);
  route.updateStatus(null);
});

// ---- 2026-11-07 鲁棒性增强（Claude）----
test('a damaged settings file is set aside and sharing resets to off instead of breaking company sessions', t => {
  const dir = temp(t); fs.mkdirSync(path.join(dir, 'lan-pool'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lan-pool/settings.json'), '{ half written');
  const v = pool.read(dir); assert.equal(v.host.enabled, false); assert.equal(v.client, null);
  assert.ok(fs.readdirSync(path.join(dir, 'lan-pool')).some(n => n.startsWith('settings.json.corrupt-')));
});

test('one pasted invite line fills both the address and the key', () => {
  const key = 'ab'.repeat(24), line = pool.formatInvite('http://10.20.30.40:18766', key);
  assert.deepEqual(pool.parseInvite(line, ''), { address: 'http://10.20.30.40:18766', key });
  assert.deepEqual(pool.parseInvite('http://10.20.30.40:18766/', key.toUpperCase()), { address: 'http://10.20.30.40:18766', key });
});

test('a revoked key is reported as revoked and keeps account states; recovery is noticed', async t => {
  const f = await fixture(t); const dir = temp(t), notices = [];
  const s = new LanPoolService({ dataDir: dir, proxyService: { state: 'running' }, onNotice: n => notices.push(n.text) });
  await s.connect({ address: pool.formatInvite(f.origin, f.a.secret), key: '' });
  pool.revoke(f.dataDir, f.a.member.id);
  const revoked = await s.snapshot({ force: true });
  assert.equal(revoked.connection, 'revoked'); assert.equal(revoked.revoked, true);
  assert.ok(notices.some(n => n.includes('撤销')));
  // The watchdog stops polling a revoked key; the colleague reconnects with a new key.
  const fetched = s.fetchedAt; await s.tick(); assert.equal(s.fetchedAt, fetched);
});

test('host sharing recovers by itself after a failed start, and follows a changed office address', async t => {
  const dir = temp(t), notices = [];
  const proxy = { state: 'not-ready', ensureRunning: async () => ({ state: proxy.state, code: proxy.state === 'running' ? null : 'UPSTREAM', message: '签名缓存不在' }), syncWithConfig: async () => {} };
  pool.write(dir, { host: { enabled: true, port: 0, bindAddress: '127.0.0.1', members: [] } });
  const s = new LanPoolService({ dataDir: dir, proxyService: proxy, onNotice: n => notices.push(n.text) });
  t.after(() => s.stop());
  await assert.rejects(s.sync(), /签名缓存/);
  assert.equal(s.hostHealth().phase, 'error'); assert.ok(notices[0].includes('自动重试'));
  await s.tick(); assert.equal(s.gateway.server, null);
  proxy.state = 'running'; await s.tick();
  assert.equal(s.hostHealth().phase, 'serving'); assert.ok(notices.at(-1).includes('自动恢复'));
  // Simulate DHCP: the saved address is no longer on this PC.
  const original = pool.localAddresses; pool.localAddresses = () => ['10.9.8.7'];
  t.after(() => { pool.localAddresses = original; });
  pool.write(dir, { ...pool.read(dir), host: { ...pool.read(dir).host, bindAddress: '10.1.1.1' } });
  await s.gateway.stop();
  await s.sync().catch(() => {}); // 10.9.8.7 does not exist on the test machine; the switch itself is what is checked
  assert.equal(pool.read(dir).host.bindAddress, '10.9.8.7'); assert.deepEqual([s.addressChanged.from, s.addressChanged.to], ['10.1.1.1', '10.9.8.7']);
  assert.equal(pool.read(dir).host.addressChange.to, '10.9.8.7', '地址变化记进设置文件；右上角提示等新地址监听成功后再出（见后面的测试）');
});

test('host error notice is dismissed only after real recovery, and manual off dismisses it too', async t => {
  const dir = temp(t), notices = [];
  const proxy = { state: 'not-ready', code: 'UPSTREAM', ensureRunning: async () => ({ state: proxy.state, code: proxy.code, message: '签名缓存不在' }), syncWithConfig: async () => {} };
  pool.write(dir, { host: { enabled: true, port: 0, bindAddress: '127.0.0.1', members: [] } });
  const s = new LanPoolService({ dataDir: dir, proxyService: proxy, onNotice: n => notices.push(n) });
  t.after(() => s.stop());
  await s.sync().catch(() => {});
  const errorKey = notices[0].noticeKey;
  assert.ok(notices[0].persistent && /^lan-pool:host-error:/.test(errorKey), 'key 带错误码');
  assert.ok(errorKey.startsWith(notices[0].dismissKey + ':'), '换原因时先按前缀收掉旧的那条');
  proxy.code = 'INITIALIZING'; await s.tick();
  assert.equal(notices.filter(n => /自动恢复/.test(n.text || '') || (n.dismissKey && !n.text)).length, 0, '模型服务还在初始化不算恢复');
  proxy.state = 'running'; proxy.code = null; await s.tick();
  assert.ok(/自动恢复/.test(notices.at(-1).text) && errorKey.startsWith(notices.at(-1).dismissKey + ':'), '真正就绪才收掉暂停提示条');
  proxy.state = 'not-ready'; proxy.code = 'UPSTREAM'; await s.gateway.stop(); await s.sync().catch(() => {});
  const before = notices.length;
  await s.configureHost({ enabled: false });
  assert.equal(notices.length, before + 1);
  assert.equal(notices.at(-1).dismissKey, 'lan-pool:host-error');
  assert.equal(notices.at(-1).text, undefined, '手动关共享只收条，不出新提示');
});

test('address-change banner: once per new address, only after the new address is listening, record survives restart', async t => {
  const dir = temp(t), notices = [];
  const proxy = { state: 'running', ensureRunning: async () => ({ state: 'running' }), syncWithConfig: async () => {} };
  pool.write(dir, { host: { enabled: true, port: 0, bindAddress: '127.0.0.1', members: [] } });
  const s = new LanPoolService({ dataDir: dir, proxyService: proxy, onNotice: n => notices.push(n) });
  t.after(() => s.stop());
  let startFails = false;
  s.gateway.start = async () => { if (startFails) throw Object.assign(new Error('bind failed'), { code: 'EADDRNOTAVAIL' }); };
  const original = pool.localAddresses; t.after(() => { pool.localAddresses = original; });
  const banners = () => notices.filter(n => /变成了/.test(n.text || '')).map(n => n.text.match(/变成了 (\S+)，/)[1]);
  const move = async (from, to) => {
    pool.localAddresses = () => [to];
    pool.write(dir, { ...pool.read(dir), host: { ...pool.read(dir).host, bindAddress: from } });
    await s.sync().catch(() => {});
  };
  startFails = true; await move('10.1.1.1', '10.9.8.7');
  assert.deepEqual(banners(), [], '新地址没监听起来前不提示，也不标记已提示');
  startFails = false; await s.sync();
  assert.deepEqual(banners(), ['10.9.8.7'], '起来后补发');
  await move('10.9.8.7', '10.9.8.8');
  await move('10.9.8.7', '10.9.8.8');
  assert.deepEqual(banners(), ['10.9.8.7', '10.9.8.8'], '每变到一个新地址提示一次，同一目标地址不重复');
  const keys = notices.filter(n => /变成了/.test(n.text || '')).map(n => [n.noticeKey, n.dismissKey]);
  assert.deepEqual(keys, [['lan-pool:address:10.9.8.7', 'lan-pool:address'], ['lan-pool:address:10.9.8.8', 'lan-pool:address']], 'key 带目标地址，闸门不把第二次变化当重复；新条先收旧条');
  const restarted = new LanPoolService({ dataDir: dir, proxyService: proxy }); t.after(() => restarted.stop());
  assert.deepEqual([restarted.hostHealth().addressChanged.from, restarted.hostHealth().addressChanged.to], ['10.9.8.7', '10.9.8.8'], '重启后设置页仍能看到');
  await s.configureHost({ enabled: false });
  assert.equal(pool.read(dir).host.addressChange, null, '关共享后旧记录作废');
});

test('concurrent sync requests share one start', async t => {
  const dir = temp(t); let calls = 0;
  const proxy = { state: 'running', ensureRunning: async () => { calls++; await new Promise(r => setTimeout(r, 30)); return { state: 'running' }; }, syncWithConfig: async () => {} };
  pool.write(dir, { host: { enabled: true, port: 0, bindAddress: '127.0.0.1', members: [] } });
  const s = new LanPoolService({ dataDir: dir, proxyService: proxy }); t.after(() => s.stop());
  await Promise.all([s.sync(), s.sync(), s.sync()]);
  assert.equal(calls, 1); assert.equal(s.hostHealth().phase, 'serving');
});

test('shared views: offline host is not counted as usable and is not shown as "needs login"', () => {
  const view = require('../renderer/lan-pool-view'), now = Date.now();
  const row = { id: 's1', label: '共享号 1', state: 'ready', avoid: null, usage: { modelsAt: now, models: [{ name: model, day: { pct: 30 } }] } };
  const online = view.clientSummary({ shared: true, connection: 'online', rows: [row] }, now);
  assert.equal(online.ready, 1); assert.equal(online.rows[0].quota.text, '70% 剩余');
  const offline = view.clientSummary({ shared: true, connection: 'offline', rows: [row] }, now);
  assert.equal(offline.ready, 0); assert.equal(offline.state.label, '主机离线');
  const { quotaView } = require('../renderer/codeagent-quota-panel-view');
  const q = quotaView({ shared: true, connection: 'offline', rows: [{ ...row, present: true }] }, { now });
  assert.equal(q.usable, 0); assert.equal(q.rows[0].needsLogin, false);
  const html = view.accountCard({ client: { connected: true, address: 'http://10.0.0.2:18766' } }, { shared: true, connection: 'revoked', rows: [row] }, now);
  assert.ok(html.includes('口令已撤销'));
});

test('host stats: presence, tool, tokens and limits are recorded per colleague and survive a Hub restart', async t => {
  const { LanPoolStats, usageOf, toolOf } = require('../core/lan-pool-stats');
  const f = await fixture(t, { rpm: 2 });
  f.setExtra('data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":300}}\n\n');
  await pool.fetchSnapshot({ address: f.origin, key: f.a.secret });
  for (let i = 0; i < 2; i++) await (await f.call(f.a.secret, undefined, { headers: { authorization: 'Bearer ' + f.a.secret, 'content-type': 'application/json', 'user-agent': 'claude-cli/2.1.0 (external, cli)' } })).text();
  assert.equal((await f.call(f.a.secret)).status, 429);
  const members = pool.read(f.dataDir).host.members;
  let v = f.gateway.stats.view(members, f.gateway.live());
  const a = v.rows.find(r => r.name === '同事甲'), b = v.rows.find(r => r.name === '同事乙');
  assert.equal(a.online, true); assert.equal(a.ip, '127.0.0.1'); assert.match(a.client, /^AI Hub /);
  assert.equal(a.today.requests, 2); assert.equal(a.today.succeeded, 2); assert.equal(a.today.limited, 1);
  assert.equal(a.today.tokensIn, 2400); assert.equal(a.today.tokensOut, 600);
  assert.equal(a.today.tools['Claude Code'], 2); assert.equal(a.today.models[model].requests, 2);
  assert.equal(b.online, false); assert.equal(b.today.requests, 0);
  assert.deepEqual(v.events.map(e => e.kind).sort(), ['limit', 'online']);
  assert.equal(v.totals.online, 1); assert.equal(v.totals.requests, 2);
  // The colleague sees today's numbers too, not only this Hub run.
  const mine = await pool.fetchSnapshot({ address: f.origin, key: f.a.secret });
  assert.equal(mine.myUsage.scope, 'today'); assert.equal(mine.myUsage.requests, 2); assert.equal(mine.myUsage.tokens, 3000);
  f.gateway.stats.flush();
  v = new LanPoolStats(f.dataDir).view(members);
  assert.equal(v.rows.find(r => r.name === '同事甲').today.tokensIn, 2400);
  assert.ok(!fs.readFileSync(path.join(f.dataDir, 'lan-pool', 'usage.json'), 'utf8').includes('测试'), 'no prompt text is stored');
  // Token counters across the three protocols.
  assert.deepEqual(usageOf({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } }), { in: 100, out: 1 });
  assert.deepEqual(usageOf({ type: 'message_delta', usage: { output_tokens: 42 } }), { in: 0, out: 42 });
  assert.deepEqual(usageOf({ type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 3 } } }), { in: 7, out: 3 });
  assert.equal(toolOf('codex_cli_rs/0.50'), 'Codex'); assert.equal(toolOf(''), '未知');
});

test('host stats: old days are pruned, a colleague goes offline after the presence window, revocation is logged', t => {
  const { LanPoolStats, ONLINE_MS } = require('../core/lan-pool-stats');
  const dir = temp(t); let now = Date.UTC(2026, 10, 1, 2);
  const s = new LanPoolStats(dir, { now: () => now }), m = { id: 'm1', name: '甲', maxConcurrent: 2, rpm: 60 };
  s.seen(m, { ip: '::ffff:10.1.2.3' }); s.finish(m, s.request(m, { model }), { ok: true });
  assert.equal(s.view([m]).rows[0].ip, '10.1.2.3');
  now += ONLINE_MS + 1000; assert.equal(s.view([m]).rows[0].online, false);
  s.revoked(m); assert.equal(s.view([m]).events[0].kind, 'revoke');
  now += 20 * 86400000; s.finish(m, s.request(m, { model }), { ok: false, status: 502 }); s.flush();
  const kept = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'lan-pool', 'usage.json'), 'utf8')).members.m1.days);
  assert.equal(kept.length, 1);
  assert.equal(s.view([m]).events[0].kind, 'error');
});
