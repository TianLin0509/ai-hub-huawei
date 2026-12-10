'use strict';
// C12「员工助手用上已领的免费模型」真实界面（2026-12-10）。
// 隔离 Hub + 假的员工助手本机服务 + 本机模拟网关（OpenAI 兼容，流式），本机没有 CodeAgent（= 公司模型用不了，新人常见形态）：
//   打开员工助手页 → 一键接入 → 第 3 步就地给「改用免费模型继续」（不再只有「重试」）→ 点它：领 key（w3 领取这一步在页面里换成
//   「把模拟网关的 key 存进默认源」，其余走真实代码）→ 员工助手里那一条改成免费模型线路（Key 带 __gw）→ 自动「试一次」经本机代理到网关拿到回复
//   → 页面写明「当前线路：免费模型」→ 再经同一条路发一次带工具的请求，网关收到 tools 并回 tool_calls。
// 用法：node tests/e2e-weclaw-free-model-cdp.js [截图目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/weclaw-free-model-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const KEY = 'weclaw-free-e2e-key';
const MODELS = ['deepseek-v4.1-flash', 'qwen3-32b'];

function fakeWeclaw(port) {
  const state = { provider: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const send = (code, json) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (req.url === '/v1/health') return send(200, { status: 'ok', userId: 'tester' });
      if (req.url === '/v1/config/opencode/global/models' && req.method === 'GET') {
        const providers = [{ id: 'myagent', name: '体验模型', options: {}, models: { Qwen: {} } }];
        if (state.provider) providers.push({ id: 'myprovider_hubh', name: state.provider.name, options: state.provider.options, models: state.provider.models });
        return send(200, { providers });
      }
      if (req.url.endsWith('/models/provider') && req.method === 'PUT') { state.provider = JSON.parse(body).myprovider_hubh; return send(200, { ok: true, pendingReload: false }); }
      if (req.url.endsWith('/models/provider/myprovider_hubh') && req.method === 'DELETE') { state.provider = null; return send(200, { ok: true }); }
      return send(404, {});
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, state })));
}
function fakeGateway() {
  const seen = { chats: 0, tools: 0, models: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"Invalid token"}}'); }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
    if (req.url.startsWith('/api/usage/token')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":{"total_used":1,"unlimited_quota":true}}'); }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.chats++; seen.models.push(body.model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = o => res.write('data: ' + JSON.stringify(o) + '\n\n');
    if (Array.isArray(body.tools) && body.tools.length) {
      seen.tools++;
      send({ id: 'c', model: body.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: body.tools[0].function.name, arguments: '{"city":"上海"}' } }] } }] });
      send({ id: 'c', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      for (const piece of ['收', '到']) { send({ id: 'c', model: body.model, choices: [{ index: 0, delta: { content: piece } }] }); await _waitMs(20); }
      send({ id: 'c', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    res.end('data: [DONE]\n\n');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, origin: `http://127.0.0.1:${server.address().port}` })));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-weclaw-free-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'api-gateway'), { recursive: true });
  const agentPort = await freePort(), fake = await fakeWeclaw(agentPort), gw = await fakeGateway();
  // 网关地址指向模拟网关（真实用户是预填的公司网关）；还没有 key（= 还没领免费模型）。
  fs.writeFileSync(path.join(dataDir, 'api-gateway', 'gateway.json'), JSON.stringify({ baseURL: gw.origin + '/v1' }));
  const result = { passed: false, checks: [], fixture: '隔离 Hub，本机无 CodeAgent，假员工助手本机服务，本机模拟网关；w3 领取一步在页面里换成存模拟网关的 key' };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'weclaw-free', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(root, 'no-codeagent', 'codeagentcli.exe'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      AI_HUB_WECLAW_BASE: `http://127.0.0.1:${agentPort}`,
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr).catch(() => false)) return; await _waitMs(150); } throw Error('等待超时：' + what); };
    const shot = async name => { await _waitMs(300); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(s.data, 'base64')); };
    const text = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`);
    await until(`(()=>{const b=document.getElementById('btn-weclaw');return !!b&&!b.hidden&&b.offsetWidth>0})()`, '员工助手入口');
    await c.eval(`document.getElementById('btn-weclaw').click()`);
    await until(`!!document.querySelector('#weclaw-page [data-wc="connect"], #weclaw-page [data-wc="use-free"]')`, '第 3 步按钮', 60000);
    // 先「一键接入」（老用户的习惯路径）；公司上游用不了时第 3 步就地给「改用免费模型继续」
    if (await c.eval(`!!document.querySelector('#weclaw-page [data-step="3"] [data-wc="connect"]')`)) await c.eval(`document.querySelector('#weclaw-page [data-step="3"] [data-wc="connect"]').click()`);
    await until(`!!document.querySelector('#weclaw-page [data-step="3"] [data-wc="use-free"]')`, '第 3 步出现「改用免费模型继续」', 120000);
    result.step3Before = (await text('#weclaw-page [data-step="3"]')).replace(/\s+/g, ' ');
    assert.match(result.step3Before, /改用免费模型继续/);
    assert.match(result.step3Before, /没装 CodeAgent|没有模型权限/);
    result.checks.push('公司模型用不了：第 3 步就地给「改用免费模型继续」和原因');
    await shot('1-没权限-就地给按钮');
    // w3 一键领取需要真实 W3 登录：页面里把「领取」换成存模拟网关的 key（真实领取成功后同样是把 key 存进默认源）
    await c.eval(`(() => { const { ipcRenderer } = require('electron'); const orig = ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke = async (ch, ...a) => { if (ch === 'api-gateway:claim-free') { window.__claimUseFor = a[0] && a[0].useFor; await new Promise(r => setTimeout(r, 800)); return orig('api-gateway:save', { apiKey: ${JSON.stringify(KEY)}, baseURL: ${JSON.stringify(gw.origin + '/v1')} }); } return orig(ch, ...a); };
      return true; })()`);
    await c.eval(`document.querySelector('#weclaw-page [data-step="3"] [data-wc="use-free"]').click()`);
    await until(`!!document.querySelector('#weclaw-page [data-wc-free="busy"]')`, '点下即显示进行到哪一步', 3000);
    result.progress = await text('#weclaw-page [data-wc-free]');
    await until(`!!document.querySelector('#weclaw-page [data-step="4"][data-state="done"]')`, '切好后自动「试一次」成功', 90000);
    result.useFor = await c.eval('window.__claimUseFor');
    assert.deepEqual(result.useFor, [], '员工助手领 key 不改 Claude Code / Codex / DSH 的线路');
    assert.ok(fake.state.provider, '员工助手收到配置');
    assert.match(fake.state.provider.options.apiKey, /\.weclaw__gw$/, '员工助手改走免费模型线路');
    assert.deepEqual(Object.keys(fake.state.provider.models).sort(), MODELS.slice().sort());
    result.route = (await text('#weclaw-page .wcx-route')).trim();
    assert.match(result.route, /当前线路：(免费模型|API 网关)/); // 真实领取的 key 带「免费」来源标记，显示「免费模型」；这里存的是模拟 key
    result.step3After = (await text('#weclaw-page [data-step="3"]')).replace(/\s+/g, ' ');
    result.step4After = (await text('#weclaw-page [data-step="4"]')).replace(/\s+/g, ' ');
    assert.equal(gw.seen.chats >= 1, true, '试一次经本机代理到了网关');
    result.checks.push('一键切到免费模型：员工助手那一条改成 __gw，自动试一次经本机代理拿到网关回复，页面写明当前线路');
    await shot('2-一键切换后-已接入免费模型');
    // 带工具的一次请求：按员工助手同样的方式（OpenAI 兼容、流式、Key 用写进员工助手的那一把）
    const { baseURL, apiKey } = fake.state.provider.options;
    const res = await fetch(baseURL + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: MODELS[0], stream: true, messages: [{ role: 'user', content: '上海天气' }],
        tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }] }) });
    const sse = await res.text();
    result.toolCall = { status: res.status, gatewayToolRequests: gw.seen.tools, sawToolCall: /get_weather/.test(sse) };
    assert.equal(res.status, 200);
    assert.equal(gw.seen.tools, 1, '网关收到带 tools 的请求');
    assert.equal(result.toolCall.sawToolCall, true, '工具调用原样回到员工助手');
    result.checks.push('带工具的请求经免费模型线路往返：网关收到 tools，tool_calls 原样回来');
    result.passed = true;
  } catch (error) {
    result.error = error.stack || String(error);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'fail.png'), Buffer.from(s.data, 'base64')); result.page = await c.eval(`document.querySelector('#weclaw-page')?.innerText?.slice(0, 1500) || ''`); } } catch { /* 截不到图 */ }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub).catch(e => String(e));
    if (c) await c.close().catch(() => {});
    fake.server.close(); gw.server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    process.exit(result.passed ? 0 : 1);
  }
})();
