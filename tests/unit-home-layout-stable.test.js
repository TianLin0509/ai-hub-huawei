'use strict';
// 首页入口卡不随后到内容跳动（2026-12-04）：问候 + 「新建会话 / 新建 AI 群聊」从固定高度起排，
// 活动卡、「还没连上 AI」等启动后才插进来的内容只往下长。原先整块垂直居中，1.5 秒内上移约 115 px，
// 「新建群聊」挪到「新建会话」刚出现的位置，启动那几秒容易点错（tests/capture-home-layout-shift-cdp.js 实测）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/home-workbench.css'), 'utf8');

function rules(selector) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    if (m[1].split(',').map(s => s.replace(/\/\*[\s\S]*?\*\//g, '').trim()).includes(selector)) out.push(m[2]);
  }
  return out;
}

test('主页内容区从顶部固定高度起排，不垂直居中', () => {
  const body = rules('.home-welcome-body');
  assert.ok(body.length >= 1, '.home-welcome-body 规则还在');
  const all = body.join(';');
  assert.doesNotMatch(all, /justify-content\s*:\s*center/, '整块居中会让后到的内容把入口卡往上挤');
  assert.match(all, /justify-content\s*:\s*flex-start/);
  assert.match(all, /padding\s*:\s*clamp\(/, '起排高度随窗口高度取、有下限');
});

test('后到的内容都挂在入口卡下面（只往下长）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  const portals = html.indexOf('class="home-welcome-portals"');
  const connect = html.indexOf('id="home-connect"');
  assert.ok(portals > 0 && connect > portals, '「还没连上 AI」行在入口卡之后');
  const reward = fs.readFileSync(path.join(ROOT, 'renderer/issue-reward.js'), 'utf8');
  assert.match(reward, /host\.append\(card\)/, '活动卡追加在内容区末尾');
});
