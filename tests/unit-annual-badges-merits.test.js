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

test('跨年 IPC 合并归档与导入，保留同事真实姓名与项目细节，月份取本机依据，不再禁图', async t => {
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
  assert.match(prompt, /小雨/); assert.match(prompt, /小雪/); assert.match(prompt, /机型清单/);
  assert.doesNotMatch(JSON.stringify(messages), /排除标记/);
  assert.equal(p.id, 'merits:2027'); assert.equal(p.peerCount, 2); assert.equal(p.msgCount, 3);
  assert.equal(p.usedImports, true); assert.equal(p.hasNewer, false); assert.equal(p.summary, draft().summary);
  assert.deepEqual(p.items.map(v => v.category), ['breakthrough', 'expertise', 'enablement']);
  assert.deepEqual(p.items[0].refs, ['1:s2', '1:s1']); assert.deepEqual(p.items.map(v => v.months), [[3, 11], [11], [3]]);
  assert.deepEqual(p.items[0].peers, ['小雨']);
  assert.ok(!('scope' in p) && !('coverage' in p));
  assert.deepEqual(x.events.find(e => e?.finished).finished, { job: start.job.id, kind: 'merits', title: start.job.title, id: p.id, quiet: false });
  x.studio.store = null;
  assert.deepEqual(x.studio.state().merits, p);
  assert.equal((await x.call('check', p)).ok, true);
  assert.doesNotMatch((await x.call('save', p)).error || '', /不生成分享图/);
  assert.ok((await x.call('import-undo')).ok);
  assert.equal(x.saved(), null); assert.equal(x.studio.valid(p.id, p.at), false);
});

test('样本按伙伴和月份轮转，含前缀在预算内，排除纯应答，支持双方工作互动，素材太少不调用', () => {
  const samples = Array.from({ length: 11 }, (_, i) => ({ segs: Array.from({ length: 40 }, (_, k) => ({
    id: 's' + (k + 1), lines: [(k % 2 ? '11' : '03') + '15 10:00 我｜' + original + '第' + i + '人'],
  })) }));
  samples[0].segs.unshift({ id: 's41', lines: ['0315 10:00 对方｜' + original, '0315 10:01 我｜收到'] },
    { id: 's42', lines: ['0315 10:00 我｜周末一起去公园野餐吧'] });
  const mat = M.prepareMaterial(samples);
  assert.ok(mat.text.length <= 12500 && mat.text.length > 9500);
  assert.equal(mat.peerCount, 10);
  assert.doesNotMatch(mat.text, /11:s|1:s42|公园|收到/);
  assert.throws(() => M.prepareMaterial([{ segs: [{ id: 's1', lines: ['0315 11:00 我｜我已提交了报告'] }] }]), /太少/);
});

test('本人、模型、来源及专属入口强校验，工作私聊不足零调用，不补档', async t => {
  const x = setup(t, { sparse: true });
  for (const extra of [{ who: undefined }, { who: 'old' }, { choice: undefined }, { choice: {} }, { choice: { ...choice, model: 'gone' } }])
    assert.equal((await x.start(extra)).ok, false);
  assert.match((await x.call('start', { kind: 'merits' })).error, /我的画像/);
  // 只给 1 段不足以达到最低 2 段门限时零调用
  const sparseMat = () => M.prepareMaterial([{ segs: [{ id: 's1', lines: ['0315 11:00 我｜我提交了方案'] }] }]);
  assert.throws(sparseMat, /可用工作私聊太少/);
  assert.equal(x.calls.length, 0);
});

test('移除过度拦截后：保留真实姓名/链接/原话/主导权/量化指标，仅自动清理不可见控制字符', async t => {
  const x = setup(t);
  const rich = draft();
  rich.summary = '今年主导完成了跨机型导出排障，耗时下降 50%，并协助小雨和小雪沉淀了测试脚本，参考 https://example.org 单号 12345。';
  rich.items[0].action = '我主导定位了导出异常，' + original + '，联系 a@example.org 并带控制符\u202e。';
  rich.items[0].evidence = '实测耗时下降 15%。';
  x.chat = () => reply(rich);
  const state = await x.run();
  assert.ok(state.merits);
  assert.match(state.merits.summary, /主导.*50%.*小雨.*12345/);
  assert.match(state.merits.items[0].action, /小雨|原始日志/);
  assert.doesNotMatch(state.merits.items[0].action, /\u202e/);
});

test('允许 1 到 8 条述职贡献，自动截断超长字段，额外字段不落盘，引用和月份去重', () => {
  const mat = { refMonths: new Map([['1:s1', 3], ['1:s2', 11], ['2:s1', 3]]), corpus: '' };
  const check = value => M.validateMerits(JSON.stringify(value), mat);
  const value = draft();
  for (const n of [0, 1, 3, 6, 8]) {
    const items = Array.from({ length: n }, (_, i) => ({ ...value.items[i % 3], title: '事项' + i, extra: '多余信息' }));
    const result = check({ ...value, items, extra: '多余信息' });
    assert.equal(!!result.merits, n >= 1 && n <= 8);
    assert.doesNotMatch(JSON.stringify(result), /多余信息/);
  }
  assert.ok(check({ ...value, summary: '文'.repeat(20) }).merits);
  assert.equal(check({ ...value, summary: '文'.repeat(600) }).merits.summary.length, 500);
});

test('损坏 JSON 重试一次，失败保留旧稿；允许代码块、正文换行与 JSON 缩进', async t => {
  const x = setup(t);
  const good = draft(); good.summary += '\r\n供核对。';
  for (const k of ['context', 'action', 'evidence']) good.items[0][k] += '\n待核对。';
  x.chat = () => ({ content: '\x60\x60\x60json\n' + JSON.stringify(good, null, '\t') + '\n\x60\x60\x60' });
  const old = (await x.run()).merits;
  assert.equal(old.summary, good.summary.replace(/\r/g, ''));
  const before = x.calls.length;
  x.chat = () => ({ content: '{broken' });
  assert.match((await x.run()).jobs[0].error, /格式/);
  assert.equal(x.calls.length, before + 2);
  assert.equal(x.saved().at, old.at);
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

test('不再强制脱敏通讯录姓名与称谓，真实协作同事姓名与工作词汇均可完整保留给模型', () => {
  const seg = (id, body) => ({ id, lines: ['0915 10:00 我｜' + body, '0915 10:05 对方｜收到，我马上核对并确认'] });
  const mat = M.prepareMaterial([
    { segs: [
      seg('s1', '今天让晓明对照了两台机器日志，王工和老王也核对了小程序配置与小方案验证步骤，并请小晴复核文章清单'),
      seg('s2', '我定位并排查了导出异常的根因，补充了跨缩放回归脚本与验收文档，确保不同分辨率机器都能稳定完成导出流程'),
      seg('s3', '我协助团队梳理了排期清单和验证顺序，把联调问题和回归检查点整理成清晰说明，确保联调交付稳定落地'),
    ] },
  ], {
    people: [{ name: '王晓明' }],
    accounts: ['w00123456'],
  });
  assert.match(mat.text, /王晓明/);
  assert.match(mat.text, /晓明/);
  assert.match(mat.text, /王工/);
  assert.match(mat.text, /小晴/);
  assert.match(mat.text, /小程序/);
  assert.match(mat.text, /文章/);
  assert.equal(mat.mask.hasLeak('协助晓明和小晴定位问题'), false);
  const ok = draft();
  ok.items[0].refs = ['1:s1']; ok.items[1].refs = ['1:s2']; ok.items[2].refs = ['1:s3'];
  ok.items[0].context = '与王晓明、小晴协同处理文章导出与小程序验证。';
  ok.items[0].action = '我协助晓明定位并修复了异常，耗时从 30 分钟缩到 5 分钟。';
  const res = M.validateMerits(JSON.stringify(ok), mat);
  assert.ok(res.merits, JSON.stringify(res));
  assert.match(res.merits.items[0].action, /晓明.*30 分钟/);
});
