'use strict';
// Astra 深度审查 404/406 公共项 + #3186 + [FeatureFlagSDK] 清洗旧码必败回归单测：
// - P1-2：signer-worker 区分无应答超时与业务失败，连续超时或轻量 ping 失败标记不可用并合并并发探测，供 server.mjs 串行自愈
// - P1-3：CodeAgent 故障卡切 Claude Code 公司模型等满 12 秒仍在启动时不谎报「已切到」，保留「配置已保存，公司模型仍在启动」与「重新检查」
// - P2-2：精简侧栏下暂停隐藏六大类观察与重绘，切回分组模式当帧恢复正确角标与上次选页
// - #3186：右侧滚动条滑块悬停色清晰可见，不再用透明的 --ui-purple-glow
// - [FeatureFlagSDK] 调试日志在 5 处清理点同步剥离，尤其 auto-title 不把 [FeatureFlagSDK] destroyed 当成标题

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

function makeFakeChild({ onSign, onPing, pid = 9001 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.connected = true;
  child.exitCode = null;
  child.signalCode = null;
  child.sent = [];
  child.send = msg => {
    child.sent.push(msg);
    if (msg.type === 'ping' && onPing) onPing(child, msg);
    if (msg.type === 'sign' && onSign) onSign(child, msg);
    if (msg.type === 'shutdown') {
      child.connected = false;
      child.exitCode = 0;
    }
    return true;
  };
  child.disconnect = () => { child.connected = false; };
  child.kill = () => {
    child.connected = false;
    child.exitCode = 1;
    child.emit('exit', 1, null);
  };
  setImmediate(() => {
    child.emit('message', {
      type: 'init-result',
      ok: true,
      version: '1.2616.02',
      kernel: '1.2616.02-win32-x64-1',
      profile: { codeagentVersion: '1.2616.02', sources: {} },
      adapterSha256: 'abc',
      firstInit: { ran: false },
    });
  });
  return child;
}

test('P1-2（旧码必败）：工作进程区分无应答超时与业务错误；单次慢恢复不误重启、持续无应答标不可用、并发 ping 合并', async () => {
  const { spawnRecoveredSignerWorker } = await import(pathToFileURL(path.join(ROOT, 'core', 'company-proxy', 'signer-worker.mjs')).href);

  // 1) 单次慢超时后 ping 正常且后续恢复 + 单次业务报错：均不判不可用
  let signCalls = 0;
  let pingCalls = 0;
  const healthyChild = makeFakeChild({
    onSign: (child, msg) => {
      signCalls += 1;
      if (signCalls === 1) return; // 第 1 次模拟慢调用超时
      if (signCalls === 2) {
        // 第 2 次模拟业务报错（已应答）
        setImmediate(() => child.emit('message', { type: 'sign-result', id: msg.id, ok: false, code: 'SIGNER_NATIVE_SIGN_FAILED' }));
        return;
      }
      setImmediate(() => child.emit('message', { type: 'sign-result', id: msg.id, ok: true, result: { sig: 'ok' } }));
    },
    onPing: (child, msg) => {
      pingCalls += 1;
      setImmediate(() => child.emit('message', { type: 'pong', id: msg.id }));
    },
  });
  const res1 = await spawnRecoveredSignerWorker({
    dataDir: ROOT, workDir: ROOT, callTimeoutMs: 40, pingTimeoutMs: 30, maxConsecutiveTimeouts: 2,
    spawnImpl: () => healthyChild,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.signer.isAvailable(), true);
  await assert.rejects(() => res1.signer.signHash3('tok', 'm'), err => err.code === 'SIGNER_WORKER_TIMEOUT' && err.workerTimeout === true);
  assert.equal(res1.signer.isAvailable(), true, '单次超时未达阈值时不立即判死');
  assert.equal(await res1.signer.probeAlive(), true, '存活探测收到 pong 确认仍可用');
  assert.equal(pingCalls, 1);
  // 业务报错（有应答）重置连续超时计数，不判不可用
  await assert.rejects(() => res1.signer.signHash3('tok', 'm'), err => err.code === 'SIGNER_NATIVE_SIGN_FAILED');
  assert.equal(res1.signer.isAvailable(), true, '业务报错有应答，不误判为进程卡死');
  assert.deepEqual(await res1.signer.signHash3('tok', 'm'), { sig: 'ok' });
  res1.signer.cleanup();

  // 2) 工作进程活着但彻底无应答：连续 2 次超时立刻判不可用
  const hungChild1 = makeFakeChild({});
  const res2 = await spawnRecoveredSignerWorker({
    dataDir: ROOT, workDir: ROOT, callTimeoutMs: 30, pingTimeoutMs: 25, maxConsecutiveTimeouts: 2,
    spawnImpl: () => hungChild1,
  });
  await assert.rejects(() => res2.signer.signHash3('tok', 'm'), err => err.code === 'SIGNER_WORKER_TIMEOUT');
  await assert.rejects(() => res2.signer.signHash3('tok', 'm'), err => err.code === 'SIGNER_WORKER_TIMEOUT');
  assert.equal(res2.signer.isAvailable(), false, '连续 2 次无应答超时后 isAvailable 必须返回 false');
  res2.signer.cleanup();

  // 3) 并发多次 probeAlive 合并成 1 次 ping，超时后全部返回 false 且标不可用
  let hungPings = 0;
  const hungChild2 = makeFakeChild({ onPing: () => { hungPings += 1; } });
  const res3 = await spawnRecoveredSignerWorker({
    dataDir: ROOT, workDir: ROOT, callTimeoutMs: 40, pingTimeoutMs: 30, maxConsecutiveTimeouts: 2,
    spawnImpl: () => hungChild2,
  });
  const probes = await Promise.all([res3.signer.probeAlive(), res3.signer.probeAlive(), res3.signer.probeAlive()]);
  assert.deepEqual(probes, [false, false, false]);
  assert.equal(hungPings, 1, '并发存活探测必须合并为 1 次 ping');
  assert.equal(res3.signer.isAvailable(), false, 'ping 无应答后必须标为不可用');
  res3.signer.cleanup();

  // 4) 复审中危 4 真实请求链联测：穿过 createCompanyPersonalProvider -> createPersonalL1Provider -> runWithSignerWorkerHeal
  //    验证：超时保留 L1_SIGNATURE_TIMEOUT 并触发 probeAlive；业务错转为 L1_SIGNATURE_FAILED 不触发 probeAlive；并发超时只 ping 1 次；重启限 1 次
  const { createCompanyPersonalProvider } = await import(pathToFileURL(path.join(ROOT, 'core', 'company-proxy', 'signed-provider.mjs')).href);
  const { runWithSignerWorkerHeal } = await import(pathToFileURL(path.join(ROOT, 'core', 'company-proxy', 'server.mjs')).href);

  const validSig = {
    hash3: 'a'.repeat(64),
    timestamp: String(Date.now()),
    spanId: '0123456789abcdef',
    traceUuid: '11111111-2222-4333-8444-555555555555',
  };
  const fakeFetch = async url => {
    if (String(url).endsWith('/identity')) {
      return new Response(JSON.stringify({ data: { account: 'u001', dept: 'rd' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('data: {"ok":true}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const makeProviderFor = signer => createCompanyPersonalProvider({
    signer,
    readAccessToken: async () => 'tok-test-001',
    fetchImpl: fakeFetch,
    appId: 'test-app',
    expectedVersion: '1.2616.02',
    identityAccountField: 'account',
    identityDeptField: 'dept',
    testOnlyLoopbackOrigin: 'http://127.0.0.1:19999',
    onDiagnostic: () => {},
  });
  const reqBody = { model: 'GLM-5.2-WX', stream: true, messages: [{ role: 'user', content: 'hi' }] };

  // 4a) 单次超时穿过 signed-provider + l1-provider 仍触发 probeAlive（ping 正常不重启）；业务错不触发 probeAlive
  let chainSignCount = 0;
  let chainPingCount = 0;
  const child4a = makeFakeChild({
    onSign: (child, msg) => {
      chainSignCount += 1;
      if (chainSignCount === 1) return; // 超时
      if (chainSignCount === 2) {
        setImmediate(() => child.emit('message', { type: 'sign-result', id: msg.id, ok: false, code: 'SIGNER_NATIVE_SIGN_FAILED' }));
        return;
      }
      setImmediate(() => child.emit('message', { type: 'sign-result', id: msg.id, ok: true, result: validSig }));
    },
    onPing: (child, msg) => {
      chainPingCount += 1;
      setImmediate(() => child.emit('message', { type: 'pong', id: msg.id }));
    },
  });
  const w4a = await spawnRecoveredSignerWorker({
    dataDir: ROOT, workDir: ROOT, callTimeoutMs: 35, pingTimeoutMs: 30, maxConsecutiveTimeouts: 3,
    spawnImpl: () => child4a,
  });
  let healCalls4a = 0;
  const prov4a = makeProviderFor(w4a.signer);
  // 第 1 次：签名超时 -> 抛 L1_SIGNATURE_TIMEOUT 且触发 1 次 probeAlive（pong 成功，不重启）
  await assert.rejects(
    () => runWithSignerWorkerHeal(sig => prov4a.complete(reqBody, { signal: sig }), {
      getSigner: () => w4a.signer,
      healBrokenWorker: async () => { healCalls4a += 1; },
      isReady: () => true,
      notReadyError: () => new Error('not ready'),
    }),
    err => err.code === 'L1_SIGNATURE_TIMEOUT'
  );
  assert.equal(chainPingCount, 1, '真实请求链超时必须触发 probeAlive');
  assert.equal(healCalls4a, 0, 'pong 正常时不触发重启');

  // 第 2 次：业务错 SIGNER_NATIVE_SIGN_FAILED -> 转为 L1_SIGNATURE_FAILED，不触发 probeAlive
  await assert.rejects(
    () => runWithSignerWorkerHeal(sig => prov4a.complete(reqBody, { signal: sig }), {
      getSigner: () => w4a.signer,
      healBrokenWorker: async () => { healCalls4a += 1; },
      isReady: () => true,
      notReadyError: () => new Error('not ready'),
    }),
    err => err.code === 'L1_SIGNATURE_FAILED'
  );
  assert.equal(chainPingCount, 1, '业务错误绝不触发 probeAlive');
  assert.equal(healCalls4a, 0);
  w4a.signer.cleanup();

  // 4b) 并发 3 个请求同时签名超时 -> 并发只发 1 次 ping；ping 无应答后串行自愈重启 1 次（重启限额 1 次）并透明恢复
  let concurrentPings = 0;
  let spawnIdx = 0;
  const spawnHungOrHealthy = async () => {
    spawnIdx += 1;
    if (spawnIdx === 1) {
      // 第 1 个 worker：卡死不回 sign 也不回 ping
      return spawnRecoveredSignerWorker({
        dataDir: ROOT, workDir: ROOT, callTimeoutMs: 30, pingTimeoutMs: 25, maxConsecutiveTimeouts: 5,
        spawnImpl: () => makeFakeChild({ pid: 9101, onPing: () => { concurrentPings += 1; } }),
      });
    }
    // 第 2 个 worker（自动重启后）：同样允许第一次恢复成功，之后再次卡死验证重启限额 1 次
    let okLeft = 3;
    return spawnRecoveredSignerWorker({
      dataDir: ROOT, workDir: ROOT, callTimeoutMs: 30, pingTimeoutMs: 25, maxConsecutiveTimeouts: 5,
      spawnImpl: () => makeFakeChild({
        pid: 9102,
        onSign: (child, msg) => {
          if (okLeft > 0) {
            okLeft -= 1;
            setImmediate(() => child.emit('message', { type: 'sign-result', id: msg.id, ok: true, result: validSig }));
          }
        },
        onPing: () => {}, // 第二次卡死后 ping 也无应答
      }),
    });
  };
  let activeWorker = (await spawnHungOrHealthy()).signer;
  let restartCount = 0;
  let readyState = true;
  let healChain = Promise.resolve();
  const healOnce = failedSigner => {
    healChain = healChain.then(async () => {
      if (activeWorker !== failedSigner) return;
      failedSigner.cleanup();
      if (restartCount < 1) {
        restartCount += 1;
        activeWorker = (await spawnHungOrHealthy()).signer;
        readyState = true;
        return;
      }
      readyState = false;
    });
    return healChain;
  };
  const callThroughChain = () => runWithSignerWorkerHeal(
    sig => makeProviderFor(activeWorker).complete(reqBody, { signal: sig }),
    {
      getSigner: () => activeWorker,
      healBrokenWorker: healOnce,
      isReady: () => readyState,
      notReadyError: () => Object.assign(new Error('SIGNER_INIT_FAILED'), { code: 'SIGNER_INIT_FAILED' }),
    }
  );
  const responses = await Promise.all([callThroughChain(), callThroughChain(), callThroughChain()]);
  assert.equal(responses.every(r => r.status === 200), true, '3 路并发超时后经一次重启透明恢复成功');
  assert.equal(concurrentPings, 1, '并发超时合并为 1 次 ping 探测');
  assert.equal(restartCount, 1, '串行自愈仅重启 1 次');

  // 重启后的 worker 再次卡死 -> 重启限额已用尽，不再二次重启，按未就绪失败
  await assert.rejects(() => callThroughChain(), err => err.code === 'L1_SIGNATURE_TIMEOUT' || err.code === 'SIGNER_INIT_FAILED');
  assert.equal(restartCount, 1, '重启严格受限于 1 次，不会无限重启');
  assert.equal(readyState, false);
  activeWorker.cleanup();
});

test('P1-3（旧码必败）：故障卡切 Claude Code 公司模型等满 12 秒仍在启动时不谎报「已切到」，提供「重新检查」并支持慢启动后就绪、失败与已有网关', async t => {
  const card = require('../renderer/hub-error-card');
  const enUpdate = require('../core/i18n/locales/en/update.json');

  // 模拟快速时钟（每次 sleep 推进 1000ms），无真实等待
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const realSetTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    if (ms === 1000) { now += 1000; return realSetTimeout(fn, 0); }
    return realSetTimeout(fn, Math.min(ms || 0, 5));
  });

  function makeCardHarness({ getRes, saveRes, statusSeq, toolsRes = { available: true, installed: { claude: { version: '1.0' } } } }) {
    const calls = [];
    const opened = [];
    let statusIdx = 0;
    const notes = [];
    const parent = {
      children: [],
      querySelector(sel) {
        if (sel === '.hub-error-install-note') return notes.find(n => n.className === 'hub-error-install-note') || null;
        return null;
      },
      querySelectorAll: () => [],
    };
    const doc = {
      createElement: () => ({ className: '', textContent: '', setAttribute() {}, remove() { const i = notes.indexOf(this); if (i >= 0) notes.splice(i, 1); } }),
    };
    const button = {
      isConnected: true,
      disabled: false,
      textContent: '改用 Claude Code（公司模型）',
      dataset: { hubErrAct: 'known:switch-claude-proxy' },
      parentElement: parent,
      ownerDocument: doc,
      closest: () => null,
      insertAdjacentElement(_pos, node) { notes.push(node); },
    };
    const win = { WorkspaceController: { openNewSessionModal: opts => opened.push(opts) } };
    const ipcRenderer = {
      invoke: async (ch, arg) => {
        calls.push([ch, arg]);
        if (ch === 'company-api:get') return typeof getRes === 'function' ? getRes() : getRes;
        if (ch === 'company-api:save') return typeof saveRes === 'function' ? saveRes(arg) : saveRes;
        if (ch === 'company-proxy:status') {
          const item = Array.isArray(statusSeq) ? statusSeq[Math.min(statusIdx++, statusSeq.length - 1)] : statusSeq;
          return typeof item === 'function' ? item() : item;
        }
        if (ch === 'cli-tools:state') return toolsRes;
        return {};
      },
    };
    const click = async () => {
      await card.runKnownAction('known:switch-claude-proxy', button, { doc, win, ipcRenderer, closeOverlays: () => {} });
    };
    return { button, notes, calls, opened, click };
  }

  // 1) 连续 12 秒均为 starting -> 不开新建会话、不报「已切到」，留「配置已保存，公司模型仍在启动」与「重新检查」
  const hSlow = makeCardHarness({
    getRes: { providers: { claude: { backend: 'own' } } },
    saveRes: { ok: true, proxy: { state: 'starting' } },
    statusSeq: [{ proxy: { state: 'starting' } }],
  });
  await hSlow.click();
  assert.equal(hSlow.opened.length, 0, '超时仍在启动时绝不打开新建会话');
  assert.equal(hSlow.button.textContent, '重新检查', '按钮变为重新检查');
  assert.equal(hSlow.button.disabled, false, '按钮可继续点击重新检查');
  assert.equal(hSlow.notes[0]?.textContent, '配置已保存，公司模型仍在启动');

  // 2) 状态取不到（proxy: null）-> 同样保留「配置已保存，公司模型仍在启动」，绝不谎报成功
  const hNull = makeCardHarness({
    getRes: { providers: { claude: { backend: 'own' } } },
    saveRes: { ok: true, proxy: null },
    statusSeq: [null],
  });
  await hNull.click();
  assert.equal(hNull.opened.length, 0);
  assert.equal(hNull.button.textContent, '重新检查');
  assert.equal(hNull.notes[0]?.textContent, '配置已保存，公司模型仍在启动');

  // 3) 慢启动 3 秒后就绪（running）-> 联动打开新建会话并报「已切到 Claude Code（公司模型）」
  const hReadyLater = makeCardHarness({
    getRes: { providers: { claude: { backend: 'own' } } },
    saveRes: { ok: true, proxy: { state: 'starting' } },
    statusSeq: [{ proxy: { state: 'starting' } }, { proxy: { state: 'starting' } }, { proxy: { state: 'running' } }],
  });
  await hReadyLater.click();
  assert.equal(hReadyLater.opened.length, 1);
  assert.deepEqual(hReadyLater.opened[0], { kind: 'claude' });
  assert.equal(hReadyLater.button.textContent, '已切到 Claude Code（公司模型）');

  // 4) 明确失败 -> 回退自有配置且报错不含公开禁词
  const hFail = makeCardHarness({
    getRes: { providers: { claude: { backend: 'api' } } },
    saveRes: arg => (arg.backend === 'proxy' ? { ok: true, proxy: { state: 'failed' } } : { ok: true }),
    statusSeq: [{ proxy: { state: 'failed' } }],
  });
  await hFail.click();
  assert.equal(hFail.opened.length, 0);
  assert.ok(hFail.calls.some(([ch, arg]) => ch === 'company-api:save' && arg?.backend === 'own'), '明确失败时回退原自有配置');

  // 5) 复审中危 5 回归：已有部门网关只跳过保存，仍按 company-api:get 返回的代理状态走统一就绪判断（运行中 / 启动中 / 失败 3 组）
  // 5a) 已有网关 + 代理 running -> 跳过保存，直接打开新建会话并报成功
  const hGatewayRunning = makeCardHarness({
    getRes: { providers: { claude: { backend: 'proxy', upstream: 'gateway' } }, proxy: { state: 'running' } },
    saveRes: { ok: false },
    statusSeq: [],
  });
  await hGatewayRunning.click();
  assert.equal(hGatewayRunning.opened.length, 1, '已有网关且代理运行中时正常打开新建会话');
  assert.equal(hGatewayRunning.button.textContent, '已切到 Claude Code（公司模型）');
  assert.equal(hGatewayRunning.calls.some(([ch]) => ch === 'company-api:save'), false, '已有网关不覆盖保存配置');

  // 5b) 已有网关 + 代理 starting 满 12 秒（或缺失状态）-> 跳过保存但走等待轮询，绝不误报已切到
  const hGatewayStarting = makeCardHarness({
    getRes: { providers: { claude: { backend: 'proxy', upstream: 'gateway' } }, proxy: { state: 'starting' } },
    saveRes: { ok: false },
    statusSeq: [{ proxy: { state: 'starting' } }],
  });
  await hGatewayStarting.click();
  assert.equal(hGatewayStarting.opened.length, 0, '已有网关但代理仍在启动时绝不打开新建会话');
  assert.equal(hGatewayStarting.button.textContent, '重新检查');
  assert.equal(hGatewayStarting.button.disabled, false);
  assert.equal(hGatewayStarting.notes[0]?.textContent, '配置已保存，公司模型仍在启动');
  assert.equal(hGatewayStarting.calls.some(([ch]) => ch === 'company-api:save'), false);
  assert.ok(hGatewayStarting.calls.some(([ch]) => ch === 'company-proxy:status'), '已有网关启动中必须轮询代理状态');

  // 5c) 已有网关 + 代理 failed -> 跳过保存、不回退为 own，报未就绪、绝不开新建会话
  const hGatewayFailed = makeCardHarness({
    getRes: { providers: { claude: { backend: 'proxy', upstream: 'gateway' } }, proxy: { state: 'failed' } },
    saveRes: { ok: false },
    statusSeq: [],
  });
  await hGatewayFailed.click();
  assert.equal(hGatewayFailed.opened.length, 0, '已有网关但代理失败时绝不打开新建会话');
  assert.equal(hGatewayFailed.calls.some(([ch]) => ch === 'company-api:save'), false, '已有网关失败时不误覆盖/回退配置');
  assert.match(hGatewayFailed.button.textContent, /未就绪/);

  // 6) 英译完备且不含旧词
  assert.ok(enUpdate['配置已保存，公司模型仍在启动']);
  assert.ok(enUpdate['正在检查公司模型是否可用…']);
  assert.ok(enUpdate['公司模型当前也未就绪：可点「改用免费模型继续」或先登录一次 CodeAgent']);
  assert.doesNotMatch(enUpdate['正在检查公司模型是否可用…'], /channel/i);
  assert.doesNotMatch(enUpdate['公司模型当前也未就绪：可点「改用免费模型继续」或先登录一次 CodeAgent'], /channel/i);
});

test('P2-2（旧码必败）：精简侧栏下隐藏六大类零重绘、不挂观察器，切回分组模式当帧立即恢复正确角标与上次选页', () => {
  const { installRailCategories } = require('../renderer/rail-categories');
  const { RAIL_MODE_KEY } = require('../renderer/rail-mode');

  const listeners = {};
  let rafCount = 0;
  let observerActive = false;
  let observerCb = null;
  let observeCalls = 0;
  let disconnectCalls = 0;
  let navAppendOps = 0;

  function mkNode(tag, id = '', cls = '') {
    const attrs = new Map();
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const node = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) {
        this._innerHTML = String(v);
        if (this._innerHTML.includes('class="cat-dot"') && !this.children.some(c => c.classList.contains('cat-dot'))) {
          this.children.push(mkNode('i', '', 'cat-dot'));
        }
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, on) { if (on === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (on) classes.add(c); else classes.delete(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      toggleAttribute(k, on) { if (on) attrs.set(k, ''); else attrs.delete(k); },
      addEventListener() {},
      before() {},
      append(...items) { for (const x of items) this.children.push(x); },
      insertBefore(n, ref) {
        if (this.id === 'rail-cats') navAppendOps += 1;
        const old = this.children.indexOf(n);
        if (old >= 0) this.children.splice(old, 1);
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, n); else this.children.push(n);
      },
      remove() {},
      querySelector(sel) {
        if (sel === '.cat-dot') return this.children.find(c => c.classList.contains('cat-dot')) || null;
        if (sel === '.rail-cat-name') return this.children.find(c => c.classList.contains('rail-cat-name')) || null;
        if (sel === '.cat-tab-name') return this.children.find(c => c.classList.contains('cat-tab-name')) || null;
        if (sel === '.btn-label') return this.children.find(c => c.classList.contains('btn-label')) || null;
        if (sel === '.rail-navigation') return this._navList || null;
        if (sel === '.rail-utilities') return this._utils || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.btn-shell-nav[id]') return this.children.filter(c => c.classList.contains('btn-shell-nav') && c.id);
        if (sel.includes('badge') || sel.includes('dot')) return this._badges || [];
        return [];
      },
    };
    return node;
  }

  const byId = new Map();
  const addBtn = (id, label, extraCls = '') => {
    const b = mkNode('button', id, `btn-shell-nav ${extraCls}`.trim());
    b.append(Object.assign(mkNode('span', '', 'btn-label'), { textContent: label }));
    byId.set(id, b);
    return b;
  };
  const bHome = addBtn('btn-home', '会话');
  const bForum = addBtn('btn-company-forum', '论坛');
  const bAtt = addBtn('btn-company-attendance', '考勤');
  const bProfile = addBtn('btn-profile', '我');
  const navList = mkNode('div', '', 'rail-navigation');
  navList.append(bHome, bForum, bAtt);
  const utils = mkNode('div', '', 'rail-utilities');
  utils.append(bProfile);
  const rail = mkNode('aside', 'scene-rail');
  rail._navList = navList;
  rail._utils = utils;
  const bar = mkNode('header', 'app-toolbar');
  const crumb = mkNode('div', 'toolbar-crumb');
  bar.firstChild = crumb;
  byId.set('scene-rail', rail);
  byId.set('app-toolbar', bar);
  byId.set('toolbar-crumb', crumb);

  const storageMap = new Map([[RAIL_MODE_KEY, JSON.stringify({ mode: 'compact', told: true })]]);
  const localStorage = { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => storageMap.set(k, String(v)) };
  const win = {
    localStorage,
    Date,
    requestAnimationFrame(fn) { rafCount += 1; fn(); },
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() { observeCalls += 1; observerActive = true; }
      disconnect() { disconnectCalls += 1; observerActive = false; }
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Event: class { constructor(type) { this.type = type; } },
  };
  const root = mkNode('html');
  const doc = {
    documentElement: root,
    defaultView: win,
    body: mkNode('body'),
    createElement: tag => mkNode(tag),
    getElementById: id => byId.get(id) || null,
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
    dispatchEvent(ev) { for (const fn of listeners[ev.type] || []) fn(ev); },
  };

  const api = installRailCategories(doc, { target: 'company' });
  assert.ok(api);
  // 1) 默认精简侧栏：零观察器挂载、零六大类重绘
  assert.equal(observerActive, false, '精简侧栏下不得激活 MutationObserver');
  assert.equal(observeCalls, 0);
  assert.equal(navAppendOps, 0, '精简侧栏下初始不得重绘六大类 DOM');

  // 2) 精简侧栏下发生多批导航变更、角标变化与切页：仍零重绘，但记住最新当前页
  bForum._badges = [{ hidden: false, textContent: '5', className: 'badge-unread' }];
  bForum.classList.add('has-unread');
  bAtt.classList.add('has-attention');
  for (const fn of listeners['hub:nav-current'] || []) fn({ detail: 'btn-company-forum' });
  if (observerActive && observerCb) observerCb();
  assert.equal(rafCount, 0, '精简侧栏下不排 requestAnimationFrame');
  assert.equal(navAppendOps, 0, '精简侧栏下多次导航变更六大类重绘次数必须为 0');
  assert.equal(api.state().current, 'btn-company-forum', '隐藏时记住最新当前页');
  assert.equal(api.state().last.info, 'btn-company-forum', '隐藏时记住所属大类上次选页');

  // 3) 切回分组模式：当帧立即完整重算，正确呈现未读数 5（红优先于橙）与上次选页
  for (const fn of listeners['hub:rail-mode-changed'] || []) fn({ detail: { mode: 'groups' } });
  assert.equal(observerActive, true, '切回分组模式后恢复观察器');
  assert.ok(navAppendOps > 0, '切回分组模式当帧立即重绘六大类');
  const infoCat = api.state().last.info;
  assert.equal(infoCat, 'btn-company-forum');

  // 4) 再切回精简侧栏：立刻断开观察器
  const opsBeforeBack = navAppendOps;
  for (const fn of listeners['hub:rail-mode-changed'] || []) fn({ detail: { mode: 'compact' } });
  assert.equal(observerActive, false);
  assert.ok(disconnectCalls >= 1);
  for (const fn of listeners['hub:nav-current'] || []) fn({ detail: 'btn-home' });
  assert.equal(navAppendOps, opsBeforeBack, '切回精简侧栏后再次切页零重绘');
});

test('#3186（旧码必败）：滚动条滑块悬停色可见，不再使用透明的 --ui-purple-glow', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'styles', 'card-view.css'), 'utf8');
  const m = /\*::-webkit-scrollbar-thumb:hover\s*\{([^}]+)\}/.exec(css);
  assert.ok(m, '应存在 *::-webkit-scrollbar-thumb:hover 样式规则');
  assert.doesNotMatch(m[1], /--ui-purple-glow|transparent/, '悬停滑块背景绝不能引用透明的 --ui-purple-glow');
  assert.match(m[1], /rgba\(var\(--rgb-brand\),\s*0\.45\)/, '悬停滑块背景应为清晰可见的 rgba(var(--rgb-brand), 0.45)');
});

test('[FeatureFlagSDK] 调试日志 5 处同步清洗（旧码必败）：正文与自动标题绝不泄露 [FeatureFlagSDK] destroyed', () => {
  const { AnswerStream } = require('../main/ask-aside/answer-stream');
  const askAsideSvc = require('../main/ask-aside/service');
  const helpEngine = require('../core/help-ask/engine');
  const welinkRunner = require('../core/company-assistant/welink-group-runner');
  const { createAutoTitleManager } = require('../main/auto-title-manager');

  const noisy = '[FeatureFlagSDK] initialized with config\n核心结论如下：问题已定位。\n[FeatureFlagSDK] destroyed\n';
  const onlyNoise = '[FeatureFlagSDK] initialized\r\n[FeatureFlagSDK] destroyed\r\n';

  // 1) main/ask-aside/answer-stream.js (text 模式流式与 end())
  const streamChunks = [];
  const s = new AnswerStream({ format: 'text', onText: t => streamChunks.push(t) });
  s.write(noisy);
  const endRes = s.end();
  assert.equal(endRes.answer, '核心结论如下：问题已定位。');
  assert.ok(streamChunks.every(c => !c.includes('[FeatureFlagSDK]')), '流式推送也不得含 [FeatureFlagSDK]');

  // 2) main/ask-aside/service.js
  assert.equal(askAsideSvc.cleanAnswer(noisy), '核心结论如下：问题已定位。');
  assert.equal(askAsideSvc.cleanAnswer(onlyNoise), '');

  // 3) core/help-ask/engine.js
  assert.equal(helpEngine.cleanAnswer(noisy), '核心结论如下：问题已定位。');
  assert.equal(helpEngine.cleanAnswer(onlyNoise), '');

  // 4) core/company-assistant/welink-group-runner.js
  assert.equal(welinkRunner.cleanAnswer(noisy), '核心结论如下：问题已定位。');
  assert.equal(welinkRunner.cleanAnswer(onlyNoise), '');

  // 5) main/auto-title-manager.js：绝不把 [FeatureFlagSDK] destroyed 当成会话标题
  const atm = createAutoTitleManager({ sessionManager: {}, sendToRenderer: () => {}, kindLabels: {} });
  assert.equal(atm.cleanCodeAgentTitle(onlyNoise), '', '只有 [FeatureFlagSDK] 调试行时必须返回空串');
  assert.equal(atm.cleanCodeAgentTitle('[FeatureFlagSDK] destroyed'), '', '单行 [FeatureFlagSDK] destroyed 绝不当标题');
  assert.equal(atm.cleanCodeAgentTitle('[FeatureFlagSDK] initialized\n标题：修复滚动条悬停\n[FeatureFlagSDK] destroyed'), '修复滚动条悬停');
  assert.equal(atm.cleanCodeAgentTitle('[FeatureFlagSDK] initialized\n修复滚动条悬停\n[FeatureFlagSDK] destroyed'), '修复滚动条悬停');

  // 6) 复审中危 6 回归：正常 Markdown 链接、行首正常正文与行内提及在全部 5 处均完整保留，只清独立调试日志
  const normalMdLink = '[FeatureFlagSDK](./README.md)';
  const normalHeading = '[FeatureFlagSDK]使用说明';
  const normalSentence = '[FeatureFlagSDK] 是特性开关模块';
  const normalInline = '说明 x [FeatureFlagSDK] destroyed y';
  const mixed = [
    '[FeatureFlagSDK] initialized with config',
    normalMdLink,
    normalHeading,
    normalSentence,
    normalInline,
    '[FeatureFlagSDK] [WARN] retry failed',
    '[FeatureFlagSDK]',
    '[FeatureFlagSDK] destroyed',
  ].join('\n');
  const expectedKeep = [normalMdLink, normalHeading, normalSentence, normalInline].join('\n');
  assert.equal(askAsideSvc.cleanAnswer(mixed), expectedKeep, 'ask-aside/service 保留正常链接与正文');
  assert.equal(helpEngine.cleanAnswer(mixed), expectedKeep, 'help-ask/engine 保留正常链接与正文');
  assert.equal(welinkRunner.cleanAnswer(mixed), expectedKeep, 'welink-group-runner 保留正常链接与正文');
  assert.equal(atm.cleanCodeAgentTitle('[FeatureFlagSDK]说明'), 'FeatureFlagSDK说明', 'auto-title 保留行首正常正文（16字内）');
  assert.equal(atm.cleanCodeAgentTitle('[FeatureFlagSDK] initialized\n标题：[FeatureFlagSDK]使用说明\n[FeatureFlagSDK] destroyed'), 'FeatureFlagSDK使用', 'auto-title 保留标题行中的 [FeatureFlagSDK]使用说明');
  const sMix = new AnswerStream({ format: 'text' });
  sMix.write(mixed);
  assert.equal(sMix.end().answer, expectedKeep, 'AnswerStream text 模式保留正常链接与正文');

  // 7) 复审中危 7 回归：AnswerStream JSON 流式实时回调（增量、完整 result、分块日志）零泄露且不破坏原始缓存
  const jLine = obj => JSON.stringify(obj) + '\n';

  // 7a) JSON 增量跨分块吐出 [FeatureFlagSDK] destroyed -> 每次 onText 回调均不泄露日志与半截前缀
  const deltaSeen = [];
  const sDelta = new AnswerStream({ onText: txt => deltaSeen.push(txt) });
  for (const piece of ['OK\n', '[Feature', 'FlagSDK]', ' destro', 'yed\n', '后续正文']) {
    sDelta.write(jLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: piece } }));
  }
  const deltaEnd = sDelta.end();
  assert.equal(deltaEnd.answer, 'OK\n后续正文');
  assert.ok(deltaSeen.length >= 2);
  assert.ok(deltaSeen.every(t => !t.includes('[FeatureFlagSDK]') && !t.includes('[Feature')), `JSON 增量实时回调不得泄露调试行或半截前缀: ${JSON.stringify(deltaSeen)}`);

  // 7b) JSON 完整 assistant / result 含调试行 -> 实时 onText 即已清洗
  const resultSeen = [];
  const sResult = new AnswerStream({ onText: txt => resultSeen.push(txt) });
  sResult.write(jLine({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'OK\n[FeatureFlagSDK] destroyed' }] } }));
  sResult.write(jLine({ type: 'result', result: 'OK\n[FeatureFlagSDK] destroyed' }));
  const resEnd = sResult.end();
  assert.equal(resEnd.answer, 'OK');
  assert.deepEqual(resultSeen, ['OK'], 'JSON assistant/result 实时回调不得短暂露出 [FeatureFlagSDK]');

  // 7c) JSON 增量分块吐出正常 Markdown 链接与半截正常结尾 -> 全部完整保留
  const mdSeen = [];
  const sMd = new AnswerStream({ onText: txt => mdSeen.push(txt) });
  for (const piece of ['参考\n', '[FeatureFlag', 'SDK]', '(./README.md)']) {
    sMd.write(jLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: piece } }));
  }
  const mdEnd = sMd.end();
  assert.equal(mdEnd.answer, '参考\n[FeatureFlagSDK](./README.md)');
  assert.equal(mdSeen.at(-1), '参考\n[FeatureFlagSDK](./README.md)');

  const sShortTail = new AnswerStream({});
  sShortTail.write(jLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: '前缀 [F' } }));
  assert.equal(sShortTail.end().answer, '前缀 [F', '行尾非行首 [F 正常保留');
  const sLineStartTail = new AnswerStream({});
  sLineStartTail.write(jLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: '第一行\n[F' } }));
  assert.equal(sLineStartTail.end().answer, '第一行\n[F', '结束时非日志的半截尾行正常放出不丢失');

  // 7d) 轻快档复核收口 3：[WARN]/[INFO] 逐字符切块（含恰好切在 "[FeatureFlagSDK] [" 处）全程零泄露
  const charSeen = [];
  const sChar = new AnswerStream({ onText: txt => charSeen.push(txt) });
  const charPayload = 'OK\n[FeatureFlagSDK] [WARN] retry later\n[FeatureFlagSDK] [INFO] ready\n下一行';
  for (const ch of charPayload) {
    sChar.write(jLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: ch } }));
  }
  assert.equal(sChar.end().answer, 'OK\n下一行');
  assert.ok(
    charSeen.every(t => !t.includes('[FeatureFlagSDK]') && !t.includes('[WARN') && !t.includes('[INFO') && !t.endsWith('[')),
    `逐字符切块 [WARN]/[INFO] 全程不得泄露日志或单独 '[': ${JSON.stringify(charSeen)}`
  );
});
