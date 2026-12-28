'use strict';
// W5 自动续跑 · 异构审查 r1（385f280c）打回的 5 P0 / 5 P1 / 3 P2 逐条复现（改前红、改后绿）。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { ResumeCandidates } = require('../core/resume-candidates');
const claims = require('../core/auto-resume/claims');
const decide = require('../core/auto-resume/decide');
const judge = require('../core/auto-resume/patrol-judge');
const { summarize } = require('../core/auto-resume/transcript-state');
const { createResumeCandidatesService } = require('../main/resume-candidates-service');
const { createAutoResumeScheduler } = require('../renderer/auto-resume-countdown');

const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w5r1-'));
const user = (text, at) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } });
const asst = (content, at, stop, extra = {}) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', stop_reason: stop, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }, ...extra });
const writeTx = (dir, name, entries) => { const f = path.join(dir, name); fs.writeFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n'); return f; };
const toolPending = (dir, name, T) => writeTx(dir, name, [user('x', T), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T + 1, 'tool_use')]);

function rig({ now = Date.now(), sessions = [], facts = {}, pid = 2000, enabled = true, auto = true, dataDir = tmp(), draftOf } = {}) {
  const clock = { now };
  const sw = { auto };
  const svc = new ResumeCandidates({ dataDir, pid, isAlive: p => p === pid, now: () => clock.now, listSessions: () => sessions,
    factsOf: id => facts[id] || {}, enabled: () => enabled, autoEnabled: () => sw.auto, ...(draftOf ? { draftOf } : {}), onChange: () => {} });
  return { dataDir, clock, svc, sw, sessions, facts };
}
function oldHub(dataDir, pid, sessions, writtenAt) {
  fs.mkdirSync(path.join(dataDir, 'auto-resume'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'auto-resume', `live-${pid}.json`), JSON.stringify({ pid, writtenAt, sessions }));
}
function hubCard(opts = {}) {
  const T = Date.now() - 30 * MIN;
  const r = rig({ sessions: [{ id: 'a', kind: 'claude', status: 'idle' }], ...opts });
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', title: 'A', transcriptPath: toolPending(tmp(), 'a.jsonl', T) }], Date.now());
  r.svc.scanPreviousHubs();
  return { r, key: r.svc.list()[0].key };
}
// 主进程服务：假 sessionManager + 假 ipcMain，拿到 factsOf / 心跳。
function svcRig(entries = {}, extra = {}) {
  const sessions = new Map(Object.entries(entries));
  const handlers = {};
  const sm = { sessions, getAllSessions: () => [...sessions.entries()].map(([id, e]) => ({ id, ...(e.meta || {}) })), isHostShellActive: () => false };
  const out = createResumeCandidatesService({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, dataDir: tmp(), sessionManager: sm,
    autoEnabled: () => true, setTimer: () => null, setRepeat: () => null, ...extra });
  return { ...out, handlers, sessions };
}

test('[P0-1] 点「现在续」（immediate）不等倒计时，主进程放行；倒计时没到、不带 immediate 仍拒绝', async () => {
  const { r, key } = hubCard();
  assert.equal(r.svc.prepare(key, { auto: true }).code, 'early');
  const ran = [];
  const s = createAutoResumeScheduler({ now: () => r.clock.now, setTimer: () => ({}), clearTimer: () => {},
    run: async (k, _c, opts) => { const p = r.svc.prepare(k, { auto: true, immediate: !!(opts && opts.immediate) }); ran.push(p); return p; } });
  s.sync(r.svc.list());
  assert.equal(s.runNow(key), true);
  await new Promise(res => setImmediate(res));
  assert.equal(ran[0].ok, true, JSON.stringify(ran[0]));
});

test('[P0-2] 自动续跑没发出去 / 租约忙：改回只提醒，过期倒计时不再被界面重放，不会无限重发', async () => {
  const { r, key } = hubCard();
  r.clock.now += 60_000;
  const p = r.svc.prepare(key, { auto: true });
  assert.equal(p.ok, true);
  r.svc.settle(key, p.token, { ok: false, notSent: true, auto: true, message: '终端没在运行' });
  const card = r.svc.list()[0];
  assert.equal(card.autoAt, undefined); assert.equal(card.autoOffCode, 'send-failed');
  const b = hubCard();
  b.r.clock.now += 60_000;
  claims.claimSession(b.r.dataDir, 'a', 'hub-restart', { now: b.r.clock.now });
  assert.equal(b.r.svc.prepare(b.key, { auto: true }).code, 'busy');
  assert.equal(b.r.svc.list()[0].autoAt, undefined, '租约忙也退回只提醒');
  // 界面调度：同一次倒计时（同 key 同 autoAt）只发一次，旧清单再推来也不重排。
  const timers = []; let runs = 0;
  const s = createAutoResumeScheduler({ now: () => 5000, setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimer: () => {},
    run: async () => { runs++; return { ok: false, message: 'x' }; } });
  const stale = [{ key: 'k|1', sessionId: 'k', action: 'remind', autoAt: 1000 }];
  s.sync(stale);
  await timers[0].fn();
  s.sync(stale); s.sync(stale);
  assert.equal(runs, 1);
  assert.equal(timers.filter(t => t.ms === 0).length, 1, '过期倒计时只排过一次');
});

test('[P0-3] 卡片 / 原生 / Lite 会话的回合状态：turnInFlight、nativeRuntime 在跑也算在干活；Hub 退出时进心跳', () => {
  const now = Date.now();
  const s = svcRig({
    dsh: { pty: { turnInFlight: () => true }, info: {}, meta: { kind: 'deepseek-acp', status: 'running', title: 'D' } },
    cx: { pty: {}, info: { nativeRuntime: { state: 'running', startedAt: now - 1000 } }, meta: { kind: 'codex', status: 'running' } },
  });
  assert.equal(s.factsOf('dsh').turnActive, true);
  const cx = s.factsOf('cx');
  assert.equal(cx.turnActive, true); assert.equal(cx.turnStartedAt, now - 1000);
  s.service.markQuitting();
  const hb = JSON.parse(fs.readFileSync(path.join(s.service.dir, `live-${process.pid}.json`), 'utf8'));
  assert.deepEqual(hb.sessions.map(x => x.id).sort(), ['cx', 'dsh']);
  // 在跑新一轮时（turnActive）不判停。
  assert.equal(judge.judgeStructured({ now, processAlive: true, turnActive: true, lastFailure: { at: now - 3 * MIN, message: 'stream disconnected' } }).code, 'working');
});

test('[P0-4] 草稿：主进程草稿库有稿不发；输入框发出 / 倒计时中打字撤掉倒计时；卡片会话也认用户操作；自动续跑自己写的终端输入不算', () => {
  const d = hubCard({ draftOf: () => '还没发的半句话' });
  d.r.clock.now += 60_000;
  assert.equal(d.r.svc.prepare(d.key, { auto: true }).code, 'draft');
  // 输入框亲手发出：撤掉倒计时、记用户操作时刻。
  const s = svcRig({ cx: { pty: {}, info: {}, meta: { kind: 'codex', status: 'idle' } } });
  s.service.cards.set('cx|hub-1', { key: 'cx|hub-1', sessionId: 'cx', action: 'remind', autoAt: Date.now() + 60_000, createdAt: Date.now(), since: Date.now(), structured: true, meta: {} });
  s.noteUserInput('cx');
  assert.equal(s.service.cards.get('cx|hub-1').autoAt, undefined);
  assert.ok(s.factsOf('cx').userInputAt > 0, '卡片会话没有终端输入时刻，也认输入框发出');
  // 倒计时中打字（界面调用 resume:cancel-session-auto）。
  s.service.cards.set('cx|hub-2', { key: 'cx|hub-2', sessionId: 'cx', action: 'remind', autoAt: Date.now() + 60_000, createdAt: Date.now(), since: Date.now(), structured: true, meta: {} });
  s.handlers['resume:cancel-session-auto'](null, { sessionId: 'cx' });
  assert.equal(s.service.cards.get('cx|hub-2').autoAt, undefined);
  // 终端会话：自动续跑自己写进去的输入时刻不算用户操作。
  const t = svcRig({ pt: { pty: {}, lastInputAt: 0, info: {}, meta: { kind: 'claude', status: 'idle' } } });
  t.service.ownSends.set('pt', { from: Date.now() - 1000, to: Date.now() });
  t.sessions.get('pt').lastInputAt = Date.now() - 500;
  assert.equal(t.factsOf('pt').userInputAt, 0);
  t.sessions.get('pt').lastInputAt = Date.now() + 60_000;
  assert.ok(t.factsOf('pt').userInputAt > 0, '之后真敲键照样算');
});

test('[P0-5][P1-1] 不应自动续：DSH 没拿到原因、网关超长 / 禁用 / 欠费、413、当日额度用完、余额、无权限', () => {
  const structured = ['DSH 这一轮没跑完，没有拿到具体原因；可以直接再发一次', '请求内容超过了网关允许的单次长度上限', '您的 API key 已被网关禁用，请联系管理员',
    '当前账号在网关已欠费停用', 'Prompt exceeds max 512 tokens'];
  for (const msg of structured) {
    const word = require('../core/turn-outcome').categorize(msg, { failed: true });
    const v = judge.judgeStructured({ lastFailure: { at: 1000, message: msg, word }, now: 1000 + 5 * MIN, processAlive: true });
    assert.equal(decide.autoResumeDecision(v).auto, false, msg);
  }
  const T = 1_800_000_000_000;
  for (const msg of ['API Error: 413 Payload Too Large', 'API Error: 公司模型上游返回 HTTP 413（请求太大）', 'API Error token消耗过快，当日额度已用完',
    'API Error: credit balance is too low', 'API Error: 你的账号暂无 CodeAgent 权限，可先用免费模型']) {
    const v = judge.judgeStall(summarize([user('x', T), asst(msg, T + 1, undefined, { isApiErrorMessage: true })]), { now: T + 10 * MIN });
    assert.equal(decide.autoResumeDecision(v).auto, false, msg);
  }
  // 真网络问题照样自动续（P2-3：超时里带「took too long」不算超长）。
  for (const msg of ['API Error: Connection lost mid-response.', 'request timed out: took too long', 'API Error: 500 Internal Server Error'])
    assert.equal(decide.classifyFailure(msg), 'transport', msg);
});

test('[P1-2] 等授权与按停止：Hub 退出时在等授权的重开后只提醒；用户停止撤倒计时、清旧失败、到点不发', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig();
  oldHub(r.dataDir, 1111, [{ id: 'cx', kind: 'codex', structured: true, turnActive: true, waiting: true },
    { id: 'a', kind: 'claude', waiting: true, transcriptPath: toolPending(tmp(), 'a.jsonl', T) }], Date.now());
  r.svc.scanPreviousHubs();
  for (const c of r.svc.list()) { assert.equal(c.autoAt, undefined, c.sessionId); assert.equal(c.autoOffCode, 'needs-input'); }
  // 心跳记下等授权（含主进程补的终端权限弹窗口径）。
  const s = svcRig({ cx: { pty: {}, agentTurnActive: true, info: {}, meta: { kind: 'codex', status: 'running' } } }, { extraNeedsInput: id => id === 'cx' });
  assert.equal(s.factsOf('cx').needsInput, true);
  s.service.markQuitting();
  const hb = JSON.parse(fs.readFileSync(path.join(s.service.dir, `live-${process.pid}.json`), 'utf8'));
  assert.equal(hb.sessions[0].waiting, true);
  // 按停止：清旧失败、给 intent、撤倒计时；到点 prepare 不发。
  const u = svcRig({ cx: { pty: {}, info: {}, agentTurnStartedAt: Date.now() - 5000, meta: { kind: 'codex', status: 'idle' } } });
  u.noteTurnFailed('cx', { at: Date.now() - 4000, message: 'stream disconnected' });
  u.service.cards.set('cx|hub-1', { key: 'cx|hub-1', sessionId: 'cx', action: 'remind', autoAt: Date.now() + 60_000, createdAt: Date.now() - 1, since: 0, structured: true, meta: {} });
  u.noteTurnAborted('cx');
  const f = u.factsOf('cx');
  assert.equal(f.lastFailure, null); assert.equal(f.intent, 'stop');
  assert.equal(u.service.cards.get('cx|hub-1').autoAt, undefined);
  const w = hubCard({ facts: { a: { intent: 'stop' } } });
  w.r.clock.now += 60_000;
  assert.equal(w.r.svc.prepare(w.key, { auto: true }).code, 'user-stop');
});

test('[P1-3] 会话关闭（休眠）/ 永久删除：卡撤掉、不会再被唤醒续跑；删除连带清开关与计数', () => {
  const { r, key } = hubCard();
  r.svc.setSessionAuto('a', false);
  r.svc.forgetSession('a');
  assert.equal(r.svc.list().length, 0);
  assert.equal(r.svc.prepare(key, { auto: true }).code, 'gone');
  assert.equal(r.svc.autoSettings('a').sessionOn, false, '只是关闭：单会话开关保留');
  r.svc.forgetSession('a', { deleted: true });
  assert.equal(r.svc.autoSettings('a').sessionOn, true, '永久删除：开关一并清掉');
  // 界面：按会话撤倒计时。
  const s = createAutoResumeScheduler({ now: () => 0, setTimer: () => ({}), clearTimer: () => {}, run: async () => ({ ok: true }) });
  s.sync([{ key: 'a|1', sessionId: 'a', action: 'remind', autoAt: 60_000 }]);
  assert.deepEqual(s.dropSession('a'), ['a|1']);
  assert.equal(s.hasPendingFor('a'), false);
});

test('[P1-4] 重启恢复旧卡：开关已关 / 会话已关 / 已到上限的不再挂倒计时', () => {
  const { r } = hubCard();
  r.sw.auto = false;
  const later = rig({ dataDir: r.dataDir, pid: 3000, auto: false });
  assert.equal(later.svc.list()[0].autoAt, undefined); assert.equal(later.svc.list()[0].autoOffCode, 'global-off');
  const b = hubCard();
  b.r.svc.setSessionAuto('a', true);
  b.r.svc.autoCounts.a = { n: 3, at: Date.now() }; b.r.svc._saveAuto();
  const later2 = rig({ dataDir: b.r.dataDir, pid: 3000 });
  assert.equal(later2.svc.list()[0].autoOffCode, 'max');
});

test('[P1-5] 已认领的停顿在记录落下新消息前不重建卡（不挂幽灵「将自动续跑」）', () => {
  const tx = tmp();
  const now = Date.now();
  const file = writeTx(tx, 'h.jsonl', [user('x', now - 20 * MIN), asst('写到一半', now - 20 * MIN + 1)]);
  const r = rig({ now, sessions: [{ id: 'h', kind: 'claude', status: 'idle', transcriptPath: file }], facts: { h: { processAlive: true } } });
  r.svc.tick(); r.svc.tick();
  const card = r.svc.list()[0];
  r.clock.now = card.autoAt;
  const p = r.svc.prepare(card.key, { auto: true });
  r.svc.settle(card.key, p.token, { ok: true, auto: true });
  r.clock.now += 11 * MIN;
  r.svc.tick(); r.svc.tick();
  assert.equal(r.svc.list().length, 0);
});

test('[P2-1] 在跑一览把「这个会话关了自动续跑」带给界面（恢复按钮据此显示）', () => {
  const { buildRunningOverview } = require('../core/running-overview');
  const out = buildRunningOverview({ sessions: [], resume: [{ key: 'a|hub-1', sessionId: 'a', title: 'A', source: 'hub', action: 'remind', autoOffCode: 'session-off', since: Date.now() }] });
  const row = out.rows.find(x => x.group === 'resume');
  assert.equal(row.resume.autoOffCode, 'session-off');
});

test('[P2-2] 软压缩进行中不判停、到点不发', () => {
  const T = 1_800_000_000_000;
  const half = summarize([user('x', T), asst('写到一半', T + 1)]);
  assert.equal(judge.judgeStall(half, { now: T + 10 * MIN, compacting: true }).code, 'compacting');
  assert.equal(judge.judgeStructured({ now: T + 10 * MIN, compacting: true, lastFailure: { at: T, message: 'stream disconnected' } }).code, 'compacting');
  const w = hubCard({ facts: { a: { compacting: true } } });
  w.r.clock.now += 60_000;
  assert.equal(w.r.svc.prepare(w.key, { auto: true }).code, 'compacting');
});

test('[P2-3] 低开销模式：停掉周期巡逻判停（含 Codex / DSH），Hub 退出时断了的卡照出；结果提示定时器按 key 替换', async () => {
  const T = Date.now() - 5 * MIN;
  const r = rig({ sessions: [{ id: 'cx', kind: 'codex', status: 'idle' }], facts: { cx: { processAlive: true, lastFailure: { at: T, message: 'stream disconnected' } } }, enabled: false });
  r.svc.tick(); r.svc.tick();
  assert.equal(r.svc.list().length, 0, '低开销模式不巡逻');
  const h = hubCard({ enabled: false });
  assert.ok(h.r.svc.list()[0].autoAt, 'Hub 退出时断了的照样倒计时');
  // 结果提示：同一 key 第二次出结果时撤掉第一次的收起定时器。
  const cleared = []; const timers = [];
  const s = createAutoResumeScheduler({ now: () => 0, setTimer: (fn, ms) => { const t = { fn, ms, id: timers.length }; timers.push(t); return t; },
    clearTimer: t => { if (t) cleared.push(t.id); }, run: async () => ({ ok: true }) });
  s.sync([{ key: 'k|1', sessionId: 'k', action: 'remind', autoAt: 1 }]);
  await timers[0].fn();
  const firstResult = timers.find(t => t.ms === 10_000);
  s.sync([{ key: 'k|1', sessionId: 'k', action: 'remind', autoAt: 2 }]);
  await timers[timers.length - 1].fn();
  assert.ok(cleared.includes(firstResult.id));
});

// —— 审查 r2（f4426de0）新检出 2 P1 + 2 P2 ——
test('[r2 P1-1] DSH 卡片按过一次停止后又发新消息、新一轮断网：不再永久判「用户停止」', () => {
  const now = Date.now();
  const s = svcRig({ dsh: { pty: {}, info: { nativeRuntime: { state: 'running', startedAt: now - 60_000 } }, meta: { kind: 'deepseek-acp', status: 'idle' } } });
  s.noteTurnAborted('dsh');                       // 早先按过停止
  s.noteUserInput('dsh');                         // 又在输入框发了新消息
  const e = s.sessions.get('dsh');
  e.info.nativeRuntime = { state: 'failed', startedAt: now + 1000 }; // 新一轮断网失败，startedAt 保留
  s.noteTurnFailed('dsh', { at: now + 2000, message: 'stream disconnected before completion' });
  const f = s.factsOf('dsh');
  assert.equal(f.intent, null);
  assert.equal(f.turnStartedAt, now + 1000);
  // 没再发消息、只是按停止前开过的旧回合：仍算用户停止。
  const t = svcRig({ cx: { pty: {}, info: { nativeRuntime: { state: 'interrupted', startedAt: now - 5000 } }, meta: { kind: 'codex', status: 'idle' } } });
  t.noteTurnAborted('cx');
  assert.equal(t.factsOf('cx').intent, 'stop');
});

test('[r2 P1-2] 恢复单会话自动续跑后，已有卡上的「这个会话关了」标记一并清掉（在跑一览按钮消失）', () => {
  const { r } = hubCard();
  r.svc.setSessionAuto('a', false);
  assert.equal(r.svc.list()[0].autoOffCode, 'session-off');
  r.svc.setSessionAuto('a', true);
  assert.equal(r.svc.list()[0].autoOffCode, undefined);
  const { buildRunningOverview } = require('../core/running-overview');
  const row = buildRunningOverview({ sessions: [], resume: r.svc.list() }).rows.find(x => x.group === 'resume');
  assert.equal(row.resume.autoOffCode, undefined);
});

test('[r2 P2-1] 原生会话断线（state 还停在 running）不算在干活', () => {
  const s = svcRig({ cl: { pty: {}, info: { nativeRuntime: { state: 'running', connection: 'disconnected', startedAt: Date.now() - 1000 } }, meta: { kind: 'claude', status: 'idle' } } });
  assert.equal(s.factsOf('cl').turnActive, false);
});

test('[r2 P2-2] 自动续跑发出后没收尾（界面重载等）：时间窗最多到短租约到期，之后的真实敲键照样算用户操作', () => {
  const now = Date.now();
  const s = svcRig({ pt: { pty: {}, lastInputAt: 0, info: {}, meta: { kind: 'claude', status: 'idle' } } });
  s.service.ownSends.set('pt', { from: now - 2 * 3600_000, to: 0 });
  s.sessions.get('pt').lastInputAt = now - 1000;
  assert.ok(s.factsOf('pt').userInputAt > 0);
  assert.equal(s.service.isOwnInput('pt', now - 2 * 3600_000 + 30_000), true, '租约期内的仍算自动续跑自己写的');
});

// 绿区真包 E 用例（12-13）：Hub 被杀的那一刻工具结果刚写回、模型还没接下一句，被当成「送达未开工」只提醒不续。
// 复审 b803f0e8：只认「Hub 退出时正停在这一步上」（心跳记着本轮在跑，或最后一条紧挨退出），用户停止 / 拒绝授权 / 已收尾 / 早就空着的都不续。
const toolRes = (at, content, isError) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', ...(isError ? { is_error: true } : {}), content }] } });
const toolUseAt = at => asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], at, 'tool_use');
function exitCard(entries, row = {}, hub = {}) {
  const r = rig({ sessions: [{ id: 'a', kind: 'codeagent', status: 'idle' }] });
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'codeagent', title: 'A', transcriptPath: writeTx(tmp(), 'a.jsonl', entries), ...row }], hub.writtenAt || Date.now());
  if (hub.quitStartedAt) {
    const f = path.join(r.dataDir, 'auto-resume', 'live-1111.json');
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), quitStartedAt: hub.quitStartedAt }));
  }
  r.svc.scanPreviousHubs();
  return r.svc.list()[0] || null;
}
test('[真包E] Hub 退出时正停在「工具结果刚回来」或「消息刚送达」：按 Hub 中断出倒计时', () => {
  const now = Date.now();
  const T = now - 5 * MIN;
  const a = exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, 'ok')], { turnActive: true });
  assert.equal(a.cause, 'hub-restart'); assert.ok(a.autoAt > 0, '心跳记着本轮在跑');
  const b = exitCard([user('x', now - 60_000), asst('好', now - 59_000, 'end_turn'), user('继续写下一个文件', now - 20_000)], {}, { writtenAt: now - 10_000 });
  assert.equal(b.cause, 'hub-restart'); assert.ok(b.autoAt > 0, '消息紧挨最后一次心跳');
});
test('[复审 b803f0e8] Hub 退出重开：用户停止 / 拒绝授权 / 已收尾 / 早就空着的都不自动续', () => {
  const now = Date.now();
  const T = now - 2 * 3600_000;
  const noAuto = (name, card) => assert.ok(!card || !card.autoAt, `${name} 不该自动续：${card && card.cause}`);
  // P0-1：拒绝工具授权、工具执行中按 Esc——就算心跳里记着在跑也不续。
  noAuto('拒绝授权', exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, "The user doesn't want to proceed with this tool use. The tool use was rejected", true)], { turnActive: true }));
  noAuto('Esc', exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, '[Request interrupted by user for tool use]')], { turnActive: true }));
  // P0-2：发完消息按了停止，心跳记 stopped。
  noAuto('按停止', exitCard([user('x', now - 30_000)], { stopped: true }, { writtenAt: now - 10_000 }));
  // P1-1：已收尾的 No response requested.、两小时前就空着的。
  noAuto('No response requested', exitCard([user('x', now - 30_000), asst('No response requested.', now - 29_000, 'end_turn'), { type: 'system', subtype: 'stop_hook_summary', timestamp: iso(now - 28_000) }], {}, { writtenAt: now - 10_000 }));
  noAuto('早就空着', exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, 'ok')], {}, { quitStartedAt: now - 5_000 }));
  noAuto('早就空着的消息', exitCard([user('x', T)], {}, { quitStartedAt: now - 5_000 }));
});
test('[复审 b803f0e8] 心跳记下 stopped / turnActive（Claude 家族）', () => {
  const r = rig({ sessions: [{ id: 'a', kind: 'codeagent', status: 'idle' }, { id: 'b', kind: 'claude', status: 'idle' }], facts: { a: { intent: 'stop' }, b: { turnActive: true } } });
  r.svc.writeHeartbeat();
  const rows = JSON.parse(fs.readFileSync(path.join(r.dataDir, 'auto-resume', 'live-2000.json'), 'utf8')).sessions;
  assert.equal(rows.find(x => x.id === 'a').stopped, true);
  assert.equal(rows.find(x => x.id === 'b').turnActive, true);
});
test('[复审 af00c0e4] 后台终端按停（isMeta 中断行）、serve 拒绝授权、不带 by user 的中断：Hub 退出重开都不续', () => {
  const now = Date.now();
  const T = now - 60_000;
  const noAuto = (name, card) => assert.ok(!card || !card.autoAt, `${name} 不该自动续：${card && card.cause}`);
  noAuto('isMeta 中断', exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, 'ok'),
    { type: 'user', isMeta: true, timestamp: iso(T + 3), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }], { turnActive: true }));
  noAuto('serve 拒权', exitCard([user('x', T), toolUseAt(T + 1), toolRes(T + 2, 'The user rejected permission to use this tool', true)], { turnActive: true }));
  noAuto('不带 by user', exitCard([user('x', T), toolUseAt(T + 1), user('[Request interrupted for tool use]', T + 2)], { turnActive: true }));
  assert.equal(summarize([user('x', T), toolUseAt(T + 1), user('[Request interrupted for tool use]', T + 2)]).lastKind, 'interrupted');
});

// #3216：下班前手动打断，隔天再开 Hub。跨进程交接以会话记录和磁盘里的心跳为准。
test('#3216 手动停止后，重启不把未退完的卡片或迟到的失败当成需要续跑', () => {
  const now = Date.now();
  const sessions = ['busy', 'failed', 'working'].map(id => ({ id, kind: 'codex', status: 'idle' }));
  const r = rig({ sessions, now });
  oldHub(r.dataDir, 1111, [
    { ...sessions[0], structured: true, turnActive: true, stopped: true },
    { ...sessions[1], structured: true, stopped: true, lastFailure: { at: now - MIN, message: 'stream disconnected before completion' } },
    { ...sessions[2], structured: true, turnActive: true },
  ], now - MIN);
  r.svc.scanPreviousHubs();
  assert.deepEqual(r.svc.list().map(c => c.sessionId), ['working']);
  assert.ok(r.svc.list()[0].autoAt > 0);
});

test('#3216 工具授权已明确拒绝，即使下一秒关 Hub 也不能再自动发消息', () => {
  const end = Date.now() - MIN;
  const card = exitCard([user('核对运行结果', end - 5000), toolUseAt(end - 4000),
    toolRes(end - 1000, 'The user rejected permission to use this tool', true)],
    { kind: 'claude', turnActive: true }, { quitStartedAt: end, writtenAt: end });
  assert.equal(card, null);
});

test('#3216 手动中止后、下次定时心跳前进程就结束，重开不误判成崩溃续跑', () => {
  const dir = tmp();
  let now = Date.now() - 36 * 3600_000;
  const file = writeTx(dir, 'session.jsonl', [user('核对运行结果', now - 7000), toolUseAt(now - 5000)]);
  const meta = { kind: 'claude', status: 'idle', transcriptPath: file };
  const r = svcRig({ a: { pty: {}, agentTurnActive: true, agentTurnStartedAt: now - 6500, meta } }, { now: () => now, dataDir: dir });
  r.service.writeHeartbeat();
  now += 2000;
  fs.appendFileSync(file, JSON.stringify(user('[Request interrupted by user]', now)) + '\n');
  r.noteTurnAborted('a');
  const next = rig({ dataDir: dir, pid: process.pid + 1, sessions: [{ ...meta, id: 'a' }] });
  next.svc.scanPreviousHubs();
  assert.deepEqual(next.svc.list().map(c => c.cause), []);
});

test('#3216 手动停止后终端里敲了键但没开新一轮，仍不应重启续跑', () => {
  let now = Date.now() - MIN;
  const e = { pty: {}, agentTurnStartedAt: now - 3000, meta: { kind: 'claude', status: 'idle' } };
  const r = svcRig({ a: e }, { now: () => now });
  r.noteTurnAborted('a');
  e.lastRealInputAt = ++now;
  assert.equal(r.factsOf('a').intent, 'stop');
  e.agentTurnStartedAt = ++now;
  assert.equal(r.factsOf('a').intent, null);
});

test('#3216 停止确认迟到不能盖住后来亲手发的消息或新开工的回合', () => {
  let now = Date.now() - MIN;
  const e = { pty: {}, agentTurnActive: true, agentTurnStartedAt: now - 2000, meta: { kind: 'claude', status: 'idle' } };
  const r = svcRig({ a: e }, { now: () => now });
  const at = now;
  ++now;
  r.noteUserInput('a');
  r.noteTurnAborted('a', at);
  assert.equal(r.factsOf('a').intent, null);
  const at2 = ++now;
  e.agentTurnStartedAt = ++now;
  r.noteTurnAborted('a', at2);
  assert.equal(r.factsOf('a').intent, null);
});

test('#3216 退出时已封存的心跳不受命令行收尾影响，真实中断仍可恢复', () => {
  const dir = tmp();
  let now = Date.now() - MIN;
  const file = writeTx(dir, 'active.jsonl', [user('核对运行结果', now - 7000), toolUseAt(now - 5000)]);
  const meta = { kind: 'claude', status: 'idle', transcriptPath: file };
  const r = svcRig({ a: { pty: {}, agentTurnActive: true, agentTurnStartedAt: now - 6000, meta } }, { now: () => now, dataDir: dir });
  r.beforeQuit();
  now += 1000;
  fs.appendFileSync(file, JSON.stringify(user('[Request interrupted by user]', now)) + '\n');
  r.noteTurnAborted('a');
  const next = rig({ dataDir: dir, pid: process.pid + 1, sessions: [{ ...meta, id: 'a' }] });
  next.svc.scanPreviousHubs();
  assert.equal(next.svc.list()[0]?.cause, 'hub-restart');
  assert.ok(next.svc.list()[0]?.autoAt > 0);
});

// 直接读上次实例的文件，不能用正常退出帮崩溃场景补写心跳。
test('#3216 刚停止又发新消息，不到下一次心跳就崩溃也能找回新回合', () => {
  for (const kind of ['claude', 'codex']) {
    const dir = tmp();
    let at = Date.now() - MIN;
    const file = writeTx(dir, 'turn.jsonl', [user('核对运行结果', at - 3000), toolUseAt(at - 2000)]);
    const meta = { id: 'a', kind, status: 'idle', transcriptPath: file };
    const e = { pty: {}, agentTurnActive: true, agentTurnStartedAt: at - 2900, meta };
    const prev = svcRig({ a: e }, { now: () => at, dataDir: dir });
    prev.service.writeHeartbeat();
    const beat = () => JSON.parse(fs.readFileSync(path.join(prev.service.dir, 'live-' + process.pid + '.json')));
    const stamp = beat().writtenAt;
    prev.noteTurnAborted('a', ++at);
    assert.ok(beat().sessions[0].stopped);
    at += 1200;
    e.agentTurnStartedAt = at;
    prev.noteUserInput('a');
    fs.appendFileSync(file, [user('再核对第二批结果', at), toolUseAt(at + 50)].map(v => JSON.stringify(v)).join('\n') + '\n');
    assert.equal(beat().writtenAt, stamp, '不能替其他会话续心跳');
    assert.ok(!beat().sessions[0].stopped, kind);
    assert.equal(beat().sessions[0].turnStartedAt, at);
    const next = rig({ dataDir: dir, pid: process.pid + 1, sessions: [meta] });
    next.svc.scanPreviousHubs();
    assert.deepEqual(next.svc.list().map(c => c.cause), ['hub-restart'], kind);
  }
});

test('#3216 发送失败、仍在排队、旧的开工回执都不能清掉手动停止', () => {
  let at = Date.now() - MIN;
  const e = { pty: {}, agentTurnActive: true, agentTurnStartedAt: at, meta: { kind: 'codex', status: 'idle' } };
  const r = svcRig({ a: e }, { now: () => at });
  r.service.writeHeartbeat();
  const stopped = () => JSON.parse(fs.readFileSync(path.join(r.service.dir, 'live-' + process.pid + '.json'))).sessions[0].stopped;
  const stop = ++at;
  r.noteTurnAborted('a', stop);
  ++at;
  r.noteUserInput('a', { pending: true });
  assert.equal(r.factsOf('a').intent, 'stop');
  r.noteTurnStarted('a', stop - 1);
  assert.ok(stopped());
  r.noteTurnStarted('a', ++at);
  assert.equal(r.factsOf('a').intent, null);
  assert.ok(!stopped());
});

test('#3216 拒绝授权后的首段输出仍属原消息，迟到的开工时间不能解除停止', () => {
  let t = Date.now() - MIN;
  const runtime = { connection: 'connected', state: 'waiting', submission: { submittedAt: t - 5000 }, startedAt: 0 };
  const e = { pty: {}, info: { runtimeBackend: 'claude-stream-json', nativeRuntime: runtime },
    meta: { kind: 'claude', status: 'idle' } };
  const r = svcRig({ a: e }, { now: () => t });
  r.service.writeHeartbeat();
  const denied = ++t;
  runtime.startedAt = t += 16;
  runtime.state = 'completed';
  r.noteTurnAborted('a', denied);
  assert.equal(r.factsOf('a').intent, 'stop');
  r.beforeQuit();
  const saved = JSON.parse(fs.readFileSync(path.join(r.service.dir, 'live-' + process.pid + '.json')));
  assert.equal(saved.sessions[0].stopped, true);
});

test('#3216 中文工具授权拒绝是人主动打断，工具普通报错和正文提及不算', () => {
  const at = Date.now() - MIN;
  const state = (msg, err = true) => summarize([user('核对运行结果', at - 3000), toolUseAt(at - 1000), toolRes(at, msg, err)]);
  for (const message of ['用户拒绝', 'Hub 权限：用户拒绝', '用户已停止本轮']) assert.equal(state(message).stoppedTool, true, message);
  for (const message of ['用户拒绝了连接', '示例：用户拒绝', '文件访问失败']) assert.ok(!state(message).stoppedTool, message);
  assert.ok(!state('用户拒绝', false).stoppedTool);
});

test('#3216 卡片独立目录中有同一运行号的记录，重启能认，其他会话、账号不串', () => {
  const { cardDirFor } = require('../core/codeagent-card-home');
  const dir = tmp(), codeagentConfigDir = path.join(dir, 'account'), ccSessionId = 'turn-3216-local';
  const project = path.join(cardDirFor(codeagentConfigDir, dir), 'projects', 'project');
  fs.mkdirSync(project, { recursive: true });
  const at = Date.now() - MIN;
  toolPending(project, ccSessionId + '.jsonl', at);
  const base = { kind: 'codeagent', codeagentConfigDir, ccSessionId, cwd: dir, turnActive: true };
  const sessions = [{ ...base, id: 'a' }, { ...base, id: 'b', ccSessionId: 'another-session' },
    { ...base, id: 'c', codeagentConfigDir: path.join(dir, 'other') }];
  oldHub(dir, 101, sessions, at + 50);
  const next = rig({ dataDir: dir, sessions });
  next.svc.scanPreviousHubs();
  assert.deepEqual(next.svc.list().map(c => [c.sessionId, c.cause]), [['a', 'hub-restart']]);
});

// 直接走主进程实际的事件处理器，避免只测服务而遗漏参数接线。
function shutdownRig() {
  const t = Date.now() - MIN;
  const e = { pty: {}, agentTurnActive: true, agentTurnStartedAt: t, agentTurnId: 'current',
    meta: { status: 'idle', kind: 'claude', transcriptPath: toolPending(tmp(), 'tap.jsonl', t) } };
  const r = svcRig({ a: e }, { now: () => t + 2000 });
  r.service.writeHeartbeat();
  const code = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8').replace(/\r/g, '');
  const extract = (from, to) => {
    const start = code.indexOf(from), end = code.indexOf(to, start);
    assert.ok(start > 0 && end > start);
    return code.slice(start, end);
  };
  const callbacks = {};
  const current = (_, ev) => ev.turnId === e.agentTurnId && ev.abortedAt >= e.agentTurnStartedAt;
  require('node:vm').runInNewContext(
    extract("transcriptTap.on('turn-aborted'", '// Codex writes transport failures') +
    extract('function markSystemShutdown()', "app.on('session-end'") + 'callbacks.shutdown = markSystemShutdown;', {
      callbacks, transcriptTap: { on(name, fn) { callbacks.abort = fn; } },
      sessionManager: { noteAgentTurnFinished: current, isCurrentAgentTurnEvent: current, getSession: () => e.meta },
      completionNotifier: { noteTurnAborted() {} }, sendToRenderer() {}, trayController: {}, resumeCandidates: r,
    });
  const heartbeat = () => JSON.parse(fs.readFileSync(path.join(r.service.dir, 'live-' + process.pid + '.json')));
  const abort = ev => callbacks.abort({ hubSessionId: 'a', turnId: 'current', abortedAt: t + 1900, ...ev });
  return { r, t, e, abort, shutdown: callbacks.shutdown, heartbeat };
}

test('#3216 上一轮迟到的结束事件和无正文完成不能覆盖新一轮', () => {
  const { r, t, abort, heartbeat } = shutdownRig();
  r.noteUserInput('a');
  for (const ev of [{ turnId: 'previous', abortedAt: t + 3500 }, { abortedAt: t - 1 },
    { signalSource: 'task_complete_without_answer', abortedAt: t + 3500 },
    { startedAt: t - 1500, completedAt: t + 3500, signalSource: 'claude-stream-json' }]) {
    abort(ev);
    assert.equal(r.factsOf('a').intent, null, JSON.stringify(ev));
    assert.ok(!heartbeat().sessions[0].stopped);
  }
});

test('#3216 系统注销与命令行收尾先后顺序变化，不能把自动退出记成手动停止', () => {
  for (const seal of [false, true]) {
    const { r, t, e, abort, shutdown, heartbeat } = shutdownRig();
    if (seal) {
      shutdown();
      assert.equal(heartbeat().quitStartedAt, t + 2000);
      r.sessions.clear();
    }
    fs.appendFileSync(e.meta.transcriptPath, JSON.stringify(user('[Request interrupted by user]', t + 2700)) + '\n');
    abort({ signalSource: 'claude-interrupt-marker', abortedAt: t + 2700 });
    if (seal) r.beforeQuit();
    assert.ok(!heartbeat().sessions[0].stopped);
    const next = rig({ dataDir: r.service.dataDir, pid: process.pid + 1, sessions: [{ id: 'a', ...e.meta }] });
    next.svc.scanPreviousHubs();
    assert.deepEqual(next.svc.list().map(c => c.cause), ['hub-restart']);
  }
});
