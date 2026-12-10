'use strict';
// 群聊打字减负（流式片段合并、目录只在增删卡时重建、长卡折叠只量被改的那张、打字状态）。
const test = require('node:test');
const assert = require('node:assert/strict');

const typing = require('../renderer/typing-activity.js');
const { recordsNeedRefresh } = require('../renderer/card-question-navigator.js');

test('打字状态：输入框里按键算在打字，1 秒后恢复；Enter 不算；别处按键不算', () => {
  typing._reset();
  const listeners = {};
  const doc = { addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; } };
  const composer = { closest: sel => (sel.includes('#mr-input-box') ? {} : null) };
  const other = { closest: () => null };
  const uninstall = typing.install(doc);
  assert.equal(typeof typing.install(doc), 'function', '同一页面重复安装不重复挂监听');
  listeners.keydown({ target: other, key: 'a' });
  assert.equal(typing.isTyping(), false);
  listeners.keydown({ target: composer, key: 'Enter' });
  assert.equal(typing.isTyping(), false, '发送键不算在打字');
  listeners.keydown({ target: composer, key: 'a' });
  assert.equal(typing.isTyping(), true);
  const t = performance.now();
  assert.equal(typing.isTyping(t + typing.TYPING_QUIET_MS + 1), false, '停手 1 秒恢复');
  uninstall();
  assert.equal(listeners.keydown, undefined);
  typing._reset();
});

test('问题目录：群聊里卡片内部的流式改动不重建，消息卡增删和列表容器变化才重建', () => {
  const overlay = { nodeType: 1 };
  const card = { nodeType: 1, matches: sel => sel === '.mr-gc-msg', querySelector: () => null };
  const wrapper = { nodeType: 1, matches: () => false, querySelector: sel => (sel === '.mr-gc-msg' ? card : null) };
  const inner = { nodeType: 1, matches: () => false, querySelector: () => null, closest: sel => (sel === '.mr-gc-msg' ? card : null) };
  const text = { nodeType: 3 };
  const streamPatch = [{ target: inner, addedNodes: [inner, text], removedNodes: [inner] }];
  assert.equal(recordsNeedRefresh(streamPatch, overlay, { cardsOnly: true }), false);
  assert.equal(recordsNeedRefresh(streamPatch, overlay, { cardsOnly: false }), true, '关掉开关恢复旧判定');
  assert.equal(recordsNeedRefresh([{ target: inner, addedNodes: [card], removedNodes: [] }], overlay, { cardsOnly: true }), true);
  assert.equal(recordsNeedRefresh([{ target: inner, addedNodes: [wrapper], removedNodes: [] }], overlay, { cardsOnly: true }), true, '包着消息卡的容器也算');
  assert.equal(recordsNeedRefresh([{ target: inner, addedNodes: [], removedNodes: [card] }], overlay, { cardsOnly: true }), true);
  assert.equal(recordsNeedRefresh([{ target: overlay, addedNodes: [], removedNodes: [] }], overlay, { cardsOnly: true }), true);
});

test('长卡折叠：流式补丁只量被改的那张卡，整面板调用照旧量全部', () => {
  const journal = require('../renderer/groupchat-journal.js');
  const measured = [];
  const makeArticle = id => {
    const text = { textContent: 'x'.repeat(10), get scrollHeight() { measured.push(id); return id === 'b' ? 400 : 100; } };
    const classes = new Set();
    const article = {
      id, dataset: { journalKey: JSON.stringify(['m', id]) }, isConnected: true, ownerDocument: null,
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
      matches: sel => sel === '[data-journal-key]',
      querySelector: sel => (sel === '.gc-journal-text' ? text : null),
      querySelectorAll: () => [],
    };
    article._classes = classes;
    return article;
  };
  const a = makeArticle('a'), b = makeArticle('b');
  const panel = {
    __journalBound: true, ownerDocument: null,
    contains: node => node === a || node === b,
    querySelectorAll: sel => (sel === '[data-journal-key]' ? [a, b] : []),
  };
  journal.enhance(panel);
  assert.deepEqual(measured.sort(), ['a', 'b']);
  measured.length = 0;
  journal.enhance(panel, b);
  assert.deepEqual(measured, ['b']);
  assert.equal(b._classes.has('gc-journal-long'), true);
  measured.length = 0;
  b.isConnected = false;
  b._classes.clear();
  journal.enhance(panel, b);
  // 卡片已被换掉时退回整面板；整面板时内容没变的卡用上次量的结果，不再逐张强制排版（#1227）。
  assert.deepEqual(measured, [], '整面板：内容没变的卡不再量');
  assert.equal(b._classes.has('gc-journal-long'), true, '退回整面板后两张卡都处理到了（b 按缓存仍是长卡）');
  a.querySelector('.gc-journal-text').textContent = 'x'.repeat(30);
  journal.enhance(panel);
  assert.deepEqual(measured, ['a'], '整面板：内容变了的卡照量');
});

test('打字状态：按 Enter 发送后立即清掉，成员卡按原节奏刷新', () => {
  typing._reset();
  const listeners = {};
  const doc = { addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: () => {} };
  const composer = { closest: () => ({}) };
  const uninstall = typing.install(doc);
  listeners.keydown({ target: composer, key: 'a' });
  assert.equal(typing.isTyping(), true);
  listeners.keydown({ target: composer, key: 'Enter' });
  assert.equal(typing.isTyping(), false);
  uninstall(); typing._reset();
});

function harness({ typingNow = false } = {}) {
  const { createGcPatchScheduler } = require('../renderer/gc-patch-scheduler.js');
  const frames = [], timers = [], flushed = [];
  let epoch = 0;
  const dom = { patched: false }; // 补丁失败时只有 epoch 相同才兜底整面重画
  const s = createGcPatchScheduler({
    raf: fn => frames.push(fn), setTimer: (fn, ms) => timers.push([fn, ms]),
    isTyping: () => typingNow, refreshMs: 400, getEpoch: () => epoch,
    flush: (m, sid, e) => { flushed.push({ m, sid, e, fallback: !dom.patched && e === epoch }); },
  });
  return { s, frames, timers, flushed, bump: () => { epoch++; }, runFrames: () => { const f = frames.splice(0); f.forEach(fn => fn()); } };
}

test('流式排队：同一成员一帧内多个片段只画一次，不同成员各画各的', () => {
  const h = harness();
  h.s.schedule('m1', 'a'); h.s.schedule('m1', 'a'); h.s.schedule('m1', 'b');
  assert.equal(h.frames.length, 2);
  h.runFrames();
  assert.deepEqual(h.flushed.map(x => x.sid), ['a', 'b']);
  assert.equal(h.s.size(), 0);
});

test('流式排队：打字中延后 400 ms 再进下一帧', () => {
  const h = harness({ typingNow: true });
  h.s.schedule('m1', 'a');
  assert.equal(h.frames.length, 0);
  assert.equal(h.timers.length, 1); assert.equal(h.timers[0][1], 400);
  h.timers[0][0]();
  h.runFrames();
  assert.equal(h.flushed.length, 1);
});

test('跨整面重画：排队期间整面重画（如双栏并列另一成员刷新）后又来新片段，兜底整面重画不被丢掉', () => {
  const h = harness({ typingNow: true });
  h.s.schedule('m1', 'a');       // 排队于 epoch 0
  h.bump();                      // 双栏并列另一成员刷新 / attempt-changed 触发整面重画
  h.s.schedule('m1', 'a');       // 新片段到：排队项刷新到 epoch 1
  assert.equal(h.timers.length, 1, '不重复排队');
  h.timers[0][0](); h.runFrames();
  assert.equal(h.flushed.length, 1);
  assert.equal(h.flushed[0].fallback, true, '补丁失败时照常兜底');
});

test('跨整面重画：整面重画之后没有新片段，不再补一次整面重画（新面板已用最新缓存）', () => {
  const h = harness();
  h.s.schedule('m1', 'a');
  h.bump();
  h.runFrames();
  assert.equal(h.flushed[0].fallback, false);
});
