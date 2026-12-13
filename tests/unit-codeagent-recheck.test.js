'use strict';
// 建 CodeAgent 会话前重查安装：点下去立刻有反馈、慢了显示已用秒数、有上限、结束恢复按钮（2026-12-13 体检「刚就绪就点新建，点击被丢」）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { recheckCodeagentBeforeCreate, KNOWN_WAIT_MS, UNKNOWN_WAIT_MS, LABEL } = require('../renderer/codeagent-recheck');

// 可手动拨动的假时钟：setTimeout / setInterval 只在 advance() 时触发。
function fakeClock() {
  let t = 0, seq = 0; const jobs = new Map();
  const timers = {
    setTimeout: (fn, ms) => { const id = ++seq; jobs.set(id, { fn, at: t + ms, every: 0 }); return id; },
    setInterval: (fn, ms) => { const id = ++seq; jobs.set(id, { fn, at: t + ms, every: ms }); return id; },
    clearTimeout: id => jobs.delete(id), clearInterval: id => jobs.delete(id),
  };
  async function advance(ms) {
    const end = t + ms;
    for (;;) {
      const next = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, job] = next; t = job.at;
      if (job.every) job.at += job.every; else jobs.delete(id);
      job.fn(); await Promise.resolve(); await Promise.resolve();
    }
    t = end; await Promise.resolve(); await Promise.resolve();
  }
  return { timers, now: () => t, advance, pending: () => jobs.size };
}
const fakeButton = () => ({ innerHTML: '启动 <small>Enter</small>', disabled: false, dataset: { idle: '1' },
  set textContent(v) { this.innerHTML = v; }, get textContent() { return this.innerHTML; } });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test('点下去立刻显示「检查 CodeAgent…」并禁用，重查返回后按钮恢复原样', async () => {
  const clock = fakeClock(), button = fakeButton(), refresh = deferred();
  const setup = { current: { installed: true }, refresh: () => refresh.promise };
  const run = recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now });
  assert.equal(button.textContent, LABEL);
  assert.equal(button.disabled, true);
  assert.equal(button.dataset.idle, '');
  refresh.resolve();
  assert.deepEqual(await run, { ok: true, timedOut: false });
  assert.equal(button.innerHTML, '启动 <small>Enter</small>');
  assert.equal(button.disabled, false);
  assert.equal(button.dataset.idle, '1');
  assert.equal(clock.pending(), 0, '计时器都清掉了');
});

test('超过 2 秒显示已用秒数；已知装好时最多等 4 秒就按已知状态继续', async () => {
  const clock = fakeClock(), button = fakeButton();
  const setup = { current: { installed: true }, refresh: () => new Promise(() => {}) };
  const run = recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now });
  await clock.advance(1000);
  assert.equal(button.textContent, LABEL, '1 秒内不打扰');
  await clock.advance(2000);
  assert.equal(button.textContent, `${LABEL} 已用 3 秒`);
  await clock.advance(KNOWN_WAIT_MS - 3000);
  assert.deepEqual(await run, { ok: true, timedOut: true });
  assert.equal(button.innerHTML, '启动 <small>Enter</small>');
  assert.equal(clock.pending(), 0);
});

test('不知道装没装且重查一直不返回：最多等 20 秒，给出人话和下一步', async () => {
  const clock = fakeClock(), button = fakeButton();
  const setup = { current: null, refresh: () => new Promise(() => {}) };
  const run = recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now });
  await clock.advance(KNOWN_WAIT_MS + 1000);
  assert.match(button.textContent, /已用 5 秒/, '已知装好的 4 秒上限不适用，仍在等');
  await clock.advance(UNKNOWN_WAIT_MS);
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.message, /20 秒没有结果.*再点「创建会话」重试/);
  assert.equal(button.disabled, false);
});

test('上次查出没装、这次重查卡住：同样最多等 4 秒，按上次结果交给调用方弹安装说明', async () => {
  const clock = fakeClock(), button = fakeButton();
  const setup = { current: { installed: false }, refresh: () => new Promise(() => {}) };
  const run = recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now });
  await clock.advance(KNOWN_WAIT_MS);
  assert.deepEqual(await run, { ok: true, timedOut: true });
  assert.equal(setup.current.installed, false);
  assert.equal(button.disabled, false);
  assert.equal(clock.pending(), 0);
});

test('重查报错照旧抛给调用方（显示「安装检测失败」），按钮也恢复', async () => {
  const clock = fakeClock(), button = fakeButton();
  const setup = { current: { installed: true }, refresh: () => Promise.reject(new Error('探测进程退出')) };
  await assert.rejects(recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now }), /探测进程退出/);
  assert.equal(button.innerHTML, '启动 <small>Enter</small>');
  assert.equal(button.disabled, false);
  assert.equal(clock.pending(), 0);
});

test('重查中途发现没装：照旧返回，由调用方弹安装说明', async () => {
  const clock = fakeClock(), button = fakeButton();
  const setup = { current: { installed: true }, refresh() { this.current = { installed: false }; return Promise.resolve(); } };
  assert.deepEqual(await recheckCodeagentBeforeCreate({ setup, button, timers: clock.timers, now: clock.now }), { ok: true, timedOut: false });
  assert.equal(setup.current.installed, false);
});

test('新建入口接上重查模块；重查和检查内存期间重画不冲掉按钮上的进度；中途关掉启动中心不再建', () => {
  const ws = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.match(ws, /recheckCodeagentBeforeCreate\(\{ setup: codeagentSetup, button: document\.getElementById\('new-session-submit'\) \}\)/);
  assert.match(ws, /if \(!recheck\.ok\) \{ setError\(recheck\.message\); return null; \}/);
  assert.match(ws, /const preparing = checkingCodeagent \|\| memoryPreflighting \|\| remoteSubmitChecking;/);
  assert.match(ws, /if \(submit && !preparing\) submit\.disabled = submitting/);
  assert.doesNotMatch(ws, /try \{ await codeagentSetup\.refresh\(\); \}/, '不再静静等重查');
  // 审查 P1：重查期间关掉或重开启动中心，这次点击作废；重查和远程、内存检查结束后按当前状态重画按钮。
  assert.match(ws, /const abandoned = \(\) => revision !== modalRevision \|\| !menuEl \|\| menuEl\.style\.display === 'none';/);
  assert.match(ws, /finally \{ checkingCodeagent = false; paint\(\); \}\s*if \(abandoned\(\) \|\| selectedKind !== 'codeagent'\) return null;/);
  assert.match(ws, /submitEl\.dataset\.idle = beforeIdle; \} paint\(\); \}\s*if \(abandoned\(\)\) return null;/);
  assert.match(ws, /if \(abandoned\(\) \|\| !choice \|\| choice\.proceed === false\) return null;/);
  assert.match(ws, /catch \(error\) \{ if \(!abandoned\(\)\) setError\('安装检测失败：' \+ error\.message\); return null; \}/, '作废的点击报错不写进重新打开的启动中心');
});
