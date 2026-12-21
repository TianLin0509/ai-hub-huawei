'use strict';
// #2968 回归测试：最小化到托盘 / 普通最小化 / 窗口打开态双击桌面图标的多开切换提示修复（方案 C）
// 覆盖：
//   1. startedAt 与 process.uptime() 统一口径（2 秒内连点不漏判 + 同毫秒按 PID 破平局）
//   2. main.js 接线不变量：promptIfAnotherHubRunning 位于 createWindow() 之前、
//      弹独立无父窗 dialog.showMessageBox(options)（绝不传隐藏 mainWindow）、
//      选「切过去」settleStartupProceed(false) + app.exit(0) 快退（不走 app.quit() 数秒优雅关闭）、
//      经 registerHubControlEarly 先于 createWindow 写入带 HUB_PROCESS_STARTED_AT 的控制文件、
//      /api/instance-focus 支持启动中 pendingInstanceFocus 且托盘/最小化态双重还原前置。
//   3. focusPrimaryWindow() 行为测试（托盘隐藏态 / 普通最小化态 / 最小化+托盘叠加态 / 窗口打开态）。
//   4. Codex R1 P1-1 回归：并发双启 & 后启动先登记均通过 startup-claim.lock 串行协调，绝不双双放行；死锁/坏锁自愈。
//   5. Codex R1 P1-2 回归：顶层后台服务受 afterStartupProceed 门控，选「切过去」快退前绝不覆盖或破坏旧实例共享 MCP/工具连接。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const prompt = require('../core/hub-instance-prompt');
const hubControl = require('../core/hub-control');
const { W3Reader } = require('../core/w3-reader/service');
const { OneboxMcpService } = require('../core/onebox-mcp/service');

function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2968-'));
  fs.mkdirSync(path.join(dir, 'control'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sliceFunction(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${signature}`);
}

function startFakeFocusServer({ pid, token, startedAt, onFocus }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url !== prompt.ROUTE || req.method !== 'POST') {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}');
        if (parsed.token !== token) {
          res.writeHead(403);
          res.end('{}');
          return;
        }
        if (parsed.action === 'focus') {
          onFocus?.();
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, pid, startedAt }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, pid, shuttingDown: false, startedAt }));
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function httpPost(url, { headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...headers,
      },
      timeout: 3000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

test('#2968.1 统一进程启动时间口径：2 秒内连点与同毫秒启动不漏判、不互弹', t => {
  assert.equal(typeof prompt.getProcessStartedAt, 'function', '应导出统一口径的 getProcessStartedAt');
  // 模拟进程 1 在 T0 启动、2.2s 后才写控制文件；进程 2 在 T0+1.2s 启动（2 秒内连点）
  const T0 = 1_800_000_000_000;
  const p1StartedAt = prompt.getProcessStartedAt(T0 + 2200, 2.2);
  const p2StartedAt = prompt.getProcessStartedAt(T0 + 1500, 0.3); // T0 + 1200
  assert.equal(p1StartedAt, T0);
  assert.equal(p2StartedAt, T0 + 1200);

  const dir = tmpDataDir(t);
  fs.writeFileSync(path.join(dir, 'control', '1001.json'), JSON.stringify({
    pid: 1001, hookPort: 14501, token: 'tok1', startedAt: p1StartedAt,
  }));
  const list2 = prompt.listOtherInstances({ dataDir: dir, selfPid: 1002, selfStartedAt: p2StartedAt, isAlive: () => true });
  assert.equal(list2.length, 1, '2 秒内连点必须识别到先开的 Hub');
  assert.equal(list2[0].pid, 1001);

  // 同毫秒启动：按 PID 破平局（1001 保留、1002 提示），既不互弹也不双漏
  fs.writeFileSync(path.join(dir, 'control', '1002.json'), JSON.stringify({
    pid: 1002, hookPort: 14502, token: 'tok2', startedAt: p1StartedAt,
  }));
  const seenBy1001 = prompt.listOtherInstances({ dataDir: dir, selfPid: 1001, selfStartedAt: p1StartedAt, isAlive: () => true });
  const seenBy1002 = prompt.listOtherInstances({ dataDir: dir, selfPid: 1002, selfStartedAt: p1StartedAt, isAlive: () => true });
  assert.deepEqual(seenBy1001.map(x => x.pid), [], '较小 PID 不应被同毫秒较大 PID 触发弹窗');
  assert.deepEqual(seenBy1002.map(x => x.pid), [1001], '较大 PID 应探测到同毫秒较小 PID');
});

test('#2968.2 main.js 启动接线：建窗前独立无父窗探测、切过去 app.exit(0) 快退、先写控制文件且统一 startedAt', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const readyStart = mainSrc.indexOf("app.whenReady().then(async () => {\n  traceStartup('app.whenReady')");
  assert.notEqual(readyStart, -1, '应找到主 app.whenReady 启动块');
  const readyBlock = mainSrc.slice(readyStart, mainSrc.indexOf('let shutdownDrainState =', readyStart));

  const regDefIdx = readyBlock.indexOf('const registerHubControlEarly =');
  const listenDefIdx = readyBlock.indexOf('const ensureHookServerEarly =');
  const promptIdx = readyBlock.indexOf('promptIfAnotherHubRunning(');
  const proceedIdx = readyBlock.indexOf('settleStartupProceed(true);');
  const postRegIdx = readyBlock.indexOf('await registerHubControlEarly();');
  const createWinIdx = readyBlock.indexOf('createWindow();');

  assert.ok(listenDefIdx > 0 && regDefIdx > listenDefIdx, '启动块内必须分离 ensureHookServerEarly 与 registerHubControlEarly');
  assert.ok(promptIdx > 0, '启动块内必须调用 promptIfAnotherHubRunning');
  assert.ok(proceedIdx > promptIdx, 'settleStartupProceed(true) 必须位于 promptIfAnotherHubRunning 之后');
  assert.ok(postRegIdx > proceedIdx && postRegIdx < createWinIdx, '确认继续后必须在 createWindow() 前完成控制文件登记');
  assert.ok(promptIdx < createWinIdx, '多开探测与切换提示必须位于 createWindow() 之前，绝不先弹第二个窗口');

  const regHelper = readyBlock.slice(listenDefIdx, promptIdx);
  assert.ok(regHelper.includes('listenWithFallback()'), 'ensureHookServerEarly 内必须监听 hook 服务');
  assert.ok(regHelper.includes('writeControlFileWithRetry('), 'registerHubControlEarly 内必须使用 writeControlFileWithRetry 应对瞬时 EBUSY');
  assert.ok(regHelper.includes('hubControl.writeControlFile('), 'registerHubControlEarly 内必须写控制文件');
  assert.ok(regHelper.includes('return false;'), '写控制文件失败时 registerHubControlEarly 必须返回 false 而非吞错');

  const promptSegment = readyBlock.slice(promptIdx, proceedIdx);
  assert.ok(promptSegment.includes('selfStartedAt: HUB_PROCESS_STARTED_AT'), '多开探测必须使用统一的 HUB_PROCESS_STARTED_AT');
  assert.ok(promptSegment.includes('registerSelf: registerHubControlEarly'), '多开探测必须传入 registerSelf 在启动锁内完成先开登记');
  assert.ok(promptSegment.includes('dialog.showMessageBox(options)'), '必须使用独立无父窗 dialog.showMessageBox(options)');
  assert.ok(!promptSegment.includes('dialog.showMessageBox(mainWindow'), '不得将隐藏的 mainWindow 作为切换弹窗父窗');
  assert.ok(promptSegment.includes('settleStartupProceed(false)'), '选「切过去」前必须关闭后台服务放行开关');
  assert.ok(promptSegment.includes('app.exit(0)'), '选「切过去」后必须直接 app.exit(0) 快退，不走数秒优雅关闭');
  assert.ok(!promptSegment.includes('app.quit()'), '建窗前切换退出不应走 app.quit() 慢收尾');

  // 控制文件与 /api/instance-focus 均统一用 HUB_PROCESS_STARTED_AT
  assert.ok(mainSrc.includes('startedAt: HUB_PROCESS_STARTED_AT'), '控制文件必须写进程启动时刻 HUB_PROCESS_STARTED_AT');
  assert.ok(!readyBlock.includes('startedAt: Date.now()'), '控制文件不得再用滞后的 Date.now() 写 startedAt');
  assert.ok(mainSrc.includes('const startedAt = HUB_PROCESS_STARTED_AT;'), '/api/instance-focus 应返回统一 HUB_PROCESS_STARTED_AT');
});

test('#2968.3 focusPrimaryWindow 覆盖托盘隐藏、普通最小化、最小化后藏托盘与已打开四种窗口状态', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const fnCode = sliceFunction(mainSrc, 'function focusPrimaryWindow()');

  function makeWin({ visible, minimized }) {
    const calls = [];
    const win = {
      _visible: visible,
      _minimized: minimized,
      isDestroyed: () => false,
      isVisible: () => win._visible,
      isMinimized: () => win._minimized,
      show: () => { calls.push('show'); win._visible = true; },
      restore: () => {
        calls.push('restore');
        // 模拟 Windows 上隐藏态直接 restore 不解除最小化，需 show 之后再 restore 才彻底还原
        if (win._visible) win._minimized = false;
      },
      focus: () => { calls.push('focus'); },
    };
    return { win, calls };
  }

  for (const [name, init] of [
    ['托盘隐藏态', { visible: false, minimized: false }],
    ['普通最小化态', { visible: true, minimized: true }],
    ['最小化后藏托盘态', { visible: false, minimized: true }],
    ['窗口打开态', { visible: true, minimized: false }],
  ]) {
    const { win, calls } = makeWin(init);
    let iconCalls = 0;
    const ctx = vm.createContext({
      mainWindow: win,
      keepIsolatedE2EWindowHidden: () => false,
      reassertHubWindowIcon: () => { iconCalls++; },
    });
    vm.runInContext(fnCode, ctx);
    const ok = ctx.focusPrimaryWindow();
    assert.equal(ok, true, name);
    assert.equal(win.isVisible(), true, `${name} 聚焦后必须可见`);
    assert.equal(win.isMinimized(), false, `${name} 聚焦后必须解除最小化`);
    assert.ok(calls.includes('focus'), `${name} 必须调用 focus()`);
    assert.equal(iconCalls, 1, `${name} 必须重贴窗口图标`);
  }
});

test('#2968.4 P1-1 启动锁协调：并发同时探测与后启动先登记均不双漏，死锁与损坏锁自动回收', async t => {
  assert.equal(typeof prompt.acquireStartupClaim, 'function', '应导出 acquireStartupClaim');
  const servers = [];
  t.after(async () => {
    for (const s of servers) {
      await new Promise(resolve => s.close(() => resolve()));
    }
  });

  // 场景 A：两个实例（T0 与 T0+100ms）几乎同时进入探测，且各自登记需耗时 80ms
  {
    const dir = tmpDataDir(t);
    const T0 = 1_800_000_010_000;
    const focusHits = { 2001: 0, 2002: 0 };
    const makeRunner = (pid, startedAt, token) => prompt.promptIfAnotherHubRunning({
      dataDir: dir,
      selfPid: pid,
      selfStartedAt: startedAt,
      isAlive: p => p === 2001 || p === 2002,
      registerSelf: async () => {
        await new Promise(r => setTimeout(r, 80));
        const { server, port } = await startFakeFocusServer({ pid, token, startedAt, onFocus: () => { focusHits[pid]++; } });
        servers.push(server);
        hubControl.writeControlFile({ pid, hookPort: port, cdpPort: null, token, dataDir: dir, startedAt });
      },
      showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
      quit: () => {},
      logger: { log() {}, warn() {} },
    });

    const [r1, r2] = await Promise.all([
      makeRunner(2001, T0, 'tok-2001'),
      makeRunner(2002, T0 + 100, 'tok-2002'),
    ]);
    const actions = [r1.action, r2.action].sort();
    assert.deepEqual(actions, ['none', 'switched'], '并发双启必须恰好 1 个保留、1 个切过去退出，绝不双双 none');
    assert.equal(focusHits[2001] + focusHits[2002], 1, '保留实例必须收到 1 次 focus 唤醒请求');
    assert.equal(fs.existsSync(path.join(dir, 'control', prompt.STARTUP_CLAIM_LOCK)), false, '启动判定锁必须在弹框前释放');
  }

  // 场景 B：后启动先登记（pid=3002 startedAt=T0+300 先拿锁并写控制文件，pid=3001 startedAt=T0 后进）
  {
    const dir = tmpDataDir(t);
    const T0 = 1_800_000_020_000;
    let focused3002 = 0;
    const rLater = await prompt.promptIfAnotherHubRunning({
      dataDir: dir,
      selfPid: 3002,
      selfStartedAt: T0 + 300,
      isAlive: p => p === 3001 || p === 3002,
      registerSelf: async () => {
        const { server, port } = await startFakeFocusServer({ pid: 3002, token: 'tok-3002', startedAt: T0 + 300, onFocus: () => { focused3002++; } });
        servers.push(server);
        hubControl.writeControlFile({ pid: 3002, hookPort: port, cdpPort: null, token: 'tok-3002', dataDir: dir, startedAt: T0 + 300 });
      },
      showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
      quit: () => {},
      logger: { log() {}, warn() {} },
    });
    assert.equal(rLater.action, 'none');
    assert.equal(rLater.registered, true);

    let prompted = false;
    const rEarlier = await prompt.promptIfAnotherHubRunning({
      dataDir: dir,
      selfPid: 3001,
      selfStartedAt: T0,
      isAlive: p => p === 3001 || p === 3002,
      registerSelf: async () => { throw new Error('不应再次登记为第二个先开实例'); },
      showMessageBox: async () => { prompted = true; return { response: 0, checkboxChecked: false }; },
      quit: () => {},
      logger: { log() {}, warn() {} },
    });
    assert.equal(prompted, true, '后启动先登记时，早启动的另一实例仍必须识别出已登记活实例并弹框');
    assert.equal(rEarlier.action, 'switched');
    assert.equal(focused3002, 1);
  }

  // 场景 C：死进程残留锁与损坏空锁均自动回收，不阻塞启动
  {
    const dir = tmpDataDir(t);
    const lockPath = path.join(dir, 'control', prompt.STARTUP_CLAIM_LOCK);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: 1, at: Date.now(), token: 'dead' }));
    const claim1 = await prompt.acquireStartupClaim({ dataDir: dir, selfPid: 4001, isAlive: () => false, timeoutMs: 500 });
    assert.equal(claim1.acquired, true, '死进程残留锁应立即回收');
    claim1.release();
    assert.equal(fs.existsSync(lockPath), false);

    // 损坏空锁文件（mtime 超过宽限）
    fs.writeFileSync(lockPath, '');
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(lockPath, past, past);
    const claim2 = await prompt.acquireStartupClaim({ dataDir: dir, selfPid: 4002, isAlive: () => true, timeoutMs: 500 });
    assert.equal(claim2.acquired, true, '超时损坏空锁应自动清理');
    claim2.release();
    assert.equal(fs.existsSync(lockPath), false);
  }
});

test('#2968.5 P1-2 切过去快退前不启动后台服务，不覆盖或删除旧实例共享 W3Reader / OneboxMcpService 连接', async t => {
  // 1) main.js 静态门控核查：冲突服务均受 afterStartupProceed 保护
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  for (const [label, pattern] of [
    ['w3Reader.start', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,220}w3Reader\.start\(\)/],
    ['oneboxMcp.start', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,220}oneboxMcp\.start\(\)/],
    ['companyAssistantService.startTools/start', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,700}companyAssistantService\.startTools\(\);[\s\S]{0,700}companyAssistantService\.start\(\)/],
    ['__teamService.start', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,500}global\.__teamService\?\.start\(\)/],
    ['__hubCli.start', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,500}global\.__hubCli\?\.start\(\)/],
    ['feedbackService.startRetry', /afterStartupProceed\(\(\)\s*=>\s*\{[\s\S]{0,220}feedbackService\.startRetry\(/],
  ]) {
    assert.match(mainSrc, pattern, `${label} 必须延后至 afterStartupProceed`);
  }

  // 2) 真实双实例回环服务验证：A 正在运行，B 走 main.js 的 afterStartupProceed 门控后选「切过去」退出
  const dataDir = tmpDataDir(t);
  const w3A = new W3Reader({ dataDir, domain: () => 'example.com', logger: { log() {}, warn() {} } });
  const obA = new OneboxMcpService({ dataDir, domain: () => 'example.com', logger: { log() {}, warn() {} } });
  t.after(() => { try { w3A.close(); } catch {} try { obA.close(); } catch {} });

  await w3A.start();
  await obA.start();
  const w3UrlA = JSON.parse(fs.readFileSync(w3A.endpointFile, 'utf8')).url;
  const obUrlA = JSON.parse(fs.readFileSync(obA.endpointFile, 'utf8')).url;
  assert.equal(w3UrlA, w3A.bridge.url);
  assert.equal(obUrlA, obA.bridge.url);

  // 模拟实例 B 按 main.js 门控构造 W3Reader / OneboxMcpService 并注册 afterStartupProceed，随后选「切过去」settleStartupProceed(false)
  let resolveProceed = null;
  const proceedPromise = new Promise(resolve => { resolveProceed = resolve; });
  const afterStartupProceed = fn => proceedPromise.then(ok => (ok ? fn() : undefined));

  const w3B = new W3Reader({ dataDir, domain: () => 'example.com', logger: { log() {}, warn() {} } });
  const obB = new OneboxMcpService({ dataDir, domain: () => 'example.com', logger: { log() {}, warn() {} } });
  const quitHandlers = [];
  const pW3 = afterStartupProceed(() => {
    quitHandlers.push(() => { if (w3B?.bridge) w3B.close(); });
    return w3B.start();
  });
  const pOb = afterStartupProceed(() => {
    quitHandlers.push(() => { if (obB?.bridge) obB.close(); });
    return obB.start();
  });

  // 选「切过去」：关闭放行并模拟即使触发退出钩子也不会清掉 A 的 endpoint.json
  resolveProceed(false);
  await Promise.all([pW3, pOb]);
  for (const h of quitHandlers) h();

  assert.equal(w3B.bridge, null, '切过去退出时新实例绝不得启动 w3Reader.bridge');
  assert.equal(obB.bridge, null, '切过去退出时新实例绝不得启动 oneboxMcp.bridge');
  assert.equal(fs.existsSync(w3A.endpointFile), true, '旧实例 w3-reader endpoint.json 必须保持存在');
  assert.equal(fs.existsSync(obA.endpointFile), true, '旧实例 onebox-mcp endpoint.json 必须保持存在');
  assert.equal(JSON.parse(fs.readFileSync(w3A.endpointFile, 'utf8')).url, w3UrlA, 'w3-reader endpoint.json 不得被覆盖');
  assert.equal(JSON.parse(fs.readFileSync(obA.endpointFile, 'utf8')).url, obUrlA, 'onebox-mcp endpoint.json 不得被覆盖');

  // 旧实例 A 的真实本机端口仍可响应（鉴权失败返回 403 证明服务存活监听于原端口）
  const rW3 = await httpPost(`${w3UrlA}/tool`, { body: '{}' });
  const rOb = await httpPost(`${obUrlA}/tool`, { body: '{}' });
  assert.equal(rW3.status, 403, '旧实例 W3Reader 本机接口须保持存活');
  assert.equal(rOb.status, 403, '旧实例 OneboxMcpService 本机接口须保持存活');
});

test('#2968.6 Codex R2 P1 回归：真实 main.js 登记逻辑遇单次 EBUSY 在持锁内重试不双漏，持续失败不谎报且复用端口可重试', async t => {
  assert.equal(typeof prompt.writeControlFileWithRetry, 'function', '应导出 writeControlFileWithRetry');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
  const readyStart = mainSrc.indexOf("app.whenReady().then(async () => {\n  traceStartup('app.whenReady')");
  assert.notEqual(readyStart, -1);
  const snippetStart = mainSrc.indexOf('let hookListenPromise = null;', readyStart);
  const snippetEnd = mainSrc.indexOf('  // 多开提示（体验 7，#2968）', snippetStart);
  assert.ok(snippetStart > 0 && snippetEnd > snippetStart, '应提取 main.js 真实早登记代码块');
  const regSnippet = mainSrc.slice(snippetStart, snippetEnd);

  const servers = [];
  t.after(async () => {
    for (const s of servers) {
      await new Promise(resolve => s.close(() => resolve()));
    }
  });

  function makeMainEarlyReg({ pid, startedAt, token, dataDir, injectEbusyCount = 0, onFocus }) {
    let listenCalls = 0;
    let writeCalls = 0;
    const customControl = {
      cleanStale: () => [],
      writeControlFile(opts) {
        writeCalls++;
        if (writeCalls <= injectEbusyCount) {
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return hubControl.writeControlFile(opts);
      },
    };
    const ctx = vm.createContext({
      console: { log() {}, warn() {}, error() {} },
      process: { pid, env: {} },
      require: (id) => {
        if (id === './scripts/hub-identity') return { writeEndpoint() {} };
        throw new Error('unexpected require: ' + id);
      },
      traceStartup() {},
      hookPort: null,
      listenWithFallback: async () => {
        listenCalls++;
        const { server, port } = await startFakeFocusServer({ pid, token, startedAt, onFocus });
        servers.push(server);
        return port;
      },
      sessionManager: {},
      getHubDataDir: () => dataDir,
      hubControl: customControl,
      hubInstancePrompt: prompt,
      _cdpMode: { enabled: false, argvPort: null },
      HOOK_TOKEN: token,
      HUB_PROCESS_STARTED_AT: startedAt,
    });
    vm.runInContext(regSnippet + '\nthis.__out = { ensureHookServerEarly, registerHubControlEarly, getWritten: () => earlyControlWritten, getHookPort: () => hookPort };', ctx);
    return {
      ...ctx.__out,
      stats: () => ({ listenCalls, writeCalls }),
    };
  }

  // 场景 1：并发双启，实例 1 首次写控制文件遇单次 EBUSY（模拟杀软/索引器短暂占用）
  {
    const dir = tmpDataDir(t);
    const T0 = 1_800_000_050_000;
    let focus1 = 0, focus2 = 0;
    const reg1 = makeMainEarlyReg({ pid: 5001, startedAt: T0, token: 'tok-5001', dataDir: dir, injectEbusyCount: 1, onFocus: () => { focus1++; } });
    const reg2 = makeMainEarlyReg({ pid: 5002, startedAt: T0 + 50, token: 'tok-5002', dataDir: dir, injectEbusyCount: 0, onFocus: () => { focus2++; } });

    const [r1, r2] = await Promise.all([
      prompt.promptIfAnotherHubRunning({
        dataDir: dir,
        selfPid: 5001,
        selfStartedAt: T0,
        isAlive: p => p === 5001 || p === 5002,
        registerSelf: reg1.registerHubControlEarly,
        showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
        quit: () => {},
        logger: { log() {}, warn() {} },
      }),
      prompt.promptIfAnotherHubRunning({
        dataDir: dir,
        selfPid: 5002,
        selfStartedAt: T0 + 50,
        isAlive: p => p === 5001 || p === 5002,
        registerSelf: reg2.registerHubControlEarly,
        showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
        quit: () => {},
        logger: { log() {}, warn() {} },
      }),
    ]);

    assert.deepEqual([r1.action, r2.action].sort(), ['none', 'switched'], '单次 EBUSY 后在持锁期重试成功，并发双启仍须恰好 1 保留 1 切换');
    assert.equal(focus1 + focus2, 1, '保留实例必须收到 1 次 focus 唤醒');
    assert.equal(reg1.stats().listenCalls <= 1 && reg2.stats().listenCalls <= 1, true, '绝不重复监听 hook 端口');
    if (r1.action === 'none') {
      assert.equal(r1.registered, true);
      assert.equal(reg1.getWritten(), true);
      assert.equal(reg1.stats().writeCalls, 2, '实例 1 遇单次 EBUSY 后应在持锁内第 2 次写入成功');
    }
  }

  // 场景 2：持续 EBUSY 超出单轮重试上限（4 次）→ 诚实返回 registered:false、不缓存失败态；恢复后再调 registerHubControlEarly 复用已监听端口成功写盘
  {
    const dir = tmpDataDir(t);
    const T0 = 1_800_000_060_000;
    const reg = makeMainEarlyReg({ pid: 6001, startedAt: T0, token: 'tok-6001', dataDir: dir, injectEbusyCount: 4 });
    const r = await prompt.promptIfAnotherHubRunning({
      dataDir: dir,
      selfPid: 6001,
      selfStartedAt: T0,
      isAlive: p => p === 6001,
      registerSelf: reg.registerHubControlEarly,
      showMessageBox: async () => { throw new Error('不应弹窗'); },
      quit: () => {},
      logger: { log() {}, warn() {} },
    });
    assert.equal(r.action, 'none');
    assert.equal(r.registered, false, '4 次写入全失败时不得谎报 registered:true');
    assert.equal(reg.getWritten(), false);
    assert.equal(reg.stats().listenCalls, 1);
    assert.equal(reg.stats().writeCalls, 4);

    // 模拟 main.js settleStartupProceed(true) 后的 await registerHubControlEarly()：此时文件锁已解除，必须复用同一端口补写成功
    const portBefore = reg.getHookPort();
    const okSecond = await reg.registerHubControlEarly();
    assert.equal(okSecond, true, '后续再次调用 registerHubControlEarly 必须重新尝试并写盘成功');
    assert.equal(reg.getWritten(), true);
    assert.equal(reg.getHookPort(), portBefore);
    assert.equal(reg.stats().listenCalls, 1, '重试写盘不得重复监听 hook 端口');
    assert.equal(fs.existsSync(hubControl.controlFilePath(dir, 6001)), true);
  }
});
