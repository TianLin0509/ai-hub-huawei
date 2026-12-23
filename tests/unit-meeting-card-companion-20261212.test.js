'use strict';
// 会议伴侣卡片化（2026-12-12，治「一开录屏就卡死」）：理解、问答默认开 CodeAgent 卡片会话（共享 serve），不挂会议回查工具，
// 截图作为图片附在消息里；用户明确选终端时照旧终端；serve 起不来（会话实际是终端）时截图照旧只给文件名；
// 每轮最多附最新 4 张；一场会稳态只挂理解 + 问答 2 个会话，换新会话时旧的及时关，会后问答会话关掉。
// 返工 r1（Antigravity 复审）：附图层只对会议会话放开、拒收去图重发、补 withTranscript、终态只取最终回答、冷却期问答改道、问答不预热、取消真中断。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const hubConfig = require('../core/hub-config');
const routes = require('../core/codeagent-assistant-route');
const featureChoice = require('../core/feature-agent-choice');
// 会议默认方式两版不同：内部版走卡片，公开版走终端（core/feature-agent-choice.js 的 DEFAULT_CARD_FEATURES）。
// 公开版用户能手选卡片，所以卡片用例在公开版里先显式选「卡片模式」再跑；测默认方式的用例传 productDefault。
const INTERNAL = false;

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
function fixture(t, { runMode = 'serve', featureMode = '', model = 'Qwen3.6-27B', fallbackPty = false, engine = '', productDefault = false } = {}) {
  const realConfig = hubConfig.getConfig;
  hubConfig.getConfig = () => ({ ...realConfig(), codeagentRunMode: runMode });
  t.mock.method(routes, 'featureMode', (_dir, id) => (id === 'meeting' ? featureMode : ''));
  t.after(() => { hubConfig.getConfig = realConfig; });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-card-'));
  if (!INTERNAL && !productDefault) { // 同用户装了 CodeAgent、在「功能使用的 Agent」里把会议选成卡片模式
    routes.setFeaturePreference(root, 'meeting', { kind: 'codeagent-lite', model: '' });
    const backends = ['codeagent', 'codeagent-lite'].map(kind => ({ kind, available: true, models: [{ id: model }] })), session = featureChoice.session;
    t.mock.method(featureChoice, 'catalog', () => backends);
    t.mock.method(featureChoice, 'session', (dir, id, kind, opts) => session(dir, id, kind, opts, { backends })); // 测试机不一定装了 CodeAgent
  }
  const st = { now: 1_000_000, sessions: new Map(), created: [], closed: [], sends: [], finals: new Map(), busy: new Set(), interrupted: [], dropped: new Map(), sendHook: null };
  const deps = { dataDir: root, now: () => st.now, powerSaveBlocker: false, meetingModels: () => [{ id: model }],
    meetingAsr: { status: () => ({ ready: false }), close() {} },
    ...(engine ? { meetingTerminals: () => ({ codeagent: [{ id: model, label: model }] }) } : {}),
    getSession: id => st.sessions.get(id),
    // serve 起不来时建会话那一层按冷却改走终端：会话实际的运行方式变成 pty。
    createSession: async (kind, opts) => { st.created.push({ kind, opts }); st.sessions.set(opts.id, { ...opts, currentModel: { id: model }, codeagentRunMode: fallbackPty ? 'pty' : opts.codeagentRunMode }); },
    closeSession: async id => { st.closed.push(id); st.sessions.delete(id); },
    sendPrompt: async (id, prompt, _sub, options) => { st.sends.push({ id, prompt, attachments: options?.attachments || [] }); return (st.sendHook && st.sendHook(id, options)) || { ok: true }; },
    waitServeFallback: async () => true, imagesDroppedAt: id => st.dropped.get(id) || 0,
    interruptSession: async id => { st.interrupted.push(id); },
    getMeetingAskAside: () => ({ askMeeting() { throw new Error('卡片问答不该走独立问答'); } }) };
  const c = new MeetingCompanion({ dir: root, workspace: root, deps: { dataDir: root }, changed() {}, sessionBusy: id => st.busy.has(id), lastFinal: id => st.finals.get(id) }, deps);
  c.tick = async () => {};
  t.after(() => { c.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const m = c.create({ title: '卡片会议', speed: 'normal' }); clearInterval(c.timer); c.timer = 1;
  if (engine) { const s = c.load(m.id); s.engine = engine; c.save(s); }
  const slide = (at, n) => { const file = `page-${n}.jpg`; fs.writeFileSync(path.join(c.dir(m.id), file), JPG); const s = c.load(m.id); c.event(s, 'slide', { at, file }); c.save(s); };
  const say = (at, text) => { const s = c.load(m.id); c.event(s, 'transcript', { at, end: at + 1000, track: 'mic', text }); c.save(s); };
  // 答完一轮：回执写进会话最后一条回复，再采集。
  const reply = async (slot, text) => { const job = c.load(m.id)[slot]; st.finals.set(job.sessionId, { id: randomUUID(), text: `${text}\n[会议回执:${job.token}]`, timestamp: st.now + 1 }); await c.collect(c.load(m.id), slot); };
  const understand = async () => { const s = c.load(m.id); s.autoUnderstand = false; s.requested = true; c.save(s); await c.runLane(m.id, 'job'); };
  const live = () => [...st.sessions.keys()];
  return { c, m, st, slide, say, reply, understand, live };
}

test('卡片方式：会议理解会话按卡片模式建（共享 serve），不挂会议工具', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job');
  const made = f.st.created[0];
  assert.equal(made.kind, 'codeagent'); assert.equal(made.opts.codeagentRunMode, 'serve'); assert.equal(made.opts.codeagentLiteFeature, true);
  assert.match(f.st.sends[0].prompt, /SKILL\.md/); assert.doesNotMatch(f.st.sends[0].prompt, /meeting_(index|read|slides)/);
  const { CompanyAssistant } = require('../core/company-assistant/service');
  assert.deepEqual(CompanyAssistant.prototype.sessionPlan.call({ meetings: { ownsSession: () => true } }, { opts: { id: made.opts.id } }), {}, '会议会话不挂任何会话工具');
});

test('本场手选的 CodeAgent 也按默认方式：内部版卡片，公开版终端', async t => {
  const f = fixture(t, { productDefault: true, engine: 'codeagent|Qwen3.6-27B' });
  await f.c.runLane(f.m.id, 'job');
  assert.equal(f.c.load(f.m.id).engineSource, 'meeting');
  assert.equal(f.st.created[0].opts.codeagentRunMode === 'serve', INTERNAL);
});

test('会议默认方式：内部版是卡片，公开版是终端', async t => {
  const f = fixture(t, { productDefault: true });
  await f.c.runLane(f.m.id, 'job');
  assert.equal(f.st.created[0].kind, 'codeagent');
  assert.equal(f.st.created[0].opts.codeagentRunMode === 'serve', INTERNAL);
  assert.equal(f.c.plannedCard(f.c.load(f.m.id)), INTERNAL);
});

test('明确选终端照旧终端：「功能使用的 Agent」里会议方式选终端，或全局运行方式是终端', async t => {
  for (const opt of [{ featureMode: 'pty' }, { runMode: 'pty' }]) {
    await t.test(JSON.stringify(opt), async t2 => {
      const f = fixture(t2, { ...opt, productDefault: true });
      await f.c.runLane(f.m.id, 'job');
      assert.notEqual(f.st.created[0].opts.codeagentRunMode, 'serve');
      assert.equal(f.c.plannedCard(f.c.load(f.m.id)), false);
    });
  }
});

test('截图作为图片附在消息里：每轮最多附最新 4 张，其余在材料里列「另有截图未附」；提示不说全部附上', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  assert.equal(f.st.created[0].opts.meetingLane, 'job', '会议会话带自己的标记（附图层据此放开）');
  f.say(500, '看这几页');
  for (let i = 1; i <= 6; i++) f.slide(1000 * i, i);
  await f.understand();
  const round = f.st.sends.at(-1);
  assert.deepEqual(round.attachments.map(a => path.basename(a.path)), ['page-3.jpg', 'page-4.jpg', 'page-5.jpg', 'page-6.jpg'], '中等档保留 5 张，附最新 4 张');
  assert.match(round.prompt, /本消息附了本轮最新的 4 张截图[\s\S]*另有 1 张没附/);
  const input = fs.readdirSync(f.c.dir(f.m.id)).filter(x => /^input-/.test(x)).map(x => fs.readFileSync(path.join(f.c.dir(f.m.id), x), 'utf8')).join('\n');
  assert.match(input, /另有截图未附：\[\d+\] 00:02 page-2\.jpg/);
  assert.equal(f.c.load(f.m.id).job.attached, 4);
  await f.reply('job', '本轮无更新');
  const s = f.c.load(f.m.id); s.speed = 'deep'; f.c.save(s);
  for (let i = 7; i <= 18; i++) f.slide(1000 * i, i);
  await f.understand();
  assert.equal(f.st.sends.at(-1).attachments.length, 4, '深入档也是每轮 4 张');
});

test('serve 起不来退回终端：截图照旧只在材料里给文件名，不附图', async t => {
  const f = fixture(t, { fallbackPty: true });
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  f.slide(1000, 1); await f.understand();
  const round = f.st.sends.at(-1);
  assert.equal(round.attachments.length, 0); assert.doesNotMatch(round.prompt, /附了/);
  const input = fs.readdirSync(f.c.dir(f.m.id)).find(x => /^input-/.test(x));
  assert.match(fs.readFileSync(path.join(f.c.dir(f.m.id), input), 'utf8'), /截图 page-1\.jpg/);
});

test('带图发送当口卡片改回终端：等改建完成后发不带图的版本，提示里不说附了图，状态行写「这一轮截图没能附上」', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  let waited = 0;
  f.c.deps.waitServeFallback = async () => { waited++; return true; };
  f.st.sendHook = (id, options) => {
    if (!options?.attachments?.length) return null;
    f.st.sessions.set(id, { ...f.st.sessions.get(id), codeagentRunMode: 'pty' }); // 改建成终端
    return { ok: false, notSent: true, code: 'SERVE_FALLBACK_HANDOVER' };
  };
  f.slide(1000, 1); await f.understand();
  const [withImg, plain] = f.st.sends.slice(-2);
  assert.equal(withImg.attachments.length, 1); assert.match(withImg.prompt, /本消息附了/);
  assert.equal(plain.attachments.length, 0); assert.doesNotMatch(plain.prompt, /本消息附了/); assert.match(plain.prompt, /这一轮截图没能附上/);
  assert.ok(waited >= 1);
  const job = f.c.load(f.m.id).job;
  assert.equal(job.imageNote, '这一轮截图没能附上，已按文字发送'); assert.equal(job.state, 'running');
  assert.match(f.c.understandingStage(f.c.load(f.m.id)).text, /截图没能附上/);
});

test('带图发送前卡片已改回终端：去图那一轮保存后 imageNote 仍在，输入字数按不带图版本记（复核 R1b P1-2）', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  f.c.deps.waitServeFallback = async id => { f.st.sessions.set(id, { ...f.st.sessions.get(id), codeagentRunMode: 'pty' }); return true; };
  f.slide(1000, 1); await f.understand();
  const sent = f.st.sends.at(-1);
  assert.equal(sent.attachments.length, 0); assert.match(sent.prompt, /这一轮截图没能附上/);
  const job = f.c.load(f.m.id).job;
  assert.equal(job.imageNote, '这一轮截图没能附上，已按文字发送', '旧快照没有把 imageNote 抹掉');
  assert.ok(job.inputChars > sent.prompt.length, '输入字数照记');
  assert.equal(job.state, 'running');
});

test('附图被 serve 拒收已去图重发：采集时按会话记下的时刻在状态行写「这一轮截图没能附上」，回答照收', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  f.slide(1000, 1); await f.understand();
  const job = f.c.load(f.m.id).job;
  f.st.dropped.set(job.sessionId, f.st.now + 5);
  await f.c.collect(f.c.load(f.m.id), 'job'); // 回答还没到：状态行先写明截图没附上（复核 R1b P2）
  assert.equal(f.c.load(f.m.id).job.imageNote, '这一轮截图没能附上，已按文字发送');
  assert.match(f.c.understandingStage(f.c.load(f.m.id)).text, /正在整理[\s\S]*这一轮截图没能附上/);
  await f.reply('job', '- [D1] 定了 [事件 1]\n本轮小结：定了');
  const m = f.c.load(f.m.id);
  assert.equal(m.job, null); assert.match(m.summary, /D1/);
});

test('问答走卡片会话：附提问时刻前最近 1 张截图，回执收答案；不走独立问答进程', async t => {
  const f = fixture(t);
  f.slide(1000, 1); f.slide(5000, 2);
  const s = f.c.load(f.m.id); s.capturedMs = 3000; f.c.save(s);
  f.c.control(f.m.id, 'ask', '刚才那页的数字是多少？');
  f.slide(9000, 3);
  await f.c.runLane(f.m.id, 'questionJob');
  const cur = f.c.load(f.m.id), send = f.st.sends.at(-1);
  assert.equal(cur.questionJob.engine, 'card'); assert.equal(send.id, cur.questionSessionId);
  assert.equal(f.st.created.find(x => x.opts.id === cur.questionSessionId).opts.codeagentRunMode, 'serve');
  assert.deepEqual(send.attachments.map(a => path.basename(a.path)), ['page-1.jpg'], '提问时刻（3 秒）前最近的一张');
  assert.match(send.prompt, /本题截图（文件在当前目录）：\[\d+\] 00:01 page-1\.jpg/, '材料里列出附图文件名，去图、拒收时能引用（复核 R1b P2）');
  assert.match(send.prompt, /问题：刚才那页的数字是多少？/);
  await f.reply('questionJob', '是 7391。');
  const q = f.c.load(f.m.id).answers[0];
  assert.equal(q.state, 'done'); assert.equal(q.phase, 'done'); assert.match(q.answer, /7391/);
});

test('同时挂几个会话：稳态 2 个（理解 + 问答）；问答第 4 题换新会话时旧的当场关，理解换会话旧的后台关；会后问答会话关掉', async t => {
  const f = fixture(t);
  await f.c.runLane(f.m.id, 'job'); await f.reply('job', '已就绪');
  const ask = async n => { f.c.control(f.m.id, 'ask', `第 ${n} 题`); await f.c.runLane(f.m.id, 'questionJob'); await f.reply('questionJob', `答 ${n}`); await f.c.runLane(f.m.id, 'questionJob'); };
  await ask(1);
  assert.equal(f.live().length, 2, '理解 + 问答');
  const firstQ = f.c.load(f.m.id).questionSessionId;
  await ask(2); await ask(3); await ask(4);
  const secondQ = f.c.load(f.m.id).questionSessionId;
  assert.notEqual(secondQ, firstQ, '3 轮后换新问答会话'); assert.ok(f.st.closed.includes(firstQ), '旧问答会话当场关');
  assert.equal(f.live().length, 2);
  // 理解线：3 轮后换会话，旧的交给后台关。
  for (let i = 0; i < 4; i++) { f.say(1000 * (i + 1), `第 ${i} 段`); await f.understand(); await f.reply('job', i ? '本轮无更新' : '- [T1] 评审进展'); }
  await f.c.closing?.get(f.m.id);
  assert.equal(f.live().length, 2, '换会话后旧理解会话已关');
  assert.deepEqual(f.c.load(f.m.id).pendingClose || [], []);
  // 会议结束：空闲的问答会话关掉，只剩理解会话。
  const ended = f.c.load(f.m.id); ended.state = 'ended'; f.c.save(ended);
  await f.c.runLane(f.m.id, 'questionJob');
  assert.equal(f.c.load(f.m.id).questionSessionId, null); assert.equal(f.live().length, 1);
});

test('没手动指定、有 CodeAgent：问答不走接口；只有 API 用户（没有 CodeAgent）时理解与问答才走接口', async t => {
  const f = fixture(t);
  const plan = { mode: 'interface', source: 'company', model: '', chain: [], manual: false };
  f.c.featureRuntime = { resolveRuntime: () => plan };
  assert.equal(f.c.interfacePlan(f.c.load(f.m.id), 'meetingAsk'), null);
  assert.equal(f.c.questionCard(f.c.load(f.m.id), {}), true);
  f.c.featureRuntime = { resolveRuntime: () => ({ ...plan, source: 'gateway' }) };
  assert.ok(f.c.interfacePlan(f.c.load(f.m.id), 'meetingAsk')?.noSession, '部门 API 用户走接口');
  assert.equal(f.c.questionCard(f.c.load(f.m.id), {}), false);
});

test('冷却期或理解会话已退回终端：问答走原独立问答（answer()），不为每题起终端会话（复审 P1-5）', async t => {
  const fb = require('../core/codeagent-serve-fallback');
  t.after(() => fb.resetForTest());
  const f = fixture(t);
  assert.equal(f.c.questionCard(f.c.load(f.m.id), {}), true);
  fb.recordFailure('x', 'serve 起不来');
  assert.equal(f.c.plannedCard(f.c.load(f.m.id)), false, 'serve 冷却中');
  assert.equal(f.c.questionCard(f.c.load(f.m.id), {}), false);
  fb.resetForTest();
  const g = fixture(t, { fallbackPty: true });
  await g.c.runLane(g.m.id, 'job');
  assert.equal(g.c.questionCard(g.c.load(g.m.id), {}), false, '理解会话实际是终端');
});

test('问答会话启动失败后重试不发预热；取消卡片问答真中断这一轮（复审 P1-6）', async t => {
  const f = fixture(t);
  f.c.control(f.m.id, 'ask', '第 1 题');
  await f.c.runLane(f.m.id, 'questionJob');
  const s = f.c.load(f.m.id); s.questionAgent = { state: 'error' }; s.questionJob = null; s.answers[0].state = 'queued'; f.c.save(s);
  await f.c.ensureLane(f.m.id, 'questionJob');
  assert.equal(f.c.load(f.m.id).questionPrimeRequested ?? false, false, '问答线不预热');
  await f.c.runLane(f.m.id, 'questionJob');
  const cur = f.c.load(f.m.id); assert.equal(cur.questionJob.engine, 'card');
  assert.doesNotMatch(f.st.sends.at(-1).prompt, /已就绪/);
  f.c.control(f.m.id, 'cancel-question', cur.answers[0].id);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(f.st.interrupted, [cur.questionSessionId]);
});

test('重启或休眠后：会议卡片会话按原生会话号补上记录位置，lastFinal 从盘上读到已落盘的回复（复审 P1-3）', () => {
  const T = require('../core/codeagent-serve-transcript');
  T._resetForTest();
  const meta = { id: 'hub-q', kind: 'codeagent', codeagentRunMode: 'serve', ccSessionId: 'native-1', cwd: 'D:/x' };
  const located = T.withTranscript(meta, { locate: () => 'D:/cfg/projects/x/native-1.jsonl' });
  assert.equal(located.transcriptPath, 'D:/cfg/projects/x/native-1.jsonl');
  assert.equal(T.withTranscript({ ...meta, codeagentRunMode: 'pty' }, { locate: () => 'y' }).transcriptPath, undefined, '终端会话本来就有记录路径来源，不动');
  const seen = [];
  const live = { read: m => { seen.push(m.transcriptPath); return { available: true, records: [{ id: 'a1', text: '答案 [会议回执:t]', timestamp: 5 }] }; } };
  const finals = require('../core/feature-agent-finals').read(located, {}, live);
  assert.equal(finals.at(-1).text, '答案 [会议回执:t]'); assert.deepEqual(seen, ['D:/cfg/projects/x/native-1.jsonl']);
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /getSession: id => assistantMeta\(sessionManager\.getSession\(id\)\)/);
  assert.match(main, /getSessionMetadata: id => assistantMeta\(loadMeta\(id\)\)/);
});

test('卡片会话的终态只取最终回答：调用工具前后的过程话不进 lastFinal（复审 P1-4）', () => {
  const { AcpSession } = require('../core/acp-session');
  const turn = { id: 't1', status: 'completed', hubStartedAt: 1, hubCompletedAt: 2, items: [
    { id: 'u', type: 'userMessage', content: [{ type: 'text', text: '问' }], hubItemOrder: 0 },
    { id: 'a', type: 'agentMessage', text: '我先读一下文件', hubItemOrder: 1 },
    { id: 'tool', type: 'acpTool', title: 'Read', hubItemOrder: 2 },
    { id: 'b', type: 'agentMessage', text: '结论是 7391 [会议回执:t]', hubItemOrder: 3 }] };
  const fake = { threadId: 'th', options: { kind: 'codeagent' }, history: new Map([['t1', turn]]), trimmedTurns: 0, items: new Map(), active: null };
  const cards = AcpSession.prototype.readTranscript.call(fake, { limit: 10 });
  const card = cards.find(c => c.role === 'assistant');
  assert.equal(card.answerText, '结论是 7391 [会议回执:t]');
  const native = { readTranscript: () => cards };
  const final = require('../core/feature-agent-finals').read({ id: 'hub-1', kind: 'codeagent' }, { getNativeSession: () => native }, {}).at(-1);
  assert.equal(final.text, '结论是 7391 [会议回执:t]'); assert.doesNotMatch(final.text, /先读一下/);
});

test('功能目录：会中「问一下」与会议理解同链（卡片 → 终端 → 接口）', () => {
  const catalog = require('../core/feature-runtime/catalog');
  assert.deepEqual(catalog.featureOf('meetingAsk').modes, ['card', 'pty', 'interface']);
  assert.deepEqual(catalog.featureOf('meetingUnderstand').modes, ['card', 'pty', 'interface']);
});

test('缺回执满 3 分钟作废：问答按「这道题」说，不说「要点没更新」（复核 R1b P2）', async t => {
  const f = fixture(t);
  f.c.control(f.m.id, 'ask', '第 1 题');
  await f.c.runLane(f.m.id, 'questionJob');
  await f.c.collect(f.c.load(f.m.id), 'questionJob'); // 第一次空闲：记下空闲起点
  f.st.now += 4 * 60000;
  await f.c.collect(f.c.load(f.m.id), 'questionJob');
  const m = f.c.load(f.m.id);
  assert.match(m.questionError, /这道题没答上/); assert.doesNotMatch(m.questionError, /要点/);
});
