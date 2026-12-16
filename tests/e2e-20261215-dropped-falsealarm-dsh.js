'use strict';
// （acp-prompt-queue，sendStatus 'queued'）；此时打开「后台」（channel:takeover → pty，热挂接）触发待发箱对账，
// 旧代码把这两条标成「这句话可能没送到」，点「不发」后挂红条「消息没发出去：dropped」。修复后应全程不标。
// 底子抄 tests/e2e-dsh-card-permission-switch-cdp.js：隔离 Hub + 真实 DSH CLI + 本地模拟 API 网关
// （模拟模型按提示里的标记调用 DSH 的 pwsh 工具）。
// 用法：[DSH_E2E_ENTRY=<@deepseek-ai/dsh/lib/bin.js>] node tests/e2e-20261215-dropped-falsealarm-dsh.js [--out <产物目录>]
//   不给 DSH_E2E_ENTRY 时在本机常见位置自动找（Hub 的 CLI 组件目录、npm 全局目录、有界深度遍历）；找不到退出码 2。
// 判定：采样全程零重发条、零「可能没送到」卡、零 dropped；「后台」成功打开；两条按序各一次到达模型；三条回复齐全。失败退出码 1。
// 窗口隐藏，不写剪贴板，结束 gracefulQuit。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : '';
const q = JSON.stringify;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const TAG = '20261215-dropped-falsealarm-dsh';
const OUT = path.resolve(arg('--out') || path.join(__dirname, '..', 'artifacts', TAG));
const KEY = 'sk-' + 'e2edropdsh'.repeat(3);
const MODELS = ['deepseek-v4.1-flash', 'glm-5.3-flash'];
const LONG_CMD = 'Start-Sleep -Seconds 60; Write-Output finished';
const PROMPT_A = '请执行 LONG-CMD';
const PROMPT_2 = 'ORDER-2 第二条';
const PROMPT_3 = 'ORDER-3 第三条';
const MARK = /\b(LONG-CMD|ORDER-2|ORDER-3)\b/g;

const report = { ok: false, pass: false, checks: [], requests: [], modelReplies: [], samples: [], shots: [], notes: [], sendReceipts: [] };
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n') : '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) if (dir && fs.existsSync(path.join(dir, name + ext))) return dir;
  }
  return null;
}

// ---- 定位 DSH 入口：照 core/cli-tools/registry.js（<Hub 数据目录>/tools/installed.json 里的 dsh.dir）
// 与 core/dsh-cli-profile.js（npm 全局目录 / PATH 上的 dsh.cmd）的找法，再加有界深度遍历兜底 ----
const ENTRY_REL = path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const SKIP_DIRS = new Set(['node_modules', '.git', 'temp', 'tmp', 'cache', 'caches', 'packages', 'microsoft', 'google', 'mozilla', 'nvidia',
  'nvidia corporation', 'crashdumps', 'd3dscache', 'docker', 'jetbrains', 'pip', 'conda', 'anaconda3', 'miniconda3', '.cache', '.conda',
  '.vscode', '.cursor', '.gradle', '.m2', '.nuget', '.rustup', '.cargo', 'onedrive', 'downloads', 'documents', 'pictures', 'videos', 'music',
  'desktop', 'transcripts', 'images', 'workspaces', 'logs', 'electron', 'appdata']);
function findDshEntry(env = process.env) {
  const tried = [];
  const ok = file => { tried.push(file); try { return fs.statSync(file).isFile(); } catch { return false; } };
  if (env.DSH_E2E_ENTRY) return ok(env.DSH_E2E_ENTRY) ? { entry: path.resolve(env.DSH_E2E_ENTRY), via: 'DSH_E2E_ENTRY', tried } : { entry: null, via: 'DSH_E2E_ENTRY 指向的文件不存在', tried };
  const home = env.USERPROFILE || os.homedir(), local = env.LOCALAPPDATA || '', roaming = env.APPDATA || '';
  // 1) Hub 自管的 CLI 组件：各 Hub 数据目录（社区版 ~/.ai-hub-community 及同类 ~/.ai-hub*、~/.claude-session-hub*）下 tools/installed.json
  const dataDirs = [];
  if (env.CLAUDE_HUB_DATA_DIR) dataDirs.push(env.CLAUDE_HUB_DATA_DIR);
  try { for (const n of fs.readdirSync(home)) if (/^\.(ai-hub|claude-session-hub|hubh)/i.test(n)) dataDirs.push(path.join(home, n)); } catch {}
  const toolRoots = [env.AI_HUB_CLI_TOOLS_DIR, ...dataDirs.map(d => path.join(d, 'tools'))].filter(Boolean);
  for (const root of toolRoots) {
    let rec = null; try { rec = JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8').replace(/^\uFEFF/, '')); } catch {}
    const dir = rec?.tools?.dsh?.dir;
    if (dir && ok(path.join(path.resolve(root, ...String(dir).split('/')), ENTRY_REL))) return { entry: path.join(path.resolve(root, ...String(dir).split('/')), ENTRY_REL), via: 'hub-tools:' + root, tried };
  }
  // 2) npm 全局目录与 PATH 上的 dsh.cmd 所在目录
  const globals = [env.NPM_CONFIG_PREFIX, roaming && path.join(roaming, 'npm'), local && path.join(local, 'pnpm', 'global', '5')];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    if (['dsh.cmd', 'dsh.ps1', 'dsh'].some(n => fs.existsSync(path.join(dir, n)))) globals.push(dir, path.dirname(dir));
  }
  for (const dir of globals.filter(Boolean)) if (ok(path.join(dir, ENTRY_REL))) return { entry: path.join(dir, ENTRY_REL), via: 'npm-global:' + dir, tried };
  // 3) 有界遍历：%LOCALAPPDATA%、%APPDATA%、%USERPROFILE% 下最多 4 层，每层只看 <目录>/node_modules/@deepseek-ai/dsh/lib/bin.js，
  //    不钻进 node_modules 及常见大目录；总访问目录数封顶，避免在大盘上长时间扫描。
  let budget = 20000;
  const walk = (dir, depth) => {
    if (budget-- <= 0) return null;
    if (fs.existsSync(path.join(dir, ENTRY_REL))) { const f = path.join(dir, ENTRY_REL); tried.push(f); return f; }
    if (depth >= 4) return null;
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink() || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      const hit = walk(path.join(dir, e.name), depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  for (const root of [local, roaming, home].filter(Boolean)) {
    const hit = walk(root, 0);
    if (hit) return { entry: hit, via: 'walk:' + root, tried: tried.slice(-20) };
  }
  return { entry: null, via: 'not-found', tried: tried.slice(-20) };
}

// ---- 模拟 API 网关：LONG-CMD → pwsh 长命令，工具结果回来后回 DONE-A；ORDER-2 / ORDER-3 → 回同名文本 ----
async function startGateway() {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    if (req.url.startsWith('/api/usage/token')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":{"total_used":1,"unlimited_quota":true}}'); }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages || [];
    // DSH 会在用户原话后面再附上下文消息：按「最后一条带标记的用户消息」定位这一轮。
    const lastUser = messages.map(m => m.role === 'user' && /\b(LONG-CMD|ORDER-2|ORDER-3)\b/.test(textOf(m.content))).lastIndexOf(true);
    const tags = lastUser >= 0 ? [...new Set(textOf(messages[lastUser].content).match(MARK))] : [];
    const results = lastUser >= 0 ? messages.slice(lastUser + 1).filter(m => m.role === 'tool').map(m => textOf(m.content)) : [];
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const pwsh = (body.tools || []).find(t => t.function?.name === 'pwsh');
    if (pwsh && !report.pwshSchema) report.pwshSchema = { props: Object.keys(pwsh.function.parameters?.properties || {}), required: pwsh.function.parameters?.required || [] };
    const tag = tags.join('+') || null;
    report.requests.push({ t: Date.now(), tag, step: results.length, hasTools, toolResults: results.map(r => r.slice(0, 200)) });
    let call = null, reply = 'ok';
    if (tag === 'LONG-CMD' && pwsh && results.length === 0) {
      call = { command: LONG_CMD, description: 'long running probe command' };
      // pwsh 工具若有超时参数，放宽到 120 秒，免得 60 秒的命令被默认超时截断（格式按工具声明猜：带 ms 的按毫秒）。
      const tp = (report.pwshSchema?.props || []).find(p => /timeout/i.test(p));
      if (tp) call[tp] = /ms/i.test(tp) ? 120000 : 120;
      report.toolIssuedAt ||= Date.now();
    } else if (tag === 'LONG-CMD') reply = 'DONE-A';
    else if (tag) reply = tags.join(' ');
    const chatId = 'chat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
    if (call) {
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + chatId.slice(-8), type: 'function', function: { name: 'pwsh', arguments: JSON.stringify(call) } }] } }] });
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    } else {
      if (tag && hasTools) report.modelReplies.push({ t: Date.now(), tag, reply });
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: reply } }] });
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

// ---- 页面侧采样（toString 注入）----
function pageSample(sid) {
  const shown = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const s = sessions.get(sid);
  const strips = [...document.querySelectorAll('.composer-resend-strip')].filter(x => !x.hidden && shown(x)).map(x => ({ kind: x.dataset.kind || '', text: (x.innerText || '').trim().slice(0, 200) }));
  const decisions = [...document.querySelectorAll('.channel-decision')].filter(shown)
    .map(e => ({ kind: e.dataset.kind || '', done: e.classList.contains('done'), text: (e.innerText || '').trim().slice(0, 200) }));
  const body = document.body.innerText || '';
  const panel = document.getElementById('terminal-panel')?.innerText || body;
  const assistant = [...document.querySelectorAll('.turn-card.assistant')].filter(shown).map(c => c.innerText || '');
  const runtime = s?.nativeRuntime || s?.cliRuntime || null;
  const toolRun = !!(s && ((s.currentCardActivity && s.currentCardActivity.status === 'running')
    || (Array.isArray(s.liveToolActivities) && s.liveToolActivities.some(i => i && i.status === 'running'))));
  return {
    t: Date.now(), state: runtime?.state || '', toolRun, channel: s?.channelPrimary || s?.channel || null,
    strip: strips, decisions,
    uncertainCard: decisions.some(d => d.kind === 'uncertain-send' && !d.done), uncertainText: /可能没送到|可能未送达/.test(body),
    dropped: /\bdropped\b/i.test(body), notSent: /没发出去/.test(body),
    assistantText: assistant.join('\n').slice(-2000), panelText: panel.slice(-4000),
  };
}
// 包一层 ipcRenderer.invoke，记下输入框发出的 session:send-prompt 回执（能拿到就记；模块各自缓存了引用时拿不到）。
function pageHookSend() {
  if (window.__e2eSendLog) return 'already';
  window.__e2eSendLog = [];
  const orig = ipcRenderer.invoke.bind(ipcRenderer);
  ipcRenderer.invoke = async (ch, ...a) => {
    const r = await orig(ch, ...a);
    if (ch === 'session:send-prompt') {
      try { window.__e2eSendLog.push({ t: Date.now(), text: String(a[0]?.text || '').slice(0, 40), result: JSON.parse(JSON.stringify(r ?? null)) }); } catch { window.__e2eSendLog.push({ t: Date.now(), text: String(a[0]?.text || '').slice(0, 40), result: String(r) }); }
    }
    return r;
  };
  return 'hooked';
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const found = findDshEntry();
  report.dshEntry = found.entry; report.dshVia = found.via;
  if (!found.entry) {
    report.error = 'no-dsh'; report.dshTried = found.tried;
    fs.writeFileSync(path.join(OUT, `${TAG}-result.json`), JSON.stringify(report, null, 2));
    console.log(q({ ok: false, error: 'no-dsh', tried: found.tried.slice(-5) }));
    return 2;
  }
  const dshEntry = found.entry;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dropfa-dsh-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude');
  // DSH 的 Windows 沙箱要给工作目录和 TEMP 加完整性标记：D 盘工作根下被拒，放用户目录下（同底子）。
  const realRoot = fs.mkdtempSync(path.join(os.homedir(), 'hub-dropfa-dsh-e2e-'));
  fs.mkdirSync(path.join(realRoot, 'tmp'), { recursive: true });
  for (const dir of [home, data, claudeDir, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(data, 'api-gateway')]) fs.mkdirSync(dir, { recursive: true });
  const gw = await startGateway();
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue', 'config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: gw.origin + '/v1', apiKey: KEY, model: MODELS[0] }] }));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: dshEntry, model: MODELS[0] } },
    companyApi: { baseURL: gw.origin + '/v1', apiKey: KEY, model: MODELS[0] } } }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    TEMP: path.join(realRoot, 'tmp'), TMP: path.join(realRoot, 'tmp'),
    AI_HUB_WORKSPACE_ROOT: path.join(realRoot, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000',
    AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0',
    ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
    [pathKey]: [path.resolve(path.dirname(dshEntry), '..', '..', '..', '.bin'), whichDir('node'), system, path.join(system, 'WindowsPowerShell/v1.0')].filter(Boolean).join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '', DEEPSEEK_API_KEY: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };

  let hub = null, cdp = null, sid = '', samplerOn = false, samplerLoop = null;
  const check = (name, value, detail) => { report.checks.push({ name, ok: !!value, ...(detail === undefined ? {} : { detail }) }); return !!value; };
  const ev = expression => cdp.eval(expression);
  async function until(expression, label, timeout = 30000, step = 200) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expression).catch(() => false)) return; await sleep(step); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await ev(`(() => {const e=document.querySelector(${q(selector)});if(!e)throw Error('Missing control '+${q(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${q(selector)});return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function shot(name) {
    try {
      const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT, `${TAG}-${name}.png`);
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
      report.shots.push(file);
    } catch (e) { report.shots.push(name + ': 截图失败 ' + String(e.message || e).slice(0, 80)); }
  }
  const ipc = (ch, payload) => ev('(async () => { try { return await ipcRenderer.invoke(' + q(ch) + ', ' + q(payload) + '); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })()');
  const sample = () => ev('(' + pageSample.toString() + ')(' + q(sid) + ')');
  const brief = st => st && { channel: st.channel, phase: st.phase, outboxPending: st.outboxPending, outboxInFlight: st.outboxInFlight,
    uncertain: (st.uncertainSends || []).length, uncertainSends: st.uncertainSends, deferredTo: st.deferredTo, deferReason: st.deferReason, toolRunning: st.toolRunning, activeTool: st.activeTool };
  // 抄底子 openLauncher / create：真实启动中心建 DSH 卡片会话。
  async function create() {
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 15000);
    const sel = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) {
      await click(sel).catch(() => {});
      if (await ev(`document.querySelector(${q(sel)})?.getAttribute('aria-pressed')==='true'`)) break;
      await sleep(400);
    }
    await sleep(600);
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click('#new-session-submit');
    await until(`[...sessions.values()].some(x=>!${known}.includes(x.id)) || !!document.getElementById('new-session-error')?.innerText.trim()`, 'session created', 60000);
    const error = await ev('document.getElementById("new-session-error")?.innerText.trim() || ""');
    if (error) throw new Error('新建会话报错：' + error);
    return ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
  }
  const info = id => ev(`(()=>{const s=sessions.get(${q(id)});const r=s?.nativeRuntime||s?.cliRuntime;return s?{kind:s.kind,status:s.status,backend:s.runtimeBackend||null,card:s.cardRunMode||null,channel:s.channelPrimary||null,perm:s.permissionMode||null,acpSid:s.acpSid||null,conn:r?.connection||null,state:r?.state||null}:null})()`);
  const idle = id => until(`(()=>{const s=sessions.get(${q(id)});const r=s?.nativeRuntime;return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed'].includes(r?.state||'idle')})()`, 'idle ' + id, 330000, 500);
  // 运行中发消息：回车提交（发送按钮在运行中仍是发送，停止是单独的 .floating-input-stop）；回车没发走再点发送按钮。
  async function send(text) {
    const bar = `.floating-input-bar[data-session-id="${sid}"]`;
    const box = (await ev(`!!document.querySelector(${q(bar + ' .floating-input-box')})`)) ? bar + ' .floating-input-box' : '#terminal-panel .floating-input-box';
    const btn = box.replace('.floating-input-box', '.floating-input-send');
    await until(`(()=>{const b=document.querySelector(${q(box)});return b&&b.offsetParent!==null})()`, 'composer', 60000);
    await click(box);
    await cdp.send('Input.insertText', { text });
    await sleep(200);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(800);
    if (await ev(`(document.querySelector(${q(box)})?.textContent||'').includes(${q(text)})`)) {
      report.notes.push('回车后文字仍在输入框，改点发送按钮：' + text);
      await click(btn);
    }
    return Date.now();
  }
  function startSampler() {
    samplerOn = true;
    samplerLoop = (async () => {
      while (samplerOn) {
        try { const s = await sample(); const { panelText, ...rest } = s; report.samples.push({ ...rest, assistantText: rest.assistantText.slice(-300) }); report.lastPanel = panelText; }
        catch (e) { report.samples.push({ t: Date.now(), error: String(e.message || e).slice(0, 120) }); }
        await sleep(2000);
      }
    })();
  }
  const stopSampler = async () => { samplerOn = false; if (samplerLoop) await samplerLoop; };

  // Hub 认「DSH 已安装」看 core/dsh-cli-profile.js diagnoseDshRuntime：用 AI_HUB_DSH_CLI_ROOT 指定已有 DSH 组件目录（核心 + 终端界面包），
  // 不改那个目录、不建链接。
  const dshComp = path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(dshEntry)))));
  env.AI_HUB_DSH_CLI_ROOT = dshComp;
  report.dshRegistered = { comp: dshComp, via: 'AI_HUB_DSH_CLI_ROOT' };
  let exitCode = 1;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'dropfa-dsh', windowMode: 'hidden', extraEnv: env,
      ...(process.env.E2E_HUB_ROOT ? { entryPath: process.env.E2E_HUB_ROOT, cwd: process.env.E2E_HUB_ROOT } : {}) });
    cdp = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions !== "undefined" && typeof ipcRenderer !== "undefined"', 'renderer ready', 90000, 500);
    report.version = await ev("require('../package.json').version").catch(() => '');

    sid = await create();
    await idle(sid);
    report.session = await info(sid);
    report.channelInitial = brief(await ipc('channel:get-state', { sessionId: sid }));
    const structured = report.channelInitial?.channel === 'structured';
    check('DSH 卡片会话（ACP）走结构化主通道', report.session?.backend === 'acp' && structured, { session: report.session, channel: report.channelInitial?.channel });
    if (!structured) throw new Error('会话不在结构化主通道，测不到待发箱对账');
    report.hookSend = await ev('(' + pageHookSend.toString() + ')()').catch(e => 'hook-failed: ' + e.message);
    startSampler();

    // 2. 发长命令，等工具在跑
    await ev(`typeof selectSession==='function' && selectSession(${q(sid)})`).catch(() => {});
    const t0 = await send(PROMPT_A);
    report.sentAt = { A: t0 };
    const end = Date.now() + 30000;
    let running = null;
    while (Date.now() < end) {
      const s = await sample().catch(() => null);
      const st = await ipc('channel:get-state', { sessionId: sid }).catch(() => null);
      if (report.toolIssuedAt && (s?.toolRun || st?.toolRunning || st?.activeTool)) { running = s?.toolRun ? 'card-activity' : 'channel-state'; break; }
      if (report.toolIssuedAt && Date.now() - report.toolIssuedAt > 5000 && s?.state === 'running') { running = 'gateway-issued+runtime-running'; break; }
      await sleep(500);
    }
    report.runningSignal = running;
    check('长命令已在执行（30 秒内）', !!running, { toolIssuedAt: report.toolIssuedAt, signal: running });
    if (!running) throw new Error('30 秒内长命令没有开始执行');
    if (running !== 'card-activity' && running !== 'channel-state') report.notes.push('执行中判定降级：card-activity 与 channel-state 都没给出执行中信号，按网关已发出工具调用 + 运行时 running 判定');

    // 3. 间隔 3 秒连发两条
    await sleep(3000);
    report.sentAt.second = await send(PROMPT_2);
    await sleep(3000);
    report.sentAt.third = await send(PROMPT_3);
    await sleep(1000);
    report.sendReceipts = await ev('JSON.parse(JSON.stringify(window.__e2eSendLog || []))').catch(() => []);
    await shot('1-running-after-sends');

    // 4. 3 秒后打开「后台」（热挂接），8 秒后看待发箱；再收回，5 秒后再看
    await sleep(2000);
    report.channelBefore = brief(await ipc('channel:get-state', { sessionId: sid }));
    report.backstage = { open: await ipc('channel:takeover', { sessionId: sid, to: 'pty' }) };
    if (report.backstage.open?.deferred) {
      // 运行中默认登记成「本轮结束后接管」，不会立刻对账；改用界面「立即打开」同款参数。
      report.notes.push('takeover 回 deferred，改用 immediate:true（界面「立即打开」）');
      report.backstage.openImmediate = await ipc('channel:takeover', { sessionId: sid, to: 'pty', immediate: true });
    }
    await sleep(8000);
    report.backstage.stateOpen = brief(await ipc('channel:get-state', { sessionId: sid }));
    await shot('2-backstage-open');
    report.backstage.close = await ipc('channel:takeover', { sessionId: sid, to: 'structured' });
    await sleep(5000);
    report.backstage.stateAfter = brief(await ipc('channel:get-state', { sessionId: sid }));
    const opened = (report.backstage.openImmediate || report.backstage.open);
    const openOk = !!opened && opened.ok !== false && !opened.deferred && (opened.channel === 'pty' || report.backstage.stateOpen?.channel === 'pty');
    check('「后台」成功打开（通道切到 pty）', openOk, { open: report.backstage.open, openImmediate: report.backstage.openImmediate, chOpen: report.backstage.stateOpen?.channel });
    check('打开后台时待发箱没有「可能没送到」条目', (report.backstage.stateOpen?.uncertain || 0) === 0, report.backstage.stateOpen?.uncertainSends);
    check('收回后待发箱没有「可能没送到」条目', (report.backstage.stateAfter?.uncertain || 0) === 0, report.backstage.stateAfter?.uncertainSends);

    // 6. 等三条回复依次出现（自发长命令起上限 3 分钟）
    const hasReplies = () => {
      const order = report.modelReplies.map(r => r.reply);
      return order.includes('DONE-A') && order.includes('ORDER-2') && order.includes('ORDER-3');
    };
    const replyDeadline = t0 + 180000;
    while (Date.now() < replyDeadline && !hasReplies()) await sleep(1000);
    // 模型回完后等卡片显示出来（再多给 30 秒）
    const uiEnd = Math.min(Date.now() + 30000, replyDeadline + 30000);
    let fin = null;
    while (Date.now() < uiEnd) {
      fin = await sample().catch(() => null);
      const a = fin?.assistantText || '';
      if (/DONE-A/.test(a) && /ORDER-2/.test(a) && /ORDER-3/.test(a)) break;
      await sleep(1000);
    }
    await sleep(2000);
    await stopSampler();
    fin = await sample().catch(() => fin);
    report.final = fin && { strip: fin.strip, decisions: fin.decisions, uncertainCard: fin.uncertainCard, uncertainText: fin.uncertainText, dropped: fin.dropped, state: fin.state, assistantText: fin.assistantText.slice(-600) };
    await shot('3-final');

    // 7. 判定
    const S = report.samples.filter(s => !s.error);
    report.stats = {
      samples: S.length, samplerErrors: report.samples.length - S.length,
      stripSamples: S.filter(s => s.strip.length).length,
      uncertainSamples: S.filter(s => s.uncertainCard || s.uncertainText).length,
      droppedSamples: S.filter(s => s.dropped).length,
      notSentSamples: S.filter(s => s.notSent).length,
    };
    const st = report.stats;
    check('采样足够（≥10 次）', st.samples >= 10, st.samples);
    check('全程零重发条', st.stripSamples === 0 && !(fin?.strip || []).length, report.samples.find(s => s.strip?.length)?.strip);
    check('全程零「可能没送到」卡', st.uncertainSamples === 0 && !fin?.uncertainCard && !fin?.uncertainText, report.samples.find(s => s.uncertainCard || s.uncertainText)?.decisions);
    check('全程零 dropped', st.droppedSamples === 0 && !fin?.dropped);
    // 到达模型：每个标记在「没有工具结果的首个请求」（step 0、带工具声明）出现的次数与顺序
    const arrivals = report.requests.filter(r => r.tag && r.step === 0 && r.hasTools);
    report.modelOrder = arrivals.map(r => r.tag);
    const count = t => report.modelOrder.filter(x => x === t).length;
    check('两条按序各一次到达模型', count('LONG-CMD') === 1 && count('ORDER-2') === 1 && count('ORDER-3') === 1
      && report.modelOrder.indexOf('LONG-CMD') < report.modelOrder.indexOf('ORDER-2') && report.modelOrder.indexOf('ORDER-2') < report.modelOrder.indexOf('ORDER-3'), report.modelOrder);
    const replyOrder = report.modelReplies.map(r => r.reply);
    report.replyOrder = replyOrder;
    const a = fin?.assistantText || '';
    const uiPos = k => a.indexOf(k);
    report.uiReplyPositions = { 'DONE-A': uiPos('DONE-A'), 'ORDER-2': uiPos('ORDER-2'), 'ORDER-3': uiPos('ORDER-3') };
    const p = report.uiReplyPositions;
    check('回复齐全且按序（模型侧 DONE-A → ORDER-2 → ORDER-3，卡片可见）', hasReplies()
      && replyOrder.indexOf('DONE-A') < replyOrder.indexOf('ORDER-2') && replyOrder.indexOf('ORDER-2') < replyOrder.indexOf('ORDER-3')
      && p['DONE-A'] >= 0 && p['DONE-A'] < p['ORDER-2'] && p['ORDER-2'] < p['ORDER-3'], { replyOrder, ui: p });
    report.pass = report.checks.every(c => c.ok);
    report.ok = report.pass;
    exitCode = report.pass ? 0 : 1;
  } catch (error) {
    report.error = String(error && error.stack || error).slice(0, 1500);
    report.pass = false; report.ok = false;
    if (cdp) {
      await shot('failure');
      report.sessionsAtFailure = await ev('JSON.stringify([...sessions.values()].map(s => ({ id: s.id, kind: s.kind, status: s.status, backend: s.runtimeBackend, channel: s.channelPrimary, acpSid: s.acpSid, conn: s.nativeRuntime?.connection, state: s.nativeRuntime?.state, err: s.nativeActionError })))').catch(e => e.message);
      fs.writeFileSync(path.join(OUT, `${TAG}-failure-dom.txt`), String(await ev('document.body.innerText').catch(() => '')));
    }
    exitCode = 1;
  } finally {
    await stopSampler().catch(() => {});
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => 'failed: ' + e.message); try { fs.writeFileSync(path.join(OUT, `${TAG}-hub.log`), hub.log().join('\n')); } catch {} }
    gw.server.close();
    for (const dir of [realRoot, root]) {
      if (dir && path.isAbsolute(dir) && /hub-dropfa-dsh-/.test(path.basename(dir))) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 }); } catch (error) { (report.cleanupErrors ||= []).push(error.message); } }
    }
    const file = path.join(OUT, `${TAG}-result.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    const bs = report.backstage || {};
    console.log(q({ pass: !!report.pass, checks: report.checks.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name),
      uncertainOpen: bs.stateOpen ? bs.stateOpen.uncertain : null, inflightOpen: bs.stateOpen ? bs.stateOpen.outboxInFlight : null,
      uncertainAfter: bs.stateAfter ? bs.stateAfter.uncertain : null, chOpen: bs.stateOpen ? bs.stateOpen.channel : null,
      dshEntry: report.dshEntry, modelOrder: report.modelOrder || [], replyOrder: report.replyOrder || [], runningSignal: report.runningSignal || null,
      receipts: (report.sendReceipts || []).map(r => r.result && (r.result.sendStatus || (r.result.queued ? 'queued' : r.result.ok))),
      error: report.error ? report.error.split('\n')[0] : null, result: file }));
  }
  return exitCode;
}

module.exports = { findDshEntry, pageSample };
if (require.main === module) main().then(code => { process.exitCode = code; }, e => { console.error(String(e && e.stack || e)); process.exitCode = 1; });
