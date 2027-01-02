'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { registerBadgeStudioIpc } = require('../main/ipc/annual-badges-studio');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { createAgent } = require('../core/company-assistant/annual-badges-agent');
const { searchMaterial, validateQa } = require('../core/company-assistant/annual-badges-qa');

const owner = 'user001', choice = { mode: 'company', source: 'company', model: 'example-fast' };
const print = { ...choice, mode: 'print' };
const question = '今年我最常帮同事解决哪类问题？';
const original = '我帮忙复现导出问题后对比多台设备上的日志并记录每次失败的时间';
const draft = () => ({ answer: '样本里可以看到我帮忙排查导出问题，也整理了复现条件。',
  points: [{ text: '对比设备日志，核对导出失败时的情况。', refs: ['1:s2', '2:s1', '1:s1', '1:s2', '9:s1'], months: [9], peers: ['伪造'] }] });
const reply = (value = draft()) => ({ content: JSON.stringify(value) });
async function until(fn) {
  for (let i = 0; i < 500; i++) { if (fn()) return; await delay(5); }
  assert.fail('等待问答任务超时');
}

function setup(t, { empty = false, imported = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-qa-'));
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'hidden', name: '已忽略' }] };
  const auth = { state: 'online', login: { ok: true, uid: owner } };
  const x = { settings, auth, desk: owner, calls: [], events: [], unexpected: [], steps: [], now: Date.UTC(2028, 0, 4) };
  const forbid = op => () => { x.unexpected.push(op); throw Error(op); };
  const service = { dir, now: () => x.now, settings: () => settings, auth: { status: () => auth, check: forbid('auth') },
    welink: forbid('welink'), department: forbid('department') };
  const archive = service.archive = new WelinkArchive(service);
  archive.syncOne = forbid('sync');
  const idx = archive.loadIndex(owner);
  idx.names.other = '小晴';
  x.add = (id, name, texts, group = false, fromImport = false) => {
    const rows = texts.map((text, i) => ({ id: id + i, at: Date.UTC(2027, i ? 10 : 2, 10, 4), a: owner, ct: 'TEXT_MSG', t: text }));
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
  if (!empty) {
    x.add('peerAlpha', '小雨', [original + '，联系小晴 a@example.org https://example.org 123456', '我和小雪协助解决导出问题，核对复现条件。']);
    x.add('peerBeta', '小雪', ['我把导出问题的解决步骤交给小雨复查。'], false, imported);
    for (const [id, name] of [['room', '群聊'], [owner, '本人'], ['bot', '系统通知'], ['hidden', '已忽略']])
      x.add(id, name, ['导出问题排除标记'], id === 'room');
  }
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
  x.call = (action, extra) => handle({}, { action, who, question, choice, ...extra });
  x.start = extra => x.call('qa-ask', extra);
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
  x.saved = () => JSON.parse(fs.readFileSync(studio.file(owner, 2027), 'utf8')).qa;
  t.after(() => { studio.close(); fs.rmSync(dir, { force: true, recursive: true }); assert.deepEqual(x.unexpected, []); });
  return x;
}

test('预检只读，校验问题长度和账号，允许自由提问（含链接/长数字/协作评价），空档和无关提问零调用', async t => {
  const x = setup(t, { empty: true });
  const zero = { ok: true, hitSegs: 0, hitPeers: 0, chars: 0, usedImports: false };
  assert.deepEqual(await x.call('qa-preview'), zero);
  assert.match((await x.run()).jobs[0].error, /未找到/);
  for (const action of ['qa-preview', 'qa-ask']) {
    for (const q of [null, '  ', ' 我 ', '好'.repeat(501)])
      assert.equal((await x.call(action, { question: q })).ok, false, String(q));
    for (const who of [undefined, 'old']) assert.equal((await x.call(action, { who })).ok, false);
  }
  for (const c of [undefined, {}, { ...choice, model: 'gone' }, { ...choice, source: 'gateway' }])
    assert.equal((await x.start({ choice: c })).ok, false);
  assert.match((await x.call('start', { kind: 'qa' })).error, /问问/);
  x.add('peerAlpha', '小雨', ['收到', '我在跟踪日志采集脚本的进度，单号 123456。']);
  assert.deepEqual(await x.call('qa-preview', { question: '卫星通信' }), zero);
  assert.equal((await x.call('qa-preview', { question: '  日志  ' })).hitSegs, 1);
  // 自由提问带长数字、链接或讨论提示词写法不再被过度拦截
  assert.equal((await x.call('qa-preview', { question: '单号 123456 的日志采集脚本怎么样了？' })).hitSegs, 1);
  assert.equal(x.calls.length, 0);
});

test('跨年合并归档和导入，保留真实伙伴姓名与细节，月份和伙伴从本机段号还原，不再禁图', async t => {
  const x = setup(t, { imported: true }), arg = { question: '  小雨和小雪怎么解决导出问题？  ' };
  const preview = await x.call('qa-preview', arg);
  assert.equal(preview.hitSegs, 3); assert.equal(preview.hitPeers, 2); assert.equal(preview.usedImports, true);
  assert.equal(x.calls.length, 0);
  const start = await x.start(arg);
  assert.equal(start.job.step, 'queued'); assert.equal(start.job.question, arg.question.trim());
  assert.equal(start.job.title, '问问这一年'); assert.equal(start.job.kind, 'qa');
  await x.idle();
  const state = await x.call('state'), p = state.qa[0];
  assert.ok(p, JSON.stringify(state.jobs));
  assert.deepEqual(x.steps, ['local', 'model', 'verify', 'done']);
  assert.equal(x.calls.length, 1);
  const { messages, maxTokens, timeoutMs } = x.calls[0], prompt = messages[1].content;
  assert.equal(maxTokens, 2048); assert.equal(timeoutMs, 60000);
  assert.match(prompt, /小雨和小雪/); assert.match(prompt, /11月/);
  assert.equal(prompt.split('聊天记录片段：\n')[1].length, preview.chars);
  assert.match(JSON.stringify(messages), /小雨/);
  assert.match(JSON.stringify(messages), /小雪/);
  assert.doesNotMatch(JSON.stringify(messages), /排除标记/);
  assert.match(p.id, /^qa:/); assert.equal(p.hitPeers, 2); assert.equal(p.hitSegs, 3);
  assert.equal(p.usedImports, true); assert.equal(p.answer, draft().answer);
  assert.deepEqual(p.points[0], { text: draft().points[0].text, refs: ['1:s2', '2:s1', '1:s1'], months: [3, 11], peers: ['小雨', '小雪'] });
  assert.ok(!('scope' in p)); assert.match(p.caveat, /3 段/);
  assert.doesNotMatch(JSON.stringify(x.saved()), /伪造|未经核验|多台设备|peerAlpha/);
  assert.deepEqual(x.events.find(e => e?.finished).finished, { job: start.job.id, kind: 'qa', title: start.job.title, id: p.id, quiet: false });
  x.studio.store = null;
  assert.deepEqual(x.studio.state().qa[0], p);
  assert.equal((await x.call('check', p)).ok, true);
  assert.equal(x.studio.valid(p.id, p.at + 1), false);
  // 去掉人为的「问答仅供本人查看，不生成分享图」硬拦截（只按标准 PNG 校验）
  assert.doesNotMatch((await x.call('save', p)).error || '', /不生成分享图/);
  assert.ok((await x.call('import-undo')).ok);
  assert.deepEqual(x.saved(), []); assert.equal(x.studio.valid(p.id, p.at), false);
});

test('仅第十一位伙伴提到关键词时仍有命中，确认期间材料变化需重新预检', async t => {
  const x = setup(t, { empty: true });
  for (let i = 0; i < 10; i++) x.add('peer' + i, '同伴' + i, ['我读过测试报告', '准备开会']);
  x.add('rare', '小雨', ['我整理了蓝牙配对方案']);
  const arg = { question: '蓝牙配对' };
  assert.equal((await x.call('qa-preview', arg)).hitSegs, 1);
  x.add('other', '小雪', ['我定位了蓝牙配对的问题'], false, true);
  assert.match((await x.run(arg)).jobs[0].error, /重新确认/);
  const changed = await x.call('qa-preview', arg);
  assert.equal(changed.hitSegs, 2); assert.equal(changed.hitPeers, 2); assert.ok(changed.usedImports);
  assert.equal(x.calls.length, 0);
});

test('中文、英文、点名和月份影响排序，泛问按时间取样，保留真实姓名与上下文预算', () => {
  const samples = ['小雨', '小雪'].map(() => ({ segs: Array.from({ length: 12 }, (_, i) => ({
    id: 's' + (i + 1), lines: Array.from({ length: 10 }, () => String(i + 1).padStart(2, '0') + '01 10:00 我｜我要和小雪一起排查 BLE 超时' + '文字'.repeat(60)),
  })) }));
  const find = q => searchMaterial(samples, q, { people: [{ name: '小雨' }, { name: '小雪' }] });
  const mat = find('小雪11月ble');
  assert.equal(mat.refMonths.keys().next().value, '2:s11'); assert.equal(mat.hitPeers, 2);
  assert.ok(mat.text.length <= 12000 && mat.text.length > 7200);
  assert.match(mat.text, /小雪/);
  for (const [q, month] of [['1月', 1], ['12月', 12], ['年初', 1], ['年底', 10], ['上半年', 1], ['下半年', 7]])
    assert.equal(find(q).refMonths.values().next().value, month);
  const broad = find('今年哪段时间最忙、都在忙哪些关键事？');
  assert.ok(broad.hitSegs <= 12); assert.ok(new Set(broad.refMonths.values()).size >= 10);
  assert.equal(find('11月我在忙什么？').hitSegs, 2);
});

test('允许围栏、缩进与自由回答，命令行用 240 秒', async t => {
  const x = setup(t);
  x.chat = () => ({ content: '\x60\x60\x60json\n' + JSON.stringify({ answer: '本机抽样记录里没有找到明确依据。', points: [] }, null, '\t') + '\n\x60\x60\x60' });
  const state = await x.run();
  assert.deepEqual(state.qa[0].points, []); assert.match(state.qa[0].answer, /没有找到明确依据/);
  assert.equal(x.calls.length, 1);
  await x.run({ choice: print });
  assert.equal(x.calls.at(-1).timeoutMs, 240000);
});

test('自动清理不可见控制字符并兼容非标准 JSON 兜底，不再因话题/人名/原话/排名触发拒答', async t => {
  const x = setup(t);
  // 带人名、原话、链接、邮箱、长数字、全年排名、双向控制符的回答都能正常清洗并保存，绝不隐私拒答
  for (const payload of [
    { answer: '今年小雨和小晴一起排查了 123456 号问题，参考 https://example.org 联系 a@example.org，全年排名第一！', points: [{ text: original, refs: ['1:s1'] }] },
    { answer: '安全\u202e控制字符自动清理后正常展示给本人。', points: [] },
  ]) {
    x.chat = () => reply(payload);
    const state = await x.run();
    assert.ok(state.qa[0]);
    assert.doesNotMatch(state.qa[0].answer, /\u202e/);
  }
  // 连续两次非 JSON 时兜底保留正文而非直接失败
  x.chat = () => ({ content: '直接给出自然语言回答：今年主要和小雨配合解决了导出问题。' });
  const plainState = await x.run();
  assert.match(plainState.qa[0].answer, /小雨配合解决/);
});

test('回答与要点的基础边界校验，允许空 points 自由补充说明', () => {
  const mat = searchMaterial([{ segs: [{ id: 's1', lines: ['0301 10:00 我｜' + original] }] }], '导出');
  const ok = v => !!validateQa(JSON.stringify(v), mat).qa;
  for (const n of [1, 2, 2000, 2001]) assert.equal(ok({ ...draft(), answer: '答'.repeat(n) }), n === 2 || n === 2000);
  assert.equal(ok({ answer: '自由总结一段今年的工作情况，即使没有精确引用段号也允许展示。', points: [] }), true);
});

test('历史限最近十条，删除单条和清空可撤销在途任务，写盘失败回滚', async t => {
  const x = setup(t);
  const ids = [];
  for (let i = 0; i < 11; i++) {
    x.now++;
    ids.unshift((await x.run()).qa[0].id);
  }
  const before = x.studio.state().qa, p = before[1];
  assert.deepEqual(x.saved().map(v => v.id), ids.slice(0, 10));
  const save = x.studio.save;
  x.studio.save = () => { throw Error('磁盘写入失败'); };
  assert.equal((await x.call('qa-remove', { id: p.id })).ok, false);
  assert.equal((await x.call('remove', { id: 'all' })).ok, false);
  assert.deepEqual((await x.run()).qa, before);
  x.studio.save = save;
  for (const id of [p.id, '']) {
    const h = await x.hold();
    assert.equal((await x.call('qa-remove', { id })).ok, true);
    assert.ok(h.signal.aborted); h.release(); await x.idle();
    assert.equal(x.studio.valid(p.id, p.at), false);
    assert.equal(x.saved().length, id ? 9 : 0);
  }
});

test('运行和排队均防重，取消和删除全部后迟到的回答不落盘，流式原文不入状态', async t => {
  const x = setup(t);
  await x.run();
  const h = await x.hold();
  assert.equal((await x.start()).ok, false);
  const state = x.studio.state();
  assert.ok(state.jobs[0].chars > 0); assert.doesNotMatch(JSON.stringify(state), /未经核验/);
  assert.doesNotMatch(JSON.stringify([state.jobs, state.qa]), /peerAlpha|peerBeta/);
  await x.call('cancel', { id: h.id }); assert.ok(h.signal.aborted);
  const queued = await x.start(); assert.ok(queued.ok);
  assert.equal(x.studio.jobs[0].state, 'queued'); assert.equal((await x.start()).ok, false);
  await x.call('remove', { id: 'all' }); h.release(); await x.idle();
  assert.deepEqual(x.saved(), []); assert.equal(x.calls.length, 2);
  const next = await x.hold();
  await x.call('remove', { id: 'all' }); assert.ok(next.signal.aborted);
  next.release(); await x.idle(); assert.deepEqual(x.saved(), []);
});

test('桌面、归档换号、忽略名单和跨年中断请求，历史不可见且不可复制，登录确认期间隐藏', async t => {
  for (const change of [x => { x.desk = 'other002'; }, x => { x.auth.login.uid = 'other002'; },
    x => { x.settings.ignoreKeywords.push('小雨'); }, x => { x.now = Date.UTC(2028, 1, 1); }]) {
    const x = setup(t), p = (await x.run()).qa[0];
    x.studio.checking = true;
    assert.deepEqual(x.studio.state().qa, []); assert.ok(!x.studio.valid(p.id, p.at));
    x.studio.checking = false;
    const h = await x.hold();
    change(x);
    await until(() => h.signal.aborted);
    assert.deepEqual(x.studio.state().qa, []); assert.deepEqual(x.studio.state().jobs, []);
    assert.ok(!x.studio.valid(p.id, p.at));
    h.release(); await x.idle(); assert.equal(x.saved().length, 1);
    if (x.desk !== owner || x.auth.login.uid !== owner)
      for (const action of ['qa-preview', 'qa-ask', 'qa-remove']) assert.equal((await x.call(action)).ok, false);
  }
});

test('撤销导入会中止在途任务，只删除用过导入内容的回答', async t => {
  const x = setup(t), first = (await x.run()).qa[0];
  x.add('third', '小华', ['我解决导出问题后整理了日志。'], false, true);
  const second = (await x.run()).qa[0];
  assert.ok(!first.usedImports && second.usedImports);
  const h = await x.hold();
  assert.ok((await x.call('import-undo')).ok); assert.ok(h.signal.aborted);
  h.release(); await x.idle();
  assert.deepEqual(x.studio.state().qa, [first]);
  assert.ok(!x.studio.valid(second.id, second.at));
});

test('联调加固：回答内合法 JSON 换行与同事真实姓名均可正常保存，不再报姓名拒答', () => {
  const mat = searchMaterial(
    [{ segs: [{ id: 's1', lines: ['0301 10:00 我｜排查了 ERR_CONNECTION_RESET_TIMEOUT 配置高峰问题，确认日志恢复正常'] }] }],
    '配置',
    { people: [{ name: '王晓明' }], accounts: ['wxm01'], indexes: [{ names: { other1: '高峰' }, convs: {} }] },
  );
  const res = validateQa(JSON.stringify({
    answer: '三月主要排查了配置高峰问题。\n核心围绕 ERR_CONNECTION_RESET_TIMEOUT 定位并验证恢复。',
    points: [{ text: '处理 ERR_CONNECTION_RESET_TIMEOUT 异常并核对高峰期日志。', refs: ['1:s1'] }],
  }), mat);
  assert.ok(res.qa, JSON.stringify(res));
  assert.match(res.qa.answer, /\n/);
  const withNames = validateQa(JSON.stringify({
    answer: '三月协助王工一起定位了配置异常并验证恢复正常。',
    points: [{ text: '协助晓明定位配置问题。', refs: ['1:s1'] }],
  }), mat);
  assert.ok(withNames.qa, JSON.stringify(withNames));
  assert.match(withNames.qa.answer, /王工/);
});

test('审查回归 A1/A2/A4/B1/B2：系统号与SAFE_WORDS不误伤、未命中伙伴不膨胀简称、配额不被系统号占满、括号后缀点名可查、助理暂停仍可删问答、路径与跨行数字不误拦', async t => {
  // A1 + B1 + B2
  const people = [
    { name: '王晓明' },
    { name: '高志远' }, { name: '文清' }, { name: '方亮' }, { name: '程明' },
    { name: '段涛' }, { name: '项宇' }, { name: '包磊' }, { name: '白洋' },
  ];
  const accounts = people.map((_, i) => 'p00' + i);
  const samples = people.map((_, i) => ({
    segs: i === 0 ? [{ id: 's1', lines: ['0301 10:00 我｜处理了系统通知和 bot 告警，排查了高峰期小高峰小文件小包小白和 D:\\build\\test 路径问题'] }]
      : [{ id: 's1', lines: ['0301 10:00 我｜日常同步常规排期'] }],
  }));
  const mat = searchMaterial(samples, '今年配置高峰期我在忙什么？', {
    people, accounts,
    indexes: [{ names: { bot: '系统通知', helper1: '文件传输助手', other2: '高峰' }, convs: { bot: { group: false, name: '系统通知' } } }],
  });
  assert.match(mat.text, /系统通知/);
  assert.match(mat.text, /bot/);
  assert.match(mat.text, /高峰/);
  assert.equal(mat.mask('今年配置高峰期我在忙什么？'), '今年配置高峰期我在忙什么？');
  const okAns = validateQa(JSON.stringify({
    answer: '回顾 2027\n1. 主要处理系统通知、bot、小高峰、小文件、老方法、老程序、小段、小项、小包、小白与 D:\\build\\test 排查。',
    points: [{ text: '排查 D:\\build\\test 和系统通知告警。', refs: ['1:s1'] }],
  }), mat);
  assert.ok(okAns.qa, JSON.stringify(okAns));

  // A2（配额不被系统号占满 + 括号后缀点名匹配）+ A4（助理暂停仍可删问答）
  const x = setup(t);
  for (let i = 0; i < 32; i++) x.add('bot_' + i, '系统告警机器人' + i, Array(15).fill('无关告警推送消息'));
  for (let i = 0; i < 12; i++) x.add('colleague_' + i, '同事甲' + i, Array(6).fill('日常协作消息'));
  x.add('colleague_15', '普通搭档', ['我们一起设计了量子加密方案并完成了联调测试']);
  x.add('colleague_200', '张三（无线部）', ['和这位伙伴一起敲定了射频校准参数清单']);
  const p1 = await x.call('qa-preview', { question: '量子加密方案' });
  assert.equal(p1.ok, true); assert.ok(p1.hitSegs >= 1, JSON.stringify(p1));
  const p2 = await x.call('qa-preview', { question: '我和张三今年聊过什么？' });
  assert.equal(p2.ok, true); assert.ok(p2.hitSegs >= 1, JSON.stringify(p2));

  const x2 = setup(t);
  const saved = (await x2.run()).qa[0];
  assert.ok(saved?.id);
  x2.studio.service.paused = true;
  assert.equal((await x2.call('qa-preview', { question })).ok, false);
  const del = await x2.call('qa-remove', { id: saved.id });
  assert.equal(del.ok, true, JSON.stringify(del));
  assert.deepEqual(x2.saved(), []);
});

test('无过度脱敏回归：问答保留真实同事姓名与常用词，不再将同事名抹成伙伴或因提及姓名拒答', () => {
  const mat = searchMaterial(
    [{ segs: [{ id: 's1', lines: ['0915 10:00 我｜整理并分享了过去三个月的文章和文稿，请小晴复核'] }] }],
    '文章',
    {
      people: [{ name: '王晓明' }],
      accounts: ['w00123456'],
      indexes: [{
        names: {
          w00881234: '文章',
          w00885678: '星河',
          other: '小晴',
          svc001: '测试服务号',
          p_challenges: '挑战赛',
        },
        convs: { w00123456: { group: false, name: '王晓明' } },
      }],
    },
  );
  assert.match(mat.text, /文章/);
  assert.match(mat.text, /小晴/);
  const ok = validateQa(JSON.stringify({
    answer: '九月主要整理了文章和文稿，并请小晴复核了挑战赛与测试服务号、星河相关进展。',
    points: [{ text: '请小晴复核整理好的文章和文稿。', refs: ['1:s1'] }],
  }), mat);
  assert.ok(ok.qa, JSON.stringify(ok));
  assert.match(ok.qa.answer, /小晴/);
});
