'use strict';
// 侧栏左侧空列（2026-12-16 用户反馈：「这个空白也太丑了吧」）。
// 根因：12-10「单行精致」首版给折叠键留 14px 槽，没有折叠键的行用 margin-left 24px / 20px 把 logo 推右对齐，
// 结果每一行都空出约 20px 的一条列。改后：没有子项的行图标贴行首（只留 logo 自带的 4px），折叠键浮在图标位上、
// 悬停或键盘聚焦才显示；收起时标题后写「+N」。这里静态核对样式规则（旧代码上第 1 条会失败），实际像素见
// tests/e2e-20261216-sidebar-no-gutter-cdp.js。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const s2 = require('../renderer/sidebar-s2');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'sidebar-s2.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');
// 粗解析：顶层「选择器 { 声明 }」，@media 里的也拆出来。
const rules = [];
for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) rules.push({ sel: m[1].trim().replace(/^@media[^{]*$/, '').trim(), body: m[2] });
const px = (body, prop) => { const m = new RegExp('(?:^|;)\\s*' + prop + '\\s*:\\s*(-?[\\d.]+)px', 'i').exec(body); return m ? Number(m[1]) : null; };
const leftMargin = body => { const ml = px(body, 'margin-left'); if (ml != null) return ml;
  const m = /(?:^|;)\s*margin\s*:\s*([^;!]+)/i.exec(body); if (!m) return null;
  const v = m[1].trim().split(/\s+/).map(x => parseFloat(x) || 0); return v.length === 4 ? v[3] : v.length >= 2 ? v[1] : v[0]; };

test('没有子项的行：图标前不留空列（旧代码 margin-left 24px / 20px 在这里失败）', () => {
  const pushers = rules.filter(r => /(\.sl-kind|\.sl-group-logos):first-child/.test(r.sel))
    .map(r => ({ sel: r.sel.replace(/\s+/g, ' ').slice(-90), ml: leftMargin(r.body) }))
    .filter(r => r.ml != null && r.ml > 4);
  assert.deepEqual(pushers, [], '这些规则把行首图标往右推出一条空列：' + JSON.stringify(pushers));
});

test('经典风格折叠键不占列：排到标题后面，不绝对定位盖住图标（群聊成员头像可点，审查 P1-1）', () => {
  const classic = rules.filter(r => /:not\(\[data-card-style="clean"\]\)/.test(r.sel));
  const car = classic.find(r => /\.s2-row \.s2-car$/.test(r.sel.trim()) && /order\s*:\s*1/.test(r.body));
  assert.ok(car, '经典风格折叠键应 order:1 排到标题后');
  assert.ok(!rules.some(r => /\.s2-car$/.test(r.sel.trim()) && /position\s*:\s*absolute/.test(r.body)), '折叠键不能绝对定位盖住行首图标');
  assert.ok(classic.some(r => /\.sl-title ~ :not\(\.s2-tags, \.s2-more, \.s2-car\)/.test(r.sel) && /order\s*:\s*2/.test(r.body)), '行尾时间等应排在折叠键之后');
});

test('标题后跟「+N」或折叠键时标题最先被截，标签不被同比压缩（审查 P1-4）', () => {
  const r = rules.find(x => /\.sl-title$/.test(x.sel.trim()) && /:has\(> \.s2-more/.test(x.sel) && /flex\s*:/.test(x.body));
  assert.ok(r, '缺标题收缩规则');
  const shrink = Number((/flex\s*:\s*0\s+(\d+)\s+auto/.exec(r.body) || [])[1]);
  assert.ok(shrink >= 100, `标题收缩系数 ${shrink} 太小，标签会被一起压缩`);
  const clean = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'clean-paper.css'), 'utf8');
  // 清爽风格浮动时间的两条规则要把带「+N」的行排除（否则短标题被时间的淡出遮罩盖住，审查 P1-2）
  assert.equal((clean.match(/:not\(:has\(\.s2-tags, \.sl-pin, \.tree-rollup, \.s2-more, /g) || []).length, 2);
});

test('群聊叠放：两个图标合起来不超过单图标位 26px，叠放时不画账号角标', () => {
  const size = rules.find(r => /\.sl-group-logos \.sl-kind$/.test(r.sel.trim()) && px(r.body, 'width') != null);
  const overlap = rules.find(r => /\.sl-group-logos \.sl-kind \+ \.sl-kind$/.test(r.sel.trim()));
  assert.ok(size && overlap);
  const w = px(size.body, 'width'), ov = -px(overlap.body, 'margin-left');
  assert.ok(2 * w - ov <= 26, `叠放总宽 ${2 * w - ov}px 超出 26px 图标位`);
  assert.ok(rules.some(r => /\.sl-group-logos \.sl-kind\[data-account\]::after/.test(r.sel) && /display\s*:\s*none/.test(r.body)));
});

test('收起时标题后写「+N」；没有收起的成员不写', () => {
  assert.equal(s2.moreHtml(0), '');
  assert.equal(s2.moreHtml(undefined), '');
  const h = s2.moreHtml(3);
  assert.match(h, /class="s2-more"/);
  assert.match(h, />\+3</);
  assert.match(h, /aria-label="3 个成员已收起"/);
  // 负责人行、群聊行两处渲染都接上了
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'session-list-renderer.js'), 'utf8');
  assert.match(src, /parts\.toggle && parts\.hidden \? s2\.moreHtml\(parts\.hidden/);
  assert.match(src, /toggle && !expanded \? s2\.moreHtml\(memberIds\.length - \(memberIds\.includes\(getActiveSessionId\(\)\) \? 1 : 0\)/, '群聊收起时当前成员仍显示，「+N」要扣掉它（审查 P1-3）');
  const team = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'team-ui.js'), 'utf8');
  assert.match(team, /hidden: count && collapsed \? count : 0/);
});
