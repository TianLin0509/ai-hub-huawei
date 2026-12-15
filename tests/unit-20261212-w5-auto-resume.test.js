'use strict';
// W5 外壳或 Hub 自己断了就自动续跑（2026-12-12）：
//   原因白名单（Hub 重启或升级、网络或服务端报错、回复半截、工具没返回进程已退、后台通知没人接、压缩后没接上）→ 卡片带 60 秒倒计时；
//   用户按停止、等拍板或授权、有草稿或刚操作、登录失效、额度用完、上下文超长等 → 只提醒；
//   Codex / DSH 不读记录，凭「本轮失败」事件和「Hub 退出时本轮在跑」判；同一会话连续自动续最多 3 次；全局与单会话都能关。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { ResumeCandidates } = require('../core/resume-candidates');
const claims = require('../core/auto-resume/claims');
const decide = require('../core/auto-resume/decide');
const judge = require('../core/auto-resume/patrol-judge');
const { summarize } = require('../core/auto-resume/transcript-state');

const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w5-'));
const user = (text, at) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } });
const asst = (content, at, stop, extra = {}) => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', stop_reason: stop, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }, ...extra });
const turnEnd = at => ({ type: 'system', subtype: 'turn_duration', timestamp: iso(at) });
const writeTx = (dir, name, entries) => { const f = path.join(dir, name); fs.writeFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n'); return f; };
const toolPending = (dir, name, T) => writeTx(dir, name, [user('x', T), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], T + 1, 'tool_use')]);

function rig({ now = Date.now(), sessions = [], facts = {}, pid = 2000, enabled = true, auto = true, dataDir = tmp() } = {}) {
  const clock = { now };
  const sw = { auto };
  const svc = new ResumeCandidates({ dataDir, pid, isAlive: p => p === pid, now: () => clock.now,
    listSessions: () => sessions, factsOf: id => facts[id] || {}, enabled: () => enabled, autoEnabled: () => sw.auto, onChange: () => {} });
  return { dataDir, clock, svc, sw, sessions, facts };
}
function oldHub(dataDir, pid, sessions, writtenAt, extra = {}) {
  fs.mkdirSync(path.join(dataDir, 'auto-resume'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'auto-resume', `live-${pid}.json`), JSON.stringify({ pid, writtenAt, sessions, ...extra }));
}

test('报错归类：网络 / 服务端 5xx / 连接中途断 → transport；登录 → login；额度 / 限流 → quota；上下文超长、无模型权限、被拦 → fatal', () => {
  const c = decide.classifyFailure;
  assert.equal(c('API Error: Connection lost mid-response.'), 'transport');
  assert.equal(c('stream disconnected before completion: error sending request'), 'transport');
  assert.equal(c('API Error: 529 {"type":"overloaded_error"}'), 'transport');
  assert.equal(c('和模型服务的连接中途断了，可以直接再发一次'), 'transport', 'DSH 的人话原因');
  assert.equal(c('模型服务长时间没有回应，可以直接再发一次'), 'transport');
  assert.equal(c('x', 'err-unreachable'), 'unknown', '计数固定词（命中「网关」就归连不上）不能单独放行自动续（审查 r1 P1-1）');
  assert.equal(c('OAuth token revoked · Please run /login'), 'login');
  assert.equal(c('401 Unauthorized'), 'login');
  assert.equal(c('x', 'err-auth'), 'login');
  assert.equal(c('429 Too Many Requests'), 'quota');
  assert.equal(c('You exceeded your current quota'), 'quota');
  assert.equal(c('Prompt is too long'), 'fatal');
  assert.equal(c('context_length_exceeded'), 'fatal');
  assert.equal(c('这一轮被 DSH 的插件拦下了，没有调用模型；可以改一下再发'), 'fatal');
  assert.equal(c('x', 'err-no-model'), 'fatal');
  assert.equal(c('something odd happened'), 'unknown');
});

test('自动续决策：白名单原因才自动；语义类、登录、额度、截断 / 拒答、非网络报错、关了开关、连续 3 次后都只提醒', () => {
  const d = (v, o) => decide.autoResumeDecision({ stalled: true, action: 'remind', label: 'L', ...v }, o);
  for (const cause of ['hub-restart', 'cli-reopen', 'api-error', 'partial-reply', 'compact']) assert.equal(d({ cause, failureClass: 'transport' }).auto, true, cause);
  for (const cause of ['wait-lost', 'stage-stop', 'not-started']) assert.equal(d({ cause }).code, 'semantic', cause);
  assert.equal(decide.autoResumeDecision({ stalled: true, action: 'login', cause: 'login' }).auto, false);
  assert.equal(decide.autoResumeDecision({ stalled: true, action: 'quota', cause: 'quota' }).auto, false);
  assert.equal(d({ cause: 'partial-reply', cutOff: true }).code, 'cut-off');
  assert.equal(d({ cause: 'api-error', failureClass: 'fatal' }).code, 'fatal');
  assert.equal(d({ cause: 'api-error', failureClass: 'unknown' }).code, 'unknown-failure', '所有后端一个口径：认不出是网络问题不自动发（审查 r1 P1-1）');
  assert.equal(d({ cause: 'api-error', failureClass: 'unknown', structured: true }).code, 'unknown-failure', 'Codex / DSH 认不出是网络问题的不自动发');
  assert.equal(d({ cause: 'api-error', failureClass: 'transport', structured: true }).auto, true);
  assert.equal(d({ cause: 'hub-restart' }, { enabled: false }).code, 'global-off');
  assert.equal(d({ cause: 'hub-restart' }, { sessionOff: true }).code, 'session-off');
  assert.equal(d({ cause: 'hub-restart' }, { count: 2 }).auto, true);
  assert.equal(d({ cause: 'hub-restart' }, { count: 3 }).code, 'max');
  assert.equal(decide.MAX_AUTO_IN_A_ROW, 3);
  assert.equal(decide.AUTO_DELAY_MS, 60_000);
});

test('判停结果带上自动续要用的两样：报错类别、回复半截是否被截断', () => {
  const T = 1_800_000_000_000;
  const err = summarize([user('x', T), asst('API Error: 500 Internal Server Error', T + 1, undefined, { isApiErrorMessage: true })]);
  const v1 = judge.judgeStall(err, { now: T + 10 * MIN });
  assert.equal(v1.cause, 'api-error'); assert.equal(v1.failureClass, 'transport');
  const long = summarize([user('x', T), asst('API Error: Prompt is too long', T + 1, undefined, { isApiErrorMessage: true })]);
  assert.equal(judge.judgeStall(long, { now: T + 10 * MIN }).failureClass, 'fatal');
  const cut = summarize([user('x', T), asst('写到上限', T + 1, 'max_tokens')]);
  assert.equal(judge.judgeStall(cut, { now: T + 10 * MIN }).cutOff, true);
});

test('Codex / DSH 结构化判停：网络失败 2 分钟后判停；登录 / 额度分流；之后又开工、用户操作、草稿、等授权都不判', () => {
  const T = 1_800_000_000_000;
  const f = (message, extra = {}) => ({ lastFailure: { at: T, message }, now: T + 3 * MIN, processAlive: true, ...extra });
  const v = judge.judgeStructured(f('stream disconnected before completion'));
  assert.equal(v.stalled, true); assert.equal(v.cause, 'api-error'); assert.equal(v.structured, true); assert.equal(v.failureClass, 'transport'); assert.equal(v.since, T);
  assert.equal(judge.judgeStructured(f('stream disconnected', { now: T + 1 * MIN })).code, 'below-threshold');
  assert.equal(judge.judgeStructured(f('401 Unauthorized')).action, 'login');
  assert.equal(judge.judgeStructured(f('429 Too Many Requests')).action, 'quota');
  assert.equal(judge.judgeStructured(f('x', { turnStartedAt: T + MIN })).code, 'resolved');
  assert.equal(judge.judgeStructured(f('x', { turnCompletedAt: T + MIN })).code, 'resolved');
  assert.equal(judge.judgeStructured(f('x', { userInputAt: T + 30_000 })).code, 'user-active');
  assert.equal(judge.judgeStructured(f('x', { draftPending: true })).code, 'draft');
  assert.equal(judge.judgeStructured(f('x', { needsInput: true })).code, 'needs-input');
  assert.equal(judge.judgeStructured(f('x', { intent: 'stop' })).code, 'user-stop');
  assert.equal(judge.judgeStructured(f('x', { turnActive: true })).code, 'working');
  assert.equal(judge.judgeStructured({ now: T }).code, 'no-failure');
});

test('Hub 退出带走的 Claude / CodeAgent 会话：卡片带 60 秒倒计时；关了全局开关只提醒；在等拍板的不出卡', () => {
  const T = Date.now() - 30 * MIN;
  const tx = tmp();
  const stuck = toolPending(tx, 'a.jsonl', T);
  const ask = writeTx(tx, 'q.jsonl', [user('x', T), asst('方案一还是方案二？你选哪个？', T + 1, 'end_turn'), turnEnd(T + 2)]);
  const r = rig();
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'codeagent', title: 'A', transcriptPath: stuck }, { id: 'q', kind: 'claude', transcriptPath: ask }], Date.now());
  r.svc.scanPreviousHubs();
  const list = r.svc.list();
  assert.deepEqual(list.map(c => c.sessionId), ['a']);
  assert.equal(list[0].autoAt, r.clock.now + 60_000);
  assert.match(list[0].autoReason, /CLI|Hub/);
  const off = rig({ auto: false });
  oldHub(off.dataDir, 1111, [{ id: 'a', kind: 'claude', transcriptPath: stuck }], Date.now());
  off.svc.scanPreviousHubs();
  assert.equal(off.svc.list()[0].autoAt, undefined);
  assert.equal(off.svc.list()[0].autoOffCode, 'global-off');
});

test('Codex / DSH 随 Hub 退出：心跳记下「本轮在跑」，下一个 Hub 出自动续卡；没在跑也没失败的不进心跳；群聊成员不进', () => {
  const now = Date.now();
  const sessions = [
    { id: 'cx', kind: 'codex', title: 'Codex 活', status: 'running' },
    { id: 'dsh', kind: 'deepseek-acp', title: 'DSH 闲', status: 'idle' },
    { id: 'gm', kind: 'codex', status: 'running', meetingId: 'm1' },
  ];
  const facts = { cx: { turnActive: true, turnStartedAt: now - MIN, processAlive: true }, dsh: { processAlive: true }, gm: { turnActive: true } };
  const old = rig({ now, sessions, facts, pid: 1111 });
  old.svc.writeHeartbeat();
  const hb = JSON.parse(fs.readFileSync(path.join(old.dataDir, 'auto-resume', 'live-1111.json'), 'utf8'));
  assert.deepEqual(hb.sessions.map(s => s.id), ['cx']);
  assert.equal(hb.sessions[0].turnActive, true);
  const r = rig({ now: now + 5 * MIN, dataDir: old.dataDir });
  assert.equal(r.svc.scanPreviousHubs(), 1);
  const card = r.svc.list()[0];
  assert.equal(card.sessionId, 'cx'); assert.equal(card.cause, 'hub-restart'); assert.equal(card.structured, true);
  assert.equal(card.autoAt, now + 5 * MIN + 60_000);
});

test('Codex 活着却停在网络失败上：巡逻二次确认后出自动续卡（不读文件）；之后又开工就撤卡', () => {
  const T = Date.now() - 5 * MIN;
  const sessions = [{ id: 'cx', kind: 'codex', status: 'idle', title: 'C' }];
  const facts = { cx: { processAlive: true, lastFailure: { at: T, message: 'stream disconnected before completion', word: 'err-other' } } };
  const r = rig({ sessions, facts });
  r.svc.tick();
  assert.equal(r.svc.list().length, 0, '第一次只记下');
  r.svc.tick();
  const card = r.svc.list()[0];
  assert.equal(card.source, 'stall'); assert.equal(card.structured, true); assert.ok(card.autoAt);
  facts.cx.turnStartedAt = Date.now();
  r.svc.tick();
  assert.equal(r.svc.list().length, 0, '又跑起来了，卡撤掉');
  // 认不出是网络问题的失败：出卡但只提醒。
  const r2 = rig({ sessions, facts: { cx: { processAlive: true, lastFailure: { at: T, message: '奇怪的错误', word: 'err-other' } } } });
  r2.svc.tick(); r2.svc.tick();
  assert.equal(r2.svc.list()[0].autoAt, undefined);
  assert.equal(r2.svc.list()[0].autoOffCode, 'unknown-failure');
});

test('到点自动续：倒计时没到不发；到点发出并记次数；草稿 / 倒计时里操作过 / 会话关了 → 改回只提醒不发', () => {
  const T = Date.now() - 30 * MIN;
  const tx = tmp();
  const mk = (facts = {}) => {
    const r = rig({ sessions: [{ id: 'a', kind: 'claude', status: 'idle' }], facts });
    oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', title: 'A', transcriptPath: toolPending(tx, `a-${Math.random()}.jsonl`, T) }], Date.now());
    r.svc.scanPreviousHubs();
    return { r, key: r.svc.list()[0].key };
  };
  { const { r, key } = mk();
    assert.equal(r.svc.prepare(key, { auto: true }).code, 'early');
    r.clock.now += 60_000;
    const p = r.svc.prepare(key, { auto: true });
    assert.equal(p.ok, true);
    assert.equal(r.svc.settle(key, p.token, { ok: true, auto: true }).auto, true);
    assert.equal(r.svc.autoSettings('a').count, 1); }
  { const { r, key } = mk();
    r.clock.now += 60_000;
    const p = r.svc.prepare(key, { auto: true, draftPending: true });
    assert.equal(p.ok, false); assert.equal(p.code, 'draft');
    assert.equal(r.svc.list()[0].autoAt, undefined, '改回只提醒');
    assert.equal(r.svc.prepare(key).ok, true, '手点续跑照样能续'); }
  { const facts = { a: {} };
    const { r, key } = mk(facts);
    r.clock.now += 60_000; facts.a.userInputAt = r.clock.now - 1000;
    assert.equal(r.svc.prepare(key, { auto: true }).code, 'user-active'); }
  { const { r, key } = mk();
    r.svc.setSessionAuto('a', false);
    assert.equal(r.svc.list()[0].autoAt, undefined);
    r.clock.now += 60_000;
    assert.equal(r.svc.prepare(key, { auto: true }).ok, false); }
  { const { r, key } = mk();
    r.svc.cancelAuto(key);
    assert.equal(r.svc.list()[0].autoOffCode, 'cancelled'); }
  { const { r } = mk();
    r.sw.auto = false; r.svc.autoSwitchChanged();
    assert.equal(r.svc.list()[0].autoAt, undefined, '全局关掉，倒计时中的卡当场改回只提醒'); }
});

test('同一次中断只发一次：手动「重启 Hub」续作先认领了，自动续跑到点不再发', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig();
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', transcriptPath: toolPending(tmp(), 'a.jsonl', T) }], Date.now());
  r.svc.scanPreviousHubs();
  const key = r.svc.list()[0].key;
  assert.equal(claims.claimResume(r.dataDir, 'a', 'hub-1111', 'hub-restart').ok, true);
  r.clock.now += 60_000;
  assert.equal(r.svc.prepare(key, { auto: true }).code, 'claimed');
});

test('连续自动续 3 次还没正常答完：第 4 次只提醒；正常答完一轮后清零', () => {
  const tx = tmp();
  const now = Date.now();
  const sessions = [{ id: 'h', kind: 'claude', status: 'idle' }];
  const facts = { h: { processAlive: true } };
  const r = rig({ now, sessions, facts });
  const file = path.join(tx, 'h.jsonl');
  sessions[0].transcriptPath = file;
  let t = now - 60 * MIN;
  const round = () => {
    fs.appendFileSync(file, [user('x', t), asst('写到一半', t + 1)].map(e => JSON.stringify(e)).join('\n') + '\n');
    r.clock.now = t + 10 * MIN;
    r.svc.tick(); r.svc.tick();
    const card = r.svc.list()[0];
    t += 11 * MIN;
    return card;
  };
  for (let i = 0; i < 3; i++) {
    const card = round();
    assert.ok(card && card.autoAt, `第 ${i + 1} 次自动续`);
    r.clock.now = card.autoAt;
    const p = r.svc.prepare(card.key, { auto: true });
    assert.equal(p.ok, true);
    r.svc.settle(card.key, p.token, { ok: true, auto: true });
  }
  const fourth = round();
  assert.equal(fourth.autoAt, undefined); assert.equal(fourth.autoOffCode, 'max');
  // 正常答完一轮：计数清零。
  fs.appendFileSync(file, [asst('全部做完了', t, 'end_turn'), turnEnd(t + 1)].map(e => JSON.stringify(e)).join('\n') + '\n');
  r.clock.now = t + 10 * MIN;
  r.svc.tick();
  assert.equal(r.svc.autoSettings('h').count, 0);
});

test('上一个 Hub 留下的倒计时卡：重启后重新给满 60 秒，不一启动就发', () => {
  const T = Date.now() - 30 * MIN;
  const r = rig();
  oldHub(r.dataDir, 1111, [{ id: 'a', kind: 'claude', transcriptPath: toolPending(tmp(), 'a.jsonl', T) }], Date.now());
  r.svc.scanPreviousHubs();
  const later = rig({ now: r.clock.now + 10 * MIN, dataDir: r.dataDir, pid: 3000 });
  assert.equal(later.svc.list()[0].autoAt, later.clock.now + 60_000);
});

test('界面调度：带倒计时的卡到点替用户点一次续跑；被认领 / 不倒计时的不排；撤卡、取消、现在续', async () => {
  const { createAutoResumeScheduler, barHtml } = require('../renderer/auto-resume-countdown');
  const timers = [];
  const clock = { now: 1000 };
  const ran = [];
  const s = createAutoResumeScheduler({ now: () => clock.now, setTimer: (fn, ms) => { const t = { fn, at: clock.now + ms, cleared: false }; timers.push(t); return t; },
    clearTimer: t => { if (t) t.cleared = true; }, run: async key => { ran.push(key); return { ok: true }; } });
  const card = (key, extra = {}) => ({ key, sessionId: key.split('|')[0], title: 'T', action: 'remind', autoAt: 61_000, autoReason: 'Hub 重启', ...extra });
  s.sync([card('a|hub-1'), card('b|hub-1', { claimedBy: 'hub-restart' }), card('c|hub-1', { autoAt: undefined }), card('d|hub-1', { action: 'login' })]);
  assert.deepEqual(s.view().pending.map(p => p.key), ['a|hub-1']);
  assert.equal(s.view().pending[0].secondsLeft, 60);
  assert.match(barHtml(s.view()), /将在 <b>60<\/b> 秒后自动续跑/);
  clock.now = 61_000;
  const live = timers.filter(t => !t.cleared);
  assert.equal(live.length, 1); assert.equal(live[0].at, 61_000);
  await live[0].fn();
  assert.deepEqual(ran, ['a|hub-1']);
  assert.match(barHtml(s.view()), /已自动续跑 · 原因：Hub 重启/);
  assert.equal(s.recentlyResumed('a'), true);
  // 撤卡：清单里没了就撤定时器；取消（drop）同理；现在续立即发。
  s.sync([card('e|x')]);
  s.sync([]);
  assert.equal(s.view().pending.length, 0);
  s.sync([card('f|x')]);
  s.drop('f|x');
  assert.equal(s.isPending('f|x'), false);
  s.sync([card('g|x', { autoAt: 999_999 })]);
  assert.equal(s.runNow('g|x'), true);
  await new Promise(r => setImmediate(r));
  assert.ok(ran.includes('g|x'));
});

test('开关：自动续跑默认开（集中在一个常量）；用户关掉后记住', () => {
  const of = require('../core/optional-features');
  assert.equal(of.AUTO_RESUME_DEFAULT_ON, true);
  assert.ok(of.CATALOG.autoResume && of.CATALOG.autoResume.name);
  const dir = tmp();
  const a = of.createOptionalFeatures({ dataDir: dir });
  assert.equal(a.get('autoResume'), true);
  a.set('autoResume', false);
  assert.equal(of.createOptionalFeatures({ dataDir: dir }).get('autoResume'), false);
  assert.ok(!of.BACKGROUND_IDS.includes('autoResume'), '不是后台功能，低开销模式不动它');
});

test('自动续跑自己发的「继续」会刷新输入时刻、开出新回合：不算用户接手，连续次数照样累计；真正答完或用户亲手发才清零', () => {
  // Claude：自动发出后输入时刻 = 发出时刻（终端写入会刷新），之后又停在回复半截。
  const tx = tmp();
  const now = Date.now();
  const sessions = [{ id: 'h', kind: 'claude', status: 'idle', transcriptPath: path.join(tx, 'h.jsonl') }];
  const facts = { h: { processAlive: true } };
  const r = rig({ now, sessions, facts });
  let t = now - 60 * MIN;
  for (let i = 0; i < 3; i++) {
    fs.appendFileSync(sessions[0].transcriptPath, [user('x', t), asst('写到一半', t + 1)].map(e => JSON.stringify(e)).join('\n') + '\n');
    r.clock.now = t + 11 * MIN;
    r.svc.tick(); r.svc.tick();
    const card = r.svc.list()[0];
    assert.ok(card && card.autoAt, `第 ${i + 1} 次`);
    r.clock.now = card.autoAt;
    const p = r.svc.prepare(card.key, { auto: true });
    r.svc.settle(card.key, p.token, { ok: true, auto: true });
    facts.h.userInputAt = r.clock.now;            // 自动发出的「继续」写进终端
    r.svc.tick();                                  // 期间巡逻：判「用户最近操作过」，但不能因此清零
    assert.equal(r.svc.autoSettings('h').count, i + 1);
    t = r.clock.now + 1000;
  }
  // 用户亲手发了一句：清零。
  facts.h.userInputAt = r.clock.now + 60_000; r.clock.now += 61_000;
  r.svc.tick();
  assert.equal(r.svc.autoSettings('h').count, 0);

  // Codex：自动发出后开了新回合（turnStartedAt 更新）又失败，计数不清零；收到回合完成事件才清零。
  const T = Date.now() - 10 * MIN;
  const cx = { processAlive: true, lastFailure: { at: T, message: 'stream disconnected', word: 'err-other' } };
  const r2 = rig({ sessions: [{ id: 'cx', kind: 'codex', status: 'idle' }], facts: { cx } });
  r2.svc.tick(); r2.svc.tick();
  const c1 = r2.svc.list()[0];
  r2.clock.now = c1.autoAt;
  const p1 = r2.svc.prepare(c1.key, { auto: true });
  r2.svc.settle(c1.key, p1.token, { ok: true, auto: true });
  cx.turnStartedAt = r2.clock.now + 1000; cx.userInputAt = r2.clock.now + 500;
  r2.svc.tick();
  assert.equal(r2.svc.autoSettings('cx').count, 1, '新回合开工不算答完');
  cx.turnCompletedAt = r2.clock.now + 5 * MIN; r2.clock.now += 6 * MIN;
  r2.svc.tick();
  assert.equal(r2.svc.autoSettings('cx').count, 0, '答完一轮清零');
});
