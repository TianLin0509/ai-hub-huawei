'use strict';
// 338 合车审查（Codex 2612150058-388710）的 3 条 P1 回归：
// P1-1 分支沿用源会话的「外接工具」选择；P1-2 卡片独立历史目录首发默认关闭；P1-3 网关转发的工具调用有超时终态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const NATIVE = '33333333-3333-4333-8333-333333333333';
const WIN = { skip: process.platform !== 'win32' };

test('P1-1：创建分支 / 前缀分支沿用源会话的外接工具选择；老会话没有这个字段就不带（保持原行为）', () => {
  const { planSessionFork } = require('../core/session-fork-plan');
  const fork = source => {
    const r = planSessionFork({ source: { cwd: os.tmpdir(), title: 't', ccSessionId: NATIVE, ...source } });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.opts;
  };
  assert.equal(fork({ id: 'a', kind: 'codeagent', taskMode: 'lean', codeagentTools: 'none' }).codeagentTools, 'none', '精简关了工具：分支也不加载');
  assert.equal(fork({ id: 'b', kind: 'codeagent', taskMode: 'standard', codeagentTools: 'all' }).codeagentTools, 'all');
  assert.equal(fork({ id: 'c', kind: 'codeagent' }).codeagentTools, undefined, '老会话：不补字段');
  assert.equal(fork({ id: 'd', kind: 'claude', codeagentTools: 'none' }).codeagentTools, undefined, '只管 CodeAgent');
  // 分支不是全新启动：带了明确选择就照选择，不会被「全新启动才按任务档补默认」漏掉
  const { effectiveTools } = require('../core/codeagent-tools-off');
  assert.equal(effectiveTools({ codeagentTools: 'none', branchSourceSessionId: 'a', taskMode: 'lean' }, { kind: 'codeagent', freshLaunch: false }), 'none');
});

test('P1-2（2026-12-17 改默认自动）：不设开关观察到原地续期即启用；用户设过 =0 的照旧不启用', WIN, t => {
  const home = require('../core/codeagent-card-home');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhome-338-'));
  t.after(() => {
    const d = home.cardDirFor(real, dataDir);
    try { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.lstatSync(p).isSymbolicLink()) { try { fs.rmdirSync(p); } catch { fs.unlinkSync(p); } } } } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  });
  const real = path.join(base, 'user', '.cac'), dataDir = path.join(base, 'data');
  fs.mkdirSync(path.join(real, 'projects'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const credFile = path.join(real, '.credentials.json');
  const creds = exp => fs.writeFileSync(credFile, JSON.stringify({ idaasOAuth: { xAuthToken: 't', xAuthExpires: exp, mtoken: 'm' } }));
  creds(1000);
  const prep = env => home.prepareCardConfigDir({ configDir: real, dataDir, env, platform: 'win32' }).dir;
  assert.equal(prep({}), '');
  creds(2000); // 原地续期（同一个文件）
  // 2026-12-17 起不设开关 = 自动：观察到原地续期就用独立目录；用户设过 =0 的照旧不用。
  assert.equal(prep({ AI_HUB_CODEAGENT_CARD_HISTORY: '0' }), '', '=0：即使观察到原地续期也不用独立目录');
  assert.ok(prep({}), '不设开关：观察到原地续期后用独立目录');
  assert.equal(home.mode({}), 'auto');
  assert.ok(prep({ AI_HUB_CODEAGENT_CARD_HISTORY: '1' }), '=1 强制启用');
});

function post(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
      res.on('end', () => {
        const type = String(res.headers['content-type'] || '');
        let messages = [];
        if (type.includes('text/event-stream')) messages = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
        else if (text) { try { messages = [JSON.parse(text)]; } catch { messages = []; } }
        resolve({ status: res.statusCode, headers: res.headers, messages, last: messages[messages.length - 1] });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('P1-3：网关转发的工具调用有超时——工具活着但不回时，按时报错、通知工具取消、清掉在途计数，之后照常可用', async t => {
  const G = require('../core/codeagent-mcp-gateway');
  assert.equal(G.callTimeoutMs({}), 30 * 60_000, '默认 30 分钟');
  assert.equal(G.callTimeoutMs({ AI_HUB_MCP_CALL_TIMEOUT_MIN: '5' }), 5 * 60_000);
  assert.equal(G.callTimeoutMs({ AI_HUB_MCP_CALL_TIMEOUT_MIN: '0' }), 0, '0 = 不限');
  const FAKE = path.join(__dirname, 'fixtures', '20261213-fake-mcp-server.cjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpgw-338-'));
  const killSync = pid => { try { process.kill(pid); } catch { /* 已退出 */ } };
  const gw = new G.McpGateway({ dataDir, idleMs: 0, killTree: pid => killSync(pid), killTreeSync: pid => killSync(pid), callTimeoutMs: 400 });
  t.after(() => { gw.shutdownSync(); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 工具进程刚结束、文件还占着：留给系统临时目录清理 */ } });
  await gw.start();
  const { url } = gw.register({ name: 'fake', config: { command: process.execPath, args: [FAKE, path.join(dataDir, 'srv.jsonl')], env: { FAKE_HOLD_MS: '60000' } },
    cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome: os.homedir() });
  const init = await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codeagent', version: 't' } } });
  const sid = init.headers['mcp-session-id'];
  await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': sid });
  const t0 = Date.now();
  const held = await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hold', arguments: {} } }, { 'Mcp-Session-Id': sid });
  const took = Date.now() - t0;
  assert.ok(held.last && held.last.error, '超时给错误终态：' + JSON.stringify(held.last));
  assert.equal(held.last.error.code, -32001);
  assert.match(held.last.error.message, /没有返回，已取消/);
  assert.ok(took < 15_000, '按超时收尾，不等工具 60 秒：' + took);
  const up = [...gw.upstreams.values()][0];
  assert.equal(up.inflight, 0, '在途计数已清（不再挡住闲置回收）');
  const echo = await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'still-ok' } } }, { 'Mcp-Session-Id': sid });
  assert.equal(echo.last.result.content[0].text, 'still-ok', '之后的调用照常');
});
