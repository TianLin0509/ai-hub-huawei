'use strict';
// Issue #2263：负责人写了「派工（同时开工，三线独立）」加三行「@m2：…」，标题没带【】，Hub 判成没派工，成员没收到任务。
// 现在：整行只有「派工 / 分工」（可带一对括号说明、冒号），且紧接着就是「@成员：任务」行、成员对得上，也认成派工块；
// 括号里写了「同时 / 并行」按同时开工，否则按依次。普通讨论里提到「派工」二字不算。老格式行为不变，且正式块优先。
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../core/squad-protocol');

const MEMBERS = { m2: '成员 2', m3: '成员 3', m4: '成员 4' };
const resolve = token => (MEMBERS[token] ? { memberId: token, label: MEMBERS[token] } : null);

// Issue 原文的排版（负责人回答）：标题行 + 括号说明 + 三行 @成员：任务 + 「共同边界：」续行 + 空行 + 验收要点。
// 业务内容一律换成通用示例，只保留结构。
const ISSUE_TEXT = [
  '派工（同时开工，三线独立）',
  '@m2：排查登录页——梳理表单校验与提交流程（多个入口同时打开时以哪个为准）、几种取值函数的差异，按模块统计调用点。',
  '@m3：整理日志——看两类同步入口是否区分主次，是逐条处理还是只认当前条目；顺带看清理逻辑的口径。',
  '@m4：补单测——列出单槽位状态、全局字段、数量限制、标识混用、覆盖顺序等，逐条给 file:line 与影响。',
  '共同边界：只读本地副本；不拉取远端、不改仓库文件；报告首行记录所在分支与基线提交。',
  '',
  '待成员回收后的验收要点',
  'm2 的结论必须落到具体代码行，不接受推测。',
].join('\n');

test('#2263 Issue 排版：「派工（同时开工，三线独立）」+ 三行 @ 任务，认成同时派给 3 位成员', () => {
  const plan = P.parseDispatch(ISSUE_TEXT, resolve);
  assert.ok(plan, '以前这里返回 null，成员没收到任务');
  assert.equal(plan.mode, 'parallel');
  assert.deepEqual(plan.tasks.map(t => t.memberId), ['m2', 'm3', 'm4']);
  assert.match(plan.tasks[0].task, /^排查登录页/);
  assert.match(plan.tasks[2].task, /共同边界：只读本地副本/, '续行并入上一条任务');
  assert.doesNotMatch(plan.tasks[2].task, /待成员回收后的验收要点/, '空行后的验收要点不算任务');
});

test('#2263 不带括号的其他常见写法：「派工：」「分工如下：」「**派工（依次）**」「## 派工」', () => {
  const body = '\n@m2：先查接口\n@m3：再补测试';
  for (const head of ['派工：', '分工如下：', '**派工（依次）**', '## 派工', '派工(顺序)']) {
    const plan = P.parseDispatch(head + body, resolve);
    assert.ok(plan, head);
    assert.equal(plan.mode, 'sequential', head);
    assert.equal(plan.tasks.length, 2, head);
  }
  assert.equal(P.parseDispatch('派工（并行）' + body, resolve).mode, 'parallel');
});

test('#2263 护栏：普通讨论里提到「派工」不当派工块', () => {
  const cases = [
    '这次先不派工，我自己回答。\n@m2 之前交回的结论没问题。',
    '我来分工一下：\n先看需求，再说。',
    '派工\n这一轮不需要成员参与。',
    '派工（同时）\n\n说明：下面是成员汇报\n@m2：已交回',
    '```\n派工（同时）\n@m2：示例\n```',
    '> 派工（同时）\n> @m2：引用里的示例',
    '@m2 已交回，@m3 已交回。\n@m4：还在跑',
  ];
  for (const text of cases) assert.equal(P.parseDispatch(text, resolve), null, text);
});

test('#2263 老格式行为不变：【派工·同时】【派工·依次】[派工]', () => {
  assert.equal(P.parseDispatch('【派工·同时】\n@m2：甲\n@m3：乙', resolve).mode, 'parallel');
  assert.equal(P.parseDispatch('【派工·依次】\n@m2：甲', resolve).mode, 'sequential');
  assert.equal(P.parseDispatch('[派工]\n@m2：甲', resolve).tasks.length, 1);
  // 同一段里前裸后正式：取正式块。
  const plan = P.parseDispatch('派工（同时）\n@m2：甲\n\n【派工·依次】\n@m3：乙', resolve);
  assert.deepEqual(plan.tasks.map(t => t.memberId), ['m3']);
  assert.equal(plan.mode, 'sequential');
});

test('#2263 复审 P1-1：裸标题后紧跟的是汇报或提问，不当派工块', () => {
  const cases = [
    '分工如下：\n- @m2 已完成排查，结论无误\n- @m3 已完成核查，无阻塞',
    '## 分工如下：\n- @m2：已完成排查，结论无误\n- @m3：已交回',
    '分工如下：\n@m2 路径对吗？',
    '分工如下：\n@m2：路径对吗？',
    '分工：\n@m2：还在跑',
    '派工：\n@m2：',
  ];
  for (const text of cases) assert.equal(P.parseDispatch(text, resolve), null, text);
});

test('#2263 复审 P1-2：裸标题首条对不上群成员或没传成员解析，不算派工块，也不回真值空对象', () => {
  assert.equal(P.parseDispatch('## 分工\n@前端团队：待联调', resolve), null);
  assert.equal(P.parseDispatch('## 分工\n@m2：前端渲染层'), null, '没有成员解析时裸标题不生效');
  // 同一段里先有正式块、后有裸标题：正式块优先，不被后面的裸标题覆盖。
  const plan = P.parseDispatch('【派工·同时】\n@m2：真任务\n@m3：另一件\n\n## 分工\n@m4：后续联调', resolve);
  assert.equal(plan.mode, 'parallel');
  assert.deepEqual(plan.tasks.map(t => t.memberId), ['m2', 'm3']);
  // allowBare: false 时只认正式块。
  assert.equal(P.parseDispatch('派工（同时）\n@m2：甲', resolve, { allowBare: false }), null);
  assert.equal(P.parseDispatch('【派工·同时】\n@m2：甲', resolve, { allowBare: false }).mode, 'parallel');
});

test('#2263 复审 P2-1：括号内否定词、冒号写在星号外、无括号的模式写法', () => {
  const body = '\n@m2：先查接口\n@m3：再补测试';
  const expect = {
    '派工（不同时开工）': 'sequential',
    '派工（不要同时）': 'sequential',
    '派工（非并行）': 'sequential',
    '派工（不串行，同时跑）': 'parallel',
    '**派工**：': 'sequential',
    '**派工（同时开工）**：': 'parallel',
    '**分工如下**：': 'sequential',
    '派工·同时': 'parallel',
    '派工：同时': 'parallel',
    '派工 - 并行': 'parallel',
    '派工·依次': 'sequential',
  };
  for (const [head, mode] of Object.entries(expect)) {
    const plan = P.parseDispatch(head + body, resolve);
    assert.ok(plan, head);
    assert.equal(plan.mode, mode, head);
    assert.equal(plan.tasks.length, 2, head);
  }
});
