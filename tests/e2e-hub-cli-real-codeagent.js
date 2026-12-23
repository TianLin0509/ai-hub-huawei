'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 真机：CodeAgent 会话用 hub 命令组队（2026-12-09，p24）。在装有公司 CodeAgent 的电脑上跑隔离 Hub（同 e2e-company-sess-stress-real.js 的起法）：
//   会话 A（codeagent）收到一句中文指令 → 用自己的 shell 工具跑 hub sessions → 写 3 行任务文件（含 "引号"、&、100%、末行标记）
//   → hub session new --task-file … --title 执行者B --watch → 结束本轮；B 只回一行 B_DONE_<runid>；A 收到【hub 回报】。
// 每步记首次达成的秒数；失败记第一步没达成的；B 收到的任务里查 U+FFFD。一次调用跑一轮，--repeat 由 scripts/e2e-isolated-remote.js 管。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：
//   node tests/e2e-hub-cli-real-codeagent.js --exe <AI Hub Community.exe> --codeagent-config <用户目录>\.cac --on-test-machine [--entry <app 目录>] [--port 19600] [--root-file f] [--out 目录] [--wait-min 6]
// 只在公司绿区跑，用那台电脑上已登录的 CodeAgent 账号原目录（不复制、不改设置文件，收尾只删本次新建的会话记录）。
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');

delete process.env.ELECTRON_RUN_AS_NODE; // 本脚本借 Hub 程序当 Node 跑，拉起的 Hub 不能继承
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
if (flag('--help') || flag('-h')) {
  console.log('用法：node tests/e2e-hub-cli-real-codeagent.js --exe <AI Hub Community.exe> --codeagent-config <用户目录>\.cac --on-test-machine [--entry <app 目录>] [--port 19600] [--root-file 文件] [--out 目录] [--wait-min 6]');
  process.exit(0);
}
const exe = arg('--exe');
if (!exe) { console.error('缺 --exe <AI Hub Community.exe>'); process.exit(2); }
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const port = Number(arg('--port', '19600'));
const WAIT_MS = Number(arg('--wait-min', '6')) * 60000;
// 目录名以 hubsess- 开头：远端外壳按这个前缀清理本轮临时目录
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-hubcli-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), cac = codeAgentLogin.dir, dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const outDir = path.resolve(arg('--out', out));
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const RUN = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const MARK = `HUBREAL_${RUN}_END`, DONE = `B_DONE_${RUN}`, A_TOKEN = `A_PROMPT_${RUN}`;
const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const report = { case: 'hub-cli-real', runId: RUN, argv, startedAt: new Date().toISOString(), root, exe, checks: [], steps: [], screenshots: [], timeline: [], passed: false };
const t0 = Date.now(), sec = () => Math.round((Date.now() - t0) / 1000);
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { const line = { s: sec(), msg, ...(extra !== undefined ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
// 步骤：记首次达成的秒数（相对起点）
const step = (name, ok, detail) => { report.steps.push({ name, ok: !!ok, s: sec(), ...(detail !== undefined ? { detail } : {}) }); return check(name, ok, detail); };
let hub, c;
const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return true; await sleep(500); } throw Error('超时：' + label); };
const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(outDir, `${day}-hub-cli-real-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file); log('截图 ' + name);
};
const click = async selector => {
  const point = await c.eval(`(() => {const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
};
const ipc = (channel, a) => c.eval(`require('electron').ipcRenderer.invoke(${j(channel)}, ${j(a)})`);
const screenText = async sid => String(await ipc('debug:get-session-buffer', sid).catch(() => '') || '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');

// ---------- 准备：CodeAgent 直接用已登录的原目录（不复制；收尾由 codeAgentLogin.finish 删本次记录并核对设置文件） ----------
function prepare() {
  for (const d of [out, outDir, dataDir, work]) fs.mkdirSync(d, { recursive: true });
}
// 起隔离 Hub 后 5 秒核一次：主进程必须带隔离的 --user-data-dir，否则只结束这一个 PID 并报错（不碰生产 Hub）
async function guardIsolatedHub(pid) {
  await sleep(5000);
  const ps = `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`;
  const cmd = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, encoding: 'utf8' }).trim();
  const okDir = cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  if (cmd && okDir && !/AppData\\Roaming\\ai-hub-community/i.test(cmd)) { log('隔离守卫通过', { pid }); return; }
  try { process.kill(pid); } catch {}
  hub = null;
  throw Error('隔离守卫：' + (!cmd ? '隔离 Hub 5 秒内已退出' : '主进程没带隔离数据目录') + '，已结束 PID ' + pid);
}
async function bootHub() {
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'hubcli-real', executablePath: exe,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  report.pids = [hub.pid];
  await guardIsolatedHub(hub.pid);
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) { if (i >= 8) throw error; await sleep(3000); }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof sessions !== "undefined" && typeof selectSession === "function" && !!window.WorkspaceController?.openNewSessionModal', '界面加载', 120000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  await sleep(3000);
}
// 建会话：真实点击启动中心（同压测驱动）
async function createSession(kind) {
  const before = new Set(await c.eval('[...sessions.keys()]'));
  await c.eval('window.WorkspaceController?.openNewSessionModal?.({})');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  await sleep(600);
  await until(`!!document.querySelector('.new-session-option[data-kind="${kind}"]')`, '框架按钮 ' + kind, 20000);
  await click(`.new-session-option[data-kind="${kind}"]`);
  await sleep(500);
  await click('#new-session-submit');
  for (const end = Date.now() + 240000; Date.now() < end; await sleep(1000)) {
    const sid = (await c.eval('[...sessions.keys()]')).find(id => !before.has(id));
    if (sid) return sid;
    const sw = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0); if (b) b.setAttribute('data-e2e-switch', '1'); return !!b; })()`).catch(() => false);
    // 用原登录目录时不代点「换成它并创建」（点了会改写账号 settings.json）：记下并判失败（12-22 复审）。
    if (sw) { log('模型确认弹窗：默认模型不可用，不代点「换成它并创建」'); check(`新建 ${kind}：默认模型可用（没弹「换成它并创建」）`, false); throw Error('新建 ' + kind + ' 时弹了「换成它并创建」：默认模型不可用，用原登录目录时不代点换模型'); }
  }
  throw Error('会话没建出：' + kind);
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

// ---------- 读 CodeAgent 对话记录：临时目录下所有 *.jsonl，按记录类型取文字 ----------
const textOf = v => typeof v === 'string' ? v : Array.isArray(v) ? v.map(textOf).join('\n') : v && typeof v === 'object' ? Object.values(v).map(textOf).join('\n') : '';
function transcripts() {
  const files = [], walk = (d, n) => { if (n > 8) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) { if (p !== out && p !== outDir) walk(p, n + 1); } else if (/\.jsonl$/i.test(e.name)) files.push(p); } };
  walk(root, 0);
  return files.map(file => {
    const recs = []; try { for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l.trim()) continue; try { recs.push(JSON.parse(l)); } catch {} } } catch {}
    const of = type => recs.filter(r => r.type === type).map(r => textOf(r.message?.content ?? r.content ?? '')).join('\n');
    return { file, user: of('user'), assistant: of('assistant'), all: recs.map(r => textOf(r)).join('\n') };
  });
}
const FAIL_RE = /command not found|不是内部或外部命令|CommandNotFoundException|无法将“?hub”?项识别|exit (code|status) 127|code: 127/i;

async function main() {
  prepare();
  await bootHub();
  step('隔离 Hub 起来', true, { pid: hub.pid, version: report.hubVersion });
  const A = await createSession('codeagent'); report.sidA = A;
  step('会话 A 建出', true, { sid: A });
  const ready = await (async () => { for (const end = Date.now() + 240000; Date.now() < end; await sleep(1500)) { if (/Anything I can assist you with|bypass permissions on \(/.test(await screenText(A))) return true; } return false; })();
  step('A 就绪', ready);
  const taskFile = path.join(work, `hub-task-${RUN}.md`).replace(/\\/g, '/');
  const prompt = `[${A_TOKEN}] 这是 hub 命令真机测试，请用你的 shell 工具按顺序做，不要改用别的办法：`
    + `① 运行 hub sessions 并把输出原样贴出；`
    + `② 用写文件工具以 UTF-8 写文件 ${taskFile}，正好 3 行：第 1 行「请只回复一行：${DONE}，不要任何其它内容。」；第 2 行「校验字符："引号" & 100% 中文」；第 3 行「${MARK}」；`
    + `③ 运行 hub session new --task-file ${taskFile} --title 执行者B --watch 并贴出回执；`
    + `④ 然后直接结束本轮，不要等 B，也不要再执行别的命令。`;
  await sendText(A, prompt);
  step('给 A 发出指令', true, { chars: prompt.length });

  // 轮询：每步记首次达成时刻
  const got = {}, mark = (k, v) => { if (v && !got[k]) { got[k] = sec(); log('达成 ' + k, { s: got[k] }); } };
  let bInfo = null, aText = '', bTask = '', bReply = '';
  for (const end = Date.now() + WAIT_MS; Date.now() < end && !got.report; await sleep(4000)) {
    const ts = transcripts();
    const fa = ts.find(t => t.user.includes(A_TOKEN));
    const fb = ts.find(t => t.user.includes(MARK) && !t.user.includes(A_TOKEN));
    aText = (fa ? fa.all : '') + '\n' + await screenText(A);
    mark('hubSessions', fa && /"sessions"\s*:/.test(fa.all) && !FAIL_RE.test(aText));
    if (FAIL_RE.test(aText) && !got.hubFail) { got.hubFail = sec(); log('A 里出现命令找不到', { tail: (aText.match(FAIL_RE) || [])[0] }); }
    bInfo = await c.eval(`(() => { for (const [id, s] of sessions) if (id !== ${j(A)} && String(s.title || '').includes('执行者B')) return { id, title: s.title, kind: s.kind }; return null; })()`).catch(() => null);
    mark('bAppeared', bInfo);
    if (fb) { bTask = fb.user; bReply = fb.assistant; }
    // 记录文件没找到时退回 B 的终端缓冲：标记之后再出现 DONE 才算 B 的回复
    else if (bInfo) { const st = await screenText(bInfo.id); const i = st.indexOf(MARK); if (i >= 0) { bTask = st; bReply = st.slice(i + MARK.length); } }
    mark('bTask', bTask.includes(MARK) && bTask.includes('"引号"') && bTask.includes('&') && bTask.includes('100%'));
    mark('bReplied', bReply.includes(DONE));
    // 回报正文里要有 B 的回复（A 的指令里也有 DONE，只看【hub 回报】之后的部分）
    const after = t => { const i = t.indexOf('【hub 回报】'); return i >= 0 && t.slice(i).includes(DONE); };
    mark('report', (fa && after(fa.user)) || after(await screenText(A)));
  }
  const fin = (name, k, detail) => step(name, !!got[k], { firstSeenS: got[k] ?? null, ...detail });
  fin('A 里 hub sessions 成功（无命令找不到）', 'hubSessions', { notFoundAtS: got.hubFail ?? null });
  fin('出现新会话「执行者B」', 'bAppeared', { b: bInfo });
  fin('B 收到完整任务（含末行标记、"引号"、&、100%）', 'bTask', { taskTail: bTask.slice(-200) });
  step('B 收到的任务里没有 U+FFFD', !!bTask && !bTask.includes(String.fromCharCode(0xfffd)), { has: bTask.includes(String.fromCharCode(0xfffd)) });
  fin('B 回复 ' + DONE, 'bReplied', { replyTail: bReply.slice(-160) });
  fin('A 收到【hub 回报】且含 B 的回复', 'report', { waitedS: Math.round(WAIT_MS / 1000) });
  report.got = got;
  await c.eval(`selectSession(${j(A)})`).catch(() => {}); await sleep(1500); await shot('A');
  if (bInfo) { await c.eval(`selectSession(${j(bInfo.id)})`).catch(() => {}); await sleep(1500); await shot('B'); }
}

async function finalize() {
  try { if (hub && hub.log) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join('\n')); } catch {}
  // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false）。
  let quitOk = true;
  if (hub) { try { report.teardown = await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } catch (error) { quitOk = false; check('隔离 Hub 正常退出', false, String(error.message || error)); } }
  // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改；收尾出错也判失败
  try {
    const done = codeAgentLogin.finish({ dataDir, quitOk });
    report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
    if (!done.settingsUnchanged) check('原登录目录未被改动（收尾核对）', false, done.fatal);
  } catch (e) { check('原登录目录收尾', false, String(e.message || e).slice(0, 200)); }
  report.passed = !report.error && report.checks.length > 0 && report.checks.every(x => x.ok);
  report.finishedAt = new Date().toISOString(); save();
  const failed = report.steps.find(s => !s.ok);
  const summary = { runId: RUN, ok: report.passed, failedStep: failed ? failed.name : (report.error ? 'error' : null), seconds: sec(), hubVersion: report.hubVersion || null,
    steps: report.steps.map(s => ({ name: s.name, ok: s.ok, s: s.s, firstSeenS: s.detail?.firstSeenS ?? undefined })), error: report.error || null, screenshots: report.screenshots };
  try { fs.writeFileSync(path.join(outDir, `${day}-hub-cli-real-summary-p24.json`), j({ runs: [summary] }, null, 1)); } catch {}
  console.log('REPORT ' + path.join(out, 'report.json'));
  process.exit(report.passed ? 0 : 1);
}
main().catch(error => { report.error = String(error.stack || error); console.error(error); }).finally(finalize);
