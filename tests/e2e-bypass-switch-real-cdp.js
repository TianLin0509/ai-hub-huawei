'use strict';
// P1（2026-12-10）Claude 卡片会话切「完全放行」真机复测：隔离 Hub（隐藏窗口、全新数据目录、独立 CDP 端口）+ 本机真 Claude Code，
// 模型接口用进程内的假 Anthropic 接口（只回 OWN_ANS_85，不花钱、不需要 Key）。每轮：
//   全新用户 → 设置「自有 API」配好假接口 → 启动中心新建 Claude 会话（新用户默认权限是「默认」，即不带放开参数启动）→ 发一句拿到回答
//   → 输入框「权限」选择框点「完全放行」→ 确认 → 看按钮「正在重启以切换…」→ 有终态 → 引擎回报完全放行、原生会话编号不变 → 再发一句接着聊
//   → 切回「默认」（当场切）→ 建一个组队成员会话，切完全放行被拒、引擎档不变。
// 用法：node tests/e2e-bypass-switch-real-cdp.js [--repeat 3] [--out <目录>]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const REPEAT = Math.max(1, Number(opt('repeat')) || 1);
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const out = path.resolve(opt('out') || 'artifacts/bypass-switch-real');
const FAKE_KEY = 'e2e-fake-local-key-0000';
const MODEL = 'fake-model';

function freePort() {
  return new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => {
    const port = server.address().port; server.close(() => resolve(port));
  }); });
}
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) { if (dir && fs.existsSync(path.join(dir, name + ext))) return dir; }
  }
  return null;
}
// 假 Anthropic 接口：/v1/messages（流式 / 非流式）回 OWN_ANS_85；其余 404。
function fakeAnthropic(port) {
  const reply = 'OWN_ANS_85';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const p = req.url.split('?')[0];
      if (req.method === 'POST' && /\/v1\/messages\/count_tokens$/.test(p)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":10}'); }
      if (req.method === 'POST' && /\/v1\/messages$/.test(p)) {
        let j = {}; try { j = JSON.parse(body); } catch { /* 空 */ }
        const model = j.model || MODEL;
        if (!j.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 } }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('message_start', { message: { id: 'msg_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
        ev('message_stop', {});
        return res.end();
      }
      res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"type":"not_found_error","message":"Not Found"}}');
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function runOnce(index, base) {
  const run = { index, ok: false, step: 'launch', checks: [], screenshots: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bypass-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude');
  for (const dir of [home, data, claudeDir, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  // Claude Code 自己的首次引导（选主题、信任目录、完全放行的确认）和这次要测的无关，预先跳过。
  fs.writeFileSync(path.join(claudeDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const cliDirs = ['claude', 'node'].map(whichDir);
  assert.ok(cliDirs.every(Boolean), 'claude and node must be installed');
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', AI_HUB_DSH_CLI_ROOT: '' };
  let hub, cdp;
  const check = (name, value) => { run.checks.push({ name, ok: !!value }); assert.ok(value, name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(150); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden control '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function fill(name, text) {
    const sel = `#company-api-dialog form [name="${name}"]`;
    await click(sel);
    await cdp.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.select();})()`);
    await cdp.send('Input.insertText', { text });
  }
  async function shot(name) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `${stamp}-bypass-r${index}-${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    run.screenshots.push(file);
  }
  const sessionInfo = id => cdp.eval(`require('electron').ipcRenderer.invoke('get-sessions').then(list=>{const s=list.find(x=>x.id===${JSON.stringify(id)});return s?{id:s.id,kind:s.kind,runtimeBackend:s.runtimeBackend||'',permissionMode:s.permissionMode||'',engineMode:s.nativeRuntime?.permissionMode||'',bypassAvailable:s.nativeRuntime?.bypassAvailable,connection:s.nativeRuntime?.connection||'',ccSessionId:s.ccSessionId||'',status:s.status||''}:null})`);
  const answers = () => cdp.eval('(document.querySelector("#terminal-panel")?.innerText.match(/OWN_ANS_85/g)||[]).length');
  async function send(text) {
    const before = await answers();
    await click('#terminal-panel .floating-input-box');
    await cdp.send('Input.insertText', { text });
    const t0 = Date.now();
    await click('#terminal-panel .floating-input-send');
    await until(`(document.querySelector("#terminal-panel")?.innerText.match(/OWN_ANS_85/g)||[]).length > ${before}`, 'answer to: ' + text, 120000);
    return Math.round((Date.now() - t0) / 100) / 10;
  }
  // 点「权限」选择框里的一档；完全放行有一次风险确认。返回 { result, seconds, labels }（labels：切换期间按钮上出现过的字）。
  async function switchTo(mode) {
    await cdp.eval('window.__hubLastPermissionSwitch = null');
    await click('#terminal-panel .composer-permission');
    await until('!document.querySelector("#terminal-panel .composer-permission-popover").hidden', 'permission menu', 5000);
    await click(`#terminal-panel .composer-permission-popover .cs-item[data-mode="${mode}"]`);
    if (mode === 'bypassPermissions' && await cdp.eval('!!document.querySelector("#terminal-panel .composer-permission-popover .cs-go[data-go]")')) {
      await click('#terminal-panel .composer-permission-popover .cs-go[data-go="bypassPermissions"]');
    }
    const t0 = Date.now();
    const labels = new Set();
    let result = null;
    while (Date.now() - t0 < 120000 && !result) {
      const label = await cdp.eval('document.querySelector(".composer-permission")?.textContent || ""').catch(() => '');
      if (label) labels.add(label);
      result = await cdp.eval('window.__hubLastPermissionSwitch').catch(() => null);
      if (!result) await sleep(100);
    }
    return { result, seconds: Math.round((Date.now() - t0) / 100) / 10, labels: [...labels] };
  }
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'bypass-switch', windowMode: 'hidden', extraEnv: env,
      ...(process.env.HUB_E2E_EXE ? { executablePath: process.env.HUB_E2E_EXE } : {}) });
    for (const end = Date.now() + 90000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    run.step = 'own-api';
    await until('!!document.getElementById("btn-options") && !!window.__companyApiOpen', 'hub ready', 60000);
    await sleep(1500);
    await cdp.eval('window.__companyApiOpen && window.__companyApiOpen()');
    await until('!!document.querySelector("#company-api-dialog")', 'dialog', 10000);
    await click('#company-api-dialog [data-api-kind="claude"]');
    await until(`document.querySelector('#company-api-dialog [data-api-kind="claude"]')?.getAttribute('aria-pressed')==='true'`, 'tool tab');
    if (!await cdp.eval('!!document.querySelector("#company-api-dialog form[data-api-form] [name=baseURL]")')) await click('#company-api-dialog [data-api-mode="own"]');
    await until('!!document.querySelector("#company-api-dialog form[data-api-form] [name=baseURL]")', 'own form');
    await fill('baseURL', base); await fill('apiKey', FAKE_KEY); await fill('model', MODEL);
    await click('#company-api-dialog [type="submit"]');
    await until('/已保存/.test(document.querySelector("#company-api-dialog form [role=status]")?.textContent||"")', 'saved', 60000);
    await click('#company-api-dialog [data-api-action="close"]');
    await sleep(500);
    if (await cdp.eval('!!document.getElementById("config-modal") && !document.getElementById("config-modal").classList.contains("hidden")')) await click('#config-close');
    await sleep(500);

    run.step = 'new-session';
    for (let i = 0; i < 4; i++) {
      await click('#btn-new');
      try { await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center', 5000); break; }
      catch (error) { if (i === 3) throw error; }
    }
    await until(`document.querySelector('.new-session-option[data-kind="claude"]')?.dataset.installed === '1'`, 'claude detected', 30000);
    await click('.new-session-option[data-kind="claude"]');
    await until('!!document.querySelector("#new-session-model-cards .session-model-card[aria-checked=true]")', 'model card', 20000);
    run.launchPermission = await cdp.eval('document.getElementById("new-session-permission")?.value || ""');
    await click('#new-session-submit');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display === "none"', 'session created', 60000);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'composer visible', 60000);
    const sid = await cdp.eval('window.__hubActiveSessionId ? window.__hubActiveSessionId() : (document.querySelector(".session-item.active")?.dataset.sessionId || document.querySelector("[data-session-id].active")?.dataset.sessionId || "")');
    run.sessionId = sid;
    await sleep(2000);
    run.step = 'first-message';
    run.firstAnswerSeconds = await send('第一句：请回复 OWN_ANS_ 加 37+48 的结果。');
    const before = await sessionInfo(sid);
    run.before = before;
    check('卡片方式（结构化）Claude 会话：' + JSON.stringify(before), before?.runtimeBackend === 'claude-stream-json');
    check('新用户默认不是完全放行（引擎回报 ' + before?.engineMode + '）', before?.engineMode && before.engineMode !== 'bypassPermissions');
    await shot('01-before');

    run.step = 'to-bypass';
    const up = await switchTo('bypassPermissions');
    run.toBypass = { ok: up.result?.ok, route: up.result?.route, error: up.result?.error || '', message: up.result?.message || '', seconds: up.seconds, labels: up.labels };
    await shot('02-bypass-result');
    check('切到完全放行成功：' + JSON.stringify(run.toBypass), up.result?.ok === true);
    check('按钮显示过「正在重启以切换…」', up.labels.some(t => t.includes('正在重启以切换')));
    await until(`require('electron').ipcRenderer.invoke('get-sessions').then(l=>{const s=l.find(x=>x.id===${JSON.stringify(sid)});return s&&s.nativeRuntime&&s.nativeRuntime.connection==='connected'})`, 'reconnected', 60000);
    const after = await sessionInfo(sid);
    run.after = after;
    check('引擎回报完全放行', after?.engineMode === 'bypassPermissions');
    check('原生会话编号不变（按原会话恢复）', !!before.ccSessionId && after?.ccSessionId === before.ccSessionId);
    run.step = 'second-message';
    run.secondAnswerSeconds = await send('第二句：再回复一次同样的内容。');
    check('第一句仍在界面上（聊天记录接着用）', await cdp.eval('document.querySelector("#terminal-panel")?.innerText.includes("第一句")'));
    await shot('03-after-bypass-chat');

    run.step = 'back-to-default';
    const down = await switchTo('default');
    run.toDefault = { ok: down.result?.ok, route: down.result?.route, error: down.result?.error || '', message: down.result?.message || '', seconds: down.seconds };
    check('切回默认成功：' + JSON.stringify(run.toDefault), down.result?.ok === true);
    const back = await sessionInfo(sid);
    check('引擎回报默认', back?.engineMode === 'default');
    run.step = 'bypass-again-live';
    // 这次进程启动时就带着完全放行：再切到完全放行当场切，不用重启。
    const again = await switchTo('bypassPermissions');
    run.bypassAgain = { ok: again.result?.ok, route: again.result?.route, seconds: again.seconds };
    check('同一进程再切回完全放行当场切成：' + JSON.stringify(run.bypassAgain), again.result?.ok === true && again.result?.route === 'live-claude');
    await shot('04-back');

    run.step = 'guarded';
    const member = await cdp.eval(`require('electron').ipcRenderer.invoke('create-session', { kind: 'claude', opts: { hubTeamMember: true, title: 'e2e 组员', permissionMode: 'default' } }).then(s => s && s.id)`);
    run.memberId = member;
    check('组员会话建成', !!member);
    await until(`require('electron').ipcRenderer.invoke('get-sessions').then(l=>{const s=l.find(x=>x.id===${JSON.stringify(member)});return s&&s.nativeRuntime&&s.nativeRuntime.connection==='connected'})`, 'member connected', 90000).catch(() => {});
    const m0 = await sessionInfo(member);
    const refused = await cdp.eval(`require('electron').ipcRenderer.invoke('session:set-permission-mode', { sessionId: ${JSON.stringify(member)}, mode: 'bypassPermissions' })`);
    await sleep(1000);
    const m1 = await sessionInfo(member);
    run.guarded = { error: refused?.error, message: refused?.message, before: m0?.engineMode || m0?.permissionMode, after: m1?.engineMode || m1?.permissionMode, runtimeBackend: m1?.runtimeBackend };
    check('组员会话切完全放行被拒：' + JSON.stringify(run.guarded), refused?.ok === false && refused?.error === 'guarded');
    check('组员会话的档没变', (m0?.engineMode || m0?.permissionMode) === (m1?.engineMode || m1?.permissionMode));
    run.step = 'done';
    run.ok = true;
  } catch (error) {
    run.error = String(error.message).slice(0, 600);
    if (cdp) await shot('failure').catch(() => {});
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) {
      fs.writeFileSync(path.join(out, `${stamp}-bypass-r${index}-hub.log`), hub.log().join('\n'));
      try { run.exit = (await gracefulQuit(hub))?.exitCode; } catch (error) { run.teardownError = String(error.message).slice(0, 200); }
      finally { hub.child.stdout?.destroy(); hub.child.stderr?.destroy(); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 留给系统清理 */ }
  }
  return run;
}

(async () => {
  delete process.env.ELECTRON_RUN_AS_NODE;
  fs.mkdirSync(out, { recursive: true });
  const port = await freePort();
  const server = await fakeAnthropic(port);
  const base = `http://127.0.0.1:${port}`;
  const runs = [];
  try {
    for (let i = 1; i <= REPEAT; i++) {
      const r = await runOnce(i, base);
      runs.push(r);
      console.log(JSON.stringify({ run: i, ok: r.ok, step: r.step, error: r.error, toBypass: r.toBypass, toDefault: r.toDefault, bypassAgain: r.bypassAgain, guarded: r.guarded, launchPermission: r.launchPermission }));
    }
  } finally { server.close(); }
  const summary = { total: runs.length, success: runs.filter(r => r.ok).length, runs };
  const file = path.join(out, `${stamp}-bypass-switch-summary.json`);
  fs.writeFileSync(file, JSON.stringify(summary, null, 2));
  console.log(`SUMMARY bypass-switch: ${summary.success}/${summary.total} ok -> ${file}`);
  if (summary.success !== summary.total) process.exitCode = 1;
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
