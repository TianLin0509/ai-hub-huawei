'use strict';
// 会议识别线程数基准（2026-11-30）：用已装好的识别组件（SenseVoice + 声纹）离线跑 8–20 秒的语音段，
// 比较 1 线程和 2 线程每段的识别耗时（墙上时间）和识别进程用掉的 CPU 时间。
//   node tests/bench-meeting-asr-threads.js --home <组件目录 sv/<版本>> --wav <16 kHz 单声道语音> [--threads 1,2] [--rounds 2] [--out <file.json>]
// 判据：耗时 < 段长的 1/3 才不会积压（录 20 秒的段，识别要在 6.7 秒内跑完）。
const fs = require('fs'), path = require('path'), os = require('os'), readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const HOME = arg('--home'), WAV = arg('--wav'), THREADS = arg('--threads', '1,2').split(',').map(Number), ROUNDS = Number(arg('--rounds', 2));
const LENGTHS = arg('--lengths', '8,12,16,20').split(',').map(Number);
if (!HOME || !WAV) { console.error('用法见文件头'); process.exit(2); }

function readWav(file) {
  const b = fs.readFileSync(file), rate = b.readUInt32LE(24), dataAt = b.indexOf('data') + 8;
  return { rate, pcm: b.subarray(dataAt) };
}
function writeWav(file, pcm, rate) {
  const h = Buffer.alloc(44); h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, pcm]));
}
// 进程累计 CPU 秒（内核 + 用户），Windows 用 CIM 读。
function cpuSeconds(pid) {
  const ps = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; [string]((([double]$p.KernelModeTime) + ([double]$p.UserModeTime)) / 1e7)`;
  return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true }).toString().trim());
}

async function runThreads(threads, clips) {
  const script = path.join(__dirname, '..', 'scripts', 'meeting-speech-worker.py');
  const p = spawn(path.join(HOME, 'python', 'python.exe'), ['-u', '-I', script, path.join(HOME, 'model')],
    { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', MEETING_ASR_THREADS: String(threads), OMP_NUM_THREADS: String(threads) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', b => { err = (err + b).slice(-2000); });
  const waiters = new Map(); let ready;
  const readyP = new Promise(r => { ready = r; });
  readline.createInterface({ input: p.stdout }).on('line', line => { let r; try { r = JSON.parse(line); } catch { return; } if (r.event === 'ready') ready(); const w = waiters.get(r.id); if (w) { waiters.delete(r.id); w(r); } });
  p.on('exit', code => { for (const w of waiters.values()) w({ error: 'exit ' + code + ' ' + err }); });
  const t0 = Date.now(); await readyP; const loadMs = Date.now() - t0;
  const rows = []; let id = 0;
  for (const clip of clips) {
    const cpu0 = cpuSeconds(p.pid), w0 = process.hrtime.bigint();
    const r = await new Promise(res => { const k = ++id; waiters.set(k, res); p.stdin.write(JSON.stringify({ id: k, file: clip.file, voiceprint: true }) + '\n'); });
    const wallMs = Number(process.hrtime.bigint() - w0) / 1e6, cpu = cpuSeconds(p.pid) - cpu0;
    if (r.error) throw new Error(r.error);
    rows.push({ seconds: clip.seconds, wallMs: Math.round(wallMs), cpuMs: Math.round(cpu * 1000), ratio: Math.round(wallMs / 1000 / clip.seconds * 1000) / 1000, chars: (r.segments || []).map(s => s.text).join('').length });
  }
  p.stdin.end(); p.kill();
  return { threads, loadMs, rows };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-bench-'));
  try {
    const { rate, pcm } = readWav(WAV), clips = [];
    let at = 0;
    for (const s of LENGTHS) { const bytes = s * rate * 2; if (at + bytes > pcm.length) at = 0; const file = path.join(tmp, `clip-${s}.wav`); writeWav(file, pcm.subarray(at, at + bytes), rate); clips.push({ seconds: s, file }); at += bytes; }
    const report = { home: HOME, wav: path.basename(WAV), cores: os.cpus().length, runs: [] };
    for (let r = 0; r < ROUNDS; r++) for (const t of THREADS) { const run = await runThreads(t, clips); run.round = r + 1; report.runs.push(run); console.log(JSON.stringify(run)); }
    const sum = {};
    for (const run of report.runs) for (const row of run.rows) { const k = `${run.threads}t-${row.seconds}s`; (sum[k] ||= []).push(row); }
    report.summary = Object.fromEntries(Object.entries(sum).map(([k, rows]) => [k, { wallMs: Math.round(rows.reduce((a, r) => a + r.wallMs, 0) / rows.length), cpuMs: Math.round(rows.reduce((a, r) => a + r.cpuMs, 0) / rows.length), maxRatio: Math.max(...rows.map(r => r.ratio)) }]));
    console.log(JSON.stringify(report.summary));
    const out = arg('--out'); if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
