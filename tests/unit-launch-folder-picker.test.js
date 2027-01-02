'use strict';
// #1824：新建会话时直接选侧栏目录。侧栏目录标题行「＋」→ 启动中心预选该目录 → 建好后自动放进去；
// 普通打开默认「不放目录」（老用户不变）。假 DOM 与目录控制器沿用 tests/unit-sidebar-v3.test.js 的写法。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');
const { createSidebarFoldersController } = require('../renderer/sidebar-folders');

function el(tagName = 'div') {
  const listeners = new Map();
  const node = { tagName: tagName.toUpperCase(), children: [], dataset: {}, style: { setProperty() {} }, className: '', attributes: [], hidden: false, value: '', title: '', textContent: '',
    setAttribute(key, value) { this[key] = String(value); }, scrollIntoView() {},
    querySelectorAll(selector) { const all = []; const visit = n => { for (const c of n.children) { if (c.className.split(' ').includes(selector.slice(1))) all.push(c); visit(c); } }; visit(this); return all; },
    addEventListener(key, fn) { listeners.set(key, fn); }, emit: (key, event) => listeners.get(key)?.(event),
    appendChild(child) { node.children.push(child); child.parentElement = node; return child; }, append(...kids) { for (const k of kids) node.appendChild(k); },
    replaceChildren(...kids) { node.children = []; for (const k of kids) node.appendChild(k); },
    get innerHTML() { return this.html || ''; }, set innerHTML(value) { this.html = value; this.children = []; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 30 }),
  };
  node.classList = { add(n) { if (!node.className.split(' ').includes(n)) node.className += ' ' + n; }, remove(n) { node.className = node.className.split(' ').filter(c => c !== n).join(' '); }, toggle(n, on) { if (on) node.classList.add(n); else node.classList.remove(n); } };
  return node;
}
function find(node, pred) { if (pred(node)) return node; for (const c of node.children) { const hit = find(c, pred); if (hit) return hit; } return null; }

function harness() {
  const state = { version: 1, folders: [{ id: 'f-a', name: '示例目录' }, { id: 'f-b', name: '另一个目录' }], assignments: {} };
  const storage = new Map();
  const ipcRenderer = { on() {}, invoke: async (channel, args) => {
    if (channel.endsWith(':assign')) { if (args.folderId === null) delete state.assignments[args.key]; else state.assignments[args.key] = args.folderId; }
    return { ok: true, state: JSON.parse(JSON.stringify(state)) };
  } };
  // 启动中心的假 DOM：picker 自己建的 select / note 用 querySelector 取回。
  const parts = {};
  const document = { createElement: tag => {
    const n = el(tag);
    if (tag === 'div') n.querySelector = sel => (parts[sel] ||= Object.assign(el(sel.includes('note') ? 'span' : 'select'), { id: sel.slice(1) }));
    return n;
  }, getElementById: () => null, querySelector: () => null, addEventListener() {}, head: el() };
  let renderer;
  const folders = createSidebarFoldersController({ document, ipcRenderer, storage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) }, onChange: () => renderer?.renderSessionList() });
  const sessions = new Map([['s-old', { id: 's-old', kind: 'codeagent', title: '已有会话', status: 'idle', createdAt: Date.now() - 3600000, lastMessageTime: Date.now() - 300000 }]]);
  const opened = [];
  const root = el();
  renderer = createSessionListRenderer({ document, localStorage: { getItem: k => storage.get(k) || '[]', setItem: (k, v) => storage.set(k, v) },
    sessionListEl: root, sidebarFolders: folders, getSessions: () => sessions, getMeetings: () => ({}), getActiveSessionId: () => null, getActiveMeetingId: () => null,
    isAiKind: () => true, modelShort: () => '', modelClass: () => 'codeagent', escapeHtml: s => String(s ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    formatTime: () => '刚刚', pctClass: () => '', sessionBurnRate: () => null, selectSession() {}, selectMeeting() {}, openContextMenu() {},
    layoutV3: true, getArchiveHost: () => el(), newSessionInFolder: id => opened.push(id) });
  const notes = [];
  let picker = null;
  try { picker = require('../renderer/launch-folder-picker').createLaunchFolderPicker({ document, folders, notify: (m, level) => notes.push([level, m]) }); } catch { /* 修前没有这个模块 */ }
  return { state, folders, sessions, root, renderer, opened, picker, notes, parts };
}
const clickAction = action => ({ target: { closest: sel => (sel === '[data-folder-action]' ? { dataset: { folderAction: action } } : null) }, preventDefault() {}, stopPropagation() {} });

test('folder header ＋ opens the launch center for that folder, and the new session lands in it', async () => {
  const h = harness(); await h.folders.refresh(); h.renderer.renderSessionList();
  const header = find(h.root, n => n.dataset.sidebarRenderKey === 'folder-header:f-a');
  assert.ok(header, 'folder header rendered');
  assert.match(header.html, /data-folder-action="new-session"/, 'header has a ＋ new-session action');
  header.emit('click', clickAction('new-session'));
  assert.deepEqual(h.opened, ['f-a'], '＋ opens the launch center preset to this folder');

  // 启动中心按传来的目录预选；点「创建会话」时取到这个选择，建好后放进去。
  h.picker.reset(h.opened[0]);
  assert.equal(h.picker.selection(), 'f-a');
  const created = { id: 's-new', kind: 'codeagent', title: '新会话', status: 'idle', createdAt: Date.now(), lastMessageTime: Date.now() };
  h.sessions.set(created.id, created);
  assert.equal(h.folders.folderOf(created), null, 'before attach the new session is unclassified');
  const r = await h.picker.attach(created, h.picker.selection());
  assert.equal(r.ok, true);
  assert.equal(h.folders.folderOf(created), 'f-a', 'new session is filed into the chosen folder');
  h.renderer.renderSessionList();
  const body = find(h.root, n => n.dataset.sidebarRenderKey === 'folder-body:f-a');
  assert.ok(body && find(body, n => n.dataset.sessionId === 's-new'), 'sidebar lists it under the folder');
});

test('a normal open defaults to "no folder" so existing users see no change', async () => {
  const h = harness(); await h.folders.refresh();
  h.picker.reset('f-a'); h.picker.reset();
  assert.equal(h.picker.selection(), null);
  const r = await h.picker.attach({ id: 's-x' }, h.picker.selection());
  assert.equal(r.skipped, true);
  assert.deepEqual(h.state.assignments, {});
  // 选项：第一项「不放目录」，后面是自建目录
  const select = h.parts['#new-session-sidebar-folder'];
  assert.deepEqual(select.children.map(o => o.textContent), ['不放目录', '示例目录', '另一个目录']);
});

test('the picker hides when there are no user folders and drops a preset folder that was deleted', async () => {
  const h = harness(); h.state.folders = []; await h.folders.refresh();
  const row = el(); h.picker.mount(el(), { row });
  h.picker.reset('f-a');
  assert.equal(h.picker.selection(), null);
  assert.equal(row.hidden, true, 'no folders → the whole row stays hidden');
});

test('a failed assign keeps the session and says what to do next; team members follow their lead', async () => {
  const h = harness(); await h.folders.refresh();
  h.folders.assign = async () => { throw new Error('目录文件被占用'); };
  const r = await h.picker.attach({ id: 's-y' }, 'f-a');
  assert.equal(r.ok, false);
  assert.match(h.notes.at(-1)[1], /会话已建好，但没放进目录「示例目录」：目录文件被占用。可在会话上右键「移动到目录…」再放/);
  const skipped = await h.picker.attach({ id: 's-z' }, 'f-a', { lead: { leadSid: 'lead-1' } });
  assert.equal(skipped.skipped, true);
  assert.match(h.notes.at(-1)[1], /跟随负责人所在目录/);
});

test('launch flow wiring: open option presets the picker, submit captures it before creating and files after', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const wc = read('renderer/workspace-controller.js');
  assert.match(wc, /window\.LaunchFolderPicker\?\.reset\(options\.sidebarFolderId\)/);
  // 目录选择在点「创建」时随整组配置一起固定（captureCreatePlan，复审第 1 项补充），建好后再放进去。
  const plan = wc.slice(wc.indexOf('function captureCreatePlan('), wc.indexOf('function settleCreatePlan('));
  assert.match(plan, /folderChoice: window\.LaunchFolderPicker\?\.selection\(\) \|\| null,/);
  const pick = wc.indexOf('const plan = captureCreatePlan(workspace);'), create = wc.indexOf('session = await createSession(plan.kind'), attach = wc.indexOf('window.LaunchFolderPicker.attach(session, folderChoice');
  assert.ok(pick > 0 && create > pick && attach > create, 'choice captured before create, filed after');
  const r = read('renderer/renderer.js');
  assert.match(r, /newSessionInFolder: \(folderId, workspace\) => window\.LaunchCenter\?\.open\('session', \{ sidebarFolderId: folderId, \.\.\.\(workspace\?\.path \? \{ workspace \} : \{\}\) \}\)/);
  assert.match(read('renderer/launch-f1.js'), /LaunchFolderPicker\?\.mount\(folderRow\.c, \{ row: folderRow\.r \}\)/);
});
