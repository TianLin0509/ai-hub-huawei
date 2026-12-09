'use strict';
// 群聊点「停止」的即时反馈（负责人 #689；真机 G10：点停止后 2 秒内界面没变化，用户/驱动连点，第二次停止把下一条也拦成「已取消」）。
// 点下的同一拍：停止按钮变忙、禁用、写「正在停止…」，正在回答的卡片写「正在停止…」；再点不重复发停止；主进程回话后按钮恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8').replace(/\r\n/g, '\n');
const fnSource = name => {
  let start = src.indexOf(`  function ${name}(`);
  if (start < 0) start = src.indexOf(`  async function ${name}(`);
  assert.ok(start >= 0, name);
  const end = src.indexOf('\n  }\n', start);
  return src.slice(start, end + 4);
};

function fakeDom() {
  const el = (text) => {
    const attrs = {}, classes = new Set();
    const strong = { textContent: text, dataset: {} };
    return { attrs, strong, classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) }, classes,
      setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: k => { delete attrs[k]; }, querySelector: sel => (sel === 'strong' ? strong : null) };
  };
  const chip = el('进行中 ⏹ 停止');
  const card = { status: null, querySelector(sel) { return sel === '.mr-gc-answer-status' ? this.status : sel === '.mr-gc-meta' ? { appendChild: c => { card.status = c; } } : null; } };
  const document = {
    createElement: () => ({ className: '', textContent: '' }),
    querySelectorAll: sel => (sel.includes('data-gc-stop-turn') ? [chip] : sel.includes('data-answer-running') ? [card] : []),
  };
  return { chip, card, document };
}

test('点停止的同一拍按钮变忙禁用、卡片写正在停止；连点不重复发停止；回话后按钮恢复', async () => {
  delete globalThis.__gcStoppingMeetings;
  const { chip, card, document } = fakeDom();
  const invokes = [], notices = [], repaints = [];
  let answer;
  const ipcRenderer = { invoke: (channel, payload) => { invokes.push([channel, payload]); return new Promise(r => { answer = r; }); } };
  const factory = new Function('document', 'ipcRenderer', 'meetingData', 'activeMeetingId', 'sessions', '_showGcEscapeNotice', '_renderActivePanelFromCache', '_isGroupTurnRunning', '_gcPanelState',
    `${fnSource('_gcStoppingMeetings')}\n${fnSource('_gcClearStopping')}\n${fnSource('_gcMeetingStopping')}\n${fnSource('_gcPaintStopping')}\n${fnSource('_handleGcStopTurn')}\n`
    + 'return { _handleGcStopTurn, _gcMeetingStopping };');
  const meeting = { id: 'room', subSessions: ['s1'] };
  const api = factory(document, ipcRenderer, { room: meeting }, 'room', new Map(), text => notices.push(text), m => repaints.push(m.id), () => true, {});
  const first = api._handleGcStopTurn(meeting);
  // 同一拍（还没等主进程回话）
  assert.equal(chip.attrs.disabled, '', '按钮禁用');
  assert.equal(chip.strong.textContent, '正在停止…');
  assert.equal(card.status?.textContent, '正在停止…', '正在回答的卡片写正在停止');
  assert.equal(api._gcMeetingStopping(meeting), true, '重绘时按它保留正在停止');
  await api._handleGcStopTurn(meeting);
  assert.equal(invokes.length, 1, '连点不重复发停止');
  answer({ ok: true, stopped: ['s1'], signaled: [] });
  await first;
  assert.equal(chip.attrs.disabled, undefined, '回话后按钮恢复');
  assert.equal(chip.strong.textContent, '进行中 ⏹ 停止');
  assert.equal(api._gcMeetingStopping(meeting), false);
  assert.deepEqual(repaints, ['room'], '回话后按缓存重绘回真实状态');
});

test('复核 f70cd P1-2 主进程很快回话、但有成员还在等停止确认：保持正在停止、不弹回，空窗里再点也不发第二次停止', async () => {
  delete globalThis.__gcStoppingMeetings;
  const { chip, document } = fakeDom();
  const invokes = [];
  let running = true;
  const ipcRenderer = { invoke: (channel, payload) => { invokes.push([channel, payload]); return Promise.resolve({ ok: true, stopped: ['s1'], signaled: ['s1'], awaitingStopConfirm: ['s1'] }); } };
  const factory = new Function('document', 'ipcRenderer', 'meetingData', 'activeMeetingId', 'sessions', '_showGcEscapeNotice', '_renderActivePanelFromCache', '_isGroupTurnRunning', '_gcPanelState',
    `${fnSource('_gcStoppingMeetings')}\n${fnSource('_gcClearStopping')}\n${fnSource('_gcMeetingStopping')}\n${fnSource('_gcPaintStopping')}\n${fnSource('_handleGcStopTurn')}\n`
    + 'return { _handleGcStopTurn, _gcMeetingStopping };');
  const meeting = { id: 'room', subSessions: ['s1'] };
  const notices = [];
  const api = factory(document, ipcRenderer, { room: meeting }, 'room', new Map(), text => notices.push(text), () => {}, () => running, {});
  await api._handleGcStopTurn(meeting);
  assert.equal(api._gcMeetingStopping(meeting), true, '回话后仍是正在停止');
  assert.equal(chip.attrs.disabled, '', '按钮不弹回');
  assert.equal(chip.strong.textContent, '正在停止…');
  assert.doesNotMatch(notices[0] || '', /已停止本轮/, '提示不误报已停止：' + notices[0]);
  await api._handleGcStopTurn(meeting);
  assert.equal(invokes.length, 1, '空窗里再点不发第二次停止');
  running = false;   // 这一轮真的结束了
  assert.equal(api._gcMeetingStopping(meeting), false, '轮次结束后正在停止自动收起');
});

test('S5 成员冷启动时点停止（主进程回 pendingDispatch）：保持正在停止到这一轮结束，不弹回「进行中」', async () => {
  delete globalThis.__gcStoppingMeetings;
  const { chip, document } = fakeDom();
  let running = true;
  const ipcRenderer = { invoke: () => Promise.resolve({ ok: true, stopped: [], signaled: ['s1', 's2'], pendingDispatch: true }) };
  const factory = new Function('document', 'ipcRenderer', 'meetingData', 'activeMeetingId', 'sessions', '_showGcEscapeNotice', '_renderActivePanelFromCache', '_isGroupTurnRunning', '_gcPanelState',
    `${fnSource('_gcStoppingMeetings')}\n${fnSource('_gcClearStopping')}\n${fnSource('_gcMeetingStopping')}\n${fnSource('_gcPaintStopping')}\n${fnSource('_handleGcStopTurn')}\n`
    + 'return { _handleGcStopTurn, _gcMeetingStopping };');
  const meeting = { id: 'room', subSessions: ['s1', 's2'] };
  const api = factory(document, ipcRenderer, { room: meeting }, 'room', new Map(), () => {}, () => {}, () => running, {});
  await api._handleGcStopTurn(meeting);
  assert.equal(api._gcMeetingStopping(meeting), true);
  assert.equal(chip.strong.textContent, '正在停止…');
  running = false;
  assert.equal(api._gcMeetingStopping(meeting), false);
});

// 复核 b3e000f83 P1-1（m14 fp3_frontend_optimistic）：上一轮的「正在停止…」不能残留进下一轮把停止按钮锁住；到期自动收起。
function stoppingApi(running, panelState, timers, reply = { ok: true, stopped: ['s1'], signaled: ['s1'], awaitingStopConfirm: ['s1'] }, preflight = () => {}) {
  const { chip, card, document } = fakeDom();
  const repaints = [];
  const factory = new Function('document', 'ipcRenderer', 'meetingData', 'activeMeetingId', 'sessions', '_showGcEscapeNotice', '_renderActivePanelFromCache', '_isGroupTurnRunning', '_gcPanelState', 'setTimeout', 'clearTimeout', '_updateInputPreflight',
    `${fnSource('_gcStoppingMeetings')}\n${fnSource('_gcClearStopping')}\n${fnSource('_gcMeetingStopping')}\n${fnSource('_gcPaintStopping')}\n${fnSource('_handleGcStopTurn')}\n`
    + 'return { _handleGcStopTurn, _gcMeetingStopping, _gcClearStopping };');
  const meeting = { id: 'room', subSessions: ['s1'] };
  const ipcRenderer = { invoke: () => Promise.resolve(reply) };
  const api = factory(document, ipcRenderer, { room: meeting }, 'room', new Map(), () => {}, m => repaints.push(m.id), () => running(), panelState,
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, () => {}, preflight);
  return { api, chip, meeting, repaints };
}

test('复核 b3e P1-1 第 1 轮停止期间第 2 轮开跑（轮号变了）：第 2 轮不显示正在停止、停止按钮可以再点', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: 1 } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers);
  await api._handleGcStopTurn(meeting);
  assert.equal(api._gcMeetingStopping(meeting), true);
  panel.room.currentTurn = 2;   // 第 1 轮停下、第 2 轮立刻开跑
  assert.equal(api._gcMeetingStopping(meeting), false, '轮号变了，停止状态失效');
});

test('复核 b3e P1-1 这一轮结束（turn-complete / 抢救 / 清本地运行态）时清掉停止状态', async () => {
  delete globalThis.__gcStoppingMeetings;
  const timers = [];
  const { api, meeting } = stoppingApi(() => true, { room: { currentTurn: 1 } }, timers);
  await api._handleGcStopTurn(meeting);
  assert.equal(api._gcClearStopping('room'), true);
  assert.equal(api._gcMeetingStopping(meeting), false);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  assert.match(src, /_gcClearStopping\(meetingId\);\s+\/\/ 这一轮结束了/, 'turn-complete 里清');
  assert.match(src, /function _clearGcLocalRunState\(meetingId\) \{\s+_gcClearStopping\(meetingId\);/, '清本地运行态（抢救推送也走它）时清');
});

test('复核 b3e P1-1 兜底到期：自动收起正在停止、重绘回真实状态（等确认 25 秒、冷启动 90 秒）', async () => {
  delete globalThis.__gcStoppingMeetings;
  const timers = [];
  const { api, meeting, chip, repaints } = stoppingApi(() => true, { room: { currentTurn: 1 } }, timers);
  await api._handleGcStopTurn(meeting);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms > 20000 && timers[0].ms <= 25000, true, String(timers[0].ms));
  timers[0].fn();
  assert.equal(api._gcMeetingStopping(meeting), false, '到期收起');
  assert.equal(chip.strong.textContent, '进行中 ⏹ 停止', '按钮恢复成可以再停一次');
  assert.ok(repaints.includes('room'), '重绘回真实状态');
});

// 复核 35126464c（m14，负责人 #752）
test('复核 35126 P1-2 发第 2 轮时本地轮号还是 1 就点了停止：主进程报的是第 2 轮，轮号推到 2 后「正在停止…」不被提前清掉', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: 1 } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers, { ok: true, stopped: ['s1'], signaled: ['s1'], awaitingStopConfirm: ['s1'], turnNum: 2 });
  await api._handleGcStopTurn(meeting);
  panel.room.currentTurn = 2;   // groupchat-attempt-changed 把本地轮号推到 2
  assert.equal(api._gcMeetingStopping(meeting), true, '停的就是第 2 轮，不能清');
});

test('复核 69a36 S5 已经开了这一轮（冷启动、主进程报 pendingDispatch 和第 2 轮）：本地推到 2 仍是正在停止，推到 3 失效', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: 1 } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers, { ok: true, stopped: [], signaled: ['s1'], pendingDispatch: true, turnNum: 2 });
  await api._handleGcStopTurn(meeting);
  panel.room.currentTurn = 2;
  assert.equal(api._gcMeetingStopping(meeting), true);
  panel.room.currentTurn = 3;
  assert.equal(api._gcMeetingStopping(meeting), false, '下一轮开跑就失效');
});

test('复核 69a36 唤醒期还没开这一轮（主进程轮号仍是旧的 1）：新一轮（第 2 轮）开跑立即失效', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: 1 } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers, { ok: true, stopped: [], signaled: [], pendingDispatch: true, turnNum: 1 });
  await api._handleGcStopTurn(meeting);
  assert.equal(api._gcMeetingStopping(meeting), true, '唤醒期间照样显示正在停止');
  panel.room.currentTurn = 2;   // 用户改发的消息 B 开跑
  assert.equal(api._gcMeetingStopping(meeting), false, 'B 不被锁在正在停止');
});

test('复核 69a36 D1 全新房间唤醒期就点停止（主进程没有轮号）：随后第 1 轮开跑立即失效', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: null } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers, { ok: true, stopped: [], signaled: [], pendingDispatch: true, turnNum: null });
  await api._handleGcStopTurn(meeting);
  panel.room.currentTurn = 1;
  assert.equal(api._gcMeetingStopping(meeting), false);
});

test('复核 69a36 D2 主进程报了精确的第 2 轮：抢占发出的第 3 轮开跑时立即失效，不被锁 90 秒', async () => {
  delete globalThis.__gcStoppingMeetings;
  const panel = { room: { currentTurn: 1 } }, timers = [];
  const { api, meeting } = stoppingApi(() => true, panel, timers, { ok: true, stopped: [], signaled: ['s1'], pendingDispatch: true, turnNum: 2 });
  await api._handleGcStopTurn(meeting);
  panel.room.currentTurn = 3;
  assert.equal(api._gcMeetingStopping(meeting), false);
});

test('复核 35126 P2-a 兜底到期也重画输入栏芯片和文件模式的停止按钮', async () => {
  delete globalThis.__gcStoppingMeetings;
  const timers = [], preflights = [];
  const { api, meeting } = stoppingApi(() => true, { room: { currentTurn: 1 } }, timers, undefined, m => preflights.push(m.id));
  await api._handleGcStopTurn(meeting);
  timers[0].fn();
  assert.deepEqual(preflights, ['room']);
});

test('复核 35126 P2-b 唤醒成员前就取消（不会有 turn-complete）：clearOptimistic 里也清停止状态', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('    const clearOptimistic = () => {');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('\n    };', start));
  assert.match(body, /_gcClearStopping\(mid\);/, body);
});
