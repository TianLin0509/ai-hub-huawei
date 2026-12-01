'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { widthFromDrag, clampWidth } = require('../renderer/edge-resize');
const { normalizeProfile, PHONE } = require('../renderer/display-presets');

test('右边界往右拖变宽、往左拖变窄，并夹在上下限内', () => {
  const base = { startWidth: 224, startX: 300, edge: 'right', min: 152, max: 560 };
  assert.equal(widthFromDrag({ ...base, x: 400 }), 324);
  assert.equal(widthFromDrag({ ...base, x: 250 }), 174);
  assert.equal(widthFromDrag({ ...base, x: 0 }), 152);
  assert.equal(widthFromDrag({ ...base, x: 2000 }), 560);
});

test('左边界（右侧看板）往左拖变宽', () => {
  const base = { startWidth: 264, startX: 1200, edge: 'left', min: 200, max: 520 };
  assert.equal(widthFromDrag({ ...base, x: 1100 }), 364);
  assert.equal(widthFromDrag({ ...base, x: 1250 }), 214);
  assert.equal(widthFromDrag({ ...base, x: 1300 }), 200);
});

test('clampWidth 对非数字回落到下限', () => {
  assert.equal(clampWidth('abc', 152, 560), 152);
  assert.equal(clampWidth(300.6, 152, 560), 301);
});

test('会话栏宽上限放宽到 560，拖宽后重启不被夹回 320', () => {
  assert.equal(normalizeProfile({ sessionWidth: 480 }, PHONE).sessionWidth, 480);
  assert.equal(normalizeProfile({ sessionWidth: 900 }, PHONE).sessionWidth, 560);
});
