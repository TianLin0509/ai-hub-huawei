'use strict';
// 多级负责人树 · 侧栏（2026-12-10）：真实侧栏渲染函数 + 真实 team-ui.js（vm 里跑），
// team:tree 返回按接口约定（20261210-接口约定-hubtree.md）的测试数据；只替换 IPC，不替换被测的渲染与汇总。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createSessionListRenderer, getSidebarSearchEntries } = require('../renderer/session-list-renderer');
const { createTreeOps } = require('../renderer/sidebar-tree-ops');
const treeState = require('../core/team-tree-state');

function makeEl() {
  const el = {
    children: [], _attrs: {}, style: { setProperty() {} }, dataset: {},
    setAttribute(name, value) { this._attrs[name] = String(value); },
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild(child) { this.children.push(child); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    set innerHTML(v) { this._html = v; this.children = []; }, get innerHTML() { return this._html || ''; },
    querySelector(sel) {
      if (sel === '.sidebar-folder-toggle' && (this._html || '').includes('sidebar-folder-toggle')) {
        return { insertAdjacentHTML: (_pos, h) => { this._html = (this._html || '') + h; } };
      }
      return null;
    },
    set scrollTop(v) { this._scrollTop = v; }, get scrollTop() { return this._scrollTop || 0; },
  };
  return el;
}
function row(root, id) {
  if (root.dataset?.sessionId === id) return root;
  for (const child of root.children || []) { const found = row(child, id); if (found) return found; }
  return null;
}
function groupOf(root, id) {
  if (root.dataset?.sidebarGroup === id) return root;
  for (const child of root.children || []) { const found = groupOf(child, id); if (found) return found; }
  return null;
}
const tick = () => new Promise(r => setImmediate(r));

function setup(t, { teams = [], tree = [], extra = {} } = {}) {
  const previousWindow = global.window;
  const window = {}, listeners = {}, calls = [], timers = [];
  const state = { tree, teams };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/team-ui.js'), 'utf8'), {
    window, document: { addEventListener() {} }, console, Promise,
    // 去抖定时器由测试手动触发，看得清每次重取。
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: id => { if (id) timers[id - 1] = null; },
    localStorage: { getItem: () => null, setItem() {} },
    require: () => ({ ipcRenderer: { on: (name, fn) => { listeners[name] = fn; }, invoke: async (ch, arg) => {
      calls.push(ch);
      if (ch === 'team:list') return { ok: true, result: state.teams };
      if (ch === 'team:tree') return { ok: true, result: state.tree };
      return { ok: false };
    } } }),
  });
  global.window = window;
  t.after(() => { global.window = previousWindow; });
  const sessions = new Map(), meetings = {};
  const sessionListEl = makeEl();
  const document = { createElement: () => makeEl(), getElementById: () => null, head: makeEl(), documentElement: makeEl() };
  const r = createSessionListRenderer({
    document, localStorage: { getItem: () => '[]', setItem() {} }, sessionListEl,
    getSessions: () => sessions, getMeetings: () => meetings,
    getActiveSessionId: () => null, getActiveMeetingId: () => null,
    isAiKind: k => ['codeagent'].includes(k), modelShort: m => m && m.displayName || '', modelClass: () => 'codeagent',
    escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    formatTime: () => '00:00', pctClass: () => 'ok', sessionBurnRate: () => null,
    selectSession() {}, selectMeeting() {}, openContextMenu() {},
    ...extra,
  });
  const flushTimers = async () => { await tick(); const fns = timers.splice(0).filter(Boolean); for (const fn of fns) fn(); await tick(); await tick(); };
  return { ...r, sessionListEl, document, sessions, meetings, teamUi: window.__teamUi, listeners, calls, state, flushTimers };
}

const now = Date.now();
const S = (id, title, extra = {}) => ({ id, kind: 'codeagent', title, status: 'idle', lastMessageTime: now, ...extra });
const running = { status: 'running', runStartedAt: now - 60000 };
// 顶层 A → 中层 B（A 的 m1）→ 成员 C（B 的 m1）；D 是 A 的 m2；P 不在树上。
function threeLevel(t, { cState = 'decision', bState = 'work', extra = {} } = {}) {
  const teams = [
    { leadSid: 'lead-A', members: [{ sid: 'mid-B', memberId: 'm1', status: 'active' }, { sid: 'mem-D', memberId: 'm2', status: 'active' }], plans: [] },
    { leadSid: 'mid-B', members: [{ sid: 'leaf-C', memberId: 'm1', status: 'active' }], plans: [] },
  ];
  const tree = [
    { sid: 'lead-A', parentSid: null, depth: 1, isLead: true, memberId: null, title: '顶层', state5: 'wait', rollup: null, oneLine: '等成员交卷', detail: 'idle' },
    { sid: 'mid-B', parentSid: 'lead-A', depth: 2, isLead: true, memberId: 'm1', title: '中层', state5: bState, rollup: null, oneLine: '在拆分子任务', detail: 'run' },
    { sid: 'leaf-C', parentSid: 'mid-B', depth: 3, isLead: false, memberId: 'm1', title: '成员', state5: cState, rollup: null, oneLine: '问选哪个方案', detail: 'wait' },
    { sid: 'mem-D', parentSid: 'lead-A', depth: 2, isLead: false, memberId: 'm2', title: '成员 D', state5: 'done', rollup: null, oneLine: '已交卷', detail: 'idle' },
  ];
  const h = setup(t, { teams, tree, extra });
  h.sessions.set('lead-A', S('lead-A', '顶层负责人'));
  h.sessions.set('mid-B', S('mid-B', '中层负责人', running));
  h.sessions.set('leaf-C', S('leaf-C', '第三层成员'));
  h.sessions.set('mem-D', S('mem-D', '第二层成员'));
  h.sessions.set('plain-P', S('plain-P', '不在树里'));
  return h;
}

test('三层嵌套：中层下面再嵌成员，层号、分组与折叠都对', async t => {
  const h = threeLevel(t);
  await h.flushTimers();
  h.renderSessionList();
  const mid = row(h.sessionListEl, 'mid-B'), leaf = row(h.sessionListEl, 'leaf-C');
  assert.ok(mid && leaf, '中层与第 3 层都显示');
  assert.equal(row(h.sessionListEl, 'lead-A').dataset.treeLevel, '1');
  assert.equal(mid.dataset.treeLevel, '2'); assert.equal(leaf.dataset.treeLevel, '3');
  assert.equal(row(h.sessionListEl, 'mem-D').dataset.treeLevel, '2');
  const midGroup = groupOf(h.sessionListEl, 'mid-B');
  assert.match(midGroup.className, /team-group tree-mid/, '中层是可折叠的二级分组');
  assert.ok(row(midGroup, 'leaf-C'), '第 3 层在中层分组里面');
  assert.match(mid.className, /\bchild\b/, '中层行仍按成员子行样式');
  // 中层行：折叠键 + 在上级队里的编号 + 负责人
  const tag = h.teamUi.rowTagHtml('mid-B', h.sessions, h.meetings);
  assert.match(tag, /data-team-toggle="mid-B"[^]*>m1</); assert.doesNotMatch(tag, /负责人</, '中层不再写「负责人」，宽度留给标题');
  h.teamUi.setCollapsed('mid-B', true);
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'leaf-C'), null, '折叠中层只藏它的成员');
  assert.ok(row(h.sessionListEl, 'mem-D'));
  // 搜索：第 3 层仍在目录里，定位时沿途展开
  assert.ok(getSidebarSearchEntries(h.document).some(e => e.id === 'leaf-C'));
  h.teamUi.setCollapsed('lead-A', true);
  h.revealSearchItem('leaf-C', 'leaf-C');
  assert.equal(h.teamUi.isCollapsed('lead-A'), false); assert.equal(h.teamUi.isCollapsed('mid-B'), false);
  h.renderSessionList();
  assert.ok(row(h.sessionListEl, 'leaf-C'), '搜索定位到第 3 层时整条链展开');
  assert.deepEqual([...h.teamUi.ancestorsOf('leaf-C')], ['lead-A', 'mid-B']);
  assert.equal(h.teamUi.depthOf('leaf-C'), 3); assert.equal(h.teamUi.heightOf('lead-A'), 3);
});

test('五态点只画树里的会话；折叠时显示子树最要紧的一态和「卡住 N · 决策 N」；悬停有细分原因', async t => {
  const h = threeLevel(t);
  await h.flushTimers();
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'leaf-C').dataset.state5, 'decision', '后端判的决策以它为准');
  assert.equal(row(h.sessionListEl, 'mid-B').dataset.state5, 'work', '展开时中层显示自己的状态');
  assert.equal(row(h.sessionListEl, 'mem-D').dataset.state5, 'done');
  assert.equal(row(h.sessionListEl, 'lead-A').dataset.state5, 'wait', '空闲但下级在干活 = 等待');
  assert.doesNotMatch(row(h.sessionListEl, 'plain-P').innerHTML, /data-state5/, '不在树里的会话不画五态');
  assert.equal(row(h.sessionListEl, 'plain-P').dataset.state5, undefined);
  const leafHtml = row(h.sessionListEl, 'leaf-C').innerHTML;
  assert.match(leafHtml, /title="[^"]*决策 · 等你响应 · 问选哪个方案/, '悬停：五态 · 细分 · 一句话');
  assert.doesNotMatch(row(h.sessionListEl, 'lead-A').innerHTML, /tree-rollup/, '展开时不挂角标');
  h.teamUi.setCollapsed('mid-B', true);
  h.renderSessionList();
  const mid = row(h.sessionListEl, 'mid-B');
  assert.equal(mid.dataset.state5, 'decision', '折叠的中层显示子树最要紧的一态');
  assert.match(mid.innerHTML, /tree-rollup[^]*决策 1/);
  assert.match(mid.innerHTML, /title="CodeAgent · 决策（子树） · 运行中 · 在拆分子任务"/);
  h.teamUi.setCollapsed('lead-A', true);
  h.state.tree.find(n => n.sid === 'mem-D').state5 = 'stuck';
  h.listeners['team:changed'](null, { leadSid: 'lead-A', team: h.state.teams[0] });
  await h.flushTimers();
  h.renderSessionList();
  const top = row(h.sessionListEl, 'lead-A');
  assert.equal(top.dataset.state5, 'stuck', '卡住 > 决策');
  assert.match(top.innerHTML, /卡住 1<\/span><span class="tree-chip decision"[^>]*>决策 1/);
  assert.doesNotMatch(top.innerHTML, /工作 \d|完结 \d/, '角标只报卡住和决策');
});

test('数据：没有组队时不发 team:tree；team:changed 合并去抖只重取一次；本地状态真变了才重取', async t => {
  const h = setup(t);
  h.sessions.set('solo', S('solo', '独立会话'));
  await h.flushTimers();
  for (let i = 0; i < 5; i++) h.renderSessionList();
  await h.flushTimers();
  assert.deepEqual(h.calls, ['team:list'], '零怠速：没有树时不发任何 team:tree');
  // 建队：两次 team:changed 合成一次重取
  h.sessions.set('L', S('L', '负责人')); h.sessions.set('M', S('M', '成员'));
  const team = { leadSid: 'L', members: [{ sid: 'M', memberId: 'm1', status: 'active' }], plans: [] };
  h.state.tree = [{ sid: 'L', parentSid: null, depth: 1, isLead: true, state5: 'wait', detail: 'idle' }, { sid: 'M', parentSid: 'L', depth: 2, memberId: 'm1', state5: 'done', detail: 'idle' }];
  h.listeners['team:changed'](null, { leadSid: 'L', team });
  h.listeners['team:changed'](null, { leadSid: 'L', team });
  await h.flushTimers();
  assert.equal(h.calls.filter(c => c === 'team:tree').length, 1);
  h.renderSessionList(); h.renderSessionList();
  await h.flushTimers();
  assert.equal(h.calls.filter(c => c === 'team:tree').length, 1, '重绘本身不发 IPC');
  // 成员开始跑：本地状态变了 → 重取一次；之后不变就不再取
  Object.assign(h.sessions.get('M'), running);
  h.state.tree = h.state.tree.map(x => x.sid === 'M' ? { ...x, state5: 'work' } : x);
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'M').dataset.state5, 'done', '颜色只认后端 state5，重取前不自作主张');
  await h.flushTimers();
  assert.equal(h.calls.filter(c => c === 'team:tree').length, 2, '本地状态变化触发一次重取');
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'M').dataset.state5, 'work', '重取后与后端一致');
  h.renderSessionList(); h.renderSessionList();
  await h.flushTimers();
  assert.equal(h.calls.filter(c => c === 'team:tree').length, 2);
  // 解散：没有树时清空，且不再发 IPC
  h.listeners['team:changed'](null, { leadSid: 'L', team: null });
  await h.flushTimers();
  assert.equal(h.calls.filter(c => c === 'team:tree').length, 2);
  assert.equal(h.teamUi.hasTree(), false);
});

test('后端判的卡住优先于本地「在跑」；移到顶层 / 移走的旧记录不再挂在原上级', async t => {
  const h = threeLevel(t, { bState: 'stuck' });
  await h.flushTimers();
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'mid-B').dataset.state5, 'stuck', '在跑却长时间没输出：后端判卡住');
  h.state.teams[0].members.push({ sid: 'plain-P', memberId: 'm3', status: 'dismissed', dismissReason: 'detached' });
  h.listeners['team:changed'](null, { leadSid: 'lead-A', team: h.state.teams[0] });
  await h.flushTimers();
  assert.ok(!h.teamUi.membersOf('lead-A', h.sessions, h.meetings).includes('plain-P'));
  assert.equal(h.teamUi.memberInfo('plain-P'), null);
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'plain-P').dataset.treeLevel, '1', '移到顶层的会话回到顶层');
});

test('五态口径：侧栏与后端用同一份 core/team-tree-state', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../renderer/session-list-renderer.js'), 'utf8'), /require\('\.\.\/core\/team-tree-state'\)/, '侧栏不再带副本');
  for (const impl of [treeState]) {
    assert.equal(impl.state5('error'), 'stuck');
    assert.equal(impl.state5('wait'), 'decision');
    assert.equal(impl.state5('run'), 'work');
    assert.equal(impl.state5('idle', { childBusy: true }), 'wait');
    assert.equal(impl.state5('idle'), 'done');
    const r = impl.rollup(['done', 'decision', 'work', 'stuck', 'decision']);
    assert.deepEqual([r.stuck, r.decision, r.working, r.done, r.top], [1, 2, 1, 1, 'stuck']);
  }
});

test('右键操作：挂接成功带撤销、被拒写原因、移到顶层、新建负责人失败给人话', async () => {
  const notes = [], calls = [];
  const parents = new Map([['x', null], ['y', 'L0']]);
  const replies = {};
  const ops = createTreeOps({
    invoke: async (ch, arg) => { calls.push([ch, arg]); const f = replies[ch]; return typeof f === 'function' ? f(arg) : f; },
    teamUi: { parentOf: id => parents.get(id) || null, isLead: id => ['L1', 'L2', 'L3'].includes(id), descendantsOf: id => id === 'x' ? ['L3'] : [],
      depthOf: id => id === 'L2' ? 3 : 1, heightOf: () => 1, isCollapsed: () => false, setCollapsed() {} },
    titleOf: id => '会话' + id, notify: n => notes.push(n),
  });
  assert.deepEqual(ops.attachCandidates(['x'], ['x', 'L1', 'L2', 'L3', 'z']), ['L1'], '不挂自己的子树、不超过 3 级');
  replies['team:attach-sessions'] = { ok: true, result: { ok: true, attached: ['x'], rejected: [{ sid: 'y', reason: '会成环' }], warnings: [] } };
  let r = await ops.attach('L1', ['x', 'y']);
  assert.equal(r.ok, true);
  assert.match(notes.at(-1).title, /已把 1 个会话挂到「会话L1」下/);
  assert.match(notes.at(-1).text, /「会话y」会成环/);
  assert.equal(typeof notes.at(-1).undo, 'function');
  replies['team:detach-session'] = { ok: true, result: { ok: true, sid: 'x', from: 'L1' } };
  await notes.at(-1).undo();
  assert.deepEqual(calls.at(-1), ['team:detach-session', { sid: 'x' }], '撤销：原来在顶层的移回顶层');
  replies['team:attach-sessions'] = { ok: true, result: { ok: true, attached: [], rejected: [{ sid: 'x', reason: '超过 3 级' }] } };
  r = await ops.attach('L1', ['x']);
  assert.deepEqual(r, { ok: false, error: '「会话x」超过 3 级', raw: '' }, '全被拒：错误交给小面板就地显示');
  replies['team:attach-sessions'] = () => { throw new Error('No handler registered'); };
  r = await ops.attach('L1', ['x']);
  // 复审 P2-2：英文原文不直接给用户看，放进 raw 供悬停。
  assert.equal(r.ok, false); assert.equal(r.error, '组队服务没有回应：稍后再试；一直这样就重启 Hub 后再试'); assert.equal(r.raw, 'No handler registered');
  // 移到顶层：先出「正在…」，再出结果
  r = await ops.detach(['y']);
  assert.equal(r.ok, true);
  assert.ok(notes.some(n => /正在把 1 个会话移到顶层/.test(n.title)));
  assert.match(notes.at(-1).title, /已把 1 个会话移到顶层/);
  replies['team:create-parent'] = { ok: false, error: '号池里没有可用账号：先在账号管理里添加' };
  r = await ops.createParent({ title: '总负责', goal: '对齐', ids: ['x'] });
  assert.deepEqual(r, { ok: false, error: '号池里没有可用账号：先在账号管理里添加', raw: '' });
  replies['team:create-parent'] = { ok: true, result: { ok: true, sessionId: 'NEW', attached: ['x'], rejected: [], warnings: [] } };
  r = await ops.createParent({ title: '总负责', goal: '对齐', ids: ['x'] });
  assert.equal(r.sessionId, 'NEW');
  assert.deepEqual(calls.at(-1), ['team:create-parent', { title: '总负责', goal: '对齐', sids: ['x'] }], '形状照接口约定，不传 kind（后端默认 CodeAgent）');
  // 多选
  ops.toggle('a'); ops.range('c', ['a', 'b', 'c', 'd']);
  assert.deepEqual([...ops.picked], ['a', 'b', 'c']);
  assert.deepEqual(ops.selectionFor('b'), ['a', 'b', 'c']);
  assert.deepEqual(ops.selectionFor('z'), ['z'], '右键不在多选里的行只操作它自己');
});

function countRows(root, id) { return (root.dataset?.sessionId === id ? 1 : 0) + (root.children || []).reduce((n, c) => n + countRows(c, id), 0); }
function findNode(root, pred) { if (pred(root)) return root; for (const c of root.children || []) { const f = findNode(c, pred); if (f) return f; } return null; }

test('复审 P1-1：新建负责人预检全被拒（外层 ok、结果 ok:false、没有会话号）报失败、不弹成功', async () => {
  const notes = [];
  const ops = createTreeOps({
    invoke: async () => ({ ok: true, result: { ok: false, attached: [], rejected: [{ sid: 'x', reason: '它下面已有 2 层，挂上去会超过 3 级' }], note: '所选会话都没通过预检，没有新建负责人' } }),
    teamUi: { parentOf: () => null }, titleOf: id => '会话' + id, notify: n => notes.push(n),
  });
  const r = await ops.createParent({ title: '总负责', goal: '对齐', ids: ['x'] });
  assert.equal(r.ok, false);
  assert.match(r.error, /所选会话都没通过预检[^]*「会话x」它下面已有 2 层/);
  assert.equal(notes.length, 0, '不弹「已新建负责人」');
  // 挂接同理：外层 ok、结果 ok:false 且一个没挂上
  const ops2 = createTreeOps({ invoke: async () => ({ ok: true, result: { ok: false, attached: [], rejected: [], note: '目标不是负责人' } }),
    teamUi: { parentOf: () => null }, titleOf: id => id, notify: n => notes.push(n) });
  assert.deepEqual(await ops2.attach('L', ['x']), { ok: false, error: '目标不是负责人', raw: '' });
  assert.equal(notes.length, 0);
});

test('复审 P2-2：撤销先出「正在撤销…」，部分被拒只报没回去的那个', async () => {
  const notes = [];
  const ops = createTreeOps({
    invoke: async (ch, a) => ch === 'team:attach-sessions' ? { ok: true, result: { ok: true, attached: ['a'], rejected: [{ sid: 'b', reason: '原上级已关闭' }] } } : { ok: true, result: { ok: true } },
    teamUi: { parentOf: () => null }, titleOf: id => '会话' + id, notify: n => notes.push(n),
  });
  await ops.undoPlan(['a', 'b'], new Map([['a', 'P'], ['b', 'P']]))();
  assert.match(notes[0].title, /正在撤销/);
  assert.equal(notes.at(-1).level, 'error');
  assert.match(notes.at(-1).text, /^「会话b」 没移回原处$/);
});

test('复审 P1-2：多选高亮随渲染进行的 class（原地复用节点只同步属性也不丢）', async t => {
  const h = threeLevel(t);
  await h.flushTimers();
  global.window.__sidebarTree = { isPicked: id => id === 'mem-D' };
  h.renderSessionList();
  assert.match(row(h.sessionListEl, 'mem-D').className, /\btree-picked\b/);
  assert.doesNotMatch(row(h.sessionListEl, 'leaf-C').className, /tree-picked/);
});

test('复审 P1-3：助理页签平铺时中层不再展开，第 3 层只出现一次', async t => {
  const h = threeLevel(t, { extra: { layoutV3: true, getArchiveHost: () => makeEl(), backgroundInAssistant: () => true } });
  await h.flushTimers();
  h.renderSessionList();
  const bg = findNode(h.sessionListEl, n => /sidebar-bg-section/.test(n.className || ''));
  assert.ok(bg, '助理页签分区存在');
  assert.equal(countRows(bg, 'leaf-C'), 1, '助理页里第 3 层只有一行');
  assert.equal(findNode(bg, n => n.dataset?.sidebarGroup === 'mid-B'), null, '助理页里中层不包成分组');
  assert.ok(row(findNode(h.sessionListEl, n => n.dataset?.sidebarGroup === 'mid-B'), 'leaf-C'), '会话页的树照常三层');
});

test('复审 P1-5：已交付离队的第 3 层成员，搜索定位仍沿链展开到它', async t => {
  const h = threeLevel(t);
  h.state.teams[1].members[0] = { sid: 'leaf-C', memberId: 'm1', status: 'dismissed', dismissReason: 'delivered' };
  h.listeners['team:changed'](null, { leadSid: 'mid-B', team: h.state.teams[1] });
  await h.flushTimers();
  assert.deepEqual([...h.teamUi.ancestorsOf('leaf-C')], ['lead-A', 'mid-B'], '离队休眠的成员仍认原上级');
  h.teamUi.setCollapsed('lead-A', true); h.teamUi.setCollapsed('mid-B', true);
  h.renderSessionList();
  assert.equal(row(h.sessionListEl, 'leaf-C'), null);
  h.revealSearchItem('leaf-C', 'leaf-C');
  assert.equal(h.teamUi.isCollapsed('lead-A'), false); assert.equal(h.teamUi.isCollapsed('mid-B'), false);
  h.renderSessionList();
  assert.ok(row(h.sessionListEl, 'leaf-C'));
});

test('复审 P2-1：成员全被移走后原负责人行不再挂「负责人」', async t => {
  const h = threeLevel(t);
  h.state.teams[1].members[0] = { sid: 'leaf-C', memberId: 'm1', status: 'dismissed', dismissReason: 'detached' };
  h.listeners['team:changed'](null, { leadSid: 'mid-B', team: h.state.teams[1] });
  h.state.teams[0].members = h.state.teams[0].members.map(m => ({ ...m, status: 'dismissed', dismissReason: 'moved' }));
  h.listeners['team:changed'](null, { leadSid: 'lead-A', team: h.state.teams[0] });
  assert.doesNotMatch(h.teamUi.rowTagHtml('lead-A', h.sessions, h.meetings), /负责人/);
  assert.doesNotMatch(h.teamUi.rowTagHtml('mid-B', h.sessions, h.meetings), /负责人|team-collapse-toggle/);
});

test('S2 会话栏：三级缩进、树上会话的图形用后端五态、折叠时行尾取子树最要紧并带「卡住 · 决策」角标', async t => {
  const h = threeLevel(t, { extra: { sidebarS2: true } });
  await h.flushTimers();
  h.renderSessionList();
  const mid = row(h.sessionListEl, 'mid-B'), leaf = row(h.sessionListEl, 'leaf-C');
  assert.ok(mid && leaf, 'S2 下中层与第 3 层都显示');
  assert.equal(mid.dataset.treeLevel, '2'); assert.equal(leaf.dataset.treeLevel, '3');
  assert.match(leaf.className, /s2-row/);
  assert.equal(leaf.dataset.s2State, 'decide', '后端「决策」→ S2 决策图形');
  assert.equal(leaf.dataset.state5, 'decision');
  assert.equal(row(h.sessionListEl, 'mem-D').dataset.s2State, 'done');
  assert.equal(row(h.sessionListEl, 'plain-P').dataset.state5, undefined, '树外会话不带五态');
  h.teamUi.setCollapsed('mid-B', true);
  h.renderSessionList();
  const folded = row(h.sessionListEl, 'mid-B');
  assert.equal(folded.dataset.s2State, 'decide', '折叠后图形取子树最要紧');
  assert.match(folded.innerHTML, /tree-rollup[^]*决策 1[^]*data-slot="decide"/, '收起后带「决策」角标，行尾写待定');
});

test('成员明确等用户确认时显示决策图形，负责人等下级保持普通等待', async t => {
  const h = threeLevel(t, { extra: { sidebarS2: true } });
  Object.assign(h.sessions.get('leaf-C'), {
    agentRuntime: 'pty', cliRuntime: { state: 'waiting', connection: 'connected' },
    pendingQuestion: { text: '两种口径以哪个为准？' },
  });
  await h.flushTimers();
  h.renderSessionList();
  const leaf = row(h.sessionListEl, 'leaf-C');
  assert.equal(leaf.dataset.state5, 'decision');
  assert.match(leaf.innerHTML, /data-slot="wait"[^]*等你/);
  assert.equal(leaf.dataset.s2State, 'decide');
  const lead = row(h.sessionListEl, 'lead-A');
  assert.equal(lead.dataset.state5, 'wait');
  assert.equal(lead.dataset.s2State, 'wait');
});

test('S2 悬停浮层：树上的会话带一行「五态 · 细分 · 一句话」，一句话不翻译', () => {
  const s2 = require('../renderer/sidebar-s2');
  const html = s2.detailLineHtml({ state: 'decide', title: 'x', tree: { state: '决策', detail: '等你响应', note: '', line: '问选哪个方案' } });
  assert.match(html, /class="s2-tree"><span>决策<\/span><span class="s2-dot">·<\/span><span>等你响应<\/span><span class="s2-dot">·<\/span><span data-i18n-skip>问选哪个方案<\/span>/);
  assert.doesNotMatch(s2.detailLineHtml({ state: 'idle', title: 'x' }), /s2-tree/);
});

test('S2 标签：中层负责人行带上级队编号，顶层负责人不带', async t => {
  const h = threeLevel(t);
  await h.flushTimers();
  assert.match(h.teamUi.rowTagParts('mid-B', h.sessions, h.meetings).tags, />m1</);
  assert.equal(h.teamUi.rowTagParts('lead-A', h.sessions, h.meetings).tags, '');
});

test('S2 目录头汇总同步结构化会话等你/出错状态（P1-1 回归）', async t => {
  let note = { tone: 'wait', label: '待确认', message: '请确认提交' };
  const folder = { id: 'f-ch', name: '项目目录' };
  const sidebarFolders = {
    error: () => null,
    folders: () => [{ id: null, name: '未分类' }, folder],
    isCollapsed: id => id === 'f-ch',
    folderOf: item => (item.id === 'ch-1' ? 'f-ch' : null),
    signature: () => `f-ch:collapsed:${note.tone}`,
  };
  const h = setup(t, { extra: { sidebarS2: true, layoutV3: true, sidebarFolders, channelSidebar: s => (s.id === 'ch-1' ? note : null) } });
  h.sessions.set('ch-1', S('ch-1', '结构化会话'));
  await h.flushTimers();
  h.renderSessionList();
  const folderNode = () => findNode(h.sessionListEl, n => n.dataset?.sidebarFolder === 'f-ch');
  const headerHtml = () => findNode(folderNode(), n => n.className === 'sidebar-folder-header')?.innerHTML || '';
  assert.match(headerHtml(), /class="s2-fnote" data-k="wait">1 个等你<\/span>/, '收起目录内结构化会话待确认时，目录头显示 1 个等你');

  note = { tone: 'error', label: '通道异常', message: '写权保存失败' };
  h.renderSessionList();
  assert.match(headerHtml(), /class="s2-fnote" data-k="err">1 个出错<\/span>/, '收起目录内结构化会话出错时，目录头显示 1 个出错');
});

test('S2 目录头与折叠负责人子树汇总同步团队成员本地等你状态（P1-1 回归）', async t => {
  const folder = { id: 'f-team', name: '团队目录' };
  const sidebarFolders = {
    error: () => null,
    folders: () => [{ id: null, name: '未分类' }, folder],
    isCollapsed: id => id === 'f-team',
    folderOf: item => (item.id === 'lead-A' ? 'f-team' : null),
    signature: () => 'f-team:collapsed',
  };
  const h = threeLevel(t, { cState: 'wait', bState: 'wait', extra: { sidebarS2: true, layoutV3: true, sidebarFolders } });
  Object.assign(h.sessions.get('leaf-C'), {
    agentRuntime: 'pty', cliRuntime: { state: 'waiting', connection: 'connected' },
    pendingQuestion: { text: '方案选 A 还是 B？' },
  });
  await h.flushTimers();
  h.renderSessionList();
  const header = findNode(findNode(h.sessionListEl, n => n.dataset?.sidebarFolder === 'f-team'), n => n.className === 'sidebar-folder-header');
  assert.match(header?.innerHTML || '', /class="s2-fnote" data-k="wait">1 个等你<\/span>/, '成员 RUNTIME_WAITING 且 t5.own 为 wait 时，目录头显示 1 个等你');

  // 折叠负责人子树：当负责人自身空闲且尚未收到 treeNode、成员已有 treeNode(state5='wait') + RUNTIME_WAITING 时，agg.worst 须为 decide 并驱动行尾待定槽位
  const h2 = threeLevel(t, { cState: 'wait', bState: 'wait', extra: { sidebarS2: true } });
  h2.sessions.set('mid-B', S('mid-B', '中层负责人'));
  Object.assign(h2.sessions.get('leaf-C'), {
    agentRuntime: 'pty', cliRuntime: { state: 'waiting', connection: 'connected' },
    pendingQuestion: { text: '方案选 A 还是 B？' },
  });
  await h2.flushTimers();
  const origTreeNode = h2.teamUi.treeNode;
  h2.teamUi.treeNode = id => (id === 'mid-B' ? null : origTreeNode.call(h2.teamUi, id));
  h2.teamUi.setCollapsed('mid-B', true);
  h2.renderSessionList();
  const foldedMid = row(h2.sessionListEl, 'mid-B');
  assert.match(foldedMid?.innerHTML || '', /data-slot="decide"/, '折叠负责人子树 agg.worst 应为 decide');
});
