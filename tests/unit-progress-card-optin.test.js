'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createProgressCardService,
  POLL_MS,
  IDLE_POLL_MS,
  SETTINGS_FILE,
} = require('../main/progress-card-service');

function tmpDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pg-' + tag + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedSessionWithStaleCard(dir, cardAgeMs = 50 * 60 * 1000) {
  const cardPath = path.join(dir, '20261210-进展卡-测试.md');
  fs.writeFileSync(cardPath, '# 进展卡\n\n## 给用户看\n- 状态：顺利\n- 一句话：正在跑任务\n', 'utf8');
  const oldTime = new Date(Date.now() - cardAgeMs);
  fs.utimesSync(cardPath, oldTime, oldTime);

  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const writeEvent = JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Write', input: { file_path: cardPath } }],
    },
  });
  fs.writeFileSync(transcriptPath, writeEvent + '\n', 'utf8');
  return {
    id: 'sess-1',
    title: '长任务',
    kind: 'claude',
    status: 'idle',
    cwd: dir,
    transcriptPath,
  };
}

test('包4#8 视图未开轮询降到 60 秒，打开视图切回 15 秒并立即刷新', t => {
  const dir = tmpDir(t, 'poll');
  const origSetInterval = global.setInterval;
  const intervals = [];
  global.setInterval = (fn, ms, ...rest) => {
    intervals.push(ms);
    return origSetInterval(fn, ms, ...rest);
  };
  t.after(() => { global.setInterval = origSetInterval; });

  const handlers = { handle: {}, on: {} };
  const ipcMain = {
    handle: (ch, fn) => { handlers.handle[ch] = fn; },
    on: (ch, fn) => { handlers.on[ch] = fn; },
  };

  const svc = createProgressCardService({
    dataDir: dir,
    getSessions: () => [],
    summarize: async () => '代写内容',
  });
  t.after(() => svc.stop());
  svc.registerIpc(ipcMain);

  svc.start();
  assert.equal(svc.isViewOpen(), false);
  assert.equal(svc._activePollMs(), IDLE_POLL_MS);
  assert.deepEqual(intervals, [IDLE_POLL_MS], '视图未开时默认 60 秒轮询');

  // 打开进展视图 → 切 15 秒
  handlers.on['progress-cards:view-open']({}, true);
  assert.equal(svc.isViewOpen(), true);
  assert.equal(svc._activePollMs(), POLL_MS);
  assert.deepEqual(intervals, [IDLE_POLL_MS, POLL_MS]);

  // 关闭进展视图 → 回到 60 秒
  handlers.on['progress-cards:view-open']({}, false);
  assert.equal(svc.isViewOpen(), false);
  assert.equal(svc._activePollMs(), IDLE_POLL_MS);
  assert.deepEqual(intervals, [IDLE_POLL_MS, POLL_MS, IDLE_POLL_MS]);
});

test('包4#8 关闭态与开关规则：新装默认关且 0 次代写；开启后代写恢复；重启持久化不翻回', async t => {
  const dir = tmpDir(t, 'fresh');
  const session = seedSessionWithStaleCard(dir);
  let summarizeCalls = 0;

  const svc = createProgressCardService({
    dataDir: dir,
    getSessions: () => [session],
    summarize: async () => { summarizeCalls += 1; return '系统代写的一句现状'; },
    isCompany: () => false,
    hasHistory: () => false,
  });
  svc.setRunning([session.id]);

  // 新装默认关
  assert.equal(svc.isGhostwriteEnabled(), false);
  assert.equal(fs.existsSync(path.join(dir, SETTINGS_FILE)), true);
  await svc.tick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(summarizeCalls, 0, '新装默认关时超过 40 分钟未更新也不调用代写');

  // 即使之后写出了 state.json，重启后仍读持久化开关，保持关闭
  fs.writeFileSync(path.join(dir, 'state.json'), '{}');
  const restarted = createProgressCardService({
    dataDir: dir,
    getSessions: () => [session],
    summarize: async () => { summarizeCalls += 1; return '系统代写的一句现状'; },
    isCompany: () => false,
    hasHistory: () => true,
  });
  assert.equal(restarted.isGhostwriteEnabled(), false, '重启后继续保持关闭');

  // 用户手动打开开关后，40 分钟未更新触发代写
  restarted.setRunning([session.id]);
  restarted.setGhostwriteEnabled(true);
  await restarted.tick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(summarizeCalls, 1, '开启开关后正常触发代写');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, SETTINGS_FILE), 'utf8'));
  assert.equal(persisted.ghostwriteEnabled, true);
  assert.equal(persisted.ghostwriteEverTriggered, true);
});

test('包4#8 老用户升级规则：非公司版无判据保持原样（开）；公司版按是否配置过决定', async t => {
  // 1) 非公司版老用户：无历史触发判据 → 保持开
  const dirHome = tmpDir(t, 'upg-home');
  fs.writeFileSync(path.join(dirHome, 'state.json'), '{}');
  const session = seedSessionWithStaleCard(dirHome);
  let homeCalls = 0;
  const homeSvc = createProgressCardService({
    dataDir: dirHome,
    getSessions: () => [session],
    summarize: async () => { homeCalls += 1; return '老用户代写'; },
    isCompany: () => false,
    hasHistory: () => true,
  });
  assert.equal(homeSvc.isGhostwriteEnabled(), true, '非公司版升级用户找不到触发判据时保持原样');
  homeSvc.setRunning([session.id]);
  await homeSvc.tick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(homeCalls, 1);

  // 2) 公司版老用户未配置过 progress 后端 → 从未触发过 → 关闭
  const dirCorpOff = tmpDir(t, 'upg-corp-off');
  fs.writeFileSync(path.join(dirCorpOff, 'state.json'), '{}');
  const corpOff = createProgressCardService({
    dataDir: dirCorpOff,
    getSessions: () => [],
    summarize: async () => 'x',
    isCompany: () => true,
    hasHistory: () => true,
    companyConfigured: () => false,
  });
  assert.equal(corpOff.isGhostwriteEnabled(), false, '公司版从未配过进展卡后端的老用户自动关');

  // 3) 公司版老用户配置过 progress 后端 → 保持开
  const dirCorpOn = tmpDir(t, 'upg-corp-on');
  fs.writeFileSync(path.join(dirCorpOn, 'state.json'), '{}');
  const corpOn = createProgressCardService({
    dataDir: dirCorpOn,
    getSessions: () => [],
    summarize: async () => 'x',
    isCompany: () => true,
    hasHistory: () => true,
    companyConfigured: () => true,
  });
  assert.equal(corpOn.isGhostwriteEnabled(), true, '公司版曾显式配过进展卡后端的老用户保持开');
});

test('包4#8 M3：会话顶部进展条可见也上报 view-open=true 保持 15s 刷新，切走/隐藏后才降频 60s', async () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'progress-view.js'), 'utf8');

  const makeEl = (id = '') => {
    const classes = new Set();
    const listeners = {};
    const node = {
      id,
      isConnected: true,
      hidden: true,
      innerHTML: '',
      textContent: '',
      offsetHeight: 32,
      style: { display: '', setProperty() {} },
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: c => classes.has(c),
      },
      setAttribute() {},
      removeAttribute() {},
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild: () => {},
      contains: () => false,
    };
    return node;
  };

  const els = {
    'progress-panel': makeEl('progress-panel'),
    'session-progress-strip': makeEl('session-progress-strip'),
    'terminal-panel': makeEl('terminal-panel'),
  };
  const boardSub = makeEl('pg-subtitle');
  const boardCols = makeEl('pg-cols');
  els['progress-panel'].querySelector = sel => (sel === '#pg-subtitle' ? boardSub : sel === '#pg-cols' ? boardCols : null);
  els['terminal-panel'].style.display = 'flex';

  const docListeners = {};
  const document = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    getElementById: id => els[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => makeEl(tag),
    addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
  };

  const ipcListeners = {};
  const viewOpenEvents = [];
  const intervals = [];
  const ipcRenderer = {
    send: (ch, val) => { if (ch === 'progress-cards:view-open') viewOpenEvents.push(val); },
    invoke: async ch => (ch === 'progress-cards:get' ? { ok: true, cards: [], ghostwriteEnabled: false } : { ok: true }),
    on: (ch, fn) => { (ipcListeners[ch] ||= []).push(fn); },
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    document,
    window: { getSelection: () => null },
    localStorage: { getItem: () => '{}', setItem() {} },
    activeSessionId: 's-with-card',
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    require: id => {
      if (id === 'electron') return { ipcRenderer, shell: { openPath: async () => {}, showItemInFolder: () => {} } };
      if (id === '../core/session-runtime-truth.js') return { getSessionRuntimeTruth: () => ({ state: 'idle' }) };
      // 包5#1：周期任务改走 visibleInterval（看不见时撤定时器）；这里只验上报逻辑，直接落到普通定时器。
      if (id === './visible-interval.js') return { visibleInterval: (fn, ms) => sandbox.setInterval(fn, ms) };
      throw new Error('unexpected require: ' + id);
    },
  };
  vm.runInNewContext(src, sandbox, { filename: 'renderer/progress-view.js' });
  await new Promise(r => setImmediate(r));

  // 初始无卡且大页未开 → view-open=false
  assert.equal(viewOpenEvents.at(-1), false, '初始无卡且大页关闭时应报 false');

  // 1) 主进程推送当前会话 s-with-card 的进展卡（进展大页未开，但顶部进展条可见）→ 立刻报 true（15s）
  for (const fn of ipcListeners['progress-cards:changed'] || []) {
    fn({}, {
      cards: [{
        sessionId: 's-with-card',
        cardPath: '/tmp/card.md',
        mtimeMs: Date.now(),
        group: 'ok',
        plain: { status: '顺利', line: '正在执行' },
      }],
    });
  }
  assert.equal(els['session-progress-strip'].hidden, false, '顶部进展条应对当前有卡会话显示');
  assert.equal(viewOpenEvents.at(-1), true, '顶部进展条可见时即使大页未开也应报 view-open=true 保持 15s 刷新');

  // 2) 切换到没有进展卡的会话 s-no-card → 500ms 监测触发后报 false（降频 60s）
  const poll500 = intervals.find(x => x.ms === 500);
  assert.ok(poll500, '应存在 500ms 会话切换监测');
  sandbox.activeSessionId = 's-no-card';
  poll500.fn();
  assert.equal(els['session-progress-strip'].hidden, true);
  assert.equal(viewOpenEvents.at(-1), false, '切到无卡会话且大页关闭时应报 false');

  // 3) 切回有卡会话 → 报 true；窗口隐藏 → 报 false；恢复显示 → 报 true
  sandbox.activeSessionId = 's-with-card';
  poll500.fn();
  assert.equal(viewOpenEvents.at(-1), true, '切回有卡会话后应恢复 true');

  document.hidden = true;
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(viewOpenEvents.at(-1), false, '窗口最小化/隐藏时应报 false');

  document.hidden = false;
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(viewOpenEvents.at(-1), true, '窗口恢复前台后应报 true');

  // 4) 切到其他全屏页隐藏 terminal-panel（大页未开）→ 报 false；打开进展大页 → 报 true
  els['terminal-panel'].style.display = 'none';
  poll500.fn();
  assert.equal(viewOpenEvents.at(-1), false, '切到其他全屏页挡住进展条且大页未开时应报 false');

  sandbox.window.__progressShow();
  assert.equal(viewOpenEvents.at(-1), true, '打开进展大页后应报 true');
});
