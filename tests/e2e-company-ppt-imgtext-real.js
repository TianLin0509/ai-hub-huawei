'use strict';
// 真机压测：PPT「图片转可编辑」（2026-11-28；12-22 改为不碰任何真实账号）。在装有 PPT Doctor 的电脑上，
// 隔离 Hub（隐藏窗口、独立数据目录）→ PPT 页 →「图片转可编辑」→ 把真实图片拖进投放区（CDP 拖放，等同用户拖入）→
// 逐状态记录（识别 → CodeAgent 看图修正 → 装配）直到结束；另测转换中再拖一张、坏图、中文路径、并发两张、转换中关 Hub。
// 账号（12-22 定，隔离测试不借号，做法照 tests/smoke-meeting-card-pkg.js，公共部分在 tests/helpers/company-fake-home.js）：
//   用户目录（USERPROFILE / HOME / APPDATA / LOCALAPPDATA）指到本次临时空目录，助理照开（定时器关），WeLink 用替身；
//   CodeAgent 用仓库假 CLI 回放：看图修正的提示送到假 serve 后它一直显示在跑、不回答（模拟公司模型要好几分钟），直到被「停止」或「不等了」中断。
//   所以「不等了」「停止」、坏图、中文路径、再拖一张、并发、关 Hub 照常判；完整等 CodeAgent 看图修正并产出要真模型，打印「[未覆盖] …」不算通过。
//   结尾自查没有新增 WeLink 登录副本。
// PPT Doctor 是本机工具不是账号：程序按 Hub 自己的发现（卸载注册表项等，不依赖用户目录变量）找，--doctor-exe 可显式指定；
//   它的数据目录（%LOCALAPPDATA%\pptx-finder，含识别组件）在用户目录换掉后找不到，用 PPTX_FINDER_DATA_DIR 显式指向本机原位置（只指路径、不复制），
//   --doctor-data <目录> 可改。
// 不点「打开 PPT」（会在用户桌面弹出 PowerPoint），只核对产物文件。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：
//   node tests/e2e-company-ppt-imgtext-real.js --exe <AI Hub Community.exe> --images a.png,b.png [--doctor-exe <PPT-Doctor.exe>] [--doctor-data <目录>] [--stress <样本目录>] [--out <证据目录>] [--wait-min 8]
const fs = require('fs'), path = require('path'), net = require('net');
const fakeHome = require('./helpers/company-fake-home');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const exe = arg('--exe');
const images = String(arg('--images') || '').split(',').filter(Boolean);
const stressDir = arg('--stress');
const waitMin = Number(arg('--wait-min') || 8);
const fullAgent = Number(arg('--full-agent') ?? 1);
const ROOT_PREFIX = 'ppt-imgtext-real-';
const root = fakeHome.makeRoot(ROOT_PREFIX);
const out = arg('--out') || path.join(root, 'out'), dataDir = path.join(root, 'data');
// 本机 PPT Doctor 的数据目录：取驱动进程自己的 LOCALAPPDATA（Hub 里的已换成临时空目录）
const doctorData = arg('--doctor-data') || path.join(process.env.LOCALAPPDATA || path.join(fakeHome.userHomeDir(), 'AppData', 'Local'), 'pptx-finder');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { startedAt: new Date().toISOString(), root, exe, runs: [], stress: [], checks: [], screenshots: [], timeline: [] };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub, c, fake = null;
const welinkBefore = new Set(fakeHome.welinkCopies());
report.uncovered = [];
// 只有真模型才能验的项：单独列出，不进 checks、不算通过（12-22 定）。
const uncovered = (name, why, detail) => { report.uncovered.push({ name, why, ...(detail !== undefined ? { detail } : {}) }); console.log('[未覆盖] ' + name + '：' + why); save(); };
// 假 serve 在 since 条之后新收到、且带 needle 原文的提示条数
const newPrompts = (since, needle) => (fake ? fake.prompts().slice(since) : []).filter(x => !needle || x.text.includes(needle)).length;
const promptCount = () => (fake ? fake.prompts().length : 0);
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
  const file = path.join(out, name + '.jpg'); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file);
};
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data)})`);
// 用户把文件拖进投放区：CDP 原生拖放事件带真实文件路径，页面走自己的 drop 处理（webUtils.getPathForFile）。
async function dropFile(file) {
  const point = await c.eval(`(() => {const e=document.querySelector('[data-ppt-drop]');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await c.send('Input.dispatchDragEvent', { type, ...point, data });
}
const convState = () => c.eval(`(() => {const m=document.querySelector('[data-ppt-conversion] [data-conversion-state]');const box=document.querySelector('[data-ppt-conversion]');return {state:m?m.dataset.conversionState:'', text:(box?.innerText||'').slice(0,300), jobId:box?.dataset.jobId||''};})()`);

function prepare() {
  for (const d of [out, dataDir]) fs.mkdirSync(d, { recursive: true });
  // 指定用哪一份 PPT Doctor（例如刚从内源全新安装的 v2.0.7 副本），写进隔离数据目录的设置；不指定就按 Hub 自动发现。
  const doctorExe = arg('--doctor-exe');
  if (doctorExe) { fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), j({ ppt: { doctorExe } })); report.doctorExe = doctorExe; }
  report.doctorDataFound = fs.existsSync(doctorData);
  if (arg('--codeagent-model')) report.codeagentModelIgnored = arg('--codeagent-model');   // 假 CLI 只有一个模型，不用指定
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
}

// 一张图走完整条用户路径：拖入 → 状态逐个记录 → 结束态。返回本张的耗时与结果。
// opts.onWaiting：等 CodeAgent 看图修正 opts.afterSec 秒后点「不等了，先用 OCR 初稿装配」（fallback）或「停止 CodeAgent」（stop）。
async function convertOne(file, label, opts = {}) {
  const run = { file: path.basename(file), label, states: [], startedAt: Date.now(), onWaiting: opts.onWaiting || null };
  report.runs.push(run);
  const before = (await convState().catch(() => ({}))).jobId || '';
  await c.eval(`(() => { const n = document.querySelector('[data-ppt-notice]'); if (n) n.textContent = ''; return true; })()`).catch(() => {});
  await dropFile(file);
  // 拖入后必须换成新任务；没换说明被拒（上一张还在处理），记下提示，不把旧任务算到这张头上。
  // 页面要等 OCR 初稿做完才拿到任务编号（开始调用会等识别结束），所以最多等 4 分钟；
  // 期间出现「仍在处理」提示即被拒，框里出现报错而没有新任务即开工前就失败（如 0 字节）。
  const endNew = Date.now() + 240000;
  let fresh = false;
  await sleep(1500);
  while (Date.now() < endNew) {
    const s = await convState().catch(() => ({}));
    if (s.jobId && s.jobId !== before) { fresh = true; break; }
    const notice = await c.eval(`document.querySelector('[data-ppt-notice]')?.textContent || ''`).catch(() => '');
    if (/仍在处理|请等本轮/.test(notice)) break;
    if (s.text && !/正在生成 OCR 初稿/.test(s.text) && !s.state) break;
    await sleep(1000);
  }
  if (!fresh) {
    run.refused = await c.eval(`document.querySelector('[data-ppt-notice]')?.textContent || ''`).catch(() => '');
    run.boxText = (await convState().catch(() => ({}))).text;
    run.seconds = Math.round((Date.now() - run.startedAt) / 1000); run.final = 'refused'; log(`${label} 被拒`, run.refused); save();
    return run;
  }
  let last = '', jobId = '', waitingSince = 0, acted = false, errorSince = 0;
  const end = Date.now() + (opts.waitMin || waitMin) * 60000;
  while (Date.now() < end) {
    const s = await convState().catch(() => ({ state: '', text: '' }));
    if (s.jobId) jobId = s.jobId;
    if (s.state === 'waiting_agent' && !waitingSince) waitingSince = Date.now();
    if (opts.onWaiting && !acted && waitingSince && Date.now() - waitingSince >= (opts.afterSec ?? 20) * 1000) {
      acted = true;
      run.waitUi = await c.eval(`({waited: document.querySelector('[data-ppt-agent-waited]')?.textContent || '', fallback: !!document.querySelector('[data-ppt="conversion-fallback"]'), stop: !!document.querySelector('[data-ppt="conversion-stop"]')})`).catch(e => ({ error: String(e) }));
      await shot(`${label}-waiting-ui`).catch(() => {});
      run.actedAt = Math.round((Date.now() - run.startedAt) / 1000);
      await click(opts.onWaiting === 'stop' ? '[data-ppt="conversion-stop"]' : '[data-ppt="conversion-fallback"]').catch(e => { run.actError = String(e); });
      log(`${label} 点了 ${opts.onWaiting}`, run.waitUi);
    }
    const key = s.state || s.text.slice(0, 40);
    if (key && key !== last) { last = key; run.states.push({ s: Math.round((Date.now() - run.startedAt) / 1000), state: s.state, text: s.text.slice(0, 160) }); log(`${label} → ${key}`); await shot(`${label}-${run.states.length}-${s.state || 'x'}`).catch(() => {}); }
    // 点「不等了」后，5.6.156 及之前停 CodeAgent 的那几秒会先短暂报 error（f694222b2 修），随后照常装配：error 持续 15 秒以上才算结束，并记下闪过的次数
    if (s.state === 'error' && acted && opts.onWaiting !== 'stop') { errorSince ||= Date.now(); if (Date.now() - errorSince < 15000) { await sleep(1000); continue; } }
    else if (errorSince && s.state !== 'error') { run.errorFlashes = (run.errorFlashes || 0) + 1; errorSince = 0; }
    if (['done', 'error', 'needs_component'].includes(s.state)) break;
    await sleep(1000);
  }
  run.seconds = Math.round((Date.now() - run.startedAt) / 1000);
  run.final = last;
  if (run.actedAt != null) run.afterActSeconds = run.seconds - run.actedAt;
  run.jobId = jobId;
  if (jobId) {
    const r = await ipc('ppt-imgtext-status', { jobId }).catch(e => ({ error: String(e) }));
    const job = r.job || {};
    run.job = { state: job.state, image: job.image, sourceImage: job.sourceImage, flattened: !!job.flattened, code: job.code, error: job.error, opsFixed: job.opsFixed, step: job.step, builds: job.builds, vision: job.vision, mode: job.result?.mode, pixelGate: job.result?.pixel_gate?.passed, pptx: job.result?.pptx, reviewItems: (job.result?.reviewItems || []).length };
    run.pptxExists = !!(job.result?.pptx && fs.existsSync(job.result.pptx));
    if (run.pptxExists) (report.outputs ||= []).push({ label, file: run.file, pptx: job.result.pptx, mode: job.result.mode, flattened: !!job.flattened });
  }
  save();
  return run;
}

async function stress() {
  const tmp = path.join(root, 'stress'); fs.mkdirSync(tmp, { recursive: true });
  const [A, B, C] = [images[0], images[1] || images[0], images[2] || images[0]];
  // 1) 等 CodeAgent 时点「停止」：结束这张，之后能换图
  const rs = await convertOne(C, 'stop', { onWaiting: 'stop', afterSec: 15 });
  check('等 CodeAgent 时有「已等时长」「不等了」「停止」', rs.waitUi?.fallback && rs.waitUi?.stop && /已等/.test(rs.waitUi?.waited || ''), rs.waitUi);
  check('点「停止 CodeAgent」10 秒内结束这张并说明可用 OCR 初稿装配', rs.job?.state === 'error' && rs.job?.code === 'AGENT_STOPPED' && rs.afterActSeconds <= 10, { after: rs.afterActSeconds, job: rs.job });
  // 2) 坏图：截断的 PNG、改了扩展名的文本、0 字节（每张在空闲时拖入）
  const bytes = fs.readFileSync(A);
  const cases = [
    ['截断PNG', path.join(tmp, 'broken-cut.png'), f => fs.writeFileSync(f, bytes.subarray(0, Math.floor(bytes.length / 3)))],
    ['文本改名png', path.join(tmp, 'not-image.png'), f => fs.writeFileSync(f, '这不是图片\n'.repeat(50))],
    ['0字节', path.join(tmp, 'empty.png'), f => fs.writeFileSync(f, '')],
  ];
  for (const [name, file, make] of cases) {
    make(file);
    const r = await convertOne(file, 'bad-' + name, { onWaiting: 'fallback', afterSec: 5, waitMin: 4 });
    const said = r.job?.error || r.boxText || r.refused || '';
    report.stress.push({ case: name, final: r.final, seconds: r.seconds, job: r.job, said: said.slice(0, 300) });
    const readable = /[一-鿿]/.test(said) && !/cannot identify|Traceback|Error:/i.test(said);
    check(`坏图「${name}」给出中文说明且不挂住`, (r.job?.state === 'error' || r.job?.state === 'done' || r.final === 'refused') && (r.job?.state === 'done' || readable) && r.seconds < 240, { seconds: r.seconds, said, state: r.job?.state });
  }
  // 3) 中文路径 + 空格 + 中文文件名；等 CodeAgent 时点「不等了」
  const zh = path.join(tmp, '中文 目录 测试', '第3页 密集 技术稿（副本）.png'); fs.mkdirSync(path.dirname(zh), { recursive: true }); fs.copyFileSync(A, zh);
  const rz = await convertOne(zh, 'zh-path', { onWaiting: 'fallback', afterSec: 10 });
  report.stress.push({ case: '中文路径', seconds: rz.seconds, afterAct: rz.afterActSeconds, job: rz.job, pptxExists: rz.pptxExists });
  check('中文路径文件名正常转换（不等 CodeAgent 直接 OCR 初稿装配）', rz.job?.state === 'done' && rz.pptxExists, rz.job);
  // 4) 转换中再拖一张：友好拒绝，不替换当前任务
  const before = (await convState()).jobId;
  await c.eval(`(() => { const n = document.querySelector('[data-ppt-notice]'); if (n) n.textContent = ''; return true; })()`).catch(() => {});
  await dropFile(B); await sleep(3000);
  await dropFile(C); await sleep(2500);
  const notice = await c.eval(`document.querySelector('[data-ppt-notice]')?.textContent || ''`).catch(() => '');
  const endStart = Date.now() + 240000;
  while (Date.now() < endStart && (await convState()).jobId === before) await sleep(1000);
  const after = await convState();
  const afterJob = after.jobId ? (await ipc('ppt-imgtext-status', { jobId: after.jobId }).catch(() => ({}))).job : null;
  check('转换中再拖一张：提示请等本轮完成、当前任务不被替换', /仍在处理|请等/.test(notice) && afterJob && path.basename(afterJob.image) === path.basename(B), { notice, image: afterJob && path.basename(afterJob.image) });
  const endB = Date.now() + waitMin * 60000;
  while (Date.now() < endB && !['done', 'error', 'needs_component'].includes((await convState()).state)) {
    if ((await convState()).state === 'waiting_agent' && await c.eval(`!!document.querySelector('[data-ppt="conversion-fallback"]')`)) await click('[data-ppt="conversion-fallback"]').catch(() => {});
    await sleep(3000);
  }
  // 5) 两个入口同时发起（MCP / 页面）：IPC 并发两张，不在 CDP 里等识别做完
  await c.eval(`window.__pairDone = null; Promise.all([${j(A)}, ${j(B)}].map(p => require('electron').ipcRenderer.invoke('company-assistant:ppt-imgtext-start', { imagePath: p }))).then(r => (window.__pairDone = r), e => (window.__pairDone = [{ error: String(e) }])); true`);
  const endP = Date.now() + 5 * 60000;
  while (Date.now() < endP && !(await c.eval('!!window.__pairDone'))) await sleep(2000);
  const pair = await c.eval('window.__pairDone || []');
  const ids = pair.map(x => x?.id).filter(Boolean), finals = {};
  const end2 = Date.now() + waitMin * 60000;
  while (Date.now() < end2 && ids.some(id => !finals[id])) {
    for (const id of ids) if (!finals[id]) {
      const r = await ipc('ppt-imgtext-status', { jobId: id });
      if (r.job?.state === 'waiting_agent') await ipc('ppt-imgtext-fallback', { jobId: id }).catch(() => {});
      if (['done', 'error', 'needs_component'].includes(r.job?.state)) finals[id] = { state: r.job.state, error: r.job.error, pptx: r.job.result?.pptx, image: path.basename(r.job.image) };
    }
    await sleep(2000);
  }
  report.stress.push({ case: '并发两张', start: pair.map(x => x?.state || x?.error), finals });
  const fin = Object.values(finals);
  check('并发两张各自完成、产物不串', fin.length === 2 && fin.every(f => f.state === 'done') && new Set(fin.map(f => f.pptx)).size === 2, finals);
}

function doctorProcs() {
  try {
    const outp = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='PPT-Doctor.exe'" | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.CommandLine }`], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
    return outp.split(/\r?\n/).filter(Boolean).filter(l => l.includes(root));
  } catch (e) { return ['ERR ' + e.message]; }
}

async function main() {
  // 隔离副本会被内源静默升级写回 app.asar，那时实际跑的是原包而不是要测的代码：发现就停，不测。
  // --released：有意测已发布的原包（如按真实路径升到 v5.6.149 的副本），这时 app.asar 本来就该在。
  if (!process.argv.includes('--released') && fs.existsSync(path.join(path.dirname(exe), 'resources', 'app.asar'))) throw new Error('隔离副本的 resources 下又出现了 app.asar（可能被静默升级写回），实际会跑原包；请先改名或重建副本再测');
  prepare();
  // 空用户目录 + WeLink 替身 + 假 CodeAgent（不让隔离实例碰本机真实 WeLink 与 CodeAgent 登录）。
  // 看图修正的提示（带 ppt_imgtext）假 serve 不回答、一直在跑，直到被中断——等同公司模型慢，「已等时长」「不等了」「停止」都能真实走到。
  fake = fakeHome.fakeCompanyHome(root, { silentMatch: 'ppt_imgtext' });
  report.promptLog = fake.promptLog;
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'ppt imgtext real', executablePath: exe,
    entryPath: path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...fake.env, PPTX_FINDER_DATA_DIR: doctorData,
      // 不让隔离副本自己检查或静默换装新版本（真实内源仍可用于组件下载）。
      AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000) } });
  await require('./helpers/isolation-guard').guardIsolatedHub(hub, root);   // 5 秒内发现用到生产数据目录就只结束这个主进程并报错
  report.pid = hub.pid;
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) { if (i >= 8) throw error; await sleep(3000); }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // 账号默认模型在公司侧不可用时，Hub 建会话会弹「新建会话需要换个模型」并等用户选。脚本不替用户点（红队审核：代点会掩盖卡死），
  // 只记下出现的时刻和原文，收尾时记为失败；要测功能本身，请用 --codeagent-model 给测试用的配置副本指定一个可用模型。
  let swapBusy = false;
  const swapTimer = setInterval(async () => {
    if (swapBusy || !c || report.modelSwapCard) return; swapBusy = true;
    try {
      const hit = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0); if (!b) return null; const card = b.closest('[role=dialog], [role=alertdialog], [class*=hmn]') || b.parentElement; return (card?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300); })()`).catch(() => null);
      if (hit) { report.modelSwapCard = { s: Math.round((Date.now() - t0) / 1000), text: hit }; log('出现「新建会话需要换个模型」卡片（未代点）', hit.slice(0, 120)); }
    } finally { swapBusy = false; }
  }, 3000);
  swapTimer.unref?.();
  await until('!!document.getElementById("btn-company-ppt")', 'PPT 入口', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  const tOpen = Date.now();
  await click('#btn-company-ppt');
  await until('["ready","empty","missing","upgrade","error"].includes(document.querySelector("[data-ppt-status]")?.dataset.state)', 'Doctor 状态', 90000);
  report.doctorStatus = await c.eval(`({state: document.querySelector("[data-ppt-status]").dataset.state, text: document.querySelector("[data-ppt-status]").innerText.slice(0,200)})`);
  report.doctorStatusSeconds = Math.round((Date.now() - tOpen) / 1000);
  log('Doctor 状态', report.doctorStatus);
  await shot('01-ppt-home');
  // #619/#632：首开状态读取失败时，状态行应是中文说明 + 就地「重试」，点重试能恢复（不自动重试）
  if (report.doctorStatus.state === 'error') {
    const s0 = report.doctorStatus;
    const hasRetry = await c.eval(`!!document.querySelector('[data-ppt-status] [data-ppt="refresh"]')`).catch(() => false);
    report.doctorRetry = { firstText: s0.text, chinese: /[㐀-鿿]/.test(s0.text.split('\n')[0] || ''), englishRaw: /^\s*[A-Za-z][A-Za-z .:_-]*\s*$/m.test(s0.text.split('\n')[0] || ''), hasRetry };
    if (hasRetry) {
      const t0 = Date.now(); await click('[data-ppt-status] [data-ppt="refresh"]');
      await until('["ready","empty"].includes(document.querySelector("[data-ppt-status]")?.dataset.state)', 'Doctor 状态（点重试后）', 90000).catch(() => {});
      report.doctorRetry.after = await c.eval(`({state: document.querySelector("[data-ppt-status]").dataset.state, text: document.querySelector("[data-ppt-status]").innerText.slice(0,200)})`);
      report.doctorRetry.seconds = Math.round((Date.now() - t0) / 1000);
    }
    log('Doctor 首开出错与重试', report.doctorRetry);
    check('首开 Doctor 状态出错时：中文说明 + 就地重试，点重试后就绪', report.doctorRetry.chinese && !report.doctorRetry.englishRaw && hasRetry && ['ready', 'empty'].includes(report.doctorRetry.after?.state), report.doctorRetry);
  } else check('全新数据目录：自动找到本机 PPT Doctor，不需要手填', ['ready', 'empty'].includes(report.doctorStatus.state), report.doctorStatus);
  await click('[data-ppt="convert-mode"]');
  await until('!document.querySelector("[data-ppt-convert-panel]").hidden', '转可编辑面板');
  await shot('02-convert-panel');
  // 第 1 张：等 CodeAgent 20 秒后点「不等了」——量从拖入到拿到可编辑 PPT 的时间
  const promptsBefore = promptCount();
  const quick = await convertOne(images[0], 'img01-quick', { onWaiting: 'fallback', afterSec: 20 });
  // 看图修正请求真的送进了 CodeAgent 会话：只认拖入之后新增、带本任务编号的提示
  // 同时核对提示里的原图就是这张（任务里的 image 可能是透明图转白底后的路径，取任务记录里的路径，没有就用拖入的原图路径）
  //   提示里写的是任务实际用的图（透明图铺白后是新路径 job.image）；再核对这张图确实来自拖入的原图（铺白时 sourceImage 是原图，否则 image 就是原图）。
  const actual = String(quick.job?.image || ''), origin = String(quick.job?.sourceImage || quick.job?.image || '');
  quick.sameImage = !!origin && path.resolve(origin).toLowerCase() === path.resolve(images[0]).toLowerCase();
  quick.promptsToCodeAgent = quick.jobId && actual && quick.sameImage ? (fake ? fake.prompts().slice(promptsBefore) : []).filter(x => x.text.includes('jobId=' + quick.jobId) && x.text.includes(actual)).length : 0;
  check(`${path.basename(images[0])}：看图修正请求送到了 CodeAgent（拖入之后新增、带本任务编号和这张原图路径的提示）`, quick.promptsToCodeAgent > 0, { prompts: quick.promptsToCodeAgent, sameImage: quick.sameImage, flattened: quick.job?.flattened, waitUi: quick.waitUi });
  check(`${path.basename(images[0])}：点「不等了」后拿到可编辑 PPT`, quick.job?.state === 'done' && quick.pptxExists && quick.job?.mode === 'image_fallback', { seconds: quick.seconds, afterAct: quick.afterActSeconds, job: quick.job });
  // 其余：完整等 CodeAgent 看图修正并产出——要真模型看图提交差异，假 CLI 不提交，不跑（跑了只会空等 20 分钟）
  for (const file of images.slice(1, fullAgent + 1)) uncovered(`${path.basename(file)} 走完 CodeAgent 看图修正并产出 PPTX`, '要真模型看图并调用 ppt_imgtext 提交差异；假 CLI 不提交');
  if (stressDir) await stress();
  // 转换中关 Hub：不能留下这个 Hub 拉起的 PPT Doctor 进程
  if (stressDir) {
    await dropFile(images[0]); await sleep(8000);
    report.procsBeforeQuit = doctorProcs();
    const quitOk = await closeHub('转换中关 Hub'); if (!quitOk) log('关 Hub 出错', report.quitErrors);
    await sleep(10000);
    report.procsAfterQuit = doctorProcs();
    check('转换中关 Hub：10 秒后没有残留的 PPT Doctor 进程', report.procsAfterQuit.length === 0, report.procsAfterQuit);
  }
}

// 关 Hub：优雅退出失败就记进报告并保留 hub 引用，再只结束这个脚本自己拉起、核实过的主进程（hub.child），不按进程树或进程名收。
// 任一次没确认退出（抛错或进程还在）都记下并判失败（12-22 复审），这时不删本次目录。
let quitFailed = false;
async function closeHub(why) {
  if (!hub) return true;
  try { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); hub = null; return true; }
  catch (e) {
    quitFailed = true;
    (report.quitErrors ||= []).push({ why, error: String(e && e.message || e).slice(0, 300) });
    try { if (hub.child && hub.child.pid === hub.pid && hub.child.exitCode == null) hub.child.kill(); } catch (k) { report.quitErrors.push({ why: why + ' kill', error: String(k) }); }
    await sleep(3000);
    if (hub.isAlive && !hub.isAlive()) { hub = null; return false; }
    report.hubLeft = { pid: hub.pid };   // 仍在：报告里写明 PID，交给人工核实后处理
    return false;
  }
}

main().catch(e => { report.error = String(e && e.stack || e); log('出错', report.error); })
  .finally(async () => {
    const closed = await closeHub('收尾');
    // 自查：~/.hub-e2e-tmp 下不能新增 WeLink 登录副本（welink-home\.welink-cli\credentials.json），有就判失败；只看在不在，不打开。
    let leaked = [];
    try { leaked = fakeHome.welinkCopies().filter(p => !welinkBefore.has(p)); } catch (e) { check('WeLink 登录副本自查能读完目录', false, String(e.message || e).slice(0, 200)); }
    report.welinkOldCopies = welinkBefore.size; report.welinkCopies = leaked.length;
    check(`本次没有新增 WeLink 登录副本（~/.hub-e2e-tmp；跑前已有的旧副本 ${welinkBefore.size} 份不动、不计）`, leaked.length === 0, leaked.length ? { count: leaked.length, files: leaked.map(p => path.relative(fakeHome.userHomeDir(), p)) } : undefined);
    report.finishedAt = new Date().toISOString();
    if (report.modelSwapCard) report.checks.push({ name: '没有出现需要用户去点的换模型卡片', ok: false, detail: report.modelSwapCard });
    report.passed = require('./helpers/e2e-verdict').e2ePassed(report, closed && !quitFailed);   // 「未覆盖」项不计入
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    if (report.uncovered.length) console.log('UNCOVERED ' + j(report.uncovered.map(x => x.name)));
    // 数据目录（含转出的 PPTX）与空用户目录用完即删；证据目录另给（--out 在 root 外）时整个 root 删掉
    if (closed && !quitFailed) fakeHome.cleanupRoot(root, { out, dataDir, prefix: ROOT_PREFIX });
    process.exit(report.passed ? 0 : 1);
  });
