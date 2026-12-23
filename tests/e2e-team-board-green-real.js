'use strict';
// 团队事项黑板真机验收（2026-12-22，绿区，经 tests/e2e-isolated-hub.js 当驱动用）：
//   已安装的 Hub 程序 + 本分支代码 + 绿区电脑上原本就登录着的公司 CodeAgent 账号（--codeagent-config=<原配置目录>，12-22 用户定）。
//   驱动不复制、不查找、不新登录：没给或目录里没有登录信息就报错退出。给的目录必须就是本机用户目录下的 .cac，Hub 按缺省规则解析到它；
//   不传 AI_HUB_CODEAGENT_CONFIG_DIR——隔离实例没有这个变量时不往该目录部署钩子脚本、不同步组队技能、不启动默认模型看护（main.js）。
//   不指定模型（--model 会改写账号 settings.json），用账号默认。原目录只做前后核对、不写回（设置文件比内容哈希、整个目录比清单）；
//   收尾只清本次的：本次会话编号的记录、名字带本次测试根目录名的项目目录、按这些编号落的运行文件（helpers/codeagent-real-login cleanupRun）。
// 真实业务路径：负责人会话 + 3 个 CodeAgent 会话经启动中心同款入口（team:attach-member）加为成员并布置任务 →
//   成员自己写文件、用组队说明里的 hub-team 命令交卷 → 负责人进展条出现交付 →
//   负责人按用户指示写进展卡（含「等你拍板」）→ 进展条出现待你处理 → 点「按推荐」发给负责人 → 负责人原生记录收到那条合成消息。
//   另核：没组队的会话进展条前后都不出现团队区。每步 1440×900 截图。
//   node tests/e2e-team-board-green-real.js --exe <AI Hub Community.exe> --entry <app dir> --port 19700 --root-file <f> --codeagent-config=<dir> [--shots-dir=<dir>]
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const login = require('./helpers/codeagent-real-login');
// 共用入口：三道检查（--codeagent-config 是用户目录下已登录的 .cac、--on-test-machine）不过就退出 2；hubEnv(dataDir) 为这个数据目录登记放行原登录目录并清空目录变量与按量 Key
const entry = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);

delete process.env.ELECTRON_RUN_AS_NODE;
for (const key of Object.keys(process.env)) {
  if (/^CODEAGENT_HUB_/.test(key) || ['CODEAGENT3_LAUNCHER_PID', 'CODEAGENT3_X_AUTH_TOKEN'].includes(key)) delete process.env[key];
}
const argv = process.argv.slice(2);
// 也认 --name=value：远端多层转发时值里不带空格就不用加引号
const arg = (name, dflt = null) => { const i = argv.indexOf(name); if (i >= 0) return argv[i + 1]; const eq = argv.find(a => a.startsWith(name + '=')); return eq ? eq.slice(name.length + 1) : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-teamboard-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const cac = arg('--codeagent-config') ? path.resolve(arg('--codeagent-config')) : '';
// 截图目录：--shots-dir；绿区执行器下没给时放在本次运行目录（GREEN_NODE_REPORT 所在目录）的 shots 里
const shotsDir = path.resolve(arg('--shots-dir') || (process.env.GREEN_NODE_REPORT ? path.join(path.dirname(process.env.GREEN_NODE_REPORT), 'shots') : out));
for (const d of [out, dataDir, work, shotsDir, path.join(root, 'empty-scan')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(work, '.aiwork-root'), '');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'team-board-green', startedAt: new Date().toISOString(), checks: [], screenshots: [], timeline: [], pids: [], passed: false };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { report.timeline.push({ s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };
let hub = null, c = null;
const invoke = (ch, x) => c.eval(`require('electron').ipcRenderer.invoke(${j(ch)},${j(x)})`);

// 登录环境由调用方准备，驱动只核对在不在，不复制、不找别处的凭据
let settingsSnap = null, manifestBefore = null;
const ownCcIds = new Set();
function prepare() {
  login.requireLogin(cac);
  if (path.resolve(cac).toLowerCase() !== path.resolve(os.homedir(), '.cac').toLowerCase()) throw Error('--codeagent-config 必须是本机用户目录下的 .cac（Hub 不传目录变量时按缺省解析到这里）');
  settingsSnap = login.snapshotSettings(cac);
  manifestBefore = login.manifest(cac);
}
function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8') || '[]');
  return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' }));
}
// 隔离守卫：主进程必须带隔离的 --user-data-dir，进程树里不出现生产数据目录
async function guard(pid) {
  await sleep(5000);
  const table = processTable(), self = table.find(p => p.pid === pid);
  const tree = new Set([pid]); for (let grew = true; grew;) { grew = false; for (const p of table) if (!tree.has(p.pid) && tree.has(p.ppid)) { tree.add(p.pid); grew = true; } }
  const prod = path.join(os.homedir(), '.ai-hub-community').toLowerCase();
  const bad = table.filter(p => tree.has(p.pid) && p.cmd.toLowerCase().includes(prod + path.sep) && !p.cmd.toLowerCase().includes(root.toLowerCase()));
  const ok = !!self && !bad.length && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  check('隔离守卫：独立数据目录，进程树不碰生产数据', ok, { self: !!self, bad: bad.length });
  if (!ok) throw Error('隔离守卫未通过');
}
// 负责人原生记录里有没有一条用户消息含这段文字（CodeAgent 记录在配置目录 projects 下）
function nativeUserHas(needle) {
  const dir = path.join(cac, 'projects'), files = [];
  const walk = d => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) files.push(p); } };
  walk(dir);
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.includes(needle)) continue;
      try { const r = JSON.parse(line); if (r.type === 'user' && JSON.stringify(r.message?.content || '').includes(needle)) return true; } catch {}
    }
  }
  return false;
}

(async () => {
  try {
    prepare();
    // 关企业助理：不开助理页、不起助理定时器，WeLink 用替身（绿区可能登着真人的 WeLink，不读、不复制）
    fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: false, forum: false }));
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'background', label: 'team-board-green', executablePath: exe || undefined,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: exe ? path.dirname(exe) : undefined, extraEnv: { ...(entry ? entry.hubEnv(dataDir) : {}),
        AI_HUB_CODEAGENT_CONFIG_DIR: '', AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'empty-scan'),
        CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0',
        CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js') } });
    report.pids.push(hub.pid);
    await guard(hub.pid);
    for (let i = 0; !c; i++) {
      try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
    }
    report.rendererErrors = [];
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, ms = 30000) => { let last; for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(500); } throw Error('等待超时：' + label + (last ? '：' + last : '')); };
    const untilFn = async (fn, label, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn().catch(() => null); if (v) return v; await sleep(3000); } return null; };
    const click = async selector => {
      const xy = await until(`(()=>{const e=document.querySelector(${j(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, '可点 ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    const shot = async name => {
      await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`).catch(() => {});
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 890 });
      await sleep(600);
      const file = path.join(shotsDir, `20261222-team-board-green-${name}-1440.png`);
      fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      report.screenshots.push(file); save();
    };
    const strip = () => c.eval(`(()=>{const s=document.getElementById('session-progress-strip');if(!s)return null;const r=s.getBoundingClientRect();const send=s.querySelector('.tb-foot .pg-btn');const sr=send&&send.getBoundingClientRect();
      return {hidden:s.hidden||getComputedStyle(s).display==='none',h:Math.round(r.height),text:s.innerText.replace(/\\s+/g,' ').slice(0,400),team:!!s.querySelector('[class*="tb-"]')||s.classList.contains('tb-team-strip'),
        send:sr?{visible:sr.bottom<=r.bottom+1&&sr.top>=r.top-1,disabled:send.disabled,text:send.textContent.trim()}:null}})()`);
    const select = async sid => { await c.eval(`selectSession(${j(sid)})`); await sleep(2000); };
    const teamOf = async lead => { const r = await invoke('team:list'); return (r?.result || r || []).find?.(t => t.leadSid === lead) || null; };
    await until('typeof selectSession === "function" && !!document.getElementById("session-progress-strip")', '界面就绪', 60000);
    await sleep(1500);
    await invoke('harness:locate-all', { fresh: true }).catch(() => null);
    try { report.hubVersion = JSON.parse(fs.readFileSync(path.join(arg('--entry') || path.resolve(__dirname, '..'), 'package.json'), 'utf8')).version; } catch {}

    // 1) 建会话：1 个不组队的、负责人、3 个成员，全是真实 CodeAgent。
    const mk = title => invoke('create-session', { kind: 'codeagent', opts: { cwd: work, title, codeagentAccount: 'personal' } });
    const solo = (await mk('周报整理'))?.id, lead = (await mk('季度评审材料（负责人）'))?.id;
    const chapters = [['第1章', '市场回顾'], ['第2章', '交付进展'], ['第3章', '预算执行']];
    const mids = [];
    for (const [ch, topic] of chapters) mids.push((await mk(`${ch} ${topic}`))?.id);
    check('建出 5 个真实 CodeAgent 会话', solo && lead && mids.every(Boolean), { solo: !!solo, lead: !!lead, members: mids.filter(Boolean).length });
    log('会话已建');

    // 2) 没组队时：单会话的进展条没有团队区。
    await select(solo);
    const soloBefore = await strip();
    check('组队前：不组队会话的进展条没有团队区', soloBefore && !soloBefore.team, soloBefore);
    await shot('01-solo-before');

    // 3) 组队：启动中心同款入口把 3 个会话加为负责人的成员并布置任务。
    const attach = [];
    for (const [i, [ch, topic]] of chapters.entries()) {
      const file = path.join(work, `${ch}-要点.md`);
      const task = `为「季度评审材料」写${ch}（${topic}）的要点：新建文件 ${file}，写 3 行要点，每行不超过 20 个字，不要读别的文件。` +
        `写完立即用组队说明里给的 hub-team 命令向负责人交付：send --to lead --deliver --message "${ch}要点已完成，见 ${file}"。看到返回 ok 就结束，不做别的事。`;
      attach.push(await invoke('team:attach-member', { leadSid: lead, sessionId: mids[i], task, title: `${ch} ${topic}` }));
    }
    check('3 个会话都加为负责人的成员', attach.every(r => r && r.ok !== false && (r.result?.ok || r.ok)), attach.map(r => r && (r.error || r.result?.memberId || r.memberId)));
    log('已组队');

    // 4) 等成员自己交卷（最多 15 分钟），负责人进展条出现交付。
    const delivered = async () => { const t = await teamOf(lead); return t ? (t.messages || []).filter(m => m.to === 'lead' && m.deliver && /^m\d+$/.test(m.from)) : []; };
    await untilFn(async () => (await delivered()).length >= 3, '3 份交卷', 15 * 60000);
    const dl = await delivered();
    report.deliveries = dl.map(m => ({ from: m.from, state: m.state, brief: String(m.brief || '').slice(0, 60), path: !!m.path }));
    check('3 名成员都自己用 hub-team 交卷', dl.length >= 3, report.deliveries);
    check('交付的文件真的写出来了', chapters.every(([ch]) => fs.existsSync(path.join(work, `${ch}-要点.md`))));
    await select(lead);
    const leadDelivered = await until(`(()=>{const s=document.getElementById('session-progress-strip');return s&&!s.hidden&&/交付/.test(s.innerText)?s.innerText.replace(/\\s+/g,' ').slice(0,300):null})()`, '负责人进展条出现交付', 60000).catch(() => null);
    check('负责人进展条出现交付', !!leadDelivered, leadDelivered);
    await shot('02-lead-delivered');
    log('交付已显示');

    // 5) 负责人按用户指示写进展卡（含一件等你拍板），进展条出现待你处理。
    const card = path.join(work, '季度评审-进展卡.md');
    const cardText = ['## 给用户看', '- 状态：顺利', '- 一句话：三章要点已交齐，正在汇总成稿', '- 进度：已完成 3 项，还剩 1 项', '- 新发现：无', '- 等你拍板：第 3 页图表配色，推荐：沿用部门模板蓝', ''].join('\n');
    const ask = `请用 Write 工具（不要用命令行）把下面这段内容原样写入文件 ${card}，写完只回复「已写好」，不做别的事：\n\n${cardText}`;
    report.cardAsk = await invoke('session:send-prompt', { sessionId: lead, text: ask, clientSubmissionId: crypto.randomUUID(), waitForCliReady: true });
    const pendingShown = await untilFn(async () => { await select(lead); return c.eval(`(()=>{const s=document.getElementById('session-progress-strip');return !!s&&/待你处理|拍板|配色/.test(s.innerText)})()`); }, '待你处理', 6 * 60000);
    report.cardFile = fs.existsSync(card);
    if (!pendingShown) {
      // 诊断：卡没被认出时，看负责人会话的原生记录绑没绑上、记录里有没有那次写卡
      report.cardsSnapshot = await invoke('progress-cards:get').then(r => (r.cards || []).map(x => ({ sid: x.sessionId === lead ? 'lead' : 'other', group: x.group, decision: !!x.plain?.decision }))).catch(e => e.message);
      const info = await invoke('get-sessions').then(l => (l || []).find(s => s.id === lead) || null).catch(() => null);
      const tp = info && info.transcriptPath, base = path.basename(card);
      const scan = [];
      const walk = d => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) { const t = fs.readFileSync(p, 'utf8'); if (t.includes(base)) { const i = t.indexOf(base); scan.push({ file: path.relative(cac, p), isBound: !!tp && path.resolve(tp) === path.resolve(p), around: t.slice(Math.max(0, i - 200), i + 20)}); } } } };
      walk(path.join(cac, 'projects'));
      report.cardDiag = { kind: info?.kind, status: info?.status, runMode: info?.codeagentRunMode || info?.cardRunMode || null, ccSessionId: !!info?.ccSessionId,
        transcriptPath: tp ? path.relative(root, tp).slice(0, 160) || tp.slice(-120) : null, transcriptExists: !!tp && fs.existsSync(tp), cwd: info?.cwd ? path.relative(root, info.cwd) : null, jsonlWithCard: scan.slice(0, 3) };
    }
    check('负责人写卡后进展条出现待你处理', !!pendingShown, { cardFile: report.cardFile, cards: report.cardsSnapshot, diag: report.cardDiag });
    if (pendingShown) {
      const open = await c.eval(`!!document.querySelector('#session-progress-strip .tb-foot')`);
      if (!open) { await click('#session-progress-strip .pg-bar'); await sleep(1000); }
      const expanded = await strip();
      check('展开后提交按钮在可视区内', expanded?.send?.visible, expanded);
      await shot('03-lead-pending-expanded');

      // 6) 点「按推荐」发给负责人，负责人原生记录收到那条合成消息。
      await click('#session-progress-strip .tb-opt[data-key="rec"]'); await sleep(400);
      await click('#session-progress-strip .tb-foot .pg-btn');
      await until(`!/正在发送/.test(document.getElementById('session-progress-strip').innerText)`, '发送结束', 120000).catch(e => { report.sendWait = e.message; });
      await sleep(1500);
      report.afterSend = await strip();
      await shot('04-lead-after-send');
      const received = await untilFn(async () => nativeUserHas('第 3 页图表配色') && nativeUserHas('按推荐'), '负责人收到', 3 * 60000);
      check('负责人会话收到「按推荐」合成消息', !!received);
      const teamFile = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'teams', lead + '.json'), 'utf8')).consensus || []; } catch { return []; } })();
      report.consensus = teamFile.map(x => ({ title: x.title, choice: x.choice, by: x.by }));
      if (!teamFile.length && await c.eval(`!!document.querySelector('#session-progress-strip [data-tb-action="record-manual"]')`)) {
        report.sendOutcome = 'pending'; // 发送结果未确认：按用户在会话里核对后的操作记为已定
        await click('#session-progress-strip [data-tb-action="record-manual"]'); await sleep(1500);
        await shot('04b-lead-after-confirm');
      } else report.sendOutcome = teamFile.length ? 'confirmed' : 'unknown';
      check('这件事记进团队共识（已定）', (() => { try { return (JSON.parse(fs.readFileSync(path.join(dataDir, 'teams', lead + '.json'), 'utf8')).consensus || []).some(x => /配色/.test(x.title)); } catch { return false; } })());
    } else await shot('03-lead-no-pending');

    // 7) 成员视角、组队后不组队会话。
    const t = await teamOf(lead);
    const m1 = (t?.members || []).find(x => x.memberId === 'm1');
    if (m1?.sid) { await select(m1.sid); report.member = await strip(); await shot('05-member'); }
    await select(solo);
    const soloAfter = await strip();
    check('组队后：不组队会话的进展条仍没有团队区', soloAfter && !soloAfter.team, soloAfter);
    await shot('06-solo-after');
    check('界面没有纵向溢出', !(await c.eval('document.documentElement.scrollHeight > innerHeight')));
    check('渲染进程没有报错', !report.rendererErrors.length, report.rendererErrors.slice(0, 3));
    report.passed = report.checks.every(x => x.ok);
    await invoke('get-sessions').then(l => { for (const x of l || []) if (x.kind && /codeagent/.test(x.kind) && x.ccSessionId) ownCcIds.add(String(x.ccSessionId)); }).catch(() => {});
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 1500);
    try { if (c) { const f = path.join(shotsDir, '20261222-team-board-green-failure-1440.png'); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); report.screenshots.push(f); } } catch {}
  } finally {
    try { c?.ws?.close(); } catch {}
    // 本实例是隔离的全新数据目录，里面的会话全是本次新建的：退出前记下它们的会话编号
    if (c && !ownCcIds.size) await invoke('get-sessions').then(l => { for (const x of l || []) if (x.ccSessionId) ownCcIds.add(String(x.ccSessionId)); }).catch(() => {});
    if (hub) { try { await gracefulQuit(hub); } catch (e) { report.quitError = e.message; } }
    // 只查本单临时目录里有没有被复制来的 WeLink 登录文件；有就按字面路径删这一份、记下路径和时间，不打开内容
    const welinkCopy = path.join(dataDir, 'company-assistant', 'welink-home', '.welink-cli', 'credentials.json');
    if (fs.existsSync(welinkCopy)) { report.welinkCopy = { path: welinkCopy, at: new Date().toISOString() }; try { fs.unlinkSync(welinkCopy); report.welinkCopy.removed = !fs.existsSync(welinkCopy); } catch (e) { report.welinkCopy.error = e.message; } }
    if (cac && settingsSnap) {
      const cleaned = login.cleanupRun(cac, { ids: [...ownCcIds], token: path.basename(root), before: manifestBefore });
      report.removedOwnRecords = cleaned.removed;
      // 与功能检查分开报：设置文件按内容哈希判（.cac.json 只列出），目录清单分「判失败 / 只列出」
      report.settingsCheck = login.verifySettings(settingsSnap);
      report.settingsFail = report.settingsCheck.changed.filter(n => n !== '.cac.json');
      const d = login.diffManifest(manifestBefore, login.manifest(cac), cleaned.ids);
      const mt = r => { try { return Math.round(fs.statSync(path.join(cac, r.replace(/\/$/, ''))).mtimeMs); } catch { return null; } };
      report.dirDiff = { startedAt: t0, endedAt: Date.now(), fail: d.fail.slice(0, 60).map(r => [r, mt(r)]), info: d.info.slice(0, 80), counts: { added: d.added.length, changed: d.changed.length, removed: d.removed.length, fail: d.fail.length, info: d.info.length }, settings: report.settingsCheck };
      report.dirCheckPassed = !d.fail.length && !report.settingsFail.length;
    }
    report.elapsedS = Math.round((Date.now() - t0) / 1000);
    save();
    const compact = { passed: report.passed, error: report.error ? report.error.split('\n')[0] : undefined, hubVersion: report.hubVersion,
      checks: report.checks.map(x => (x.ok ? '✔ ' : '✖ ') + x.name + (x.ok ? '' : ' :: ' + j(x.detail ?? '').slice(0, 240))),
      welinkCopy: report.welinkCopy || null, dirCheckPassed: report.dirCheckPassed, settingsFail: report.settingsFail, dirDiff: report.dirDiff, removedOwnRecords: (report.removedOwnRecords || []).length, cardDiag: report.cardDiag, deliveries: report.deliveries, sendOutcome: report.sendOutcome, consensus: report.consensus, afterSend: report.afterSend?.text?.slice(0, 160),
      shots: report.screenshots, elapsedS: report.elapsedS };
    try { fs.writeFileSync(path.join(shotsDir, '20261222-team-board-green-compact.json'), j(compact, null, 1)); } catch {}
    console.log(j(compact));
    // 没过就返回非 0（外层 e2e-isolated-hub 不看驱动退出码，直接跑驱动或别的外壳时靠它）
    process.exitCode = report.passed ? 0 : 1;
  }
})();
