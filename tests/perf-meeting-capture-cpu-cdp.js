'use strict';
// 会议录屏开销实测（2026-11-30）：隔离 Hub（后台窗口：照常渲染、在屏幕外、不抢焦点）真实采集「整个屏幕」+ 系统声音 + 麦克风，
// 分阶段各量 N 秒的各进程 CPU（100% = 1 个逻辑核）与私有内存，结果写 JSON。录下的音视频都在临时目录，跑完连目录一起删。
//   node tests/perf-meeting-capture-cpu-cdp.js [--seconds 60] [--variant default|cap1920|swenc|vp8] [--phases idle,visible,nopreview,other,minimized,profile] [--out <file.json>]
// variant：default 现状（可用 + 组合，如 cap1920+swenc）；cap1920 采集加 1920×1080 上限；nocap 去掉代码里的上限（对照原始分辨率）；swenc 关掉硬件视频编码（看现状是不是硬编）；vp8 只许 WebM/VP8 编码；h264high 换 H.264 High@4.0 看能否走硬件编码。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { execFile } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const SECONDS = Number(arg('--seconds', 60)), VARIANT = arg('--variant', 'default');
const PHASES = arg('--phases', VARIANT === 'default' ? 'idle,visible,nopreview,other,minimized,profile' : 'idle,visible').split(',');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-cpu-')), dataDir = path.join(root, 'data');
const outFile = arg('--out', path.join(root, 'result.json'));
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { variant: VARIANT, seconds: SECONDS, cores: os.cpus().length, startedAt: new Date().toISOString(), phases: {} };
let hub, c;

function processes() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,KernelModeTime,UserModeTime,PrivatePageCount | ConvertTo-Json -Compress';
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e, out) => e ? reject(e) : resolve(JSON.parse(out))));
}
function kind(p) {
  const cmd = p.CommandLine || '', type = (cmd.match(/--type=([\w-]+)/) || [])[1];
  if (!type) return /python/i.test(p.Name) ? 'python' : /electron|ai hub/i.test(p.Name) ? 'main' : p.Name;
  if (type === 'utility') return 'utility:' + ((cmd.match(/--utility-sub-type=([\w.]+)/) || [])[1] || '?').replace(/\.mojom\.\w+$/, '');
  return type === 'gpu-process' ? 'gpu' : type;
}
async function tree() {
  const all = await processes(), kids = new Map();
  for (const p of all) { if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []); kids.get(p.ParentProcessId).push(p); }
  const out = [], walk = pid => { for (const k of kids.get(pid) || []) { out.push(k); walk(k.ProcessId); } };
  const self = all.find(p => p.ProcessId === hub.pid); if (self) out.push(self); walk(hub.pid);
  return out.map(p => ({ pid: p.ProcessId, kind: kind(p), cpu100ns: Number(p.KernelModeTime) + Number(p.UserModeTime), privMB: Math.round(Number(p.PrivatePageCount) / 1048576) }));
}
// 一个阶段：起止各取一次进程表，CPU% = 这段时间用掉的 CPU 时间 / 墙上时间（100% = 1 个逻辑核）；内存取结束时私有内存。
async function measure(name, note) {
  const a = await tree(), t0 = Date.now(); await sleep(SECONDS * 1000); const b = await tree(), wall = (Date.now() - t0) / 1000;
  const before = new Map(a.map(p => [p.pid, p])), rows = {};
  for (const p of b) {
    const prev = before.get(p.pid), cpu = ((p.cpu100ns - (prev ? prev.cpu100ns : p.cpu100ns)) / 1e7) / wall * 100;
    const r = rows[p.kind] ||= { cpu: 0, privMB: 0, n: 0 }; r.cpu += cpu; r.privMB += p.privMB; r.n++;
  }
  for (const r of Object.values(rows)) r.cpu = Math.round(r.cpu * 10) / 10;
  const total = { cpu: Math.round(Object.values(rows).reduce((s, r) => s + r.cpu, 0) * 10) / 10, privMB: Object.values(rows).reduce((s, r) => s + r.privMB, 0) };
  const page = await c.eval(`({ visibility: document.visibilityState, phase: document.querySelector('.company-meeting')?.dataset.phase, meetingHidden: document.querySelector('.company-meeting')?.hidden })`).catch(() => null);
  report.phases[name] = { note, wall, total, rows, page }; save();
  console.log(j({ phase: name, total, gpu: rows.gpu?.cpu, renderer: rows.renderer?.cpu, main: rows.main?.cpu, page }));
}
const save = () => fs.writeFileSync(outFile, j(report, null, 1));
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return; await sleep(400); } throw new Error('超时：' + label); };
const click = async sel => { await c.eval(`(() => { const e = document.querySelector(${j(sel)}); if (!e) throw new Error('找不到 ' + ${j(sel)}); e.click(); })()`); };
// 最小化 / 还原用 Win32 ShowWindow（不激活，不抢焦点）：7 = SW_SHOWMINNOACTIVE，4 = SW_SHOWNOACTIVATE。Electron 的 CDP 没有 Browser 窗口命令。
function windowState(state) {
  const ps = `Add-Type -Name W -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);'; ` +
    `$h = (Get-Process -Id ${hub.pid}).MainWindowHandle; [U.W]::ShowWindow($h, ${state === 'minimized' ? 7 : 4}) | Out-Null`;
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true }, e => e ? reject(e) : resolve()));
}
// 采集前对页面的改动（只在隔离 Hub 里）：上限分辨率、只许 VP8。
const PATCH = {
  cap1920: `(() => { const md = navigator.mediaDevices, gum = md.getUserMedia.bind(md); md.getUserMedia = c => { const m = c?.video?.mandatory; if (m?.chromeMediaSource === 'desktop' && !m.maxWidth) Object.assign(m, { maxWidth: 1920, maxHeight: 1080 }); return gum(c); }; })()`,
  nocap: `(() => { const md = navigator.mediaDevices, gum = md.getUserMedia.bind(md); md.getUserMedia = c => { const m = c?.video?.mandatory; if (m?.chromeMediaSource === 'desktop') { delete m.maxWidth; delete m.maxHeight; } return gum(c); }; })()`,
  h264high: `(() => { const MR = window.MediaRecorder; window.MediaRecorder = class extends MR { constructor(s, o) { super(s, o?.mimeType ? { ...o, mimeType: o.mimeType.replace('avc1.42E01F', 'avc1.640028') } : o); } }; })()`,
  vp8: `(() => { const is = MediaRecorder.isTypeSupported.bind(MediaRecorder); MediaRecorder.isTypeSupported = t => !/mp4/.test(t) && is(t); })()`,
};

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: false, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js'); fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'background', label: 'meeting cpu ' + VARIANT,
    extraArgs: VARIANT.split('+').includes('swenc') ? ['--disable-accelerated-video-encode'] : [],
    extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welinkStub, AI_HUB_KEEP_RENDERING: '1' } });
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
  await until('!!document.getElementById("btn-company-meeting")', '会议入口', 120000);
  for (const v of VARIANT.split('+')) if (PATCH[v]) await c.eval(PATCH[v]);
  await click('#btn-company-meeting');
  await until('document.querySelector("[data-m=source]")?.options.length > 0', '共享源列表');
  const want = arg('--source', '');  // 默认第一块屏幕；--source <窗口名正则> 改录某个窗口（看非 16:9 窗口缩放后比例对不对）
  const screen = await c.eval(`(() => { const s = document.querySelector('[data-m=source]'), re = ${j(want)} ? new RegExp(${j(want)}, 'i') : null, o = [...s.options].find(o => re ? o.value.startsWith('window:') && re.test(o.textContent) : o.value.startsWith('screen:')); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return o.textContent; })()`);
  report.source = screen;
  await sleep(5000);
  if (PHASES.includes('idle')) await measure('idle', '会议页打开、未录制');
  await click('[data-act=start]'); await until('!document.querySelector("[data-m=record-only-confirm]")?.hidden || document.querySelector(".company-meeting").dataset.phase === "live"', '开始');
  if (await c.eval('document.querySelector(".company-meeting").dataset.phase !== "live"')) await click('[data-act=start-without-asr]');
  await until('document.querySelector(".company-meeting").dataset.phase === "live"', '进入录制');
  report.capture = await c.eval(`(() => { const v = document.querySelector('[data-m=live]'), t = v.srcObject?.getVideoTracks()[0]?.getSettings(); return { width: t?.width, height: t?.height, frameRate: t?.frameRate, audio: v.srcObject?.getAudioTracks().length }; })()`).catch(e => String(e));
  console.log(j({ capture: report.capture }));
  await sleep(5000);
  if (PHASES.includes('visible')) await measure('visible', '录制中，会议页在前台（实时画面播放中）');
  if (PHASES.includes('nopreview')) {
    await c.eval(`(() => { const v = document.querySelector('[data-m=live]'); window.__liveStream = v.srcObject; v.pause(); v.srcObject = null; })()`);
    await measure('nopreview', '录制中，会议页在前台，但实时画面 video 停掉');
    await c.eval(`(() => { const v = document.querySelector('[data-m=live]'); v.srcObject = window.__liveStream; return v.play(); })()`);
  }
  if (PHASES.includes('other')) { await click('#btn-home'); await sleep(3000); await measure('other', '录制中，切到别的页面'); await click('#btn-company-meeting'); await sleep(3000); }
  if (PHASES.includes('minimized')) { await windowState('minimized'); await sleep(3000); await measure('minimized', '录制中，窗口最小化'); await windowState('normal'); await sleep(3000); }
  if (PHASES.includes('profile')) {
    await c.send('Profiler.enable'); await c.send('Profiler.setSamplingInterval', { interval: 1000 }); await c.send('Profiler.start'); await sleep(20000);
    const { profile } = await c.send('Profiler.stop'), self = new Map(), byId = new Map(profile.nodes.map(n => [n.id, n]));
    const dt = profile.timeDeltas, counts = new Map(); profile.samples.forEach((id, i) => counts.set(id, (counts.get(id) || 0) + (dt[i] || 0)));
    for (const [id, us] of counts) { const f = byId.get(id).callFrame, key = `${f.functionName || '(anon)'} ${path.basename(f.url || '')}:${f.lineNumber + 1}`; self.set(key, (self.get(key) || 0) + us); }
    const span = (profile.endTime - profile.startTime) / 1e6;
    report.profile = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, us]) => ({ fn: k, pct: Math.round(us / 1e6 / span * 1000) / 10 }));
    save(); console.log(j({ profileTop: report.profile.slice(0, 10) }));
  }
  await click('[data-act=stop]').catch(() => {}); await until('document.querySelector(".company-meeting").dataset.phase === "review"', '结束', 60000).catch(() => {});
}
main().then(() => { report.ok = true; }, e => { report.ok = false; report.error = String(e.stack || e); console.error(e); }).finally(async () => {
  // 留一张精选画面（原分辨率 JPEG），对比加上限前后的清晰度；只放在结果文件旁边。
  try {
    const jpgs = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.jpe?g$/i.test(e.name)) jpgs.push(f); } };
    walk(dataDir); const best = jpgs.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    if (best) { report.slide = outFile.replace(/\.json$/, '-slide.jpg'); fs.copyFileSync(best, report.slide); }
  } catch (e) { report.slideError = e.message; }
  save();
  try { c?.close?.(); } catch {}
  if (hub) await gracefulQuit(hub, { allowAlreadyExited: true }).catch(e => console.error('关隔离 Hub：' + e.message));
  if (!argv.includes('--out')) console.log('结果：' + outFile);
  else try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { console.error('临时目录没删掉：' + root); }
  process.exitCode = report.ok ? 0 : 1;
});
