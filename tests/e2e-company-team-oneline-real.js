'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 真机验收：一句话起团队（2026-11-23）。在装有公司 CodeAgent 的电脑上，用真实 CLI 和个人账号：
// 首页点「新建普通会话」→ 默认 CodeAgent → 在输入框打一句「组个队做 X」→ 负责人自己用内置组队技能招人 →
// Hub 自动批准 → 成员出现在侧栏负责人下面、开在 Hub 建好的 worktree 里 → 等成员交付。
// 隔离数据目录、隐藏窗口；只在公司绿区跑，CodeAgent 直接用那台电脑上已登录的原目录（不复制、不改设置文件，收尾只删本次新建的会话记录）。
//   <Hub 程序> 以 ELECTRON_RUN_AS_NODE=1 运行：node tests/e2e-company-team-oneline-real.js --exe <AI Hub Community.exe> --codeagent-config <用户目录>\.cac --on-test-machine [--root-file <把测试根目录写到这个文件>]
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

// 本脚本借 Hub 程序当 Node 跑；拉起的 Hub 本身不能继承这个开关，否则它也按 Node 运行、不出界面。
delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
// --lead-model 会给负责人（CodeAgent）指定模型，用原登录目录时会改写账号 settings.json：停用（12-22 复审），在建任何目录之前退出 2。
if (codeAgentLogin && arg('--lead-model')) { console.error('[已停用] --lead-model：用原登录目录时不给 CodeAgent 指定模型（会改写账号 settings.json）；去掉这个选项，用账号默认模型。'); process.exit(2); }
const exe = arg('--exe') && path.resolve(arg('--exe')); // 启动时 cwd 换成 exe 所在目录，相对路径必须先转绝对。
// 隔离启动器要求数据目录在系统临时目录下的专用子目录里。
// 镜像用户目录要求 Hub 数据目录和用户目录同盘、且不在 AppData 这类关键项里（core/member-card-serve.js），
// 系统临时目录两条都可能不满足（成员会直接走终端），所以放在用户目录下的 .hub-e2e-tmp。
const root = fs.mkdtempSync((d => (fs.mkdirSync(d, { recursive: true }), path.join(d, 'hubteam-oneline-')))(process.env.MCARD_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp')));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const waitMin = Number(arg('--wait-min') || 25);
// --plain：工作目录是普通文件夹（不 git init），验证非 git 目录也能一句话组队、成员能交付。
const plain = argv.includes('--plain');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const hash = p => { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
const READY = String.raw`Anything I can assist you with|bypass permissions on \(`;

const out = path.join(root, 'out'), cac = codeAgentLogin.dir, dataDir = path.join(root, 'data');
const work = path.join(root, 'work'), repo = path.join(root, 'demo-repo');
const report = { startedAt: new Date().toISOString(), root, exe, checks: [], screenshots: [], timeline: [], passed: false };
const t0 = Date.now();
const log = (msg, extra) => { const line = { s: Math.round((Date.now() - t0) / 1000), msg, ...(extra ? { extra } : {}) }; report.timeline.push(line); console.log(j(line)); save(); };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); log((ok ? '通过 ' : '失败 ') + name, detail); return !!ok; };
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

function prepare() {
  for (const d of [out, dataDir, work, repo]) fs.mkdirSync(d, { recursive: true });
  // CodeAgent 直接用已登录的原目录（不复制）；设置文件按字段记短哈希，收尾比对哪些字段变了。
  report.realCacFieldsBefore = cacFields();
  report.gitVersion = execFileSync('git', ['--version'], { windowsHide: true }).toString().trim();
  if (plain) { fs.writeFileSync(path.join(repo, 'README.md'), '# demo（普通文件夹，不是 git 仓库）\n'); report.plain = true; return; }
  // 演示仓库：git 仓库主目录，用来验证招人时自动建 worktree。
  const git = args => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' }).toString().trim();
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['init', '-q']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);
  report.repoBase = git(['rev-parse', 'HEAD']);
}
// 原登录目录 settings.json 按字段记短哈希（不记内容），收尾比对哪些字段变了。
function cacFields() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(cac, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Object.fromEntries(Object.keys(v).map(k => [k, crypto.createHash('sha256').update(j(v[k])).digest('hex').slice(0, 10)]));
  } catch { return null; }
}
// 起隔离 Hub 后 5 秒核一次进程树（2026-11-28 公司真机事故后补）：命令行出现生产数据目录、或主进程没带隔离的 --user-data-dir，
// 只结束这一个核实过的主进程 PID 并报错退出。进程树只收比父进程晚启动的子进程。
async function guardIsolatedHub(pid) {
  await sleep(5000);
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress -Depth 2";
  const table = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8'))
    .map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, cmd: p.CommandLine || '', created: Number((/\d+/.exec(String(p.CreationDate || '')) || [0])[0]) }));
  const created = new Map(table.map(p => [p.pid, p.created])); const tree = new Set([pid]); let grew = true;
  while (grew) { grew = false; for (const p of table) if (!tree.has(p.pid) && tree.has(p.ppid) && !(p.created && created.get(p.ppid) && p.created < created.get(p.ppid))) { tree.add(p.pid); grew = true; } }
  const self = table.find(p => p.pid === pid);
  const bad = table.filter(p => tree.has(p.pid) && /AppData\\Roaming\\ai-hub-community|\\\.ai-hub-community(\\|"|\s|$)/i.test(p.cmd)).map(p => ({ pid: p.pid, name: p.name }));
  const isolatedUserData = !!self && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  report.guard = { ok: !!self && !bad.length && isolatedUserData, bad, isolatedUserData };
  if (report.guard.ok) { log('隔离守卫通过', { pid }); return; }
  if (self && /AI Hub Community\.exe$/i.test(self.name)) { try { process.kill(pid); } catch {} }
  hub = null;
  throw Error('隔离守卫：' + (!self ? '隔离 Hub 5 秒内已退出' : bad.length ? '命令行出现生产数据目录 ' + j(bad) : '主进程没带隔离的 --user-data-dir') + '，已结束 PID ' + pid);
}

async function main() {
  prepare();
  log('准备完成', { gitVersion: report.gitVersion, plain });
  // WeLink 假桩：隔离 Hub 读到「未登录」，不碰本机 WeLink 登录。
  const welinkStub = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(welinkStub, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  // 回退开关验收：启动前在隔离数据目录写好 runtime.memberRunMode=pty（真实用户改设置也是这一项）。
  // 成员运行方式开关（默认开 = 卡片）：--card 显式写 card，--expect-pty 写 pty（验证开关关时与改动前一致）；都不带 = 出厂默认。
  if (argv.includes('--expect-pty') || argv.includes('--card')) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, 'config.json'), j({ runtime: { memberRunMode: argv.includes('--card') ? 'card' : 'pty' } })); }
  // 内存提交量（已提交 / 提交上限）：≥85% 时这次结果不算数（负责人 12-06 定），开头就标出来。
  const commitPct = (() => { try {
    const out = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      '$o = Get-CimInstance Win32_OperatingSystem; [math]::Round(100 * ($o.TotalVirtualMemorySize - $o.FreeVirtualMemory) / $o.TotalVirtualMemorySize)'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    return Number(String(out).trim()); } catch { return null; } })();
  report.commitPct = commitPct;
  log('开跑时内存', { freeGb: Math.round(os.freemem() / 1e8) / 10, totalGb: Math.round(os.totalmem() / 1e8) / 10, commitPct, valid: commitPct != null && commitPct < 85 });
  hub = await launchIsolatedHub({ dataDir, port: Number(arg('--port')) || await freePort(), windowMode: 'background', label: 'team oneline', executablePath: exe,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
      ...codeAgentLogin.hubEnv(dataDir), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work,
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]), DEEPSEEK_API_KEY: '', CLAUDE_HUB_WELINK_CLI: welinkStub } });
  report.pid = hub.pid;
  await guardIsolatedHub(hub.pid);
  // 安装版冷启动在办公电脑上较慢：主界面页最多等 2 分钟，等不到就把现有页面地址写进报告。
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, target => /index\.html/.test(target.url), { waitMainMs: 15000 }); }
    catch (error) {
      if (i >= 8) { report.targets = await fetch(hub.cdpHttpBase + '/json/list').then(r => r.json()).catch(e => String(e)); throw error; }
      await sleep(3000);
    }
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof sessions !== "undefined" && typeof selectSession === "function"', '界面加载', 90000);
  report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
  report.skillVersion = await c.eval(`require('../core/codeagent-bundled-skills').TEAM_SKILL_VERSION`).catch(() => null);
  check('隔离 Hub 起来了，内置组队技能 ' + require('../core/codeagent-bundled-skills').TEAM_SKILL_VERSION, report.skillVersion === require('../core/codeagent-bundled-skills').TEAM_SKILL_VERSION, { hub: report.hubVersion, skill: report.skillVersion });
  check('组队技能已装进个人账号目录', fs.existsSync(path.join(cac, 'skills', 'company-team', 'SKILL.md')));
  await sleep(1500);
  await shot('01-home');

  // ① 首页「新建普通会话」→ 默认 CodeAgent → 创建（真实点击）
  const before = new Set(await c.eval('[...sessions.keys()]'));
  await click('#home-create-session');
  await until(`document.querySelector('#new-session-submit')?.getBoundingClientRect().width > 0`, '新建会话表单', 30000);
  const kind = await c.eval(`document.querySelector('.new-session-option.selected')?.dataset.kind`);
  check('新建会话默认选中 CodeAgent', kind === 'codeagent', kind);
  // 负责人启动配置（排除负责人自身的干扰，专测成员链路）：--lead-bypass 选完全权限，--lead-model 选模型（按值或文字不分大小写匹配）。
  if (argv.includes('--lead-bypass') || arg('--lead-model')) {
    await sleep(1500);
    const picked = await c.eval(`(() => {
      const set = (id, want) => { const s = document.getElementById(id); if (!s || !want) return null;
        const o = [...s.options].find(x => x.value.toLowerCase() === want.toLowerCase() || x.text.toLowerCase().includes(want.toLowerCase()));
        if (!o) return { id, missing: want, options: [...s.options].map(x => x.value).slice(0, 30) };
        s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return { id, value: o.value }; };
      return [set('new-session-permission', ${j(argv.includes('--lead-bypass') ? 'bypassPermissions' : '')}), set('new-session-model', ${j(arg('--lead-model') || '')})].filter(Boolean);
    })()`);
    log('负责人启动配置', picked);
    await sleep(800);
    // 选「完全放行」会弹风险确认：和真实用户一样点确认。
    const confirmed = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => /改成完全放行/.test(x.innerText) && x.getBoundingClientRect().width > 0);
      if (!b) return false; b.click(); return true; })()`).catch(() => false);
    log('完全放行确认', confirmed);
    await sleep(800);
    report.leadPermission = await c.eval(`document.getElementById('new-session-permission')?.value || ''`).catch(() => '');
    log('负责人权限档', report.leadPermission);
  }
  await click('#new-session-submit');
  let lead = null;
  // 首次「检查账号并启动」在办公电脑上可能要一两分钟：最多等 4 分钟，每 30 秒记一次按钮文字。
  const endCreate = Date.now() + 240000; let lastNote = 0;
  while (!lead && Date.now() < endCreate) {
    lead = (await c.eval('[...sessions.keys()]')).find(id => !before.has(id));
    if (!lead && Date.now() - lastNote > 30000) { lastNote = Date.now(); log('等建会话', await c.eval(`(() => { const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const buttons = [...document.querySelectorAll('button')].filter(vis).map(b => b.innerText.trim()).filter(Boolean);
      return { submit: document.querySelector('#new-session-submit')?.innerText || '(表单已关)', buttons: buttons.slice(-25) }; })()`).catch(e => String(e))); }
    // 账号默认模型在公司侧不可用时 Hub 会弹「换成它并创建」：用原登录目录时不代点（点了会改写账号 settings.json），记下弹窗原文并判失败（12-22 复审）。
    if (!lead && !report.modelSwitch) {
      const confirm = await c.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '换成它并创建' && x.getBoundingClientRect().width > 0);
        if (!b) return null; const box = b.closest('[role=dialog], .modal, .dialog, .confirm, section, div'); b.setAttribute('data-e2e-switch', '1');
        return (box?.parentElement?.innerText || box?.innerText || '').replace(/\s+/g, ' ').slice(0, 600); })()`).catch(() => null);
      if (confirm) { report.modelSwitch = confirm; log('模型确认弹窗', confirm); await shot('01b-model-confirm');
        check('负责人新建：默认模型可用（没弹「换成它并创建」）', false, String(confirm).slice(0, 300));
        throw Error('新建负责人时弹了「换成它并创建」：默认模型不可用，用原登录目录时不代点换模型'); }
    }
    if (!lead) await sleep(1000);
  }
  if (!lead) report.afterSubmit = await c.eval(`(() => { const vis = e => e && e.getBoundingClientRect().width > 0;
    const modal = [...document.querySelectorAll('.modal, [role=dialog], #new-session-modal')].filter(vis).map(e => e.innerText.replace(/\s+/g, ' ').slice(0, 1200));
    const alerts = [...document.querySelectorAll('[role=alert], .toast, .error, .new-session-error')].filter(vis).map(e => e.innerText.trim()).filter(Boolean).slice(0, 10);
    const btn = document.querySelector('#new-session-submit'); return { modal, alerts, submit: btn && { disabled: btn.disabled, text: btn.innerText, visible: vis(btn) }, sessions: [...sessions.keys()].length };
  })()`).catch(e => String(e));
  if (!check('负责人会话建出', !!lead, report.afterSubmit)) throw Error('负责人会话没建出');
  report.leadSid = lead;
  // 等 CodeAgent 就绪。终端负责人看终端画面里的就绪文字；卡片负责人（主线默认卡片方式）没有终端画面，
  // 它的 serve 会话收到第一条消息才启动（连接状态 unstarted），所以看：会话是卡片方式、卡片输入框已出现、连接没断也没出错。
  const leadState = async () => c.eval(`(() => { const s = sessions.get(${j(lead)}) || {}; const r = s.nativeRuntime || {};
    return { runMode: s.codeagentRunMode || 'pty', conn: String(r.connection || ''), state: String(r.state || ''),
      box: !!document.querySelector('.floating-input-bar[data-session-id=' + JSON.stringify(${j(lead)}) + '] .floating-input-box') }; })()`).catch(() => ({}));
  const leadReady = async () => {
    const st = await leadState();
    if (st.runMode === 'serve') return { ok: !!st.box && !/disconnected|failed|error|closed/i.test(st.conn), via: 'card', ...st };
    return { ok: new RegExp(READY).test(await screenText(lead)), via: 'terminal', runMode: st.runMode };
  };
  const endReady = Date.now() + 240000;
  let ready = await leadReady();
  while (Date.now() < endReady && !ready.ok) { await sleep(1500); ready = await leadReady(); }
  report.leadReady = ready;
  check('CodeAgent 启动就绪（' + (ready.via === 'card' ? '卡片负责人' : '终端负责人') + '）', ready.ok, ready);
  await c.eval(`selectSession(${j(lead)})`); await sleep(800);
  await c.eval(`typeof applyViewMode === 'function' && applyViewMode('card')`).catch(() => {});
  await sleep(800);

  // ② 输入框里打一句话，回车发送（真实键盘）
  const sentence = plain
    ? `组个两人小队帮我做：在 ${repo} 这个文件夹里，一人写 hello.py（运行后打印「你好，AI Hub」），另一人写 USAGE.md 说明怎么运行它；做完你验收后用一句话告诉我结果。`
    : `组个两人小队帮我做：在 ${repo} 这个 git 仓库里，一人写 hello.py（运行后打印「你好，AI Hub」），另一人写 USAGE.md 说明怎么运行它；成员各自在 Hub 建好的 worktree 里提交，做完你验收后用一句话告诉我结果。`;
  report.sentence = sentence;
  const box = `.floating-input-bar[data-session-id="${lead}"] .floating-input-box`;
  await until(`!!document.querySelector(${j(box)})`, '输入框', 30000);
  await click(box);
  await c.send('Input.insertText', { text: sentence });
  await sleep(500);
  await shot('02-typed-one-sentence');
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  log('已发送一句话');

  // ③ 等负责人招人、成员出现在侧栏
  // 卡片成员相关日志一路收集（Hub 日志只留最近 500 行，等到交付时早被冲掉了）。
  const cardLog = new Set();
  const cardLogTimer = setInterval(() => { try { for (const l of hub.log()) if (/member-card|改回终端|自检|deny-drift/i.test(l)) cardLog.add(l.slice(0, 220)); } catch {} }, 2000);
  cardLogTimer.unref?.();
  const teamOf = async () => ((await ipc('team:list')).result || []).find(t => t.leadSid === lead) || null;
  let team = null, sawMembers = false;
  const endTeam = Date.now() + (Number(arg('--team-wait-min')) || 15) * 60000;
  // 每分钟记一次：负责人卡片上有没有「等待授权 / 在等你回答」这类待办提示、侧栏「等你」计数（核对等授权用户看不看得见）。
  let lastWaitNote = 0;
  report.leadWaitSeen = [];
  while (Date.now() < endTeam) {
    team = await teamOf();
    if (team?.members?.filter(m => m.sid).length >= 2) { sawMembers = true; break; }
    if (Date.now() - lastWaitNote > 60000) {
      lastWaitNote = Date.now();
      const seen = await c.eval(`(() => { const t = document.body.innerText || '';
        const lines = t.split('\\n').filter(l => /等待授权|在等你|授权|Allow|Do you want/i.test(l)).slice(0, 6).map(l => l.slice(0, 160));
        const waitCount = [...document.querySelectorAll('*')].map(e => e.innerText || '').find(x => /^\\d+\\n等你$/.test(x.trim())) || '';
        const term = [...document.querySelectorAll('.xterm-rows')].map(e => e.innerText).join('\\n').split('\\n').filter(l => /Allow|Do you want|授权|permission/i.test(l)).slice(0, 4).map(l => l.slice(0, 160));
        return { lines, waitCount: waitCount.trim().replace(/\\n/, ' '), term }; })()`).catch(e => ({ error: String(e).slice(0, 100) }));
      // 终端里（同一会话的真实 CLI 画面）有没有授权提示：取缓冲区末尾 3000 字里提到授权的行。
      seen.pty = (await screenText(lead)).slice(-3000).split(/\r?\n/).filter(l => /Allow|Do you want|授权|permission|Yes, and/i.test(l)).slice(-4).map(l => l.trim().slice(0, 160));
      report.leadWaitSeen.push({ s: Math.round((Date.now() - t0) / 1000), ...seen });
      log('负责人待办提示', seen);
    }
    await sleep(5000);
  }
  report.plans = team?.plans;
  if (!check('负责人一句话招到 ≥2 名成员（自动批准）', sawMembers, team && { plans: team.plans.map(p => ({ status: p.status, size: p.members.length })), members: team.members.map(m => ({ id: m.memberId, status: m.status, title: m.title })) })) {
    await shot('03-no-team');
    // 排查用：负责人终端最后一屏（只取末尾 1500 字）。
    try { log('负责人终端末尾', String(await c.eval(`[...document.querySelectorAll('.xterm-rows')].map(e => e.innerText).join('\\n---\\n') || document.body.innerText`) || '').replace(/\s+\n/g, '\n').slice(-1500)); } catch (error) { log('读负责人终端失败', String(error?.message || error)); }
    throw Error('没招到人');
  }
  check('计划按规则自动批准', team.plans.some(p => p.status === 'approved'));
  const rowSel = `[data-sidebar-render-key="team:${lead}"] .session-item.child`;
  await until(`document.querySelectorAll(${j(rowSel)}).length >= 2`, '侧栏成员行', 60000);
  check('侧栏负责人下面出现成员行', true, await c.eval(`[...document.querySelectorAll(${j(rowSel)})].map(e => e.innerText.replace(/\\s+/g,' ').slice(0,60))`));
  await sleep(4000);
  await shot('03-sidebar-team');

  // worktree：Hub 替成员建好（读负责人视角的 status，经 hub-team 同一服务）
  const members = team.members.filter(m => m.sid);
  const sess = await c.eval(`${j(members.map(m => m.sid))}.map(id => ({ id, cwd: sessions.get(id)?.cwd || '', runMode: sessions.get(id)?.codeagentRunMode || 'pty', card: sessions.get(id)?.codeagentMemberCard === true }))`);
  report.memberCwds = sess;
  // 成员运行方式：--expect-pty 时成员都应是终端；否则（出厂默认或 --card）都应是卡片。
  if (argv.includes('--expect-pty')) check('回退开关：成员全部走终端', sess.every(s => s.runMode !== 'serve'), sess.map(s => s.runMode));
  else check('成员卡片方式（每成员一个 serve）', sess.length >= 1 && sess.every(s => s.runMode === 'serve' && s.card), sess.map(s => s.runMode));
  if (plain) {
    // 普通文件夹没法建 worktree：成员要能开出来，工作目录存在（记下实际落在哪里，供判断是否合理）。
    check('非 git 目录：成员会话开出来、工作目录存在', sess.length >= 2 && sess.every(s => s.cwd && fs.existsSync(s.cwd)), sess);
  } else {
    const wtOk = sess.filter(s => s.cwd && fs.realpathSync.native(path.dirname(s.cwd)).toLowerCase() === fs.realpathSync.native(path.dirname(repo)).toLowerCase() && /-m\d+-/.test(path.basename(s.cwd)) && fs.existsSync(path.join(s.cwd, '.git')));
    check('成员开在 Hub 自动建的 worktree 里（仓库同级、独立分支）', wtOk.length >= 1, sess);
  }

  // ④ 点开一个成员看它在干活
  await click(rowSel);
  await sleep(6000);
  await shot('04-member-open');

  // ⑤ 等交付：成员交付或负责人汇总
  const endDone = Date.now() + waitMin * 60000;
  // 交卷后成员按「已交付」离队（250 起名册里是 dismissReason=delivered，delivered 字段不一定带），两种写法都认。
  const isDelivered = m => !!m.delivered || m.dismissReason === 'delivered';
  let delivered = 0;
  while (Date.now() < endDone) {
    team = await teamOf();
    delivered = (team?.members || []).filter(isDelivered).length;
    if (delivered >= 2) break;
    await sleep(15000);
  }
  report.delivered = delivered;
  check('成员交付（--deliver）', delivered >= 1, { delivered, members: (team?.members || []).map(m => ({ id: m.memberId, status: m.status, state: m.state, delivered: isDelivered(m), dismissReason: m.dismissReason || null })) });
  // 交付时成员还是不是卡片（自检没过、守卫拦下都会改回终端），以及 Hub 日志里的自检与改回终端记录。
  if (!argv.includes('--expect-pty')) {
    const nowModes = await c.eval(`${j((team?.members || []).filter(m => m.sid).map(m => m.sid))}.map(id => ({ id: id.slice(0, 8), runMode: sessions.get(id)?.codeagentRunMode || 'pty' }))`).catch(() => []);
    let lines = [];
    lines = [...cardLog].slice(-15);
    log('交付时成员运行方式', { modes: nowModes, log: lines });
  }
  // 交卷休眠：负责人处理完交付后，Hub 让交付的成员离队休眠（会话不再运行）。最多等 8 分钟。
  // 正被看着的会话不休眠（excludeFocused）：和真实用户一样回到负责人会话看汇总。
  {
    await c.eval(`selectSession(${j(lead)})`).catch(() => {});
    const deliveredSids = (team?.members || []).filter(m => isDelivered(m) && m.sid).map(m => m.sid);
    const endSleep = Date.now() + 8 * 60000;
    let states = [];
    while (deliveredSids.length && Date.now() < endSleep) {
      states = await c.eval(`${j(deliveredSids)}.map(id => { const s = sessions.get(id); return { id, status: s ? String(s.status || '') : 'gone' }; })`).catch(() => []);
      if (states.length && states.every(x => /dormant|gone|closed|sleep/.test(x.status))) break;
      await sleep(10000);
    }
    report.deliverSleep = states;
    const why = ((await teamOf())?.members || []).map(m => ({ id: m.memberId, status: m.status, dismissReason: m.dismissReason || null, suspendPending: !!m.suspendPending, suspendedAt: m.suspendedAt || null, suspendError: m.suspendError || null }));
    // 排查用：没休眠的会话在界面上的运行状态，以及 Hub 日志里与休眠相关的行。
    if (!states.every(x => /dormant|gone|closed|sleep/.test(x.status))) {
      why.push({ sessions: await c.eval(`${j(deliveredSids)}.map(id => { const s = sessions.get(id) || {}; const r = s.nativeRuntime || {};
        return { id: id.slice(0, 8), status: s.status, backend: s.runtimeBackend, runMode: s.codeagentRunMode, conn: r.connection, state: r.state,
          bg: (r.backgroundTasks || []).length, act: (r.backgroundActivities || []).length, turn: s.agentTurnActive }; })`).catch(e => String(e).slice(0, 100)) });
      // 团队落盘里的休眠字段（界面列表不带）：suspendPending / suspendError / suspendedAt。
      try {
        const find = (dir, depth) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name);
          if (e.isFile() && e.name === lead + '.json' && path.basename(dir) === 'teams') return p;
          if (e.isDirectory() && depth > 0 && !/node_modules|electron-userdata/.test(e.name)) { const r = find(p, depth - 1); if (r) return r; } } return null; };
        const file = find(dataDir, 3);
        const saved = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
        why.push({ saved: (saved?.members || []).map(m => ({ id: m.memberId, dismissedAt: m.dismissedAt || 0, suspendPending: !!m.suspendPending, suspendError: m.suspendError || null, suspendDetail: m.suspendDetail || '', suspendedAt: m.suspendedAt || 0, deliverSentAt: m.deliverSentAt || 0 })),
          hubNotes: (saved?.messages || []).filter(x => x.from === 'hub').slice(-4).map(x => String(x.text || '').slice(0, 80)) });
      } catch (error) { why.push({ savedError: String(error).slice(0, 100) }); }
      try { why.push({ log: hub.log().filter(l => /suspend|休眠|dormant|member-card|\[team\]/i.test(l)).slice(-25).map(l => l.slice(0, 220)) }); } catch {}
    }
    check('交卷后成员休眠', states.length >= 1 && states.every(x => /dormant|gone|closed|sleep/.test(x.status)), { states, members: why });
  }
  // 产物：各 worktree 里的提交
  if (plain) {
    // 产物：目标文件夹或成员工作目录里出现 hello.py / USAGE.md。
    const dirs = [...new Set([repo, ...sess.map(s => s.cwd).filter(Boolean)])];
    report.products = dirs.map(d => { try { return { dir: d, files: fs.readdirSync(d).filter(n => !n.startsWith('.')) }; } catch (e) { return { dir: d, error: e.message }; } });
    const has = name => report.products.some(p => (p.files || []).includes(name));
    check('非 git 目录：交付了 hello.py 和 USAGE.md', has('hello.py') && has('USAGE.md'), report.products);
  } else {
    report.commits = sess.map(s => { try { return { cwd: s.cwd, log: execFileSync('git', ['log', '--oneline', '-3'], { cwd: s.cwd, windowsHide: true }).toString().trim(), files: fs.readdirSync(s.cwd).filter(n => !n.startsWith('.')) }; } catch (e) { return { cwd: s.cwd, error: e.message }; } });
    check('worktree 里有成员的提交', report.commits.some(x => x.log && x.log.split('\n').length >= 2), report.commits);
  }
  await c.eval(`selectSession(${j(lead)})`); await sleep(20000);
  await shot('05-lead-after-delivery');
  report.leadText = (await c.eval(`(document.querySelector('#msg-overlay')?.innerText || '').slice(-1500)`).catch(() => ''));
  report.passed = report.checks.every(x => x.ok);
}

main().catch(error => { report.error = String(error.stack || error); console.error(error); })
  .finally(async () => {
    try { if (c && !report.screenshots.some(f => /final/.test(f))) await shot('99-final'); } catch {}
    try { if (hub) fs.writeFileSync(path.join(out, 'hub-main.log'), hub.log().join(String.fromCharCode(10))); } catch {}
    // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false）。
    let quitOk = true;
    try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } }
    catch (e) { quitOk = false; report.passed = false; check('隔离 Hub 正常退出', false, String(e && e.message || e).slice(0, 200)); }
    report.realCacFieldsAfter = cacFields();
    report.realCacChangedKeys = Object.keys({ ...(report.realCacFieldsBefore || {}), ...(report.realCacFieldsAfter || {}) })
      .filter(k => (report.realCacFieldsBefore || {})[k] !== (report.realCacFieldsAfter || {})[k]);
    // Hub 退出后：只删本次会话在原登录目录里的记录，核对设置文件没被改
    try {
      const done = codeAgentLogin.finish({ dataDir, quitOk });
      report.codeAgentRecordsRemoved = done.removed.length; report.codeAgentSettingsUnchanged = done.settingsUnchanged;
      if (!done.settingsUnchanged) { report.passed = false; check('原登录目录未被改动（收尾核对）', false, done.fatal); }
    } catch (e) { report.passed = false; report.codeAgentFinishError = String(e && e.message || e).slice(0, 200); }
    report.finishedAt = new Date().toISOString(); save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exit(report.passed ? 0 : 1);
  });
