'use strict';
// 桌宠会议前台端到端（2026-12-24）：隔离 Hub（或安装包）＋「假云会议」程序（真窗口、真占麦克风）＋预设回答的 CLI 替身，全程不调模型、不录真实声音。
// 走一遍：入会冒泡 → 选不了窗口时说清原因 → 点「开始录制」自动选中并开录 → 录制中胶囊与操作 → 会上新决定 → 问一句 → 离会自动停录 → 接着录 → 结束 → 纪要好了。
// 用法：node tests/e2e-20261224-pet-meeting-cdp.js --out <目录> [--pkg-dir <公开包目录>] [--no-mic] [--capture-check]
//   --no-mic         这台电脑不碰麦克风：入会、离会用测试口子给（本机自测用）；不加就真占麦克风，走真实检测。
//   --companion      只跑「和全天伴侣交接、只关本人麦克风、检测开销」这一段（真麦克风；声音只在本机核对有没有，跑完即删）。
//   --screen-only    和 --capture-check 一起用：只核对「截屏看不到桌宠」「会议窗口被盖住照录」就收工，约一分钟；电脑要没锁屏。
//   --capture-check  桌宠摆在屏幕上，用和共享软件一样的取屏方式核对它不进画面（只在测试机上用；只比颜色，不留图）。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), cp = require('child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2), arg = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; }, has = k => argv.includes(k);
const abortFile = process.env.PET_MEET_ABORT_FILE || '';   // 有人回到电脑前：外面的脚本建这个文件，这次马上收工、不算数
const j = JSON.stringify, sleep = async ms => { for (const end = Date.now() + ms; ;) { if (abortFile && !stopping && fs.existsSync(abortFile)) throw Object.assign(Error('有人在用电脑，这次作废'), { abort: true }); const left = end - Date.now(); if (left <= 0) return; await new Promise(r => setTimeout(r, Math.min(left, 500))); } };
let stopping = false;
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const MIC = !has('--no-mic'), CAPTURE = has('--capture-check'), COMPANION = has('--companion'), SCREEN = has('--screen-only');
const pkgDir = arg('--pkg-dir'), exe = pkgDir ? path.join(pkgDir, fs.readdirSync(pkgDir).filter(n => /\.exe$/i.test(n) && /hub/i.test(n) && !/uninstall|elevate|crashpad/i.test(n))[0]) : '';
const base = path.join(os.homedir(), '.hub-e2e-tmp'); fs.mkdirSync(base, { recursive: true });
const root = fs.mkdtempSync(path.join(base, 'pet-meeting-')), dataDir = path.join(root, 'data'), home = path.join(root, 'home'), out = path.resolve(arg('--out') || path.join(root, 'out'));
for (const d of [dataDir, out, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent'), path.join(root, 'empty')]) fs.mkdirSync(d, { recursive: true });
const report = { startedAt: new Date().toISOString(), package: !!exe, mic: MIC, checks: [], facts: {} }, t0 = Date.now();
const save = () => fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1));
const check = (name, ok, extra) => { report.checks.push([name, !!ok, ...(extra === undefined ? [] : [extra])]); console.log(j({ s: Math.round((Date.now() - t0) / 1000), msg: (ok ? '通过 ' : '失败 ') + name, extra }).slice(0, 500)); save(); return !!ok; };
const PS = (cmd, timeout = 60000) => cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout });
let hub, main, pet, fake;

function startFake() {
  const file = path.join(root, 'WeLinkMeeting.exe'), src = path.join(__dirname, 'fixtures', '20261224-fake-cloudmeeting-window.cs').replace(/'/g, "''");
  if (!fs.existsSync(file)) PS(`Add-Type -TypeDefinition ([IO.File]::ReadAllText('${src}')) -Language CSharp -OutputAssembly '${file.replace(/'/g, "''")}' -OutputType ConsoleApplication -ReferencedAssemblies System.dll,System.Drawing.dll,System.Windows.Forms.dll`);
  const [x, y] = CAPTURE || MIC ? [60, 60] : [-16000, 100];
  const p = cp.spawn(file, [SCREEN ? 'HUB-H 自动测试，1 分钟内自动关闭，请勿点' : 'CloudMeeting', String(x), String(y)], { windowsHide: false, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = []; let waiters = [];
  p.stdout.setEncoding('utf8'); p.stdout.on('data', d => { for (const l of d.split(/\r?\n/).filter(Boolean)) { lines.push(l); waiters = waiters.filter(w => !w(l)); } });
  const next = re => new Promise((res, rej) => { const old = lines.find(l => re.test(l)); if (old) return res(old); const t = setTimeout(() => rej(Error('假云会议没回应 ' + re)), 20000); waiters.push(l => { if (!re.test(l)) return false; clearTimeout(t); res(l); return true; }); });
  return { p, ready: next(/^ready/), cmd: async (c, re) => { lines.length = 0; const w = next(re); p.stdin.write(c + '\n'); return w; } };
}
const until = async (fn, label, ms = 30000, every = 300) => { let last; for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) { try { const v = await fn(); if (v) return v; } catch (e) { if (e.abort) throw e; last = e; } } throw Error('超时：' + label + (last ? '（' + last.message + '）' : '')); };
const dbg = req => main.eval(`ipcRenderer.invoke('hub-pet:debug', ${j(req)})`);
const ipc = (op, data) => main.eval(`ipcRenderer.invoke(${j('company-assistant:' + op)}, ${j(data || {})})`);
const view = () => pet.eval('JSON.stringify(window.__hubPetDebug().meet)').then(JSON.parse);
const flow = () => dbg({ op: 'meet' });
const card = async (re, label, ms = 30000) => until(async () => { const v = await view(); return v?.card && re.test(v.card.title) ? v : null; }, label || String(re), ms);
async function press(selector) {
  const p = await pet.eval(`(()=>{const e=[...document.querySelectorAll(${j(selector)})].find(x=>x.offsetWidth);if(!e)throw Error('没有 '+${j(selector)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await pet.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
  await sleep(200);
}
const act = id => press(id === 'close' ? '#mcard-close' : `#mcard button[data-act="${id}"]`);
async function shot(name) {
  if (SCREEN) return;   // 选窗口那屏带着这台电脑别的窗口的缩略图，不留
  await sleep(450);
  await pet.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  const s = await pet.eval('({w:innerWidth,h:innerHeight})'), a = await pet.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: s.w, height: s.h, scale: 2 } });
  fs.writeFileSync(path.join(out, name + '-pet.png'), Buffer.from(a.data, 'base64'));
  const b = await main.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '-hub.png'), Buffer.from(b.data, 'base64'));
}
async function join() { if (MIC) check('假云会议占上麦克风', /mic on/.test(await fake.cmd('mic on', /^mic/))); else await dbg({ op: 'override', mic: ['welinkmeeting'] }); }
async function leave() { if (MIC) await fake.cmd('mic off', /^mic/); else await dbg({ op: 'override', mic: [] }); }

(async () => {
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), j({ enabled: true, introduced: true, clickHinted: true, mode: 'gentle', showGrowth: false, optInV: 1, calmV: 1 }));
  if (!exe) require('../core/codeagent-assistant-route').setFeatureMode(dataDir, 'meeting', 'pty');   // 内部版源码也走终端那条路，和公开版一致
  const welink = path.join(root, 'welink-disabled.js'); fs.writeFileSync(welink, 'process.stdout.write(JSON.stringify({authenticated:false,loggedIn:false}));');
  const serve = path.join(root, 'serve.js'); fs.writeFileSync(serve, `process.env.SERVE_FAKE_SESSION='1';require(${j(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});`);
  const cli = require('./helpers/meeting-cli-standin').makeMeetingCli(root, { mode: 'new', serve, replies: {
    minutes: ['- [T1] 上行测量增益评审 [事件 1]', '- [F1] 小区吞吐提升 18% [事件 1]', '- [D1] 天线不到就先用旧天线做对比测试 [事件 1]', '- [A1] 李工下周三前出外场测试报告 [事件 1]', '- [A2] 张工周五前给天线到货结论 [事件 1]', '- [Q1] 边缘用户体验提升 32% 的统计口径 [事件 1]', '本轮小结：定了测试安排。'].join('\n'), answer: '李工，下周三前出外场测试报告。' } });
  const extraEnv = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welink, AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/', CLAUDE_HUB_E2E: '1',
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), CODEAGENT3_CONFIG_DIR: '', AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'), DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', AI_HUB_API_GATEWAY_KEY: '',
    AI_HUB_UPDATE_STARTUP_DELAY_MS: String(24 * 3600 * 1000), HUB_SESSION_SEARCH_PREWARM: '0', ...(CAPTURE ? { CLAUDE_HUB_E2E_SHOW_PET: '1' } : {}), ...cli.env };
  for (const n of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) extraEnv[`HUB_SESSION_SEARCH_${n}_ROOTS`] = path.join(root, 'empty');
  hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'pet-meeting', windowMode: 'background', extraEnv, ...(exe ? { executablePath: exe, entryPath: path.dirname(exe), cwd: path.dirname(exe) } : {}) });
  main = await until(() => connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 15000 }), '主窗口', 90000, 1000);
  await main.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(() => main.eval("!!document.getElementById('btn-company-meeting')"), '会议入口', 60000);
  await until(async () => (await dbg({ op: 'state' }))?.bounds, '桌宠窗口');
  if (COMPANION) await dbg({ op: 'override', idleSec: 0 });
  const noon = new Date(); noon.setHours(14, 0, 0, 0);
  await dbg({ op: 'override', nowShift: noon - Date.now(), idleSec: 0, sessions: [], waiting: [], fullscreen: false, sysLocked: false, ...(MIC ? {} : { mic: [] }) });   // 测试机可能锁着屏：当作没锁、没全屏；麦克风照真实的读
  const base0 = hub.cdpHttpBase, target = await until(async () => (await (await fetch(base0 + '/json/list')).json()).find(t => /hub-pet\/pet\.html/.test(t.url)), '桌宠页面');
  pet = await connectCDP(target.webSocketDebuggerUrl); await until(async () => (await pet.eval('window.__hubPetDebug().pose')), '桌宠就绪');
  // 不录电脑声音；测试机上开着麦克风那一路，用来核对「关掉后重接仍关着」，录音随临时目录一起删。桌宠这条路沿用页面上的选择。
  await main.eval("document.getElementById('btn-company-meeting').click()");
  await until(() => main.eval("!!document.querySelector('[data-m=\"mic\"]')"), '会议页');
  await main.eval(`for(const k of ${COMPANION || MIC ? "['system']" : "['system','mic']"}){const e=document.querySelector('[data-m="'+k+'"]');e.checked=false;e.dispatchEvent(new Event('change',{bubbles:true}))}`);
  await main.eval("document.querySelector('#btn-company-assistant')?.click()"); await sleep(1500);
  fake = startFake(); await fake.ready;
  await sleep(7000);
  check('还没入会：不冒泡', !(await flow()).state);

  if (COMPANION) { await companionPart(); return; }
  // 平时设成「有提醒才出来」＋「今天别说话」：询问照弹一次，会上的内容不弹
  const pset = p => main.eval(`ipcRenderer.invoke('hub-pet:set-settings', ${j(p)})`);
  if (!SCREEN) { await pset({ showMode: 'notice', silentToday: true }); await sleep(9000); }
  if (!SCREEN) report.facts.hiddenBefore = await until(async () => !(await dbg({ op: 'state' })).visible, '桌宠躲起来', 40000).catch(() => false);

  // 1 入会
  let at = Date.now(); await join();
  await card(/检测到云会议/, '入会冒泡', 40000); report.facts.askSec = +((Date.now() - at) / 1000).toFixed(1);
  check('入会后冒一次泡，按钮齐全', j((await view()).card.buttons) === j(['开始录制', '这次不用']), { sec: report.facts.askSec });
  if (!SCREEN) check('平时躲着、今天别说话：询问照弹，桌宠也出来了', report.facts.hiddenBefore && (await dbg({ op: 'state' })).visible, { hiddenBefore: report.facts.hiddenBefore });
  check('桌宠窗口已设成不进共享画面', (await flow()).shield === true); await shot('1-ask');
  if (CAPTURE) await captureCheck();
  check('没点之前没有录制', !(await ipc('meeting-status', {})).meetings.some(m => m.state === 'recording'));

  // 2 选不了时说清原因
  if (!SCREEN) {
  await fake.cmd('min', /^min/); await act('start'); await card(/还没开始录/, '最小化时说明', 60000);
  check('窗口最小化：说清原因、没有录', /最小化/.test((await view()).card.text) && !(await flow()).debug.rec); await shot('2-error');
  await fake.cmd('restore', /^restore/); await fake.cmd('second', /^second/); await act('start'); await until(async () => /窗口，请在会议页选好/.test((await view()).card?.text || ''), '两个窗口时说明', 60000);
  check('两个同名会议窗口：请用户自己选，没有录', !(await flow()).debug.rec); await fake.cmd('second', /^second closed/); await sleep(500);
  }

  // 3 开始：一次点击
  at = Date.now(); await act('start');
  const outcome = () => until(async () => { const v = await view(); return v?.card && /开始录了|还没开始录/.test(v.card.title) ? v : null; }, '开录结果', 70000);
  let first = await outcome();
  for (let n = 0; n < 2 && /没能确认/.test(first.card.text); n++) { report.facts.protectionRetry = n + 1; await act('start'); await until(async () => !/没能确认/.test((await view()).card?.text || ''), '再试', 20000); first = await outcome(); }   // 电脑忙时核不出加密：照卡片再点一次
  if (/没找到|没能确认/.test(first.card.text)) {   // 现场：页面列表里几个、有没有假会议窗口（不记别的窗口名）
    const hwnd = (await fake.ready).split(' ')[1], opt = await main.eval("[...document.querySelector('[data-m=\"source\"]').options].map(o=>o.value)");
    const now2 = await ipc('meeting-sources').catch(e => ({ error: e.message })), wins = await require('../core/hub-pet/meeting-windows').listMeetingWindows();
    const raw = PS(Buffer.from(require('../core/hub-pet/meeting-windows').SCRIPT, 'utf8').toString()).split(/\r?\n/); report.facts.rawLine = { total: raw.length, mine: raw.filter(l => l.includes(`|${hwnd}|`) || /WeLinkMeeting/.test(l)), fakeExit: fake.p.exitCode };
    console.log(j(report.facts.rawLine));
    report.facts.notFound = { hwnd, page: opt.length, inPage: opt.some(v => v.includes(`:${hwnd}:`)), again: now2.sources?.length, inAgain: now2.sources?.some(s => s.id.includes(`:${hwnd}:`)), via: now2.via, error: now2.error, wins: (wins || []).map(w => ({ ...w, title: undefined })), winsNull: wins === null }; console.log(j(report.facts.notFound));
  }
  if (/还没/.test(first.card.title)) {   // 没装本地转写的电脑：停在「先只录音」那一步，点了仍算这一次
    check('没装转写：停在会议页的确认那一步并说清楚', /转写/.test(first.card.text), first.card.text);
    await main.eval("document.querySelector('[data-act=\"start-without-asr\"]').click()");
  }
  await until(async () => (await flow()).debug.rec, '进入录制', 40000); report.facts.startSec = +((Date.now() - at) / 1000).toFixed(1);
  const id = (await flow()).debug.rec.id;
  check('自动选中会议窗口并开录', (await ipc('meeting-status', { id })).meeting?.sourceName === (SCREEN ? 'HUB-H 自动测试，1 分钟内自动关闭，请勿点' : 'CloudMeeting'), { sec: report.facts.startSec });
  check('录制中脚边有「正在录」', /正在录/.test((await view()).pill || ''));
  // 麦克风没开时写「没有录你的麦克风」；开着的说明与关掉由单测和下面的真麦克风段核对
  // 会议窗口被别的窗口盖住：画面照样在走（画面右下角的秒数在变）；「回到会议」把它提到前面
  // 整幅比较（不挑位置：字会随屏幕缩放变大挪位）。画面只有测试窗口自己，存两张给人核对。
  const frame = async name => { const r = JSON.parse(await main.eval(`(()=>{const c=document.querySelector('[data-m="live-still"]');if(!c||!c.width)return '{}';const t=document.createElement('canvas');t.width=320;t.height=200;t.getContext('2d').drawImage(c,0,0,320,200);const d=t.getContext('2d').getImageData(0,0,320,200).data;const v=[];for(let i=0;i<d.length;i+=4)v.push(Math.round((d[i]+d[i+1]+d[i+2])/3));return JSON.stringify({v,png:c.toDataURL('image/png')})})()`)); if (!r.v) throw Error('没有画面'); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(r.png.split(',')[1], 'base64')); return r.v; };
  const watch = async name => { await sleep(3500); const a = await frame(name + '-1'); await sleep(5000); const b = await frame(name + '-2'); return { frames: [a, b], moved: a.filter((v, i) => Math.abs(v - b[i]) > 40).length }; };
  // 本机把假窗口放在屏幕外，系统不重画屏幕外的窗口，秒数不会变，这一项只在窗口真的摆在没锁的屏幕上时（--capture-check）核对
  if (CAPTURE) {
  const open = await watch('occ-open'); await fake.cmd('cover', /^cover/); const covered = await watch('occ-covered');
  const same = open.frames[1].filter((v, i) => Math.abs(v - covered.frames[1][i]) > 40).length / open.frames[1].length;   // 盖上前后画面几乎一样（只差秒数）才说明录的还是会议窗口
  check('会议窗口被盖住时画面照样在录（秒数还在走，也不是盖在上面的窗口）', /cover/.test(await fake.cmd('order', /^order/)) && open.moved > 3 && covered.moved > 3 && same < 0.05, { openMoved: open.moved, coveredMoved: covered.moved, changedShare: +same.toFixed(4) });
  if (SCREEN) {   // 录制中把会议窗口最小化：只如实记下画面还走不走、桌宠怎么说；还原后要接着走
    await fake.cmd('min', /^min/); const mini = await watch('occ-min'); await sleep(8000); const f = (await flow()).debug.rec; report.facts.minimized = { moved: mini.moved, capture: f?.capture, pill: (await view()).pill, card: (await view()).card?.title };
    await fake.cmd('restore', /^restore/); const rest = await watch('occ-restored'); check('最小化再还原：画面接着录', rest.moved > 3 && !!(await flow()).debug.rec, { minimized: report.facts.minimized, restoredMoved: rest.moved });
  }
  if (SCREEN) { await press('#meet-pill'); await card(/正在录这场会/); await act('stop'); await card(/已停录并保存/, '手动结束', 60000); return; }
  } else { await fake.cmd('cover', /^cover/); report.facts.occlusion = '本机未测'; console.log('未测：会议窗口被盖住照录（要没锁屏、窗口摆在屏幕上才能测）'); }
  await press('#meet-pill'); await card(/正在录这场会/);
  check('点它有结束、看纪要、问一句', j((await view()).card.buttons) === j(['结束录制', '回到会议', '看纪要', '问一句'])); await shot('3-recording');
  await act('back'); check('「回到会议」把会议窗口提到前面', await until(async () => /meeting/.test(await fake.cmd('order', /^order/)), '会议窗口到前面', 15000, 1000).catch(() => false));

  // 4 会上新决定：借用现成整理
  await ipc('meeting-capture', { id, kind: 'mark', at: 1000, text: '评审上行测量增益，小区吞吐提升 18%；天线不到先用旧天线；李工下周三前出报告；张工周五前给结论' });
  await ipc('meeting-control', { id, op: 'understand' });
  await until(async () => (await ipc('meeting-status', { id })).meeting?.summary, '纪要第一版', 120000, 1500); await sleep(7000);
  check('今天别说话：会上定了新事也不弹内容', !(await view()).card);
  await pset({ showMode: 'always', silentToday: false });
  await card(/会上刚定下这些/, '会上新决定', 120000); const b = (await view()).card;
  check('新决定、新待办最多 3 条', b.lines.length === 3 && /旧天线/.test(b.lines[0]), b.lines); await shot('4-brief');
  await act('ask'); await until(() => pet.eval("!document.getElementById('ask').hidden"), '提问框');
  await pet.eval("(()=>{const i=document.getElementById('ask-input');i.focus();i.value='谁出外场测试报告？';document.getElementById('ask').requestSubmit()})()");
  await card(/谁出外场测试报告/, '回答', 90000); check('问一句有回答', /李工/.test((await view()).card.text)); await shot('5-answer'); await act('close');

  // 5 离会自动停录 → 接着录 → 手动结束
  if (MIC) { await press('#meet-pill'); await card(/正在录这场会/); await act('mic-off'); await until(async () => (await flow()).debug.rec.mic === false, '麦克风已关', 15000); }
  at = Date.now(); await leave(); await card(/会议结束了，已停录并保存/, '离会自动停录', 150000); report.facts.leaveStopSec = +((Date.now() - at) / 1000).toFixed(1);
  let m = (await ipc('meeting-status', { id })).meeting;
  check('离会约 1 分钟自动停录并保存', m.state === 'ended' && report.facts.leaveStopSec >= 55 && report.facts.leaveStopSec < 110 && m.interruption?.kind === 'left', { sec: report.facts.leaveStopSec }); await shot('6-ended');
  await join(); await act('continue'); await until(async () => (await flow()).debug.rec, '接着录', 60000);
  check('接着录还是同一场', (await flow()).debug.rec.id === id); await sleep(9000);
  if (MIC) check('接着录：关掉的麦克风还是关着', (await flow()).debug.rec.mic === false);
  // 会议窗口断开又重开（掉线重进），这时用户不在会议页上：自动接回同一场
  await main.eval("document.querySelector('[data-page-tab=\"stats\"]').click()"); await sleep(800);
  const events = async () => (await ipc('meeting-status', { id })).meeting; const gapBefore = (await events()).interruption?.at || 0;
  if (MIC) await fake.cmd('mic off', /^mic/); const oldFake = fake; oldFake.p.stdin.end(); await until(() => oldFake.p.exitCode != null, '旧窗口退出', 10000, 200); fake = startFake(); await fake.ready; if (MIC) await fake.cmd('mic on', /^mic/);
  const back = await until(async () => { const m2 = await events(), f = await flow(); return m2.state === 'recording' && (m2.interruption?.at || 0) > gapBefore && m2.interruption?.continuedAt && f.debug.rec?.id === id ? { hwnd: f.debug.rec.hwnd } : null; }, '断开后自动接回同一场', 90000, 1000).catch(() => null);
  const pageAway = await main.eval("document.querySelector('.meeting-page-body,[data-m=\"live\"]')?.closest('[hidden]')!=null");
  check('不在会议页时会议窗口断开又重开：自动接回同一场', !!back && pageAway, { back, pageAway, card: (await view()).card?.title });
  // 又断开一次，重开的窗口是最小化的：第一次接不上要如实说；还原后点「接着录」，接的还是同一场、同一个会议窗口
  if (MIC) await fake.cmd('mic off', /^mic/); const old2 = fake; old2.p.stdin.end(); await until(() => old2.p.exitCode != null, '旧窗口退出', 10000, 200);
  fake = startFake(); const hw = (await fake.ready).split(' ')[1]; await fake.cmd('min', /^min/); if (MIC) await fake.cmd('mic on', /^mic/);
  const said = await until(async () => { const v = await view(); return v?.card?.buttons?.includes('接着录') ? v.card : null; }, '接不上时的说明', 90000);
  check('窗口最小化接不上：说没在录，给「接着录」', !/已停录并保存$/.test(said.title), said.title);
  await fake.cmd('restore', /^restore/); await sleep(1500); await act('continue');
  const again = await until(async () => { const f = await flow(); return f.debug.rec?.id === id && f.debug.rec.hwnd ? f.debug.rec.hwnd : null; }, '再点接着录', 60000).catch(() => null);
  check('还原后点「接着录」：同一场、录的是会议窗口', again === hw, { again, hw });
  if (MIC) { await sleep(10000); check('断开重接后：关掉的麦克风还是关着', (await flow()).debug.rec.mic === false); }
  await press('#meet-pill'); await card(/正在录这场会/); await act('stop'); report.facts.endText = (await card(/已停录并保存/, '手动结束', 60000)).card.text;
  m = (await ipc('meeting-status', { id })).meeting; check('点「结束录制」一步到位', m.state === 'ended'); report.facts.videoBytes = m.recording?.full?.bytes || m.recording?.bytes || 0; check('录像落盘', report.facts.videoBytes > 0, report.facts.videoBytes);
  check('同一场不再问', (await flow()).debug.choice === 'accepted');
  if (MIC && !(await ipc('meeting-status', { id })).asr?.ready) { check('没装转写又录了声音：说清要先装转写', /转写还没装/.test((await view()).card?.text || report.facts.endText || '')); return; }
  await card(/纪要整理好了/, '纪要好了', 150000); check('纪要整理好会说一声', /旧天线/.test((await ipc('meeting-status', { id })).meeting.summary)); await shot('7-ready');
})().catch(e => { report.error = String(e.stack || e).slice(0, 700); console.log('出错', report.error); })
  .finally(async () => {
    stopping = true;
    try { report.lastFlow = main ? await flow() : null; if (report.error && pet) await shot('error'); } catch { /* 取不到就算了 */ }
    try { fake?.p.stdin.end(); await sleep(800); if (fake && fake.p.exitCode == null) fake.p.kill(); } catch { /* 已退出 */ }
    let closed = true; try { await main?.close(); await pet?.close(); if (hub) await gracefulQuit(hub, { timeoutMs: 60000 }); } catch (e) { closed = false; report.quitError = e.message; }
    check('隔离 Hub 正常退出', closed, report.quitError);
    report.newKeyOrLogin = cp.execFileSync('cmd.exe', ['/d', '/c', 'dir /s /b "' + root + '" 2>nul & exit 0'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64e6 }).split(/\r?\n/).filter(p => /credentials\.json$|free-?key.*\.json$/i.test(p)).length;
    check('没有领到 key、没有登录副本', report.newKeyOrLogin === 0);
    report.passed = !report.error && report.checks.every(c => c[1]); save();
    if (closed) for (const d of ['data', 'home', 'ws', 'codeagent']) fs.rmSync(path.join(root, d), { recursive: true, force: true, maxRetries: 3, retryDelay: 400 });
    console.log('SUMMARY ' + j({ passed: report.passed, error: report.error, facts: report.facts, failed: report.checks.filter(c => !c[1]) }).slice(0, 3000));
    process.exit(report.passed ? 0 : 1);
  });

// 系统截屏里桌宠那一块：挡开关前后各截一次比颜色。只在本机内存里比，不存图。
async function captureCheck() {
  const st = await dbg({ op: 'state' }), b = st.bounds;
  if (b.x < -4000 || !st.visible) throw Error('桌宠没摆在屏幕上，这一项测不了 ' + j(b));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const diff = (a, c) => a.filter((v, n) => Math.abs(v - c[n]) > 12).length;
  const read = () => new Promise((res, rej) => cp.execFile(require('electron'), [path.join(__dirname, 'fixtures', '20261224-screen-grab.js'), path.join(root, 'grab'), ...[b.x, b.y, b.width, b.height].map(String)], { env, windowsHide: true, timeout: 40000 }, (e, o) => { const l = /cells ([\d ]+)/.exec(String(o)); if (l) res(l[1].trim().split(' ').map(Number)); else rej(Error('取屏失败 ' + String(o || e).slice(0, 200))); }));
  const on = await read(); await dbg({ op: 'hide' }); await sleep(600); const without = await read(); await dbg({ op: 'show' }); await sleep(600);
  await dbg({ op: 'meet', forceShield: false }); await sleep(600); const off = await read(); await dbg({ op: 'meet', forceShield: null }); await sleep(400);
  report.facts.capture = { protectedDiff: diff(on, without), unprotectedDiff: diff(off, without), cells: on.length };
  check('共享、录屏取到的画面里看不到桌宠（关掉保护就看得到，说明判据有效）', report.facts.capture.protectedDiff <= 8 && report.facts.capture.unprotectedDiff > 40, report.facts.capture);
}

// Hub 整棵进程树的 CPU 秒数，和这段时间里新起过的进程数。
function treeCpu() {
  const rows = JSON.parse(PS('Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime | ConvertTo-Json -Compress')), kids = new Map();
  for (const r of rows) (kids.get(r.ParentProcessId) || kids.set(r.ParentProcessId, []).get(r.ParentProcessId)).push(r);
  const per = new Map(), stack = rows.filter(r => r.ProcessId === hub.pid);
  while (stack.length) { const r = stack.pop(); if (per.has(r.ProcessId)) continue; per.set(r.ProcessId, (Number(r.KernelModeTime) + Number(r.UserModeTime)) / 1e7); stack.push(...(kids.get(r.ProcessId) || [])); }
  return per;
}
async function companionPart() {
  const pset = p => main.eval(`ipcRenderer.invoke('hub-pet:set-settings', ${j(p)})`);
  // 检测开销：没开会，「问」关、开各 60 秒，来回各两次
  const cost = { off: [], on: [] };
  for (const on of [false, true, true, false]) { await pset({ meetAsk: on }); await sleep(4000); const a = treeCpu(), t = Date.now(); await sleep(60000); const b = treeCpu(), sec = (Date.now() - t) / 1000; let n = 0; for (const [id, v] of b) n += v - (a.get(id) || 0); cost[on ? 'on' : 'off'].push(+(n / sec * 100).toFixed(2)); }
  report.facts.idleCpuPctOfOneCore = cost; report.facts.regReadsPerMin = (await flow()).debug.regReads;
  await pset({ meetAsk: true });
  // 伴侣开着：先自动录声音
  await ipc('meeting-companion:set', { enabled: true }); await join();
  await until(async () => (await ipc('meeting-companion:status', {})).recording, '伴侣开录', 40000);
  await card(/检测到云会议/, '入会冒泡', 40000); check('伴侣在录时，问句写明只留一份', await until(async () => /全天伴侣/.test((await view()).card.text), '问句补说明', 8000).catch(() => false)); await sleep(6000);
  const companionFrom = (await ipc('meeting-companion:status', {})).recordStartedAt;   // 真正开始出声的时刻：列表里的时长从这里算
  await act('start'); await until(async () => /开始录了|还没开始录/.test((await view())?.card?.title || ''), '开录结果', 70000);
  if (/还没/.test((await view()).card.title)) await main.eval("document.querySelector('[data-act=\"start-without-asr\"]').click()");
  await until(async () => (await flow()).debug.rec?.ours, '进入录制', 60000); const id = (await flow()).debug.rec.id;
  await until(async () => !(await ipc('meeting-companion:status', {})).recording, '伴侣让开', 20000);
  const first = (await ipc('meeting-companion:list', { limit: 5 })).items[0]; const m0 = (await ipc('meeting-status', { id })).meeting;
  report.facts.handoverOverlapMs = companionFrom + first.durationMs - m0.startedAt;
  check('会议页开录后伴侣才停：声音没有断档', report.facts.handoverOverlapMs >= 0 && report.facts.handoverOverlapMs < 15000, { overlapMs: report.facts.handoverOverlapMs });
  // 只关本人麦克风：之后这一路是全静音，录制不停
  await card(/开始录了/, '开录说明', 20000); check('开录就说明静音也照录，并能一键关', /照样会录/.test((await view()).card.text) && (await view()).card.buttons.includes('不录我的麦克风'));
  await sleep(12000); await act('mic-off'); await until(async () => (await flow()).debug.rec.mic === false, '麦克风已关', 15000);
  const at = Date.now() - m0.startedAt; await sleep(40000); await press('#meet-pill'); await until(async () => /重新录我的麦克风/.test(await pet.eval("document.getElementById('mcard').textContent")), '能重新打开', 10000); await act('mic-on'); await sleep(35000);
  const audio = (await ipc('meeting-status', { id })).meeting.events.filter(e => e.kind === 'audio' && e.track === 'mic');
  const peak = async e => { const a = await ipc('meeting-asset', { id, seq: e.seq }); const b = Buffer.from(a.data, 'base64'); let p = 0; for (let i = 44; i + 1 < b.length; i += 2) p = Math.max(p, Math.abs(b.readInt16LE(i))); return p; };
  const muted = [], open = []; for (const e of audio) (e.at >= at - 500 && e.end <= at + 40000 ? muted : e.end <= at ? open : []).push(await peak(e));
  report.facts.micPeaks = { open, muted }; check('关掉后本人这一路全静音，开着时有声音', muted.length > 0 && muted.every(p => p === 0) && open.some(p => p > 0), report.facts.micPeaks);
  // 人还在会里点结束：伴侣先接上
  await press('#meet-pill'); await card(/正在录这场会/); await act('stop'); await card(/已停录并保存/, '手动结束', 60000);
  await until(async () => (await ipc('meeting-companion:status', {})).recording, '伴侣接着录', 20000);
  const s2 = await ipc('meeting-companion:status', {}), m1 = (await ipc('meeting-status', { id })).meeting;
  report.facts.handbackOverlapMs = m1.endedAt - s2.recordStartedAt; check('点结束时伴侣先接上：声音没有断档', report.facts.handbackOverlapMs >= 0 && report.facts.handbackOverlapMs < 15000, { overlapMs: report.facts.handbackOverlapMs });
  await leave(); await until(async () => !(await ipc('meeting-companion:status', {})).recording, '离会伴侣停录', 40000); check('离会后伴侣停录', true);
  const where = path.resolve((await ipc('meeting-companion:list', { limit: 1 })).root || '');
  check('录音只落在本次临时目录里（收尾随目录一起删）', where.toLowerCase().startsWith((path.resolve(root) + path.sep).toLowerCase()));
}
