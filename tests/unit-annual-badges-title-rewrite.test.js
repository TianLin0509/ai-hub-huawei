'use strict';
// 年度徽章模型故事头衔误拒回归：收窄泛称/事务「负责人」+ 提示词约束 + 命中头衔时定向单次重写
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixture } = require('./fixtures/annual-badges');
const { createBadgesHandler } = require('../main/ipc/annual-badges');
const { parse } = require('../core/company-assistant/annual-badges-model');
const { analyze, hasTitle } = require('../core/company-assistant/annual-badges');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-title-fix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return fixture(root);
}

function answer() {
  return {
    people: Array.from({ length: 10 }, (_, i) => ({ i: i + 1, tag: '核对搭子', story: '你出题，我找答案。' })),
    self: {
      heading: '我喜欢问清目标', obs: '我习惯追问预期。', strength: '确认共同目标',
      basis: '讨论前先确认要解决的问题。', better: '约好反馈时间', advice: '我明天下午发给你。',
    },
  };
}

async function job(service, chat) {
  const invoke = createBadgesHandler(service, () => true, undefined, chat);
  const { ticket } = await invoke({ action: 'open' }, {});
  return (action, codeAgent = true) => invoke({ action, ticket, codeAgent }, {});
}

test('badge-title.1 故事与自评中的「项目负责人/任务负责人/负责牵头」不再误拒，但组织头衔与真实职级仍严拦', () => {
  const list = answer().people.map((_, i) => ({ i }));
  // 应放行的事务/交付物负责人与协作句式（旧代码对含「负责人」的句子必误拒失败）
  for (const okStory of [
    '你俩分别当起项目负责人，互相把进度盯得很紧。',
    '遇到复杂接口就一起负责牵头，先把边界核对清楚。',
    '他成了这次测试的负责人，总先帮你把细节核对完。',
    '你们像模块负责人一样分工补位，节奏一直很稳。',
    '版本负责人每次都提前把待办拆到当天落地。',
    '我直接和项目负责人核对进度。',
    '我总和测试的负责人核对细节。',
    '我和团队讨论后找版本负责人确认。',
  ]) {
    const a = answer();
    a.people[0].story = okStory;
    const issues = new Set();
    const res = parse(JSON.stringify(a), list, issues);
    assert.equal(res.mixed, false, '应放行故事: ' + okStory);
    assert.equal(res.people[0].local, undefined);
    assert.equal(res.people[0].story, okStory);
    assert.equal(issues.size, 0);
  }
  // 同样在自评中放行这三句正常协作表述
  for (const okSelf of [
    '我直接和项目负责人核对进度。',
    '我总和测试的负责人核对细节。',
    '我和团队讨论后找版本负责人确认。',
  ]) {
    const a = answer();
    a.self.obs = okSelf;
    const issues = new Set();
    const res = parse(JSON.stringify(a), list, issues);
    assert.equal(res.mixed, false, '应放行自评: ' + okSelf);
    assert.equal(res.self.obs, okSelf);
    assert.equal(issues.size, 0);
  }

  // 仍必须严格拦截的组织头衔、修饰词插入、泛称/裸负责人、职级、上下级、双命中及 tag 头衔（绝不放宽敏感拦截）
  for (const [field, badText, expectReason] of [
    ['story', '他是部门负责人，每次都会拍板定方向。', 'title'],
    ['story', '作为团队的负责人，总把大家带得很稳。', 'title'],
    ['story', '找 部 门 负 责 人 确认一下节奏。', 'title'],
    ['story', '总负责人每次都在关键节点把关。', 'title'],
    ['story', '项目总负责人每次都会敲定方案。', 'title'],
    ['story', '部门项目负责人拉通了全局节奏。', 'title'],
    ['story', '部门重点项目负责人总能定下节奏。', 'title'],
    ['story', '部门协同项目负责人总能定下节奏。', 'title'],
    ['story', '团队核心项目负责人牵头过评审。', 'title'],
    ['story', '团队共同项目负责人一起盯边界。', 'title'],
    ['story', '事业部项目负责人拉通了全局节奏。', 'title'],
    ['story', '他是我的重点项目负责人，经常给我派活。', 'title'],
    ['story', '相关负责人每次都会确认边界。', 'title'],
    ['story', '这个负责人每次都会确认边界。', 'title'],
    ['story', '项目负责人协同相关负责人一起推进。', 'title'],
    ['story', '项目负责人和团队核心项目负责人对齐。', 'title'],
    ['story', '他是我的项目负责人，经常给我派活。', 'title'],
    ['story', '他是我们的负责人，总带大家过方案。', 'title'],
    ['story', '每次推进都各自当负责人，把待办拆到当天落地。', 'title'],
    ['story', '项目负责人其实是P7主管。', 'title'],
    ['story', '项目负责人和你一起核对18B职级。', 'title'],
    ['story', '高级工程师总能快速定位问题。', 'title'],
    ['story', '作为上级领导，每次都提醒细节。', 'title'],
    ['story', '项目负责人和你讨论绩效考评。', 'hr'],
    ['tag', '项目负责人', 'title'],
    ['tag', '负责人', 'title'],
    ['self.obs', '我常和部门重点项目负责人确认方向。', 'title'],
    ['self.obs', '我常和团队核心项目负责人对齐目标。', 'title'],
    ['self.obs', '我会先找相关负责人确认边界。', 'title'],
    ['self.obs', '我会先和这个负责人核对节奏。', 'title'],
  ]) {
    const a = answer();
    if (field === 'story') a.people[2].story = badText;
    else if (field === 'tag') a.people[2].tag = badText;
    else if (field === 'self.obs') a.self.obs = badText;
    const issues = new Set();
    const res = parse(JSON.stringify(a), list, issues);
    if (field === 'self.obs') {
      assert.equal(res.self, null, `必须拦截 ${field}: ${badText}`);
      assert.deepEqual([...issues], [`self.obs.${expectReason}`]);
    } else {
      assert.equal(res.people[2].local, true, `必须拦截 ${field}: ${badText}`);
      assert.deepEqual([...issues], [`people.${field}.${expectReason}`]);
    }
    assert.equal(res.mixed, true);
  }

  // 姓名过滤层 annual-badges.hasTitle 保持原严苛口径不放宽
  assert.equal(hasTitle('项目负责人'), true, '姓名/别名层的 hasTitle 必须继续拦截负责人');
});

test('badge-title.2 命中头衔判据时同预算内仅对该人定向重写 1 次，重写合规即全绿不退本地文案', async t => {
  const { service } = setup(t);
  const seenCalls = [];
  const chat = async opts => {
    seenCalls.push({ messages: opts.messages, maxTokens: opts.maxTokens });
    if (seenCalls.length === 1) {
      const a = answer();
      a.people[3].story = '这位资深专家总能一针见血定位问题。'; // 命中 R2:专家
      a.people[7].tag = '项目负责人'; // tag 仍拦负责人
      return { content: JSON.stringify(a), usage: { prompt_tokens: 1800, completion_tokens: 700 } };
    }
    // 核对第 2 次小调用只携带命中的 2 位伙伴（序号 4 和 8），不带其余 8 人
    const userPayload = JSON.parse(opts.messages[1].content);
    assert.deepEqual(userPayload.待重写伙伴.map(x => x.i), [4, 8]);
    assert.equal(userPayload.待重写自评, undefined);
    assert.equal(opts.maxTokens, 1536);
    assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 45000);
    return {
      content: JSON.stringify({
        people: [
          { i: 4, tag: '排障搭子', story: '遇到棘手问题总能快速定位根因并给出思路。' },
          { i: 8, tag: '推进伙伴', story: '遇到重要事项总能一起拆解并推进落地。' },
        ],
      }),
      usage: { prompt_tokens: 400, completion_tokens: 120 },
    };
  };
  const invoke = await job(service, chat);
  const { result } = await invoke('generate');
  assert.equal(seenCalls.length, 2, '命中头衔时应且仅应触发 1 次定向重写');
  assert.match(seenCalls[0].messages[0].content, /严禁出现任何职务、职级.*负责人/, '主提示词须明确禁止职务/职级/上下级与头衔词');
  assert.equal(result.mixed, false, '重写通过后整份画像不应退回 mixed');
  assert.equal(result.people.some(p => p.local), false);
  assert.equal(result.people[3].story, '遇到棘手问题总能快速定位根因并给出思路。');
  assert.equal(result.people[7].tag, '推进伙伴');
  assert.equal(result.tokens, 3020, '总 token 应累加首次与定向重写消耗');
});

test('badge-title.3 重写仍命中头衔或重写失败时退回本地文案；非头衔敏感命中（如 hr/secret）绝不重写', async t => {
  const { service } = setup(t);

  // 1) 重写仍命中头衔：仅重写 1 次，退回该人本地文案，其余 9 人保持完整
  let calls1 = 0;
  const invoke1 = await job(service, async () => {
    calls1++;
    if (calls1 === 1) {
      const a = answer();
      a.people[1].story = '这位组长总帮着协调进度。';
      return { content: JSON.stringify(a), usage: { total_tokens: 2000 } };
    }
    return { content: JSON.stringify({ people: [{ i: 2, tag: '好搭档', story: '作为主管依然很靠谱。' }] }), usage: { total_tokens: 300 } };
  });
  const r1 = (await invoke1('generate')).result;
  assert.equal(calls1, 2, '最多只重写 1 次，绝不循环调用');
  assert.equal(r1.mixed, true);
  assert.equal(r1.people[1].local, true);
  assert.equal(r1.people[0].local, undefined);
  assert.equal(r1.tokens, 2300);

  // 2) 重写调用网络报错：不拖垮首次已通过的其余 9 人与自评
  let calls2 = 0;
  const invoke2 = await job(service, async () => {
    calls2++;
    if (calls2 === 1) {
      const a = answer();
      a.people[0].story = '这位工程师每次回复都很及时。';
      return { content: JSON.stringify(a), usage: { total_tokens: 1900 } };
    }
    throw new Error('rewrite network blip');
  });
  const r2 = (await invoke2('generate')).result;
  assert.equal(calls2, 2);
  assert.equal(r2.mixed, true);
  assert.equal(r2.people[0].local, true);
  assert.equal(r2.people[1].tag, '核对搭子');
  assert.ok(r2.self && !r2.fallback);

  // 3) 命中 hr / secret / insult 等非头衔敏感类（含与 title 双命中）：绝不触发重写（保持 1 次调用）
  for (const [tag, story] of [
    ['核对搭子', '你俩经常交流绩效和薪酬问题。'],
    ['核对搭子', '这位主管和你交流绩效和薪酬问题。'],
    ['主管', '你俩经常交流绩效和薪酬问题。'],
  ]) {
    let calls3 = 0;
    const invoke3 = await job(service, async () => {
      calls3++;
      const a = answer();
      a.people[0].tag = tag;
      a.people[0].story = story;
      return { content: JSON.stringify(a), usage: { total_tokens: 1800 } };
    });
    const r3 = (await invoke3('generate')).result;
    assert.equal(calls3, 1, `非头衔敏感命中不得触发重写: ${tag}/${story}`);
    assert.equal(r3.mixed, true);
    assert.equal(r3.people[0].local, true);
  }

  // 4) self 仅命中 title 时触发 1 次定向重写并携带我的发言样本，合规后整份恢复不退 mixed
  let calls4 = 0;
  let selfPayload;
  const invoke4 = await job(service, async opts => {
    calls4++;
    if (calls4 === 1) {
      const a = answer();
      a.self.heading = '像总工一样抠细节';
      return { content: JSON.stringify(a), usage: { total_tokens: 1800 } };
    }
    selfPayload = JSON.parse(opts.messages[1].content);
    return { content: JSON.stringify({ self: answer().self }), usage: { total_tokens: 220 } };
  });
  const r4 = (await invoke4('generate')).result;
  assert.equal(calls4, 2);
  assert.equal(selfPayload.待重写伙伴, undefined);
  assert.ok(Array.isArray(selfPayload.待重写自评?.我的发言样本) && selfPayload.待重写自评.我的发言样本.length > 0);
  assert.equal(r4.mixed, false);
  assert.deepEqual(r4.self, answer().self);
  assert.equal(r4.tokens, 2020);

  // 5) 重写返回「部门重点项目负责人」或「相关负责人」等泛称/组织头衔时，仍必须拦截并退回本地文案
  let calls5 = 0;
  const invoke5 = await job(service, async () => {
    calls5++;
    if (calls5 === 1) {
      const a = answer();
      a.people[0].story = '这位主管总帮大家盯节奏。';
      a.self.obs = '我常和这位主管对齐。';
      return { content: JSON.stringify(a), usage: { total_tokens: 1800 } };
    }
    const rwSelf = { ...answer().self, obs: '我会先找相关负责人确认边界。' };
    return {
      content: JSON.stringify({
        people: [{ i: 1, tag: '核对搭子', story: '作为部门重点项目负责人总能定下节奏。' }],
        self: rwSelf,
      }),
      usage: { total_tokens: 260 },
    };
  });
  const r5 = (await invoke5('generate')).result;
  assert.equal(calls5, 2);
  assert.equal(r5.mixed, true);
  assert.equal(r5.people[0].local, true);
  assert.equal(r5.self, null);
  assert.equal(r5.people[1].local, undefined);
});
