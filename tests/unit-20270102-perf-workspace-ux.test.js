'use strict';
// 方向 6 回归测试：主输入框草稿防抖与即时 flush、群聊大工具输出压缩与按需读全文、
// 左侧项目目录右键新建会话、单会话钉选跳过自动归档、多选模式批量移入回收站、
// 分屏宽度持久化恢复、清爽模式/技能页返回入口与默认工作目录自定义。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const { createComposerDraftDebouncer } = require('../renderer/composer-draft-debounce');
const { createNativeDraftController } = require('../renderer/native-draft-controller');
const groupToolCompact = require('../core/groupchat-tool-compact');
const { getOrchestrator, cleanup: cleanupGroupChat } = require('../core/group-chat-orchestrator');
const { registerGroupchatQueryIpc } = require('../main/ipc/groupchat-query-handlers');
const { renderMessageSequence } = require('../renderer/conversation-message-view');
const archiveRules = require('../core/sidebar-archive');
const { registerSidebarArchiveIpc } = require('../main/ipc/sidebar-archive-handlers');
const { createSidebarArchiveController } = require('../renderer/sidebar-archive');
const { createSidebarBatchActions } = require('../renderer/sidebar-batch-actions');
const { installSidebarS2 } = require('../renderer/sidebar-s2');
const { createSessionSplit, readSavedSplitRatio, saveSplitRatio, SPLIT_RATIO_STORAGE_KEY } = require('../renderer/session-split');
const lastWorkspace = require('../renderer/launch-last-workspace');

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    _map: map,
  };
}

function makeFakeClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pendingCount() { return timers.size; },
    runAll() {
      const list = [...timers.entries()];
      timers.clear();
      for (const [, entry] of list) entry.fn();
    },
  };
}

// =========================================================================
// 1. 主输入框草稿防抖合并 + 切换/发送/关闭前 flush 不丢字（#3324）
// =========================================================================
test('1a. 主输入框草稿防抖：连续敲字合并为一次保存，切会话前 flush 立即落盘且不丢字', () => {
  const clock = makeFakeClock();
  const saved = [];
  const debouncer = createComposerDraftDebouncer({
    delayMs: 350,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    save: (sessionId, box, opts) => saved.push({ sessionId, text: box.text, immediate: !!opts?.immediate }),
  });

  const boxA = { text: '第' };
  debouncer.schedule('s1', boxA);
  boxA.text = '第一';
  debouncer.schedule('s1', boxA);
  boxA.text = '第一句草稿';
  debouncer.schedule('s1', boxA);
  assert.equal(saved.length, 0, '防抖窗口内不触发同步保存');
  assert.equal(debouncer.hasPending('s1'), true);

  // 触发防抖到期：多次输入合并成一次保存
  clock.runAll();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, '第一句草稿');
  assert.equal(saved[0].immediate, false);

  // 再次快速输入并在防抖到期前切换会话：flush 立即落盘且清除定时器
  boxA.text = '切换前刚打的字';
  debouncer.schedule('s1', boxA);
  assert.equal(debouncer.flush('s1'), true);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].text, '切换前刚打的字');
  assert.equal(saved[1].immediate, true);
  assert.equal(clock.pendingCount(), 0);

  // 发送后 cancel 取消挂起定时器，防止旧草稿复活
  boxA.text = '即将发送';
  debouncer.schedule('s1', boxA);
  assert.equal(debouncer.cancel('s1'), true);
  clock.runAll();
  assert.equal(saved.length, 2, '取消后不会再写盘');
});

test('1b. 原生草稿控制器防抖：高频 change 合并为单次 IPC，flush 立即穿透不等待', async () => {
  const clock = makeFakeClock();
  let saveCalls = 0;
  let stored = { revision: 0, text: null };
  const invoke = async (channel, req) => {
    if (channel === 'native-draft:read') return { ok: true, record: { ...stored } };
    if (channel === 'native-draft:save') {
      saveCalls += 1;
      stored = { revision: stored.revision + 1, text: req.text };
      return { ok: true, record: { revision: stored.revision } };
    }
    throw new Error('unexpected ' + channel);
  };
  const ctl = createNativeDraftController({
    sessionId: 's-debounce',
    invoke,
    debounceMs: 350,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await ctl.ready;

  // 连续 10 次敲击：防抖期间 0 次 IPC
  for (let i = 1; i <= 10; i++) ctl.change('字'.repeat(i));
  assert.equal(saveCalls, 0);
  assert.equal(ctl.state.debouncing, true);

  // 防抖窗口到期：只发 1 次 IPC 且拿到最后文本
  clock.runAll();
  await ctl.flush();
  assert.equal(saveCalls, 1);
  assert.equal(stored.text, '字'.repeat(10));

  // 未到期前直接 flush（切换会话/关闭窗口场景）：立刻落盘，不等定时器
  ctl.change('窗口关闭前最后一句');
  assert.equal(saveCalls, 1);
  await ctl.flush();
  assert.equal(saveCalls, 2);
  assert.equal(stored.text, '窗口关闭前最后一句');
  assert.equal(clock.pendingCount(), 0);
});

// =========================================================================
// 2. 群聊超长工具输出压缩与按需读全文（#3449）
// =========================================================================
test('2. 群聊超长工具输出（含大文本与 base64 图片）压缩存盘，且可经 IPC 按需取回全文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gc-tool-compact-'));
  try {
    const meetingId = 'mt_compact_test';
    const orch = getOrchestrator(dir, meetingId);
    const attemptId = 'att-1';
    orch.state.attempts[attemptId] = { attemptId, status: 'completed', providerTurnId: 'pt-1' };

    const hugeTail = 'FINAL_ERROR_MARKER_LINE_999999';
    const hugeOutput = 'HEAD_LOG_START\n' + 'A'.repeat(250000) + '\n' + hugeTail;
    const hugeImageBase64 = 'B'.repeat(120000);
    const imgOutput = [
      { type: 'text', text: '截图已保存' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: hugeImageBase64 } },
    ];

    const saved = orch.recordDisplayMessages(attemptId, [{
      id: 'msg-1',
      text: '正在执行检查',
      phase: 'activity',
      providerTurnId: 'pt-1',
      toolCalls: [
        { id: 'tool-big-text', name: 'Bash', input: { command: 'npm test' }, output: hugeOutput, status: 'completed' },
        { id: 'tool-big-img', name: 'Screenshot', input: {}, output: imgOutput, status: 'completed' },
        { id: 'tool-small', name: 'Read', input: { path: 'a.js' }, output: 'short ok', status: 'completed' },
      ],
    }]);
    assert.equal(saved, true);

    // 校验磁盘状态 JSON 被大幅压缩，不含 250KB 文本或 120KB base64 图片
    const stateJsonPath = path.join(dir, 'arena-prompts', `${meetingId}-groupchat.json`);
    const rawDiskJson = fs.readFileSync(stateJsonPath, 'utf8');
    assert.ok(rawDiskJson.length < 30000, `压缩后状态 JSON 应很小，实际 ${rawDiskJson.length}`);
    assert.ok(!rawDiskJson.includes(hugeImageBase64), '状态 JSON 不应保留原始 base64 图片');

    const storedTools = orch.state.displayMessagesByAttempt[attemptId][0].toolCalls;
    const tBig = storedTools[0];
    const tImg = storedTools[1];
    const tSmall = storedTools[2];

    assert.equal(tBig.resultTruncated, true);
    assert.equal(tBig.originalLength, hugeOutput.length);
    assert.ok(tBig.output.includes('HEAD_LOG_START'));
    assert.ok(tBig.output.includes(hugeTail), '保留尾部关键报错');
    assert.equal(tBig.resultRef?.source, groupToolCompact.REF_SOURCE);

    assert.equal(tImg.resultTruncated, true);
    assert.equal(tImg.resultRef?.source, groupToolCompact.REF_SOURCE);
    assert.equal(tSmall.resultTruncated, undefined, '短输出保持原样');
    assert.equal(tSmall.output, 'short ok');

    // 通过真实 IPC 处理器按需读取完整原文（须来自主窗口主帧）
    const handlers = new Map();
    const mainEvent = { sender: { id: 'main-wc' }, senderFrame: { id: 'main-frame' } };
    registerGroupchatQueryIpc(
      { handle: (ch, fn) => handlers.set(ch, fn) },
      {
        getHubDataDir: () => dir,
        groupchat: { getOrchestrator: () => orch },
        transcriptTap: {},
        fromMainWindowFrame: ev => ev === mainEvent,
      }
    );
    const readFull = handlers.get('groupchat:read-tool-result');
    assert.equal(typeof readFull, 'function');

    const fullText = await readFull(mainEvent, tBig.resultRef);
    assert.equal(fullText, hugeOutput, '按需读回与原始输出逐字一致');

    const fullImgText = await readFull(mainEvent, tImg.resultRef);
    assert.ok(fullImgText.includes(hugeImageBase64), '图片类工具输出原文也能完整读回');

    // 路径穿越拒绝
    assert.throws(
      () => readFull(mainEvent, { source: groupToolCompact.REF_SOURCE, meetingId: '../evil', refId: 'x' }),
      /参数无效/
    );

    // 渲染层：折叠预览 + 「查看全文」按钮，且 DOM 不被超大流式文本撑爆
    const html = renderMessageSequence(orch.state.displayMessagesByAttempt[attemptId], {
      escapeHtml,
      renderMarkdown: x => x,
    });
    assert.match(html, /tc-output-fold/);
    assert.match(html, /data-action="gc-open-tool-result"/);
    assert.match(html, /查看全文/);

    // 清理群聊时同步清理工具输出侧车目录
    const sidecarDir = groupToolCompact.toolOutputsDir(dir, meetingId);
    assert.equal(fs.existsSync(sidecarDir), true);
    cleanupGroupChat(dir, meetingId);
    assert.equal(fs.existsSync(sidecarDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. 单会话「钉选 / 永不自动归档」跳过自动归档，未钉选照常归档（#3321/#3112）
// =========================================================================
test('3. 钉选会话持久化并永久跳过自动归档与一键归档，未钉选会话照常归档', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-never-archive-'));
  const H = 3600000;
  const NOW = Date.UTC(2027, 0, 2, 12);
  const oldSession = id => ({ id, title: id, createdAt: NOW - 100 * H, lastMessageTime: NOW - 100 * H });
  try {
    const store = archiveRules.createSidebarArchiveStore({ dataDir: dir, now: () => NOW });
    await store.list();
    // 开启自动归档（超过 24 小时即归档）
    await store.setAuto(true, { hours: 24, keepGroups: false, keepFoldered: false });

    const handlers = new Map();
    registerSidebarArchiveIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, { store });

    // 先手动归档 s-keep，再钉选它：应立即移出归档记录并持久化 neverArchive
    await handlers.get('sidebar-archive:archive')(null, { keys: ['session:s-keep'] });
    const pinRes = await handlers.get('sidebar-archive:set-never-archive')(null, { key: 'session:s-keep', enabled: true });
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.state.neverArchive['session:s-keep'], true);
    assert.equal(pinRes.state.records['session:s-keep'], undefined, '钉选后立刻从已归档记录中移出');

    // 重新从磁盘读取（模拟重启 Hub），验证钉选状态持久化
    const store2 = archiveRules.createSidebarArchiveStore({ dataDir: dir, now: () => NOW });
    const loadedState = await store2.list();
    assert.equal(loadedState.neverArchive['session:s-keep'], true);
    assert.equal(loadedState.auto.enabled, true, '绝不取消全体用户的自动归档规则');

    const pinnedSess = oldSession('s-keep');
    const normalSess = oldSession('s-normal');
    assert.equal(archiveRules.isItemArchived(pinnedSess, { state: 'idle', now: NOW, archive: loadedState }), false, '已钉选会话跳过自动归档');
    assert.equal(archiveRules.isItemArchived(normalSess, { state: 'idle', now: NOW, archive: loadedState }), true, '未钉选会话照常自动归档');
    assert.equal(archiveRules.matchesRule(pinnedSess, { now: NOW, rule: loadedState.auto, archive: loadedState }), false);
    assert.equal(archiveRules.matchesRule(normalSess, { now: NOW, rule: loadedState.auto, archive: loadedState }), true);

    // 取消钉选后，恢复照常自动归档
    const unpinRes = await handlers.get('sidebar-archive:set-never-archive')(null, { key: 'session:s-keep', enabled: false });
    assert.equal(unpinRes.ok, true);
    assert.equal(archiveRules.isItemArchived(pinnedSess, { state: 'idle', now: NOW, archive: unpinRes.state }), true);

    // 渲染端控制器暴露 isNeverArchived / setNeverArchive
    const ctl = createSidebarArchiveController({
      document: {},
      storage: makeMemoryStorage(),
      ipcRenderer: { invoke: (ch, args) => handlers.get(ch)(null, args) },
    });
    await ctl.refresh();
    await ctl.setNeverArchive('session:s-keep', true);
    assert.equal(ctl.isNeverArchived(pinnedSess), true);
    assert.equal(ctl.isNeverArchived(normalSess), false);
    assert.equal(ctl.isArchived(pinnedSess, { state: 'idle', now: NOW }), false);
    assert.equal(ctl.isArchived(normalSess, { state: 'idle', now: NOW }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. 分屏宽度保存与恢复（#3450）
// =========================================================================
test('4. 分屏宽度拖拽与键盘调整持久化保存，重启后自动恢复且临时窄窗不破坏偏好', async () => {
  const storage = makeMemoryStorage();

  function makeMiniEl(tag) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const styleProps = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      hidden: false,
      children: [],
      parentNode: null,
      clientWidth: 1200,
      style: {
        display: '',
        setProperty: (k, v) => styleProps.set(k, v),
        getPropertyValue: k => styleProps.get(k) || '',
      },
      classList: {
        toggle(c, force) { const on = force === undefined ? !classes.has(c) : !!force; if (on) classes.add(c); else classes.delete(c); return on; },
        contains: c => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener(type, fn) { const arr = listeners.get(type); if (arr) listeners.set(type, arr.filter(x => x !== fn)); },
      dispatch(type, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
      append(...nodes) { for (const n of nodes) { n.parentNode = el; el.children.push(n); } },
      prepend(...nodes) { for (const n of nodes.reverse()) { n.parentNode = el; el.children.unshift(n); } },
      before(node) { node.parentNode = el.parentNode; },
      replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
      focus() {},
      setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, width: el.clientWidth }),
      querySelector(sel) {
        if (sel.startsWith('[data-session-layout=')) {
          const val = sel.match(/"([^"]+)"/)?.[1];
          return el.children.find(c => c.dataset?.sessionLayout === val) || null;
        }
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          return el.children.find(c => String(c.className).split(' ').includes(cls)) || null;
        }
        return null;
      },
    };
    return el;
  }

  let resizeCb = null;
  function mountSplit() {
    const doc = { createElement: makeMiniEl };
    const win = {
      localStorage: storage,
      ResizeObserver: class { constructor(cb) { resizeCb = cb; } observe() {} },
      queueMicrotask,
      addEventListener() {},
    };
    const primary = makeMiniEl('div');
    const buttons = makeMiniEl('div');
    const b1 = makeMiniEl('button'); b1.dataset.sessionLayout = 'single';
    const b2 = makeMiniEl('button'); b2.dataset.sessionLayout = 'two';
    buttons.append(b1, b2);
    const split = createSessionSplit({
      document: doc,
      window: win,
      primary,
      buttons,
      storage,
      services: {
        primaryId: () => 's1',
        sessions: () => [{ id: 's1', title: 'S1' }],
        session: () => ({ id: 's1', title: 'S1' }),
        otherView: () => null,
        selectPrimary: async () => {},
        focusPrimary() {},
        openStatus: async () => ({ available: true }),
        ensureOpen: async () => {},
        createView: () => ({ sessionId: 's2', setVisible() {}, updateStatus() {}, resize() {}, dispose() {}, focus() {} }),
        prepareBackstage() {},
        createBackstage: () => ({ sessionId: 's1', setVisible() {}, dispose() {} }),
        sameIdentity: () => false,
        alert() {},
        onFocus() {},
        resize() {},
      },
    });
    const workspace = primary.parentNode.parentNode;
    const divider = workspace.children[1];
    return { split, workspace, divider };
  }

  // 初始默认 50%
  assert.equal(readSavedSplitRatio(storage), 50);
  const first = mountSplit();
  await first.split.setLayout('two');
  assert.equal(first.workspace.style.getPropertyValue('--split-left'), '50%');

  // 模拟拖拽到 65%（780 / 1200）
  first.divider.dispatch('pointerdown', { pointerId: 1, clientX: 600 });
  first.divider.dispatch('pointermove', { clientX: 780 });
  first.divider.dispatch('pointerup', { clientX: 780 });
  assert.equal(first.split.getRatio(), 65);
  assert.equal(storage.getItem(SPLIT_RATIO_STORAGE_KEY), '65');

  // 临时窗口缩窄（760px）：渲染夹紧，但已保存的 65% 偏好不被覆盖
  first.workspace.clientWidth = 760;
  resizeCb();
  assert.equal(first.split.getRatio(), 65, '窄窗渲染夹紧不破坏用户保存的比例');
  assert.equal(storage.getItem(SPLIT_RATIO_STORAGE_KEY), '65');

  // 模拟重启新建实例：重新开启分屏自动恢复 65%
  const second = mountSplit();
  assert.equal(second.split.getRatio(), 65);
  await second.split.setLayout('two');
  assert.equal(second.workspace.style.getPropertyValue('--split-left'), '65%');

  // 键盘 ArrowRight 微调 +3% 并持久化，Home 回 50%
  second.divider.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(second.split.getRatio(), 68);
  assert.equal(storage.getItem(SPLIT_RATIO_STORAGE_KEY), '68');
  second.divider.dispatch('keydown', { key: 'Home' });
  assert.equal(second.split.getRatio(), 50);
  assert.equal(saveSplitRatio(storage, 99), 85, '越界值自动安全夹紧');
});

// =========================================================================
// 5. 默认工作目录设置生效与留空回退（#3251）+ 左侧目录右键新建会话（#3561）
// =========================================================================
test('5. 启动默认目录设置立即生效并覆盖旧记忆，留空回退原行为，显式目录优先', () => {
  const storage = makeMemoryStorage();

  // 先记住一个旧的手动目录
  lastWorkspace.remember(storage, { mode: 'existing', workspace: { path: 'C:\\OldProject', name: 'OldProject' } });
  const before = lastWorkspace.resolveInitialWorkspace({ storage, configuredDefaultRoot: '' });
  assert.equal(before.mode, 'existing');
  assert.equal(before.workspace.path, 'C:\\OldProject');

  // 用户在设置里修改默认工作目录为 D:\MyWork -> 立即生效为 default 模式
  lastWorkspace.onDefaultRootChanged(storage, 'D:\\MyWork');
  const afterSet = lastWorkspace.resolveInitialWorkspace({ storage, configuredDefaultRoot: 'D:\\MyWork' });
  assert.equal(afterSet.mode, 'default');
  assert.equal(afterSet.workspace, null);

  // 冷启动尚未拿到 workspace:list（configuredDefaultRootKnown=false）时，不应洗掉已记住的默认目录签名与上次工作区
  lastWorkspace.remember(storage, { mode: 'existing', workspace: { path: 'D:\\Repos\\KeepMe', name: 'KeepMe' } });
  const coldBoot = lastWorkspace.resolveInitialWorkspace({
    storage,
    configuredDefaultRoot: '',
    configuredDefaultRootKnown: false,
  });
  assert.equal(coldBoot.mode, 'existing');
  assert.equal(coldBoot.workspace.path, 'D:\\Repos\\KeepMe');
  const afterLoadedSame = lastWorkspace.resolveInitialWorkspace({
    storage,
    configuredDefaultRoot: 'D:\\MyWork',
    configuredDefaultRootKnown: true,
  });
  assert.equal(afterLoadedSame.mode, 'existing');
  assert.equal(afterLoadedSame.defaultRootChanged, false);
  assert.equal(afterLoadedSame.workspace.path, 'D:\\Repos\\KeepMe');

  // 外部改了 config.json 默认目录 -> 加载完成后识别变更并自动切到新默认目录
  const afterExternalChange = lastWorkspace.resolveInitialWorkspace({
    storage,
    configuredDefaultRoot: 'E:\\FreshRoot',
    configuredDefaultRootKnown: true,
  });
  assert.equal(afterExternalChange.mode, 'default');
  assert.equal(afterExternalChange.defaultRootChanged, true);

  // 右键项目目录「在此目录新建会话」传入显式目录 -> 始终优先带入该路径
  const fromContextMenu = lastWorkspace.resolveInitialWorkspace({
    requestedWorkspace: { path: 'D:\\Repos\\ProjA', name: 'ProjA' },
    storage,
    configuredDefaultRoot: 'D:\\MyWork',
  });
  assert.equal(fromContextMenu.mode, 'existing');
  assert.equal(fromContextMenu.workspace.path, 'D:\\Repos\\ProjA');

  // 留空恢复默认后，沿用原行为（无记忆回 default，有记忆回上次）
  lastWorkspace.onDefaultRootChanged(storage, '');
  const cleared = lastWorkspace.resolveInitialWorkspace({ storage, configuredDefaultRoot: '' });
  assert.equal(cleared.mode, 'default');
  lastWorkspace.remember(storage, { mode: 'existing', workspace: { path: 'D:\\Repos\\ProjB', name: 'ProjB' } });
  const resumedOldBehavior = lastWorkspace.resolveInitialWorkspace({ storage, configuredDefaultRoot: '' });
  assert.equal(resumedOldBehavior.mode, 'existing');
  assert.equal(resumedOldBehavior.workspace.path, 'D:\\Repos\\ProjB');
});

// =========================================================================
// 6. 会话列表多选模式勾选与批量移入回收站（#3338）
// =========================================================================
test('6. 多选模式：进入后普通左键即可多选，确认后批量移入最近删除，Esc 退出多选模式', async () => {
  const listeners = new Map();
  const docListeners = new Map();
  const makeRealRow = id => {
    const classes = new Set(['session-item']);
    const row = {
      dataset: { sessionId: id },
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle(c, on) { const v = on === undefined ? !classes.has(c) : !!on; if (v) classes.add(c); else classes.delete(c); },
        contains: c => classes.has(c),
      },
      closest: sel => (sel === '.session-item' ? row : null),
      focus() {},
      getClientRects: () => [{ width: 200, height: 30 }],
    };
    return row;
  };
  const rows = [makeRealRow('s1'), makeRealRow('s2'), makeRealRow('s3')];
  const listClasses = new Set();
  const listEl = {
    dataset: {},
    classList: {
      toggle(c, on) { if (on) listClasses.add(c); else listClasses.delete(c); },
      contains: c => listClasses.has(c),
    },
    contains: el => rows.includes(el),
    closest: () => null,
    querySelectorAll: sel => (sel === '.session-item.s2-multi' ? rows.filter(r => r.classList.contains('s2-multi')) : rows),
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
  };
  const doc = {
    body: { appendChild() {} },
    activeElement: null,
    defaultView: { setTimeout },
    querySelector: () => null,
    getElementById: () => null,
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
  };

  let lastMulti = [];
  const s2 = installSidebarS2({
    document: doc,
    listEl,
    withPeek: false,
    keys: false,
    onMultiChange: ids => { lastMulti = ids; },
  });

  // 默认态不在多选模式
  assert.equal(s2.isSelectMode(), false);
  // 进入多选模式并预选 s1
  s2.enterSelectMode('s1');
  assert.equal(s2.isSelectMode(), true);
  assert.equal(listClasses.has('s2-select-mode'), true);
  assert.deepEqual(s2.multi(), ['s1']);

  // 多选模式下普通左键点击 s2 即可追加选中（无需按 Ctrl）
  const pointerDown = listeners.get('pointerdown')[0];
  let stopped = false;
  pointerDown({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, target: rows[1], preventDefault() {}, stopImmediatePropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.deepEqual(s2.multi(), ['s1', 's2']);
  assert.deepEqual(lastMulti, ['s1', 's2']);

  // 批量删除：走二次确认 + delete-session { trash: true }
  const sessions = new Map([['s1', { id: 's1', title: '一' }], ['s2', { id: 's2', title: '二' }], ['s3', { id: 's3', title: '三' }]]);
  const deletedCalls = [];
  const batch = createSidebarBatchActions({
    document: doc,
    ipcRenderer: {
      invoke: async (ch, args) => { deletedCalls.push([ch, args]); return { ok: true }; },
    },
    getSessions: () => sessions,
    getMeetings: () => ({}),
    listEl,
    getSelected: () => s2.multi(),
    selectMany: ids => s2.selectMany(ids),
    clearSelection: () => s2.clearMulti(),
    dropSelection: ids => s2.dropMulti(ids),
    isSelectMode: () => s2.isSelectMode(),
    getVisibleIds: () => s2.visibleIds(),
    confirm: async () => true,
  });

  const res = await batch.deleteMany();
  assert.equal(res.deleted, 2);
  assert.deepEqual(deletedCalls, [
    ['delete-session', { sessionId: 's1', trash: true }],
    ['delete-session', { sessionId: 's2', trash: true }],
  ]);
  assert.equal(s2.isSelectMode(), false, '批量删除完成后自动退出多选模式');
  assert.deepEqual(s2.multi(), []);

  // 再次进入多选模式并按 Esc 退出
  s2.enterSelectMode();
  assert.equal(s2.isSelectMode(), true);
  docListeners.get('keydown')[0]({ key: 'Escape', defaultPrevented: false, target: rows[0] });
  assert.equal(s2.isSelectMode(), false);
  assert.equal(listClasses.has('s2-select-mode'), false);
});

// =========================================================================
// 7. 源码结构核验：清爽模式/技能页返回入口、左侧目录右键新建、文件边界零越界
// =========================================================================
test('7. 清爽模式与技能页返回对话按钮、左侧目录右键新建会话接线完备', () => {
  const skillSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'skill-plaza-page.js'), 'utf8');
  assert.match(skillSrc, /data-spz="back"/);
  assert.match(skillSrc, /返回对话/);

  const cleanSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'clean-paper-view.js'), 'utf8');
  assert.match(cleanSrc, /#cp-back-chat/);
  assert.match(cleanSrc, /返回对话/);
  assert.match(cleanSrc, /INJECTED = [^;]*#cp-back-chat/, '切回经典时同步清理返回按钮，保持零残留');

  const listSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'session-list-renderer.js'), 'utf8');
  assert.match(listSrc, /在此目录新建会话/);
  assert.match(listSrc, /auto-group-new-session/);
  assert.match(listSrc, /folder-new-session/);
  assert.match(listSrc, /s2-batch-select/);

  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.match(htmlSrc, /data-action="never-archive"/);
  assert.match(htmlSrc, /data-action="batch-select"/);
  assert.match(htmlSrc, /id="cfg-workspace-root-clear"/);
});

// =========================================================================
// 8. [P0-1 回归] 首读未返回前 350ms 内打字绝不被 native-draft:read 回包覆写吞字
// =========================================================================
test('8. [P0-1] 打开会话 350ms 内打字同步置位 changedBeforeRead，首读回包不吞字且最终落盘新草稿', async () => {
  let resolveRead = null;
  const savedTexts = [];
  const ipcCalls = [];
  let boxText = '';
  let restoreCalls = 0;

  const debouncer = createComposerDraftDebouncer({
    delayMs: 350,
    save: (_sid, box) => {
      controller.change(box.text, { immediate: true });
    },
  });

  const controller = createNativeDraftController({
    sessionId: 's-p01',
    debounceMs: 350,
    invoke: (ch, req) => {
      ipcCalls.push([ch, req]);
      if (ch === 'native-draft:read') {
        return new Promise(resolve => { resolveRead = resolve; });
      }
      if (ch === 'native-draft:save') {
        savedTexts.push(req.text);
        return Promise.resolve({ ok: true, record: { revision: req.revision + 1, text: req.text } });
      }
      return Promise.resolve({ ok: true });
    },
    onRestore(text) {
      if (debouncer.hasPending('s-p01')) return;
      restoreCalls += 1;
      boxText = text;
    },
  });

  // 模拟 renderer.js input 接线：首读 state.current 未就绪前直走 saveFloatingInputDraft（仅同步通知控制器，不发 IPC）
  const simulateInput = nextText => {
    boxText = nextText;
    if (!controller.state.current) {
      debouncer.cancel('s-p01');
      controller.change(boxText);
    } else {
      debouncer.schedule('s-p01', { text: boxText });
    }
  };

  // 打开会话后 10ms（远小于 350ms，且 native-draft:read 尚未返回）用户输入「新草稿」
  simulateInput('新');
  simulateInput('新草');
  simulateInput('新草稿');

  // 首读返回前不应发出任何 native-draft:save IPC
  assert.equal(ipcCalls.filter(c => c[0] === 'native-draft:save').length, 0);

  // 50ms 后首读返回空草稿（上次发送清空后的状态）：绝不能覆写输入框
  await new Promise(r => setTimeout(r, 50));
  resolveRead({ ok: true, record: { revision: 1, text: '' } });
  await controller.ready;
  await controller.flush();

  assert.equal(restoreCalls, 0, '首读前已输入，不应触发 onRestore 覆写输入框');
  assert.equal(boxText, '新草稿', '输入框保持用户新输入不被吞字');
  assert.deepEqual(savedTexts, ['新草稿'], '最终落盘保存的是「新草稿」');

  // 验证第二道防线：即使有 pending 防抖输入期间触发 onRestore，也跳过覆写
  debouncer.schedule('s-p01', { text: '防抖中的新文字' });
  boxText = '防抖中的新文字';
  controller.attach({
    onRestore(text) {
      if (debouncer.hasPending('s-p01')) return;
      restoreCalls += 1;
      boxText = text;
    },
  });
  assert.equal(boxText, '防抖中的新文字', 'pending 防抖存在时 onRestore 不得覆写输入框');
  debouncer.cancelAll();

  // 验证 renderer.js 真实接线两道防线都在位
  const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(rendererSrc, /if \(composerDraftDebouncer\.hasPending\(sessionId\)\) return;/);
  assert.match(rendererSrc, /!draftCtl\?\.state\?\.current/);
});

// =========================================================================
// 9. [P0-2 回归] hub:flush-workscene 等草稿落盘后再发 done；切页/隐藏/分屏前 flush
// =========================================================================
test('9. [P0-2] hub:flush-workscene 两条分支均等待防抖草稿落盘后才回执 done，且切页/分屏先刷盘', async () => {
  const rendererPath = path.join(__dirname, '..', 'renderer', 'renderer.js');
  const rendererSrc = fs.readFileSync(rendererPath, 'utf8');

  // 1) 在独立 VM 中跑真实的 hub:flush-workscene 片段 + 真实防抖器与草稿控制器
  const start = rendererSrc.indexOf('const PERSIST_DELAY_MS =');
  const end = rendererSrc.indexOf('const restartController', start);
  assert.ok(start >= 0 && end > start);

  let saveResolve = null;
  const events = [];
  const savedDrafts = [];
  const listeners = new Map();
  const inputBox = { text: '关窗前 100ms 敲的最后一句', isConnected: true, getClientRects: () => [{ width: 200, height: 30 }] };
  const nativeDraftControllers = new Map();
  const ctl = createNativeDraftController({
    sessionId: 's-close',
    debounceMs: 350,
    invoke: (ch, req) => {
      if (ch === 'native-draft:read') return Promise.resolve({ ok: true, record: { revision: 1, text: '' } });
      if (ch === 'native-draft:save') {
        events.push(`save:start:${req.text}`);
        return new Promise(resolve => {
          saveResolve = () => {
            savedDrafts.push(req.text);
            events.push(`save:done:${req.text}`);
            resolve({ ok: true, record: { revision: req.revision + 1, text: req.text } });
          };
        });
      }
      return Promise.resolve({ ok: true });
    },
  });
  await ctl.ready;
  nativeDraftControllers.set('s-close', ctl);

  const composerDraftDebouncer = createComposerDraftDebouncer({
    delayMs: 350,
    save: (sid, box) => {
      nativeDraftControllers.get(sid)?.change(box.text, { immediate: true });
    },
  });

  const flushAllComposerDraftsAsync = (timeoutMs = 800) => {
    composerDraftDebouncer.flushAll();
    const controllers = [...nativeDraftControllers.values()];
    if (!controllers.length) return null;
    const all = Promise.allSettled(controllers.map(c => c.flush()));
    return new Promise(resolve => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(finish, timeoutMs);
      all.then(finish, finish);
    });
  };

  const context = {
    sessions: new Map([['s-close', { id: 's-close', hubId: 's-close', kind: 'claude', title: 'close', cwd: 'C:\\w', lastMessageTime: 1 }]]),
    meetings: {},
    window: {},
    require: createRequire(rendererPath),
    console,
    isAiKind: require('../core/ai-kinds').isAiKind,
    claudeSessionAccountMeta: require('../core/session-capabilities').claudeSessionAccountMeta,
    Date,
    setTimeout,
    clearTimeout,
    flushAllComposerDraftsAsync,
    ipcRenderer: {
      on: (name, fn) => listeners.set(name, fn),
      send: (ch, ...args) => { events.push(`ipc:${ch}:${args[0] ?? ''}`); },
      invoke: () => Promise.resolve({ ok: true }),
    },
  };
  vm.createContext(context);
  vm.runInContext(rendererSrc.slice(start, end), context);
  vm.runInContext('dormantHydration.run([], {}); dormantMeetingHydration.run([], {})', context);

  // 非 strict（关窗优雅退出）：防抖中尚未触发 350ms 定时器，立即收到 hub:flush-workscene
  composerDraftDebouncer.schedule('s-close', inputBox);
  assert.equal(composerDraftDebouncer.hasPending('s-close'), true);
  listeners.get('hub:flush-workscene')(null, { requestId: 'req-non-strict', strict: false });

  await new Promise(r => setTimeout(r, 20));
  assert.equal(composerDraftDebouncer.hasPending('s-close'), false, 'hub:flush-workscene 同步刷出了防抖草稿');
  assert.equal(typeof saveResolve, 'function', '已发起 native-draft:save');
  assert.equal(events.some(e => e.includes('hub:flush-workscene:done')), false, '草稿尚未落盘前不得提前发送 done');

  saveResolve();
  saveResolve = null;
  await new Promise(r => setTimeout(r, 20));
  const saveDoneIdx = events.indexOf('save:done:关窗前 100ms 敲的最后一句');
  const doneIdx = events.indexOf('ipc:hub:flush-workscene:done:req-non-strict');
  assert.ok(saveDoneIdx >= 0 && doneIdx > saveDoneIdx, '草稿落盘完成后才发 hub:flush-workscene:done');

  // strict（重启保存）：同样先等防抖草稿落盘
  inputBox.text = '重启前最后一句';
  composerDraftDebouncer.schedule('s-close', inputBox);
  listeners.get('hub:flush-workscene')(null, { requestId: 'req-strict', strict: true });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(typeof saveResolve, 'function');
  assert.equal(events.some(e => e.includes('req-strict')), false, 'strict 模式下草稿落盘前不得发 done');
  saveResolve();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(savedDrafts, ['关窗前 100ms 敲的最后一句', '重启前最后一句']);
  assert.ok(events.includes('ipc:hub:flush-workscene:done:req-strict'));

  // 2) fullpage-hide.hideOtherFullPages 在隐藏其他全屏页之前先调用 __hubFlushComposerDrafts
  const order = [];
  const fakeWin = {
    __hubFlushComposerDrafts: () => order.push('flush'),
    __skillPlazaHide: () => order.push('hide-skill'),
  };
  require('../renderer/fullpage-hide').hideOtherFullPages(fakeWin);
  assert.deepEqual(order, ['flush', 'hide-skill'], '切全屏页前必须先刷盘草稿');

  // 3) 校验 renderer.js 关键入口均接入 flushAllComposerDraftsNow
  assert.match(rendererSrc, /async function selectSession[\s\S]{0,200}flushAllComposerDraftsNow\(\);/);
  assert.match(rendererSrc, /function escapeToHome\(\)[\s\S]{0,200}flushAllComposerDraftsNow\(\);/);
  assert.match(rendererSrc, /beforeOpen:\s*\(\)\s*=>\s*\{\s*flushAllComposerDraftsNow\(\);/);
  assert.match(rendererSrc, /visibilitychange[\s\S]{0,80}document\.hidden[\s\S]{0,80}flushAllComposerDraftsNow\(\)/);
  const splitSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'session-split.js'), 'utf8');
  assert.match(splitSrc, /async function setLayout[\s\S]{0,120}__hubFlushComposerDrafts/);
  assert.match(splitSrc, /async function route[\s\S]{0,120}__hubFlushComposerDrafts/);
});

// =========================================================================
// 10. [P0-3 回归] groupchat:read-tool-result 强制主窗口 mainFrame + 防符号链接越界
// =========================================================================
test('10. [P0-3] 非主帧调用 groupchat:read-tool-result 必拒；符号链接/目录联接指向目录外必拒', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gc-sec-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gc-outside-'));
  try {
    const meetingId = 'mt_sec_1';
    const refId = 'tool-1-0123456789abcdef';
    const sidecarDir = groupToolCompact.toolOutputsDir(dir, meetingId);
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, `${refId}.txt`), 'LEGIT_TOOL_OUTPUT', 'utf8');

    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_DATA', 'utf8');

    // 1) 未传 fromMainWindowFrame -> 一律拒绝
    const handlersNoGuard = new Map();
    registerGroupchatQueryIpc(
      { handle: (ch, fn) => handlersNoGuard.set(ch, fn) },
      { getHubDataDir: () => dir, groupchat: {}, transcriptTap: {} }
    );
    assert.throws(
      () => handlersNoGuard.get('groupchat:read-tool-result')(null, { source: groupToolCompact.REF_SOURCE, meetingId, refId }),
      /仅主窗口允许/
    );

    // 2) 传入 fromMainWindowFrame，伪造子帧/弹窗事件必拒，主帧放行
    const mainEvent = { sender: 'main', senderFrame: 'main-frame' };
    const subFrameEvent = { sender: 'main', senderFrame: 'webview-subframe' };
    const otherWindowEvent = { sender: 'popup', senderFrame: 'popup-frame' };
    const handlers = new Map();
    registerGroupchatQueryIpc(
      { handle: (ch, fn) => handlers.set(ch, fn) },
      { getHubDataDir: () => dir, groupchat: {}, transcriptTap: {}, fromMainWindowFrame: ev => ev === mainEvent }
    );
    const readHandler = handlers.get('groupchat:read-tool-result');
    assert.throws(() => readHandler(subFrameEvent, { source: groupToolCompact.REF_SOURCE, meetingId, refId }), /仅主窗口允许/);
    assert.throws(() => readHandler(otherWindowEvent, { source: groupToolCompact.REF_SOURCE, meetingId, refId }), /仅主窗口允许/);
    assert.equal(readHandler(mainEvent, { source: groupToolCompact.REF_SOURCE, meetingId, refId }), 'LEGIT_TOOL_OUTPUT');

    // 3) 目录联接（Windows 免管理员可建 junction）把 <meetingId>-tool-outputs 指向目录外 -> 必拒
    const junctionMeetingId = 'mt_sec_junction';
    const junctionDir = groupToolCompact.toolOutputsDir(dir, junctionMeetingId);
    fs.symlinkSync(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => groupToolCompact.readGroupToolOutput(dir, { source: groupToolCompact.REF_SOURCE, meetingId: junctionMeetingId, refId: 'secret' }),
      /拒绝越界|拒绝读取/
    );

    // 4) 文件符号链接（若当前系统允许创建）指向目录外文件 -> 必拒
    const fileLinkPath = path.join(sidecarDir, 'link-escape.txt');
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(secretFile, fileLinkPath, 'file');
      fileSymlinkCreated = true;
    } catch { /* Windows 无开发者模式时跳过文件级软链，上面 junction 已覆盖真实路径越界 */ }
    if (fileSymlinkCreated) {
      assert.throws(
        () => groupToolCompact.readGroupToolOutput(dir, { source: groupToolCompact.REF_SOURCE, meetingId, refId: 'link-escape' }),
        /符号链接|拒绝越界/
      );
    }

    // 5) 确认 main.js 已将 fromMainWindowFrame 传入 registerGroupchatQueryIpc
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.match(mainSrc, /registerGroupchatQueryIpc\(ipcMain,\s*\{[\s\S]{0,250}fromMainWindowFrame/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 11. [P1-1 回归] 删群进「最近删除」备份工具输出侧车，恢复后「查看全文」完好无损
// =========================================================================
test('11. [P1-1] 群聊删入最近删除同步备份工具输出侧车，原目录清理后恢复仍可读回全文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gc-trash-sidecar-'));
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  const prevAiDir = process.env.AI_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  process.env.AI_HUB_DATA_DIR = dir;
  try {
    fs.mkdirSync(path.join(dir, 'meetings'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'arena-prompts'), { recursive: true });

    const meetingId = 'mt_trash_sidecar';
    const subSid = 'sub_member_1';
    const meeting = { id: meetingId, title: '侧车回收恢复群', subSessions: [subSid], groupChat: true };
    fs.writeFileSync(path.join(dir, 'meetings', `${meetingId}.json`), JSON.stringify(meeting), 'utf8');
    fs.writeFileSync(path.join(dir, 'sessions', `${subSid}.json`), JSON.stringify({ id: subSid, hubId: subSid, title: '成员1' }), 'utf8');

    const orch = getOrchestrator(dir, meetingId);
    orch.state.attempts['att-trash'] = { attemptId: 'att-trash', status: 'completed', providerTurnId: 'pt-trash' };
    const hugeOutput = 'TRASH_HEAD_' + 'Z'.repeat(200000) + '_TRASH_TAIL_END';
    orch.recordDisplayMessages('att-trash', [{
      id: 'msg-trash-1',
      text: '大日志',
      phase: 'activity',
      providerTurnId: 'pt-trash',
      toolCalls: [{ id: 'tool-trash-big', name: 'Bash', input: { cmd: 'cat log' }, output: hugeOutput, status: 'completed' }],
    }]);
    const ref = orch.state.displayMessagesByAttempt['att-trash'][0].toolCalls[0].resultRef;
    assert.ok(ref?.refId);
    const sidecarDir = groupToolCompact.toolOutputsDir(dir, meetingId);
    assert.equal(fs.existsSync(path.join(sidecarDir, `${ref.refId}.txt`)), true);

    // 注册真实 meeting-handlers IPC
    const { registerMeetingIpc } = require('../main/ipc/meeting-handlers');
    const handlers = new Map();
    let activeMeeting = meeting;
    registerMeetingIpc(
      { handle: (ch, fn) => handlers.set(ch, fn), on() {} },
      {
        getHubDataDir: () => dir,
        meetingManager: {
          getMeeting: id => (id === meetingId ? activeMeeting : null),
          closeMeeting: id => {
            if (id !== meetingId || !activeMeeting) return false;
            const subs = activeMeeting.subSessions;
            activeMeeting = null;
            try { fs.unlinkSync(path.join(dir, 'meetings', `${meetingId}.json`)); } catch {}
            return subs;
          },
        },
        sessionManager: {
          getSession: () => null,
          closeSession() {},
          _openOwners: () => ({ editSessions: (_ids, fn) => fn() }),
        },
        sessionStore: {
          flushDirty: async () => {},
          flushDirtySync() {},
          loadSessionFile: () => ({ title: '成员1' }),
          deleteSessionFile: sid => { try { fs.unlinkSync(path.join(dir, 'sessions', `${sid}.json`)); } catch {} },
          cancelDirty() {},
        },
        stateStore: {
          markRemovedSession() {},
          markRemovedMeeting() {},
          unmarkRemoved() {},
        },
        groupchat: require('../core/group-chat-orchestrator'),
        sendToRenderer() {},
        broadcastSessions() {},
      }
    );

    // 1) 确认删除群聊进回收站
    const closeRes = await handlers.get('close-meeting')(null, meetingId, { confirmed: true });
    assert.notEqual(closeRes, false);
    assert.equal(closeRes?.ok === false, false);
    // 确认原侧车目录已被 cleanup 删除
    assert.equal(fs.existsSync(sidecarDir), false, '删群后原工具输出侧车目录应被清理');

    // 2) 查「最近删除」清单，确认包含侧车 .txt 文件
    const listRes = await handlers.get('meeting-trash:list')();
    assert.equal(listRes.ok, true);
    const entry = listRes.items.find(it => it.meetingId === meetingId);
    assert.ok(entry, '回收站应记录被删群聊');
    assert.ok(
      entry.files.some(rel => rel.replace(/\\/g, '/').endsWith(`arena-prompts/${meetingId}-tool-outputs/${ref.refId}.txt`)),
      `回收站清单应包含工具输出侧车文件，实际：${JSON.stringify(entry.files)}`
    );

    // 3) 从回收站恢复，确认「查看全文」完好读回原始 200KB 内容
    const restoreRes = await handlers.get('meeting-trash:restore')(null, entry.id);
    assert.equal(restoreRes.ok, true, `恢复应成功：${JSON.stringify(restoreRes)}`);
    assert.equal(groupToolCompact.readGroupToolOutput(dir, ref), hugeOutput, '恢复后按需读回工具全文应与原文完全一致');
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
    if (prevAiDir === undefined) delete process.env.AI_HUB_DATA_DIR; else process.env.AI_HUB_DATA_DIR = prevAiDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 12. [P1-2 回归] 清爽模式「← 返回对话」可关闭文件库、统一搜索与非公司版账号中心等全部面板
// =========================================================================
test('12. [P1-2] __hubReturnToConversation 统一调用 fullpage-hide 与 4 面板 close，覆盖文件库/统一搜索/账号中心', () => {
  const rendererPath = path.join(__dirname, '..', 'renderer', 'renderer.js');
  const rendererSrc = fs.readFileSync(rendererPath, 'utf8');
  const start = rendererSrc.indexOf('window.__hubReturnToConversation = () => {');
  const end = rendererSrc.indexOf('\n// --- Context menus ---', start);
  assert.ok(start >= 0 && end > start, '找到 __hubReturnToConversation 定义');

  const closed = [];
  const fakeWindow = {
    hubWorkspaces: { close: () => closed.push('hubWorkspaces') },
    __fileLibraryHide: () => closed.push('fileLibrary'),
    __unisearchPageHide: () => closed.push('unisearch'),
    __skillPlazaHide: () => closed.push('skillPlaza'),
    __companyAssistantHide: () => closed.push('companyAssistant'),
  };
  const fakeMrp = { style: { display: '' } };
  const fakeTerminalPanel = { style: { display: 'none' }, classList: { remove(c) { closed.push(`remove:${c}`); } } };
  const ctx = {
    window: fakeWindow,
    document: { getElementById: id => (id === 'meeting-room-panel' ? fakeMrp : null) },
    require: createRequire(rendererPath),
    flushAllComposerDraftsNow: () => closed.push('flushDrafts'),
    memoryPanel: { close: () => closed.push('memoryPanel') },
    capabilityPanel: { close: () => closed.push('capabilityPanel') },
    memoPanel: { close: () => closed.push('memoPanel') },
    accountCenterPanel: { close: () => closed.push('accountCenterPanel') },
    fileManagerPanel: { close: () => closed.push('fileManagerPanel') },
    setShellNavActive: v => closed.push(`nav:${v}`),
    activeSessionId: 's-active',
    sessions: new Map([['s-active', { id: 's-active' }]]),
    activeMeetingId: null,
    meetings: {},
    terminalPanelEl: fakeTerminalPanel,
    sessionSplit: { sync: () => closed.push('splitSync') },
    scheduleAppToolbarRefresh: () => closed.push('toolbarRefresh'),
    focusSessionComposer: id => closed.push(`focus:${id}`),
    btnHome: null,
  };
  vm.createContext(ctx);
  vm.runInContext(rendererSrc.slice(start, end), ctx);

  const dest = fakeWindow.__hubReturnToConversation();
  assert.equal(dest, 'session');
  for (const expected of [
    'flushDrafts', 'hubWorkspaces', 'fileLibrary', 'unisearch', 'skillPlaza',
    'companyAssistant', 'memoryPanel', 'capabilityPanel', 'memoPanel', 'accountCenterPanel',
    'focus:s-active',
  ]) {
    assert.ok(closed.includes(expected), `应关闭/执行 ${expected}，实际：${JSON.stringify(closed)}`);
  }
});

// =========================================================================
// 13. [P1-3 回归] 多选模式切「助理」页签自动退出 selectMode，会话点击不再被截断
// =========================================================================
test('13. [P1-3] 进入多选模式后触发 sidebar-tab-change 自动退出 selectMode 且会话可正常点击', () => {
  const { createSessionListRenderer } = require('../renderer/session-list-renderer');
  const docListeners = new Map();
  const listListeners = new Map();
  const listClasses = new Set();
  const mkNode = (tag = 'div') => {
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      className: '',
      classList: {
        add(c) { classes.add(c); node.className = [...classes].join(' '); },
        remove(c) { classes.delete(c); node.className = [...classes].join(' '); },
        toggle(c, on) { const v = on === undefined ? !classes.has(c) : !!on; if (v) classes.add(c); else classes.delete(c); node.className = [...classes].join(' '); },
        contains: c => classes.has(c),
      },
      setAttribute(k, v) { this[k] = String(v); },
      addEventListener() {},
      appendChild(c) { this.children.push(c); return c; },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 30 }),
      get innerHTML() { return this._html || ''; },
      set innerHTML(v) { this._html = v; this.children = []; },
    };
    return node;
  };
  const assistantRow = {
    dataset: { sessionId: 's-bg' },
    classList: { add() {}, remove() {}, contains: () => false },
    closest: sel => (sel === '.session-item' ? assistantRow : null),
  };
  const listEl = {
    dataset: {},
    children: [],
    style: { setProperty() {} },
    classList: {
      add: c => listClasses.add(c),
      remove: c => listClasses.delete(c),
      toggle: (c, on) => (on ? listClasses.add(c) : listClasses.delete(c)),
      contains: c => listClasses.has(c),
    },
    contains: el => el === assistantRow,
    closest: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { if (!listListeners.has(type)) listListeners.set(type, []); listListeners.get(type).push(fn); },
    appendChild(c) { this.children.push(c); return c; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 240, height: 600 }),
    set innerHTML(v) { this._html = v; this.children = []; },
    get innerHTML() { return this._html || ''; },
  };
  const doc = {
    body: mkNode('body'),
    head: mkNode('head'),
    documentElement: mkNode('html'),
    activeElement: null,
    defaultView: { setTimeout },
    createElement: mkNode,
    getElementById: () => null,
    querySelector: () => null,
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
  };
  const multiChanges = [];
  const renderer = createSessionListRenderer({
    document: doc,
    localStorage: makeMemoryStorage(),
    sessionListEl: listEl,
    sidebarS2: true,
    layoutV3: true,
    getSessions: () => new Map([['s-bg', { id: 's-bg', kind: 'codeagent', title: '助理会话', status: 'idle', lastMessageTime: Date.now() }]]),
    getMeetings: () => ({}),
    getActiveSessionId: () => null,
    getActiveMeetingId: () => null,
    isAiKind: () => true,
    modelShort: () => '',
    modelClass: () => '',
    escapeHtml,
    formatTime: () => '刚刚',
    pctClass: () => '',
    sessionBurnRate: () => null,
    selectSession() {},
    selectMeeting() {},
    openContextMenu() {},
    onMultiChange: ids => multiChanges.push(ids),
  });

  // 进入多选模式（0 项已选的边界场景，也是原 bug 触发条件）
  renderer.enterSelectMode();
  assert.equal(renderer.isSelectMode(), true);
  assert.equal(listClasses.has('s2-select-mode'), true);

  // 切换到「助理」页签 -> 触发 sidebar-tab-change
  for (const fn of docListeners.get('sidebar-tab-change') || []) fn({ detail: { tab: 'assistant' } });

  assert.equal(renderer.isSelectMode(), false, '切换页签后必须退出多选模式');
  assert.equal(listClasses.has('s2-select-mode'), false, '侧栏应移除 s2-select-mode 样式类');

  // 切到「助理」页签后普通左键点击会话行，捕获阶段不再截断点击
  let prevented = false;
  let stopped = false;
  for (const fn of listListeners.get('pointerdown') || []) {
    fn({
      button: 0, ctrlKey: false, metaKey: false, shiftKey: false,
      target: assistantRow,
      preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; },
    });
  }
  assert.equal(prevented, false, '退出多选模式后左键点击不应被 preventDefault');
  assert.equal(stopped, false, '退出多选模式后左键点击不应被 stopImmediatePropagation');
});
