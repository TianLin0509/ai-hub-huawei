'use strict';
// 内嵌网页还在准备（调试命令没回）就被关掉：之后不能再碰它。真 Electron 里再碰一下，整个 Hub 就崩（退出代码 0x80000003，2026-12-25）。
// 假网页照真的来：close() 时没回来的命令立即报错，这时 isDestroyed() 还是 false，随后才算销毁（和真的一样，在同一轮里销毁完）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createWebSessions } = require('../main/web-sessions');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lazy = known => new Proxy(known, { get: (o, k) => (k in o ? o[k] : k === 'then' ? undefined : () => undefined), set: (o, k, v) => { o[k] = v; return true; } });

function hub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-close-unit-')), pages = []; let n = 0;
  const ses = lazy({ webRequest: lazy({}), getUserAgent: () => 'Mozilla/5.0 Chrome/146.0.0.0', setProxy: async () => {} });
  const newPage = () => {
      const page = { touched: [], closed: false, gone: false, pending: [], sent: [], on: {} }, touch = what => { if (page.closed) page.touched.push(what); };
      const wc = lazy({
        id: ++n, session: ses, on(name, fn) { page.on[name] = fn; }, setWindowOpenHandler(fn) { page.on.open = fn; }, isDestroyed: () => page.gone, isLoading: () => false, getURL: () => page.url || '', getTitle: () => '', getUserAgent: () => 'Mozilla/5.0 Chrome/146.0.0.0', executeJavaScript: async () => null,
        loadURL: async url => { touch('loadURL'); page.url = url; },
        debugger: { isAttached: () => !!page.attached, attach() { touch('attach'); page.attached = true; }, sendCommand(name) { touch(name); page.sent.push(name); return new Promise((_, no) => page.pending.push(no)); } },
        close() { page.closed = true; page.attached = false; for (const no of page.pending.splice(0)) no(new Error('target closed while handling command')); setImmediate(() => { page.gone = true; }); },
      });
      page.wc = wc; pages.push(page);
      return page;
  };
  class WebContentsView { constructor() { return lazy({ webContents: newPage().wc, getVisible: () => false }); } }
  let stopLogin = () => {};
  const login = { run: () => new Promise((_, no) => { stopLogin = () => no(new Error('已取消')); }), cancel: () => stopLogin(), dispose: () => stopLogin(), busy: () => false, isSignInUrl: url => /accounts\.google/.test(url) };
  const web = createWebSessions({ dataDir: dir, getWindow: () => null, WebContentsView, session: { fromPartition: () => ses }, app: { userAgentFallback: 'Mozilla/5.0 Chrome/146.0.0.0' }, googleLogin: login, createDock: () => lazy({}), logger: { log() {}, warn() {} } });
  t.after(async () => { web.dispose(); await sleep(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { web, pages, newPage };
}
for (const [how, act] of [['休眠', (web, id) => web.suspend(id)], ['Hub 退出', web => web.dispose()]])
  for (const [kind, site] of [['DeepSeek', 'deepseek'], ['Kimi', 'kimi']])
    test(`网页还在准备就${how}（${kind}）：之后不再碰它`, async t => {
      const { web, pages } = hub(t), { id } = web.create({ site, engine: 'embed' });
      web.setAutomation(id, true); void web.pageFor(id, {}).catch(() => {});
      for (let i = 0; i < 100 && !pages[0]?.pending.length; i++) await sleep(10);
      assert.equal(pages[0].sent.length, 1, '调试命令已发出、还没回');
      act(web, id); await sleep(200);
      assert.deepEqual(pages[0].touched, []);
    });
// 防回归：旧代码在小窗出错后本来就只记日志，这条在旧代码上也过，不是那次崩溃的复现。
test('登录小窗还在准备就被关掉：之后不再碰它', async t => {
  const { web, pages, newPage } = hub(t); web.setAutomation(web.create({ site: 'deepseek', engine: 'embed' }).id, true);
  void web.pageFor(web.state().items[0].id, {}).catch(() => {});
  for (let i = 0; i < 100 && !pages[0]?.on['did-create-window']; i++) await sleep(10);
  const popup = newPage(); popup.url = 'https://login.example/'; pages[0].on['did-create-window']({ webContents: popup.wc });
  for (let i = 0; i < 100 && !popup.pending.length; i++) await sleep(10);
  assert.equal(popup.sent.length, 1); popup.wc.close(); await sleep(100);
  assert.deepEqual(popup.touched, []);
});
test('谷歌登录交给真 Chrome 的途中关掉网页：之后不再碰它', async t => {
  const { web, pages } = hub(t), { id } = web.create({ site: 'gemini', engine: 'embed' });
  web.setAutomation(id, true); void web.pageFor(id, {}).catch(() => {});
  for (let i = 0; i < 100 && !pages[0]?.on.open; i++) await sleep(10);
  pages[0].on.open({ url: 'https://accounts.google.com/signin', features: '' }); await sleep(50);
  web.suspend(id); await sleep(100);
  assert.deepEqual(pages[0].touched, []);
});
