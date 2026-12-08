'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { CompanyForum } = require('../core/company-forum/service');
const { createForumBrowser } = require('../main/company-forum-browser');
const turn = () => new Promise(r => setImmediate(r));

function service(t, browser, edgeBrowser = null) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-login-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new CompanyForum({ dataDir, browser, edgeBrowser, accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true,
    diagnoseLogin: async () => require('../core/company-xgate').loginHint('absent') });
}
const landed = args => { try { return new URL(args.url).searchParams.get('redirect') || args.url; } catch { return args.url; } };
const page = (args, login) => ({ finalUrl: login ? args.url : landed(args), text: login ? '请输入账号' : '论坛正常内容 '.repeat(20), textLength: login ? 5 : 140, needsLogin: login, json: [], sections: [], links: [] });
async function settle(forum, id) { for (let i = 0; i < 200 && forum.status().sites.find(s => s.id === id).login === 'waiting'; i += 1) await new Promise(r => setTimeout(r, 5)); }

// 2026-12-02：「登录」不再弹 Hub 自己的登录窗口（公司 xGate 免密在里面不生效），改成用无头 Edge 免密重读这个站。
test('点免密登录：不调 Hub 登录窗口，用 Edge 重读这个站，登上就是 ok', async t => {
  let hubLogins = 0;
  const forum = service(t, { login() { hubLogins += 1; return new Promise(() => {}); }, capture: async a => page(a, true) }, { capture: async a => page(a, false) });
  await forum.login('jx');
  await settle(forum, 'jx');
  const site = forum.status().sites.find(s => s.id === 'jx');
  assert.equal(site.login, 'ok');
  assert.equal(site.loginError, '');
  assert.equal(hubLogins, 0);
});

test('Edge 仍停在登录页：不再试 Hub 窗口，失败原因带 xGate 提醒', async t => {
  let hubCaptures = 0;
  const forum = service(t, { capture: async a => { hubCaptures += 1; return page(a, false); } }, { capture: async a => page(a, true) });
  await forum.login('jx');
  await settle(forum, 'jx');
  const site = forum.status().sites.find(s => s.id === 'jx');
  assert.equal(site.login, 'closed');
  assert.match(site.loginError, /没检测到 xGate/);
  assert.equal(hubCaptures, 0);
});

function fakeWindows(loadURL = async () => {}) {
  const windows = [];
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.dead = false;
      this.webContents = Object.assign(new EventEmitter(), { setAudioMuted() {}, setWindowOpenHandler() {}, getURL: () => 'https://jx.corp.example/login' });
      windows.push(this);
    }
    loadURL(url) { return loadURL(url); }
    isDestroyed() { return this.dead; }
    destroy() { if (!this.dead) { this.dead = true; this.emit('closed'); } }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    isMinimized() { return true; }
    restore() { this.restored = true; }
  }
  return { Window, windows };
}

test('登录页加载失败及时返回原因，不在 waiting 状态空等十分钟', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { Window } = fakeWindows(async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); });
  const browser = createForumBrowser({ BrowserWindow: Window, logger: { warn() {} } });
  t.after(() => browser.close());
  let result;
  browser.login({ url: 'https://jx.corp.example/', base: 'https://jx.corp.example' }).then(r => { result = r; });
  await turn();
  assert.equal(result?.ok, false);
  assert.match(result.error, /ERR_CONNECTION_REFUSED/);
});

test('可见登录窗口不归隐藏宿主管，且打开时主动取得焦点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { Window, windows } = fakeWindows();
  const browser = createForumBrowser({ BrowserWindow: Window, BaseWindow: Window });
  t.after(() => browser.close());
  const pending = browser.login({ url: 'https://jx.corp.example/', base: 'https://jx.corp.example' });
  const win = windows.find(w => w.options.show);
  assert.equal(win.options.parent, undefined);
  assert.equal(win.focused, true);
  browser.close();
  await pending;
});

test('单点登录后续主页面跳转失败也应结束等待；子资源和取消跳转不影响登录', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { Window, windows } = fakeWindows();
  const browser = createForumBrowser({ BrowserWindow: Window });
  t.after(() => browser.close());
  let result;
  browser.login({ url: 'https://jx.corp.example/', base: 'https://jx.corp.example' }).then(r => { result = r; });
  const contents = windows[0].webContents;
  contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://sso.corp.example/icon.png', false);
  contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://sso.corp.example/', true);
  await turn();
  assert.equal(result, undefined);
  contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://sso.corp.example/', true);
  await turn();
  assert.equal(result?.ok, false);
  assert.match(result.error, /ERR_NAME_NOT_RESOLVED/);
});

// 2026-12-08 就地登录 + 登上后自动继续：w3 登录中心在用且没登录时，Edge 取数会被直接挡回，按钮改为弹 w3 登录小窗，登上后自动重读。
test('w3 登录中心没登录：点登录走 w3 登录小窗，登上后自动重读这个站；登不上给出原因', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-login-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let need = true, asked = [], loginOk = true;
  const forum = new CompanyForum({ dataDir, browser: null, edgeBrowser: { capture: async a => page(a, need) }, accountEmail: () => 'user@corp.example', noTimer: true, noCollect: true,
    diagnoseLogin: async () => '',
    w3NeedLogin: () => need,
    w3LoginThen: async (feature, fn) => {
      asked.push(feature);
      assert.equal(forum.status().sites.find(s => s.id === 'jx').loginWindow, true, '等待时按钮显示「登录窗口已打开」');
      if (!loginOk) return { ok: false, needsLogin: true, error: 'w3 这次没有登录上' };
      need = false;
      return { ok: true, value: await fn() };
    } });
  await forum.login('jx');
  await settle(forum, 'jx');
  let site = forum.status().sites.find(s => s.id === 'jx');
  assert.deepEqual(asked, ['forum']);
  assert.equal(site.login, 'ok');
  assert.equal(site.loginWindow, false);
  need = true; loginOk = false;
  await forum.login('jx');
  await settle(forum, 'jx');
  site = forum.status().sites.find(s => s.id === 'jx');
  assert.equal(site.login, 'closed');
  assert.equal(site.loginError, 'w3 这次没有登录上');
});
