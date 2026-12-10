'use strict';
// 扫码二维码字符画宽度兼容（2026-12-10，Issue #905 #893 #810 #668）：真机 welink-cli 1.0.20 曾输出边框 38 个「-」、框内行宽 35，
// 旧解析要求两者相等而整框被拒，WeLink 公共黑板只显示解析出的图片，于是一直「生成中」。
// 二维码由仓库自带 qrcode-generator 生成，再按真机半块字符格式画出并做各种宽度扰动；输出全部为合成。
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../core/company-assistant/welink');
const qrcode = require('../core/vendor/qrcode-generator');

function realMatrix(text, version = 0) {
  const q = qrcode(version, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => q.isDark(y, x)));
}
// 按真机格式画框，可在框内行左右加白、让边框比内容宽或窄。
function draw(matrix, { left = 0, right = 0, borderExtra = 0, indent = '' } = {}) {
  const inner = W.qrBlocksFromMatrix(matrix).split('\n').slice(1, -1).map(l => l.slice(1, -1));
  const rows = inner.map(r => indent + '|' + ' '.repeat(left) + r + ' '.repeat(right) + '|');
  const border = indent + '+' + '-'.repeat(inner[0].length + left + right + borderExtra) + '+';
  return ['Obtaining QR code...', border, ...rows, border, 'Waiting for scan (elapsed 1s)'].join('\r\n');
}

test('原格式（边框 == 行宽）照旧解析', () => {
  const m = realMatrix('https://example.invalid/login?a=1');
  assert.deepEqual(W.qrMatrixFromBlocks(draw(m)), m);
});

test('边框比框内行宽多 3 格（#905 实测 38 vs 35）也能解析', () => {
  const m = realMatrix('https://example.invalid/login?a=1');
  const got = W.qrMatrixFromBlocks(draw(m, { borderExtra: 3 }));
  assert.deepEqual(got, m);
  assert.equal(W.qrFromLoginOutput(draw(m, { borderExtra: 3 })).kind, 'blocks');
});

test('框内左右留白、整体缩进也能按黑块外沿裁出原码', () => {
  const m = realMatrix('wl-qr-' + 'x'.repeat(60), 0);
  assert.deepEqual(W.qrMatrixFromBlocks(draw(m, { left: 2, right: 1, indent: '  ' })), m);
  assert.deepEqual(W.qrMatrixFromBlocks(draw(m, { left: 1, right: 2, borderExtra: -1 })), m);
});

test('奇数边长（最后一行只用 ▀）仍是正方形', () => {
  const m = realMatrix('A', 1); // 21×21
  assert.equal(m.length, 21);
  assert.deepEqual(W.qrMatrixFromBlocks(draw(m, { borderExtra: 3 })), m);
});

test('不是合法尺寸的正方形照样拒收，不误认', () => {
  const junk = ['+' + '-'.repeat(30) + '+', ...Array.from({ length: 8 }, () => '|' + '█'.repeat(30) + '|'), '+' + '-'.repeat(30) + '+'].join('\n');
  assert.equal(W.qrMatrixFromBlocks(junk), null);
  assert.equal(W.qrMatrixFromBlocks('no box here'), null);
  // 只出了一半的框（流式输出中途）不算
  const m = realMatrix('half');
  const half = draw(m).split('\r\n').slice(0, 8).join('\r\n');
  assert.equal(W.qrMatrixFromBlocks(half), null);
});
