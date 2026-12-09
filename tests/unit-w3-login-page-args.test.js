'use strict';
// 2026-12-09（280 用户报心声/稼先免密一直不成）：帖子、门户待办这类要过公司登录页拿 xGate 免密票据的无头 Edge，
// 在调用处带上放行本机网络访问的参数；launchHeadlessEdge 的默认参数不变，其它调用方启动参数一字不改。
const test = require('node:test');
const assert = require('node:assert/strict');

const FLAG = '--disable-features=LocalNetworkAccessChecks';
const headlessPath = require.resolve('../main/edge-headless');

async function spawnArgs(extra) {
  const { launchHeadlessEdge } = require(headlessPath);
  let args = null;
  const stop = Object.assign(new Error('stop'), { code: 'TEST_STOP' });
  await assert.rejects(launchHeadlessEdge({ purpose: 't', edgePath: 'C:/fake/msedge.exe', logger: {}, startWaitMs: 10,
    lifecycle: { acquire: async () => () => {}, register: () => '', unregister() {} },
    spawnFn: (_exe, a) => { args = a; throw stop; }, ...extra }), e => e === stop);
  return args;
}

test('launchHeadlessEdge 默认不带放行参数；调用方传入时原样加上', async () => {
  const def = await spawnArgs({});
  assert.ok(def && !def.some(a => /disable-features/.test(a)), '默认启动参数不变');
  const withFlag = await spawnArgs({ extraArgs: require(headlessPath).LOGIN_PAGE_ARGS });
  assert.ok(withFlag.includes(FLAG));
  assert.equal(withFlag.filter(a => /^--disable-features=/.test(a)).length, 1, '只有一个 --disable-features（Edge 只认最后一个）');
  assert.deepEqual([...require(headlessPath).LOGIN_PAGE_ARGS], [FLAG]);
});

test('帖子自己的无头 Edge 带上放行参数（登录中心不可用、退回自有 Edge 那条）', async () => {
  const real = require(headlessPath);
  const calls = [];
  const browserPath = require.resolve('../main/company-edge-browser');
  const saved = require.cache[headlessPath].exports;
  require.cache[headlessPath].exports = { ...real, launchHeadlessEdge: async opts => { calls.push(opts); throw new Error('stub: no edge'); } };
  delete require.cache[browserPath];
  try {
    const { createEdgeBrowser } = require(browserPath);
    const b = createEdgeBrowser({ logger: {}, lifecycle: { onIdleClose() {} } });
    await assert.rejects(b.capture({ url: 'https://xinsheng.example/', base: 'https://xinsheng.example/' }), /stub: no edge/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tag, 'hub-posts');
    assert.deepEqual(calls[0].extraArgs, [FLAG]);
  } finally {
    require.cache[headlessPath].exports = saved;
    delete require.cache[browserPath];
  }
});

test('runInEdge：只把调用方给的 extraArgs 传给启动器，没给时为空（云文档、提 Issue 等其它路线不变）', async () => {
  const real = require(headlessPath);
  const calls = [];
  const capPath = require.resolve('../main/company-edge-capture');
  const saved = require.cache[headlessPath].exports;
  require.cache[headlessPath].exports = { ...real, findEdge: () => 'C:/fake/msedge.exe', launchHeadlessEdge: async opts => { calls.push(opts); throw new Error('stub: no edge'); } };
  delete require.cache[capPath];
  try {
    const { runInEdge } = require(capPath);
    await runInEdge({ url: 'https://w3.example/', script: '1', logger: {}, timeoutMs: 1000 });
    await runInEdge({ url: 'https://w3.example/', script: '1', logger: {}, timeoutMs: 1000, tag: 'hub-w3', extraArgs: [FLAG] });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].extraArgs, []);
    assert.deepEqual(calls[1].extraArgs, [FLAG]);
  } finally {
    require.cache[headlessPath].exports = saved;
    delete require.cache[capPath];
  }
});

