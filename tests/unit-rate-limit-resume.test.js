'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyFailure, autoResumeDecision } = require('../core/auto-resume/decide');
const { judgeStructured, judgeStall } = require('../core/auto-resume/patrol-judge');
const { summarize } = require('../core/auto-resume/transcript-state');
const MIN = 60000;
const at = Date.parse('2026-12-22T11:00:00Z');
const rate = 'HTTP 429 Too Many Requests, Retry-After: 60';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ResumeCandidates } = require('../core/resume-candidates');
const { createAutoResumeScheduler, barHtml } = require('../renderer/auto-resume-countdown');
const { EventEmitter } = require('node:events');
const { createResumeCandidatesService } = require('../main/resume-candidates-service');

test('常驻卡片与终端失败详情：重试中不抢发、最终错误识别、用户发新消息撤销', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const info = { id: 'a', kind: 'codeagent', status: 'idle' };
  const entry = { info, pty: { turnInFlight: () => info.nativeRuntime?.state === 'running' } };
  const manager = Object.assign(new EventEmitter(), { sessions: new Map([['a', entry]]),
    getAllSessions: () => [info], isHostShellActive: () => false });
  let time = at;
  const bridge = createResumeCandidatesService({ dataDir: dir, sessionManager: manager,
    ipcMain: { handle() {} }, autoEnabled: () => true, now: () => time });
  const publish = runtime => {
    info.nativeRuntime = runtime;
    manager.emit('codex-session-updated', info);
  };
  const err = { state: 'failed', error: { message: rate }, completedAt: time };
  for (const pending of [{ state: 'running', apiRetry: { status: 429 } }, { state: 'waiting' },
    { submission: { status: 'unknown' } }, { submission: { status: 'submitting' } }, { connection: 'disconnected' }]) {
    publish({ ...err, ...pending });
    assert.equal(bridge.service.list().length, 0);
  }
  publish(err);
  assert.equal(bridge.service.list()[0].cause, 'rate');
  time += 5;
  bridge.noteUserInput('a');
  assert.equal(bridge.service.list().some(c => c.autoAt), false);
  bridge.service.tick();
  assert.deepEqual(bridge.service.list(), []);
  publish(err);
  assert.deepEqual(bridge.service.list(), []);
});

test('CodeAgent 终端只留最终限流记录时，巡检直接建计划，CLI 没停时不建', t => {
  const h = rig(t);
  const transcriptPath = path.join(h.s.dataDir, 'turn.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(),
    message: { content: 'API Error: 429 Too Many Requests' }, isApiErrorMessage: true }) + '\n');
  h.sessions.set('term', { id: 'term', kind: 'codeagent', status: 'idle', transcriptPath });
  h.facts.term = { processAlive: true, turnActive: true };
  h.s.tick();
  assert.equal(h.card('term'), undefined);
  h.facts.term.turnActive = false;
  h.s.tick();
  assert.equal(h.card('term').autoAt, at + MIN);
});

test('错误正文不算模型恢复，解释限流的正常回答仍算成功', () => {
  const { terminalErrorReply } = require('../main/resume-candidates-service');
  assert.equal(terminalErrorReply({ text: 'API Error: 429 Too Many Requests' }), true);
  assert.equal(terminalErrorReply({ text: 'HTTP 429 的含义是限流。' }), false);
  assert.equal(terminalErrorReply({ text: 'API Error: 429', toolCount: 1 }), false);
});

test('StopFailure 详情、原文和结构化重试时间不被泛化错误覆盖，常驻会话等收尾后排期', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-error-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let active = true;
  const sessions = new Map(['mixed', 'retry', 'gateway', 'dsh'].map(id => [id, { info: { id, kind: id === 'dsh' ? 'deepseek-acp' : 'codeagent', status: 'idle' },
    pty: { turnInFlight: () => active } }]));
  const bridge = createResumeCandidatesService({ dataDir: dir, ipcMain: { handle() {} },
    sessionManager: { sessions, getAllSessions: () => [...sessions.values()].map(x => x.info) },
    autoEnabled: () => true, now: () => at });
  bridge.noteTurnFailed('mixed', { at, message: '429', errorInfo: 'Too Many Requests',
    lastAssistantMessage: 'API Error token消耗过快，当日额度已用完' });
  bridge.noteTurnFailed('retry', { at, message: 'Claude StopFailure', errorInfo: { message: '429', retryAfter: 175 } });
  bridge.noteTurnFailed('gateway', { at, message: '网关限流了：请求太密，请稍等半分钟再发。' });
  bridge.noteTurnFailed('dsh', { at, message: '本轮执行失败', rawReason: '429 Retry-After: 77' });
  assert.equal(bridge.service.list().length, 0);
  active = false;
  await Promise.resolve();
  assert.equal(bridge.service.isRatePending('mixed'), false);
  assert.equal(bridge.factsOf('mixed').lastFailure.word, 'err-quota');
  for (const [id, seconds] of [['retry', 175], ['gateway', 30], ['dsh', 77]]) {
    const due = bridge.service.list().find(c => c.sessionId === id).autoAt;
    assert.ok(due >= at + seconds * 1000 && due < at + seconds * 1000 + 5000);
  }
});

test('CodeAgent 常驻服务 HTTP 429 的 Retry-After 响应头透传至续跑计划', async t => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const server = require('node:http').createServer((req, res) => {
    req.resume();
    res.writeHead(429, { 'Retry-After': '143' });
    res.end('Too Many Requests');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = Object.assign(new EventEmitter(), { port: server.address().port, token: 'fixture' });
  const client = new CodeAgentServeClient({ host, cwd: __dirname });
  await assert.rejects(client._subscribe(client.round), /HTTP 429\nRetry-After: 143/);
  client._subscribe = async () => {}; // 单测只替代事件流，实际提交走 HTTP
  const h = rig(t);
  await assert.rejects(client.request('session/prompt', { sessionId: 'sample', prompt: [{ type: 'text', text: '继续' }] }),
    err => {
      assert.match(err.message, /拒绝了这条消息：429/);
      assert.match(err.message, /Retry-After: 143/);
      assert.equal(h.fail('a', err.message).autoAt, at + 143000);
      return true;
    });
});

test('彻底停住之前收到的限流事件不能打断原生重试，成功后不补发', t => {
  const h = rig(t);
  const s = { id: 'a', kind: 'codex', status: 'running' };
  h.sessions.set('a', s);
  h.facts.a = { turnActive: true, processAlive: true, lastFailure: { at, message: rate } };
  h.s.noteRateFailure(s);
  h.time += 3 * MIN;
  h.s.tick();
  assert.equal(h.card('a'), undefined);
  Object.assign(h.facts.a, { turnActive: false, turnCompletedAt: h.time });
  h.s.tick();
  assert.equal(h.card('a'), undefined);
});

for (const again of [false, true]) test('群聊试探' + (again?'再限流':'成功') + '后单会话新时刻落盘、推送并能到点续跑', t => {
  const h = rig(t);
  const card = h.fail('a');
  const notified = [];
  h.s.onChange = list => notified.push(list.find(c => c.sessionId === 'a')?.autoAt);
  const room = h.s.rate.fork(new Map());
  const probe = {sessionId:'room',since:h.time,cause:'rate'};
  room.schedule(probe,h.sessions.get('a'));
  h.time = card.autoAt;
  room.begin(probe,'probe');
  if (again) {
    probe.since=h.time;
    room.schedule(probe,h.sessions.get('a'));
  } else room.complete('room',h.time);
  const next=h.time+(again?125000:5000);
  assert.equal(h.card('a').autoAt,next);
  assert.deepEqual(notified,[next]);
  assert.equal(JSON.parse(fs.readFileSync(h.s.interruptedFile,'utf8')).cards[0].autoAt,next);
  assert.equal(h.fire('a').code,'early');
  h.time=next;
  assert.equal(h.fire('a').ok,true);
});

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = { time: at, stops: [], sessions: new Map(), facts: {}, draft: '', enabled: true };
  h.open = (pid = 101) => {
    h.s = new ResumeCandidates({ dataDir: dir, listSessions: () => [...h.sessions.values()],
      pid, isAlive: () => false, factsOf: id => h.facts[id], draftOf: () => h.draft, autoEnabled: () => h.enabled, random: () => 0,
      now: () => h.time, onRateStop: id => h.stops.push(id) });
  };
  h.open();
  h.card = id => h.s.list().find(c => c.sessionId === id);
  h.fail = (id, message = '429', kind = 'codeagent') => {
    const session = { id, kind, status: 'idle' };
    h.sessions.set(id, session);
    h.facts[id] = { processAlive: true, lastFailure: { at: h.time, message } };
    h.s.noteRateFailure(session);
    return h.card(id);
  };
  h.fire = (id, opts) => {
    const card = h.card(id);
    const p = h.s.prepare(card.key, { auto: true, ...opts });
    if (p.ok) h.s.settle(card.key, p.token, { auto: true, ok: true });
    return p;
  };
  return h;
}

test('token 消耗过快从五分钟起，号池避让不改变当前账号，明确耗尽与欠费优先', t => {
  const h = rig(t);
  const quota = require('../core/codeagent-quota');
  const msg = 'API Error token消耗过快， 已达到4亿上限';
  const rules = quota.loadRules(h.s.dataDir);
  const hit = quota.matchText(msg, rules.rules || rules, 'transcript', at);
  assert.equal(hit.rule.kind, 'quota');
  quota.markAvoid(h.s.dataDir, 'sample', { kind: hit.rule.kind }, at);
  const session = { id: 'a', kind: 'codeagent', codeagentPoolAccount: 'sample', status: 'idle' };
  h.sessions.set('a', session);
  for (const delay of [5, 10, 15, 15]) {
    h.facts.a = { lastFailure: { at: h.time, message: msg, word: 'err-quota' } };
    h.s.noteRateFailure(session);
    const card = h.card('a');
    assert.equal(card.autoAt, h.time + delay * MIN);
    h.time = card.autoAt;
    assert.ok(quota.activeAvoid(h.s.dataDir, h.time).sample);
    assert.equal(h.fire('a').sessionId, 'a');
    assert.equal(session.codeagentPoolAccount, 'sample');
    h.time += 1000;
  }
  h.time = at + 119 * MIN;
  h.facts.a = { lastFailure: { at: h.time, message: 'token 消耗过快' } };
  h.s.noteRateFailure(session);
  h.time += MIN;
  h.s.tick();
  assert.match(h.card('a').reason, /可能是当日额度已用完/);
  for (const tail of ['当日 token 消耗空', '今日已用尽', '每日用完', '本周已用光', '本月已达到上限', '额度已用尽', '余额不足', '欠费']) {
    assert.equal(classifyFailure(msg + '，' + tail, 'err-rate'), 'quota', tail);
  }
  assert.equal(classifyFailure('HTTP 504 Gateway Timeout 网关排队超时'), 'transport');
  const gateway = judgeStructured({ now: at + 5 * MIN, lastFailure: { at, message: 'HTTP 504 Gateway Timeout 网关排队超时' } });
  assert.equal(autoResumeDecision(gateway).auto, true);
  assert.equal(autoResumeDecision(gateway, { count: 3 }).auto, false);
});

test('StopFailure 通过真实转发层保留详情、末条错误和较长报错里的重试时间', t => {
  const h = rig(t);
  const tap = new (require('../core/transcript-tap').TranscriptTap)();
  const sessions = new Map(['quota', 'slow', 'bare', 'retry'].map(id => [id, { info: { id, kind: 'claude' }, pty: {} }]));
  const b = createResumeCandidatesService({ ipcMain: { handle() {} }, dataDir: h.s.dataDir,
    sessionManager: { sessions, getAllSessions: () => [...sessions.values()].map(v => v.info) }, autoEnabled: () => true, now: () => at });
  tap.on('turn-error', ev => b.noteTurnFailed(ev.hubSessionId, { ...ev, at: ev.completedAt }));
  for (const [id, fields] of Object.entries({ quota: { errorDetails: '当日额度已用完' }, bare: {},
    slow: { lastAssistantMessage: 'API Error token消耗过快，已达到4亿上限' },
    retry: { errorDetails: '429 ' + 'x'.repeat(400) + ' Retry-After: 177' } })) {
    tap.notifyClaudeError(id, { message: 'rate_limit', completedAt: at, ...fields });
  }
  assert.equal(b.service.isRatePending('quota'), false);
  assert.equal(b.service.isRatePending('bare'), false);
  for (const [id, delay] of [['slow', 300], ['retry', 177]]) {
    const due = b.service.list().find(c => c.sessionId === id).autoAt;
    assert.ok(due >= at + delay * 1000 && due < at + delay * 1000 + 5000);
  }
});

test('重启时区分探测已开工、送达不明和未发出过期三种情况', t => {
  const h = rig(t);
  h.fail('started', '429', 'codex');
  h.fail('unknown', '429', 'deepseek');
  h.fail('late', '429', 'claude');
  h.time += MIN;
  assert.ok(h.fire('started').ok && h.fire('unknown').ok);
  h.time += 100;
  h.facts.started = { turnActive: true, turnStartedAt: h.time };
  h.s.writeHeartbeat();
  h.time += MIN;
  h.facts = {};
  h.open(102);
  h.s.scanPreviousHubs();
  assert.equal(h.card('late').autoAt, h.time + MIN);
  assert.equal(h.card('started').cause, 'hub-restart');
  assert.equal(h.card('unknown').cause, 'delivery-unknown');
  assert.equal(h.card('unknown').autoAt, undefined);
  assert.equal(h.s.rate.sent.size, 0);
});

test('一个会话没有结果时换下一个试，后续取消和关闭也释放同组，不能重发原试探', t => {
  const h = rig(t);
  for (const id of ['a', 'b', 'c', 'd']) h.fail(id);
  h.time += MIN;
  const key = h.card('a').key;
  const first = h.fire('a');
  assert.equal(first.text, require('../core/auto-resume/decide').patrolResumeText('限流'));
  h.facts.a = { turnActive: true, turnStartedAt: h.time };
  h.time += MIN;
  assert.equal(h.fire('b').code, 'early');
  h.time += 2 * MIN;
  assert.equal(h.fire('b').ok, true);
  assert.equal(h.fire('c').code, 'early');
  assert.equal(h.s.prepare(key, { auto: true }).ok, false);
  h.s.cancelSessionAuto('b', 'user-stop', '停止');
  h.time += 15000;
  assert.equal(h.fire('c').ok, true);
  h.s.forgetSession('c');
  assert.equal(h.fire('d').ok, true);
});

test('试探时明确当日用尽立即停止，重复事件与重启不二次提醒', t => {
  const h = rig(t);
  h.fail('a');
  h.time += MIN;
  assert.ok(h.fire('a').ok);
  h.time += 1234;
  h.facts.a = { lastFailure: { at: h.time, message: '当日额度已用完' } };
  for (let i = 0; i < 2; i++) h.s.noteOtherFailure('a', h.time, 'quota', '当日额度已用完');
  assert.deepEqual(h.stops, ['a']);
  assert.equal(h.s.isRatePending('a'), false);
  assert.match(h.card('a').reason, /额度.*停止限流重试/);
  h.open();
  h.s.tick();
  assert.equal(h.card('a').action, 'quota');
  assert.equal(h.card('a').autoAt, undefined);
  assert.equal(h.fire('a').ok, false);
  assert.deepEqual(h.stops, ['a']);
});

// 走实际换号判断与续跑发送入口。所有外部账号操作留在内存，不读用户目录。
function switchFixture(kind, enabled) {
  const vm = require('node:vm');
  const session = { id: 'a', kind, agentRuntime: 'pty', ccSessionId: 'n', claudeRuntimeHome: 'unused',
    codexAccountProcessOwned: true, [kind + 'Profile']: 'old', [kind + 'AutoSwitch']: enabled };
  const sent = [], installed = [], checks = [];
  const usage = ({ id }) => {
    checks.push(id);
    const pct = id === 'old' ? 100 : 10;
    return { id, ready: true, observedAt: at, usage5h: { pct }, usage: {
      five_hour: { utilization: pct }, seven_day: { utilization: 10 } } };
  };
  const dependencies = {
    now: () => at, profiles: () => [{ id: 'old' }, { id: 'new' }],
    sessionManager: { getSession: () => session, updateSessionMeta: (_, patch) => Object.assign(session, patch) },
    broker: { usage, getCredentials: () => null }, readUsage: usage, scopeFor: () => '', saveSession() {},
    switchAccount: (_, p) => { installed.push(p.id); return { ok: true }; },
    sendToPty(_, text, _kind, options) {
      if (!options.shouldSubmit()) return { ok: false };
      sent.push(text);
      return { ok: true };
    },
  };
  let record;
  const modules = {
    'node:path': path,
    '../core/claude-account-credentials': { readJson: () => record, atomicJson: (_, value) => { record = value; } },
    '../core/claude-account-runtime': { installAccount({ profile }) { installed.push(profile.id); return { generation: 1 }; } },
    '../core/claude-account-network': { sameRoute: () => true },
    '../core/claude-quota-switch-policy': require('../core/claude-quota-switch-policy'),
  };
  const mod = {};
  const source = fs.readFileSync(path.join(__dirname, '..', 'main', kind + '-account-switch.js'), 'utf8');
  vm.runInNewContext(source, { module: mod, require: name => modules[name] });
  const sw = (mod.exports.createClaudeAccountSwitch || mod.exports.createCodexAccountSwitch)(dependencies);
  return { sw, sent, installed, checks };
}

for (const kind of ['claude', 'codex']) {
  test(kind + ' 限流回合总会结束，确认额度耗尽后仅由已开启的换号功能续一次', async t => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const offset = main.indexOf(kind + 'AccountSwitch.onFailure(');
    assert.ok(offset > 0);
    const call = main.slice(main.lastIndexOf('\n', offset), main.indexOf('.catch(', offset));
    for (const [enabled, quota, manual] of [[true, true], [false, true], [true, false], [true, false, true]]) {
      const h = rig(t);
      h.fail('a', '429', kind);
      h.time += MIN;
      assert.equal(h.fire('a').ok, true);
      h.time += 100;
      const f = switchFixture(kind, enabled);
      const parsed = { sessionId: 'a', nativeSessionId: 'n', turnId: 't', at,
        error: quota ? '当日额度已用完' : 'rate limit' };
      f.sw.onPrompt(parsed);
      if (manual) assert.equal((await f.sw.requestAccount('a', 'new')).status, 'queued');
      if (quota) h.s.noteOtherFailure('a', h.time, 'quota', parsed.error);
      else h.fail('a', parsed.error, kind);
      assert.equal(h.s.isRatePending('a'), !quota);
      let done;
      require('node:vm').runInNewContext(call, {
        rateProbe: true, rateWaiting: h.s.isRatePending('a'), ev: parsed, parsed, incomingClaudeSessionId: 'n',
        eventAt: at, codexAccountTurnEvent: event => event, resumeCandidates: { service: h.s },
        [kind + 'AccountSwitch']: { onFailure: (...args) => (done = f.sw.onFailure(...args)) },
      });
      await done;
      if (manual) {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(f.installed, ['new'], '回合结束应执行排队的手动换号');
        assert.equal(f.sent.length, 0);
        continue;
      }
      assert.deepEqual(f.installed, enabled && quota ? ['new'] : []);
      assert.equal(f.sent.length, enabled && quota ? 1 : 0);
      if (!quota || !enabled) {
        assert.deepEqual(f.checks, []);
        assert.equal((await f.sw.requestAccount('a', 'new')).status, 'switched', '本轮应已结束，无须排队');
      } else {
        assert.match(f.sent[0], /继续刚才中断的任务/);
      }
      if (quota) assert.equal(h.card('a').autoAt, undefined);
    }
  });
}

test('识别不到的频率报错只记固定特征；原文、路径和会话编号不进日志', t => {
  const h = rig(t);
  const info = { id: 'secret-session', kind: 'deepseek-acp' };
  const events = [];
  const b = createResumeCandidatesService({ ipcMain: { handle() {} }, autoEnabled: () => true,
    logger: { info: line => events.push(line) }, dataDir: h.s.dataDir, now: () => h.time,
    sessionManager: { sessions: new Map([[info.id, { info, pty: {} }]]), getAllSessions: () => [info] } });
  for (let i = 0; i < 2; i++) b.noteTurnFailed(info.id, { message: '频率异常 /secret/foo Private-123' });
  assert.equal(events.length, 1);
  assert.match(events[0], /特征=频率/);
  assert.doesNotMatch(events[0], /secret|Private|异常/);
  assert.equal(b.service.isRatePending(info.id), false);
  assert.equal(classifyFailure('请求太快，请稍后再试', 'err-rate'), 'quota');
  assert.equal(classifyFailure('请求过密'), 'rate');
  assert.equal(classifyFailure('you reached your rate limit'), 'rate');
});

test('原生队列或终端有已送达的相同续跑语，不提交两份', t => {
  for (const terminal of [false, true]) {
    const h = rig(t);
    const info = { id: 'a', kind: 'codeagent' };
    const text = require('../core/auto-resume/decide').patrolResumeText('限流');
    const pty = { promptQueue: { records: terminal ? [] : [{ text, status: 'queued' }] } };
    const b = createResumeCandidatesService({ ipcMain: { handle() {} }, dataDir: h.s.dataDir, now: () => h.time,
      sessionManager: { sessions: new Map([['a', { info, pty }]]), getAllSessions: () => [info] }, autoEnabled: () => true,
      hasQueuedPrompt: (id, body) => terminal && id === 'a' && body === text });
    b.noteTurnFailed('a', { message: '429' });
    const [card] = b.service.list();
    assert.equal(b.service.prepare(card.key, { auto: true, immediate: true }).code, 'queued');
    assert.equal(b.service.prepare(card.key).code, 'queued');
  }
});

test('读屏限流也让界面结束本轮，倒计时不弹桌面失败，取消后不是运行中', async t => {
  const h = rig(t);
  const info = { id: 'a', kind: 'codeagent', status: 'idle', agentRuntime: 'pty' };
  const entry = { info, pty: {}, agentTurnActive: false, lastOutputAt: 1 };
  const sessionManager = { sessions: new Map([['a', entry]]), getAllSessions: () => [info], getSession: () => info,
    noteAgentTurnFinished: () => { entry.agentTurnActive = false; return true; } };
  const resumeCandidates = createResumeCandidatesService({ ipcMain: { handle() {} }, dataDir: h.s.dataDir,
    autoEnabled: () => true, sessionManager, now: () => h.time });
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('onError: ({ sessionId, failedAt, kind, message, modelRevoked, trustedRepoRequired })');
  const body = source.slice(start, source.indexOf('}).start();', start));
  const events = [], alerts = [];
  const { onError } = require('node:vm').runInNewContext('({' + body + '})', {
    sessionManager, resumeCandidates, codeagentScreenErrors: new Map(), require: require('node:module').createRequire(require.resolve('../main.js')),
    sendToRenderer: (name, data) => events.push([name, data]), petTurnFailed: () => alerts.push(1), turnOutcome: () => ({ error() {} }),
  });
  const watch = require('../core/codeagent-screen-error').createScreenErrorWatch({ manager: sessionManager,
    readScreen: () => ({ text: entry.agentTurnActive ? 'SessionRequestError' : 'ok' }),
    renderRows: async () => entry.agentTurnActive ? ['✗ SessionRequestError', 'HTTP 429 Too Many Requests', ''] : ['ok'],
    now: () => h.time, onError });
  await watch.tick();
  entry.agentTurnActive = true; entry.lastOutputAt++;
  await watch.tick();
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'turn-failed-event');
  assert.equal(events[0][1].signalSource, 'codeagent-screen-error');
  assert.deepEqual(alerts, []);
  const [card] = resumeCandidates.service.list();
  assert.ok(card.autoAt);
  resumeCandidates.service.cancelAuto(card.key);
  assert.equal(entry.agentTurnActive, false);
  assert.equal(resumeCandidates.service.isRatePending('a'), false);
});

test('长任务有模型输出后即可错开其余会话，光开工不算', t => {
  const h = rig(t);
  h.fail('a'); h.fail('b');
  h.time += MIN;
  assert.ok(h.fire('a').ok);
  h.facts.a = { turnActive: true, turnStartedAt: h.time };
  h.s.tick();
  assert.equal(h.fire('b').code, 'early');
  h.facts.a.modelProgress = true;
  h.s.tick();
  h.time = h.card('b').autoAt;
  assert.ok(h.fire('b').ok);
});

test('低开销模式下，用户重发又限流时换成新的倒计时', t => {
  const h = rig(t);
  h.s.enabled = () => false;
  const prev = h.fail('a');
  h.s.cancelSessionAuto('a');
  h.time += 5000;
  h.facts.a = { userInputAt: h.time - 1000, lastFailure: { at: h.time, message: '429' } };
  h.s.noteRateFailure(h.sessions.get('a'));
  assert.notEqual(h.card('a').key, prev.key);
  assert.equal(h.card('a').autoAt, h.time + MIN);
});

test('关闭探测会话的续跑不挡住同组，超出两小时的等待不提前一秒误发', t => {
  const h = rig(t);
  h.fail('a'); h.fail('b');
  h.time += MIN;
  assert.ok(h.fire('a').ok);
  h.s.setSessionAuto('a', false);
  h.time += 100;
  assert.equal(h.fail('a').autoAt, undefined);
  assert.equal(h.fire('b').ok, true);
  const late = h.fail('late', '429 Retry-After: 9000', 'codex');
  h.time = late.autoAt - 500;
  assert.equal(h.fire('late').code, 'early');
  h.time = late.autoAt;
  assert.equal(h.fire('late').ok, false);
  assert.equal(h.card('late').autoOffCode, 'rate-timeout');
});

test('连续限流从失败时刻退避，超过三次仍可续，达到两小时停止且仅通知一次', t => {
  const h = rig(t);
  for (const delay of [1, 2, 4, 8, 15, 15]) {
    const c = h.fail('a');
    assert.equal(c.autoAt, h.time + delay * MIN);
    assert.equal(h.fire('a').code, 'early');
    h.time = c.autoAt;
    assert.ok(h.fire('a').ok);
    h.time += 30000;
    h.open();
  }
  assert.equal(h.s.autoSettings('a').count, 0);
  h.time = at + 119 * MIN;
  const last = h.fail('a');
  assert.equal(last.autoAt, at + 120 * MIN);
  h.time = last.autoAt;
  h.s.tick(); h.open(); h.s.tick();
  assert.equal(h.card('a').autoOffCode, 'rate-timeout');
  assert.deepEqual(h.stops, ['a']);
  assert.equal(h.fire('a').ok, false);
  assert.equal(h.s.prepare(last.key).ok, true);
});

test('并发限流先试一个，送达后仍等真正完成，再错开同组；其他后端不受影响', t => {
  const h = rig(t);
  for (const id of ['a', 'b', 'c']) h.fail(id);
  h.fail('d', rate, 'codex');
  h.time += MIN;
  assert.ok(h.fire('a').ok);
  assert.ok(h.fire('d').ok);
  h.open();
  assert.equal(h.fire('b').code, 'early');
  assert.equal(h.fire('c').code, 'early');
  h.time += 2000;
  h.fail('a');
  h.time += 120000;
  assert.ok(h.fire('a').ok);
  h.time += 5000;
  assert.equal(h.fire('b').code, 'early');
  h.s.completeRate('a', h.time);
  const times = ['b', 'c'].map(id => h.card(id).autoAt).sort();
  assert.ok(times[0] > h.time && times[1] - times[0] >= 5000);
  h.time = times[1];
  assert.ok(h.fire('b').ok);
  assert.ok(h.fire('c').ok);
});

test('等待期间重启保留原到期点、取消和认领；不把旧心跳当成新的中断重发', t => {
  const h = rig(t);
  const c = h.fail('a', 'HTTP 429 Retry-After: 180', 'codex');
  h.fail('b', rate, 'claude');
  h.s.cancelAuto(h.card('b').key);
  h.time += 150000;
  h.open(); h.s.tick();
  assert.equal(h.card('b').autoAt, undefined);
  assert.equal(h.card('a').autoAt, at + 180000);
  h.time += 30000;
  assert.equal(h.s.prepare(c.key, { auto: true }).ok, true);
  h.open(); h.s.tick();
  assert.equal(h.s.prepare(c.key, { auto: true }).ok, false);
  assert.equal(h.card('b').autoAt, undefined);
});

test('限流不抢活、停止、草稿、授权、用户输入、会话开关和全局开关均拦截', t => {
  const h = rig(t);
  for (const [id, f] of Object.entries({ busy: { turnActive: true }, stop: { intent: 'stop' },
    ask: { needsInput: true }, typed: { userInputAt: at + 1 }, closed: { closed: true } })) {
    h.fail(id);
    Object.assign(h.facts[id], f);
    assert.equal(h.fire(id, { immediate: true }).ok, false, id);
  }
  h.fail('draft'); h.draft = '半句';
  assert.equal(h.fire('draft', { immediate: true }).code, 'draft');
  h.draft = '';
  h.fail('off'); h.s.setSessionAuto('off', false);
  assert.equal(h.fire('off', { immediate: true }).ok, false);
  h.enabled = false;
  assert.equal(h.fail('disabled').autoAt, undefined);
});

test('反复限流一直只有一张计划卡，下一次时间更新，未弹逐次结果', async t => {
  const h = rig(t);
  const scheduler = createAutoResumeScheduler({ now: () => h.time, setTimer: () => ({}), clearTimer() {},
    run: () => h.fire('a', { immediate: true }) });
  for (const n of [1, 2, 3]) {
    const c = h.fail('a');
    scheduler.sync(h.s.list());
    assert.equal(scheduler.view().pending.length, 1);
    const [row] = scheduler.view().pending;
    assert.equal(row.rateAttempt, n);
    assert.equal(row.autoAt, c.autoAt);
    assert.match(barHtml(scheduler.view(), true), /第 \d 次，\d\d:\d\d:\d\d/);
    assert.ok(scheduler.runNow(c.key));
    await Promise.resolve();
    assert.equal(scheduler.view().done.length, 0);
    h.time += 5000;
  }
});

test('限流默认收起，到点仍只续一次；手动发消息撤掉另一条，普通倒计时照旧', async () => {
  let now = at;
  const callbacks = [], sent = [];
  const scheduler = createAutoResumeScheduler({
    now: () => now, setTimer: fn => { callbacks.push(fn); return fn; }, clearTimer() {},
    run: async key => { sent.push(key); return { ok: true }; },
  });
  const card = { key: 'a1', sessionId: 'a', title: '核对<日志>', cause: 'rate', rateAttempt: 1, action: 'remind', autoAt: at + 5 * MIN };
  const other = { ...card, key: 'b1', sessionId: 'b', autoAt: at + 9 * MIN };
  scheduler.sync([card]);
  const single = barHtml(scheduler.view());
  assert.match(single, /核对&lt;日志&gt;.*限流，约 5 分钟后自动继续.*取消/);
  assert.doesNotMatch(single, /立即继续/);
  scheduler.sync([card, other, { key: 'normal', sessionId: 'c', action: 'remind', autoAt: at + MIN }]);
  const compact = barHtml(scheduler.view());
  assert.match(compact, /2 个会话在等限流，最近一个约 5 分钟后自动继续/);
  assert.match(compact, /将在 <b>60<\/b> 秒后自动续跑/);
  assert.match(compact, /现在续/);
  assert.equal((barHtml(scheduler.view(), true).match(/立即继续/g) || []).length, 2);
  scheduler.dropSession('b');
  now += 5 * MIN;
  callbacks[0]();
  await Promise.resolve();
  scheduler.sync([card]);
  callbacks[0]();
  callbacks[1]();
  assert.deepEqual(sent, ['a1']);
});

test('同组推迟时先收到主进程的新倒计时也不能漏排，等待显示次数并保留立即继续', async () => {
  let scheduler;
  const c = { key: 'k', sessionId: 'a', cause: 'rate', rateAttempt: 3, action: 'remind', autoAt: at + 65000 };
  scheduler = createAutoResumeScheduler({ now: () => at, setTimer: () => ({}), clearTimer() {},
    run: async () => { scheduler.sync([{ ...c, autoAt: at + 80000 }]); return { ok: false }; } });
  scheduler.sync([c]);
  assert.match(barHtml(scheduler.view(), true), /限流.*1 分 5 秒.*第 3 次.*\n.*立即继续/);
  assert.match(barHtml(scheduler.view(), true), /第 3 次，\d\d:\d\d:\d\d/);
  scheduler.runNow('k');
  await Promise.resolve();
  assert.equal(scheduler.view().pending[0]?.secondsLeft, 80);
});

test('等待限流时侧栏为等待，超出旧的 15 分钟暂时故障窗口也不翻红', () => {
  const { sidebarItemClassification, sidebarItemHasUnread, createSidebarClassifier } = require('../core/session-sidebar-state');
  const s = { id: 'a', status: 'error', kind: 'codex', lastError: rate, lastCompletedAt: at,
    resumeCandidate: { source: 'rate', auto: true } };
  s.unreadCount = 1;
  const classify = createSidebarClassifier();
  const opts = { now: at + 25 * MIN };
  assert.equal(sidebarItemClassification(s, opts).state, 'quota');
  const [phone] = require('../core/hub-assistant/session-state').projectSessionStates([{ ...s, isOpen: true }], opts);
  assert.equal(phone.hubState.label, '等限流');
  assert.equal(phone.hubState.needsUserInput, false);
  assert.equal(phone.hubState.unreadCount, 0);
  const overview = require('../core/running-overview').createRunningOverview({
    getSessions: () => [s], now: () => opts.now,
    getResume: () => [{ sessionId: s.id, source: 'rate', autoAt: opts.now + MIN }],
  }).get();
  assert.equal(overview.rows[0].group, 'resume');
  assert.equal(overview.rows[0].state, '限流等待中');
  assert.equal(classify(s, opts).unread, false);
  assert.equal(sidebarItemHasUnread(s), false);
  const { sessionRuntimeIssue } = require('../core/session-runtime-issue');
  const truth = { state: 'failed', completedAt: at, evidence: rate };
  assert.ok(sessionRuntimeIssue(s, truth, { ...opts, includeSelfHeal: true }));
  const broken = { ...s, lastError: '401 Unauthorized 登录失效' };
  assert.ok(sessionRuntimeIssue(broken, { ...truth, evidence: broken.lastError }, opts));
  const sleeping = { ...s, status: 'dormant', resumeCandidate: null, unreadCount: 0 };
  assert.equal(classify(sleeping, opts).state, 'dorm');
  sleeping.resumeCandidate = s.resumeCandidate;
  assert.equal(classify(sleeping, opts).state, 'quota');
  sleeping.resumeCandidate = null;
  assert.equal(classify(sleeping, opts).state, 'dorm');
  delete s.resumeCandidate;
  assert.equal(sidebarItemHasUnread(s), true);
});

test('限流独立于额度，同一报错包含上限、欠费或无权限时不能用限流重试', () => {
  const tail = end => summarize([{ type: 'assistant', timestamp: new Date(at).toISOString(), isApiErrorMessage: true,
    message: { content: 'API Error 429 ' + 'x'.repeat(360) + end } }]);
  assert.equal(tail(' 今日已用完').errorClass, 'quota');
  assert.equal(judgeStall(tail(' Retry-After: 188'), { now: at, kind: 'claude' }).retryAt, at + 188000);
  for (const text of [rate, '429', 'rate_limit_error', 'rate limit', 'Too Many Requests', '并发超限',
    '请求过于频繁', '网关限流了：请求太密，请稍等半分钟再发。']) {
    assert.equal(classifyFailure(text), 'rate', text);
    const state = summarize([{ type: 'assistant', timestamp: new Date(at).toISOString(), isApiErrorMessage: true,
      message: { content: 'API Error: ' + text } }]);
    assert.equal(state.errorClass, 'rate', text);
    assert.equal(judgeStall(state, { now: at, kind: 'codeagent', userInputAt: at - 5 }).cause, 'rate');
  }
  for (const end of ['额度用完', '已达到 4 亿上限', '余额不足', '欠费', 'insufficient_quota', 'usage limit',
    'billing', 'payment required', 'past due', 'RESOURCE_EXHAUSTED', 'monthly limit', 'spending limit', "You've hit your limit"]) {
    assert.equal(classifyFailure('HTTP 429 ' + end, 'err-rate'), 'quota');
  }
  for (const end of ['登录失效', '没有模型权限', 'context length exceeded', '403 Forbidden']) {
    assert.notEqual(classifyFailure('HTTP 429 ' + end, 'err-rate'), 'rate');
  }
});

test('限流只在回合停止后立即排期，沿用开关和用户接手保护，不受网络三次上限影响', () => {
  const f = { now: at, lastFailure: { at, message: rate }, userInputAt: at - 2000 };
  const v = judgeStructured(f);
  assert.equal(v.cause, 'rate');
  assert.equal(v.retryAt, at + MIN);
  assert.equal(autoResumeDecision(v, { count: 4 }).auto, true);
  for (const off of [{ enabled: false }, { sessionOff: true }]) assert.equal(autoResumeDecision(v, off).auto, false);
  for (const extra of [{ intent: 'stop' }, { turnActive: true }, { needsInput: true }, { draftPending: true },
    { userInputAt: at + 1 }, { closed: true }]) assert.equal(judgeStructured({ ...f, ...extra }).stalled, false);
});
