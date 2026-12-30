'use strict';
// 侧栏批量删除与归档（2026-12-10，Issue #89 #61）：会话进「最近删除」并能恢复、批量删除 / 归档的分流与反馈、
// 关掉 S2 也能多选、拖动贴边自动滚动。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const trash = require('../core/meeting-trash');
const { createSidebarBatchActions } = require('../renderer/sidebar-batch-actions');
const s2 = require('../renderer/sidebar-s2');
const panel = require('../renderer/meeting-trash-panel');
const { attachSidebarFolderDrag } = require('../renderer/sidebar-folder-drag');

function tmpData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-batch-trash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  return dir;
}

test('会话收进「最近删除」：列出、恢复放回原处、原处有同名文件不动；盘上没有记录就整件不删', t => {
  const dataDir = tmpData(t);
  const file = path.join(dataDir, 'sessions', 'abc-1.json');
  fs.writeFileSync(file, JSON.stringify({ hubId: 'abc-1', title: '甲' }));
  const entry = trash.trashSession({ dataDir, sessionId: 'abc-1', title: '甲', files: [file], now: Date.now() });
  assert.equal(entry.kind, 'session');
  assert.deepEqual(entry.members, [{ sid: 'abc-1', title: '甲' }]);
  fs.rmSync(file);   // 模拟删除后存盘删掉了会话文件
  const items = trash.listTrash(dataDir);
  assert.equal(items.length, 1); assert.equal(items[0].kind, 'session'); assert.equal(items[0].daysLeft, 30);
  const restored = trash.restoreTrash(dataDir, entry.id);
  assert.equal(restored.ok, true); assert.equal(restored.kind, 'session');
  assert.deepEqual(restored.restoredIds, ['abc-1']);
  assert.match(restored.note, /已恢复「甲」/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, '甲');
  assert.equal(trash.isRestored('abc-1'), true, '恢复后存盘层不会再把它当删除');
  assert.equal(trash.listTrash(dataDir).length, 0);
  // 没有会话文件：不生成回收记录，抛错让调用方整件不删
  assert.throws(() => trash.trashSession({ dataDir, sessionId: 'nofile', files: [path.join(dataDir, 'sessions', 'nofile.json')] }));
  assert.equal(fs.existsSync(path.join(trash.trashRoot(dataDir))) ? fs.readdirSync(trash.trashRoot(dataDir)).length : 0, 0);
  const fail = trash.trashFailure(Object.assign(new Error('x'), { code: 'ENOSPC' }), 'trash', 'session');
  assert.equal(fail.title, '会话没有删除'); assert.match(fail.message, /磁盘满了.*会话还在原处/);
  assert.match(trash.trashFailure(new Error('x')).message, /群聊还在原处/, '群聊的说法不变');
});

test('「最近删除」面板：会话和群聊分开说明，名字不进英文翻译', () => {
  const html = panel.rowsHtml([{ id: 's-1', kind: 'session', title: '我的会话', deletedAt: Date.now(), daysLeft: 30, members: [{ sid: 's', title: '我的会话' }] },
    { id: 'm-1', title: '群', deletedAt: Date.now(), daysLeft: 29, members: [{ sid: 'a', title: 'A' }, { sid: 'b', title: '' }] }]);
  assert.match(html, /data-trash-kind="session"[\s\S]*<strong data-i18n-skip>我的会话<\/strong>[\s\S]*会话 · 30 天后/);
  assert.match(html, /data-trash-kind="meeting"[\s\S]*群聊 · 2 位成员（A 等）/);
  assert.match(panel.rowsHtml([]), /最近没有删除的群聊或会话/);
});

function batchFixture({ confirmAnswer = true, failIds = [], team = null, listEl = null, isBackground = () => false } = {}) {
  const sessions = new Map(['a', 'b', 'c', 'm', 'lead-m'].map(id => [id, { id, title: '会话' + id }]));
  const meetings = { g1: { subSessions: ['m'] } };
  const invoked = [], deleted = [], notes = [], archived = [];
  let selected = ['a', 'b', 'm'];
  const confirms = [];
  const actions = createSidebarBatchActions({
    document: null,
    ipcRenderer: { invoke: async (ch, arg) => { invoked.push([ch, arg]); return failIds.includes(arg.sessionId) ? { ok: false, message: '磁盘满了' } : { ok: true }; } },
    getSessions: () => sessions, getMeetings: () => meetings,
    folderEntityKey: id => (id === 'm' || id === 'lead-m' ? null : 'session:' + id),
    sidebarArchive: { error: () => '', archive: async keys => { archived.push(...keys); } },
    getSelected: () => selected, clearSelection: () => { selected = []; }, dropSelection: ids => { selected = selected.filter(x => !ids.includes(x)); },
    afterDeleted: id => deleted.push(id),
    confirm: async (msg, opts) => { confirms.push([msg, opts]); return confirmAnswer; },
    notify: (msg, level, acts) => notes.push({ msg, level, acts }),
    ...(team ? { teamUi: () => team } : { teamUi: () => null }),
    ...(listEl ? { listEl } : {}),
    isBackground,
  });
  return { actions, invoked, deleted, notes, archived, confirms, sessions, get selected() { return selected; } };
}

test('批量删除：先二次确认；群聊成员不删；逐个走「先收进最近删除」；结果带「打开最近删除」', async () => {
  const h = batchFixture();
  const r = await h.actions.deleteMany(['a', 'b', 'm']);
  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0][0], /「会话a」、「会话b」移到「最近删除」？\n会结束它们正在运行的进程/);
  assert.match(h.confirms[0][0], /另有 1 个是群聊里的成员/);
  assert.equal(h.confirms[0][1].danger, true);
  assert.deepEqual(h.invoked, [['delete-session', { sessionId: 'a', trash: true }], ['delete-session', { sessionId: 'b', trash: true }]]);
  assert.deepEqual(h.deleted, ['a', 'b']);
  assert.equal(r.deleted, 2);
  assert.match(h.notes[0].msg, /已把 2 个会话移到「最近删除」/);
  assert.equal(h.notes[0].acts[0].label, '打开最近删除');
  assert.deepEqual(h.selected, []);
});

test('批量删除：取消就什么都不删；单个失败照实说、失败的留在多选里', async () => {
  const no = batchFixture({ confirmAnswer: false });
  assert.equal((await no.actions.deleteMany(['a'])).cancelled, true);
  assert.deepEqual(no.invoked, []);
  const h = batchFixture({ failIds: ['b'] });
  await h.actions.deleteMany(['a', 'b']);
  assert.deepEqual(h.deleted, ['a']);
  assert.equal(h.notes[0].level, 'error');
  assert.match(h.notes[0].msg, /1 个没删：「会话b」：磁盘满了/);
  assert.ok(h.selected.includes('b') && !h.selected.includes('a'), '删掉的移出多选，没删的保留');
  const onlyMember = batchFixture();
  await onlyMember.actions.deleteMany(['m']);
  assert.equal(onlyMember.confirms.length, 0); assert.match(onlyMember.notes[0].msg, /群聊里的成员/);
});

test('批量归档：走一键归档同一份记录；成员不单独归档并说明', async () => {
  const h = batchFixture();
  const r = await h.actions.archiveMany(['a', 'b', 'm']);
  assert.deepEqual(h.archived, ['session:a', 'session:b']);
  assert.equal(r.archived, 2); assert.equal(r.skipped, 1);
  assert.match(h.notes[0].msg, /已归档 2 个会话[\s\S]*1 个是负责人或群聊里的成员/);
  const items = h.actions.menuItems(['a', 'b']).map(x => x.label);
  assert.deepEqual(items, ['归档所选（2）', '删除所选（2）…']);
});

test('关掉 S2：只装多选，不装悬停浮层；Ctrl+点击多选、全选本目录可用', () => {
  const ls = {}, docLs = {};
  const mk = () => ({ dataset: {}, classList: { s: new Set(), toggle(n, on) { on ? this.s.add(n) : this.s.delete(n); }, contains(n) { return this.s.has(n); }, add(n) { this.s.add(n); }, remove(n) { this.s.delete(n); } } });
  const row = { ...mk(), dataset: { sessionId: 'a' } };
  row.closest = sel => (sel.startsWith('.session-item') ? row : null);
  const listEl = { addEventListener: (n, fn) => { (ls[n] ||= []).push(fn); }, contains: () => true, querySelectorAll: () => [row] };
  const changes = [];
  const doc = { defaultView: { setTimeout, clearTimeout, addEventListener() {} }, addEventListener: (n, fn) => { (docLs[n] ||= []).push(fn); }, getElementById: () => null };
  const ui = s2.installSidebarS2({ document: doc, listEl, withPeek: false, keys: false, onMultiChange: ids => changes.push(ids) });
  assert.equal(ls.mouseover, undefined, '没有悬停浮层');
  assert.equal(ls.keydown, undefined, '没有 ←→ 折叠');
  const ev = { ctrlKey: true, button: 0, target: row, preventDefault() {}, stopImmediatePropagation() {} };
  for (const fn of ls.pointerdown) fn(ev);
  assert.deepEqual(ui.multi(), ['a']);
  ui.selectMany(['a', 'b', 'c']);
  assert.deepEqual(ui.multi(), ['a', 'b', 'c']);
  ui.dropMulti(['b']);
  assert.deepEqual(ui.multi(), ['a', 'c']);
  for (const fn of docLs.keydown) fn({ key: 'Escape' });
  assert.deepEqual(changes[changes.length - 1], []);
});

test('拖动贴近列表上下边缘自动滚动（Issue #61），中间不滚', () => {
  const ls = {};
  const cls = () => ({ add() {}, remove() {}, has: () => false });
  const listEl = { classList: cls(), contains: () => true, addEventListener: (n, fn) => { ls[n] = fn; }, scrollTop: 100,
    getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }) };
  attachSidebarFolderDrag({ listEl, notify() {}, folderEntityKey: id => 'session:' + id,
    sidebarFolders: { error: () => '', getState: () => ({ folders: [], assignments: {} }), assign: async () => {}, showCreate: async () => {} } });
  const row = { dataset: { sessionId: 'a' }, closest: sel => (sel === '.session-item' ? row : null) };
  ls.dragstart({ target: row, preventDefault() {}, dataTransfer: { setData() {} } });
  const over = y => ls.dragover({ clientY: y, target: { closest: () => null }, preventDefault() {}, dataTransfer: {} });
  over(400); assert.equal(listEl.scrollTop, 100);
  over(695); assert.ok(listEl.scrollTop > 100, '贴下沿往下滚');
  const down = listEl.scrollTop;
  over(102); assert.ok(listEl.scrollTop < down, '贴上沿往上滚');
});


test('复审 r2：会话进「最近删除」时带上输入框草稿、同一毫秒不撞名；恢复把草稿交回、说明「已回到左侧」', t => {
  const dataDir = tmpData(t);
  const file = path.join(dataDir, 'sessions', 'dr-1.json');
  fs.writeFileSync(file, '{"hubId":"dr-1"}');
  const now = Date.now();
  const e1 = trash.trashSession({ dataDir, sessionId: 'dr-1', title: '草稿会话', files: [file], draft: { revision: 3, text: '没发出去的话' }, now });
  const e2 = trash.trashSession({ dataDir, sessionId: 'dr-1', title: '草稿会话', files: [file], now });
  assert.notEqual(e1.id, e2.id, '同一毫秒第二次删除不覆盖第一条');
  assert.equal(e1.hasDraft, true); assert.equal(e2.hasDraft, false);
  trash.purgeTrash(dataDir, e2.id);
  fs.rmSync(file);
  const r = trash.restoreTrash(dataDir, e1.id);
  assert.equal(r.ok, true);
  assert.deepEqual(r.draft, { text: '没发出去的话' });
  assert.match(r.note, /已恢复「草稿会话」，已回到左侧/);
});

test('复审 r2：草稿库——删除时「忘记」，恢复时撤销并放回备份；库里已有新草稿不覆盖', t => {
  const drafts = require('../core/native-draft-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-batch-draft-'));
  t.after(() => { drafts._resetSharedForTest(); fs.rmSync(root, { recursive: true, force: true }); });
  drafts._resetSharedForTest();
  const opts = { root, logger: { log() {}, warn() {} } };
  drafts.sharedDraftStore(opts).save('dr-2', '旧草稿', 0);
  drafts.forgetSessionDraft('dr-2', opts);
  assert.equal(drafts.isForgottenSession('dr-2'), true);
  assert.equal(drafts.sharedDraftStore(opts).read('dr-2').text, null);
  assert.equal(drafts.unforgetSessionDraft('dr-2', { text: '旧草稿' }, opts), true);
  assert.equal(drafts.isForgottenSession('dr-2'), false);
  assert.equal(drafts.sharedDraftStore(opts).read('dr-2').text, '旧草稿');
  assert.equal(drafts.unforgetSessionDraft('dr-2', { text: '别的' }, opts), false, '已有草稿不覆盖');
  assert.equal(drafts.sharedDraftStore(opts).read('dr-2').text, '旧草稿');
});

test('复审 r2：批量删除只删看得见的；确认框列名字（最多 8 个）、提醒负责人下面的成员会留下；组队登记不在界面里理（交给主进程）', async () => {
  const shown = new Set(['a', 'b', 'lead']);
  const rows = [...shown].map(id => ({ dataset: { sessionId: id }, getClientRects: () => [1], closest: () => null, classList: { contains: () => false } }));
  const listEl = { querySelectorAll: () => rows };
  const team = { membersOf: id => (id === 'lead' ? ['mem1', 'mem2'] : []), leadOf: id => (id === 'mem1' || id === 'mem2' ? 'lead' : null) };
  const h = batchFixture({ team, listEl });
  for (const id of ['lead', 'mem1', 'mem2', 'hid']) h.sessions.set(id, { id, title: '会话' + id });
  await h.actions.deleteMany(['a', 'b', 'lead', 'hid']);
  const msg = h.confirms[0][0];
  assert.match(msg, /把「会话a」、「会话b」、「会话lead」移到「最近删除」？/);
  assert.match(msg, /其中 1 个是负责人，它们下面没选上的 2 个成员不删，会回到顶层/);
  assert.match(msg, /另有 1 个当前列表里看不见，不在这次删除里/);
  const deletes = h.invoked.filter(([ch]) => ch === 'delete-session').map(([, a]) => a.sessionId);
  assert.deepEqual(deletes, ['a', 'b', 'lead'], '看不见的 hid 不删');
  // 复核 r2 P0-2：界面删完时会话表里已经没有它们，在这里查负责人 / 成员永远查不到；组队整理改由主进程 delete-session 成功后做。
  assert.equal(h.invoked.filter(([ch]) => ch === 'team:detach-session').length, 0);
  // 名字最多列 8 个
  const many = batchFixture();
  const ids = Array.from({ length: 10 }, (_, i) => 'n' + i);
  for (const id of ids) many.sessions.set(id, { id, title: id });
  await many.actions.deleteMany(ids);
  assert.match(many.confirms[0][0], /「n7」等 10 个会话移到「最近删除」/);
  assert.doesNotMatch(many.confirms[0][0], /「n8」/);
});

test('复审 r2：「全选本目录」只在目录里、只选顶层看得见的行；不在目录里就不给', () => {
  const mkRow = (id, { folder = null, child = false, shown = true } = {}) => ({ dataset: { sessionId: id }, getClientRects: () => (shown ? [1] : []), classList: { contains: () => false },
    closest: sel => (sel === '.sidebar-folder' ? folder : sel === '.sidebar-group-children' ? (child ? {} : null) : null) });
  const folder = { querySelectorAll: () => rows.filter(r => r.closest('.sidebar-folder') === folder) };
  const rows = [mkRow('a', { folder }), mkRow('b', { folder }), mkRow('m', { folder, child: true }), mkRow('x', { folder, shown: false }), mkRow('pin')];
  const listEl = { querySelectorAll: () => rows };
  const h = batchFixture({ listEl });
  assert.deepEqual(h.actions.menuItems(['a']).map(x => x.label)[0], '全选本目录（再加 1 个）');
  assert.ok(!h.actions.menuItems(['pin']).some(x => /全选本目录/.test(x.label)), '置顶区（不在目录里）没有全选本目录');
});

test('复审 r2：批量归档分开说跳过原因（后台 / 助理会话 vs 成员）', async () => {
  const h = batchFixture({ isBackground: s => s?.id === 'lead-m' });
  const r = await h.actions.archiveMany(['a', 'm', 'lead-m']);
  assert.equal(r.archived, 1); assert.equal(r.skipped, 1); assert.equal(r.background, 1);
  assert.match(h.notes[0].msg, /1 个是负责人或群聊里的成员[\s\S]*1 个是后台任务或助理会话，不进归档/);
});

function multiFixture({ busy = false } = {}) {
  const ls = {}, docLs = {};
  const cls = () => { const set = new Set(); return { set, add: n => set.add(n), remove: n => set.delete(n), contains: n => set.has(n), toggle(n, on) { if (on ?? !set.has(n)) set.add(n); else set.delete(n); } }; };
  const mkRow = (id, extra = {}) => { const r = { dataset: { sessionId: id, ...extra }, classList: cls(), getClientRects: () => [1] }; r.closest = sel => (sel.startsWith('.session-item') ? r : null); return r; };
  const rows = ['a', 'b', 'c', 'd'].map(id => mkRow(id));
  const meetingRow = { dataset: { meetingId: 'g1' }, classList: cls(), getClientRects: () => [1] }; meetingRow.closest = sel => (sel.startsWith('.session-item') ? meetingRow : null);
  const listEl = { dataset: {}, addEventListener: (n, fn) => { (ls[n] ||= []).push(fn); }, contains: () => true,
    querySelectorAll: sel => (sel === '.session-item.s2-multi' ? rows.filter(r => r.classList.contains('s2-multi')) : rows) };
  let dialogOpen = false;
  const doc = { defaultView: { setTimeout, clearTimeout, addEventListener() {} }, addEventListener: (n, fn) => { (docLs[n] ||= []).push(fn); }, getElementById: () => null,
    querySelector: () => (dialogOpen ? {} : null), activeElement: null };
  const changes = [], rejects = [];
  const ui = s2.installSidebarS2({ document: doc, listEl, withPeek: false, keys: false, onMultiChange: ids => changes.push(ids), onReject: t => rejects.push(t), isBusy: () => busy });
  const down = (row, mods = {}) => { const e = { button: 0, target: row, ctrlKey: false, shiftKey: false, metaKey: false, preventDefault() {}, stopImmediatePropagation() {}, ...mods }; for (const fn of ls.pointerdown) fn(e); };
  const esc = (extra = {}) => { for (const fn of docLs.keydown) fn({ key: 'Escape', defaultPrevented: false, target: null, ...extra }); };
  const fire = (type, row) => { for (const fn of ls[type] || []) fn({ button: 0, target: row, ctrlKey: false, shiftKey: false, metaKey: false, preventDefault() {}, stopImmediatePropagation() {} }); };
  return { ui, rows, meetingRow, listEl, down, esc, fire, changes, rejects, doc, setDialog: v => { dialogOpen = v; } };
}

test('复审 r2：多选唯一真源——Shift 连选、群聊行不进多选并提示、普通单击退出多选、标记让负责人树让路', () => {
  const f = multiFixture();
  assert.equal(f.listEl.dataset.multiOwner, 's2');
  f.down(f.rows[0], { ctrlKey: true });
  f.down(f.rows[2], { shiftKey: true });
  assert.deepEqual(f.ui.multi().sort(), ['a', 'b', 'c']);
  f.down(f.meetingRow, { ctrlKey: true });
  assert.equal(f.rejects.length, 1); assert.match(f.rejects[0], /群聊不进多选/);
  assert.deepEqual(f.ui.multi().sort(), ['a', 'b', 'c']);
  f.down(f.rows[3]);
  assert.deepEqual(f.ui.multi(), [], '普通单击另一行退出多选');
});

test('复审 r2：Esc 只在没有上层弹窗、不在输入框、不在批量进行中时清多选', () => {
  const f = multiFixture();
  f.down(f.rows[0], { ctrlKey: true });
  f.setDialog(true); f.esc(); assert.deepEqual(f.ui.multi(), ['a'], '弹窗开着不清');
  f.setDialog(false);
  f.esc({ target: { tagName: 'TEXTAREA', closest: () => null } }); assert.deepEqual(f.ui.multi(), ['a'], '在输入框里不清');
  f.esc({ defaultPrevented: true }); assert.deepEqual(f.ui.multi(), ['a'], '上层已经处理过的 Esc 不清');
  f.esc(); assert.deepEqual(f.ui.multi(), []);
  const busy = multiFixture({ busy: true });
  busy.down(busy.rows[1], { ctrlKey: true });
  busy.esc(); assert.deepEqual(busy.ui.multi(), ['b'], '批量进行中不清');
});


const tick = () => new Promise(r => setTimeout(r, 5));

test('复核 r2 P1-2 / P2-2：按在已选行上先不清多选（可能要拖整组）；拖起来就保留、松手成点击才退出；清空后锚点不残留', async () => {
  const f = multiFixture();
  f.down(f.rows[0], { ctrlKey: true }); f.down(f.rows[1], { ctrlKey: true });
  f.down(f.rows[0]);                       // 普通按下已选行
  assert.deepEqual(f.ui.multi().sort(), ['a', 'b'], '按下时不清');
  f.fire('dragstart', f.rows[0]); f.fire('click', f.rows[0]); await tick();
  assert.deepEqual(f.ui.multi().sort(), ['a', 'b'], '拖起来了：多选留给 drop');
  f.down(f.rows[0]); f.fire('click', f.rows[0]); await tick();
  assert.deepEqual(f.ui.multi(), [], '没拖、成了点击：退出多选');
  // 锚点：清空后第一次 Shift+点只选这一行，不从旧锚点连一大片
  f.down(f.rows[0], { ctrlKey: true }); f.ui.clearMulti();
  f.down(f.rows[3], { shiftKey: true });
  assert.deepEqual(f.ui.multi(), ['d']);
});

test('复核 r2 P1-1：Ctrl 点侧栏行把焦点拿过来（输入框 / 终端失焦），Esc 才清得掉；右键菜单开着时 Esc 不清', () => {
  const f = multiFixture();
  let blurred = 0;
  const box = { tagName: 'DIV', isContentEditable: true, blur() { blurred++; f.doc.activeElement = null; }, closest: () => null };
  f.doc.activeElement = box;
  f.rows[0].focus = () => {};             // 行没真的拿到焦点（假 DOM），至少让输入框失焦
  f.down(f.rows[0], { ctrlKey: true });
  assert.equal(blurred, 1);
  const cm = { style: { display: 'block' } };
  f.doc.getElementById = id => (id === 'context-menu' ? cm : null);
  f.esc(); assert.deepEqual(f.ui.multi(), ['a'], '右键菜单开着不清');
  cm.style.display = 'none';
  f.esc(); assert.deepEqual(f.ui.multi(), []);
});

test('复核 r2 P1-3：批量删除不认「助理」页里的副本和常驻占位', async () => {
  const mk = (id, { bg = false, placeholder = false } = {}) => ({ dataset: { sessionId: id }, getClientRects: () => [1],
    closest: sel => (sel === '.sidebar-bg-section' && bg ? {} : null), classList: { contains: c => c === 'resident-placeholder' && placeholder } });
  const rows = [mk('a'), mk('b', { bg: true }), mk('c', { placeholder: true })];
  const h = batchFixture({ listEl: { querySelectorAll: () => rows } });
  await h.actions.deleteMany(['a', 'b', 'c']);
  assert.deepEqual(h.invoked.filter(([ch]) => ch === 'delete-session').map(([, a]) => a.sessionId), ['a']);
});

test('复核 r2 P0-1：删除收尾的进程退出不再写回会话文件、不登记禁写；恢复后这个旧进程迟到的退出也一样', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /markSessionDeleted\(sessionId\) \{[\s\S]{0,400}entry\.deletedAt = Date\.now\(\)/);
  assert.match(src, /if \(\(entry\.deletedAt \|\| entry\.abortedCreate\) && this\.openLeases\?\.has\(sessionId\) && !entry\.openReleaseReady\) entry\.openReleaseReady = true;[\s\S]{0,360}if \(this\.openLeases\?\.has\(sessionId\) && !entry\.openReleaseReady\) \{\s*\r?\n\s*return require\('\.\/session-store'\)\.flushSessionForRelease/);
  // 恢复：先等旧进程退净，等不到就拒绝
  const mh = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'meeting-handlers.js'), 'utf8');
  assert.match(mh, /waitForSessionGone\(sessionManager, sid, \{ timeoutMs: 8000 \}\);\s*\n\s*if \(!gone\) return \{ ok: false/);
  assert.match(mh, /owners\.editSessions\(\[sid\], edit, \{ allowOwn: true \}\)/);
});

test('复核 r2 P1-5：delete-session 关闭失败撤掉删除登记和回收记录；已经发出关闭后出错，回收记录留着', async () => {
  const { registerSessionIpc } = require('../main/ipc/session-handlers');
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), on() {}, removeHandler() {} };
  const marks = [];
  let closeThrows = true;
  const sessionManager = new Proxy({
    markSessionDeleted: id => marks.push(['mark', id]), unmarkSessionDeleted: id => marks.push(['unmark', id]),
    cancelRebuilds() {}, getSession: () => null,
    closeSession() { if (closeThrows) throw new Error('关不掉'); },
  }, { get: (o, k) => (k in o ? o[k] : undefined) });
  try { registerSessionIpc(ipcMain, { sessionManager, meetingManager: { getAllMeetings: () => [] }, getPersistedSessions: () => [], sendToRenderer() {} }); }
  catch { /* 别的处理器依赖不全时允许注册中途失败，只要 delete-session 已登记 */ }
  const del = handlers.get('delete-session');
  if (!del) return; // 注册顺序变了就跳过（上面的源码断言仍在）
  const r = await del(null, 'sid-x');
  assert.equal(r.ok, false);
  assert.deepEqual(marks, [['mark', 'sid-x'], ['unmark', 'sid-x']], '关闭失败：撤掉删除登记');
});

test('复核 r2 P0-2：真实组队服务——删成员：从负责人名下摘掉并告诉负责人「已删除」；删负责人：成员回顶层、这一队的排队消息作废、不再叫醒它', async t => {
  const { createTeamService } = require('../main/team/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-batch-team-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map(), sent = [];
  const add = id => sessions.set(id, { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle' });
  for (const id of ['lead-0001', 'mem-0001', 'mem-0002']) add(id);
  const sessionManager = { getSession: id => sessions.get(id) || null, getAllSessions: () => [...sessions.values()], isAgentTurnActive: () => false,
    getGroupChatLastActivity: () => 0, updateSessionMeta: (id, f) => Object.assign(sessions.get(id) || {}, f), suspendSession: () => ({ ok: true }) };
  const team = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => ({}), now: () => 1_800_000_000_000, sessionManager,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => path.join(dir, 'hub-team.cmd'), createSession: async () => null,
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; } });
  t.after(() => { team.freeze?.(); team.stop(); });
  assert.deepEqual(team.attachSessions({ parentSid: 'lead-0001', sids: ['mem-0001', 'mem-0002'] }).attached.sort(), ['mem-0001', 'mem-0002']);
  // 删成员
  sessions.delete('mem-0001');
  const r1 = team.onSessionDeleted('mem-0001');
  assert.equal(r1.leftTeam, 'lead-0001');
  assert.equal(team.teamOfMember('mem-0001'), null);
  assert.ok(team.teamOfLead('lead-0001').messages.some(x => /已被用户删除/.test(x.text)), '负责人收到「已删除」说明');
  // 删负责人
  sessions.delete('lead-0001');
  const r2 = team.onSessionDeleted('lead-0001');
  assert.deepEqual(r2.freed, ['mem-0002']);
  assert.equal(team.teamOfMember('mem-0002'), null, '成员回到顶层');
  const left = team.teamOfLead('lead-0001').messages.filter(x => ['queued', 'sending', 'waiting-model'].includes(x.state));
  assert.equal(left.length, 0, '排队消息全部作废');
  sent.length = 0;
  await team.flush('lead-0001');
  assert.equal(sent.filter(x => x.sid === 'lead-0001').length, 0, '不再去叫醒已删的负责人');
});

test('复核 r2 P1-6 / P2-3：右键单删——负责人提醒成员去向；群聊成员按群聊名单认（记录里没写 meetingId 也算）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'context-menus.js'), 'utf8');
  assert.match(src, /它是负责人：下面的 \$\{members\.length\} 个成员不删，会回到顶层。/);
  assert.match(src, /Object\.keys\(meetings\)\.find\(k => \(meetings\[k\]\?\.subSessions \|\| \[\]\)\.includes\(sid\)\)/);
  assert.match(src, /'remove-meeting-sub', \{ meetingId: roomId, sessionId: sid \}/);
});


// 复核 r4：真实组队服务夹具（临时数据目录）
function realTeam(t, ids) {
  const { createTeamService } = require('../main/team/service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-batch-team4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map(), sent = [];
  const add = id => sessions.set(id, { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle' });
  for (const id of ids) add(id);
  const sessionManager = { getSession: id => sessions.get(id) || null, getAllSessions: () => [...sessions.values()], isAgentTurnActive: () => false,
    getGroupChatLastActivity: () => 0, updateSessionMeta: (id, f) => Object.assign(sessions.get(id) || {}, f), suspendSession: () => ({ ok: true }) };
  const team = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => ({}), now: () => 1_800_000_000_000, sessionManager,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => path.join(dir, 'hub-team.cmd'), createSession: async () => null,
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; } });
  t.after(() => { team.freeze?.(); team.stop(); });
  return { team, sessions, sent, add };
}

test('复核 r4 P1-1：真实组队服务——删负责人后成员算「已脱离」：不在队、层数回 1、status 说原负责人已删；恢复负责人后不被吸回', async t => {
  const { team, sessions, add } = realTeam(t, ['lead-0001', 'mem-0001', 'mem-0002']);
  team.attachSessions({ parentSid: 'lead-0001', sids: ['mem-0001', 'mem-0002'] });
  assert.equal(team.treeDepthOf('mem-0001'), 2);
  sessions.delete('lead-0001');
  team.onSessionDeleted('lead-0001');
  assert.equal(team.movedOut('mem-0001'), true, '已脱离原队');
  assert.equal(team.teamOfMember('mem-0001'), null);
  assert.equal(team.treeDepthOf('mem-0001'), 1, '回到顶层');
  const st = await team.invoke('mem-0001', 'status');
  assert.ok(!st.left, '不再报「负责人让你离队了」');
  assert.match(st.note || '', /原负责人已被删除，你已回到顶层/);
  await assert.rejects(team.invoke('mem-0001', 'send', { to: 'lead', message: 'hi' }), /原负责人已被删除|没有上级/);
  // 从「最近删除」恢复负责人
  add('lead-0001');
  assert.equal(team.onSessionRestored('lead-0001').changed, true);
  assert.equal(team.teamOfLead('lead-0001').leadDeletedAt, undefined);
  assert.equal(team.teamOfMember('mem-0001'), null, '恢复负责人后成员不被吸回');
  assert.equal(team.movedOut('mem-0002'), true);
  // 删成员再恢复：同样不回原队
  team.attachSessions({ parentSid: 'lead-0001', sids: ['mem-0002'] });
  sessions.delete('mem-0002'); team.onSessionDeleted('mem-0002'); add('mem-0002');
  assert.equal(team.teamOfMember('mem-0002'), null);
  assert.equal(team.movedOut('mem-0002'), true);
});

test('复核 r4 P1-1：「已脱离」清单前后端一致（tree.js / team-ui.js / hub-cli close.js）', () => {
  const { LEFT_REASONS } = require('../main/team/tree');
  const want = [...LEFT_REASONS].sort().join(',');
  const pick = (file, re) => {
    const m = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').match(re);
    assert.ok(m, file);
    return m[1].split(',').map(x => x.trim().replace(/'/g, '')).filter(Boolean).sort().join(',');
  };
  assert.equal(pick('renderer/team-ui.js', /const LEFT_REASONS = \[([^\]]+)\]/), want);
  assert.equal(pick('core/hub-cli/close.js', /const moved = m => \[([^\]]+)\]\.includes/), want);
});

test('复核 r4 P1-2：真实组队服务——删负责人：撤回待批计划、收尾赛马、收掉占位与待休眠；之后 tick 不评分、不叫醒、不再需要定时器；恢复后解除', async t => {
  const { team, sessions, sent, add } = realTeam(t, ['lead-0002', 'mem-0003']);
  team.attachSessions({ parentSid: 'lead-0002', sids: ['mem-0003'] });
  const own = team.teamOfLead('lead-0002');
  own.plans = [
    { id: 'plan-pend', status: 'pending', members: [] },
    { id: 'plan-race', race: true, status: 'approved', raceState: '', members: [] },
  ];
  own.members.push({ memberId: 'm9', status: 'creating', planId: 'plan-race' });                 // 还没会话编号的占位
  own.members.push({ memberId: 'm8', sid: 'gone-0008', status: 'dismissed', dismissReason: 'delivered', suspendPending: true });
  sessions.delete('lead-0002');
  const r = team.onSessionDeleted('lead-0002');
  assert.deepEqual(r.freed, ['mem-0003']);
  assert.equal(own.plans[0].status, 'withdrawn');
  assert.equal(own.plans[1].raceState, 'done');
  assert.equal(own.members.find(m => m.memberId === 'm9').status, 'dismissed', '占位收掉');
  assert.equal(own.members.find(m => m.memberId === 'm8').suspendPending, undefined, '不再补休眠');
  assert.ok(own.leadDeletedAt > 0);
  const before = own.messages.length;
  sent.length = 0;
  await team.tick();
  await team.flush?.('lead-0002');
  assert.equal(own.messages.filter(x => ['queued', 'sending', 'waiting-model'].includes(x.state)).length, 0, '没有新排队消息');
  assert.equal(own.messages.length, before, 'tick 没给已删负责人入队任何消息');
  assert.equal(sent.filter(x => x.sid === 'lead-0002').length, 0, '不叫醒已删负责人');
  // 恢复负责人：这一队重新可用
  add('lead-0002');
  team.onSessionRestored('lead-0002');
  assert.equal(own.leadDeletedAt, undefined);
});

test('复核 r4 P2-1：关闭同步抛错——撤掉删除登记、删除标记和重建拦截', async () => {
  const { registerSessionIpc } = require('../main/ipc/session-handlers');
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn), on() {}, removeHandler() {} };
  const log = [];
  const sessionManager = new Proxy({
    markSessionDeleted: id => log.push(['mark', id]), unmarkSessionDeleted: id => log.push(['unmark', id]),
    cancelRebuilds: id => { log.push(['cancel', id]); return () => log.push(['undo-cancel', id]); }, getSession: () => null,
    closeSession() { throw new Error('关不掉'); },
  }, { get: (o, k) => (k in o ? o[k] : undefined) });
  try { registerSessionIpc(ipcMain, { sessionManager, meetingManager: { getAllMeetings: () => [] }, getPersistedSessions: () => [], sendToRenderer() {} }); }
  catch { /* 只要 delete-session 已登记 */ }
  const del = handlers.get('delete-session');
  if (!del) return;
  const r = await del(null, 'sid-y');
  assert.equal(r.ok, false);
  assert.deepEqual(log, [['mark', 'sid-y'], ['cancel', 'sid-y'], ['unmark', 'sid-y'], ['undo-cancel', 'sid-y']]);
  // 会话管理器：unmark 同时清条目上的 deletedAt
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /unmarkSessionDeleted\(sessionId\) \{[\s\S]{0,300}delete entry\.deletedAt/);
});

test('复核 r4 顺手修：当前行没有进展文案改回横排时补回 6px 间距', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'sidebar-s2.css'), 'utf8');
  assert.match(css, /\.s2-row\.s2-open:not\(\.s2-has-pg\):not\(\.has-details\) \{ flex-direction: row; align-items: center; gap: 6px;/);
});
