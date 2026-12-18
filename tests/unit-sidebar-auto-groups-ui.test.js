'use strict';
// 侧栏「目录」视图按工作目录自动归组（2026-12-18 方案 A）：界面层。假 DOM 沿用 tests/unit-sidebar-v3.test.js。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');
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
function setup({ state, sessions, meetings = {}, storage = new Map(), active = { id: null }, s2 = true }) {
  const { createSidebarFoldersController } = require('../renderer/sidebar-folders');
  const listeners = new Map(), root = el(), body = el('body');
  const document = { createElement: tag => Object.assign(el(tag), { querySelector: () => null, remove() { body.children = body.children.filter(c => c !== this); } }), getElementById: id => find(body, n => n.id === id), addEventListener() {}, removeEventListener() {}, head: el(), body, defaultView: { setTimeout: fn => fn(), innerWidth: 1440, innerHeight: 900 } };
  let renderer, nextId = 1;
  const ipcRenderer = { on: (name, fn) => listeners.set(name, fn), invoke: async (channel, args) => {
    if (channel.endsWith(':assign')) { if (args.folderId === null) delete state.assignments[args.key]; else state.assignments[args.key] = args.folderId; }
    if (channel.endsWith(':create')) state.folders.push({ id: 'folder-new-' + nextId++, name: args.name });
    return { ok: true, state: JSON.parse(JSON.stringify(state)) };
  } };
  const folders = createSidebarFoldersController({ document, ipcRenderer, storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }, onChange: () => renderer?.renderSessionList() });
  const notices = [], calls = [];
  renderer = createSessionListRenderer({ document, localStorage: { getItem: key => storage.has(key) ? storage.get(key) : null, setItem: (key, value) => storage.set(key, value) },
    sessionListEl: root, sidebarFolders: folders, getSessions: () => sessions, getMeetings: () => meetings, getActiveSessionId: () => active.id, getActiveMeetingId: () => null,
    isAiKind: () => true, modelShort: () => '', modelClass: () => 'codeagent', escapeHtml: s => String(s ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    formatTime: () => '刚刚', pctClass: () => '', sessionBurnRate: () => null, selectSession() {}, selectMeeting() {}, openContextMenu() {},
    layoutV3: true, getArchiveHost: () => el(), softNotice: m => notices.push(m), sidebarS2: s2, ipcRenderer: { invoke: async (channel, args) => { calls.push([channel, args]); return channel === 'suspend-session' ? { ok: true } : null; }, on() {} } });
  return { ...renderer, root, folders, document, storage, state, notices, body, calls, active };
}

const NOW = Date.now(), MIN = 60000;
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-groups-ui-'));
  const before = { ws: process.env.AI_HUB_WORKSPACE_ROOT, legacy: process.env.AI_HUB_LEGACY_WORKSPACE_ROOTS };
  t.after(() => {
    if (before.ws === undefined) delete process.env.AI_HUB_WORKSPACE_ROOT; else process.env.AI_HUB_WORKSPACE_ROOT = before.ws;
    if (before.legacy === undefined) delete process.env.AI_HUB_LEGACY_WORKSPACE_ROOTS; else process.env.AI_HUB_LEGACY_WORKSPACE_ROOTS = before.legacy;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, 'ws');
  for (const dir of ['20261115-项目协作站', '20261201-周报', 'other-task']) fs.mkdirSync(path.join(ws, dir), { recursive: true });
  process.env.AI_HUB_WORKSPACE_ROOT = ws; delete process.env.AI_HUB_LEGACY_WORKSPACE_ROOTS;
  return { ws, task: path.join(ws, '20261115-项目协作站'), weekly: path.join(ws, '20261201-周报'), other: path.join(ws, 'other-task') };
}
const s = (id, cwd, extra = {}) => ({ id, kind: 'codeagent', title: id, status: 'idle', cwd, createdAt: NOW - 3600000, lastMessageTime: NOW - 5 * MIN, ...extra });
const emptyState = () => ({ version: 1, folders: [{ id: 'f-hand', name: '本周汇报' }], assignments: { 'session:hand': 'f-hand' } });
const autoGroup = (root, name) => find(root, n => n.dataset.sidebarFolder === 'auto' && html(n).includes(name));
const click = node => node.emit('click', { preventDefault() {}, stopPropagation() {}, target: { closest: () => node } });

test('按工作目录成组：去日期前缀；直接开在工作根的留在顶部；手建目录里的不动；组末尾「休眠 N」点开展开', async t => {
  const w = workspace(t);
  const sessions = new Map([
    ['root1', s('root1', w.ws)], ['a1', s('a1', w.task)], ['a2', s('a2', w.task, { status: 'dormant' })],
    ['hand', s('hand', w.task)], ['b1', s('b1', w.other, { lastMessageTime: NOW - 30 * MIN })],
  ]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  const top = find(h.root, n => n.dataset.sidebarFolder === 'unclassified');
  assert.ok(row(top, 'root1'), '直接开在工作根：留在顶部');
  assert.equal(row(top, 'a1'), null);
  const group = autoGroup(h.root, '项目协作站');
  assert.ok(group, '组名去掉日期前缀'); assert.ok(html(group).includes('<span class="sidebar-folder-name">项目协作站</span>'));
  assert.ok(row(group, 'a1')); assert.equal(row(group, 'a2'), null, '休眠的收起');
  assert.ok(row(find(h.root, n => n.dataset.sidebarFolder === 'f-hand'), 'hand'), '拖进手建目录的跟手建目录走');
  assert.equal(row(group, 'hand'), null);
  const fold = find(group, n => n.className === 'sidebar-dormant-fold');
  assert.match(fold.innerHTML, /休眠 1/);
  click(fold);
  assert.ok(row(autoGroup(h.root, '项目协作站'), 'a2'), '点「休眠 1」展开');
  assert.match(find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-dormant-fold').innerHTML, /收起休眠的 1 个/);
  // 顺序：未分类（工作根）→ 手建目录 → 自动组（按最近活动）
  const order = h.root.children.filter(n => n.dataset.sidebarFolder).map(n => n.dataset.sidebarFolder === 'auto' ? (html(n).includes('项目协作站') ? 'auto:A' : 'auto:B') : n.dataset.sidebarFolder);
  assert.deepEqual(order, ['unclassified', 'f-hand', 'auto:A', 'auto:B']);
});

test('整组都休眠：合并到底部一行「已休眠的 N 组」，点开才列出', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['z1', s('z1', w.weekly, { status: 'dormant' })], ['z2', s('z2', w.other, { status: 'dormant' })]]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  assert.equal(autoGroup(h.root, '周报'), null);
  const line = find(h.root, n => n.className === 'sidebar-dormant-groups');
  assert.match(line.innerHTML, /已休眠的 2 组/); assert.match(line.innerHTML, /周报/);
  click(line);
  assert.ok(row(h.root, 'z1')); assert.ok(row(h.root, 'z2'));
});

test('菜单设置：关掉自动归拢全部回到顶部；休眠「照常显示 / 隐藏」；设置记在本机', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a2', s('a2', w.task, { status: 'dormant' })]]);
  const off = setup({ state: emptyState(), sessions, storage: new Map([['hubSidebarAutoGroup', 'off']]) }); await off.folders.refresh();
  assert.equal(find(off.root, n => n.dataset.sidebarFolder === 'auto'), null);
  assert.ok(row(find(off.root, n => n.dataset.sidebarFolder === 'unclassified'), 'a1'));
  const show = setup({ state: emptyState(), sessions, storage: new Map([['hubSidebarDormantMode', 'show']]) }); await show.folders.refresh();
  assert.ok(row(show.root, 'a2')); assert.equal(find(show.root, n => n.className === 'sidebar-dormant-fold'), null);
  const hide = setup({ state: emptyState(), sessions, storage: new Map([['hubSidebarDormantMode', 'hide']]) }); await hide.folders.refresh();
  assert.equal(row(hide.root, 'a2'), null); assert.equal(find(hide.root, n => n.className === 'sidebar-dormant-fold'), null);
});

test('右键自动组：只看这组 → 只列这一组，「看全部」回来；转成目录 → 建同名手建目录并放进去', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a3', s('a3', w.task)], ['b1', s('b1', w.other)]]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  const menuOf = () => {
    find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
    return find(h.body, n => n.id === 'sidebar-s2-menu');
  };
  let menu = menuOf();
  const items = menu.children.filter(n => n.tagName === 'BUTTON');
  assert.deepEqual(items.map(n => n.textContent), ['只看这组', '转成目录', '休眠这组']);
  click(items[0]);
  const bar = find(h.root, n => n.className === 'sidebar-auto-focus');
  assert.ok(bar); assert.ok(row(h.root, 'a1')); assert.equal(row(h.root, 'b1'), null, '只看这组时别的组不列');
  bar.emit('click', { preventDefault() {}, stopPropagation() {}, target: { closest: sel => (sel === 'button' ? {} : null) } });
  assert.ok(row(h.root, 'b1'), '看全部后其他组回来');
  assert.equal(h.storage.get('hubSidebarAutoGroupFocus'), '');
  menu = menuOf();
  click(menu.children.filter(n => n.tagName === 'BUTTON')[1]);
  await new Promise(r => setTimeout(r, 20));
  const created = h.state.folders.find(f => f.name === '项目协作站');
  assert.ok(created, '建了同名目录');
  assert.equal(h.state.assignments['session:a1'], created.id); assert.equal(h.state.assignments['session:a3'], created.id);
  await h.folders.refresh();
  assert.equal(autoGroup(h.root, '项目协作站'), null, '转成目录后不再是自动组');
  assert.ok(row(find(h.root, n => n.dataset.sidebarFolder === created.id), 'a1'));
});

test('拖到自动组 = 回未分类（之后按工作目录自动归组）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/sidebar-folder-drag.js'), 'utf8');
  assert.match(src, /\['unclassified', 'auto'\]\.includes\(folder\.dataset\.sidebarFolder\) \? null/);
});

// ---------- 2026-12-18 两家审查后的回归 ----------
const runningTruth = () => ({ status: 'running', runtimeTruth: { state: 'running', confidence: 'authoritative', source: 'hook', startedAt: NOW - 30 * MIN, observedAt: NOW - MIN } });

test('审查 P1-5：没开 S2 的布局没有设置入口，照旧不归组、休眠照常显示', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a2', s('a2', w.task, { status: 'dormant' })]]);
  const h = setup({ state: emptyState(), sessions, s2: false }); await h.folders.refresh();
  assert.equal(find(h.root, n => n.dataset.sidebarFolder === 'auto'), null);
  assert.ok(row(h.root, 'a2'), '休眠的照常显示');
  assert.equal(find(h.root, n => n.className === 'sidebar-dormant-fold'), null);
});

test('审查 P0-2：组头节点被复用（旧监听）时，「转成目录」只搬点的时候仍在这组的会话，用户刚拖走的不动', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a3', s('a3', w.task)]]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  // 记下第一轮的组头（模拟侧栏对账原地复用旧节点和它的监听）
  const oldHeader = find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-folder-header');
  await h.folders.assign('session:a1', 'f-hand'); // 用户把 a1 拖进手建目录
  oldHeader.emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  const menu = find(h.body, n => n.id === 'sidebar-s2-menu');
  click(menu.children.filter(n => n.tagName === 'BUTTON')[1]);
  await new Promise(r => setTimeout(r, 20));
  const created = h.state.folders.find(f => f.name === '项目协作站');
  assert.ok(created);
  assert.equal(h.state.assignments['session:a1'], 'f-hand', 'a1 留在用户拖进的手建目录');
  assert.equal(h.state.assignments['session:a3'], created.id);
});

test('审查 P0-1：当前打开的会话在收起的组里照样列出来；「只看这组」时跳到别组的会话，回到全部', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a3', s('a3', w.task)], ['b1', s('b1', w.other)]]);
  const active = { id: 'a1' };
  const storage = new Map([['hubSidebarCollapsedAutoGroups', JSON.stringify([])]]);
  const h = setup({ state: emptyState(), sessions, active, storage }); await h.folders.refresh();
  const collapsed = setup({ state: emptyState(), sessions, active, storage: new Map([['hubSidebarCollapsedAutoGroups', JSON.stringify([...new Set([findKey(h.root, '项目协作站')])])]]) });
  await collapsed.folders.refresh();
  const g = autoGroup(collapsed.root, '项目协作站');
  assert.ok(row(g, 'a1'), '收起的组里当前会话照样在');
  assert.equal(row(g, 'a3'), null, '收起的组里别的会话不列');
  // 只看 b1 所在的组，当前会话却是 a1：回到全部
  const focused = setup({ state: emptyState(), sessions, active, storage: new Map([['hubSidebarAutoGroupFocus', findKey(h.root, 'other-task')]]) });
  await focused.folders.refresh();
  assert.equal(find(focused.root, n => n.className === 'sidebar-auto-focus'), null);
  assert.ok(row(focused.root, 'a1')); assert.ok(row(focused.root, 'b1'));
  assert.equal(focused.storage.get('hubSidebarAutoGroupFocus'), '');
});

test('审查 P0-3：群聊自己标了休眠、但里面有会话在跑，不收进「休眠 N」', async t => {
  const w = workspace(t);
  const sessions = new Map([['m1', s('m1', w.task, { meetingId: 'g1', ...runningTruth() })], ['m2', s('m2', w.task, { meetingId: 'g1', status: 'dormant' })], ['a1', s('a1', w.task)]]);
  const meetings = { g1: { id: 'g1', title: '群聊', subSessions: ['m1', 'm2'], participants: [0], groupChat: true, status: 'dormant', workspace: w.task, lastMessageTime: NOW - 2 * MIN } };
  const h = setup({ state: emptyState(), sessions, meetings }); await h.folders.refresh();
  const g = autoGroup(h.root, '项目协作站');
  assert.ok(g && row(g, 'g1'), '有会话在跑的群聊照常列出');
  assert.equal(find(g, n => n.className === 'sidebar-dormant-fold'), null);
});

test('审查 P1-2/P1-3：「休眠这组」只休眠菜单里数到的会话（在跑的不动），个数一致', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a2', s('a2', w.task, runningTruth())]]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  const menu = find(h.body, n => n.id === 'sidebar-s2-menu');
  const sleep = menu.children.filter(n => n.tagName === 'BUTTON')[2];
  assert.match(html(sleep), /1 个没在跑/);
  click(sleep);
  await new Promise(r => setTimeout(r, 20));
  const suspended = h.calls.filter(([channel]) => channel === 'suspend-session').map(([, args]) => args.sessionId);
  assert.deepEqual(suspended, ['a1']);
});

function findKey(root, name) { return autoGroup(root, name)?.dataset.autoGroup || ''; }

test('审查 P0-1：搜索定位到收起的组里的休眠会话，组展开、休眠展开、「只看这组」看的是别组就回到全部', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['a2', s('a2', w.task, { status: 'dormant' })], ['b1', s('b1', w.other)]]);
  const probe = setup({ state: emptyState(), sessions }); await probe.folders.refresh();
  const taskKey = findKey(probe.root, '项目协作站'), otherKey = findKey(probe.root, 'other-task');
  const storage = new Map([['hubSidebarCollapsedAutoGroups', JSON.stringify([taskKey])], ['hubSidebarAutoGroupFocus', otherKey]]);
  const h = setup({ state: emptyState(), sessions, storage }); await h.folders.refresh();
  assert.equal(row(h.root, 'a2'), null, '定位前看不到');
  h.revealSearchItem('a2');
  h.renderSessionList();
  const g = autoGroup(h.root, '项目协作站');
  assert.ok(g && row(g, 'a2'), '定位后在组里看得到');
  assert.ok(row(h.root, 'b1'), '回到全部');
  assert.equal(h.storage.get('hubSidebarAutoGroupFocus'), '');
  assert.deepEqual(JSON.parse(h.storage.get('hubSidebarCollapsedAutoGroups')), []);
});

test('审查 agy P0-2②：「休眠这组」里的团队负责人连同空闲成员一起休眠；成员在跑的整棵不动', async t => {
  const w = workspace(t);
  const teams = { lead1: ['mem1'], lead2: ['mem2'] };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const membersOf = id => teams[id] || [];
  globalThis.window = { __teamUi: { membersOf, memberIdSet: () => new Set(Object.values(teams).flat()), isLead: id => !!teams[id], isCollapsed: () => false,
    descendantsOf: id => membersOf(id), leadOf: id => Object.keys(teams).find(k => teams[k].includes(id)) || null, ancestorsOf: () => [], treeNode: () => null, memberInfo: () => null,
    rowTagHtml: () => '', rowTagParts: () => ({ toggle: '', tags: '' }), signature: () => '', noteLocalState() {}, treeChildren: () => [] } };
  t.after(() => { if (!hadWindow) delete globalThis.window; });
  const sessions = new Map([['lead1', s('lead1', w.task)], ['mem1', s('mem1', w.task)],
    ['lead2', s('lead2', w.task)], ['mem2', s('mem2', w.task, runningTruth())]]);
  const h = setup({ state: emptyState(), sessions }); await h.folders.refresh();
  find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  const sleep = find(h.body, n => n.id === 'sidebar-s2-menu').children.filter(n => n.tagName === 'BUTTON')[2];
  assert.match(html(sleep), /1 个没在跑/);
  click(sleep);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(h.calls.filter(([channel]) => channel === 'suspend-session').map(([, args]) => args.sessionId), ['lead1', 'mem1']);
});

test('第 2 轮核对 P1：看着 A 组的会话主动选 B 组「只看这组」，照样只看 B；之后换到 A 组的会话才回到全部', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['b1', s('b1', w.other)]]);
  const active = { id: 'a1' };
  const h = setup({ state: emptyState(), sessions, active }); await h.folders.refresh();
  find(autoGroup(h.root, 'other-task'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  click(find(h.body, n => n.id === 'sidebar-s2-menu').children.filter(n => n.tagName === 'BUTTON')[0]);
  h.renderSessionList();
  assert.ok(find(h.root, n => n.className === 'sidebar-auto-focus'), '聚焦条还在');
  assert.ok(row(h.root, 'b1'));
  assert.equal(row(h.root, 'a1'), null, '没换会话前 A 组不列');
  assert.equal(h.storage.get('hubSidebarAutoGroupFocus'), findKey(h.root, 'other-task'));
  active.id = 'b1'; h.renderSessionList();
  assert.ok(find(h.root, n => n.className === 'sidebar-auto-focus'), '换到本组的会话：仍只看这组');
  active.id = 'a1'; h.renderSessionList();
  assert.equal(find(h.root, n => n.className === 'sidebar-auto-focus'), null, '换到别组的会话：回到全部');
  assert.ok(row(h.root, 'a1'));
});

test('第 2 轮核对 P1：「休眠这组」不碰置顶的团队成员 / 群聊成员（整棵跳过）', async t => {
  const w = workspace(t);
  const teams = { lead1: ['mem1'] };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const membersOf = id => teams[id] || [];
  globalThis.window = { __teamUi: { membersOf, memberIdSet: () => new Set(Object.values(teams).flat()), isLead: id => !!teams[id], isCollapsed: () => false,
    descendantsOf: id => membersOf(id), leadOf: id => Object.keys(teams).find(k => teams[k].includes(id)) || null, ancestorsOf: () => [], treeNode: () => null, memberInfo: () => null,
    rowTagHtml: () => '', rowTagParts: () => ({ toggle: '', tags: '' }), signature: () => '', noteLocalState() {}, treeChildren: () => [] } };
  t.after(() => { if (!hadWindow) delete globalThis.window; });
  const sessions = new Map([['lead1', s('lead1', w.task)], ['mem1', s('mem1', w.task, { pinned: true })], ['a1', s('a1', w.task)],
    ['g1m', s('g1m', w.task, { meetingId: 'g1', pinned: true })]]);
  const meetings = { g1: { id: 'g1', title: '群聊', subSessions: ['g1m'], participants: [0], groupChat: true, status: 'idle', workspace: w.task, lastMessageTime: NOW - 2 * MIN } };
  const h = setup({ state: emptyState(), sessions, meetings }); await h.folders.refresh();
  find(autoGroup(h.root, '项目协作站'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  const sleep = find(h.body, n => n.id === 'sidebar-s2-menu').children.filter(n => n.tagName === 'BUTTON')[2];
  assert.match(html(sleep), /1 个没在跑/);
  click(sleep);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(h.calls.filter(([channel]) => channel === 'suspend-session').map(([, args]) => args.sessionId), ['a1']);
});

test('第 3 轮核对：只看 B 组 → 切到「时间」换到 A 组的会话 → 回「目录」，回到全部（当前会话不被藏）', async t => {
  const w = workspace(t);
  const sessions = new Map([['a1', s('a1', w.task)], ['b1', s('b1', w.other)]]);
  const active = { id: 'b1' };
  const h = setup({ state: emptyState(), sessions, active }); await h.folders.refresh();
  find(autoGroup(h.root, 'other-task'), n => n.className === 'sidebar-folder-header').emit('contextmenu', { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
  click(find(h.body, n => n.id === 'sidebar-s2-menu').children.filter(n => n.tagName === 'BUTTON')[0]);
  assert.ok(find(h.root, n => n.className === 'sidebar-auto-focus'));
  h.document.documentElement = { dataset: { cardStyle: 'clean' } }; // 「时间」视图（没手选过时跟清爽视图走）
  h.renderSessionList();
  assert.equal(find(h.root, n => n.dataset.sidebarFolder === 'auto'), null, '时间视图没有自动组');
  active.id = 'a1'; h.renderSessionList();
  h.document.documentElement = { dataset: {} }; h.renderSessionList();
  assert.equal(find(h.root, n => n.className === 'sidebar-auto-focus'), null);
  assert.ok(row(h.root, 'a1'), '当前会话看得到');
});

test('第 3 轮核对：手建目录「休眠今天」遇到群聊里有置顶成员（即使已休眠），整个群聊跳过', async t => {
  const w = workspace(t);
  const sessions = new Map([['p1', s('p1', w.task, { meetingId: 'g1', pinned: true, status: 'dormant' })], ['p2', s('p2', w.task, { meetingId: 'g1' })]]);
  const meetings = { g1: { id: 'g1', title: '群聊', subSessions: ['p1', 'p2'], participants: [0], groupChat: true, status: 'idle', workspace: w.task, lastMessageTime: NOW - 2 * MIN } };
  const state = { version: 1, folders: [{ id: 'f-hand', name: '本周汇报' }], assignments: { 'meeting:g1': 'f-hand' } };
  const h = setup({ state, sessions, meetings }); await h.folders.refresh();
  const header = find(find(h.root, n => n.dataset.sidebarFolder === 'f-hand'), n => n.className === 'sidebar-folder-header');
  header.emit('click', { preventDefault() {}, stopPropagation() {}, target: { closest: () => ({ dataset: { folderAction: 'archive' } }) } });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(h.calls.filter(([channel]) => channel === 'suspend-session' || channel === 'update-meeting-sync'), []);
});
