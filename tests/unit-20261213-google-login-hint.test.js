'use strict';
// AI 网页谷歌登录没成时，出错横幅附不附「也可以在 Chrome 中使用 AI圆桌lite」（2026-12-13 审查第 3 项）。
// 整条链路真跑：假 Chrome（本机 http + WebSocket，按 Chrome 调试协议应答）→ 真的登录助手 main/web-google-login.js
// → 真的 main/web-sessions.js（假 Electron 视图）→ 界面 renderer/web-sessions-ui.js 里画出错横幅的那段真实代码。
// 用户关掉登录窗口（真实提示「谷歌登录没有完成：登录窗口已关闭」）、助手 Chrome 起不来时不推荐；谷歌没接受这次登录时推荐。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const googleLoginLib = require('../main/web-google-login');
const { createWebSessions } = require('../main/web-sessions');
const liteHint = require('../core/web-roundtable/lite-hint');

const ROOT = path.resolve(__dirname, '..');
const SIGN_IN = 'https://accounts.google.com/ServiceLogin?passive=1209600&continue=https://gemini.google.com/app';
const quiet = { log() {}, warn() {}, error() {} };

// 界面画出错横幅的真实代码（renderStatusBanner + liteHintHtml + esc），换成本测试的 liteHint 模块跑。
function bannerRenderer() {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'web-sessions-ui.js'), 'utf8').replace(/\r\n/g, '\n');
  const cut = head => {
    const start = src.indexOf(head);
    assert.ok(start >= 0, '找得到：' + head);
    const end = head.startsWith('const ') ? src.indexOf('\n', start) : src.indexOf('\n  }\n', start) + '\n  }\n'.length;
    return src.slice(start, end);
  };
  const body = [cut('const esc = value =>'), cut('function renderStatusBanner(item, errText) {'), cut('function liteHintHtml() {')].join('\n');
  return new Function('liteHint', body + '\nreturn renderStatusBanner;')(liteHint);
}

// 假 Chrome：已经开着的登录助手（资料目录里有调试端口文件），按调试协议应答；Page.navigate 之后按场景发事件。
async function fakeChrome(profile, scenario) {
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/fake` })); return; }
    res.statusCode = 404; res.end();
  });
  const wss = new WebSocket.Server({ server });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.mkdirSync(profile, { recursive: true });
  const portFile = path.join(profile, googleLoginLib.PORT_FILE);
  fs.writeFileSync(portFile, `${server.address().port}\n/devtools/browser/fake\n`);
  let closed = null;
  const closedPromise = new Promise(resolve => { closed = resolve; });
  function close() {
    fs.rmSync(portFile, { force: true });
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close(() => closed());
  }
  wss.on('connection', ws => {
    const event = (method, params) => ws.send(JSON.stringify({ method, params }));
    ws.on('message', raw => {
      const m = JSON.parse(String(raw));
      const reply = result => ws.send(JSON.stringify({ id: m.id, result }));
      if (m.method === 'Target.createTarget') return reply({ targetId: 'T1' });
      if (m.method === 'Target.getTargets') return reply({ targetInfos: [{ targetId: 'T1', type: 'page', url: 'file:///start', title: googleLoginLib.START_TITLE }] });
      if (m.method === 'Target.attachToTarget') return reply({ sessionId: 'S1' });
      if (m.method === 'Storage.getCookies') return reply({ cookies: [] });
      if (m.method === 'Browser.close') { reply({}); return setImmediate(close); }
      reply({});
      if (m.method === 'Page.navigate') setImmediate(() => scenario(event));
    });
  });
  return { closed: closedPromise, close };
}

// 真的 web-sessions（假 Electron 视图）+ 真的登录助手；开一个 Gemini 网页，点网页上的「登录」。
function aiWebpage(t, { spawnImpl } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-google-hint-'));
  t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  t.mock.method(global, 'clearInterval', () => {});
  const views = [];
  class View {
    constructor(options) {
      this.options = options; views.push(this);
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false, close() {}, focus() {}, getURL: () => this.url || 'https://gemini.google.com/app',
        loadURL: async url => { this.url = url; }, reload() {},
        setWindowOpenHandler: fn => { this.open = fn; },
        executeJavaScript: async () => ({ generating: false, challenge: false, url: this.url }),
      });
    }
    setBackgroundColor() {} setVisible() {} setBounds() {} getVisible() { return true; } getBounds() { return {}; }
  }
  const win = { isDestroyed: () => false, isFocused: () => true, contentView: { children: views, addChildView() {}, removeChildView() {} } };
  const loginEnv = { CLAUDE_HUB_DATA_DIR: dataDir, HUB_WEB_LOGIN_HEADLESS: '1' };
  const login = googleLoginLib.createGoogleLogin({ dataDir, env: loginEnv, logger: quiet, chromeExecutable: () => 'C:\\no-such\\chrome.exe',
    spawnImpl: spawnImpl || (() => { throw new Error('本测试用已开着的假 Chrome，不该启动新的'); }) });
  const partitions = new Map();
  const web = createWebSessions({ dataDir, getWindow: () => win, WebContentsView: View, env: {}, logger: quiet, googleLogin: login,
    createDock: () => ({ dispose() {} }),
    session: { fromPartition(partition) {
      if (!partitions.has(partition)) partitions.set(partition, { setUserAgent() {}, getUserAgent: () => 'Mozilla/5.0 Chrome/144.0.0.0', setPermissionRequestHandler() {}, setPermissionCheckHandler() {} });
      return partitions.get(partition);
    } }, shell: { openExternal: async () => {} } });
  t.after(() => { web.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const item = web.create({ site: 'gemini' });
  web.show({ id: item.id });
  return {
    profile: path.join(login.root, 'main'),
    clickSignIn: () => views[0].open({ url: SIGN_IN, features: '' }),
    item: () => web.list().items.find(i => i.id === item.id),
    // 等到登录失败的提示；失败后网页回到原地址，这里让它加载完（横幅在网页就绪时显示提示原文）。
    async failure() {
      for (let i = 0; i < 400; i += 1) {
        if (this.item()?.noticeBad) {
          views[0].webContents.emit('did-stop-loading');
          const it = this.item();
          assert.equal(it.status, 'ready');
          return it;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('等不到登录失败的提示');
    },
  };
}

test('用户关掉谷歌登录窗口：横幅是「谷歌登录没有完成：登录窗口已关闭」，不推荐 AI圆桌lite（审查第 3 项）', async t => {
  const page = aiWebpage(t);
  const chrome = await fakeChrome(page.profile, event => event('Target.targetDestroyed', { targetId: 'T1' }));
  t.after(() => chrome.close());
  assert.equal(page.clickSignIn().action, 'deny', '登录交给真 Chrome，不在内嵌页打开');
  const item = await page.failure();
  assert.equal(item.notice, '谷歌登录没有完成：登录窗口已关闭');
  assert.equal(item.noticeReason, 'closed');
  const banner = bannerRenderer()(item, '');
  assert.equal(banner.bad, true);
  assert.ok(banner.html.includes('谷歌登录没有完成：登录窗口已关闭'));
  assert.ok(!banner.html.includes(liteHint.HINT_TEXT), '关窗是用户自己取消，不推荐 lite');
  assert.ok(!banner.html.includes('data-ws-lite'));
  await chrome.closed;
});

test('登录助手的 Chrome 起不来：横幅说明启动失败，不推荐 AI圆桌lite', async t => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn C:\\no-such\\chrome.exe ENOENT'), { code: 'ENOENT' })));
    return child;
  };
  const page = aiWebpage(t, { spawnImpl });
  page.clickSignIn();
  const item = await page.failure();
  assert.equal(item.notice, '谷歌登录没有完成：真 Chrome 启动失败：spawn C:\\no-such\\chrome.exe ENOENT');
  assert.equal(item.noticeReason, 'launch');
  assert.ok(!bannerRenderer()(item, '').html.includes(liteHint.HINT_TEXT));
});

test('对照：谷歌没接受这次登录（没检测到谷歌登录）时推荐 AI圆桌lite', async t => {
  const page = aiWebpage(t);
  // Gemini：登录页跳回 Gemini，但没有谷歌登录 Cookie
  const chrome = await fakeChrome(page.profile, event => event('Target.targetInfoChanged', { targetInfo: { targetId: 'T1', url: 'https://gemini.google.com/app' } }));
  t.after(() => chrome.close());
  page.clickSignIn();
  const item = await page.failure();
  assert.equal(item.notice, '谷歌登录没有完成：没有检测到谷歌登录，请在 Chrome 窗口里完成登录');
  assert.equal(item.noticeReason, 'rejected');
  const banner = bannerRenderer()(item, '');
  assert.ok(banner.html.includes(liteHint.HINT_TEXT));
  assert.ok(banner.html.includes('data-ws-lite'));
  await chrome.closed;
});

test('登录助手的每类失败都带原因：取消、超时以外的意外报错不带原因', async () => {
  const { loginError, failureReason, LOGIN_FAILURES } = googleLoginLib;
  assert.deepEqual([...LOGIN_FAILURES].sort(), ['busy', 'canceled', 'closed', 'launch', 'network', 'rejected', 'timeout']);
  assert.equal(failureReason(loginError('canceled', '这个网页已休眠或关闭')), 'canceled');
  assert.equal(failureReason(new Error('浏览器没有响应：Page.navigate')), '');
  assert.equal(failureReason(Object.assign(new Error('x'), { loginFailure: 'made-up' })), '');
  assert.equal(failureReason(null), '');
});
