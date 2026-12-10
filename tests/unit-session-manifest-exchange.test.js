'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSessionManifestExchange,
  hasOtherActiveInstance,
  manifestPath,
} = require('../core/session-manifest-exchange');
const { registerMemoryReleaseIpc } = require('../main/ipc/memory-release-handlers');

function makeTempDir(t, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-manifest-' + tag + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeIpcMain() {
  const handlers = {};
  return {
    handlers,
    handle(channel, fn) { handlers[channel] = fn; },
  };
}

test('包4#6 关闭态：单实例启动 0 次 manifest 写盘、0 个定时器；单实例点击释放内存照常返回自身会话', async t => {
  const dataDir = makeTempDir(t, 'single');
  const diagDir = path.join(dataDir, 'diagnostics');
  fs.mkdirSync(diagDir, { recursive: true });
  const nowMs = Date.now();
  // 只有自身心跳与一个已退出的旧实例心跳
  fs.writeFileSync(path.join(diagDir, 'process-lifecycle-1001.heartbeat.json'), JSON.stringify({
    pid: 1001, epochMs: nowMs, event: 'heartbeat', phase: 'running', cleanExit: false,
  }));
  fs.writeFileSync(path.join(diagDir, 'process-lifecycle-999.heartbeat.json'), JSON.stringify({
    pid: 999, epochMs: nowMs, event: 'app-quit', phase: 'quit', cleanExit: true,
  }));

  const origSetInterval = global.setInterval;
  const intervals = [];
  global.setInterval = (fn, ms, ...rest) => {
    intervals.push(ms);
    return origSetInterval(fn, ms, ...rest);
  };
  t.after(() => { global.setInterval = origSetInterval; });

  const ipc = fakeIpcMain();
  const res = registerMemoryReleaseIpc(ipc, {
    dataDir,
    appVersion: '5.6.311',
    processRef: { pid: 1001, kill() {} },
    now: () => nowMs,
    delay: async () => {},
    isAlive: pid => pid === 1001,
    inspector: { snapshot: async () => ({ processes: [], byPid: new Map() }) },
    getSessionManager: () => ({
      describeSessionsForMemory: () => [{ id: 's1', title: '本地会话', pids: [] }],
      listLivePtyPids: () => [],
    }),
  });
  t.after(() => res.exchange.stop());

  assert.equal(res.exchange.isStarted(), false, '单实例不应启动 manifest 交换');
  assert.equal(intervals.length, 0, '单实例应注册 0 个定时器');
  assert.equal(fs.existsSync(manifestPath(diagDir, 1001)), false, '单实例不应写 manifest 文件');

  // 单实例点击「释放内存」照常生成清单，且不白起定时器/不写盘
  const plan = await res.scan();
  assert.ok(plan && Array.isArray(plan.items));
  assert.equal(res.exchange.isStarted(), false);
  assert.equal(intervals.length, 0);
  assert.equal(fs.existsSync(manifestPath(diagDir, 1001)), false);
});

test('包4#6 多实例回归：启动时已有第二活实例或后续出现第二实例，自动启动 manifest 并支持跨实例休眠', async t => {
  const dataDir = makeTempDir(t, 'multi');
  const diagDir = path.join(dataDir, 'diagnostics');
  fs.mkdirSync(diagDir, { recursive: true });
  let nowMs = Date.now();
  const alivePids = new Set([2001]);

  // 先启动实例 A（此时只有自己）
  fs.writeFileSync(path.join(diagDir, 'process-lifecycle-2001.heartbeat.json'), JSON.stringify({
    pid: 2001, epochMs: nowMs, event: 'heartbeat', phase: 'running', cleanExit: false,
  }));
  const suspended = [];
  const exA = createSessionManifestExchange({
    diagnosticsDir: diagDir,
    pid: 2001,
    now: () => nowMs,
    isAlive: pid => alivePids.has(pid),
    manifestMs: 1000,
    inboxMs: 250,
    describeSessions: () => [{ id: 'sess-a', title: '窗口A会话' }],
    suspendSession: sid => { suspended.push(sid); return { ok: true }; },
  });
  t.after(() => exA.stop());

  assert.equal(exA.checkPeerInstances(), false);
  assert.equal(exA.isStarted(), false);
  exA.watchForPeers();
  assert.equal(exA.isStarted(), false);

  // 随后启动实例 B：写入 B 的心跳文件
  alivePids.add(2002);
  assert.equal(hasOtherActiveInstance(diagDir, { selfPid: 2002, now: nowMs, isAlive: pid => alivePids.has(pid) }), true);
  fs.writeFileSync(path.join(diagDir, 'process-lifecycle-2002.heartbeat.json'), JSON.stringify({
    pid: 2002, epochMs: nowMs, event: 'heartbeat', phase: 'running', cleanExit: false,
  }));

  // 等待 fs.watch 唤醒实例 A（或在非通知文件系统上用 checkPeerInstances 兜底）
  const deadline = Date.now() + 1500;
  while (!exA.isStarted() && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(exA.isStarted(), true, '第二实例出现后实例 A 自动拉起 manifest 交换');

  // 实例 B 启动时也立即检测到 A 并跨实例发起远程休眠
  const exB = createSessionManifestExchange({
    diagnosticsDir: diagDir,
    pid: 2002,
    now: () => nowMs,
    isAlive: pid => alivePids.has(pid),
    manifestMs: 1000,
    inboxMs: 250,
  });
  t.after(() => exB.stop());
  assert.equal(exB.checkPeerInstances(), true, '后启动的第二实例立即检测到已有实例并启动');

  const outcome = await exB.requestRemoteSuspend(2001, 'sess-a', { timeoutMs: 2000, pollMs: 50 });
  assert.equal(outcome.ok, true, '跨实例远程休眠正常闭环');
  assert.deepEqual(suspended, ['sess-a']);
});
