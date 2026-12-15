'use strict';
// 工具按需整条链路（替身 serve，非真机）：acquireLazyMcpHost → 真 ServeHost（spawnImpl 换成进程内替身 serve）→ 真镜像用户目录 → 真网关 → 真 node 假 MCP。
// 替身 serve 照绿区 2615 实测的 CodeAgent 行为：读 USERPROFILE\.cac.json；http 登记走 MCP Streamable HTTP；stdio 登记按 serve 环境 + 自补变量拉起，
// cwd = serve 工作目录。真机结论以黄区 / 绿区探针为准，这里只防 Hub 这一侧接错。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

const FAKE = path.join(__dirname, 'fixtures', '20261213-fake-mcp-server.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));
const lines = file => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

// 极简 MCP 客户端（替身 serve 用）：http 与 stdio 两种。
async function httpRpc(url, sid, message) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const data = JSON.stringify(message);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}), 'Content-Length': Buffer.byteLength(data) } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
      res.on('end', () => {
        const ms = String(res.headers['content-type'] || '').includes('event-stream') ? text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))) : (text ? [JSON.parse(text)] : []);
        resolve({ sid: res.headers['mcp-session-id'] || sid, msg: ms[ms.length - 1] });
      });
    });
    req.on('error', reject); req.end(data);
  });
}
function stdioClient(entry, env, cwd) {
  const p = childProcess.spawn(entry.command, entry.args || [], { cwd, env: { ...env, ...(entry.env || {}) }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buf = ''; const waiting = new Map(); let n = 0;
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue; const m = JSON.parse(l); if (m.method === 'roots/list' && m.id !== undefined) { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [] } }) + '\n'); continue; } const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } });
  const call = (method, params) => new Promise(r => { const id = ++n; waiting.set(id, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return { p, call, notify: method => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

// 替身 serve：只实现链路要用的几个接口。
function fakeServe({ port, token, cwd, env }) {
  const status = {}; const clients = {}; const procs = [];
  const extra = { 'X-AUTH-TOKEN': 'tok-from-codeagent', CODEAGENT3_X_AUTH_TOKEN: 'tok-from-codeagent', ENTERPRISE_API_BASE_URL: 'https://corp' };
  const connect = async () => {
    const cac = JSON.parse(fs.readFileSync(path.join(env.USERPROFILE, '.cac.json'), 'utf8'));
    for (const [name, entry] of Object.entries(cac.mcpServers || {})) {
      if (status[name]) continue;
      if (entry.type === 'http') {
        const init = await httpRpc(entry.url, '', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { roots: {} }, clientInfo: { name: 'codeagent', version: 'stand-in' } } });
        const list = await httpRpc(entry.url, init.sid, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        clients[name] = { kind: 'http', url: entry.url, sid: init.sid };
        status[name] = { status: 'connected', transport: 'http', tool_count: list.msg.result.tools.length };
      } else {
        const c = stdioClient(entry, { ...env, ...extra }, cwd); procs.push(c.p);
        await c.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codeagent' } });
        c.notify('notifications/initialized');
        const list = await c.call('tools/list', {});
        clients[name] = { kind: 'stdio', c };
        status[name] = { status: 'connected', transport: 'stdio', tool_count: list.result.tools.length };
      }
    }
  };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }
    const u = new URL(req.url, 'http://x'); let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      const send = (code, obj) => { const t = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(t); };
      try {
        if (u.pathname === '/api/v1/global/health') return send(200, { ok: true });
        if (u.pathname === '/api/v2/session' && req.method === 'POST') { await connect(); return send(200, { id: 's' + Date.now() }); }
        if (u.pathname === '/api/v2/mcp') return send(200, status);
        if (u.pathname === '/test/call' && req.method === 'POST') {
          const { server: name, tool, args } = JSON.parse(body); const c = clients[name];
          const r = c.kind === 'http' ? (await httpRpc(c.url, c.sid, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: tool, arguments: args || {} } })).msg : await c.c.call('tools/call', { name: tool, arguments: args || {} });
          return send(200, r);
        }
        send(404, {});
      } catch (error) { send(500, { error: String(error.message) }); }
    });
  });
  server.listen(port, '127.0.0.1');
  const proc = new EventEmitter(); proc.pid = 0;
  proc.stop = () => { for (const p of procs) { try { p.kill(); } catch {} } server.close(); proc.emit('exit', 0); };
  return proc;
}

test('整条链路：镜像里 stdio MCP 改走网关；新会话一个工具进程都不起；调用时才起且带 CodeAgent 的令牌与真实用户目录', { skip: process.platform !== 'win32' }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lazychain-'));
  const home = path.join(base, 'home'), dataDir = path.join(base, 'data'), log = path.join(base, 'srv.jsonl');
  fs.mkdirSync(path.join(home, '.cac'), { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ userID: 'u1', mcpServers: { fake: { type: 'stdio', command: process.execPath, args: [FAKE, log], env: { FAKE_MARKER: 'm' } } } }));
  const G = require('../core/codeagent-mcp-gateway');
  G.resetGatewayForTest();
  const gw = G.getGateway({ dataDir });
  const hostMod = require('../core/codeagent-serve-host');
  const serves = [];
  const spawnImpl = opts => { const p = fakeServe(opts); serves.push({ p, opts }); return p; };
  t.after(async () => { for (const s of serves) s.p.stop(); G.resetGatewayForTest(); hostMod.shutdownHosts(); });
  const lazy = require('../core/codeagent-lazy-mcp');
  const config = { command: 'codeagent', configDir: path.join(home, '.cac'), configDirEnv: 'CODEAGENT3_CONFIG_DIR' };
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  const acquire = (prefix, options, prepare) => hostMod.acquireMirrorHost(prefix, { ...options, spawnImpl, jobQos: null, readyTimeoutMs: 5000 }, prepare);
  const host = lazy.acquireLazyMcpHost({ config, env, dataDir, shared: () => { throw new Error('不该退回原共享后台'); }, acquire, platform: 'win32' });
  await host.ensure();
  const servedEnv = serves[0].opts.env;
  assert.notEqual(servedEnv.USERPROFILE, home, 'serve 用镜像用户目录');
  const mirrorCac = JSON.parse(fs.readFileSync(path.join(servedEnv.USERPROFILE, '.cac.json'), 'utf8'));
  assert.equal(mirrorCac.mcpServers.fake.type, 'http', '镜像里改成 http');
  assert.ok(mirrorCac.mcpServers['hub-mcp-env'], '带环境回报项');
  assert.equal(mirrorCac.userID, 'u1');
  assert.ok(fs.existsSync(path.join(servedEnv.USERPROFILE, '.gitconfig')), '用户目录其余内容链回');
  assert.ok(fs.existsSync(path.join(servedEnv.USERPROFILE, '.cac')), '.cac 也链回');
  const call = (p, body) => new Promise((resolve, reject) => { const d = JSON.stringify(body || {}); const r = http.request({ host: '127.0.0.1', port: host.port, path: p, method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + host.token, 'Content-Type': 'application/json', ...(body ? { 'Content-Length': Buffer.byteLength(d) } : {}) } }, res => { let x = ''; res.on('data', c => { x += c; }); res.on('end', () => resolve(JSON.parse(x || '{}'))); }); r.on('error', reject); r.end(body ? d : undefined); });
  // 第一次（没有缓存）：网关起一次真进程取清单。
  await call('/api/v2/session', {});
  let st = await call('/api/v2/mcp');
  assert.equal(st.fake.transport, 'http');
  assert.equal(st.fake.tool_count, 5, '工具清单与真进程一致');
  assert.equal(gw.stats.starts, 1, '第一次填缓存起一次');
  for (let i = 0; i < 40 && !gw.stats.relays; i++) await wait(50);
  assert.equal(gw.stats.relays, 1, '环境回报到了');
  // 让第一次起的进程收掉（回报到了以后它会空闲换新），再模拟第二个会话：全走缓存。
  gw.stopIdleNow();
  await wait(300);
  for (const k of Object.keys(st)) delete st[k];
  const starts = gw.stats.starts;
  const again = lazy.acquireLazyMcpHost({ config, env, dataDir, shared: () => null, acquire, platform: 'win32' });
  assert.equal(again, host, '同账号同登记沿用同一个后台');
  again.release();
  const r = await call('/test/call', { server: 'fake', tool: 'whoami' });
  const who = JSON.parse(r.result.content[0].text);
  assert.equal(who.marker, 'm');
  assert.equal(gw.stats.starts, starts + 1, '调用时才起');
  const born = lines(log).filter(x => x.born);
  assert.equal(born[born.length - 1].cwd, config.configDir, 'MCP 工作目录 = serve 工作目录（账号目录）');
  const procEnv = gw.envFor([...gw.entries.values()].find(e => e.name === 'fake'));
  assert.equal(G.envGet(procEnv, 'X-AUTH-TOKEN'), 'tok-from-codeagent', '带上 CodeAgent 给子进程的令牌');
  assert.equal(G.envGet(procEnv, 'USERPROFILE'), home, '用户目录换回真实目录');
  host.release();
});
