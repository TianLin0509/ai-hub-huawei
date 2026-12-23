'use strict';
// 2026-11-29 v5.6.157 黄区实测（mt2、mt7、mt9）：模型（DeepSeek-V4.1-Flash）回了纪要但没写回执，要点干等 12 分钟不更新。
// 按 m5 审核 #588 与负责人取向重写的规则（简单可证、不靠启发式、不自动重放）：
// ① 只收本轮的回复：完成时间晚于本轮发送，带别的轮次回执的不收；② 内容按纪要解析器核验（编号条目或「本轮无更新」）；
// ③ 空闲满 3 分钟仍没有可收的回复：这一轮作废、状态行写「这段要点没更新」；没有本轮回复（执行状态未知）时不自动重试，也从不替它重发。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

const MT9 = ['- [T1] 评审三件事：上行测量增益验证、边缘用户体验、外场测试报告 [事件 3]',
  '- [F1] 上行测量增益已验证：小区吞吐提升 18%（未给基线绝对值）[事件 4][事件 1]',
  '- [A1] 未明确｜完成外场测试报告｜下周三前 [事件 7]', '', '本轮小结：内容与上轮相同，仍是三项评审内容。'].join('\n');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-receipt-'));
  const st = { now: 1_000_000, answer: null, prompts: [] };
  const c = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => st.answer, now: () => st.now }, {
    dataDir: root, getSession: () => ({ id: 'fixture' }), sendPrompt: async (_id, prompt) => { st.prompts.push(prompt); return { ok: true }; },
    meetingAsr: { status: () => ({ ready: true }), close() {}, transcribe: async () => [{ start: 0, end: 2, text: '下周三前完成外场测试报告' }] } });
  c.now = () => st.now;
  t.after(() => { c.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const m = c.create({ title: '回执容错', audio: ['system'] });
  clearInterval(c.timer); c.timer = null;
  Object.assign(m, { primeRequested: false, autoUnderstand: false, requested: true, agent: { state: 'ready', at: st.now } });
  c.event(m, 'audio', { at: 0, end: 2000, track: 'system', file: 'system-1.wav', asr: 'pending' }); c.save(m);
  return { c, m, st };
}
const start = async ({ c, m }) => { await c.transcribeOne(); await c.runLane(m.id, 'job'); const job = c.load(m.id).job; assert.equal(job.kind, 'understand'); return job; };
const tick = async (c, id, st, ms) => { st.now += ms; await c.collect(c.load(id), 'job'); };

test('本轮回复（发送之后完成）只有编号条目、没写回执（mt9 原样）：空闲满 20 秒后照常采用', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'reply-mt9', text: MT9, timestamp: job.sentAt + 5000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 5000);
  assert.equal(c.load(m.id).revision, 0, '空闲不足 20 秒先不收');
  await tick(c, m.id, st, 20000);
  const cur = c.load(m.id);
  assert.equal(cur.revision, 1); assert.match(cur.summary, /外场测试报告/); assert.match(cur.summary, /18%/); assert.equal(cur.job, null);
});

test('完成时间早于本轮发送的回复（上一轮的）不收；没有时间的也不收', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'old-final', text: MT9, timestamp: job.sentAt - 1000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 30000);
  assert.equal(c.load(m.id).revision, 0);
  st.answer = { id: 'no-time', text: MT9 };
  await tick(c, m.id, st, 30000);
  assert.equal(c.load(m.id).revision, 0);
});

test('带别的轮次回执的回复不降级接收', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'foreign', text: MT9 + '\n[会议回执:11111111-2222-3333-4444-555555555555]', timestamp: job.sentAt + 1000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 30000);
  assert.equal(c.load(m.id).revision, 0);
});

test('只有「## 」标题、解析不出条目的回复不收（如「## 无法读取材料」）；「本轮无更新」照收', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'heading-only', text: '## 无法读取材料\n工具调用失败。', timestamp: job.sentAt + 1000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 30000);
  assert.equal(c.load(m.id).revision, 0, '标题不算纪要');
  st.answer = { id: 'no-update', text: '本轮无更新\n本轮小结：没有新内容。', timestamp: job.sentAt + 2000 };
  await tick(c, m.id, st, 30000);
  const cur = c.load(m.id); assert.equal(cur.job, null, '收下本轮回执');
  assert.equal(cur.revision, 0, '空纪要不升版'); assert.equal(cur.requested, true, '重问一次');
});

test('没有本轮任何回复：3 分钟后这一轮作废、状态行说清楚，不重发、也不自动重试', async t => {
  const f = fixture(t), { c, m, st } = f; await start(f);
  assert.equal(st.prompts.length, 1);
  st.answer = null;
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 120000);
  assert.ok(c.load(m.id).job.state !== 'error', '不足 3 分钟还在等');
  await tick(c, m.id, st, 70000);
  const cur = c.load(m.id);
  assert.equal(cur.job.state, 'error'); assert.equal(cur.job.noAutoRetry, true);
  assert.match(cur.error, /这段要点没更新.*没收到这一轮的回复/);
  assert.equal(c.autoRetry(cur), false); assert.equal(c.autoRetry(c.load(m.id)), false, '多看几次也不重放');
  st.now += 10 * 60000; assert.equal(c.autoRetry(c.load(m.id)), false);
  await c.runLane(m.id, 'job');
  assert.equal(st.prompts.length, 1, '没有替它重发');
});

test('本轮回复了但内容不合格（客套话）：3 分钟后作废，交给原有的有限次自动重试', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'chat', text: '好的，我看一下。', timestamp: job.sentAt + 1000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 200000);
  const cur = c.load(m.id);
  assert.equal(cur.job.state, 'error'); assert.ok(!cur.job.noAutoRetry); assert.match(cur.error, /这段要点没更新.*没按约定格式/);
});

// Codex2 复审 #605
test('原生后端（Codex/ACP）的真实卡片形状：只有 ts/tsEnd，经终态适配层归一成完成时间后照常采用', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  const { nativeTranscriptTurns } = require('../core/codex-native-transcript');
  const { read } = require('../core/feature-agent-finals');
  const turn = { id: 'turn-1', status: 'completed', startedAt: (job.sentAt + 1000) / 1000, completedAt: (job.sentAt + 9000) / 1000,
    items: [{ type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '整理' }] }, { type: 'agentMessage', id: 'a1', phase: 'final_answer', text: MT9 }] };
  const cards = nativeTranscriptTurns('thread-1', [turn]);
  const native = { readTranscript: () => cards };
  const finals = read({ id: 'fixture' }, { getNativeSession: () => native }, null);
  const last = finals.at(-1);
  assert.equal(last.timestamp, job.sentAt + 9000, '取完成时刻 tsEnd，不是开始 ts');
  st.answer = last;
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 25000);
  const cur = c.load(m.id); assert.equal(cur.revision, 1); assert.equal(cur.job, null);
});

test('预热空闲 3 分钟没有本轮回复：失败占位里保留「不自动重试」，退避到点也不自动再请求', async t => {
  const f = fixture(t), { c, m, st } = f;
  Object.assign(m, { primeRequested: true, agent: { state: 'starting', at: st.now } }); c.save(m);
  await c.runLane(m.id, 'job'); assert.equal(c.load(m.id).job.kind, 'prime'); assert.equal(st.prompts.length, 1);
  st.answer = null;
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 190000);
  const cur = c.load(m.id);
  assert.equal(cur.job.kind, 'start'); assert.equal(cur.job.state, 'error'); assert.equal(cur.job.noAutoRetry, true);
  assert.match(cur.error, /没收到这一轮的回复.*「重新整理」/);
  assert.equal(c.autoRetry(c.load(m.id)), false); st.now += 10 * 60000; assert.equal(c.autoRetry(c.load(m.id)), false);
  assert.equal(c.load(m.id).job.noAutoRetry, true); assert.equal(st.prompts.length, 1);
});

test('只收到他轮迟到回执（发送之后完成、带别的 token）：不算本轮已执行，不自动重试', async t => {
  const f = fixture(t), { c, m, st } = f; const job = await start(f);
  st.answer = { id: 'late-foreign', text: MT9 + '\n[会议回执:11111111-2222-3333-4444-555555555555]', timestamp: job.sentAt + 1000 };
  await tick(c, m.id, st, 1000); await tick(c, m.id, st, 190000);
  const cur = c.load(m.id);
  assert.equal(cur.job.state, 'error'); assert.equal(cur.job.noAutoRetry, true); assert.match(cur.error, /没收到这一轮的回复/);
  assert.equal(c.autoRetry(cur), false); st.now += 10 * 60000; assert.equal(c.autoRetry(c.load(m.id)), false);
});
