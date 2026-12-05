'use strict';
// 发送拦截改排队（提示盘点 S11/S22，renderer/composer-deferred-send.js）的隔离 Hub 实测：隐藏窗口、替身 Claude CLI，不连任何 AI 服务。
//   真实输入框、真实发送闭环、真实忙碌回合（fake-claude 的 queue-test）；「暂时」状态用模拟数据造出来：
//   S11 让 /mcp 走 CodeAgent 终端命令分支（与 openTerminalCommand 同一判据）；S22 让回答中的 /compact 收到主进程的 lite-busy 拒收。
//   S09 保留原拦截（只读 + 提示），这里回归它没变。周边：普通发消息、忙时连发、发送途中点取消、切会话后自动发出、重新载入。
// 用法：node tests/e2e-nag-r3A-deferred-cdp.js [输出目录]
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const j = JSON.stringify;
const out = path.resolve(process.argv[2] || process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/nag-r3A');
const label = 'm40';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-nag-r3A-'));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const workspace = path.join(root, 'workspaces', 'busy');
  const fakeBin = path.join(home, 'fake-bin');
  for (const dir of [home, data, out, fakeBin, workspace, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, 'fixtures', 'fake-claude.ps1'), path.join(fakeBin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    [pathKey]: [fakeBin, system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const trace = path.join(home, 'fake-claude-trace.log');
  const traceText = () => { try { return fs.readFileSync(trace, 'utf8'); } catch { return ''; } };
  const report = { label, steps: [], checks: {} };
  const step = (name, value) => { report.steps.push({ name, at: Date.now(), value }); console.log(`  · ${name}: ${j(value)}`); };
  let hub = null;
  let c = null;
  const isPage = target => target.type === 'page' && /index\.html/.test(target.url);
  const until = async (expr, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { const v = await c.eval(expr); if (v) return v; } catch {} await sleep(300); }
    throw new Error('timeout: ' + what);
  };
  const waitFor = async (predicate, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (predicate()) return; await sleep(200); }
    throw new Error('timeout: ' + what);
  };
  const shot = async name => {
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(out, `20261205-nag-r3A-${label}-${name}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    step('screenshot', file);
  };
  const composer = `document.querySelector('#terminal-panel .floating-input-box')`;
  const ui = `(() => {
    const toasts = [...document.querySelectorAll('#gc-fork-toast, [class*="toast"]')].filter(t => t.id !== 'gc-fork-toast' || t.style.opacity !== '0').map(t => (t.textContent || '').trim()).filter(Boolean);
    const queued = [...document.querySelectorAll('.channel-queued-chip, .composer-queued-note:not([hidden])')].map(e => (e.textContent || '').trim());
    const deferred = document.querySelector('#terminal-panel .composer-queued-note.is-deferred:not([hidden])');
    return { input: (${composer}?.textContent || '').trim(), toasts: toasts.slice(-4), queued, deferred: deferred ? (deferred.textContent || '').trim() : null }; })()`;
  const check = (name, ok, detail) => { report.checks[name] = { ok: !!ok, detail }; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name} ${j(detail)}`); };
  const typeAndSend = async text => {
    await c.eval(`(() => { const b = ${composer}; b.focus(); return true; })()`);
    await c.send('Input.insertText', { text });
    await sleep(200);
    await c.eval(`(() => { document.querySelector('#terminal-panel .floating-input-send').click(); return true; })()`);
  };
  const prompted = text => traceText().includes('prompt: ' + text);
  const running = id => `['starting','running','waiting'].includes(getSessionRuntimeTruth(sessions.get(${j(id)})).state)`;
  const waitDeferredGone = () => until(`!document.querySelector('#terminal-panel .composer-queued-note.is-deferred:not([hidden])')`, 'deferred note hidden', 40000);
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'nag-r3A', extraEnv: env });
    c = await connectFirstPage(hub, isPage);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`!!window.WorkspaceController && typeof sessions !== 'undefined'`, 'renderer ready', 90000);
    const create = () => c.eval(`window.WorkspaceController.createSession('claude', { cwd: ${j(workspace)}, opts: { permissionMode: 'bypassPermissions' } }).then(s => s.id)`);
    const idA = await create();
    await waitFor(() => /SessionStart exit=0/.test(traceText()), 'fake CLI started', 60000);
    await until(`(() => { const b = ${composer}; return b && b.offsetParent !== null; })()`, 'composer visible', 60000);
    await sleep(1500);
    // 测试钩子（模拟数据）：只对本会话生效的「后台任务在跑」开关；S11 终端命令分支（判据与 openTerminalCommand 相同）；S22 lite-busy 拒收。
    await c.eval(`(() => {
      window.__bgBusy = new Set(); window.__s11ran = []; window.__liteBusy = false; window.__slowSend = 0; window.__compactPassed = [];
      const origWorking = isSessionCardWorking; window.isSessionCardWorking = s => window.__bgBusy.has(s?.id) || origWorking(s);
      window.openCodeAgentSkillsMenu = (id, pane, cmd) => {
        const state = getSessionRuntimeTruth(sessions.get(id)).state;
        if (['starting', 'running', 'waiting'].includes(state)) return Promise.resolve({ ok: false, deferred: 'answering' });
        window.__s11ran.push(cmd); return Promise.resolve({ ok: true });
      };
      const origInvoke = ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke = (channel, req) => {
        if (channel === 'session:send-prompt' && window.__liteBusy && /^\\/compact/.test(req?.text || '')
          && ['starting', 'running', 'waiting'].includes(getSessionRuntimeTruth(sessions.get(req.sessionId)).state))
          return Promise.resolve({ ok: false, notSent: true, error: 'lite-busy', message: '这一轮还没结束，等它答完再压缩' });
        if (channel === 'session:send-prompt' && /^\\/compact/.test(req?.text || '')) {
          window.__compactPassed.push(req.text);
          // 模拟慢提交（如 /compact 要几十秒）：在途期间看「正在发送」能不能被取消 / 重发。
          if (window.__slowSend) return new Promise(r => setTimeout(r, window.__slowSend)).then(() => origInvoke(channel, req));
        }
        return origInvoke(channel, req);
      };
      return true; })()`);
    const bar = `[...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === ${j(idA)})`;

    // 周边 1：普通发消息照常发出。
    await typeAndSend('hello-normal');
    await waitFor(() => prompted('hello-normal'), 'normal prompt', 30000);
    check('普通发消息照常发出', true, (await c.eval(ui)).deferred);
    await sleep(3000);

    // S09 保留原拦截（审查 r3 P1-3）：后台任务运行中输入框只读，状态行说明，不排队。
    await c.eval(`(() => { sessions.get(${j(idA)}).purpose = 'company-ai'; window.__bgBusy.add(${j(idA)}); return true; })()`);
    await sleep(2500);
    let s = await c.eval(ui);
    const editable = await c.eval(`${composer}.contentEditable`);
    check('S09 保留原拦截：运行中输入框只读、不出排队灰字', editable === 'false' && s.deferred === null, { editable, ui: s });
    await c.eval(`(() => { window.__bgBusy.delete(${j(idA)}); delete sessions.get(${j(idA)}).purpose; return true; })()`);
    await sleep(2500);

    // S11：回答中发终端命令——排队，回答结束后自动执行；再来一条提示已有一条在排队。
    await typeAndSend('queue-test 14 keep');
    await waitFor(() => prompted('queue-test 14 keep'), 'busy turn started', 30000);
    await until(running(idA), 'running state', 20000);
    await c.eval(`(() => { const b = ${bar}; b.__origSkills = b._codeagentSkills; b._codeagentSkills = { isCommand: t => (/^\\/(mcp|config)\\b/.exec(String(t).trim()) || [])[1] || '', close() {}, open() {}, refresh() {} }; return true; })()`);
    await typeAndSend('/mcp');
    await sleep(800);
    s = await c.eval(ui);
    check('S11 排队灰字「等当前回答结束后自动执行」', /排队中 · 等当前回答结束后自动执行/.test(s.deferred || '') && s.input === '', s);
    await shot('S11-1-queued');
    await typeAndSend('/config');
    await sleep(800);
    s = await c.eval(ui);
    check('S11 第二条：留在输入框、提示已有一条在排队', s.input === '/config' && s.toasts.some(t => /已有一条在排队/.test(t)), s);
    await c.eval(`(() => { replaceContenteditableText(${composer}, ''); return true; })()`);
    await until(`window.__s11ran.includes('/mcp')`, 'S11 auto run', 40000);
    await waitDeferredGone();
    s = await c.eval(ui);
    check('S11 回答结束后自动执行、灰字收起', s.deferred === null, { ran: await c.eval('window.__s11ran'), ui: s });
    await shot('S11-2-sent');
    await c.eval(`(() => { const b = ${bar}; b._codeagentSkills = b.__origSkills; return true; })()`);
    await sleep(3000);

    // S22：回答中 /compact——主进程 lite-busy 拒收，排队，回答结束后自动执行。
    await c.eval('window.__liteBusy = true');
    await typeAndSend('queue-test 12 keep');
    await waitFor(() => prompted('queue-test 12 keep'), 'busy turn 2', 30000);
    await until(running(idA), 'running state 2', 20000);
    await typeAndSend('/compact');
    await sleep(1500);
    s = await c.eval(ui);
    check('S22 /compact 排队灰字、输入框清空', /排队中 · 等当前回答结束后自动执行/.test(s.deferred || '') && s.input === '', s);
    await shot('S22-1-queued');
    await waitDeferredGone();
    await sleep(2500);
    s = await c.eval(ui);
    check('S22 回答结束后自动发出', s.deferred === null && /\/compact/.test(traceText()), { ui: s, compactInTrace: /\/compact/.test(traceText()) });
    await shot('S22-2-sent');
    await c.eval('window.__liteBusy = false');
    await sleep(3000);

    // 周边 2：忙时连发——原有「排队中 · 上一条结束后执行」照旧，第二条由 CLI 执行。
    await typeAndSend('queue-test 6 keep');
    await waitFor(() => prompted('queue-test 6 keep'), 'busy turn 3', 30000);
    await sleep(1500);
    await typeAndSend('busy-second');
    await sleep(600);
    s = await c.eval(ui);
    check('忙时连发：原有排队提示照旧', s.queued.some(t => /上一条结束后执行/.test(t)), s);
    await waitFor(() => prompted('busy-second'), 'busy second executed', 40000);
    check('忙时连发：第二条被执行', true, null);
    await sleep(3000);

    // 周边 3（审查 r3 P0-1）：发送途中——只显示「正在发送」，没有取消 / 重试；只发一次，结果回来灰字收起。
    await c.eval('window.__liteBusy = true; window.__slowSend = 6000; window.__compactPassed = []');
    await typeAndSend('queue-test 6 keep');
    await waitFor(() => prompted('queue-test 6 keep'), 'busy turn 4', 30000);
    await until(running(idA), 'running state 4', 20000);
    await typeAndSend('/compact slow');
    await until(`/正在发送/.test(document.querySelector('#terminal-panel .composer-queued-note.is-deferred:not([hidden])')?.textContent || '')`, 'sending state', 40000);
    s = await c.eval(ui);
    const buttonsWhileSending = await c.eval(`[...document.querySelectorAll('#terminal-panel .composer-queued-note .composer-queued-action')].map(b => b.textContent)`);
    check('发送途中没有取消 / 重试按钮', buttonsWhileSending.length === 0, { buttonsWhileSending, ui: s });
    await shot('sending-no-cancel');
    // 发送途中切走再切回：灰字仍是「正在发送」，不变成可取消
    await waitDeferredGone();
    await sleep(2000);
    const passed = await c.eval('window.__compactPassed.filter(t => t === "/compact slow").length');
    s = await c.eval(ui);
    check('发送途中：只提交一次、结果回来灰字收起、原文没被放回', passed === 1 && s.deferred === null && !s.input.includes('/compact slow'), { passed, ui: s });
    await c.eval('window.__slowSend = 0');
    await sleep(3000);

    // 周边 4：切会话——A 排着一条，切到 B，A 回答结束后照样自动发出；切回 A 灰字已收起。
    await typeAndSend('queue-test 10 keep');
    await waitFor(() => prompted('queue-test 10 keep'), 'busy turn 5', 30000);
    await until(running(idA), 'running state 5', 20000);
    await typeAndSend('/compact switch');
    await sleep(1200);
    s = await c.eval(ui);
    check('切会话前已排队', /排队中/.test(s.deferred || ''), s);
    const idB = await create();
    await c.eval(`selectSession(${j(idB)}).then(() => true)`);
    await until(`window.__compactPassed.includes('/compact switch')`, 'switched-away auto send', 40000);
    check('切走后 A 回答结束自动发出', true, null);
    await sleep(2000);
    await c.eval(`selectSession(${j(idA)}).then(() => true)`);
    await sleep(2500);
    // 切走时直发的提交可能还在等确认（终端斜杠命令的提交闭环要等一会）：在途时只显示「正在发送」，等结果回来再收起。
    const switchBackAt = Date.now();
    await until(`!document.querySelector('#terminal-panel .composer-queued-note.is-deferred:not([hidden])')`, 'switch-back settled', 130000).catch(() => {});
    s = await c.eval(ui);
    check('切回 A 灰字随提交结果收起', s.deferred === null, { ui: s, waitedMs: Date.now() - switchBackAt });
    await shot('switch-back');

    // 周边 5（审查 r2 P1-1）：排着一条时界面重新载入——原文回到输入框，不丢、也不偷偷发出。
    await typeAndSend('queue-test 20 keep');
    await waitFor(() => prompted('queue-test 20 keep'), 'busy turn 6', 30000);
    await until(running(idA), 'running state 6', 20000);
    await typeAndSend('/compact reload');
    await sleep(1200);
    s = await c.eval(ui);
    check('重新载入前已排队', /排队中/.test(s.deferred || '') && s.input === '', s);
    await c.eval('location.reload(); true').catch(() => {});
    try { await c.close(); } catch {}
    await sleep(4000);
    c = await connectFirstPage(hub, isPage);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && sessions.has(${j(idA)})`, 'reloaded', 60000);
    await c.eval(`(async () => { if (activeSessionId !== ${j(idA)}) await selectSession(${j(idA)}); return true; })()`).catch(() => {});
    await until(`(() => { const b = ${composer}; return b && b.offsetParent !== null; })()`, 'composer after reload', 60000);
    await sleep(2500);
    s = await c.eval(ui);
    check('重新载入后原文回到输入框、没有偷偷发出', s.input.includes('/compact reload') && !traceText().includes('/compact reload'), s);
    await shot('reload-restored');
  } catch (error) {
    report.error = String(error && error.stack || error);
    console.error(report.error);
    process.exitCode = 1;
  } finally {
    report.trace = traceText().split('\n').filter(l => /prompt:/.test(l));
    fs.writeFileSync(path.join(out, `20261205-nag-r3A-${label}.json`), JSON.stringify(report, null, 2));
    const failed = Object.entries(report.checks).filter(([, v]) => !v.ok).map(([k]) => k);
    console.log(j({ checks: Object.keys(report.checks).length, failed, error: report.error ? report.error.split('\n')[0] : null }));
    if (failed.length) process.exitCode = 1;
    if (c) try { await c.close(); } catch {}
    if (hub) await gracefulQuit(hub, { timeoutMs: 60000 }).catch(() => {});
    if (report.error) console.log('kept for diagnosis: ' + root);
    else try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

main();
