'use strict';
// 绿区取证（2026-12-22，会议「全天伴侣」）：「假云会议」在整个会议期间是否一直被 Windows 记成「正在用麦克风」。
// 12-22 绿区 388a 真机：伴侣录音只录了 7 秒就按「离会」停了（放音前就停，所以近乎静音）。怀疑是假会议只排了 8 秒的采集缓冲、
// 用完不续，Windows 随即把它记成「已停用」。这里用伴侣自己的检测代码（core/company-assistant/companion/detect.js 的 readOnce）
// 每秒读一次记录，分别跑旧行为（nofeed）和修好的假会议，各占麦 hold 秒，报告「首次被记成已停用」的时刻。
// 只读注册表、不放音、不留存任何音频。用法：node tests/e2e-20261222-fake-meeting-probe.js [--hold 30]；最后一行是 JSON 摘要，
// 修好的那一路在 hold 秒内始终在用即退出码 0。
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const { readOnce, meetingCandidates } = require('../core/company-assistant/companion/detect');

const argv = process.argv.slice(2);
const hold = Number(argv[argv.indexOf('--hold') + 1]) || 30;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fakeprobe-'));
const exe = path.join(dir, 'WeLinkMeeting.exe');
const src = path.join(__dirname, 'fixtures', '20261221-fake-cloudmeeting.cs').replace(/'/g, "''");
cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
  `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${src}')) -Language CSharp -OutputAssembly '${exe.replace(/'/g, "''")}' -OutputType ConsoleApplication -ReferencedAssemblies System.dll`],
{ windowsHide: true, timeout: 60000 });

const samplesEndInUse = r => Array.isArray(r.tail) && r.tail.length > 0 && r.tail.every(Boolean);
async function run(mode) {
  const args = ['-', '0', String(hold), ...(mode === 'nofeed' ? ['nofeed'] : [])];
  let log = '';
  const p = cp.spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', d => { log += d; });
  let exitedAt = 0;
  const exited = new Promise(r => p.on('exit', code => { exitedAt = Date.now(); r(code); }));
  const t0 = Date.now(), samples = [];
  let firstSeen = null, firstStopped = null, readErrors = 0, lastOk = 0, maxGapSec = 0, startedAt = null, startChanged = false, validSamples = 0;
  const mine = e => e.path && path.resolve(e.path).toLowerCase() === exe.toLowerCase();
  while (!exitedAt && Date.now() - t0 < (hold - 2) * 1000) {
    await sleep(1000);
    if (exitedAt) break; // 假会议已退出（正常离会或出错）之后的采样不算
    const r = await readOnce();
    if (exitedAt) break;
    if (!r.ok) { readErrors++; continue; }
    const sec = Math.round((Date.now() - t0) / 100) / 10;
    maxGapSec = Math.max(maxGapSec, sec - lastOk); lastOk = sec; validSamples++;
    const e = r.entries.find(mine);
    if (e && !e.stopped) { if (startedAt == null) startedAt = e.startMs; else if (e.startMs !== startedAt) startChanged = true; }
    const inUse = !!e && !e.stopped;
    const detected = meetingCandidates(r.entries).some(mine);
    samples.push(inUse ? 1 : 0);
    if (inUse && firstSeen == null) firstSeen = sec;
    if (firstSeen != null && !inUse && firstStopped == null) firstStopped = sec;
    if (firstSeen != null && inUse && !detected) firstStopped = firstStopped ?? sec; // 记录在用但检测器不认，同样算失败
  }
  const code = await Promise.race([exited, sleep(15000).then(() => 'timeout')]);
  if (code === 'timeout') { try { p.kill(); } catch { /* 已退出 */ } }
  // 证据够不够：采样覆盖到 hold−3 秒以后、没有超过 5 秒的空档（伴侣自己就是每 5 秒查一次）、有效采样 ≥ hold/5 次、假会议正常退出（0）。
  // 另：入会后 6 秒内要被记成在用（Windows 写记录有延迟），否则说明根本没认到这个假会议，结论无效。
  const enough = lastOk >= hold - 7 && Math.max(maxGapSec, hold - 2 - lastOk) <= 5 && validSamples >= Math.floor(hold / 5) && code === 0
    && firstSeen != null && firstSeen <= 6 && exitedAt - t0 >= (hold - 1) * 1000;
  return { mode, hold, enough, tail: samples.slice(-3), exitedAtSec: exitedAt ? Math.round((exitedAt - t0) / 100) / 10 : null, validSamples, maxGapSec: +maxGapSec.toFixed(1), startChanged, firstSeenSec: firstSeen, firstStoppedSec: firstStopped, inUseShare: samples.length ? +(samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(2) : 0,
    readErrors, code, log: log.trim().split(/\r?\n/).slice(-3) };
}

(async () => {
  const out = { startedAt: new Date().toISOString(), runs: [] };
  try {
    out.runs.push(await run('nofeed'));
    await sleep(3000);
    out.runs.push(await run('feed'));
  } catch (e) { out.error = String(e.stack || e.message || e).slice(0, 400); }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 尽力 */ }
  const fixed = out.runs.find(r => r.mode === 'feed'), old = out.runs.find(r => r.mode === 'nofeed');
  // 修好的假会议：证据充分、一直被记成在用、入会时间没变。
  out.passed = !!fixed && fixed.enough && fixed.firstStoppedSec == null && !fixed.startChanged && samplesEndInUse(fixed);
  // 旧行为（只排 8 秒缓冲不续）在离会前明确被记成停用（不算入会时间变化），且修好的一组全程在用、两组证据都充分，
  // 才算对照支持「缓冲耗尽 → 被记成停用」这一根因；入会时间变化单独报告。
  out.oldStoppedEarly = !!old && old.enough && old.firstStoppedSec != null && old.firstStoppedSec < hold - 3;
  out.oldStartChanged = !!old && old.startChanged;
  out.rootCauseSupported = out.passed && out.oldStoppedEarly;
  for (const r of out.runs) console.error(`${r.mode}: 证据${r.enough ? '充分' : '不足'}，首次在用 ${r.firstSeenSec ?? '无'} 秒，首次被记成已停用 ${r.firstStoppedSec ?? '无'} 秒，入会时间${r.startChanged ? '变了' : '未变'}，在用占比 ${r.inUseShare}，退出码 ${r.code}`);
  console.error(`取证：修好的假会议${out.passed ? '全程在用' : '未通过'}；旧行为${out.oldStoppedEarly ? `在第 ${old.firstStoppedSec} 秒被记成停用` : '没有在离会前被记成停用'}${out.oldStartChanged ? '（入会时间变过）' : ''}；对照${out.rootCauseSupported ? '支持' : '不支持'}缓冲耗尽这一根因`);
  console.log(JSON.stringify(out));
  process.exitCode = out.passed ? 0 : 1;
})();
