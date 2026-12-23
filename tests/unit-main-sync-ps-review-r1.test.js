'use strict';
// 主线程异步化（2026-12-04）审查 r1：4 条 P1 + 3 条 P2 各一条用例。
// 背景：进程身份核对改成只读缓存，没缓存时后台查、这一次抛 BIRTH_PENDING；按进程树结束改成异步。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const pending = () => Object.assign(new Error('无法核对会话占用进程身份：进程身份正在后台核对，请稍后重试'), { code: 'BIRTH_PENDING' });

test('P1-1 无头 Edge 兜底清理：等异步 killTree 真正结束后才交还名额', { skip: process.platform !== 'win32' && '只有 Windows 走无头 Edge' }, async t => {
  const { launchHeadlessEdge } = require('../main/edge-headless');
  const { createChildLifecycle } = require('../core/child-lifecycle');
  const order = [];
  // 残留浏览器先登记、核对创建时间再结束，所以这里要一个真在跑的进程；结束动作由登记层注入。
  const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { left.kill(); } catch { /* 已退 */ } });
  let born = 0;
  const killTree = pid => new Promise(resolve => {
    order.push('kill-start:' + (pid === left.pid) + ':used=' + lc.status().used.edge);
    setTimeout(() => { order.push('kill-done:used=' + lc.status().used.edge); left.once('exit', () => resolve(true)); left.kill(); }, 150);
  });
  const lc = createChildLifecycle({ watchMs: 0, env: {}, killTree, probeStarts: async pids => new Map(pids.map(p => [p, born])), freeMem: () => 8e9, totalMem: () => 16e9, logger: { warn() {}, info() {} } });
  const keep = setInterval(() => {}, 1000); t.after(() => clearInterval(keep));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  // 启动进程立刻以非 0 退出；专用目录下「还有一个接手的浏览器」，兜底清理要结束它。
  const spawnFn = (exe, args, opts) => spawn(process.execPath, ['-e', 'process.exit(21)'], { ...opts, env, windowsHide: true });
  let checks = 0;
  const findByDir = async () => (++checks <= 3 ? [{ pid: left.pid, ppid: 1, processStart: born ||= Date.now() }] : []);
  await assert.rejects(launchHeadlessEdge({ purpose: 't', tag: 'hub-r1test', edgePath: 'fake-msedge.exe', lifecycle: lc, logger: { warn() {}, info() {} },
    spawnFn, findByDir, closeViaCdp: async () => false, findBrowserPid: async () => 0, startWaitMs: 1500 }), /没有启动/);
  assert.deepEqual(order, ['kill-start:true:used=1', 'kill-done:used=1'], '结束期间名额一直占着，结束完才交还');
  assert.equal(lc.status().used.edge, 0, '最后交还名额');
});

// P1-2 的用例在 tests/unit-codeagent-prefix-branch.test.js（复用它的休眠会话夹具）。

test('P1-3 打开会话的占用状态：核对中不抛原始 IPC 错，回一句可重试的话', async () => {
  const handlers = new Map();
  let calls = 0;
  const owners = { needsBirthCheck: () => true, prefetchBirths: async () => {}, owner: () => { calls += 1; throw pending(); } };
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (k, fn) => handlers.set(k, fn), on() {} }, {
    sendToRenderer() {},
    sessionManager: { _openOwners: () => owners, getAllSessions: () => [], codeagentPoolActiveCounts: () => ({}), getSession: () => null, isAgentTurnActive: () => false },
  });
  const r = await handlers.get('session:open-status')(null, 's1', {});
  assert.deepEqual(r, { available: false, message: '正在核对会话占用状态，请稍后重试' });
  assert.equal(calls, 1);
});

test('P1-4 建会话登记遇到核对中：等后台查完再试，成功就照常返回；一直核对不了才报可重试的话', async () => {
  const { retryWhenOwnershipBusy } = require('../core/session-open-ownership');
  let n = 0, settled = 0;
  const ok = await retryWhenOwnershipBusy(() => { n += 1; if (n === 1) throw pending(); return 'session'; }, { settleBirths: async () => { settled += 1; } });
  assert.equal(ok, 'session'); assert.equal(n, 2); assert.equal(settled, 1);
  n = 0;
  await assert.rejects(retryWhenOwnershipBusy(() => { n += 1; throw pending(); }, { settleBirths: async () => {} }),
    e => e.code === 'BIRTH_PENDING' && /请稍后重试/.test(e.message));
  assert.equal(n, 3, '最多再试 2 次');
  assert.equal(retryWhenOwnershipBusy(() => 'sync'), 'sync', '没出错时仍同步返回');
  // 其余同步入口：群聊交付工作流的占用给可重试提示（造梦已于 2026-12-05 下线）；PowerShell 重启走 retryWhenOwnershipBusy。
  const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.match(read('main/groupchat/delivery-engine.js'), /error\?\.code==='BIRTH_PENDING'\)throw new Error\('正在核对工作流占用状态，请稍后重试'\)/);
  // 关旧建新抽成 createFresh（远程会话要先等旧对象退出再建）：仍由 retryWhenOwnershipBusy 包 createSession；非远程照旧立即建，远程先 waitForSessionGone。
  const handlersSrc = read('main/ipc/session-handlers.js');
  assert.match(handlersSrc, /const createFresh = \(\) => require\('\.\.\/\.\.\/core\/session-open-ownership'\)\.retryWhenOwnershipBusy\(\(\) => sessionManager\.createSession\(old\.kind/);
  assert.match(handlersSrc, /const freshResult = createFresh\(\);/);
  assert.match(handlersSrc, /if \(old\.codeagentRemote\) \{\s*return waitForSessionGone\(sessionManager, sessionId\)\.then\(gone => \{[\s\S]{0,200}?createFresh\(\)/);
});

test('P1-4 真实登记库：另一个 Hub 的占用行冷缓存时，建会话登记自动等后台核对后成功判定为占用', async t => {
  const { SessionOpenOwnership, retryWhenOwnershipBusy } = require('../core/session-open-ownership');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-open-owners-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const other = new SessionOpenOwnership({ directory: dir, pid: child.pid });
  const mine = new SessionOpenOwnership({ directory: dir });
  t.after(() => { child.kill(); other.close(); mine.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  other.claim('busy-session');
  require('../core/owned-process')._births.delete(child.pid);
  await assert.rejects(Promise.resolve().then(() => retryWhenOwnershipBusy(() => mine.claim('busy-session'))), e => e.code === 'SESSION_OCCUPIED', '查完后得出「被占用」，而不是报核对中');
});

test('P2-1 装好 / 重新扫描命令后清掉 PATH 查找缓存', () => {
  const config = require('../core/codeagent-config');
  assert.equal(typeof config.clearCommandCache, 'function');
  assert.match(fs.readFileSync(path.join(__dirname, '../main/ipc/first-run-handlers.js'), 'utf8'), /clearCommandCache\(\); if \(toolDiscovery/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-path-'));
  try {
    const name = 'r1-agent-' + process.pid, env = { PATH: dir };
    assert.equal(config.commandFile(name, env), '');
    const file = path.join(dir, name + (process.platform === 'win32' ? '.cmd' : ''));
    fs.writeFileSync(file, '');
    assert.equal(config.commandFile(name, env), '', '5 秒负缓存内还看不到');
    config.setDiscoveredCommand(null);
    assert.equal(config.commandFile(name, env), file, '扫描 / 安装之后立即看到');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P2-2 常驻 PowerShell 后台线程退出时，在途的异步查询立即收到「没查成」，不白等到超时', { skip: process.platform !== 'win32' }, () => {
  const ROOT = path.join(__dirname, '..');
  const code = `const helper = require(require('node:path').join(process.cwd(), 'core', 'process-birth-helper'));
    const t = Date.now();
    helper.birthAsync(process.ppid, { timeoutMs: 20000 }).then(r => { console.log(JSON.stringify({ r, ms: Date.now() - t })); process.exit(0); });
    setTimeout(() => helper.stop(), 200);`;
  // 后台 shell 换成永远不回答的 node 脚本：没有 stop 时会等满 20 秒。
  const fake = path.join(os.tmpdir(), 'birth-silent-' + process.pid + '.js');
  fs.writeFileSync(fake, 'setInterval(()=>{},1e6);');
  try {
    const r = require('node:child_process').spawnSync(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, AI_HUB_BIRTH_HELPER_SHELL: process.execPath, AI_HUB_BIRTH_HELPER_ARGS: JSON.stringify([fake]) } });
    const out = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop());
    assert.deepEqual(out.r, { ok: false });
    assert.ok(out.ms < 5000, 'stop 后立即返回：' + out.ms + ' ms');
  } finally { try { fs.unlinkSync(fake); } catch {} }
});

test('P2-3 进程树按出生时间核对的 macOS 分支走异步查询', () => {
  const src = fs.readFileSync(path.join(__dirname, '../core/channel/process-tree.js'), 'utf8');
  assert.match(src, /return require\('\.\.\/owned-process'\)\.startedAtAsync\(pid\);/);
  assert.doesNotMatch(src, /owned-process'\)\.startedAt\(pid\)/);
});
