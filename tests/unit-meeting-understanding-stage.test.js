'use strict';
// 纪要卡住写清原因（2026-11-24 m4 走查）：status.understandingStage 区分 等终端就绪 / 未确认 / 等回执 / 转写失败挡住最终纪要 / 出错。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const { meetingAsrState } = require('../renderer/company-meeting-asr-state');

test('首轮无更新只重问一次，第二次仍为空就停，手动重新整理能从原话接上', async t => {
  const { m, id, prompts, finals } = fixture(t);
  m.control(id, 'stop');
  for (const text of ['本轮无更新', '暂无']) {
    await m.runLane(id, 'job');
    const job = m.load(id).job;
    finals.set(job.sessionId, { id: job.token, text: text + '\n[会议回执:' + job.token + ']' });
    await m.runLane(id, 'job');
    const cur = m.load(id);
    assert.equal(cur.revision, 0); assert.equal(cur.cursor, 0);
    assert.equal(cur.finalRequested, true);
  }
  await m.runLane(id, 'job');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].prompt, /纪要目前为空，请按格式给出完整纪要/);
  const status = m.status(id), review = meetingAsrState(status.asr, status.meeting, status);
  assert.match(review.reviewText, /模型没给出内容/); assert.doesNotMatch(review.reviewText, /整理中/);
  assert.equal(review.reviewAction, 'understand'); assert.equal(review.reviewLabel, '重新整理');
  assert.equal(m.pending.has(id), false);
  m.control(id, 'understand'); await m.runLane(id, 'job');
  const job = m.load(id).job;
  finals.set(job.sessionId, { id: job.token, text: '- [D1] 步长定为 0.4\n[会议回执:' + job.token + ']' });
  await m.runLane(id, 'job');
  assert.match(m.load(id).summary, /步长/); assert.equal(m.load(id).finalRequested, false);
});

test('转写、登录和空纪要同时出现只优先显示转写，安装后显示登录，再显示空纪要', () => {
  const m = { state: 'ended', revision: 1, summary: '', events: [{ kind: 'audio', asr: 'pending' }] };
  const status = { understandingStage: { stage: 'error', text: 'CodeAgent 未登录' } };
  const first = meetingAsrState({}, m, status);
  assert.match(first.reviewText, /装好本地转写后会接着出纪要/);
  assert.doesNotMatch(first.reviewText, /登录|模型/);
  assert.equal(first.reviewAction, 'install'); assert.equal(first.reviewLabel, '现在安装');
  assert.equal(meetingAsrState({ ready: true }, m, status).reviewAction, '');
  m.events[0].asr = 'done';
  const login = meetingAsrState({ ready: true }, m, status);
  assert.match(login.reviewText, /CodeAgent/); assert.equal(login.reviewLabel, '去安装或登录');
  assert.equal(meetingAsrState({ ready: true }, m).reviewAction, 'understand');
});

function fixture(t, { sendPrompt, busy = () => false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-stage-')), sessions = new Map(), finals = new Map(), prompts = [];
  const clock = { t: 2_000_000 };
  const deps = { dataDir: root, now: () => clock.t, powerSaveBlocker: false, notReadyRetryMs: 1, meetingModels: () => [], meetingAsr: { status: () => ({ ready: false }), close() {} },
    getSession: id => sessions.get(id), createSession: async (_k, o) => { sessions.set(o.id, o); }, closeSession: async id => { sessions.delete(id); },
    sendPrompt: async (sid, prompt, ...rest) => { prompts.push({ sid, prompt }); return sendPrompt ? sendPrompt(sid, prompt, ...rest) : { ok: true }; } };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: id => busy(id), lastFinal: id => finals.get(id) }, deps); m.tick = async () => {};
  t.after(() => { m.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const meeting = m.create({ title: '卡住写清' }); clearInterval(m.timer); m.timer = 1;
  Object.assign(meeting, { primeRequested: false, agent: { state: 'ready', at: clock.t }, autoUnderstand: false, requested: true, engineLabel: 'DeepSeek 快速' });
  sessions.set(meeting.sessionId, { id: meeting.sessionId });
  m.event(meeting, 'transcript', { at: 1000, end: 2000, track: 'system', text: '步长定为 0.4' }); m.save(meeting);
  return { m, id: meeting.id, clock, finals, prompts, stage: () => m.status(meeting.id).understandingStage };
}

test('启动失败给出可执行提示，登录问题复用安装登录入口，接口错误不误导去装 CodeAgent', () => {
  const meeting = { state: 'ended', finalRequested: true, job: { kind: 'start', state: 'error' }, error: 'spawn ENOENT' };
  const failure = meetingAsrState({}, meeting);
  assert.match(failure.reviewText, /找不到会议 AI 的启动程序/); assert.equal(failure.reviewAction, 'understand');
  meeting.error = 'Agent 尚未登录或授权已失效，请在账号页重新登录后重试';
  const status = { meeting, understandingStage: { stage: 'error', text: meeting.error } };
  assert.equal(meetingAsrState({}, meeting, status).reviewAction, 'install-codeagent');
  const { understandingAlert } = require('../renderer/company-meeting-understanding');
  assert.equal(understandingAlert(status, { live: true }).ops[0].op, 'install-codeagent');
  assert.equal(meetingAsrState({}, meeting, { route: { mode: 'interface' } }).reviewAction, 'understand');
});

for (const mode of ['尚无原话', '已关闭自动整理', '待自动整理']) test(`预热中断后收到回执：${mode}`, async t => {
  const { m, id, finals, clock } = fixture(t);
  const s = m.load(id);
  if (mode === '尚无原话') s.events = [];
  Object.assign(s, { requested: false, primeRequested: true, autoUnderstand: mode !== '已关闭自动整理' });
  m.save(s); await m.runLane(id, 'job');
  const prime = m.load(id).job;
  assert.equal(prime.kind, 'prime');
  assert.ok(m.interrupt(id, '会议页面重新载入'));
  finals.set(prime.sessionId, { id: prime.token, text: '已就绪\n[会议回执:' + prime.token + ']' });
  await m.runLane(id, 'job');
  const status = m.status(id);
  assert.equal(status.meeting.job, null);
  const review = meetingAsrState(status.asr, status.meeting, status);
  if (mode === '待自动整理') {
    assert.ok(m.pending.has(id));
    assert.equal(review.reviewFailed, null);
    clock.t += 60000;
  } else {
    assert.ok(!m.pending.has(id));
    assert.match(review.reviewText, /中断.*会议页面重新载入/);
    assert.doesNotMatch(review.reviewText, /整理中/);
    assert.equal(review.reviewAction, 'understand');
    assert.equal(review.reviewLabel, '重新整理');
    m.control(id, review.reviewAction);
    assert.equal(meetingAsrState({}, m.load(id)).reviewFailed, null);
  }
  await m.runLane(id, 'job');
  assert.equal(m.load(id).job.kind, 'understand');
});

test('旧版已升版的空纪要，手动重新整理时重新读取原话', async t => {
  const { m, id } = fixture(t);
  m.save({ ...m.load(id), state: 'ended', cursor: 1, revision: 1, requested: false, finalRequested: false });
  m.control(id, 'understand'); await m.runLane(id, 'job');
  const job = m.load(id).job;
  assert.equal(job.from, 0); assert.equal(job.to, 1); assert.equal(job.final, true);
});

test('忙满 24 分钟后显示原因，手动重试可绕开仍忙的旧会话', async t => {
  const busy = new Set();
  const { m, id, clock, prompts, stage } = fixture(t, { busy: sid => busy.has(sid) });
  m.control(id, 'stop'); await m.runLane(id, 'job');
  busy.add(prompts[0].sid);
  clock.t += 24 * 60000 + 1;
  await m.runLane(id, 'job');
  assert.equal(stage().stage, 'error');
  const review = meetingAsrState({}, m.load(id), m.status(id));
  assert.match(review.reviewText, /超时.*24 分钟/); assert.equal(review.reviewAction, 'understand');
  await m.runLane(id, 'job'); assert.equal(prompts.length, 1);
  m.control(id, 'understand'); await m.runLane(id, 'job');
  assert.notEqual(prompts[1].sid, prompts[0].sid);
  assert.equal(m.load(id).job.final, true);
  await m.closing?.get(id);
});

test('超过 120 条材料时不会因下一批尚未处理而反复重问首批', async t => {
  const { m, id, finals, prompts } = fixture(t);
  const s = m.load(id);
  for (let i = 0; i < 120; i++) m.event(s, 'mark', { at: i * 1000, text: '评审进展' });
  m.save(s); m.control(id, 'stop');
  for (let i = 0; i < 2; i++) {
    await m.runLane(id, 'job');
    const job = m.load(id).job;
    assert.equal(job.to, 120);
    finals.set(job.sessionId, { id: job.token, text: '本轮无更新\n[会议回执:' + job.token + ']' });
    await m.runLane(id, 'job');
  }
  await m.runLane(id, 'job');
  assert.equal(prompts.length, 2); assert.ok(!m.pending.has(id));
});

test('会中空回复已停，结束后装好转写，新增原话能继续生成最终纪要', async t => {
  const { m, id, finals, prompts } = fixture(t);
  const s = m.load(id);
  for (let i = 0; i < 120; i++) m.event(s, 'audio', { at: i * 1000, end: (i + 1) * 1000, asr: 'done' });
  m.event(s, 'audio', { at: 2000, end: 4000, file: 'voice.wav', track: 'system', asr: 'pending' });
  m.save(s);
  for (let i = 0; i < 2; i++) {
    await m.runLane(id, 'job');
    const job = m.load(id).job;
    finals.set(job.sessionId, { id: job.token, text: '本轮无更新\n[会议回执:' + job.token + ']' });
    await m.runLane(id, 'job');
  }
  m.control(id, 'stop'); await m.transcribeOne(); await m.runLane(id, 'job');
  assert.equal(prompts.length, 2);
  m.asr.status = () => ({ ready: true });
  m.asr.transcribe = async () => [{ start: 0, end: 2, text: '下周三前完成外场测试报告' }];
  await m.transcribeOne(); assert.ok(m.pending.has(id));
  await m.runLane(id, 'job');
  const job = m.load(id).job;
  assert.ok(job.final);
  assert.match(fs.readFileSync(path.join(m.dir(id), /读取当前目录 (input-[^ ]+\.txt)/.exec(prompts[2].prompt)[1]), 'utf8'), /外场测试报告/);
  finals.set(job.sessionId, { id: job.token, text: '- [A1] 下周三前完成外场测试报告\n[会议回执:' + job.token + ']' });
  await m.runLane(id, 'job');
  assert.match(m.load(id).summary, /外场测试报告/); assert.equal(m.load(id).finalRequested, false);
});

test('发 prompt 遇终端没就绪：状态是「等终端就绪」并带已等秒数；送达后变「正在整理」，引擎名取 engineLabel', async t => {
  let release; const fx = fixture(t, { sendPrompt: (() => { let n = 0; return () => (++n === 1 ? { notSent: true, error: 'cli-not-ready' } : new Promise(r => { release = r; })); })() });
  const run = fx.m.runLane(fx.id, 'job');
  while (!release) await new Promise(r => setImmediate(r));
  fx.clock.t += 20000;
  const label = fx.m.load(fx.id).engineLabel; assert.ok(label);
  fx.m.save(Object.assign(fx.m.load(fx.id), { engineLabel: 'DeepSeek 快速' })); // 界面用实际引擎名，不硬写 CodeAgent
  let st = fx.stage(); assert.equal(st.stage, 'waiting-cli-ready'); assert.match(st.text, /等 DeepSeek 快速 启动就绪（已等 20 秒/);
  release({ ok: true }); await run;
  st = fx.stage(); assert.equal(st.stage, 'running'); assert.match(st.text, /DeepSeek 快速 正在整理/);
  assert.equal(fx.m.load(fx.id).job.cliWaitSince, undefined);
});

test('送出未确认：状态是「还没确认收到」', async t => {
  const fx = fixture(t, { sendPrompt: () => ({ unconfirmed: true }) });
  await fx.m.runLane(fx.id, 'job');
  assert.equal(fx.stage().stage, 'unconfirmed');
});

test('会话空闲 15 秒仍没回执：立刻标「等回执」，点更新可放弃这一轮重发，迟到的旧回执不写入', async t => {
  const fx = fixture(t);
  await fx.m.runLane(fx.id, 'job'); const first = fx.m.load(fx.id).job;
  await fx.m.runLane(fx.id, 'job'); assert.equal(fx.stage().stage, 'running', '刚空闲还不算');
  fx.clock.t += 15000;
  const st = fx.stage(); assert.equal(st.stage, 'waiting-receipt'); assert.deepEqual(st.ops, ['understand']); assert.match(st.text, /已空闲 15 秒/);
  fx.m.control(fx.id, 'understand'); assert.equal(fx.m.load(fx.id).job, null);
  await fx.m.runLane(fx.id, 'job'); const second = fx.m.load(fx.id).job;
  assert.notEqual(second.token, first.token); assert.equal(fx.prompts.length, 2);
  fx.finals.set(fx.m.load(fx.id).sessionId, { id: randomUUID(), text: `- [D1] 迟到的旧回答\n[会议回执:${first.token}]` });
  await fx.m.runLane(fx.id, 'job'); assert.equal(fx.m.load(fx.id).revision, 0, '旧回执不算');
  fx.finals.set(fx.m.load(fx.id).sessionId, { id: randomUUID(), text: `- [D1] 步长定为 0.4\n[会议回执:${second.token}]` });
  await fx.m.runLane(fx.id, 'job'); const m = fx.m.load(fx.id);
  assert.equal(m.revision, 1); assert.match(m.summary, /步长定为 0.4/); assert.equal(fx.stage().stage, 'idle');
});

test('会后有转写失败段：状态是「转写失败挡住最终纪要」，给重试转写和跳过两个按钮；跳过后出最终复核并告诉模型哪些时段没转写', async t => {
  const fx = fixture(t);
  const m0 = fx.m.load(fx.id);
  fx.m.event(m0, 'audio', { at: 60000, end: 90000, file: 'system-9.wav', track: 'system', asr: 'error', error: '模型加载失败' });
  Object.assign(m0, { state: 'ended', endedAt: fx.clock.t, finalRequested: true, requested: false, cursor: 1 }); fx.m.save(m0);
  await fx.m.runLane(fx.id, 'job'); assert.equal(fx.prompts.length, 0, '原先这里永远等');
  let st = fx.stage(); assert.equal(st.stage, 'blocked-by-asr'); assert.deepEqual(st.ops, ['retry-asr', 'skip-failed-asr']); assert.match(st.text, /1 段音频转写失败/);
  fx.m.control(fx.id, 'skip-failed-asr'); assert.throws(() => fx.m.control(fx.id, 'skip-failed-asr'), /没有转写失败/);
  assert.equal(fx.m.load(fx.id).events.find(e => e.kind === 'audio').asr, 'skipped');
  assert.ok(fx.m.pending.has(fx.id), '跳过后进入待处理');
  await fx.m.runLane(fx.id, 'job');
  const job = fx.m.load(fx.id).job; assert.equal(job.final, true);
  const input = fs.readFileSync(path.join(fx.m.dir(fx.id), /读取当前目录 (input-[^ ]+\.txt)/.exec(fx.prompts[0].prompt)[1]), 'utf8');
  assert.match(input, /已跳过的音频.*60-90s/); assert.match(input, /待转写音频：0 段/);
});

test('出错：状态是 error 带原因，可点更新', async t => {
  const fx = fixture(t, { sendPrompt: () => ({ ok: false, error: '网关返回 502' }) });
  await fx.m.runLane(fx.id, 'job');
  const st = fx.stage(); assert.equal(st.stage, 'error'); assert.match(st.text, /502/); assert.deepEqual(st.ops, ['understand']);
});
