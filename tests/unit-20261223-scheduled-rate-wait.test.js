'use strict';
// 会话被限流、正在倒计时等自动继续时，定时任务到点不能再发一条：会再撞一次限流，还会顶掉那条自动继续。
// 用真的自动续跑服务和真的定时服务接在一起，只替代会话和发送。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createResumeCandidatesService } = require('../main/resume-candidates-service');
const { createScheduledPromptsMain } = require('../main/scheduled-prompts-service');
const { SessionManager } = require('../core/session-manager');
const MIN = 60000;

function rig(t, spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-rate-'));
  const real = Date.now, h = { clock: new Date(2026, 11, 23, 10, 0).getTime(), sent: [] };
  Date.now = () => h.clock;
  const info = { id: 'a', kind: 'codeagent', status: 'idle', title: '巡检会话' };
  const sessionManager = { sessions: new Map([['a', { info, pty: {} }]]), getSession: id => (id === 'a' ? info : null), getAllSessions: () => [info],
    isAgentTurnActive: () => !!h.busy, isHostShellActive: () => false };
  h.sessionManager = sessionManager;
  h.resume = createResumeCandidatesService({ ipcMain: { handle() {} }, dataDir: dir, sessionManager, autoEnabled: () => true, now: () => h.clock });
  h.svc = createScheduledPromptsMain({ ipcMain: { handle() {} }, dataDir: dir, sessionManager, startDelayMs: 3600000, logger: { log() {}, warn() {} },
    listKnownSessions: () => [], loadSessionMeta: () => null, resumeSession: async () => true, submitPrompt: async r => { h.sent.push(r.text); return { ok: true }; },
    getMeeting: () => null, listMeetings: () => [], isMeetingBusy: () => false, dispatchMeetingTurn: async () => ({}), sendToRenderer() {},
    isRateWaiting: id => h.resume.service.isRatePending(id) });
  t.after(() => { h.svc.stop(); Date.now = real; fs.rmSync(dir, { recursive: true, force: true }); });
  h.svc.create({ target: { type: 'session', id: 'a' }, text: '查一次', spec });
  h.at = async min => { h.clock += min * MIN; await h.svc.tick(); for (let i = 0; i < 8; i += 1) await new Promise(r => setImmediate(r)); };
  h.limit = () => h.resume.noteTurnFailed('a', { at: h.clock, message: 'HTTP 429 Too Many Requests, Retry-After: 600' });
  h.card = () => h.resume.service.list().find(c => c.sessionId === 'a');
  h.row = () => h.svc.list()[0];
  return h;
}

test('分钟任务到点时会话在等自动继续：跳过并计数，不发送，倒计时原样保留；恢复后照常', async t => {
  const h = rig(t, { kind: 'minutes', everyMinutes: 5 });
  await h.at(4); h.limit(); const due = h.card().autoAt; assert.ok(due > h.clock);
  await h.at(1.1);
  assert.deepEqual(h.sent, []); assert.equal(h.row().skippedTotal, 1); assert.equal(h.row().lastResult.status, 'skipped'); assert.equal(h.row().pending, null);
  assert.equal(h.card().autoAt, due, '自动继续的时间没被改');
  await h.at(5); assert.deepEqual(h.sent, []); assert.equal(h.row().skippedTotal, 2);
  h.resume.service.cancelSessionAuto('a'); // 不再等了
  await h.at(5); assert.deepEqual(h.sent, ['查一次']);
});

test('到点时会话正忙、排着队，那一轮以限流收场：排队的这次也跳过', async t => {
  const h = rig(t, { kind: 'minutes', everyMinutes: 5 });
  h.busy = true; await h.at(5.1); assert.equal(h.row().lastResult.status, 'waiting');
  h.busy = false; h.limit(); await h.at(0.2);
  assert.deepEqual(h.sent, []); assert.equal(h.row().skippedTotal, 1); assert.ok(h.card().autoAt);
});

test('每小时这类任务：等自动继续之后再发，不丢这一次', async t => {
  const h = rig(t, { kind: 'interval', everyHours: 1 });
  await h.at(59); h.limit(); await h.at(1.1);
  assert.deepEqual(h.sent, []); assert.equal(h.row().lastResult.status, 'waiting'); assert.ok(h.card().autoAt);
  h.resume.service.cancelSessionAuto('a'); await h.at(0.2); assert.deepEqual(h.sent, ['查一次']);
});

test('倒计时里点开会话：终端自动写的焦点信号、查询应答不算用户操作，倒计时保留；真敲键才撤', async t => {
  const h = rig(t, { kind: 'minutes', everyMinutes: 5 });
  const entry = h.sessionManager.sessions.get('a'); entry.pty = { write() {} };
  const type = data => SessionManager.prototype.writeToSession.call({ _noteRealInput: SessionManager.prototype._noteRealInput, sessions: h.sessionManager.sessions, _interceptBareCodexHostLaunch: () => false }, 'a', data);
  await h.at(4); type('查一次\r'); await h.at(0.1); h.limit(); const due = h.card().autoAt;
  for (const data of ['\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[12;5R']) { h.clock += 1000; type(data); }
  h.resume.service.tick(); assert.equal(h.card()?.autoAt, due);
  await h.at(1); assert.equal(h.row().skippedTotal, 1); assert.deepEqual(h.sent, []);
  for (const data of ['x', '\x1b', '\x03', '\x1b[A', '\x1b[<0;10;5M', '\x1b[M !!']) {
    h.clock += 1000; h.limit(); assert.ok(h.card()?.autoAt, '重新进入倒计时 ' + JSON.stringify(data));
    h.clock += 1000; type(data); h.resume.service.tick(); assert.equal(h.card(), undefined, JSON.stringify(data) + ' 算用户操作');
  }
});

test('主进程把限流等待接进了定时发送', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const at = src.indexOf('createScheduledPromptsMain({');
  assert.match(src.slice(at, at + 3000), /isRateWaiting: id => resumeCandidates\?\.service\.isRatePending\(id\)/);
});
