'use strict';
// 启动中心「点创建没反应」回归（12-15 发版冒烟 launch-early 首败，含 ZCode 的合车树 20 轮失败 3 轮）。
// 现场：第 1 次建会话收尾在点击前 172 毫秒结束，启动中心在点击前 117 毫秒重开，0 毫秒点「创建」：
// 点击落到了按钮上，却没进提交函数——被 F1 的启动锁在捕获阶段静默吞掉。旧锁靠 100 毫秒一跳的定时器才放开，
// 隐藏或后台窗口里定时器被节流，上一次早已忙完，锁还挂着。
// 修法：挡不挡点击每次现算（launchLockState），重开启动中心时上一次已不忙就直接放开锁。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f1 = require('../renderer/launch-f1');

test('上一次启动已忙完、定时器还没跳到：这一刻的点击不再被挡', () => {
  assert.equal(typeof f1.launchLockState, 'function', '启动锁要能现算（launch-f1 导出 launchLockState）');
  // 第 1 次点击上锁于 t=0；建会话忙了 0–2000 毫秒，期间定时器被节流只跳过一次（t=1000，看到在忙）。
  const lock = { started: 0, seenBusy: false };
  assert.equal(f1.launchLockState(lock, true, 1000), 'held', '忙的时候照样挡连点');
  // t=2172 忙完；t=2344 重开后点击，期间定时器一次没跳：按点击这一刻现算，应放开。
  assert.equal(f1.launchLockState(lock, false, 2344), 'release');
});

test('刚点下、还没忙起来的 1.5 秒内照旧防连点；从没忙起来的 1.5 秒后放开；最长 3 分钟', () => {
  assert.equal(f1.launchLockState(null, false, 0), 'free');
  assert.equal(f1.launchLockState({ started: 0, seenBusy: false }, false, 200), 'held');
  assert.equal(f1.launchLockState({ started: 0, seenBusy: false }, false, 1600), 'release');
  assert.equal(f1.launchLockState({ started: 0, seenBusy: true }, true, 179000), 'held');
  assert.equal(f1.launchLockState({ started: 0, seenBusy: true }, true, 181000), 'release');
});

test('接线：捕获阶段挡点击、Enter 启动、快速启动都按现算结果；重开启动中心时不忙就放开锁', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(src, /if \(state\.lock \|\| busy\(\)\)/, '点击守卫不能只看锁对象在不在');
  assert.doesNotMatch(src, /busy\(\) \|\| state\.lock\)/, 'Enter 启动不能只看锁对象在不在');
  assert.match(src, /if \(lockHeld\(\) \|\| busy\(\)\) \{ event\.stopImmediatePropagation\(\); return; \}/);
  const at = src.indexOf("addEventListener('launch-center:session-opened', event =>");
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('\n  });', at));
  assert.match(body, /if \(state\.lock && !busy\(\)\) releaseLock\(\);/, '重开启动中心时要放开已不忙的启动锁');
});

test('上一次创建还在途时关掉又重开：不能把「提交中」清掉，否则重开后再点会建出第二个会话（审查 P1-1）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('function openNewSessionModal(');
  assert.ok(at > 0);
  const end = src.indexOf('\n  function ', at + 10);
  const body = src.slice(at, end > 0 ? end : undefined);
  assert.doesNotMatch(body, /\bsubmitting = false\b/, '打开启动中心不该清掉在途提交的标记（只由提交函数 finally 收尾）');
  // 在途提交照旧算忙：F1 的启动锁与点击守卫都看 isBusy，重开后的点击会被挡下，按钮保持进度文字与禁用。
  assert.match(src, /isBusy: \(\) => submitting \|\|/);
});

test('点「创建」后没忙起来（校验没过、同步早退）：这次点击派发完就放锁，改好马上再点不被吞（审查 P1，12-16）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('function lockLaunch()');
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('\n  }\n', at));
  // 必须是宏任务（setTimeout）：真实点击里微任务在每个监听器之后就跑，会赶在冒泡阶段的提交函数之前、误判为没忙。
  assert.match(body, /setTimeout\(\(\) => \{ if \(state\.lock !== lock\) return; if \(busy\(\)\) lock\.seenBusy = true; else releaseLock\(\); \}, 0\)/);
  assert.doesNotMatch(body, /queueMicrotask|Promise\.resolve\(\)\.then/);
  // 重开启动中心时还在忙：记下忙过，忙完第一跳就放开，不等 1.5 秒兜底。
  assert.match(src, /if \(state\.lock && !busy\(\)\) releaseLock\(\);\n\s*else if \(state\.lock\) state\.lock\.seenBusy = true;/);
});
