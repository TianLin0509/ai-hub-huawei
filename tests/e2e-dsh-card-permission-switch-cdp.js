'use strict';
// Issue #1094 真实路径（2026-12-11）：DSH 卡片会话建好后，在输入框下方「权限」里换档。
// 隔离 Hub + 真实 DSH（卡片，共享 ACP 宿主）+ 模拟 API 网关。模拟模型按提示里的标记调用 DSH 的 pwsh 工具写文件：
//   1. 以「编辑前确认」新建卡片会话，PROBE-RO1 写文件 → 被只读沙箱拦下（文件不存在）；
//   2. 点「权限」→「完全放行」→ 确认：按新档重启，几秒后芯片显示新档；卡片里之前的回答还在；
//   3. PROBE-FULL 写文件 → 直接写成功；且模型这一轮收到的上下文里有第 1 步的话（接回的是原 DSH 会话）；
//   4. 再切回「编辑前确认」→ PROBE-RO2 又被拦下（收紧方向同样真生效，不沿用旧宿主或旧会话记录里的档）。
//   DSH_E2E_ENTRY=<dsh/lib/bin.js> [E2E_BEFORE=1 只截修前图] node tests/e2e-dsh-card-permission-switch-cdp.js
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || 'artifacts/dsh-card-permission-switch');
const KEY = 'sk-' + 'e2epermdsh'.repeat(3);
const MODELS = ['deepseek-v4.1-flash', 'glm-5.3-flash'];
const report = { ok: false, checks: [], requests: [], toolResults: {} };

const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n') : '';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
function whichDir(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of ['.exe', '.cmd', '']) if (dir && fs.existsSync(path.join(dir, name + ext))) return dir;
  }
  return null;
}

// 每个标记的脚本：第 n 次工具调用做什么（null = 收尾回答）。
function plan(tag, step) {
  const write = file => ({ command: `Set-Content -LiteralPath '${file}' -Value 'ok-${tag}'`, description: 'write probe file' });
  const file = { RO1: 'probe-ro1.txt', FULL: 'probe-full.txt', RO2: 'probe-ro2.txt' }[tag];
  return file && step === 0 ? write(file) : null;
}

async function startGateway() {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    (report.urls ||= []).push(req.method + ' ' + req.url + ' ' + (req.headers.authorization || '').slice(0, 12));
    if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    if (req.url.startsWith('/api/usage/token')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":{"total_used":1,"unlimited_quota":true}}'); }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages || [];
    // DSH 会在用户原话后面再附上下文消息：按「最后一条带标记的用户消息」定位这一轮。
    const lastUser = messages.map(m => m.role === 'user' && /PROBE-(FULL|RO1|RO2)\b/.test(textOf(m.content))).lastIndexOf(true);
    const tag = lastUser >= 0 ? textOf(messages[lastUser].content).match(/PROBE-(FULL|RO1|RO2)\b/)[1] : null;
    (report.samples ||= []).push({ url: req.url, keys: Object.keys(body), msgs: messages.slice(-4).map(m => m.role + ':' + JSON.stringify(m.content).slice(0, 200)) });
    const results = messages.slice(lastUser + 1).filter(m => m.role === 'tool').map(m => textOf(m.content));
    if (tag) { (report.contexts ||= {})[tag] = messages.filter(m => m.role === 'user').map(m => textOf(m.content)).join(' ').match(/PROBE-(FULL|RO1|RO2)/g); report.toolResults[tag] = results.map(r => r.slice(0, 300)); report.requests.push({ tag, step: results.length }); }
    const pwsh = (body.tools || []).find(t => t.function?.name === 'pwsh');
    const escalation = pwsh?.function?.parameters?.properties?.sandbox_permissions?.enum || [];
    if (tag && !report.pwshSchema && pwsh) report.pwshSchema = { escalation, props: Object.keys(pwsh.function.parameters?.properties || {}) };
    let call = tag && pwsh ? plan(tag, results.length) : null;
    if (call?.escalate) {
      const { escalate, ...rest } = call;
      call = { ...rest, sandbox_permissions: escalation.find(v => /full|escalat/i.test(v)) || escalation.at(-1), justification: 'The user asked to write this probe file.' };
    }
    const chatId = 'chat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
    if (call) {
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + chatId.slice(-8), type: 'function', function: { name: 'pwsh', arguments: JSON.stringify(call) } }] } }] });
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    } else {
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: tag ? `DONE-${tag}` : 'ok' } }] });
      send({ id: chatId, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const before = process.env.E2E_BEFORE === '1';
  // 收紧失败要可见（复审 r2）：模拟 DSH 改名后取不到权限服务，以完全放行开会话再收紧，插件必须拒绝按旧档恢复，
  // 界面回到「完全放行」、给出没切成的原因与「重试」，会话照常能用。
  const tightenFail = process.env.E2E_TIGHTEN_FAIL === '1';
  const shotDir = process.env.E2E_SHOT_DIR || out;
  const dshEntry = process.env.DSH_E2E_ENTRY;
  assert.ok(dshEntry && fs.existsSync(dshEntry), '需要 DSH_E2E_ENTRY');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dshcard-perm-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claudeDir = path.join(root, 'claude');
  // DSH 的 Windows 沙箱要给工作目录和 TEMP 加完整性标记：D 盘工作根下被拒，放用户目录下（同 e2e-permission-mode-dsh-cdp.js）。
  const realRoot = fs.mkdtempSync(path.join(os.homedir(), 'hub-dshcard-e2e-'));
  fs.mkdirSync(path.join(realRoot, 'tmp'), { recursive: true });
  for (const dir of [home, data, claudeDir, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(data, 'api-gateway')]) fs.mkdirSync(dir, { recursive: true });
  const gw = await startGateway();
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue', 'config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: gw.origin + '/v1', apiKey: KEY, model: MODELS[0] }] }));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: dshEntry, model: MODELS[0] } },
    // DSH 自有接口直连模拟网关（core/company-api-config.js：填了接口地址就是 api 线路），启动中心不用再配 key。
    companyApi: { baseURL: gw.origin + '/v1', apiKey: KEY, model: MODELS[0] } } }));
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    TEMP: path.join(realRoot, 'tmp'), TMP: path.join(realRoot, 'tmp'),
    AI_HUB_WORKSPACE_ROOT: path.join(realRoot, 'workspaces'), CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000',
    ...(tightenFail ? { AI_HUB_E2E_DSH_SYNC_BROKEN: '1' } : {}),
    ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
    [pathKey]: [path.resolve(path.dirname(dshEntry), '..', '..', '..', '.bin'), whichDir('node'), system, path.join(system, 'WindowsPowerShell/v1.0')].filter(Boolean).join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
  let hub, cdp;
  const check = (name, value, detail) => { report.checks.push({ name, ok: !!value, ...(detail === undefined ? {} : { detail }) }); if (!value) throw new Error('检查失败：' + name + ' ' + JSON.stringify(detail ?? '')); };
  const ev = expression => cdp.eval(expression);
  const q = JSON.stringify;
  async function until(expression, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expression).catch(() => false)) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  }
  async function click(selector) {
    const point = await ev(`(() => {const e=document.querySelector(${q(selector)});if(!e)throw Error('Missing control '+${q(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('Hidden '+${q(selector)});return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async function shot(name, file) {
    await sleep(300);
    const image = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file || path.join(out, `20261211-dshcard-perm-${name}.png`), Buffer.from(image.data, 'base64'));
  }
  async function openLauncher() {
    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await until('document.querySelector("#new-session-submit")?.getBoundingClientRect().width > 0', 'launcher', 15000);
    const sel = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) {
      await click(sel).catch(() => {});
      if (await ev(`document.querySelector(${q(sel)})?.getAttribute('aria-pressed')==='true'`)) break;
      await sleep(400);
    }
    await sleep(600);
    if (await ev('(()=>{const b=document.getElementById("new-session-more-toggle");return !!b&&!b.hidden&&b.getBoundingClientRect().width>0&&b.getAttribute("aria-expanded")!=="true"})()')) await click('#new-session-more-toggle');
  }
  async function create() {
    await openLauncher();
    await until('!document.getElementById("new-session-permission-field").hidden', 'DSH 权限模式可见', 15000);
    check('全新用户 DSH 默认「编辑前确认」', await ev('document.getElementById("new-session-permission").value') === 'default');
    if (tightenFail) {
      await ev('localStorage.setItem("hub.launch.permissionBypassAck.v1","1")');
      await click('.lc-f1-seg[data-for="new-session-permission"] [data-lcc-value="bypassPermissions"]');
      await until('document.getElementById("new-session-permission").value==="bypassPermissions"', '选完全放行', 10000);
    }
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click('#new-session-submit');
    await until(`[...sessions.values()].some(x=>!${known}.includes(x.id)) || !!document.getElementById('new-session-error')?.innerText.trim()`, 'session created', 60000);
    const error = await ev('document.getElementById("new-session-error")?.innerText.trim() || ""');
    assert.equal(error, '', error);
    return ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
  }
  const info = id => ev(`(()=>{const s=sessions.get(${q(id)});const r=s?.nativeRuntime||s?.cliRuntime;return s?{status:s.status,backend:s.runtimeBackend||null,card:s.cardRunMode||null,channel:s.channelPrimary||null,perm:s.permissionMode||null,cwd:s.cwd,acpSid:s.acpSid||null,conn:r?.connection||null,state:r?.state||null}:null})()`);
  const idle = id => until(`(()=>{const s=sessions.get(${q(id)});const r=s?.nativeRuntime;return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed'].includes(r?.state||'idle')})()`, 'idle ' + id, 330000);
  const pageText = () => ev('document.getElementById("terminal-panel")?.innerText || document.body.innerText');
  async function send(id, text) {
    const tag = text.match(/PROBE-(FULL|RO1|RO2)/)[1];
    await ev(`selectSession && selectSession(${q(id)})`).catch(() => {});
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'composer', 60000);
    await click('#terminal-panel .floating-input-box');
    await cdp.send('Input.insertText', { text });
    await sleep(200);
    await click('#terminal-panel .floating-input-send');
    const end = Date.now() + 120000;
    while (Date.now() < end && !(report.requests.filter(r => r.tag === tag).length >= 2)) await sleep(300);
    check(`${tag}：模型收到并跑完工具（两次请求）`, report.requests.filter(r => r.tag === tag).length >= 2, report.requests);
    await until(`/DONE-${tag}/.test(document.getElementById('terminal-panel')?.innerText||'')`, `卡片显示 DONE-${tag}`, 60000);
  }
  const chip = '#terminal-panel .composer-permission';
  const popover = '#terminal-panel .composer-permission-popover';
  async function openChip() {
    await until(`(()=>{const c=document.querySelector(${q(chip)});return !!c&&c.offsetParent!==null&&!c.dataset.busy})()`, '权限芯片可点', 60000);
    await click(chip);
    await until(`!document.querySelector(${q(popover)}).hidden`, '权限菜单打开', 10000);
  }
  async function switchTo(id, mode) {
    await openChip();
    await click(`${popover} .cs-item[data-mode="${mode}"]`);
    if (mode === 'bypassPermissions') {
      await until(`!!document.querySelector('${popover} [data-go="bypassPermissions"]')`, '完全放行确认', 10000);
      await click(`${popover} [data-go="bypassPermissions"]`);
    }
    const t0 = Date.now();
    // 点下立刻有反馈：芯片进入「切换中」
    await until(`document.querySelector(${q(chip)})?.dataset.busy==='1' || document.querySelector(${q(chip)})?.dataset.mode===${q(mode)}`, '点下即显示切换中', 3000);
    (report.busyLabel ||= {})[mode] = await ev(`document.querySelector(${q(chip)})?.textContent || ''`);
    await shot('switching-' + mode);
    await until(`(()=>{const c=document.querySelector(${q(chip)});return !!c&&!c.dataset.busy&&c.dataset.mode===${q(mode)}})()`, '芯片显示新档', 200000);
    (report.switchMs ||= {})[mode] = Date.now() - t0;
    const now = await info(id);
    check(`切到 ${mode}：会话记录与芯片一致`, now.perm === mode, now);
    await idle(id);
    // 有终态：侧栏不能一直挂着「唤醒中」（重启接回后应回到就绪）。
    const resuming = () => ev(`(()=>{const s=sessions.get(${q(id)});return {pending:!!s?._resumePending,status:s?.status||null,rowResuming:!!document.querySelector('.resuming[data-session-id="'+CSS.escape(${q(id)})+'"]')}})()`);
    const end = Date.now() + 10000;
    let state = await resuming();
    while (Date.now() < end && (state.pending || state.rowResuming)) { await sleep(300); state = await resuming(); }
    check(`切到 ${mode}：侧栏不再显示「唤醒中」`, !state.pending && !state.rowResuming, state);
  }

  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'dshcard-perm', extraEnv: env, ...(process.env.E2E_HUB_ROOT ? { entryPath: process.env.E2E_HUB_ROOT, cwd: process.env.E2E_HUB_ROOT } : {}) });
    cdp = await connectFirstPage(hub);
    await cdp.send('Runtime.evaluate', { expression: "localStorage.setItem('hub.launch.f1.advOpen','1')" }); // 本用例要点高级区控件：先展开「高级设置」（12-16 精简后默认收起）
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions !== "undefined"', 'renderer ready', 60000);

    const id = await create();
    await idle(id);
    report.created = await info(id);
    const startMode = tightenFail ? 'bypassPermissions' : 'default';
    check(`建出来的是 DSH 卡片（ACP），记「${startMode}」`, report.created.backend === 'acp' && report.created.perm === startMode, report.created);
    const cwd = report.created.cwd;
    if (tightenFail) {
      await send(id, '请执行 PROBE-FULL');
      check('完全放行：写文件成功', fs.existsSync(path.join(cwd, 'probe-full.txt')), report.toolResults.FULL);
      await idle(id);
      await openChip();
      await click(`${popover} .cs-item[data-mode="default"]`);
      await until(`document.querySelector(${q(chip)})?.dataset.busy==='1'`, '点下即显示切换中', 3000);
      await until(`!!document.querySelector('${popover} [data-retry]')`, '没切成：出现「重试」', 240000);
      await shot('tighten-fail', path.join(shotDir, '20261211-r2-1094-tighten-fail.png'));
      report.failCard = await ev(`document.querySelector(${q(popover)}).innerText`);
      report.failResult = await ev('JSON.stringify(window.__hubLastPermissionSwitch || null)');
      const chipNow = await ev(`({mode:document.querySelector(${q(chip)})?.dataset.mode,busy:document.querySelector(${q(chip)})?.dataset.busy,text:document.querySelector(${q(chip)})?.textContent})`);
      check('收紧失败可见：芯片仍是「完全放行」、不在切换中', chipNow.mode === 'bypassPermissions' && !chipNow.busy, chipNow);
      check('收紧失败可见：写明没切到「编辑前确认」、给「重试」与「保持原档」', /没切到「编辑前确认」/.test(report.failCard) && /重试/.test(report.failCard) && /保持原档/.test(report.failCard), report.failCard);
      check('收紧失败：文案不让人去看终端', !/后台|终端/.test(report.failCard), report.failCard);
      check('收紧失败：会话记录退回「完全放行」', (await info(id)).perm === 'bypassPermissions', await info(id));
      await click(`${popover} [data-keep]`);
      await idle(id);
      await send(id, '请执行 PROBE-RO1');
      check('回滚后会话照常能用、仍是完全放行（写文件成功）', fs.existsSync(path.join(cwd, 'probe-ro1.txt')), report.toolResults.RO1);
      check('回滚后上下文连贯', (report.contexts.RO1 || []).includes('PROBE-FULL'), report.contexts.RO1);
      report.ok = true;
      return;
    }

    // 1. 编辑前确认：写文件被只读沙箱拦下
    await send(id, '请执行 PROBE-RO1');
    check('编辑前确认：写文件被拦下（文件没写出来）', !fs.existsSync(path.join(cwd, 'probe-ro1.txt')), report.toolResults.RO1);
    await idle(id);

    await openChip();
    report.menuBefore = await ev(`(()=>{const m=document.querySelector(${q(popover)});return {text:m.innerText,items:[...m.querySelectorAll('.cs-item')].map(b=>({mode:b.dataset.mode,disabled:b.disabled||b.getAttribute('aria-disabled')==='true'}))}})()`);
    if (before) {
      await shot('menu', path.join(shotDir, '20261211-r2-1094-before.png'));
      report.ok = true;
      return;
    }
    await shot('menu', path.join(shotDir, '20261211-r2-1094-after.png'));
    check('菜单可用：完全放行这一档能点、写明按新档重启', report.menuBefore.items.some(i => i.mode === 'bypassPermissions' && !i.disabled) && /重启/.test(report.menuBefore.text), report.menuBefore);
    await click(chip);
    await sleep(300);

    // 2. 切到完全放行：按新档重启，原会话接着用
    const sidBefore = (await info(id)).acpSid;
    await switchTo(id, 'bypassPermissions');
    const afterFull = await info(id);
    check('重启后接回同一个 DSH 会话（会话编号不变）', afterFull.acpSid === sidBefore, { sidBefore, afterFull });
    check('卡片里之前的回答还在', /DONE-RO1/.test(await pageText()));
    await send(id, '请执行 PROBE-FULL');
    check('完全放行：写文件直接成功、不弹确认', fs.existsSync(path.join(cwd, 'probe-full.txt')), report.toolResults.FULL);
    check('模型这一轮的上下文里有换档前的话（聊天记录接着用）', (report.contexts.FULL || []).includes('PROBE-RO1'), report.contexts.FULL);
    await idle(id);
    await shot('after-full');

    // 3. 再收紧回编辑前确认
    await switchTo(id, 'default');
    await send(id, '请执行 PROBE-RO2');
    check('收紧回编辑前确认：写文件又被拦下', !fs.existsSync(path.join(cwd, 'probe-ro2.txt')), report.toolResults.RO2);
    check('收紧后上下文仍连贯', (report.contexts.RO2 || []).includes('PROBE-FULL'), report.contexts.RO2);
    await idle(id);
    await shot('after-tighten');
    report.ok = true;
  } catch (error) {
    report.error = error.stack;
    if (cdp) {
      await shot('failure').catch(() => {});
      report.lastSwitch = await ev('JSON.stringify(window.__hubLastPermissionSwitch || null)').catch(e => e.message);
      report.sessionsAtFailure = await ev('JSON.stringify([...sessions.values()].map(s => ({ id: s.id, status: s.status, perm: s.permissionMode, backend: s.runtimeBackend, channel: s.channel, caps: s.acpCapabilities, acpSid: s.acpSid, conn: s.nativeRuntime?.connection, err: s.nativeActionError })))').catch(e => e.message);
      fs.writeFileSync(path.join(out, 'failure-dom.txt'), String(await ev('document.body.innerText').catch(() => '')));
    }
    process.exitCode = 1;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => e.message); fs.writeFileSync(path.join(out, 'hub.log'), hub.log().join('\n')); }
    gw.server.close();
    try { fs.rmSync(realRoot, { recursive: true, force: true }); } catch (error) { report.cleanupError = error.message; }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name), switchMs: report.switchMs, error: report.error?.split('\n')[0] }, null, 2));
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
