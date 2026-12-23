'use strict';
// CodeAgent 常驻服务（serve）会话的进展卡真机验收（2026-12-22，绿区，经 tests/e2e-isolated-hub.js 当驱动用）：
//   已安装的 Hub 程序 + 本分支代码 + 绿区电脑上原本就登录着的公司 CodeAgent 账号（--codeagent-config=<原配置目录>，12-22 用户定）。
//   驱动不复制、不查找、不新登录：没给或目录里没有登录信息就报错退出。给的目录必须就是本机用户目录下的 .cac，
//   Hub 按缺省规则自己解析到它；不传 AI_HUB_CODEAGENT_CONFIG_DIR——隔离实例没有这个变量时不往该目录部署钩子脚本、不同步组队技能、
//   不启动默认模型看护（main.js）。注：config.json 的 providers.codeagent.configDir 现在读不到（core/hub-config getConfig 不带 providers），不能用来指目录。
//   不指定模型（--model 会改写账号 settings.json），用账号默认。原目录只做前后核对，不写回：设置文件比哈希、整个目录比清单（见 helpers/codeagent-real-login）；
//   收尾只按本次新建会话的编号删它们的原生记录，不删整个目录。
// 核对：① 两个会话（同一配置目录、同一工作目录）各写一张卡 → 进展页和会话行都显示、各归各的，不串卡；
//       ② 关掉 Hub 再用同一数据目录打开、会话重新开起来后，仍认得原来的卡。每步 1440×900 截图。没过退出码非 0。
//   node tests/e2e-progress-card-serve-green-real.js --exe <AI Hub Community.exe> --entry <app dir> --port 19700 --root-file <f> --codeagent-config=<dir> [--shots-dir=<dir>]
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsess-pcard-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
const cac = arg('--codeagent-config') ? path.resolve(arg('--codeagent-config')) : '';
// 截图目录：--shots-dir；绿区执行器下没给时放在本次运行目录（GREEN_NODE_REPORT 所在目录）的 shots 里，免得多个参数要加引号
const shotsDir = path.resolve(arg('--shots-dir') || (process.env.GREEN_NODE_REPORT ? path.join(path.dirname(process.env.GREEN_NODE_REPORT), 'shots') : out));
for (const d of [out, dataDir, work, shotsDir, path.join(root, 'empty-scan')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(work, '.aiwork-root'), '');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'progress-card-serve-green', startedAt: new Date().toISOString(), checks: [], screenshots: [], timeline: [], pids: [], passed: false, rendererErrors: [] };
const t0 = Date.now();
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const log = (msg, extra) => { report.timeline.push({ s: Math.round((Date.now() - t0) / 1000), msg, ...(extra !== undefined ? { extra } : {}) }); save(); };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };
let hub = null, c = null;

// 登录环境用本机原目录：只核对在不在；设置文件先记下，收尾比对
let settingsSnap = null, manifestBefore = null;
const ownCcIds = new Set();
function prepare() {
  login.requireLogin(cac);
  // 不传目录变量时 Hub 只会解析到「用户目录\.cac」：给的目录不是它就停下，免得测到别的目录
  if (path.resolve(cac).toLowerCase() !== path.resolve(os.homedir(), '.cac').toLowerCase()) throw Error('--codeagent-config 必须是本机用户目录下的 .cac（Hub 不传目录变量时按缺省解析到这里）');
  settingsSnap = login.snapshotSettings(cac);
  manifestBefore = login.manifest(cac);
}
async function noteCcIds(ids) {
  const l = await invoke('get-sessions').catch(() => []);
  for (const s of l || []) if (ids.includes(s.id) && s.ccSessionId) ownCcIds.add(String(s.ccSessionId));
}
function processTable() {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).toString('utf8') || '[]');
  return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '' }));
}
async function guard(pid, label) {
  await sleep(5000);
  const table = processTable(), self = table.find(p => p.pid === pid);
  const tree = new Set([pid]); for (let grew = true; grew;) { grew = false; for (const p of table) if (!tree.has(p.pid) && tree.has(p.ppid)) { tree.add(p.pid); grew = true; } }
  const prod = path.join(os.homedir(), '.ai-hub-community').toLowerCase();
  const bad = table.filter(p => tree.has(p.pid) && p.cmd.toLowerCase().includes(prod + path.sep) && !p.cmd.toLowerCase().includes(root.toLowerCase()));
  const ok = !!self && !bad.length && self.cmd.toLowerCase().includes(('--user-data-dir=' + path.join(dataDir, 'electron-userdata')).toLowerCase());
  check(`隔离守卫（${label}）：独立数据目录，进程树不碰生产数据`, ok, { self: !!self, bad: bad.length });
  if (!ok) throw Error('隔离守卫未通过');
}
const freePort = () => new Promise((res, rej) => { const v = require('net').createServer(); v.on('error', rej); v.listen(0, '127.0.0.1', () => { const q = v.address().port; v.close(() => res(q)); }); });
async function launch(label, usePort = port) {
  hub = await launchIsolatedHub({ dataDir, port: usePort, windowMode: 'background', label: 'pcard-serve-green', executablePath: exe || undefined,
    entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: exe ? path.dirname(exe) : undefined, extraEnv: { ...(entry ? entry.hubEnv(dataDir) : {}),
      AI_HUB_CODEAGENT_CONFIG_DIR: '', AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'empty-scan'),
      CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), CLAUDE_HUB_PROGRESS_POLL_MS: '5000',
      AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
      DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
  report.pids.push(hub.pid);
  await guard(hub.pid, label);
  c = null;
  for (let i = 0; !c; i++) {
    try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
  }
  c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') report.rendererErrors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); } catch {} });
  await c.send('Runtime.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('typeof selectSession === "function" && typeof window.__progressBadgeFor === "function"', '界面就绪', 60000);
  await sleep(1500);
}
async function until(expr, label, ms = 30000) { let last; for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(500); } throw Error('等待超时：' + label + (last ? '：' + last : '')); }
async function untilFn(fn, ms) { for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn().catch(() => null); if (v) return v; await sleep(3000); } return null; }
const invoke = (ch, a) => c.eval(`require('electron').ipcRenderer.invoke(${j(ch)},${j(a)})`);
async function shot(name) {
  await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`).catch(() => {});
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 890 });
  await sleep(600);
  const file = path.join(shotsDir, `20261222-pcard-serve-green-${name}-1440.png`);
  fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  report.screenshots.push(file); save();
}
const cardsNow = () => invoke('progress-cards:get').then(r => (r.cards || []).map(x => ({ sid: x.sessionId, file: path.basename(x.cardPath || ''), group: x.group, ask: x.plain?.decision?.question || '' })));
const badge = sid => c.eval(`(()=>{const b=window.__progressBadgeFor(${j(sid)});return b?{cls:b.cls,ask:b.ask}:null})()`);
// 会话栏（S2「单行精致」）：状态写在行尾文字里（renderer/sidebar-s2.js SLOT_WORDS：待定 / 等你定 …），选中行名字下面写「等你：问题」。按用户看得到的行文字判。
const rowState = sid => c.eval(`(()=>{const r=document.querySelector('.session-item[data-session-id="'+${j(sid)}+'"]');if(!r)return null;return {visible:!!r.offsetParent,text:r.innerText.replace(/\\s+/g,' ').trim().slice(0,200)}})()`);
const DECIDE_WORD = /待定|等你定/;
const cardText = q => ['## 给用户看', '- 状态：顺利', '- 一句话：材料初稿已完成，等确认后定稿', '- 进度：已完成 2 项，还剩 1 项', '- 新发现：无', `- 等你拍板：${q}，推荐：沿用部门模板`, ''].join('\n');
const askWrite = (sid, file, q) => invoke('session:send-prompt', { sessionId: sid, clientSubmissionId: crypto.randomUUID(), waitForCliReady: true,
  text: `请用 Write 工具（不要用命令行）把下面这段内容原样写入文件 ${file}，写完只回复「已写好」，不做别的事：\n\n${cardText(q)}` });

(async () => {
  try {
    prepare();
    await launch('首次启动');
    // 1) 两个真实 CodeAgent 会话，同一配置目录、同一工作目录。
    const mk = title => invoke('create-session', { kind: 'codeagent', opts: { cwd: work, title, codeagentAccount: 'personal' } });
    const A = (await mk('季度评审材料'))?.id, B = (await mk('部门周报'))?.id;
    check('建出 2 个真实 CodeAgent 会话', A && B, { A: !!A, B: !!B });
    const QA = '第 3 页图表配色', QB = '周报第 5 节标题';
    const FA = path.join(work, '季度评审-进展卡.md'), FB = path.join(work, '部门周报-进展卡.md');
    report.asks = [await askWrite(A, FA, QA).then(r => r?.sendStatus || r?.ok), await askWrite(B, FB, QB).then(r => r?.sendStatus || r?.ok)];
    log('已让两个会话写卡');
    // 2) 两张卡都被认出、各归各的。
    const both = await untilFn(async () => { const l = await cardsNow(); return l.some(x => x.sid === A) && l.some(x => x.sid === B) ? l : null; }, 6 * 60000);
    const info = await invoke('get-sessions').then(l => (l || []).filter(s => s.id === A || s.id === B).map(s => ({ id: s.id === A ? 'A' : 'B', runMode: s.codeagentRunMode || null, transcriptPath: !!s.transcriptPath, ccSessionId: !!s.ccSessionId }))).catch(() => null);
    report.sessions = info;
    await noteCcIds([A, B]);
    check('两个会话都跑在常驻服务模式、没有记录路径（就是要修的场景）', Array.isArray(info) && info.length === 2 && info.every(s => s.runMode === 'serve' && !s.transcriptPath && s.ccSessionId), info);
    check('卡文件真的由模型写出', fs.existsSync(FA) && fs.existsSync(FB));
    const mapA = (both || []).find(x => x.sid === A), mapB = (both || []).find(x => x.sid === B);
    report.cards = (both || []).map(x => ({ who: x.sid === A ? 'A' : x.sid === B ? 'B' : 'other', file: x.file, group: x.group, ask: x.ask }));
    check('两张卡都被认出', !!both, report.cards);
    check('不串卡：A 认的是 A 写的卡，B 认的是 B 写的卡', mapA?.file === path.basename(FA) && mapA?.ask === QA && mapB?.file === path.basename(FB) && mapB?.ask === QB, report.cards);
    // 3) 会话行：两行都有「待拍板」，提示里各是自己的问题。
    await c.eval(`selectSession(${j(A)})`); await sleep(2500);
    const bA = await badge(A), bB = await badge(B);
    const rA = await rowState(A), rB = await rowState(B);
    check('会话行显示：A、B 行里都有「待定 / 等你定」，选中的 A 行写着自己的问题、没有 B 的', bA?.cls === 'decide' && bA?.ask === QA && bB?.cls === 'decide' && bB?.ask === QB
      && rA?.visible && rB?.visible && DECIDE_WORD.test(rA.text) && DECIDE_WORD.test(rB.text) && rA.text.includes(QA) && !rA.text.includes(QB), { bA, bB, rA, rB });
    const stripA = await c.eval(`(()=>{const s=document.getElementById('session-progress-strip');return s&&!s.hidden?s.innerText.replace(/\\s+/g,' ').slice(0,200):null})()`);
    check('会话顶部进展条显示 A 的等你拍板', !!stripA && stripA.includes('配色'), stripA);
    await shot('01-rows-and-strip');
    // 4) 进展页：两张卡片各在自己的会话下。
    await c.eval('window.__progressShow()'); await sleep(1500);
    const page = await c.eval(`(()=>{const g=id=>{const e=document.querySelector('.pg-card[data-pg-session="'+id+'"]');return e?e.innerText.replace(/\\s+/g,' ').slice(0,160):null};return {A:g(${j(A)}),B:g(${j(B)})}})()`);
    check('进展页显示两张卡、各在自己的会话下', page.A && page.B && page.A.includes('季度评审') && page.B.includes('部门周报'), page);
    await shot('02-progress-page');
    await c.eval('window.__progressHide()').catch(() => {});
    await noteCcIds([A, B]);
    // 5) 重开：关 Hub，用同一数据目录再打开，会话开起来后仍认得 A 的卡。
    try { c.ws.close(); } catch {}
    // 重开只算一次（不重试，免得盖住产品重开慢）；记四个时间点：旧进程退出、旧端口释放、新进程启动、窗口可连接
    const oldPid = hub.pid, oldPort = hub.port || port, tq = Date.now();
    const portFree = p => new Promise(res => { const sock = require('net').connect(p, '127.0.0.1'); sock.once('connect', () => { sock.destroy(); res(false); }); sock.once('error', () => res(true)); });
    await gracefulQuit(hub); hub = null;
    const reopen = { quitAt: tq };
    for (let i = 0; i < 120; i++) { try { process.kill(oldPid, 0); await sleep(500); } catch { reopen.oldExitAt = Date.now(); break; } }
    for (let i = 0; i < 120; i++) { if (await portFree(oldPort)) { reopen.oldPortFreeAt = Date.now(); break; } await sleep(500); }
    // 数据目录里的锁文件（只列名字）
    const locks = []; const walkL = (d, rel, depth) => { if (depth > 3) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const r = rel ? rel + '/' + e.name : e.name; if (/lock|singleton/i.test(e.name)) locks.push(r); if (e.isDirectory()) walkL(path.join(d, e.name), r, depth + 1); } };
    walkL(dataDir, '', 0); reopen.locksBeforeRestart = locks.slice(0, 20);
    log('已关闭 Hub，准备重开', reopen);
    reopen.spawnAt = Date.now();
    report.reopen = reopen;
    try { await launch('重开', await freePort()); reopen.cdpReadyAt = Date.now(); }
    catch (e) {
      reopen.error = String(e.message).slice(0, 300); reopen.logTail = String(e.logTail || '').split('\n').slice(-60); reopen.portOccupant = e.portOccupant || null;
      const ms = k => reopen[k] ? Math.round((reopen[k] - tq) / 1000) + 's' : '无';
      check('重开后 Hub 窗口可连接（只试一次）', false, { 旧进程退出: ms('oldExitAt'), 旧端口释放: ms('oldPortFreeAt'), 新进程启动: ms('spawnAt'), error: reopen.error });
      throw e;
    }
    check('重开后 Hub 窗口可连接（只试一次）', true, { 旧进程退出s: Math.round(((reopen.oldExitAt || 0) - tq) / 1000), 新进程到可连接s: Math.round((reopen.cdpReadyAt - reopen.spawnAt) / 1000) });
    // 恢复可能还没做完：最多等 30 秒、每秒取一次，记下每次 A、B 在不在和首次齐全的时间
    const restoreLog = []; let restoredAt = null; const tr = Date.now();
    for (let i = 0; i < 30; i++) {
      // 看用户看得到的：会话栏里有这一行（渲染端会话表里也有）。get-sessions 只列主进程里已启动的会话，重开后未唤醒的休眠会话不在里面，只记个数
      const live = await invoke('get-sessions').then(l => (l || []).length).catch(() => -1);
      const ui = await c.eval(`(()=>{const has=id=>!!document.querySelector('.session-item[data-session-id="'+id+'"]')&&typeof sessions!=='undefined'&&!!sessions.get&&!!sessions.get(id);return [has(${j(A)}),has(${j(B)})]})()`).catch(() => [false, false]);
      const ids = [ui[0] ? A : null, ui[1] ? B : null].filter(Boolean);
      restoreLog.push([Math.round((Date.now() - tr) / 1000), ids.includes(A) ? 1 : 0, ids.includes(B) ? 1 : 0, live]);
      if (ids.includes(A) && ids.includes(B)) { restoredAt = Date.now() - tr; break; }
      await sleep(1000);
    }
    report.restore = { firstCompleteMs: restoredAt, log: restoreLog };
    check('重开后两个会话都在（最多等 30 秒）', restoredAt !== null, report.restore);
    await c.eval(`selectSession(${j(A)})`); await sleep(3000);
    // 会话休眠中时由用户发一句话把它开起来（真实操作），卡不必重写
    let again = await untilFn(async () => (await cardsNow()).find(x => x.sid === A), 45000);
    if (!again) {
      report.wakeSend = await invoke('session:send-prompt', { sessionId: A, text: '只回复一个字：在', clientSubmissionId: crypto.randomUUID(), waitForCliReady: true }).then(r => r?.sendStatus || r?.ok).catch(e => e.message);
      again = await untilFn(async () => (await cardsNow()).find(x => x.sid === A), 4 * 60000);
    }
    check('重开后仍认得 A 的卡', again?.file === path.basename(FA) && again?.ask === QA, again);
    const bA2 = await badge(A);
    check('重开后会话行仍显示 A 的待拍板', bA2?.cls === 'decide' && bA2?.ask === QA, bA2);
    await shot('03-after-reopen');
    await noteCcIds([A, B]);
    check('界面没有纵向溢出', !(await c.eval('document.documentElement.scrollHeight > innerHeight')));
    check('渲染进程没有报错', !report.rendererErrors.length, report.rendererErrors.slice(0, 3));
    report.passed = report.checks.every(x => x.ok);
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 1500);
    try { if (c) { const f = path.join(shotsDir, '20261222-pcard-serve-green-failure-1440.png'); fs.writeFileSync(f, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); report.screenshots.push(f); } } catch {}
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) { try { await gracefulQuit(hub); } catch (e) { report.quitError = e.message; } }
    // 收尾：只按本次会话编号删原生记录；设置文件比对哈希，被改就照原样写回
    if (cac && settingsSnap) {
      const cleaned = login.cleanupRun(cac, { ids: [...ownCcIds], token: path.basename(root), before: manifestBefore });
      report.removedOwnRecords = cleaned.removed; for (const id of cleaned.ids) ownCcIds.add(id);
      // 与功能检查分开报：原目录可能同时有别的测试在写，失败时按修改时间判断是不是本单造成的
      report.settingsCheck = login.verifySettings(settingsSnap);
      const d = login.diffManifest(manifestBefore, login.manifest(cac), [...ownCcIds]);
      const mt = r => { try { return Math.round(fs.statSync(path.join(cac, r.replace(/\/$/, ''))).mtimeMs); } catch { return null; } };
      report.dirDiff = { startedAt: t0, endedAt: Date.now(), fail: d.fail.slice(0, 60).map(r => [r, mt(r)]), info: d.info.slice(0, 80), counts: { added: d.added.length, changed: d.changed.length, removed: d.removed.length, fail: d.fail.length, info: d.info.length }, settings: report.settingsCheck };
      // .cac.json 里是目录信任和计数（CLI 正常运行会改），只列出；其余设置文件内容哈希变了才判失败
      report.settingsFail = report.settingsCheck.changed.filter(n => n !== '.cac.json');
      report.dirCheckPassed = !d.fail.length && !report.settingsFail.length;
    }
    report.elapsedS = Math.round((Date.now() - t0) / 1000);
    save();
    const compact = { passed: report.passed, error: report.error ? report.error.split('\n')[0] : undefined,
      checks: report.checks.map(x => (x.ok ? '✔ ' : '✖ ') + x.name + (x.ok ? '' : ' :: ' + j(x.detail ?? '').slice(0, 300))),
      restore: report.restore, dirCheckPassed: report.dirCheckPassed, settingsFail: report.settingsFail, dirDiff: report.dirDiff, reopen: report.reopen, removedOwnRecords: (report.removedOwnRecords || []).length, sessions: report.sessions, cards: report.cards, asks: report.asks, wakeSend: report.wakeSend, shots: report.screenshots, elapsedS: report.elapsedS };
    try { fs.writeFileSync(path.join(shotsDir, '20261222-pcard-serve-green-compact.json'), j(compact, null, 1)); } catch {}
    console.log(j(compact));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
