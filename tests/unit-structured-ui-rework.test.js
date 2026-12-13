'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sidebarChannelNote } = require('../renderer/channel-status');

const S = { channelPrimary: 'structured' };
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');

test('侧栏与状态行同源：交接中 / 交接失败 / 写权没能保存 / 结果不明 / 需要终端 / 排队', () => {
  assert.equal(sidebarChannelNote({ kind: 'claude' }, { phase: 'failed' }), null, '非结构化会话不受影响');
  assert.equal(sidebarChannelNote(S, null), null);
  assert.equal(sidebarChannelNote(S, { phase: 'active', outboxPending: 0 }), null);
  assert.deepEqual(sidebarChannelNote(S, { phase: 'handing-off', stepDetail: '正在启动真实终端' }), { tone: 'busy', label: '交接中', message: '正在启动真实终端' });
  assert.equal(sidebarChannelNote(S, { phase: 'failed', reason: '终端没起来' }).tone, 'error');
  assert.equal(sidebarChannelNote(S, { phase: 'fencePersistFailed' }).label, '暂停发送');
  assert.equal(sidebarChannelNote(S, { phase: 'active', unknownTool: { id: 't' } }).tone, 'wait');
  assert.equal(sidebarChannelNote(S, { phase: 'active', unknownTool: { id: 't' }, unknownResolved: true }), null);
  assert.equal(sidebarChannelNote(S, { phase: 'active', needsTerminal: { command: '/login', done: '' } }).label, '需要终端');
  assert.equal(sidebarChannelNote(S, { phase: 'active', outboxPending: 1, serverQueued: 2 }).label, '排队 3 条');
  const list = fs.readFileSync(path.join(__dirname, '../renderer/session-list-renderer.js'), 'utf8');
  assert.match(list, /options\.channelSidebar\(s\)/);
  assert.match(list, /const showWaiting = runtimeTruth\.state === RUNTIME_WAITING \|\| channelNote\?\.tone === 'wait';/);
  assert.match(renderer, /channelSidebar: s => \(s\?\.channelPrimary === 'structured' \? require\('\.\/channel-status'\)\.sidebarChannelNote/);
  assert.match(renderer, /if \(session\?\.channelPrimary === 'structured'\) scheduleSessionListRender\(\);/);
});

test('终端按键被拦（channel-input-dropped）：只对结构化会话，写进输入栏状态行常驻灰字，不弹 toast', () => {
  assert.match(renderer, /ipcRenderer\.on\('channel-input-dropped'/);
  const handler = renderer.slice(renderer.indexOf("ipcRenderer.on('channel-input-dropped'"));
  const body = handler.slice(0, handler.indexOf('\n});'));
  assert.match(body, /channelPrimary !== 'structured'\) return;/);
  assert.match(body, /inputDroppedNotes\.note\(sessionId, payload, \{ writable: channelTerminalWritable\(sessionId\), visible: sessionShownNow\(sessionId\) \}\)/);
  assert.doesNotMatch(body, /showToast/);
  assert.match(body, /if \(sessionShownNow\(sessionId\)\) scheduleFloatingBarState\(\);/, '分屏副窗格看得见也立即重画');
  assert.match(renderer, /const statusTitle = \[inputDroppedNote, /, '窄窗截断时悬停能看到灰字全文');
  assert.match(renderer, /const detailText = \[inputDroppedNote, /, '状态行灰字（composer-status-detail）最前面显示原因');
  assert.match(renderer, /inputDroppedNotes\.textFor\(session\.id, \{ writable: channelTerminalWritable\(session\.id\), at: now, visible: sessionShownNow\(session\.id\) \}\)/);
});

test('按键被拦时会话不在眼前：灰字不计时，切回来才开始倒计时，仍能看到', () => {
  const { createInputDroppedNotes, INPUT_DROPPED_HOLD_MS } = require('../renderer/channel-status');
  let t = 1000;
  const notes = createInputDroppedNotes({ now: () => t });
  notes.note('bg', { reason: '正在交接通道，这次按键没有发出' }, { visible: false });
  t += INPUT_DROPPED_HOLD_MS * 10;
  assert.equal(notes.textFor('bg', { visible: false }), '正在交接通道，这次按键没有发出', '没被看到：一直挂着');
  t += 1000;
  assert.equal(notes.textFor('bg', { visible: true }), '正在交接通道，这次按键没有发出', '切回来：仍能看到');
  t += INPUT_DROPPED_HOLD_MS - 1;
  assert.notEqual(notes.textFor('bg', { visible: true }), '', '从看到那刻起算');
  t += 1;
  assert.equal(notes.textFor('bg', { visible: true }), '', '看到后过了持续时间才消失');
  notes.note('bg2', {}, { visible: false });
  assert.equal(notes.textFor('bg2', { writable: true, visible: false }), '', '终端恢复可写：照样立即消失');
});

test('按键被拦的灰字：显示原因、恢复可写立即消失、一阵子没再被拦自动消失', () => {
  const { createInputDroppedNotes, INPUT_DROPPED_HOLD_MS } = require('../renderer/channel-status');
  let t = 1000;
  const notes = createInputDroppedNotes({ now: () => t });
  assert.equal(notes.textFor('s1'), '', '没被拦过：无灰字');
  notes.note('s1', { reason: '正在交接通道，这次按键没有发出' });
  assert.equal(notes.textFor('s1'), '正在交接通道，这次按键没有发出', '有 reason 显示 reason');
  assert.equal(notes.textFor('s2'), '', '只挂在被拦的会话上');
  notes.note('s2', {});
  assert.equal(notes.textFor('s2'), '此刻由卡片在写，这几下按键没有送进终端，稍后再试', '无 reason 用通用说法');
  assert.equal(notes.textFor('s1', { writable: true }), '', '终端恢复可写：立即消失');
  assert.equal(notes.textFor('s1'), '', '消失后不再回来');
  t += INPUT_DROPPED_HOLD_MS - 1;
  assert.notEqual(notes.textFor('s2'), '', '持续时间内常驻');
  notes.note('s2', {});
  t += INPUT_DROPPED_HOLD_MS - 1;
  assert.notEqual(notes.textFor('s2'), '', '持续打字被拦：时间顺延，不闪');
  t += 1;
  assert.equal(notes.textFor('s2'), '', '一阵子没再被拦：自动消失');
  notes.note('s3', { reason: '结构化通道还没就绪' }, { writable: true });
  assert.equal(notes.textFor('s3', { writable: true }), '结构化通道还没就绪');
  t += INPUT_DROPPED_HOLD_MS;
  assert.equal(notes.textFor('s3', { writable: true }), '');
});

test('后台按钮文字只在结构化会话改写，切回其他会话恢复原文字（英文界面不被覆盖）', () => {
  assert.doesNotMatch(renderer, /const wantLabel = plan\.label \|\| '后台';/);
  assert.match(renderer, /if \(backstageLabel && structuredPlan\) \{/);
  assert.match(renderer, /backstageLabel\.textContent = backstageLabel\.dataset\.originalLabel;/);
});

test('「本轮结束后打开真实终端」只第一次提示', () => {
  // C29 r2（审查 P2-3）：收起登记延后时不弹这句「打开」的提示。
  assert.match(renderer, /if \(result\?\.deferred && !\/\^structured\/\.test\(to\) && !deferredOpenHintShown\(\)\) showToast\(/);
  assert.match(renderer, /localStorage\.getItem\('hub\.channel\.deferred-open-hint'\) === '1'/);
});

test('channelManual 渲染端只在为真时写（持久化与恢复都不写 false）', () => {
  assert.doesNotMatch(renderer, /channelManual: (?:s|meta)\.channelManual === true/);
  assert.match(renderer, /\.\.\.\(s\.channelManual === true \? \{ channelManual: true \} : \{\}\)/);
  assert.match(renderer, /\.\.\.\(meta\.channelManual === true \? \{ channelManual: true \} : \{\}\)/);
});

test('侧栏的通道一行进行级缓存签名：通道情况变了侧栏才会真的重画', () => {
  const list = fs.readFileSync(path.join(__dirname, '../renderer/session-list-renderer.js'), 'utf8');
  assert.match(list, /item\._isMeeting \|\| typeof options\.channelSidebar !== 'function' \? null : options\.channelSidebar\(item\)\]\);/);
});

test('本期结构化界面样式的字号不小于 11px（HUB-H 现有最小字号档）；回执小标压过 simple-chat 的 10px', () => {
  for (const file of ['renderer/styles/structured-live.css', 'renderer/styles/channel-status.css']) {
    const css = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const small = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map(m => Number(m[1])).filter(px => px < 11);
    assert.deepEqual(small, [], file);
  }
  const live = fs.readFileSync(path.join(__dirname, '../renderer/styles/structured-live.css'), 'utf8');
  assert.match(live, /\.msg-overlay \.turn-card\[data-chat-style='message'\] \.turn-head \.turn-prompt-receipt\.is-compact \{ font-size: 11px;/);
});
