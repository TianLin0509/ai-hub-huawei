'use strict';
// 启动中心「高级设置」折叠（2026-12-16 产品负责人：CodeAgent 配置太多，初始只留关键配置，其余点「高级设置」展开）。
// 断言：收起时只显示关键行（模型、工作目录）；改过的高级项在开关后一行列出；跟着任务模式自动变的值不算改过；
// 展开 / 收起记在本地；选了服务器且收起时「运行在」提到关键区；F1 里每一行都归了类（新加的行不会漏在折叠外面）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const adv = require('../renderer/launch-f1-advanced');

// 够 mountAdvanced 用的最小 DOM。
function fakeDocument() {
  class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.parentElement = null; this.hidden = false; this.attrs = {}; this.dataset = {}; this.listeners = {}; this._text = ''; this.className = ''; this.title = '';
      const self = this; this.classList = { toggle(name, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); if (on) set.add(name); else set.delete(name); self.className = [...set].join(' '); }, contains: name => self.className.split(/\s+/).includes(name) }; }
    _detach() { if (this.parentElement) { const list = this.parentElement.children; list.splice(list.indexOf(this), 1); this.parentElement = null; } }
    append(...nodes) { for (const n of nodes) { n._detach(); n.parentElement = this; this.children.push(n); } }
    insertBefore(node, ref) { node._detach(); node.parentElement = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(node); else this.children.splice(i, 0, node); }
    before(node) { this.parentElement.insertBefore(node, this); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    click() { for (const fn of this.listeners.click || []) fn({}); }
    set innerHTML(html) { this.children = []; if (/lc-f1-adv-sum/.test(html)) { const s = new El('span'); s.className = 'lc-f1-adv-sum'; this.append(s); } }
    querySelector(sel) { return sel === '.lc-f1-adv-sum' ? this.children.find(c => c.className === 'lc-f1-adv-sum') : null; }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); }
  }
  return { createElement: tag => new El(tag), El };
}
function memoryStorage(init = {}) { const m = new Map(Object.entries(init)); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m }; }
const ROW_KEYS = ['model', 'task', 'effort', 'tools', 'dir', 'folder', 'where', 'run', 'perm', 'recent', 'prompt', 'native', 'account'];
function setup(storage = memoryStorage()) {
  const document = fakeDocument();
  const rows = document.createElement('div');
  const rowsByKey = {};
  for (const key of ROW_KEYS) { const r = document.createElement('div'); r.key = key; rows.append(r); rowsByKey[key] = r; }
  rowsByKey.folder.hidden = true; rowsByKey.native.hidden = true; rowsByKey.recent.hidden = true; rowsByKey.account.hidden = true;
  const panel = adv.mountAdvanced({ document, storage, rows, rowsByKey });
  // 看得见 = 自己和所有祖先都没 hidden。
  const visible = el => { for (let n = el; n; n = n.parentElement) if (n.hidden) return false; return true; };
  const shownRows = () => ROW_KEYS.filter(k => visible(rowsByKey[k]));
  return { rows, rowsByKey, panel, storage, visible, shownRows };
}
const CA = { kind: 'codeagent', taskMode: 'lean', effort: 'low', effortTouched: false, codeagentTools: 'none', runMode: 'serve', permission: 'default', mcpProfile: '', remote: false };
const CA_DEF = { kind: 'codeagent', taskMode: 'lean', effort: 'high', permission: 'default', mcpProfile: '' };
const SHOWN = { effortShown: true, toolsShown: true, runShown: true, permShown: true, mcpShown: false, runDefault: 'serve' };

test('收起状态（R2-1 方案 A 默认）只显示高频三项：模型、思考深度、工作目录；其余在单层「更多设置」里；classic 开关可回退', () => {
  const t = setup();
  t.panel.paint(CA, CA_DEF, SHOWN);
  assert.deepEqual(t.shownRows(), ['model', 'effort', 'dir']);
  assert.equal(t.panel.toggle.hidden, false, '有高级行时显示开关');
  assert.equal(t.panel.toggle.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(t.rows.children.map(c => c.key || c.id), ['model', 'effort', 'dir', 'lc-f1-adv-toggle', 'lc-f1-adv'], '顺序：关键三项、开关、折叠区');
  assert.equal(t.panel.toggle.querySelector('.lc-f1-adv-sum').textContent, '', '没改过时开关后面不写字（正常状态不显示）');
  // 一键回退到旧双折叠关键两项布局
  const classic = setup(memoryStorage({ [adv.CLASSIC_KEY]: '1' }));
  classic.panel.paint(CA, CA_DEF, SHOWN);
  assert.deepEqual(classic.shownRows(), ['model', 'dir']);
});

test('点开后全部高级行出现，并记在本地；重新挂载沿用上次的展开', () => {
  const t = setup();
  t.panel.paint(CA, CA_DEF, SHOWN);
  t.panel.toggle.click();
  assert.deepEqual(t.shownRows(), ['model', 'task', 'effort', 'tools', 'dir', 'where', 'run', 'perm', 'prompt']);
  for (const key of ['task', 'effort', 'tools', 'where', 'run', 'perm', 'prompt']) assert.ok(t.visible(t.rowsByKey[key]), key + ' 展开后可见');
  assert.equal(t.storage.getItem(adv.OPEN_KEY), '1');
  const again = setup(t.storage);
  again.panel.paint(CA, CA_DEF, SHOWN);
  assert.ok(again.visible(again.rowsByKey.perm), '下次打开沿用展开');
  again.panel.toggle.click();
  assert.equal(again.storage.getItem(adv.OPEN_KEY), '0');
  assert.deepEqual(again.shownRows(), ['model', 'effort', 'dir']);
});

test('收起时改过的高级项一行小字列出：运行方式终端、权限自动编辑', () => {
  const t = setup();
  t.panel.paint({ ...CA, runMode: 'pty', permission: 'acceptEdits' }, CA_DEF, SHOWN);
  assert.equal(t.panel.toggle.querySelector('.lc-f1-adv-sum').textContent, '已改：终端视图 · 权限 自动编辑');
  assert.equal(t.panel.toggle.dataset.changed, '2');
  t.panel.toggle.click();
  assert.equal(t.panel.toggle.querySelector('.lc-f1-adv-sum').textContent, '', '展开后各行自己看得见，不再重复');
});

test('跟着任务模式自动变的值不算改过；手动改的才算', () => {
  const none = adv.changedItems(CA, CA_DEF, SHOWN);
  assert.deepEqual(none, [], '精简默认：思考低、外接工具不加载，都不算改过（默认记录里 effort=high 是标准档出厂值）');
  // 切到标准：只报任务模式，思考自动变高、外接工具自动变加载，都不单列。
  assert.deepEqual(adv.changedItems({ ...CA, taskMode: 'standard', effort: 'high', codeagentTools: 'all' }, CA_DEF, SHOWN).map(i => i.text), ['任务模式 标准']);
  // 手动点了思考「最高」、外接工具「用到才加载」：都要列出。
  assert.deepEqual(adv.changedItems({ ...CA, effort: 'max', effortTouched: true, codeagentTools: 'all' }, CA_DEF, SHOWN).map(i => i.text), ['思考 最高', '外接工具 用到才加载']);
  // 初始指令、Hub 小工具、侧栏目录、MCP 档。
  assert.deepEqual(adv.changedItems({ ...CA, kind: 'claude', mcpProfile: 'browser' }, { taskMode: 'lean', mcpProfile: 'none', permission: 'default' },
    { mcpShown: true, prompt: '看下 README', hubTools: 2, folder: '项目A' }).map(i => i.text), ['侧栏目录 项目A', 'MCP 浏览器', 'Hub 小工具 2 个', '初始指令已填']);
  assert.deepEqual(adv.changedItems({ kind: 'powershell' }, {}, { prompt: 'git status' }), [], 'PowerShell 没有高级设置');
});

test('选了服务器：收起时「运行在」提到关键区（远端目录在这一行）；展开时回到高级区原位', () => {
  const t = setup();
  t.rowsByKey.dir.hidden = true; // 选服务器时 F1 把本机工作目录行藏起来
  t.panel.paint({ ...CA, remote: true }, CA_DEF, SHOWN);
  assert.deepEqual(t.shownRows(), ['model', 'effort', 'where']);
  t.panel.toggle.click();
  assert.equal(t.rowsByKey.where.parentElement, t.panel.wrap);
  assert.equal(t.panel.wrap.children.indexOf(t.rowsByKey.where) + 1, t.panel.wrap.children.indexOf(t.rowsByKey.run), '回到运行方式前面');
  assert.equal(adv.wherePlacement({ open: false, remote: false }), 'adv');
});

test('PowerShell：「启动命令」一直在关键区可输入（之前展开过也一样），不出「高级设置」开关（审查 P1-1）', () => {
  for (const stored of ['0', '1']) {
    const t = setup(memoryStorage({ [adv.OPEN_KEY]: stored }));
    // 真实行状态：PowerShell 下 F1 只留工作目录和启动命令（初始指令那一行），其余行 hidden。
    for (const key of ['task', 'effort', 'tools', 'where', 'run', 'perm', 'recent', 'native', 'model']) t.rowsByKey[key].hidden = true;
    t.panel.paint({ kind: 'powershell' }, null, { prompt: 'git status' });
    assert.deepEqual(t.shownRows(), ['dir', 'prompt'], '展开记录=' + stored);
    assert.equal(t.panel.toggle.hidden, true);
    // 切回 CodeAgent：启动命令行回到折叠区原位。
    for (const key of ['task', 'effort', 'tools', 'where', 'run', 'perm', 'model']) t.rowsByKey[key].hidden = false;
    t.panel.paint(CA, CA_DEF, SHOWN);
    assert.equal(t.rowsByKey.prompt.parentElement, t.panel.wrap);
    assert.deepEqual(t.panel.wrap.children.map(c => c.key), [...adv.ADV_ROWS]);
  }
});

test('原生 CLI 有待处理草稿且收着：草稿和说明提到关键区，点启动被拦时看得到原因（审查 P1-2）', () => {
  const t = setup();
  t.rowsByKey.native.hidden = false;
  t.panel.paint({ ...CA, taskMode: 'native' }, CA_DEF, { ...SHOWN, prompt: '帮我看下日志' });
  assert.ok(t.visible(t.rowsByKey.prompt) && t.visible(t.rowsByKey.native));
  assert.equal(t.panel.toggle.querySelector('.lc-f1-adv-sum').textContent, '已改：任务模式 原生 CLI', '已经露出来的草稿不重复；原生下不起作用的权限、运行方式不列');
  assert.deepEqual(adv.changedItems({ ...CA, taskMode: 'native', runMode: 'pty', permission: 'acceptEdits' }, CA_DEF, SHOWN).map(i => i.text), ['任务模式 原生 CLI']);
  // 草稿清空：回到折叠区。
  t.panel.paint({ ...CA, taskMode: 'native' }, CA_DEF, { ...SHOWN, prompt: '' });
  assert.equal(t.visible(t.rowsByKey.prompt), false);
});

test('本地存储写不进去：点「高级设置」照样展开、收起，不被重画读到的旧值盖掉（审查 P1-3）', () => {
  const broken = { getItem: () => '0', setItem: () => { throw new Error('QuotaExceededError'); } };
  const t = setup(broken);
  t.panel.paint(CA, CA_DEF, SHOWN);
  t.panel.toggle.click();
  t.panel.paint(CA, CA_DEF, SHOWN);
  assert.ok(t.visible(t.rowsByKey.perm), '展开后重画仍展开');
  t.panel.toggle.click();
  t.panel.paint(CA, CA_DEF, SHOWN);
  assert.equal(t.visible(t.rowsByKey.perm), false);
  const unreadable = setup({ getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
  unreadable.panel.paint(CA, CA_DEF, SHOWN);
  unreadable.panel.toggle.click();
  assert.ok(unreadable.visible(unreadable.rowsByKey.perm), '读写都抛错也能展开');
});

test('非 CodeAgent 的运行方式：按本次打开时的值比较，切了就列出（审查 P1-4）', () => {
  const snap = { kind: 'claude', taskMode: 'lean', effort: 'medium', runMode: 'pty', permission: 'default' };
  assert.deepEqual(adv.changedItems(snap, { taskMode: 'lean', permission: 'default' }, { runShown: true, runDefault: 'serve' }).map(i => i.text), ['终端视图']);
  assert.deepEqual(adv.changedItems(snap, { taskMode: 'lean', permission: 'default' }, { runShown: true, runDefault: 'pty' }), []);
});

test('思考深度与用户设的默认比（审查 P1-5）：设成默认后不算改过，改回出厂档反而算改过', () => {
  const saved = { ...CA_DEF, effort: 'medium' };
  const x = { ...SHOWN, savedDefault: true };
  assert.deepEqual(adv.changedItems({ ...CA, effort: 'medium', effortTouched: true }, saved, x), [], '和设的默认一样');
  assert.deepEqual(adv.changedItems({ ...CA, effort: 'low', effortTouched: true }, saved, x).map(i => i.text), ['思考 低']);
  assert.deepEqual(adv.changedItems({ ...CA, taskMode: 'standard', effort: 'high', codeagentTools: 'all' }, saved, x).map(i => i.text), ['任务模式 标准']);
  // 复核 P1：设过默认后切了任务模式、又手动点了思考档，照样列出。
  assert.deepEqual(adv.changedItems({ ...CA, taskMode: 'standard', effort: 'medium', effortTouched: true, codeagentTools: 'all' }, saved, x).map(i => i.text), ['任务模式 标准', '思考 中']);
});

test('F1 里建的每一行都归了类：关键行是模型、思考深度、工作目录，其余全在折叠区', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8');
  const made = [...src.matchAll(/\brow\('([a-z]+)',/g)].map(m => m[1]);
  const mountTaskMode = /mountTaskMode\(row\('task'/.test(src) ? ['task'] : [];
  const all = new Set([...made, ...mountTaskMode]);
  assert.deepEqual([...adv.KEY_ROWS], ['model', 'effort', 'dir']);
  for (const key of all) assert.ok(adv.KEY_ROWS.includes(key) || adv.ADV_ROWS.includes(key), `新行 ${key} 没归类：要么放进 KEY_ROWS，要么 ADV_ROWS`);
  // 挂载时把每一行都交给了折叠模块。
  const call = src.slice(src.indexOf('mountAdvanced('), src.indexOf('onToggle:', src.indexOf('mountAdvanced(')));
  for (const key of all) assert.match(call, new RegExp(`\\b${key}:`), `mountAdvanced 没收到 ${key} 行`);
});
