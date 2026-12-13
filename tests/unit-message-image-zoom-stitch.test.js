'use strict';
// 「复制为图片」在界面缩放不是 100% 时的拼图校验（Issue #2388）：
// 主进程把带小数的截图框向外取整，宽度多出的误差不能按高宽比放大到高度校验上。
const test = require('node:test');
const assert = require('node:assert/strict');
const { stitch } = require('../renderer/message-image-copy.js');
const { registerAppUtilityIpc } = require('../main/ipc/app-utility-handlers.js');

function fakeEnv(bitmapSizes) {
  const draws = [];
  let n = 0;
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ drawImage: (bmp, ...a) => draws.push(a.length === 2 ? { bmp, x: a[0], y: a[1] } : { bmp, sx: a[0], sy: a[1], x: a[4], y: a[5] }) }),
    toBlob: cb => cb({ arrayBuffer: async () => new Uint8Array([7]).buffer }),
  };
  const win = {
    Blob: class { constructor(parts) { this.parts = parts; } },
    createImageBitmap: async () => ({ ...bitmapSizes[n++], close() {} }),
  };
  const doc = { createElement: () => canvas };
  return { win, doc, canvas, draws };
}

test('缩放 110%：窄高的一片按实际截图框校验，不再误判「截图不完整」', async () => {
  const env = fakeEnv([{ width: 982, height: 1814 }]);
  const rect = { x: 189, y: 0, width: 445, height: 824 };
  // 请求 489.5×906.4 窗口单位，主进程向外取整成 491×907
  const box = { x: 207, y: 0, width: 491, height: 907 };
  const png = await stitch({ slices: [{ offset: 0, rect, png: new Uint8Array([1]), box, zoom: 1.1 }], width: 445, height: 824 }, env);
  assert.ok(png instanceof Uint8Array);
  assert.equal(env.canvas.width, Math.round(445 * 2.2));
  assert.equal(env.canvas.height, Math.round(824 * 2.2));
  assert.equal(env.draws.length, 1);
  // 取整让 box 左边多出 0.9 窗口单位（约 2 像素），从源图裁掉后贴左边摆放
  assert.equal(env.draws[0].sx, 2);
  assert.equal(env.draws[0].x, 0);
});

test('系统缩放 225% + 界面 110%：位图宽有取整时按显示倍率校验，不误判（本机实测几何）', async () => {
  const env = fakeEnv([{ width: 561, height: 1584 }]);
  env.win.devicePixelRatio = 2.475;
  // 请求 432.3,52.8 248.6×702.9 窗口单位，主进程取整成 249×704；2.25 倍截得 561×1584
  const rect = { x: 393, y: 48, width: 226, height: 639 };
  const box = { x: 432, y: 52, width: 249, height: 704 };
  await stitch({ slices: [{ offset: 0, rect, png: new Uint8Array([1]), box, zoom: 1.1 }], width: 226, height: 639 }, env);
  assert.equal(env.canvas.width, Math.round(226 * 2.475));
  // box 上边多截的 0.8 窗口单位（滚动区外的边框线）从源图裁掉，不进拼图
  assert.deepEqual([env.draws[0].sx, env.draws[0].sy, env.draws[0].y], [1, 2, 0]);
  // 显示倍率下高度明显不够仍判失败
  const short = fakeEnv([{ width: 561, height: 1500 }]);
  short.win.devicePixelRatio = 2.475;
  await assert.rejects(stitch({ slices: [{ offset: 0, rect, png: new Uint8Array([1]), box, zoom: 1.1 }], width: 226, height: 639 }, short), /截图不完整/);
});

test('对照：位图高明显不够（被窗口裁短）仍判「截图不完整」，走原有退路', async () => {
  const env = fakeEnv([{ width: 982, height: 1500 }]);
  const rect = { x: 189, y: 0, width: 445, height: 824 };
  const box = { x: 207, y: 0, width: 491, height: 907 };
  await assert.rejects(
    stitch({ slices: [{ offset: 0, rect, png: new Uint8Array([1]), box, zoom: 1.1 }], width: 445, height: 824 }, env),
    /截图不完整/);
});

test('旧接口只回 png（无 box）：按 CSS 裁框算，100% 缩放行为不变', async () => {
  const env = fakeEnv([{ width: 200, height: 100 }, { width: 200, height: 60 }]);
  const slices = [
    { offset: 0, rect: { x: 0, y: 0, width: 100, height: 50 }, png: new Uint8Array([1]) },
    { offset: 50, rect: { x: 0, y: 0, width: 100, height: 30 }, png: new Uint8Array([1]) },
  ];
  await stitch({ slices, width: 100, height: 80 }, env);
  assert.deepEqual(env.draws.map(d => [d.x, d.y]), [[0, 0], [0, 100]]);
  assert.equal(env.canvas.height, 160);
  const short = fakeEnv([{ width: 200, height: 90 }]);
  await assert.rejects(stitch({ slices: [slices[0]], width: 100, height: 50 }, short), /截图不完整/);
});

test('主进程截图回执带实际截取框；考勤分享卡（clipboard:false）照样拿到 png', async () => {
  const handlers = new Map();
  registerAppUtilityIpc({ handle: (c, fn) => handlers.set(c, fn), on() {} }, {
    clipboard: { writeImage() {}, readImage: () => ({ isEmpty: () => true, getSize: () => ({}) }), writeText() {}, readText: () => '' },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({}), toPNG: () => Buffer.from('img') }) },
    getMainWindow: () => null, getHookPort: () => 0, path: require('path'), fs: require('fs'), crypto: require('crypto'), imageDir: '.',
    getNetworkEgressStatus: async () => ({}), acknowledgeNetworkEgressChange: async () => ({}),
    clashDelay: { sample: async () => ({}) }, liveTelemetry: { sample: async () => ({}) }, cpuUtility: null,
  });
  const sender = { capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.from('png') }) };
  const res = await handlers.get('message-image:capture')({ sender }, { x: 207.9, y: 0, width: 489.5, height: 906.4, first: true });
  assert.equal(res.ok, true);
  assert.deepEqual(res.box, { x: 207, y: 0, width: 491, height: 907 });
  const card = await handlers.get('message-image:capture')({ sender }, { x: 0, y: 0, width: 5, height: 5, clipboard: false });
  assert.equal(card.ok, true);
  assert.ok(Buffer.isBuffer(card.png));
  assert.equal(card.png.toString(), 'png');
});
