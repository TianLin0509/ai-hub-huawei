'use strict';
// 团队 tab v2 同机双实例真实界面体验（2026-12-06）：两台隔离 Hub（甲、乙）+ 假 CodeAgent（tests/fixtures/codeagent-pool-fake），只监听回环。
// 全新数据目录、什么都没配：打开「团队」页就看到自己和默认分身 → 甲点「邀请队友」→ 乙点「加入」粘贴那一行 → 两边立刻看到对方 →
// 甲的会话里跑 hub mate ask → 乙用默认分身起来访会话作答（进主页「团队」目录，不能用 hub 命令）→ 回复自动送回甲发问的会话 →
// 团队页会话行显示「已回复」，点一行跳到主页打开那个会话 → 乙移除甲后甲再问得到「对方已不认你」。1440 / 1280 宽截图。不调用任何模型。
// 用法：node tests/e2e-teammates-pair-cdp.js [--out <截图目录>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pool = require('../core/codeagent-pool');
const { writeProbed } = require('../core/codeagent-model-probe');

const REPO = path.resolve(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mates-e2e-'));
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'artifacts', `teammates-${Date.now()}`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(250); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
function seed(dir, accountId, models) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: models[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models, defaultModel: models[0], source: 'test-fixture' });
}

function makeSide(name) {
  const base = path.join(ROOT, name);
  const side = { name, base, DATA: path.join(base, 'data'), WORK: path.join(base, 'work'), PERSONAL: path.join(base, 'personal'), CONTROL: path.join(base, 'control'), LOG: path.join(base, 'fixture.jsonl'), seq: 0 };
  for (const d of [side.DATA, side.WORK, side.CONTROL]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(side.WORK, '.aiwork-root'), '');
  seed(side.PERSONAL, `${name}-p-fixture`, ['GLM-5.2-WX-Auto']);
  // 个人资料只放一个称呼（不是真人名），对应「个人」页已建档的情形。
  fs.mkdirSync(path.join(side.DATA, 'profile'), { recursive: true });
  const nick = name === 'a' ? '队友甲' : '队友乙';
  fs.writeFileSync(path.join(side.DATA, 'profile', 'profile.json'), JSON.stringify({ v: 1, nickname: nick, identity: { name: nick, workId: '', email: '', dept: '', uid: '', from: 'manual', triedAt: Date.now(), at: Date.now() } }));
  // 不读本机 git 身份，截图里不出现真实姓名。
  fs.writeFileSync(path.join(base, 'gitconfig'), '');
  return side;
}

async function launch(side) {
  side.crewPort = side.crewPort || await freePort(); // 重启沿用同一端口：队友记着的是这个地址
  side.hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: side.DATA, port: await freePort(), windowMode: 'hidden', label: 'mates-' + side.name, extraEnv: {
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_WRITE_PROJECT_SETTINGS: '1', AI_HUB_WORKSPACE_ROOT: side.WORK,
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: side.PERSONAL, CODEAGENT_POOL_FAKE_LOG: side.LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: side.CONTROL,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(side.base, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(side.base, 'claude'), CODEX_HOME: path.join(side.base, 'codex'),
    GIT_CONFIG_GLOBAL: path.join(side.base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    AI_HUB_CREW_PORT: String(side.crewPort), AI_HUB_CREW_HTTP_HOST: '127.0.0.1', AI_HUB_CREW_NO_MODEL: '1',
    // 每次作答先「思考 + 读文件」再回答，用来看团队作答过程的转发（2026-12-08）。
    CODEAGENT_POOL_FAKE_STEPS_MS: '6000', CODEAGENT_POOL_FAKE_STEPS_MATCH: 'e2e-团队页',
  } });
  // connectFirstPage 传 filter 时不轮询（tests/helpers/cdp-client.js），慢机/绿区冷启时主窗口 index.html 可能稍晚出现；这里显式等它就绪。
  side.cdp = await wait(() => (!side.hub.isAlive() ? 'DEAD' : connectFirstPage(side.hub, t => /index\.html/.test(t.url))), 'cdp main page ' + side.name, 30000);
  if (side.cdp === 'DEAD') throw Error(`Hub ${side.name} exited before CDP page ready:\n` + (side.hub.log?.() || []).slice(-20).join('\n'));
  await wait(() => side.cdp.eval('typeof selectSession === "function"'), 'renderer ready ' + side.name);
  side.invoke = (channel, args) => side.cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args || {})})`);
  side.launches = () => fs.existsSync(side.LOG) ? fs.readFileSync(side.LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
  side.received = (sid, needle) => side.launches().filter(v => v.hubSession === sid).some(v => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .some(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle));
  });
  side.hubCmd = async (sid, args, { fail = false } = {}) => {
    await wait(() => fs.existsSync(path.join(side.CONTROL, `${sid}.ready`)), 'fixture ready ' + sid);
    const id = ++side.seq, file = path.join(side.CONTROL, `${sid}.request`), result = path.join(side.CONTROL, `${sid}.${id}.response`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ id, script: 'hub', args })); fs.renameSync(file + '.tmp', file);
    await wait(() => fs.existsSync(result), `hub ${args.join(' ')}`, 240000);
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    if (fail) { assert.notEqual(r.code, 0, r.out); return r.err; }
    assert.equal(r.code, 0, r.err || r.error); return JSON.parse(r.out);
  };
  return side;
}

// 真实鼠标点击：按元素中心坐标派发 mousePressed / mouseReleased。
async function click(side, selector, label) {
  const box = await wait(() => side.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`), 'find ' + (label || selector), 30000);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await side.cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}
async function typeText(side, selector, text) {
  await side.cdp.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await side.cdp.send('Input.insertText', { text });
}
async function shot(side, file, width) {
  await side.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const r = await side.cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ART, file), Buffer.from(r.data, 'base64'));
  // 整页一屏：三块面板本身不出纵向溢出（对话流、左栏目录、右栏内容在各自面板里滚动）。
  const overflow = await side.cdp.eval(`(() => { const el = document.querySelector('#teammates-page .tmx-root'); if (!el) return null; return [el.scrollHeight - el.clientHeight > 2, ...[...el.querySelectorAll(':scope > .tmx-nav, :scope > .tmx-chat, :scope > .tmx-info')].map(c => c.scrollHeight - c.clientHeight > 2)]; })()`);
  return overflow;
}

async function run() {
  fs.mkdirSync(ART, { recursive: true });
  const checks = [];
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  const A = makeSide('a'), B = makeSide('b');
  const accA = pool.addAccount(A.DATA, { note: '队友夹具' });
  seed(pool.accountDir(A.DATA, accA), 'a-fixture', ['GLM-5.2-WX-Auto']);
  try {
    await launch(A); await launch(B);
    for (const s of [A, B]) await s.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // 称呼用「个人」页的设置（不是真人名），对应用户已在个人页填过称呼。
    await A.invoke('profile:set-nickname', { name: '队友甲' }); await B.invoke('profile:set-nickname', { name: '队友乙' });
    for (const [s2, n] of [[A, '队友甲'], [B, '队友乙']]) await wait(async () => (await s2.invoke('teammates:snapshot')).me?.nick === n, 'nickname ' + n, 20000);
    // 1) 开箱即用：入口出现，打开就有自己和默认分身
    for (const s of [A, B]) {
      await wait(() => s.cdp.eval(`(() => { const b = document.getElementById('btn-teammates'); return !!b && !b.hidden && getComputedStyle(b).display !== 'none'; })()`), 'team tab button ' + s.name);
      // 首次启动时别的引导页可能随后打开把团队页顶掉（团队页会自动让开）：页面不在就再点一次入口。
      await wait(async () => {
        const st = await s.cdp.eval(`(() => { const p = document.getElementById('teammates-page'); const card = document.querySelector('#teammates-page .tmx-avcard.static b'); return { open: !!p && !p.hidden, card: !!card && card.textContent.includes('默认分身'), cls: document.body.className }; })()`);
        if (st.open && st.card) return true;
        if (!st.open) { s.lastBodyClass = st.cls; await click(s, '#btn-teammates', '团队入口'); await sleep(1500); }
        return false;
      }, 'default avatar ' + s.name);
    }
    const meName = await A.cdp.eval(`document.querySelector('#teammates-page .tmx-info .tmx-who b')?.textContent || ''`);
    ok('全新数据目录打开团队页：没有队友时落在「我的分身与接待」，右栏是自己，自动有「默认分身」（' + meName + '）', /队友甲/.test(meName));
    await shot(A, '20261208-团队v3-我的分身-无队友-1440.png', 1440);
    const avDir = await A.cdp.eval(`require('electron').ipcRenderer.invoke('teammates:snapshot').then(r => r.me.avatars[0].cwd)`);
    ok('默认分身工作目录是 Hub 专门建的空目录，放在 Hub 数据目录之外（' + avDir + '）', fs.realpathSync.native(avDir).toLowerCase().startsWith(fs.realpathSync.native(A.DATA).toLowerCase() + '-teammate-avatars') && fs.readdirSync(avDir).length === 0 && !avDir.toLowerCase().startsWith(A.DATA.toLowerCase() + path.sep));
    const folders = () => { try { return JSON.parse(fs.readFileSync(path.join(B.DATA, 'sidebar-folders.json'), 'utf8')); } catch { return { folders: [], assignments: {} }; } };
    await wait(() => folders().folders.some(f => f.name === '团队'), '团队目录');
    ok('开了团队功能后主页侧栏自动有「团队」目录', true);
    // 1b) 新建分身弹窗：先填名称，后台刷新（心跳 / 推送）不清空草稿
    await click(A, '[data-act="av-new"]', '新建分身');
    await typeText(A, '[data-slot="av-name"]', '草稿名-不该被清空');
    await A.invoke('teammates:poll-now');
    await A.cdp.eval("require('electron').ipcRenderer.emit('teammates:update', {}, {})");
    await sleep(1500);
    await typeText(A, '[data-slot="av-desc"]', '说明也在');
    const draft = await A.cdp.eval("({ name: document.querySelector('[data-slot=\"av-name\"]')?.value, desc: document.querySelector('[data-slot=\"av-desc\"]')?.value })");
    ok('新建分身先填名称、后台刷新后名称与说明都还在（' + JSON.stringify(draft) + '）', draft.name === '草稿名-不该被清空' && draft.desc === '说明也在');
    await shot(A, '20261206-团队tab-新建分身弹窗-甲-1440.png', 1440);
    await click(A, '[data-act="close"]', '取消');
    // 2) 邀请与加入
    await click(A, '[data-act="invite"]', '邀请队友');
    const line = await wait(() => A.cdp.eval(`document.querySelector('[data-slot="line"]')?.textContent || ''`), 'invite line');
    ok('邀请是一行文字（地址 + 邀请码，30 分钟有效）', !line.includes('\n') && /http:\/\/127\.0\.0\.1:\d+/.test(line) && /邀请码 [A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/.test(line));
    await shot(A, '20261206-团队tab-邀请弹窗-甲-1440.png', 1440);
    await click(A, '[data-act="close"]', '完成');
    await click(B, '[data-act="join"]', '加入');
    await typeText(B, '[data-slot="join"]', line);
    await click(B, '[data-act="join-go"]', '加入确认');
    await wait(() => B.cdp.eval(`[...document.querySelectorAll('.tmx-fname')].some(b => b.textContent.includes('队友甲'))`), 'B sees A');
    await wait(() => A.cdp.eval(`[...document.querySelectorAll('.tmx-fname')].some(b => b.textContent.includes('队友乙'))`), 'A sees B', 15000);
    ok('乙粘贴加入后两边立刻看到对方', true);
    ok('甲这边有一次「新队友」提示', await A.cdp.eval(`document.querySelector('.tmx-bn.b')?.textContent.includes('队友乙') || false`));
    const reuse = await B.invoke('teammates:join', { text: line });
    ok('同一条邀请再用一次被拒（用过即废）', reuse.ok === false && /已被用过/.test(reuse.error));
    // 2026-12-11 起默认分身全开：本用例要验证只读守卫，先把乙的默认分身改成只读
    {
      const avB = (await B.invoke('teammates:snapshot')).me.avatars[0];
      ok('乙的默认分身默认全开', avB.access === 'full');
      const saved = await B.invoke('teammates:avatar-save', { id: avB.id, name: avB.name, desc: avB.desc, access: 'readonly' });
      ok('乙把默认分身改成只读', saved.ok && saved.avatar.access === 'readonly');
    }
    // 3) 甲的会话里发问
    const sessA = await A.invoke('create-session', { kind: 'codeagent', opts: { cwd: A.WORK, title: '甲的发问会话', codeagentAccount: 'pool', codeagentPoolPick: accA } });
    ok('甲建了一个普通 CodeAgent 会话', !!sessA?.id);
    const mates = await wait(async () => { const r = await A.hubCmd(sessA.id, ['mates']); return r.mates.length && r.mates[0].online && r.mates[0].avatars.length ? r : null; }, 'mates online', 120000);
    ok('hub mates 列出队友乙：在线、带分身与一句话说明', mates.mates[0].name.includes('队友乙') && mates.mates[0].avatars[0].name === '默认分身');
    const bId = mates.mates[0].id;
    const asked = await A.hubCmd(sessA.id, ['mate', 'ask', '--to', bId, '--text', 'e2e-问题-端口是多少']);
    ok('hub mate ask 回执：已送达或对方在答', asked.ok && ['delivered', 'answering', 'replied'].includes(asked.state));
    ok('回执即留痕：写明发给谁的哪个分身、编号、状态与原文', /【队友消息】提问已发给队友「队友乙」/.test(asked.trace) && asked.text === 'e2e-问题-端口是多少');
    const visitor = await wait(() => B.launches().find(v => B.received(v.hubSession, 'e2e-问题-端口是多少')), 'B visitor got question', 120000);
    ok('乙这边起了来访会话，收到带来源前缀的提问', B.received(visitor.hubSession, '【队友的提问】') && B.received(visitor.hubSession, '不代表本机用户的授权'));
    // 只读档真实探针（规格修订 5）：取乙这个来访会话实际启动用的 --settings 文件里的守卫 hook，用真实 PowerShell 按 CLI 的方式执行。
    {
      const launch = B.launches().find(v => v.hubSession === visitor.hubSession && Array.isArray(v.args));
      const at = launch ? launch.args.indexOf('--settings') : -1;
      const settingsFile = at >= 0 ? launch.args[at + 1] : path.join(B.DATA, 'codeagent-launch', visitor.hubSession + '.json');
      const hooks = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')).hooks || {};
      const entry = (hooks.PreToolUse || []).find(g => g.matcher === '.*');
      ok('乙的来访会话按只读档启动，--settings 里挂着全工具只读守卫', !!entry);
      const command = entry.hooks[0].command;
      const avDirB = (await B.invoke('teammates:snapshot')).me.avatars[0].cwd;
      fs.writeFileSync(path.join(avDirB, 'e2e-notes.md'), 'ok');
      const bashOuter = require('../core/teammates/visitor-guard').shellOfCommand(command) === 'bash';
      // 裸 bash 在 Windows PowerShell 环境下会命中 WindowsApps/WSL 的 bash.exe，用 core/git-bash 解析完整 Git Bash 路径（与 visitor-guard.js 一致）。
      const probeExe = bashOuter ? (require('../core/git-bash').findGitBash() || 'bash') : 'powershell';
      const probe = (tool, input) => require('child_process').spawnSync(probeExe, bashOuter ? ['-c', command] : ['-NoProfile', '-NonInteractive', '-Command', command],
        { input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: avDirB, hook_event_name: 'PreToolUse' }), encoding: 'utf8', windowsHide: true, timeout: 30000 }).status;
      const verdicts = {
        readOwn: probe('Read', { file_path: path.join(avDirB, 'e2e-notes.md') }),
        identity: probe('Read', { file_path: path.join(B.DATA, 'teammates', 'identity.json') }),
        ssh: probe('Read', { file_path: '~/.ssh/id_rsa' }),
        records: probe('Grep', { pattern: 'x', path: path.join(B.DATA, 'transcripts') }),
        shell: probe('Bash', { command: 'type identity.json' }),
        write: probe('Write', { file_path: path.join(avDirB, 'x.txt'), content: 'x' }),
      };
      ok('真实探针：分身目录内能读；读身份密钥、~/.ssh、会话记录、执行命令、写文件都被拒（' + JSON.stringify(verdicts) + '）',
        verdicts.readOwn === 0 && ['identity', 'ssh', 'records', 'shell', 'write'].every(k => verdicts[k] === 2));
    }
    await wait(() => folders().assignments['session:' + visitor.hubSession], 'visitor in 团队 folder', 20000);
    ok('来访会话放进乙主页的「团队」目录', true);
    await wait(() => A.received(sessA.id, '【队友回复】'), 'reply delivered to A', 120000);
    ok('回复自动送回甲发问的那个会话，标明「队友回复」', A.received(sessA.id, '夹具已收到'));
    const deny = await B.hubCmd(visitor.hubSession, ['mates'], { fail: true });
    ok('来访会话不能使用 hub 命令', /队友来访会话不能使用 hub 命令/.test(deny));
    // 告知也留痕：甲告知 → 进乙同一个来访会话；乙反向问甲一次、告知一次
    const told = await A.hubCmd(sessA.id, ['mate', 'tell', '--to', bId, '--text', 'e2e-告知-明天停电']);
    ok('甲告知：回执已送达并带原文（' + (told.state || told.error) + '）', told.state === 'delivered' && told.text === 'e2e-告知-明天停电');
    await wait(() => B.received(visitor.hubSession, 'e2e-告知-明天停电') && B.received(visitor.hubSession, '【队友的告知】'), 'B got tell', 120000);
    ok('告知落在乙同一个来访会话里（同队友同分身复用）', true);
    // 3b) 杀进程式异常重启乙（只杀这次启动的 Electron 进程树，按 PID）：来访会话文件里权限档与指纹真实落盘；重启后再问仍接回原会话
    const sessFile = path.join(B.DATA, 'sessions', visitor.hubSession + '.json');
    const before = await wait(() => { try { const j = JSON.parse(fs.readFileSync(sessFile, 'utf8')); return j.visitorAccess ? j : null; } catch { return null; } }, 'visitor session file', 30000);
    ok('来访会话文件落盘带权限档与分身指纹（' + before.visitorAccess + '，' + String(before.visitorFp || '').slice(0, 8) + '）', before.visitorAccess === 'readonly' && /^[0-9a-f]{16}$/.test(before.visitorFp || ''));
    // 真机行为：来访会话第一次作答后，CodeAgent 在分身目录里写出只含 model、provider 的 .cac/settings.local.json
    const projSettings = path.join(visitor.cwd, '.cac', 'settings.local.json');
    ok('分身目录里出现 CodeAgent 自己写的项目级设置文件（只含 model、provider）', fs.existsSync(projSettings) && Object.keys(JSON.parse(fs.readFileSync(projSettings, 'utf8'))).join(',') === 'model,provider');
    const launchesBefore = new Set(B.launches().map(v => v.hubSession));
    try { B.cdp?.close?.(); } catch {}
    require('child_process').spawnSync('taskkill', ['/PID', String(B.hub.pid), '/T', '/F'], { windowsHide: true });
    await wait(() => { try { process.kill(B.hub.pid, 0); return false; } catch { return true; } }, 'B killed', 20000);
    B.hub = null;
    await launch(B);
    const afterFile = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    ok('异常重启后会话文件读回：权限档与指纹不变', afterFile.visitorAccess === 'readonly' && afterFile.visitorFp === before.visitorFp);
    const again = await A.hubCmd(sessA.id, ['mate', 'ask', '--to', bId, '--text', 'e2e-重启后再问']);
    ok('乙重启后甲再问：已送达', ['delivered', 'answering', 'replied'].includes(again.state));
    await wait(() => B.received(visitor.hubSession, 'e2e-重启后再问'), 'B visitor after restart', 180000);
    const newSessions = B.launches().map(v => v.hubSession).filter(id => !launchesBefore.has(id) && B.received(id, 'e2e-重启后再问'));
    ok('重启后接回原来访会话作答，没有另起会话', newSessions.length === 0);
    await wait(() => A.received(sessA.id, 'e2e-重启后再问') || A.received(sessA.id, '【队友回复】'), 'A got reply after restart', 120000);
    const sessB = await B.invoke('create-session', { kind: 'codeagent', opts: { cwd: B.WORK, title: '乙的发问会话', codeagentAccount: 'personal' } });
    const aIdForB = (await wait(async () => { const r = await B.hubCmd(sessB.id, ['mates']); return r.mates.find(m => m.online) || null; }, 'B mates', 60000)).id;
    const askedBack = await B.hubCmd(sessB.id, ['mate', 'ask', '--to', aIdForB, '--text', 'e2e-反问-甲你好']);
    ok('乙反向问甲：已送达', ['delivered', 'answering', 'replied'].includes(askedBack.state));
    await B.hubCmd(sessB.id, ['mate', 'tell', '--to', aIdForB, '--text', 'e2e-反向告知']);
    const visitorA = await wait(() => A.launches().find(v => A.received(v.hubSession, 'e2e-反问-甲你好')), 'A visitor', 120000);
    await wait(() => A.received(visitorA.hubSession, 'e2e-反向告知'), 'A got tell', 120000);
    await wait(() => B.received(sessB.id, '【队友回复】'), 'B got reply', 120000);
    ok('双方各一问一告知：两边主页会话都有完整记录（来访会话含来源与原文，发问会话收到回复）', A.received(visitorA.hubSession, '来源：队友「队友乙」的会话「乙的发问会话」'));
    // 4) 团队页 v3：左栏按队友分目录列对话；点开是卡片式对话，底部输入框直接追问
    for (const s2 of [A, B]) if (await s2.cdp.eval(`(document.getElementById('teammates-page') || { hidden: true }).hidden`)) await click(s2, '#btn-teammates', '回到团队页');
    const rowsA = await wait(() => A.cdp.eval(`(() => { const r = [...document.querySelectorAll('#teammates-page .tmx-row[data-conv]')].map(x => (x.querySelector('.tmx-tag')?.textContent || '') + ':' + x.querySelector('.tmx-rt').textContent); return r.some(x => x.startsWith('@:')) && r.some(x => x.startsWith('来问:')) ? r : null; })()`), 'A folder rows', 60000);
    ok('甲左栏「队友乙」目录下：主页会话里 @ 的对话标「@」、乙来问的对话标「来问」（' + rowsA.join('，') + '）', true);
    // 4a) 在团队页直接开新对话：选分身卡片 → 输入框发问 → 回复以卡片显示
    const bOnA = (await A.invoke('teammates:snapshot')).mates[0].id;
    await click(A, `.tmx-row.add[data-new="${bOnA}"]`, '新对话');
    await wait(() => A.cdp.eval(`!!document.querySelector('#teammates-page .tmx-avcard.on') && !!document.querySelector('#teammates-page [data-slot="ask"]')`), 'new conv view');
    await shot(A, '20261208-团队v3-新对话-甲-1440.png', 1440);
    const launchesBefore2 = new Set(B.launches().map(v => v.hubSession));
    await typeText(A, '#teammates-page [data-slot="ask"]', 'e2e-团队页-第一问');
    await click(A, '#teammates-page [data-act="send"]', '发送');
    const pendingSeen = await wait(() => A.cdp.eval(`(() => { const u = [...document.querySelectorAll('#teammates-page .tmx-turn-u .tmx-bubble')].some(b => b.textContent.includes('e2e-团队页-第一问')); return u ? (document.querySelector('#teammates-page .tmx-wait')?.textContent || 'answered') : null; })()`), 'question bubble', 10000);
    ok('点发送立刻出现我的问题气泡和等待状态（' + pendingSeen.trim().slice(0, 40) + '）', true);
    // 作答途中：等待卡片下出现「后台」，步骤里有对方分身在读的文件（默认「过程」档只给文件名）
    const live = await wait(() => A.cdp.eval(`(() => { const bs = document.querySelector('#teammates-page .tmx-wait ~ .tmx-bs'); if (!bs) return null; const t = [...bs.querySelectorAll('.tmx-starget')].map(x => x.textContent); return t.includes('notes.md') ? { summary: bs.querySelector('summary').textContent.trim(), steps: bs.querySelectorAll('.tmx-step').length, think: !!bs.querySelector('.tmx-step.think') } : null; })()`), 'live backstage', 60000);
    ok('作答途中看得到对方分身的过程：' + live.summary + '（思考 + 读文件 notes.md，不带完整路径）', live.steps >= 2 && live.think && /后台/.test(live.summary));
    await click(A, '#teammates-page .tmx-wait ~ .tmx-bs > summary', '展开后台');
    await sleep(300);
    await shot(A, '20261208-团队过程-作答中后台-甲-1440.png', 1440);
    const fullPath = await A.cdp.eval(`document.querySelector('#teammates-page .tmx-steps')?.textContent.includes('teammate-avatars') || false`);
    ok('「过程」档不带对方电脑上的完整路径', !fullPath);
    await wait(() => A.cdp.eval(`(() => { const a = [...document.querySelectorAll('#teammates-page .tmx-turn-a .tmx-answer:not(.live)')]; return a.length >= 1 && !document.querySelector('#teammates-page .tmx-wait'); })()`), 'first answer card', 180000);
    const visit1 = await wait(() => B.launches().find(v => !launchesBefore2.has(v.hubSession) && B.received(v.hubSession, 'e2e-团队页-第一问')), 'B visitor for conv 1', 60000);
    ok('乙为这个新对话新开了一个来访会话', !!visit1);
    const archived = await wait(() => A.cdp.eval(`(() => { const s = [...document.querySelectorAll('#teammates-page .tmx-turn-a .tmx-bs > summary')].map(x => x.textContent); return s.find(x => /作答过程/.test(x)) || null; })()`), 'archived process', 30000);
    ok('答完后回复卡片上留着可展开的「' + archived.trim() + '」', /作答过程 · \d+ 步/.test(archived));
    const doneMarks = await A.cdp.eval(`(() => { const bs = [...document.querySelectorAll('#teammates-page .tmx-turn-a .tmx-bs')].find(b => /作答过程/.test(b.querySelector('summary').textContent)); return bs ? { ok: bs.querySelectorAll('.tmx-smark.ok').length, spin: bs.querySelectorAll('.tmx-spin').length } : null; })()`);
    ok('存档里读文件那一步显示已完成 ✓、没有还在转圈的（' + JSON.stringify(doneMarks) + '）', doneMarks && doneMarks.ok >= 1 && doneMarks.spin === 0);
    await shot(A, '20261208-团队v3-对话-甲-1440.png', 1440);
    await typeText(A, '#teammates-page [data-slot="ask"]', 'e2e-团队页-追问');
    await A.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await A.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await wait(() => A.cdp.eval(`document.querySelectorAll('#teammates-page .tmx-turn-a .tmx-answer:not(.live)').length >= 2 && !document.querySelector('#teammates-page .tmx-wait')`), 'second answer', 180000);
    ok('同一对话里按 Enter 追问：乙接着同一个来访会话作答', B.received(visit1.hubSession, 'e2e-团队页-追问'));
    const statusLine = await A.cdp.eval(`document.querySelector('#teammates-page .tmx-cst')?.textContent || ''`);
    ok('输入框状态行写明对方记得本对话前面的内容（' + statusLine.trim() + '）', /记得本对话/.test(statusLine));
    const overflowA = await shot(A, '20261208-团队v3-对话两轮-甲-1440.png', 1440);
    await shot(A, '20261208-团队v3-对话两轮-甲-1280.png', 1280);
    await A.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    ok('1440 宽三块面板与整页都没有纵向溢出（' + JSON.stringify(overflowA) + '）', Array.isArray(overflowA) && overflowA.every(v => !v));
    // 再开一个新对话：乙另起一个来访会话
    await click(A, '#teammates-page .tmx-chead [data-new]', '标题栏新对话');
    await typeText(A, '#teammates-page [data-slot="ask"]', 'e2e-团队页-第二个对话');
    await click(A, '#teammates-page [data-act="send"]', '发送');
    await wait(() => A.cdp.eval(`[...document.querySelectorAll('#teammates-page .tmx-turn-a .tmx-answer:not(.live)')].length >= 1 && !document.querySelector('#teammates-page .tmx-wait') && [...document.querySelectorAll('#teammates-page .tmx-bubble')].some(b => b.textContent.includes('第二个对话'))`), 'conv 2 answer', 180000);
    const visit2 = await wait(() => B.launches().find(v => B.received(v.hubSession, 'e2e-团队页-第二个对话')), 'B visitor for conv 2', 60000);
    ok('第二个对话：乙另起了一个干净的来访会话', visit2.hubSession !== visit1.hubSession && !B.received(visit2.hubSession, 'e2e-团队页-第一问'));
    const convCount = await A.cdp.eval(`document.querySelectorAll('#teammates-page .tmx-row[data-conv]').length`);
    ok('甲左栏乙目录下现在有 4 个对话（@、来问、两个团队页对话）：' + convCount, convCount === 4);
    // 来问的对话：只读查看，底部是重置话题，没有输入框
    await click(A, '#teammates-page .tmx-row[data-conv^="in-"]', '来问对话');
    await wait(() => A.cdp.eval(`!!document.querySelector('#teammates-page .tmx-rbar [data-act="reset-thread"]') && !document.querySelector('#teammates-page [data-slot="ask"]')`), 'in conv view');
    ok('乙来问甲的对话：显示乙的提问和甲分身的自动作答，底部没有输入框而是「重置话题」', await A.cdp.eval(`[...document.querySelectorAll('#teammates-page .tmx-bubble.in')].some(b => b.textContent.includes('e2e-反问-甲你好'))`));
    await shot(A, '20261208-团队v3-来问-甲-1440.png', 1440);
    // 乙这边：甲目录下有来问的对话；「我的分身与接待」
    await wait(() => B.cdp.eval(`document.querySelectorAll('#teammates-page .tmx-row[data-conv^="in-"]').length >= 2`), 'B in rows', 30000);
    await click(B, '#teammates-page .tmx-row[data-conv^="in-"]', '乙看来问');
    await shot(B, '20261208-团队v3-乙-来问-1440.png', 1440);
    await click(B, '#teammates-page [data-act="me"]', '我的分身与接待');
    await shot(B, '20261208-团队v3-乙-我的分身-1440.png', 1440);
    // 主页 @ 发出的对话：点「回到原会话」跳到主页那个会话
    await click(A, '#teammates-page .tmx-row[data-conv^="at-"]', '@ 对话');
    await click(A, '#teammates-page .tmx-chead [data-open-session]', '回到原会话');
    await wait(() => A.cdp.eval(`document.getElementById('teammates-page').hidden && !!document.querySelector('.session-item.selected')`), 'jump to home', 15000);
    ok('主页 @ 发出的对话点「回到原会话」跳到主页并打开那个会话', true);
    await shot(A, '20261208-主页-甲-收到队友回复-1440.png', 1440);
    // 4b) 暗色主题与宽栏截图
    for (const st of [A]) {
      if (await st.cdp.eval("document.getElementById('teammates-page').hidden")) await click(st, '#btn-teammates', '回到团队页');
      const origTheme = await st.cdp.eval("document.documentElement.getAttribute('data-theme') || ''");
      await st.cdp.eval("document.documentElement.setAttribute('data-theme', 'dark')");
      await shot(st, '20261208-团队v3-甲-暗色-1440.png', 1440);
      await st.cdp.eval('document.documentElement.setAttribute("data-theme", ' + JSON.stringify(origTheme) + ')');
      const pinned = await st.cdp.eval("!!document.getElementById('rail-pin')");
      if (pinned) { await click(st, '#rail-pin', '收起左栏'); await sleep(800); await shot(st, '20261208-团队v3-甲-收起左栏-1440.png', 1440); await click(st, '#rail-pin', '还原'); await sleep(1200); }
      const geo = await st.cdp.eval("(() => { const app = document.querySelector('.app-container'); const r = document.getElementById('scene-rail').getBoundingClientRect(); const p = document.getElementById('teammates-page').getBoundingClientRect(); const pinned = !app || app.classList.contains('rail-pinned'); return { pinned, railRight: Math.round(r.right), pageLeft: Math.round(p.left) }; })()");
      ok('左栏收起 / 固定切换后，团队页贴在可见左栏右侧、不被压住（' + JSON.stringify(geo) + '）', geo.pageLeft + 1 >= (geo.pinned ? geo.railRight : 0) && geo.pageLeft <= (geo.pinned ? geo.railRight + 2 : 20));
    }
    // 5) 移除立即生效
    const aId = (await B.invoke('teammates:snapshot')).mates[0].id;
    const rm = await B.invoke('teammates:remove', { id: aId });
    ok('乙移除甲', rm.ok);
    const after = await A.hubCmd(sessA.id, ['mate', 'ask', '--to', bId, '--text', 'e2e-移除后再问']);
    ok('移除后甲再问：对方已不认你，乙不起会话', after.state === 'not-mate' && !B.launches().some(v => B.received(v.hubSession, 'e2e-移除后再问')));
    fs.writeFileSync(path.join(ART, '20261206-teammates-pair-e2e.json'), JSON.stringify({ ok: true, checks, root: ROOT }, null, 2));
    console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    for (const s of [A, B]) try { fs.writeFileSync(path.join(ART, `20261206-teammates-hub-log-${s.name}.txt`), (s.hub?.log?.() || []).join('\n') + '\nbodyClass=' + (s.lastBodyClass || '')); } catch {}
    for (const s of [A, B]) try { const r = await s.cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(ART, `20261206-teammates-fail-${s.name}.png`), Buffer.from(r.data, 'base64')); } catch {}
    throw error;
  } finally {
    for (const s of [A, B]) { try { s.cdp?.close?.(); } catch {} if (s.hub) await gracefulQuit(s.hub).catch(() => {}); }
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261206-teammates-pair-e2e.json'), JSON.stringify({ ok: false, error: String(error.stack || error), root: ROOT }, null, 2)); process.exit(1); });
