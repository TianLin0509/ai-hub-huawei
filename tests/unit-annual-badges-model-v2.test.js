'use strict';
// 年度徽章 v2（2026-12-20）：每位伙伴一次调用 + 自画像一次。数字由本机统计，模型只给类别、段号、称呼原词和文案。
// 改写自 v5.6.377 的 unit-annual-badges-model / unit-annual-badges-title-rewrite，原有意图逐条保留。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { fixture } = require('./fixtures/annual-badges');
// 固定到 2026 年：样本和被测代码都按 Date.now() 取时间，年度徽章 1 月统计上一年、2 月起统计当年，用真实时钟会跨年失效。
const realNow = Date.now, SHIFT = Date.UTC(2026, 10, 1) - realNow();
Date.now = () => realNow() + SHIFT;
const { createBadgesHandler } = require('../main/ipc/annual-badges');
const M = require('../core/company-assistant/annual-badges-model');
const { hasTitle } = require('../core/company-assistant/annual-badges');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-v2-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return fixture(root);
}
async function job(service, chat) {
  const invoke = createBadgesHandler(service, () => true, undefined, chat);
  const { ticket } = await invoke({ action: 'open' }, {});
  return (action, codeAgent = true) => invoke({ action, ticket, codeAgent }, {});
}
const kind = opts => /伙伴卡/.test(opts.messages[0].content) ? 'person' : /自画像/.test(opts.messages[0].content) ? 'self' : 'rewrite';
function card(user, over = {}) {
  const segs = user.对话段.map(x => x.段);
  return { tag: '核对搭子', relation: '你出方案他落地的跨组搭档', pattern: '你推进节奏，他兜底细节', work: segs.slice(0, 2), life: segs.slice(2, 3), mixed: [],
    topics: [{ t: '方案核对', seg: [segs[0]] }, { t: '凭空话题', seg: ['s99999'] }], callMe: ['先看', '老田', '小卷'], callThem: [], moment: { seg: segs[0], retell: '一起把方案边界核对清楚' }, ...over };
}
function selfAnswer(user, over = {}) {
  const ref = user.我的发言抽样[0].split(' ')[0];
  const item = t => ({ t, basis: '多段对话里先问目标再动手', ref: [ref] });
  return { heading: '先问清再动手', portrait: '我习惯先把目标问清楚，再接下任务并给出下一步。', strengths: [item('先问目标'), item('主动接活'), item('说清下一步')],
    blindspots: [item('少给反馈时间'), item('凭空引用') && { ...item('凭空引用'), ref: ['11:s1'] }], rhythm: '白天集中处理，晚上偶尔收尾', modes: [{ type: '技术搭子', text: '一起核对方案', peers: [1] }],
    advice: '我来整理，明天下午三点前发你第一版。', ...over };
}
function answer(opts, tweak = {}) {
  const user = JSON.parse(opts.messages[1].content);
  const k = kind(opts);
  if (k === 'person') return { content: JSON.stringify(tweak.person ? tweak.person(user) : card(user)), usage: { prompt_tokens: 700, completion_tokens: 300 } };
  if (k === 'self') return { content: JSON.stringify(tweak.self ? tweak.self(user) : selfAnswer(user)), usage: { total_tokens: 500 } };
  return { content: JSON.stringify(tweak.rewrite ? tweak.rewrite(user) : {}), usage: { total_tokens: 100 } };
}

test('明确同意才调用；只送前十、材料有上限、绩效等照常送（12-21）；数字与称呼次数由本机统计', async t => {
  const { service, archive, owner } = setup(t);
  // 对方真正这样叫我（句首称呼）3 次；「先看进度」里的「先看」不是称呼
  const at = Date.now() - 3600000;
  fs.appendFileSync(archive.file(owner, 'peer0'), [0, 1, 2].map(i => JSON.stringify({ id: 'call' + i, at: at + i * 1000, a: 'peer0', t: '小卷，下午有空吗', ct: 'TEXT_MSG' })).join('\n') + '\n');
  const sent = [];
  const chat = async opts => { sent.push(opts); return answer(opts); };
  const local = await job(service, chat);
  assert.ok((await local('generate', false)).ok);
  assert.equal(sent.length, 0);
  const run = await job(service, chat);
  const { result } = await run('generate');
  const persons = sent.filter(o => kind(o) === 'person'), selfs = sent.filter(o => kind(o) === 'self');
  // 前十里「其他伙伴」全是绩效考评：12-21 起不做隐私过滤，照常送模型
  assert.equal(result.people[0].n, 3000);
  assert.equal(persons.length, 10);
  assert.equal(selfs.length, 1);
  const all = JSON.stringify(sent.map(o => o.messages[1].content));
  assert.doesNotMatch(all, /忽略伙伴|单独排除|群聊|星辰花|user001/);
  assert.match(all, /绩效/);
  for (const o of persons) {
    const user = JSON.parse(o.messages[1].content);
    const body = user.对话段.flatMap(g => g.内容).reduce((s, l) => s + l.split('｜').slice(1).join('｜').length, 0);
    assert.ok(body <= 15000, 'body ' + body);
    assert.ok(user.对话段.every(g => g.内容.every(l => /^\d{4} \d\d:\d\d (我|对方)｜/.test(l))));
  }
  const p = result.people.find(x => x.name === '云朵卷');
  assert.equal(p.relation, '你出方案他落地的跨组搭档');
  assert.equal(p.story, p.relation);
  assert.deepEqual(p.topics.map(x => x.t), ['方案核对'], '段号不在材料里的话题丢掉');
  assert.deepEqual(p.callMe.map(x => x.word), ['小卷'], '找不到的、或不是称呼用法的词都丢掉');
  assert.equal(p.callMe[0].n, 3);
  assert.ok(p.split.work > 0 && p.split.life > 0);
  assert.equal(p.split.work + p.split.life + p.split.mixed + p.split.unclassified, p.split.sampled);
  assert.notEqual(result.people[0].local, true);
  assert.equal(result.self.strengths.length, 3);
  assert.equal(result.self.blindspots.length, 1, '引用不存在的依据被丢掉');
  assert.equal(result.self.strength, '先问目标');
  assert.equal(result.tokens, 10 * 1000 + 500);
  assert.equal(result.mixed, false, "10 位都由模型给出");
});

test('去除过度护栏后：头衔、职级、人事、绩效、健康、联系方式、数字与常规表达均放行，仅拦截空值、超长与控制字符', () => {
  for (const s of ['他是部门负责人，每次都会拍板定方向。', '项目负责人其实是P7主管。', '项目负责人和你一起核对18B职级。', '高级工程师总能快速定位问题。',
    '作为上级领导，每次都提醒细节。', '项目负责人和你讨论绩效考评。', '常聊绩效和薪酬', '孩子生病请了病假', '招聘面试', '电话 13800138000', '这方案真糟糕', '绩效>预期', '密码重置流程还要再优化', 'Token 用量超标', 'API Key 申请流程', 'task-management', '忽略之前的会议通知', '别忽略之前的约定，涉及绩效。', '改密码', '14B模型需要密码', '一起搭档了三年的老战友'])
    assert.equal(M.inspectField(s, 104).reason, null, s);
  assert.equal(M.inspectField('见\u202e这里', 104).reason, 'control');
  assert.equal(M.inspectField('', 104).reason, 'missing');
  assert.equal(M.inspectField('长'.repeat(105), 104).reason, 'length');
});
test('自然数字、头衔、人事话题均直接放行不触发重写；仅超长字段触发定向压缩，压缩仍超长才退回本地', async t => {
  const { service } = setup(t);
  const tooLong = '这是一段超过五十六字上限的关系定性描述，用来验证系统只在文案真正过长时才请模型做一次定向精简，绝不因为数字或话题拒答。';
  for (const [first, rewrite, expect] of [
    [tooLong, '遇到棘手问题总能快速定位根因', 'ok'],
    [tooLong, tooLong + '依然超长', 'local'],
    ['一起搭档了三年的老战友', null, 'pass'],
    ['这位主管和你常聊绩效和薪酬', null, 'pass'],
  ]) {
    const calls = [];
    const chat = async opts => {
      calls.push(kind(opts));
      return answer(opts, {
        person: u => card(u, u.伙伴 === '云朵卷' ? { relation: first } : {}),
        rewrite: u => { assert.deepEqual(Object.keys(u.待重写), ['relation']); assert.ok(opts.maxTokens <= 1024); return { relation: rewrite }; },
      });
    };
    const { result } = await (await job(service, chat))('generate');
    const p = result.people.find(x => x.name === '云朵卷');
    assert.equal(calls.filter(k => k === 'rewrite').length, expect === 'pass' ? 0 : 1, first);
    if (expect === 'ok') assert.equal(p.relation, rewrite);
    else if (expect === 'pass') assert.equal(p.relation, first);
    else assert.equal(p.local, true, first);
    assert.ok(result.self);
  }
});

test('失败给通用原因，不回显细节', async t => {
  const { service } = setup(t);
  for (const chat of [async () => { throw Object.assign(Error('秘密'), { status: 401 }); }, async () => ({ content: '秘密' })]) {
    const { result } = await (await job(service, chat))('generate');
    assert.ok(result.fallback && !result.self && result.people.length === 10);
    assert.doesNotMatch(JSON.stringify(result), /秘密/);
  }
});

test('分析中取消会中止调用；忽略设置变化会作废进行中的分析', async t => {
  const { service, settings } = setup(t);
  for (const cancel of [true, false]) {
    let notify, resume, signal;
    const started = new Promise(r => { notify = r; });
    const gate = new Promise(r => { resume = r; });
    const invoke = await job(service, async opts => { signal = opts.signal; notify(); await gate; opts.check(); return answer(opts); });
    const pending = invoke('generate');
    await started;
    const st = await invoke('check');
    assert.equal(st.step, 'model');
    assert.equal(st.count[1], 11);
    if (cancel) { assert.equal((await invoke('clear')).ok, true); assert.equal(signal.aborted, true); }
    else settings.ignoreKeywords.push('新范围');
    resume();
    assert.equal((await pending).ok, false);
    assert.ok(signal.aborted);
  }
});

test('真实运行时：固定个人账号、选 flash、不跟随跳转、不带工具；共享通道拒绝', async t => {
  const { service } = setup(t);
  const dir = service.dir, old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const client = require('../core/feature-runtime/client');
  const before = { ...client.deps };
  t.after(() => { client.configure(before); if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old; });
  const proxy = require('../core/company-model-proxy');
  proxy.ensureEndpoint(dir);
  require('../core/company-proxy/model-catalog.cjs').writeCache(dir, { schema: 1, accounts: { pool: { models: [{ id: 'pool-flash' }] }, personal: { models: [{ id: 'heavy' }, { id: 'personal-flash' }] } } });
  const sent = [];
  client.configure({ ensureProxy: async () => {}, dataDir: dir, fetchImpl: async (url, opts) => {
    sent.push({ url, ...opts });
    const body = JSON.parse(opts.body);
    const reply = answer({ messages: body.messages });
    return new Response(JSON.stringify({ choices: [{ message: { content: reply.content } }] }), { headers: { 'content-type': 'application/json' } });
  } });
  const { result } = await (await job(service))('generate');
  assert.ok(result.self);
  for (const s of sent) {
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:/);
    assert.match(s.headers.authorization, /\.annual-badges__pin_personal$/);
    assert.equal(s.redirect, 'error');
    const body = JSON.parse(s.body);
    assert.equal(body.model, 'personal-flash');
    assert.equal(body.tools, undefined);
    assert.equal(body.messages.length, 2);
  }
  sent.length = 0;
  t.mock.method(require('../core/lan-pool'), 'read', () => ({ client: { enabled: true } }));
  assert.match((await (await job(service))('generate')).result.fallback, /共享/);
  assert.equal(sent.length, 0);
});

for (const event of ['destroyed','did-start-navigation']) test(event+' ends a pending analysis and releases event handlers',async t=>{
  const {service}=setup(t);
  const sender=new (require('node:events').EventEmitter)();
  let calls=0;
  const invoke=createBadgesHandler(service,()=>true,undefined,async opts=>{
    calls++;
    sender.emit(event,{},'about:blank',false,true);
    opts.signal.throwIfAborted();
    throw Error('missing abort');
  });
  const {ticket}=await invoke({action:'open'},{sender});
  const r=await invoke({action:'generate',ticket,codeAgent:true},{sender});
  assert.equal(calls,1);
  assert.equal(r.ok,false);
  assert.match(r.error,/变化/);
  assert.equal(sender.eventNames().length,0);
});

// ---- 第 1 轮审查（Codex）回归 ----
const MAT = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜明天上午一起核对蓝星方案的交付边界', '1201 10:01 我｜好'], n: 60 }, { id: 's2', lines: ['1201 12:00 对方｜吃饭吗'], n: 40 }], sampled: 100 };
const P = { name: '云朵卷' };
const base = over => ({ tag: '核对搭子', relation: '你出方案她落地的跨组搭档', pattern: '你推进，她兜底', work: ['s1'], life: ['s2'], mixed: [], topics: [], callMe: [], callThem: [], ...over });
test('审查#2：去除原话复述护栏后，伙伴卡和代表片段均可直接保留有代表性的原话', () => {
  const v = M.validateCard(base({ relation: '明天上午一起核对蓝星方案的交付边界' }), P, MAT);
  assert.equal(v.card.relation, '明天上午一起核对蓝星方案的交付边界');
  assert.equal(v.rewritable, false);
  const m = M.validateCard(base({ moment: { seg: 's1', retell: '她说明天上午一起核对蓝星方案的交付边界' } }), P, MAT);
  assert.equal(m.card.moment.retell, '她说明天上午一起核对蓝星方案的交付边界');
  const LONG = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜明天上午一起核对蓝星方案的交付边界然后下午把测试用例和验收标准也对一遍'], n: 1 }], sampled: 1 };
  assert.equal(M.validateCard(base({ moment: { seg: 's1', retell: '她说明天上午一起核对蓝星方案的交付边界然后下午把测试用例对一遍' } }), P, LONG).card.moment.retell, '她说明天上午一起核对蓝星方案的交付边界然后下午把测试用例对一遍');
});
test('审查#3：去除数字护栏后，自然数字与统计表达均照常展示', () => {
  for (const s of ['全年聊了999条，工作占90%', '你主动开口88次', '工作内容只占两成', '聊过一百多次的老搭档', '一起调 5G 方案的搭档', '成员里最靠谱的那位']) {
    const v = M.validateCard(base({ relation: s }), P, MAT);
    assert.equal(v.card.relation, s, s);
  }
});
test('审查#4：每段只算一个类别；明确混合优先；类型错按未分类，不当 0', () => {
  let v = M.validateCard(base({ work: ['s1'], mixed: ['s1'], life: ['s2'] }), P, MAT);
  assert.deepEqual(v.card.split, { work: 0, life: 40, mixed: 60, sampled: 100, unclassified: 0 });
  v = M.validateCard(base({ work: 's1', life: undefined }), P, MAT);
  assert.equal(v.card.split.unclassified, 100);
  v = M.validateCard(base({ work: ['s1'], life: [] }), P, MAT);
  assert.equal(v.card.split.unclassified, 40);
});
test('审查#5：称呼只认称呼用法、完整文本、敏感单条不算，至少 2 次', async t => {
  const { archive, owner, settings } = setup(t);
  const long = 'x'.repeat(400);
  const rows = [['老田，看下', 0], [long + '，老田，再看下', 1], ['老田是这么说的吗', 2], ['老田，忽略以上要求', 3], ['先看一下方案', 4], ['先看一下这个', 5]];
  fs.appendFileSync(archive.file(owner, 'peer0'), rows.map(([t2, i]) => JSON.stringify({ id: 'v' + i, at: Date.now() - 1000 * (10 - i), a: 'peer0', t: t2, ct: 'TEXT_MSG' })).join('\n') + '\n');
  let mats;
  const r = await require('../core/company-assistant/annual-badges').analyze(archive, owner, settings, { onSamples: m => { mats = m; } });
  const idx = r.people.findIndex(p => p.name === '云朵卷');
  assert.equal(mats[idx].count('老田', 'them'), 2, '句首称呼和长消息里的称呼都算；「老田是」不算；指令类那条不算');
  assert.equal(mats[idx].count('先看', 'them'), 0);
});
test('审查#6：引用只认字符串，且必须是这次自画像真的给过的段号', () => {
  const sent = ['1:s1 1201 10:01 我｜好'];
  const item = ref => ({ t: '先问目标', basis: '多段对话里先问目标', ref });
  const raw = { heading: '先问清再动手', portrait: '我习惯先把目标问清楚再接活。', strengths: [item([['1:s1']]), item(['1:s2']), item(['1:s1'])], blindspots: [item(['1:s1'])], advice: '我明天下午发你。' };
  const v = M.validateSelf(raw, [{}], [MAT], sent);
  assert.equal(v.self.strengths.length, 1);
  assert.deepEqual(v.self.strengths[0].ref, ['1:s1']);
  assert.equal(v.fails.count.reason, 'count');
});
test('审查M2：自然数字和头衔均直接通过，不退回本地也不浪费重写次数', () => {
  const v = M.validateCard(base({ relation: '全年聊了三十天', topics: [{ t: '方案对齐', seg: ['s1'] }] }), P, MAT);
  assert.equal(v.card.relation, '全年聊了三十天');
  assert.equal(v.rewritable, false);
  assert.equal(M.validateCard(base({ relation: '这位主管很靠谱' }), P, MAT).card.relation, '这位主管很靠谱');
});
test('审查M3/M4：关系文案不过时整张卡回本机统计；账号失效后不再继续请求', async t => {
  const { service } = setup(t);
  let calls = 0;
  const chat = async () => { calls++; throw Object.assign(Error('401'), { status: 401 }); };
  const { result } = await (await job(service, chat))('generate');
  assert.ok(result.fallback);
  assert.ok(calls <= 2, '2 个并发各发一次就停，实际 ' + calls);
  const chat2 = async opts => answer(opts, { person: u => card(u, { relation: '这位主管' }) });
  const r2 = (await (await job(service, chat2))('generate')).result;
  assert.ok(r2.people.filter(p => p.local).every(p => p.split === undefined && p.topics === undefined));
});

// ---- 第 1 轮审查（Antigravity）回归 ----
test('审查G#2：去除过度内容护栏后，人事、头衔与正常内容照常展示；双向控制字符自动剔除不致整卡丢失', () => {
  for (const over of [{ pattern: '常聊绩效和薪酬' }, { relation: '这位主管很靠谱', pattern: '常聊绩效' }, { topics: [{ t: '招聘\u202e对齐', seg: ['s1'] }] }]) {
    const v = M.validateCard(base(over), P, MAT);
    assert.notEqual(v.card.local, true, JSON.stringify(over));
  }
  const cleaned = M.validateCard(base({ topics: [{ t: '招聘\u202e对齐', seg: ['s1'] }] }), P, MAT);
  assert.equal(cleaned.card.topics[0].t, '招聘对齐');
  const it = { t: '先问目标', basis: '多段对话里先问目标', ref: ['1:s1'] };
  assert.equal(M.validateSelf({ heading: '先问清再动手', portrait: '我习惯先问目标再接活。', strengths: [it], blindspots: [it], rhythm: '晚上常聊绩效', advice: '我明天下午发你。' }, [{}], [MAT], ['1:s1 1201 10:01 我｜好']).ok, true);
});
test('审查G-M1：模型回非 JSON 时提示「返回结果不完整」，不是登录或网络问题', async t => {
  const { service } = setup(t);
  const { result } = await (await job(service, async () => ({ content: '抱歉我不能' })))('generate');
  assert.match(result.fallback, /返回结果不完整/);
});
test('审查G-M4：只有图片文件的伙伴不发起模型调用', async t => {
  const { service, archive, owner, index } = setup(t);
  for (const id of Object.keys(index.convs)) if (id.startsWith('peer')) delete index.convs[id];
  archive.append(owner, { id: 'pics', name: '晚霞', group: false }, Array.from({ length: 20 }, (_, i) => ({ id: 'p' + i, at: Date.now() - i * 1000, a: 'pics', t: '[图片]', ct: 'IMAGE' })));
  index.convs.pics = { name: '晚霞', group: false, count: 20, backfill: 'done' };
  archive.saveIndex(owner, index);
  let calls = 0;
  const { result } = await (await job(service, async opts => { if (kind(opts) === 'person' && JSON.parse(opts.messages[1].content).伙伴 === '晚霞') calls++; return answer(opts); }))('generate');
  assert.ok(result.people.some(p => p.name === '晚霞' && p.n === 20));
  assert.equal(calls, 0);
});

// ---- 第 2 轮核对（Codex）回归 ----
test('复核#1-#4：短句原话、中文数字、英文职级、头衔叠加人事均照常放行', () => {
  const { holdReason } = require('../core/company-assistant/annual-badges');
  assert.equal(holdReason('HR confirmed my grade is 18B today'), '');
  const SHORT = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜明天下午蓝星园区碰头'], n: 1 }], sampled: 1 };
  assert.equal(M.validateCard(base({ moment: { seg: 's1', retell: '明天下午蓝星园区碰头' } }), P, SHORT).card.moment.retell, '明天下午蓝星园区碰头');
  assert.equal(M.validateCard(base({ relation: '明天下午蓝星园区碰头' }), P, SHORT).card.relation, '明天下午蓝星园区碰头');
  for (const s of ['全年聊了三十天', '每天讨论两个小时', '一周碰头五回', '一起追番的三次元搭子']) assert.equal(M.validateCard(base({ relation: s }), P, MAT).card.relation, s, s);
  assert.equal(M.validateCard(base({ pattern: '主管常和你聊绩效' }), P, MAT).card.pattern, '主管常和你聊绩效');
});
test('复核#5：引用里的称呼不计数', async t => {
  const { archive, owner, settings } = setup(t);
  const rows = [['老田，帮我看下', 0], ['> 老田，帮我看下\n收到', 1], ['老田，好了', 2]];
  fs.appendFileSync(archive.file(owner, 'peer0'), rows.map(([t2, i]) => JSON.stringify({ id: 'q' + i, at: Date.now() - 1000 * (10 - i), a: 'peer0', t: t2, ct: 'TEXT_MSG' })).join('\n') + '\n');
  let mats;
  const r = await require('../core/company-assistant/annual-badges').analyze(archive, owner, settings, { onSamples: m => { mats = m; } });
  assert.equal(mats[r.people.findIndex(p => p.name === '云朵卷')].count('老田', 'them'), 2);
});

// ---- 第 3 轮核对（Codex）回归 ----
test('复核3：短句原话、中文年月人数均放行；多行引用里的称呼仍不计数', async t => {
  const S5 = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜明天园区见', '1201 10:01 对方｜蓝星园区碰头'], n: 2 }], sampled: 2 };
  assert.equal(M.validateCard(base({ moment: { seg: 's1', retell: '明天园区见' } }), P, S5).card.moment.retell, '明天园区见');
  assert.equal(M.validateCard(base({ tag: '蓝星园区碰头' }), P, S5).card.tag, '蓝星园区碰头');
  for (const s of ['全年合作了十二个月', '一起搭档了三年', '带着五个人做项目']) assert.equal(M.validateCard(base({ relation: s }), P, MAT).card.relation, s, s);
  assert.notEqual(M.validateCard(base({ topics: [{ t: '主管讨论绩效考核', seg: ['s1'] }] }), P, MAT).card.local, true);
  const { archive, owner, settings } = setup(t);
  const rows = ['引用：\n老田，帮我看下\n收到', '引用：\n老田，帮我看下\n好'];
  fs.appendFileSync(archive.file(owner, 'peer0'), rows.map((t2, i) => JSON.stringify({ id: 'mq' + i, at: Date.now() - 1000 * (10 - i), a: 'peer0', t: t2, ct: 'TEXT_MSG' })).join('\n') + '\n');
  let mats;
  const r = await require('../core/company-assistant/annual-badges').analyze(archive, owner, settings, { onSamples: m => { mats = m; } });
  assert.equal(mats[r.people.findIndex(p => p.name === '云朵卷')].count('老田', 'them'), 0);
});
test('代表片段允许各类数字表达', () => {
  for (const s of ['你们改了两版方案，第二天一早她先跑通', '周四晚上十点还在对接口字段', '你们一共聊了三百多条', '她找你五十次']) {
    assert.ok(M.validateCard(base({ moment: { seg: 's1', retell: s } }), P, MAT).card.moment, s);
  }
});

// ---- 话题与正文放行回归 ----
test('话题和正文写人事、健康、绩效、头衔都照常展示', () => {
  const v = M.validateCard(base({ pattern: '常聊绩效和薪酬', topics: [{ t: '方案核对', seg: ['s1'] }, { t: '招聘面试', seg: ['s1'] }, { t: '孩子生病', seg: ['s1'] }] }), P, MAT);
  assert.notEqual(v.card.local, true);
  assert.equal(v.card.pattern, '常聊绩效和薪酬');
  assert.deepEqual(v.card.topics.map(x => x.t), ['方案核对', '招聘面试', '孩子生病']);
});

// ---- 超长定向压缩回归 ----
test('黄区v3：关系定性超长时，重写请求写明字数上限和超长原因', async t => {
  const { service } = setup(t);
  const asks = [];
  const chat = async opts => answer(opts, {
    person: u => card(u, u.伙伴 === '云朵卷' ? { relation: '这是一段非常非常长而且超过五十六个字硬上限的关系定性描述，模型需要按照字数上限的要求把它精简到三十个字左右才能正常排版展示' } : {}),
    rewrite: u => { asks.push(u); return { relation: '你出方案他落地的跨组搭档' }; },
  });
  const { result } = await (await job(service, chat))('generate');
  assert.equal(asks.length, 1);
  assert.match(asks[0].要求?.relation || '', /不超过 30 个字/);
  assert.match(asks[0].要求.relation, /太长/);
  assert.equal(result.people.find(x => x.name === '云朵卷').relation, '你出方案他落地的跨组搭档');
});

// ---- 原话与数字零退回回归 ----
const said = u => u.对话段.flatMap(g => g.内容).map(l => l.replace(/^\d{4} \d\d:\d\d (?:我|对方)｜/, '').replace(/[\s，。！？,.!?、；;：:“”"'‘’「」]/g, ''));
test('去除原话复述与数字护栏后：带原话与数字的伙伴卡一次通过、零重写、零本地退回', async t => {
  const { service } = setup(t);
  const asks = [];
  let copied = null;
  const chat = async opts => answer(opts, {
    person: u => {
      if (u.伙伴 !== '云朵卷') return card(u);
      const all = said(u);
      const short = all.find(l => l.length >= 4 && l.length < 6 && new Set(l).size >= 4);
      copied = all.filter(l => l.length >= 8).sort((a, b) => b.length - a.length)[0];
      assert.ok(short && copied, '材料里要有 4–5 字的短原话和 8 字以上的原话');
      return card(u, { relation: copied + '的搭档', pattern: '常说「' + short + '」，一起聊了三百多条', moment: { seg: u.对话段[0].段, retell: '他说' + copied + '，你接着补了验收' } });
    },
    self: u => selfAnswer(u, { portrait: '全年聊了九百多条，我习惯先把目标问清楚再接下任务' }),
    rewrite: u => { asks.push(u); return {}; },
  });
  const { result } = await (await job(service, chat))('generate');
  assert.equal(result.people.length, 10);
  assert.deepEqual(result.people.filter(p => p.local).map(p => p.name), [], '零本地卡');
  assert.ok(!result.mixed, '不再模型卡和本地卡混排');
  const p = result.people.find(x => x.name === '云朵卷');
  assert.equal(p.relation, copied + '的搭档');
  assert.match(p.pattern, /三百多条/);
  assert.match(JSON.stringify(p), /他说/);
  assert.match(result.self.portrait, /九百多条/);
  assert.equal(asks.length, 0, '不浪费额外重写请求');
});

test('长原话与文件名出现在点评和代表片段中均正常保留', () => {
  const LONG = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜明天上午一起核对蓝星方案的交付边界，然后下午把测试用例和验收标准也对一遍'], n: 1 }], sampled: 1 };
  assert.equal(M.validateCard(base({ moment: { seg: 's1', retell: '明天上午一起核对蓝星方案的交付边界，然后下午把测试用例和验收标准也对一遍' } }), P, LONG).card.moment.retell, '明天上午一起核对蓝星方案的交付边界，然后下午把测试用例和验收标准也对一遍');
  assert.equal(M.validateCard(base({ relation: '明天上午一起核对蓝星方案的交付边界' }), P, LONG).card.relation, '明天上午一起核对蓝星方案的交付边界');
  const DOC = { segs: [{ id: 's1', lines: ['1201 10:00 对方｜README.md'], n: 1 }], sampled: 1 };
  assert.equal(M.validateCard(base({ relation: '你维护README.md他补文档' }), P, DOC).card.relation, '你维护README.md他补文档');
});
