'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 真机冒烟：会话附带的 Hub 小工具改为「默认不挂、用户勾选」（2026-12-11，包2 第二版 316 上车条件）。
// 只在公司绿区跑：用真实 CLI 和那台电脑上已登录的 CodeAgent 原目录（--codeagent-dir，不复制、不改设置文件，收尾只删本次新建的会话记录）跑隔离 Hub（隔离数据目录、隐藏窗口）：
//   ① 不勾任何 Hub 小工具，新建 CodeAgent 终端会话：整个隔离 Hub 里 0 个 hub_tools 进程；让会话里的 AI 在命令行跑 hub w3 read 取回正文；
//   ② 在新建会话面板勾 w3（界面勾选框；用不了时记原因并按 opts 勾选），再新建终端会话：出现 hub_tools 进程，AI 能调到 mcp__hub_tools__w3_search。
// 通过的检查只有名字会被 tests/e2e-isolated-hub.js 带回，所以证据（进程数、正文开头、返回片段）写在检查名里。
//   node tests/e2e-hub-tools-optin-real.js --exe <AI Hub Community.exe> --entry <app 目录> --codeagent-config <用户目录>\.cac --on-test-machine [--port 19700] [--root-file f]
//        [--w3-url <w3 页面地址>] [--query <搜索词>] [--steps 1,2]
// 公司域名不写进本文件：w3 地址由 --w3-url 传入；没传时让 AI 先 hub w3 search 再读第一条结果。
// 2026-12-12 补：315 起 CodeAgent 普通会话默认 serve（卡片），两步本来定义在终端视图：
//   1s —— 默认（serve、卡片视图）下新建会话，AI 用命令行 hub w3 read 能拿到正文（用户默认路径）；跑完退出这一实例；
//   3 —— 发版准入（hubh-release-gate#1）：卡片、终端、终端+勾 w3 三个真实 CodeAgent 会话各收发一轮，记会话输出、后台日志告警行、乱码、弹窗；
//   1、2 —— 隔离数据的 config.json 写 runtime.codeagentRunMode="pty" 后再起一次 Hub，在终端视图测。
// ② 需要 w3 已登录：原先从本机真实 ~/.ai-hub-community/w3-login 复制登录态（含 Cookies）进隔离数据目录，12-22 复审起停用（隔离测试不复制任何真实凭据）；
//   隔离 Hub 里 w3 没登录时，②整步与①/1s 的「取回正文」记进 report.manual（需人工验），单独计数、不计入通过数，结尾 SUMMARY 行列出。原登录目录的设置文件被改动时列出被改文件和本机 CodeAgent 进程启动时间。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe');
const port = Number(arg('--port', '19700'));
const W3_URL = arg('--w3-url', '');
const QUERY = arg('--query', '考勤');
const STEPS = String(arg('--steps', '1s,1,2,3')).split(',');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-optin-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const READY = /Anything I can assist you with|bypass permissions on \(/;
const out = path.join(root, 'out'), cac = codeAgentLogin.dir, dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const report = { case: 'hub-tools-optin', argv, startedAt: new Date().toISOString(), root, exe, checks: [], manual: [], screenshots: [], timeline: [], evidence: {}, passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line).slice(0, 2000)); save(); };
// 隔离 Hub 里 w3 没登录（不再复制真实登录态）时测不了的项：单独记「需人工验」，不进 checks，不计入通过数（12-22 定）。
const manual = (name, why) => { report.manual.push({ name, why: String(why || '') }); log('需人工验 ' + name, why); };
// 「确认未登录」的唯一标识：hub-tools:catalog 返回 ok:true、有 w3 条目、available=false，且 reason 是 main.js hubToolProbes.w3 的
// 「还没登录 w3…」（core/hub-tools-mcp/on-demand.js catalog 原样带出；挂载判定同 core/hub-tools-mcp/mount-rules.js w3Mount）。
// 目录查询报错、没有 w3 条目、置灰原因不是未登录：都不是「测不了」，照常判失败。
const W3_NOT_LOGGED_IN = /还没登录 w3/;
const w3State = catalog => {
  if (!catalog || catalog.ok !== true) return { ready: false, notLoggedIn: false, why: '勾选清单查询失败：' + String((catalog && catalog.error) || '没有返回') };
  const it = (catalog.items || []).find(x => x.key === 'w3');
  if (!it) return { ready: false, notLoggedIn: false, why: '勾选清单里没有 w3' };
  if (it.available) return { ready: true, notLoggedIn: false, why: '' };
  return { ready: false, notLoggedIn: W3_NOT_LOGGED_IN.test(String(it.reason || '')), why: 'w3 勾选项置灰：' + (it.reason || '（没给原因）') };
};
// 依赖 w3 的项：可用就返回 true 照常检查；确认未登录记「需人工验」；其余判失败。
const w3Gate = (state, what) => {
  if (state.ready) return true;
  if (state.notLoggedIn) manual(what + '（需在 w3 已登录环境人工验）', state.why);
  else check(what + '：w3 不可用且不是未登录（' + state.why + '）', false, state);
  return false;
};
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
const flat = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
let hub, c;
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
  const file = path.join(out, name + '.jpg'); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); log('截图 ' + name);
};
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
};
const ipc = (channel, args) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)}, ${j(args)})`);
const screenText = async sid => String(await ipc('debug:get-session-buffer', sid).catch(() => '') || '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
const overlayText = () => c.eval(`(document.querySelector('#msg-overlay')?.innerText || '')`).catch(() => '');

function prepare() {
  for (const d of [out, dataDir, work]) fs.mkdirSync(d, { recursive: true });
  report.w3Copy = copyW3Login();
  log('w3 登录态复制', report.w3Copy);
}

// 真实 w3 登录态（Edge 资料目录与 Cookies）不再复制进隔离数据目录（12-22 复审：隔离测试不复制任何真实凭据）；名字保留，只返回「没复制」。
function copyW3Login() {
  return { source: false, files: 0, kb: 0, failed: [], cookies: false, disabled: '不复制真实 w3 登录态' };
}
function dropW3Copy() { try { fs.rmSync(path.join(dataDir, 'w3-login'), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); return true; } catch { return false; } }

// ---------- 进程：整个隔离实例里的 hub_tools / 旧单项小工具 MCP 进程 ----------
function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  const rows = JSON.parse(raw || '[]');
  return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' }));
}
const TOOL_PROC = /hub-tools-mcp|[\\/](w3-reader|onebox-mcp|outlook-mail|hub-pet|company-assistant)[\\/][^"\s]*mcp[^"\s]*\.js/i;
function toolProcs() {
  const table = processTable();
  // 合并进程脚本落在隔离数据目录，退回时在隔离副本的程序目录：两处都算本实例的
  const mine = [root.toLowerCase(), exe ? path.dirname(path.dirname(exe)).toLowerCase() : root.toLowerCase()];
  const list = table.filter(p => mine.some(m => p.cmd.toLowerCase().includes(m)) && TOOL_PROC.test(p.cmd));
  const byPid = new Map(table.map(p => [p.pid, p]));
  return list.map(p => ({ pid: p.pid, name: p.name, parent: (byPid.get(p.ppid) || {}).name || '', hubTools: /hub-tools-mcp/i.test(p.cmd),
    cmd: p.cmd.split(root).join('<root>').replace(/[A-Za-z0-9]{40,}/g, '***').slice(0, 220) }));
}
function extraMcpFiles() {
  const dir = path.join(dataDir, 'extra-mcp'); const rows = [];
  try { for (const f of fs.readdirSync(dir).filter(n => /\.json$/i.test(n))) { let text = ''; try { text = fs.readFileSync(path.join(dir, f), 'utf8'); } catch {} rows.push({ f, hubTools: /hub_tools/.test(text), w3: /w3_reader|w3-reader/.test(text) }); } } catch {}
  return rows;
}

// ---------- 建会话（真实点击启动中心） ----------
async function openModal(kind) {
  await c.eval('window.WorkspaceController?.openNewSessionModal?.({})');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  await sleep(600);
  await until(`!!document.querySelector('.new-session-option[data-kind="${kind}"]')`, '框架按钮 ' + kind, 20000);
  await click(`.new-session-option[data-kind="${kind}"]`);
  await sleep(800);
}
// 终端步骤：在新建面板「运行方式」里点「终端视图」（用户的真实操作）；面板没有这一栏时靠隔离配置 runtime.codeagentRunMode=pty
async function pickTerminalView() { return pickRunMode('终端视图', 'pty'); }
async function pickRunMode(label, value0) {
  const how = await c.eval(`(() => { document.querySelectorAll('[data-e2e-pty]').forEach(e => e.removeAttribute('data-e2e-pty'));
    const seg = document.querySelector('.lcc-seg[data-for="new-session-run-mode"]');
    const btn = seg && [...seg.querySelectorAll('button,[role=radio]')].find(b => b.innerText.trim().startsWith(${j(label)}) && b.getBoundingClientRect().width > 0);
    if (btn) { btn.setAttribute('data-e2e-pty', '1'); return 'seg'; }
    const sel = document.querySelector('#new-session-run-mode');
    if (sel && [...sel.options].some(o => o.value === ${j(value0)} && !o.disabled)) { sel.value = ${j(value0)}; sel.dispatchEvent(new Event('change', { bubbles: true })); return 'select'; }
    return 'none'; })()`).catch(() => 'none');
  if (how === 'seg') await click('[data-e2e-pty="1"]');
  await sleep(600);
  const value = await c.eval(`document.querySelector('#new-session-run-mode')?.value || null`).catch(() => null);
  log('运行方式选' + label, { how, value });
  return { how, value };
}
async function submitModal(kind) {
  const before = new Set(await c.eval('[...sessions.keys()]'));
  await click('#new-session-submit');
  const t = Date.now(); let sid = null;
  while (!sid && Date.now() - t < 240000) {
    sid = (await c.eval('[...sessions.keys()]')).find(id => !before.has(id));
    if (!sid) {
      const confirm = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0);
        if (!b) return null; b.setAttribute('data-e2e-switch', '1'); return 'yes'; })()`).catch(() => null);
      // 用原登录目录时不代点「换成它并创建」（点了会改写账号 settings.json）：记下并判失败（12-22 复审）。
      if (confirm) { log('模型确认弹窗：默认模型不可用，不代点「换成它并创建」'); check(`新建 ${kind}：默认模型可用（没弹「换成它并创建」）`, false); throw Error('新建 ' + kind + ' 时弹了「换成它并创建」：默认模型不可用，用原登录目录时不代点换模型'); }
      await sleep(1000);
    }
  }
  if (!sid) {
    const ui = await c.eval(`(() => { const vis = e => e && e.getBoundingClientRect().width > 0; return { modal: [...document.querySelectorAll('.modal, [role=dialog], #new-session-modal')].filter(vis).map(e => e.innerText.replace(/\\s+/g, ' ').slice(0, 600)),
      alerts: [...document.querySelectorAll('[role=alert], .toast, .error, .new-session-error')].filter(vis).map(e => e.innerText.trim()).slice(0, 8) }; })()`).catch(e => String(e));
    throw Object.assign(Error('会话没建出：' + kind), { ui });
  }
  const info = await c.eval(`(() => { const s = sessions.get(${j(sid)}); return s && { kind: s.kind, runMode: s.codeagentRunMode || null, runtimeBackend: s.runtimeBackend || null,
    cardRunMode: s.cardRunMode || null, agentRuntime: s.agentRuntime || null, hubTools: s.hubTools || null }; })()`);
  log('会话建出 ' + kind, { sid, ms: Date.now() - t, info });
  return { sid, info };
}
async function waitPtyReady(sid, ms = 240000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (READY.test(await screenText(sid))) return true; await sleep(1500); }
  return false;
}
async function sendText(sid, text) {
  await c.eval(`selectSession(${j(sid)})`); await sleep(600);
  await c.eval(`typeof applyViewMode === 'function' && applyViewMode('card')`).catch(() => {});
  const box = `.floating-input-bar[data-session-id="${sid}"] .floating-input-box`;
  await until(`!!document.querySelector(${j(box)})`, '输入框', 30000);
  await click(box);
  await c.send('Input.insertText', { text });
  await sleep(300);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
// 回答以「乘法结果」开头（提示里没有这个数），据此认出是 AI 的回答而不是回显的提问。
async function waitAnswer(sid, marker, ms = 420000) {
  const end = Date.now() + ms; const re = new RegExp(`(^|\\D)${marker}(\\D|$)`);
  let last = '';
  while (Date.now() < end) {
    await c.eval(`activeSessionId === ${j(sid)} || selectSession(${j(sid)})`).catch(() => {});
    last = String(await overlayText());
    const idx = last.search(re);
    // 回答出现后再等它写完（文字 6 秒不再变化）
    if (idx >= 0) { let prev = ''; for (let i = 0; i < 20 && prev !== last; i++) { prev = last; await sleep(6000); last = String(await overlayText()); } return last.slice(last.search(re)); }
    await sleep(2000);
  }
  log('没等到回答', { overlayTail: flat(last.slice(-600), 600), screenTail: flat((await screenText(sid)).slice(-1500), 1500) });
  return null;
}
function hubLog(re) { try { return (hub.log ? hub.log() : []).filter(l => re.test(l)).slice(-12).map(l => flat(l, 240)); } catch { return []; } }

async function bootHub() {
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'hub-tools-optin', executablePath: exe,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  report.pids = [...(report.pids || []), hub.pid];
  await sleep(5000);
  const table = processTable(); const self = table.find(p => p.pid === hub.pid);
  if (!self || !self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase())) {
    if (self && /AI Hub Community\.exe$/i.test(self.name)) { try { process.kill(hub.pid); } catch {} }
    hub = null; throw Error('隔离守卫：隔离 Hub 没起来或没带隔离的 --user-data-dir');
  }
  log('隔离守卫通过', { pid: hub.pid });
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) { if (i >= 8) throw error; await sleep(3000); }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof sessions !== "undefined" && typeof selectSession === "function" && !!window.WorkspaceController?.openNewSessionModal', '界面加载', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  log('Hub 起来了', { pid: hub.pid, version: report.hubVersion });
  await sleep(3000);
}

// ---------- ① 默认不勾：0 个 hub_tools，命令行 hub w3 read 取正文 ----------
async function stepOne() {
  const catalog = await ipc('hub-tools:catalog').catch(e => ({ error: String(e) }));
  report.evidence.catalogBefore = catalog; log('勾选清单（新建前）', catalog);
  await openModal('codeagent');
  const ui = await c.eval(`[...document.querySelectorAll('[data-hub-tool]')].map(b => ({ key: b.dataset.hubTool, checked: b.checked, disabled: b.disabled }))`).catch(() => []);
  log('面板里的 Hub 小工具勾选框', ui);
  check('①-面板里 Hub 小工具默认都不勾', ui.every(b => !b.checked), ui);
  report.evidence.pickA = await pickTerminalView();
  const { sid, info } = await submitModal('codeagent');
  report.evidence.sessionA = { sid, info };
  check('①-会话是终端视图（隔离配置 runtime.codeagentRunMode=pty；实际 codeagentRunMode=' + (info && info.runMode) + '）', info && info.runMode !== 'serve' && info.runMode !== 'remote', info);
  check('①-终端就绪', await waitPtyReady(sid));
  await sleep(8000);
  const procsReady = toolProcs();
  report.evidence.procsAfterReadyA = procsReady;
  check(`①-证据·会话就绪后隔离 Hub 里 hub_tools 进程数=${procsReady.filter(p => p.hubTools).length}，小工具 MCP 进程总数=${procsReady.length}`, procsReady.length === 0, procsReady);
  const files = extraMcpFiles(); report.evidence.extraMcpA = files;
  check(`①-证据·会话配置里不含 hub_tools（extra-mcp 文件 ${files.length} 个，含 hub_tools ${files.filter(f => f.hubTools).length} 个）`, !files.some(f => f.hubTools), files);
  const target = W3_URL
    ? `在命令行运行：hub w3 read ${W3_URL} --max-chars 1500`
    : `先在命令行运行：hub w3 search "${QUERY}" --limit 3 ，再对结果里第一条链接运行：hub w3 read <那条链接> --max-chars 1500`;
  const marker = 37 * 29;
  const prompt = `${target}。这是一次功能测试：必须真的执行 hub 命令，不要用其它工具代替、不要编造。回复格式：第一行只写 37 乘以 29 的结果数字；第二行写「命令」后接你实际执行的完整 hub w3 read 命令；第三行写「正文」后接命令返回的 text 字段开头 200 个字（原样，不要改写）；如果命令报错，第三行写「报错」后接原样报错。`;
  const t = Date.now();
  await sendText(sid, prompt);
  const ans = await waitAnswer(sid, marker);
  const screen = await screenText(sid);
  report.evidence.answerA = ans ? ans.slice(0, 1500) : null;
  report.evidence.screenA = flat(screen.slice(-4000), 4000);
  const ranCmd = /hub(\.cmd)?\s+w3\s+read/i.test(screen);
  const bodyLine = ans ? (/正文[:：]?\s*([\s\S]{1,400})/.exec(ans) || [])[1] : '';
  const errLine = ans ? (/报错[:：]?\s*([\s\S]{1,300})/.exec(ans) || [])[1] : '';
  const w3Log = hubLog(/w3-reader|w3-login|hub-tool/i);
  report.evidence.w3LogA = w3Log;
  check('①-AI 回答了（' + Math.round((Date.now() - t) / 1000) + ' 秒）', !!ans, ans ? undefined : report.evidence.screenA.slice(-800));
  check('①-终端里能看到实际执行了 hub w3 read', ranCmd, flat(screen.slice(-1500), 800));
  const w3A = w3State(catalog);
  if (w3Gate(w3A, '①-hub w3 read 取回正文')) check(`①-证据·hub w3 read 正文前 200 字：${flat(bodyLine, 200) || '（无）'}`, !!bodyLine && flat(bodyLine, 200).length >= 20 && !errLine, { errLine: flat(errLine, 300), w3Log });
  check(`①-证据·命令行 hub w3 read 用的命令：${flat((/命令[:：]?\s*([^\n]{1,300})/.exec(ans || '') || [])[1], 260) || '（无）'}`, ranCmd);
  const procsAfter = toolProcs(); report.evidence.procsAfterCmdA = procsAfter;
  check(`①-证据·按需调用后 hub_tools 进程数仍=${procsAfter.filter(p => p.hubTools).length}（小工具 MCP 进程总数=${procsAfter.length}）`, procsAfter.length === 0, procsAfter);
  await shot('step1');
  return sid;
}

// ---------- 1s 默认 serve（卡片视图）：不勾小工具，命令行 hub w3 read 也能拿正文（用户默认路径） ----------
async function stepOneServe() {
  await openModal('codeagent');
  const ui = await c.eval(`[...document.querySelectorAll('[data-hub-tool]')].map(b => ({ key: b.dataset.hubTool, checked: b.checked, disabled: b.disabled }))`).catch(() => []);
  check('1s-面板里 Hub 小工具默认都不勾', ui.every(b => !b.checked), ui);
  const { sid, info } = await submitModal('codeagent');
  report.evidence.sessionS = { sid, info };
  check('1s-默认会话是卡片视图（codeagentRunMode=' + (info && info.runMode) + '）', info && info.runMode === 'serve', info);
  await sleep(15000);
  const procsReady = toolProcs(); report.evidence.procsReadyS = procsReady;
  check(`1s-证据·会话就绪后 hub_tools 进程数=${procsReady.filter(p => p.hubTools).length}，小工具 MCP 进程总数=${procsReady.length}`, procsReady.length === 0, procsReady);
  const target = W3_URL
    ? `在命令行运行：hub w3 read ${W3_URL} --max-chars 1500`
    : `先在命令行运行：hub w3 search "${QUERY}" --limit 3 ，再对结果里第一条链接运行：hub w3 read <那条链接> --max-chars 1500`;
  const marker = 43 * 17;
  const prompt = `${target}。这是一次功能测试：必须真的执行 hub 命令，不要用其它工具代替、不要编造。回复格式：第一行只写 43 乘以 17 的结果数字；第二行写「命令」后接你实际执行的完整 hub w3 read 命令；第三行写「正文」后接命令返回的 text 字段开头 200 个字（原样，不要改写）；如果命令报错，第三行写「报错」后接原样报错。`;
  const t = Date.now();
  await sendText(sid, prompt);
  const ans = await waitAnswer(sid, marker);
  const overlay = String(await overlayText());
  report.evidence.answerS = ans ? ans.slice(0, 1500) : null;
  const cmdLine = flat((/命令[:：]?\s*([^\n]{1,300})/.exec(ans || '') || [])[1], 260);
  const bodyLine = ans ? (/正文[:：]?\s*([\s\S]{1,400})/.exec(ans) || [])[1] : '';
  const errLine = ans ? (/报错[:：]?\s*([\s\S]{1,300})/.exec(ans) || [])[1] : '';
  const w3Log = hubLog(/w3-reader|w3-login|hub-tool/i); report.evidence.w3LogS = w3Log;
  check('1s-AI 回答了（' + Math.round((Date.now() - t) / 1000) + ' 秒）', !!ans, ans ? undefined : flat(overlay.slice(-800), 800));
  check(`1s-证据·命令行用的命令：${cmdLine || '（无）'}`, /hub(\.cmd)?\s+w3\s+read/i.test(cmdLine) || /hub(\.cmd)?\s+w3\s+read/i.test(overlay));
  const w3S = w3State(await ipc('hub-tools:catalog').catch(e => ({ error: String(e) })));
  if (w3Gate(w3S, '1s-hub w3 read 取回正文')) check(`1s-证据·hub w3 read 正文前 200 字：${flat(bodyLine, 200) || '（无）'}`, !!bodyLine && flat(bodyLine, 200).length >= 20 && !errLine, { errLine: flat(errLine, 300), w3Log });
  const procsAfter = toolProcs(); report.evidence.procsAfterS = procsAfter;
  check(`1s-证据·按需调用后 hub_tools 进程数仍=${procsAfter.filter(p => p.hubTools).length}（小工具 MCP 进程总数=${procsAfter.length}）`, procsAfter.length === 0, procsAfter);
  await shot('step1s');
}

// 关掉当前实例（只关自己起的 PID），写入终端视图配置，准备再起一次
// 中途重启那次没确认退出也记下：收尾时原登录目录只核对不删。
let quitFailed = false;
async function restartAsTerminal() {
  try { report.teardownServe = await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } catch (error) { quitFailed = true; check('1s-隔离 Hub 正常退出', false, String(error.message || error)); }
  hub = null; c = null;
  await sleep(3000);
  writeTerminalConfig();
}
function writeTerminalConfig() {
  const file = path.join(dataDir, 'config.json');
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {}
  cfg.runtime = { ...(cfg.runtime && typeof cfg.runtime === 'object' ? cfg.runtime : {}), codeagentRunMode: 'pty' };
  fs.writeFileSync(file, j(cfg, null, 2));
  log('隔离配置写入 runtime.codeagentRunMode=pty');
}

// ---------- ② 勾 w3：出现 hub_tools，AI 能调 mcp__hub_tools__w3_search ----------
async function stepTwo() {
  // 新建面板的勾选区在别的会话打开后会刷新（renderer launch-f1 的 launch-center:session-opened）；① 若刚登上 w3，这里让它重读一次。
  await c.eval(`window.dispatchEvent(new Event('launch-center:session-opened'))`).catch(() => {});
  await sleep(2000);
  const catalog = await ipc('hub-tools:catalog').catch(e => ({ error: String(e) }));
  report.evidence.catalogB = catalog; log('勾选清单（② 新建前）', catalog);
  const w3Item = (catalog.items || []).find(x => x.key === 'w3');
  const w3c = report.w3Copy || {};
  const copyNote = `登录态复制：源${w3c.source ? '在' : '不在'}、${w3c.files || 0} 个文件、Cookies ${w3c.cookies ? '已复制' : '没复制到'}${(w3c.failed || []).length ? '、读不了 ' + w3c.failed.length + ' 个' : ''}`;
  const w3B = w3State(catalog);
  if (!w3Gate({ ...w3B, why: w3B.why + '；' + copyNote }, '②-勾 w3 后出现 hub_tools、AI 能调到 mcp__hub_tools__w3_search')) { await shot('step2-manual'); return; }
  check(`②-证据·w3 勾选项可勾；${copyNote}`, true, { w3Item, w3Copy: w3c });
  await openModal('codeagent');
  let how = '';
  const box = await c.eval(`(() => { const b = document.querySelector('[data-hub-tool="w3"]'); return b ? { checked: b.checked, disabled: b.disabled } : null; })()`).catch(() => null);
  if (box && !box.disabled) {
    if (!box.checked) await c.eval(`document.querySelector('[data-hub-tool="w3"]').click()`);
    await sleep(1500);
    how = 'ui';
  } else {
    // 勾选框不在或置灰：按 opts 勾选（与面板勾选落到同一份记录），新建时由主进程沿用
    await ipc('hub-tools:pick', ['w3']);
    how = 'pick-ipc';
  }
  const after = await c.eval(`[...document.querySelectorAll('[data-hub-tool]')].map(b => ({ key: b.dataset.hubTool, checked: b.checked, disabled: b.disabled }))`).catch(() => []);
  const pickFile = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-tools-pick.json'), 'utf8')); } catch { return null; } })();
  log('勾选 w3', { how, box, after, pickFile });
  report.evidence.pickB = await pickTerminalView();
  check(`②-证据·勾选方式=${how}，记录文件 keys=${j(pickFile && pickFile.keys)}`, !!pickFile && (pickFile.keys || []).includes('w3'), { after });
  const before = toolProcs().filter(p => p.hubTools).length;
  const { sid, info } = await submitModal('codeagent');
  report.evidence.sessionB = { sid, info };
  check('②-会话是终端视图（隔离配置 runtime.codeagentRunMode=pty；实际 codeagentRunMode=' + (info && info.runMode) + '）', info && info.runMode !== 'serve' && info.runMode !== 'remote', info);
  check('②-终端就绪', await waitPtyReady(sid));
  await sleep(8000);
  const procs = toolProcs(); report.evidence.procsB = procs;
  const files = extraMcpFiles(); report.evidence.extraMcpB = files;
  check(`②-证据·勾 w3 的会话就绪后 hub_tools 进程数 ${before}→${procs.filter(p => p.hubTools).length}（extra-mcp 含 hub_tools 的文件 ${files.filter(f => f.hubTools).length} 个）`, procs.filter(p => p.hubTools).length > before, { procs, files });
  const marker = 41 * 23;
  const prompt = `请调用 MCP 工具 mcp__hub_tools__w3_search（参数 query 为「${QUERY}」，limit 为 3）。这是一次功能测试：必须真的调用这个 MCP 工具，不要用命令行或其它工具代替、不要编造。回复格式：第一行只写 41 乘以 23 的结果数字；第二行写「工具」后接你实际调用的工具全名；第三行写「返回」后接工具返回内容开头 200 个字（原样）；如果调用报错或找不到这个工具，第三行写「报错」后接原样报错。`;
  await sendText(sid, prompt);
  const ans = await waitAnswer(sid, marker);
  const screen = await screenText(sid);
  report.evidence.answerB = ans ? ans.slice(0, 1500) : null;
  report.evidence.screenB = flat(screen.slice(-4000), 4000);
  const toolSeen = /hub_tools[\s\S]{0,40}w3_search|w3_search[\s\S]{0,40}hub_tools/i.test(screen);
  const ret = ans ? (/返回[:：]?\s*([\s\S]{1,400})/.exec(ans) || [])[1] : '';
  const err = ans ? (/报错[:：]?\s*([\s\S]{1,300})/.exec(ans) || [])[1] : '';
  const w3Log = hubLog(/w3-reader|w3-login|hub-tool/i); report.evidence.w3LogB = w3Log;
  check('②-AI 回答了', !!ans, ans ? undefined : report.evidence.screenB.slice(-800));
  check('②-终端里能看到调用了 hub_tools 的 w3_search', toolSeen, flat(screen.slice(-1500), 800));
  check(`②-证据·工具名：${flat((/工具[:：]?\s*([^\n]{1,200})/.exec(ans || '') || [])[1], 120) || '（无）'}`, /mcp__hub_tools__w3_search|hub_tools/.test(ans || ''));
  check(`②-证据·w3_search 返回前 200 字：${flat(ret, 200) || '（无）'}`, !!ret && !err, { err: flat(err, 300), w3Log });
  await shot('step2');
}

// ---------- 3 发版准入：3 个真实 CodeAgent 会话各收发一轮，收集后台日志告警行、乱码、弹窗 ----------
const WARN_RE = /\b(warn|warning|error|invalid|denied|failed)\b|\uFFFD|Invalid permission rule/i;
async function visiblePopups() {
  return c.eval(`(() => { const vis = e => e && e.getBoundingClientRect().width > 0; return [...document.querySelectorAll('.modal, [role=dialog], [role=alert], .toast, .error-banner')]
    .filter(vis).map(e => e.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160)).filter(Boolean).slice(0, 6); })()`).catch(() => []);
}
async function stepThree() {
  const rounds = [{ tag: 'A', label: '卡片视图', mode: 'serve', w3: false }, { tag: 'B', label: '终端视图', mode: 'pty', w3: false }, { tag: 'C', label: '终端视图', mode: 'pty', w3: true }];
  const all = [];
  for (const [i, r] of rounds.entries()) {
    const logStart = (hub.log ? hub.log() : []).length;
    await ipc('hub-tools:pick', r.w3 ? ['w3'] : []).catch(() => null);
    await openModal('codeagent');
    const picked = await pickRunMode(r.label, r.mode);
    const { sid, info } = await submitModal('codeagent');
    if (r.mode === 'pty') await waitPtyReady(sid); else await sleep(15000);
    const a = 11 + i, b = 13 + i, marker = a * b;
    await sendText(sid, `这是一次发版前冒烟，请直接回复，不要调用任何工具：第一行只写 ${a} 乘以 ${b} 的结果数字；第二行写一句「收到」。`);
    const ans = await waitAnswer(sid, marker, 300000);
    const screen = r.mode === 'pty' ? await screenText(sid) : String(await overlayText());
    const logLines = (hub.log ? hub.log() : []).slice(logStart);
    const warns = logLines.filter(l => WARN_RE.test(l)).slice(-15).map(l => flat(l, 240));
    const screenWarn = (screen.match(/Invalid permission rule[^\n]{0,120}|\uFFFD{2,}[^\n]{0,40}/g) || []).slice(0, 5);
    const popups = await visiblePopups();
    const row = { tag: r.tag, sid, mode: info && info.runMode, picked, w3: r.w3, answered: !!ans, answer: flat(ans, 300), warns, screenWarn, popups, screenTail: flat(screen.slice(-1200), 1200) };
    all.push(row);
    check(`3-会话${r.tag}（${r.label}${r.w3 ? '、勾 w3' : ''}，实际 ${info && info.runMode}）收发一轮：${ans ? '回答 ' + flat(ans, 60) : '没回答'}`, !!ans, row.screenTail.slice(-600));
    const modeOk = r.mode === 'serve' ? (info && info.runMode === 'serve') : !(info && (info.runMode === 'serve' || info.runMode === 'remote'));
    check(`3-会话${r.tag} 实际运行方式符合（要 ${r.mode}，实际 ${info && info.runMode}）`, modeOk, info);
    // 未登录 w3（也没装员工助手）时产品按设计不挂 hub_tools（core/w3-reader/service.js sessionPlan → mountWhen）：确认未登录转人工验，其余照常判。
    if (r.w3 && w3Gate(w3State(await ipc('hub-tools:catalog').catch(e => ({ error: String(e) }))), `3-会话${r.tag} 勾 w3 后出现 hub_tools 进程`)) { const n = toolProcs().filter(p => p.hubTools).length; check(`3-会话${r.tag} 勾 w3 后 hub_tools 进程数=${n}`, n > 0); }
    check(`3-会话${r.tag} 终端/卡片里无权限规则告警与乱码（${screenWarn.length} 处）`, screenWarn.length === 0, screenWarn);
    check(`3-会话${r.tag} 无弹窗（${popups.length} 个${popups.length ? '：' + popups.join(' / ').slice(0, 120) : ''}）`, popups.length === 0, popups);
    check(`3-证据·会话${r.tag} 期间后台日志告警行 ${warns.length} 条${warns.length ? '：' + warns.slice(-2).join(' | ').slice(0, 200) : ''}`, true, warns);
    await shot('step3-' + r.tag);
  }
  report.evidence.step3 = all;
  await ipc('hub-tools:pick', []).catch(() => null);
}

async function main() {
  prepare();
  log('准备完成');
  const terminalSteps = STEPS.includes('1') || STEPS.includes('2') || STEPS.includes('3');
  if (STEPS.includes('1s')) {
    await bootHub();
    await stepOneServe();
    if (terminalSteps) { await restartAsTerminal(); await bootHub(); }
  } else if (terminalSteps) {
    writeTerminalConfig(); await bootHub();
  }
  if (STEPS.includes('1')) await stepOne();
  if (STEPS.includes('2')) await stepTwo();
  if (STEPS.includes('3')) await stepThree();
}

// 原登录目录的设置文件被改时：列出被改的文件和修改时间（只看 finish 报出的那几个设置文件，不遍历目录），
// 以及本机（不在本隔离实例里的）CodeAgent 进程和它们的启动时间，判断是不是驱动写的
function realCacEvidence(changed) {
  const files = [];
  for (const f of changed) { try { files.push({ name: path.basename(f), mtime: new Date(fs.statSync(f).mtimeMs).toISOString() }); } catch { files.push({ name: path.basename(f), mtime: '?' }); } }
  let procs = [];
  try {
    const ps = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'codeagent' } | Select-Object ProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress";
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
    const rows = raw.trim() ? JSON.parse(raw) : [];
    procs = (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, name: p.Name, created: (/\d{10,}/.exec(String(p.CreationDate)) ? new Date(Number(/\d{10,}/.exec(String(p.CreationDate))[0])).toISOString() : String(p.CreationDate)),
      ours: String(p.CommandLine || '').toLowerCase().includes(root.toLowerCase()), cmd: String(p.CommandLine || '').split(root).join('<root>').slice(0, 140) })).slice(0, 12);
  } catch (e) { procs = [{ error: String(e.message || e).slice(0, 120) }]; }
  return { since: report.startedAt, files, procs };
}

async function finalize() {
  try { if (c && hub && hub.pid) await shot('99-final'); } catch {}
  try { if (hub && hub.log) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join('\n')); } catch {}
  if (hub) {
    try { report.teardown = await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); }
    catch (error) { quitFailed = true; report.teardownError = String(error.message || error); check('隔离 Hub 正常退出', false, report.teardownError); }
  }
  // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改
  try {
    const done = codeAgentLogin.finish({ dataDir, quitOk: !quitFailed });
    report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
    if (!done.settingsUnchanged) {
      const ev = realCacEvidence(done.changed); report.realCacChanged = ev;
      const others = ev.procs.filter(p => !p.ours && p.created);
      check(`原登录目录的设置文件未被改动（被改：${ev.files.map(f => f.name + '@' + String(f.mtime).slice(11, 19)).join('、') || '无'}；非本实例 CodeAgent 进程 ${others.length} 个，启动于 ${others.map(p => String(p.created).slice(11, 19)).join('、') || '无'}；本驱动不写这个目录）`, false, ev);
    }
  } catch (e) { check('原登录目录收尾', false, String(e.message || e).slice(0, 200)); }
  report.w3CopyRemoved = dropW3Copy();
  report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
  report.counts = { passed: report.checks.filter(x => x.ok).length, failed: report.checks.filter(x => !x.ok).length, manual: report.manual.length };
  console.log(`SUMMARY 通过 ${report.counts.passed} 项、失败 ${report.counts.failed} 项、需人工验 ${report.counts.manual} 项（不计入通过）${report.manual.length ? '：' + report.manual.map(m => m.name).join('；') : ''}`);
  report.finishedAt = new Date().toISOString(); save();
  // 证据另打一行到标准输出（e2e-isolated-hub 只回尾部 4 KB；检查名里已带关键证据）
  console.log('EVIDENCE ' + flat(j({ a: report.evidence.answerA, b: report.evidence.answerB }), 1500));
  console.log('REPORT ' + path.join(out, 'report.json'));
  process.exit(report.passed ? 0 : 1);
}
main().catch(error => { report.error = String(error.stack || error).slice(0, 2000); if (error.logTail) report.errorLogTail = String(error.logTail).slice(-3000); if (error.ui) report.errorUi = error.ui; console.error(error); }).finally(finalize);
