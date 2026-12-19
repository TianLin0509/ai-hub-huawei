'use strict';
// #2616: 会话后台「原始内容 ↗」详情弹窗（.cb-detail-dialog）缺少居中与 no-drag，
// 被 base.css `* { margin: 0 }` 推到左上角与无边框标题栏拖窗区重叠，且超长标题可挤出关闭按钮。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'codex-backstage.css'), 'utf8');

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
}

test('#2616 .cb-detail-dialog 具备居中定位与 no-drag，避免顶栏落入无边框拖窗区', () => {
  const body = ruleBody('.cb-detail-dialog');
  assert.ok(body, '缺少 .cb-detail-dialog 样式定义');
  assert.match(body, /\binset\s*:\s*0\b/, '必须设 inset:0 以配合 margin:auto 居中');
  assert.match(body, /\bmargin\s*:\s*auto\b/, '必须设 margin:auto 抵消 base.css 全局 margin:0');
  assert.match(body, /-webkit-app-region\s*:\s*no-drag\b/, '必须设 -webkit-app-region:no-drag，防止关闭按钮被拖窗区吞掉');
});

test('#2616 .cb-detail-dialog 标题截断且关闭按钮禁止收缩换行，超长标题下始终可点击', () => {
  const strong = ruleBody('.cb-detail-dialog header strong');
  const btn = ruleBody('.cb-detail-dialog header button');
  assert.match(strong, /\bmin-width\s*:\s*0\b/, '长标题必须 min-width:0 才能在 flex 顶栏内截断');
  assert.match(strong, /\boverflow\s*:\s*hidden\b/, '长标题必须 overflow:hidden 防止撑出顶栏');
  assert.match(btn, /\bflex-shrink\s*:\s*0\b/, '关闭按钮不能被长标题压扁或挤出弹窗');
  assert.match(btn, /\bwhite-space\s*:\s*nowrap\b/, '关闭按钮文字不换行');
});
