'use strict';
// Issue #31：更新日志每条后面的「去看看 / 怎么用」。纯函数 + 随程序发的真实数据（功能索引、更新日志），不起界面。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { featureFor, askQuestion, subjectOf } = require('../renderer/whats-new-links');
const items = require('../core/help-ask/feature-index.json').items;

test('只看说明的主语（冒号前标题或开头几个字），「会议室」不被「会议」抢走', () => {
  assert.equal(featureFor('一键反馈默认直通公司内源项目 Issue', items)?.name, '一键反馈');
  assert.equal(featureFor('会议室：成就提示不再挡住页签', items)?.name, '会议室');
  assert.equal(featureFor('会议：发言人按声音高低标男女', items)?.name, '会议');
  assert.equal(featureFor('优化主题菜单「主页背景」按钮', items)?.name, '主题');
  assert.equal(subjectOf('会议页新增「实时字幕（英→中）」：录制中'), '会议页新增「实时字幕」', '括号里的说明不算主语');
});

test('复审报出的张冠李戴都不再给链接（宁可不给也不给错）', () => {
  // 句尾附带列举、括号说明、「个人助手」里的「个人」、主语是主页改版——都不配「去看看」
  assert.equal(featureFor('蒸馏自己：分身页一键把本人聊天蒸馏成本机画像，应用到助理、分身、桌宠、社区、PPT', items), null);
  assert.equal(featureFor('用 /welink 连上 WeLink 个人助手后，手机上也能问', items), null);
  assert.equal(featureFor('启动中心所有工具都能手动选权限模式；后台会话（组队、群聊、助理、会议）不受影响', items), null);
  assert.equal(featureFor('界面简化：主页改为背景图加两大入口；会话侧栏改为会话/助理切换', items), null);
});

test('泛词、英文前缀不拿来匹配；没提到功能时不硬配', () => {
  assert.equal(featureFor('修复 CodeAgent 会话一直判为未就绪、消息发不出', items), null);
  assert.equal(featureFor('Hub 重启后历史里不再残留报错', items), null);
  assert.equal(featureFor('设置里多了一个开关', items), null);
  assert.equal(featureFor('会话栏右边界可以用鼠标拖动调宽', items), null);
  assert.equal(featureFor('', items), null);
  assert.equal(featureFor('一键反馈', []), null);
});

// 原文含成员版条目，公开版按 public-target.json drop 掉这份数据，这条随之跳过（公开版日志本就过滤过）。
const FROZEN_NOTES = path.join(__dirname, 'fixtures', 'whats-new-links-5.6.154-178.json');
test('v5.6.154–v5.6.178（复审时最近 25 版）逐条的「去看看」映射（改匹配规则或功能索引时这里会变，逐条核对过再更新）', { skip: !fs.existsSync(FROZEN_NOTES) && '公开版不带成员版更新日志原文' }, () => {
  // 固定版本段，不用「最近 N 条」。12-05：更新日志只留最近 60 版（release-history.js MAX_ENTRIES），这段会被轮换掉，
  // 所以原文冻结在 fixtures 里（取自 v5.6.178 发版时的 release-history.json），映射规则照旧逐条核对。
  const fixed = require(FROZEN_NOTES).entries;
  assert.equal(fixed.length, 25);
  const got = fixed.flatMap(e => e.notes.map((n, i) => [`${e.version}#${i}`, featureFor(n, items)?.name || null])).filter(([, name]) => name);
  assert.deepEqual(got, [
    ['5.6.178#0', '主题'], ['5.6.177#0', '一键反馈'], ['5.6.175#0', '社区'], ['5.6.174#0', '社区'],
    ['5.6.172#0', '会议'], ['5.6.172#1', '会议'], ['5.6.168#0', '会议'], ['5.6.168#1', '会议'], ['5.6.168#2', '会议'], ['5.6.168#3', '会议'],
    ['5.6.164#0', '社区'], ['5.6.163#0', '会议'], ['5.6.160#0', '社区'], ['5.6.157#3', '会议'], ['5.6.156#3', '会议室'],
  ]);
});

test('「怎么用」的问题带上版本号和原文，交给问问 Hub', () => {
  assert.equal(askQuestion('5.6.178', ' 会话栏可以拖动调宽 '), 'v5.6.178 更新了这一条，怎么找到、怎么用？「会话栏可以拖动调宽」');
});

test('更新日志弹窗：两个按钮、可用性过滤、离开不算看完、打开时收起角落提示；入口写明「新功能怎么用」', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/whats-new.js'), 'utf8');
  assert.match(src, /data-wn="go"/);
  assert.match(src, /data-wn="ask"/);
  assert.match(src, /__hubHelpAsk\?\.ask\(/);
  assert.match(src, /runFeature\(item/);
  assert.match(src, /availability\(document, window, found\)/, '不可用的入口不给「去看看」');
  assert.match(src, /if \(!keepUnread\) clearUnread\(\)/, '从「去看看 / 怎么用」离开不算看完');
  assert.match(src, /retireNotice\(\); \/\/ 打开更新日志时/, '打开更新日志时收起右下角提示');
  assert.equal((src.match(/新功能怎么用/g) || []).length, 2, 'banner and corner notice');
  assert.doesNotMatch(src, /showModal\(\)[\s\S]*showModal\(\)/, '没有新增弹窗');
});

test('说明书和功能索引不早于 v5.6.178，带「近期新功能在哪、怎么用」（发版改版本号时不卡测试，发版前重跑生成器即可）', () => {
  const { compareVersions } = require('../core/app-update/manifest');
  // 公开版生成时裁掉了成员版说明书（public-target.json 的 drop），公开树里只验公开版那份；成员仓库两份都验。
  const manuals = ['manual-member.md', 'manual-public.md'].map(name => path.join(__dirname, '../core/help-ask', name)).filter(file => fs.existsSync(file));
  assert.ok(manuals.some(file => file.endsWith('manual-public.md')), '公开版说明书必须存在');
  for (const file of manuals) {
    const manual = fs.readFileSync(file, 'utf8');
    const built = /版本 v(\d+\.\d+\.\d+)/.exec(manual)?.[1];
    assert.ok(built && compareVersions(built, '5.6.178') >= 0, path.basename(file) + ' version ' + built);
    for (const word of ['本版新功能', '定时发送…', '「定时发送任务」', '「收集与忽略」页签', '→「主页背景」']) assert.ok(manual.includes(word), path.basename(file) + ': ' + word);
  }
  const names = items.map(i => i.name);
  for (const name of ['社区', 'WeLink 公共黑板']) assert.ok(names.includes(name), name);
  assert.ok(!names.some(n => /\bBeta\b/i.test(n)), '功能索引不得出现 Beta');
});
