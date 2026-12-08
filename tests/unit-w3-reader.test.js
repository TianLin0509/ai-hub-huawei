'use strict';
// w3 只读取数（2026-12-08，core/w3-reader）：Agent 会话借 Hub 的 w3 登录只读公司内网页面。
// 要守住的：只读公司域名；员工助手优先、接口地址跳过它、它停在登录页时交给登录中心；未登录给一句人话下一步；
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const policy = require('../core/w3-reader/policy');
const { W3Reader, readyPattern, eligibleSession, EXTRACT_SCRIPT } = require('../core/w3-reader/service');
const { w3ReaderEnabled } = require('../core/w3-reader/gate');

const DOMAIN = 'example.com';
const quiet = { log() {}, warn() {} };

function fakeWeclaw({ usable = true, page = null } = {}) {
  const calls = { fetch: [], ok: 0, fail: [] };
  return {
    calls,
    usable: async () => usable,
    fetchPage: async (url, opts) => { calls.fetch.push({ url, opts }); return page || { ok: true, content: '正文 '.repeat(50), finalUrl: url, title: '页面' }; },
    succeed: () => { calls.ok += 1; },
    fail: (f, why) => { calls.fail.push(why); },
  };
}

function fakeCenter(result) {
  const calls = [];
  return {
    calls,
    withPage: async (opts, fn) => { calls.push(opts.feature); return fn({ signal: new AbortController().signal, send: async () => ({}) }); },
    runResult: result,
  };
}

function reader({ weclaw = null, center = null, runInEdge = null, ...rest } = {}) {
  return new W3Reader({ dataDir: '', center: () => center, weclaw, domain: () => DOMAIN, logger: quiet,
    runInEdge: runInEdge || (async () => center?.runResult || { ok: false, error: '没有结果' }), ...rest });
}

test('policy: only company-domain http(s) pages are readable', () => {
  assert.equal(policy.checkUrl('https://w3.example.com/next/indexa.html#top', DOMAIN).url, 'https://w3.example.com/next/indexa.html');
  assert.equal(policy.checkUrl('https://example.com/', DOMAIN).ok, true);
  for (const bad of ['https://evil.com/?x=example.com', 'https://example.com.evil.com/', 'https://10.1.2.3/', 'http://localhost/',
    'file:///C:/x', 'javascript:alert(1)', 'https://u:p' + String.fromCharCode(64) + 'w3.example.com/', 'https://w3.example.com:8443/', 'not a url']) {
    assert.equal(policy.checkUrl(bad, DOMAIN).ok, false, bad);
  }
  assert.equal(policy.checkUrl('https://w3.example.com/', '').reason, 'no-domain');
  assert.equal(policy.looksLikeApi('https://w3.example.com/service/rest/task/x'), true);
  assert.equal(policy.looksLikeApi('https://w3.example.com/next/indexa.html'), false);
  const t = policy.tidyText('a  b\n\n\n\nc' + 'x'.repeat(40000), 1000);
  assert.equal(t.truncated, true);
  assert.equal(t.text.length, 1000);
  assert.ok(t.text.startsWith('a b\n\nc'));
  assert.equal(policy.clampChars(999999), policy.TEXT_MAX);
  assert.equal(policy.looksLikeLoginText('扫码登录 账号登录', 'https://w3.example.com/'), true);
  assert.equal(policy.looksLikeLoginText('正文', 'https://login.example.com/login1/'), true);
});

test('readyPattern: company sites count as arrived, single sign-on hosts and look-alikes do not', () => {
  const re = readyPattern(DOMAIN);
  assert.ok(re.test('https://w3.example.com/next/'));
  assert.ok(re.test('https://a.b.example.com'));
  assert.ok(!re.test('https://login.example.com/login1/'));
  assert.ok(!re.test('https://uniportal.example.com/'));
  assert.ok(!re.test('https://example.com.evil.com/'));
  assert.ok(/document\.body/.test(EXTRACT_SCRIPT) && !/fetch\(|XMLHttpRequest|cookie/i.test(EXTRACT_SCRIPT));
});

test('gate: company target on by default, env and target switches turn it off; isolated tests can force it on', () => {
  const dist = (target, off) => ({ target, featureEnabled: n => !(off && n === 'w3Reader') });
  assert.equal(w3ReaderEnabled({}, dist('company')), true);
  assert.equal(w3ReaderEnabled({}, dist('company', true)), false);
  assert.equal(w3ReaderEnabled({ CLAUDE_HUB_W3_READER: '0' }, dist('company')), false);
  assert.equal(w3ReaderEnabled({}, dist(null)), false);
  assert.equal(w3ReaderEnabled({ CLAUDE_HUB_W3_READER: '1' }, dist(null)), false);
  assert.equal(w3ReaderEnabled({ CLAUDE_HUB_W3_READER: '1', CLAUDE_HUB_DATA_DIR: 'x' }, dist(null)), true);
});

test('employee assistant is tried first and no browser is opened when it answers', async () => {
  const w = fakeWeclaw();
  const c = fakeCenter({ ok: true, value: { title: 'x', href: 'x', text: 'x' } });
  const r = await reader({ weclaw: w, center: c }).read({ url: 'https://w3.example.com/next/indexa.html', callerSessionId: 's1' });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'weclaw');
  assert.equal(c.calls.length, 0);
  assert.equal(w.calls.ok, 1);
});

test('API addresses skip the employee assistant and go to the login center', async () => {
  const w = fakeWeclaw();
  const c = fakeCenter({ ok: true, value: { title: '', href: 'https://w3.example.com/service/rest/x', text: '{"a":1}' } });
  const r = await reader({ weclaw: w, center: c }).read({ url: 'https://w3.example.com/service/rest/x' });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'center');
  assert.equal(r.text, '{"a":1}');
  assert.equal(w.calls.fetch.length, 0);
  assert.deepEqual(c.calls, ['w3-reader']);
});

test('employee assistant stuck on a login page falls back to the login center and counts a failure', async () => {
  const w = fakeWeclaw({ page: { ok: true, content: '扫码登录', finalUrl: 'https://login.example.com/', title: '' } });
  const c = fakeCenter({ ok: true, value: { title: 'T', href: 'https://w3.example.com/a', text: '内容' } });
  const r = await reader({ weclaw: w, center: c }).read({ url: 'https://w3.example.com/a' });
  assert.equal(r.via, 'center');
  assert.equal(w.calls.fail.length, 1);
});

test('the login center gets a fixed read-only script, the company ready pattern and the shared page', async () => {
  let seen = null;
  const c = fakeCenter(null);
  const rd = reader({ center: c, runInEdge: async opts => { seen = opts; return { ok: true, value: { title: 'T', href: 'https://3ms.example.com/b', text: ' 你好 ' } }; } });
  const r = await rd.read({ url: 'https://3ms.example.com/b', maxChars: 600 });
  assert.equal(r.ok, true);
  assert.equal(r.text, '你好');
  assert.equal(seen.script, EXTRACT_SCRIPT);
  assert.ok(seen.page && seen.readyUrl.test('https://3ms.example.com/b'));
  assert.ok(!seen.writeScript);
});

test('not signed in: one plain sentence telling the user where to sign in, no retry loop', async () => {
  const c = fakeCenter({ ok: false, needsLogin: true, error: '需要登录' });
  const r = await reader({ center: c }).read({ url: 'https://w3.example.com/a' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'need-login');
  assert.match(r.message, /登录 w3/);
  assert.match(r.message, /xGate/);
});

test('a page that ends up off the company domain is not returned', async () => {
  const w = fakeWeclaw({ page: { ok: true, content: '外站正文 '.repeat(60), finalUrl: 'https://www.example.org/x', title: 'x' } });
  const r1 = await reader({ weclaw: w }).read({ url: 'https://w3.example.com/a' });
  assert.equal(r1.code, 'left-company');
  assert.ok(!('text' in r1));
  const c = fakeCenter({ ok: true, value: { title: 'x', href: 'https://www.example.org/y', text: '外站' } });
  const r2 = await reader({ center: c }).read({ url: 'https://w3.example.com/service/rest/a' });
  assert.equal(r2.code, 'left-company');
  // S2：最终落脚页同样只认 https + 443 + 无账号密码（file:、http、非 443 一律不算公司页）；本机假门户测试要显式打开开关
  for (const u of ['http://w3.example.com/', 'https://w3.example.com:9443/', 'http://w3.example.com:8080/', 'file://w3.example.com/c$/x', 'https://u:p' + String.fromCharCode(64) + 'w3.example.com/']) assert.equal(policy.onCompanyHost(u, DOMAIN), false, u);
  assert.equal(policy.onCompanyHost('https://w3.example.com:443/a', DOMAIN), true);
  assert.equal(policy.onCompanyHost('http://w3.localhost:5555/', 'localhost', { insecureTest: true }), true);
  assert.equal(policy.onCompanyHost('http://w3.localhost:5555/', 'localhost'), false);
  assert.equal(policy.onCompanyHost('https://example.com.evil.com/', DOMAIN), false);
});

test('action-like links (logout, approve, delete, submit) are refused before any browser work', async () => {
  for (const u of ['https://w3.example.com/logout', 'https://sso.example.com/sso/logout?x=1', 'https://w3.example.com/flow?action=approve&id=1',
    'https://w3.example.com/task/delete/9', 'https://w3.example.com/a%2Fsubmit']) {
    assert.ok(['action-link', 'auth-path'].includes(policy.checkUrl(u, DOMAIN).reason), u);
  }
  for (const u of ['https://w3.example.com/next/indexa.html', 'https://3ms.example.com/blog/approved-list-2026', 'https://w3.example.com/service/rest/task/tasklists']) {
    assert.equal(policy.checkUrl(u, DOMAIN).ok, true, u);
  }
});

test('each session gets its own pass; the same session keeps one', () => {
  const rd = reader({});
  const a = rd.mcpEntry('a').env.HUB_W3_READER_PASS, a2 = rd.mcpEntry('a').env.HUB_W3_READER_PASS, b = rd.mcpEntry('b').env.HUB_W3_READER_PASS;
  assert.match(a, /^[a-f0-9]{48}$/);
  assert.equal(a, a2);
  assert.notEqual(a, b);
  assert.equal(rd.passes.get(b), 'b');
});

test('calls that waited too long in the queue answer busy instead of running late', async () => {
  let t = 0;
  const c = fakeCenter(null);
  const rd = reader({ center: c, now: () => t, queueMaxMs: 25000,
    runInEdge: async () => { t += 30000; return { ok: true, value: { title: '', href: 'https://w3.example.com/', text: 'x' } }; } });
  const [r1, r2] = await Promise.all([rd.read({ url: 'https://w3.example.com/', callerSessionId: 'a' }), rd.read({ url: 'https://w3.example.com/', callerSessionId: 'b' })]);
  assert.equal(r1.ok, true);
  assert.equal(r2.code, 'busy');
});

test('the login-center read gets only the time left before the call deadline', async () => {
  let seen = null;
  const rd = reader({ center: fakeCenter(null), totalMs: 50000, runInEdge: async o => { seen = o; return { ok: true, value: { title: '', href: 'https://w3.example.com/', text: 'x' } }; } });
  await rd.read({ url: 'https://w3.example.com/' });
  assert.ok(seen.timeoutMs <= 45000 && seen.timeoutMs >= 15000, String(seen.timeoutMs));
  assert.ok(seen.loginGraceMs < seen.timeoutMs);
});

test('https only, no loopback or IP literals, and auth callback paths are refused', () => {
  for (const u of ['http://w3.example.com/', 'https://[::1]/', 'https://127.0.0.1/', 'https://localhost/', 'https://w3.example.com:80/',
    'https://w3.example.com/oauth2/authorize?client_id=x', 'https://w3.example.com/api/token', 'https://login.example.com/sso/']) {
    assert.equal(policy.checkUrl(u, DOMAIN).ok, false, u);
  }
  assert.equal(policy.checkUrl('https://w3.example.com/oauth/x', DOMAIN).reason, 'auth-path');
  assert.equal(policy.onAuthPage('https://login.example.com/login1/'), true);
  assert.equal(policy.onAuthPage('https://w3.example.com/cas/callback'), true);
  assert.equal(policy.onAuthPage('https://w3.example.com/next/'), false);
});

test('a read that lands on an auth callback page returns need-login and no body', async () => {
  const c = fakeCenter({ ok: true, value: { title: '', href: 'https://w3.example.com/oauth/callback?code=x', text: 'secret-ish' } });
  const r = await reader({ center: c }).read({ url: 'https://w3.example.com/next/' });
  assert.equal(r.code, 'need-login');
  assert.ok(!('text' in r));
});

test('offset paging and same-company link summary', async () => {
  const body = 'A'.repeat(1000) + 'B'.repeat(1000);
  const links = [{ text: '文档一', href: 'https://3ms.example.com/doc/1#top' }, { text: '文档一', href: 'https://3ms.example.com/doc/1' },
    { text: '外站', href: 'https://www.example.org/' }, { text: '退出', href: 'https://w3.example.com/logout' }, { text: '', href: 'https://w3.example.com/x' },
    { text: '明文', href: 'http://w3.example.com/y' }, { text: '流程', href: 'https://w3.example.com/flow/list' }];
  const c = fakeCenter({ ok: true, value: { title: 'T', href: 'https://w3.example.com/next/', text: body, links } });
  const rd = reader({ center: c });
  const p1 = await rd.read({ url: 'https://w3.example.com/next/', maxChars: 600 });
  assert.equal(p1.text, 'A'.repeat(600));
  assert.equal(p1.nextOffset, 600);
  const p2 = await rd.read({ url: 'https://w3.example.com/next/', maxChars: 600, offset: 1500 });
  assert.equal(p2.text, 'B'.repeat(500));
  assert.equal(p2.truncated, false);
  assert.ok(!('nextOffset' in p2));
  assert.deepEqual(p1.links, [{ text: '文档一', href: 'https://3ms.example.com/doc/1' }, { text: '流程', href: 'https://w3.example.com/flow/list' }]);
});

test('employee assistant: HTML is turned into lines and links resolved; empty or EXTRACT_FAILED falls back to the login center', async () => {
  const html = '<html><head><script>var x=1</script></head><body><div>第一行</div><p>第二行 &amp; 更多</p><a href="/doc/9">九号文档</a>' + '<p>填充</p>'.repeat(40) + '</body></html>';
  const w = fakeWeclaw({ page: { ok: true, content: html, finalUrl: 'https://w3.example.com/list', title: '列表' } });
  const r = await reader({ weclaw: w }).read({ url: 'https://w3.example.com/list' });
  assert.equal(r.via, 'weclaw');
  assert.match(r.text, /^第一行\n第二行 & 更多/);
  assert.ok(!/var x/.test(r.text));
  assert.deepEqual(r.links, [{ text: '九号文档', href: 'https://w3.example.com/doc/9' }]);
  assert.equal(w.calls.fetch[0].opts.format, 'html');
  const w2 = fakeWeclaw({ page: { ok: false, code: 'EXTRACT_FAILED', message: 'x' } });
  const c = fakeCenter({ ok: true, value: { title: '', href: 'https://jx.example.com/a', text: '动态页正文' } });
  const r2 = await reader({ weclaw: w2, center: c }).read({ url: 'https://jx.example.com/a' });
  assert.equal(r2.via, 'center');
  assert.equal(w2.calls.fail.length, 1);
});

test('no channel at all and bad addresses fail fast with a reason', async () => {
  const r = await reader({}).read({ url: 'https://w3.example.com/a' });
  assert.equal(r.code, 'unavailable');
  const bad = await reader({ center: fakeCenter({ ok: true }) }).read({ url: 'https://www.example.org/' });
  assert.equal(bad.code, 'not-company');
});

test('per-session rate limit and one-at-a-time queue', async () => {
  let running = 0, peak = 0;
  const c = fakeCenter(null);
  const rd = reader({ center: c, rateMax: 3, runInEdge: async () => { running += 1; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 20)); running -= 1; return { ok: true, value: { title: '', href: 'https://w3.example.com/', text: 'x' } }; } });
  const rs = await Promise.all([1, 2, 3, 4].map(() => rd.read({ url: 'https://w3.example.com/', callerSessionId: 'a' })));
  assert.equal(peak, 1);
  assert.deepEqual(rs.map(r => r.ok), [true, true, true, false]);
  assert.equal(rs[3].code, 'rate-limited');
  assert.equal((await rd.read({ url: 'https://w3.example.com/', callerSessionId: 'b' })).ok, true);
});

test('session plan: ordinary Claude / CodeAgent sessions only, appended after earlier plans', () => {
  assert.equal(eligibleSession({ kind: 'claude', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'claude-resume', opts: {} }), true);
  assert.equal(eligibleSession({ kind: 'claude', opts: { purpose: 'relay' } }), false);
  assert.equal(eligibleSession({ kind: 'claude', opts: { meetingId: 'm' } }), false);
  assert.equal(eligibleSession({ kind: 'claude', opts: { autonomous: true } }), false);
  assert.equal(eligibleSession({ kind: 'powershell', opts: {} }), false);
  assert.equal(eligibleSession({ kind: 'deepseek-legacy', opts: {} }), true);
  const rd = reader({});
  rd.bridge = { url: 'http://127.0.0.1:1/tool' };
  rd.endpointFile = 'E';
  assert.equal(rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, null).mcp[0].name, 'w3_reader');
  const merged = rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, { mcp: { name: 'pet_reminder' }, env: { A: '1' } });
  assert.deepEqual(merged.mcp.map(e => e.name), ['pet_reminder', 'w3_reader']);
  assert.equal(merged.env.A, '1');
  assert.deepEqual(rd.sessionPlan({ kind: 'claude', opts: { id: 's', purpose: 'avatar-agent' } }, {}), {});
  rd.bridge = null;
  assert.equal(rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, null), null);
});

test('MCP process round trip through the local endpoint (stdio, hidden window)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-'));
  const c = fakeCenter({ ok: true, value: { title: '门户', href: 'https://w3.example.com/next/', text: '待办 3 条' } });
  const rd = new W3Reader({ dataDir: dir, center: () => c, domain: () => DOMAIN, logger: quiet, runInEdge: async () => c.runResult });
  await rd.start();
  const entry = rd.mcpEntry('sess-1');
  const child = spawn(process.execPath, entry.args, { env: { ...process.env, ...entry.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.set(m.id, m); } });
  const ask = (id, method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return new Promise((res, rej) => { const t0 = Date.now(); const tick = () => replies.has(id) ? res(replies.get(id)) : (Date.now() - t0 > 15000 ? rej(new Error('no reply')) : setTimeout(tick, 20)); tick(); }); };
  try {
    assert.equal((await ask(1, 'initialize', {})).result.serverInfo.name, 'w3-reader');
    assert.deepEqual((await ask(2, 'tools/list', {})).result.tools.map(t => t.name), ['w3_read_page']);
    const ok = (await ask(3, 'tools/call', { name: 'w3_read_page', arguments: { url: 'https://w3.example.com/next/' } })).result;
    assert.ok(!ok.isError);
    assert.match(ok.content[0].text, /标题：门户[\s\S]*通道：center[\s\S]*待办 3 条/);
    const endpoint = JSON.parse(fs.readFileSync(entry.env.HUB_W3_READER_ENDPOINT, 'utf8'));
    assert.deepEqual(Object.keys(endpoint), ['url']);
    assert.ok(!ok.content[0].text.includes(entry.env.HUB_W3_READER_PASS));
    // 身份由每会话通行证决定：没有或伪造的通行证一律 403，自填的会话请求头不起作用
    const post = auth => fetch(endpoint.url, { method: 'POST', headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json', 'X-Hub-W3-Reader-Session': 'sess-1' }, body: JSON.stringify({ name: 'w3_read_page', arguments: { url: 'https://w3.example.com/' } }) });
    assert.equal((await post('')).status, 403);
    assert.equal((await post('Bearer ' + 'ab'.repeat(24))).status, 403);
    assert.equal((await post('Bearer ' + entry.env.HUB_W3_READER_PASS)).status, 200);
    const bad = (await ask(4, 'tools/call', { name: 'w3_read_page', arguments: { url: 'https://www.example.org/' } })).result;
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /not-company/);
  } finally {
    child.kill();
    rd.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('injection chain: Claude config file, Codex pinned entry, DSH (ACP) mcpServers; other providers stay off ACP; switch off = nothing', t => {
  const { SessionManager } = require('../core/session-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-chain-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const rd = reader({});
  rd.bridge = { url: 'http://127.0.0.1:1/tool' };
  rd.endpointFile = path.join(dir, 'endpoint.json');
  const other = { mcp: { name: 'home_bridge', command: 'x', args: [] } };
  const holder = { extraMcpProvider: request => rd.sessionPlan(request, other) };
  const claude = SessionManager.prototype._withExtraMcp.call(holder, 'claude', { id: 'c1' });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(claude.mcpConfigFile, 'utf8')).mcpServers), ['home_bridge', 'w3_reader']);
  const codex = SessionManager.prototype._withExtraMcp.call(holder, 'codex', { id: 'x1' });
  assert.deepEqual(codex.codexPinnedMcpEntries.map(e => e.name), ['home_bridge', 'w3_reader']);
  const dsh = SessionManager.prototype._withExtraMcp.call(holder, 'deepseek-acp', { id: 'd1' });
  assert.deepEqual(dsh.extraAcpMcpServers.map(s => s.name), ['w3_reader']);
  assert.ok(dsh.extraAcpMcpServers[0].env.some(e => e.name === 'HUB_W3_READER_PASS' && /^[a-f0-9]{48}$/.test(e.value)));
  const offHolder = { extraMcpProvider: () => other };
  assert.equal(SessionManager.prototype._withExtraMcp.call(offHolder, 'deepseek-acp', { id: 'd2' }).extraAcpMcpServers, undefined);
});

test('DSH options: Hub extra ACP servers are appended (stdio only, no duplicate names, never into the assistant)', t => {
  const acp = require('../core/acp-profiles');
  const proxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-dsh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['m1'], model: 'm1' }));
  const entry = path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridgeDir = path.join(root, 'bridge'); fs.mkdirSync(bridgeDir); fs.writeFileSync(path.join(bridgeDir, 'package.json'), '{}');
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway', acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridgeDir } } } };
  const server = { name: 'w3_reader', command: 'node', args: ['mcp.js'], env: [{ name: 'HUB_W3_READER_PASS', value: 'p' }] };
  const built = acp.buildAcpOptions('deepseek-acp', { id: 's1', cwd: root, model: 'm1', extraAcpMcpServers: [server, { ...server }, { name: 'bad', type: 'http', url: 'http://x' }] }, config, data, { ...process.env });
  assert.deepEqual(built.mcpServers.map(s => s.name), ['w3_reader']);
});

// ---- 2026-12-09 异构审查返工（S1–S4、M1–M6） ----
test('S1: credential parameters and login hosts are refused on input, landing and links; returned url has no hash', async () => {
  for (const u of ['https://w3.example.com/callback?code=abc', 'https://w3.example.com/home?ticket=ST-1-x', 'https://w3.example.com/#access_token=t',
    'https://w3.example.com/a?id_token=1', 'https://w3.example.com/a;jsessionid=abc', 'https://login.example.com/x', 'https://uniportal.example.com/',
    'https://w3.example.com/a?SAMLResponse=x', 'https://w3.example.com/a?x=1%26refresh_token%3D2']) {
    assert.equal(policy.checkUrl(u, DOMAIN).ok, false, u);
  }
  for (const landing of ['https://w3.example.com/home?ticket=ST-1', 'https://w3.example.com/x#access_token=1', 'https://w3.example.com/cb?code=9']) {
    const c = fakeCenter({ ok: true, value: { title: '', href: landing, text: '正文' } });
    const r = await reader({ center: c }).read({ url: 'https://w3.example.com/next/' });
    assert.equal(r.code, 'need-login', landing);
    assert.ok(!('text' in r) && !('url' in r));
  }
  const c = fakeCenter({ ok: true, value: { title: '', href: 'https://w3.example.com/next/#sec', text: '正文',
    links: [{ text: '带票据', href: 'https://w3.example.com/a?ticket=1' }, { text: '令牌片段', href: 'https://w3.example.com/b#id_token=x' }, { text: '正常', href: 'https://w3.example.com/c#part' }] } });
  const ok = await reader({ center: c }).read({ url: 'https://w3.example.com/next/' });
  assert.equal(ok.url, 'https://w3.example.com/next/');
  assert.deepEqual(ok.links, [{ text: '正常', href: 'https://w3.example.com/c' }]);
});

test('S2: ready pattern locks https + 443 in production; the insecure test origin needs an explicit switch', async () => {
  const re = readyPattern(DOMAIN);
  assert.ok(re.test('https://w3.example.com/a') && re.test('https://w3.example.com:443/a'));
  assert.ok(!re.test('http://w3.example.com/a') && !re.test('https://w3.example.com:9443/a') && !re.test('file://w3.example.com/c/x'));
  assert.ok(readyPattern('localhost', { insecureTest: true }).test('http://w3.localhost:5555/'));
  const c = fakeCenter({ ok: true, value: { title: '', href: 'http://w3.example.com/a', text: '明文页' } });
  assert.equal((await reader({ center: c }).read({ url: 'https://w3.example.com/a' })).code, 'left-company');
  assert.equal(new W3Reader({}).insecureTest, false);
});

test('S3: mixed / double encoding and matrix params cannot smuggle logout or oauth; doc slugs are not over-blocked', () => {
  assert.equal(policy.decodeOnce('%ZZ/log%6Fut'), '%ZZ/logout');
  assert.deepEqual(policy.variants('a%252Flogout'), ['a%252Flogout', 'a%2Flogout', 'a/logout']);
  for (const u of ['https://w3.example.com/%ZZ/log%6Fut', 'https://w3.example.com/a%252Flogout', 'https://w3.example.com/x/logout;jsessionid=abc',
    'https://w3.example.com/oauth;v=1/callback', 'https://w3.example.com/doLogout', 'https://w3.example.com/userLogout', 'https://w3.example.com/approveTask',
    'https://w3.example.com/api/getToken', 'https://w3.example.com/sign_out', 'https://w3.example.com/f?action=approve', 'https://w3.example.com/f?op=doDelete',
    'https://w3.example.com/logout.do', 'https://w3.example.com/%25ZZ%2Flogout']) {
    assert.equal(policy.checkUrl(u, DOMAIN).ok, false, u);
  }
  for (const u of ['https://w3.example.com/wiki/oauth-guide', 'https://3ms.example.com/blog/how-to-delete-branch', 'https://w3.example.com/docs/jwt-token-design',
    'https://3ms.example.com/blog/approved-list', 'https://w3.example.com/userRemoved', 'https://w3.example.com/cancelled-orders', 'https://w3.example.com/a/b%ZZc']) {
    assert.equal(policy.checkUrl(u, DOMAIN).ok, true, u);
  }
});

test('S4: mcp.js is materialized on real disk next to endpoint.json and the entry points to it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-s4-'));
  const rd = new W3Reader({ dataDir: dir, logger: quiet, domain: () => DOMAIN });
  t.after(() => { rd.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await rd.start();
  const entry = rd.mcpEntry('s');
  assert.equal(entry.args[0], path.join(dir, 'w3-reader', 'mcp.js'));
  assert.ok(fs.existsSync(entry.args[0]));
  assert.equal(fs.readFileSync(entry.args[0], 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'core', 'w3-reader', 'mcp.js'), 'utf8'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'w3-reader')).filter(f => f.endsWith('.tmp')), []);
  assert.equal(new W3Reader({ dataDir: '' }).mcpEntry('s').args[0], path.join(__dirname, '..', 'core', 'w3-reader', 'mcp.js'));
});

test('S4: DSH marks Hub-injected MCP as non-fatal at startup, user MCP stays fatal, and no extra field reaches session/new', t => {
  const acp = require('../core/acp-profiles');
  const proxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-dsh2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['m1'], model: 'm1' }));
  const entry = path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridgeDir = path.join(root, 'bridge'); fs.mkdirSync(bridgeDir); fs.writeFileSync(path.join(bridgeDir, 'package.json'), '{}');
  const userMcp = path.join(root, 'user-mcp.json');
  fs.writeFileSync(userMcp, JSON.stringify([{ name: 'mine', command: 'node', args: ['x.js'], env: [] }]));
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway', acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridgeDir, mcpConfigPath: userMcp } } } };
  const server = { name: 'w3_reader', command: 'node', args: ['mcp.js'], env: [{ name: 'HUB_W3_READER_PASS', value: 'p' }] };
  const mods = path.join(root, 'mods'); fs.mkdirSync(mods);
  // DSH 终端（TUI）模式：MCP 写进启动补丁，failOnStartupError 在这里生效
  const built = acp.buildAcpOptions('deepseek-acp', { id: 's1', cwd: root, model: 'm1', dshCliRuntime: { modules: mods, tuiPackage: 'x' }, extraAcpMcpServers: [server] }, config, data, {});
  assert.deepEqual(built.mcpServers.map(s => s.name), ['mine', 'w3_reader']);
  assert.ok(built.mcpServers.every(s => !('optional' in s)));
  // 启动补丁写在 --patch 指向的 acp-route.yaml 里；只断言布尔结果，不把整段配置（含环境变量）打进失败信息
  const patchFile = built.launch.args[built.launch.args.indexOf('--patch') + 1];
  const yaml = fs.readFileSync(patchFile, 'utf8').replace(/\s+/g, ' ');
  const fatalOf = name => { const m = new RegExp(`"serverName": "${name}", "failOnStartupError": (true|false)`).exec(yaml); return m ? m[1] : 'missing'; };
  assert.equal(fatalOf('mine'), 'true');
  assert.equal(fatalOf('w3_reader'), 'false');
});

test('M1: hub team members get it; visitors, remote CodeAgent and earlier {} veto do not', () => {
  assert.equal(eligibleSession({ kind: 'claude', opts: { hubTeamMember: true } }), true);
  assert.equal(eligibleSession({ kind: 'claude', opts: { visitorAccess: 'readonly' } }), false);
  assert.equal(eligibleSession({ kind: 'codeagent', opts: { codeagentRemote: { host: 'x' } } }), false);
  const rd = reader({});
  rd.bridge = { url: 'http://127.0.0.1:1/tool' };
  const veto = {};
  assert.equal(rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, veto), veto);
  assert.equal(rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, { env: { A: '1' } }).mcp[0].name, 'w3_reader');
});

test('M2: identity by constant-time pass match, revoke, and bounded maps', () => {
  const rd = reader({});
  const pass = rd.passFor('a');
  assert.equal(rd.identityOf('Bearer ' + pass), 'a');
  assert.equal(rd.identityOf('Bearer ' + pass.toUpperCase()), null);
  assert.equal(rd.identityOf('Bearer ' + 'f'.repeat(48)), null);
  assert.equal(rd.identityOf(pass), null);
  rd.rateOk('a');
  rd.revokeSession('a');
  assert.equal(rd.identityOf('Bearer ' + pass), null);
  assert.ok(!rd.calls.has('a'));
  for (let i = 0; i < 520; i += 1) { rd.passFor('s' + i); rd.rateOk('s' + i); }
  assert.ok(rd.passes.size <= 500 && rd.calls.size <= 500);
  assert.equal(rd.identityOf('Bearer ' + rd.passFor('s519')), 's519');
});

test('M4: employee assistant landing off-company is refused at once; landing on a login/ticket page falls back to the login center', async () => {
  const w = fakeWeclaw({ page: { ok: true, content: '外站 '.repeat(80), finalUrl: 'https://www.example.org/', title: '' } });
  const c = fakeCenter({ ok: true, value: { title: '', href: 'https://w3.example.com/a', text: '中心正文' } });
  const r = await reader({ weclaw: w, center: c }).read({ url: 'https://w3.example.com/a' });
  assert.equal(r.code, 'left-company');
  assert.equal(c.calls.length, 0);
  assert.equal(w.calls.ok, 0);
  const w2 = fakeWeclaw({ page: { ok: true, content: '正文 '.repeat(80), finalUrl: 'https://w3.example.com/home?ticket=ST-9', title: '' } });
  const c2 = fakeCenter({ ok: true, value: { title: '', href: 'https://w3.example.com/a', text: '中心正文' } });
  const r2 = await reader({ weclaw: w2, center: c2 }).read({ url: 'https://w3.example.com/a' });
  assert.equal(r2.via, 'center');
  assert.deepEqual(w2.calls.fail, ['停在登录页']);
  assert.equal(w2.calls.ok, 0);
});

test('M5: a bridge that fails to start leaves no half-started state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-reader-m5-'));
  fs.writeFileSync(path.join(dir, 'w3-reader'), 'a file where the directory should be');
  const rd = new W3Reader({ dataDir: dir, logger: quiet });
  await assert.rejects(rd.start());
  assert.equal(rd.bridge, null);
  assert.equal(rd.sessionPlan({ kind: 'claude', opts: { id: 's' } }, null), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
