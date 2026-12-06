'use strict';
// 我的团队：还没有团队时「组建你的第一个团队」只是引导卡，不挡住页面（2026-12-06 压测发现：整块透明遮罩盖住底部
// 「对桌宠说 / 交给它」和左侧按钮，点了毫无反应；现在点得到，没团队时就地提示「先建一个团队」）。已有团队时点「建一个团队」照旧是模态。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const js = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'community-crew.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'community-crew.css'), 'utf8');

test('没有团队时引导卡放行点击，只有卡片本身接点击', () => {
  assert.match(css, /\.cc-setup\[data-passthrough="1"\]\{pointer-events:none;background:transparent\}/);
  assert.match(css, /\.cc-setup\[data-passthrough="1"\] \.box\{pointer-events:auto\}/);
});

test('放行只在还没有团队的那张卡上：每次重画先复位，已有团队（可取消）时仍是模态', () => {
  assert.match(js, /el\.hidden = !mode;\r?\n    el\.dataset\.passthrough = '0';/);
  assert.match(js, /const canClose = snap && snap\.crews\.length;[\s\S]{0,400}el\.dataset\.passthrough = canClose \? '0' : '1';/);
  assert.match(js, /const c = crew\(\); if \(!c\) \{ toast\('先建一个团队'\); return; \}/, '没团队点「交给它」有提示');
});

test('没团队时底部三个按钮都有提示：「交给它」（含空输入）、「委托」、「📁 分享」不被早退吞掉', () => {
  const run = /async function runCmd\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  const noCrew = run.indexOf("toast('先建一个团队')"), empty = run.indexOf("if (!text)");
  assert.ok(noCrew > 0 && empty > noCrew, '先查团队再查空输入');
  assert.match(run, /if \(!text\) \{ toast\('先在框里写一句要桌宠办的事'\);/, '有团队但没写字也提示');
  assert.match(js, /if \(!c\) \{ if \(\['opentask', 'pickshare', 'picksharefile'\]\.includes\(act\)\) toast\('先建一个团队'\); return; \}/);
  assert.ok(js.indexOf("if (act === 'run') return runCmd();") < js.indexOf("if (!c) { if (['opentask'"), '「交给它」在早退之前分发');
});
