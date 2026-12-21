'use strict';
// 小版本更新体验（第三批 K）+ 升级不顺（第四批 O，2026-11-20）的界面部分：
//   - 小版本后台下好：设置挂小点、底栏一行「新版本已就绪，重启生效」，不弹窗；
//   - 后台送不到的小版本（受保护目录、关了自动更新）也挂点，不再整版隐藏；
//   - 同一版本再次没升成：弹窗只补一次，但每次都重新挂红点；
//   - 失败提示里就地给「去内源下载完整包」按钮和原因；受保护目录 / 免安装版在更新窗里说明并给按钮。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function boot(initial, storage = new Map(), { invokes = [] } = {}) {
  const file = path.join(__dirname, '..', 'renderer', 'app-update.js');
  const handlers = new Map();
  let prompts = 0;
  const byId = new Map();
  class El {
    constructor(tag) {
      this.tag = tag; this.open = false; this.dataset = {}; this.style = {}; this.title = ''; this.listeners = {}; this.children = []; this.parent = null; this._html = ''; this.textContent = '';
      const set = new Set();
      this.classList = { toggle: (k, on) => { if (on === undefined ? !set.has(k) : on) set.add(k); else set.delete(k); }, contains: k => set.has(k), add: k => set.add(k), remove: k => set.delete(k) };
    }
    set id(v) { this._id = v; byId.set(v, this); }
    get id() { return this._id; }
    set innerHTML(v) { this._html = String(v); }
    get innerHTML() { return this._html; }
    setAttribute(k, v) { this[k] = v; } removeAttribute() {}
    addEventListener(k, f) { this.listeners[k] = f; }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    after() {}
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); if (this._id && byId.get(this._id) === this) byId.delete(this._id); this.parent = null; }
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
    showModal() { this.open = true; prompts++; }
    close() { this.open = false; this.listeners.close?.(); }
  }
  const document = { head: new El('head'), body: new El('body'), getElementById: id => byId.get(id) || null, createElement: tag => new El(tag) };
  const options = new El('button'); options.id = 'btn-options';
  const sidebar = new El('div'); sidebar.id = 'session-sidebar';
  const ipcRenderer = { on(k, f) { handlers.set(k, f); }, async invoke(k, arg) { invokes.push([k, arg]); return k === 'app-update:get-state' ? initial : null; } };
  const context = { console: { ...console, warn() {} }, window: {}, document, setTimeout() {}, setInterval() {}, clearTimeout() {},
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    require(k) {
      if (k === '../core/distribution') return { updateConfig: { sources: [{ id: 'a', name: '源A', files: 'https://example.invalid/v{version}/' }] }, productName: 'test' };
      if (k === '../core/app-update/source-view' || k === '../core/app-update/openx-config' || k === '../core/app-update/downloader') return require(k.replace('..', path.join(__dirname, '..')));
      if (k === '../core/app-update/manifest') return require(k);
      if (k === 'electron') return { ipcRenderer, shell: { openExternal() {} } };
      if (k === './download-progress-view') return { html() { return ''; } };
      throw new Error(k);
    } };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  return {
    storage, invokes, send(st) { handlers.get('app-update:state')(null, st); }, prompts: () => prompts,
    dot: () => options.classList.contains('update-has-unread'),
    readyLine: () => byId.get('hub-update-ready') || null,
    toasts: () => document.body.children.filter(c => c.className === 'au-toast'),
    dialogs: () => document.body.children.filter(c => c.tag === 'dialog'),
  };
}
const tick = () => new Promise(r => setImmediate(r));
const base = { current: '5.6.63', sources: [], quietEnabled: true, quietFeature: true };
const minor = (phase, extra = {}) => ({ ...base, phase, latest: { version: '5.6.64', notify: false, notes: [], installer: { file: 'AIHubHuawei-Setup-5.6.64.exe' }, sourceName: '源A' },
  plan: { kind: 'incremental', ...(extra.plan || {}) }, ...extra.state });

test('更新成功的备用提示也只在跨主次版本且没有日志提示时出现', async () => {
  for (const [from, expected] of [['5.6.62', 0], ['5.6.50', 0], ['5.5.99', 1], [undefined, 0]]) {
    const app = boot({ ...base, phase: 'idle', lastResult: { ok: true, version: base.current, from } });
    await tick();
    assert.equal(app.toasts().length, expected, from);
  }
});

test('O①：同一版本再次没升成——弹窗只补一次，但每次都重新挂红点', async () => {
  const storage = new Map();
  const failed = { ok: false, quiet: false, version: '5.6.64', reason: '窗口被关掉', rolledBack: true };
  const a = boot({ ...base, phase: 'idle', lastResult: failed }, storage);
  await tick();
  a.send(minor('available', { state: { quietEnabled: true } }));
  assert.equal(a.prompts(), 0, '2026-12-07：失败也不自动弹窗，只挂红点');
  assert.equal(a.dot(), true);
  storage.set('hub:appUpdate:seenVersion', '5.6.64');   // 用户点开过、红点消了
  const b = boot({ ...base, phase: 'idle', lastResult: failed }, storage);
  await tick();
  b.send(minor('available'));
  assert.equal(b.prompts(), 0, '同一失败版本不再弹');
  assert.equal(b.dot(), true, '但重新挂红点，不再彻底沉默');
});

test('O④：失败提示里给原因和「去内源下载完整包」；没有管理员权限时说明「仅为我安装」', async () => {
  const d = boot({ ...base, phase: 'idle', lastResult: { ok: false, quiet: false, version: '5.6.64', rolledBack: false,
    reason: '程序装在受保护目录（C:\\Program Files\\AI Hub），替换文件需要管理员授权；这次没有授权，没有替换任何文件' } });
  await tick();
  const [t] = d.toasts();
  assert.ok(t, '有失败提示');
  assert.match(t.innerHTML, /管理员授权/);
  assert.match(t.innerHTML, /data-au-t="manual"[^>]*>去内源下载完整包/);
  assert.match(t.innerHTML, /仅为我安装/);
  t.listeners.click({ target: { closest: () => ({ dataset: { auT: 'manual' } }) } });
  await tick();
  assert.ok(d.invokes.some(([k, a]) => k === 'download-source:open' && a && a.point === 'app-installer'), '点按钮先找内源上的完整包');
  assert.equal(d.toasts().length, 0, '点了就收起');
});

// 2026-12-05取代上面 K / O / P2-4 的「小版本也挂点、出底栏」：只改末位完全不打扰。
test('12-05：只改末位——下载中、已就绪、送不到（受保护目录 / quietPending=false）都不弹（关了自动更新的见 r2）、不挂点、不出侧栏一行', async () => {
  const d = boot({ ...base, phase: 'idle' });
  await tick();
  for (const st of [{ ...minor('downloading'), quiet: true }, { ...minor('ready'), quiet: true, readySource: '源A' }, minor('available', { plan: { protectedDir: true } }),
    { ...minor('available'), quietPending: false }, { ...minor('ready') }]) {
    d.send(st);
    assert.equal(d.prompts(), 0, st.phase);
    assert.equal(d.dot(), false, st.phase);
    assert.equal(d.readyLine(), null, st.phase);
  }
});

test('12-05：关 Hub 时后台顺手替换没成（quiet 失败）——不弹提示、不挂点', async () => {
  const d = boot({ ...base, phase: 'idle', lastResult: { ok: false, quiet: true, version: '5.6.64', reason: '文件被占用', rolledBack: true } });
  await tick();
  d.send(minor('available'));
  assert.equal(d.prompts(), 0);
  assert.equal(d.toasts().length, 0);
  assert.equal(d.dot(), false);
});

const notable = (version, phase = 'available', extra = {}) => ({ ...base, phase, latest: { version, notify: true, notes: [], installer: { file: 'x.exe' }, sourceName: '源A' }, plan: { kind: 'incremental' }, ...extra });

test('12-07：次版本升了——不自动弹窗、只挂点；已就绪出侧栏一行', async () => {
  const storage = new Map();
  const d = boot({ ...base, phase: 'idle' }, storage);
  await tick();
  d.send(notable('5.7.0'));
  assert.equal(d.prompts(), 0, '查到新版本不自动打开更新窗');
  assert.equal(d.dot(), true);
  d.send(notable('5.7.1'));
  assert.equal(d.prompts(), 0);
  const again = boot({ ...base, phase: 'idle' }, storage);
  await tick();
  again.send(notable('5.7.2'));
  assert.equal(again.prompts(), 0, '重开 Hub 也不再弹');
  again.send(notable('5.7.2', 'ready'));
  assert.ok(again.readyLine(), '大版本已就绪照常出侧栏一行');
  again.send(notable('6.0.0'));
  assert.equal(again.prompts(), 0, '主版本升了也只挂点');
  assert.equal(again.dot(), true);
});

test('12-05 r2：紧急更新按完整版本号去重——看过 5.7.0 后来了紧急的 5.7.1 照常提醒；不紧急的 5.7.1 不再弹', async () => {
  const storage = new Map([['hub:appUpdate:promptedVersion', '5.7.0'], ['hub:appUpdate:seenVersion', '5.7.0']]);
  const plain = boot({ ...base, phase: 'idle' }, new Map(storage));
  await tick();
  plain.send(notable('5.7.1'));
  assert.equal(plain.prompts(), 0);
  assert.equal(plain.dot(), false);
  const urgent = boot({ ...base, phase: 'idle' }, new Map(storage));
  await tick();
  urgent.send({ ...notable('5.7.1'), latest: { ...notable('5.7.1').latest, urgent: true } });
  assert.equal(urgent.prompts(), 0, '紧急更新也不自动弹窗，靠红点');
  assert.equal(urgent.dot(), true);
});

test('12-05 r2：关了自动更新的用户收到末位更新——只在设置按钮挂小点，不弹窗、不出侧栏一行；开着自动更新的保持静默', async () => {
  const off = boot({ ...base, phase: 'idle', quietEnabled: false });
  await tick();
  off.send({ ...minor('available'), quietEnabled: false });
  assert.equal(off.dot(), true, '设置按钮小点');
  assert.equal(off.prompts(), 0);
  assert.equal(off.readyLine(), null);
  const on = boot({ ...base, phase: 'idle' });
  await tick();
  on.send({ ...minor('available'), quietEnabled: true });
  assert.equal(on.dot(), false, '开着自动更新：完全静默');
  const seen = boot({ ...base, phase: 'idle', quietEnabled: false }, new Map([['hub:appUpdate:seenVersion', '5.6.64']]));
  await tick();
  seen.send({ ...minor('available'), quietEnabled: false });
  assert.equal(seen.dot(), false, '用户点开看过这一版后小点消失');
});

test('12-05 r2：自己升级没成时按主.次记号清掉「看过」，失败版本重新挂点', async () => {
  const storage = new Map([['hub:appUpdate:seenVersion', '5.6.63']]);
  const d = boot({ ...base, phase: 'idle', lastResult: { ok: false, quiet: false, version: '5.6.64', reason: '窗口被关掉', rolledBack: true } }, storage);
  await tick();
  assert.equal(storage.has('hub:appUpdate:seenVersion'), false);
  d.send(minor('available'));
  assert.equal(d.dot(), true);
});

test('12-05 r3：看过 5.7.0 后手动升级 5.7.1 没成——红点重新亮、补弹一次', async () => {
  const storage = new Map([['hub:appUpdate:seenVersion', '5.7.0'], ['hub:appUpdate:promptedVersion', '5.7.0']]);
  const d = boot({ ...base, phase: 'idle', current: '5.6.216', lastResult: { ok: false, quiet: false, version: '5.7.1', reason: '窗口被关掉', rolledBack: true } }, storage);
  await tick();
  d.send({ ...notable('5.7.1'), current: '5.6.216' });
  assert.equal(d.dot(), true);
  assert.equal(d.prompts(), 0);
});

test('12-05 r3：从设置菜单点开看末位版本——只算看过，不把左上角、底栏、侧栏点亮', async () => {
  const d = boot({ ...base, phase: 'idle' });
  await tick();
  d.send({ ...minor('ready'), quiet: true });
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app-update.js'), 'utf8');
  assert.doesNotMatch(src, /revealed = version; writeKey\(SEEN_KEY/, '菜单点击不设 revealed');
  assert.equal(d.readyLine(), null);
  assert.equal(d.dot(), false);
});
