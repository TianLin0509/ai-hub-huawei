'use strict';
// 398：成员详细配置里换了模型，不点「立即重启」也要在下一次启动时生效（休眠成员、原生后端成员以前一直用旧模型）；
// 会话记录写不成要如实报错，成员规格不能先改掉。会话文件用真实的 session-store 读写。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-member-model-'));
process.env.CLAUDE_HUB_DATA_DIR = DIR;
const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../core/session-store');
const { registerMeetingCreateIpc } = require('../main/ipc/meeting-create-handlers');
const { createResumeSessionHandler } = require('../main/ipc/resume-session-handlers');
test.after(() => fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const file = id => path.join(DIR, 'sessions', id + '.json');

function group(id, spec, live = {}, metaError = null) {
  const meeting = { id: 'g-' + id, groupChat: true, subSessions: [id], slotSpecs: [spec] }, handles = {}, patches = [], sent = [];
  registerMeetingCreateIpc({ handle: (name, fn) => { handles[name] = fn; } }, {
    meetingManager: { getMeeting: x => (x === meeting.id ? meeting : null), setSlotSpecs: (_x, specs) => { meeting.slotSpecs = specs; } },
    sendToRenderer: (...args) => sent.push(args), logger: { warn() {} },
    sessionManager: { getSession: x => live[x] || null, updateSessionMeta: (_x, patch) => { if (metaError) throw metaError; patches.push(patch); Object.assign(live[id], patch); } } });
  return { meeting, patches, sent, save: (changed, next) => handles['meeting-member:update-spec'](null, { meetingId: meeting.id, index: 0, changed, spec: next }) };
}
function resumer(ensureLaunchAuth) {
  const created = [], live = new Map();
  const resume = createResumeSessionHandler({ fs, os, path, getHookPort: () => 0, getHubDataDir: () => DIR, logger: { warn() {}, log() {} },
    isClaudeFamily: kind => /^claude/.test(kind), isCodexBaseKind: () => false, isKimiCliKind: () => false, isStableSessionTitle: () => true, slotIds: [], scenes: {}, ensureLaunchAuth,
    meetingManager: { getAllMeetings: () => [], getMeeting: () => null }, registerSessionForTap() {}, sendToRenderer() {},
    sessionManager: { getSession: id => live.get(id), createSession(kind, opts) {
      created.push(opts); const s = { id: opts.id, kind, status: 'idle', fixedModel: opts.fixedModel, modelPinSource: opts.modelPinSource, currentModel: { id: opts.model } }; live.set(opts.id, s); return s; } } });
  return { created, resume };
}
const seed = (id, extra = {}) => store.saveSessionFile(id, { hubId: id, kind: 'claude', title: '成员', cwd: DIR, ccSessionId: '49794f65-885a-4634-83d6-000000000001',
  currentModel: { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6' }, fixedModel: 'claude-opus-4-6', modelPinSource: 'user', ...extra });

test('休眠成员换模型后普通唤醒：用新模型起，用过即清，第二次唤醒不再重复覆盖', async () => {
  seed('d1');
  const g = group('d1', { memberId: 'm1', kind: 'claude', model: 'claude-opus-4-6' });
  const saved = await g.save(['model'], { kind: 'claude', model: 'claude-sonnet-4-6' });
  assert.equal(saved.ok, true);
  assert.equal(saved.restart.kind, 'dormant');
  const kept = store.loadSessionFile('d1');
  assert.equal(kept.pendingModel.id, 'claude-sonnet-4-6');
  assert.equal(kept.fixedModel, 'claude-opus-4-6', '还没启动：当前模型照实显示');
  const r = resumer();
  await r.resume({ hubId: 'd1', kind: 'claude', title: '成员', cwd: DIR });
  assert.deepEqual([r.created[0].model, r.created[0].fixedModel, r.created[0].modelPinSource], ['claude-sonnet-4-6', 'claude-sonnet-4-6', 'user']);
  assert.equal('pendingModel' in r.created[0], false);
  const after = store.loadSessionFile('d1');
  assert.equal(after.pendingModel, undefined);
  assert.equal(after.fixedModel, 'claude-sonnet-4-6', '此后哪怕没来得及再落盘，也记得换过');
});

test('没换过模型的成员唤醒参数不变；这次明确指定的模型优先；通道交接不提前用掉', async () => {
  seed('d2');
  const r = resumer();
  await r.resume({ hubId: 'd2', kind: 'claude', cwd: DIR });
  assert.equal(r.created[0].model, 'claude-opus-4-6');
  seed('d3', { pendingModel: { id: 'claude-sonnet-4-6', at: 1 } });
  await r.resume({ hubId: 'd3', kind: 'claude', cwd: DIR, launchOverrides: { model: 'claude-haiku-4-5' } });
  assert.equal(r.created[1].model, 'claude-haiku-4-5');
  assert.equal(store.loadSessionFile('d3').pendingModel, undefined, '以后指定的为准，旧的待生效一并去掉');
  seed('d4', { pendingModel: { id: 'claude-sonnet-4-6', at: 1 } });
  await r.resume({ hubId: 'd4', kind: 'claude', cwd: DIR }, { channelSwap: true });
  assert.equal(r.created[2].model, 'claude-opus-4-6');
  assert.equal(r.created[2].pendingModel.id, 'claude-sonnet-4-6', '留给下一次启动');
});

test('等登录期间又改了模型：按最新存下的起；启动途中又存的留给下一次', async () => {
  seed('w1', { pendingModel: { id: 'claude-sonnet-4-6', at: 1 } });
  const r = resumer(async () => { seed('w1', { pendingModel: { id: 'claude-haiku-4-5', at: 2 } }); });
  await r.resume({ hubId: 'w1', kind: 'claude', cwd: DIR });
  assert.equal(r.created[0].model, 'claude-haiku-4-5');
  assert.equal(store.loadSessionFile('w1').pendingModel, undefined);
});

test('CodeAgent 成员：普通唤醒和「立即重启」都不带旧模型的线路，磁盘上也不留新模型配旧线路', () => {
  const pending = require('../core/pending-member-model');
  const record = { kind: 'codeagent', codeagentModelProvider: 'line1', pendingModel: { id: 'm2', at: 1 } };
  const route = { codeagentModelProvider: '', codeagentModelProviderLabel: '', codeagentModelMenuLabel: '' };
  assert.deepEqual(pending.withPending(record, null), { ...route, model: 'm2' });
  assert.deepEqual(pending.withPending(record, { model: 'm2', effort: 'high' }), { ...route, model: 'm2', effort: 'high' }, '立即重启');
  assert.deepEqual(pending.withPending(record, { model: 'm3' }), { model: 'm3' }, '这次指定了别的');
  assert.equal(pending.withPending(record, { model: 'm2', codeagentModelProvider: 'line2' }).codeagentModelProvider, 'line2', '自己带了线路');
  assert.deepEqual(pending.withPending({ kind: 'claude', pendingModel: { id: 'x' } }, null), { model: 'x' });
});

test('还开着的成员：记录写「待生效」，当前模型不动；之后在会话里换了别的模型就撤掉', async () => {
  seed('l1');
  const live = { l1: { id: 'l1', kind: 'claude', runtimeBackend: 'claude-stream-json', fixedModel: 'claude-opus-4-6' } };
  const g = group('l1', { memberId: 'm1', kind: 'claude', model: 'claude-opus-4-6' }, live);
  assert.equal((await g.save(['model'], { kind: 'claude', model: 'claude-sonnet-4-6' })).restart.kind, 'native');
  assert.equal(live.l1.fixedModel, 'claude-opus-4-6');
  assert.equal(live.l1.pendingModel.id, 'claude-sonnet-4-6');
  assert.equal(store.loadSessionFile('l1').pendingModel.id, 'claude-sonnet-4-6');

  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager(), add = id => sm.sessions.set(id, { info: { id, kind: 'claude', status: 'idle', fixedModel: 'claude-opus-4-6', pendingModel: { id: 'claude-sonnet-4-6', at: 1 } }, pendingTimers: [] });
  add('a'); add('b');
  sm.updateSessionMeta('a', { fixedModel: 'claude-opus-4-6' });
  assert.equal(sm.getSession('a').pendingModel.id, 'claude-sonnet-4-6', '回写同一个模型不算换过');
  sm.updateSessionMeta('b', { fixedModel: 'claude-haiku-4-5', modelPinSource: 'user' });
  assert.equal(sm.getSession('b').pendingModel, undefined);
});

test('会话文件写不成或读不出：如实报错，规格、内存记录和文件都不动；恢复正常后再保存能成', async t => {
  seed('f1');
  const old = { memberId: 'm1', kind: 'claude', model: 'claude-opus-4-6', effort: 'high' };
  const live = { f1: { id: 'f1', kind: 'claude', effort: 'high' } };
  const g = group('f1', old, live), before = fs.readFileSync(file('f1'), 'utf8');
  // 杀毒、网盘占着文件时，覆盖改名就报这个错。
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); });
  const failed = await g.save(['effort'], { kind: 'claude', effort: 'low' });
  rename.mock.restore();
  assert.equal(failed.ok, false);
  assert.match(failed.message, /没有写成.*EPERM.*没有改动/);
  assert.equal(g.meeting.slotSpecs[0], old);
  assert.deepEqual([g.patches.length, g.sent.length], [0, 0]);
  assert.equal(fs.readFileSync(file('f1'), 'utf8'), before);
  // 读不出（文件坏了）也不能当成没有会话记录、照样报成功。
  fs.writeFileSync(file('f1'), '{坏');
  assert.equal((await g.save(['effort'], { kind: 'claude', effort: 'low' })).ok, false);
  assert.equal(g.meeting.slotSpecs[0], old);
  fs.writeFileSync(file('f1'), before);
  assert.equal((await g.save(['effort'], { kind: 'claude', effort: 'low' })).ok, true);
  assert.equal(store.loadSessionFile('f1').effort, 'low');
  assert.equal(g.meeting.slotSpecs[0].effort, 'low');
});

test('内存记录改不成（登记库忙）：会话文件改回原样，规格不动', async () => {
  seed('u1', { effort: 'high' });
  const old = { memberId: 'm1', kind: 'claude', effort: 'high' }, g = group('u1', old, { u1: { id: 'u1', kind: 'claude' } }, Object.assign(new Error('database is locked'), { errcode: 5 }));
  const result = await g.save(['effort'], { kind: 'claude', effort: 'low' });
  assert.equal(result.ok, false);
  assert.equal(store.loadSessionFile('u1').effort, 'high');
  assert.equal(g.meeting.slotSpecs[0], old);
});

test('保存配置时旧快照正在落盘：排在它后面写，新配置不被盖回；等待期间成员换了位置也写到本人身上', async () => {
  seed('q1');
  const old = { memberId: 'm1', kind: 'claude', model: 'claude-opus-4-6' }, other = { memberId: 'm2', kind: 'codex' };
  const g = group('q1', old);
  let release; const gate = new Promise(resolve => { release = resolve; });
  // 在途的旧快照：已经进了写入队列、还没写完
  const inflight = store.withWriteLock('q1', async () => { await gate; seed('q1'); });
  const saving = g.save(['model'], { kind: 'claude', model: 'claude-sonnet-4-6' });
  g.meeting.subSessions = ['x', 'q1']; g.meeting.slotSpecs = [other, old];
  release(); await inflight;
  assert.equal((await saving).ok, true);
  assert.equal(store.loadSessionFile('q1').pendingModel.id, 'claude-sonnet-4-6');
  assert.equal(g.meeting.slotSpecs[0], other);
  assert.equal(g.meeting.slotSpecs[1].model, 'claude-sonnet-4-6');
});
