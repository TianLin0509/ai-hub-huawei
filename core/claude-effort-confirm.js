'use strict';
// 引擎对 `/effort <档>` 的确认文案识别（思考档按钮与输入框里打的 /effort 共用）。
// 只认引擎自己的确认句，且在行首：先剥 ANSI 控制码，再按行首锚定两种已知句式
// 「Set effort level to <档>」「Effort level set to <档>」。拒绝文案里恰好引用了这句话（不在行首）不算确认。
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI, '');
}

function effortConfirmed(output, level) {
  const want = String(level || '').trim().toLowerCase();
  if (!/^[a-z]+$/.test(want)) return false;
  const re = new RegExp('^[ \\t]*(?:set effort level to|effort level set to)[ \\t]+' + want + '(?![a-z])', 'im');
  return re.test(stripAnsi(output));
}

module.exports = { effortConfirmed, stripAnsi };
