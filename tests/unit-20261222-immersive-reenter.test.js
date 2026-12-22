'use strict';
// 退出全屏后马上再进：迟到的「已退出」不能把新的全屏冲掉（2026-12-22 绿区真机发现）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerPreviewImmersiveIpc } = require('../main/ipc/preview-immersive-handlers');

const pause = ms => new Promise(r => setTimeout(r, ms));
// 像 Windows 一样：退出是异步的，还原期间再发「进入」会被丢掉，随后才报「已退出」。
function setup(leaveMs = 60, ignored = 0) {
  let full = false, leaving = false, handler;
  const states = [], win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFullScreen: () => full,
    setFullScreen(on) {
      if (leaving) return;
      if (on) { full = true; return; }
      if (!full || ignored-- > 0) return;
      leaving = true;
      setTimeout(() => { full = false; leaving = false; win.emit('leave-full-screen'); }, leaveMs);
    },
    webContents: { send: (_c, s) => states.push(s.active) },
  });
  registerPreviewImmersiveIpc({ handle: (_c, fn) => { handler = fn; } }, { getMainWindow: () => win });
  return { win, states, set: on => handler({ sender: win.webContents }, on), full: () => full };
}

test('退出后马上再进：界面和窗口都停在全屏', async () => {
  const f = setup();
  await f.set(true); await f.set(false);
  assert.equal((await f.set(true)).ok, true);
  await pause(120);
  assert.deepEqual([f.full(), f.states.at(-1)], [true, true]);
});

test('还原期间又改主意退出：以最后一次为准，界面和窗口都退出', async () => {
  const f = setup();
  await f.set(true); await f.set(false);
  const again = f.set(true);
  await f.set(false);
  assert.equal((await again).ok, false);
  await pause(120);
  assert.deepEqual([f.full(), f.states.at(-1)], [false, false]);
});

test('Esc 退出后马上再进也一样', async () => {
  const f = setup();
  await f.set(true); f.win.__exitPreviewImmersive();
  await f.set(true); await pause(120);
  assert.deepEqual([f.full(), f.states.at(-1)], [true, true]);
});

test('窗口迟迟退不出去时再进、再退：最后回到普通窗口', async () => {
  const f = setup(1800);
  await f.set(true); await f.set(false);
  await f.set(true);            // 等满 1.5 秒仍没退成
  await pause(500);             // 迟到的「已退出」到了：界面跟着退出，不会各说各的
  assert.deepEqual([f.full(), f.states.at(-1)], [false, false]);
  await f.set(true); await f.set(false); await pause(1900);
  assert.deepEqual([f.full(), f.states.at(-1)], [false, false]);
});

test('一次退出系统没理会，过一会儿再进、再退：回到普通窗口', async () => {
  const f = setup(60, 1);
  await f.set(true); await f.set(false);
  await pause(1700);            // 等退出的时限已过，窗口还占着全屏
  assert.equal(f.full(), true);
  await f.set(true); await f.set(false); await pause(150);
  assert.deepEqual([f.full(), f.states.at(-1)], [false, false]);
});

test('再进之后系统又补报一次「已退出」：窗口还在全屏，界面不跟着退（绿区真机发现）', async () => {
  const f = setup();
  await f.set(true); await f.set(false); await f.set(true);
  f.win.emit('leave-full-screen');
  await pause(200);
  assert.deepEqual([f.full(), f.states.at(-1)], [true, true]);
});

test('系统没理会进入请求：界面最后也回到普通窗口', async () => {
  const f = setup();
  const real = f.win.setFullScreen; f.win.setFullScreen = () => {};
  await f.set(true); await pause(1700);
  f.win.setFullScreen = real;
  assert.deepEqual([f.full(), f.states.at(-1)], [false, false]);
});
