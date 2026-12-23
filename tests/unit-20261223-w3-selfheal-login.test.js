'use strict';

// 只替换进程、时钟和浏览器协议。名额、排队、资料锁、登录状态均走实际模块。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createChildLifecycle } = require('../core/child-lifecycle');
const { acquireProfileLock } = require('../core/w3-login/profile-lock');
const { launchHeadlessEdge } = require('../main/edge-headless');
const { launchPipeEdge } = require('../main/w3-edge-pipe');
const { createW3LoginCenter } = require('../main/w3-login-center');

const minute = 60000;
const turn = () => new Promise(resolve => setImmediate(resolve));
const portal = 'https://portal.example/';

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfheal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  // 挂起期间只跳墙钟，定时器没有运行。正常推进时在两次计时之间排空异步回调。
  let slept = 0;
  const now = () => Date.now() + slept;
  const tick = async ms => { t.mock.timers.tick(ms); await turn(); };
  const procs = new Map(), kills = [];
  const h = { dir, tick, now, kills, sleep(ms) { slept += ms; }, denyKill: false, password: false, broken: false };
  const alive = pid => !!procs.get(pid)?.alive;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (!alive(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  t.mock.method(require('../core/browser-elevation'), 'compatOf', () => ({}));
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:9876/json/version');
    return { json: async () => ({}) };
  });
  function killTree(pid) {
    kills.push(pid);
    if (h.denyKill) return false;
    procs.get(pid).exit();
    return true;
  }
  const life = createChildLifecycle({
    dataDir: dir, env: {}, now, logger: {}, freeMem: () => 8 * 1024 ** 3, totalMem: () => 16 * 1024 ** 3,
    killTree: pid => h.killMs ? new Promise(resolve => setTimeout(() => resolve(killTree(pid)), h.killMs)) : killTree(pid),
    limits: { edge: overrides.edgeLimit || 1 },
    probeStarts: async ids => h.cimDown ? new Map() : h.probe ? h.probe(ids) : new Map(ids.filter(alive).map(id => [id, procs.get(id).start])),
    probeSync: pid => h.cimDown ? 0 : h.probeSync ? h.probeSync(pid) : procs.get(pid)?.start || 0,
  });

  function spawnFn() {
    const input = new EventEmitter(), output = new EventEmitter();
    const pid = 800001 + procs.size;
    const p = Object.assign(new EventEmitter(), {
      pid, start: now(), alive: true, exitCode: null, signalCode: null,
      stdio: [null, null, null, input, output],
      exit() {
        if (!this.alive) return;
        this.alive = false;
        this.exitCode = 0;
        this.emit('exit', 0);
        output.emit('end');
      },
      kill: () => killTree(pid),
    });
    procs.set(pid, p);
    h.proc = p;
    const emit = msg => output.emit('data', JSON.stringify(msg) + '\0');
    input.write = raw => {
      const { id, method, params } = JSON.parse(raw.slice(0, -1));
      let result = {};
      if (method === 'Browser.getVersion' && h.silent) return;
      if (method === 'Browser.getVersion' && h.broken) {
        if (h.handoff) spawnFn().ppid = pid;
        p.exit();
        return;
      }
      if (method === 'SystemInfo.getProcessInfo') result = { processInfo: [{ id: pid, type: 'browser' }] };
      if (method === 'Target.createBrowserContext') result = { browserContextId: 'temp' };
      if (method === 'Target.createTarget') {
        const targetInfo = { type: 'page', targetId: 'page', browserContextId: params.browserContextId || '' };
        emit({ method: 'Target.attachedToTarget', params: { sessionId: 'tab', targetInfo } });
        result = { targetId: targetInfo.targetId };
      }
      if (method === 'Runtime.evaluate') {
        if (h.forum && !h.queryStarted) {
          if (params.expression.includes('window.__hubQ=')) h.queryStarted = true;
          const value = params.expression.startsWith('document.body') ? 5000 : { finalUrl: portal, textLength: 5000 };
          result = { result: { value } };
        } else {
          result = { result: { value: params.awaitPromise ? true : JSON.stringify({ href: overrides.portalUrl?.() || portal, pwd: h.password }) } };
        }
      }
      emit({ id, result });
      if (method === 'Browser.close' && !h.denyKill) {
        if (h.closeMs) setTimeout(() => p.exit(), h.closeMs);
        else p.exit();
      }
    };
    return p;
  }

  const opts = {
    env: {}, edgePath: 'stub', lifecycle: life, logger: {}, spawnFn, isAlive: alive,
    killTree, findByDir: async () => {
      if (h.scanMs) await new Promise(resolve => setTimeout(resolve, h.scanMs));
      if (h.cimDown) return null;
      return [...procs.values()].filter(p => p.alive).map(p => ({ pid: p.pid, ppid: p.ppid || 0, processStart: p.start }));
    },
  };
  h.headless = extra => launchHeadlessEdge({
    ...opts, purpose: '帖子取数', userDataDir: path.join(dir, 'background'),
    findBrowserPid: async () => {
      if (h.relaunch) { h.proc.exit(); spawnFn(); }
      return h.proc.pid;
    }, closeViaCdp: async () => false,
    spawnFn: (...args) => {
      fs.writeFileSync(path.join(dir, 'background', 'DevToolsActivePort'), '9876\n');
      return spawnFn(...args);
    },
    ...extra,
  });
  h.spawn = spawnFn;
  h.life = life;
  h.used = () => life.status().used.edge || 0;
  h.count = () => procs.size;
  h.center = createW3LoginCenter({
    env: {}, dataDir: dir, logger: {}, lifecycle: life, now, lockOpts: { now },
    browserHolds: () => false, portalUrl: () => portal, probeXgate: async () => 'absent',
    launchBrowser: o => launchPipeEdge({ ...o, ...opts, holds: overrides.browserHolds || (() => false) }).catch(e => {
      h.startCode = e.code;
      e.edgeClosed?.then(result => { h.closeResult = result; });
      throw e;
    }), ...overrides,
  });
  return h;
}

for (const fault of ['返回空', '超时']) {
  test('fix3 帖子取数关闭时创建时间查询' + fault + '，名额归零并能登录', async t => {
    const h = fixture(t);
    let queries = 0;
    h.probe = async () => {
      queries++;
      if (fault === '超时') await new Promise(resolve => setTimeout(resolve, 15000));
      return new Map();
    };
    const edge = await h.headless();
    const closing = edge.close();
    await turn();
    await h.tick(500);
    assert.deepEqual([h.used(), h.proc.alive, queries], [0, false, 0]);
    await closing;
    h.center.login({ via: 'edge' });
    await turn();
    assert.deepEqual([h.center.status().state, h.used(), queries], ['ok', 0, 0]);
  });
}

test('fix3 同步退出直接收掉启动器，不查创建时间', async t => {
  const h = fixture(t);
  let queries = 0;
  h.probe = () => { queries++; return new Map(); };
  h.probeSync = () => { queries++; return 0; };
  await h.headless();
  h.life.shutdownSync();
  assert.deepEqual([h.kills, h.used(), queries], [[h.proc.pid], 0, 0]);
});

test('fix3 句柄已 exit，同一毫秒 PID 被复用也只还名额', async t => {
  const h = fixture(t);
  const child = h.spawn();
  const release = await h.life.acquire('edge');
  const id = h.life.register({ pid: child.pid, kind: 'edge', child });
  release.track(id);
  await turn();
  child.exit();
  child.alive = true; // 旧句柄有退出码，按 PID 查却仍存活，精度内创建时间相同
  h.life.reclaim(id);
  assert.deepEqual([h.kills, h.used(), h.life.status().active.length], [[], 0, 0]);
});

test('fix3 交接后查不到时间，先请浏览器关闭，10 秒还名额、保留登记、退避再核', async t => {
  const h = fixture(t);
  h.relaunch = true;
  let requests = 0, probes = 0;
  h.probe = () => { probes++; return new Map(); };
  const edge = await h.headless({ closeViaCdp: async () => { requests++; return false; } });
  await edge.close();
  await h.tick(9999);
  assert.equal(h.used(), 1);
  await h.tick(1);
  assert.deepEqual([h.used(), requests, h.kills], [0, 1, []]);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.life.file)).entries.map(e => e.pid), [edge.pid]);
  const lines = () => fs.readFileSync(path.join(h.dir, 'logs', 'child-lifecycle.log'), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(lines()[0]).pid, edge.pid);
  const before = probes;
  await h.tick(5000);
  assert.equal(probes, before);
  const next = await h.life.acquire('edge', { priority: true, maxLifeMs: 10 * minute });
  await h.tick(15000);
  assert.ok(probes > before);
  assert.equal(lines().length, 1);
  h.probe = null;
  for (let i = 0; i < 30 && h.proc.alive; i++) await h.tick(15000);
  assert.deepEqual([h.kills, h.used(), h.life.status().active.length], [[edge.pid], 1, 0]);
  next();
});

test('fix3 第二个未核实的接手者不再放行，已排队和新点登录都提示原因', async t => {
  const h = fixture(t, { edgeLimit: 2 });
  h.relaunch = true;
  h.probe = () => new Map();
  const a = await h.headless(), first = h.proc;
  const b = await h.headless();
  await a.close();
  await b.close();
  h.center.login({ via: 'edge' });
  await turn();
  await h.tick(10000);
  const message = () => require('../renderer/w3-manual-login').resultText(h.center.status());
  assert.match(message(), /两个.*Edge.*重试/);
  assert.deepEqual([h.used(), h.life.status().active.length, h.count(), h.kills], [1, 2, 4, []]);
  h.center.login({ via: 'edge' });
  await turn();
  assert.match(message(), /两个.*Edge.*重试/);
  assert.equal(h.count(), 4);
  first.exit();
  await h.tick(15000);
  assert.equal(h.used(), 0);
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().state, 'ok');
});

test('fix3 启动器交接后未退，只收启动器，查不到时间的接手者到点归还名额', async t => {
  const h = fixture(t);
  h.probe = () => new Map();
  const edge = await h.headless({ findBrowserPid: async () => h.spawn().pid });
  await edge.close();
  await h.tick(10000);
  assert.deepEqual([h.kills, h.used(), h.life.status().active.map(e => e.pid)], [[edge.proc.pid], 0, [edge.pid]]);
});

test('fix3 单名额下查询未返回也按期放行一次，第二次明确拦住登录', async t => {
  const h = fixture(t);
  h.relaunch = true;
  h.probe = () => new Promise(resolve => setTimeout(() => resolve(new Map()), 15000));
  for (let i = 0; i < 2; i++) {
    const edge = await h.headless();
    const closing = edge.close();
    await h.tick(10000);
    assert.equal(h.used(), i);
    await h.tick(5000);
    await closing;
  }
  h.center.login({ via: 'edge' });
  await turn();
  assert.match(require('../renderer/w3-manual-login').resultText(h.center.status()), /两个.*Edge.*重试/);
  assert.deepEqual([h.count(), h.kills, h.life.status().active.length], [4, [], 2]);
});

test('fix3 断管接手者仍占资料，名额到点归还但锁不放，点击登录明确提示', async t => {
  let occupied = false;
  const h = fixture(t, { browserHolds: () => occupied });
  h.handoff = h.broken = true;
  h.probe = () => { occupied = true; return new Map(); };
  await h.center.check();
  await h.tick(10000);
  h.center.login({ via: 'edge' });
  await turn();
  assert.match(require('../renderer/w3-manual-login').resultText(h.center.status()), /登录资料还被上一个 Edge 占着.*重试/);
  assert.deepEqual([h.used(), h.count(), h.kills, fs.existsSync(h.center.paths.lock)], [0, 2, [], true]);
  h.proc.exit();
  await h.tick(30000);
  assert.ok(fs.existsSync(h.center.paths.lock));
  occupied = false;
  await h.tick(60000);
  assert.equal(fs.existsSync(h.center.paths.lock), false);
});

for (const code of ['ABORT_ERR', 'W3_PIPE_UNSUPPORTED', 'W3_EDGE_START_TIMEOUT']) {
  test('fix4 CIM 全失效，管道应答前 ' + code + '，收尾有终态、保锁提示、恢复后能重新登录', async t => {
    const h = fixture(t);
    h.cimDown = true;
    h.handoff = h.broken = code === 'W3_PIPE_UNSUPPORTED';
    h.silent = !h.broken;
    h.center.login({ via: 'edge' });
    await turn();
    if (code === 'ABORT_ERR') {
      h.center.cancel();
      await turn();
      await h.tick(3000);
      await h.tick(200);
    } else if (code === 'W3_EDGE_START_TIMEOUT') {
      await h.tick(45000);
      await h.tick(200);
    }
    await h.tick(code === 'ABORT_ERR' ? 6800 : 10000);
    assert.deepEqual([h.used(), h.life.status().leases.length, h.life.status().active.length, h.closeResult?.closed],
      [0, 0, 0, false], '10 秒内归还名额、结束等待且明确告知资料未确认空闲');
    assert.equal(h.startCode, code);
    assert.deepEqual(h.kills, h.broken ? [] : [800001]);
    const locked = () => fs.existsSync(h.center.paths.lock);
    assert.ok(locked());
    const count = h.count();
    h.center.login({ via: 'edge' });
    await turn();
    const text = () => require('../renderer/w3-manual-login').resultText(h.center.status());
    assert.match(text(), /上一个 Edge 还在关闭/);
    assert.equal(h.count(), count);
    await h.tick(30000);
    assert.match(text(), /登录资料还被上一个 Edge 占着.*重试/);
    assert.equal(h.count(), count, '等不到就如实报，不另起 Edge');
    assert.ok(locked());
    assert.equal(fs.readFileSync(path.join(h.dir, 'logs', 'child-lifecycle.log'), 'utf8').trim().split('\n').length, 1);
    h.cimDown = h.broken = h.silent = false;
    if (h.handoff) {
      await h.tick(minute);
      assert.deepEqual([locked(), h.kills], [true, []]);
      h.proc.exit();
    }
    await h.tick(5 * minute);
    assert.equal(locked(), false);
    h.center.login({ via: 'edge' });
    await turn();
    assert.deepEqual([h.center.status().state, h.count(), h.used()], ['ok', count + 1, 0]);
  });
}

test('fix4 取消时启动器退出立即归还名额，目录查询耗时 15 秒也不拖住终态', async t => {
  const h = fixture(t);
  h.cimDown = h.silent = true;
  h.scanMs = 15000;
  h.center.login({ via: 'edge' });
  await turn();
  h.center.cancel();
  await turn();
  assert.deepEqual([h.proc.alive, h.used()], [false, 0]);
  await h.tick(10000);
  assert.deepEqual([h.closeResult?.closed, fs.existsSync(h.center.paths.lock)], [false, true]);
});

test('fix4 目录查不到与已登记接手者共用一个限额，解除占用后补还名额', async t => {
  const h = fixture(t);
  h.cimDown = h.broken = true;
  h.center.login({ via: 'edge' });
  await turn();
  await h.tick(10000);
  assert.equal(h.used(), 0);
  h.relaunch = true;
  const edge = await h.headless();
  await edge.close();
  await h.tick(10000);
  assert.equal(h.used(), 1);
  await assert.rejects(h.life.acquire('edge'), { code: 'CHILD_EDGE_UNVERIFIED' });
  h.proc.exit();
  h.cimDown = false;
  await h.tick(minute);
  assert.deepEqual([h.used(), fs.existsSync(h.center.paths.lock)], [0, false]);
});

test('fix4 已有一个超期接手者，第二次目录查询超时仍结束等待但不放行', async t => {
  const h = fixture(t);
  h.cimDown = h.relaunch = true;
  const edge = await h.headless(), first = h.proc;
  await edge.close();
  await h.tick(10000);
  h.broken = true;
  h.scanMs = 15000;
  h.center.login({ via: 'edge' });
  await turn();
  await h.tick(10000);
  assert.deepEqual([h.used(), h.closeResult?.closed, fs.existsSync(h.center.paths.lock)], [1, false, true]);
  await assert.rejects(h.life.acquire('edge'), { code: 'CHILD_EDGE_UNVERIFIED' });
  first.exit();
  h.life.watchTick();
  assert.equal(h.used(), 0);
  await h.tick(5000);
  h.scanMs = 0;
  h.cimDown = false;
  await h.tick(minute);
  assert.deepEqual([h.used(), h.kills, fs.existsSync(h.center.paths.lock)], [0, [], false]);
});

test('fix4 断管后在目录查询期间取消，队列取消期限不提前释放资料锁', async t => {
  const h = fixture(t);
  h.cimDown = h.broken = true;
  h.scanMs = 15000;
  h.center.login({ via: 'edge' });
  await turn();
  h.center.cancel();
  await turn();
  await h.tick(1000);
  assert.deepEqual([h.center.status().edgeClosing, fs.existsSync(h.center.paths.lock)], [true, true]);
  await h.tick(9000);
  assert.deepEqual([h.used(), h.closeResult?.closed], [0, false]);
  await h.tick(5000);
  assert.ok(fs.existsSync(h.center.paths.lock));
  h.scanMs = 0;
  h.cimDown = false;
  await h.tick(minute);
  assert.equal(fs.existsSync(h.center.paths.lock), false);
});

test('fix3 直接启动的管道句柄退出立即还名额，资料仍被占用时不解锁', async t => {
  let occupied = false;
  const h = fixture(t, { browserHolds: () => occupied });
  assert.equal((await h.center.check()).state, 'ok');
  occupied = true;
  h.proc.exit();
  assert.deepEqual([h.used(), fs.existsSync(h.center.paths.lock)], [0, true]);
  const closing = h.center.closeIdle();
  await turn();
  await h.tick(8000);
  assert.equal(await closing, false);
  assert.ok(fs.existsSync(h.center.paths.lock));
  h.center.login({ via: 'edge' });
  await turn();
  assert.match(require('../renderer/w3-manual-login').resultText(h.center.status()), /上一个 Edge 还在关闭/);
  assert.equal(h.count(), 1);
  occupied = false;
  await h.tick(5000);
  await turn();
  assert.deepEqual([h.center.status().state, h.count()], ['ok', 2], '资料一空出来就自动继续登录');
});

test('exit-slot 进程自行退出后不依赖调用者再关，迟到的关闭不能归还下一份名额', async t => {
  const h = fixture(t);
  const old = await h.headless();
  h.proc.exit();
  await h.tick(30000);
  assert.equal(h.life.status().active.length, 0);
  assert.equal(h.used(), 0);
  const release = await h.life.acquire('edge', { priority: true });
  old.closeSync();
  assert.equal(h.used(), 1);
  release();
  assert.equal(h.used(), 0);
});

test('watch-slot 超期强收后，登录确认不再排队超时', async t => {
  const h = fixture(t);
  await h.headless({ maxLifeMs: minute });
  for (let i = 0; i < 6; i++) await h.tick(15000);
  assert.equal(h.proc.alive, false);
  assert.equal(h.life.status().active.length, 0);
  const check = h.center.check();
  await turn();
  await h.tick(4000);
  const result = await check;
  assert.deepEqual([result.state, result.reason], ['ok', '']);
});

for (const abort of [false, true]) {
  test(abort ? 'prepare-cancel 准备中取消可退回名额' : 'prepare-limit 准备一直不返回也要有期限', async t => {
    const h = fixture(t);
    const ac = new AbortController();
    let resume;
    const job = h.headless({ prepare: () => new Promise(r => { resume = r; }), signal: ac.signal });
    const outcome = job.then(() => 'started', e => e.code || 'failed');
    await turn();
    assert.equal(typeof resume, 'function');
    assert.equal(h.life.status().active.length, 0);
    if (abort) ac.abort();
    await h.tick(abort ? 30000 : 15 * minute);
    await h.tick(1000);
    assert.equal(h.used(), 0);
    resume();
    await turn();
    assert.equal(h.count(), 0, '过期的准备操作不得再启动浏览器');
    const result = await outcome;
    if (abort) assert.equal(result, 'ABORT_ERR');
    else assert.notEqual(result, 'started');
  });
}

test('exit-before 关闭前已发 exit，已有退出码足以完成收尾', async t => {
  const h = fixture(t);
  const edge = await h.headless();
  h.proc.exit();
  const close = edge.close();
  await turn();
  await h.tick(500);
  await close;
  assert.equal(h.used(), 0);
});

test('prepare-error 准备抛错时不会泄漏名额', async t => {
  const h = fixture(t);
  const job = h.headless({ prepare() { throw new Error('prepare failed'); } });
  const rejected = assert.rejects(job, /prepare failed/);
  await turn();
  await h.tick(500);
  await rejected;
  assert.deepEqual([h.count(), h.used()], [0, 0]);
});

test('exit-missing 结束失败时不超卖，进程消失但未收到 exit 也能恢复', async t => {
  const h = fixture(t);
  const edge = await h.headless();
  h.denyKill = true;
  await edge.close();
  assert.equal(h.used(), 1);
  assert.equal(h.proc.alive, true);
  h.proc.alive = false; // 操作系统已查不到，启动句柄没有收到事件
  await h.tick(30000);
  assert.equal(h.life.status().active.length, 0);
  assert.equal(h.used(), 0);
});

test('wake-watch 挂起一小时后首次巡检不结束刚打开的登录窗口', async t => {
  const h = fixture(t);
  h.password = true;
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.life.status().active.length, 1);
  h.sleep(60 * minute);
  h.life.watchTick();
  await turn();
  assert.deepEqual(h.kills, []);
});

test('wake-login 只跳墙钟，不经过巡检，恢复后仍能在原窗口输入密码', async t => {
  const h = fixture(t);
  h.password = true;
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().state, 'logging-in');
  h.sleep(60 * minute);
  await h.tick(500);
  assert.deepEqual(h.kills, []);
  const s = h.center.status();
  assert.deepEqual([s.state, s.reason], ['logging-in', '']);
  h.password = false;
  await h.tick(500);
  assert.equal(h.center.status().state, 'ok');
});

async function holdRead(h, signal) {
  let finish;
  const job = h.center.withPage({ feature: '帖子取数', signal }, () => new Promise(resolve => {
    finish = () => resolve({ ok: false });
  }));
  await turn();
  assert.equal(typeof finish, 'function', '确保业务回调已进入');
  return { job, finish };
}

test('crash-active 业务回调未返回时浏览器崩溃，名额和资料锁都要收回', async t => {
  const h = fixture(t);
  await holdRead(h);
  h.proc.exit();
  h.life.closeIdle('排队');
  await h.tick(2 * minute);
  assert.equal(h.life.status().active.length, 0);
  assert.deepEqual({ used: h.used(), lock: fs.existsSync(h.center.paths.lock) }, { used: 0, lock: false });
});

test('crash-idle 业务正常返回，闲置浏览器崩溃后可以收回', async t => {
  const h = fixture(t);
  const read = await holdRead(h);
  read.finish();
  await read.job;
  h.proc.exit();
  h.life.closeIdle('排队');
  await turn();
  assert.deepEqual([h.used(), fs.existsSync(h.center.paths.lock)], [0, false]);
});

test('forum-crash 跟帖取数中浏览器退出，登录不应等完整的三分钟查询期限', async t => {
  const h = fixture(t);
  const route = require('../main/w3-login-route');
  t.mock.method(route, 'getCenter', () => h.center);
  t.mock.method(route, 'canFallback', () => false); // 禁止走独立浏览器
  const forum = require('../main/company-edge-browser').createEdgeBrowser({ env: {}, lifecycle: h.life });
  h.forum = true;
  // queryPage 的实际期限见 core/company-forum/service.js；通过真实的业务回调和页面轮询。
  const query = forum.query({ url: portal, base: portal, script: 'null', maxMs: 180000 }).catch(() => null);
  await turn();
  for (const ms of [2500, 1500, 1500]) await h.tick(ms);
  assert.equal(h.queryStarted, true);
  h.proc.exit();
  h.center.login({ via: 'edge' });
  let elapsed = 0;
  while (elapsed < 180000 && h.center.status().state === 'logging-in') {
    await h.tick(2000);
    elapsed += 2000;
  }
  assert.ok(elapsed <= 30000, 'waitMs=' + elapsed + ' state=' + h.center.status().state);
  assert.equal(h.center.status().state, 'ok');
  await query;
});

test('queue-login 只读回调挂住时用户登录应获放行或明确失败', async t => {
  const h = fixture(t);
  await holdRead(h);
  h.center.login({ via: 'edge' });
  await turn();
  await h.tick(15000);
  await h.tick(60000);
  const s = h.center.status();
  assert.ok(s.state === 'ok' || (s.state === 'error' && s.reason),
    '75s state=' + s.state + ' reason=' + s.reason + ' launches=' + h.count());
});

test('queue-cancel 被阻塞的登录点取消后必须退出进行中状态', async t => {
  const h = fixture(t);
  await holdRead(h);
  h.center.login({ via: 'edge' });
  h.center.cancel();
  await h.tick(5000);
  const s = h.center.status();
  assert.deepEqual([s.reason, !!h.center._loginPromise()], ['cancelled', false]);
});

test('read-cancel 只读回调已进入后取消，即使回调不配合也要完成收尾', async t => {
  const h = fixture(t);
  const ac = new AbortController();
  const read = await holdRead(h, ac.signal);
  ac.abort();
  await h.tick(30000);
  const result = await Promise.race([read.job.then(r => r.aborted), turn().then(() => 'pending')]);
  assert.equal(result, true);
});

test('退出回归：写操作占用时取消排队登录，提交完成后退出不再通知旧页面', async t => {
  const h = fixture(t);
  let finish, page;
  const events = [];
  const job = h.center.withPage({ feature: '预订', writes: true }, p => {
    page = p;
    p.signal.addEventListener('abort', () => events.push(p.signal.reason), { once: true });
    return new Promise(resolve => { finish = resolve; });
  });
  await turn();
  h.center.login({ via: 'edge' });
  await h.tick(15500);
  assert.equal(h.center.status().reason, 'waiting-write');
  h.center.cancel();
  assert.equal(h.center.status().reason, 'cancelled');
  assert.equal(page.closed, false);
  finish({ ok: true });
  assert.equal((await job).ok, true);
  await h.center.closeIdle();
  await h.center.stop();
  assert.deepEqual(events, []);
});

test('退出回归：仍在执行的页面继续收到停止信号', async t => {
  const h = fixture(t);
  let reason;
  const job = h.center.withPage({ feature: 'forum' }, p => new Promise(resolve => {
    p.signal.addEventListener('abort', () => { reason = p.signal.reason; resolve({ ok: false }); }, { once: true });
  }));
  await turn();
  await h.center.stop();
  await job;
  assert.equal(reason, 'stop');
});

test('write-control 登录等待期间不能中断已开始的提交', async t => {
  const h = fixture(t);
  let finish, page;
  const job = h.center.withPage({ feature: '预订', writes: true }, p => {
    page = p;
    return new Promise(resolve => { finish = resolve; });
  });
  await turn();
  h.center.login({ via: 'edge' });
  await h.tick(75000);
  assert.equal(page.closed, false);
  assert.equal(h.count(), 1);
  finish({ ok: true });
  assert.equal((await job).ok, true);
  await turn();
  assert.equal(h.center._loginPromise(), null, '提交结束后等待中的登录也应收尾');
});

test('pipe-retry 管道连续两次启动失败后已恢复，用户点登录应重新尝试', async t => {
  const h = fixture(t);
  h.broken = true;
  for (let i = 0; i < 2; i++) {
    const check = h.center.check();
    await turn();
    await h.tick(200);
    await check;
    await h.tick(minute);
  }
  h.broken = false;
  h.center.login({ via: 'edge' });
  await turn();
  const s = h.center.status();
  assert.deepEqual([s.enabled, s.state, s.reason], [true, 'ok', '']);
});

test('pending-close 关闭失败后进程无事件消失，不能一直续租资料锁并拒绝新登录', async t => {
  const h = fixture(t);
  assert.equal((await h.center.check()).state, 'ok');
  h.denyKill = true;
  const closing = h.center.closeIdle();
  await turn();
  await h.tick(8000);
  assert.equal(await closing, false);
  assert.equal(h.used(), 1, '仍活着时不交还名额');
  assert.equal(fs.existsSync(h.center.paths.lock), true);
  h.proc.alive = false;
  h.proc.stdio[4].emit('end');
  h.denyKill = false;
  for (let i = 0; i < 10; i++) { await h.tick(5000); await h.tick(8000); }
  assert.equal(h.life.status().active.length, 0);
  const s = await h.center.check();
  assert.deepEqual([s.state, s.reason, h.count()], ['ok', '', 2]);
});

test('wake-lock 排队时睡眠，资料已被另一方接管，旧持有人不得再启动', async t => {
  const h = fixture(t);
  const release = await h.life.acquire('edge', { purpose: '后台取数' });
  const check = h.center.check();
  await turn();
  assert.equal(h.life.status().queued.edge, 1);
  h.sleep(60 * minute);
  const other = await acquireProfileLock(h.center.paths.lock, {
    owner: 'room', now: h.now, waitMs: 0, browserHolds: () => false,
  });
  release();
  await turn();
  assert.equal(other.held(), true);
  assert.equal(h.count(), 0);
  other.release();
  await check;
});

test('pid-reuse 运行中超期回收也要核对启动时间，不结束复用同一号码的新进程', async t => {
  const h = fixture(t);
  h.relaunch = true;
  await h.headless({ maxLifeMs: minute });
  await h.tick(30000);
  h.proc.start = h.now(); // 同号已换成另一个进程
  await h.tick(45000);
  assert.deepEqual(h.kills, []);
});

test('busy-control 活着的后台任务也能连续四次触发检查超时，正常关闭后可再登录', async t => {
  const h = fixture(t);
  const edge = await h.headless();
  const results = [];
  for (let i = 0; i < 4; i++) {
    const check = h.center.check();
    await turn();
    await h.tick(4000);
    results.push((await check).reason);
  }
  assert.deepEqual(results, Array(4).fill('edge-busy'));
  const log = fs.readFileSync(path.join(h.dir, 'logs', 'w3-login.log'), 'utf8');
  assert.equal(log.match(/check failed CHILD_QUEUE_TIMEOUT/g)?.length, 4);
  assert.equal(h.proc.alive, true);
  edge.closeSync();
  assert.equal((await h.center.check()).state, 'ok');
  await h.center.stop();
});

// 未能开始监听时不能把单实例标记带进下一次登录。每个场景独立加载，防止失败污染其他测试。
for (const stalled of [false, true]) {
  test(stalled ? 'callback-wait 回调端口未就绪时取消也能放行下一次登录' :
    'callback-throw 回调端口启动同步异常后不应一直报已有登录', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const key = require.resolve('../core/w3-login/local-callback');
    const saved = require.cache[key];
    delete require.cache[key];
    t.after(() => { if (saved) require.cache[key] = saved; else delete require.cache[key]; });
    const callback = require(key);
    const server = new EventEmitter();
    let attempted = false;
    server.close = () => {};
    server.listen = () => {
      attempted = true;
      if (!stalled) throw new Error('listen failed');
    };
    t.mock.method(require('node:http'), 'createServer', () => server);
    const opts = { userInitiated: true, domain: 'example.com', lookup: async () => ['127.0.0.1'],
      openExternal: async () => assert.fail('未开始监听'), timeoutMs: 5000 };
    const ac = new AbortController();
    const first = callback.startLocalCallbackLogin({ ...opts, signal: ac.signal }).catch(e => e);
    await turn();
    assert.equal(attempted, true);
    if (stalled) ac.abort();
    t.mock.timers.tick(60000);
    await turn();
    // 第二次故意让解析失败，只检测能否越过单实例检查，不开端口。
    const retry = await callback.startLocalCallbackLogin({ ...opts, lookup: async () => [] });
    assert.equal(retry.reason, 'cb-dns');
    assert.equal(callback.isActive(), false);
    assert.notEqual(await Promise.race([first, turn().then(() => 'pending')]), 'pending');
  });
}

const events = h => fs.readFileSync(path.join(h.dir, 'logs', 'w3-recovery.log'), 'utf8').trim().split('\n').map(JSON.parse);

test('正常占用不被误收：没有登录抢占，持续取数到期限前一秒', async t => {
  const h = fixture(t);
  const reader = await h.headless({ maxLifeMs: 3 * minute });
  for (let i = 0; i < 11; i++) await h.tick(15000);
  await h.tick(14000);
  h.life.watchTick();
  assert.deepEqual([reader.closed, h.proc.alive, h.used(), h.kills], [false, true, 1, []]);
  h.proc.exit();
});

async function disablePipe(h) {
  h.broken = true;
  for (let i = 0; i < 2; i++) {
    if (i) await h.tick(minute);
    const pending = h.center.check({ reason: 'silent' });
    await turn();
    if (h.center.status().bgChecking) await h.tick(200);
    await pending;
  }
  assert.deepEqual([h.count(), h.center.status().pipeUnsupported], [2, true]);
}

test('重试间隔：两次断管后依次等 1、5、15 分钟，三次都失败就停，点击立即再试', async t => {
  const h = fixture(t);
  await disablePipe(h);
  assert.deepEqual(events(h).map(e => e.reason), ['其他原因断开', '其他原因断开']);
  let count = 2;
  for (const minutes of [1, 5, 15]) {
    const s = h.center.status();
    assert.equal(s.pipeRetryAt, h.now() + minutes * minute);
    for (const browserLoginAvailable of [false, true]) {
      const hint = require('../core/w3-login/state').reasonText('pipe-unsupported', { ...s, browserLoginAvailable });
      assert.match(hint, /1、5、15 分钟自动再试/);
      assert.ok(hint.includes(new Date(s.pipeRetryAt).toTimeString().slice(0, 8)));
    }
    await h.tick(minutes * minute - 1);
    assert.equal(h.count(), count);
    await h.tick(1);
    assert.equal(h.count(), ++count);
  }
  assert.equal(h.center.status().pipeRetryAt, 0);
  await h.tick(60 * minute);
  assert.equal(h.count(), 5);
  h.broken = false;
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.count(), h.center.status().state], [6, 'ok']);
});

test('待确认路径：管道已恢复，后台到点确认成功，后续不再空试', async t => {
  const h = fixture(t);
  await disablePipe(h);
  h.broken = false;
  await h.tick(minute);
  assert.deepEqual([h.count(), h.center.status().enabled, h.center.status().state], [3, true, 'ok']);
  await h.tick(30 * minute);
  assert.equal(h.count(), 3);
  await h.center.stop();
});

const manual = callback => ({
  portalUrl: () => 'https://w3.example.com/', openExternal: async () => {}, detectDefaultBrowser: async () => 'chrome',
  browserLogin: callback,
});
const accepted = { ok: true, cookies: [{ name: 'hwsso_login', value: 'stub', domain: '.example.com', path: '/', session: true, httpOnly: true }] };

// 先等正常关闭 8 秒，再走登记层的进程回收。浏览器退出后仍由登录中心核实资料锁。
async function slowLoginClose(t, via, closeMs) {
  let calls = 0;
  const h = fixture(t, manual(async () => { calls++; return accepted; }));
  h.calls = () => calls;
  h.closeMs = minute;
  h.killMs = closeMs - 8000;
  h.center.login({ via });
  await turn();
  await h.tick(8000);
  await h.tick(4000);
  return h;
}

for (const via of ['edge', 'browser']) {
  test('收尾回归：' + via + ' 已登录，15 秒关窗后报成功', async t => {
    const h = await slowLoginClose(t, via, 15000);
    const waiting = h.center.status();
    await h.tick(3000);
    const s = h.center.status();
    assert.deepEqual([s.state, s.reason, s.parked, s.edgeClosing], ['ok', '', false, false]);
    assert.deepEqual([waiting.state, waiting.edgeClosing, h.calls(), h.kills.length], ['logging-in', true, via === 'browser' ? 1 : 0, 1]);
    assert.match(require('../core/w3-login/state').reasonText(waiting.reason), /正在收尾/);
    assert.equal(fs.existsSync(h.center.paths.lock), false);
  });
}

test('收尾回归：默认浏览器到 30 秒仍未关完，重新确认复用回传', async t => {
  const h = await slowLoginClose(t, 'browser', 35000);
  await h.tick(17999);
  const before = h.center.status();
  await h.tick(1);
  const s = h.center.status();
  assert.deepEqual([s.reason, s.parked, s.edgeClosing], ['close-incomplete', true, true]);
  assert.equal(before.state, 'logging-in');
  assert.equal(h.center._loginPromise(), null);
  await h.tick(5000);
  assert.equal(h.center.status().state, 'error');
  h.closeMs = h.killMs = 0;
  await h.center.check();
  await turn();
  assert.deepEqual([h.calls(), h.center.status().state, h.center.status().parked], [1, 'ok', false]);
});

for (const late of [170, 177]) {
  test('收尾回归：新手登录第 ' + late + ' 秒登上，关窗跨过 3 分钟总期限仍报成功', async t => {
    const h = fixture(t, manual(async () => {
      await new Promise(resolve => setTimeout(resolve, late * 1000));
      return accepted;
    }));
    h.closeMs = minute;
    h.killMs = 7000;
    h.center.login({ via: 'browser', source: 'onboarding' });
    await turn();
    assert.equal(h.center.status().chain.deadlineAt, h.now() + 3 * minute);
    await h.tick(late * 1000);
    await h.tick(8000);
    await h.tick(4000);
    await h.tick(3000);
    assert.deepEqual([h.center.status().state, h.center.status().reason], ['ok', '']);
  });
}

for (const action of ['cancel', 'logout', 'stop']) {
  test('收尾回归：等关窗时 ' + action + ' 立即结束等待，迟到的关闭不能报成功', async t => {
    const h = await slowLoginClose(t, action === 'cancel' ? 'edge' : 'browser', 15000);
    assert.equal(h.center.status().state, 'logging-in');
    let done = false;
    Promise.resolve(h.center[action]()).then(() => { done = true; });
    await turn();
    assert.equal(done, true);
    assert.equal(h.center._loginPromise(), null);
    if (action === 'cancel') assert.equal(h.center.status().reason, 'cancelled');
    if (action === 'logout') assert.equal(h.center.status().paused, true);
    await h.tick(3000);
    assert.notEqual(h.center.status().state, 'ok');
    assert.equal(h.center.status().parked, false);
  });
}

for (const via of ['edge', 'browser']) {
  test('收尾回归：上一个 Edge 还在慢慢关就点登录（' + via + '），等它关完再继续并登上', async t => {
    let calls = 0;
    const h = fixture(t, manual(async () => { calls++; return accepted; }));
    await h.center.check();
    h.closeMs = minute;
    h.killMs = 7000;
    void h.center.closeIdle();
    await turn();
    await h.tick(8000);
    await h.tick(4000); // 12 秒上限已放行队列，旧 Edge 还没退
    assert.equal(h.center.status().edgeClosing, true);
    h.center.login({ via });
    await turn();
    const waiting = h.center.status();
    assert.deepEqual([waiting.state, waiting.reason, calls], ['logging-in', 'waiting-profile', 0]);
    assert.match(require('../core/w3-login/state').reasonText(waiting.reason), /上一个 Edge 还在关闭/);
    h.closeMs = h.killMs = 0;
    await h.tick(3000);
    await turn();
    assert.deepEqual([h.center.status().state, h.center.status().reason, calls], ['ok', '', via === 'browser' ? 1 : 0]);
  });
}

test('收尾回归：等上一个 Edge 时可以取消；从开始关窗算起满 30 秒就如实报，不会每次重新等', async t => {
  const h = fixture(t);
  await h.center.check();
  h.closeMs = minute;
  h.killMs = 5 * minute;
  void h.center.closeIdle();
  await turn();
  await h.tick(8000);
  await h.tick(4000);
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().reason, 'waiting-profile');
  h.center.cancel();
  await turn();
  assert.equal(h.center.status().reason, 'cancelled');
  h.center.login({ via: 'edge' });
  await turn();
  await h.tick(17999);
  assert.equal(h.center.status().state, 'logging-in');
  await h.tick(1);
  await turn();
  assert.equal(h.center.status().reason, 'close-incomplete');
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.center.status().state, h.center.status().reason], ['error', 'close-incomplete']);
  // 之后 Edge 真正退出，再点一次就能登上
  h.closeMs = h.killMs = 0;
  await h.tick(5 * minute);
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.center.status().state, h.center.status().edgeClosing], ['ok', false]);
});

test('收尾回归：等上一个 Edge 的时间不占新手登录的 3 分钟', async t => {
  const h = fixture(t, manual(({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }), { once: true });
  })));
  await h.center.check();
  h.closeMs = minute;
  h.killMs = 7000;
  void h.center.closeIdle();
  await turn();
  await h.tick(8000);
  await h.tick(4000);
  h.center.login({ via: 'browser', source: 'onboarding' });
  await turn();
  assert.equal(h.center.status().reason, 'waiting-profile');
  await h.tick(3000);
  await turn();
  const s = h.center.status();
  assert.deepEqual([s.reason, s.chain.deadlineAt - h.now()], ['browser-waiting', 3 * minute]);
  await h.center.stop();
});

test('收尾回归：取数在等上一个 Edge 时退出 w3，立即停止等待，之后不再开 Edge 取数', async t => {
  const h = fixture(t);
  await h.center.check();
  h.closeMs = minute;
  h.killMs = 7000;
  void h.center.closeIdle();
  await turn();
  await h.tick(8000);
  await h.tick(4000);
  let out, reads = 0;
  h.center.withPage({ feature: 'portal' }, () => { reads++; return { ok: true }; }).then(v => { out = v; });
  await turn();
  const before = h.count();
  void h.center.logout();
  await turn();
  await turn();
  assert.equal(out?.ok, false);
  await h.tick(3000);
  await h.tick(5000);
  assert.deepEqual([reads, h.count() - before, h.center.status().paused], [0, 0, true]);
});

for (const closeMs of [15000, 5 * minute]) {
  test('收尾回归：新手免密已登上，关窗 ' + closeMs / 1000 + ' 秒，不再要求去浏览器重登', async t => {
    let calls = 0;
    const h = fixture(t, { ...manual(async () => { calls++; return accepted; }), probeXgate: async () => 'running' });
    h.closeMs = minute;
    h.killMs = closeMs - 8000;
    h.center.login({ source: 'onboarding' });
    await turn();
    assert.equal(h.center.status().chain.step, 'xgate');
    await h.tick(8000);
    await h.tick(4000);
    assert.equal(h.center.status().reason, 'waiting-close');
    await h.tick(3000);
    await h.tick(15000);
    await turn();
    const s = h.center.status();
    assert.deepEqual([s.state, s.reason, calls], closeMs === 15000 ? ['ok', '', 0] : ['error', 'close-incomplete', 0]);
    await h.center.stop();
  });
}

test('收尾回归：后台关窗仍只等 12 秒', async t => {
  const h = fixture(t);
  await h.center.check();
  h.closeMs = minute;
  h.killMs = 7000;
  let result;
  h.center.closeIdle().then(value => { result = value; });
  await turn();
  await h.tick(8000);
  await h.tick(4000);
  assert.equal(result, false);
  await h.tick(3000);
  assert.equal(h.center.status().edgeClosing, false);
});

test('收尾回归：拿到资料锁就从等会议室恢复打开小窗的提示', async t => {
  const h = fixture(t);
  const lock = await acquireProfileLock(h.center.paths.lock, { owner: 'room' });
  h.silent = true;
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().reason, 'waiting-room');
  lock.release();
  await h.tick(500);
  assert.deepEqual([h.count(), h.center.status().reason], [1, 'opening-edge']);
  h.center.cancel();
  await turn();
});

test('收尾回归：同步退出优先清理非 Edge 登记', t => {
  const h = fixture(t);
  const edge = h.spawn(), task = h.spawn();
  h.life.register({ kind: 'edge', child: edge, pid: edge.pid });
  h.life.register({ kind: 'background', child: task, pid: task.pid });
  h.life.shutdownSync();
  assert.deepEqual(h.kills, [task.pid, edge.pid]);
});

test('收尾回归：考勤旧路续取同时响应取消和退出 w3', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const capture = src.match(/edgeCapture: [^\n]*? : (opts => \{[^]*?feature: 'attendance'[^]*?\n      \}),/)[1];
  for (const abort of ['logout', 'cancel']) {
    const logout = new AbortController(), cancel = new AbortController();
    const run = require('node:vm').runInNewContext(capture, {
      AbortSignal, w3LoginCenter: { signOutSignal: () => logout.signal },
      require: () => ({ routeW3: ({ legacy }) => legacy(), captureWithEdge: opts => opts.signal }),
    });
    const signal = await run({ signal: cancel.signal });
    (abort === 'logout' ? logout : cancel).abort();
    assert.equal(signal.aborted, true);
  }
});

test('默认浏览器已登好但导入断管：保留回传，重新确认不再要求登录', async t => {
  let calls = 0;
  const h = fixture(t, manual(async () => { calls++; return accepted; }));
  h.broken = true;
  await h.center.manualLogin();
  await turn();
  await h.tick(200);
  assert.deepEqual([calls, h.center.status().parked, h.center.status().state], [1, true, 'error']);
  h.broken = false;
  await h.center.check();
  await turn();
  assert.deepEqual([calls, h.center.status().parked, h.center.status().state], [1, false, 'ok']);
});

test('管道交接：核验接手者后收回名额和锁，不自动重试，点击只试一次', async t => {
  const h = fixture(t, manual(() => assert.fail('不走回传')));
  h.handoff = h.broken = true;
  await h.center.check();
  assert.deepEqual([h.kills, h.used(), fs.existsSync(h.center.paths.lock)], [[800002], 0, false]);
  assert.equal(h.center.status().pipeHandoff, true);
  assert.equal(h.center.status().pipeRetryAt, 0);
  assert.doesNotMatch(require('../core/w3-login/state').reasonText('pipe-unsupported', h.center.status()), /自动再试/);
  assert.deepEqual(events(h).map(x => x.reason), ['启动进程交接']);
  await h.tick(30 * minute);
  assert.equal(h.count(), 2);
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.count(), h.center.status().parked, h.center.status().enabled], [4, false, false]);
  h.broken = false;
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.count(), h.center.status().state, h.center.status().pipeHandoff], [5, 'ok', false]);
});

test('管道交接：手动打开 Edge 一次，帖子、门户、考勤旧路读到同一份模拟登录', async t => {
  let opened = 0;
  const h = fixture(t, {
    ...manual(() => assert.fail('不能回传后再提示重新确认')),
    detectDefaultBrowser: async () => 'edge',
    openEdgePortal: async () => {
      opened++;
      const dir = path.join(h.dir, 'Microsoft', 'Edge', 'User Data', 'Profile 1', 'Network');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'Cookies'), 'fake-edge-login');
    },
  });
  h.center.start();
  h.handoff = h.broken = true;
  const s = await h.center.check();
  assert.equal(s.defaultBrowser, 'edge');
  const msg = require('../renderer/w3-manual-login').resultText(s);
  assert.match(msg, /用不了 w3 单点登录.*帖子、门户和考勤.*请在 Edge 里登录一次 w3/);
  assert.doesNotMatch(msg, /重新确认|待确认/);
  assert.equal(opened, 0);
  await h.center.manualLogin();
  assert.deepEqual([opened, h.count(), h.center.status().state, h.center.status().parked], [1, 2, 'error', false]);
  const route = require('../main/w3-login-route'), eh = require('../main/edge-headless');
  route.setCenter(h.center);
  t.after(() => route.setCenter(null));
  // 仅拦截启动，执行三个旧入口自己的 prepare；不访问真实资料、进程或站点。
  const env = { LOCALAPPDATA: h.dir }, seen = [];
  t.mock.method(eh, 'findEdge', () => 'stub');
  t.mock.method(eh, 'launchHeadlessEdge', async ({ prepare, purpose }) => {
    const tmp = fs.mkdtempSync(path.join(h.dir, 'copy-'));
    await prepare(tmp);
    seen.push([purpose, fs.readFileSync(path.join(tmp, 'Default', 'Network', 'Cookies'), 'utf8')]);
    throw new Error('mock-prepared');
  });
  for (const mod of ['company-edge-browser', 'company-attendance-edge', 'company-edge-capture']) {
    const id = require.resolve('../main/' + mod), saved = require.cache[id];
    delete require.cache[id];
    t.after(() => { if (saved) require.cache[id] = saved; else delete require.cache[id]; });
  }
  const forum = require('../main/company-edge-browser').createEdgeBrowser({ env, lifecycle: h.life });
  await assert.rejects(forum.capture({ url: portal }), /mock-prepared/);
  await forum.close();
  for (const feature of ['portal', 'attendance']) {
    await route.routeW3({ center: h.center, feature, readOnly: true, shared: () => assert.fail('不应再用中心'),
      legacy: () => feature === 'portal'
        ? require('../main/company-edge-capture').runInEdge({ env, url: portal, tag: 'hub-w3', logger: {} })
        : require('../main/company-attendance-edge').captureWithEdge({ env, url: portal, logger: {} }) });
  }
  assert.deepEqual(seen, ['帖子取数', '门户待办取数', '考勤取数'].map(name => [name, 'fake-edge-login']));
  assert.equal(h.count(), 2);
  assert.match(require('../core/w3-login/recovery').feedbackSummary({ dataDir: h.dir }), /启动进程交接/);
});

test('管道交接：默认浏览器回传时才发现交接，不暂存、不引导重新确认', async t => {
  const h = fixture(t, { ...manual(async () => accepted), openEdgePortal: async () => { throw new Error('blocked'); } });
  h.handoff = h.broken = true;
  await h.center.manualLogin();
  await h.center._loginPromise();
  const s = h.center.status();
  assert.deepEqual([h.count(), s.pipeHandoff, s.parked, s.state], [2, true, false, 'error']);
  assert.doesNotMatch(require('../renderer/w3-manual-login').resultText(s), /重新确认|待确认/);
  const failed = await h.center.manualLogin();
  assert.match(require('../renderer/w3-manual-login').resultText(failed), /没能打开 Edge/);
  assert.equal(h.count(), 2);
});

test('管道交接：接手者拒绝退出时保留名额和锁，提示占用，退出后归还', async t => {
  const h = fixture(t);
  h.handoff = h.broken = h.denyKill = true;
  await h.center.check();
  assert.deepEqual([h.kills, h.used(), fs.existsSync(h.center.paths.lock)], [[800002], 1, true]);
  assert.match(require('../renderer/w3-manual-login').resultText(h.center.status()), /占用/);
  await h.tick(15000);
  assert.equal(h.kills.length, 1);
  h.proc.exit();
  await h.tick(minute);
  assert.deepEqual([h.used(), fs.existsSync(h.center.paths.lock)], [0, false]);
});

test('慢关窗：后台让出后等待两秒再登录成功，不误记操作超时', async t => {
  const h = fixture(t);
  h.closeMs = 2000;
  await holdRead(h);
  h.center.login({ via: 'edge' });
  await h.tick(15000);
  await h.tick(1100);
  assert.equal(h.center.status().state, 'logging-in');
  await h.tick(1000);
  await h.tick(2000);
  assert.equal(h.center.status().state, 'ok');
  assert.deepEqual(events(h).map(e => e.reason), ['让出名额']);
});

test('慢关窗：手动登录接管原来的 Edge 窗口，旧窗口完全关闭才启动新窗口', async t => {
  const h = fixture(t);
  h.closeMs = 2000;
  h.password = true;
  h.center.login({ via: 'edge' });
  await turn();
  const next = h.center.manualLogin();
  await h.tick(500);
  await h.tick(600);
  assert.equal(h.count(), 1);
  h.password = false;
  await h.tick(1500);
  await next;
  await h.tick(2000);
  assert.deepEqual([h.count(), h.center.status().state, h.used()], [2, 'ok', 0]);
});

test('慢关窗：取消 Edge 窗口后立刻再点登录成功', async t => {
  const h = fixture(t);
  h.closeMs = 2000;
  h.password = true;
  h.center.login({ via: 'edge' });
  await turn();
  h.center.cancel();
  h.center.login({ via: 'edge' });
  await h.tick(500);
  h.password = false;
  await h.tick(600);
  assert.equal(h.count(), 1);
  await h.tick(1500);
  await h.tick(2000);
  assert.deepEqual([h.count(), h.center.status().state, h.used()], [2, 'ok', 0]);
});

test('不可让出的后台查询显示六分钟上限，登录取消不打断查询', async t => {
  const h = fixture(t);
  let finish;
  const task = h.center.withPage({ feature: 'openx-token' }, () => new Promise(resolve => { finish = resolve; }));
  await turn();
  h.center.login({ via: 'edge' });
  await h.tick(16000);
  assert.match(require('../renderer/w3-manual-login').stageOf(h.center.status()), /后台查询.*6 分钟/);
  h.center.cancel();
  finish({ ok: true });
  assert.equal((await task).ok, true);
  await h.center.stop();
});

test('取消未响应的浏览器回传后新登录可继续，迟到结果不得覆盖新状态', async t => {
  let late;
  const h = fixture(t, manual(() => new Promise(resolve => { late = resolve; })));
  await h.center.manualLogin();
  await turn();
  h.center.cancel();
  await h.tick(1100);
  assert.equal(h.center.status().reason, 'cancelled');
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().state, 'ok');
  late(accepted);
  await turn();
  assert.deepEqual([h.center.status().state, h.count(), h.center.status().parked], ['ok', 1, false]);
});

test('隔离全流程：后台占满不还，用户点登录满 15 秒让出，原中心恢复，旧关闭无效', async t => {
  const h = fixture(t);
  const stuck = await h.headless({ owner: 'forum' });
  const first = h.life.status().leases[0];
  assert.equal(first.pid, h.proc.pid);
  assert.ok(!first.processStart, '直接启动的句柄不额外查询系统创建时间');
  assert.equal(first.owner, 'forum');
  assert.ok(first.since < first.until);
  h.password = true;
  h.center.login({ via: 'edge' });
  await turn();
  assert.equal(h.center.status().reason, 'waiting-read');
  await h.tick(14999);
  assert.deepEqual([h.count(), h.used(), h.kills.length], [1, 1, 0]);
  await h.tick(1);
  assert.deepEqual(h.kills, [first.pid]);
  assert.equal(stuck.yielded, true);
  assert.equal(h.count(), 2);
  const second = h.life.status().leases[0];
  assert.notEqual(second.id, first.id);
  stuck.closeSync();
  assert.equal(h.life.status().leases[0].id, second.id);
  h.password = false;
  await h.tick(500);
  assert.deepEqual([h.center.status().state, h.used(), fs.existsSync(h.center.paths.lock)], ['ok', 0, false]);
  assert.deepEqual(events(h).map(x => [x.reason, x.owner, x.ms]), [['让出名额', '帖子', 15000]]);
});

test('让出后的只读任务自动续取一次，迟到的第一次回调不改新状态和锁', async t => {
  const h = fixture(t);
  let calls = 0, late, old;
  const read = h.center.withPage({ feature: 'portal' }, page => {
    calls++;
    if (calls === 1) {
      old = page;
      return new Promise(resolve => { late = resolve; });
    }
    return { ok: true, value: 42 };
  });
  await turn();
  h.center.login({ via: 'edge' });
  await h.tick(15000);
  assert.deepEqual(await read, { ok: true, value: 42 });
  const lock = fs.readFileSync(h.center.paths.lock, 'utf8');
  assert.equal(old.closed, true);
  late({ needsLogin: true });
  await turn();
  assert.deepEqual([calls, h.center.status().state, h.used()], [2, 'ok', 1]);
  assert.equal(fs.readFileSync(h.center.paths.lock, 'utf8'), lock);
  await h.center.stop();
});

test('只读任务超过单次期限后放行，超时回调不能再操作新浏览器', async t => {
  const h = fixture(t);
  let finish;
  const read = h.center.withPage({ feature: 'w3-reader' }, () => new Promise(r => { finish = r; }));
  await turn();
  h.password = true;
  h.center.login({ via: 'edge' });
  for (let i = 0; i < 24; i++) await h.tick(15000);
  assert.equal((await read).ok, false);
  assert.equal(events(h).filter(x => x.reason === '操作超时').length, 1);
  assert.equal(h.count(), 2);
  const lock = fs.readFileSync(h.center.paths.lock, 'utf8');
  finish({ needsLogin: true });
  await turn();
  assert.equal(fs.readFileSync(h.center.paths.lock, 'utf8'), lock);
  assert.equal(h.center.status().state, 'logging-in');
  h.password = false;
  await h.tick(500);
  assert.equal(h.center.status().state, 'ok');
});

test('串行检查超时后登录能继续，旧检查迟到时新窗口和资料锁仍在', async t => {
  let late, probes = 0;
  const h = fixture(t, { probeXgate: () => ++probes === 1 ? new Promise(r => { late = r; }) : 'absent' });
  const stuck = h.center.check();
  await turn();
  assert.equal(typeof late, 'function');
  h.password = true;
  await h.tick(2 * minute);
  assert.equal((await stuck).reason, 'check-timeout');
  assert.ok(events(h).some(e => e.operation === '检查' && e.reason === '操作超时'));
  h.center.login({ via: 'edge' });
  await turn();
  const lock = fs.readFileSync(h.center.paths.lock, 'utf8');
  const current = h.proc;
  late('running');
  await turn();
  assert.deepEqual([h.center.status().state, current.alive, h.used()], ['logging-in', true, 1]);
  assert.equal(fs.readFileSync(h.center.paths.lock, 'utf8'), lock);
  h.password = false;
  await h.tick(500);
  assert.equal(h.center.status().state, 'ok');
});

test('写操作单独等满十分钟，未确认的提交不重试，用户可取消排队', async t => {
  const h = fixture(t);
  let calls = 0;
  const write = h.center.withPage({ feature: '预订', writes: true }, () => { calls++; return new Promise(() => {}); });
  await turn();
  h.center.login({ via: 'edge' });
  assert.equal(h.center.status().reason, 'waiting-write');
  await h.tick(15000);
  h.center.cancel();
  await turn();
  assert.equal(h.center.status().reason, 'cancelled');
  for (let i = 1; i < 39; i++) await h.tick(15000);
  assert.deepEqual([h.proc.alive, calls, h.kills], [true, 1, []]);
  await h.tick(15000);
  assert.equal((await write).uncertain, true);
  assert.equal(calls, 1);
  assert.equal(events(h).some(e => e.reason === '重建通道'), false);
});

test('连续卡住时每次点击至多重建一次，保留资料，下次点击仍可恢复', async t => {
  const h = fixture(t);
  h.broken = true;
  await h.center.check();
  const marker = path.join(h.center.paths.profile, 'marker');
  fs.writeFileSync(marker, 'preserved');
  await h.tick(minute);
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.count(), h.center.status().reason], [3, 'pipe-unsupported']);
  assert.equal(events(h).filter(e => e.reason === '重建通道').length, 1);
  h.broken = false;
  h.center.login({ via: 'edge' });
  await turn();
  assert.deepEqual([h.count(), h.center.status().state], [4, 'ok']);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'preserved');
});

for (const source of ['考勤', '门禁', '门户待办']) {
  test('旧路让出：' + source + '首次只等四秒，续取等登录归还名额', async t => {
    const h = fixture(t), eh = require('../main/edge-headless');
    const waits = [], prepared = [];
    const launch = opts => {
      waits.push(opts.waitMs);
      return h.headless({ ...opts, prepare: () => {
        prepared.push(h.now());
        if (prepared.length === 1) return new Promise(() => {});
        throw new Error('已进入第二次准备，停止模拟');
      } });
    };
    const opts = { url: portal, env: {}, logger: {}, launch, find: () => 'stub' };
    let capture = require('../main/company-attendance-edge').captureWithEdge;
    if (source === '门禁') opts.hicampus = { ranges: [{}] };
    if (source === '门户待办') {
      const id = require.resolve('../main/company-edge-capture'), saved = require.cache[id];
      t.mock.method(eh, 'findEdge', opts.find);
      t.mock.method(eh, 'launchHeadlessEdge', launch);
      delete require.cache[id];
      t.after(() => { if (saved) require.cache[id] = saved; else delete require.cache[id]; });
      capture = require(id).runInEdge;
      opts.tag = 'hub-w3';
    }
    const job = require('../main/w3-login-route').routeW3({
      center: { enabled: () => true }, feature: source === '门户待办' ? 'portal' : 'attendance',
      readOnly: true, shared: () => ({ ok: false, busy: true }), legacy: extra => capture({ ...opts, ...extra }),
    });
    await turn();
    assert.deepEqual(waits, [4000]);
    const login = h.life.acquire('edge', { priority: true });
    await h.tick(15000);
    const release = await login;
    await h.tick(300);
    await h.tick(5000);
    assert.equal(prepared.length, 1);
    assert.equal(h.life.status().queued.edge, 1, '登录五秒后，续取仍应在队列里');
    release();
    await turn();
    assert.equal(prepared.length, 2);
    await h.tick(300);
    await job;
    assert.equal(h.used(), 0);
  });
}

test('启动即退出：异步探针尚未返回，退出时同步核实并归还名额', async t => {
  const pid = 800001, start = Date.now(), kills = [];
  t.mock.method(process, 'kill', (id, signal) => {
    assert.deepEqual([id, signal], [pid, 0]);
    if (kills.length) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  const life = createChildLifecycle({ watchMs: 0, logger: {}, freeMem: () => 8 * 1024 ** 3, totalMem: () => 16 * 1024 ** 3,
    now: () => start + 500, probeStarts: () => new Promise(() => {}), probeSync: () => start,
    killTreeSync: id => { kills.push(id); return true; } });
  const release = await life.acquire('edge');
  release.track(life.register({ kind: 'edge', pid, startedAt: start }));
  life.shutdownSync();
  assert.deepEqual(kills, [pid]);
  assert.equal(life.status().used.edge, 0);
  assert.equal(life.status().active.length, 0);
});

test('启动即退出：查不到、登记后才创建、相隔太久或复核时换进程，均不结束', t => {
  const start = Date.now(), kills = [];
  t.mock.method(process, 'kill', () => true);
  for (const times of [[0], [start + 501], [start - 6000], [start, start + 1]]) {
    const life = createChildLifecycle({ watchMs: 0, logger: {}, now: () => start + 500,
      probeStarts: () => new Promise(() => {}), probeSync: () => times.length > 1 ? times.shift() : times[0],
      killTreeSync: id => { kills.push(id); return true; } });
    const id = life.register({ kind: 'edge', pid: 800001, startedAt: start });
    assert.equal(life.reclaim(id), false);
    assert.equal(life.status().active.length, 1);
  }
  assert.deepEqual(kills, []);
});

test('接手者回收探针无法确认创建时间时先保留进程与名额', async t => {
  const h = fixture(t);
  h.relaunch = true;
  await h.headless({ maxLifeMs: 10000 });
  h.proc.start = 0;
  await h.tick(15000);
  assert.deepEqual([h.kills, h.used()], [[], 1]);
  h.proc.exit();
  h.life.watchTick();
  assert.equal(h.used(), 0);
});

test('一键反馈只带最近三次合法恢复，不接纳磁盘上伪造的账号、路径和网址', t => {
  const h = fixture(t);
  const { record } = require('../core/w3-login/recovery');
  const unsafe = 'demoUser Cookie=secret https://portal.example/?code=test C:\\private';
  for (const n of [11, 22, 33, 44]) record(h.dir, '操作超时', unsafe, n, '读取');
  const log = path.join(h.dir, 'logs', 'w3-recovery.log');
  assert.equal(fs.readFileSync(log, 'utf8').includes('demoUser'), false);
  fs.appendFileSync(log, JSON.stringify({ at: Date.now(), reason: '操作超时', owner: unsafe, ms: 55 }) + '\n');
  const { text } = require('../core/hub-feedback-slim').slimFeedback({ dataDir: h.dir });
  assert.match(text, /自动恢复.*44ms.*33ms.*22ms/);
  assert.doesNotMatch(text, /11ms|55ms|demoUser|Cookie|secret|portal\.example|private/);
});
