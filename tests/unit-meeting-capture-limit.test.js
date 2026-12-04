'use strict';
const test = require('node:test');
const assert = require('node:assert');
// 用非「占用」类错误截停：AbortError / NotReadableError 会触发释放残留并重试一次（unit-meeting-device-release）。
const { MeetingCapture, CAPTURE_MAX } = require('../renderer/meeting-capture');

test('共享画面采集带 1920×1080 上限、15 fps，只给上限不给下限（按比例缩小、不放大）', async () => {
  let asked;
  const window = { navigator: { mediaDevices: { getUserMedia: async c => { asked = c; throw Object.assign(new Error('stop here'), { name: 'OverconstrainedError' }); } } } };
  const capture = new MeetingCapture({ document: {}, window, save: async () => {}, status: () => {} });
  await assert.rejects(capture.open('screen:0:0', { system: true, mic: false }), /stop here/);
  const m = asked.video.mandatory;
  assert.deepStrictEqual({ maxWidth: m.maxWidth, maxHeight: m.maxHeight, maxFrameRate: m.maxFrameRate }, { maxWidth: 1920, maxHeight: 1080, maxFrameRate: 15 });
  assert.strictEqual(m.chromeMediaSourceId, 'screen:0:0');
  assert.ok(!('minWidth' in m) && !('minHeight' in m));
  assert.deepStrictEqual(CAPTURE_MAX, { maxWidth: 1920, maxHeight: 1080 });
});
