'use strict';
// 两版都跑：主进程给圆桌传了点击额度，且不在公开版会剔除的区间里。394 公开版拿不到额度，从不自动放行。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const MARK = '@public' + '-'; // 拆开写：公开版导出会把写全的标记当成没剔干净
test('公开版也给圆桌传点击额度', () => {
  const main = read('main.js').replace(new RegExp(`^[ \\t]*// ${MARK}strip[\\s\\S]*?^[ \\t]*// ${MARK}end[^\\n]*\\n`, 'gm'), '');
  assert.match(main, /createWebSessions\(\{[\s\S]{0,1600}?gateBudget: require\('\.\/core\/click-budget'\)\.sharedBudget,/);
});
test('点击额度模块不含网址和按钮文字，也不引用别的模块', () => {
  const src = read('core/click-budget.js');
  assert.doesNotMatch(src, /require\(|https?:|接受风险|\d+\.\d+\.\d+\.\d+/);
});
