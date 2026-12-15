'use strict';
// 工具按需网关：Codex 复核（2612130704-06ab16）逐条回归。真 node 子进程（tests/fixtures/20261213-fake-mcp-server.cjs）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const childProcess = require('node:child_process');
const G = require('../core/codeagent-mcp-gateway');

const FAKE = path.join(__dirname, 'fixtures', '20261213-fake-mcp-server.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcpgw-rv-'));
const lines = file => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const kill = pid => { try { process.kill(pid); } catch { /* 已退出 */ } };

function post(url, body, headers = {}, { abortAfterMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const data = JSON.stringify(body);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
      res.on('end', () => {
        const ms = String(res.headers['content-type'] || '').includes('event-stream') ? text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))) : (text ? [JSON.parse(text)] : []);
        resolve({ status: res.statusCode, headers: res.headers, messages: ms, last: ms[ms.length - 1] });
      });
    });
    req.on('error', e => (abortAfterMs ? resolve({ aborted: true }) : reject(e)));
    req.end(data);
    if (abortAfterMs) setTimeout(() => { req.destroy(); resolve({ aborted: true }); }, abortAfterMs);
  });
}
async function init(url) {
  const r = await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { roots: {}, elicitation: {} }, clientInfo: { name: 'codeagent' } } });
  return r.headers['mcp-session-id'];
}
const call = (url, sid, id, name, extra = {}) => post(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {}, ...extra } }, { 'Mcp-Session-Id': sid });
function gateway(dataDir, extra = {}) {
  return new G.McpGateway({ dataDir, idleMs: 0, killTree: kill, killTreeSync: kill, ...extra });
}
const reg = (gw, dataDir, log, env = {}) => gw.register({ name: 'fake', config: { command: process.execPath, args: [FAKE, log], env }, cwd: dataDir, acct: 'acct-r', baseEnv: { ...process.env }, realHome: os.homedir() }).url;

test('P1-1 Hub 退出同步收尾放过 Office：确认没 Office 才整树结束；有 Office 放过；取不到进程表只结束根进程、后代交后台复查', () => {
  const calls = [];
  const office = (rows, spared) => () => ({ snapshotSync: () => rows, killTreeSparingOfficeSync: () => spared, killTreeSparingOfficeInBackground: pid => calls.push(['bg', pid]) });
  const exec = (file, args) => calls.push([file, args.join(' ')]);
  G.defaultKillTreeSync(11, { office: office([{ pid: 11 }], true), exec, platform: 'win32' });
  assert.deepEqual(calls, [], '放过 Office 已结束干净');
  G.defaultKillTreeSync(12, { office: office([{ pid: 12 }], null), exec, platform: 'win32' });
  assert.deepEqual(calls.pop(), ['taskkill', '/T /F /PID 12'], '确认树里没有 Office：整树结束');
  G.defaultKillTreeSync(13, { office: office([{ pid: 13 }], false), exec, platform: 'win32' });
  assert.deepEqual(calls.pop(), ['bg', 13], '没结束干净：后台再试');
  G.defaultKillTreeSync(14, { office: office(null, null), exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), [['taskkill', '/F /PID 14'], ['bg', 14]], '取不到进程表：不带 /T，只结束根进程，后代交后台');
});

test('P1-2 同一进程上两个会话都在等：提问分不清归属，回拒绝，不发给另一个会话', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_HOLD_MS: '1500' });
  const a = await init(url), b = await init(url);
  const holding = call(url, b, 7, 'hold');
  await wait(300);
  const asked = await call(url, a, 8, 'ask');
  assert.deepEqual(JSON.parse(asked.last.result.content[0].text), { action: 'decline' }, '两个调用在等：拒绝');
  const held = await holding;
  assert.ok(!held.messages.some(m => m.method === 'elicitation/create'), 'B 没收到 A 的提问');
  assert.equal(held.last.result.content[0].text, 'held');
});

test('P1-3 环境回报在握手途中到达：这次调用照常完成，完成后再换新', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const one = gateway(dataDir);
  await one.start();
  await init(reg(one, dataDir, log, { FAKE_SLOW_INIT_MS: '400' }));
  await wait(300); one.shutdownSync(); await wait(300);
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_SLOW_INIT_MS: '400' });
  const sid = await init(url);
  assert.equal(gw.stats.starts, 0, '握手走缓存');
  const acctKey = gw.entries.get(url.split('/').pop()).acctKey;
  const first = call(url, sid, 2, 'whoami');
  await wait(150); // 正在冷启动、握手没完
  await post(`${gw.base}/env/${acctKey}`, { env: { ...process.env, RELAY_MARK: 'mid' } });
  const r = await first;
  assert.ok(r.last.result, '这次调用成功：' + JSON.stringify(r.last).slice(0, 200));
  await wait(400);
  assert.equal(gw.status().running.length, 0, '调用完成后换新');
  const again = JSON.parse((await call(url, sid, 3, 'whoami')).last.result.content[0].text);
  assert.equal(again.relay, 'mid', '换新后带回报环境');
});

test('P1-4 停掉后马上重起：不认输入结束的旧进程照样被回收，不留常驻', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_IGNORE_EOF: '1' });
  const sid = await init(url);
  const oldPid = JSON.parse((await call(url, sid, 2, 'whoami')).last.result.content[0].text).pid;
  gw.stopIdleNow();
  const newPid = JSON.parse((await call(url, sid, 3, 'whoami')).last.result.content[0].text).pid;
  assert.notEqual(newPid, oldPid);
  assert.ok(gw.retiring.size >= 1 || !alive(oldPid), '旧进程在退场名单里');
  for (let i = 0; i < 40 && alive(oldPid); i++) await wait(100);
  assert.equal(alive(oldPid), false, '旧进程 1.5 秒后被强制回收');
  assert.equal(alive(newPid), true, '新进程不受影响');
});

test('P1-5 客户端取消：本地当场结束这次请求；冷启动途中断开：调用不再发给工具', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_HOLD_MS: '5000' });
  const sid = await init(url);
  const t0 = Date.now();
  const holding = call(url, sid, 9, 'hold');
  await wait(300);
  await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'user' } }, { 'Mcp-Session-Id': sid });
  const r = await holding;
  assert.equal(r.last.error.code, -32800, '回「已取消」');
  assert.ok(Date.now() - t0 < 2500, '不等工具 5 秒');
  assert.equal([...gw.upstreams.values()][0].inflight, 0, '在途计数归零');
  for (let i = 0; i < 20 && !lines(log).some(x => x.cancelled !== undefined); i++) await wait(50);
  assert.ok(lines(log).some(x => x.cancelled !== undefined), '工具收到取消');
  // 冷启动途中断开：慢握手的另一份登记
  const log2 = path.join(dataDir, 's2.jsonl');
  const url2 = gw.register({ name: 'slow', config: { command: process.execPath, args: [FAKE, log2], env: { FAKE_SLOW_INIT_MS: '600' } }, cwd: dataDir, acct: 'acct-r', baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  const sid2 = await init(url2); // 没有缓存：握手就起进程
  gw.stopIdleNow(); await wait(300);
  await post(url2, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } }, { 'Mcp-Session-Id': sid2 }, { abortAfterMs: 100 });
  await wait(1200);
  assert.equal(lines(log2).filter(x => x.call).length, 0, '断开后工具没被调用');
});

test('P2-7 批量请求里有要提问的工具：直接回拒绝，不卡住', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log);
  const sid = await init(url);
  const r = await Promise.race([post(url, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: {} } }], { 'Mcp-Session-Id': sid }), wait(4000).then(() => null)]);
  assert.ok(r, '没有卡住');
  assert.deepEqual(JSON.parse(r.last[0].result.content[0].text), { action: 'decline' });
});

test('P2-8 握手不再声明的能力：对应清单作废；清单过期：新会话连上时后台刷新一次', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log);
  const entry = gw.entries.get(url.split('/').pop());
  gw._storeList(entry, 'prompts/list', { prompts: [{ name: 'old' }] });
  gw._storeInit(entry, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake' } });
  assert.equal(gw._cached(entry).lists['prompts/list'], undefined, '不再声明 prompts：旧清单作废');
  gw._storeList(entry, 'tools/list', { tools: [] });
  const c = gw._cached(entry); c.listedAt = Date.now() - 2 * 86_400_000; c.savedAt = c.listedAt; c.listedBy = { 'tools/list': c.listedAt };
  await init(url);
  for (let i = 0; i < 40 && !gw.stats.starts; i++) await wait(50);
  assert.equal(gw.stats.refreshes, 1, '过期：后台刷新');
  for (let i = 0; i < 40 && (gw._cached(entry).lists['tools/list'].tools || []).length === 0; i++) await wait(50);
  assert.equal(gw._cached(entry).lists['tools/list'].tools.length, 5, '刷新后清单是真进程的');
});

test('P1-6 / P2-9 接入：http 登记或启用开关变了也换后台；CodeAgent 写缓存字段不换；每台后台各用一份镜像目录', async () => {
  const lazy = require('../core/codeagent-lazy-mcp');
  const base = { mcpServers: { a: { command: 'npx' }, web: { type: 'http', url: 'https://x' } }, userID: 'u', projects: { 'D:/p': { enabledMcpjsonServers: ['s'] } } };
  const fp = s => lazy.mcpFingerprint(s);
  assert.equal(fp(base), fp({ ...base, userID: 'v', enterpriseUserDetailCache: { a: 1 } }), '缓存字段不算');
  assert.notEqual(fp(base), fp({ ...base, mcpServers: { ...base.mcpServers, web: { type: 'http', url: 'https://y' } } }), 'http 登记变了算');
  assert.notEqual(fp(base), fp({ ...base, projects: { 'D:/p': { enabledMcpjsonServers: [] } } }), '项目批准名单变了算');
  const home = tmpDir(), dataDir = tmpDir();
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify(base));
  const sids = [];
  const gw = { start: () => Promise.resolve(), register: () => ({ url: 'http://127.0.0.1:1/x' }), relayEntry: () => null };
  const acquire = (prefix, options, prepare) => ({ options, extra: prepare() });
  const opts = { config: { command: 'x', configDir: path.join(home, '.cac') }, env: { USERPROFILE: home }, dataDir, shared: () => null, acquire, gateway: gw, platform: 'win32',
    prepareHome: args => { sids.push(args.sid); return { dir: path.join(dataDir, args.sid), issue: '' }; } };
  await lazy.acquireLazyMcpHost(opts).extra.beforeStart();
  await lazy.acquireLazyMcpHost(opts).extra.beforeStart();
  assert.equal(sids.length, 2);
  assert.notEqual(sids[0], sids[1], '同一配置的两台后台实例镜像目录不同');
});

test('复核二 P1-1 冷启动途中显式取消：当场回「已取消」，起好后也不把调用发给工具', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const one = gateway(dataDir); await one.start();
  await init(reg(one, dataDir, log, { FAKE_SLOW_INIT_MS: '900' })); await wait(300); one.shutdownSync(); await wait(300);
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_SLOW_INIT_MS: '900' });
  const sid = await init(url);
  const t0 = Date.now();
  const pending = call(url, sid, 21, 'echo', { arguments: { text: 'x' } });
  await wait(150);
  await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 21 } }, { 'Mcp-Session-Id': sid });
  const r = await pending;
  assert.equal(r.last.error.code, -32800);
  assert.ok(Date.now() - t0 < 800, '不等握手结束');
  await wait(1500);
  assert.equal(lines(log).filter(x => x.call).length, 0, '工具没被调用');
});

test('复核二 P1-2（复核四后）A 取消、工具无视取消接着跑：手头没有别的调用时进程当场换新，之后 B 的提问落在新进程上、归属清楚', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_HOLD_MS: '1500' });
  const a = await init(url);
  const holding = call(url, a, 31, 'hold');
  await wait(200);
  const up = [...gw.upstreams.values()][0];
  const pidBefore = up.pid;
  await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 31 } }, { 'Mcp-Session-Id': a });
  await holding;
  await wait(300);
  assert.equal(up.cancelledIds.size, 0, '旧进程连同取消记录一起换掉');
  assert.notEqual(up.pid, pidBefore, '还在跑被取消任务的旧进程不再承接新调用');
});

test('复核二 P1-3 / P2-5 关闭后排队的不再起；排队中的实例遇到真调用就地先起', async t => {
  const dataDir = tmpDir();
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  gw.fillSlots = 1;
  await gw.start();
  const slow = gw.register({ name: 'slow', config: { command: process.execPath, args: [FAKE, path.join(dataDir, 'a.jsonl')], env: { FAKE_SLOW_INIT_MS: '1500' } }, cwd: dataDir, acct: 'acct-r', baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  const quick = gw.register({ name: 'quick', config: { command: process.execPath, args: [FAKE, path.join(dataDir, 'b.jsonl')] }, cwd: dataDir, acct: 'acct-r', baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  const slowInit = init(slow);
  await wait(100);
  const quickInit = init(quick);
  await wait(100);
  const entry = gw.entries.get(quick.split('/').pop());
  const t0 = Date.now();
  await gw._upstream(entry).ensure();
  assert.ok(Date.now() - t0 < 1200, '没等慢的那个握手完');
  await Promise.all([slowInit, quickInit]);
  assert.equal(gw.stats.starts, 2, '排队那一份到点后直接用已起好的，没有重复起');
  const third = gw.register({ name: 'third', config: { command: process.execPath, args: [FAKE, path.join(dataDir, 'c.jsonl')] }, cwd: dataDir, acct: 'acct-r', baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  const e3 = gw.entries.get(third.split('/').pop());
  gw.fillBusy = 1;
  const queued = gw._upstream(e3).ensure({ fill: true }).catch(e => e);
  await wait(50);
  gw.shutdownSync();
  const err = await queued;
  assert.match(String(err && err.message), /已结束/);
  assert.equal(gw.stats.starts, 2, '关闭后没再起');
});

test('复核二 P2-6 / P2-7 / P2-8：预热只认近 3 天两次成功调用；浏览器类按会话隔离；指纹不受无关项目与键顺序影响', async () => {
  const gw = gateway(tmpDir());
  const url = reg(gw, tmpDir(), path.join(tmpDir(), 'x.jsonl'));
  const entry = gw.entries.get(url.split('/').pop());
  gw._loadCache().set(entry.key, { lists: {}, recentCalls: [Date.now() - 5 * 86_400_000, Date.now()] });
  gw._warmIfHot(entry);
  assert.equal(gw.stats.warms, 0, '两次里有一次是 5 天前：不预热');
  const browser = gw.register({ name: 'playwright', config: { command: process.execPath, args: [FAKE] }, cwd: tmpDir(), acct: 'acct-r', baseEnv: {}, realHome: '' });
  assert.equal(gw.entries.get(browser.key).isolate, true);
  const lazy = require('../core/codeagent-lazy-mcp');
  const a = { mcpServers: { s: { command: 'npx', args: ['-y', 'p'], env: { A: '1', B: '2' } } }, projects: { 'D:/p': { enabledMcpjsonServers: ['x'] } } };
  const b = { projects: { 'D:/new': { lastCost: 1 }, 'D:/p': { enabledMcpjsonServers: ['x'] } }, mcpServers: { s: { env: { B: '2', A: '1' }, args: ['-y', 'p'], command: 'npx' } } };
  assert.equal(lazy.mcpFingerprint(a), lazy.mcpFingerprint(b), '无关项目、键顺序不影响');
  assert.notEqual(lazy.mcpFingerprint(a), lazy.mcpFingerprint({ ...a, mcpServers: { s: { command: 'npx', args: ['p', '-y'] } } }), '参数顺序变了算');
  gw.shutdownSync();
});

test('复核三 P1-3 异步回收同样三态：取不到进程表只结束根进程；保护函数出错也不整树强杀', async () => {
  const calls = [];
  const office = (rows, spared) => () => ({ snapshot: async () => rows, killTreeSparingOffice: async () => { if (spared === 'throw') throw new Error('x'); return spared; }, killTreeSparingOfficeInBackground: pid => calls.push(['bg', pid]) });
  const exec = (file, args, opts, cb) => { calls.push([file, args.join(' ')]); cb && cb(); };
  await G.defaultKillTree(21, { office: office(null, null), exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), [['taskkill', '/F /PID 21'], ['bg', 21]]);
  await G.defaultKillTree(22, { office: office([{ pid: 22 }], null), exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), [['taskkill', '/T /F /PID 22']], '确认没 Office 才整树');
  await G.defaultKillTree(23, { office: office([{ pid: 23 }], 'throw'), exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), [['taskkill', '/F /PID 23'], ['bg', 23]], '保护函数出错：先结束根进程，再交后台（复核八：与同步版同顺序）');
});

test('复核三 P1-1 / P1-2 / P2-4~6：取消记录不按时间过期；DELETE 取消该会话在共享进程上的等待调用；环境变了旧失败不记冷却；清单按种类计时；报错不算常用', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  let clock = Date.now();
  const one = gateway(dataDir); await one.start();
  await init(reg(one, dataDir, log, { FAKE_SLOW_INIT_MS: '700' })); await wait(300); one.shutdownSync(); await wait(300);
  const gw = gateway(dataDir, { now: () => clock }); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_SLOW_INIT_MS: '700' });
  const sid = await init(url);
  const pendingCall = call(url, sid, 41, 'echo', { arguments: { text: 'x' } });
  await wait(150);
  const del = await new Promise(resolve => { const u = new URL(url); const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'DELETE', headers: { 'Mcp-Session-Id': sid } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); r.end(); });
  assert.equal(del, 200);
  assert.equal((await pendingCall).last.error.code, -32800, '会话关了：等待中的调用取消');
  await wait(1200);
  assert.equal(lines(log).filter(x => x.call).length, 0, '工具没被调用');
  const up = [...gw.upstreams.values()][0];
  up.cancelledIds.set(999, clock);
  clock += 5 * 60_000;
  assert.equal(up._solePending(), null, '5 分钟后取消记录仍在：提问照样不转');
  up.envVersion = 0;
  gw.envSnapshots.set(up.entry.acctKey, { env: {}, version: 3 });
  up._failed('旧环境失败');
  assert.equal(up.coolUntil, 0, '环境已变：旧失败不记冷却');
  const entry = up.entry;
  gw._storeList(entry, 'tools/list', { tools: [] });
  gw._cached(entry).listedBy['tools/list'] = clock - 2 * 86_400_000;
  gw._storeInit(entry, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake' } });
  assert.equal(gw._stale(entry), true, '握手成功不算清单刷新过');
  const before = (gw._cached(entry).recentCalls || []).length;
  const s2 = await init(url);
  await call(url, s2, 42, 'nope');
  assert.equal((gw._cached(entry).recentCalls || []).length, before, '工具报错不算常用');
});

test('复核四：Office 判断前现取进程表、根进程不在表里按判断不了；一次取消后进程在手头调用结束后换新；清单过期按种类', async t => {
  const calls = [];
  let asked = null;
  const office = rows => () => ({ snapshot: async opts => { asked = opts; return rows; }, killTreeSparingOffice: async () => null, killTreeSparingOfficeInBackground: pid => calls.push(['bg', pid]) });
  const exec = (file, args, opts, cb) => { calls.push([file, args.join(' ')]); cb && cb(); };
  await G.defaultKillTree(31, { office: office([{ pid: 99 }]), exec, platform: 'win32' });
  assert.deepEqual(asked, { fresh: true }, '强制现取，不用旧表也不复用在途枚举');
  assert.deepEqual(calls.splice(0), [['taskkill', '/F /PID 31'], ['bg', 31]], '根进程不在表里：只结束根进程');
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_HOLD_MS: '800' });
  const a = await init(url), b = await init(url);
  const holdB = call(url, b, 52, 'hold');
  const holdA = call(url, a, 51, 'hold');
  await wait(150);
  await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 51 } }, { 'Mcp-Session-Id': a });
  await holdA;
  const up = [...gw.upstreams.values()][0];
  const pidBefore = up.pid;
  assert.equal(up._solePending(), null, 'B 还在跑、A 有未确认的取消：提问不转');
  await holdB;
  await wait(400);
  assert.notEqual(up.pid, pidBefore, '手头调用结束后换新（取消记录随旧进程清掉）');
  assert.equal(up.cancelledIds.size, 0);
  const entry = up.entry;
  gw._storeInit(entry, { protocolVersion: '2025-11-25', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'fake' } });
  gw._storeList(entry, 'tools/list', { tools: [] });
  gw._storeList(entry, 'prompts/list', { prompts: [] });
  gw._cached(entry).listedBy['prompts/list'] = Date.now() - 2 * 86_400_000;
  assert.equal(gw._stale(entry, 'tools/list'), false);
  assert.equal(gw._stale(entry, 'prompts/list'), true, '提示词清单按自己的时间过期');
});

test('复核五：进程表强制现取不复用在途枚举与缓存；退出时整批共用一张表', async () => {
  const office = require('../core/office-safe-kill');
  office.resetSnapshot();
  let runs = 0;
  const run = (file, args, opts, cb) => { runs += 1; const n = runs; setTimeout(() => cb(null, `${n}|1|1|x.exe\n`), 40); };
  const first = office.snapshot({ run });          // 别人先发起的在途枚举
  const fresh = office.snapshot({ run, fresh: true }); // 强制现取：另起一次
  const [a, b] = await Promise.all([first, fresh]);
  assert.equal(runs, 2, '强制现取另起一次枚举');
  assert.notEqual(a[0].pid, b[0].pid);
  const again = await office.snapshot({ run, fresh: true });
  assert.equal(runs, 3, '强制现取不命中缓存');
  assert.equal(again[0].pid, 3);
  office.resetSnapshot();
  const calls = [];
  const exec = (file, args) => calls.push(args.join(' '));
  const o = () => ({ snapshotSync: () => { throw new Error('不该再取'); }, killTreeSparingOfficeSync: () => null, killTreeSparingOfficeInBackground: () => {} });
  G.defaultKillTreeSync(41, { office: o, exec, platform: 'win32', rows: [{ pid: 41 }], rowsAt: Date.now() });
  G.defaultKillTreeSync(42, { office: o, exec, platform: 'win32', rows: [{ pid: 41 }], rowsAt: Date.now() });
  assert.deepEqual(calls, ['/T /F /PID 41', '/F /PID 42'], '0.5 秒内用调用方给的表；根进程不在表里只结束根进程');
  // 复核六：共用的表过了 0.5 秒就现取；保护函数要求核对时效时同样现取
  let freshCalls = 0;
  const o2 = () => ({ snapshotSync: () => { freshCalls += 1; return [{ pid: 43 }, { pid: 44, ppid: 43, name: 'POWERPNT.EXE' }]; },
    killTreeSparingOfficeSync: (pid, { snapshot }) => { snapshot({ maxAge: -1 }); return true; }, killTreeSparingOfficeInBackground: () => {} });
  G.defaultKillTreeSync(43, { office: o2, exec, platform: 'win32', rows: [{ pid: 43 }], rowsAt: Date.now() - 3000 });
  assert.ok(freshCalls >= 2, '旧表不用（现取一次）+ 核对时效到期再现取');
});

test('复核七：核对身份时现取进程表失败，不拿过期表核对，改走只结束根进程 + 后台复查', async () => {
  const calls = [];
  const exec = (file, args, opts, cb) => { calls.push(args.join(' ')); if (typeof cb === 'function') cb(); };
  let n = 0;
  const oSync = () => ({ snapshotSync: () => (++n === 1 ? [{ pid: 51 }] : null), killTreeSparingOfficeSync: (pid, { snapshot }) => { snapshot({ maxAge: -1 }); return true; }, killTreeSparingOfficeInBackground: pid => calls.push('bg ' + pid) });
  G.defaultKillTreeSync(51, { office: oSync, exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), ['/F /PID 51', 'bg 51'], '同步：取表失败按判断不了处理');
  let m = 0;
  const oAsync = () => ({ snapshot: async () => (++m === 1 ? [{ pid: 52 }] : null), killTreeSparingOffice: async (pid, { snapshot }) => { await snapshot({ maxAge: -1 }); return true; }, killTreeSparingOfficeInBackground: pid => calls.push('bg ' + pid) });
  await G.defaultKillTree(52, { office: oAsync, exec, platform: 'win32' });
  assert.deepEqual(calls.splice(0), ['/F /PID 52', 'bg 52'], '异步：同样（复核八：先结束根进程再交后台）');
});

// ---------------------------------------------------------------- 复核八（2612130755-90455c）
// 保守回收（只结束了根进程）之后，后台要凭根的「进程号 + 出生时间」找它留下的子进程；进程号被复用时不认错。
test('复核八/九：保守回收带着根进程的出生时间交后台；按进程号直接结束只在身份可确认时做，否则按句柄或全交后台核对', async () => {
  const calls = [];
  const from = Date.now() - 5000, to = from + 30, birth = { from, to };
  const o = (rows, spared) => () => ({
    snapshotSync: () => rows, snapshot: async () => rows,
    killTreeSparingOfficeSync: () => { if (spared === 'throw') throw new Error('x'); return spared; },
    killTreeSparingOffice: async () => { if (spared === 'throw') throw new Error('x'); return spared; },
    followUpInBackground: x => calls.push(['seed', x.seeds]), killTreeSparingOfficeInBackground: pid => calls.push(['bg', pid]) });
  const execS = (file, args) => calls.push(args.join(' '));
  const execA = (file, args, opts, cb) => { calls.push(args.join(' ')); if (typeof cb === 'function') cb(); };
  const both = async (pid, office, expected, why, extra = {}) => {
    G.defaultKillTreeSync(pid, { office, exec: execS, platform: 'win32', birth, ...extra });
    assert.deepEqual(calls.splice(0), expected, `同步：${why}`);
    await G.defaultKillTree(pid, { office, exec: execA, platform: 'win32', birth, ...extra });
    assert.deepEqual(calls.splice(0), expected, `异步：${why}`);
  };
  const seed = (pid, b) => ['seed', [{ pid, birth: b, live: true }]];
  // 复核九：知道出生时间、手里没有进程对象：一次按进程号的直接结束都不做，全交后台核对身份后再结束
  await both(61, o(null, null), [seed(61, from)], '取不到进程表：不按进程号直接结束，后台按拉起时记的出生时间核对、找它留下的子进程');
  const exact = from + 12;
  await both(62, o([{ pid: 62, birth: exact }], 'throw'), [seed(62, exact)], '判断不了：同样不按进程号直接结束；表里的精确出生时间优先');
  await both(63, o([{ pid: 63, birth: exact }], false), [seed(63, exact)], '没结束干净：带身份交后台');
  await both(64, o([{ pid: 64, birth: to + 500 }], null), ['/T /F /PID 64'], '出生时间在范围内（容差 1 秒）：照常整树');
  await both(65, o([{ pid: 65, birth: to + 60_000 }], null), [], '同号进程出生在拉起之后 60 秒：进程号已换主人，不结束、不交后台');
  await both(66, o([{ pid: 66, birth: from - 60_000 }], false), [], '同号进程比拉起还早：同样不是它');
  // 复核九（同步，Hub 退出）：手里有进程对象就按句柄结束根进程（句柄认的是进程本身，打不到复用了进程号的别人）；
  // 整树结束前它已退出就不按进程号整树结束。同步期间事件循环不转，句柄不会中途关闭。
  const proc = (pid, done = false) => ({ pid, exitCode: done ? 0 : null, signalCode: null, kill: sig => calls.push(`handle-kill ${pid} ${sig}`) });
  const sync = (pid, office, expected, why, extra) => { G.defaultKillTreeSync(pid, { office, exec: execS, platform: 'win32', birth, ...extra }); assert.deepEqual(calls.splice(0), expected, `同步：${why}`); };
  sync(70, o(null, null), ['handle-kill 70 SIGKILL', seed(70, from)], '取不到进程表：按句柄结束根进程，再交后台', { proc: proc(70) });
  sync(71, o([{ pid: 71, birth: exact }], 'throw'), ['handle-kill 71 SIGKILL', seed(71, exact)], '判断不了：按句柄结束根进程，再交后台', { proc: proc(71) });
  sync(72, o([{ pid: 72, birth: exact }], null), [seed(72, exact)], '整树结束前进程对象已退出：不按进程号整树结束，交后台按身份收子进程', { proc: proc(72, true) });
  sync(73, o([{ pid: 73, birth: exact }], null), ['/T /F /PID 73'], '进程对象还在：照常整树', { proc: proc(73) });
  // 复核十（异步，平时回收）：带着进程对象和出生时间时，不取进程表、不调 taskkill；调用当拍就按句柄结束根进程，后代全交后台核对
  for (const [rows, spared] of [[null, null], [[{ pid: 74, birth: exact }], null], [[{ pid: 74, birth: exact }], 'throw'], [[{ pid: 74, birth: exact }], false]]) {
    const office = () => ({ ...o(rows, spared)(), snapshot: async () => { calls.push('snapshot'); return rows; } });
    const pending = G.defaultKillTree(74, { office, exec: execA, platform: 'win32', birth, proc: proc(74) });
    assert.deepEqual(calls.slice(0), ['handle-kill 74 SIGKILL', seed(74, from)], '异步：调用当拍（不等任何异步结果）就按句柄结束并交后台');
    await pending;
    assert.deepEqual(calls.splice(0), ['handle-kill 74 SIGKILL', seed(74, from)], '异步：没取进程表、没按进程号结束任何进程');
  }
  // 出生时间和进程对象都没有（旧调用方）：退回按进程号，行为不变
  G.defaultKillTreeSync(67, { office: o(null, null), exec: execS, platform: 'win32' });
  assert.deepEqual(calls.splice(0), ['/F /PID 67', ['bg', 67]]);
  // 后台脚本：live 种子不预先记为「已结束」（还活着且身份一致就一并结束）；普通种子照旧
  const { treeKillStatements } = require('../core/office-safe-kill');
  const live = treeKillStatements('', undefined, [{ pid: 68, birth: exact, live: true }]).join('\n');
  const dead = treeKillStatements('', undefined, [{ pid: 69, birth: exact }]).join('\n');
  assert.match(live, /\$oknown\[68\] = \[DateTimeOffset\]::FromUnixTimeMilliseconds\(\d+\)/);
  assert.doesNotMatch(live, /\$odone\[68\]/);
  assert.match(dead, /\$odone\[69\] = 1/);
});

test('复核八/九：网关拉起时记下出生时间范围，闲置回收与 Hub 退出都把出生时间和进程对象带给回收函数', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const got = [];
  const gw = gateway(dataDir, { killTree: (pid, opts) => { got.push(['async', pid, opts && opts.birth, opts && opts.proc && opts.proc.pid]); kill(pid); },
    killTreeSync: (pid, opts) => { got.push(['sync', pid, opts && opts.birth, opts && opts.proc && opts.proc.pid]); kill(pid); } });
  t.after(() => gw.shutdownSync());
  await gw.start();
  const before = Date.now();
  const url = reg(gw, dataDir, log, { FAKE_IGNORE_EOF: '1' });
  const sid = await init(url);
  await call(url, sid, 71, 'whoami');
  const up = [...gw.upstreams.values()][0];
  const pid1 = up.pid, b1 = gw.births.get(up.proc);
  assert.ok(b1 && b1.from >= before && b1.to >= b1.from && b1.to <= Date.now(), '出生时间范围落在拉起前后');
  up.stop('idle');
  await wait(1900);
  assert.deepEqual(got.splice(0), [['async', pid1, b1, pid1]], '不认输入结束的：1.5 秒后带出生时间与进程对象回收');
  await call(url, sid, 72, 'whoami');
  const pid2 = up.pid, b2 = gw.births.get(up.proc);
  assert.notEqual(pid2, pid1);
  gw.shutdownSync();
  assert.deepEqual(got.splice(0), [['sync', pid2, b2, pid2]], 'Hub 退出：同样带出生时间与进程对象');
});

const WIN = process.platform === 'win32';
async function until(fn, timeoutMs = 8000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (await fn()) return true; await wait(50); } return !!(await fn()); }
// 真进程：一个根进程拉起一个常驻子进程（node），子进程号经 stdout 报回；出生时间范围照网关的记法（拉起前后各取一次时钟）。
// 子进程用 detached 拉起：Node 在 Windows 上把非 detached 的子进程放进「父进程一死就全部结束」的作业对象，
// 那样根一死孩子跟着死，测不出后台到底有没有顺着父进程号把它找出来（复核十一时发现）。detached 的孩子父进程号照样指向根，
// 像 Python、cmd 拉起的真实工具子进程一样，根死后会成为孤儿留下来。它不再拉起任何程序，不会弹窗。
const TREE_ROOT = `
const { spawn } = require('child_process');
const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true, detached: true });
process.stdout.write('kid ' + kid.pid + '\\n');
setInterval(() => {}, 1000);`;
async function spawnTree(t) {
  const from = Date.now();
  const proc = childProcess.spawn(process.execPath, ['-e', TREE_ROOT], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const to = Date.now();
  t.after(() => kill(proc.pid));
  const kid = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('子进程号没报回')), 15000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', c => { buf += c; const m = buf.match(/kid (\d+)/); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
  });
  t.after(() => kill(kid));
  return { pid: proc.pid, kid, birth: { from, to }, proc };
}
// 一个已退出、句柄已关的进程对象：模拟「原工具早已退出」，它的进程号随后可能归了别人。
async function deadProc() {
  const p = childProcess.spawn(process.execPath, ['-e', '0'], { windowsHide: true, stdio: 'ignore' });
  await new Promise(resolve => p.once('exit', resolve));
  return p;
}
// 后台复查用真模块、真脚本；只把它拉起的隐藏 PowerShell 留住，等它跑完再看实际结果（不靠猜时间）。进程表取不到，逼出保守回收。
function realOffice(bg) {
  const real = require('../core/office-safe-kill');
  return () => ({ ...real, snapshotSync: () => null, snapshot: async () => null,
    followUpInBackground: opts => real.followUpInBackground({ ...opts, spawnImpl: (file, args, o) => {
      const p = childProcess.spawn(file, args, o);
      bg.push(new Promise(resolve => { p.once('exit', resolve); p.once('error', resolve); }));
      return p;
    } }) });
}
const settle = bg => Promise.race([Promise.all(bg), wait(30000)]);

test('复核八/九/十真进程：根进程按句柄结束后，后台凭进程号 + 出生时间收掉它留下的子进程（同步、异步）', { skip: !WIN }, async t => {
  for (const mode of ['sync', 'async']) {
    const r = await spawnTree(t);
    const bg = [], taskkills = [];
    const opts = { office: realOffice(bg), birth: r.birth, proc: r.proc };
    if (mode === 'sync') G.defaultKillTreeSync(r.pid, opts);
    else await G.defaultKillTree(r.pid, { ...opts, exec: (file, args, o, cb) => { taskkills.push(args.join(' ')); return childProcess.execFile(file, args, o, cb); } });
    if (mode === 'async') assert.deepEqual(taskkills, [], '异步：一次按进程号的 taskkill 都没有（复核十）');
    assert.equal(bg.length, 1, `${mode}：交了后台`);
    assert.ok(await until(() => !alive(r.pid)), `${mode}：根进程先按句柄结束`);
    await settle(bg);
    assert.ok(await until(() => !alive(r.kid), 3000), `${mode}：根进程结束后留下的子进程被后台收掉`);
  }
});

test('复核九真进程：进程号已被无关进程用上——整条回收路径（真 taskkill）的直接结束和后台复查都不碰它和它的子进程', { skip: !WIN }, async t => {
  const r = await spawnTree(t);
  const old = { from: r.birth.from - 60_000, to: r.birth.to - 60_000 }; // 原工具出生在 60 秒前、早已退出，它的进程号现在归 r 这棵无关的树
  const dead = await deadProc();
  const real = require('../core/office-safe-kill');
  const rows = real.snapshotSync({ fresh: true, timeoutMs: 20000 });
  assert.ok(rows && rows.some(x => x.pid === r.pid), '真实进程表里有这棵无关的树');
  const taskkills = [];
  const execS = (file, args, o) => { taskkills.push(args.join(' ')); return childProcess.execFileSync(file, args, o); };
  const execA = (file, args, o, cb) => { taskkills.push(args.join(' ')); return childProcess.execFile(file, args, o, cb); };
  for (const mode of ['sync', 'async']) {
    for (const how of ['原工具对象已退出', '没有进程对象', '真实进程表']) {
      const bg = [];
      const office = how === '真实进程表' ? () => ({ ...realOffice(bg)(), snapshotSync: () => rows, snapshot: async () => rows }) : realOffice(bg);
      const opts = { office, birth: old, ...(how === '原工具对象已退出' ? { proc: dead } : {}) };
      if (mode === 'sync') G.defaultKillTreeSync(r.pid, { ...opts, exec: execS }); else await G.defaultKillTree(r.pid, { ...opts, exec: execA });
      assert.equal(bg.length, how === '真实进程表' ? 0 : 1, `${mode}/${how}：${how === '真实进程表' ? '表里出生时间对不上，认出进程号已换主人，连后台都不交' : '交后台核对身份'}`);
      await settle(bg);
      await wait(200);
      assert.ok(alive(r.pid) && alive(r.kid), `${mode}/${how}：同号的无关进程和它的子进程都还在`);
    }
  }
  assert.deepEqual(taskkills, [], '按进程号的 taskkill 一次都没调用');
});

test('复核八真进程：真实进程表里的出生时间落在拉起前后的时间范围内——自己的工具不会被当成「进程号已换主人」而漏收', { skip: !WIN }, async t => {
  const r = await spawnTree(t);
  const real = require('../core/office-safe-kill');
  const rows = real.snapshotSync({ fresh: true, timeoutMs: 20000 });
  assert.ok(rows && rows.some(x => x.pid === r.pid), '真实进程表里有它');
  const calls = [];
  G.defaultKillTreeSync(r.pid, { office: () => ({ ...real, snapshotSync: () => rows }), exec: (file, args) => calls.push(args.join(' ')), rows, rowsAt: Date.now(), birth: r.birth, proc: r.proc });
  assert.deepEqual(calls, [`/T /F /PID ${r.pid}`], '身份对得上、进程对象还在、树里没有 Office：照常整树结束');
});

test('复核十真进程：网关用默认回收函数（不替换）——不认输入结束的工具停掉后 1.5 秒按句柄结束，不留常驻', { skip: !WIN }, async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = new G.McpGateway({ dataDir, idleMs: 0 }); // 默认 killTree / killTreeSync：生产里的那条路
  t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_IGNORE_EOF: '1' });
  const sid = await init(url);
  const pid = JSON.parse((await call(url, sid, 81, 'whoami')).last.result.content[0].text).pid;
  t.after(() => kill(pid));
  assert.ok(alive(pid));
  [...gw.upstreams.values()][0].stop('idle');
  await wait(1000);
  assert.ok(alive(pid), '1.5 秒补刀前还在（它不认输入结束）');
  assert.ok(await until(() => !alive(pid), 8000), '默认回收按句柄结束了它');
});

test('复核八/九真进程：按句柄结束根进程没成功（如拒绝访问），后台认出身份一致，连根带子一起结束', { skip: !WIN }, async t => {
  const r = await spawnTree(t);
  const bg = [];
  const stubborn = { pid: r.pid, exitCode: null, signalCode: null, kill() { throw new Error('拒绝访问'); } };
  G.defaultKillTreeSync(r.pid, { office: realOffice(bg), birth: r.birth, proc: stubborn });
  assert.ok(alive(r.pid), '直接结束失败，根进程还活着');
  await settle(bg);
  assert.ok(await until(() => !alive(r.pid) && !alive(r.kid), 3000), '后台把根和子进程都结束了');
});

// ---------------------------------------------------------------- 复核十一（2612130836-4f7fa1）
// 后台复查整机枚举拿到空表：只带种子时原来当场放弃，后代漏收。真 PowerShell、真进程树；
// 用脚本内同名函数顶掉 Get-CimInstance，让前 fails 次返回空表（只影响这一个 PowerShell，不碰系统）。
function runBackgroundScript(seeds, { fails, retries }) {
  const { treeKillStatements } = require('../core/office-safe-kill');
  const shadow = `$global:ocim = 0; function Get-CimInstance { $global:ocim++; if ($global:ocim -le ${fails}) { return }; CimCmdlets\\Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate }`;
  const script = [shadow, ...treeKillStatements('', undefined, seeds, { retries })].join('\n');
  const ps = require('../core/windows-powershell').windowsPowerShellPath();
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  return childProcess.spawnSync(ps, args, { windowsHide: true, stdio: 'ignore', timeout: 60000 });
}

test('复核十一真进程：后台第一次取进程表为空、再取成功——根已按句柄结束，留下的子进程照样收掉（不重试的旧脚本会漏）', { skip: !WIN }, async t => {
  for (const retries of [0, 4]) {
    const r = await spawnTree(t);
    r.proc.kill('SIGKILL');
    assert.ok(await until(() => !alive(r.pid)), '根进程已按句柄结束');
    runBackgroundScript([{ pid: r.pid, birth: r.birth.from, live: true }], { fails: 1, retries });
    if (retries === 0) {
      await wait(300);
      assert.ok(alive(r.kid), '对照：不重试时一次取空就放弃，子进程漏收（证明确实走到了空表这条路）');
      kill(r.kid);
    } else {
      assert.ok(await until(() => !alive(r.kid), 3000), '重试拿到表后，凭进程号 + 出生时间收掉子进程');
    }
  }
});

test('复核十一真进程：后台一直取不到进程表——身份已知、还活着的根按 Get-Process 核对出生时间后结束，对不上的不动', { skip: !WIN }, async t => {
  const r = await spawnTree(t);
  runBackgroundScript([{ pid: r.pid, birth: r.birth.from - 60_000, live: true }], { fails: 999, retries: 2 });
  await wait(300);
  assert.ok(alive(r.pid), '出生时间对不上（进程号已换主人）：不结束');
  runBackgroundScript([{ pid: r.pid, birth: r.birth.from, live: true }], { fails: 999, retries: 2 });
  assert.ok(await until(() => !alive(r.pid), 3000), '出生时间对得上：结束');
});

test('复核十一：生产用的后台复查（followUpInBackground）带空表重试；不经后台的脚本默认不重试、渲染不变', () => {
  const osk = require('../core/office-safe-kill');
  let script = '';
  const ok = osk.followUpInBackground({ seeds: [{ pid: 91, birth: Date.now(), live: true }], spawnImpl: (file, args) => { script = Buffer.from(args.at(-1), 'base64').toString('utf16le'); return { unref() {} }; } });
  if (WIN) {
    assert.equal(ok, true);
    assert.match(script, /\$ot -lt 4; \$ot\+\+\) \{ Start-Sleep -Milliseconds 500; \$oall = @\(Get-CimInstance/);
  }
  assert.doesNotMatch(osk.treeKillStatements('123').join('\n'), /\$ot -lt/, '默认不重试（同步收尾等调用方不多等）');
});

test('网关留痕：main.js 设的去处收到工具起停等事件；构造时显式给了 log 的以它为准', () => {
  const got = [], own = [];
  G.setGatewayLog((event, detail) => got.push([event, detail]));
  try {
    new G.McpGateway({ dataDir: tmpDir() })._log('mcp-start', { name: 'x', pid: 1 });
    new G.McpGateway({ dataDir: tmpDir(), log: (event) => own.push(event) })._log('mcp-ready', { name: 'y' });
  } finally { G.setGatewayLog(null); }
  assert.deepEqual(got, [['mcp-start', { name: 'x', pid: 1 }]]);
  assert.deepEqual(own, ['mcp-ready']);
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /codeagent-mcp-gateway'\)\.setGatewayLog\(\(event, detail\) => sessionSuspendLogWrite\('gateway-' \+ event, detail\)\)/, 'main.js 接到 session-suspend.log');
});

// ---------------------------------------------------------------- 复核十三（2612130850-ad6c78）
test('复核十三：安装包驱动逐会话核对挂的后台——任何一个会话没走网关就不算通过；后台信息只回是否网关、是否准备成功和进程号', () => {
  const { gatewayVerdict } = require('./20261213-hubh-package-lazymcp-claude');
  const turn = extra => ({ mode: 'serve', gateway: true, hostPid: 4321, ...extra });
  const base = { eligible: 2, gateway: { mirrors: 1, cacheEntries: 5, relays: 1, prepareFailed: 0 }, turns: [turn(), turn(), turn()] };
  assert.equal(gatewayVerdict(base), true, '3 个会话共用一个网关后台：通过（不要求 3 次环境回报）');
  assert.equal(gatewayVerdict({ ...base, turns: [turn(), turn({ gateway: false }), turn({ gateway: false })] }), false, '后两个会话退回普通后台：不通过（汇总证据都在也不行）');
  assert.equal(gatewayVerdict({ ...base, turns: [turn(), turn(), turn({ hostPid: 0 })] }), false, '查不到后台进程号：不通过');
  assert.equal(gatewayVerdict({ ...base, turns: [turn(), turn(), turn({ mode: 'pty' })] }), false, '有会话走终端：不通过');
  assert.equal(gatewayVerdict({ ...base, turns: [turn(), turn()] }), false, '不足 3 个会话：不通过');
  assert.equal(gatewayVerdict({ ...base, gateway: { ...base.gateway, prepareFailed: 1 } }), false, '有过准备失败：不通过');
  assert.equal(gatewayVerdict({ ...base, eligible: 0 }), false, '本机没有可接管的工具：测不出，不通过');
  const { sessionBackendInfo } = require('../core/codeagent-lazy-mcp');
  assert.equal(sessionBackendInfo(undefined), null);
  assert.deepEqual(sessionBackendInfo({ pty: { host: { lazyMcp: true, prepared: true, prepareIssue: '', pid: 77 } } }), { serve: true, lazyMcp: true, gatewayApplied: true, hostPid: 77 });
  assert.deepEqual(sessionBackendInfo({ pty: { host: { lazyMcp: true, prepared: true, prepareIssue: '镜像建不了', pid: 77 } } }), { serve: true, lazyMcp: true, gatewayApplied: false, hostPid: 77 }, '准备失败照原环境起：不算走了网关');
  assert.deepEqual(sessionBackendInfo({ pty: { host: { pid: 78 } } }), { serve: true, lazyMcp: false, gatewayApplied: false, hostPid: 78 }, '普通共享后台');
  assert.deepEqual(sessionBackendInfo({ pty: {} }), { serve: false, lazyMcp: false, gatewayApplied: false, hostPid: 0 }, '终端会话');
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(handlers, /ipcMain\.handle\('debug:get-session-backend', \(_e, sessionId\) => require\('\.\.\/\.\.\/core\/codeagent-lazy-mcp'\)\.sessionBackendInfo\(sessionManager\.sessions\?\.get\?\.\(sessionId\)\)\)/);
});


// ---------------------------------------------------------------- 自审（2026-12-13）：带状态的工具每会话一份；卡片 /mcp 看工具真实状态
test('自审：带连接状态的工具每会话一份——按名字、命令按词认，认不出再看工具清单（有连接、登录、开会话一类操作）', () => {
  const s = (name, args = [], command = 'node') => G.statefulServer(name, { command, args });
  assert.equal(s('ssh-remote'), true, '黄区真实登记：ssh 一类先连上再执行');
  for (const name of ['demo-mcp', 'remote-tool', 'zhihu', 'read-KIA', 'gts-codeharness-engine', 'company_attachment_candidate', 'intranet-mcp', 'airview-mcp-server', 'welink-mcp', 'codeagent-mcp']) {
    assert.equal(s(name), false, name + '：检索、平台类照常共用');
  }
  assert.equal(s('db', ['-y', '@modelcontextprotocol/server-postgres']), true, '数据库客户端');
  assert.equal(s('x', ['@playwright/mcp']), true, '浏览器类照旧');
  assert.equal(s('deserialize-tool'), false, '按词认，不在词中间误中');
  assert.equal(G.statefulTools([{ name: 'ssh_connect' }]), true);
  assert.equal(G.statefulTools([{ name: 'sshConnect' }]), true, '驼峰名也认');
  assert.equal(G.statefulTools([{ name: 'login' }]), true);
  assert.equal(G.statefulTools([{ name: 'disconnectAll' }]), true);
  assert.equal(G.statefulTools([{ name: 'execute_command' }, { name: 'list_hosts' }, { name: 'get_session_info' }]), false, '只是带 session 字样不算');
});

test('自审：第一次拿到工具清单看出按连接记状态，之后的会话各起一份；缓存里有这种清单的，登记时就每会话一份', async () => {
  const dataDir = tmpDir();
  const one = gateway(dataDir);
  const reg1 = one.register({ name: 'remote-box', config: { command: process.execPath, args: [FAKE] }, cwd: dataDir, acct: 'acct-s', baseEnv: {}, realHome: os.homedir() });
  const entry = one.entries.get(reg1.key);
  assert.equal(entry.isolate, false, '名字认不出：先共用');
  one._storeList(entry, 'tools/list', { tools: [{ name: 'connect_host' }, { name: 'run' }] });
  assert.equal(entry.isolate, true, '清单里有连接操作：改为每会话一份');
  assert.equal(one._upstreamKey(entry, 'sid-1'), reg1.key + '#sid-1', '之后按会话各起一份');
  one._saveCache();
  one.shutdownSync();
  const two = gateway(dataDir);
  const reg2 = two.register({ name: 'remote-box', config: { command: process.execPath, args: [FAKE] }, cwd: dataDir, acct: 'acct-s', baseEnv: {}, realHome: os.homedir() });
  assert.equal(two.entries.get(reg2.key).isolate, true, 'Hub 重开：按缓存的清单登记时就每会话一份');
  two.shutdownSync();
});

test('自审：/mcp 用的工具状态——运行中、按需、起不来（原因、冷却秒数）；retry 清掉失败记忆', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const acct = 'acct-st';
  const ok = gw.register({ name: 'fake', config: { command: process.execPath, args: [FAKE, log] }, cwd: dataDir, acct, baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  const bad = gw.register({ name: 'broken', config: { command: 'definitely-missing-cmd-20261213', args: [] }, cwd: dataDir, acct, baseEnv: { ...process.env }, realHome: os.homedir() }).url;
  gw.register({ name: 'other-account', config: { command: process.execPath, args: [FAKE, log] }, cwd: dataDir, acct: 'acct-else', baseEnv: { ...process.env }, realHome: os.homedir() });
  const sid = await init(ok);
  await call(ok, sid, 91, 'whoami');
  const sid2 = await init(bad).catch(() => null);
  if (sid2) await call(bad, sid2, 92, 'whoami').catch(() => null);
  const rows = gw.toolStatus(acct);
  assert.deepEqual(rows.map(r => r.name), ['broken', 'fake'], '只列这个账号的工具，不列环境回报项和别的账号');
  const fake = rows.find(r => r.name === 'fake'), broken = rows.find(r => r.name === 'broken');
  assert.equal(fake.running, 1); assert.equal(fake.tools, 5); assert.ok(fake.startMs > 0); assert.equal(fake.coolSec, 0);
  assert.ok(broken.coolSec > 0, '起不来：在冷却');
  assert.match(broken.error, /ENOENT|找不到|not found/i);
  const text = require('../core/codeagent-lite-commands').toolStatusText(rows);
  assert.match(text, /运行中（1）：fake（5 个工具）/);
  assert.match(text, /起不来（1）：\n· broken：找不到/);
  assert.equal(gw.retryTool(acct, 'broken'), 1, 'retry 清掉失败记忆');
  assert.equal(gw.toolStatus(acct).find(r => r.name === 'broken').coolSec, 0);
  assert.equal(gw.retryTool(acct, 'fake'), 0, '没在冷却的不算');
});

test('自审：起不来的原因给怎么修——黄区 4 个坏工具的真实报错各对上一条建议，认不出的原样给最后一行', () => {
  const { fixHint } = require('../core/codeagent-lite-commands');
  assert.match(fixHint('MCP「welink-mcp」启动失败：spawn node ENOENT'), /^找不到命令 node：/);
  assert.match(fixHint("Error while finding module specification for 'intranet_mcp.server' (ModuleNotFoundError: No module named 'intranet_mcp')"), /^Python 缺模块 intranet_mcp：/);
  assert.match(fixHint("UnicodeDecodeError: 'gbk' codec can't decode byte 0xa2 in position 5698: illegal multibyte sequence"), /GBK.*PYTHONUTF8=1/);
  assert.match(fixHint("No module named 'codeagent_mcp'"), /^Python 缺模块 codeagent_mcp：/);
  assert.match(fixHint("'node' 不是内部或外部命令，也不是可运行的程序"), /^找不到命令 node：/);
  assert.match(fixHint('MCP「x」没完成握手：超时'), /没按 MCP 协议应答/);
  assert.equal(fixHint('第一行\n最后一行：权限不够'), '最后一行：权限不够');
  assert.match(require('../core/codeagent-lite-commands').toolStatusText([]), /没有经 Hub 按需启动的本机工具/);
});

// ---------------------------------------------------------------- 复核十五（2612131022-96a441）
test('复核十五 P1-1：连接类工具在工具清单第二页——后台填清单时扫后面几页、客户端翻页时也认；结论记进缓存，重开不漏判', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const wait = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 50)); } return !!fn(); };
  const regPaged = g => g.register({ name: 'paged-box', config: { command: process.execPath, args: [FAKE, log], env: { FAKE_PAGED: '1' } }, cwd: dataDir, acct: 'acct-p', baseEnv: { ...process.env }, realHome: os.homedir() });
  const one = gateway(dataDir); t.after(() => one.shutdownSync());
  await one.start();
  const r1 = regPaged(one);
  const e1 = one.entries.get(r1.key);
  assert.equal(e1.isolate, false, '名字认不出：先共用');
  await init(r1.url);
  assert.ok(await wait(() => e1.isolate === true), '后台填清单时把第二页也扫了：认出 connect_host');
  one._saveCache(); one.shutdownSync();
  const two = gateway(dataDir); t.after(() => two.shutdownSync());
  assert.equal(two.entries.get(regPaged(two).key).isolate, true, '重开 Hub：缓存里记着结论');
  // 客户端翻页这条路：关掉后台扫页，只靠客户端取第二页时认出
  const dir3 = tmpDir();
  const three = gateway(dir3); t.after(() => three.shutdownSync());
  three._scanToolPages = async () => {};
  await three.start();
  const r3 = three.register({ name: 'paged-box', config: { command: process.execPath, args: [FAKE, log], env: { FAKE_PAGED: '1' } }, cwd: dir3, acct: 'acct-p', baseEnv: { ...process.env }, realHome: os.homedir() });
  const e3 = three.entries.get(r3.key);
  const sid = await init(r3.url);
  await post(r3.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'Mcp-Session-Id': sid });
  assert.equal(e3.isolate, false, '第一页没有连接类工具');
  const page2 = await post(r3.url, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { cursor: 'p2' } }, { 'Mcp-Session-Id': sid });
  assert.equal(page2.last.result.tools[0].name, 'connect_host');
  assert.equal(e3.isolate, true, '客户端翻到第二页时认出');
});

test('复核十五 P1-2：长调用在共用进程上跑着时改成每会话一份，之后的取消照样送到原来那个进程', async t => {
  const dataDir = tmpDir(), log = path.join(dataDir, 's.jsonl');
  const gw = gateway(dataDir); t.after(() => gw.shutdownSync());
  await gw.start();
  const url = reg(gw, dataDir, log, { FAKE_HOLD_MS: '4000' });
  const sid = await init(url);
  const entry = [...gw.entries.values()].find(e => e.name === 'fake');
  const started = Date.now();
  const holding = call(url, sid, 61, 'hold');
  await wait(500);
  gw._noteTools(entry, [{ name: 'connect' }]);
  assert.equal(entry.isolate, true, '运行中改成每会话一份');
  await post(url, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 61 } }, { 'Mcp-Session-Id': sid });
  const out = await holding;
  assert.ok(Date.now() - started < 3500, '没等满 4 秒：取消生效了');
  assert.equal(out.last.error?.code, -32800, '回「已取消」');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !lines(log).some(x => x.cancelled !== undefined)) await wait(50);
  assert.ok(lines(log).some(x => x.cancelled !== undefined), '工具进程收到了取消通知');
});
