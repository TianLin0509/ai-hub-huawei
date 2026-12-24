'use strict';
// Issue #121：公司助理的简报会话回答完成后，不再按「回答已完成」弹系统通知（正文是给程序读的 JSON）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { isDesktopNotificationReady } = require('../renderer/session-ready-notifier');
const { TITLES } = require('../core/company-assistant/session-titles');

const ready = extra => ({
  id: 's1', kind: 'codeagent', title: 'x', status: 'idle', unreadCount: 1,
  attentionState: 'reply-ready', runtimeState: 'completed', lastCompletedAt: Date.now(), ...extra,
});

test('简报会话（公司助理 · 简报）完成后不弹通知；普通会话、助理问答照旧', () => {
  assert.equal(isDesktopNotificationReady(ready({})), true, '夹具本身是「已完成、该弹」的状态');
  assert.equal(isDesktopNotificationReady(ready({ purpose: 'company-assistant', title: TITLES.brief })), false);
  assert.equal(isDesktopNotificationReady(ready({ purpose: 'company-assistant', title: TITLES.desk })), true, '助理问答照旧提醒');
  assert.equal(isDesktopNotificationReady(ready({ title: TITLES.brief })), true, '只认公司助理的简报会话，别的会话同名不受影响');
});

test('会议自己的理解、问答会话每轮答完不弹提醒（开会时几分钟一次，会越攒越多）', () => {
  assert.equal(isDesktopNotificationReady(ready({ purpose: 'company-assistant', title: '会议理解 · 周会', meetingLane: 'main' })), false);
});

test('服务端建会话用的标题与渲染端认的是同一份', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'core', 'company-assistant', 'service.js'), 'utf8');
  assert.match(src, /const \{ TITLES \} = require\('\.\/session-titles'\);/);
  assert.equal(TITLES.brief, '公司助理 · 简报');
});

// D12：Hub 在前台、用户正看着这个会话时，回答就在眼前，不弹桌面小卡；看别的会话或 Hub 在后台时照常弹。
test('桌面小卡：前台且正看着这个会话不弹；前台看别的会话、后台照常弹；跳过的一轮不影响之后别的会话', () => {
  const { createSessionReadyNotifier } = require('../renderer/session-ready-notifier');
  const sent = [];
  let list = [];
  let focused = true;
  let active = 'a';
  // 与 renderer.js 里接的 isViewing 同一判断：窗口聚焦且当前选中的就是它。
  const n = createSessionReadyNotifier({
    ipcRenderer: { send: (channel, p) => { assert.equal(channel, 'desktop-notification:show'); sent.push(p.sessionId); } },
    getSessions: () => list,
    isViewing: id => focused && id === active,
  });
  n.prime();
  let t = Date.now();
  const r = (id, extra = {}) => ready({ id, lastCompletedAt: ++t, ...extra });
  list = [r('a')];
  const first = n.scan();
  assert.equal(first.notified, false, '前台且正看着 a：不弹');
  assert.equal(first.viewing, 1);
  list = [r('a'), r('b')];
  assert.equal(n.scan().notified, true, '前台但 b 不是当前会话：弹');
  assert.deepEqual(sent, ['b']);
  focused = false;
  list = [r('a'), r('b'), r('c')];
  assert.equal(n.scan().notified, true, 'Hub 在后台：c 照常弹（前面跳过的 a 不吞掉后面的提醒）');
  assert.deepEqual(sent, ['b', 'c']);
  // a 读掉后又答完一轮，此时 Hub 在后台：照常弹。
  list = [r('b'), r('c')];
  n.scan();
  list = [r('a'), r('b'), r('c')];
  assert.equal(n.scan().notified, true, '后台时正看着的会话再答完：弹');
  assert.deepEqual(sent, ['b', 'c', 'a']);
  // 同一次扫描里正看着的会话被跳过，别的会话仍弹。
  focused = true; active = 'd';
  list = [r('a'), r('b'), r('c'), r('d'), r('e')];
  const mixed = n.scan();
  assert.equal(mixed.notified, true);
  assert.equal(mixed.newCount, 1);
  assert.deepEqual(sent, ['b', 'c', 'a', 'e']);
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/renderer.js'), 'utf8');
  // 在看判断抽成 isViewingSessionNow，桌面小卡与等你确认提示音（#206）共用。
  assert.match(src, /isViewing: id => isViewingSessionNow\(id\)/);
  assert.match(src, /isViewingSession\(id, \{/);
  assert.match(src, /hasFocus: document\.hasFocus\(\), visible: document\.visibilityState === 'visible', recentlyActive: userActivity\.recentlyActive\(\)/);
  assert.match(src, /conversationHidden: terminalPanelEl\.style\.display === 'none'/);
  assert.match(src, /activeSessionId, focusedSplitId: sessionSplit\?\.focusedId\?\.\(\)/);
});

test('D12 在看判断：近 2 分钟无键鼠操作算不在看；全屏预览遮住对话区算不在看', () => {
  const { isViewingSession, createActivityTracker, ACTIVITY_IDLE_MS } = require('../renderer/viewing-state');
  const base = { hasFocus: true, visible: true, recentlyActive: true, pageOpen: false, conversationHidden: false, activeSessionId: 'a', focusedSplitId: 'b' };
  assert.equal(isViewingSession('a', base), true);
  assert.equal(isViewingSession('b', base), true, '分屏聚焦的那一屏');
  assert.equal(isViewingSession('c', base), false);
  assert.equal(isViewingSession('a', { ...base, recentlyActive: false }), false, '人走开了：不算在看');
  assert.equal(isViewingSession('a', { ...base, conversationHidden: true }), false, '全屏预览遮住对话区：不算在看');
  assert.equal(isViewingSession('a', { ...base, hasFocus: false }), false);
  assert.equal(isViewingSession('a', { ...base, pageOpen: true }), false);

  let t = 10_000;
  const handlers = {};
  const target = { addEventListener: (name, fn) => { handlers[name] = fn; } };
  const tracker = createActivityTracker({ target, now: () => t });
  for (const name of ['keydown', 'mousedown', 'mousemove', 'wheel']) assert.equal(typeof handlers[name], 'function', name);
  assert.equal(tracker.recentlyActive(), true, '刚启动算在场');
  t += ACTIVITY_IDLE_MS - 1;
  assert.equal(tracker.recentlyActive(), true);
  t += 1;
  assert.equal(tracker.recentlyActive(), false, '超过 2 分钟没碰键鼠：不在看');
  handlers.mousemove();
  assert.equal(tracker.recentlyActive(), true, '动一下鼠标就恢复');
  const before = tracker.lastActivityAt();
  t += 200;
  handlers.mousemove();
  assert.equal(tracker.lastActivityAt(), before, '高频事件按节流只记一次');
});
