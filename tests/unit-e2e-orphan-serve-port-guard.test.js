'use strict';
// #563/#567（2026-12-12）：绿区 19700 被 13 个孤儿 codeagentcli serve 继承的监听句柄占着，之后每轮隔离 Hub 都「CDP not ready within 90s」。
// 防线：① 测试 Hub 退出后按隔离数据目录里登记的 serve token 收（零误杀；启动壳先退、serve 脱离进程树也收得到）；
//      进程树只作兜底：关闭前快照、锚定 Hub 出生时间、子不早于父、跳过 Office 子树、结束前按出生时间再核对。
//      ② 起动前查固定调试端口，被占就换并写明占用者（命令行脱敏）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const tree = require('./helpers/pid-tree');
const guard = require('./helpers/port-guard');

const P = (pid, ppid, created, name = 'codeagentcli.exe') => ({ pid, ppid, created, name });
const T = s => new Date(Date.UTC(2026, 11, 12, 0, 0, s)).toISOString();
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitDead = async (pid, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end && alive(pid)) await sleep(100); return !alive(pid); };

test('复审 P0 复现：进程号被测试 Hub 的子进程复用时，早就在跑的无关进程（PPID 停在旧号上）不算子孙', () => {
  // 绿区自装 Hub 的 serve（pid 500，1 小时前出生）父进程 400 早已退出；400 这个号现在被测试 Hub（pid 100）的启动壳复用了
  const list = [P(100, 1, T(3600), 'electron.exe'), P(400, 100, T(3610), 'cmd.exe'), P(500, 400, T(0)), P(401, 400, T(3611))];
  const got = tree.descendants(list, 100, T(3600)).map(p => p.pid).sort();
  assert.deepEqual(got, [400, 401], '只有真正晚于父进程出生的才算');
  assert.deepEqual(tree.descendants(list, 100, T(1)), [], 'Hub 自己的出生时间对不上（进程号换了人）就什么都不收');
  assert.deepEqual(tree.descendants(list.filter(p => p.pid !== 100), 100, T(3600)), [], 'Hub 已退出：不追已经退出的父进程');
  assert.deepEqual(tree.descendants([P(100, 1, T(3600), 'electron.exe'), P(600, 100, '')], 100, T(3600)), [], '出生时间读不出的不收（复审 P2-1）');
  assert.deepEqual(tree.reapServeTokens(''), { tokens: 0, left: [], error: null }, '空数据目录不落到当前目录（复审 P2-2）');
});

test('Office/WPS 整棵子树跳过（含 MSACCESS、VISIO、MSPUB）', () => {
  const list = [P(100, 1, T(0), 'electron.exe'), P(200, 100, T(1), 'MSPUB.EXE'), P(201, 200, T(2), 'splwow64.exe'), P(300, 100, T(1)), P(301, 100, T(1), 'VISIO.EXE')];
  assert.deepEqual(tree.descendants(list, 100, T(0)).map(p => p.pid), [300]);
});

test('兜底结束前按出生时间再核对：对不上的（进程号被复用）不结束', { skip: process.platform !== 'win32' }, async t => {
  const victim = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { process.kill(victim.pid); } catch {} });
  await sleep(300);
  const snap = tree.parse(require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${victim.pid}" -Property ProcessId,ParentProcessId,Name,CreationDate; '{0}|{1}|{2}|{3}' -f $p.ProcessId,$p.ParentProcessId,$p.CreationDate.ToUniversalTime().ToString('o'),$p.Name`],
  { encoding: 'utf8', windowsHide: true }));
  assert.equal(snap.length, 1);
  const wrong = [{ ...snap[0], created: new Date(Date.parse(snap[0].created) - 5000).toISOString() }];
  assert.equal(tree.reapSnapshot(wrong).killed, 0, '出生时间差 5 秒：当成别的进程，不碰');
  assert.equal(alive(victim.pid), true);
  const r = tree.reapSnapshot(snap);
  assert.equal(r.killed, 1, JSON.stringify(r));
  assert.equal(await waitDead(victim.pid), true);
});

test('按登记的 token 收：启动壳已退出、serve 脱离进程树也收得到；别人的 serve（token 不同）不碰', { skip: process.platform !== 'win32' }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c19-tokens-'));
  const mine = crypto.randomBytes(32).toString('hex'), other = crypto.randomBytes(32).toString('hex');
  // 假 serve：命令行和真的一样带 serve --host 127.0.0.1 --port N --token <64 位>；经一个马上退出的启动壳 detached 拉起
  const startServe = token => new Promise(resolve => {
    const serveArgs = ['-e', 'setInterval(()=>{},1000)', 'serve', '--host', '127.0.0.1', '--port', '1', '--token', token];
    const shell = `const c=require('child_process').spawn(process.execPath, ${JSON.stringify(serveArgs)}, {detached:true,stdio:'ignore',windowsHide:true}); c.unref(); console.log(c.pid)`;
    const s = spawn(process.execPath, ['-e', shell], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    s.stdout.on('data', d => resolve(Number(String(d).trim())));
  });
  const minePid = await startServe(mine), otherPid = await startServe(other);
  t.after(() => { for (const pid of [minePid, otherPid]) { try { process.kill(pid); } catch {} } fs.rmSync(dataDir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'runtime', 'codeagent-serve-tokens.json'), JSON.stringify([{ token: mine, pid: 0, kind: 'serve', hubPid: 1, at: Date.now() }]));
  await sleep(500);
  assert.equal(alive(minePid) && alive(otherPid), true, '两个假 serve 都起来了，启动壳已退出');
  assert.deepEqual(tree.findTokenRegistries(path.dirname(dataDir), 1).includes(dataDir), true);
  const r = tree.reapServeTokens(dataDir);
  assert.equal(r.tokens, 1);
  assert.equal(r.error, null, JSON.stringify(r));
  assert.equal(await waitDead(minePid), true, '登记过的 serve 已结束');
  assert.equal(alive(otherPid), true, 'token 不同的不碰');
  assert.deepEqual(tree.reapServeTokens(path.join(dataDir, 'nope')), { tokens: 0, left: [], error: null }, '没有登记就什么都不做');
});

test('端口被占：换空端口，说出占用者，命令行脱敏', { skip: process.platform !== 'win32' }, async t => {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  const busy = s.address().port;
  const pick = await guard.pickPort(busy);
  assert.equal(pick.switched, true);
  assert.notEqual(pick.port, busy);
  assert.equal(await guard.isPortFree(pick.port), true);
  assert.ok(pick.occupant.some(o => o.pid === process.pid && /node/i.test(o.name)), JSON.stringify(pick.occupant));
  const same = await guard.pickPort(pick.port);
  assert.deepEqual([same.switched, same.port], [false, pick.port], '空着就照用原端口');
  // 通配地址占用：127.0.0.1 试绑可能成功，但系统里有监听也算占用
  const fake = await guard.pickPort(12345, { probe: async () => true, nextFree: async () => 23456, occupant: () => [{ pid: 7, name: 'x.exe', cmd: '', alive: true }] });
  assert.deepEqual([fake.switched, fake.port], [true, 23456]);
  assert.equal(guard.redact(`codeagentcli serve --port 5 --token ${'ab'.repeat(32)} --api-key sk-123 ${'cd'.repeat(20)}`), 'codeagentcli serve --port 5 --token *** --api-key *** ***');
});

test('接线：退出前快照、退出后先按 token 再按快照收；起不来时报占用者；e2e-isolated 换端口、驱动结束后按 token 再收', () => {
  const read = rel => fs.readFileSync(path.join(__dirname, rel), 'utf8');
  const launcher = read('helpers/hub-launcher.js');
  assert.doesNotMatch(launcher, /setInterval\(\(\) => \{ tracker/, '不再定时全量采样');
  assert.match(launcher, /tokens: t\.reapServeTokens\(hubDataDir\), tree: t\.reapSnapshot/);
  assert.match(launcher, /hub\.snapshot\(\); \} catch/);
  assert.match(launcher, /finally \{ reapAfterExit\(hub\); \}/);
  assert.match(launcher, /CDP not ready within 90s` \+ \(occupant\.length/);
  const iso = read('e2e-isolated-hub.js');
  assert.match(iso, /pickPort\(PORT0 \+ i\)/);
  assert.match(iso, /'--port', String\(portPick\.port\)/);
  assert.match(iso, /findTokenRegistries\(root\)/);
  assert.match(iso, /serveTokenReap: tokenReap/);
  const { reapAfterExit } = require('./helpers/hub-launcher');
  let calls = 0;
  const empty = { tokens: { tokens: 0, left: [], error: null }, tree: { left: [], killed: 0, errors: [] } };
  const hub = { label: 't', isAlive: () => true, reap: () => { calls += 1; return empty; } };
  assert.equal(reapAfterExit(hub), null, 'Hub 还活着不收');
  hub.isAlive = () => false;
  assert.deepEqual(reapAfterExit(hub), empty);
  assert.equal(calls, 1);
  assert.deepEqual(hub.reapResult, empty);
});
