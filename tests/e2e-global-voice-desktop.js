'use strict';
// 全桌面按住说话 · 真实桌面验收（隔离 Hub + 本机假 WeNote + 文件假麦克风 + 测试模式键盘助手）
//   node tests/e2e-global-voice-desktop.js --out D:/AI-Artifacts/20261210-global-voice-shots [--skip-word]
// 会在桌面上真的打开记事本、Edge 小窗口、Word（Word 没在运行时才测），用模拟按键按住 / 松开右 Ctrl，
// 开跑前等电脑空闲 30 秒（避免模拟按键和真人打字串在一起）；只关自己打开的窗口。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const inject = require('./helpers/global-voice-inject');
const desk = require('./helpers/global-voice-desktop');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const RCTRL = 0xA3;

// 16 kHz 单声道 WAV：tone=true 为断续的 440 Hz「说话」声，false 为全静音
function wav(file, seconds, tone) {
  const rate = 16000, n = rate * seconds, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) { const on = tone && (i % 8000) < 6000; buf.writeInt16LE(on ? Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 9000) : 0, 44 + i * 2); }
  fs.writeFileSync(file, buf);
}

// 本机假 WeNote：每条 WS 连接按顺序回一句识别结果；failNext>0 时直接断开（模拟识别失败）
function startMock(ev) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = (v, h = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(v)); };
      const cookie = req.headers.cookie || '';
      if (/^\/spes\//.test(u.pathname)) { res.writeHead(req.headers.origin && req.headers.referer ? 200 : 403); res.end('version=v3&enablePwFree=w3login&key=k+1&content=c+2'); return; }
      switch (u.pathname) {
        case '/login1/rest/hwidcenter/spes-info': return json({ result: { spesLoginSwitch: 'on', spesLogoutFlg: '0', certificate: 'C', stimeStamp: 'T', random: 'R' } });
        case '/login1/rest/hwidcenter/spes-verify': return json({ result: { code: 200, spesKey: 'SK' } });
        case '/login1/rest/hwidcenter/spes-login': return json({ statusCode: 0 }, { 'Set-Cookie': 'hwsso_login=s; Domain=127.0.0.1; Path=/' });
        case '/wenoteapp/ssoCallback.html': res.writeHead(200, /hwsso_login/.test(cookie) ? { 'Set-Cookie': 'wsid=1; Path=/' } : {}); res.end(); return;
        case '/wenote/app/v1/csrfToken': return json(/wsid=1/.test(cookie) ? { data: 'CSRF' } : { flag: 'in' });
        case '/wenote/app/v1/user': return json({ data: { orgId: 'O' } });
        case '/wenote/app/v1/wiki/list': return json({ data: [{ wikiId: 'W' }] });
        case '/wenote/app/v1/document': return json({ data: { docId: 'D1' } });
        default:
          if (u.pathname.endsWith('/asrAttachmentInfo')) return json({ data: 'A1' });
          if (u.pathname.startsWith('/wenote/app/v1/document/')) return json({ data: { docId: 'D1' } });
          res.writeHead(200); res.end('');
      }
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (ev.failNext > 0) { ev.failNext--; ev.failed = (ev.failed || 0) + 1; socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const idx = ev.conns++;
      const say = inner => ws.send(JSON.stringify({ data: { messageBody: { text: JSON.stringify(inner) } } }));
      say({ taskId: 'TASK-' + idx });
      let frames = 0, said = false;
      ws.on('message', raw => {
        const f = JSON.parse(raw.toString());
        if (f.end) return;
        frames++; ev.frames++;
        if (frames === 8 && !said) { said = true; say({ code: 0, data: { attributes: { msgtype: 'sentence', text: ev.script[idx] || '多出来的一句。' } } }); }
      });
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${server.address().port}`, close: () => { wss.close(); server.closeAllConnections?.(); server.close(); } })));
}

async function launch(root, label, wavFile, mock) {
  const data = path.join(root, label), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const d of [data, work, personal, path.join(root, 'scan'), path.join(data, 'w3-login')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(data, 'w3-login', 'settings.json'), JSON.stringify({ enabled: false, silentCheck: false }));
  fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
  fs.writeFileSync(path.join(personal, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'gv-e2e', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  require(path.join(REPO, 'core/codeagent-model-probe')).writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  fs.mkdirSync(path.join(work, 'gv-demo'), { recursive: true });
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake-' + label + '.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
    AI_HUB_W3_TEST_XGATE: 'absent', AI_HUB_WENOTE_TEST_BASE: mock.base, AI_HUB_GLOBAL_VOICE_TEST_KEYS: '1', AI_HUB_GLOBAL_VOICE_SHOW_BAR: '1' };
  const port = await freePort();
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port, windowMode: 'hidden', label, extraEnv,
    ...(process.env.GV_ELECTRON ? { executablePath: process.env.GV_ELECTRON } : {}),
    extraArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wavFile}`] });
  const c = await connectFirstPage(hub);
  await c.send('Runtime.enable');
  return { hub, c, port };
}

async function run() {
  const out = path.resolve(arg('out', 'D:/AI-Artifacts/20261210-global-voice-shots'));
  fs.mkdirSync(out, { recursive: true });
  const shotName = n => path.join(out, `20261210-gv-${n}.png`);
  const ev = { conns: 0, frames: 0, failNext: 0, script: ['全局语音测试：记事本里输入成功。', '重试后的识别结果。', '焦点切换时这段文字留在浮条。', '浏览器输入框也能输入。', 'Word 文档里输入成功。'], steps: [] };
  const step = (name, data = {}) => { ev.steps.push({ name, ...data }); console.log('[gv-e2e]', name, JSON.stringify(data)); };
  const mock = await startMock(ev);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-e2e-'));
  const speech = path.join(root, 'speech.wav'), silence = path.join(root, 'silence.wav');
  wav(speech, 30, true); wav(silence, 30, false);
  const opened = [];
  let hub, c, edge, bcDebug;
  const gvState = (cl = c) => cl.eval(`require('electron').ipcRenderer.invoke('global-voice-e2e', { op: 'state' })`);
  const waitFor = async (fn, what, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = await fn(); if (v) return v; await sleep(250); } throw new Error('超时：' + what); };
  const waitLog = (event, after, cl = c) => waitFor(async () => { const s = await gvState(cl); return s.log.slice(after).find(l => l.event === event) ? s : null; }, '等待 ' + event);
  async function barClient(port) {
    const list = await waitFor(async () => { const l = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json()).catch(() => []); return l.find(t => /global-voice\/bar\.html/.test(t.url)) || null; }, '浮条页');
    const bc = await connectCDP(list.webSocketDebuggerUrl);
    bc.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') (ev.barErrors ||= []).push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300)); if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') (ev.barErrors ||= []).push(m.params.args.map(a => a.value || a.description).join(' ').slice(0, 300)); } catch {} });
    await bc.send('Runtime.enable'); return bc;
  }
  const barShot = async (bc, name) => { const file = shotName(name); fs.writeFileSync(file, Buffer.from((await bc.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); return file; };
  const barText = async bc => (await bc.send('Runtime.evaluate', { expression: `document.getElementById('status').textContent + ' | ' + document.getElementById('text').textContent`, returnByValue: true })).result.value;
  // 按住右 Ctrl holdMs 毫秒再松开；midway 在按住期间执行（如切换前台窗口）
  async function hold(holdMs, midway) {
    await inject.run([['down', RCTRL]]);
    if (midway) { await sleep(800); await midway(); }
    await sleep(Math.max(0, holdMs - (midway ? 800 : 0)));
  }
  const release = () => inject.run([['up', RCTRL]]);
  try {
    // ── 第一段：有声音 ──
    ({ hub, c } = await launch(root, 'speech', speech, mock));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => c.eval('typeof selectSession === "function"'), 'Hub 界面就绪', 60000);
    await sleep(1500);
    // 真实设置路径：打开语音设置 → 勾「在任何窗口都能按住快捷键说话」→ 保存
    const before = await gvState();
    step('开关关闭时', { controller: before.controller });
    // Hub 内原有语音入口：会话输入框的麦克风（右键 = 语音设置）
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: path.join(root, 'work', 'gv-demo'), title: '全局语音验收' } })})`);
    await sleep(2500);
    await c.eval(`selectSession(${JSON.stringify(created.id)})`);
    await waitFor(() => c.eval(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-bar .voice-mic');return !!b&&b.getClientRects().length>0})()`), '会话输入框麦克风');
    await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
    await c.eval(`(()=>{const m=document.querySelector('#terminal-panel .floating-input-bar .voice-mic');m.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));return true})()`);
    await waitFor(() => c.eval(`!!document.querySelector('.voice-settings-dialog .voice-global-ptt') && ![...document.querySelectorAll('.voice-settings-dialog button')].find(b=>b.textContent==='保存').disabled`), '语音设置弹窗');
    await c.eval(`(()=>{const b=document.querySelector('.voice-settings-dialog .voice-global-ptt');b.click();return b.checked})()`);
    await sleep(300);
    fs.writeFileSync(shotName('1-settings'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await c.eval(`[...document.querySelectorAll('.voice-settings-dialog button')].find(b=>b.textContent==='保存').click()`);
    const ready = await waitFor(async () => { const s = await gvState(); return s.helper === 'ready' ? s : null; }, '键盘助手就绪');
    step('打开后', { helper: ready.helper, helperPid: ready.helperPid, hotkey: ready.hotkey });
    const { port } = hub;
    const bc = await barClient(hub.port || port); bcDebug = bc;
    await waitFor(async () => /已就绪/.test(await barText(bc)), '就绪提示');
    await barShot(bc, '2-ready-notice'); step('就绪浮条', { text: await barText(bc) });
    await sleep(3500);

    // 等电脑空闲再动真实桌面
    for (let i = 0; (await inject.idleMs()) < 30000; i++) { if (i > 240) throw new Error('电脑一直在用，放弃桌面验收'); await sleep(5000); }

    // ── 记事本 ──
    if (await desk.processRunning('notepad')) throw new Error('记事本已经开着（可能有你的文档），本测试不碰它');
    // 打开自己的临时文件（Win11 记事本会恢复上次的标签页：用文件名认准自己的标签，不往你的文档里打字）
    const npFile = path.join(root, '20261210-gv-notepad-test.txt'); fs.writeFileSync(npFile, '');
    spawn('notepad.exe', [npFile], { detached: true, stdio: 'ignore' }).unref();
    const np = await desk.waitForeground(fg => /20261210-gv-notepad-test/.test(fg.title));
    opened.push({ kind: 'notepad', hwnd: np.hwnd }); step('记事本前台', np);
    let mark = (await gvState()).log.length;
    await hold(3000, null);
    await barShot(bc, '3-notepad-listening'); step('按住中', { bar: await barText(bc) });
    await release();
    let s = await waitLog('typed', mark);
    const npText1 = await desk.readText(np.hwnd);
    step('记事本送字', { typed: s.log.filter(l => l.event === 'typed').at(-1), text: npText1 });
    await sleep(200); await barShot(bc, '4-notepad-done');
    await desk.shotWindow(np.hwnd, shotName('5-notepad-window'));
    if (!npText1.includes(ev.script[0])) throw new Error('记事本里没读到识别文字：' + npText1);

    // ── 识别失败 → 重试（同一段录音重送，不用再说） ──
    await sleep(2000);
    ev.failNext = 3; // 内网语音连接会自己重试 3 次，3 次都断才算识别失败
    mark = (await gvState()).log.length;
    await hold(2500, null); await release();
    await waitLog('error', mark);
    await sleep(300); await barShot(bc, '6-error-retry'); step('识别失败提示', { bar: await barText(bc) });
    await bc.send('Runtime.evaluate', { expression: `document.getElementById('retry').click()` });
    s = await waitLog('typed', mark);
    const npText2 = await desk.readText(np.hwnd);
    step('重试后送字', { typed: s.log.filter(l => l.event === 'typed').at(-1), text: npText2 });
    if (!npText2.includes(ev.script[1])) throw new Error('重试后没读到文字');
    await desk.shotWindow(np.hwnd, shotName('7-notepad-after-retry'));

    // ── 焦点变化：按住期间打开 Edge 小窗（新窗口抢走前台），松开后文字只留在浮条 ──
    await sleep(2000);
    const page = path.join(root, 'input.html');
    fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>GV 浏览器输入框测试</title><body style="font:16px Microsoft YaHei;padding:20px"><p>浏览器输入框：</p><textarea id="t" autofocus style="width:520px;height:120px"></textarea></body>');
    const edgeExe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f));
    const edgePort = await freePort();
    mark = (await gvState()).log.length;
    await hold(3000, async () => {
      edge = spawn(edgeExe, [`--app=file:///${page.replace(/\\/g, '/')}`, `--user-data-dir=${path.join(root, 'edge')}`, `--remote-debugging-port=${edgePort}`, '--no-first-run', '--no-default-browser-check', '--window-size=640,320'], { stdio: 'ignore' });
      await desk.waitForeground(fg => /GV 浏览器输入框测试/.test(fg.title));
    });
    await release();
    s = await waitLog('typed', mark);
    await sleep(300); await barShot(bc, '8-focus-changed-held'); step('焦点变化', { typed: s.log.filter(l => l.event === 'typed').at(-1), bar: await barText(bc) });
    if (s.log.filter(l => l.event === 'typed').at(-1).reason !== 'focus-changed') throw new Error('焦点变化未识别');
    await bc.send('Runtime.evaluate', { expression: `document.getElementById('close').click()` });

    // ── 浏览器输入框 ──
    await sleep(1500);
    const eg = await desk.waitForeground(fg => /GV 浏览器输入框测试/.test(fg.title));
    opened.push({ kind: 'edge', hwnd: eg.hwnd });
    mark = (await gvState()).log.length;
    await hold(2500, null); await release();
    s = await waitLog('typed', mark);
    const targets = await fetch(`http://127.0.0.1:${edgePort}/json/list`).then(r => r.json());
    const ec = await connectCDP(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    const edgeText = (await ec.send('Runtime.evaluate', { expression: `document.getElementById('t').value`, returnByValue: true })).result.value;
    step('浏览器送字', { typed: s.log.filter(l => l.event === 'typed').at(-1), text: edgeText });
    await desk.shotWindow(eg.hwnd, shotName('9-browser-window'));
    try { await ec.send('Browser.close'); } catch { /* 已关 */ }
    ec.ws?.close?.();
    if (!edgeText.includes(ev.script[3])) throw new Error('浏览器输入框没读到文字');

    // ── Word（没在运行才测；新建空白文档，测完不保存关闭） ──
    if (process.argv.includes('--skip-word')) step('Word 跳过（参数）');
    else if (!fs.existsSync('C:/Program Files/Microsoft Office/root/Office16/WINWORD.EXE')) step('Word 跳过（本机未装）');
    else if (await desk.processRunning('WINWORD')) step('Word 跳过（已有 Word 在运行，不碰你的文档）');
    else {
      await sleep(1500);
      // 直接启动 Word（新进程会拿到前台，和用户双击一样）；/q 不显示启动画面。
      // 打开自己的临时 RTF（Word 可能顺带恢复上次的文档：用文件名认准自己的窗口，不往你的文档里打字）
      const wordFile = path.join(root, '20261210-gv-word-test.rtf'); fs.writeFileSync(wordFile, String.raw`{\rtf1\ansi }`);
      spawn('C:/Program Files/Microsoft Office/root/Office16/WINWORD.EXE', ['/q', wordFile], { detached: true, stdio: 'ignore' }).unref();
      const wd = await desk.waitForeground(fg => /20261210-gv-word-test/.test(fg.title), 60000);
      opened.push({ kind: 'word' });
      step('Word 前台', wd);
      await sleep(1500);
      mark = (await gvState()).log.length;
      await hold(2500, null); await release();
      s = await waitLog('typed', mark);
      await sleep(500);
      await desk.shotWindow(wd.hwnd, shotName('10-word-window'));
      const wordText = await desk.ps(`[Console]::OutputEncoding=[Text.Encoding]::UTF8; $w=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application'); foreach($d in @($w.Documents)){ if($d.Name -like '20261210-gv-word-test*'){ $d.Content.Text } }`);
      step('Word 送字', { typed: s.log.filter(l => l.event === 'typed').at(-1), text: wordText });
      if (!wordText.includes(ev.script[4])) throw new Error('Word 里没读到文字');
    }

    // ── 关闭开关：助手进程退出、浮条销毁、无定时器 ──
    const pidBefore = (await gvState()).helperPid;
    const off = await c.eval(`require('electron').ipcRenderer.invoke('global-voice-e2e', { op: 'apply', prefs: { enabled: false } })`);
    await sleep(1500);
    const after = await gvState();
    const alive = await desk.ps(`@(Get-Process -Id ${Number(pidBefore)} -ErrorAction SilentlyContinue).Count`);
    // 关掉开关后控制器整个丢弃（没有窗口、定时器、监听）；助手进程已退出
    const barTargets = await fetch(`http://127.0.0.1:${hub.port}/json/list`).then(r => r.json()).then(l => l.filter(t => /global-voice\/bar\.html/.test(t.url)).length);
    step('关闭开关后', { status: off, helperProcessAlive: alive !== '0', controller: after.controller, barPages: barTargets });
    if (alive !== '0' || after.controller !== false || barTargets) throw new Error('关闭后仍有残留');
    try { bc.ws?.close?.(); } catch {}
    await gracefulQuit(hub).catch(() => {}); hub = null;

    // ── 第二段：麦克风全静音，按住不说话松开 ──
    const framesBefore = ev.frames, connsBefore = ev.conns;
    ({ hub, c } = await launch(root, 'silence', silence, mock));
    await waitFor(() => c.eval('typeof selectSession === "function"'), 'Hub 界面就绪(静音)', 60000);
    await c.eval(`require('electron').ipcRenderer.invoke('global-voice-e2e', { op: 'apply', prefs: { enabled: true, hotkey: 'rctrl' } })`);
    await waitFor(async () => (await gvState()).helper === 'ready', '键盘助手就绪(静音)');
    await desk.waitForeground(fg => fg.hwnd === np.hwnd, 5000).catch(async () => { /* 记事本不在前台也无妨：这段只看不送字 */ });
    mark = (await gvState()).log.length;
    await hold(2500, null);
    const bc2 = await barClient(hub.port);
    await release();
    await waitLog('silent', mark);
    await sleep(300); await barShot(bc2, '11-silent');
    step('按住不说话', { bar: await barText(bc2), framesSentToRecognizer: ev.frames - framesBefore, wsConnections: ev.conns - connsBefore, notepad: await desk.readText(np.hwnd) });
    if (ev.frames !== framesBefore) throw new Error('静音段被送去识别了');
    try { bc2.ws?.close?.(); } catch {}
    ev.ok = true;
  } catch (error) {
    ev.error = error.message; console.error(error.stack);
    try { ev.debugLog = (await gvState()).log; } catch {}
    try { ev.debugBar = await barText(bcDebug); } catch {}
    console.error(JSON.stringify({ barErrors: ev.barErrors, log: ev.debugLog, bar: ev.debugBar, conns: ev.conns, failed: ev.failed, failNext: ev.failNext }));
  } finally {
    try { await inject.run([['up', RCTRL]]); } catch {}
    for (const w of opened.reverse()) { try { if (w.kind === 'word') await desk.ps(`$w=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application'); foreach($d in @($w.Documents)){ $d.Close(0) }; $w.Quit(0)`, 90000); } catch (e) { console.error('Word 收尾失败', e.message); } }
    for (const w of opened.reverse()) { try { if (w.kind === 'notepad') await desk.closeNotepadTab(w.hwnd, inject); } catch (e) { console.error('记事本收尾失败', e.message); } }
    // 没等到前台就失败时，自己开的记事本还没登记：按测试文件名兜底关掉（只认自己的文件名）
    try { await desk.ps(`Get-Process notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '20261210-gv-notepad-test*' } | ForEach-Object { [void][GvDesk]::PostMessage($_.MainWindowHandle,0x10,[IntPtr]::Zero,[IntPtr]::Zero) }`); } catch {}
    try { edge?.kill(); } catch {}
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    mock.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  delete ev.script;
  fs.writeFileSync(path.join(out, '20261210-gv-e2e-evidence.json'), JSON.stringify(ev, null, 1));
  console.log(JSON.stringify({ ok: !!ev.ok, error: ev.error, steps: ev.steps.length }));
  if (!ev.ok) process.exit(1);
}
run().catch(e => { console.error(e.stack || e.message); process.exit(1); });
