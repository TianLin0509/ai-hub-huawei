'use strict';
// 工具按需网关（core/codeagent-mcp-gateway.js）：按缓存回清单、调用时才起进程、会话共用、闲置回收、换代后缓存仍可用、
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const G = require('../core/codeagent-mcp-gateway');

const FAKE = path.join(__dirname, 'fixtures', '20261213-fake-mcp-server.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcpgw-'));
const lines = file => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const killSync = pid => { try { process.kill(pid); } catch { /* 已退出 */ } };

function post(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
      res.on('end', () => {
        const type = String(res.headers['content-type'] || '');
        let messages = [];
        if (type.includes('text/event-stream')) messages = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
        else if (text) { try { messages = [JSON.parse(text)]; } catch { messages = []; } }
        resolve({ status: res.statusCode, headers: res.headers, messages, last: messages[messages.length - 1], text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

class Client {
  constructor(url) { this.url = url; this.sid = ''; this.n = 0; }
  async request(method, params, { onMessage } = {}) {
    const res = await post(this.url, { jsonrpc: '2.0', id: ++this.n, method, ...(params === undefined ? {} : { params }) }, this.sid ? { 'Mcp-Session-Id': this.sid } : {});
    if (res.headers['mcp-session-id']) this.sid = res.headers['mcp-session-id'];
    if (onMessage) for (const m of res.messages.slice(0, -1)) await onMessage(m);
    return res;
  }
  async init() {
    const r = await this.request('initialize', { protocolVersion: '2025-11-25', capabilities: { roots: {}, elicitation: {} }, clientInfo: { name: 'codeagent', version: 't' } });
    await post(this.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': this.sid });
    return r;
  }
}

function makeGateway(dataDir, extra = {}) {
  const pids = new Set();
  const gw = new G.McpGateway({ dataDir, idleMs: 0, killTree: pid => killSync(pid), killTreeSync: pid => killSync(pid), ...extra,
    spawn: (file, args, opts) => { const p = require('node:child_process').spawn(file, args, opts); if (p.pid) pids.add(p.pid); return p; } });
  return { gw, pids };
}
function registerFake(gw, dataDir, log, env = {}) {
  return gw.register({ name: 'fake', config: { command: process.execPath, args: [FAKE, log], env: { FAKE_MARKER: 'm1', ...env } }, cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome: os.homedir() });
}

test('冷启动：第一次握手才起进程；清单、调用、第二个会话共用同一进程且不再起', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  assert.equal(gw.stats.starts, 0, '登记不起进程');
  const a = new Client(url);
  const init = await a.init();
  assert.equal(init.last.result.serverInfo.name, 'fake');
  assert.equal(init.last.result.instructions, 'fake instructions', '服务端说明原样带上');
  assert.ok(a.sid, '回了会话号');
  assert.equal(gw.stats.starts, 1, '没有缓存：握手时起一次');
  const tools = await a.request('tools/list', {});
  assert.deepEqual(tools.last.result.tools.map(x => x.name), ['echo', 'slow', 'ask', 'whoami', 'hold']);
  const echo = await a.request('tools/call', { name: 'echo', arguments: { text: '你好' } });
  assert.equal(echo.last.result.content[0].text, '你好');
  assert.equal(echo.last.id, a.n, '回包换回客户端自己的编号');
  const b = new Client(url);
  await b.init();
  const listB = await b.request('tools/list', {});
  assert.equal(listB.last.result.tools.length, 5);
  const whoA = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text);
  const whoB = JSON.parse((await b.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text);
  assert.equal(whoA.pid, whoB.pid, '两个会话共用一个进程');
  assert.equal(whoA.marker, 'm1', '登记里的 env 带上');
  assert.equal(gw.stats.starts, 1);
  assert.equal(lines(log).filter(x => x.born).length, 1, '只起过一个进程');
  const roots = lines(log).find(x => x.roots);
  assert.deepEqual(roots.roots, { roots: [{ uri: 'file://' + dataDir }] }, 'roots/list 按 serve 工作目录本地回答');
});

test('进度通知改用事件流回给发起的会话；进度令牌换回客户端自己的', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  const a = new Client(url);
  await a.init();
  const slow = await a.request('tools/call', { name: 'slow', arguments: {}, _meta: { progressToken: 'tok-7' } });
  assert.match(String(slow.headers['content-type']), /text\/event-stream/);
  const progress = slow.messages.filter(m => m.method === 'notifications/progress');
  assert.deepEqual(progress.map(m => m.params.progress), [1, 2]);
  assert.ok(progress.every(m => m.params.progressToken === 'tok-7'), '进度令牌换回客户端的');
  assert.equal(slow.last.result.content[0].text, 'slow done');
  const plain = await a.request('tools/call', { name: 'echo', arguments: { text: 'x' } });
  assert.match(String(plain.headers['content-type']), /application\/json/, '没有中途消息的调用照常回 JSON');
});

test('提问转发：事件流里先收到 elicitation/create，客户端回答后才拿到工具结果', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  const a = new Client(url);
  await a.init();
  const result = await new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Session-Id': a.sid, 'Content-Length': Buffer.byteLength(data) } }, res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = block.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          const m = JSON.parse(line.slice(6));
          if (m.method === 'elicitation/create') post(url, { jsonrpc: '2.0', id: m.id, result: { action: 'accept', content: { ok: true } } }, { 'Mcp-Session-Id': a.sid }).catch(reject);
          else if (m.id === 99) resolve(m);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
  assert.deepEqual(JSON.parse(result.result.content[0].text), { action: 'accept', content: { ok: true } });
});

test('闲置回收：没人调用一段时间后结束进程；再调用自动重起', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir, { idleMs: 300 });
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  const a = new Client(url);
  await a.init();
  const first = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text).pid;
  await wait(2200);
  assert.equal(gw.status().running.length, 0, '闲置后进程结束');
  assert.ok(gw.stats.idleStops >= 1);
  const second = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text).pid;
  assert.notEqual(second, first, '再调用起了新进程');
  assert.equal(gw.stats.starts, 2);
});

test('换代后（Hub 重开）：握手与清单全走缓存，一个进程都不起；没声明的能力直接回「不支持」', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const one = makeGateway(dataDir);
  await one.gw.start();
  const c1 = new Client(registerFake(one.gw, dataDir, log).url);
  await c1.init();
  await c1.request('tools/list', {});
  await c1.request('prompts/list', {});
  await wait(500); // 等后台刷新清单与写缓存
  one.gw.shutdownSync();
  await wait(300);
  const two = makeGateway(dataDir);
  t.after(() => two.gw.shutdownSync());
  await two.gw.start();
  const c2 = new Client(registerFake(two.gw, dataDir, log).url);
  const init = await c2.init();
  assert.equal(init.last.result.serverInfo.name, 'fake');
  assert.equal((await c2.request('tools/list', {})).last.result.tools.length, 5);
  assert.equal((await c2.request('prompts/list', {})).last.result.prompts.length, 1);
  const res = await c2.request('resources/list', {});
  assert.equal(res.last.error.code, -32601, '没声明 resources：不起进程直接回不支持');
  assert.equal(two.gw.stats.starts, 0, '全程没起进程');
  assert.ok(two.gw.stats.cacheHits >= 3);
});

test('环境回报：CodeAgent 拉起的小脚本报上来的环境用于起真实进程，用户目录换回真实目录', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const realHome = path.join(dataDir, 'realhome');
  const { url } = gw.register({ name: 'fake', config: { command: process.execPath, args: [FAKE, log], env: { FAKE_MARKER: '${RELAY_MARK}-x' } }, cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome });
  const relay = gw.relayEntry('acct-1');
  assert.equal(relay.type, 'stdio');
  // 照 CodeAgent 的做法拉起回报脚本：带上 CodeAgent 补的变量，再走一遍最小握手。
  const child = require('node:child_process').spawn(relay.command, relay.args, { env: { ...process.env, ...relay.env, RELAY_MARK: 'from-codeagent', USERPROFILE: path.join(dataDir, 'mirror') }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let out = '';
  child.stdout.on('data', c => { out += c; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codeagent' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  for (let i = 0; i < 50 && !/"tools":\[\]/.test(out); i++) await wait(50);
  assert.match(out, /"tools":\[\]/, '回报脚本不带工具');
  await wait(300);
  assert.equal(child.exitCode, null, '答完清单也不退（退了 CodeAgent 会反复重起它）');
  child.stdin.end();
  const code = await new Promise(r => child.once('exit', r));
  assert.equal(code, 0, '输入关掉才退');
  assert.equal(gw.stats.relays, 1);
  const a = new Client(url);
  await a.init();
  const who = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text);
  assert.equal(who.relay, 'from-codeagent', '起进程用的是回报的环境');
  assert.equal(who.marker, 'from-codeagent-x', '登记里的 ${VAR} 按回报环境展开');
  const env = gw.envFor(gw.entries.get(url.split('/').pop()));
  assert.equal(G.envGet(env, 'USERPROFILE'), realHome, '用户目录换回真实目录');
  assert.equal(G.envGet(env, 'ELECTRON_RUN_AS_NODE'), undefined);
});

test('客户端断开：向服务端发取消；口令不对、带 Origin、未知登记一律拒绝', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  const a = new Client(url);
  await a.init();
  const bad = url.replace(gw.secret, 'x'.repeat(gw.secret.length));
  assert.equal((await post(bad, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  assert.equal((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post(url.replace(/\/s\/[^/]+$/, '/s/nope'), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  assert.equal((await post(url, '{not json')).status, 400);
  const ping = await a.request('ping');
  assert.deepEqual(ping.last.result, {});
  // 发一个慢调用然后立刻断开：服务端收到 notifications/cancelled。
  await new Promise(resolve => {
    const u = new URL(url);
    const data = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': a.sid, 'Content-Length': Buffer.byteLength(data) } }, res => { res.once('data', () => { req.destroy(); resolve(); }); });
    req.on('error', () => resolve());
    req.end(data);
  });
  await wait(300);
  assert.ok(lines(log).some(x => x.cancelled !== undefined), '服务端收到取消');
});

test('命令解析与转义：PATHEXT 找 .cmd、.cmd 经 cmd.exe 运行且参数按 cmd 规则转义；${VAR:-默认}', () => {
  const env = { PATH: 'C:\\bin;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERNAME: 'lt' };
  const exists = f => f === 'C:\\tools\\npx.CMD' || f === 'C:\\bin\\python.EXE';
  assert.equal(G.resolveCommand('npx', env, { platform: 'win32', exists }), 'C:\\tools\\npx.CMD');
  assert.equal(G.resolveCommand('python', env, { platform: 'win32', exists }), 'C:\\bin\\python.EXE');
  assert.equal(G.resolveCommand('nothere', env, { platform: 'win32', exists }), 'nothere', '找不到原样返回');
  assert.equal(G.resolveCommand('npx', env, { platform: 'linux', exists }), 'npx');
  const plan = G.spawnPlan('C:\\tools\\npx.CMD', ['-y', 'a b', 'x&y'], { platform: 'win32', comspec: 'cmd.exe' });
  assert.equal(plan.file, 'cmd.exe');
  assert.equal(plan.verbatim, true);
  assert.deepEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(plan.args[3], /\^"a\^ b\^"/, '空格加引号并转义');
  assert.match(plan.args[3], /x\^&y/, '& 转义');
  assert.deepEqual(G.spawnPlan('C:\\bin\\python.exe', ['-u'], { platform: 'win32' }), { file: 'C:\\bin\\python.exe', args: ['-u'], verbatim: false });
  assert.equal(G.expandVars('${USERNAME}/${NOPE:-dflt}/${NOPE}', env), 'lt/dflt/${NOPE}');
});

test('起不来的工具：报原因（含 stderr）；冷却期内新会话直接回上次原因、不再起进程；环境回报变了立即可重试', async t => {
  const dataDir = tmpDir();
  let clock = Date.now();
  const { gw } = makeGateway(dataDir, { now: () => clock });
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = gw.register({ name: 'broken', config: { command: process.execPath, args: ['-e', 'process.stderr.write("boom-reason");process.exit(3)'] }, cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome: os.homedir() });
  const init = () => new Client(url).request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codeagent' } });
  const first = await init();
  assert.match(first.last.error.message, /broken/);
  assert.match(first.last.error.message, /boom-reason/, '带 stderr 尾巴');
  assert.equal(gw.stats.starts, 1);
  const second = await init();
  assert.match(second.last.error.message, /boom-reason/, '冷却期内回上次原因');
  assert.match(second.last.error.message, /秒内不再重试/);
  assert.equal(gw.stats.starts, 1, '冷却期内不起进程');
  assert.equal(gw.stats.failFast, 1);
  clock += 21_000; // 第一次失败冷却 20 秒
  await init();
  assert.equal(gw.stats.starts, 2, '冷却过了再试一次');
  clock += 60_000; // 第二次失败冷却 2 分钟：1 分钟后仍在冷却
  await init();
  assert.equal(gw.stats.starts, 2, '连续失败冷却加长');
  const acctKey = gw.entries.get(url.split('/').pop()).acctKey;
  await post(`${gw.base}/env/${acctKey}`, { env: { ...process.env, RELAY_MARK: 'new' } });
  await init();
  assert.equal(gw.stats.starts, 3, '环境回报到了：清掉冷却立即可重试');
});

test('没等到环境回报就起的进程：回报到了以后空闲时结束，下次调用按回报环境重起', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  const { url } = registerFake(gw, dataDir, log);
  const a = new Client(url);
  await a.init();
  const before = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text);
  assert.equal(before.relay, '', '先用推算环境起');
  const acctKey = gw.entries.get(url.split('/').pop()).acctKey;
  const r = await post(`${gw.base}/env/${acctKey}`, { env: { ...process.env, RELAY_MARK: 'late' } });
  assert.equal(r.status, 204);
  await wait(400);
  assert.equal(gw.status().running.length, 0, '空闲的旧环境进程已结束');
  const after = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text);
  assert.equal(after.relay, 'late', '重起后带上回报的环境');
  assert.notEqual(after.pid, before.pid);
  // 同样的回报再来一次：不再重起。
  await post(`${gw.base}/env/${acctKey}`, { env: { ...process.env, RELAY_MARK: 'late' } });
  await wait(300);
  assert.equal(gw.status().running.length, 1, '环境没变不打扰在用的进程');
});

test('闲置时长：只为填清单起的 20 秒收；真调用过的按启动耗时 ×300、夹在 2～15 分钟；显式给了时长就按给的', () => {
  const gw = new G.McpGateway({});
  const up = new G.Upstream(gw, { name: 'x', config: {}, key: 'k', acctKey: 'a' });
  assert.equal(gw.idleFixed, false);
  assert.equal(up.idleWindow(), G.LIST_ONLY_IDLE_MS, '没被调用过');
  up.called = true; up.startMs = 50;
  assert.equal(up.idleWindow(), 2 * 60_000, '起得快的 2 分钟');
  up.startMs = 2000;
  assert.equal(up.idleWindow(), 10 * 60_000);
  up.startMs = 9000;
  assert.equal(up.idleWindow(), 15 * 60_000, '起得慢的最多 15 分钟');
  const fixed = new G.McpGateway({ idleMs: 1234 });
  assert.equal(new G.Upstream(fixed, { name: 'x', config: {}, key: 'k', acctKey: 'a' }).idleWindow(), 1234);
});

test('浏览器类工具按会话各起一份（2616 原生就是每会话一份），会话关闭跟着收；普通工具照常共用', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  assert.equal(G.statefulServer('playwright', { command: 'npx', args: [] }), true);
  assert.equal(G.statefulServer('w3-search', { command: 'npx', args: ['-y', '@corp/chrome-devtools-mcp'] }), true);
  assert.equal(G.statefulServer('w3-search', { command: 'python', args: ['srv.py'] }), false);
  const { url } = gw.register({ name: 'playwright', config: { command: process.execPath, args: [FAKE, log] }, cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome: os.homedir() });
  const a = new Client(url), b = new Client(url);
  await a.init(); await b.init();
  const pa = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text).pid;
  const pb = JSON.parse((await b.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text).pid;
  assert.notEqual(pa, pb, '两个会话各自一份');
  const pa2 = JSON.parse((await a.request('tools/call', { name: 'whoami', arguments: {} })).last.result.content[0].text).pid;
  assert.equal(pa2, pa, '同一会话沿用自己那份');
  const del = await new Promise((resolve, reject) => { const u = new URL(url); const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'DELETE', headers: { 'Mcp-Session-Id': a.sid } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); r.on('error', reject); r.end(); });
  assert.equal(del, 200);
  await wait(2000);
  const alive = gw.status().running.map(r => r.pid);
  assert.ok(!alive.includes(pa), '关掉的会话那份收了');
  assert.ok(alive.includes(pb), '另一个会话的不动');
});

test('常用工具预热：真调用过 2 次以上的，新会话一连上就在后台起好；只列过清单的不预热', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 'srv.jsonl');
  const one = makeGateway(dataDir);
  await one.gw.start();
  const c1 = new Client(registerFake(one.gw, dataDir, log).url);
  await c1.init();
  await c1.request('tools/list', {});
  await wait(400);
  one.gw.shutdownSync();
  await wait(300);
  // 只列过清单：新一代网关里新会话连上不预热。
  const two = makeGateway(dataDir);
  await two.gw.start();
  const c2 = new Client(registerFake(two.gw, dataDir, log).url);
  await c2.init();
  await wait(300);
  assert.equal(two.gw.stats.warms, 0);
  assert.equal(two.gw.stats.starts, 0);
  await c2.request('tools/call', { name: 'echo', arguments: { text: '1' } });
  await c2.request('tools/call', { name: 'echo', arguments: { text: '2' } });
  await wait(400);
  two.gw.shutdownSync();
  await wait(300);
  const three = makeGateway(dataDir);
  t.after(() => three.gw.shutdownSync());
  await three.gw.start();
  const c3 = new Client(registerFake(three.gw, dataDir, log).url);
  await c3.init();
  for (let i = 0; i < 40 && !three.gw.status().running.length; i++) await wait(50);
  assert.equal(three.gw.stats.warms, 1, '调用过 2 次：预热');
  assert.equal(three.gw.status().running.length, 1, '后台已起好');
  const t0 = Date.now();
  await c3.request('tools/call', { name: 'echo', arguments: { text: '3' } });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(three.gw.stats.starts, 1, '调用直接用预热好的进程');
});

test('第一次填清单缓存：同时最多 3 个冷启动，其余排队；真调用不排队', async t => {
  const dataDir = tmpDir();
  const { gw } = makeGateway(dataDir);
  t.after(() => gw.shutdownSync());
  await gw.start();
  let peak = 0;
  const realStart = G.Upstream.prototype._start;
  t.after(() => { G.Upstream.prototype._start = realStart; });
  let live = 0;
  G.Upstream.prototype._start = async function () { live += 1; peak = Math.max(peak, live); try { return await realStart.call(this); } finally { live -= 1; } };
  const urls = [];
  for (let i = 0; i < 6; i++) urls.push(gw.register({ name: 'f' + i, config: { command: process.execPath, args: [FAKE, path.join(dataDir, `s${i}.jsonl`), String(i)] }, cwd: dataDir, acct: 'acct-1', baseEnv: { ...process.env }, realHome: os.homedir() }).url);
  await Promise.all(urls.map(u => new Client(u).init()));
  assert.equal(gw.stats.starts, 6);
  assert.ok(peak <= 3, `同时冷启动 ${peak} 个`);
});
