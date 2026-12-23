'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ResumeCandidates } = require('../core/resume-candidates');
const { judgeStructured } = require('../core/auto-resume/patrol-judge');
const MIN = 60000;
const now = Date.parse('2026-10-30T19:00:00+08:00');

function rig(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const h = { time: now, sessions: [], facts: {} };
  const options = { now: () => h.time, dataDir, autoEnabled: () => true,
    listSessions: () => h.sessions, factsOf: id => h.facts[id] || {} };
  h.open = () => { h.s = new ResumeCandidates(options); };
  h.open();
  h.fail = (id, message) => {
    h.sessions.push({ id, kind: 'codex', status: 'idle' });
    h.facts[id] = { lastFailure: { at: h.time - 5 * MIN, message } };
    h.s.tick(); h.s.tick();
    return [...h.s.cards.values()].find(c => c.sessionId === id);
  };
  return h;
}

test('错误重试保留第一分钟撤销窗口，再按 5、15 分钟退避，连续三次后停止', t => {
  const h = rig(t);
  for (const [i, delay] of [1,5,15,0].entries()) {
    const id = 'retry-' + i;
    h.s.autoCounts[id] = { n: i, at: now };
    const c = h.fail(id, ['ECONNRESET','ETIMEDOUT','HTTP 503','HTTP 502'][i]);
    assert.equal(c.autoAt, delay ? now + delay * MIN : undefined);
  }
});

test('同类故障波及三个会话时，已挂的倒计时也不能发，其他错误照常，重开仍保护', t => {
  const h = rig(t);
  const a = h.fail('session-a', 'API Error: 503 service unavailable');
  h.fail('session-b', 'HTTP 503');
  h.fail('session-c', 'HTTP 503');
  assert.ok(a.autoAt >= now + 30 * MIN);
  assert.equal(h.fail('session-d', 'ETIMEDOUT').autoAt, now + MIN);
  h.open();
  assert.ok(h.fail('session-e', 'HTTP 503').autoAt >= now + 30 * MIN);
});

test('明确重置时间才排一次，未到点点立即续也不能提前发，保留草稿保护', t => {
  const h = rig(t);
  const c = h.fail('quota-a', 'HTTP 429 quota exceeded, reset_at: 2026-10-31 06:00:00');
  assert.equal(c.autoAt, Date.parse('2026-10-31T06:01:00+08:00'));
  assert.equal(h.s.prepare(c.key, { auto: true, immediate: true }).ok, false);
  h.time = c.resetAt;
  h.s.tick();
  assert.equal(h.s.list()[0].autoAt, h.time + MIN);
  h.time = c.autoAt;
  assert.equal(h.s.prepare(c.key, { auto: true, draftPending: true }).code, 'draft');
  assert.equal(h.fail('quota-b', 'HTTP 429 quota exceeded').autoAt, undefined);
});

test('CodeAgent 配额字段、网关 Retry-After、Claude 时区、过期和无效值', () => {
  const { parseResetAt } = require('../core/auto-resume/quota-reset');
  const sample = fs.readFileSync(path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent-fake.js'), 'utf8');
  for (const key of ['resetAt','reset_at']) {
    const field = sample.match(new RegExp(key + ": '([0-9 :\\-]+)'"));
    assert.equal(parseResetAt(field[0], now), Date.parse(field[1].replace(' ', 'T') + '+08:00'));
  }
  assert.equal(parseResetAt('HTTP 429 Retry-After: 120', now), now + 120000);
  const at = now + 90000;
  assert.equal(parseResetAt('Retry-After: ' + new Date(at).toUTCString(), now), at);
  assert.equal(parseResetAt('额度上限（quota） ，预计 11-05 00:14 恢复', now), Date.parse('2026-11-05T00:14:00+08:00'));
  assert.equal(parseResetAt('API Error token消耗过快， 已达到4亿上限', now), null);
  assert.equal(parseResetAt('resets 9pm (Asia/Shanghai)', now), now + 120 * MIN);
  assert.equal(parseResetAt('resetAt: 2026-10-01 06:00:00', now), null);
  assert.equal(parseResetAt('resetAt: 2026-11-31 06:00:00', now), null);
  assert.equal(parseResetAt('resets 44pm (Asia/Shanghai)', now), null);
  assert.equal(judgeStructured({ now, lastFailure: { at: now - 5 * MIN, message: 'HTTP 429 Retry-After: 120' } }).cause, 'rate');
});

test('CodeAgent 会话读取实际配额字段，重置后续一次，原生 Claude 仍归专属额度处理', t => {
  const h = rig(t);
  const tx = path.join(h.s.dataDir, 'session.jsonl');
  const iso = new Date(now - 5 * MIN).toISOString();
  const message = 'API Error: 429 quota exceeded, resetAt: 2026-10-31 06:00:00';
  fs.writeFileSync(tx, [
    { type: 'user', timestamp: iso, message: { role: 'user', content: '核验结果' } },
    { type: 'assistant', timestamp: iso, isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: message }] } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  h.sessions.push({ id: 'ca', kind: 'codeagent', transcriptPath: tx }, { id: 'native', kind: 'claude', transcriptPath: tx });
  h.facts.native = { nativeQuota: true };
  h.s.tick(); h.s.tick();
  const card = h.s.list().find(c => c.sessionId === 'ca');
  assert.equal(card.resetAt, Date.parse('2026-10-31T06:00:00+08:00'));
  assert.equal(card.autoAt, undefined);
  h.sessions.shift();
  h.s.noteAutoSuspended('ca');
  h.time += 35 * MIN;
  h.s.tick();
  assert.ok(h.s.list().some(c => c.sessionId === 'ca'));
  h.time = card.resetAt;
  h.s.tick();
  assert.equal(h.s.list().find(c => c.sessionId === 'native').autoAt, undefined);
  h.time += MIN;
  const p = h.s.prepare(card.key, { auto: true });
  assert.equal(p.ok, true, JSON.stringify(p));
  h.s.settle(card.key, p.token, { auto: true, ok: true });
  h.open();
  assert.equal(h.s.quotaAttempts.ca, card.resetAt);
  assert.equal(h.s.prepare(card.key, { auto: true }).ok, false);
});

test('额度重置不会缩短已生效的退避', t => {
  const h = rig(t);
  h.s.autoCounts.combo = { n: 2, at: now };
  const c = h.fail('combo', 'HTTP 429 quota exceeded Retry-After: 360');
  h.time += MIN;
  h.s.tick();
  assert.equal(h.s.list()[0].autoAt, undefined);
  h.time = now + 14 * MIN;
  h.s.tick();
  assert.equal(c.autoAt, now + 15 * MIN);
});

test('中英文网络故障在同类三个会话上暂停，其他类型不受影响', t => {
  for (const msg of ['stream disconnected', '服务繁忙', 'timed out']) {
    const h = rig(t);
    const first = h.fail('a', msg);
    h.fail('b', msg);
    h.fail('c', msg);
    assert.ok(first.holdUntil >= now + 30 * MIN, msg);
    assert.equal(h.fail('d', 'HTTP 502').autoAt, now + MIN);
  }
});

test('真实 SessionManager 休眠后会话已移出运行表，自动休眠保留待续，用户休眠撤销', t => {
  const { SessionManager } = require('../core/session-manager');
  const { createResumeCandidatesService } = require('../main/resume-candidates-service');
  const sm = new SessionManager();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suspend-wait-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const stopped = [];
  const api = createResumeCandidatesService({ dataDir, sessionManager: sm, ipcMain: { handle() {} },
    autoEnabled: () => true, now: () => now, onForget: id => stopped.push(id) });
  sm.onSessionSuspended = (id, _meeting, info) => api.noteSuspended?.(id, info.suspendReason);
  for (const reason of ['idle-timeout', 'memory-pressure', 'user-suspend', 'bulk-idle']) {
    const id = 'wait-' + reason;
    const info = { id, kind: 'codeagent', status: 'idle', ccSessionId: 'ses_' + id, cwd: dataDir };
    sm.sessions.set(id, { info, startedAt: now - 60 * MIN, pendingTimers: [] });
    const card = api.service._card(info, { source: 'stall', interruption: 'stall-1', lastAt: now - MIN,
      verdict: { stalled: true, cause: 'quota', action: 'quota', resetAt: now + 60 * MIN } });
    api.service.cards.set(card.key, card);
    const result = sm.suspendSession(id, { now, reason });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(sm.getSession(id), undefined);
    api.service.tick();
    assert.equal(api.service.cards.has(card.key), ['idle-timeout','memory-pressure'].includes(reason), reason);
  }
  assert.deepEqual(stopped, ['wait-user-suspend','wait-bulk-idle']);
});

test('点击休眠闲着的会话后，下一轮巡检前到期也不能唤醒或续跑', async t => {
  const { SessionManager } = require('../core/session-manager');
  const { createResumeCandidatesService } = require('../main/resume-candidates-service');
  const { createMemoryPressureWatch } = require('../main/memory-pressure-watch');
  const sm = new SessionManager();
  const id = 'release-idle';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wait-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let clock = now, reason;
  const stopped = [];
  const api = createResumeCandidatesService({ dataDir, sessionManager: sm, ipcMain: { handle() {} },
    autoEnabled: () => true, now: () => clock, onForget: sid => stopped.push(sid) });
  api.service.now = () => clock;
  sm.onSessionSuspended = (sid, _meeting, info) => {
    reason = info.suspendReason;
    api.noteSuspended(sid, reason);
  };
  const info = { id, kind: 'codeagent', status: 'idle', ccSessionId: 'ses_' + id, cwd: dataDir };
  sm.sessions.set(id, { info, startedAt: now - 60 * MIN, agentTurnFinishedAt: now - 30 * MIN, pendingTimers: [] });
  const card = api.service._card(info, { source: 'stall', interruption: 'stall-1', lastAt: now - 30 * MIN,
    verdict: { stalled: true, cause: 'quota', action: 'quota', resetAt: now - 1000 } });
  api.service.cards.set(card.key, card);
  assert.equal(card.autoAt, clock + MIN);
  const watch = createMemoryPressureWatch({ getSessionManager: () => sm, now: () => clock,
    delay: async () => {}, listServeHosts: () => [], logger: {} });
  assert.equal((await watch.suspendIdle()).requested, 1);
  assert.equal(reason, 'memory-release');
  assert.equal(sm.getSession(id), undefined);
  clock += MIN;
  const prep = api.service.prepare(card.key, { auto: true });
  assert.equal(prep.ok, false, '用户点击休眠后不得通过发送前检查');
  assert.equal(prep.code, 'gone');
  assert.deepEqual(stopped, [id]);
});

test('倒计时在自动休眠过渡期到期，休眠完成后再给满一分钟且只续一次', t => {
  const h = rig(t);
  const card = h.fail('sleeping', 'HTTP 503');
  h.time = card.autoAt;
  h.sessions[0].status = 'suspending';
  assert.equal(h.s.prepare(card.key, { auto: true }).ok, false);
  h.s.tick();
  assert.equal(h.s.list()[0].autoAt, undefined);
  h.sessions.length = 0;
  h.s.noteAutoSuspended('sleeping');
  h.time += MIN;
  h.s.tick();
  assert.equal(h.s.list()[0]?.autoAt, h.time + MIN);
  assert.equal(h.s.prepare(card.key, { auto: true }).code, 'early');
  h.time += MIN;
  const prep = h.s.prepare(card.key, { auto: true });
  assert.ok(prep.ok, JSON.stringify(prep));
  h.s.settle(card.key, prep.token, { ok: true, auto: true });
  assert.equal(h.s.prepare(card.key, { auto: true }).code, 'gone');
});
