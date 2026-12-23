'use strict';
// 会议第 1 期 · 安装包证据（328，2026-12-13；12-22 改为不碰任何真实账号）。用这次要发的包，在隔离数据目录里起一个隐藏窗口的 Hub，走用户真实路径：
// 账号与登录（12-22 定，隔离测试不借号）：用户目录（USERPROFILE / HOME / APPDATA / LOCALAPPDATA）指到本次临时空目录——里面没有 .welink-cli、
//   没有 .cac，助理照开也没有真实登录可复制；WeLink 用本次生成的替身脚本；CodeAgent 用仓库里的假 CLI 回放（tests/fixtures/codeagent-serve-fake，
//   配置目录是本次临时目录里的空目录，不指真实 ~/.cac）。真模型才能验的（纪要内容、提问答对）打印「[未覆盖] …」，不算通过；
//   真模型那一段由发版车测的「三次真会话」覆盖。结尾自查本次目录与 ~/.hub-e2e-tmp 下没有 welink-home\.welink-cli\credentials.json，有就判失败。
//   ① 会议页点「开始」，真录屏（不录音，省掉本地转写组件）满 5 分钟，期间每分钟记一条重点；
//   ② 会中提问 1 次，等答案；点「现在整理」，等第一版纪要；
//   ③ 每 15 秒采样一次：Hub 整棵进程树的 CPU（核）与物理内存（MB），以及体检接口返回的等级和圆点；
//   版别从包里读（会议默认走不走卡片），两版判据不同，不能互相顶替：
//     内部版：整理请求进卡片会话，终端会话不增加；公开版：整理请求进终端会话（看终端原始输入）、出新一版纪要、会中提问答上。
//   --cli new（默认，新版 CLI）| no-menu（旧版 CLI、模型菜单打不开，验回退后照常出纪要）| menu | legacy（旧替身，公开版必须判失败）。
//   --edition public|internal：测安装包时必填，包不对就判失败。--no-record：只供本机源码自测，不录屏，测安装包时不收。
//   ④ 开会前、录到一半、结束时，各数一次 Hub 进程树里的 CodeAgent 进程，按命令行是否带 serve/acp 分成「卡片后台」和「终端」两类；判据是终端不能变多。
// 用法：node tests/smoke-meeting-card-pkg.js --exe "<AI Hub Community.exe>" --edition public|internal [--out <证据目录>] [--minutes 5]
//   本机自测脚本本身可用 --from-source（不给 --exe，用本仓源码 + 开发用 Electron）。
// 输出：证据目录下 report.json、若干截图；最后一行是 ≤3 KB 的 JSON 摘要（只有数字、是否和状态，不带路径和正文）。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, d = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
let exe = arg('--exe');
if (!exe && arg('--pkg-dir')) {
  const dir = arg('--pkg-dir');
  const pick = fs.readdirSync(dir).filter(n => /\.exe$/i.test(n) && !/uninstall|elevate|crashpad/i.test(n)).find(n => /hub/i.test(n));
  exe = pick ? path.join(dir, pick) : null;
}
const CLI = arg('--cli', 'new'), RECORD = !argv.includes('--no-record');
const EDITION = arg('--edition');
if (EDITION !== null && !['public', 'internal'].includes(EDITION)) throw Error('--edition 只认 public / internal');
// 版别是从包里读的：不写明要测哪一版，装错包时判据会跟着包变，照样能过。
if (exe && !EDITION) throw Error('测安装包必须写明 --edition public 或 --edition internal');
if (exe && !RECORD) throw Error('--no-record 只供源码自测，测安装包必须真录屏');
const MINUTES = Number(arg('--minutes', '5')) || 5;
// 数据目录放用户目录下（同正式版 ~/.ai-hub-community 布局）：放 %TEMP%（属 AppData）时助理镜像按设计拒建、会议伴侣改走终端，是测试布局造成的假回落（2026-12-13 诊断）。
const realHome0 = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
fs.mkdirSync(path.join(realHome0, '.hub-e2e-tmp'), { recursive: true });
const root = fs.mkdtempSync(path.join(realHome0, '.hub-e2e-tmp', 'meeting-card-pkg-'));
const out = arg('--out') || path.join(root, 'out'), dataDir = path.join(root, 'data');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { startedAt: new Date().toISOString(), exeGiven: !!exe, selfTestOnly: !exe, checks: [], samples: [], procs: {}, timeline: [] };
const t0 = Date.now();
const save = () => { try { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line).slice(0, 400)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
let hub, c, cli;
// WeLink 登录副本（welink-home\\.welink-cli\\credentials.json）：只看在不在，不打开。以前留下的旧副本不动、不算本次失败，只报数。
function welinkCopies() { const out = []; const scan = (dir, depth) => { if (depth > 8) return; let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of es) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (!['node_modules', '.git'].includes(e.name)) scan(p, depth + 1); }
    else if (e.name === 'credentials.json' && /[\\/]welink-home[\\/]\.welink-cli$/i.test(dir)) out.push(p); } };
  scan(path.join(realHome0, '.hub-e2e-tmp'), 0); return out; }
const welinkBefore = new Set(welinkCopies());
report.uncovered = [];
// 只有真模型才能验的项：单独列出，不进 checks、不算通过（12-22 定）。
const uncovered = (name, why, detail) => { report.uncovered.push({ name, why, ...(detail !== undefined ? { detail } : {}) }); console.log('[未覆盖] ' + name + '：' + why); save(); };
const prompts = () => { try { return fs.readFileSync(report.promptLog, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; } };
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => { try { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); fs.writeFileSync(path.join(out, name + '.jpg'), Buffer.from(s.data, 'base64')); } catch {} };
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data || {})})`);
const status = async id => { const s = await ipc('meeting-status', { id }).catch(e => ({ error: String(e) })); return s; };

// Hub 整棵进程树：CPU 秒数累计、物理内存（WorkingSet）、CodeAgent 进程按命令行分类。一条 PowerShell，隐藏窗口。
function tree() {
  if (!hub?.pid) return null;
  const ps = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine; $kids = @{}; foreach ($p in $all) { $kids[[int]$p.ParentProcessId] += ,$p }; ` +
    `$q = New-Object System.Collections.Queue; $q.Enqueue(${Number(hub.pid)}); $ids = @(); while ($q.Count) { $id = $q.Dequeue(); $ids += $id; foreach ($k in $kids[[int]$id]) { if ($k.ProcessId -ne $id) { $q.Enqueue([int]$k.ProcessId) } } }; ` +
    `$rows = foreach ($id in $ids) { $g = Get-Process -Id $id -ErrorAction SilentlyContinue; $w = $all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1; if ($g) { [pscustomobject]@{ n = $g.ProcessName; cpu = [double]$g.CPU; ws = [double]$g.WorkingSet64; cmd = [string]$w.CommandLine } } }; ` +
    `$rows | ConvertTo-Json -Compress -Depth 3`;
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, timeout: 60000, encoding: 'utf8' }).trim();
    let rows = raw ? JSON.parse(raw) : []; if (!Array.isArray(rows)) rows = [rows];
    const ca = rows.filter(r => /codeagent|claude/i.test(r.n) || /codeagent/i.test(r.cmd || ''));
    const card = ca.filter(r => /\b(serve|acp)\b/i.test(r.cmd || '')).length;
    return { at: Date.now(), n: rows.length, cpuSec: rows.reduce((a, r) => a + (r.cpu || 0), 0), wsMb: Math.round(rows.reduce((a, r) => a + (r.ws || 0), 0) / 1048576), codeagent: ca.length, card, terminal: ca.length - card };
  } catch (e) { return { error: String(e.message || e).slice(0, 200) }; }
}

// Hub 自己的会话表：按运行方式数 CodeAgent 会话（serve = 卡片，其余 = 终端），比数进程命令行可靠。
async function sess() {
  const raw = await c.eval(`require('electron').ipcRenderer.invoke('get-sessions')`).catch(e => ({ error: String(e) }));
  const list = Array.isArray(raw) ? raw : (raw?.sessions || []);
  const rows = list.map(x => ({ id: x.id || x.hubId, kind: String(x.kind || ''), mode: String(x.codeagentRunMode || ''), purpose: String(x.purpose || ''), lane: String(x.meetingLane || ''), fb: String(x.codeagentServeFallbackReason || x.serveFallbackReason || x.codeagentFallbackReason || '').slice(0, 160), status: String(x.status || ''), lite: x.codeagentLiteFeature === true, fa: String(x.featureAgent || ''), keys: Object.keys(x).filter(k => /serve|fallback|lite|card|guard|runMode/i.test(k)).slice(0, 12) }));
  const ca = rows.filter(r => /codeagent/.test(r.kind));
  return { total: rows.length, codeagent: ca.length, card: ca.filter(r => r.mode === 'serve').length, terminal: ca.filter(r => r.mode !== 'serve').length, rows: ca, error: raw?.error };
}

async function main() {
  if (!exe && !argv.includes('--from-source')) throw Error('没给 --exe / --pkg-dir');
  fs.mkdirSync(out, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  // 本次临时空用户目录：没有 .welink-cli、.cac、.claude、.codex，助理开着也没有真实登录可读可复制。
  const home = path.join(root, 'home');
  for (const d of [home, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent'), path.join(root, 'empty')]) fs.mkdirSync(d, { recursive: true });
  // 假 CodeAgent：serve 走仓库的假 serve（卡片会话），其余命令走假 CLI；配置目录是本次的空目录。
  const promptLog = path.join(root, 'prompts.jsonl');
  const standin = path.join(root, 'codeagent-standin.js'), standinLog = path.join(root, 'codeagent-standin.log'), providers = path.join(root, 'providers.json');
  report.standinLog = standinLog;
  // 假 serve 的模型清单（空清单时 Hub 判 serve 不可用、改走终端）
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  fs.writeFileSync(standin, `'use strict';
try { require('fs').appendFileSync(${j(standinLog)}, JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10)); } catch {}
if (process.argv[2] === 'serve') {
  // 假 serve 只认 --host/--port/--token/--config-dir；卡片成员会多带 --settings 等，替身里去掉（假 serve 不用它们）
  const keep = ['--host', '--port', '--token', '--config-dir'], rest = process.argv.slice(3), args = [];
  for (let i = 0; i < rest.length; i++) { if (keep.includes(rest[i])) { args.push(rest[i], rest[i + 1]); i++; } else if (String(rest[i + 1] || '').slice(0, 2) !== '--' && rest[i].startsWith('--')) i++; }
  process.argv = [process.argv[0], process.argv[1], 'serve', ...args];
  process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROMPT_LOG = ${j(promptLog)};
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${j(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const standinCmd = path.join(root, 'codeagent.cmd');
  fs.writeFileSync(standinCmd, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${standin}" %*\r\n`);
  report.promptLog = promptLog;
  // 公开版会议走终端：替身要像真 CLI 一样收粘贴、回答、认 --print。内部版的卡片会话照旧由上面的假 serve 应答。
  cli = require('./helpers/meeting-cli-standin').makeMeetingCli(root, { mode: CLI, serve: standin,
    replies: { minutes: '- [F{n}] 第 {n} 份材料：小区吞吐提升 18%（核对码 {code}） [事件 1]\n本轮小结：更新吞吐结论。', answer: '小区吞吐提升了 18%（核对码 {code}） [事件 1]。' } });
  const appArgs = exe ? { executablePath: exe, entryPath: path.dirname(exe), cwd: path.dirname(exe) } : {};
  const extraEnv = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welinkStub,
    AI_HUB_CODEAGENT_COMMAND: standinCmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), CODEAGENT3_CONFIG_DIR: '',
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000),
    DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', AI_HUB_API_GATEWAY_KEY: '', ...cli.env };
  for (const name of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${name}_ROOTS`] = path.join(root, 'empty');
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting card pkg 328', ...appArgs, extraEnv });
  try { await require('./helpers/isolation-guard').guardIsolatedHub(hub, root); } catch (e) { log('隔离核对', String(e.message || e).slice(0, 200)); }
  for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); } catch (error) { if (i >= 8) throw error; await sleep(3000); } }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('!!document.getElementById("btn-company-meeting")', '会议入口', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('hubVersion', report.hubVersion);
  const cardEdition = await c.eval(`require('../core/feature-agent-choice').DEFAULT_CARD_FEATURES.has('meeting')`);
  report.edition = cardEdition ? 'internal' : 'public'; report.cli = CLI;
  log('版别与 CLI 替身', { edition: report.edition, cli: CLI });
  if (EDITION) check('测的是指定的版别', EDITION === report.edition, { want: EDITION, got: report.edition });
  await click('#btn-company-meeting'); await sleep(4000);
  // 包里确有会议第 1 期（328 撤出后可能重打包）：体检圆点是第 1 期界面才有的元素
  report.hasP1 = await c.eval(`!!document.querySelector('[data-m="health-dot"]')`).catch(() => false);
  check('安装包含会议第 1 期界面（体检圆点元素在）', report.hasP1);
  report.procs.before = tree(); log('开会前进程树', report.procs.before);
  report.sess = { before: await sess() }; log('开会前会话表', { codeagent: report.sess.before.codeagent, card: report.sess.before.card, terminal: report.sess.before.terminal });

  // ① 真录屏：会议页选画面来源、关掉系统声音和麦克风，点「开始」
  let id = null, viaUi = false;
  if (!RECORD) id = (await ipc('meeting-start', { title: '上行测量评审', audio: [] })).meeting.id;
  else try {
    await until(`(document.querySelector('[data-m="source"]')?.options.length||0)>0`, '画面来源列表', 60000);
    report.sources = await c.eval(`document.querySelector('[data-m="source"]').options.length`);
    await c.eval(`(()=>{for(const k of ['system','mic']){const e=document.querySelector('[data-m="'+k+'"]');if(e&&e.checked){e.checked=false;e.dispatchEvent(new Event('change',{bubbles:true}));}}return true;})()`);
    await click('[data-act="start"]');
    // 全新用户没装本地转写组件：页面先问「不转写、只录制」，点它继续（开箱即用路径）
    for (let i = 0; i < 20; i++) {
      if (await c.eval(`(()=>{const b=document.querySelector('[data-act="start-without-asr"]');const box=document.querySelector('[data-m="record-only-confirm"]');return !!b&&!!box&&!box.hidden;})()`).catch(() => false)) { await click('[data-act="start-without-asr"]'); report.recordOnly = true; break; }
      if (await c.eval(`document.querySelector('.company-meeting')?.dataset.phase==='live'`).catch(() => false)) break;
      await sleep(500);
    }
    await until(`document.querySelector('.company-meeting')?.dataset.phase==='live'`, '进入会中', 90000);
    viaUi = true;
  } catch (e) {
    const msg = await c.eval(`(document.querySelector('[data-m="message"]')?.textContent||'').slice(0,200)`).catch(() => '');
    const phase = await c.eval(`document.querySelector('.company-meeting')?.dataset.phase||''`).catch(() => '');
    log('界面开始录制失败', { error: String(e.message || e).slice(0, 200), msg, phase }); report.startFail = { msg, phase }; await shot('start-failed');
  }
  for (let i = 0; i < 20 && !id; i++) {
    const s = await status(null);
    const list = s.meetings || s.list || [];
    id = (list.find(m => ['recording', 'paused'].includes(m.state)) || {}).id || null;
    if (!id) await sleep(1500);
  }
  if (RECORD) check('会议页点「开始」真录屏进入会中', viaUi && !!id, { sources: report.sources || 0 });
  else uncovered('真录屏', '本机自测，没有录屏');
  if (!id) throw Error('没有录制中的会议');
  report.liveAt = Date.now();
  await shot('live-start');

  // 录满 MINUTES 分钟：每 15 秒采样，每分钟记一条重点；第 2 分钟提问 1 次
  const marks = ['评审上行测量增益，小区吞吐提升 18%', '边缘用户体验提升 32%', '下周三前完成外场测试报告', '天线未到货，张工周五前给结论', '天线不到就先用旧天线做对比测试'];
  const q = '小区吞吐提升了多少？';
  let prev = tree(), asked = false;
  const end = Date.now() + MINUTES * 60000;
  for (let k = 0; Date.now() < end; k++) {
    await sleep(15000);
    const cur = tree();
    const h = await ipc('meeting-health', { id }).catch(e => ({ error: String(e) }));
    const dot = await c.eval(`(()=>{const d=document.querySelector('[data-m="health-dot"]');return d?{shown:!d.hidden&&getComputedStyle(d).display!=='none',level:d.dataset.level||d.dataset.tone||''}:null;})()`).catch(() => null);
    const cores = prev && cur && !cur.error && !prev.error ? +((cur.cpuSec - prev.cpuSec) / ((cur.at - prev.at) / 1000)).toFixed(2) : null;
    report.samples.push({ s: Math.round((Date.now() - t0) / 1000), cores, wsMb: cur?.wsMb ?? null, codeagent: cur?.codeagent, terminal: cur?.terminal, level: h?.level || h?.health?.level || null, dot });
    prev = cur;
    if (k % 4 === 3) { const text = marks[Math.min(marks.length - 1, Math.floor(k / 4))]; await ipc('meeting-capture', { id, kind: 'mark', at: Date.now() - report.liveAt, text }).catch(e => log('记重点出错', String(e))); }
    if (!asked && Date.now() > end - (MINUTES - 2) * 60000) { asked = true; await ipc('meeting-control', { id, op: 'ask', value: { q } }).catch(e => log('提问出错', String(e))); log('已提问'); }
    if (k === Math.floor(MINUTES * 2)) { report.procs.mid = tree(); report.sess.mid = await sess(); await shot('live-mid'); }
    save();
  }
  await shot('live-end');
  // ② 现在整理 → 内部版要送到卡片会话，公开版要打进终端会话。纪要写得对不对要真模型，两版都记「未覆盖」。
  if (!RECORD) await c.eval(`(()=>{const h=document.querySelector('[data-m="history"]');h.value=${j(id)};h.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  const ansOf = x => (x?.answers || []).find(y => y.q === q) || {};
  if (!cardEdition) for (const stop = Date.now() + 2 * 60000; Date.now() < stop; await sleep(2000)) if (['done', 'error'].includes(ansOf((await status(id)).meeting).state)) break;
  await until(`(()=>{const b=document.querySelector('[data-act="understand"]');return !!b&&!b.disabled&&b.getBoundingClientRect().width>0})()`, '「现在整理」可点');
  // 按钮能点了再取起点：等的时候自动整理可能刚出一版，不能算成这次点出来的。
  const before = (await status(id)).meeting?.revision || 0, promptsBefore = prompts().length, tU = Date.now();
  await click('[data-act="understand"]');
  let m = {};
  for (const stop = Date.now() + 3 * 60000; Date.now() < stop;) {
    m = (await status(id)).meeting || m;
    if (cardEdition ? prompts().length > promptsBefore : (m.revision || 0) > before) { await sleep(5000); m = (await status(id)).meeting || m; break; }
    if (m.error) break; await sleep(3000);
  }
  const got = prompts(), ans = ansOf(m), sid = m.job?.sessionId || m.sessionId;
  report.minutes = { revision: m.revision || 0, sec: Math.round((Date.now() - tU) / 1000), hasSummary: !!m.summary, error: m.error || '', promptsToCodeAgent: got.length, jobSession: !!sid };
  if (cardEdition) {
    check('点「现在整理」后卡片会话里的 CodeAgent 收到新提示（只认整理之后新增的）', got.length > promptsBefore, { prompts: got.length, before: promptsBefore, askState: ans.state || '' });
    uncovered('出了纪要（版本号增加、有纪要正文）', '纪要要真模型按协议回执；内部版这里的假 serve 不写回执', report.minutes);
    uncovered('会中提问有答案且答对（18%）', '要真模型作答', { state: ans.state || '' });
  } else {
    // 粘贴按行分段到达，同一会话拼起来看；只认点了之后收到的。
    const typed = cli.input().filter(x => x.session === sid && x.at >= tU).map(x => x.s).join('');
    const row = (await sess()).rows.find(r => r.id === sid) || {};
    // 核对码每次回答现生成，提示和材料里都没有：页面上出现它，才说明显示的是这一次的回答，不是旧纪要或回显。
    const seen = cli.seen(), asked = seen.filter(x => x.via === 'terminal' && x.session === sid && x.at >= tU && /更新纪要/.test(x.text));
    const printed = seen.filter(x => x.via === 'print' && x.text.includes(q));
    report.minutes.typedChars = typed.length;
    check('公开版：点「现在整理」后终端会话收到整理请求（看终端原始输入）', /更新纪要/.test(typed) && /会议回执:/.test(typed) && /codeagent/.test(row.kind || '') && row.mode !== 'serve', { chars: typed.length, kind: row.kind, mode: row.mode || 'pty' });
    check('公开版：出了新一版纪要、正文是这次的回答', (m.revision || 0) > before && asked.some(x => (m.summary || '').includes(x.code)), { before, answered: asked.length, ...report.minutes });
    check('公开版：会中提问答上（18%）', ans.state === 'done' && /18%/.test(ans.answer || '') && printed.some(x => ans.answer.includes(x.code)), { state: ans.state || '', printed: printed.length, error: String(ans.error || '').slice(0, 120) });
    if (CLI === 'no-menu') {
      let picks = ''; try { picks = fs.readFileSync(path.join(dataDir, 'logs', 'codeagent-model.log'), 'utf8'); } catch {}
      check('旧版 CLI：菜单确实没打开、走了回退', !!sid && cli.input().some(x => x.session === sid && x.s.includes('/model')) && picks.split('\n').some(x => x.includes('session=' + sid.slice(0, 8)) && /event=pick .*ok=false.*fallback=send-with-cli-model/.test(x)));
    }
    uncovered('纪要写得对不对', '要真模型；这里的回答是预设的');
  }
  await shot('after-minutes');
  report.procs.end = tree(); log('结束前进程树', report.procs.end);
  report.sess.end = await sess();
  const laneIds = [m.sessionId, m.questionSessionId, m.job?.sessionId].filter(Boolean);
  report.lanes = laneIds.map(id2 => { const r = report.sess.end.rows.find(x => x.id === id2) || report.sess.mid?.rows.find(x => x.id === id2); return r ? { kind: r.kind, mode: r.mode, lane: r.lane, fb: r.fb, status: r.status, lite: r.lite, fa: r.fa, keys: r.keys, purpose: r.purpose } : { missing: true }; });
  const terminals = ['before', 'mid', 'end'].map(k => report.sess[k]?.terminal ?? null);
  const cards = ['before', 'mid', 'end'].map(k => report.sess[k]?.card ?? null);
  if (!cardEdition) check('公开版：会议会话都走终端，没有卡片会话', cards.every(n => n === 0) && terminals.at(-1) > 0, { terminals, card: cards });
  else check('没有多出终端会话（Hub 会话表里 CodeAgent 终端会话数不增加）', terminals.every(n => n !== null) && Math.max(...terminals.slice(1)) <= terminals[0], { terminals, card: ['before', 'mid', 'end'].map(k => report.sess[k]?.card ?? null), lanes: report.lanes, procTerm: [report.procs.before, report.procs.mid, report.procs.end].map(p => p?.terminal ?? null) });
  try {
    const logs = path.join(dataDir, 'logs'); const hits = [];
    const re = /serve|回落|fallback|改用终端|改走终端|终端方式|assistant-card|镜像|selfcheck|deny/i;
    if (fs.existsSync(logs)) for (const f of fs.readdirSync(logs).slice(-8)) { try { for (const line of fs.readFileSync(path.join(logs, f), 'utf8').split(/\r?\n/)) if (re.test(line)) hits.push(line.replace(/[A-Z]:\[^\s"']*/g, '<path>').slice(0, 180)); } catch {} }
    report.serveLog = hits.slice(-14);
    let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')); } catch {}
    report.runModeCfg = String(cfg.codeagentRunMode || cfg.runtime?.codeagentRunMode || '');
  } catch (e) { report.serveLog = ['读日志出错 ' + String(e.message || e).slice(0, 100)]; }
  const hs = await ipc('meeting-health', { id }).catch(() => null);
  report.health = hs ? { level: hs.level || hs.health?.level || null, reason: String(hs.reason || hs.health?.reason || '').slice(0, 160), parts: (hs.parts || []).map(p => ({ key: p.key, memMb: p.memMb, cpu: p.cpuCores, note: String(p.note || '').slice(0, 60) })) } : null;
  check('体检接口有读数', !!hs && !hs.error, report.health);
  await ipc('meeting-control', { id, op: 'stop' }).catch(() => {});
  await sleep(5000);
  const fin = (await status(id)).meeting || {};
  report.final = { state: fin.state, videoBytes: fin.recording?.full?.bytes || fin.recording?.bytes || 0, healthSummary: !!fin.health };
  if (RECORD) check('结束会议后录像落盘', fin.state === 'ended' && report.final.videoBytes > 0, report.final);
  await shot('ended');
}

async function closeHub() {
  if (!hub) return true;
  try { await gracefulQuit(hub); hub = null; return true; }
  catch (e) { report.quitError = String(e && e.message || e).slice(0, 200); try { if (hub.child && hub.child.exitCode == null) hub.child.kill(); } catch {} return false; }
}

main().catch(e => { report.error = String(e && e.stack || e).slice(0, 800); log('出错', report.error); })
  .finally(async () => {
    const closed = await closeHub();
    // 自查：本次目录与 ~/.hub-e2e-tmp 下不能有 WeLink 登录副本（welink-home\.welink-cli\credentials.json），有就判失败；只看在不在，不打开。
    const leaked = welinkCopies().filter(p => !welinkBefore.has(p));
    report.welinkOldCopies = welinkBefore.size;
    report.welinkCopies = leaked.length;
    check(`本次没有新增 WeLink 登录副本（本次目录与 ~/.hub-e2e-tmp；跑前已有的旧副本 ${welinkBefore.size} 份不动、不计）`, leaked.length === 0, leaked.length ? { count: leaked.length, files: leaked.map(p => path.relative(realHome0, p)) } : undefined);
    // 录像、数据目录用完即删（含真录屏的画面）；证据目录另给时保留
    if (closed) { for (const d of [dataDir, path.join(root, 'home')]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {} } }
    if (closed && !(path.resolve(out).toLowerCase() + path.sep).startsWith(path.resolve(root).toLowerCase() + path.sep) && /meeting-card-pkg-/.test(path.basename(root))) { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {} }
    report.finishedAt = new Date().toISOString();
    const cores = report.samples.map(s => s.cores).filter(x => typeof x === 'number');
    const ws = report.samples.map(s => s.wsMb).filter(x => typeof x === 'number');
    report.passed = !report.error && report.checks.length >= 6 && report.checks.every(x => x.ok) && closed; // 「未覆盖」项不计入
    save();
    const summary = { passed: report.passed, selfTestOnly: report.selfTestOnly, edition: report.edition, cli: report.cli, uncovered: report.uncovered.map(x => x.name.slice(0, 24)), welinkCopies: report.welinkCopies, hub: report.hubVersion, error: report.error ? report.error.slice(0, 200) : '', checks: report.checks.map(x => [x.name.slice(0, 24), x.ok]),
      cpuCores: cores.length ? { avg: +(cores.reduce((a, b) => a + b, 0) / cores.length).toFixed(2), max: Math.max(...cores) } : null,
      memMb: ws.length ? { first: ws[0], max: Math.max(...ws), last: ws[ws.length - 1] } : null,
      levels: [...new Set(report.samples.map(s => s.level))], startFail: report.startFail || null, recordOnly: !!report.recordOnly, procs: { before: report.procs.before && { ca: report.procs.before.codeagent, term: report.procs.before.terminal }, mid: report.procs.mid && { ca: report.procs.mid.codeagent, term: report.procs.mid.terminal }, end: report.procs.end && { ca: report.procs.end.codeagent, term: report.procs.end.terminal } },
      sess: ['before', 'mid', 'end'].map(k => report.sess?.[k] ? [report.sess[k].codeagent, report.sess[k].card, report.sess[k].terminal] : null), lanes: report.lanes || null, runModeCfg: report.runModeCfg ?? null, serveLog: report.serveLog || null, answer: (report.checks.find(x => /提问/.test(x.name)) || {}).detail || null, health: report.health || null, minutes: report.minutes || null, final: report.final || null, samples: report.samples.length };
    console.log('SUMMARY ' + j(summary));
    process.exit(report.passed ? 0 : 1);
  });
