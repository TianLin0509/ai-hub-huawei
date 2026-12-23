'use strict';
// #157 真实界面走查：隔离 Hub（后台窗口）+ 模拟 CodeAgent，不调模型。
//   建一个卡片模式 CodeAgent 会话（思考强度 high，个人账号）→ 聊一句绑上对话号 → 侧栏右键它 → 看到「改用终端模式继续」且悬停有差异清单
//   → 点击 → 同一会话原地改成终端模式，用 --resume 接着原对话号，不新建会话（#3050）。
// 用法：node tests/e2e-rsi-codeagent-lite-to-terminal-cdp.js   截图目录用 HUB_E2E_ARTIFACT_DIR 指定
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const REPO = path.resolve(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-to-term-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal'), LOG = path.join(ROOT, 'fake.jsonl');
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const REPLY = path.join(ROOT, 'reply.txt');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function wait(fn, label, timeout = 60000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(150); } throw Error('Timeout ' + label + (last ? ': ' + last.message : '')); }
function ok(label, condition = true, detail = '') { assert(condition, label + (detail ? ' ' + detail : '')); console.log('PASS ' + label + (detail ? ' ' + detail : '')); }

// 替身入口（同 tests/e2e-codeagent-lite-slash-cdp.js）：serve 交给假 serve，其余（--version、终端会话）交给号池替身。
function writeStandIn(root) {
  const dir = path.join(root, 'standin');
  fs.mkdirSync(dir, { recursive: true });
  const providers = path.join(dir, 'providers.json');
  fs.writeFileSync(providers, JSON.stringify({ providers: [{ id: 'w3', status: 'available',
    models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  const js = path.join(dir, 'codeagent-standin-lite.js');
  fs.writeFileSync(js, `'use strict';
if (process.argv[2] === 'serve') {
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROVIDERS = ${JSON.stringify(providers)};
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else {
  require(${JSON.stringify(path.join(__dirname, 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const cmd = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(cmd, `@echo off
"${process.execPath}" "${js}" %*
`);
  return cmd;
}

async function run() {
  for (const dir of [DATA, WORK, PERSONAL, OUT]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(REPLY, '好的，这是第一轮的回答。');
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(PERSONAL, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'fixture', expiresAt: Date.now() + 72 * 3600e3 } }));
  fs.writeFileSync(path.join(PERSONAL, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'lite-to-term', windowMode: 'background', extraEnv: {
    // 假 serve 收到「长回答验收」时按真 CodeAgent 的样子写会话记录（改终端要严格接着原对话，找得到记录才切）。
    SERVE_FAKE_REPLY_FILE: REPLY,
    AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: writeStandIn(ROOT), AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  } });
  const c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
  const center = selector => wait(() => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();if(!r.width)return null;return {x:r.left+r.width/2,y:r.top+r.height/2}})()`), 'visible ' + selector);
  const mouse = async (xy, button, types) => { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...xy }); for (const type of types) await c.send('Input.dispatchMouseEvent', { type, ...xy, button, clickCount: 1 }); };
  const shot = async name => { await sleep(400); const image = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(OUT, `20261206-rsi-r4-157-${name}.png`); fs.writeFileSync(file, Buffer.from(image.data, 'base64')); console.log('SHOT ' + file); };
  try {
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => c.eval('document.readyState==="complete"&&typeof selectSession==="function"&&!!window.__liteToTerminal'), 'app ready');
    const invoke = (channel, payload) => c.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(payload)})`);
    // 用户在启动中心勾过并记住了「只允许改工作目录内的文件」
    await c.eval(`localStorage.setItem('hub.launch.workspaceGuard.v1','1')`);
    const created = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: 'card one', codeagentAccount: 'personal', codeagentRunMode: 'serve', explicitCodeagentLite: true, effort: 'high' } });
    ok('建会话请求成功', !!created?.id, JSON.stringify(created).slice(0, 200));
    let card = await wait(async () => (await invoke('get-sessions')).find(s => s.id === created.id && s.codeagentRunMode === 'serve'), 'card session ready', 60000);
    ok('建出卡片模式会话', card.codeagentRunMode === 'serve', JSON.stringify({ runMode: card.codeagentRunMode, effort: card.effort, cwd: card.cwd }));
    const sid = JSON.stringify(card.id);
    // 先在卡片里聊一句，让会话绑上对话号（#3050：改终端后要接着这个号）
    await invoke('session:send-prompt', { sessionId: card.id, text: '长回答验收 hello', clientSubmissionId: 'lt-' + Date.now(), waitForCliReady: true }).catch(() => null);
    const boundCard = await wait(async () => (await invoke('get-sessions')).find(s => s.id === card.id && s.ccSessionId), 'card bound', 30000).catch(() => null);
    if (boundCard) card.ccSessionId = boundCard.ccSessionId;
    await c.eval(`selectSession(${sid})`);
    await wait(() => c.eval(`activeSessionId===${sid}`), 'selected card');
    const row = `.session-item[data-session-id=${sid}]`;
    const xy = await center(row);
    await mouse(xy, 'right', ['mousePressed', 'mouseReleased']);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...xy, button: 'right', clickCount: 1 }).catch(() => {});
    await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(row)});e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${xy.x},clientY:${xy.y},button:2}));})()`).catch(() => {});
    const item = '#context-menu [data-action="lite-to-terminal"]';
    const info = await wait(() => c.eval(`(()=>{const m=document.getElementById('context-menu');const e=document.querySelector(${JSON.stringify(item)});if(!m||m.style.display!=='block'||!e)return null;const r=e.getBoundingClientRect();return {w:r.width,text:e.textContent,title:e.title,disabled:e.disabled}})()`), 'context menu open');
    ok('右键菜单里看得到「改用终端模式继续」', info.w > 0 && info.text === '改用终端模式继续' && !info.disabled, JSON.stringify({ w: info.w, text: info.text }));
    ok('悬停说明讲清是接着原对话、并带卡片模式不支持清单', /接着原来的对话继续/.test(info.title) && /卡片模式不支持：/.test(info.title), info.title.replace(/\n/g, ' | '));
    await shot('1-右键菜单');
    const bound = card.ccSessionId || null;
    const before = new Set((await invoke('get-sessions')).map(s => s.id));
    await mouse(await center(item), 'left', ['mousePressed', 'mouseReleased']);
    await sleep(1500);
    console.log('AFTER-CLICK ' + JSON.stringify(await c.eval(`(()=>({busy:window.__liteToTerminal.busy(),toasts:[...document.querySelectorAll('[class*=toast]')].map(e=>e.textContent.trim()).filter(Boolean).slice(-4),menu:document.getElementById('context-menu').style.display}))()`)));
    // #3050：原地改成终端（同一会话），不新建；已绑定的对话号原样接着用
    const same = await wait(async () => (await invoke('get-sessions')).find(s => s.id === card.id && s.codeagentRunMode !== 'serve' && s.runtimeBackend !== 'acp' && s.status !== 'dormant'), 'same session now terminal', 90000).catch(async error => {
      console.log('LIST ' + JSON.stringify((await invoke('get-sessions')).map(s => ({ id: s.id, kind: s.kind, mode: s.codeagentRunMode, status: s.status }))));
      console.log('TOASTS ' + JSON.stringify(await c.eval(`[...document.querySelectorAll('[class*=toast]')].map(e=>e.textContent.trim()).filter(Boolean).slice(-4)`)));
      throw error;
    });
    const all = await invoke('get-sessions');
    ok('没有新建会话', !all.some(s => !before.has(s.id)), JSON.stringify(all.map(s => s.id)));
    ok('同一会话改成终端模式', same.codeagentRunMode !== 'serve' && same.runtimeBackend !== 'acp', JSON.stringify({ mode: same.codeagentRunMode || '(未写=终端)', backend: same.runtimeBackend || '(无=PTY)' }));
    ok('沿用工作目录', path.resolve(same.cwd || '') === path.resolve(WORK), same.cwd);
    ok('沿用个人账号（不是号池）', !same.codeagentPoolAccount, String(same.codeagentPoolAccount || 'personal'));
    ok('切换前卡片已绑上对话号', !!bound, String(bound));
    {
      const readLaunches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => Array.isArray(r.args) && !r.probe) : [];
      const hit = r => r.args.includes('--resume') && r.args[r.args.indexOf('--resume') + 1] === bound;
      // 会话记录先翻成终端、CLI 进程稍后才起：等它真起来再核参数（机器忙时要几秒）。
      await wait(() => readLaunches().some(hit), 'terminal launched', 30000).catch(() => null);
      const launches = readLaunches();
      const resumed = launches.some(hit);
      ok('终端用 --resume 接着原对话号', resumed, JSON.stringify({ bound, args: launches.map(r => r.args.join(' ')).slice(-3) }));
    }
    ok('仍停在这个会话', await c.eval(`activeSessionId===${sid}`));
    await shot('2-原地改成终端');
    // 改成终端模式后：右键它不显示这一项
    const xy2 = await center(row);
    await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(row)});e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:${xy2.x},clientY:${xy2.y},button:2}));})()`);
    const hidden = await wait(() => c.eval(`(()=>{const m=document.getElementById('context-menu');const e=document.querySelector(${JSON.stringify(item)});return m.style.display==='block'?{d:e.style.display}:null})()`), 'menu on terminal session');
    ok('终端模式会话的右键菜单不显示这一项', hidden.d === 'none');
    console.log('ALL PASS');
  } finally {
    await gracefulQuit(hub).catch(error => console.error('quit:', error.message));
  }
}
run().then(() => process.exit(process.exitCode || 0), error => { console.error('FAIL', error && error.stack || error); process.exit(1); });
