'use strict';
// RSI r1-b 隔离 Hub 实测（Issue #149 / #197 / #191）：真实 Codex CLI + 只认 /chat/completions 的假网关。
// 四轮：① 文字收发 ② 发图（会话里贴的图以路径交给 Codex，由它的 view_image 读图）③ 回答中途点停止后再发一条
// ④ 重启隔离 Hub、恢复这个 Codex 会话再发一条（本机转换口端口会变）。截图与结果 JSON 写到 HUB_E2E_ARTIFACT_DIR。
// 需要 PATH 上有 codex 和 node（或 HUB_E2E_CODEX_DIR 指向 codex 所在目录）。不连任何真实模型服务。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/rsi-r1b');
const stamp = '20261206-rsi-r1b';
const report = { ok: false, rounds: [], checks: [], screenshots: [], upstream: [] };

function freePort() {
  return new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
function whichDir(name) {
  try { return path.dirname(execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).find(Boolean)); } catch { return ''; }
}

// 只认 chat 的假网关：回答里带上用户消息中的标记；看到路径里的 .png 先让 Codex 调 view_image；带 SLOW 的标记慢慢吐字（给停止按钮留时间）。
function startGateway() {
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : null;
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        report.upstream.push({ url: req.url, status: 404 });
        res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<!doctype html>404');
      }
      const msgs = body.messages || [];
      const userTexts = msgs.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : (m.content || []).filter(p => p.type === 'text').map(p => p.text).join(' '));
      const marker = (userTexts.join(' ').match(/MARK-[A-Z0-9]+/g) || []).pop() || 'NONE';
      const lastUser = [...msgs].reverse().find(m => m.role === 'user');
      const hasImage = m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url');
      const lastTyped = msgs.findLastIndex(m => m.role === 'user' && typeof m.content === 'string');
      const sawImage = msgs.slice(Math.max(0, lastTyped)).some(hasImage);
      const pathHit = typeof lastUser?.content === 'string' ? /([A-Za-z]:\S+?\.png)/.exec(lastUser.content) : null;
      const lastIsUserText = msgs.at(-1)?.role === 'user' && typeof msgs.at(-1).content === 'string';
      report.upstream.push({ url: req.url, marker, sawImage, lastRole: msgs.at(-1)?.role, auth: req.headers.authorization ? 'present' : 'missing' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = d => res.write('data: ' + JSON.stringify({ id: 'c', model: body.model, choices: [d] }) + '\n\n');
      if (lastIsUserText && pathHit) {
        send({ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_view', type: 'function', function: { name: 'view_image', arguments: JSON.stringify({ path: pathHit[1] }) } }] } });
        send({ index: 0, delta: {}, finish_reason: 'tool_calls' });
        return res.end('data: [DONE]\n\n');
      }
      const reply = (sawImage ? 'SAW_IMAGE: ' : 'CHAT_BRIDGE_OK: ') + marker;
      if (/SLOW/.test(marker)) {
        // Codex 终端按整行刷新流式正文：每段带换行，才能在回答进行中看到它并点停止。
        for (let i = 0; i < 60 && !res.destroyed; i++) { send({ index: 0, delta: { content: i ? `slow line ${i}\n` : 'SLOW_STREAM_START\n' } }); await sleep(500); }
        report.slowStreamAborted = res.destroyed;
      }
      if (res.destroyed) return;
      send({ index: 0, delta: { role: 'assistant', content: reply } });
      send({ index: 0, delta: {}, finish_reason: 'stop' });
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-chat-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const dir of [home, data, work, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  // 8×8 红色 PNG（会话里贴图，Hub 交给 Codex 的就是这样一个文件路径）。
  const png = path.join(work, 'red.png');
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC', 'base64'));
  const gw = await startGateway();
  // 同事的真实设置：Codex 用自有接口、协议选 chat（接口只认 /chat/completions）。
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: { codex: { backend: 'api', base_url: gw.base, api_key: 'sk-e2e-fixture-0123456789', model: 'mock-model', wire_api: 'chat' } } }, null, 2));
  const codexDir = process.env.HUB_E2E_CODEX_DIR || whichDir('codex');
  const nodeDir = whichDir('node');
  assert.ok(codexDir && nodeDir, 'codex and node must be installed');
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_WORKSPACE_ROOT: work, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0',
    [pathKey]: [...new Set([codexDir, nodeDir]), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '', HUB_CODEX_API_KEY: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  let hub, cdp;
  const check = (name, value) => { report.checks.push({ name, ok: !!value }); assert.ok(value, name); };
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await cdp.eval(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden control '+${JSON.stringify(selector)});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function shot(name) {
    await sleep(400);
    const image = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
    const file = path.join(out, `${stamp}-${name}-m2.jpg`);
    fs.writeFileSync(file, Buffer.from(image.data, 'base64')); report.screenshots.push(path.basename(file));
  }
  async function open(label) {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, windowMode: 'hidden', extraEnv: env });
    cdp = null;
    for (const end = Date.now() + 150000; !cdp;) {
      try { cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url)); }
      catch (error) { if (Date.now() > end) throw error; await sleep(1000); }
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('!!document.getElementById("btn-new")', 'main page', 60000);
  }
  async function close() {
    if (cdp) await cdp.close().catch(() => {});
    cdp = null;
    if (hub) { const exit = await gracefulQuit(hub); hub.child.stdout?.destroy(); hub.child.stderr?.destroy(); hub = null; return exit; }
    return null;
  }
  const composerReady = `(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`;
  async function say(textValue) {
    await click('#terminal-panel .floating-input-box');
    await cdp.send('Input.insertText', { text: textValue });
    await click('#terminal-panel .floating-input-send');
  }
  const seen = text => `document.body.innerText.includes(${JSON.stringify(text)})`;
  const bridgeUrl = () => (/base_url = "([^"]+)"/.exec(fs.readFileSync(path.join(data, 'codex-api-profile', 'config.toml'), 'utf8')) || [])[1] || '';
  let current = '';
  try {
    current = '启动'; await open('codex-chat-1');
    await click('#btn-new').catch(async () => click('#home-create-session'));
    await until('getComputedStyle(document.getElementById("new-session-menu")).display !== "none"', 'launch center', 20000);
    await until(`document.querySelector('.new-session-option[data-kind="codex"]')?.dataset.installed === '1'`, 'codex detected', 60000);
    await click('.new-session-option[data-kind="codex"]');
    await sleep(1500);
    await shot('01-launch-codex-own-chat');
    await click('#new-session-submit');
    await until('getComputedStyle(document.getElementById("new-session-menu")).display === "none"', 'session created', 60000);
    await until(composerReady, 'composer visible', 90000);
    await sleep(8000); // Codex TUI 首屏
    const firstBridge = bridgeUrl();
    check('Codex 配置指向本机转换口、仍是 responses', /^http:\/\/127\.0\.0\.1:\d+\/c\/[0-9a-f]{24}\/v1$/.test(firstBridge)
      && /wire_api = "responses"/.test(fs.readFileSync(path.join(data, 'codex-api-profile', 'config.toml'), 'utf8')));

    current = '① 文字';
    await say('请回复标记 MARK-TEXT1');
    await until(seen('CHAT_BRIDGE_OK: MARK-TEXT1'), 'text answer', 120000);
    await shot('02-text-round');
    report.rounds.push({ round: current, ok: true });

    current = '② 发图';
    await say(`请看这张图 MARK-IMG1 ${png}`);
    await until(seen('SAW_IMAGE: MARK-IMG1'), 'image answer', 150000);
    await shot('03-image-round');
    check('假网关收到了图片（image_url）', report.upstream.some(u => u.marker === 'MARK-IMG1' && u.sawImage));
    report.rounds.push({ round: current, ok: true });

    current = '③ 停止后再发';
    await say('慢慢回答 MARK-SLOW1');
    // Hub 的会话视图在一轮回答结束后才显示正文：以假网关开始吐字为准，回答进行中点停止。
    for (const end = Date.now() + 120000; !report.upstream.some(u => u.marker === 'MARK-SLOW1');) { if (Date.now() > end) throw new Error('Timeout: slow request'); await sleep(300); }
    await sleep(3000);
    await shot('04-slow-in-progress');
    const stopVisible = await cdp.eval(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-stop');return !!(b&&b.offsetParent!==null&&b.getBoundingClientRect().width)})()`);
    if (stopVisible) await click('#terminal-panel .floating-input-stop');
    else await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(6000);
    await shot('05-after-stop');
    check('停止后转换口断开了上游的慢回答', report.slowStreamAborted === true);
    check('停止后没有走完慢回答', !(await cdp.eval(seen('CHAT_BRIDGE_OK: MARK-SLOW1'))));
    await say('停止后再问 MARK-AFTERSTOP');
    await until(seen('CHAT_BRIDGE_OK: MARK-AFTERSTOP'), 'answer after stop', 120000);
    await shot('06-after-stop-answer');
    report.rounds.push({ round: current, ok: true, stopButton: stopVisible ? 'Hub 停止按钮' : 'Esc（停止按钮不可见）' });

    current = '④ 重启后恢复';
    const sid = await cdp.eval(`(()=>{for(const s of sessions.values())if(/codex/.test(s.kind))return s.id;return ''})()`);
    check('拿到 Codex 会话编号', !!sid);
    report.firstExit = await close();
    await open('codex-chat-2');
    await until(`!!document.querySelector('[data-session-id=${JSON.stringify(sid)}]')`, 'restored session in sidebar', 60000);
    await click(`[data-session-id=${JSON.stringify(sid)}]`);
    await until(composerReady, 'composer after resume', 120000);
    await sleep(10000);
    await shot('07-resumed');
    const secondBridge = bridgeUrl();
    report.bridge = { first: firstBridge.replace(/\/c\/[0-9a-f]+/, '/c/…'), second: secondBridge.replace(/\/c\/[0-9a-f]+/, '/c/…') };
    await say('重启后再问 MARK-RESUME1');
    await until(seen('CHAT_BRIDGE_OK: MARK-RESUME1'), 'answer after restart', 150000);
    await shot('08-resume-answer');
    report.rounds.push({ round: current, ok: true, portChanged: firstBridge !== secondBridge });
    check('上游只收到 /chat/completions，从未收到 /responses', report.upstream.length > 0 && report.upstream.every(u => u.url === '/v1/chat/completions'));
    check('Key 经请求头带到上游', report.upstream.every(u => u.auth === 'present'));
    report.uiChecksPassed = true;
  } catch (error) {
    report.error = `${current}: ${error.message}`;
    report.rounds.push({ round: current, ok: false, error: error.message });
    if (cdp) await shot('failure').catch(() => {});
    try { report.bodyTail = (await cdp.eval('document.querySelector("#terminal-panel")?.innerText || ""')).slice(-1500); } catch { /* no page */ }
    // 定位是哪一段没通：测试进程直接打转换口；Codex 自己的日志尾巴（去掉 Key）。
    try {
      const url = bridgeUrl();
      const r = await fetch(url + '/responses', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sk-e2e-fixture-0123456789' },
        body: JSON.stringify({ model: 'mock-model', stream: true, input: 'probe MARK-PROBE' }), signal: AbortSignal.timeout(20000) });
      report.bridgeProbe = { status: r.status, text: (await r.text()).slice(0, 400) };
    } catch (error) { report.bridgeProbe = { error: String(error?.cause?.code || error?.message || error) }; }
    try {
      const logDir = path.join(data, 'codex-api-profile', 'log');
      const file = fs.readdirSync(logDir).map(n => path.join(logDir, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      report.codexLogTail = fs.readFileSync(file, 'utf8').slice(-2500).replace(/sk-[A-Za-z0-9-]+/g, 'sk-…');
    } catch (error) { report.codexLogTail = 'no log: ' + error.message; }
    report.proxyEnv = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'ALL_PROXY'].map(k => [k, process.env[k] ? 'set' : '']));
  } finally {
    try { report.exit = await close(); } catch (error) { report.teardownError = error.message; }
    gw.server.close();
    report.upstreamCount = report.upstream.length; report.upstream = report.upstream.slice(-12);
    report.ok = !!report.uiChecksPassed && !report.teardownError;
    fs.writeFileSync(path.join(out, `${stamp}-codex-chat-e2e-result-m2.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, rounds: report.rounds, failed: report.checks.filter(c => !c.ok).map(c => c.name), error: report.error || report.teardownError || '', bridge: report.bridge, upstream: report.upstreamCount }));
    if (!report.ok) process.exitCode = 1;
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
