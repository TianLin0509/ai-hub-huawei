'use strict';
// 会议体检后台单测（M3）：基线差值、三档等级边界、拿不到写 null 不计峰值、共享 serve 按增量计、
// 进程盒关闭时只给 Electron 部分、降采样 240 上限分辨率减半（保留开场）、生命周期与隐私过滤、
// SessionManager 只读进程归因（全部纯 JS 替身，不编译、不写 LOCALAPPDATA、不起外部进程）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { MeetingAsr } = require('../core/company-assistant/meeting-asr');
const { createMeetingHandlers } = require('../core/company-assistant/meeting-ipc');
const { SessionManager } = require('../core/session-manager');
const meetingHealthMod = require('../core/company-assistant/meeting-health');
const {
  THRESHOLDS,
  NOTE_JOB_BOX_DISABLED,
  NOTE_TEMP_UNREADABLE,
  NOTE_EXITED,
  MeetingHealth,
  evaluateHealthLevel,
  appendDownsampledPoint,
  sanitizeHealthRecord,
} = meetingHealthMod;

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function fakeOs({ totalGb = 16, freeGb = 8, cpuBusy = 20 } = {}) {
  let idle = 10_000;
  let total = 20_000;
  let state = { totalGb, freeGb, cpuBusy };
  return {
    set(next) { state = { ...state, ...next }; },
    advance(busyPct = state.cpuBusy, step = 1000) {
      const busy = Math.round(step * Math.max(0, Math.min(100, busyPct)) / 100);
      total += step;
      idle += (step - busy);
    },
    totalmem: () => Math.round(state.totalGb * GB),
    freemem: () => Math.round(state.freeGb * GB),
    cpus: () => [{ times: { user: total - idle, nice: 0, sys: 0, idle, irq: 0 } }],
  };
}

// 进程盒 broker 替身：模拟 enabled/get/list/stats/request(describe/inspect/cpu)，全程不启动 PowerShell。
function createMockJobQos({ enabled = true, breakerOpen = false, shuttingDown = false } = {}) {
  let isEnabled = enabled;
  let isBreakerOpen = breakerOpen;
  let isShuttingDown = shuttingDown;
  const jobs = new Map();       // jobKey -> { key, layer, pid, state, handle, startMs, processes: [...], cpuMs }
  const procs = new Map();      // pid -> { pid, open, startMs, workingSet, privateBytes, cpuMs }
  const calls = [];
  let overrideRequest = null;

  return {
    calls,
    setEnabled(v) { isEnabled = !!v; },
    setBreakerOpen(v) { isBreakerOpen = !!v; },
    setShuttingDown(v) { isShuttingDown = !!v; },
    setOverrideRequest(fn) { overrideRequest = fn; },
    setJob(key, spec) {
      if (!spec) { jobs.delete(key); return; }
      jobs.set(key, {
        key,
        layer: spec.layer || (key.startsWith('serve:') ? 'serve' : 'pty'),
        pid: spec.pid || 0,
        state: spec.state || 'active',
        handle: spec.handle ?? (100 + jobs.size),
        startMs: spec.startMs || 0,
        processes: spec.processes || [],
        cpuMs: spec.cpuMs ?? 0,
      });
    },
    setProc(pid, spec) {
      if (!spec) { procs.delete(pid); return; }
      procs.set(pid, { pid, open: true, startMs: 0, workingSet: 0, privateBytes: 0, cpuMs: 0, ...spec });
    },
    enabled: () => isEnabled,
    stats: () => ({ jobs: jobs.size, breakerOpen: isBreakerOpen, shuttingDown: isShuttingDown, spawns: 0, requests: calls.length }),
    get(key) {
      const j = jobs.get(key);
      return j ? { key: j.key, layer: j.layer, pid: j.pid, state: j.state, handle: j.handle, startMs: j.startMs } : null;
    },
    list() {
      return [...jobs.values()].map(j => ({ key: j.key, layer: j.layer, pid: j.pid, state: j.state, handle: j.handle, startMs: j.startMs }));
    },
    async request(cmd, fields = {}) {
      calls.push({ cmd, fields });
      if (overrideRequest) return overrideRequest(cmd, fields);
      if (!isEnabled) return { ok: false, code: 'not-windows' };
      if (isShuttingDown) return { ok: false, code: 'shutting-down' };
      if (isBreakerOpen) return { ok: false, code: 'broker-unavailable' };
      if (cmd === 'describe') {
        const pid = Number(fields.pid);
        const p = procs.get(pid);
        if (!p || p.open === false) return { ok: true, process: { pid, open: false } };
        return {
          ok: true,
          process: {
            pid,
            open: true,
            startMs: p.startMs,
            priorityClass: 0x20,
            throttleRead: true,
            controlMask: 0,
            stateMask: 0,
            workingSet: p.workingSet,
            privateBytes: p.privateBytes,
            cpuMs: p.cpuMs,
          },
        };
      }
      if (cmd === 'inspect') {
        const j = [...jobs.values()].find(x => x.handle === fields.jobHandle);
        if (!j) return { ok: false, code: 'duplicate-handle' };
        return { ok: true, processes: j.processes.map(p => ({ priorityClass: 0x20, throttleRead: true, controlMask: 0, stateMask: 0, ...p })) };
      }
      if (cmd === 'cpu') {
        const j = [...jobs.values()].find(x => x.handle === fields.jobHandle);
        if (!j) return { ok: false, code: 'duplicate-handle' };
        return { ok: true, cpuMs: j.cpuMs };
      }
      return { ok: false, code: 'unknown-command' };
    },
  };
}

function makeHarness(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = opts.startClock ?? 1_700_000_000_000;
  const timers = new Map();
  let timerId = 0;
  const fakeSetInterval = (fn, ms) => {
    const id = ++timerId;
    const handle = { id, fn, ms, cleared: false, unref() {} };
    timers.set(id, handle);
    return handle;
  };
  const fakeClearInterval = handle => {
    if (handle && timers.has(handle.id)) {
      handle.cleared = true;
      timers.delete(handle.id);
    }
  };
  const osApi = opts.osApi || fakeOs();
  const jobQos = opts.jobQos || createMockJobQos();
  let asrPid = opts.asrPid ?? null;
  let appMetrics = opts.appMetrics !== undefined ? opts.appMetrics : [
    { pid: 1001, type: 'Browser', memory: { workingSetSize: 200 * 1024 }, cpu: { cumulativeCPUUsage: 10, percentCPUUsage: 5 } },
    { pid: 1002, type: 'Tab', memory: { workingSetSize: 300 * 1024 }, cpu: { cumulativeCPUUsage: 20, percentCPUUsage: 10 } },
    { pid: 1003, type: 'GPU', memory: { workingSetSize: 100 * 1024 }, cpu: { cumulativeCPUUsage: 5, percentCPUUsage: 0 } },
  ];
  const sessions = new Map(opts.sessions || []);
  let cpuUtilReads = 0;
  let cpuUtilDisposed = 0;
  let cpuUtilReply = opts.cpuUtilReply ?? { mode: 'time', pct: null, scale: 1, count: 0 };
  const sharedCpuUtility = opts.cpuUtility !== undefined ? opts.cpuUtility : {
    read: () => { cpuUtilReads += 1; return cpuUtilReply; },
    dispose: () => { cpuUtilDisposed += 1; },
    _state: () => ({ running: false, samples: 0, mode: cpuUtilReply?.mode || 'time' }),
  };

  const m = new MeetingCompanion(
    { dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null },
    {
      now: () => clock,
      powerSaveBlocker: false,
      flushMs: 60_000,
      meetingAsr: { status: () => ({ ready: false }), workerPid: () => asrPid, close() {} },
      os: osApi,
      platform: 'win32',
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      getAppMetrics: () => appMetrics,
      inspectSessionProcess: sid => sessions.get(sid) || null,
      getJobQos: () => jobQos,
      getCpuUtility: () => sharedCpuUtility,
      // 进程存在性检查默认「确实不在」，不碰本机真实 pid；要模拟「在但没权限」的用例自己传。
      pidAlive: opts.pidAlive || (() => false),
      ...(opts.extraDeps || {}),
    },
  );
  m.tools = { start: async () => {}, bind() {}, close() {}, unbind() {} };
  m.start = () => {};
  m.tick = async () => {};
  t.after(() => { if (!m.closed) m.close(); });

  return {
    root, m, osApi, jobQos, timers, sessions,
    get clock() { return clock; },
    advance(ms) { clock += ms; },
    setAsrPid(p) { asrPid = p; },
    setAppMetrics(v) { appMetrics = v; },
    setCpuUtilReply(v) { cpuUtilReply = v; },
    get cpuUtilReads() { return cpuUtilReads; },
    get cpuUtilDisposed() { return cpuUtilDisposed; },
  };
}

test('基线差值与进程盒归因：Hub 自身取差值且不负，转写走 describe，伴侣走盒 inspect+cpu，复用底栏 cpuUtility', async t => {
  const h = makeHarness(t, {
    appMetrics: [
      { pid: 1001, type: 'Browser', memory: { workingSetSize: 200 * 1024 }, cpu: { cumulativeCPUUsage: 10.0, percentCPUUsage: 10 } }, // 0.1 核基线
      { pid: 1002, type: 'Tab', memory: { workingSetSize: 300 * 1024 }, cpu: { cumulativeCPUUsage: 20.0, percentCPUUsage: 10 } },     // 0.1 核基线
      { pid: 1003, type: 'GPU', memory: { workingSetSize: 100 * 1024 }, cpu: { cumulativeCPUUsage: 5.0, percentCPUUsage: 0 } },       // 0.0 核基线
    ],
  });

  const meeting = h.m.create({ title: '基线差值与盒归因' });
  const startClock = h.clock;
  const ptyJobKey = `pty:${meeting.sessionId}:1`;
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: ptyJobKey, shared: false });

  // 10 秒后第一次采样：
  // - Browser 250 MB（基线 200 → +50 MB），CPU +3.0s/10s = 0.30 核（基线 0.10 → +0.20 核）
  // - Tab 280 MB（低于基线 300 → 截断为 0 MB），CPU +1.0s/10s = 0.10 核（基线 0.10 → 0 核）
  // - GPU 160 MB（基线 100 → +60 MB），CPU +1.5s/10s = 0.15 核（基线 0 → +0.15 核）
  // - ASR 400 MB（describe 单进程），开录后新建，CPU 2000ms/10s = 0.20 核
  // - Companion 盒（inspect + cpu）：根 3001 (50 MB) + 子进程 3002 (1200 MB) = 1250 MB，整盒累计 CPU 4000ms/10s = 0.40 核
  h.advance(10_000);
  h.osApi.advance(35, 1000);
  h.setAppMetrics([
    { pid: 1001, type: 'Browser', memory: { workingSetSize: 250 * 1024 }, cpu: { cumulativeCPUUsage: 13.0 } },
    { pid: 1002, type: 'Tab', memory: { workingSetSize: 280 * 1024 }, cpu: { cumulativeCPUUsage: 21.0 } },
    { pid: 1003, type: 'GPU', memory: { workingSetSize: 160 * 1024 }, cpu: { cumulativeCPUUsage: 6.5 } },
  ]);
  h.jobQos.setProc(2001, { open: true, startMs: startClock + 1000, workingSet: 400 * MB, privateBytes: 380 * MB, cpuMs: 2000 });
  h.jobQos.setJob(ptyJobKey, {
    layer: 'pty',
    pid: 3001,
    handle: 501,
    startMs: startClock + 2000,
    processes: [
      { pid: 3001, open: true, startMs: startClock + 2000, workingSet: 50 * MB, privateBytes: 40 * MB, cpuMs: 500 },
      { pid: 3002, open: true, startMs: startClock + 2500, workingSet: 1200 * MB, privateBytes: 1100 * MB, cpuMs: 3000 },
    ],
    cpuMs: 4000, // 含一个已退出短命子进程的 500ms
  });

  const snap = await h.m.health.sampleNow();
  assert.equal(snap.ok, true);
  assert.equal(snap.level, 'ok');
  const byKey = Object.fromEntries(snap.parts.map(p => [p.key, p]));
  assert.equal(byKey['hub-main'].memMb, 50);
  assert.equal(byKey['hub-main'].cpuCores, 0.2);
  assert.equal(byKey['hub-ui'].memMb, 0);
  assert.equal(byKey['hub-ui'].cpuCores, 0);
  assert.equal(byKey.gpu.memMb, 60);
  assert.equal(byKey.gpu.cpuCores, 0.15);
  assert.equal(byKey.asr.memMb, 400);
  assert.equal(byKey.asr.cpuCores, 0.2);
  assert.equal(byKey.companion.memMb, 1250);
  assert.equal(byKey.companion.cpuCores, 0.4);
  assert.equal(snap.meeting.memMb, 50 + 0 + 60 + 400 + 1250);
  assert.equal(snap.meeting.cpuCores, 0.95);
  assert.equal(snap.peak.topKey, 'companion');
  assert.equal(snap.peak.topLabel, '会议伴侣');
  assert.equal(snap.summary, '本场最高多占 1.7 GB，主要来自会议伴侣');
  assert.ok(h.cpuUtilReads >= 2, '复用了注入的共享 cpuUtility');

  h.m.control(meeting.id, 'stop');
  assert.equal(h.cpuUtilDisposed, 0, '共享底栏 cpuUtility 不得被会议结束销毁');
});

test('等级判定三档边界：剩余物理内存 15%/8% 与整机 CPU 连续 30 秒 > 85%', async t => {
  assert.equal(THRESHOLDS.MEM_FREE_WARN_PCT, 15);
  assert.equal(THRESHOLDS.MEM_FREE_BAD_PCT, 8);
  assert.equal(THRESHOLDS.CPU_HIGH_WARN_PCT, 85);
  assert.equal(THRESHOLDS.CPU_HIGH_STREAK_MS, 30_000);
  assert.ok(Object.isFrozen(THRESHOLDS));

  const parts = [
    { key: 'hub-main', label: 'Hub 主进程', memMb: 120, cpuCores: 0.1, note: '' },
    { key: 'companion', label: '会议伴侣', memMb: 1433.6, cpuCores: 0.8, note: '' },
  ];
  const meeting = { memMb: 1553.6, cpuCores: 0.9 };

  assert.equal(evaluateHealthLevel({ system: { memFreeGb: 2.4, memUsedPct: 85, cpuPct: 20 }, memFreePct: 15.0, parts, meeting }).level, 'ok');
  const w1 = evaluateHealthLevel({ system: { memFreeGb: 2.1, memUsedPct: 86, cpuPct: 20 }, memFreePct: 14.9, parts, meeting });
  assert.equal(w1.level, 'warn');
  assert.match(w1.reason, /内存紧.*2\.1 GB.*会议伴侣.*1\.4 GB/);

  const w2 = evaluateHealthLevel({ system: { memFreeGb: 1.3, memUsedPct: 92, cpuPct: 20 }, memFreePct: 8.0, parts, meeting });
  assert.equal(w2.level, 'warn');

  const b1 = evaluateHealthLevel({ system: { memFreeGb: 1.2, memUsedPct: 92, cpuPct: 20 }, memFreePct: 7.9, parts, meeting });
  assert.equal(b1.level, 'bad');
  assert.match(b1.reason, /内存很紧.*1\.2 GB.*会议伴侣/);

  const h = makeHarness(t);
  h.osApi.set({ totalGb: 16, freeGb: 8 });
  h.m.create({ title: 'CPU 持续高载边界' });

  for (let i = 0; i < 4; i++) {
    h.advance(10_000);
    h.osApi.advance(85, 1000);
    const s = await h.m.health.sampleNow();
    assert.equal(s.system.cpuPct, 85);
    assert.equal(s.level, 'ok', 'CPU 恰好 85% 不应触发 warn');
  }
  h.advance(10_000); h.osApi.advance(86, 1000);
  assert.equal((await h.m.health.sampleNow()).level, 'ok');
  h.advance(10_000); h.osApi.advance(86, 1000);
  assert.equal((await h.m.health.sampleNow()).level, 'ok');
  h.advance(10_000); h.osApi.advance(86, 1000);
  const cpuWarn = await h.m.health.sampleNow();
  assert.equal(cpuWarn.level, 'warn');
  assert.match(cpuWarn.reason, /CPU 偏高.*30 秒.*86%/);

  h.advance(10_000); h.osApi.advance(60, 1000);
  assert.equal((await h.m.health.sampleNow()).level, 'ok');
  h.advance(10_000); h.osApi.advance(95, 1000);
  assert.equal((await h.m.health.sampleNow()).level, 'ok', '回落后计时清零');

  // 旧版 Windows 注入共享 cpuUtility 返回 utility 读数时优先采用
  h.setCpuUtilReply({ mode: 'utility', pct: 42.4, scale: 1.4, count: 5 });
  h.advance(10_000); h.osApi.advance(20, 1000);
  assert.equal((await h.m.health.sampleNow()).system.cpuPct, 42);
});

test('共享 serve 按增量计：开录前已存在只计增长，开录后才起整份计入，部分名与 summary 不写「主要来自会议伴侣」', async t => {
  // 场景 A：开录前已存在的共享 serve（800 MB）挂了本场 2 个会话
  const h = makeHarness(t);
  const preStart = h.clock - 300_000;
  const serveJobKey = 'serve:acct-default:1';
  h.jobQos.setJob(serveJobKey, {
    layer: 'serve',
    pid: 5000,
    handle: 701,
    startMs: preStart,
    processes: [
      { pid: 5000, open: true, startMs: preStart, workingSet: 600 * MB, privateBytes: 580 * MB },
      { pid: 5001, open: true, startMs: preStart + 1000, workingSet: 200 * MB, privateBytes: 180 * MB },
    ],
    cpuMs: 40_000,
  });

  // create() 触发开录瞬间抓基线（800 MB, 40_000 ms）
  const meeting = h.m.create({ title: '共享 serve 增量验证' });
  await h.m.health.active.baselineReady;
  const loaded = h.m.load(meeting.id);
  loaded.questionSessionId = 'q-session-2';
  h.m.save(loaded);

  const serveInfo = { mode: 'serve', pid: 5000, jobKey: serveJobKey, shared: true, serveKey: 'acct-default' };
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, ...serveInfo });
  h.sessions.set('q-session-2', { sessionId: 'q-session-2', ...serveInfo });

  // 第 1 拍：共享 serve 从 800 MB 涨到 950 MB（增长 +150 MB），CPU 从 40000 涨到 44000（0.40 核）
  h.advance(10_000);
  h.osApi.advance(25, 1000);
  h.jobQos.setJob(serveJobKey, {
    layer: 'serve',
    pid: 5000,
    handle: 701,
    startMs: preStart,
    processes: [
      { pid: 5000, open: true, startMs: preStart, workingSet: 700 * MB, privateBytes: 680 * MB },
      { pid: 5001, open: true, startMs: preStart + 1000, workingSet: 250 * MB, privateBytes: 220 * MB },
    ],
    cpuMs: 44_000,
  });
  const s1 = await h.m.health.sampleNow();
  const c1 = s1.parts.find(p => p.key === 'companion');
  assert.equal(c1.label, '共享后台进程（含本场 2 个会话）');
  assert.equal(c1.memMb, 150, '开录前已存在的共享 serve 只计开录后增长，且两个会话不重复计数');
  assert.equal(c1.cpuCores, 0.4);
  assert.match(c1.note, /按开录后增长计/);
  assert.equal(s1.peak.topKey, 'companion');
  assert.equal(s1.peak.topLabel, '共享后台进程（含本场 2 个会话）');
  assert.equal(s1.summary, '本场最高多占 150 MB，主要来自共享后台进程（含本场 2 个会话）');
  assert.equal(s1.summary.includes('主要来自会议伴侣'), false, 'summary 不得把共享 serve 说成「主要来自会议伴侣」');

  // 场景 B：开录后才启动的共享 serve → 整份计入
  const h2 = makeHarness(t);
  const m2 = h2.m.create({ title: '开录后新启共享 serve' });
  const newServeStart = h2.clock + 1000;
  const newServeKey = 'serve:acct-new:1';
  h2.sessions.set(m2.sessionId, { sessionId: m2.sessionId, mode: 'serve', pid: 6000, jobKey: newServeKey, shared: true, serveKey: 'acct-new' });
  h2.advance(10_000);
  h2.osApi.advance(30, 1000);
  h2.jobQos.setJob(newServeKey, {
    layer: 'serve',
    pid: 6000,
    handle: 702,
    startMs: newServeStart,
    processes: [{ pid: 6000, open: true, startMs: newServeStart, workingSet: 480 * MB, privateBytes: 450 * MB }],
    cpuMs: 2500,
  });
  const sNew = await h2.m.health.sampleNow();
  const cNew = sNew.parts.find(p => p.key === 'companion');
  assert.equal(cNew.label, '共享后台进程（含本场 1 个会话）');
  assert.equal(cNew.memMb, 480, '开录后才起的共享 serve 整份计入');
  assert.equal(cNew.cpuCores, 0.25);
  assert.match(cNew.note, /整份计入/);
  assert.equal(sNew.summary, '本场最高多占 480 MB，主要来自共享后台进程（含本场 1 个会话）');
});

test('拿不到写 null 不计峰值：超时、broker 报错、熔断冷却期写「暂时读不到」而非「已退出」', async t => {
  // 场景 1：先正常采到一次峰值，后续超时 / 报错 / 熔断都写 null +「暂时读不到」，不污染合计与峰值
  const h = makeHarness(t, { extraDeps: { healthExternalTimeoutMs: 40 } });
  const meeting = h.m.create({ title: '拿不到不计峰值' });
  const startClock = h.clock;
  const ptyKey = `pty:${meeting.sessionId}:1`;
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: ptyKey, shared: false });
  h.jobQos.setProc(2001, { open: true, startMs: startClock + 100, workingSet: 300 * MB, cpuMs: 1000 });
  h.jobQos.setJob(ptyKey, {
    layer: 'pty', pid: 3001, handle: 601, startMs: startClock + 100,
    processes: [{ pid: 3001, open: true, startMs: startClock + 100, workingSet: 500 * MB }],
    cpuMs: 2000,
  });

  h.advance(10_000);
  const sOk = await h.m.health.sampleNow();
  assert.equal(sOk.meeting.memMb, 800);
  assert.equal(sOk.peak.memMb, 800);
  assert.equal(sOk.peak.topKey, 'companion');

  // 1a) broker 超时（挂起不回包）
  h.jobQos.setOverrideRequest(() => new Promise(() => {}));
  h.advance(10_000);
  const sTimeout = await h.m.health.sampleNow();
  const tAsr = sTimeout.parts.find(p => p.key === 'asr');
  const tComp = sTimeout.parts.find(p => p.key === 'companion');
  assert.equal(tAsr.memMb, null);
  assert.equal(tAsr.cpuCores, null);
  assert.equal(tAsr.note, NOTE_TEMP_UNREADABLE);
  assert.notEqual(tAsr.note, NOTE_EXITED);
  assert.equal(tComp.memMb, null);
  assert.equal(tComp.cpuCores, null);
  assert.equal(tComp.note, NOTE_TEMP_UNREADABLE);
  assert.equal(sTimeout.meeting.memMb, 0, '超时项不计入合计，仅计入可读的 Electron 部分');
  assert.equal(sTimeout.peak.memMb, 800, '峰值保持历史真实值不被破坏');

  // 1b) broker 返回失败（broker-exit）
  h.jobQos.setOverrideRequest(async () => ({ ok: false, code: 'broker-exit' }));
  h.advance(10_000);
  const sErr = await h.m.health.sampleNow();
  assert.equal(sErr.parts.find(p => p.key === 'asr').note, NOTE_TEMP_UNREADABLE);
  assert.equal(sErr.parts.find(p => p.key === 'companion').note, NOTE_TEMP_UNREADABLE);

  // 1c) broker 熔断冷却期（breakerOpen = true）
  h.jobQos.setOverrideRequest(null);
  h.jobQos.setBreakerOpen(true);
  h.advance(10_000);
  const sCool = await h.m.health.sampleNow();
  assert.equal(sCool.parts.find(p => p.key === 'asr').note, NOTE_TEMP_UNREADABLE);
  assert.equal(sCool.parts.find(p => p.key === 'companion').note, NOTE_TEMP_UNREADABLE);

  // 场景 2：全部部分都拿不到（appMetrics 为空 + broker 失败）→ meeting.memMb=null、peak 保持 null
  const hEmpty = makeHarness(t, { appMetrics: null });
  const mEmpty = hEmpty.m.create({ title: '全空不计峰值' });
  hEmpty.setAsrPid(2002);
  hEmpty.sessions.set(mEmpty.sessionId, { sessionId: mEmpty.sessionId, mode: 'pty', pid: 3002, jobKey: `pty:${mEmpty.sessionId}:1`, shared: false });
  hEmpty.jobQos.setBreakerOpen(true);
  hEmpty.advance(10_000);
  const sNone = await hEmpty.m.health.sampleNow();
  assert.equal(sNone.meeting.memMb, null);
  assert.equal(sNone.meeting.cpuCores, null);
  assert.equal(sNone.peak, null, '全不可读时不产生假峰值');
});

test('进程盒关闭时只给 Electron 部分：外部写「这台电脑没开进程盒，读不到」且零 broker 请求', async t => {
  const jobQos = createMockJobQos({ enabled: false });
  const h = makeHarness(t, { jobQos });
  const meeting = h.m.create({ title: '进程盒关闭验证' });
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: `pty:${meeting.sessionId}:1`, shared: false });

  h.advance(10_000);
  h.setAppMetrics([
    { pid: 1001, type: 'Browser', memory: { workingSetSize: 230 * 1024 }, cpu: { cumulativeCPUUsage: 12 } },
    { pid: 1002, type: 'Tab', memory: { workingSetSize: 340 * 1024 }, cpu: { cumulativeCPUUsage: 23 } },
    { pid: 1003, type: 'GPU', memory: { workingSetSize: 120 * 1024 }, cpu: { cumulativeCPUUsage: 6 } },
  ]);

  const snap = await h.m.health.sampleNow();
  const byKey = Object.fromEntries(snap.parts.map(p => [p.key, p]));
  assert.equal(byKey['hub-main'].memMb, 30);
  assert.equal(byKey['hub-ui'].memMb, 40);
  assert.equal(byKey.gpu.memMb, 20);
  assert.equal(byKey.asr.memMb, null);
  assert.equal(byKey.asr.cpuCores, null);
  assert.equal(byKey.asr.note, NOTE_JOB_BOX_DISABLED);
  assert.equal(byKey.companion.memMb, null);
  assert.equal(byKey.companion.cpuCores, null);
  assert.equal(byKey.companion.note, NOTE_JOB_BOX_DISABLED);
  assert.equal(snap.meeting.memMb, 90, '仅统计 Electron 部分');
  assert.equal(jobQos.calls.length, 0, '进程盒关闭时绝不发起 broker 请求');
});

test('进程确认退出写 null +「已退出」，不造数', async t => {
  const h = makeHarness(t);
  const meeting = h.m.create({ title: '进程确认退出' });
  const startClock = h.clock;
  const ptyKey = `pty:${meeting.sessionId}:1`;
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: ptyKey, shared: false });

  h.advance(10_000);
  h.jobQos.setProc(2001, { open: true, startMs: startClock + 500, workingSet: 350 * MB, cpuMs: 1000 });
  h.jobQos.setJob(ptyKey, {
    layer: 'pty', pid: 3001, handle: 605, startMs: startClock + 500,
    processes: [{ pid: 3001, open: true, startMs: startClock + 500, workingSet: 900 * MB }],
    cpuMs: 2000,
  });
  const s1 = await h.m.health.sampleNow();
  assert.equal(s1.parts.find(p => p.key === 'asr').memMb, 350);
  assert.equal(s1.parts.find(p => p.key === 'companion').memMb, 900);

  // broker 明确返回 open=false 与空盒 processes=[]，同时 GPU 不在 appMetrics 里
  h.advance(10_000);
  h.setAppMetrics([
    { pid: 1001, type: 'Browser', memory: { workingSetSize: 210 * 1024 }, cpu: { cumulativeCPUUsage: 11 } },
    { pid: 1002, type: 'Tab', memory: { workingSetSize: 310 * 1024 }, cpu: { cumulativeCPUUsage: 21 } },
  ]);
  h.jobQos.setProc(2001, { open: false });
  h.jobQos.setJob(ptyKey, { layer: 'pty', pid: 3001, handle: 605, startMs: startClock + 500, processes: [], cpuMs: 2000 });
  const s2 = await h.m.health.sampleNow();
  const byKey = Object.fromEntries(s2.parts.map(p => [p.key, p]));
  assert.equal(byKey.gpu.memMb, null);
  assert.equal(byKey.gpu.cpuCores, null);
  assert.equal(byKey.asr.memMb, null);
  assert.equal(byKey.asr.cpuCores, null);
  assert.equal(byKey.asr.note, NOTE_EXITED);
  assert.equal(byKey.companion.memMb, null);
  assert.equal(byKey.companion.cpuCores, null);
  assert.equal(byKey.companion.note, NOTE_EXITED);
});

test('打不开进程但它还在（权限不够）：写 null +「暂时读不到」，不写「已退出」', async t => {
  const h = makeHarness(t, { pidAlive: () => true });
  const meeting = h.m.create({ title: '权限不够' });
  const startClock = h.clock;
  const ptyKey = `pty:${meeting.sessionId}:1`;
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: ptyKey, shared: false });
  h.advance(10_000);
  h.jobQos.setProc(2001, { open: false });
  h.jobQos.setJob(ptyKey, {
    layer: 'pty', pid: 3001, handle: 605, startMs: startClock + 500,
    processes: [{ pid: 3001, open: false }],
    cpuMs: 2000,
  });
  const s1 = await h.m.health.sampleNow();
  const byKey = Object.fromEntries(s1.parts.map(p => [p.key, p]));
  assert.equal(byKey.asr.memMb, null);
  assert.equal(byKey.asr.note, NOTE_TEMP_UNREADABLE);
  assert.equal(byKey.companion.memMb, null);
  assert.equal(byKey.companion.note, NOTE_TEMP_UNREADABLE);
});

test('某一拍采样整体出错：不变成未处理的异步错误，外部各部分改写「暂时读不到」，合计与等级按读得到的重算，下一拍照常', async t => {
  const h = makeHarness(t);
  const meeting = h.m.create({ title: '采样出错' });
  const startClock = h.clock;
  const ptyKey = `pty:${meeting.sessionId}:1`;
  h.setAsrPid(2001);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 3001, jobKey: ptyKey, shared: false });
  assert.equal(h.timers.size, 1);
  // 先正常采一拍，外部两部分都有数，合计里含它们
  h.advance(10_000);
  h.jobQos.setProc(2001, { open: true, startMs: startClock + 500, workingSet: 350 * MB, cpuMs: 1000 });
  h.jobQos.setJob(ptyKey, {
    layer: 'pty', pid: 3001, handle: 605, startMs: startClock + 500,
    processes: [{ pid: 3001, open: true, startMs: startClock + 500, workingSet: 900 * MB }],
    cpuMs: 2000,
  });
  const good = await h.m.health.sampleNow();
  assert.ok(good.meeting.memMb >= 1250, '正常一拍合计含转写与伴侣');
  const unhandled = [];
  const onUnhandled = e => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const real = h.m.health.sampleNow.bind(h.m.health);
  h.m.health.sampleNow = async () => { throw new Error('采样炸了'); };
  [...h.timers.values()][0].fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(unhandled.length, 0, '出错不能冒成未处理的异步错误');
  const latest = h.m.health.active.latest;
  for (const key of ['asr', 'companion']) {
    const part = latest.parts.find(p => p.key === key);
    assert.equal(part.memMb, null); assert.equal(part.note, NOTE_TEMP_UNREADABLE);
  }
  const hubOnly = latest.parts.filter(p => p.key !== 'asr' && p.key !== 'companion').map(p => p.memMb).filter(Number.isFinite).reduce((a, b) => a + b, 0);
  assert.equal(latest.meeting.memMb, Math.round(hubOnly * 10) / 10, '合计不再含读不到的两部分');
  assert.ok(latest.meeting.memMb < good.meeting.memMb);
  assert.equal(h.m.health.active.peak.memMb, good.peak.memMb, '出错的一拍不进峰值');
  h.m.health.sampleNow = real;
  assert.equal(h.timers.size, 1, '定时器还在，下一拍照常');
});

test('降采样：每分钟保留尖峰，超过 240 个点合并相邻两点（降分辨率）且保留开场点', () => {
  const start = 1_700_000_000_000;
  let points = [];
  // 第 0 分钟（开场）内 6 次采样，其中第 3 次是内存尖峰 + warn
  for (let i = 0; i < 6; i++) {
    const spike = i === 3;
    points = appendDownsampledPoint(points, {
      at: start + i * 10_000,
      level: spike ? 'warn' : 'ok',
      meeting: { memMb: spike ? 2048 : 300, cpuCores: spike ? 1.5 : 0.2 },
      system: { memUsedPct: spike ? 88 : 50, cpuPct: spike ? 90 : 20 },
      parts: [{ key: 'companion', label: '会议伴侣', memMb: spike ? 1800 : 200, cpuCores: 0.2, note: '' }],
    }, start);
  }
  assert.equal(points.length, 1);
  assert.equal(points[0].level, 'warn');
  assert.equal(points[0].memMb, 2048);

  // 连续写入 300 分钟（5 小时）：超过 240 后按 2 分钟桶合并，长度严格 <= 240，且开场点与结尾点都在
  for (let min = 1; min <= 300; min++) {
    points = appendDownsampledPoint(points, {
      at: start + min * 60_000,
      level: 'ok',
      meeting: { memMb: 100 + min, cpuCores: 0.2 },
      system: { memUsedPct: 55, cpuPct: 25 },
      parts: [{ key: 'hub-ui', label: '界面与录制', memMb: 100 + min, cpuCores: 0.2, note: '' }],
    }, start);
    assert.ok(points.length <= THRESHOLDS.DOWNSAMPLE_MAX_POINTS, `第 ${min} 分钟点列长度 ${points.length} <= 240`);
  }
  assert.equal(points[0].at, start + 30_000, '开场第 0 分钟尖峰点保留，不得丢弃');
  assert.equal(points[0].level, 'warn');
  assert.equal(points[0].memMb, 2048);
  assert.equal(points[points.length - 1].at, start + 300 * 60_000, '结尾点保留');
  assert.equal(points[points.length - 1].memMb, 400);
});

test('生命周期与隐私：暂停续采、结束/中断/关闭即停、meeting.json 与 IPC 不含 pid 与命令行', async t => {
  const h = makeHarness(t);
  const meeting = h.m.create({ title: '隐私与生命周期验证' });
  const startClock = h.clock;
  const secretPid = 424242;
  const ptyKey = `pty:${meeting.sessionId}:1`;

  assert.equal(h.timers.size, 1, '开录后启动唯一 10 秒定时器');
  h.setAsrPid(secretPid);
  h.sessions.set(meeting.sessionId, { sessionId: meeting.sessionId, mode: 'pty', pid: 515151, jobKey: ptyKey, shared: false });

  h.advance(10_000);
  h.jobQos.setProc(secretPid, { open: true, startMs: startClock + 100, workingSet: 512 * MB, cpuMs: 1200 });
  h.jobQos.setJob(ptyKey, {
    layer: 'pty', pid: 515151, handle: 610, startMs: startClock + 200,
    processes: [{ pid: 515151, open: true, startMs: startClock + 200, workingSet: 2662.4 * MB }],
    cpuMs: 3000,
  });
  await h.m.health.sampleNow();

  // 暂停期间不停采样（meeting.js 无需专门 pause/resume 钩子，sampleNow 按状态继续采）
  h.m.control(meeting.id, 'pause');
  assert.equal(h.timers.size, 1, '暂停中保持采样');
  h.advance(10_000);
  const pausedSnap = await h.m.health.sampleNow();
  assert.ok(pausedSnap && pausedSnap.meeting.memMb >= 3000);

  h.m.control(meeting.id, 'resume');
  assert.equal(h.timers.size, 1);

  // 结束会议：立即停采、写入 meeting.json
  h.m.control(meeting.id, 'stop');
  assert.equal(h.timers.size, 0, '会议结束后立即停定时器');
  assert.equal(await h.m.health.sampleNow(), null, '结束后不再采样');

  const rawJson = fs.readFileSync(path.join(h.m.dir(meeting.id), 'meeting.json'), 'utf8');
  const parsed = JSON.parse(rawJson);
  assert.ok(parsed.health && parsed.health.peak, 'meeting.json 写入 health.peak');
  assert.match(parsed.health.summary, /^本场最高多占 .*，主要来自会议伴侣$/);
  assert.ok(Array.isArray(parsed.health.points) && parsed.health.points.length >= 1);

  const handlers = createMeetingHandlers({ meetings: h.m });
  const ipcEnded = await handlers['meeting-health']({ id: meeting.id });
  const serializedAll = rawJson + '\n' + JSON.stringify(ipcEnded) + '\n' + JSON.stringify(pausedSnap);
  assert.equal(serializedAll.includes(String(secretPid)), false, '不得出现转写 pid');
  assert.equal(serializedAll.includes('515151'), false, '不得出现伴侣 pid');
  assert.equal(/"(?:pid|ppid|cmd|commandLine)"/.test(JSON.stringify(parsed.health)), false, 'health 字段不得含 pid/cmd 键');

  assert.equal(ipcEnded.ok, true);
  assert.equal(ipcEnded.peak.topKey, 'companion');
  assert.equal(ipcEnded.summary, parsed.health.summary);
  assert.equal(await handlers['meeting-health']({ id: '00000000-0000-0000-0000-000000000000' }), null);

  // 中断即停；继续录制立即续采；Hub 关闭即停
  const m2 = h.m.create({ title: '中断与续录' });
  assert.equal(h.timers.size, 1);
  h.advance(10_000);
  await h.m.health.sampleNow();
  assert.equal(h.m.interrupt(m2.id, '窗口关闭'), true);
  assert.equal(h.timers.size, 0, '意外中断后立即停采');
  h.m.control(m2.id, 'continue');
  assert.equal(h.timers.size, 1, '点「继续录制」立即续采，不等页面来查');
  const resumedSnap = handlers['meeting-health']({ id: m2.id });
  assert.equal(resumedSnap.ok, true);
  assert.equal(h.timers.size, 1, '续录后查询体检不重复起定时器');
  h.m.close();
  assert.equal(h.timers.size, 0, 'Hub 关闭后立即停采');
});

test('模块清理：无测试钩子导出、模块级单次 exit 监听、MeetingAsr.workerPid 与白名单过滤', () => {
  assert.equal('getLastHealthInstance' in meetingHealthMod, false, '生产代码不暴露测试钩子');
  assert.equal('createResidentTreeSampler' in meetingHealthMod, false, '已删除运行时 C# 与自建 PowerShell 采样器');

  const before = process.listenerCount('exit');
  const instances = [];
  for (let i = 0; i < 4; i++) {
    const inst = new MeetingHealth({ healthTargets: () => ({ id: `m-${i}`, state: 'recording', startedAt: 1000, sessionIds: [] }) }, {
      getJobQos: () => createMockJobQos({ enabled: false }),
      setInterval: () => ({ unref() {} }),
      clearInterval() {},
    });
    inst.start(`m-${i}`);
    instances.push(inst);
  }
  const after = process.listenerCount('exit');
  assert.ok(after - before <= 1, `多实例只挂一次模块级 exit 监听（差值 ${after - before}）`);
  for (const inst of instances) inst.close();

  const asr = new MeetingAsr(os.tmpdir());
  assert.equal(asr.workerPid(), null);
  asr.child = { pid: 8888 };
  assert.equal(asr.workerPid(), 8888);
  asr.child = null;
  assert.equal(asr.workerPid(), null);

  const cleaned = sanitizeHealthRecord({
    peak: { at: 1000, memMb: 512.34, sysMemUsedPct: 72.9, topKey: 'asr', topLabel: '本地转写', pid: 9999, cmd: 'secret' },
    summary: '本场最高多占 512 MB，主要来自本地转写',
    points: Array.from({ length: 300 }, (_, i) => ({
      at: 1000 + i * 60_000, level: i === 0 ? 'bad' : 'ok', memMb: i === 0 ? 1800 : 100 + i,
      cpuCores: 0.456, sysMemUsedPct: 72.9, sysCpuPct: 33.4, topKey: 'asr', pid: 9999, commandLine: 'secret',
    })),
    extraLeak: 'should-be-dropped',
  });
  assert.equal(JSON.stringify(cleaned).includes('9999'), false);
  assert.equal(JSON.stringify(cleaned).includes('secret'), false);
  assert.equal(JSON.stringify(cleaned).includes('extraLeak'), false);
  assert.ok(cleaned.points.length <= 240);
  assert.equal(cleaned.points[0].at, 1000, '清洗压缩同样保留开场点');
  assert.equal(cleaned.points[0].level, 'bad');
  assert.deepEqual(cleaned.peak, { at: 1000, memMb: 512.3, sysMemUsedPct: 73, topKey: 'asr', topLabel: '本地转写' });
});

test('SessionManager.inspectSessionProcess：区分 PTY 盒、共享 serve 盒、成员专用 serve 与远端会话', () => {
  const sm = new SessionManager();
  const ptyObj = { pid: 7101 };
  sm.sessions.set('s-pty', { info: { kind: 'codeagent', codeagentRunMode: 'pty' }, pty: ptyObj });
  sm._ptyJobKeys.set(ptyObj, 'pty:s-pty:1');

  sm.sessions.set('s-serve', {
    info: { kind: 'codeagent', codeagentRunMode: 'serve' },
    pty: { host: { pid: 7201, key: 'acct-a', jobKey: 'serve:acct-a:2', remote: false }, terminal: { pid: 7202 } },
  });
  sm.sessions.set('s-member', {
    info: { kind: 'codeagent', codeagentRunMode: 'serve', codeagentMemberCard: true },
    pty: { host: { pid: 7301, key: 'member:s-member', jobKey: 'serve:member:s-member:3', remote: false } },
  });
  sm.sessions.set('s-assistant', {
    info: { kind: 'codeagent', codeagentRunMode: 'serve', purpose: 'company-assistant' },
    pty: { host: { pid: 7351, key: 'member:assistant-s-assistant', jobKey: 'serve:member:assistant-s-assistant:4', remote: false, idleCloseMs: 0 } },
  });
  sm.sessions.set('s-remote', {
    info: { kind: 'codeagent', codeagentRunMode: 'serve' },
    pty: { host: { remote: true }, terminal: null },
  });
  sm.sessions.set('s-gone', { info: { kind: 'codeagent' }, pty: { pid: 7401 }, confirmedExit: true });

  assert.deepEqual(sm.inspectSessionProcess('s-pty'), { sessionId: 's-pty', mode: 'pty', pid: 7101, jobKey: 'pty:s-pty:1', shared: false });
  assert.deepEqual(sm.inspectSessionProcess('s-serve'), {
    sessionId: 's-serve', mode: 'serve', pid: 7201, jobKey: 'serve:acct-a:2', shared: true, serveKey: 'acct-a', terminalPid: 7202,
  });
  assert.deepEqual(sm.inspectSessionProcess('s-member'), {
    sessionId: 's-member', mode: 'serve', pid: 7301, jobKey: 'serve:member:s-member:3', shared: false, serveKey: 'member:s-member', terminalPid: null,
  });
  assert.deepEqual(sm.inspectSessionProcess('s-assistant'), {
    sessionId: 's-assistant', mode: 'serve', pid: 7351, jobKey: 'serve:member:assistant-s-assistant:4', shared: false, serveKey: 'member:assistant-s-assistant', terminalPid: null,
  });
  assert.deepEqual(sm.inspectSessionProcess('s-remote'), {
    sessionId: 's-remote', mode: 'remote', pid: null, jobKey: '', shared: true, terminalPid: null,
  });
  assert.equal(sm.inspectSessionProcess('s-gone'), null);
  assert.equal(sm.inspectSessionProcess('no-such'), null);
});
