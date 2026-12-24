'use strict';
// WeLink 登录统一入口 + 状态文案统一 + 立即出码/出错重试（2026-12-11）。
// 覆盖：
// 1. 手动扫码登录不等任何代办（即使挂了 weclaw 也不调），点下立即进入 waiting 并启动 auth login；
// 2. 本人正在扫码时后台续期不抢（manualActive 保持）；
// 3. 扫码出错（桌面端没开 / 要码失败 / 凭据损坏）给人话原因，点重新获取/清除重扫可恢复；
// 4. 统一四态文案（已连接 / 续期中 / 要登录 / 没装命令行工具），不出现借员工助手承诺；
// 5. 分身页与蒸馏页统一「去登录」入口，调用右上角登录面板，不再弹出重复扫码框。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { welinkStatusView, WELINK_STATUS } = require('../core/company-assistant/auth-keeper');
const { createAvatarPage } = require('../renderer/avatar-page');

const QR_STDOUT = 'Obtaining QR code...\ndata:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==\nIf QR code is not displayed correctly, open this URL to scan:\nhttps://welink.example/qr?id=1\nWaiting for scan... (elapsed 1 seconds)\n';
const hang = opts => new Promise((_resolve, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('已停止这次 WeLink 登录'), { code: 'WELINK_ABORTED' })), { once: true }));

function makeAssistant(t, { onAuthLogin = null, weclaw = null, loggedIn = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-unified-'));
  const calls = [];
  let authed = loggedIn;
  const a = new CompanyAssistant({
    dataDir: root,
    now: () => Date.now(),
    noTools: true,
    bus: { latest: () => [] },
    spawnRetryMs: 0,
    welinkRun: (args, opts) => {
      calls.push({ args, at: Date.now() });
      if (args[0] === 'im') return { code: 0, stdout: '{"code":"0"}', stderr: '' }; // 扫完码要真查通一次才算登上（#3089）
      if (args[1] === 'status') {
        return Promise.resolve(authed
          ? { code: 0, stdout: 'UID: user001\nUser Token: VALID (expires in 20h)\n', stderr: '' }
          : { code: 1, stdout: 'Error: Not logged in. Please run: welink-cli auth login\n', stderr: '' });
      }
      if (args[1] === 'logout') {
        authed = false;
        return Promise.resolve({ code: 0, stdout: 'All credentials cleared.\n', stderr: '' });
      }
      if (args[1] === 'login') {
        if (onAuthLogin) return onAuthLogin(args, opts, { setAuthed: v => { authed = v; } });
        setTimeout(() => opts.onData?.(QR_STDOUT), 5);
        return hang(opts);
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    },
  });
  a.cli = () => 'C:\\fixture\\welink-cli.exe';
  a.refresh = async () => ({});
  if (weclaw) a.weclaw = weclaw;
  t.after(() => {
    a.loginStop?.abort();
    a.welinkGate.flush();
    a.auth.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { a, calls, setAuthed: v => { authed = v; } };
}

test('手动登录不等任何代办：即使挂了会挂起的 weclaw，点下立即启动 auth login 出二维码', async t => {
  let weclawTouched = 0;
  const hangingWeclaw = {
    isInstalled: () => true,
    online: () => { weclawTouched += 1; return new Promise(() => {}); },
    welinkLogin: () => { weclawTouched += 1; return new Promise(() => {}); },
    usable: () => { weclawTouched += 1; return new Promise(() => {}); },
  };
  let loginStartedAt = 0;
  const h = makeAssistant(t, {
    weclaw: hangingWeclaw,
    onAuthLogin: (_args, opts) => {
      loginStartedAt = Date.now();
      setTimeout(() => opts.onData?.(QR_STDOUT), 5);
      return hang(opts);
    },
  });

  const t0 = Date.now();
  const flow = await h.a.login();
  assert.equal(weclawTouched, 0, '手动登录绝不调用或等待任何员工助手代办');
  assert.ok(loginStartedAt > 0 && loginStartedAt - t0 < 500, `应立即启动 auth login，实际 ${loginStartedAt - t0}ms`);
  assert.equal(flow.state, 'waiting');
  assert.ok(flow.qr?.value, '立即返回二维码');
  h.a.loginStop?.abort();
});

test('本人正在扫码时后台续期不抢（manualActive 保持语义）', async t => {
  const h = makeAssistant(t);
  await h.a.login();
  assert.equal(h.a.loginFlow.state, 'waiting');
  assert.equal(h.a.auth.manualActive(), true);
  const st = await h.a.auth.check({ force: true, refresh: false });
  assert.notEqual(st.state, 'renewing');
  assert.equal(h.calls.filter(c => c.args[1] === 'login').length, 1, '后台核对不再起第二个 auth login');
  h.a.loginStop?.abort();
});

test('扫码失败给人话原因，「重新获取二维码」重开并成功登录', async t => {
  let round = 0;
  const h = makeAssistant(t, {
    onAuthLogin: (_args, opts, ctl) => {
      round += 1;
      if (round === 1) {
        return Promise.resolve({ code: 1, stdout: 'Obtaining QR code...\nQR code request failed (status 504)\n', stderr: '' });
      }
      opts.onData?.(QR_STDOUT);
      ctl.setAuthed(true);
      return Promise.resolve({ code: 0, stdout: QR_STDOUT + 'Login successful.\n', stderr: '' });
    },
  });
  await h.a.login();
  if (h.a.loginDone) await h.a.loginDone;
  assert.equal(h.a.loginFlow.state, 'failed');
  assert.equal(h.a.loginFlow.cause?.id, 'qr-request');
  assert.match(h.a.loginFlow.cause?.title || '', /没能从 WeLink .*拿到二维码/);

  await h.a.login({ restart: true });
  if (h.a.loginDone) await h.a.loginDone;
  assert.equal(h.a.loginFlow.state, 'ok');
  assert.equal(h.a.auth.status().state, 'online');
});

test('统一四态状态文案：已连接 / 续期中 / 要登录 / 没装命令行工具', () => {
  assert.deepEqual(welinkStatusView({ cliFound: false }), { kind: 'missing', label: WELINK_STATUS.MISSING_CLI, tone: 'warn' });
  assert.deepEqual(welinkStatusView({ cliFound: true, auth: { state: 'online', login: { ok: true } } }), { kind: 'online', label: WELINK_STATUS.ONLINE, tone: 'ok' });
  assert.deepEqual(welinkStatusView({ cliFound: true, auth: { state: 'renewing' } }), { kind: 'renewing', label: WELINK_STATUS.RENEWING, tone: 'run' });
  assert.deepEqual(welinkStatusView({ cliFound: true, auth: { state: 'needs-scan' } }), { kind: 'login', label: WELINK_STATUS.LOGIN, tone: 'warn' });
  assert.deepEqual(welinkStatusView({ cliFound: true, auth: { state: 'signed-out' } }), { kind: 'login', label: WELINK_STATUS.LOGIN, tone: 'warn' });
  assert.deepEqual(welinkStatusView({ cliFound: true, auth: { state: 'unknown' } }), { kind: 'login', label: WELINK_STATUS.LOGIN, tone: 'warn' });
});

test('分身页首屏统一显示状态和「去登录」，不出现员工助手承诺和重复扫码弹窗，点「去登录」打开右上角面板', async () => {
  const el = tag => {
    const node = { tagName: tag.toUpperCase(), hidden: false, style: {}, dataset: {}, children: [], listeners: {}, html: '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, [Symbol.iterator]() { return this.set.values(); } },
      setAttribute() {}, addEventListener(type, fn) { (node.listeners[type] ||= []).push(fn); }, querySelectorAll: () => [], querySelector: () => null,
      append(child) { node.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0, height: 0, right: 0, bottom: 0 }), contains: () => false };
    Object.defineProperty(node, 'innerHTML', { get: () => node.html, set: v => { node.html = v; if (/^<div class="avx-root">/.test(v)) node.firstChild = el('div'); } });
    return node;
  };
  const body = el('body');
  const document = { body, createElement: el, getElementById: () => null, activeElement: null };
  const opened = [];
  const window = { innerHeight: 900, addEventListener() {}, removeEventListener() {}, __w3LoginPill: { openWelinkLogin: o => opened.push(o) } };
  let mode = 'login';
  const ipcRenderer = {
    on() {}, removeListener() {},
    invoke: async name => {
      if (name === 'company-assistant:status') {
        return { ok: true, cliFound: true, auth: mode === 'online' ? { state: 'online', login: { ok: true, uid: 'u1' } } : mode === 'renewing' ? { state: 'renewing' } : { state: 'needs-scan' } };
      }
      if (name === 'avatar:status' || name === 'avatar:recheck') {
        return mode === 'online'
          ? { ok: true, available: true, login: { ok: true }, paused: false, avatars: [], items: [], backends: { rows: [] }, preflight: { welink: { ok: true, state: 'online' }, agent: { ok: true, label: 'ok' }, groupsCount: 2 } }
          : { ok: true, available: false, reason: 'WeLink 未登录', preflight: { welink: { ok: false, state: 'expired', cliMissing: false, detail: '登录已过期' }, agent: { ok: true, label: 'ok' }, groupsCount: 0 } };
      }
      return { ok: true };
    },
  };
  const page = createAvatarPage({ document, window, ipcRenderer });
  page.open();
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
  const html1 = body.children[0].firstChild.innerHTML;
  assert.match(html1, /WeLink 要登录/);
  assert.match(html1, /data-av="scan">去登录</);
  assert.doesNotMatch(html1, /员工助手|免扫码|avx-scan|扫码登录 WeLink/);
  for (const fn of body.children[0].listeners.click) fn({ target: { closest: () => ({ dataset: { av: 'scan' }, disabled: false, closest: () => null }) } });
  assert.equal(opened.length, 1);

  mode = 'online';
  page.close();
  page.open();
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
  const html2 = body.children[0].firstChild.innerHTML;
  assert.match(html2, /WeLink 已连接/);
  assert.doesNotMatch(html2, /员工助手/);
});
