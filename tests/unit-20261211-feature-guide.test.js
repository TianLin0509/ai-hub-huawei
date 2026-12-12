'use strict';
// 功能大全与「什么时候用」（2026-12-11，Issue #823 #805 #724 #729）：数据来自功能索引，与说明书 2.7 同源。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'core/help-ask/feature-index.json'), 'utf8'));
// 公开版不带 tools/help-manual 和成员版说明书：这里只用随包的界面模块、生成好的索引和存在的说明书；
// 场景与生成器一致由生成器自己校验。
const guide = require('../renderer/feature-guide.js');
const search = require('../renderer/feature-search.js');
const GUIDE_SCENES = guide.SCENES;
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// 只悬停、不进大全的：功能大全自己（点了只会关掉自己）、左侧「设置」按钮（和菜单里的「设置」同名）。
const HOVER_ONLY = ['menu|功能大全', 'page|设置'];

test('每个左侧导航页面和设置菜单项都有「什么时候用」，除只悬停的两项外都有场景', () => {
  const pm = index.items.filter(i => i.kind === 'page' || i.kind === 'menu');
  assert.deepEqual(pm.filter(i => !i.when).map(i => i.name), []);
  assert.deepEqual(pm.filter(i => !i.scene).map(i => `${i.kind}|${i.name}`).sort(), [...HOVER_ONLY].sort());
  for (const i of index.items.filter(x => x.when)) {
    if (i.scene) assert.ok(GUIDE_SCENES.includes(i.scene), `${i.name} 的场景 ${i.scene}`);
    assert.match(i.when, /时$/, `${i.name} 的「什么时候用」要写成以「时」结尾的场景句：${i.when}`);
    assert.ok(i.when.length <= 40, `${i.name} 的一句话太长（${i.when.length} 字）`);
  }
});

test('功能大全按场景分组：六组都有内容，每组一屏放得下（≤9 项：1080p 开 150% 缩放可用高度约 672px，每项约 58px）', () => {
  const groups = guide.scenesOf(guide.guideItems(index.items));
  assert.deepEqual(groups.map(g => g.scene), GUIDE_SCENES);
  for (const g of groups) assert.ok(g.items.length >= 3 && g.items.length <= 9, `${g.scene}：${g.items.length} 项`);
  const names = guide.guideItems(index.items).map(i => i.name);
  assert.equal(names.length, new Set(names).size, '大全里没有同名项');
  const keys = guide.guideItems(index.items).map(i => `${i.kind}|${i.name}`);
  for (const k of HOVER_ONLY) assert.ok(!keys.includes(k), `${k} 不进大全`);
  // 审查 P1-7：「负责人组队」配置段只是自动批准开关，不当作「发起组队」的入口列出
  assert.ok(!names.includes('负责人组队'));
});

test('已下线的可选功能不进索引；可选功能条目带 optional，会议室页面也标成可选（审查 P0-1、P1-4）', () => {
  assert.equal(index.items.filter(i => /网速与显卡/.test(i.name)).length, 0);
  for (const i of index.items.filter(x => x.kind === 'optional')) assert.ok(i.optional, i.name);
  assert.equal(index.items.find(i => i.kind === 'page' && i.name === '会议室').optional, 'rooms');
});

// 仿真 DOM：只够 availability 用。layout 模拟精简首页：_simpleHidden 的入口平时 display:none，根节点带 data-hub-probe 时还原。
function fakeDom({ buttons = {}, optional = null, layout = '' } = {}) {
  const attrs = new Map();
  const root = { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: k => attrs.delete(k), hasAttribute: k => attrs.has(k) };
  const view = { getComputedStyle: el => ({ display: el._css || (layout && el._simpleHidden && !attrs.has('data-hub-probe') ? 'none' : 'block') }) };
  const doc = { documentElement: root, defaultView: view, _attrs: attrs, querySelector: sel => (buttons[sel] ? Object.assign({ hidden: false, style: { display: '' }, ownerDocument: doc }, buttons[sel]) : null) };
  const win = optional ? { __optionalFeatures: { list: () => optional, get: id => optional.find(x => x.id === id) || null } } : {};
  return { doc, win };
}

test('可用性：清单里没有的可选功能不列；没开的显示「去开启」；被样式表收起的入口算隐藏（审查 P0-1、P1-4）', () => {
  const w3 = index.items.find(i => i.kind === 'optional' && i.optional === 'w3');
  const att = index.items.find(i => i.kind === 'page' && i.name === '考勤');
  const menu = { '#options-optional-features': {} };
  // 清单已读到、却没有门户待办（这个版本没这项）→ 不列
  let d = fakeDom({ buttons: menu, optional: [{ id: 'assistant', on: false }] });
  assert.equal(search.availability(d.doc, d.win, w3), null);
  // 清单还没读到 → 不下结论
  d = fakeDom({ buttons: menu, optional: [] });
  assert.equal(search.availability(d.doc, d.win, w3), 'go');
  // 有、没开 → 去开启
  d = fakeDom({ buttons: menu, optional: [{ id: 'w3', on: false }] });
  assert.equal(search.availability(d.doc, d.win, w3), 'enable');
  d = fakeDom({ buttons: menu, optional: [{ id: 'w3', on: true }] });
  assert.equal(search.availability(d.doc, d.win, w3), 'go');
  // 考勤关着、左侧入口被 :root[data-of-nav-hidden] 的样式表规则收起 → 去开启
  d = fakeDom({ buttons: { ...menu, '#btn-company-attendance': { _css: 'none' } }, optional: [{ id: 'attendance', on: false }] });
  assert.equal(search.availability(d.doc, d.win, att), 'enable');
  // 连「可选功能」菜单都没有的版本 → 不列，不显示一个点了没用的「去开启」
  d = fakeDom({ buttons: { '#btn-company-attendance': { _css: 'none' } }, optional: [{ id: 'attendance', on: false }] });
  assert.equal(search.availability(d.doc, d.win, att), null);
  // 「可选功能」菜单都没有、清单也还没读到：可选功能条目不列（第二轮复核 P1-B）
  d = fakeDom({ buttons: {}, optional: [] });
  assert.equal(search.availability(d.doc, d.win, w3), null);
  // 入口在、功能开着 → 直达
  d = fakeDom({ buttons: { ...menu, '#btn-company-attendance': {} }, optional: [{ id: 'attendance', on: true }] });
  assert.equal(search.availability(d.doc, d.win, att), 'go');
});

test('「去试试」沿用功能索引的直达步骤；功能大全自己在索引里，能被 Ctrl+K 搜到', () => {
  for (const i of guide.guideItems(index.items)) assert.ok(Array.isArray(i.steps) && i.steps.length, i.name);
  const self = index.items.find(i => i.kind === 'menu' && i.name === '功能大全');
  assert.ok(self && self.steps[0].click === '#options-feature-guide');
  assert.ok(!guide.guideItems(index.items).includes(self));
  assert.equal(search.searchFeatures('功能大全', index.items)[0].name, '功能大全');
});

test('悬停提示：一步直达的左侧导航和设置菜单按钮都有；中文、英文界面重复悬停都不叠加（审查 P1-6、P1-9）', () => {
  const targets = guide.hoverTargets(index.items.filter(i => i.when));
  assert.ok(targets.get('#btn-home'));
  assert.ok(targets.get('#options-feedback'));
  assert.ok(targets.get('#options-feature-guide'), '功能大全不进大全，但悬停仍有一句');
  assert.ok(targets.get('#btn-options'));
  for (const sel of targets.keys()) assert.match(sel, /^#(btn|options)-[\w-]+$/);
  assert.equal(targets.get('#btn-rules'), index.items.find(i => i.kind === 'page' && i.name === '规则').when);
  const once = guide.withWhen('主页', '想新开会话时');
  assert.equal(once, `主页\n${guide.WHEN_LABEL}想新开会话时`);
  assert.equal(guide.withWhen(once, '想新开会话时'), once);
  assert.equal(guide.withWhen('', '想新开会话时'), `${guide.WHEN_LABEL}想新开会话时`);
  // 英文界面把冒号改成半角、或整行译成 When to use 之后，再悬停也不再加一行
  for (const t of ['Home\n什么时候用: 想新开会话时', 'Home\nWhen to use: 想新开会话时', 'Home\nWhen to use:想新开会话时']) assert.equal(guide.withWhen(t, '想新开会话时'), t);
});

test('说明书 2.7 按同样的场景列出，问问 Hub 能据此回答「什么时候用」（公开版没有成员版说明书时只查存在的）', () => {
  const editions = ['member', 'public'].filter(e => fs.existsSync(path.join(ROOT, `core/help-ask/manual-${e}.md`)));
  assert.ok(editions.length >= 1);
  for (const edition of editions) {
    const md = read(`core/help-ask/manual-${edition}.md`);
    const sec = md.slice(md.indexOf('### 2.7 功能大全'), md.indexOf('\n## 3.'));
    assert.ok(sec.length > 200, edition);
    for (const s of GUIDE_SCENES) assert.ok(sec.includes(`**${s}**`), `${edition} 缺场景 ${s}`);
    assert.ok(sec.includes(index.items.find(i => i.kind === 'page' && i.name === '主页').when), edition);
    assert.ok(!/网速与显卡/.test(sec), `${edition} 的 2.7 不列已下线的功能`);
  }
});

test('入口与交互：问问 Hub 开场、设置菜单项；弹窗是模态、Esc 不穿透；设置菜单的悬停卡放右边；页面不被「去试试」关掉', () => {
  assert.match(read('renderer/help-ask-ui.js'), /__hubFeatureGuide\.open\(\)/);
  assert.match(read('renderer/home-recent-boot.js'), /require\('\.\/feature-guide'\)\.mount/);
  const src = read('renderer/feature-guide.js');
  assert.match(src, /item\.id = 'options-feature-guide'; item\.textContent = '📚 功能大全'/);
  assert.match(src, /setAttribute\('aria-modal', 'true'\)/);
  assert.match(src, /key === 'Escape'\) event\.stopPropagation\(\)/);
  assert.match(src, /closest\('#options-menu'\)[^\n]*tipSide = 'right'/);
  assert.match(read('renderer/hub-tooltip.js'), /prefer === 'right' \? \['right', 'left', 'bottom', 'top'\]/);
  for (const f of ['renderer/community-page.js', 'renderer/welink-blackboard-page.js', 'renderer/profile-page.js']) {
    assert.match(read(f), /event\.isTrusted !== false\) close\(\)/, `${f}：模拟点击不关已开的页面`);
  }
});

test('精简首页（干活 / 办公）收进「更多」的入口照样直达，已开启的可选功能不误标「去开启」（第二轮复核 P1-A）', () => {
  const pick = name => index.items.find(i => i.kind === 'page' && i.name === name);
  const menu = { '#options-optional-features': {} };
  for (const layout of ['agent', 'office']) {
    // 干活：只留主页、规则组；办公：再留助理、会议、PPT、考勤。其余都收进「更多」（平时 display:none）
    const keep = layout === 'agent' ? [] : ['#btn-company-assistant', '#btn-company-meeting', '#btn-company-ppt', '#btn-company-attendance'];
    const buttons = { ...menu };
    for (const sel of ['#btn-company-assistant', '#btn-company-meeting', '#btn-company-ppt', '#btn-company-rooms', '#btn-company-attendance', '#btn-company-forum', '#btn-community', '#btn-weclaw', '#btn-avatar', '#btn-welink-blackboard']) buttons[sel] = keep.includes(sel) ? {} : { _simpleHidden: true };
    const on = ['assistant', 'forum', 'attendance', 'rooms'].map(id => ({ id, on: true }));
    const d = fakeDom({ buttons, optional: on, layout });
    for (const name of ['会议', 'PPT', '员工助手 Beta', '分身 Beta', '社区 Beta', 'WeLink 公共黑板 Beta', '助理', '会议室', '考勤', '帖子']) {
      assert.equal(search.availability(d.doc, d.win, pick(name)), 'go', `${layout}：${name}`);
    }
    assert.equal(d.doc._attrs.has('data-hub-probe'), false, '探测完把标记去掉');
    // 可选功能自己收起的入口（data-of-nav-hidden，不认 probe）仍算隐藏：没开 → 去开启
    const d2 = fakeDom({ buttons: { ...buttons, '#btn-company-forum': { _css: 'none' } }, optional: [{ id: 'forum', on: false }], layout });
    assert.equal(search.availability(d2.doc, d2.win, pick('帖子')), 'enable', `${layout}：帖子关着`);
  }
});

test('英文界面：功能索引里每项的功能名、所在位置和「什么时候用」都有英文（新增条目漏翻在这里卡住）', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  i18n.setLanguage('en');
  try {
    const miss = new Set();
    for (const it of index.items) for (const f of ['name', 'where', 'when']) if (it[f] && i18n.hasCjk(i18n.translate(it[f]))) miss.add(it[f]);
    assert.deepEqual([...miss], [], '补进 core/i18n/locales/en/feature-guide.json');
    for (const s of GUIDE_SCENES) assert.ok(!i18n.hasCjk(i18n.translate(s)), s);
    // 悬停卡里那一行整段翻
    const home = index.items.find(i => i.kind === 'page' && i.name === '主页');
    const line = i18n.translate(guide.withWhen('主页', home.when));
    assert.ok(!i18n.hasCjk(line) && /When to use/.test(line), line);
  } finally { i18n.setLanguage(before); }
});

test('上一轮留下的三处：公司版左栏叫 Token；生成器不再漏扫设置菜单项；已在那一页时点「去试试」有提示', () => {
  const token = index.items.find(i => i.kind === 'page' && i.steps[0].click === '#btn-rail-accounts');
  assert.equal(token.name, 'Token');
  assert.ok(token.when);
  const menuIds = index.items.filter(i => i.kind === 'menu').map(i => i.steps[0].click);
  for (const id of ['#options-feedback-mine', '#options-join-group', '#options-rail-wide']) assert.ok(menuIds.includes(id), id);
  assert.match(read('renderer/feature-search.js'), /你已经在「\$\{displayName\(document, item\)\}」了/);
});

test('英文版审查 P1：Token 页显示左栏实际名字、搜「账号」「登录」能找到；会话里点「主页」不误报已在主页；旧弹窗迟到的 close 不动新弹窗', () => {
  const token = index.items.find(i => i.steps[0].click === '#btn-rail-accounts');
  const fake = label => ({ querySelector: sel => (sel === token.labelFrom && label ? { textContent: label } : null), getElementById: () => null });
  assert.equal(search.displayName(fake('Token'), token), 'Token', '公司版');
  assert.equal(search.displayName(fake('账号'), token), '账号', '非公司版左栏仍叫账号');
  assert.equal(search.displayName(fake(''), token), 'Token', '读不到按钮时用索引名');
  for (const q of ['账号', '登录', 'token']) assert.equal(search.searchFeatures(q, index.items)[0].steps[0].click, '#btn-rail-accounts', q);
  // 主页按钮标着当前页，但主区在会话里（没有 home-active）→ 不算已在主页
  const home = index.items.find(i => i.kind === 'page' && i.name === '主页');
  const doc = homeActive => ({
    querySelector: sel => (sel === '#btn-home' ? { getAttribute: k => (k === 'aria-current' ? 'page' : null), classList: { contains: () => false } } : null),
    getElementById: id => (id === 'terminal-panel' ? { classList: { contains: c => c === 'home-active' && homeActive } } : null),
  });
  assert.equal(search.alreadyOn(doc(false), home), false, '在会话里');
  assert.equal(search.alreadyOn(doc(true), home), true, '真在主页');
  assert.match(read('renderer/feature-guide.js'), /self\.remove\(\);[\s\S]{0,200}if \(dialog !== self\) return;/);
});

test('公开版说明书不提成员专属入口「一键入群」，2.4、2.7 与第 4、5 节口径一致（负责人 12-12 定）', () => {
  const pub = path.join(ROOT, 'core/help-ask/manual-public.md');
  if (fs.existsSync(pub)) assert.ok(!/一键入群/.test(fs.readFileSync(pub, 'utf8')));
  const member = path.join(ROOT, 'core/help-ask/manual-member.md');
  if (fs.existsSync(member)) assert.ok(/一键入群/.test(fs.readFileSync(member, 'utf8')), '成员版照旧列出');
});
