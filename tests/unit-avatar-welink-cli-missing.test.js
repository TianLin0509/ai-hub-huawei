'use strict';
// 分身页：电脑上没有 welink-cli 时（2026-12-06 压测发现）——以前首屏写「扫一下码就能用」、只给「就地扫码登录」，
// 扫码弹窗又让人去点页面上不存在的「一键安装」，新同事走不下去。现在就地给「一键安装 welink-cli」，失败给原因和「重试安装」，装好自动重查。
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAvatarPage } = require('../renderer/avatar-page.js');

function fakeDom() {
  const el = tag => {
    const node = { tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); }, querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false };
    Object.defineProperty(node, 'innerHTML', { get: () => node.html, set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); } });
    return node;
  };
  const body = el('body');
  return { document: { body, createElement: el, getElementById: () => null, activeElement: null }, window: { innerHeight: 900, addEventListener() {}, removeEventListener() {} }, body };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };

const MISSING = '没找到 welink-cli：请在当前页面点「一键安装」或「查找或一键安装」';
function harness(installResult) {
  const { document, window, body } = fakeDom();
  const calls = [];
  let status = { ok: true, available: false, reason: MISSING, preflight: { welink: { ok: false, state: 'expired', cliMissing: true, detail: MISSING }, agent: { ok: false, label: '未找到 CodeAgent' }, groupsCount: 0 } };
  let resolveInstall;
  const listeners = {};
  const ipcRenderer = { on(ch, fn) { (listeners[ch] ||= []).push(fn); }, removeListener(ch, fn) { listeners[ch] = (listeners[ch] || []).filter(f => f !== fn); }, invoke: async (name, payload) => {
    calls.push(name);
    if (name === 'avatar:status' || name === 'avatar:recheck') return status;
    if (name === 'company-assistant:install-cli') return new Promise(r => { resolveInstall = v => { if (v.ok) status = { ...status, reason: 'WeLink 需要登录', preflight: { ...status.preflight, welink: { ok: false, state: 'expired', cliMissing: false, detail: '登录已过期' } } }; r(v); }; });
    if (name === 'self-distill:status') return { ok: true, enabled: false, portrait: null, archiveReady: true, running: false };
    return { ok: true };
  } };
  const page = createAvatarPage({ document, window, ipcRenderer });
  const section = () => body.children[0];
  const html = () => section().firstChild.innerHTML;
  const click = async dataset => { for (const fn of section().listeners.click) fn({ target: { closest: () => ({ dataset, disabled: false, closest: () => null }) } }); await settle(); };
  const emit = (ch, payload) => { for (const fn of listeners[ch] || []) fn({}, payload); };
  return { page, html, click, calls, emit, listeners, finish: v => resolveInstall(v) };
}

test('没装 welink-cli：首屏给「一键安装 welink-cli」，不再只给扫码；自检行写「未安装」不重复原因', async () => {
  const h = harness();
  h.page.open(); await settle();
  const main = /<div class="avx-empty">([\s\S]*)/.exec(h.html())[1];
  assert.match(main, /先装 WeLink 命令行工具，再扫码登录/);
  assert.match(main, /data-av="install-cli">一键安装 welink-cli</);
  assert.doesNotMatch(main, /扫一下码就能用|data-av="scan"/);
  assert.match(main, /<b>WeLink<\/b><span title="未安装 welink-cli">未安装 welink-cli<\/span>/);
});

test('点一键安装：立刻变「正在安装…」；失败给原因和「重试安装」', async () => {
  const h = harness();
  h.page.open(); await settle();
  const pending = h.click({ av: 'install-cli' });
  await settle();
  assert.match(h.html(), /<button class="avx-btn p" disabled>正在安装…<\/button>/);
  assert.ok(h.calls.includes('company-assistant:install-cli'));
  h.finish({ ok: false, error: '连不上公司内部软件源' }); await pending; await settle();
  assert.match(h.html(), /安装没成功：连不上公司内部软件源/);
  assert.match(h.html(), /data-av="install-cli">重试安装</);
});

test('装好后自动重查，回到扫码登录', async () => {
  const h = harness();
  h.page.open(); await settle();
  const pending = h.click({ av: 'install-cli' });
  await settle();
  h.finish({ ok: true }); await pending; await settle();
  assert.ok(h.calls.includes('avatar:recheck'), '装好自动重新检查');
  assert.match(h.html(), /data-av="scan">就地扫码登录/);
  assert.doesNotMatch(h.html(), /data-av="install-cli"/);
});

test('正在安装时收到状态变化不重查、不重画（进度条不被擦掉）；关页面退订进度，装好仍自动重查', async () => {
  const h = harness();
  h.page.open(); await settle();
  const pending = h.click({ av: 'install-cli' });
  await settle();
  const before = h.calls.filter(c => c === 'avatar:recheck' || c === 'avatar:status').length;
  h.emit('company-assistant:changed'); h.emit('avatar:changed'); await settle();
  assert.equal(h.calls.filter(c => c === 'avatar:recheck' || c === 'avatar:status').length, before, '安装中不跟着通知重查');
  assert.equal((h.listeners['download-progress:update'] || []).length, 1, '装的时候挂着进度订阅');
  h.page.close();
  assert.equal((h.listeners['download-progress:update'] || []).length, 0, '关页面退订');
  h.page.open(); await settle();
  assert.equal((h.listeners['download-progress:update'] || []).length, 1, '再打开且还在装：重新挂上（回显最近进度）');
  h.finish({ ok: true }); await pending; await settle();
  assert.equal((h.listeners['download-progress:update'] || []).length, 0, '装完退订');
  assert.ok(h.calls.includes('avatar:recheck'));
});

test('认主进程的 cliMissing 标记：标记为 false 时即使原因文字里有「没找到 welink-cli」也不显示安装', async () => {
  const h = harness();
  h.page.open(); await settle();
  assert.match(h.html(), /data-av="install-cli"/);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'renderer', 'avatar-page.js'), 'utf8');
  assert.match(src, /if \(w && typeof w\.cliMissing === 'boolean'\) return w\.cliMissing;/);
});

test('主进程：auth-keeper 记过 welink-cli 缺失、装好后 auth status 能跑就清掉旧错误；分身自检带 cliMissing', async () => {
  const { AuthKeeper } = require('../core/company-assistant/auth-keeper');
  let installed = false; let store = {};
  const a = { read: (_n, d) => store.auth || d, write: (_n, v) => { store.auth = v; }, changed() {}, now: () => 1_000_000, publish: () => true,
    loginFlow: null, refresh: async () => ({}), accountMismatch: () => null, unknownRetryMs: 0,
    rawWelink: async args => { if (!installed) throw Object.assign(new Error(MISSING), { code: 'WELINK_MISSING' }); if (args[1] === 'login') return { code: 1, stdout: '请使用 WeLink 扫码登录', stderr: '' }; return { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' }; } };
  const k = new AuthKeeper(a);
  let st = await k.check({ force: true, refresh: false });
  assert.equal(st.login.reason, 'missing');
  assert.match(st.error, /没找到 welink-cli/);
  installed = true;
  st = await k.check({ force: true, refresh: false });
  assert.notEqual(st.login.reason, 'missing');
  assert.doesNotMatch(String(st.error || ''), /没找到 welink-cli/);
  const fleet = require('fs').readFileSync(require('path').join(__dirname, '..', 'core', 'avatar', 'fleet.js'), 'utf8');
  assert.match(fleet, /cliMissing: !ok && auth\?\.login\?\.reason === 'missing'/);
  assert.match(fleet, /welink: \{ ok: !!owner && login\.ok, state: welinkState, cliMissing: !!login\.cliMissing,/);
});
