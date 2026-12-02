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

test('终端按键被拦（channel-input-dropped）：只对结构化会话轻提示，10 秒内不重复', () => {
  assert.match(renderer, /ipcRenderer\.on\('channel-input-dropped'/);
  assert.match(renderer, /if \(now - \(_inputDroppedAt\.get\(sessionId\) \|\| 0\) < 10000\) return;/);
});

test('后台按钮文字只在结构化会话改写，切回其他会话恢复原文字（英文界面不被覆盖）', () => {
  assert.doesNotMatch(renderer, /const wantLabel = plan\.label \|\| '后台';/);
  assert.match(renderer, /if \(backstageLabel && structuredPlan\) \{/);
  assert.match(renderer, /backstageLabel\.textContent = backstageLabel\.dataset\.originalLabel;/);
});

test('「本轮结束后打开真实终端」只第一次提示', () => {
  assert.match(renderer, /if \(result\?\.deferred && !deferredOpenHintShown\(\)\) showToast\(/);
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
