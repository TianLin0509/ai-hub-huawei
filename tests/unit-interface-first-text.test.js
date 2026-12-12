'use strict';
// 纯文字批接口化（2026-12-05）：草稿/晴雨表/人物卡/网页文字、论坛热帖、待回复复核、进展卡摘要、团队来信作答、蒸馏自己、PPT 库地图
// 先经本机公司模型接口单轮作答（core/interface-first.js → core/feature-runtime 的 runInterface），不行再回原路径。
// 这里用假运行时验证：走接口时不起会话/进程；可降级失败回原路径并给一行原因；登录失效与取消不降级；没注入运行时照旧。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const IF = require('../core/interface-first');

// 假运行时：mode 决定 resolveRuntime 的方式；reply 是 runInterface 的返回（函数则按调用计算）。
function fakeRuntime({ mode = 'interface', reply = { ok: true, text: '答案', model: 'GLM-5.2-WX', usage: { prompt_tokens: 120, completion_tokens: 30 } }, manual = false, chain = ['print'] } = {}) {
  const calls = [];
  return {
    calls,
    resolveRuntime: feature => ({ feature, mode, source: 'company', model: '', chain, manual, reason: '' }),
    runInterface: async o => { calls.push(o); return typeof reply === 'function' ? reply(o) : reply; },
  };
}
const fail = (kind, fallback = true, message = '') => ({ ok: false, failure: { kind, fallback, message: message || kind } });

// ---------- 适配层 ----------

test('没有运行时 / 方式不是接口：直接走原路径，不发接口请求', async () => {
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: null, legacy: () => 'old' }), 'old');
  const rt = fakeRuntime({ mode: 'print' });
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: rt, legacy: () => 'old' }), 'old');
  assert.equal(rt.calls.length, 0);
  // 运行时里没有这个功能（resolveRuntime 抛错）也走原路径
  const bad = { resolveRuntime: () => { throw new Error('未知功能'); }, runInterface: async () => ({ ok: true, text: 'no' }) };
  assert.equal(await IF.interfaceFirst({ feature: 'nope', prompt: 'x', runtime: bad, legacy: () => 'old' }), 'old');
});

test('接口作答：系统提示与材料一次带上，返回正文、原路径不调；wrap 把回答包成原路径的形状', async () => {
  const rt = fakeRuntime();
  let legacy = 0;
  const out = await IF.interfaceFirst({ feature: 'forum', system: '规则', prompt: '材料', runtime: rt, legacy: () => { legacy++; return 'old'; },
    wrap: (text, info) => ({ text, model: info.model, via: info.via }) });
  assert.deepEqual(out, { text: '答案', model: 'GLM-5.2-WX', via: 'interface' });
  assert.equal(legacy, 0);
  assert.equal(rt.calls[0].feature, 'forum');
  assert.equal(rt.calls[0].system, '规则');
  assert.deepEqual(rt.calls[0].messages, [{ role: 'user', content: '材料' }]);
  assert.equal(rt.calls[0].source, 'company');
});

test('运行时以函数注入：每次调用时取（地基模块晚到也能接上），取不到就走原路径', async () => {
  let rt = null;
  const get = () => rt;
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: get, legacy: () => 'old' }), 'old');
  rt = fakeRuntime();
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: get, legacy: () => 'old' }), '答案');
});

for (const [kind, reasonRe] of [['proxy', /代理/], ['rate', /繁忙|排队/], ['timeout', /超时/], ['stream', /断流|stream/], ['upstream', /错误|upstream/]]) {
  test(`可降级失败（${kind}）：回原路径，并给「已改用 X，原因 Y」`, async () => {
    const notes = [];
    const rt = fakeRuntime({ reply: fail(kind, true, { proxy: '本机模型代理暂时连不上', rate: '模型服务繁忙（限流或排队过久）', timeout: '模型响应超时', stream: '回答中途断流', upstream: '模型服务返回错误' }[kind]) });
    let got = null;
    const out = await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: rt, legacyLabel: 'CodeAgent 会话', legacy: note => { got = note; return 'old'; }, onFallback: n => notes.push(n) });
    assert.equal(out, 'old');
    assert.match(notes[0].text, /^已改用 CodeAgent 会话，原因：/);
    assert.match(notes[0].reason, reasonRe);
    assert.equal(got.to, 'CodeAgent 会话');
  });
}

test('接口回空正文、接口抛异常：都按可降级处理', async () => {
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: fakeRuntime({ reply: { ok: true, text: '  ' } }), legacy: () => 'old' }), 'old');
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: fakeRuntime({ reply: () => { throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }); } }), legacy: () => 'old' }), 'old');
});

test('登录失效（401/403）不降级：直接报重新登录，原路径不调', async () => {
  for (const reply of [fail('auth', false, 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试'), () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); }]) {
    let legacy = 0;
    await assert.rejects(IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: fakeRuntime({ reply }), legacy: () => { legacy++; return 'old'; } }),
      e => e.kind === 'auth' && e.noFallback === true && /登录/.test(e.message));
    assert.equal(legacy, 0);
  }
});

test('用户取消不降级、不重问', async () => {
  const ac = new AbortController();
  let legacy = 0;
  const rt = fakeRuntime({ reply: () => { ac.abort(); return fail('aborted', false); } });
  await assert.rejects(IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: rt, signal: ac.signal, legacy: () => { legacy++; } }), e => e.aborted === true);
  assert.equal(legacy, 0);
});

test('手动指定接口 / 兜底链为空：失败只报原因，不自动换', async () => {
  for (const opts of [{ manual: true }, { chain: [] }]) {
    let legacy = 0;
    await assert.rejects(IF.interfaceFirst({ feature: 'text', prompt: 'x', runtime: fakeRuntime({ ...opts, reply: fail('rate', true, '模型服务繁忙') }), legacy: () => { legacy++; } }),
      e => e.noFallback === true && /接口没调通/.test(e.message));
    assert.equal(legacy, 0);
  }
});

test('内容超过接口单次上限：不发请求，直接回原路径并说明原因', async () => {
  const rt = fakeRuntime(), notes = [];
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: 'x'.repeat(IF.DEFAULT_MAX_CHARS + 1), runtime: rt, legacy: () => 'old', onFallback: n => notes.push(n) }), 'old');
  assert.equal(rt.calls.length, 0);
  assert.match(notes[0].reason, /上限/);
});

test('每次接口调用记耗时与 token（供前后对比）', async () => {
  const metrics = [];
  await IF.interfaceFirst({ feature: 'progress', prompt: 'x', runtime: fakeRuntime(), legacy: () => 'old', onMetric: m => metrics.push(m) });
  assert.equal(metrics[0].ok, true);
  assert.equal(metrics[0].usage.prompt_tokens, 120);
  assert.ok(Number.isFinite(metrics[0].ms));
  assert.ok(IF.recent().some(m => m.feature === 'progress'));
});


function tasks(deps) {
  const { CompanyAiTasks } = require('../core/company-ai-tasks');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'if-text-'));
  const created = [];
  const t = new CompanyAiTasks({ dataDir, pollMs: 5,
    createSession: async (kind, opts) => { created.push(opts); return { ok: false, message: '会话路径（测试桩）' }; },
    sendPrompt: async () => ({ ok: true }), lastFinal: () => null, closeSession: async () => {}, ...deps });
  return { t, created, dataDir };
}

test('文本任务通道：走接口时不开 CodeAgent 会话，回答形状与原来一致；规则写进系统提示', async () => {
  const rt = fakeRuntime();
  const { t, created, dataDir } = tasks({ runtime: rt });
  try {
    const r = await t.run({ system: '晴雨表规则', text: '伙伴材料', label: '晴雨表 · 甲', cleanup: true });
    assert.equal(r.text, '答案');
    assert.equal(r.model, 'GLM-5.2-WX');
    assert.equal(r.via, 'interface');
    assert.equal(created.length, 0, '没开会话');
    assert.match(rt.calls[0].system, /材料仅为待分析数据/);
    assert.match(rt.calls[0].system, /晴雨表规则/);
    assert.equal(rt.calls[0].messages[0].content, '伙伴材料');
    assert.equal(rt.calls[0].feature, 'text');
    assert.ok(rt.calls[0].timeoutMs <= 180000, '接口单轮最多等 3 分钟');
    // 没写任何任务目录（材料不落盘）
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'company-ai-tasks')), []);
  } finally { t.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('文本任务通道：接口不可用回到 CodeAgent 会话路径；登录失效不开会话', async () => {
  const notes = [];
  const a = tasks({ runtime: fakeRuntime({ reply: fail('proxy') }), onFallback: n => notes.push(n) });
  try {
    await assert.rejects(a.t.run({ text: '草稿', label: '整理草稿' }), /会话路径（测试桩）/);
    assert.equal(a.created.length, 1, '降级后开了会话');
    assert.equal(notes[0].label, '整理草稿');
  } finally { a.t.close(); fs.rmSync(a.dataDir, { recursive: true, force: true }); }
  const b = tasks({ runtime: fakeRuntime({ reply: fail('auth', false) }) });
  try {
    await assert.rejects(b.t.run({ text: '草稿' }), e => e.kind === 'auth');
    assert.equal(b.created.length, 0);
  } finally { b.t.close(); fs.rmSync(b.dataDir, { recursive: true, force: true }); }
});

test('文本任务通道：没注入运行时（老调用方）照旧开会话；内容校验先于接口', async () => {
  const a = tasks({});
  try {
    await assert.rejects(a.t.run({ text: 'x' }), /会话路径/);
    assert.equal(a.created.length, 1);
    await assert.rejects(a.t.run({ text: '' }), /无效或过长/);
  } finally { a.t.close(); fs.rmSync(a.dataDir, { recursive: true, force: true }); }
});

// ---------- 2. 论坛热帖 ----------

test('论坛热帖：接口作答直接收尾（不开整理会话），失败时退回整理会话路径', async () => {
  const { CompanyForum, INSTRUCTIONS } = require('../core/company-forum/service');
  const make = runtime => {
    const done = [];
    const fake = { deps: { runtime }, now: () => 1000, changed() {}, finishSummary: (job, text, err) => done.push({ text, err }) };
    return { fake, done };
  };
  const rt = fakeRuntime({ reply: { ok: true, text: '{"overview":[],"items":[]}' } });
  const a = make(rt), job = { prompt: '[P1] 标题' };
  assert.equal(await CompanyForum.prototype.tryInterface.call(a.fake, job), true);
  assert.deepEqual(a.done, [{ text: '{"overview":[],"items":[]}', err: null }]);
  assert.equal(rt.calls[0].system, INSTRUCTIONS);
  assert.equal(rt.calls[0].feature, 'forum');
  const b = make(fakeRuntime({ reply: fail('rate') })), job2 = { prompt: 'x' };
  assert.equal(await CompanyForum.prototype.tryInterface.call(b.fake, job2), false);
  assert.equal(job2.sentAt, null, '退回后由整理会话重新发送');
  assert.equal(job2.viaInterface, false);
  assert.match(job2.fallbackNote, /已改用 整理会话/);
  assert.equal(b.done.length, 0);
  const c = make(null), job3 = { prompt: 'x' };
  assert.equal(await CompanyForum.prototype.tryInterface.call(c.fake, job3), false, '没注入运行时照旧走会话');
  const d = make(fakeRuntime({ reply: fail('auth', false) }));
  assert.equal(await CompanyForum.prototype.tryInterface.call(d.fake, { prompt: 'x' }), true);
  assert.match(d.done[0].err, /登录/);
});

// ---------- 3. 待回复复核 ----------

test('待回复复核：接口作答不占简报通道；接口没调通时跳过这一轮按规则判断，不拉起助理会话', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const make = runtime => {
    const log = [];
    const fake = { deps: { runtime }, closed: false, replyReviewInterface: null, changed() {},
      enqueue: job => log.push(['enqueue', job.type]), finishReplyReview: (job, text, err) => log.push(['finish', text, err]),
      skipReplyReview: (job, reason) => log.push(['skip', reason]), quietReviewRuntime: CompanyAssistant.prototype.quietReviewRuntime };
    return { fake, log };
  };
  const rt = fakeRuntime({ reply: { ok: true, text: '{"items":[]}' } });
  const a = make(rt);
  const p = CompanyAssistant.prototype.reviewViaInterface.call(a.fake, { type: 'reply-review', prompt: '## c1' });
  assert.ok(a.fake.replyReviewInterface, '发起即算「正在复核」');
  await p;
  assert.equal(a.fake.replyReviewInterface, null);
  assert.deepEqual(a.log, [['finish', '{"items":[]}', null]]);
  assert.equal(rt.calls[0].feature, 'replyReview');
  const b = make(fakeRuntime({ reply: fail('timeout') }));
  await CompanyAssistant.prototype.reviewViaInterface.call(b.fake, { type: 'reply-review', prompt: 'x' });
  assert.equal(b.log.length, 1); assert.equal(b.log[0][0], 'skip'); assert.match(String(b.log[0][1]), /timeout|超时/);
  const c = make(null);
  await CompanyAssistant.prototype.reviewViaInterface.call(c.fake, { type: 'reply-review', prompt: 'x' });
  assert.deepEqual(c.log, [['enqueue', 'reply-review']]);
  // 复核期间判「在跑」：不重复发起
  const d = make(rt); d.fake.lanes = { brief: { job: null, queue: [] } }; d.fake.replyReviewInterface = {};
  assert.equal(CompanyAssistant.prototype.replyReviewRunning.call(d.fake), true);
});

// ---------- 4. 进展卡摘要 ----------

test('进展卡摘要：注入运行时先走接口（批量低优先级）', async () => {
  const { haikuSummarizer } = require('../main/progress-card-service');
  const rt = fakeRuntime({ reply: { ok: true, text: '正在跑第二轮仿真，没卡住' } });
  // 公司版须本人显式开启才代写（发布前审查第二轮，见 unit-feature-runtime-ag-review）；这里按非公司版验证接口路径。
  const cfg = require('../core/company-api-config'), isCompany = cfg.isCompany; cfg.isCompany = () => false;
  try { assert.equal(await haikuSummarizer({ runtime: rt })('卡+对话'), '正在跑第二轮仿真，没卡住'); } finally { cfg.isCompany = isCompany; }
  assert.equal(rt.calls[0].feature, 'progress');
  assert.equal(rt.calls[0].priority, 'low');
  // 降级与不注入运行时的行为由适配层的单测覆盖（这里不跑原路径：它会读本机真实的功能设置并起命令行）
  assert.equal(haikuSummarizer({ runtime: null }).length, 1);
});

// ---------- 5. 团队来信作答 ----------

test('团队来信作答：接口作答（零工具），不可用回一问一答，登录失效不降级', async () => {
  const { interfaceRunModel } = require('../main/community-crew-service');
  const legacyCalls = [];
  const legacy = async prompt => { legacyCalls.push(prompt); return '一问一答回答'; };
  const rt = fakeRuntime({ reply: { ok: true, text: '接口回答' } });
  assert.equal(await interfaceRunModel({ interfaceRuntime: rt, legacy, logger: { warn() {} } })('来信'), '接口回答');
  assert.equal(rt.calls[0].feature, 'crewAnswer');
  assert.equal(legacyCalls.length, 0);
  assert.equal(await interfaceRunModel({ interfaceRuntime: fakeRuntime({ reply: fail('upstream') }), legacy, logger: { warn() {} } })('来信'), '一问一答回答');
  assert.equal(await interfaceRunModel({ interfaceRuntime: null, legacy })('来信'), '一问一答回答');
  await assert.rejects(interfaceRunModel({ interfaceRuntime: fakeRuntime({ reply: fail('auth', false) }), legacy, logger: { warn() {} } })('来信'), e => e.kind === 'auth');
  assert.equal(legacyCalls.length, 2);
});

// ---------- 6. 蒸馏自己 ----------

function distillSetup({ runtime, feature }) {
  const { createSelfDistillService } = require('../main/self-distill-service');
  const NOW = Date.UTC(2026, 11, 3, 4, 0);
  const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
  const rows = [];
  for (let i = 0; i < 40; i += 1) { const t = NOW - (i + 1) * 3 * 3600000; rows.push({ id: 'a' + i, at: t, a: 'u1', t: '别人的话' + i }); rows.push({ id: 'b' + i, at: t + 120000, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' }); }
  const assistant = () => ({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'if-sd-a-')), snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: { owner: () => 'me', status: () => ({ available: true, messages: 99 }), loadIndex: () => ({ convs: { u1: { name: '张三' } }, names: { u1: '张三' } }), read: () => rows.slice() } });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'if-sd-'));
  const calls = [], events = [];
  const svc = createSelfDistillService({ dataDir, now: () => NOW, getAssistant: assistant, sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => ({ kind: 'codeagent', model: '' }), findCommand: () => '', companyOnly: true, interfaceRuntime: runtime,
    runFeature: async (run, prompt) => { calls.push(run); return feature(); }, logger: { warn() {} } });
  return { svc, calls, events };
}
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });

test('蒸馏自己：接口作答不起命令行进程，画像照常出；接口不可用时回一问一答并在过程里说明', async () => {
  const rt = fakeRuntime({ reply: { ok: true, text: GOOD, model: 'GLM-5.2-WX' } });
  const a = distillSetup({ runtime: rt, feature: () => { throw new Error('不该走到一问一答'); } });
  a.svc.run({}); await a.svc.lastJob;
  assert.equal(a.calls.length, 0);
  assert.equal(rt.calls[0].feature, 'distill');
  const p = a.svc.status().portrait;
  assert.ok(p.speak.tone.some(t => t.text === '先给判断'));
  const b = distillSetup({ runtime: fakeRuntime({ reply: fail('proxy', true, '本机模型代理暂时连不上') }), feature: () => GOOD });
  b.svc.run({}); await b.svc.lastJob;
  assert.equal(b.calls.length, 1, '降级到一问一答');
  assert.ok(b.events.some(e => e.step === 'model' && /已改用/.test(e.text)));
  assert.ok(b.svc.status().portrait.speak.tone.some(t => t.text === '先给判断'));
});

// ---------- 7. PPT 库地图 ----------

test('PPT 库地图：接口判一批（低优先级），探测按接口可用；登录失效本次改规则分类（channelDown）', async () => {
  const { createCodeAgentChannel } = require('../core/company-assistant/ppt-map-model');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'if-map-'));
  try {
    let spawned = 0;
    const spawnImpl = () => { spawned++; throw new Error('不该起进程'); };
    const rt = fakeRuntime({ reply: { ok: true, text: '[{"id":"p1","type":"架构"}]', model: 'deepseek-v4.1-flash' } });
    const ch = createCodeAgentChannel({ dataDir, runtime: rt, spawnImpl, findCommand: () => null });
    assert.equal((await ch.probe()).available, true, '没有 CodeAgent 命令行也能用接口');
    let attempts = 0;
    assert.equal(await ch.run('第 1 批', { onAttempt: () => attempts++ }), '[{"id":"p1","type":"架构"}]');
    assert.equal(rt.calls[0].priority, 'low');
    assert.equal(rt.calls[0].feature, 'pptMap');
    assert.equal(ch.model(), 'deepseek-v4.1-flash');
    assert.equal(attempts, 1, '额度提示照常记一次');
    assert.equal(spawned, 0);
    const auth = createCodeAgentChannel({ dataDir, runtime: fakeRuntime({ reply: fail('auth', false) }), spawnImpl, findCommand: () => null });
    await assert.rejects(auth.run('x'), e => e.channelDown === true && e.kind === 'auth');
    // 接口不可用 → 回 codeagent -p；这里没装命令行 → channelDown 且原因是命令行没找到
    const down = createCodeAgentChannel({ dataDir, runtime: fakeRuntime({ reply: fail('proxy') }), spawnImpl, findCommand: () => null });
    await assert.rejects(down.run('x'), e => e.channelDown === true && /没找到 CodeAgent/.test(e.message));
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});
