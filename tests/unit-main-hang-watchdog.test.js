'use strict';
// 主进程卡死看门狗（2026-12-07，core/main-hang-watchdog.js）：卡满阈值记开始、卡着每分钟记一行、恢复记总时长（没有 2 分钟上限）、
// 整机睡眠不算卡死；卡住时从独立线程采主线程剖面，抓得到正在空转的函数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { startMainHangWatchdog, createHangTracker, summarizeHangProfile, workerSource, DEFAULTS } = require('../core/main-hang-watchdog');

test('状态机：正常心跳不记；卡满 6 秒记开始并采现场；卡满 1 分钟记一行、再采一次；恢复记总时长（超过 2 分钟照记）', () => {
  let t = 1_000_000, beat = 0;
  const tr = createHangTracker(DEFAULTS, t, beat);
  const step = (ms, moved) => { t += ms; if (moved) beat += 1; return tr.tick(t, beat); };
  for (let i = 0; i < 5; i++) assert.deepEqual(step(1000, true), []);
  const events = [];
  for (let i = 0; i < 200; i++) events.push(...step(1000, false).map(e => ({ ...e, at: i + 1 })));
  const types = events.map(e => e.type);
  assert.equal(types[0], 'start');
  assert.equal(events[0].at, 6, '卡满 6 秒才算');
  assert.equal(events.filter(e => e.type === 'capture').length, 2, '每次卡死最多采 2 次现场');
  assert.equal(events.filter(e => e.type === 'capture')[1].at, 60);
  assert.equal(events.filter(e => e.type === 'still').length, 3, '卡 200 秒：开始后每分钟一行');
  const end = step(1000, true);
  assert.equal(end.length, 1);
  assert.equal(end[0].type, 'end');
  assert.equal(end[0].ms, 201_000, '恢复时记总时长，不受 2 分钟上限影响');
  assert.equal(end[0].captures, 2);
  assert.deepEqual(step(1000, true), []);
});

test('状态机：上一次现场还没抓完时把机会还回去，下一拍再抓', () => {
  let t = 0;
  const tr = createHangTracker(DEFAULTS, t, 0);
  const caps = [];
  for (let i = 1; i <= 70; i++) {
    t += 1000;
    for (const e of tr.tick(t, 0)) if (e.type === 'capture') { caps.push(i); if (i === 60) tr.retryCapture(); }
  }
  assert.deepEqual(caps, [6, 60, 61], '60 秒那次被让出，61 秒补上；之后不再多抓');
});

test('状态机：看门狗自己的心跳也停了 5 秒以上（整机睡眠）不算卡死；卡着时遇到睡眠就收尾并标 suspended', () => {
  let t = 0, beat = 0;
  const tr = createHangTracker(DEFAULTS, t, beat);
  t += 3_600_000;
  assert.deepEqual(tr.tick(t, beat), [], '睡了一小时醒来：从头算');
  for (let i = 0; i < 5; i++) { t += 1000; assert.deepEqual(tr.tick(t, beat), []); }
  t += 1000;
  assert.equal(tr.tick(t, beat)[0].type, 'start');
  t += 600_000;
  const out = tr.tick(t, beat);
  assert.equal(out[0].type, 'end');
  assert.equal(out[0].suspended, true);
});

test('剖面汇总：最常出现的调用链、忙碌占比，含子调用排名略去 node 内部帧', () => {
  const cf = (functionName, url, lineNumber = 0) => ({ functionName, url, lineNumber, columnNumber: 0, scriptId: '1' });
  const profile = { nodes: [
    { id: 1, callFrame: cf('(root)', ''), children: [2, 5, 6] },
    { id: 2, callFrame: cf('processTicksAndRejections', 'node:internal/process/task_queues', 94), children: [3] },
    { id: 3, callFrame: cf('applyOwners', 'C:\\hub\\core\\job-board.js', 706), children: [4] },
    { id: 4, callFrame: cf('publicView', 'C:\\hub\\main\\team\\service.js', 488) },
    { id: 5, callFrame: cf('(idle)', '') },
    { id: 6, callFrame: cf('(garbage collector)', '') } ],
    samples: [4, 4, 4, 3, 5, 6], timeDeltas: [1, 1, 1, 1, 1, 1] };
  const s = summarizeHangProfile(profile);
  assert.equal(s.samples, 6);
  assert.equal(s.busyPct, 83);
  assert.equal(s.top[0].chain, 'publicView service.js:489 < applyOwners job-board.js:707 < processTicksAndRejections task_queues:95');
  assert.equal(s.top[0].samples, 3);
  assert.deepEqual(s.topTotal.slice(0, 2), [['applyOwners job-board.js:707', 4], ['publicView service.js:489', 3]]);
  assert.ok(!s.topTotal.some(([name]) => name.startsWith('processTicksAndRejections')), '略去 node 内部帧');
  assert.ok(s.topTotal.some(([name]) => name.startsWith('(garbage collector)')), '垃圾回收保留');
  assert.deepEqual(summarizeHangProfile(null).top, []);
});

test('worker 源码能编译（toString 拼出来的代码不引用模块外变量）；关闭开关或没有数据目录时不启动', () => {
  assert.doesNotThrow(() => new vm.Script(workerSource()));
  assert.equal(startMainHangWatchdog({ dataDir: os.tmpdir(), env: { AI_HUB_MAIN_HANG_WATCHDOG: '0' } }), null);
  assert.equal(startMainHangWatchdog({ env: {} }), null);
});

// 返回空转期间两次循环之间的最大间隔：看门狗抓现场时若把主线程停住不放，这里会出现上秒的空档。
function hangWatchdogTestBusyLoop(ms) {
  const end = Date.now() + ms;
  let last = Date.now(), maxGap = 0;
  while (last < end) { const now = Date.now(); if (now - last > maxGap) maxGap = now - last; last = now; }
  return maxGap;
}

test('真实线程：主线程空转 7 秒，看门狗记下开始与结束，并从独立线程采到正在空转的函数', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hang-watchdog-'));
  const logFile = path.join(dataDir, 'logs', 'window-events.log');
  const read = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  const dog = startMainHangWatchdog({ dataDir, env: {}, options: { profileMs: 200 } });
  assert.ok(dog, '看门狗应能启动');
  try {
    await new Promise(r => setTimeout(r, 400));
    const maxGap = hangWatchdogTestBusyLoop(7000);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(/main-hang-end/.test(read()) && /main-hang-capture/.test(read()))) await new Promise(r => setTimeout(r, 100));
    const lines = read().trim().split('\n').filter(Boolean).map(l => ({ event: l.split(' ')[1], detail: JSON.parse(l.slice(l.indexOf('{'))) }));
    const start = lines.find(l => l.event === 'main-hang-start');
    const capture = lines.find(l => l.event === 'main-hang-capture');
    const end = lines.find(l => l.event === 'main-hang-end');
    assert.ok(start, '记下开始：' + read());
    assert.ok(end && end.detail.ms >= 6000, '记下结束与总时长：' + read());
    assert.ok(capture, '记下现场：' + read());
    assert.ok(!capture.detail.nativeBlocked, 'JS 空转时剖析命令发得进去');
    assert.ok(maxGap < 1000, `抓现场不把主线程停住不放（空转中最大空档 ${maxGap} 毫秒）`);
    assert.ok(capture.detail.stack.some(f => f.startsWith('hangWatchdogTestBusyLoop')), '调用栈精确到正在空转的函数：' + JSON.stringify(capture.detail.stack));
    const summary = JSON.parse(fs.readFileSync(path.join(dataDir, 'diagnostics', capture.detail.file), 'utf8'));
    assert.ok(summary.stack.some(frame => frame.startsWith("hangWatchdogTestBusyLoop")));
  } finally {
    dog.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('真实线程：主线程卡在同步系统调用里（剖析命令发不进去）记成 nativeBlocked，恢复后主线程不会被停住', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hang-watchdog-native-'));
  const logFile = path.join(dataDir, 'logs', 'window-events.log');
  const read = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  const dog = startMainHangWatchdog({ dataDir, env: {}, options: { beatMs: 50, tickMs: 100, hangMs: 1000, captureAt: [1000], profileMs: 300, replyMs: 800 } });
  assert.ok(dog);
  try {
    await new Promise(r => setTimeout(r, 400));
    // 主线程同步等子进程 3.5 秒：卡在原生调用里，不执行任何 JS，也不处理 V8 中断（Atomics.wait 不算：V8 在等待中照样处理中断，看门狗能取到它那一行）。
    require('node:child_process').spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 3500)'], { windowsHide: true, stdio: 'ignore' });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(/main-hang-end/.test(read()) && /main-hang-capture/.test(read()))) await new Promise(r => setTimeout(r, 100));
    const capture = read().split('\n').find(l => l.includes(' main-hang-capture '));
    assert.ok(capture, read());
    assert.match(capture, /"nativeBlocked":true/);
    assert.match(read(), /main-hang-end \{"ms":\d+/);
    // 排队中的剖析命令在主线程恢复后执行完、会话已断开：主线程照常往下跑，定时器准点
    const t0 = Date.now();
    await new Promise(r => setTimeout(r, 300));
    assert.ok(Date.now() - t0 < 1500, '主线程没有被停住');
  } finally {
    dog.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('状态机：看门狗自己处理慢（如磁盘卡住）不算整机睡眠——间隔从上一拍处理完算起', () => {
  let t = 0;
  const tr = createHangTracker(DEFAULTS, t, 0);
  for (let i = 0; i < 5; i++) { t += 1000; tr.tick(t, 0); tr.done(t); }
  t += 1000;
  assert.equal(tr.tick(t, 0)[0].type, 'start');
  tr.done(t + 7000); // 本拍处理（写盘）花了 7 秒
  t += 8000;
  const out = tr.tick(t, 0);
  assert.ok(!out.some(e => e.type === 'end'), '主线程仍没心跳：不能因看门狗自己慢就收尾：' + JSON.stringify(out));
  t += 1000;
  assert.equal(tr.tick(t, 1)[0].type, 'end');
});

async function runWatchdogScenario(t, { options, block, extraSetup = () => {}, cleanup = () => {} }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hang-watchdog-s-'));
  const logFile = path.join(dataDir, 'logs', 'window-events.log');
  const read = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  await extraSetup();
  const dog = startMainHangWatchdog({ dataDir, env: {}, options: { beatMs: 50, tickMs: 100, hangMs: 1000, captureAt: [1000], profileMs: 300, ...options } });
  try {
    await new Promise(r => setTimeout(r, 400));
    block();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(/main-hang-end/.test(read()) && /main-hang-capture/.test(read()))) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 300));
    const capture = read().split('\n').find(l => l.includes(' main-hang-capture '));
    return { log: read(), capture: capture ? JSON.parse(capture.slice(capture.indexOf('{'))) : null };
  } finally {
    dog.stop();
    await cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('真实线程：同步等待在命令期限内结束——恢复后取到的栈不当成确定的卡死现场', async t => {
  const r = await runWatchdogScenario(t, { options: { replyMs: 6000 },
    block: () => require('node:child_process').spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { windowsHide: true, stdio: 'ignore' }) });
  assert.ok(r.capture, r.log);
  // 恢复后取到的栈不能被当成确定的卡死现场：要么丢弃（recoveredBeforeCapture），要么照留但标 stackCertain=false
  assert.ok(r.capture.recoveredBeforeCapture === true || r.capture.stackCertain === false, JSON.stringify(r.capture));
  assert.match(r.log, /main-hang-end/);
});

test('真实线程：主进程挂着调试器（inspector 在监听）时只记时长、不抓现场，不去动开发者的断点', async t => {
  const inspector = require('node:inspector');
  const r = await runWatchdogScenario(t, { options: {},
    extraSetup: () => inspector.open(0, '127.0.0.1', false),
    cleanup: () => inspector.close(),
    block: () => hangWatchdogTestBusyLoop(2500) });
  assert.ok(r.capture, r.log);
  assert.equal(r.capture.skipped, 'debugger-attached');
  assert.match(r.log, /main-hang-start/);
  assert.match(r.log, /main-hang-end/);
});
