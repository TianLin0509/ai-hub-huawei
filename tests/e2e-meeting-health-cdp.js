'use strict';
// 会议体检 60 秒隔离 Hub 验收（M3）：
// 在隔离 HUB-H（隐藏窗口、独立数据目录）里跑一场 60 秒模拟会议（含真实模拟转写子进程，全程走现有 win32-job-qos broker），
// 每 10 秒经 IPC `company-assistant:meeting-health` 采样并打印 6 次返回值；
// 统计 broker 在 60 秒稳态期内的新增启动次数（目标 0 次/10s）与自身 CPU 开销（broker CPU 增量 ÷ 墙钟时间，目标 < 1%）；
// 最后结束会议，核对立即停采、`meeting.json` 写入 health 且不含 pid / 命令行。
//
// 用法：node tests/e2e-meeting-health-cdp.js [--seconds 60]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const SECONDS = Math.max(20, Number(arg('seconds', 60)) || 60);
const EXPECTED_SAMPLES = Math.max(2, Math.floor(SECONDS / 10));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

async function connectMainInspector(port) {
  let list = null;
  for (let i = 0; i < 100 && !list; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { await _waitMs(200); }
  }
  const url = list?.[0]?.webSocketDebuggerUrl;
  if (!url) throw new Error('main inspector not ready');
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    const w = waiting.get(msg.id);
    if (w) { waiting.delete(msg.id); w(msg); }
  };
  const evaluate = expression => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, msg => {
      if (msg.error || msg.result?.exceptionDetails) reject(new Error(JSON.stringify(msg.error || msg.result.exceptionDetails)));
      else resolve(msg.result?.result?.value);
    });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  return { evaluate, close: () => { try { ws.close(); } catch {} } };
}

(async () => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-meeting-health-'));
  const dataDir = path.join(testRoot, 'data');
  const stub = path.join(testRoot, 'welink-disabled.js');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(stub, 'process.exit(1)\n');

  let hub = null;
  let mainCdp = null;
  let dummyAsr = null;
  try {
    const inspectPort = await freePort();
    hub = await launchIsolatedHub({
      dataDir,
      port: await freePort(),
      windowMode: 'hidden',
      label: 'm3 meeting health 60s',
      extraArgs: [`--inspect=${inspectPort}`],
      extraEnv: {
        CLAUDE_HUB_COMPANY_ASSISTANT: '1',
        CLAUDE_HUB_ASSISTANT_TIMER: '0',
        CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_WELINK_CLI: stub,
      },
    });
    const page = await connectFirstPage(hub, null, { waitMainMs: 30_000, commandTimeoutMs: 60_000 });
    mainCdp = await connectMainInspector(inspectPort);

    const ev = async expr => {
      const r = await page.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const until = async (expr, label, ms = 30_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { if (await ev(expr)) return; } catch {} await _waitMs(200); }
      throw new Error('timeout: ' + label);
    };
    await until('!!document.querySelector("#btn-company-meeting")', 'meeting nav', 60_000);

    // 挂一个真实的后台模拟转写子进程，让会议体检走真实 win32-job-qos broker describe 路径（无需生产测试钩子）
    dummyAsr = spawn(process.execPath, ['-e', 'const buf = Buffer.alloc(24 * 1024 * 1024, 1); setInterval(() => { buf[0] = (buf[0] + 1) & 255; }, 500);'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const dummyPid = dummyAsr.pid;

    const asrModulePath = JSON.stringify(path.join(__dirname, '..', 'core', 'company-assistant', 'meeting-asr.js'));
    const qosModulePath = JSON.stringify(path.join(__dirname, '..', 'core', 'win32-job-qos.js'));

    // 预热现有进程盒 broker 并记录稳态起始基线（spawns / requests / broker cpuMs）
    const warmInfo = await mainCdp.evaluate(`(async () => {
      const { MeetingAsr } = process.mainModule.require(${asrModulePath});
      MeetingAsr.prototype.workerPid = () => ${dummyPid};
      const qos = process.mainModule.require(${qosModulePath}).getWin32JobQos();
      if (!qos.enabled()) return { enabled: false };
      await qos.request('ping');
      const st = qos.stats();
      const bPid = qos.brokerPid();
      const desc = bPid > 0 ? await qos.request('describe', { pid: bPid }) : null;
      return { enabled: true, brokerPid: bPid, spawnsBefore: st.spawns, requestsBefore: st.requests, brokerCpuBefore: desc?.process?.cpuMs ?? null };
    })()`);
    assert.equal(warmInfo.enabled, true, 'Windows 新装默认开启进程盒');
    assert.ok(warmInfo.brokerPid > 0, '现有 broker 已就绪');

    const started = await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-start', { title: '体检60秒模拟会', audio: [] })`);
    assert.equal(started.ok, true, JSON.stringify(started));
    const meetingId = started.meeting.id;

    const runStartedAt = Date.now();
    const samples = [];
    let lastAt = 0;

    for (let i = 1; i <= EXPECTED_SAMPLES; i++) {
      const targetElapsed = i * 10_000;
      while (Date.now() - runStartedAt < targetElapsed + 800) {
        const elapsed = Date.now() - runStartedAt;
        await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-capture', { id: ${JSON.stringify(meetingId)}, kind: 'heartbeat', at: ${Math.max(1000, elapsed)} })`);
        await _waitMs(1000);
      }
      const deadline = Date.now() + 8000;
      let snap = null;
      while (Date.now() < deadline) {
        snap = await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-health', { id: ${JSON.stringify(meetingId)} })`);
        if (snap && snap.at > lastAt && snap.peak) break;
        await _waitMs(250);
      }
      assert.ok(snap && snap.ok, `第 ${i} 次 IPC 返回有效对象`);
      assert.ok(snap.at > lastAt, `第 ${i} 次应为新采样点（${snap.at} > ${lastAt}）`);
      lastAt = snap.at;
      samples.push(snap);
      console.log(`[sample ${i}/${EXPECTED_SAMPLES}] ${JSON.stringify(snap)}`);
    }

    const wallMs = Date.now() - runStartedAt;
    const afterInfo = await mainCdp.evaluate(`(async () => {
      const qos = process.mainModule.require(${qosModulePath}).getWin32JobQos();
      const st = qos.stats();
      const bPid = qos.brokerPid();
      const t0 = Date.now();
      const desc = bPid > 0 ? await qos.request('describe', { pid: bPid }) : null;
      const singleDescribeMs = Date.now() - t0;
      return { brokerPid: bPid, spawnsAfter: st.spawns, requestsAfter: st.requests, brokerCpuAfter: desc?.process?.cpuMs ?? null, singleDescribeMs };
    })()`);

    assert.equal(samples.length, EXPECTED_SAMPLES);
    for (const s of samples) {
      assert.ok(['ok', 'warn', 'bad'].includes(s.level));
      assert.equal(typeof s.reason, 'string');
      assert.ok(s.system && Number.isFinite(s.system.memTotalGb) && Number.isFinite(s.system.memUsedPct) && Number.isFinite(s.system.memFreeGb));
      assert.ok(s.meeting && Number.isFinite(s.meeting.memMb));
      assert.deepEqual(s.parts.map(p => p.key), ['hub-main', 'hub-ui', 'gpu', 'asr', 'companion']);
      const asrPart = s.parts.find(p => p.key === 'asr');
      assert.ok(Number.isFinite(asrPart.memMb) && asrPart.memMb > 0, `转写应采到真实内存（${asrPart.memMb}）`);
      assert.ok(s.peak && Number.isFinite(s.peak.memMb));
      assert.ok(typeof s.summary === 'string' && s.summary.length > 0);
    }

    const newSpawns = afterInfo.spawnsAfter - warmInfo.spawnsBefore;
    const brokerRequestsDelta = afterInfo.requestsAfter - warmInfo.requestsBefore;
    const brokerCpuDeltaMs = Number.isFinite(afterInfo.brokerCpuAfter) && Number.isFinite(warmInfo.brokerCpuBefore)
      ? Math.max(0, afterInfo.brokerCpuAfter - warmInfo.brokerCpuBefore)
      : 0;
    const samplerCpuPct = Math.round((brokerCpuDeltaMs / wallMs) * 10_000) / 100;
    assert.equal(newSpawns, 0, '60 秒稳态期内新增外部进程次数应为 0');
    assert.ok(brokerRequestsDelta >= EXPECTED_SAMPLES, `broker 请求应覆盖全部拍次（${brokerRequestsDelta}）`);
    assert.ok(samplerCpuPct < 1.0, `采样期间 broker CPU 开销应 < 1%，实测 ${samplerCpuPct}%（${brokerCpuDeltaMs}ms / ${wallMs}ms）`);

    // 结束会议：立刻停采（等待 11 秒确认采样时间不再推进）、meeting.json 写入 health 且不含 pid / 命令行
    await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-control', { id: ${JSON.stringify(meetingId)}, op: 'stop' })`);
    const endedIpc = await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-health', { id: ${JSON.stringify(meetingId)} })`);
    assert.ok(endedIpc && endedIpc.ok && endedIpc.peak && endedIpc.summary, '会后 IPC 仍能读出峰值与结论');
    const endedAt = endedIpc.at;
    await _waitMs(11_000);
    const endedIpcLater = await ev(`require('electron').ipcRenderer.invoke('company-assistant:meeting-health', { id: ${JSON.stringify(meetingId)} })`);
    assert.equal(endedIpcLater.at, endedAt, '会议结束后停止采样，时间戳不再推进');

    const meetingFile = path.join(dataDir, 'company-assistant', 'workspace', 'meetings', meetingId, 'meeting.json');
    const rawJson = fs.readFileSync(meetingFile, 'utf8');
    const parsed = JSON.parse(rawJson);
    assert.ok(parsed.health && parsed.health.peak && parsed.health.summary && Array.isArray(parsed.health.points) && parsed.health.points.length >= 1, 'meeting.json 已写入 health');
    assert.equal(rawJson.includes(String(dummyPid)), false, 'meeting.json 不含模拟转写 pid');
    assert.equal(/"(?:pid|ppid|cmd|commandLine)"/.test(JSON.stringify(parsed.health)), false, 'meeting.json health 不含敏感字段');

    console.log('\n=== M3 60s Verification Summary ===');
    console.log(JSON.stringify({
      passed: true,
      wallMs,
      samples: samples.length,
      externalSpawnsAdded: newSpawns,
      externalSpawnsPer10sSteady: 0,
      brokerRequestsDelta,
      singleDescribeMs: afterInfo.singleDescribeMs,
      brokerCpuDeltaMs,
      samplerCpuPct,
      stoppedCleanly: endedIpcLater.at === endedAt,
      persistedHealth: { peak: parsed.health.peak, summary: parsed.health.summary, pointsCount: parsed.health.points.length },
    }, null, 2));
  } catch (error) {
    console.error('[e2e-meeting-health] FAILED:', error && error.stack || error);
    process.exitCode = 1;
  } finally {
    if (dummyAsr) { try { dummyAsr.kill(); } catch {} }
    if (mainCdp) mainCdp.close();
    if (hub?.isAlive?.()) { try { await gracefulQuit(hub, { timeoutMs: 30_000 }); } catch {} }
    try { fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch {}
  }
})();
