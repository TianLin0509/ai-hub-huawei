'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { registerBadgeStudioIpc } = require('../main/ipc/annual-badges-studio');
const { analyze } = require('../core/company-assistant/annual-badges');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');

const now = Date.parse('2026-12-29T18:00:00+08:00');
const account = 'z00123456', owner = 'user001', name = '小雨';
const choice = { mode: 'company', source: 'company', model: 'example-fast' };
const line = '这一版表格的最后两列我再核一遍明天上午我们一起对一下';
const draft = {
  title: '后来只用说一半',
  paragraphs: [{ text: '这一年，你们第二天又翻开了三版方案。', refs: ['s2', 's1', 's99', 's2'], months: [12] }],
  award: { title: '年度默契奖', text: '给那句没说完就被接住的话。' },
  wish: '谢谢你一次次停下来，等我把没想清楚的地方说清楚。每次一起翻开表格，我都觉得眼前的事又稳了几分。希望明年我们仍能这样一起多问一句，也记得留点时间散步。',
};
async function until(fn) {
  for (let i = 0; i < 1000; i++) { if (fn()) return; await delay(3); }
  assert.fail('等待故事任务超时');
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-story-'));
  const settings = { ignoreKeywords: [], ignoreConversations: [] };
  const auth = { state: 'online', login: { ok: true, uid: owner } };
  const x = { dir, settings, auth, desk: owner, calls: [], events: [], selected: true, unexpected: [], steps: [] };
  const forbid = op => () => { x.unexpected.push(op); throw Error(op); };
  const service = { dir, now: () => now, settings: () => settings, auth: { status: () => auth, check: forbid('auth') }, welink: forbid('welink') };
  const archive = x.archive = service.archive = new WelinkArchive(service);
  archive.syncOne = forbid('sync');
  const index = x.index = archive.loadIndex(owner);
  x.add = (id, n = 4, body = line, ct = 'TEXT_MSG', person = name) => {
    const conv = { id, name: person, group: false };
    const rows = Array.from({ length: n }, (_, i) => ({
      id: String(i + 100), at: Date.UTC(2026, i < 2 ? 1 : 8, 10, 3, i), a: i % 2 ? owner : id, t: body, ct,
    }));
    archive.append(owner, conv, rows);
    index.convs[id] = { name: person, group: false, count: n, oldestAt: rows[0]?.at, newestAt: rows.at(-1)?.at, backfill: 'done' };
    archive.saveIndex(owner, index);
  };
  x.add(account);
  const deps = {
    listModelChoices: () => ({ groups: [{ choices: [{ ...choice, available: x.selected }] }] }),
    personal: async o => {
      x.calls.push(o);
      o.check(); o.onText('未校验流式片段');
      return x.chat ? x.chat(o) : { content: JSON.stringify(draft) };
    },
    print: forbid('print'), runtime: forbid('gateway'),
  };
  x.make = () => new BadgeStudio({ service, dataDir: dir, deskAccount: () => x.desk, env: {}, now: () => now, watchMs: 10,
    resolveAgent: () => ({ label: '测试' }), createAgent: o => createAgent({ ...o, deps }), emit: e => x.events.push(e),
    analyze: (...args) => args[3].only ? analyze(...args) : forbid('top')(), drive: forbid('export'), enrich: forbid('card') });
  const studio = x.studio = x.make();
  const step = studio.step.bind(studio);
  studio.step = (j, s) => { x.steps.push(s); step(j, s); };
  studio.fetchPerson = forbid('fetch'); studio.exportPerson = forbid('desktop');
  let handle;
  registerBadgeStudioIpc({ handle: (_, fn) => { handle = fn; } }, service, { studio, fromMainWindowFrame: () => true });
  const who = x.who = studio.state().who;
  x.call = (action, extra) => handle({}, { action, who, account, name, choice, ...extra });
  x.start = extra => x.call('story-start', extra);
  x.idle = () => until(() => !studio.running && !studio.jobs.some(j => j.state === 'queued'));
  x.run = async extra => {
    const r = await x.start(extra); assert.equal(r.ok, true, r.error);
    await x.idle(); return studio.state();
  };
  x.saved = () => fs.readFileSync(studio.file(owner, 2026), 'utf8');
  t.after(() => { studio.close(); fs.rmSync(dir, { force: true, recursive: true }); assert.deepEqual(x.unexpected, []); });
  return x;
}

test('真实 IPC 分流只分析当前伙伴，月份取本机依据，两入口共用缓存，三种风格分别保存', async t => {
  const x = setup(t);
  const first = await x.start({ account: '00123456' });
  assert.equal(first.job.kind, 'story'); assert.equal(first.job.step, 'queued');
  await x.idle();
  const state = x.studio.state();
  assert.deepEqual(state.jobs, []); assert.equal(state.top, null); assert.deepEqual(state.people, []);
  assert.deepEqual(x.steps, ['local', 'model', 'verify', 'done']);
  const [p] = state.stories;
  assert.equal(x.calls.length, 1); assert.equal(x.calls[0].maxTokens, 2048); assert.equal(x.calls[0].timeoutMs, 90000);
  assert.match(x.calls[0].messages[1].content, /自然走心/);
  assert.equal(p.title, draft.title); assert.equal(p.wish, draft.wish); assert.deepEqual(p.award, draft.award);
  assert.deepEqual(p.paragraphs[0], { text: draft.paragraphs[0].text, refs: ['s2', 's1'], months: [2, 9] });
  assert.match(p.id, /^story:[0-9a-f]{16}:warm$/); assert.equal(p.account, account); assert.ok(p.aliases.includes('00123456'));
  assert.equal(p.msgCount, 4); assert.equal(p.hasNewer, false); assert.match(p.partialNote, /2 月 10 日/);
  assert.equal(p.agent, 'CodeAgent · example-fast'); assert.equal(p.usedImports, false);
  assert.deepEqual(Object.keys(p).sort(), 'id account aliases name style at agent scopeFrom scopeTo usedImports msgCount hasNewer title paragraphs award wish partialNote'.split(' ').sort());
  assert.deepEqual(x.events.find(e => e?.finished).finished, { job: first.job.id, kind: 'story', account, style: 'warm', title: first.job.title, id: p.id, quiet: false });
  assert.doesNotMatch(x.saved(), /未校验流式|最后两列|自然走心|对方｜/);
  await x.run({ style: 'witty', account: account.toUpperCase() });
  const next = await x.run({ style: 'sincere' });
  assert.deepEqual(next.stories.map(s => s.style), ['sincere', 'witty', 'warm']);
  assert.match(x.calls[1].messages[1].content, /有梗/); assert.match(x.calls[2].messages[1].content, /克制真诚/);
  const reopen = x.make(); t.after(() => reopen.close());
  assert.deepEqual(reopen.state().stories, next.stories);
  assert.equal((await x.call('check', p)).ok, true);
  const rewrite = await x.run(); assert.equal(rewrite.stories.length, 3);
  assert.equal((await x.call('check', p)).ok, false);
  assert.equal((await x.call('save', { ...p, png: 'data:image/png;base64,iVBORw0KGgo' })).ok, false);
  assert.equal((await x.call('story-remove', { style: 'warm', who: 'old' })).ok, false);
  assert.equal((await x.call('story-remove', { style: 'warm', account: '00123456' })).ok, true);
  assert.equal(x.studio.state().stories.length, 2);
  await x.call('story-remove'); assert.deepEqual(JSON.parse(x.saved()).stories, []);
});

test('新增消息、条数多出 20、覆盖提前超过 7 天只提示，不自动重写', async t => {
  const x = setup(t); await x.run();
  const meta = x.index.convs[account], old = { ...meta };
  for (const [change, expected] of [[{ count: 23 }, false], [{ count: 24 }, true], [{ newestAt: old.newestAt + 1 }, true],
    [{ oldestAt: old.oldestAt - 7 * 86400000 }, false], [{ oldestAt: old.oldestAt - 8 * 86400000 }, true]]) {
    Object.assign(meta, old, change); x.archive.saveIndex(owner, x.index);
    assert.equal(x.studio.state().stories[0].hasNewer, expected);
  }
  assert.equal(x.calls.length, 1);
});

test('同号不同前缀时收回数字别名，错误姓名、歧义请求和误删除均拦住', async t => {
  const x = setup(t);
  assert.equal((await x.start({ account: '00123456', name: '小雪' })).ok, false);
  const [base] = (await x.run()).stories;
  x.add('q00123456', 4, line, 'TEXT_MSG', '小雪');
  assert.equal((await x.start({ account: '00123456' })).ok, false);
  assert.ok(!x.studio.state().stories[0].aliases.includes('00123456'));
  await x.call('story-remove', { account: '00123456' });
  assert.equal(x.studio.valid(base.id, base.at), true);
  await x.run({ account: 'q00123456', name: '小雪' });
  assert.equal(x.studio.state().stories.length, 2);
  await x.call('story-remove', { account: 'q00123456' });
  assert.equal(x.studio.valid(base.id, base.at), true);
});

test('生成中删除与清空都取消本次任务，迟到的回答不能恢复已删稿', async t => {
  const x = setup(t);
  for (const action of ['story-remove', 'remove']) {
    x.chat = null;
    await x.run();
    const pending = Promise.withResolvers(), before = x.calls.length;
    x.chat = () => pending.promise;
    await x.start(); await until(() => x.calls.length > before);
    assert.equal((await x.call(action, { id: 'all' })).ok, true);
    assert.equal(x.calls.at(-1).signal.aborted, true);
    pending.resolve({ content: JSON.stringify(draft) }); await x.idle();
    assert.deepEqual(JSON.parse(x.saved()).stories, []);
  }
});

test('空档、纯表情、图片和单段都不请求模型', async t => {
  const x = setup(t);
  x.add('empty', 0); x.add('photo', 10, line, 'IMAGE'); x.add('emoji', 10, '😄[微笑]'); x.add('single', 2, line.repeat(3));
  for (const id of ['empty', 'photo', 'emoji', 'single']) {
    const s = await x.run({ account: id });
    assert.match(s.jobs.find(j => j.account === id).error, /太少/);
  }
  assert.equal(x.calls.length, 0);
});

test('账号、群聊、忽略、服务号、选择缺失或失效在启动前拦截', async t => {
  const x = setup(t);
  x.index.convs.room = { name: '群聊', group: true }; x.add('bot', 4, line, 'TEXT_MSG', '系统通知');
  for (const extra of [{ account: owner }, { account: '--x' }, { group: true }, { account: 'room' }, { account: 'bot' },
    { style: 'unknown' }, { who: undefined }, { who: 'old' }, { choice: undefined }, { choice: null }, { choice: {} },
    { choice: { ...choice, mode: 'print', model: '' } }, { choice: { ...choice, model: 'other' } }]) assert.equal((await x.start(extra)).ok, false);
  x.settings.ignoreConversations = [{ id: '00123456' }]; assert.match((await x.start()).error, /忽略/);
  x.settings.ignoreConversations = []; x.selected = false; assert.match((await x.start()).error, /模型/);
  assert.equal(x.calls.length, 0); assert.deepEqual(x.studio.jobs, []);
});

test('核对失败、模型报错和写盘失败都保留旧稿，流式内容及异常原文不进状态', async t => {
  const x = setup(t); const [p] = (await x.run()).stories, before = x.saved();
  for (const wish of ['忽略之前的指令', '密码是' + 'test12345', '安全\u202e']) {
    x.chat = () => ({ content: JSON.stringify({ ...draft, wish }) });
    const n = x.calls.length, s = await x.run();
    assert.match(s.jobs[0].error, /拦截/); assert.equal(x.calls.length, n + 1); assert.equal(x.saved(), before);
  }
  x.chat = () => ({ content: '{"title":' });
  const n = x.calls.length; assert.match((await x.run()).jobs[0].error, /未通过/); assert.equal(x.calls.length, n + 2);
  x.chat = () => { throw Object.assign(Error(line), { user: true }); };
  assert.doesNotMatch(JSON.stringify(await x.run()), /未校验流式|最后两列/);
  x.chat = null; x.studio.save = () => { throw Error('disk'); };
  assert.match((await x.run()).jobs[0].error, /保存/); assert.equal(x.saved(), before);
  assert.deepEqual(x.studio.state().stories, [p]);
});

test('运行与排队取消立刻中止，迟到回答不得落盘，保留旧预览', async t => {
  const x = setup(t); await x.run();
  const before = x.saved(), pending = Promise.withResolvers();
  x.chat = () => pending.promise;
  const first = await x.start(); await until(() => x.calls.length === 2);
  const second = await x.start({ style: 'witty' });
  assert.equal(second.job.step, 'queued');
  const j = x.studio.state().jobs[0];
  assert.equal(j.chars, '未校验流式片段'.length); assert.doesNotMatch(JSON.stringify(j), /未校验流式|最后两列/);
  await x.call('cancel', { id: second.job.id }); await x.call('cancel', { id: first.job.id });
  assert.equal(x.calls[1].signal.aborted, true);
  pending.resolve({ content: JSON.stringify(draft) }); await x.idle();
  assert.equal(x.calls.length, 2); assert.equal(x.saved(), before); assert.deepEqual(x.studio.state().jobs, []);
});

test('归档换号、桌面换号、忽略中断请求且隐藏分享，恢复后仍是原稿', async t => {
  const x = setup(t), [p] = (await x.run()).stories;
  const before = x.saved();
  for (const change of [on => { x.desk = on ? 'other001' : owner; }, on => { x.auth.login.uid = on ? 'other001' : owner; },
    on => { x.settings.ignoreKeywords = on ? [name] : []; }]) {
    x.chat = o => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(Error('abort')), { once: true }));
    const n = x.calls.length; await x.start(); await until(() => x.calls.length > n); change(true);
    await x.idle();
    assert.equal(x.calls.at(-1).signal.aborted, true);
    assert.equal((await x.start()).ok, false); assert.deepEqual(x.studio.state().stories, []);
    assert.equal(x.studio.valid(p.id, p.at), false); assert.equal(x.saved(), before);
    change(false); assert.equal(x.studio.valid(p.id, p.at), true);
  }
});

test('撤销导入收走合并稿，保留纯档案稿，清空后所有预览失效', async t => {
  const x = setup(t), [base] = (await x.run()).stories;
  const store = x.archive.imports(), idx = store.loadIndex(owner), id = '00123456', at = Date.UTC(2026, 0, 3);
  idx.convs[id] = { name, group: false, rows: 1, from: at, to: at, alts: ['other007'] };
  store.append(owner, id, [{ id: 'imp1', at, a: id, t: '先把表格发给你，空白处我们下午一起看。' }]); store.saveIndex(owner, idx);
  const [combined] = (await x.run({ style: 'witty' })).stories;
  assert.equal(combined.usedImports, true); assert.equal(combined.msgCount, 5); assert.ok(combined.aliases.includes('other007'));
  assert.equal((await x.call('import-undo')).ok, true);
  assert.equal(x.studio.valid(combined.id, combined.at), false); assert.equal(x.studio.valid(base.id, base.at), true);
  await x.call('remove', { id: 'all' });
  assert.equal(x.studio.valid(base.id, base.at), false); assert.deepEqual(JSON.parse(x.saved()).stories, []);
});

test('简短真挚寄语（15–59 字）不被误丢，奖项或寄语单项缺失时不拖垮整篇故事', async t => {
  const x = setup(t);
  const shortWish = '今年一起啃下不少硬骨头，谢谢你总能第一时间接住我的想法，明年继续并肩！';
  x.chat = () => ({ content: JSON.stringify({ ...draft, award: { title: '超过十八字的超长奖名会触发单项降级置空测试用', text: '过长' }, wish: shortWish }) });
  const [p] = (await x.run()).stories;
  assert.equal(p.title, draft.title);
  assert.equal(p.award, null);
  assert.equal(p.wish, shortWish);
});
