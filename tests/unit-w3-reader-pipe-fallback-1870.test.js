'use strict';
// #1870：登录中心的 Edge 安全管道连续启动失败后（pipe-unsupported），会话的 w3 读页 / 搜索要退回原来的登录方式
// （不带登录中心页面调 runInEdge，复制本机 Edge 登录态），不能把「不可用」原样回给会话；写阶段已进入的不重试。
// 挂载判据同步放宽：管道不可用时即便没登录、没员工助手也照样挂工具（否则会话连工具都看不到）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { W3Reader, EXTRACT_SCRIPT } = require('../core/w3-reader/service');
const rules = require('../core/hub-tools-mcp/mount-rules');

const DOMAIN = 'example.com';
const quiet = { log() {}, warn() {} };
const PIPE_DOWN = { ok: false, unavailable: true, launchFailed: true, writePhaseEntered: false, error: '安全通道不可用' };

function setup(centerResult, legacy = async () => ({ ok: true, value: { title: '标题', href: 'https://3ms.example.com/a', text: '正文 x' } })) {
  const center = { calls: 0, withPage: async () => { center.calls += 1; return centerResult; } };
  const runs = [];
  const rd = new W3Reader({ dataDir: '', center: () => center, weclaw: null, weclawCli: false, domain: () => DOMAIN, logger: quiet,
    runInEdge: async opts => { runs.push(opts); return legacy(opts); } });
  return { rd, runs, center };
}

test('#1870 read: login center pipe failed before any write -> falls back to the old login path once, without a page', async () => {
  const { rd, runs, center } = setup(PIPE_DOWN);
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.via, 'legacy');
  assert.match(r.text, /正文/);
  assert.equal(center.calls, 1);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].page, undefined);
  assert.equal(runs[0].copyLoginState, undefined, '旧路默认复制本机 Edge 登录态');
  assert.equal(runs[0].script, EXTRACT_SCRIPT);
  assert.ok(runs[0].readyUrl.test('https://3ms.example.com/a'));
  assert.ok(runs[0].timeoutMs > 0);
});

test('#1870 read: write phase already entered -> no fallback, the center result is returned as is', async () => {
  const { rd, runs } = setup({ ...PIPE_DOWN, writePhaseEntered: true });
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(r.ok, false);
  assert.equal(runs.length, 0);
});

test('#1870 read: not signed in or a plain failure is not a launch failure -> no fallback', async () => {
  for (const res of [{ ok: false, needsLogin: true, writePhaseEntered: false }, { ok: false, error: '页面出错', writePhaseEntered: false }, { ok: false, aborted: true, launchFailed: true, writePhaseEntered: false }]) {
    const { rd, runs } = setup(res);
    const r = await rd.read({ url: 'https://3ms.example.com/a' });
    assert.equal(r.ok, false);
    assert.equal(runs.length, 0, JSON.stringify(res));
  }
});

test('#1870 read: old path also fails -> plain reason plus a next step, never a bare "unavailable"', async () => {
  const { rd, runs } = setup(PIPE_DOWN, async () => ({ ok: false, needsLogin: true, error: '要登录' }));
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(r.ok, false);
  assert.equal(runs.length, 1);
  assert.equal(r.code, 'need-login');
  assert.match(r.message, /Edge/);
  assert.match(r.message, /登录/);
});

test('#1870 search: pipe failed -> every step runs on the old path without a page and results come back', async () => {
  const { rd, runs } = setup(PIPE_DOWN, async () => ({ ok: true, value: { ok: true, total: 1, items: [{ title: '结果', url: 'https://wiki.example.com/domains/1/wiki/2/WIKI1', snippet: 's', source: 'wiki', date: '' }] } }));
  const r = await rd.search({ query: 'OpenX', scope: 'wiki' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.via, 'legacy');
  assert.equal(r.items.length, 1);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].page, undefined);
});

test('#1870 search: write phase entered -> no fallback', async () => {
  const { rd, runs } = setup({ ...PIPE_DOWN, writePhaseEntered: true });
  const r = await rd.search({ query: 'OpenX', scope: 'wiki' });
  assert.equal(r.ok, false);
  assert.equal(runs.length, 0);
});

test('#1870 mount: pipe unavailable with no sign-in and no employee assistant still mounts the tool; paused or plain off does not', () => {
  const weclaw = { installed: () => false };
  const st = s => ({ status: () => s });
  assert.equal(rules.w3Mount({ center: st({ state: 'error', reason: 'pipe-unsupported', enabled: false, pipeUnsupported: true }), weclaw, env: {} }), true);
  assert.equal(rules.w3Mount({ center: st({ state: 'error', reason: 'pipe-unsupported', enabled: false }), weclaw, env: {} }), true);
  assert.equal(rules.w3Mount({ center: st({ state: 'unknown', enabled: false, pipeUnsupported: true, paused: true }), weclaw, env: {} }), false);
  assert.equal(rules.w3Mount({ center: st({ state: 'unknown', enabled: false }), weclaw, env: {} }), false);
  assert.equal(rules.w3Mount({ center: st({ state: 'unknown', enabled: true }), weclaw, env: {} }), false);
});

test('#1870 real login center: two pipe start failures flip status.pipeUnsupported and withPage reports a launch failure before any write', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createW3LoginCenter } = require('../main/w3-login-center');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3pipe-'));
  let t = 1000000, launches = 0;
  const center = createW3LoginCenter({ dataDir: dir, env: {}, logger: { info() {}, warn() {}, log() {} }, portalUrl: () => 'https://w3.example.com/',
    now: () => t, probeXgate: async () => 'absent', browserHolds: () => false, lifecycle: {},
    launchBrowser: async () => { launches += 1; throw Object.assign(new Error('pipe closed at start'), { code: 'W3_PIPE_UNSUPPORTED' }); } });
  try {
    assert.equal(center.status().pipeUnsupported, false);
    const first = await center.withPage({ feature: 'w3-reader' }, async () => ({ ok: true }));
    assert.equal(first.ok, false);
    t += 61000;
    const second = await center.withPage({ feature: 'w3-reader' }, async () => ({ ok: true }));
    assert.equal(second.ok, false);
    assert.equal(launches, 2);
    assert.equal(center.status().pipeUnsupported, true);
    assert.equal(center.status().enabled, false);
    const third = await center.withPage({ feature: 'w3-reader' }, async () => ({ ok: true }));
    assert.equal(third.launchFailed, true);
    assert.equal(third.writePhaseEntered, false);
    assert.equal(rules.w3Mount({ center, weclaw: { installed: () => false }, env: {} }), true);
  } finally { await center.stop?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#1870 isolated test instance can start with the pipe marked broken; production ignores the switch', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createW3LoginCenter } = require('../main/w3-login-center');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3pipe-'));
  const mk = testHooks => createW3LoginCenter({ dataDir: dir, env: { AI_HUB_W3_TEST_PIPE: 'broken' }, testHooks, logger: { info() {}, warn() {}, log() {} },
    portalUrl: () => 'https://w3.example.com/', probeXgate: async () => 'absent', browserHolds: () => false, lifecycle: {}, launchBrowser: async () => { throw new Error('no launch'); } });
  const a = mk(true), b = mk(false);
  try {
    assert.equal(a.status().pipeUnsupported, true);
    assert.equal(b.status().pipeUnsupported, false);
  } finally { await a.stop?.(); await b.stop?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 第十一批复审返工 ----
test('#1870 r11 P1-1: the isolated pipe switch shows the same status as a real broken pipe, so the w3 pill stays', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createW3LoginCenter } = require('../main/w3-login-center');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3pipe-'));
  const c = createW3LoginCenter({ dataDir: dir, env: { AI_HUB_W3_TEST_PIPE: 'broken' }, testHooks: true, logger: { info() {}, warn() {}, log() {} },
    portalUrl: () => 'https://w3.example.com/', probeXgate: async () => 'absent', browserHolds: () => false, lifecycle: {}, launchBrowser: async () => { throw new Error('no launch'); } });
  try {
    const s = c.status();
    assert.equal(s.state, 'error');
    assert.equal(s.reason, 'pipe-unsupported');
    assert.equal(s.testHooks, true);
    // 胶囊判据（renderer/w3-login-pill.js render()）：未启用、原因不是 pipe-unsupported、也不是管道不可用（手动登录进行中原因会变）才移除胶囊。
    const src = fs.readFileSync(path.join(__dirname, '../renderer/w3-login-pill.js'), 'utf8');
    assert.match(src, /if \(!status \|\| \(!status\.enabled && status\.reason !== 'pipe-unsupported' && !status\.pipeUnsupported\)\) \{\s*pill\?\.remove\(\)/);
    assert.equal(s.pipeUnsupported, true);
    const removed = !s || (!s.enabled && s.reason !== 'pipe-unsupported' && !s.pipeUnsupported);
    assert.equal(removed, false);
  } finally { await c.stop?.(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#1870 r11 P2-1: old path landing on a sign-in page points to signing in on local Edge, not to the pill', async () => {
  const { rd } = setup(PIPE_DOWN, async () => ({ ok: true, value: { title: '登录', href: 'https://w3.example.com/doc?ticket=ST-12345', text: '请登录' } }));
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'need-login');
  assert.match(r.message, /本机 Edge/);
  assert.doesNotMatch(r.message, /胶囊/);
});

test('#1870 r11 P2-2: signed out (paused) right after the center failed -> no fallback to the copied Edge login', async () => {
  const { rd, runs, center } = setup(PIPE_DOWN);
  center.isPaused = () => true;
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'need-login');
  assert.equal(runs.length, 0);
  const s = await rd.search({ query: 'OpenX', scope: 'wiki' });
  assert.equal(s.ok, false);
  assert.equal(s.code, 'need-login');
  assert.equal(runs.length, 0);
});

test('#1870 r11 P2-3: old path cancelled -> timeout code and the cancel wording, no "已取消" glued into a failure reason', async () => {
  const { rd, runs } = setup(PIPE_DOWN, async () => ({ ok: false, aborted: true, error: '已取消' }));
  const r = await rd.read({ url: 'https://3ms.example.com/a' });
  assert.equal(runs.length, 1);
  assert.ok(runs[0].signal, '旧路带上总预算信号');
  assert.equal(r.code, 'timeout');
  assert.doesNotMatch(r.message, /：已取消/);
});
