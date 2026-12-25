'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-2 侧栏冷启首帧零跳动：异步 IPC 返回前第 0 帧即从本地快照恢复自定义工作根与项目分组头，消除二次插入位移', async t => {
  const { createSessionListRenderer } = require(path.join(ROOT, 'renderer', 'session-list-renderer.js'));
  const { createSidebarFoldersController } = require(path.join(ROOT, 'renderer', 'sidebar-folders.js'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi2-cls-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const projDir = path.join(tmpRoot, 'proj-alpha');
  fs.mkdirSync(projDir, { recursive: true });

  const mkEl = (tag = 'div') => {
    const listeners = new Map();
    const n = {
      tagName: tag.toUpperCase(), children: [], dataset: {}, style: { setProperty() {} }, className: '',
      setAttribute(k, v) { this[k] = String(v); }, scrollIntoView() {},
      addEventListener(k, fn) { listeners.set(k, fn); }, emit: (k, e) => listeners.get(k)?.(e),
      appendChild(c) { n.children.push(c); return c; },
      querySelector: () => null, querySelectorAll: () => [],
      get innerHTML() { return this.html || ''; }, set innerHTML(v) { this.html = v; this.children = []; },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 30 }),
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    };
    return n;
  };
  const collectHtml = node => [node.innerHTML, node.textContent || '', ...(node.children || []).map(collectHtml)].join('\n');

  const storeMap = new Map([
    ['hubSidebarAutoGroupSnap.v1', JSON.stringify({ configured: tmpRoot, projects: [{ name: '核心算法仓', path: projDir }] })],
  ]);
  const storage = { getItem: k => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v)) };
  const body = mkEl('body'), listRoot = mkEl('div');
  const document = {
    createElement: tag => mkEl(tag), getElementById: () => null,
    addEventListener() {}, removeEventListener() {}, head: mkEl('head'), body,
    defaultView: { setTimeout: fn => fn(), innerWidth: 1440, innerHeight: 900 },
  };
  const folders = createSidebarFoldersController({
    document,
    ipcRenderer: { on() {}, invoke: async () => ({ ok: true, state: { version: 1, folders: [], assignments: {} } }) },
    storage,
    onChange() {},
  });
  await folders.refresh();

  const neverResolve = new Promise(() => {});
  const sessions = new Map([
    ['s1', { id: 's1', kind: 'codeagent', title: '调度验证', status: 'idle', cwd: projDir, createdAt: Date.now() - 60000, lastMessageTime: Date.now() - 10000 }],
  ]);
  const renderer = createSessionListRenderer({
    document, localStorage: storage, sessionListEl: listRoot, sidebarFolders: folders,
    getSessions: () => sessions, getMeetings: () => ({}), getActiveSessionId: () => 's1', getActiveMeetingId: () => null,
    isAiKind: () => true, modelShort: () => '', modelClass: () => 'codeagent', escapeHtml: s => String(s ?? ''),
    formatTime: () => '刚刚', pctClass: () => '', sessionBurnRate: () => null, selectSession() {}, selectMeeting() {}, openContextMenu() {},
    layoutV3: true, getArchiveHost: () => mkEl(), softNotice() {}, sidebarS2: true,
    ipcRenderer: { on() {}, invoke: () => neverResolve },
  });
  renderer.renderSessionList();
  assert.match(collectHtml(listRoot), /核心算法仓/, '异步 IPC 尚未返回的第 0 帧即已画出项目分组头，无 +28px 二次跳动');
});

test('R1-7 侧栏冷启动目录与筛选零后置跳位：waitForFolder 等待首启异步创建的「团队」目录到位，项目筛选默认全部时不空刷重绘', async () => {
  const { createSidebarFoldersController } = require(path.join(ROOT, 'renderer', 'sidebar-folders.js'));
  const { createSidebarProjectFilter } = require(path.join(ROOT, 'renderer', 'sidebar-project-filter.js'));

  const ipcHandlers = new Map();
  let folderState = { version: 1, folders: [], assignments: {} };
  const folders = createSidebarFoldersController({
    document: {},
    ipcRenderer: {
      on: (ch, fn) => ipcHandlers.set(ch, fn),
      invoke: async ch => (ch === 'sidebar-folders:list' ? { ok: true, state: folderState } : { ok: true }),
    },
    storage: { getItem: () => null, setItem() {} },
    onChange() {},
  });
  await folders.refresh();
  assert.equal(typeof folders.waitForFolder, 'function', '暴露 waitForFolder 供首帧对齐「团队」目录');

  let resolved = false;
  const waitP = folders.waitForFolder('团队', 450).then(v => { resolved = v; return v; });
  await Promise.resolve();
  assert.equal(resolved, false, '「团队」目录尚未创建前保持等待');
  folderState = { version: 1, folders: [{ id: 'f-team', name: '团队' }], assignments: {} };
  ipcHandlers.get('sidebar-folders:changed')?.({}, { state: folderState });
  assert.equal(await waitP, true, '收到 sidebar-folders:changed 后立即放行首帧渲染');
  assert.equal(await folders.waitForFolder('团队', 50), true, '目录已在内存中时 0ms 立即返回');

  let projectRenders = 0;
  const control = {
    value: 'all',
    title: '',
    replaceChildren() {},
    appendChild() {},
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
  };
  const note = { hidden: true, textContent: '' };
  const filterDoc = {
    getElementById: id => (id === 'session-project-filter' ? control : id === 'session-project-filter-note' ? note : null),
    createElement: () => ({ value: '', textContent: '', title: '', disabled: false }),
  };
  const pf = createSidebarProjectFilter({
    document: filterDoc,
    storage: { getItem: () => 'all', setItem() {} },
    ipcRenderer: { invoke: async () => ({ items: [{ name: 'HUB-H', path: 'D:\\repo\\hubh' }] }) },
    onChange: () => { projectRenders += 1; },
  });
  await pf.refresh();
  assert.equal(projectRenders, 0, '筛选处于默认「全部项目（all）」且加载正常时，不触发多余整表重绘');
});

test('R1-8 侧栏左键按压冻结重排：pointerdown 到 pointerup 期间暂缓后台重绘并在松开后补刷，避免按下与松开之间目标行移位点空', async () => {
  const { createSessionListRenderer } = require(path.join(ROOT, 'renderer', 'session-list-renderer.js'));
  const captureListeners = new Map();
  const bubbleListeners = new Map();
  const mkEl = (tag = 'div') => ({
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    style: { setProperty() {} },
    className: '',
    setAttribute(k, v) { this[k] = String(v); },
    scrollIntoView() {},
    addEventListener(k, fn, opts) {
      const cap = opts === true || (opts && opts.capture);
      const map = cap ? captureListeners : bubbleListeners;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(fn);
    },
    emit(k, e) {
      for (const fn of captureListeners.get(k) || []) fn(e);
      for (const fn of bubbleListeners.get(k) || []) fn(e);
    },
    appendChild(c) { this.children.push(c); return c; },
    querySelector: () => null,
    querySelectorAll: () => [],
    get innerHTML() { return this.html || ''; },
    set innerHTML(v) { this.html = v; this.children = []; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 30 }),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  });
  const collectHtml = node => [node.innerHTML, node.textContent || '', ...(node.children || []).map(collectHtml)].join('\n');

  const listRoot = mkEl('div');
  const document = {
    createElement: tag => mkEl(tag),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    head: mkEl('head'),
    body: mkEl('body'),
    defaultView: { setTimeout, clearTimeout, addEventListener() {}, innerWidth: 1440, innerHeight: 900 },
  };
  const sessions = new Map([
    ['s1', { id: 's1', kind: 'claude', title: '初始标题A', status: 'idle', cwd: 'D:\\w', createdAt: Date.now() - 5000, lastMessageTime: Date.now() - 1000 }],
  ]);
  const renderer = createSessionListRenderer({
    document,
    localStorage: { getItem: () => null, setItem() {} },
    sessionListEl: listRoot,
    getSessions: () => sessions,
    getMeetings: () => ({}),
    getActiveSessionId: () => null,
    getActiveMeetingId: () => null,
    isAiKind: () => true,
    modelShort: () => '',
    modelClass: () => 'claude',
    escapeHtml: s => String(s ?? ''),
    formatTime: () => '刚刚',
    pctClass: () => '',
    sessionBurnRate: () => null,
    selectSession() {},
    selectMeeting() {},
    openContextMenu() {},
    layoutV3: true,
    getArchiveHost: () => mkEl(),
    softNotice() {},
    sidebarS2: true,
    ipcRenderer: { on() {}, invoke: async () => ({}) },
  });

  renderer.renderSessionList();
  assert.match(collectHtml(listRoot), /初始标题A/);
  assert.equal(renderer.isPointerPressActive(), false);

  // 右键按下不冻结
  listRoot.emit('pointerdown', { button: 2, target: listRoot });
  assert.equal(renderer.isPointerPressActive(), false);

  // 左键按住期间，后台推送状态触发的 renderSessionList 被暂缓，DOM 不在按压中途跳动
  listRoot.emit('pointerdown', { button: 0, pointerId: 1, clientX: 80, clientY: 200, target: listRoot });
  assert.equal(renderer.isPointerPressActive(), true);
  sessions.set('s1', { ...sessions.get('s1'), title: '按压期后台新标题B' });
  renderer.renderSessionList();
  assert.doesNotMatch(collectHtml(listRoot), /按压期后台新标题B/, '左键未松开前禁止后台重建侧栏行');

  // 松开左键后解除冻结，并在同轮点击结束后的微延时内自动补刷最新状态
  listRoot.emit('pointerup', { button: 0, pointerId: 1, clientX: 80, clientY: 200, target: listRoot, preventDefault() {}, stopPropagation() {} });
  assert.equal(renderer.isPointerPressActive(), false);
  await new Promise(r => setTimeout(r, 60));
  assert.match(collectHtml(listRoot), /按压期后台新标题B/, '松开左键后自动补刷被暂缓的后台更新');
});
