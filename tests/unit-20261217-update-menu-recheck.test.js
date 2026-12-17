'use strict';
// #update-recheck（2026-12-17）：v5.6.340 起取消后台定时检查、打开窗口不自动查后，菜单「检查更新」只开窗口不查，
// 查过一次「已是最新」后内源发了新版，再点菜单也一直显示「已是最新」，直到重启 Hub。
// 本测试用真实控制器（main/app-update-controller.js）+ 在 vm 里加载真实的 renderer/app-update.js，
// ipcRenderer.invoke('app-update:check') 接到控制器的 checkByUser，控制器推送的状态接回界面；只替换内源清单读取（openx.fetchManifest）。
// 旧代码（v5.6.351 的 renderer/app-update.js）上「第二次从菜单点」与「窗口底栏检查更新按钮」两条都失败；手动包一条在 2f83d5fa3（84fcb3065 之前）上失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const openx = require('../core/app-update/openx-source');
// 本机运行库与清单一致（纯 Node 下没有 electron 版本号），计划才是「增量更新」——同 unit-20261209-staged-upgrade。
require('../core/app-update/manifest.js').currentRuntime = () => ({ electron: '41.2.0', native: {} });
const { createAppUpdateController } = require('../main/app-update-controller');

const CURRENT = '5.6.351';
const NEWER = '5.6.352';
const real = { fetchManifest: openx.fetchManifest, probe: openx.probe, findLatestFull: openx.findLatestFull };
test.afterEach(() => Object.assign(openx, real));

const manifestOf = version => ({ schema: 1, product: 'x', version, notes: [`v${version} 更新说明`], runtime: { electron: '41.2.0', native: {} },
  incremental: { file: `H-${version}-update.gz`, bytes: 14000, sha256: 'a'.repeat(64) } });
const settle = async (pred, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 10)); } return pred(); };

// 极简 DOM：够 renderer/app-update.js 建菜单项、弹窗、渲染 innerHTML 与派发点击。
function makeDom() {
  const byId = new Map();
  class El {
    constructor(tag) { this.tag = tag; this.style = {}; this.dataset = {}; this.children = []; this.listeners = {}; this.innerHTML = ''; this.textContent = '';
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } }; }
    set id(v) { this._id = v; byId.set(v, this); } get id() { return this._id; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type, event) { return Promise.all((this.listeners[type] || []).map(fn => fn(event))); }
    appendChild(c) { this.children.push(c); return c; } append(...cs) { this.children.push(...cs); }
    remove() {} setAttribute() {} insertAdjacentHTML() {} querySelector() { return null; } querySelectorAll() { return []; }
    showModal() { this.open = true; } close() { this.open = false; (this.listeners.close || []).forEach(fn => fn()); }
  }
  const dialogs = [];
  const document = { head: new El('head'), body: new El('body'), getElementById: id => byId.get(id) || null,
    createElement(tag) { const e = new El(tag); if (tag === 'dialog') dialogs.push(e); return e; },
    addEventListener() {}, dispatchEvent() {} };
  const menu = new El('div'); menu.id = 'options-menu';
  return { document, El, menu, byId, dialog: () => dialogs[dialogs.length - 1] || null };
}

// 搭一套：真控制器 + vm 里的真 renderer，IPC 双向接上。
// RECHECK_RENDERER_FILE：指向旧版 renderer/app-update.js（如 git show v5.6.351:renderer/app-update.js 存出的文件），验证本测试在旧代码上失败。
function harness({ rendererFile = process.env.RECHECK_RENDERER_FILE || path.join(__dirname, '../renderer/app-update.js'), controllerOpts = {}, current = CURRENT } = {}) {
  const index = { versions: [current] };
  const manifestCalls = [];
  openx.fetchManifest = async () => {
    const latest = index.versions[index.versions.length - 1];
    manifestCalls.push(latest);
    return { id: 'openx-manifest', name: '公司内源 · 版本清单', ok: true, ms: 1, manifest: manifestOf(latest) };
  };
  openx.probe = async ({ version }) => ({ id: 'openx', name: '内源（公司内网）', informational: true, ok: true, status: 'ok', version: version || null, reason: null });
  openx.findLatestFull = async () => null;
  const listeners = {};
  // 下载请求一律挂起（可取消）：本测试只看「查」，下载停在「正在下载」即可。
  // fetchCalls：除内源清单（已替换）外控制器发出的网络请求，即更新载荷下载等。
  const fetchCalls = [];
  const fetchImpl = (url, opts = {}) => new Promise((_, reject) => { fetchCalls.push(String(url)); opts.signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  const c = createAppUpdateController({ app: { quit() {} }, config: {}, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-')),
    currentVersion: current, fetchImpl, isPackaged: false, logger: { warn() {}, info() {} }, env: { AI_HUB_OPENX: '1' },
    openxRecorder: { isActive: () => false, isEnabled: () => false, record: async () => ({}), recordDownload: async () => ({}), setEnabled() {}, diagnostics: () => ({}) },
    openxLoginLister: null,
    sendToRenderer: (ch, st) => { for (const fn of listeners[ch] || []) fn({}, st); }, ...controllerOpts });
  const invokes = [];
  const ipcRenderer = {
    on(ch, fn) { (listeners[ch] ||= []).push(fn); },
    async invoke(ch, ...args) {
      invokes.push(ch);
      if (ch === 'app-update:get-state') return c.view();
      if (ch === 'app-update:check') return c.checkByUser();
      if (ch === 'app-update:download') return c.download(...args);
      if (ch === 'app-update:cancel') return c.cancel();
      return null;
    } };
  const dom = makeDom();
  const store = new Map();
  const context = { console, setTimeout, clearTimeout, setInterval: () => 0, CustomEvent: class { constructor(t) { this.type = t; } },
    window: {}, document: dom.document,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    require(id) {
      if (id === '../core/distribution') return { productName: 'Hub', editionBadge: '内测先锋版', updateConfig: { sources: [] } };
      if (id === 'electron') return { ipcRenderer, shell: { openExternal: async () => {} } };
      if (id.startsWith('../core/')) return require(id);
      if (id.startsWith('./')) return require('../renderer/' + id.slice(2));
      throw new Error('意外的 require ' + id);
    } };
  vm.runInNewContext(fs.readFileSync(rendererFile, 'utf8'), context, { filename: rendererFile });
  const menuItem = () => dom.byId.get('options-check-update');
  const html = () => dom.dialog()?.innerHTML || '';
  const clickMenu = () => menuItem().dispatch('click', { target: menuItem() });
  // 点窗口里的按钮：先确认按钮真的在窗口 HTML 里，再按事件委托把点击交给弹窗。
  const clickDialogButton = async (selectorRe, au) => {
    assert.match(html(), selectorRe, '窗口里应有这个按钮');
    await dom.dialog().dispatch('click', { target: { closest: () => ({ dataset: { au } }) } });
  };
  return { win: context.window, c, index, manifestCalls, fetchCalls, invokes, menuItem, html, clickMenu, clickDialogButton, dispose: () => { try { c.cancel(); } catch (_) {} c.dispose(); } };
}

const NEWER_SHOWN = new RegExp(`v${NEWER.replace(/\./g, '\\.')}`);

test('菜单「检查更新」：先查到已是最新；内源发了新版后再从菜单点一次 → 真查并显示新版本', async () => {
  const h = harness();
  try {
    await settle(() => h.invokes.includes('app-update:get-state'));
    assert.ok(h.menuItem(), '设置菜单里有「检查更新」');
    await h.clickMenu();
    assert.ok(await settle(() => h.c.getState().phase === 'none'), '第一次：查到已是最新');
    assert.equal(h.manifestCalls.length, 1, '第一次点菜单真连了一次内源');
    assert.match(h.html(), new RegExp(`已是最新版本 v${CURRENT.replace(/\./g, '\\.')}`));

    h.index.versions.push(NEWER); // 内源发了新版
    await h.clickMenu();
    const ok = await settle(() => NEWER_SHOWN.test(h.html()), 3000);
    assert.equal(h.manifestCalls.length, 2, `第二次从菜单点「检查更新」应再连一次内源，实际共 ${h.manifestCalls.length} 次；窗口仍是：${h.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 80)}`);
    assert.ok(ok, '窗口应显示新版本 v' + NEWER);
    assert.doesNotMatch(h.html(), /已是最新版本/);
    assert.ok(['available', 'downloading'].includes(h.c.getState().phase), '查到新版（并按手动检查口径开始下载）：' + h.c.getState().phase + ' ' + h.c.getState().error);
  } finally { h.dispose(); }
});

// 342/351 用户的真实路径：第一次在窗口里点「检查更新」得到「已是最新」（新旧代码都能走通），之后内源发了新版，再从菜单点。
// 旧代码：菜单只开窗口、不查，窗口一直停在「已是最新」——这一步失败。
test('首次经窗口按钮查到已是最新后，内源发了新版 → 从菜单点「检查更新」应显示新版本', async () => {
  const h = harness();
  try {
    await settle(() => h.invokes.includes('app-update:get-state'));
    h.win.__appUpdate.open();
    await h.clickDialogButton(/<button[^>]*data-au="retry"[^>]*>检查更新<\/button>/, 'retry');
    assert.ok(await settle(() => /已是最新版本/.test(h.html())), '第一次（窗口按钮）：已是最新');
    assert.equal(h.manifestCalls.length, 1);
    h.index.versions.push(NEWER);
    await h.clickMenu();
    const ok = await settle(() => NEWER_SHOWN.test(h.html()), 3000);
    assert.equal(h.manifestCalls.length, 2, `第二次从菜单点「检查更新」应再连一次内源，实际共 ${h.manifestCalls.length} 次；窗口仍是：${h.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 80)}`);
    assert.ok(ok, '窗口应显示新版本 v' + NEWER);
  } finally { h.dispose(); }
});

test('「已是最新」窗口底栏有「检查更新」按钮，点了真查并显示新版本', async () => {
  const h = harness();
  try {
    await settle(() => h.invokes.includes('app-update:get-state'));
    await h.clickMenu();
    assert.ok(await settle(() => h.c.getState().phase === 'none'));
    const callsBefore = h.manifestCalls.length;
    h.index.versions.push(NEWER);
    await h.clickDialogButton(/<button[^>]*data-au="retry"[^>]*data-au-recheck[^>]*>检查更新<\/button>/, 'retry');
    assert.ok(await settle(() => NEWER_SHOWN.test(h.html()), 3000), '窗口应显示新版本 v' + NEWER);
    assert.equal(h.manifestCalls.length, callsBefore + 1);
  } finally { h.dispose(); }
});

test('被动打开窗口（底栏版本号）仍不自动查', async () => {
  const h = harness();
  try {
    await settle(() => h.invokes.includes('app-update:get-state'));
    h.win.__appUpdate.open();
    h.win.__appUpdate.openFromFooter();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(h.html(), '窗口已打开');
    assert.equal(h.manifestCalls.length, 0, '被动打开不连内源');
    assert.ok(!h.invokes.includes('app-update:check'));
  } finally { h.dispose(); }
});

// 12-17 Codex 首审 P1（84fcb3065）：本机已认出同版（已验签）的手动更新包时，点「检查更新」查到的正是这一版——
// 不该再从网上重下一遍，窗口照旧给「安装并重启」；内源有更新的版本时照常下载。打包签名方法同 tests/unit-manual-update-package.test.js。
const crypto = require('node:crypto');
const { pack } = require('../core/app-update/manual-package');
const { signManifest } = require('../core/app-update/manifest-signing');
const RUNTIME = { electron: '41.2.0', native: {} };
async function manualPackage(dir, version, publicKey, pem) {
  const payload = crypto.randomBytes(4096);
  const manifest = { schema: 1, product: 'AI HUB-Huawei', version, runtime: RUNTIME,
    incremental: { file: `AIHubHuawei-${version}-update.gz`, bytes: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex') },
    installer: { file: `AIHubHuawei-Setup-${version}.exe`, bytes: 2048, sha256: 'a'.repeat(64) } };
  const manifestBuf = Buffer.from(JSON.stringify(manifest));
  const sigBuf = Buffer.from(signManifest(manifestBuf, pem));
  const payloadPath = path.join(dir, `${version}-payload.gz`); fs.writeFileSync(payloadPath, payload);
  const outPath = path.join(dir, `AIHubHuawei-${version}-manual.hubup`);
  await pack({ manifestBuf, sigBuf, payloadPath, outPath, publicKey });
  fs.rmSync(payloadPath);
  return outPath;
}

test('本机已认出同版 v5.6.352 手动包：菜单点「检查更新」、内源也是 352 → 查 1 次、不下载、窗口给「安装并重启」；内源到 353 照常下载', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-manual-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  await manualPackage(dir, NEWER, publicKey, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  const h = harness({ controllerOpts: { manifestPublicKey: publicKey, manualPackageRuntime: RUNTIME, manualPackageDirectories: [dir] } });
  try {
    await settle(() => h.invokes.includes('app-update:get-state'));
    await h.c.scanManualPackages(); await new Promise(r => setTimeout(r, 2100)); await h.c.scanManualPackages();
    assert.equal(h.c.getState().manualPackage?.version, NEWER, '本机手动包已认出');
    h.index.versions.push(NEWER);
    await h.clickMenu();
    assert.ok(await settle(() => h.manifestCalls.length === 1 && h.c.getState().phase !== 'checking'), '查完一次');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(h.manifestCalls.length, 1, '清单查询 1 次');
    assert.deepEqual(h.fetchCalls, [], '更新载荷下载请求 0 次');
    assert.equal(h.c.getState().phase, 'available', '没有进入下载：' + h.c.getState().phase);
    assert.match(h.html(), /data-au="manual-install"/, '窗口仍有「安装并重启」');

    h.index.versions.push('5.6.353');
    await h.clickMenu();
    assert.ok(await settle(() => h.c.getState().phase === 'downloading'), '内源到 353：照常下载，实际 ' + h.c.getState().phase);
    assert.equal(h.manifestCalls.length, 2);
    assert.equal(h.c.getState().latest?.version, '5.6.353');
    assert.ok(await settle(() => h.fetchCalls.length >= 1), '发出了更新载荷下载请求');
    assert.match(h.html(), /v5\.6\.353/);
  } finally { h.dispose(); }
});
