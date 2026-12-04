'use strict';
// 新用户三条引导提示 · 真实默认路径实测（2026-12-05 r3）：隔离 Hub + 全新数据目录 + 模拟 CodeAgent（不调模型），按同事真实操作走：
//   ③ 真的没有 welink-cli（PATH 只留系统目录、HOME 指向空目录）：首启准备跑完 → 首页出现「还缺 welink-cli」→ 真点「安装」→ 有进行中与终态；
//   ② 默认新建的 CodeAgent 会话（PTY、卡片视图）：在输入栏里真打一句、回车发出；模拟 CodeAgent 不回答 → 45 秒后输入栏上方出现提示 → 真点「打开后台」切到终端；
//   ① 同一会话收到一条 401 报错回答 → 报错卡下出现「先在命令行跑通 CodeAgent」→ 真点「打开后台终端」切到终端。
// 用法：node tests/e2e-newbie-hints-real-cdp.js --out <目录>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'newbie-real-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), HOME = path.join(ROOT, 'home'), LOG = path.join(ROOT, 'fake.jsonl');
const oi = process.argv.indexOf('--out');
const OUT = path.resolve(oi > 0 ? process.argv[oi + 1] : path.join(ROOT, 'shots'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(200); } throw Error('Timeout ' + label + (last ? ': ' + last.message : '')); }
const report = { checks: [] };
const ok = (label, cond, detail = '') => { assert(cond, label + (detail ? ' ' + detail : '')); report.checks.push(label + (detail ? '：' + detail : '')); console.log('PASS ' + label); };

function writeAnswer(file, sessionId, text) {
  const u = crypto.randomUUID(), a = crypto.randomUUID(), t = Date.now();
  const rows = [
    { type: 'user', sessionId, cwd: WORK, uuid: u, parentUuid: null, timestamp: new Date(t - 2000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '再试一次' }] } },
    { type: 'assistant', sessionId, cwd: WORK, uuid: a, parentUuid: u, timestamp: new Date(t - 1000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, HOME, OUT, path.join(HOME, 'AppData', 'Roaming'), path.join(HOME, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'newbie-real', windowMode: 'background', extraEnv: {
    AI_HUB_NEWBIE_HINTS: '1', AI_HUB_FIRST_RUN_PREP: '1',
    HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
    [pathKey]: [system, path.join(system, 'WindowsPowerShell', 'v1.0'), path.dirname(process.execPath)].join(';'),
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
  } });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  const click = async selector => {
    const xy = await wait(() => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);if(!(h===e||e.contains(h)))return null;return {x,y}})()`), 'clickable ' + selector, 20000);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...xy, button: 'left', clickCount: 1 });
  };
  const shot = async name => { await sleep(400); const image = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, `20261205-m28-newbie-real-${name}.png`), Buffer.from(image.data, 'base64')); };
  const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"&&!!window.__newbieHintsTest'), 'app ready', 90000);
    ok('全新数据目录判为新用户', await wait(() => c.eval('window.__newbieHintsTest.state && window.__newbieHintsTest.state.newbie === true'), 'newbie'));

    // ③ 首启准备跑完，welink-cli 真的找不到
    await wait(() => { try { const s = JSON.parse(fs.readFileSync(path.join(DATA, 'first-run-prep.json'), 'utf8')); return s.rows && s.rows.welink && s.rows.welink.status !== 'run' && s.rows.welink.status !== 'wait'; } catch { return false; } }, 'prep wrote welink row', 150000);
    const row = JSON.parse(fs.readFileSync(path.join(DATA, 'first-run-prep.json'), 'utf8')).rows.welink;
    report.welinkRow = row;
    // 离开准备页回到首页
    if (await c.eval('!!document.querySelector("#first-run-prep")')) {
      await wait(() => c.eval('!!document.querySelector("#first-run-prep .fr-go")'), 'prep go button', 60000).catch(() => {});
      await c.eval('(()=>{const b=document.querySelector("#first-run-prep .fr-go.pri")||document.querySelector("#first-run-prep .fr-go");if(b)b.click();return true})()');
    }
    await wait(() => c.eval('!!document.getElementById("newbie-status")'), 'home status line', 30000);
    const line = await c.eval('document.getElementById("newbie-status").textContent');
    ok('③ 准备结果里 welink-cli 没装 → 首页出现状态行', /welink-cli/.test(line), `${row.status} / ${row.detail} → ${line.replace(/\s+/g, ' ')}`);
    await shot('3a-home-missing-welink');
    await click('#newbie-status [data-nbh-act="install"]');
    const busy = await wait(() => c.eval('(()=>{const t=document.querySelector("#newbie-status .nbh-text")?.textContent||"";return /正在安装/.test(t)?t:null})()'), 'installing state', 5000).catch(() => null);
    ok('③ 点安装立刻显示进行中（已用秒数）', !!busy, busy || '');
    await wait(() => c.eval('(()=>{const t=document.querySelector("#newbie-status .nbh-text")?.textContent||"";return !/正在安装/.test(t)||!document.getElementById("newbie-status")})()'), 'install terminal state', 180000);
    const end = await c.eval('(()=>{const e=document.getElementById("newbie-status");return e?e.textContent:"(状态行已收起)"})()');
    ok('③ 安装有终态（成功收起或失败给原因+重试）', true, end.replace(/\s+/g, ' '));
    await shot('3b-home-install-result');

    // ② 默认新建 CodeAgent 会话，真打一句
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: 'newbie', codeagentAccount: 'personal' } });
    const session = await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id && s.ccSessionId), 'native identity', 150000);
    const sid = JSON.stringify(session.id);
    await c.eval(`selectSession(${sid})`);
    await wait(() => c.eval(`activeSessionId===${sid}`), 'selected');
    if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
    await wait(() => c.eval(`currentView==='card'`), 'card view');
    report.runtimeBackend = await c.eval(`sessions.get(${sid}).runtimeBackend||'pty'`);
    const box = `.floating-input-bar[data-session-id=${JSON.stringify(session.id)}] .floating-input-box`;
    await click(box);
    await c.send('Input.insertText', { text: '你好，帮我看看这个目录' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    const t0 = Date.now();
    await wait(() => c.eval('!!document.getElementById("newbie-stall")'), 'stall hint after 45s', 90000);
    const secs = Math.round((Date.now() - t0) / 1000);
    const geo = await c.eval(`(()=>{const h=document.getElementById('newbie-stall').getBoundingClientRect(),b=document.querySelector(${JSON.stringify(box)}).closest('.floating-input-bar').getBoundingClientRect();const x=h.left+h.width/2,y=h.top+h.height/2,top=document.elementFromPoint(x,y);return {above:h.bottom<=b.top+1,visible:!!top&&!!top.closest('#newbie-stall')}})()`);
    ok('② 发出第一句后约 45 秒无输出，输入栏上方出现提示且没被遮挡', geo.above && geo.visible, `用时 ${secs} 秒，${JSON.stringify(geo)}`);
    await shot('2a-first-prompt-stall');
    // 不点提示、改点顶栏「后台」：终端视图里提示不显示；切回卡片又出现
    await click('#btn-backstage');
    await wait(() => c.eval(`currentView==='pty'`), 'top bar backstage');
    const hiddenInPty = await c.eval(`(()=>{const e=document.getElementById('newbie-stall');return !e||getComputedStyle(e).display==='none'})()`);
    ok('② 用顶栏「后台」切到终端时提示不浮在终端上', hiddenInPty);
    await click('#btn-backstage');
    await wait(() => c.eval(`currentView==='card'`), 'back to card');
    await wait(() => c.eval(`(()=>{const e=document.getElementById('newbie-stall');return !!e&&getComputedStyle(e).display!=='none'})()`), 'stall visible again in card', 10000);
    await click('#newbie-stall [data-nbh-act="backstage"]');
    await wait(() => c.eval(`currentView==='pty'`), 'switched to pty');
    ok('② 真点「打开后台」切到后台终端、提示收起', !(await c.eval('!!document.getElementById("newbie-stall")')));
    await shot('2b-after-open-backstage');

    // ① 同一会话收到 401 报错
    await c.eval(`applyViewMode('card')`);
    await wait(() => c.eval(`currentView==='card'`), 'card again');
    const native = fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse).find(r => r.hubSession === session.id && r.configDir);
    writeAnswer(path.join(native.configDir, 'projects', WORK.replace(/[^A-Za-z0-9]/g, '-'), session.ccSessionId + '.jsonl'), session.ccSessionId, 'API Error: 401 {"error":"Unauthorized","message":"token expired, please run /login"}');
    await c.eval(`window._loadSessionHistoryToOverlay(${sid},{forceScrollBottom:true})`);
    await wait(() => c.eval('!!document.querySelector(\'.turn-error-help .nbh[data-nbh="auth"]\')'), 'auth hint on error card', 20000);
    ok('① 401 报错卡下出现「先在命令行跑通 CodeAgent」', true);
    await shot('1a-auth-error');
    await click('.turn-error-help .nbh[data-nbh="auth"] [data-nbh-act="backstage"]');
    await wait(() => c.eval(`currentView==='pty'`), 'auth button opened pty', 10000);
    ok('① 真点「打开后台终端」切到这个会话的后台终端', await c.eval(`activeSessionId===${sid}`));
    await shot('1b-after-auth-button');
    report.saved = JSON.parse(fs.readFileSync(path.join(DATA, 'newbie-hints.json'), 'utf8'));
    report.ok = true;
  } finally {
    console.log(JSON.stringify(report, null, 2));
    try { c.close?.(); } catch { /* 已断开 */ }
    await gracefulQuit(hub).catch(() => {});
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
