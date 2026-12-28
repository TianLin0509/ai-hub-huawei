'use strict';
// 会话栏 S2「单行极简 + 悬停展开」（2026-12-09）：五态合成、行内小部件、计数条图形、拖到会话上挂成员、三级负责人树。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const s2 = require('../renderer/sidebar-s2');
const radar = require('../renderer/sidebar-radar-bar');
const { attachSidebarFolderDrag } = require('../renderer/sidebar-folder-drag');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');

test('五态合成：运行状态优先，进展卡补「卡住 / 完结 / 等待」，负责人成员在跑算等待', () => {
  const cases = [
    [{ dot: 'error' }, 'stuck'],
    [{ dot: 'wait' }, 'decide'],
    [{ dot: 'idle', progress: 'decide' }, 'decide'],
    [{ dot: 'run', progress: 'decide' }, 'decide'],
    [{ dot: 'start' }, 'wake'],
    [{ dot: 'run', progress: 'stuck' }, 'work'],
    [{ dot: 'idle', dormant: true }, 'dorm'],
    [{ dot: 'idle', progress: 'stuck' }, 'stuck'],
    [{ dot: 'unknown' }, 'unknown'],
    [{ dot: 'idle', progress: 'done' }, 'done'],
    [{ dot: 'idle', membersBusy: true }, 'wait'],
    [{ dot: 'idle', progress: 'ok' }, 'wait'],
    [{ dot: 'unread' }, 'idle'],
    [{}, 'idle'],
  ];
  for (const [input, want] of cases) assert.equal(s2.stateOf(input), want, JSON.stringify(input));
  assert.equal(s2.worst(['idle', 'work', 'decide', 'done']), 'decide');
  assert.equal(s2.worst(['idle', 'stuck', 'decide']), 'stuck');
  assert.equal(s2.worst([]), 'idle');
});

test('行内小部件：图形不带内联 SVG、未读写条数、折叠后报 +N 与最要紧状态', () => {
  const g = s2.glyphHtml('stuck', { tip: '<b>超时</b>' });
  assert.match(g, /^<i class="s2-st" data-s2="stuck"/);
  assert.doesNotMatch(g, /<svg/);
  assert.match(g, /title="卡住 · &lt;b&gt;超时&lt;\/b&gt;"/);
  assert.match(s2.glyphHtml('nope'), /data-s2="idle"/);
  assert.match(s2.unreadHtml(3, true), /class="s2-un"[^>]*>3</);
  assert.match(s2.unreadHtml(120, true), />99\+</);
  assert.match(s2.unreadHtml(0, true), /s2-nd/);
  assert.equal(s2.unreadHtml(0, false), '');
  const agg = s2.aggHtml(4, 'stuck');
  assert.doesNotMatch(agg, /\+4/, '2026-12-10 极简：不再写 +N'); assert.match(agg, /data-s2="stuck"/); assert.match(agg, /4 个成员已收起/);
  assert.equal(s2.aggHtml(2, 'done'), '', '子树全是常态时什么都不画');
  assert.equal(s2.aggHtml(0, 'stuck'), '');
  assert.equal(s2.caretHtml(''), '');
  assert.match(s2.caretHtml('<button>▾</button>'), /class="s2-car"/);
});

test('第二行：进展一句话、等你拍板、代写与「最近」前缀、没写进展卡', () => {
  const html = s2.detailLineHtml({ state: 'decide', line: '20 拍零不一致', ask: '放大到 100 拍？', role: '负责人 · 2 名成员', model: 'GLM' });
  assert.match(html, /<span data-i18n-skip>20 拍零不一致<\/span>/, '进展正文是原文，不进英文翻译');
  assert.match(html, /<span>等你拍板：<\/span><span data-i18n-skip>放大到 100 拍？<\/span>/);
  // 复审 r2 P1-3：角色、型号各占一个节点，角色能整段命中词典，型号不翻
  assert.match(html, /data-s2="decide">决策</); assert.match(html, /<span>负责人 · 2 名成员<\/span><span class="s2-dot">·<\/span><span data-i18n-skip>GLM<\/span>/);
  assert.match(s2.detailLineHtml({ state: 'idle', line: 'x', role: '成员 m1', roleNote: '（已离队）' }), /<span>成员 m1<\/span><span>（已离队）<\/span>/);
  assert.match(s2.detailLineHtml({ state: 'idle', line: 'x', ghost: true }), /［代写］/);
  assert.match(s2.detailLineHtml({ state: 'idle', line: '答完了', prefix: '最近：' }), /最近：<\/span><span data-i18n-skip>答完了/);
  assert.doesNotMatch(s2.detailLineHtml({ state: 'idle', line: '' }), /未写进展卡|s2-pg|s2-stn/, '没进展卡不写那一句，常态不写状态名');
  assert.match(s2.detailLineHtml({ state: 'work', line: 'a' }, { actionsHtml: '<button data-x>' }), /<button data-x>/);
});

test('计数条：给了图形就排成「图形 名称 数字」，不给保持原样', () => {
  const counts = { run: 2, wait: 1, unread: 0, error: 3 };
  const plain = radar.radarBarHtml(counts, null, {});
  assert.match(plain, /<b>2<\/b><span>在跑<\/span>/);
  const withGlyph = radar.radarBarHtml(counts, 'error', { glyph: key => `<i data-k="${key}"></i>` });
  assert.match(withGlyph, /<i data-k="run"><\/i><span>在跑<\/span><b>2<\/b>/);
  assert.match(withGlyph, /data-radar-filter="error" data-count="3" aria-pressed="true"/);
});

test('2026-12-10 极简：计数条 0 不画、全 0 为空；群聊名去掉「群聊 ·」前缀', () => {
  const html = radar.radarBarHtml({ run: 0, wait: 2, unread: 0, error: 0 }, null, { hideZero: true });
  assert.doesNotMatch(html, /data-radar-filter="run"/); assert.match(html, /data-radar-filter="wait" data-count="2"/);
  assert.match(radar.radarBarHtml({ run: 0, wait: 0, unread: 0, error: 0 }, 'run', { hideZero: true }), /data-radar-filter="run"/, '按下的格子即使为 0 也留着，方便点回全部');
  assert.equal(radar.radarBarHtml({ run: 0, wait: 0, unread: 0, error: 0 }, null, { hideZero: true }), '');
  const { sidebarGroupTitle } = require('../renderer/session-list-renderer');
  assert.equal(sidebarGroupTitle('群聊 · 组成评审团队'), '组成评审团队');
  assert.equal(sidebarGroupTitle('AI 群聊：周会'), '周会');
  assert.equal(sidebarGroupTitle('群聊'), '群聊', '去掉后为空就照原样');
  assert.equal(sidebarGroupTitle('无线群聊讨论'), '无线群聊讨论', '只去开头的前缀');
  assert.equal(sidebarGroupTitle('AI 群聊 #1'), 'AI 群聊 #1', '新建群默认名没有分隔符，不动');
  assert.equal(sidebarGroupTitle('群聊记录整理'), '群聊记录整理', '用户自起名以「群聊」开头但没有分隔符，不动');
  assert.equal(sidebarGroupTitle('群聊 · 周会', true), '群聊 · 周会', '用户改过名的一律不动');
  // 图例不再提「+N」，也不画列表里已不画的空闲、休眠图形
  const legendSrc = require('node:fs').readFileSync(require.resolve('../renderer/sidebar-s2'), 'utf8');
  assert.doesNotMatch(legendSrc.match(/const LEGEND_HINT = '[^']*'/)[0], /\+N/);
  assert.match(legendSrc, /行尾状态与颜色/, 'Opus B 图例按行尾的样子讲');
  assert.doesNotMatch(legendSrc.slice(legendSrc.indexOf('function showLegend')), /状态图形（行首）/);
});

// 拖到会话上：只认能当负责人的目标；落下调 sessionDrop.drop；目录拖放照旧。
function dragFixture(canDrop) {
  const listeners = new Map(), drops = [], assigns = [];
  const cls = () => { const s = new Set(); return { add: n => s.add(n), remove: n => s.delete(n), has: n => s.has(n) }; };
  const listEl = { classList: cls(), contains: () => true, addEventListener: (n, fn) => listeners.set(n, fn) };
  const state = { version: 1, folders: [{ id: 'f1', name: '甲' }], assignments: {} };
  attachSidebarFolderDrag({ listEl, notify() {},
    sidebarFolders: { error: () => '', getState: () => state, assign: async (k, f) => assigns.push([k, f]), showCreate: async () => {} },
    folderEntityKey: id => 'session:' + id,
    sessionDrop: { canDrop, drop: async (a, b) => drops.push([a, b]) } });
  const rowNode = (id, folder = null) => { const self = { dataset: { sessionId: id }, classList: cls() }; self.closest = sel => (sel === '.session-item' || sel === '.session-item[data-session-id]') ? self : sel === '.sidebar-folder' ? folder : null; return self; };
  const folderNode = id => { const self = { dataset: { sidebarFolder: id }, classList: cls() }; self.closest = sel => sel === '.sidebar-folder' ? self : null; return self; };
  const fire = (name, target) => { const e = { target, prevented: false, preventDefault() { this.prevented = true; }, dataTransfer: { setData() {} } }; listeners.get(name)(e); return e; };
  return { fire, drops, assigns, rowNode, folderNode };
}
test('拖到 CodeAgent 会话上 = 挂成员；不能当负责人的不接；拖到目录照旧', async () => {
  const h = dragFixture((drag, target) => target === 'lead');
  h.fire('dragstart', h.rowNode('a'));
  const bad = h.rowNode('plain');
  assert.equal(h.fire('dragover', bad).prevented, false);
  const lead = h.rowNode('lead');
  assert.equal(h.fire('dragover', lead).prevented, true);
  assert.equal(lead.classList.has('drop-target'), true);
  h.fire('drop', lead); await new Promise(r => setImmediate(r));
  assert.deepEqual(h.drops, [['a', 'lead']]);
  h.fire('dragstart', h.rowNode('a'));
  h.fire('drop', h.folderNode('f1')); await new Promise(r => setImmediate(r));
  assert.deepEqual(h.assigns, [['session:a', 'f1']]);
  // S2 审查 P0-3：拖到目录里一个不能当负责人的会话行上，落到它所在的目录，不是直接拒收。
  const folder = h.folderNode('f1');
  h.fire('dragstart', h.rowNode('a'));
  const inFolder = h.rowNode('plain', folder);
  assert.equal(h.fire('dragover', inFolder).prevented, true);
  assert.equal(folder.classList.has('drop-target'), true);
  h.fire('drop', inFolder); await new Promise(r => setImmediate(r));
  assert.deepEqual(h.assigns, [['session:a', 'f1'], ['session:a', 'f1']]);
});

test('组队动作：只有 CodeAgent 且不是成员的会话能当负责人；挂上后汇报结果', async () => {
  const sessions = new Map([['ca', { id: 'ca', kind: 'codeagent', title: '负责人' }], ['cl', { id: 'cl', kind: 'claude', title: '甲' }], ['m', { id: 'm', kind: 'codeagent-resume', title: '成员' }]]);
  const notices = [], invoked = [];
  const ipc = { on() {}, invoke: async (ch, a) => { invoked.push(a.sessionId); return a.sessionId === 'cl' ? { ok: true } : { ok: false, error: '这个会话本身是负责人，不能再当成员' }; } };
  const actions = s2.createS2TeamActions({ document: null, ipcRenderer: ipc, getSessions: () => sessions, notify: (m, l) => notices.push([l, m]),
    confirm: async () => true, getSelected: () => ['cl', 'm'], clearSelection() {}, teamUi: () => ({ memberInfo: id => (id === 'm' ? { memberId: 'm1' } : null) }) });
  assert.equal(actions.canDrop('cl', 'ca'), true);
  assert.equal(actions.canDrop('ca', 'cl'), false, 'Claude 会话不能当负责人');
  assert.equal(actions.canDrop('cl', 'm'), false, '已是成员的不能当负责人');
  assert.equal(actions.canDrop('ca', 'ca'), false);
  await actions.drop('cl', 'ca');
  assert.deepEqual(invoked, ['cl', 'm'], '多选里包含被拖的那个时，一起挂');
  assert.equal(notices[0][0], 'error'); assert.match(notices[0][1], /挂上 1 个，1 个没挂上/);
});

test('新建负责人统筹所选：启动中心取消后不再误挂之后新开的会话（S2 审查 P2-5）', async () => {
  const winListeners = {}, ipcListeners = {}, invoked = [];
  const doc = { defaultView: { addEventListener: (n, fn) => { winListeners[n] = fn; }, setTimeout } };
  const ipc = { on: (n, fn) => { ipcListeners[n] = fn; }, invoke: async (ch, a) => { invoked.push([a.leadSid, a.sessionId]); return { ok: true }; } };
  const sessions = new Map([['x', { id: 'x', kind: 'claude', title: 'x' }]]);
  const actions = s2.createS2TeamActions({ document: doc, ipcRenderer: ipc, getSessions: () => sessions, openLauncher() {}, notify() {} });
  actions.startLeadForSelection(['x']);
  winListeners['launch-center:closed']();
  assert.equal(actions.pending(), null);
  ipcListeners['session-created'](null, { createRequestId: 'r2', session: { id: 'later', kind: 'codeagent' } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(invoked, []);
  // 正常路径：建成事件先到，挂上
  actions.startLeadForSelection(['x']);
  ipcListeners['session-created'](null, { createRequestId: 'r3', session: { id: 'lead', kind: 'codeagent' } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(invoked, [['lead', 'x']]);
});

// 悬停浮层（S2 审查 P0-1 / P0-2）：贴在行下方不盖住行；「⋯」先量位置再收起；Ctrl+点浮层 = 多选；浮层出现后这一行不弹全局悬停卡。
function fakeDom() {
  const mk = (tag = 'div') => {
    const node = { tagName: tag.toUpperCase(), children: [], parentNode: null, dataset: {}, style: {}, _attrs: {}, _ls: {}, hidden: false, isConnected: true, _html: '',
      classList: { _s: new Set(), add(n) { this._s.add(n); }, remove(n) { this._s.delete(n); }, contains(n) { return this._s.has(n); }, toggle(n, on) { if (on ?? !this._s.has(n)) this._s.add(n); else this._s.delete(n); } },
      setAttribute(n, v) { this._attrs[n] = String(v); }, removeAttribute(n) { delete this._attrs[n]; }, hasAttribute(n) { return n in this._attrs; },
      addEventListener(n, fn) { (this._ls[n] ||= []).push(fn); }, appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      contains(o) { for (let x = o; x; x = x.parentNode) if (x === this) return true; return false; },
      closest(sel) { for (let x = this; x; x = x.parentNode) if (x._match?.(sel)) return x; return null; },
      querySelectorAll(sel) { const out = []; const walk = n => { for (const c of n.children) { if (c._match?.(sel)) out.push(c); walk(c); } }; walk(this); return out; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      getBoundingClientRect() { return this._rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
      set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; }, offsetHeight: 60,
      fire(n, extra = {}) { const e = { type: n, target: extra.target || this, relatedTarget: null, ctrlKey: false, metaKey: false, button: 0, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra }; for (const fn of this._ls[n] || []) fn(e); return e; } };
    return node;
  };
  const body = mk('body'); const tipHidden = [];
  const timers = [];
  const doc = { body, createElement: mk, getElementById: () => null, __hubTooltip: { anchor: null, hide: () => tipHidden.push(1) },
    defaultView: { setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {}, addEventListener() {}, innerWidth: 1440, innerHeight: 900 }, addEventListener() {} };
  const listEl = mk(); listEl._rect = { left: 0, top: 0, right: 300, bottom: 800, width: 300, height: 800 };
  const row = mk(); row.dataset.sessionId = 'a'; row._match = sel => sel === '.session-item' || sel === '.session-item[data-session-id]';
  row._rect = { left: 10, top: 100, right: 290, bottom: 128, width: 280, height: 28 }; row.matches = () => false; row.clicked = 0; row.click = () => { row.clicked += 1; };
  const title = mk('span'); title._match = sel => sel === '.sl-title'; title.scrollWidth = 400; title.clientWidth = 200; row.appendChild(title);
  listEl.appendChild(row);
  const flush = () => { while (timers.length) timers.shift()(); };
  return { doc, listEl, row, title, flush, tipHidden };
}
test('悬停浮层：贴在行下方、不盖住行；「⋯」菜单落在按钮处；Ctrl+点浮层 = 多选；这一行不再弹全局悬停卡', () => {
  const { doc, listEl, row, title, flush, tipHidden } = fakeDom();
  const menus = [], multis = [];
  const ui = s2.installSidebarS2({ document: doc, listEl, getInfo: () => ({ state: 'decide', title: '很长的标题全文', line: '进展' }),
    openMenu: (id, x, y) => menus.push([id, x, y]), onMultiChange: ids => multis.push(ids) });
  doc.__hubTooltip.anchor = title;
  listEl.fire('mouseover', { target: title }); flush();
  const peek = doc.body.children.find(c => c.id === 'sidebar-s2-peek');
  assert.ok(peek && !peek.hidden, '浮层出现');
  assert.equal(peek.style.top, '128px', '浮层顶边 = 行底边，不盖住这一行');
  assert.equal(peek.dataset.side, 'bottom');
  assert.match(peek.innerHTML, /s2-peek-title[^>]*>很长的标题全文/, '标题被截断时给全文');
  assert.ok(row.hasAttribute('data-no-hub-tip'), '浮层出现后这一行不弹全局悬停卡');
  assert.equal(tipHidden.length, 1, '已经弹出的悬停卡收掉');
  // 「⋯」：按钮位置在收起浮层之前量
  const btn = { _rect: { left: 250, bottom: 170 }, getBoundingClientRect() { return this._rect; }, closest: sel => (sel === '[data-s2-act="menu"]' ? btn : null) };
  peek.fire('click', { target: btn });
  assert.deepEqual(menus, [['a', 250, 174]]);
  assert.equal(peek.hidden, true);
  assert.equal(row.hasAttribute('data-no-hub-tip'), false, '浮层收起后恢复悬停卡');
  // Ctrl+点浮层正文 = 在这一行上多选，不打开会话
  listEl.fire('mouseover', { target: row }); flush();
  peek.fire('click', { target: { closest: () => null }, ctrlKey: true });
  assert.deepEqual(multis, [['a']]); assert.equal(row.clicked, 0);
  // 普通点击 = 打开这一行
  listEl.fire('mouseover', { target: row }); flush();
  peek.fire('click', { target: { closest: () => null } });
  assert.equal(row.clicked, 1);
  ui.hidePeek();
});

test('鼠标不动时，团队状态晚到刷新浮层；重复通知不重建按钮', () => {
  const { doc, listEl, row, flush } = fakeDom();
  let info = { state: 'wait', tree: { state: '等待', detail: '等下级' } };
  const ui = s2.installSidebarS2({ document: doc, listEl, getInfo: () => info });
  listEl.fire('mouseover', {target: row}); flush();
  const peek = doc.body.children.find(c => c.id === 'sidebar-s2-peek');
  assert.match(peek.innerHTML, /等下级/);
  info = { state: 'decide', tree: { state: '决策', detail: '等你响应' } };
  ui.afterRender();
  assert.match(peek.innerHTML, /等你响应/);
  assert.doesNotMatch(peek.innerHTML, /等下级/);
  assert.match(peek.innerHTML, /去处理/);
  let writes = 0;
  Object.defineProperty(peek,'innerHTML',{get:()=>peek._html,set:v=>{peek._html=v; writes++;}});
  info = { ...info };
  ui.afterRender();
  assert.equal(writes,0);
  ui.hidePeek();
  ui.afterRender();
  assert.equal(peek.hidden,true);
});

test('悬停浮层（复审 r2）：移到目录头 / 留白就收起、扫过不幽灵弹出；只认看得见的行；重绘后仍压住悬停卡', () => {
  const { doc, listEl, row, flush } = fakeDom();
  // 「助理」页签里的同 id 隐藏副本排在前面（0×0）
  const ghost = doc.createElement('div'); ghost.dataset.sessionId = 'a'; ghost._match = row._match; ghost.getClientRects = () => [];
  ghost._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  listEl.children.unshift(ghost); ghost.parentNode = listEl;
  row.getClientRects = () => [1];
  const header = doc.createElement('div'); listEl.appendChild(header);
  const ui = s2.installSidebarS2({ document: doc, listEl, getInfo: () => ({ state: 'idle', line: 'x' }) });
  const peekOf = () => doc.body.children.find(c => c.id === 'sidebar-s2-peek');
  // P1-1 幽灵弹出：扫过行、没等到 0.3 秒就停到目录头 → 计时取消，不弹
  listEl.fire('mouseover', { target: row });
  listEl.fire('mouseover', { target: header }); flush();
  assert.ok(!peekOf() || peekOf().hidden, '扫过不弹');
  // P1-1 卡死：浮层开着时移到目录头 → 收起
  listEl.fire('mouseover', { target: row }); flush();
  assert.equal(peekOf().hidden, false);
  listEl.fire('mouseover', { target: header }); flush();
  assert.equal(peekOf().hidden, true); assert.equal(peekOf().dataset.lastHide, 'over-non-row');
  // 重绘时浏览器对容器补发的 mouseover：指针仍在这一行上（:hover）就不收
  listEl.fire('mouseover', { target: row }); flush();
  row.matches = sel => sel === ':hover';
  listEl.fire('mouseover', { target: listEl }); flush();
  assert.equal(peekOf().hidden, false, '指针还在行上，不误收');
  row.matches = () => false; ui.hidePeek();
  // 从浮层移到列表别处（非这一行）也收起；移回这一行不收
  listEl.fire('mouseover', { target: row }); flush();
  peekOf().fire('mouseleave', { relatedTarget: row });
  assert.equal(peekOf().hidden, false, '回到这一行不收');
  peekOf().fire('mouseleave', { relatedTarget: header });
  assert.equal(peekOf().hidden, true);
  // 重画恢复 scrollTop 触发的 scroll（位置没变）不收；真的滚动了才收
  listEl.fire('mouseover', { target: row }); flush();
  listEl.fire('scroll');
  assert.equal(peekOf().hidden, false, '位置没变的 scroll 不收');
  listEl.scrollTop = 40; listEl.fire('scroll');
  assert.equal(peekOf().hidden, true, '真的滚动了才收');
  listEl.scrollTop = 0;
  // P1-2：重绘后找的是看得见的那一行，不被隐藏副本骗成「行移位」；对账洗掉 data-no-hub-tip 后补回
  listEl.fire('mouseover', { target: row }); flush();
  row.removeAttribute('data-no-hub-tip');
  ui.afterRender();
  assert.equal(peekOf().hidden, false, '隐藏副本不导致误收');
  assert.ok(row.hasAttribute('data-no-hub-tip'), '重绘后重新压住悬停卡');
  ui.hidePeek();
});

// 三级负责人树：成员本身是负责人时继续往下挂（现状 P2）；折叠的负责人行尾报 +N 与最要紧状态。
function el() {
  const e = { children: [], _attrs: {}, style: { setProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(n, v) { this._attrs[n] = String(v); }, addEventListener() {}, appendChild(c) { this.children.push(c); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    set innerHTML(v) { this._html = v; this.children = []; }, get innerHTML() { return this._html || ''; },
    set scrollTop(v) { this._st = v; }, get scrollTop() { return this._st || 0; } };
  return e;
}
function findRow(root, id) {
  if (root.dataset?.sessionId === id) return root;
  for (const c of root.children || []) { const f = findRow(c, id); if (f) return f; }
  return null;
}
function depthOf(root, id, d = 0) {
  if (root.dataset?.sessionId === id) return d;
  for (const c of root.children || []) { const r = depthOf(c, id, d + (String(c.className || '').includes('sidebar-group-children') ? 1 : 0)); if (r >= 0) return r; }
  return -1;
}
function setupTree(t, { s2On = true, collapsed = [], prepare } = {}) {
  const prev = global.window; const window = {}; const listeners = {};
  const storage = new Map([['hubSidebarCollapsedTeams', JSON.stringify(collapsed)]]);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/team-ui.js'), 'utf8'), {
    window, document: { addEventListener() {} }, console,
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    require: () => ({ ipcRenderer: { on: (n, fn) => { listeners[n] = fn; }, invoke: async () => ({ ok: false }) } }),
  });
  global.window = window; t.after(() => { global.window = prev; });
  const now = Date.now();
  const mk = (id, extra = {}) => [id, { id, kind: 'codeagent', title: id, status: 'idle', lastMessageTime: now, ...extra }];
  const sessions = new Map([mk('top'), mk('mid'), mk('leaf', { status: 'error', runtimeTruth: { state: 'failed', confidence: 'authoritative', source: 'hook', observedAt: now } }), mk('mid2'), mk('leaf2', { unreadCount: 3, attentionState: 'reply-ready' })]);
  const team = (lead, members) => listeners['team:changed'](null, { leadSid: lead, team: { leadSid: lead, members: members.map((sid, i) => ({ sid, memberId: 'm' + (i + 1), status: 'active' })), plans: [] } });
  team('top', ['mid', 'mid2']); team('mid', ['leaf']); team('mid2', ['leaf2']);
  const listEl = el(), radarBarEl = el();
  prepare?.(sessions, window.__teamUi);
  const r = createSessionListRenderer({ radarBarEl, sidebarS2: s2On, document: { createElement: () => el(), getElementById: () => null, head: el(), documentElement: el() },
    localStorage: { getItem: () => '[]', setItem() {} }, sessionListEl: listEl, getSessions: () => sessions, getMeetings: () => ({}),
    getActiveSessionId: () => null, getActiveMeetingId: () => null, isAiKind: k => k === 'codeagent', modelShort: () => '', modelClass: () => '',
    escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    formatTime: () => '00:00', pctClass: () => 'ok', selectSession() {}, selectMeeting() {}, openContextMenu() {} });
  r.renderSessionList();
  return { listEl, radarBarEl, window, sessions, renderer: r };
}
for (const id of ['solo', 'leaf']) {
  function rateRow(t, auto) {
    const { listEl, radarBarEl, sessions } = setupTree(t, { prepare(map, ui) {
      map.delete('leaf2');
      map.delete('leaf');
      const at = Date.now() - 25 * 60000;
      const message = 'API Error 429 Too Many Requests';
      map.set(id, { id, kind: 'codeagent', title: id, status: 'error', lastError: message, lastMessageTime: at,
        lastCompletedAt: at, unreadCount: 1, attentionState: 'reply-ready', resumeCandidate: { source: 'rate', auto },
        runtimeTruth: { state: 'failed', confidence: 'authoritative', source: 'hook', observedAt: at, completedAt: at, evidence: message } });
      // 模拟后台树刷新前残留的「卡住」。
      ui.treeNode = sid => sid === 'leaf' ? { sid, state5: 'stuck' } : null;
    } });
    const footer = require('../renderer/footer-session-counts').footerSessionCounts({ sessions });
    return { row: findRow(listEl, id), radar: radarBarEl.innerHTML, footer };
  }
  test(id + ' 限流倒计时只显示沙漏，不红、不算等你或未读', t => {
    const { row, radar, footer } = rateRow(t, true);
    assert.match(row.innerHTML, /data-slot="quota"[^>]*>.*<span>等限流<\/span>/);
    assert.equal(row.dataset.s2State, 'quota');
    assert.notEqual(row.dataset.state5, 'stuck');
    assert.doesNotMatch(row.className, /runtime-error|need-wait|need-unread/);
    assert.doesNotMatch(radar, /data-radar-filter="(?:error|wait|unread)"/);
    assert.equal(footer.waiting, 0);
    assert.equal(footer.unread, 0);
  });
  test(id + ' 限流停手后恢复原故障提示', t => {
    const { row, radar } = rateRow(t, false);
    assert.match(row.className, /runtime-error/);
    assert.equal(row.dataset.s2State, 'stuck');
    assert.match(row.innerHTML, /data-slot="err"/);
    assert.doesNotMatch(row.innerHTML, /等限流/);
    assert.match(radar, /data-radar-filter="error"/);
  });
}
test('S2（Opus B）：三级负责人树全部可见，状态在行尾时间槽', t => {
  const { listEl } = setupTree(t);
  for (const id of ['top', 'mid', 'leaf', 'mid2', 'leaf2']) assert.ok(findRow(listEl, id), id + ' 应可见');
  assert.equal(depthOf(listEl, 'leaf'), 2);
  const leaf = findRow(listEl, 'leaf');
  assert.match(leaf.className, /s2-row/); assert.equal(leaf.dataset.s2State, 'stuck');
  assert.match(leaf.innerHTML, /class="sl-time s2-slot" data-slot="(stuck|err)"/, '行尾写卡住 / 出错');
  assert.doesNotMatch(leaf.innerHTML, /class="s2-st"/, '行首不再画状态图形');
  const top = findRow(listEl, 'top');
  assert.match(top.className, /s2-lead/);
  assert.match(findRow(listEl, 'leaf2').innerHTML, /data-slot="unread"[^>]*><i class="s2-ud"/, '新回复：蓝点 + 蓝色时间，不再写红色条数');
});
test('S2（Opus B）：折叠的负责人行尾报子树最要紧的一件；原版不往下挂第三级', t => {
  const folded = setupTree(t, { collapsed: ['mid'] });
  assert.equal(findRow(folded.listEl, 'leaf'), null);
  assert.match(findRow(folded.listEl, 'mid').innerHTML, /data-slot="(stuck|err)"/);
});
test('S2：只有第三级成员改了标题和状态，再渲染也会刷新（渲染缓存覆盖 3 级，S2 审查 P1-4）', t => {
  const { listEl, sessions, renderer, window } = setupTree(t);
  sessions.set('leaf', { ...sessions.get('leaf'), title: '改过的名字' });
  window.__progressBadgeFor = id => (id === 'leaf2' ? { cls: 'decide', line: '等拍板', html: '', tip: '' } : null);
  renderer.renderSessionList();
  assert.match(findRow(listEl, 'leaf').innerHTML, /改过的名字/);
  assert.equal(findRow(listEl, 'leaf2').dataset.s2State, 'decide');
});
test('原版（不传 sidebarS2）：行结构不变', t => {
  const { listEl } = setupTree(t, { s2On: false });
  const mid = findRow(listEl, 'mid');
  assert.ok(mid); assert.doesNotMatch(mid.className, /s2-row/);
  assert.doesNotMatch(mid.innerHTML, /s2-st/);
});

test('悬停浮层：等你原因与「在等」同一句时只写一次（复核 #3）', () => {
  const { detailLineHtml } = require('../renderer/sidebar-s2');
  const html = detailLineHtml({ state: 'decide', title: 'x', line: '是否今晚发版', prefix: '在等：', ask: '是否今晚发版' });
  assert.equal(html.split('是否今晚发版').length - 1, 1);
  const two = detailLineHtml({ state: 'decide', title: 'x', line: '进展一句话', ask: '是否今晚发版' });
  assert.ok(two.includes('是否今晚发版') && two.includes('进展一句话'));
});

test('侧栏对账：行模板未变时跳过重复解析，外部篡改行 DOM 后自动修复', () => {
  const { reconcileSidebarDom } = require('../renderer/sidebar-dom-reconciler');
  const mkNode = (key, tag = 'DIV') => {
    const attrs = new Map();
    const node = {
      tagName: tag, dataset: key ? { sidebarRenderKey: key } : {}, children: [], _html: '', writes: 0,
      get childNodes() { return this.children; },
      get firstElementChild() { return this.children[0] || null; },
      get nextElementSibling() { const list = this.parentNode?.children || []; return list[list.indexOf(this) + 1] || null; },
      get attributes() { return [...attrs.entries()].map(([name, value]) => ({ name, value })); },
      hasAttribute: n => attrs.has(n), getAttribute: n => attrs.get(n) ?? null,
      setAttribute: (n, v) => attrs.set(n, String(v)), removeAttribute: n => attrs.delete(n),
      insertBefore(child, before) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        const idx = before ? this.children.indexOf(before) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child); else this.children.push(child);
      },
      remove() { const list = this.parentNode?.children; if (!list) return; const i = list.indexOf(this); if (i >= 0) list.splice(i, 1); this.parentNode = null; },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this.writes += 1; this._html = String(v); },
    };
    return node;
  };
  const parent = mkNode(''), tpl = '<span class="sl-title">会话 A</span>';
  const renderOnce = () => {
    const fresh = mkNode(''), row = mkNode('row:a');
    fresh.children.push(row);
    reconcileSidebarDom(parent, fresh, new Map([[row, tpl]]));
  };
  renderOnce();
  const live = parent.children[0];
  assert.equal(live.writes, 1);
  renderOnce();
  assert.equal(live.writes, 1, '同模板不重复写入 innerHTML');
  live._html = '<span class="tampered">被改坏</span>';
  renderOnce();
  assert.equal(live.writes, 2, '外部篡改后自动重写修复');
  assert.equal(live.innerHTML, tpl);
});

test('未改动列表跳过整表 innerHTML 序列化，同步或外部篡改时自动回退校验', () => {
  let htmlReads = 0, observerCb = null, pendingRecords = [];
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() {}
    takeRecords() { return pendingRecords.splice(0); }
  }
  const listEl = {
    nodeType: 1, children: [], _attrs: {}, style: { setProperty() {} }, dataset: {}, _html: '',
    setAttribute(n, v) { this._attrs[n] = String(v); },
    classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {},
    appendChild(c) { this.children.push(c); this._html += c.innerHTML || ''; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    get innerHTML() { htmlReads += 1; return this._html; },
    set innerHTML(v) { this._html = String(v); this.children = []; },
    set scrollTop(v) { this._st = v; }, get scrollTop() { return this._st || 0; },
  };
  const sessions = new Map([['s1', { id: 's1', kind: 'codeagent', title: '示例', status: 'idle', lastMessageTime: Date.now() }]]);
  const r = createSessionListRenderer({
    sidebarS2: true, sessionListEl: listEl,
    document: { defaultView: { MutationObserver: FakeMutationObserver }, createElement: () => el(), getElementById: () => null, head: el(), documentElement: el() },
    localStorage: { getItem: () => '[]', setItem() {} },
    getSessions: () => sessions, getMeetings: () => ({}), getActiveSessionId: () => null, getActiveMeetingId: () => null,
    isAiKind: () => true, modelShort: () => '', modelClass: () => '', escapeHtml: s => String(s ?? ''),
    formatTime: () => '00:00', pctClass: () => 'ok', selectSession() {}, selectMeeting() {}, openContextMenu() {},
  });
  r.renderSessionList();
  const initialReads = htmlReads;
  r.renderSessionList();
  assert.equal(htmlReads, initialReads, '未改动且无记录时不读取 sessionListEl.innerHTML');
  pendingRecords = [{ type: 'childList' }];
  listEl._html = '<div class="corrupted"></div>';
  r.renderSessionList();
  assert.ok(htmlReads > initialReads, '同轮同步篡改经 takeRecords 回退完整校验');
  assert.ok(listEl._html.includes('示例'), '同步篡改后自动重绘修复');
  const readsBeforeAsync = htmlReads;
  observerCb();
  listEl._html = '<div class="corrupted-async"></div>';
  r.renderSessionList();
  assert.ok(htmlReads > readsBeforeAsync, '外部变更回调触发后回退完整校验');
  assert.ok(listEl._html.includes('示例'), '外部变更后自动重绘修复');
});
