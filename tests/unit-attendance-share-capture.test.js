'use strict';
//  - 复制截图失败时清掉残留，之后的复制不再被一直判「让位」；
//  - 渲染端等帧有超时兜底、IPC 有时限。
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAppUtilityIpc } = require('../main/ipc/app-utility-handlers.js');
const { frames, withTimeout } = require('../renderer/attendance-share-card');

function setup() {
  const handlers = new Map();
  const ipc = { handle: (c, fn) => handlers.set(c, fn), on() {} };
  let text = '';
  registerAppUtilityIpc(ipc, {
    clipboard: { writeImage() {}, readImage: () => ({ isEmpty: () => true, getSize: () => ({}) }), writeText: t => { text = t; }, readText: () => text },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({}), toPNG: () => Buffer.from('img') }) },
    getMainWindow: () => null, getHookPort: () => 0, path: require('path'), fs: require('fs'), crypto: require('crypto'), imageDir: '.',
    getNetworkEgressStatus: async () => ({}), acknowledgeNetworkEgressChange: async () => ({}),
    clashDelay: { sample: async () => ({}) }, liveTelemetry: { sample: async () => ({}) }, cpuUtility: null,
  });
  const ok = { capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.from('png') }) };
  const broken = { capturePage: async () => ({ isEmpty: () => true }) };
  const capture = (sender, extra = {}) => handlers.get('message-image:capture')({ sender }, { x: 0, y: 0, width: 5, height: 5, ...extra });
  return { handlers, capture, ok, broken };
}

test('保存 PNG（clipboard:false）不被复制通道残留的状态卡死', async () => {
  const { handlers, capture, ok } = setup();
  assert.equal((await capture(ok, { first: true })).ok, true);
  await handlers.get('clipboard:write-text')({}, '用户新复制的文字');
  // 保存 PNG 不进剪贴板顺序：照常截到，重试也一样
  for (let i = 0; i < 2; i++) {
    const res = await capture(ok, { first: false, clipboard: false });
    assert.equal(res.ok, true, '第 ' + (i + 1) + ' 次保存截图');
  }
});

test('复制截图失败会清掉残留：之后不带 first 的截图不再一直让位', async () => {
  const { handlers, capture, ok, broken } = setup();
  assert.equal((await capture(broken, { first: true })).ok, false); // 窗口不可见，这次复制失败、走不到 write
  await handlers.get('clipboard:write-text')({}, '之后又复制了文字');
  const res = await capture(ok);
  assert.equal(res.ok, true, '残留已清，不再判「期间有新的复制操作」');
});

test('判定让位后也清零：下一次截图不再被同一残留拦下', async () => {
  const { handlers, capture, ok } = setup();
  await capture(ok, { first: true });
  await handlers.get('clipboard:write-text')({}, '新文字');
  assert.equal((await capture(ok)).reason, 'superseded');
  assert.equal((await capture(ok)).ok, true);
});

test('等帧超时兜底：requestAnimationFrame 不回调时最多等 maxMs', async () => {
  const win = { requestAnimationFrame: () => {} }; // 后台窗口：永远不回调
  const t0 = Date.now();
  await frames(win, 3, 80);
  const spent = Date.now() - t0;
  assert.ok(spent >= 70 && spent < 1000, `等了 ${spent}ms`);
  let n = 0;
  await frames({ requestAnimationFrame: cb => { n += 1; setTimeout(cb, 1); } }, 3, 5000);
  assert.equal(n, 3, '正常时按帧走完、不等满超时');
});

test('IPC 时限：超时以人话原因失败，按时返回则透传结果', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 30, '截图超时，请重试'), /截图超时/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000, 'x'), 7);
});
