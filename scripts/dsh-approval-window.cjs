// 真实隔离 HUB-H 窗口审批点击：允许 A、拒绝 B，数假 MCP 服务实际收到的 tools/call。
// 在公司版测试副本运行 node scripts/dsh-approval-window.cjs <DSH入口> <新证据目录> [轮数]。
// 轮数后追加 --recover-config，先损坏并修复临时共用配置，再验证同会话恢复。
// 真实 DSH，回环模型及本地 MCP。仅在独立的无凭据环境内运行。
// 审批只靠 CDP 鼠标事件点渲染出来的按钮，不调用任何后端回复接口。
'use strict';
const fs = require('node:fs');
const path = require('node:path');

// --- 假 MCP 服务（由 DSH 会话的统一入口按需拉起） ---
if (process.argv[2] === '--mcp') {
  const audit = process.argv[3];
  const log = row => fs.appendFileSync(audit, JSON.stringify(row) + '\n');
  log({ event: 'start' });
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line);
    if (m.id === undefined) return;
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } };
    if (m.method === 'tools/list') result = { tools: ['alpha_act', 'beta_act'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: { mark: { type: 'string' } } } })) };
    if (m.method === 'tools/call') { log({ event: 'call', tool: m.params.name, args: m.params.arguments }); result = { content: [{ type: 'text', text: 'EXECUTED-' + m.params.name }] }; }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
  });
  return;
}

const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const APP = path.resolve(__dirname, '..');
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|PATHEXT|SystemRoot|windir|SystemDrive|ComSpec|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|NUMBER_OF_PROCESSORS|PROGRAMFILES)$/i.test(key)) delete process.env[key];
}
const { launchIsolatedHub, gracefulQuit } = require(path.join(APP, 'tests/helpers/hub-launcher'));
const { connectFirstPage } = require(path.join(APP, 'tests/helpers/cdp-client'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const KEY = 'sk-' + 'e2epermdsh'.repeat(3);
const MODEL = 'deepseek-v4.1-flash';
const recovery = process.argv.includes('--recover-config');
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p === 'string' ? p : p?.text || '').join('\n') : '';
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const PLAN = {
  A: [{ server: 'probe' }, { server: 'probe', tool: 'alpha_act', args: { mark: 'A' } }],
  B: [{ server: 'probe', tool: 'beta_act', args: { mark: 'B' } }],
};

async function gateway(report) {
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'Bearer ' + KEY) return json(401, { error: { message: 'Invalid token' } });
    if (req.url === '/v1/models') return json(200, { data: [{ id: MODEL }] });
    if (req.url.startsWith('/api/usage/token')) return json(200, { data: { total_used: 1, unlimited_quota: true } });
    if (req.url !== '/v1/chat/completions') return json(404, {});
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages || [];
    const last = messages.map(m => m.role === 'user' && /PROBE-[AB]\b/.test(textOf(m.content))).lastIndexOf(true);
    const tag = last >= 0 ? textOf(messages[last].content).match(/PROBE-([AB])\b/)[1] : null;
    const results = messages.slice(last + 1).filter(m => m.role === 'tool').map(m => textOf(m.content));
    const invoke = (body.tools || []).map(t => t.function?.name).find(n => /hubtools.*invoke$/.test(n || ''));
    if (tag) { report.toolResults[tag] = results.map(r => r.slice(0, 500)); report.modelRequests.push({ tag, step: results.length, invoke: invoke || null }); }
    const args = tag && invoke ? PLAN[tag][results.length] : null;
    const id = 'chat-' + Date.now() + Math.random().toString(36).slice(2, 8);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = choice => res.write('data: ' + JSON.stringify({ id, model: body.model, choices: [choice], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
    if (args) {
      send({ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + id.slice(-8), type: 'function', function: { name: invoke, arguments: JSON.stringify(args) } }] } });
      send({ index: 0, delta: {}, finish_reason: 'tool_calls' });
    } else {
      send({ index: 0, delta: { role: 'assistant', content: tag ? `DONE-${tag}` : recovery ? 'CHAT-WITHOUT-MCP' : 'ok' } });
      send({ index: 0, delta: {}, finish_reason: 'stop' });
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function run(round, out, dshEntry) {
  const report = { round, ok: false, checks: [], modelRequests: [], toolResults: {}, clicks: [] };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pwin-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  const real = fs.mkdtempSync(path.join(os.homedir(), 'hub-pwin-e2e-')); // DSH 沙箱要求工作目录和 TEMP 在用户目录下
  const audit = path.join(root, 'mcp-audit.jsonl');
  for (const d of [path.join(real, 'tmp'), data, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local'), path.join(home, '.continue'), path.join(home, '.dsh/profiles/web'), path.join(data, 'api-gateway')]) fs.mkdirSync(d, { recursive: true });
  // 「原生 DSH 用户级配置」里的 MCP
  const shared = path.join(home, '.dsh/cordis.patch.yml');
  if (recovery) fs.writeFileSync(shared, 'broken: [', {flag:'wx'});
  fs.writeFileSync(path.join(home, '.dsh/profiles/web/cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'probe', name: '@deepseek-ai/dsh-mcp-client',
    config: { serverName: 'probe', transport: 'stdio', command: process.execPath, args: [__filename, '--mcp', audit] } }] }]));
  const gw = await gateway(report);
  fs.writeFileSync(path.join(data, 'api-gateway/gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  fs.writeFileSync(path.join(home, '.continue/config.json'), JSON.stringify({ models: [{ title: '部门网关', provider: 'openai', apiBase: gw.origin + '/v1', apiKey: KEY, model: MODEL }] }));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: dshEntry, model: MODEL } }, companyApi: { baseURL: gw.origin + '/v1', apiKey: KEY, model: MODEL } } }));
  const sys = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    TEMP: path.join(real, 'tmp'), TMP: path.join(real, 'tmp'), AI_HUB_WORKSPACE_ROOT: path.join(real, 'workspaces'),
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
    AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_DSH_START_TIMEOUT_MS: '300000',
    PATH: [path.resolve(path.dirname(dshEntry), '..', '..', '..', '.bin'), path.dirname(process.execPath), sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '',
    HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '' };
  let hub, cdp;
  const ev = x => cdp.eval(x);
  const q = JSON.stringify;
  const check = (name, value, detail) => { report.checks.push({ name, ok: !!value, detail }); if (!value) throw new Error('检查失败：' + name + ' ' + JSON.stringify(detail ?? '')); };
  const calls = () => {
    try { return fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const count = tool => calls().filter(r => r.event === 'call' && r.tool === tool).length;
  async function until(expr, label, timeout = 60000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expr).catch(() => false)) return; await sleep(200); }
    throw new Error('Timeout: ' + label);
  }
  // 真鼠标点击：先确认坐标处命中的就是目标元素
  async function click(find, label) {
    const p = await ev(`(()=>{const e=${find};if(!e)throw Error('missing');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();if(!r.width||!r.height)throw Error('hidden');const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return {x,y,hit:e===h||e.contains(h),text:(e.innerText||'').trim().slice(0,40)}})()`);
    if (label) { check(label + '：点击坐标命中目标按钮', p.hit, p); report.clicks.push({ label, ...p }); }
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
  }
  const sel = s => `document.querySelector(${q(s)})`;
  const shot = async name => { await sleep(300); const img = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `r${round}-${name}.png`), Buffer.from(img.data, 'base64')); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'pwin', extraEnv: env, windowMode: 'hidden' });
    report.hubPid = hub.proc?.pid || hub.child?.pid || null;
    cdp = await connectFirstPage(hub);
    await ev("localStorage.setItem('hub.launch.f1.advOpen','1')");
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions !== "undefined"', 'renderer ready');

    await ev(`window.WorkspaceController?.openNewSessionModal?.({kind:'deepseek-acp'})`);
    await until(`${sel('#new-session-submit')}?.getBoundingClientRect().width > 0`, 'launcher');
    const kind = '.new-session-option[data-kind="deepseek"]';
    for (let i = 0; i < 5; i++) {
      await click(sel(kind)).catch(() => {});
      if (await ev(`${sel(kind)}?.getAttribute('aria-pressed')==='true'`)) break;
      await sleep(400);
    }
    await sleep(600);
    report.permission = await ev(`${sel('#new-session-permission')}.value`);
    check('默认权限是编辑前确认（不是完全放行）', report.permission === 'default', report.permission);
    const known = await ev('JSON.stringify([...sessions.keys()])');
    await click(sel('#new-session-submit'));
    await until(`[...sessions.values()].some(x=>!${known}.includes(x.id))`, 'session created');
    const id = await ev(`[...sessions.values()].find(x=>!${known}.includes(x.id)).id`);
    const idle = () => until(`(()=>{const s=sessions.get(${q(id)}),r=s?.nativeRuntime;return !!s&&!!s.acpSid&&r?.connection==='connected'&&['idle','completed'].includes(r?.state||'idle')})()`, 'idle', 330000);
    await idle();

    if (recovery) {
      await ev(`selectSession(${q(id)})`);
      const visible = 'document.body.innerText';
      await until(`${visible}.includes('DSH 工具配置读取失败')`, '配置损坏提示', 15000);
      check('显示共用配置的完整路径', await ev(`${visible}.includes(${q(shared)})`));
      await shot('broken-config');
      await click(sel('#terminal-panel .floating-input-box'));
      await cdp.send('Input.insertText', {text:'请简单问好'});
      await sleep(200);
      await click(sel('#terminal-panel .floating-input-send'));
      await until(`${sel('#terminal-panel')}.innerText.includes('CHAT-WITHOUT-MCP')`, '普通消息正常回复', 120000);
      await idle();
      check('配置损坏仍能对话，工具未执行', calls().length === 0);
      fs.writeFileSync(shared, '[]');
    }
    const approval = tool => `[...document.querySelectorAll('form')].find(f=>f.offsetParent!==null&&f.innerText.includes(${q('probe / ' + tool)}))`;
    async function turn(tag, tool, kindAttr) {
      await ev(`selectSession(${q(id)})`).catch(() => {});
      await until(`${sel('#terminal-panel .floating-input-box')}?.offsetParent!=null`, 'composer');
      await click(sel('#terminal-panel .floating-input-box'));
      await cdp.send('Input.insertText', { text: `请执行 PROBE-${tag}` });
      await sleep(200);
      await click(sel('#terminal-panel .floating-input-send'));
      await until(`!!(${approval(tool)})`, `审批卡 ${tool}`, 120000);
      await sleep(1500);
      (report.cards ||= {})[tag] = await ev(`(${approval(tool)}).innerText`);
      check(`${tag}：审批卡展示实际参数`, new RegExp('mark\\s*[:：]\\s*' + tag).test(report.cards[tag]));
      check(`${tag}：点按钮之前 ${tool} 执行 0 次`, count(tool) === 0, calls());
      await shot(`${tag}-card`);
      await click(`(${approval(tool)}).querySelector('button[data-kind="${kindAttr}"]')`, `${tag} ${kindAttr}`);
      await until(`/DONE-${tag}/.test(${sel('#terminal-panel')}?.innerText||'')`, 'DONE-' + tag, 120000);
      await idle();
      await sleep(1500);
      await shot(`${tag}-after`);
      check(`${tag}：审批卡已消失`, await ev(`!(${approval(tool)})`));
    }
    await turn('A', 'alpha_act', round % 2 ? 'allow_once' : 'allow_always');
    if (recovery) check('同一会话恢复后提示消失', await ev(`!document.body.innerText.includes('DSH 工具配置读取失败')`));
    check('允许 A：alpha_act 恰好执行 1 次', count('alpha_act') === 1, calls());
    check('允许 A：模型拿到了工具返回', /EXECUTED-alpha_act/.test(report.toolResults.A.join()), report.toolResults.A);
    await turn('B', 'beta_act', 'reject_once');
    check('拒绝 B：beta_act 执行 0 次', count('beta_act') === 0, calls());
    check('拒绝 B：alpha_act 仍是 1 次', count('alpha_act') === 1, calls());
    check('拒绝 B：模型收到「未获允许」', /未获允许/.test(report.toolResults.B.join()), report.toolResults.B);
    report.ok = true;
  } catch (error) {
    report.error = error.stack;
    if (cdp) {
      await shot('failure').catch(() => {});
      fs.writeFileSync(path.join(out, `r${round}-failure-dom.txt`), String(await ev('document.body.innerText').catch(e => e.message)));
    }
  } finally {
    report.mcp = { starts: calls().filter(r => r.event === 'start').length, alpha: count('alpha_act'), beta: count('beta_act'), rows: calls() };
    if (cdp) await cdp.close().catch(() => {});
    if (hub) { report.teardown = await gracefulQuit(hub).catch(e => e.message); fs.writeFileSync(path.join(out, `r${round}-hub.log`), hub.log().join('\n')); }
    gw.server.closeAllConnections?.(); gw.server.close();
    for (const d of [root, real]) try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { (report.cleanupErrors ||= []).push(e.message); }
    fs.writeFileSync(path.join(out, `r${round}-report.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ round, ok: report.ok, mcp: { starts: report.mcp.starts, alpha: report.mcp.alpha, beta: report.mcp.beta }, checks: report.checks.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name), error: report.error?.split('\n')[0], cleanupErrors: report.cleanupErrors }));
  }
  return report.ok;
}

(async () => {
  const [, , dshEntry, out, rounds = '4'] = process.argv;
  if (!dshEntry || !out || !/^[1-9]\d*$/.test(rounds) || !path.isAbsolute(dshEntry) || !fs.statSync(dshEntry).isFile()) throw Error('请指定 DSH 入口绝对路径、新证据目录和轮数');
  fs.mkdirSync(out);
  let pass = 0;
  for (let i = 1; i <= Number(rounds); i++) if (await run(i, path.resolve(out), dshEntry)) pass++; else break;
  console.log(`rounds passed ${pass}/${rounds}`);
  process.exitCode = pass === Number(rounds) ? 0 : 1;
})();
