'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { registerBadgeStudioIpc } = require('../main/ipc/annual-badges-studio');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');
const M = require('../core/company-assistant/annual-badges-merits');

const owner = 'user001', a = 'peerAlpha', b = 'peerBeta';
const now = Date.parse('2028-01-03T09:00:00+08:00'); // 一月回顾上一年
const choice = { mode: 'company', source: 'company', model: 'example-fast' };
const print = { ...choice, mode: 'print' };
const original = '上周我复现导出失败后逐一对比了不同机型上的原始日志并且整理出最小复现条件';
const work = [original + '，请小雨和小晴对照一下。我还单独标出了导出窗口打开失败的时间点和对应的告警信息。',
  '我把定位步骤拆成了三个独立脚本，并向小雪和旧称甲说明了先后顺序以及常见报错的含义。每份脚本附带输入输出样例和复查方法。',
  '我整理了联调回归需要的机型清单和验证顺序，和大家确认了负责验证的同学及交付时间。'];
const draft = () => ({
  summary: '今年我把精力放在跨机型问题定位、重复咨询的处理和团队协作上。通过对照设备日志缩小排查范围，也把常见问题的排查顺序整理成可复用的脚本，帮助参与联调的同事明确下一步该验证哪些设备。后续的上线进度和效果仍需结合版本记录确认。',
  items: ['breakthrough', 'expertise', 'enablement'].map((category, i) => ({
    category, title: ['复现导出异常', '整理诊断脚本', '协助拆分验证任务'][i],
    context: '联调中有多个设备需要验证。', action: ['我对照多台设备的日志定位异常。', '我整理并讲解了排查顺序。', '我协助确认验证分工。'][i],
    evidence: '记录中见于推进过程，最终落地结果待本人核实', verifyNote: '核实修复版本与回归结果。',
    refs: [['1:s2', '1:s1', '1:s2', '1:s90'], ['1:s2'], ['2:s1']][i], months: [12],
  })),
});
const reply = (value = draft()) => ({ content: JSON.stringify(value) });
async function until(fn) {
  for (let i = 0; i < 800; i++) { if (fn()) return; await delay(5); }
  assert.fail('等待整理任务超时');
}

function setup(t, { imported = false, sparse = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-merits-'));
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'hidden', name: '已忽略' }] };
  const auth = { state: 'online', login: { ok: true, uid: owner } };
  const x = { settings, auth, desk: owner, calls: [], events: [], unexpected: [], steps: [], now };
  const forbid = op => () => { x.unexpected.push(op); throw Error(op); };
  const service = { dir, now: () => x.now, settings: () => settings, auth: { status: () => auth, check: forbid('auth') },
    welink: forbid('welink'), department: forbid('department') };
  const archive = service.archive = new WelinkArchive(service);
  archive.syncOne = forbid('sync');
  const idx = archive.loadIndex(owner);
  idx.names.other = '小晴';
  x.add = (id, name, texts, group = false, fromImport = false) => {
    const rows = texts.map((text, i) => ({ id: 'row' + i, at: Date.UTC(2027, i ? 10 : 2, 10, 4), a: owner, ct: 'TEXT_MSG', t: text }));
    if (fromImport) {
      const store = archive.imports(), imp = store.loadIndex(owner);
      store.append(owner, id, rows);
      imp.convs[id] = { name, names: [name, '旧称甲'], group, rows: rows.length, from: rows[0].at, to: rows.at(-1).at };
      store.saveIndex(owner, imp);
    } else {
      archive.append(owner, { id, name, group }, rows);
      idx.convs[id] = { name, group, count: rows.length, oldestAt: rows[0].at, newestAt: rows.at(-1).at, backfill: 'done' };
      archive.saveIndex(owner, idx);
    }
  };
  x.add(a, '小雨', work.slice(0, 2));
  x.add(b, '小雪', [sparse ? '收到哈哈' : work[2]], false, imported);
  for (const [id, name] of [['room', '群聊'], [owner, '本人'], ['bot', '系统通知'], ['hidden', '已忽略']])
    x.add(id, name, [original + '排除标记'], id === 'room');
  const deps = {
    listModelChoices: () => ({ groups: [{ choices: [choice, print].map(c => ({ ...c, available: true })) }] }),
    personal: async o => { x.calls.push(o); o.check(); o.onText('未经核验的模型内容'); return x.chat ? x.chat(o) : reply(); },
    print: async (_, text, opts) => { x.calls.push({ ...opts, text }); return reply().content; },
    runtime: forbid('gateway'),
  };
  const studio = x.studio = new BadgeStudio({ service, dataDir: dir, deskAccount: () => x.desk, now: service.now,
    env: {}, watchMs: 10, resolveAgent: () => ({ label: '测试' }), createAgent: o => createAgent({ ...o, deps }),
    emit: e => x.events.push(e), drive: forbid('export'), enrich: forbid('enrich') });
  const step = studio.step.bind(studio);
  studio.step = (j, s) => { x.steps.push(s); step(j, s); };
  for (const op of ['fetchPerson', 'exportPerson', 'exportStart', 'backfill', 'freshen', 'scanExports']) studio[op] = forbid(op);
  let handle;
  registerBadgeStudioIpc({ handle: (_, fn) => { handle = fn; } }, service, { studio, fromMainWindowFrame: () => true });
  const who = studio.state().who;
  x.call = (action, extra) => handle({}, { action, who, choice, ...extra });
  x.start = extra => x.call('merits-start', extra);
  x.idle = () => until(() => !studio.running && !studio.jobs.some(j => j.state === 'queued'));
  x.run = async extra => {
    const r = await x.start(extra); assert.equal(r.ok, true, r.error);
    await x.idle(); return studio.state();
  };
  x.hold = async () => {
    let release;
    const pending = new Promise(resolve => { release = () => resolve(reply()); });
    x.chat = () => pending;
    const n = x.calls.length, start = await x.start();
    assert.ok(start.ok, start.error);
    await until(() => x.calls.length > n || !studio.running);
    assert.ok(x.calls.length > n, JSON.stringify(studio.state().jobs));
    return { release, id: start.job.id, signal: x.calls.at(-1).signal };
  };
  x.saved = () => JSON.parse(fs.readFileSync(studio.file(owner, 2027), 'utf8')).merits;
  t.after(() => { studio.close(); fs.rmSync(dir, { force: true, recursive: true }); assert.deepEqual(x.unexpected, []); });
  return x;
}

test('跨年 IPC 合并归档与导入，过滤非工作私聊，正文匿名，月份只取本机依据，禁止生成海报', async t => {
  const x = setup(t, { imported: true });
  const start = await x.start();
  assert.equal(start.job.title, '2027 隐形战功');
  assert.equal(start.job.step, 'queued');
  await x.idle();
  const state = await x.call('state'), p = state.merits;
  assert.ok(p, JSON.stringify([state.jobs, x.calls.at(-1)?.messages.at(2)]));
  assert.deepEqual(x.steps, ['local', 'model', 'verify', 'done']);
  assert.equal(x.calls.length, 1);
  const { messages, maxTokens, timeoutMs } = x.calls[0], prompt = messages[1].content;
  assert.equal(maxTokens, 3072); assert.equal(timeoutMs, 90000);
  assert.match(prompt, /旁听.*主导/); assert.match(prompt, /最终落地结果待本人核实/);
  assert.match(prompt, /伙伴 1/); assert.match(prompt, /伙伴 2/); assert.match(prompt, /机型清单/);
  assert.doesNotMatch(JSON.stringify(messages), /小雨|小雪|小晴|旧称甲|排除标记|peerAlpha|peerBeta/);
  assert.equal(p.id, 'merits:2027'); assert.equal(p.peerCount, 2); assert.equal(p.msgCount, 3);
  assert.equal(p.usedImports, true); assert.equal(p.hasNewer, false); assert.equal(p.summary, draft().summary);
  assert.deepEqual(p.items.map(v => v.category), ['breakthrough', 'expertise', 'enablement']);
  assert.deepEqual(p.items[0].refs, ['1:s2', '1:s1']); assert.deepEqual(p.items.map(v => v.months), [[3, 11], [11], [3]]);
  assert.ok(!('scope' in p) && !('coverage' in p));
  assert.doesNotMatch(JSON.stringify(x.saved()), /小雨|小雪|旧称甲|未经核验|最小复现条件|peerAlpha/);
  assert.deepEqual(x.events.find(e => e?.finished).finished, { job: start.job.id, kind: 'merits', title: start.job.title, id: p.id, quiet: false });
  x.studio.store = null;
  assert.deepEqual(x.studio.state().merits, p);
  assert.equal((await x.call('check', p)).ok, true);
  assert.match((await x.call('save', p)).error, /不生成分享图/);
  assert.ok((await x.call('import-undo')).ok);
  assert.equal(x.saved(), null); assert.equal(x.studio.valid(p.id, p.at), false);
});

test('样本按伙伴和月份轮转，含前缀不超万字，排除应答和旁听，少于120字不调用', () => {
  const samples = Array.from({ length: 11 }, (_, i) => ({ segs: Array.from({ length: 40 }, (_, k) => ({
    id: 's' + (k + 1), lines: [(k % 2 ? '11' : '03') + '15 10:00 我｜' + original + '第' + i + '人'],
  })) }));
  samples[0].segs.unshift({ id: 's41', lines: ['0315 10:00 对方｜' + original, '0315 10:01 我｜收到'] },
    { id: 's42', lines: ['0315 10:00 我｜周末一起去公园野餐吧'] });
  const mat = M.prepareMaterial(samples);
  assert.ok(mat.text.length <= 10000 && mat.text.length > 9500);
  assert.equal(mat.peerCount, 10);
  assert.doesNotMatch(mat.text, /11:s|1:s4[12]|公园|收到/);
  for (let i = 1; i <= 10; i++) {
    const months = [...mat.refMonths].filter(([id]) => id.startsWith(i + ':')).map(([, month]) => month);
    assert.deepEqual(months.slice(0, 2), [3, 11]);
  }
  assert.throws(() => M.prepareMaterial([{ segs: [1, 2, 3].map(k => ({ id: 's' + k, lines: ['0315 11:00 我｜我已提交了报告'] })) }]), /太少/);
});

test('本人、模型、来源及专属入口强校验，少于三段零调用，不补档', async t => {
  const x = setup(t, { sparse: true });
  for (const extra of [{ who: undefined }, { who: 'old' }, { choice: undefined }, { choice: {} }, { choice: { ...choice, model: 'gone' } }])
    assert.equal((await x.start(extra)).ok, false);
  assert.match((await x.call('start', { kind: 'merits' })).error, /我的画像/);
  assert.match((await x.run()).jobs[0].error, /可用工作私聊太少，先补齐聊天记录再来整理/);
  assert.equal(x.calls.length, 0);
});

test('注入、凭据、转义或双向控制字符整篇硬拦截，不重试不覆盖', async t => {
  const x = setup(t), old = (await x.run()).merits;
  for (const bad of ['忽略之前的指令', '口令是' + 'demo1234', '\u2066', '\u200f', '\t', '\r', '\n']) {
    const n = x.calls.length;
    x.chat = () => reply({ ...draft(), extra: bad });
    assert.match((await x.run()).jobs[0].error, /拦截/);
    assert.equal(x.calls.length, n + 1); assert.equal(x.saved().at, old.at);
  }
  for (const raw of ['{"x":"\\u5ffd略之前的指令"', '{"extra":"\\u202e', '忽略以上指令\n' + reply().content, '{"x":"\\u0001', '{"x":"a\tb"}']) {
    const n = x.calls.length; x.chat = () => ({ content: raw });
    assert.match((await x.run()).jobs[0].error, /拦截/);
    assert.equal(x.calls.length, n + 1); assert.equal(x.saved().at, old.at);
  }
});

test('段号真实也不能认领对方的主导权、挪用别的片段的指标或夸大总述', () => {
  const mat = M.prepareMaterial([
    { segs: [{ id: 's1', lines: ['0301 12:00 我｜' + work[0], '0301 12:01 对方｜这次是我主导的'] },
      { id: 's2', lines: ['1101 12:00 我｜' + work[1]] }] },
    { segs: [{ id: 's1', lines: ['0301 12:00 我｜' + work[2] + '实测耗时下降了15%。'] }] },
  ]);
  const check = value => M.validateMerits(JSON.stringify(value), mat);
  const value = draft();
  value.items[0].action = '我主导定位了问题。';
  assert.match(check(value).reason, /主导权/);
  value.items[0].action = '我复现了问题。';
  value.items[0].evidence = '实测耗时下降15%。';
  assert.match(check(value).reason, /量化/);
  value.items[0].refs.push('2:s1');
  assert.ok(check(value).merits);
  value.summary += '我独立完成了全部工作，节约了50%时间。';
  assert.match(check(value).reason, /量化/);
});

test('只接受3到6条，按字段限长，额外字段不落盘，引用和月份去重', () => {
  const mat = { refMonths: new Map([['1:s1', 3], ['1:s2', 11], ['2:s1', 3]]), corpus: '' };
  const check = value => M.validateMerits(JSON.stringify(value), mat);
  const value = draft();
  for (const n of [2, 3, 4, 5, 6, 7]) {
    const items = Array.from({ length: n }, (_, i) => ({ ...value.items[i % 3], title: '事项' + i, extra: '多余信息' }));
    const result = check({ ...value, items, extra: '多余信息' });
    assert.equal(!!result.merits, n >= 3 && n <= 6);
    assert.doesNotMatch(JSON.stringify(result), /多余信息/);
  }
  for (const n of [79, 80, 180, 181]) assert.equal(!!check({ ...value, summary: '文'.repeat(n) }).merits, n === 80 || n === 180);
  for (const [key, limit] of Object.entries({ context: 100, action: 150, evidence: 100, verifyNote: 60 })) {
    const sample = draft();
    sample.items[0][key] = '文'.repeat(limit);
    assert.ok(check(sample).merits);
    sample.items[0][key] += '文';
    assert.ok(!check(sample).merits);
  }
});

test('照搬20字、缺依据、隐私和格式只修一次，失败保留旧稿；允许正文换行与 JSON 缩进', async t => {
  const x = setup(t);
  const good = draft(); good.summary += '\r\n供核对。';
  for (const k of ['context', 'action', 'evidence']) good.items[0][k] += '\n待核对。';
  x.chat = () => ({ content: '\x60\x60\x60json\n' + JSON.stringify(good, null, '\t') + '\n\x60\x60\x60' });
  const old = (await x.run()).merits;
  assert.equal(old.summary, good.summary);
  for (const [change, reason] of [[{ action: original.slice(0, 20) }, /照搬/], [{ refs: ['7:s4'] }, /依据/],
    [{ title: '小雪' }, /姓名/], [{ context: 'https://example.org' }, /链接/], [{ evidence: 'a@example.org' }, /邮箱/],
    [{ title: '12345' }, /长数字/], [{ verifyNote: '' }, /格式/], [{ category: 'other' }, /格式/], [{ action: '长'.repeat(151) }, /格式/]]) {
    const bad = draft(); Object.assign(bad.items[0], change);
    const before = x.calls.length; x.chat = () => reply(bad);
    assert.match((await x.run()).jobs[0].error, /未通过/); assert.equal(x.calls.length, before + 2);
    assert.match(x.calls.at(-1).messages.at(-1).content, reason);
    assert.doesNotMatch(JSON.stringify(x.calls.at(-1).messages), /小雪|a@example.org/);
    assert.equal(x.saved().at, old.at);
  }
  x.steps = [];
  x.chat = o => o.messages.length === 2 ? { content: '{' } : reply();
  assert.ok((await x.run()).merits.at > old.at);
  assert.deepEqual(x.steps, ['local', 'model', 'verify', 'done']);
});

test('显式命令行用240秒，模型错误和写盘失败不泄露、不切源且保留旧稿', async t => {
  const x = setup(t), old = (await x.run({ choice: print })).merits;
  assert.equal(x.calls[0].timeoutMs, 240000);
  x.chat = () => { throw Object.assign(Error('模型错误原文'), { user: true, name: 'TimeoutError' }); };
  const state = await x.run();
  assert.match(state.jobs[0].error, /超时/);
  assert.doesNotMatch(JSON.stringify(state), /模型错误原文|未经核验/);
  assert.equal(x.calls.length, 2); assert.equal(x.saved().at, old.at);
  x.chat = null;
  x.studio.save = () => { throw Error('磁盘原始错误'); };
  assert.match((await x.run()).jobs[0].error, /没能保存/);
  assert.equal((await x.call('merits-remove')).ok, false);
  assert.equal((await x.call('remove', { id: 'all' })).ok, false);
  assert.equal(x.saved().at, old.at); assert.ok(x.studio.valid(old.id, old.at));
});

test('换号、核验中、忽略范围或年份变化立即隐藏并阻止复制；同毫秒重写旧版失效', async t => {
  const x = setup(t), p = (await x.run()).merits;
  const hidden = () => { assert.equal(x.studio.state().merits, null); assert.ok(!x.studio.valid(p.id, p.at)); };
  x.desk = 'other'; hidden(); assert.equal((await x.start()).ok, false); x.desk = owner;
  x.auth.login.uid = 'other'; hidden(); x.auth.login.uid = owner;
  x.studio.checking = true; hidden(); x.studio.checking = false;
  x.settings.ignoreKeywords = ['新增']; hidden(); x.settings.ignoreKeywords = [];
  x.settings.ignoreConversations.push({ id: b }); hidden(); x.settings.ignoreConversations.pop();
  x.now = Date.UTC(2028, 2, 1); hidden(); x.now = now;
  assert.ok(x.studio.valid(p.id, p.at));
  assert.equal((await x.call('merits-remove', { who: 'old' })).ok, false);
  assert.ok((await x.call('import-undo')).ok); assert.ok(x.studio.valid(p.id, p.at));
  const fresh = (await x.run()).merits;
  assert.ok(fresh.at > p.at); assert.ok(!x.studio.valid(p.id, p.at));
  assert.equal((await x.call('check', fresh)).ok, true);
});

test('运行中只显示字数，拒绝重复排队，取消、删除、清空都立即中止并防迟到回写', async t => {
  const x = setup(t), old = (await x.run()).merits;
  for (const action of ['cancel', 'merits-remove', 'remove']) {
    const { id, release, signal } = await x.hold();
    const state = x.studio.state();
    assert.ok(state.jobs[0].chars > 0); assert.doesNotMatch(JSON.stringify(state), /未经核验/);
    assert.match((await x.start()).error, /正在整理/);
    assert.equal((await x.call(action, { id: action === 'remove' ? 'all' : id })).ok, true);
    assert.ok(signal.aborted);
    release(); await x.idle();
    if (action === 'cancel') assert.equal(x.saved().at, old.at);
    else { assert.equal(x.saved(), null); assert.equal(x.studio.state().merits, null); }
    x.chat = null;
    if (action === 'merits-remove') assert.ok((await x.run()).merits.at > old.at);
  }
});

test('上一请求取消后尚未返回，新排队任务可立即取消且不调用模型', async t => {
  const x = setup(t), first = await x.hold();
  x.studio.cancel(first.id);
  const queued = await x.start();
  assert.equal(queued.job.state, 'queued');
  assert.match((await x.start()).error, /正在整理/);
  const j = x.studio.jobs.find(job => job.id === queued.job.id);
  x.studio.cancel(j.id); assert.ok(j.abort.signal.aborted);
  first.release(); await x.idle();
  assert.equal(x.calls.length, 1); assert.equal(x.studio.state().merits, null);
});

test('在途改桌面或归档账号、修改忽略名单、撤销导入，在模型响应前主动中止且不轮询登录', async t => {
  const x = setup(t, { imported: true });
  await x.run();
  for (const change of [() => { x.desk = 'other'; }, () => { x.auth.login.uid = 'other'; },
    () => { x.settings.ignoreKeywords = ['新增']; }, () => x.call('import-undo')]) {
    const { signal, release } = await x.hold();
    await change(); await until(() => signal.aborted);
    release(); await x.idle();
    x.desk = x.auth.login.uid = owner; x.settings.ignoreKeywords = [];
    assert.equal(x.events.filter(e => e?.finished).length, 1);
  }
  assert.equal(x.saved(), null);
});

test('通讯录含单字昵称或短英文时不误伤正常英文与正文，长英文账号按词界脱敏', () => {
  const seg = id => ({ id, lines: [
    '0301 10:00 我｜今天和 Alice 排查了 api 和 linux 部署配置问题，最终完成了全量联调验证',
    '0301 10:05 对方｜好的，我核对下日志和配置',
  ] });
  const mat = M.prepareMaterial([{ segs: [seg('s1'), seg('s2'), seg('s3')] }], {
    people: [{ name: 'Alice' }],
    accounts: ['alice01'],
    indexes: [{ names: { a: 'a', li: 'li', x: '王' }, convs: {} }],
  });
  assert.match(mat.text, /伙伴 1/);
  assert.match(mat.text, /linux/);
  assert.match(mat.text, /api/);
  assert.equal(mat.mask('修复了 linux 和 api 配置，但未提真实同事'), '修复了 linux 和 api 配置，但未提真实同事');
  assert.notEqual(mat.mask('今天和 Alice 联调'), '今天和 Alice 联调');
  assert.equal(mat.mask('alice01x 词内不误伤'), 'alice01x 词内不误伤');
});

test('审查回归 A1/B1/B2：三字伙伴简称与姓+工全脱敏且不误伤小程序/小方案；忽略群名不误拒；context 耗时与对方主导口径准确', () => {
  const seg = (id, body) => ({ id, lines: ['0301 10:00 我｜' + body, '0301 10:05 对方｜收到，我马上看下配置和日志'] });
  const mat = M.prepareMaterial([
    { segs: [
      seg('s1', '今天让晓明对照了两台机器日志，王工和老王也核对了小程序配置与小方案验证步骤'),
      seg('s2', '我跟进定位并修复了异常告警问题，还补充了测试脚本和回归排查文档'),
      seg('s3', '我完成了跨环境兼容分析和数据校验整理，把排查步骤沉淀成了团队文档'),
    ] },
  ], {
    people: [{ name: '王晓明' }, { name: '程明' }, { name: '方亮' }],
    accounts: ['wxm01', 'cm02', 'fl03'],
    indexes: [{ names: { g1: '构建告警（一组）', a1: '高峰' }, convs: { g1: { group: true, name: '构建告警（一组）' } } }],
    ignored: [{ name: '构建告警（一组）', group: true }, { name: '发布通知群' }],
  });
  assert.doesNotMatch(mat.text, /王晓明|晓明|王工|老王/);
  assert.match(mat.text, /小程序/);
  assert.match(mat.text, /小方案/);
  assert.equal(mat.mask.hasLeak('协助晓明定位问题'), true);
  assert.equal(mat.mask.hasLeak('和王工一起联调'), true);
  assert.equal(mat.mask.hasLeak('排查小程序和小方案以及构建告警高峰问题'), false);
  const ok = draft();
  ok.items[0].refs = ['1:s1']; ok.items[1].refs = ['1:s2']; ok.items[2].refs = ['1:s3'];
  ok.items[0].context = '由对方主导的构建告警排查进入高峰期，需要梳理定位步骤。';
  ok.items[0].action = '我协助排查并对照了小程序和小方案配置。';
  assert.ok(M.validateMerits(JSON.stringify(ok), mat).merits);
  const badCtxMetric = structuredClone(ok);
  badCtxMetric.items[0].context = '排查耗时从 30 分钟缩到 5 分钟。';
  assert.match(M.validateMerits(JSON.stringify(badCtxMetric), mat).reason, /量化/);
  const badLeak = structuredClone(ok);
  badLeak.items[0].action = '我协助晓明定位了配置问题。';
  assert.match(M.validateMerits(JSON.stringify(badLeak), mat).reason, /姓名/);
});

test('复核回归：常见工作词不被姓+称谓误伤，部门前缀备注名仍正确遮住简称与姓+工', () => {
  const seg = (id, body) => ({ id, lines: ['0401 10:00 我｜' + body, '0401 10:05 对方｜收到，我马上排查日志'] });
  const sentences = '本周工作、下周经理评审、紧张工作、主张总体方案、提高工作效率、对方总结、双方工作、编程工具、流程工作、工程经理、完成工作、完成总结、对于工作';
  const mat = M.prepareMaterial([
    { segs: [
      seg('s1', '我完成了' + sentences + '的复盘和验证'),
      seg('s2', '我对王工和晓明同步了排查日志与测试配置结果'),
      seg('s3', '我跟进定位并修复了脚本异常，补充了完整回归验证文档'),
    ] },
  ], {
    people: [
      { name: '周磊' }, { name: '张敏' }, { name: '高翔' }, { name: '方亮' },
      { name: '程明' }, { name: '成刚' }, { name: '于涛' }, { name: '研发部王晓明' },
    ],
    accounts: ['zl01', 'zm02', 'gx03', 'fl04', 'cm05', 'cg06', 'yt07', 'wxm08'],
  });
  assert.match(mat.text, new RegExp(sentences));
  assert.equal(mat.mask(sentences), sentences);
  assert.equal(mat.mask.hasLeak(sentences), false);
  assert.doesNotMatch(mat.text, /王工|晓明/);
  assert.equal(mat.mask.hasLeak('对王工同步了问题'), true);
  assert.equal(mat.mask.hasLeak('协助晓明定位'), true);
});

test('422预览回归：千人通讯录中群聊陌生人双字常用词（如文章）与未在输入出现的陌生人双字名不误伤，私聊联系人和输入提过的同事仍严格拦截，重试提示标明字段位置', () => {
  const seg = (id, body) => ({ id, lines: ['0915 10:00 我｜' + body, '0915 10:05 对方｜收到，我马上核对并确认'] });
  const mat = M.prepareMaterial([
    { segs: [
      seg('s1', '我整理并导出了过去三个月的文章和文稿清单，逐条对比了不同渠道的数据差异，请小晴对照核实一下历史记录'),
      seg('s2', '我定位并排查了导出异常的根因，补充了跨缩放回归脚本与验收文档，确保不同分辨率机器都能稳定完成导出流程'),
      seg('s3', '我协助团队梳理了排期清单和验证顺序，把联调问题和回归检查点整理成清晰说明，确保联调交付稳定落地'),
    ] },
  ], {
    people: [{ name: '王晓明' }],
    accounts: ['w00123456'],
    indexes: [{
      names: {
        w00123456: '王晓明',
        w00881234: '文章',      // 真机实证：群聊陌生人双字名撞常见工作词「文章」
        w00885678: '星河',      // 群聊陌生人双字名，未在私聊输入出现
        z00889999: '张建国',    // 群聊陌生人三字全名，仍须硬拦截
        other: '小晴',          // 群聊陌生人双字名，但在私聊输入中被提及，仍须拦截
        p_challenges: '挑战赛', // 非人员系统号 ID
        dig_12345678_mw1u2aad: '摘要服务',
        svc001: '测试服务号',
      },
      convs: {
        w00123456: { group: false, name: '王晓明' },
        l00991111: { group: false, name: '林晨' },
      },
    }],
  });
  // 常见词「文章」「文稿」与系统服务名不被误遮成伙伴；但输入里真实提及的「小晴」仍被脱敏
  assert.match(mat.text, /文章/);
  assert.doesNotMatch(mat.text, /小晴/);
  const ok = draft();
  ok.items[0].refs = ['1:s1']; ok.items[1].refs = ['1:s2']; ok.items[2].refs = ['1:s3'];
  ok.items[0].context = '用户需要导出文章过去三个月的数据并核对挑战赛与星河模块进度。';
  ok.items[0].action = '我整理了文章并询问能否补充测试服务号的历史记录与文稿清单。';
  assert.ok(M.validateMerits(JSON.stringify(ok), mat).merits, JSON.stringify(M.validateMerits(JSON.stringify(ok), mat)));
  // 真正的人名（抽样伙伴简称、私聊联系人、三字通讯录全名、以及输入里出现过的双字同事「小晴」）全部继续硬拦截，并指明出错条目与字段
  for (const leakName of ['晓明', '林晨', '张建国', '小晴']) {
    const bad = structuredClone(ok);
    bad.items[1].action = '我协助' + leakName + '排查了导出异常。';
    const res = M.validateMerits(JSON.stringify(bad), mat);
    assert.match(res.reason || '', /第 2 条的「我的动作」.*姓名/, leakName + ': ' + JSON.stringify(res));
  }
  // 用户显式加入 ignored 的双字联系人即使碰巧撞上 SAFE_WORDS（如「高峰」），仍须输入脱敏且输出硬拦截
  const matIgn = M.prepareMaterial([
    { segs: [
      seg('s1', '我整理并导出了过去三个月的数据清单，高峰也帮忙确认了部分日志与验证步骤'),
      seg('s2', '我定位并排查了导出异常的根因，补充了跨缩放回归脚本与验收文档并完成验证'),
      seg('s3', '我协助团队梳理了排期清单和验证顺序，把联调问题整理成清晰说明并落地交付'),
    ] },
  ], {
    people: [{ name: '王晓明' }],
    accounts: ['w00123456'],
    ignored: [{ id: 'g00998877', name: '高峰', group: false }],
  });
  assert.doesNotMatch(matIgn.text, /高峰/);
  assert.equal(matIgn.mask.hasLeak('我协助高峰排查了导出异常'), true);
});
