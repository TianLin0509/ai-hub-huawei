'use strict';
// 从中文原话换算提醒时间（模型没填时间时 Hub 自己补）。现在固定为 2026-12-06（周日）14:20 北京时间。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTimeCN, cnNum } = require('../core/company-assistant/time-cn');
const TL = require('../core/company-assistant/toolloop-job');

const NOW = Date.parse('2026-12-06T14:20:00+08:00');

test('中文数字', () => {
  assert.deepEqual(['九', '十', '十一', '二十', '二十五', '两', '45'].map(cnNum), [9, 10, 11, 20, 25, 2, 45]);
});

test('常见说法换算成北京时间', () => {
  const cases = {
    明天上午九点提醒我开组会: '2026-12-07T09:00:00+08:00',
    明早9点提醒我交周报: '2026-12-07T09:00:00+08:00',
    '明天早上 9 点提醒我看周报': '2026-12-07T09:00:00+08:00',
    下午3点提醒我: '2026-12-06T15:00:00+08:00',
    十点半提醒我: null, // 今天 10:30 已过，不猜
    今晚十点半提醒我: '2026-12-06T22:30:00+08:00',
    后天下午三点一刻提醒我: '2026-12-08T15:15:00+08:00',
    半小时后提醒我喝水: '2026-12-06T14:50:00+08:00',
    '10分钟后提醒我': '2026-12-06T14:30:00+08:00',
    两个小时后提醒我: '2026-12-06T16:20:00+08:00',
    一个半小时后提醒我: '2026-12-06T15:50:00+08:00',
    周五上午十点提醒我: '2026-12-11T10:00:00+08:00',
    '下周三9:30提醒我': '2026-12-09T09:30:00+08:00',
    明天提醒我: null, // 没有钟点
    '12月8日9点提醒我': null, // 具体日期留给模型或用户
    月底提醒我报销: null,
  };
  for (const [q, want] of Object.entries(cases)) assert.equal(parseTimeCN(q, NOW), want, q);
});

test('「一点」「两点」前面没有时段词不当钟点；晚上 12 点是次日 0 点；时段词只看紧挨钟点的；「这周一」已过不猜', () => {
  const WED = Date.parse('2026-12-09T14:20:00+08:00'); // 周三
  const cases = {
    明天提醒我多喝一点水: null,
    明天早一点提醒我: null,
    明天两点提醒我: null,
    明天下午一点提醒我: '2026-12-10T13:00:00+08:00',
    晚上12点提醒我: '2026-12-10T00:00:00+08:00',
    下午12点提醒我: null, // 当天 12:00，周三 14:20 时已过
    明天下午12点提醒我: '2026-12-10T12:00:00+08:00',
    今晚12点提醒我: '2026-12-10T00:00:00+08:00',
    明早9点提醒我晚上的会: '2026-12-10T09:00:00+08:00',
    这周一上午十点提醒我: null,
    本周五上午十点提醒我: '2026-12-11T10:00:00+08:00',
    周一上午十点提醒我: '2026-12-14T10:00:00+08:00',
    晚8点提醒我: '2026-12-09T20:00:00+08:00',
  };
  for (const [q, want] of Object.entries(cases)) assert.equal(parseTimeCN(q, WED), want, q);
});

test('复核报告点到的说法：拿不准的一律不换算，能确定的按规则算对', () => {
  const MON = Date.parse('2026-12-07T09:00:00+08:00'); // 周一 09:00
  const cases = {
    // 0 点、凌晨/半夜 12 点、夜里、24 点
    今晚0点提醒我: '2026-12-08T00:00:00+08:00',
    明晚0点30分提醒我: '2026-12-09T00:30:00+08:00',
    明天凌晨12点提醒我: null,
    明天半夜12点提醒我: null,
    明天夜里1点提醒我: '2026-12-08T01:00:00+08:00',
    明天夜里2点半提醒我: '2026-12-08T02:30:00+08:00',
    明天凌晨3点提醒我: '2026-12-08T03:00:00+08:00',
    明天24点提醒我: '2026-12-09T00:00:00+08:00',
    明天24点30分提醒我: null,
    今晚12点提醒我: '2026-12-08T00:00:00+08:00',
    下午12点提醒我: '2026-12-07T12:00:00+08:00',
    // 小数、复合时长、零几分、孤立冒号
    '1.5小时后提醒我': null,
    两小时30分钟后提醒我: null,
    明天早上9点零5分提醒我: '2026-12-08T09:05:00+08:00',
    明天上午九点零五分提醒我: '2026-12-08T09:05:00+08:00',
    '明天提醒我改1:配置': null,
    '明天上午9:30提醒我': '2026-12-08T09:30:00+08:00',
    // 数字日期、多个钟点
    '2026-12-10提醒我下午3点开会': null,
    '12/10提醒我下午3点开会': null,
    '明天上午9点提醒我开会，10点提醒我发周报': null,
    // 「一点」不是钟点
    买一点水果: null,
    复盘两点问题: null,
    准备一点东西下午三点开会: null,
    // 照常换算
    一个半小时后提醒我: '2026-12-07T10:30:00+08:00',
    中午1点提醒我: '2026-12-07T13:00:00+08:00',
  };
  for (const [q, want] of Object.entries(cases)) assert.equal(parseTimeCN(q, MON), want, q);
});

test('模型没填时间（实机：把 add 写成字段、没给 at）：按原话换算后直接设上，不弹时间卡', async () => {
  const calls = [];
  let card = null;
  const tools = TL.buildTools({ feature: 'desk', hubTools: { invoke: async r => { calls.push(r); return { ok: true }; } }, callerId: 'c',
    question: '明天上午九点提醒我开组会', now: NOW, nowText: '2026-12-06 14:20（北京时间）', onMissingTime: r => { card = r; } });
  const remind = tools.find(x => x.name === 'pet_remind');
  const args = { add: true, title: '开组会', detail: '' };
  assert.equal(remind.sideEffect(args), 'action');
  const out = await remind.run(args, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments.op, 'add');
  assert.equal(calls[0].arguments.at, '2026-12-07T09:00:00+08:00');
  assert.match(out.note, /按原话换算/);
  assert.equal(card, null);
  // 同一轮模型又来一条：按内容 + 时间去重，不设第二条。
  const again = await remind.run({ op: 'add', title: '开组会', at: '2026-12-07T09:00:00' }, {});
  assert.equal(again.duplicate, true);
  assert.equal(calls.length, 1);
});

test('字段名写成 add 且值是对象或时间：展开取 op 和 at', async () => {
  for (const args of [{ add: { title: '开组会', at: '2026-12-07T09:00:00' } }, { add: '2026-12-07T09:00:00', title: '开组会' }]) {
    const calls = [];
    const tools = TL.buildTools({ feature: 'desk', hubTools: { invoke: async r => { calls.push(r); return { ok: true }; } }, callerId: 'c', question: '提醒我开组会', now: NOW });
    await tools.find(x => x.name === 'pet_remind').run(args, {});
    assert.equal(calls[0].arguments.op, 'add', JSON.stringify(args));
    assert.equal(calls[0].arguments.at, '2026-12-07T09:00:00');
    assert.equal(calls[0].arguments.title, '开组会');
  }
});
