'use strict';
// 会议录屏开销实测（2026-11-30）：隔离 Hub（后台窗口：照常渲染、在屏幕外、不抢焦点）真实采集「整个屏幕」+ 系统声音 + 麦克风，
// 分阶段各量 N 秒的各进程 CPU（100% = 1 个逻辑核）与私有内存，结果写 JSON。录下的音视频都在临时目录，跑完连目录一起删。
//   node tests/perf-meeting-capture-cpu-cdp.js [--seconds 60] [--variant default|low|cap1920|swenc|vp8] [--phases idle,visible,nopreview,other,minimized,profile,mainprofile] [--asr <识别组件目录 sv/<版本>>] [--out <file.json>]
// low：勾上会议页的「低开销」再开始（2026-11-30 低开销录制档）；不带 low 时显式不勾。
//   node tests/perf-meeting-capture-cpu-cdp.js --ab normal,low --rounds 3 [--seconds 60] [--asr …] [--out …]  同一个 Hub 里两档轮流录（整机忙时只认这种同轮对比）
//   --ab 的每一档可用 + 叠实验开关：low+nopreview（停掉实时画面）、low+nosink（AudioContext 不接声卡）。
// variant 里还可叠 noaudio / nosystem / nomic（关声音来源）、recnoaudio（录像不放声音）、mp4opus（MP4 声音改 Opus）。
// mainprofile：用 --inspect 剖析主进程 20 秒（按函数自身耗时排前 25）。--asr：把本机已有的识别组件硬链接进隔离数据目录，识别进程照真实路径跑。
// variant：default 现状（可用 + 组合，如 cap1920+swenc）；cap1920 采集加 1920×1080 上限；nocap 去掉代码里的上限（对照原始分辨率）；swenc 关掉硬件视频编码（看现状是不是硬编）；vp8 只许 WebM/VP8 编码；h264high 换 H.264 High@4.0 看能否走硬件编码。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { execFile } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');

const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const SECONDS = Number(arg('--seconds', 60)), VARIANT = arg('--variant', 'default');
const PHASES = arg('--phases', VARIANT === 'default' ? 'idle,visible,nopreview,other,minimized,profile' : 'idle,visible').split(','), ASR = arg('--asr', '');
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
    const prev = before.get(p.pid), cpu = ((p.cpu100ns - (prev ? prev.cpu100ns : 0)) / 1e7) / wall * 100;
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
  // recnoaudio：录像里不放声音（声音照常采集、照常转写），拆开看录像音频编码的开销。
  recnoaudio: `(() => { const MR = window.MediaRecorder; window.MediaRecorder = class extends MR { constructor(s, o) { super(new MediaStream(s.getVideoTracks()), o); } }; window.MediaRecorder.isTypeSupported = t => MR.isTypeSupported(t); })()`,
  // mp4opus：MP4 里的声音改用 Opus 编码（AAC 在 Windows 上走系统编码器）。
  mp4opus: `(() => { const is = MediaRecorder.isTypeSupported.bind(MediaRecorder); MediaRecorder.isTypeSupported = t => is(t.replace('mp4a.40.2', 'opus')); const MR = window.MediaRecorder; window.MediaRecorder = class extends MR { constructor(s, o) { super(s, o?.mimeType ? { ...o, mimeType: o.mimeType.replace('mp4a.40.2', 'opus') } : o); } }; window.MediaRecorder.isTypeSupported = t => is(t.replace('mp4a.40.2', 'opus')); })()`,
  vp8: `(() => { const is = MediaRecorder.isTypeSupported.bind(MediaRecorder); MediaRecorder.isTypeSupported = t => !/mp4/.test(t) && is(t); })()`,
};

// 采样剖析 ms 毫秒，按函数自身耗时（占墙上时间的百分比）排前 25。渲染进程和主进程（Node 检查器）用同一套 Profiler 命令。
async function profileOf(client, ms) {
  await client.send('Profiler.enable'); await client.send('Profiler.setSamplingInterval', { interval: 1000 }); await client.send('Profiler.start'); await sleep(ms);
  const { profile } = await client.send('Profiler.stop'), self = new Map(), byId = new Map(profile.nodes.map(n => [n.id, n]));
  const dt = profile.timeDeltas, counts = new Map(); profile.samples.forEach((id, i) => counts.set(id, (counts.get(id) || 0) + (dt[i] || 0)));
  for (const [id, us] of counts) { const f = byId.get(id).callFrame, key = `${f.functionName || '(anon)'} ${path.basename(f.url || '')}:${f.lineNumber + 1}`; self.set(key, (self.get(key) || 0) + us); }
  const span = (profile.endTime - profile.startTime) / 1e6;
  // 按「最近的一层 Hub 自己的代码」归账：stat、readFile 这类底层调用记到调它的那个函数上，才看得出是谁在花。
  const parent = new Map(); for (const n of profile.nodes) for (const k of n.children || []) parent.set(k, n.id);
  const own = f => f.url && !/^node:|^internal|node_modules/.test(f.url) && /\.js$/.test(f.url), callers = new Map(), entries = new Map();
  for (const [id, us] of counts) {
    const leaf = byId.get(id).callFrame; if (/^\((idle|program|garbage collector)\)$/.test(leaf.functionName)) continue;
    let n = id; while (n != null && !own(byId.get(n).callFrame)) n = parent.get(n);
    // 记最近 4 层自己的代码（里 → 外），看得出是哪条入口在花。
    const chain = []; for (let k = n; k != null && chain.length < 4; k = parent.get(k)) { const f = byId.get(k).callFrame; if (own(f)) chain.push(`${f.functionName || '(anon)'} ${path.basename(f.url)}:${f.lineNumber + 1}`); }
    const key = chain.length ? chain.join(' < ') : `${leaf.functionName || '(anon)'} ${path.basename(leaf.url || '')}`;
    callers.set(key, (callers.get(key) || 0) + us);
    // 入口：最外面那层 Hub 自己的代码往里数第 2 层（最外层多是 IPC 分发），看得出是哪个定时器或请求。
    const outer = []; for (let k = id; k != null; k = parent.get(k)) { const f = byId.get(k).callFrame; if (own(f)) outer.push(`${f.functionName || '(anon)'} ${path.basename(f.url)}:${f.lineNumber + 1}`); }
    const entry = outer.slice(-Number(arg("--entry-depth", 3))).reverse().join(' > ') || '(native)';
    entries.set(entry, (entries.get(entry) || 0) + us);
  }
  profileOf.entries = [...entries].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, us]) => ({ fn: k, pct: Math.round(us / 1e6 / span * 1000) / 10 }));
  profileOf.callers = [...callers].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, us]) => ({ fn: k, pct: Math.round(us / 1e6 / span * 1000) / 10 }));
  return [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, us]) => ({ fn: k, pct: Math.round(us / 1e6 / span * 1000) / 10 }));
}
// 识别组件硬链接进隔离数据目录（同一个盘、不占空间；删临时目录只删链接）。worker.py 不链接：Hub 启动识别时会重写它。
function linkAsr(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) linkAsr(a, b); else if (e.name !== 'worker.py') fs.linkSync(a, b);
  }
}
let inspectPort = 0;
async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: false, forum: false }));
  if (ASR) linkAsr(ASR, path.join(dataDir, 'company-assistant', 'meeting-speech', 'sv', path.basename(ASR)));
  if (PHASES.includes('mainprofile')) inspectPort = await freePort();
  const welinkStub = path.join(root, 'welink-disabled.js'); fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'background', label: 'meeting cpu ' + VARIANT,
    extraArgs: [...(VARIANT.split('+').includes('swenc') ? ['--disable-accelerated-video-encode'] : []), ...(inspectPort ? [`--inspect=${inspectPort}`] : [])],
    extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welinkStub, AI_HUB_KEEP_RENDERING: '1' } });
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
  await until('!!document.getElementById("btn-company-meeting")', '会议入口', 120000);
  for (const v of VARIANT.split('+')) if (PATCH[v]) await c.eval(PATCH[v]);
  // --ab 里的实验开关（按段切换，window.__perfFlags）：nosink 让 AudioContext 不接声卡输出（sinkId none）；nopreview 见下。
  await c.eval(`(() => { window.__perfFlags = {}; const AC = window.AudioContext; window.AudioContext = class extends AC { constructor(o = {}) { super(window.__perfFlags.nosink ? { ...o, sinkId: { type: 'none' } } : o); } }; })()`);
  await click('#btn-company-meeting');
  await until('document.querySelector("[data-m=source]")?.options.length > 0', '共享源列表');
  const want = arg('--source', '');  // 默认第一块屏幕；--source <窗口名正则> 改录某个窗口（看非 16:9 窗口缩放后比例对不对）
  const screen = await c.eval(`(() => { const s = document.querySelector('[data-m=source]'), re = ${j(want)} ? new RegExp(${j(want)}, 'i') : null, o = [...s.options].find(o => re ? o.value.startsWith('window:') && re.test(o.textContent) : o.value.startsWith('screen:')); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return o.textContent; })()`);
  report.source = screen;
  await sleep(5000);
  if (PHASES.includes('idle')) await measure('idle', '会议页打开、未录制');
  // noaudio：不采声音；nosystem / nomic：只关其中一路（拆开看声音那一路的开销）。
  const offTracks = VARIANT.split('+').includes('noaudio') ? ['system', 'mic'] : ['system', 'mic'].filter(k => VARIANT.split('+').includes('no' + k));
  if (offTracks.length) await c.eval(`(() => { for (const k of ${j(offTracks)}) { const b = document.querySelector('[data-m=' + k + ']'); if (b.checked) b.click(); } })()`);
  // --ab normal,low --rounds 2：同一个 Hub 里轮流录（ABBA 顺序抵消整机负载的漂移），每段新开一场，各量 --seconds 秒。
  // 整机忙的时候不同次启动之间差 ±20 个点，同一次启动里轮流比才看得出档位差多少。
  const AB = arg('--ab', '');
  if (AB) {
    const [a, b] = AB.split(','), order = []; for (let r = 0; r < Number(arg('--rounds', 2)); r++) order.push(...(r % 2 ? [b, a] : [a, b]));
    report.ab = order; const seen = {}, keptSlides = new Set();
    for (const name of order) {
      const label = `${name}-${(seen[name] = (seen[name] || 0) + 1)}`;
      const flags = name.split('+');
      await c.eval(`(() => { window.__perfFlags = ${j(Object.fromEntries(flags.map(f => [f, true])))}; const b = document.querySelector('[data-m=low-overhead]'); if (b.checked !== ${flags.includes('low')}) b.click(); })()`);
      await click('[data-act=start]'); await until('!document.querySelector("[data-m=record-only-confirm]")?.hidden || document.querySelector(".company-meeting").dataset.phase === "live"', '开始');
      if (await c.eval('document.querySelector(".company-meeting").dataset.phase !== "live"')) await click('[data-act=start-without-asr]');
      await until('document.querySelector(".company-meeting").dataset.phase === "live"', '进入录制');
      // 低开销档页面不播实时视频（改每 2 秒一张静态预览），读不到轨道设置时记预览画布的尺寸（等 3 秒让预览画上）。
      await sleep(3000); const cap = await c.eval(`(() => { const t = document.querySelector('[data-m=live]').srcObject?.getVideoTracks()[0]?.getSettings(), s = document.querySelector('[data-m=live-still]'); return t ? t.width + 'x' + t.height + '@' + t.frameRate : s?.width ? 'still ' + s.width + 'x' + s.height : ''; })()`).catch(() => '');
      // nopreview：这一段停掉实时画面（看预览本身占多少）。
      if (flags.includes('nopreview')) await c.eval(`(() => { const v = document.querySelector('[data-m=live]'); v.pause(); v.srcObject = null; })()`);
      await sleep(8000); await measure(label, `录制中（${name}，${cap}）`); report.phases[label].capture = cap;
      await click('[data-act=stop]'); await until('document.querySelector(".company-meeting").dataset.phase !== "live"', '结束', 60000);
      await sleep(8000);
      // 每段留一张精选画面（开始时那张强制截图，原分辨率 JPEG），对比两档的清晰度。
      try { const jpgs = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/^page-\d+\.jpe?g$/i.test(e.name) && !keptSlides.has(f)) jpgs.push(f); } };
        walk(dataDir); jpgs.forEach(f => keptSlides.add(f)); const first = jpgs.sort((x, y) => fs.statSync(x).mtimeMs - fs.statSync(y).mtimeMs)[0];
        if (first) { const to = outFile.replace(/\.json$/, `-slide-${label}.jpg`); fs.copyFileSync(first, to); report.phases[label].slide = to; } } catch (e) { report.phases[label].slideError = e.message; } await click('[data-act=new]'); await sleep(4000);
    }
    const avg = name => { const ps = Object.entries(report.phases).filter(([k]) => k.startsWith(name + '-')).map(([, p]) => p), kinds = new Set(ps.flatMap(p => Object.keys(p.rows))), out = {};
      for (const k of kinds) out[k] = Math.round(ps.reduce((s, p) => s + (p.rows[k]?.cpu || 0), 0) / ps.length * 10) / 10;
      out.hub = Math.round(ps.reduce((s, p) => s + p.total.cpu - (p.rows.python?.cpu || 0), 0) / ps.length * 10) / 10;
      out.privMB = Math.round(ps.reduce((s, p) => s + p.total.privMB - (p.rows.python?.privMB || 0), 0) / ps.length); return out; };
    report.summary = { [a]: avg(a), [b]: avg(b) }; save(); console.log(j({ summary: report.summary }));
    return;
  }
  const low = VARIANT.split('+').includes('low');
  report.lowOverhead = await c.eval(`(() => { const b = document.querySelector('[data-m=low-overhead]'); if (!b) return null; if (b.checked !== ${low}) b.click(); return b.checked; })()`);
  if (low && report.lowOverhead !== true) throw new Error('会议页没有「低开销」开关');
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
  if (PHASES.includes('profile')) { report.profile = await profileOf(c, 20000); save(); console.log(j({ profileTop: report.profile.slice(0, 10) })); }
  if (PHASES.includes('mainprofile')) {
    const list = await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json(), mc = await connectCDP(list[0].webSocketDebuggerUrl);
    try { report.mainProfile = await profileOf(mc, 20000); report.mainCallers = profileOf.callers; report.mainEntries = profileOf.entries; } finally { await mc.close(); }
    save(); console.log(j({ mainProfileTop: report.mainProfile.slice(0, 12), mainEntries: report.mainEntries.slice(0, 12) }));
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
