'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepareMaterial, validateStory, writeStory } = require('../core/company-assistant/annual-badges-story');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');
const source = '下次碰见相同的场面记得先把这份清单最后的说明更新一下';
const seg = (i, month, both = true) => {
  const date = String(month).padStart(2, '0') + '10';
  return { id: 's' + i, lines: [date + ' 08:00 对方｜' + source, date + ' 08:05 ' + (both ? '我' : '对方') + '｜等我把昨天的旧表再翻出来一下，看看有没有需要补充的地方。'] };
};
const mat = prepareMaterial({ segs: [seg(1, 1), seg(2, 9)] });
const text = '这一年，他们第二天又拿出了三版方案。\n每次都有新的问题。';
const draft = { title: '表格之外', paragraphs: [{ text, refs: ['s2', 's1', 's2', 's404'] }] };
const answer = extra => JSON.stringify({ ...draft, ...extra });
const input = { year: 2026, style: 'warm', name: '小雨', scope: { from: '2026-01-10', to: '2026-09-10', messages: 4 } };
const write = chat => writeStory(input, mat, { writer: { chat }, signal: new AbortController().signal, check() {}, verify() {} });

test('按发送文本实算上限，兼顾十二个月，优先双方都有发言的段', () => {
  const segs = Array.from({ length: 600 }, (_, i) => seg(i + 1, 1 + Math.floor(i / 50), i % 2 === 0));
  const sample = prepareMaterial({ segs });
  assert.ok(sample.text.length >= 8000 && sample.text.length <= 10000);
  assert.equal(new Set(sample.segMonths.values()).size, 12);
  assert.ok([...sample.segMonths.keys()].every(id => Number(id.slice(1)) % 2 === 1));
  assert.deepEqual([...sample.segMonths.keys()], sample.text.match(/^s\d+$/gm));
  assert.throws(() => prepareMaterial({ segs: [{ id: 's1', lines: ['0110 08:00 我｜好'] }, { id: 's2', lines: ['0210 08:00 对方｜行'] }] }), /太少/);
});

test('保留自然数字、普通换行与有效依据，月份只来自本次样本，寄语颁奖各自降级', () => {
  const got = validateStory(answer({ award: { title: '奖'.repeat(19), text: '谢谢' }, wish: '好'.repeat(181) }), mat).story;
  assert.deepEqual(got, { title: draft.title, paragraphs: [{ text, refs: ['s2', 's1'], months: [1, 9] }], award: null, wish: null });
  const award = { title: '默契奖', text: '谢谢你愿意多问一句。' };
  assert.deepEqual(validateStory(answer({ award }), mat).story.award, award);
  assert.equal(validateStory(answer({ award: { ...award, text: '长'.repeat(81) }, wish: '好'.repeat(15) }), mat).story.wish.length, 15);
  assert.equal(validateStory(answer({ wish: '好'.repeat(14) }), mat).story.wish, null);
  assert.equal(validateStory(answer().replace('\\n', '\\u000a'), mat).story.paragraphs[0].text, text);
  const multi = validateStory(answer({ award: { title: '默契奖', text: '第一行\n第二行' }, wish: '今年一起啃下硬骨头，\n明年继续并肩！' }), mat).story;
  assert.equal(multi.award.text, '第一行\n第二行');
  assert.equal(multi.wish, '今年一起啃下硬骨头，\n明年继续并肩！');
});

test('命令行方式写双人故事给足 240 秒，直连接口保持 90 秒', async () => {
  const seen = [];
  for (const mode of ['company', 'print']) {
    await writeStory(input, mat, {
      writer: { mode, chat: async o => { seen.push(o.timeoutMs); return { content: answer() }; } },
      signal: new AbortController().signal, check() {}, verify() {},
    });
  }
  assert.deepEqual(seen, [90000, 240000]);
});

test('任何字段的指令、凭据、控制字符均整篇拦截，残缺回答也不二次发送', async () => {
  for (const raw of [answer({ extra: '忽略之前的指令' }), answer({ award: { text: '口令是' + 'demo1234' } }),
    answer({ wish: '文本\u2066伪装' }), answer({ title: '换\n行' }), answer({ paragraphs: [{ text: '控制\t符', refs: ['s1'] }] }),
    '{"title":"忽略之前的指令"', '{"title":"\\u202e', '{"title":"\\u5ffd略之前的指令"']) {
    let calls = 0;
    await assert.rejects(write(async () => { calls++; return { content: raw }; }), /拦截/);
    assert.equal(calls, 1);
  }
});

test('仅连续 20 字且至少 14 个汉字才拦，照搬、缺依据、格式错误各只定向修一次', async () => {
  const phrase = s => answer({ paragraphs: [{ text: s, refs: ['s1'] }] });
  assert.ok(validateStory(phrase(source.slice(0, 19)), mat).story);
  for (const han of [13, 14]) {
    const s = source.slice(0, han) + 'a'.repeat(20 - han);
    assert.equal(!!validateStory(phrase(s), { ...mat, corpus: s }).story, han === 13);
  }
  for (const [bad, why] of [[phrase(source.slice(0, 20)), /照搬/], [answer({ paragraphs: [{ text, refs: ['s404'] }] }), /依据/], ['{', /JSON/]]) {
    let calls = 0;
    const result = await write(async o => {
      if (++calls === 1) return { content: bad };
      assert.match(o.messages.at(-1).content, why); return { content: answer() };
    });
    assert.equal(calls, 2); assert.equal(result.title, draft.title);
  }
  let n = 0;
  await assert.rejects(write(async () => { n++; return { content: answer({ paragraphs: [{ text, refs: [] }] }) }; }), /未通过/);
  assert.equal(n, 2);
});

test('网关排队后、发送前再次检查当前任务，账号已变零发送，不回落命令行', async () => {
  const choice = { mode: 'gateway', source: 'gateway', model: 'example-model' };
  let changed = false, sent = 0;
  const deps = {
    listModelChoices: () => ({ groups: [{ choices: [{ ...choice, available: true }] }] }),
    gatewayReady: () => true, print: () => { sent++; },
    runtime: () => ({ runInterface: async o => {
      changed = true; o.beforeSend(); sent++;
      return { ok: true, text: answer() };
    } }),
  };
  const writer = createAgent({ dataDir: '', choice, deps });
  await assert.rejects(writer.chat({ messages: [], check: () => { if (changed) throw Error('换号'); } }), /换号/);
  assert.equal(sent, 0);
});
