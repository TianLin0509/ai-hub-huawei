'use strict';
// 桌宠卡片「允许一次 / 拒绝」接到真实的原生 Claude 会话对象（ClaudeNativeSession + 测试替身引擎）：
// 回应走的是会话卡片同一个 respond，回完请求从列表里消失；请求号对不上、高危命令都不回应。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ClaudeNativeSession } = require('../core/claude-native-session');
const { pendingApproval, respondNative: rawRespond } = require('../core/hub-pet/approve');
// 卡片举起时记下的轮次与提交号（与控制器一致：取当时排最前那条的）。
const idOf = s => { const p = pendingApproval(s.runtime.requests); return p ? { epoch: p.epoch, submissionId: p.submissionId } : null; };
const respondNative = (s, id, action, identity = idOf(s)) => rawRespond(s, id, action, identity);

function create(t) {
  const s = new ClaudeNativeSession({ id: 'pet-approve-test', executable: process.execPath,
    commandArgs: [path.join(__dirname, 'fixtures/claude-stream.js'), '--fixture=hold'], closeTimeoutMs: 300, exitConfirmTimeoutMs: 30_000 });
  t.after(() => s.close());
  return s;
}
// 引擎发来的控制请求：先登记在连接上（与真实收帧同一步），再交给会话。
const ask = (s, id, command) => {
  const message = { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-' + id, input: { command } } };
  s.client.requests.set(id, message);
  s.request(message);
};

test('真实会话对象：允许一次后这条请求结束、会话不再等；拒绝同样走通', async t => {
  const s = create(t); await s.submit('A', { submissionId: 'A' });
  const sent = [];
  const orig = s.client.respond.bind(s.client);
  s.client.respond = (id, response, error, finalize) => { sent.push([id, finalize ? finalize(response) : response]); return orig(id, response, error, finalize); };
  ask(s, 'p1', 'npm test');
  assert.equal(s.runtime.state, 'waiting');
  const p = pendingApproval(s.runtime.requests);
  assert.equal(p.requestId, 'p1');
  assert.equal(p.short, '运行：npm test');
  assert.deepEqual(await respondNative(s, 'p1', 'allow'), { ok: true });
  assert.equal(s.runtime.requests.length, 0);
  assert.equal(sent[0][0], 'p1');
  assert.equal(sent[0][1].behavior, 'allow');
  assert.deepEqual(sent[0][1].updatedInput, { command: 'npm test' }, '按原输入执行，不带「本会话都允许」规则');
  assert.equal(sent[0][1].updatedPermissions, undefined);
  ask(s, 'p2', 'git status');
  assert.deepEqual(await respondNative(s, 'p2', 'deny'), { ok: true });
  assert.equal(sent[1][1].behavior, 'deny');
  assert.equal(s.runtime.requests.length, 0);
});

test('真实会话对象：卡上的请求号不是排最前那条、或已处理过，不回应；高危命令不回应', async t => {
  const s = create(t); await s.submit('A', { submissionId: 'A' });
  ask(s, 'q1', 'npm test'); ask(s, 'q2', 'ls');
  assert.deepEqual(await respondNative(s, 'q2', 'allow'), { ok: false, error: '这条请求已经处理过了', stale: true }, '只批排最前的那条');
  assert.equal(s.runtime.requests.length, 2);
  assert.deepEqual(await respondNative(s, 'q1', 'allow-session'), { ok: false, error: '未知操作' });
  assert.deepEqual(await respondNative(s, 'q1', 'allow'), { ok: true });
  assert.deepEqual(await respondNative(s, 'q1', 'allow'), { ok: false, error: '这条请求已经处理过了', stale: true }, '同一条不能批两次');
  assert.deepEqual(await respondNative(s, 'q2', 'allow'), { ok: true });
  ask(s, 'r1', 'git push --force');
  const r = await respondNative(s, 'r1', 'allow');
  assert.equal(r.ok, false);
  assert.match(r.error, /有风险/);
  assert.equal(s.runtime.requests.length, 1, '高危的那条仍等用户到 Hub 里处理');
});

test('真实会话对象：举卡后重连过（轮次变了）或换了一轮的同名请求不批（复审 P1-1）', async t => {
  const s = create(t); await s.submit('A', { submissionId: 'A' });
  ask(s, 'z1', 'npm test');
  const shown = idOf(s);
  assert.deepEqual(await respondNative(s, 'z1', 'allow', { ...shown, epoch: shown.epoch + 1 }), { ok: false, error: '这条请求已经处理过了', stale: true });
  assert.equal(s.runtime.requests.length, 1);
  assert.deepEqual(await respondNative(s, 'z1', 'allow', { ...shown, submissionId: 'other' }), { ok: false, error: '这条请求已经处理过了', stale: true });
  assert.deepEqual(await respondNative(s, 'z1', 'allow', shown), { ok: true });
});
