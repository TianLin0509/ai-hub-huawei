'use strict';
// CodeAgent 用绿区电脑上原本登录着的账号目录（--codeagent-config <用户目录>\.cac 加 --on-test-machine 显式给出，不复制；tests/helpers/codeagent-login-dir.js）。
require('./helpers/no-real-credentials').skipNeedsCompanyAssistant(module, "会议纪要走助理的会议页（company-assistant:meeting-*）");
const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
// 绿区真机验收（2026-12-21，会议「会议纪要」按钮）：真实 CodeAgent + 绿区已登录测试账号，隔离 Hub、隐藏窗口。
// 两条路各跑一次：card —— 默认卡片会话（serve）；pty —— 设置里运行方式改终端，纪要走独立问答（main/ask-aside/service.js）。
// 每条路：在隔离数据目录放一场已结束、带 152 句原话和纪要条目的模拟周会（tests/fixtures/20261221-formal-minutes-meeting.json，虚构内容）
//   → 会议页选中它 → 点「会议纪要」按钮 → 等真实模型整理完（判据 ≤5 分钟）→ 核对：结构四节、关键改口「0.4」、
//   会议目录里有 会议纪要-正式版.md、走的是预期那条路、点「复制」写出带 <table> 的 HTML（只截获，不写系统剪贴板）。
// 用法：node tests/e2e-20261221-formal-minutes-real.js [--exe <exe>] [--pkg-dir <包目录>] [--path card|pty|both] [--out <目录>]
//   也可当 tests/e2e-isolated-hub.js 的 --driver（收 --exe --entry --port --root-file，写 <root>/out/report.json）。
// 最后一行是 ≤4 KB 的 JSON 摘要。收尾只删本脚本建的隔离目录。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, d = '') => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
let exe = arg('--exe');
if (!exe && arg('--pkg-dir')) { const dir = arg('--pkg-dir'); const pick = fs.readdirSync(dir).filter(n => /\.exe$/i.test(n) && !/uninstall|elevate|crashpad/i.test(n)).find(n => /hub/i.test(n)); exe = pick ? path.join(dir, pick) : ''; }
const PATHS = arg('--path', 'both') === 'both' ? ['card', 'pty'] : [arg('--path')];
const LIMIT_MS = 5 * 60000;
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
// 数据目录放用户目录下：放 %TEMP%（属 AppData）时助理镜像按设计拒建，会议会话会假回落到终端（见 smoke-meeting-card-pkg.js）。
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
fs.mkdirSync(path.join(realHome, '.hub-e2e-tmp'), { recursive: true });
const root = fs.mkdtempSync(path.join(realHome, '.hub-e2e-tmp', 'formal-minutes-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = arg('--out') || path.join(root, 'out');
const report = { startedAt: new Date().toISOString(), source: exe ? 'package' : 'source-tree', checks: [], paths: {}, pids: [], screenshots: [] };
const save = () => { try { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); if (arg('--root-file')) { fs.mkdirSync(path.join(root, 'out'), { recursive: true }); fs.writeFileSync(path.join(root, 'out', 'report.json'), j({ ...report, passed: report.passed })); } } catch { /* 尽力 */ } };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.error((ok ? '通过 ' : '失败 ') + name + (detail !== undefined ? ' ' + j(detail).slice(0, 300) : '')); save(); return !!ok; };

async function onePath(kind) {
  const r = report.paths[kind] = { kind };
  const base = path.join(root, kind), dataDir = path.join(base, 'data'); fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  if (kind === 'pty') fs.writeFileSync(path.join(dataDir, 'config.json'), j({ runtime: { codeagentRunMode: 'pty' } }));
  const welinkStub = path.join(base, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const cac = codeAgentLogin.dir;
  let hub, c;
  const ipc = (action, data) => c.eval(`require('electron').ipcRenderer.invoke(${j('company-assistant:' + action)}, ${j(data || {})})`);
  const until = async (expr, label, ms = 60000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await c.eval(expr).catch(e => 'ERR ' + e.message); if (last === true) return; await sleep(500); } throw Error('超时：' + label + ' ' + String(last).slice(0, 120)); };
  const shot = async name => { try { const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }); const f = path.join(out, `20261221-formal-minutes-${kind}-${name}.jpg`); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.screenshots.push(f); } catch { /* 截不到不影响判据 */ } };
  const click = async selector => {
    const p = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw Error('找不到 '+${j(selector)});e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
  };
  try {
    hub = await launchIsolatedHub({ dataDir, port: (kind === PATHS[0] && Number(arg('--port'))) || await freePort(), windowMode: 'hidden', label: 'formal-minutes-' + kind,
      ...(exe ? { executablePath: exe, entryPath: arg('--entry') || path.dirname(exe), cwd: path.dirname(exe) } : {}),
      extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_WELINK_CLI: welinkStub, CLAUDE_HUB_HOME_DIR: path.join(base, 'home'),
        ...codeAgentLogin.hubEnv(dataDir), AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000), DEEPSEEK_API_KEY: '', AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0' } });
    if (hub.pid) report.pids.push(hub.pid);
    for (let i = 0; !c; i++) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.getElementById("btn-company-meeting")', '会议入口', 120000);
    r.version = report.hubVersion = await c.eval(`require('../package.json').version`).catch(() => null);
    await click('#btn-company-meeting'); await sleep(3000);
    // 放一场已结束的模拟会议进会议目录（Hub 自己报的目录），等列表扫到它
    const st = await ipc('meeting-status', {});
    const mroot = st?.storage?.root; if (!mroot) throw Error('读不到会议目录：' + j(st).slice(0, 200));
    const id = crypto.randomUUID(), m = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '20261221-formal-minutes-meeting.json'), 'utf8'));
    Object.assign(m, { id, sessionId: crypto.randomUUID(), startedAt: Date.now() - m.capturedMs - 60000, endedAt: Date.now() - 60000 });
    fs.mkdirSync(path.join(mroot, id), { recursive: true }); fs.writeFileSync(path.join(mroot, id, 'meeting.json'), j(m));
    const listed = async () => ((await ipc('meeting-status', {})).meetings || []).some(x => x.id === id);
    for (const end = Date.now() + 40000; !(await listed()) && Date.now() < end;) await sleep(2000);
    if (!check(kind + '：模拟会议出现在会议列表', await listed())) return;
    // 会议页选中它（历史会议下拉），等「会议纪要」按钮可点
    await c.eval(`(()=>{const s=document.querySelector('[data-m="history"]');if(![...s.options].some(o=>o.value===${j(id)})){const o=document.createElement('option');o.value=${j(id)};s.appendChild(o);}s.value=${j(id)};s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
    await until(`(()=>{const b=document.querySelector('[data-act="formal-minutes"]');return !!b&&!b.disabled&&b.getBoundingClientRect().width>0;})()`, '会议纪要按钮可点', 30000);
    await shot('before');
    const t0 = Date.now();
    await click('[data-act="formal-minutes"]');
    let q = null, meeting = null;
    for (const end = Date.now() + LIMIT_MS + 90000; Date.now() < end;) {
      meeting = (await ipc('meeting-status', { id })).meeting || meeting;
      q = (meeting?.answers || []).find(x => x.kind === 'minutes') || q;
      if (q && ['done', 'error'].includes(q.state)) break;
      await sleep(5000);
    }
    const sec = Math.round((Date.now() - t0) / 1000), answer = String(q?.answer || '');
    const steps = (q?.steps || []).map(s => s.text).join(' | ');
    Object.assign(r, { state: q?.state || 'none', sec, durationSec: q?.durationMs ? Math.round(q.durationMs / 1000) : null, chars: answer.length, mode: q?.mode || '', engine: q?.engine || '', model: q?.model || '',
      error: String(q?.error || '').slice(0, 300), steps: steps.slice(-600), savedFile: q?.savedFile || '', saveError: q?.saveError || '' });
    check(kind + '：整理完成', q?.state === 'done', { state: r.state, error: r.error });
    check(kind + '：5 分钟内完成', q?.state === 'done' && sec <= 300, { sec });
    const heads = ['一、会议结论', '二、议题纪要', '三、遗留问题及后续动作'];
    check(kind + '：按模板出结构（结论 / 议题纪要 / 遗留问题表）', heads.every(h => answer.includes(h)) && /\|\s*序号\s*\|/.test(answer), { missing: heads.filter(h => !answer.includes(h)) });
    check(kind + '：关键改口记对（欧拉步长最终 0.4）', /0\.4/.test(answer), {});
    const file = path.join(mroot, id, '会议纪要-正式版.md');
    check(kind + '：会议目录里有 会议纪要-正式版.md', fs.existsSync(file) && fs.statSync(file).size > 200 && q?.savedFile === '会议纪要-正式版.md', { saveError: r.saveError });
    const viaCard = /卡片模式/.test(steps), viaAside = /正在启动|启动 CodeAgent|不带理解会话|公司模型接口/.test(steps);
    check(kind + '：走的是预期那条路', kind === 'card' ? viaCard : (viaAside && !viaCard), { steps: steps.slice(-300) });
    if (kind === 'card') r.answer = answer.slice(0, 2600);
    // 复制：只截获，不写系统剪贴板
    await c.eval(`(()=>{window.__fmClip=[];require('electron').clipboard.write=d=>{window.__fmClip.push(d)};require('electron').clipboard.writeText=t=>{window.__fmClip.push({text:t})};return true;})()`);
    await c.eval(`(()=>{const t=document.querySelector('[data-aside-tab="chat"]');if(t)t.click();return true;})()`); await sleep(1500);
    await shot('done');
    const copySel = `[data-answer="${q?.id}"] [data-copy-answer]`;
    if (q?.state === 'done' && await c.eval(`!!document.querySelector(${j(copySel)})`).catch(() => false)) {
      await click(copySel); await sleep(1000);
      const clip = await c.eval('window.__fmClip[0]||null').catch(() => null);
      check(kind + '：复制写出带表格的 HTML 与纯文本', !!clip && /<table/i.test(clip.html || '') && /遗留问题/.test(clip.text || ''), { html: (clip?.html || '').length, text: (clip?.text || '').length });
    } else check(kind + '：复制写出带表格的 HTML 与纯文本', false, { reason: '没找到复制按钮' });
  } catch (e) {
    r.error = String(e.stack || e.message || e).slice(0, 800); check(kind + '：跑完全程', false, { error: r.error.slice(0, 300) });
    try { r.bodyTail = String(await c.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(-800); } catch { /* 拿不到就算了 */ }
  } finally {
    // 隔离 Hub 没确认退出（抛错或进程还在）：判失败，原登录目录只核对不删（quitOk:false）；收尾出错也判失败。
    let quitOk = true;
    try { if (hub) { await gracefulQuit(hub); if (hub.isAlive && hub.isAlive()) throw Error('退出后进程还在'); } } catch (e) { quitOk = false; r.quitError = String(e.message || e).slice(0, 200); }
    if (!quitOk) check(kind + '：隔离 Hub 正常退出', false, { error: r.quitError });
    try {
      const done = codeAgentLogin.finish({ dataDir, quitOk });
      r.codeAgentRecordsRemoved = done.removed.length;
      check(kind + '：原登录目录的设置文件没被改动', done.settingsUnchanged, done.fatal.length ? { fatal: done.fatal.map(f => path.basename(f)) } : undefined);
    } catch (e) { check(kind + '：原登录目录收尾', false, { error: String(e.message || e).slice(0, 200) }); }
  }
}

function removeTree(dir) {
  let st; try { st = fs.lstatSync(dir); } catch { return; }
  if (st.isSymbolicLink()) { try { fs.rmdirSync(dir); } catch { fs.unlinkSync(dir); } return; }
  if (!st.isDirectory()) { fs.unlinkSync(dir); return; }
  for (const n of fs.readdirSync(dir)) removeTree(path.join(dir, n));
  fs.rmdirSync(dir);
}

(async () => {
  try { for (const kind of PATHS) await onePath(kind); }
  catch (e) { check('跑完全程', false, { error: String(e.message || e).slice(0, 300) }); }
  report.passed = report.checks.length > 0 && report.checks.every(x => x.ok);
  report.endedAt = new Date().toISOString(); save();
  const summary = { passed: report.passed, version: report.hubVersion, source: report.source, failed: report.checks.filter(x => !x.ok).map(x => x.name),
    paths: Object.fromEntries(Object.entries(report.paths).map(([k, v]) => [k, { state: v.state, sec: v.sec, chars: v.chars, mode: v.mode, engine: v.engine, model: v.model, saved: !!v.savedFile, error: v.error ? v.error.slice(0, 160) : '' }])) };
  // 纪要正文是虚构样例会议的整理结果（不含公司数据），只回开头 700 字供人看质量
  if (report.paths.card?.answer) console.log('CARD_HEAD ' + j(report.paths.card.answer.slice(0, 700)));
  console.log(j(summary).slice(0, 4000));
  // 当 e2e-isolated-hub 的驱动时临时目录由它删；单跑时自己删（报告已在 --out）
  if (!arg('--root-file') && arg('--out')) try { removeTree(root); } catch { /* 留给下次 */ }
  process.exitCode = report.passed ? 0 : 1;
})();
