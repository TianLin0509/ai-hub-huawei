'use strict';
// 结构化 Claude 用户点停止（■ / 停止按钮，claude-native:interrupt）时，排在本轮后面还没发的本人原话、
// 以及引擎确认撤回的插话，原文按发出顺序放回输入框（runtime.returnedToInput），不在停下后照发、也不丢。
// 换号、重连等内部调用的停止不动排队。移植自本机 Hub 3c9214e1、ff61c2d2、ea7ec5fb。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-returns-queued-'));
process.env.CLAUDE_HUB_DATA_DIR = DATA_DIR;
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

const { ClaudeNativeSession } = require('../core/claude-native-session');
const stopText = require('../renderer/stop-returned-text');

function steerSession(t, env = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const native = new ClaudeNativeSession({ id: 'stop', structured: true, permissionMode: 'default', executable: process.execPath,
    commandArgs: [path.join(__dirname, 'fixtures', 'claude-stream.js'), '--fixture=steer'], closeTimeoutMs: 300 });
  t.after(async () => { await native.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return native;
}
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('等待超时');
};

test('用户点停止：排在本轮后面的本人原话撤回并按顺序放回输入框；自动来源的排队照旧保留', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('先跑测试', { clientSubmissionId: 'running', channelSource: 'user' });
  await until(() => native.active?.accepted);
  // steer:false：不并进本轮当插话，而是排在本轮后面（插话另有撤回逻辑，见下一条）。
  const q1 = await native.submit('排队一', { clientSubmissionId: 'q1', channelSource: 'user', steer: false });
  const q2 = await native.submit('排队二', { clientSubmissionId: 'q2', channelSource: 'user', steer: false });
  await native.submit('自动续跑', { clientSubmissionId: 'q3', channelSource: 'auto' });
  assert.equal(q1.sendStatus, 'queued'); assert.equal(q2.sendStatus, 'queued');
  const acks = ['q1', 'q2'].map(id => native.records.get(id).ack.catch(error => error));
  await native.interrupt({ userStop: true });
  for (const error of await Promise.all(acks)) assert.equal(error.notSent, true, '结局是「没发出」');
  assert.deepEqual(native.runtime.returnedToInput.texts, ['排队一', '排队二'], '只放回本人亲手发的，按顺序');
  assert.deepEqual(native.queue.filter(r => r !== native.active).map(r => r.submissionId), ['q3'], '自动来源的排队按原合同保留');
  assert.equal(native.records.get('q1').status, 'interrupted');
});

test('内部停止（重连、换号）不动排队的本人原话', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('先跑测试', { clientSubmissionId: 'running', channelSource: 'user' });
  await until(() => native.active?.accepted);
  await native.submit('排队', { clientSubmissionId: 'q1', channelSource: 'user', steer: false });
  await native.interrupt();
  assert.equal(native.runtime.returnedToInput, undefined);
  assert.deepEqual(native.queue.filter(r => r !== native.active).map(r => r.submissionId), ['q1']);
});

test('用户点停止：引擎确认撤回的两条插话按发出顺序放回输入框，不自动发出', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('先跑测试', { clientSubmissionId: 'host', channelSource: 'user' });
  await until(() => native.active?.accepted);
  const s1 = await native.submit('第一句', { clientSubmissionId: 's1', channelSource: 'user' });
  await native.submit('第二句', { clientSubmissionId: 's2', channelSource: 'user' });
  assert.equal(s1.sendStatus, 'steered');
  const acks = ['s1', 's2'].map(id => native.records.get(id).ack.catch(error => error));
  await native.interrupt({ userStop: true });
  await until(() => native.runtime.returnedToInput, 4000);
  assert.deepEqual(native.runtime.returnedToInput.texts, ['第一句', '第二句']);
  for (const error of await Promise.all(acks)) assert.match(error.message, /原文放回输入框/);
  await until(() => native.records.get('host').status === 'interrupted' || native.records.get('host').status === 'completed', 6000);
  await new Promise(r => setTimeout(r, 400));
  for (const id of ['s1', 's2']) assert.notEqual(native.records.get(id).status, 'completed', '放回输入框的话没有被自动发出');
});

test('同一次停止里排队的话和插话合并成一次推送，按原发送顺序放回（审查意见：分两次推会在同一毫秒丢后一批、顺序也反）', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('先跑测试', { clientSubmissionId: 'host', channelSource: 'user' });
  await until(() => native.active?.accepted);
  assert.equal((await native.submit('插话一', { clientSubmissionId: 's1', channelSource: 'user' })).sendStatus, 'steered');
  assert.equal((await native.submit('排队一', { clientSubmissionId: 'q1', channelSource: 'user', steer: false })).sendStatus, 'queued');
  await native.submit('插话二', { clientSubmissionId: 's2', channelSource: 'user' }); // 前面已有排队的话：照顺序排在后面
  for (const id of ['s1', 'q1', 's2']) native.records.get(id).ack.catch(() => {});
  const pushes = [];
  native.on('state', runtime => { if (runtime.returnedToInput && pushes.at(-1) !== runtime.returnedToInput) pushes.push(runtime.returnedToInput); });
  await native.interrupt({ userStop: true });
  await until(() => native.runtime.returnedToInput, 4000);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(pushes.length, 1, '只推一次');
  assert.deepEqual(native.runtime.returnedToInput.texts, ['插话一', '排队一', '插话二'], '按原发送顺序');
});

test('界面放回：同一次停止只放回一次；输入框已有内容接在后面，不覆盖', () => {
  const next = { returnedToInput: { at: 5, texts: ['排队一', '', '排队二'] } };
  const picked = stopText.pickStopReturned(null, next);
  assert.deepEqual(picked, { key: 'stop-returned:5', text: '排队一\n\n排队二', count: 2 });
  assert.equal(stopText.pickStopReturned(next, next), null, '同一次停止的后续快照不再放回');
  assert.equal(stopText.pickStopReturned(null, { returnedToInput: { at: 6, texts: [] } }), null);
  const seen = new Map();
  assert.equal(stopText.claimOnce(seen, 's', picked.key), true);
  assert.equal(stopText.claimOnce(seen, 's', picked.key), false);
  assert.equal(stopText.mergeComposerText('', picked.text), picked.text);
  assert.equal(stopText.mergeComposerText('我正在写', '排队一'), '我正在写\n\n排队一');
  assert.equal(stopText.mergeComposerText('含排队一的草稿', '排队一'), '含排队一的草稿\n\n排队一', '不按子串判重');
});

test('源码接线：■ 停止走 userStop，session-updated 里调用放回', () => {
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js'), 'utf8');
  assert.match(ipc, /native\.interrupt\(\{ userStop: true \}\)/);
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /next\.returnedToInput\.at !== old\?\.returnedToInput\?\.at\) restoreStopReturnedText\(local\.id, old, next\)/);
});

// ── r2 审查 ─────────────────────────────────────────────
test('r2 P1-1：同一会话第二次停止的 at 严格大于上一次（同一毫秒也不被界面当成同一次）', async t => {
  const native = steerSession(t, { CLAUDE_HUB_FIXTURE_TOOL_MS: '1500' });
  await native.submit('先跑测试', { clientSubmissionId: 'running', channelSource: 'user' });
  await until(() => native.active?.accepted);
  await native.submit('排队一', { clientSubmissionId: 'q1', channelSource: 'user', steer: false });
  native.records.get('q1').ack.catch(() => {});
  const future = Date.now() + 100000;
  native.update({ returnedToInput: { at: future, texts: ['上一次'] } });
  await native.interrupt({ userStop: true });
  await until(() => native.runtime.returnedToInput?.texts?.[0] === '排队一', 4000);
  assert.ok(native.runtime.returnedToInput.at > future);
});

test('r2 P2-4：不受管的原生 Claude，界面提交带 userInput，停止时同样放回', async t => {
  const saved = process.env.CLAUDE_HUB_FIXTURE_TOOL_MS; process.env.CLAUDE_HUB_FIXTURE_TOOL_MS = '1500';
  const native = new ClaudeNativeSession({ id: 'plain', permissionMode: 'default', executable: process.execPath,
    commandArgs: [path.join(__dirname, 'fixtures', 'claude-stream.js'), '--fixture=steer'], closeTimeoutMs: 300 });
  t.after(async () => { await native.close(); if (saved === undefined) delete process.env.CLAUDE_HUB_FIXTURE_TOOL_MS; else process.env.CLAUDE_HUB_FIXTURE_TOOL_MS = saved; });
  await native.submit('先跑测试', { clientSubmissionId: 'running', userInput: true });
  await until(() => native.active?.accepted);
  await native.submit('排队一', { clientSubmissionId: 'q1', userInput: true });
  await native.submit('自动', { clientSubmissionId: 'q2' });
  native.records.get('q1').ack.catch(() => {});
  await native.interrupt({ userStop: true });
  await until(() => native.runtime.returnedToInput, 4000);
  assert.deepEqual(native.runtime.returnedToInput.texts, ['排队一']);
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js'), 'utf8');
  assert.match(ipc, /else if \(event && sessionManager\.getNativeClaude\?\.\(request\.sessionId\)\) request = \{ \.\.\.request, userInput: true \}/);
  assert.match(ipc, /request\.userInput === true && !channelManaged\(sessionId\)/);
});

test('r2 P2-5：落盘的原生运行态不含 returnedToInput（用户原话不留在会话总表）', () => {
  const { persistNativeRuntime } = require('../core/native-agent-runtime');
  const saved = persistNativeRuntime({ runtimeBackend: 'claude-stream-json', nativeRuntime: { connection: 'connected', state: 'idle', returnedToInput: { at: 1, texts: ['原话'] } } });
  assert.equal(saved.returnedToInput, undefined);
  assert.equal(saved.connection, 'disconnected');
});

test('r2 P1-2：停止撤回的排队命令回执（CLAUDE_SUBMISSION_CANCELLED + notSent）不再另放一份进输入框', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(src, /const returnedByStop = !!result\?\.notSent && \[result\?\.error, result\?\.code\]\.includes\('CLAUDE_SUBMISSION_CANCELLED'\)/);
  assert.match(src, /failed && result\?\.notSent && !returnedByStop && !readContenteditablePlainText\(inputBox\)/);
  assert.match(src, /if \(returnedByStop\) \{/);
});
