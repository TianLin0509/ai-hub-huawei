'use strict';
// 会话侧栏 A 版（layoutV3，renderer/session-list-renderer.js + renderer/sidebar-v3.js，2026-11-28）：
// 等你处理块的分组与空态、置顶排最前、目录不重复列等你的会话、归档画到侧栏底部；助理页的数据整理与切换。
// 假 DOM 与目录控制器沿用 tests/unit-sidebar-folders-ui.test.js 的写法。
const test = require('node:test'), assert = require('node:assert/strict');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');
const { readTab, TAB_KEY } = require('../renderer/sidebar-v3');
function el(tagName = 'div') {
  const listeners = new Map();
  const node = { tagName: tagName.toUpperCase(), children: [], dataset: {}, style: { setProperty() {} }, className: '', attributes: [],
    classList: { add() {}, remove() {}, toggle() {} }, setAttribute(key, value) { this[key] = String(value); },
    scrollIntoView() { this.scrolled = true; }, querySelectorAll(selector) { const all = []; const visit = node => { for (const child of node.children) { if (child.className.split(' ').includes(selector.slice(1))) all.push(child); visit(child); } }; visit(this); return all; },
    addEventListener(key, fn) { listeners.set(key, fn); }, emit: (key, event) => listeners.get(key)?.(event),
    appendChild(child) { node.children.push(child); return child; },
    get innerHTML() { return this.html || ''; }, set innerHTML(value) { this.html = value; this.children = []; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 30 }),
  }; node.classList = { add(name) { if (!node.className.split(' ').includes(name)) node.className += ' ' + name; }, remove(name) { node.className = node.className.split(' ').filter(c => c !== name).join(' '); }, toggle() {} }; return node;
}
function find(node, predicate) { if (predicate(node)) return node; for (const child of node.children) { const hit = find(child, predicate); if (hit) return hit; } return null; }
function html(node) { return [node.innerHTML, node.textContent || '', ...node.children.map(html)].join('\n'); }
function row(root, id) { return find(root, node => (node.dataset.sessionId || node.dataset.meetingId) === id); }
function setup({ state, sessions, meetings = {}, storage = new Map(), fail = false, extraOptions = {} }) {
  const { createSidebarFoldersController } = require('../renderer/sidebar-folders');
  const listeners = new Map(), root = el(), document = { createElement: el, getElementById: () => null, addEventListener() {}, head: el() };
  let renderer;
  const ipcRenderer = { on: (name, fn) => listeners.set(name, fn), invoke: async (channel, args) => {
    if (fail) return { ok: false, error: '目录数据损坏，原文件保留' };
    if (channel.endsWith(':assign')) {
      if (args.folderId === null) delete state.assignments[args.key]; else state.assignments[args.key] = args.folderId;
    }
    return { ok: true, state: JSON.parse(JSON.stringify(state)) };
  } };
  const folders = createSidebarFoldersController({ document, ipcRenderer, storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }, onChange: () => renderer?.renderSessionList() });
  renderer = createSessionListRenderer({ document, localStorage: { getItem: key => storage.get(key) || '[]', setItem: (key, value) => storage.set(key, value) },
    sessionListEl: root, sidebarFolders: folders, getSessions: () => sessions, getMeetings: () => meetings, getActiveSessionId: () => null, getActiveMeetingId: () => null,
    isAiKind: () => true, modelShort: () => '', modelClass: () => 'codeagent', escapeHtml: s => String(s ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    formatTime: () => '刚刚', pctClass: () => '', sessionBurnRate: () => null, selectSession() {}, selectMeeting() {}, openContextMenu() {}, ...extraOptions,
  });
  return { ...renderer, root, folders, document, listeners, storage };
}

const NOW = Date.now(), MIN = 60000;
const base = (id, extra = {}) => ({ id, kind: 'codeagent', title: id, status: 'idle', createdAt: NOW - 3600000, lastMessageTime: NOW - 5 * MIN, ...extra });
const waiting = (id, ago, extra = {}) => base(id, { status: 'running', lastMessageTime: NOW - ago * MIN, runtimeTruth: { state: 'waiting', confidence: 'authoritative', source: 'hook', observedAt: NOW - ago * MIN }, ...extra });
const running = (id, extra = {}) => base(id, { status: 'running', lastMessageTime: NOW - MIN, runtimeTruth: { state: 'running', confidence: 'authoritative', source: 'hook', startedAt: NOW - 30 * MIN, observedAt: NOW - MIN }, ...extra });
const state = () => ({ version: 1, folders: [{ id: 'f-sr', name: 'chan-sim' }, { id: 'f-l2', name: 'l2-sched' }], assignments: { 'session:w1': 'f-sr', 'session:r1': 'f-sr', 'session:p1': 'f-sr', 'session:d1': 'f-l2' } });
function v3(sessions, extra = {}) {
  const host = el(), summaries = [];
  const h = setup({ state: state(), sessions, extraOptions: { layoutV3: true, getArchiveHost: () => host, onSidebarSummary: s => summaries.push(s), ...extra } });
  return { ...h, host, summaries };
}
const keys = root => root.children.map(n => n.dataset.sidebarRenderKey || n.className);
const rowsIn = node => { const out = []; (function walk(n) { if (n.dataset.sessionId) out.push(n.dataset.sessionId); n.children.forEach(walk); })(node); return out; };

test('等你处理块：只放等你拍板的会话，排在最上；这些会话不在目录里重复出现；右上角给运行中个数', async () => {
  const sessions = new Map([['w1', waiting('w1', 3)], ['w2', waiting('w2', 12)], ['r1', running('r1')], ['r2', running('r2')], ['d1', base('d1', { unreadCount: 1 })]]);
  const h = v3(sessions); await h.folders.refresh();
  assert.equal(keys(h.root)[0], 'need');
  const need = find(h.root, n => n.dataset.sidebarRenderKey === 'need');
  assert.deepEqual(rowsIn(need).sort(), ['w1', 'w2']);
  assert.match(html(need), /等你处理 2/);
  assert.match(html(need), /运行中 2/);
  assert.equal(rowsIn(h.root).filter(id => id === 'w1').length, 1, '等你的会话只出现一次');
  assert.deepEqual(h.summaries.at(-1), { sessions: 5, waiting: 2, running: 2 });
});

test('等你处理块空态：缩成一行「没有等你处理的事 · 运行中 N ›」，不留空白卡片', async () => {
  const h = v3(new Map([['r1', running('r1')], ['d1', base('d1')]])); await h.folders.refresh();
  const need = find(h.root, n => n.dataset.sidebarRenderKey === 'need');
  assert.match(need.className, /is-empty/);
  assert.match(html(need), /没有等你处理的事/);
  assert.match(html(need), /运行中 1/);
  assert.deepEqual(rowsIn(need), []);
});

test('等你超过 4 个：块里列 4 个，其余给「还有 N 个」', async () => {
  const sessions = new Map(['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => [id, waiting(id, i + 1)]));
  const h = v3(sessions); await h.folders.refresh();
  const need = find(h.root, n => n.dataset.sidebarRenderKey === 'need');
  assert.equal(rowsIn(need).length, 4);
  assert.match(html(need), /还有 2 个/);
});

test('置顶会话排在目录上方并带图钉；没有时间页签，较早的会话进底部归档', async () => {
  const sessions = new Map([['p1', base('p1', { pinned: true, lastMessageTime: NOW - 40 * 3600000 })], ['r1', running('r1')], ['d1', base('d1')],
    ['old', base('old', { createdAt: NOW - 7 * 86400000, lastMessageTime: NOW - 6 * 86400000 })]]);
  const h = v3(sessions); await h.folders.refresh();
  const k = keys(h.root);
  assert.equal(k[0], 'need'); assert.equal(k[1], 'session:p1', k.join(' | '));
  assert.match(row(h.root, 'p1').className, /is-pinned/);
  assert.match(row(h.root, 'p1').html, /sl-pin/);
  assert.ok(k.indexOf('folder-tools') > 1, '目录标题在置顶之后');
  assert.equal(row(h.root, 'old'), null, '6 天前的会话不在列表里');
  assert.match(html(h.host), /全部目录归档/);
  assert.match(html(h.host), /archive-count">1</);
  assert.equal(find(h.root, n => n.dataset.sidebarRenderKey === 'archive'), null, '归档不再画在列表里');
  assert.equal(find(h.root, n => /resident-placeholder/.test(n.className)), null, '会话列表里不再有「公司助理」一行');
});

test('旧的「置顶 / 网页」页签偏好不再生效：A 版一律显示全部（置顶在上），不会只剩置顶或网页', async () => {
  const storage = new Map([['hubSidebarRange', 'pinned']]);
  const sessions = new Map([['p1', base('p1', { pinned: true })], ['d1', base('d1')]]);
  const h = setup({ state: state(), sessions, storage, extraOptions: { layoutV3: true, getArchiveHost: () => el() } }); await h.folders.refresh();
  assert.ok(row(h.root, 'p1')); assert.ok(row(h.root, 'd1'));
});

test('目录标题行：新建目录与详细信息是两个小图标按钮；空的「未分类」不占行；不再写「较早记录请到下方」', async () => {
  const sessions = new Map([['w1', waiting('w1', 3)], ['r1', running('r1')]]);
  const h = v3(sessions); await h.folders.refresh();
  const tools = find(h.root, n => n.dataset.sidebarRenderKey === 'folder-tools');
  assert.match(tools.html, /data-folder-create/); assert.match(tools.html, /data-sidebar-control="details"/);
  assert.doesNotMatch(tools.html, /＋ 新建目录/);
  assert.equal(find(h.root, n => n.dataset.sidebarFolder === 'unclassified'), null); // 未分类没有会话时不占位
  assert.ok(find(h.root, n => n.dataset.sidebarFolder === 'f-sr'));
  assert.doesNotMatch(html(h.root), /较早记录请到下方/);
});

test('未分类不写名字：会话直接列在目录最上面（仍是拖放目标）；目录超过 6 个只列最近 6 个，点「展开更多」再全列', async () => {
  const sessions = new Map([['u1', base('u1')]]);
  const st = state();
  for (let i = 0; i < 8; i++) { sessions.set('s' + i, base('s' + i, { lastMessageTime: NOW - (10 + i) * MIN })); st.assignments['session:s' + i] = 'f-sr'; }
  const h = setup({ state: st, sessions, extraOptions: { layoutV3: true, getArchiveHost: () => el() } }); await h.folders.refresh();
  const un = find(h.root, n => n.dataset.sidebarFolder === 'unclassified');
  assert.ok(un, '未分类仍有一块，可作为拖放目标');
  assert.equal(find(un, n => /sidebar-folder-header/.test(n.className)), null, '未分类不画标题行');
  assert.deepEqual(rowsIn(un), ['u1']);
  const sr = find(h.root, n => n.dataset.sidebarFolder === 'f-sr');
  assert.deepEqual(rowsIn(sr), ['s0', 's1', 's2', 's3', 's4', 's5']);
  const more = find(sr, n => n.className === 'sidebar-folder-more');
  assert.match(more.textContent, /展开更多 · 还有 2 个/);
  more.emit('click', { preventDefault() {}, stopPropagation() {} });
  const after = find(h.root, n => n.dataset.sidebarFolder === 'f-sr');
  assert.equal(rowsIn(after).length, 8);
  assert.equal(find(after, n => n.className === 'sidebar-folder-more').textContent, '收起');
});

test('助理页签：公司助理一行在最前，下面是功能会话（运行中在前），普通会话不进；助理页没开时后台任务照旧在会话页', async () => {
  const sessions = new Map([['b1', running('b1', { purpose: 'company-ai', title: '公司 AI · 周报' })],
    ['p1', base('p1', { purpose: 'company-assistant', title: 'PPT 找页 · SRS', lastCompletedAt: NOW - 9 * MIN })],
    ['c1', base('c1', { purpose: 'community-crew-task', title: '委托·小王·对齐', lastCompletedAt: NOW - 20 * MIN })],
    ['n1', base('n1')]]);
  const summaries = [];
  const on = setup({ state: state(), sessions, extraOptions: { layoutV3: true, getArchiveHost: () => el(), backgroundInAssistant: () => true, onBackgroundSummary: s => summaries.push(s) } });
  await on.folders.refresh();
  const section = find(on.root, n => n.className === 'sidebar-bg-section');
  assert.ok(section);
  assert.match(section.children[0].className, /resident-placeholder/, '还没有助理会话时第一行是「公司助理 · 点击打开」');
  assert.deepEqual(rowsIn(section), ['b1', 'p1', 'c1']);
  assert.match(html(section), /功能会话/);
  assert.doesNotMatch(html(section), /待办|最近提问/);
  assert.equal(summaries.at(-1).running, 1); assert.equal(summaries.at(-1).total, 3); assert.equal(summaries.at(-1).inAssistant, true);
  assert.ok(row(on.root, 'c1') && rowsIn(on.root).filter(id => id === 'c1').length === 2, '团队委托这类功能会话照旧也在会话页');
  const off = setup({ state: state(), sessions, extraOptions: { layoutV3: true, getArchiveHost: () => el() } });
  await off.folders.refresh();
  assert.equal(find(off.root, n => n.className === 'sidebar-bg-section'), null);
  assert.ok(row(off.root, 'b1'), '助理页没开时后台任务仍在会话页');
});

test('助理页签空态：只有公司助理一行，加一句白话说明', async () => {
  const on = setup({ state: state(), sessions: new Map([['n1', base('n1')]]), extraOptions: { layoutV3: true, getArchiveHost: () => el(), backgroundInAssistant: () => true } });
  await on.folders.refresh();
  const section = find(on.root, n => n.className === 'sidebar-bg-section');
  assert.deepEqual(rowsIn(section), []);
  assert.match(html(section), /其他功能走卡片或终端时，会话会出现在这里/);
});

test('助理页签功能会话超过一屏：分页显示，翻页后列下一页', async () => {
  const sessions = new Map(Array.from({ length: 12 }, (_, i) => ['f' + i, base('f' + i, { purpose: 'company-ai', title: '公司 AI · ' + i, lastCompletedAt: NOW - i * MIN, lastMessageTime: NOW - i * MIN })]));
  const on = setup({ state: state(), sessions, extraOptions: { layoutV3: true, getArchiveHost: () => el(), backgroundInAssistant: () => true } });
  await on.folders.refresh();
  const section = () => find(on.root, n => n.className === 'sidebar-bg-section');
  assert.equal(rowsIn(section()).length, 9);
  const pager = find(section(), n => n.className === 'sidebar-feature-pager');
  assert.match(pager.html, /1 \/ 2/);
  pager.emit('click', { target: { closest: () => ({ dataset: { featurePage: '1' }, disabled: false }) }, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(rowsIn(section()), ['f9', 'f10', 'f11']);
});

test('原版侧栏（不开 layoutV3）不受影响：仍有列表内归档、没有等你块', async () => {
  const h = setup({ state: state(), sessions: new Map([['d1', base('d1')]]) }); await h.folders.refresh();
  assert.ok(find(h.root, n => n.dataset.sidebarRenderKey === 'archive'));
  assert.equal(find(h.root, n => n.dataset.sidebarRenderKey === 'need'), null);
});

test('会话 / 助理切换记在本机，默认会话页', () => {
  assert.equal(readTab(null), 'session');
  assert.equal(readTab({ getItem: () => 'assistant' }), 'assistant');
  assert.equal(readTab({ getItem: () => 'weird' }), 'session');
  assert.equal(TAB_KEY, 'hubSidebarTab.v3');
});


test('S2 极简（2026-12-10）：工具行只剩新建目录与「⋯」；「⋯」菜单含排列方式、详细信息、在跑一览、全部已读（按最新一轮）、图例，点「按时间排列」切换并记住', async () => {
  const sessions = new Map([['w1', waiting('w1', 3)], ['r1', running('r1')], ['d1', base('d1', { unreadCount: 2 })]]);
  const h = v3(sessions, { sidebarS2: true, markAllSessionsRead() {} });
  const body = el('body');
  Object.assign(h.document, { body, defaultView: { innerWidth: 1440, innerHeight: 900, setTimeout() {} }, removeEventListener() {},
    createElement: tag => Object.assign(el(tag), { querySelector: () => null, remove() {}, offsetWidth: 210, offsetHeight: 200 }) });
  await h.folders.refresh();
  const tools = find(h.root, n => n.dataset.sidebarRenderKey === 'folder-tools');
  assert.match(tools.html, /data-folder-create/, '新建目录图标留在外面（也是拖放落点）');
  assert.match(tools.html, /data-s2-tool="more"/);
  assert.doesNotMatch(tools.html, /data-sidebar-group-mode|data-s2-tool="legend"|data-s2-tool="read"/, '排列方式、图例、全部已读收进菜单');
  const btn = { getBoundingClientRect: () => ({ right: 300, bottom: 40 }) };
  tools.emit('click', { target: { closest: sel => (sel === '[data-s2-tool="more"]' ? btn : null) }, preventDefault() {}, stopPropagation() {} });
  const menu = body.children.find(n => n.id === 'sidebar-s2-menu');
  assert.ok(menu, '点「⋯」弹出菜单');
  const items = menu.children.filter(n => n.tagName === 'BUTTON');
  const labels = items.map(n => n.textContent);
  // 2026-12-18 方案 A：目录排列下多「按工作目录自动归拢」与「已休眠的会话」三选一；2027-01-02 #3338 增加「多选管理」入口
  assert.deepEqual(labels, ['按目录排列', '按时间排列', '按工作目录自动归拢', '收起成一行', '照常显示', '隐藏', '按模型', '按 Agent', '详细信息', '在跑一览', '全部已读', '置顶管理', '多选管理', '图例']);
  assert.equal(items[0]['aria-checked'], 'true'); assert.match(items[0].className, /checked/);
  items[1].emit('click', { preventDefault() {}, stopPropagation() {} });
  assert.equal(h.storage.get('hubSidebarGroupMode'), 'time', '选「按时间排列」后记在本机');
});

test('图标显示（2026-12-21）：同一个侧栏里点「按 Agent」/「按模型」，已画好的行立即换图标（列表缓存要把模式算进去）', async () => {
  const sessions = new Map([['g1', base('g1', { currentModel: { id: 'GLM-5.2-WX' } })]]);
  // 归档入口已画上（真实界面就是这样），列表才会走「没变化就不重画」的缓存路径
  const archive = el(); Object.defineProperty(archive, 'firstChild', { get: () => archive.children[0] || null });
  const h = v3(sessions, { sidebarS2: true, markAllSessionsRead() {}, getArchiveHost: () => archive });
  const body = el('body');
  Object.assign(h.document, { body, defaultView: { innerWidth: 1440, innerHeight: 900, setTimeout() {} }, removeEventListener() {},
    createElement: tag => Object.assign(el(tag), { querySelector: () => null, remove() {}, offsetWidth: 210, offsetHeight: 200 }) });
  await h.folders.refresh();
  const logo = () => /class="sl-kind ai-logo logo-([\w-]+)"/.exec(html(row(h.root, 'g1')))?.[1];
  const pick = label => {
    const tools = find(h.root, n => n.dataset.sidebarRenderKey === 'folder-tools');
    const btn = { getBoundingClientRect: () => ({ right: 300, bottom: 40 }) };
    tools.emit('click', { target: { closest: sel => (sel === '[data-s2-tool="more"]' ? btn : null) }, preventDefault() {}, stopPropagation() {} });
    const menu = body.children.filter(n => n.id === 'sidebar-s2-menu').pop();
    menu.children.find(n => n.tagName === 'BUTTON' && n.textContent === label).emit('click', { preventDefault() {}, stopPropagation() {} });
  };
  assert.equal(logo(), 'codeagent-glm', '默认按模型：GLM 会话还是原 GLM 图标');
  pick('按 Agent');
  assert.equal(h.storage.get('hubSidebarIconMode'), 'agent');
  assert.equal(logo(), 'codeagent', '点了立即换成 CodeAgent 图标，不用等别的变化');
  pick('按模型');
  assert.equal(h.storage.get('hubSidebarIconMode'), 'model');
  assert.equal(logo(), 'codeagent-glm', '切回也立即生效');
});
