'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');

const MIN = 60000, lead = 'lead-0001', sid = 'member-0001';
async function setup(t, onSubmit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-watch-'));
  const clock = { t: 1800000000000 };
  const info = { id: sid, kind: 'codeagent', title: '检查', status: 'idle' };
  const entry = { info };
  const transcriptTap = new EventEmitter();
  const manager = {
    sessions: new Map([[sid, entry]]),
    getSession: id => id === lead ? { id, title: '统筹', kind: 'codeagent', status: 'idle', cwd: dir } : id === sid ? { ...info } : null,
    isAgentTurnActive: id => id === sid && !!entry.agentTurnActive,
    getGroupChatLastActivity: () => 0,
  };
  const sent = [];
  const service = createTeamService({
    now: () => clock.t, getHubDataDir: () => dir, sessionManager: manager, transcriptTap,
    getPtyWait: () => entry.wait, getScreenError: () => entry.error,
    isRatePending: id => entry.resume?.service.isRatePending(id) === true,
    rateWaitingIds: () => entry.resume?.service.rateWaitingIds(),
    createSession: async () => info,
    submitPrompt: async (id, text, opts) => {
      sent.push({ id, text });
      if (id === sid && onSubmit) return onSubmit({ transcriptTap, opts, clock, entry });
      return { ok: true };
    },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => 'team.cmd',
  });
  const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise(r => setImmediate(r)); await service.flush(lead); } };
  t.after(async () => { service.freeze(); service.stop(); await settle(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { planId } = await service.invoke(lead, 'propose', { goal: '检查', members: [{ role: '复查', task: '核对提交' }] });
  await service.decide({ leadSid: lead, planId, approve: true });
  await settle();
  const team = service.teamOfLead(lead);
  const before = team.messages.length;
  const wakes = () => team.messages.slice(before).filter(x => x.to === 'lead' && x.from === 'hub' && x.wake);
  const check = ms => { clock.t += ms; service.watch(); return wakes().map(x => x.text); };
  return { dir, clock, manager, entry, info, service, team, sent, check, transcriptTap, settle };
}

test('成员确认框满三分钟只叫醒一次，切换命令重新计时，绝不代答或重发', async t => {
  const h = await setup(t);
  h.info.attentionState = 'needs-input';
  h.info.waitingText = 'Do you want to proceed? Bash(dir)';
  assert.deepEqual(h.check(0), []);
  assert.deepEqual(h.check(3 * MIN - 1), []);
  assert.equal(h.check(1).length, 1);
  assert.match(h.check(MIN)[0], /切到.*会话/);
  assert.equal(h.check(10 * MIN).length, 1);
  h.info.waitingText = 'Do you want to proceed? Bash(del a.txt)';
  assert.equal(h.check(MIN).length, 1);
  assert.equal(h.check(3 * MIN).length, 2);
  await h.settle();
  assert.equal(h.sent.filter(x => x.id === sid).length, 1);
  assert.equal(h.sent.filter(x => x.id === lead && /切到.*会话/.test(x.text)).length, 1);
});

test('正式任务标为已送达但没有开工证据，三分钟只叫一次', async t => {
  const h = await setup(t);
  assert.equal(h.team.messages.find(x => x.kickoff).state, 'sent');
  assert.deepEqual(h.check(3 * MIN - 1), []);
  assert.match(h.check(1)[0], /已送达.*开工/);
  assert.equal(h.check(3 * MIN).length, 1);
});

test('成员限流有自动计划时先不叫醒，超过两小时只叫一次', async t => {
  const h = await setup(t);
  const { createResumeCandidatesService } = require('../main/resume-candidates-service');
  const bridge = h.entry.resume = createResumeCandidatesService({
    ipcMain: { handle() {} }, dataDir: h.dir, now: () => h.clock.t,
    sessionManager: { ...h.manager, getAllSessions: () => [h.info] }, autoEnabled: () => true,
    onRateStop: (id, reason) => h.service.notifyLead(h.service.teamOfMember(id).team.leadSid, reason),
  });
  const ev = { hubSessionId: sid, failedAt: h.clock.t, message: 'API Error token消耗过快， 已达到4亿上限' };
  bridge.noteTurnFailed(sid, { ...ev, at: h.clock.t });
  h.transcriptTap.emit('turn-error', ev);
  assert.equal(bridge.service.isRatePending(sid), true);
  const member = () => h.service.teamTree({ rootSid: lead }).find(row => row.sid === sid);
  assert.equal(member().state5, 'wait');
  assert.equal(member().detail, 'rate');
  assert.deepEqual(h.check(MIN), []);
  h.clock.t += 120 * MIN;
  bridge.service.tick();
  bridge.service.tick();
  const wakes = h.check(MIN);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /2 小时.*可能是当日额度已用完/);
  assert.notEqual(member().detail, 'rate');
});

test('首轮失败可早于送达回执，额度恢复按北京时间说清楚', async t => {
  const h = await setup(t, ({ transcriptTap, opts, clock }) => {
    transcriptTap.emit('turn-error', { hubSessionId: sid, clientSubmissionId: opts.clientSubmissionId, failedAt: clock.t,
      message: 'API Error token消耗过快， 已达到4亿上限，重置时间：2027-01-16 08:15:00' });
    return { ok: true };
  });
  assert.match(h.check(MIN)[0], /额度.*08:15/);
  assert.equal(h.check(5 * MIN).length, 1);
});

test('用户正看时不提醒，离开仍在等才叫；原文不带命令、路径和令牌', async t => {
  const h = await setup(t);
  h.manager.focusedSessionId = sid;
  h.entry.agentTurnActive = true;
  h.entry.wait = { at: h.clock.t, tool: 'Bash', text: 'Do you want to proceed? cat /private/demo --token ABC123' };
  assert.deepEqual(h.check(3 * MIN), []);
  h.manager.focusedSessionId = lead;
  const [text] = h.check(MIN);
  assert.match(text, /Do you want to proceed/);
  assert.doesNotMatch(text, /ABC123|private|cat |hub-team pass/);
  h.entry.wait = null;
  h.check(MIN);
  h.entry.wait = { at: h.clock.t, tool: 'Bash', text: 'Do you want to proceed?' };
  assert.equal(h.check(3 * MIN).length, 2);
});

test('卡片确认按请求编号去重，已撤销的请求不叫', async t => {
  const h = await setup(t);
  const rt = h.entry.pty = { runtime: { state: 'waiting', requests: [{ id: 1 }] } };
  h.check(0);
  rt.runtime.requests = [{ id: 2 }];
  assert.deepEqual(h.check(3 * MIN), []);
  assert.equal(h.check(3 * MIN).length, 1);
  rt.runtime.state = 'running';
  assert.equal(h.check(3 * MIN).length, 1);
});

test('首轮失败只采信本次派单、纯报错、没用过工具，而且用户没在看', async t => {
  for (const mode of ['normal', 'tool', 'card-tool', 'wrong-turn', 'long', 'focused', 'wrong-id', 'closed', 'aborted']) {
    const h = await setup(t);
    const ev = { hubSessionId: sid, turnId: 'new', startedAt: h.clock.t, text: 'API Error: 401 Unauthorized' };
    h.transcriptTap.emit('turn-started', ev);
    if (mode === 'normal') ev.text = '已修好曾经报 API Error: 401 Unauthorized 的问题';
    if (mode === 'tool') h.service.memberTurnHooks.tool(sid);
    if (mode === 'card-tool') h.entry.pty = { items: new Map([['call', { type: 'acpTool' }]]) };
    if (mode === 'wrong-turn') ev.turnId = 'old';
    if (mode === 'wrong-id') ev.clientSubmissionId = 'old';
    if (mode === 'focused') h.manager.focusedSessionId = sid;
    if (mode === 'long') ev.text += '字'.repeat(400);
    if (mode === 'closed') h.team.members[0].status = 'dismissed';
    if (mode === 'aborted') h.transcriptTap.emit('turn-aborted', ev);
    h.transcriptTap.emit('turn-complete', ev);
    assert.deepEqual(h.check(4 * MIN), [], mode);
    h.transcriptTap.emit('turn-error', { ...ev, message: 'API Error: 401 Unauthorized' });
    assert.deepEqual(h.check(MIN), [], mode);
  }
});

test('屏幕报错独立于完成事件，只认派单后发生的那一次', async t => {
  const h = await setup(t);
  h.entry.error = { at: h.clock.t - 10, message: 'API Error: 401 Unauthorized' };
  assert.deepEqual(h.check(MIN), []);
  h.entry.error = { at: h.clock.t, message: 'API Error: 401 Unauthorized' };
  assert.match(h.check(MIN)[0], /账号认证失败/);
  assert.equal(h.check(5 * MIN).length, 1);
  assert.equal(h.transcriptTap.listenerCount('turn-error'), 0);
});

test('StopFailure 的错误代号、详情、原文或晚到的同轮原文，均能识别额度和恢复时刻', async t => {
  const message = 'API Error token消耗过快， 已达到4亿上限，重置时间：2027-01-16 08:15:00';
  for (const mode of ['details', 'last', 'late', 'unknown', 'late-reset', 'mixed']) {
    const h = await setup(t);
    const ev = { hubSessionId: sid, turnId: 'first', completedAt: h.clock.t,
      message: mode === 'unknown' ? 'unknown' : 'rate_limit', errorInfo: mode === 'details' ? message : null };
    if (mode === 'mixed') ev.errorInfo = '429 Too Many Requests';
    if (mode === 'last' || mode === 'mixed') h.service.memberTurnHooks.failed(sid, 'first', h.clock.t, ev.message, ev.errorInfo, message);
    if (mode === 'late-reset') ev.message = 'API Error: 额度用完';
    h.transcriptTap.emit('turn-error', ev);
    if (mode.startsWith('late')) h.transcriptTap.emit('turn-complete', { ...ev, text: message });
    assert.match(h.check(MIN)[0], mode === 'unknown' ? /首轮请求未完成/ : /额度.*08:15/, mode);
    assert.equal(h.check(4 * MIN).length, 1);
  }
});

test('号池默认重试间隔不是服务端承诺的恢复时间', async t => {
  const h = await setup(t);
  const quota = require('../core/codeagent-quota');
  quota.markAvoid(h.dir, 'personal', { source: 'error', retryMs: 3600000 }, h.clock.t);
  h.transcriptTap.emit('turn-error', { hubSessionId: sid, message: quota.BUILTIN_RULES[0].sample });
  const [text] = h.check(MIN);
  assert.match(text, /未提供恢复时间/);
  assert.doesNotMatch(text, /\d\d:\d\d/);
});

test('等待选择模型时保留同一笔投递，确认送达后仍能发现首轮失败', async t => {
  const h = await setup(t);
  const message = h.team.messages.find(x => x.kickoff);
  message.state = 'waiting-model';
  assert.deepEqual(h.check(4 * MIN), []);
  message.state = 'sent';
  message.sentAt = h.clock.t;
  h.transcriptTap.emit('turn-error', { hubSessionId: sid, clientSubmissionId: message.submissionId, message: '401 Unauthorized' });
  assert.match(h.check(MIN)[0], /认证/);
});

test('CLI 退回到系统终端、外部模型受管控，分别解释原因', async t => {
  const h = await setup(t);
  h.entry.agentTurnFinishedAt = h.clock.t;
  h.service.memberTurnHooks.failed(sid, null, h.clock.t, 'CLI 已退出到系统终端，本轮没有完成');
  assert.match(h.check(MIN)[0], /后端退出/);
  const card = await setup(t);
  const { describeScreenError } = require('../core/codeagent-screen-error');
  const message = describeScreenError({ name: 'SessionRequestError', message: '不允许使用外部模型' }, { free: true });
  card.transcriptTap.emit('turn-error', { hubSessionId: sid, message });
  assert.match(card.check(MIN)[0], /部门管控/);
});

test('没有实时回合记录时不凭空闲标签推断未开工；下一轮开始后不再报上一轮', async t => {
  const h = await setup(t);
  h.manager.sessions.delete(sid);
  assert.deepEqual(h.check(3 * MIN), []);
  const h2 = await setup(t);
  h2.transcriptTap.emit('turn-error', { hubSessionId: sid, turnId: 'old', message: 'API Error: 401' });
  h2.transcriptTap.emit('turn-started', { hubSessionId: sid, turnId: 'new' });
  assert.deepEqual(h2.check(MIN), []);
});

test('CodeAgent 额度、许可、模型、登录、进程退出，拒绝普通讨论和长回复', () => {
  const { classify, quotaHint } = require('../core/team-stuck-classify');
  const [quota, model] = require('../core/codeagent-quota').BUILTIN_RULES;
  assert.equal(classify(quota.sample).quota, true);
  assert.match(classify(model.sample).message, /模型/);
  assert.match(classify('You do not have a valid license (#3501)').message, /许可证/);
  assert.match(classify('API Error: 401 Unauthorized').message, /认证/);
  assert.match(classify(require('../core/backend-exit-text').backendExitedText('CodeAgent')).message, /退出/);
  assert.equal(classify('这次遇到 401，已修复。'), null);
  assert.equal(classify('API Error: 401\n已处理完，不需要操作。'), null);
  assert.match(quotaHint(null), /未提供恢复时间/);
  const at = Date.parse('2026-12-22T15:30:00+08:00');
  for (const s of ['预计 12-23 02:30 恢复', '恢复时间：明天 02:30', 'reset_at: 2026-12-22T18:30:00Z']) {
    assert.match(quotaHint(classify('API Error: 额度用尽，' + s, { at }).until), /12-23 02:30/);
  }
});

test('已送达但正在运行、正常完成、未确认送达都不补发', async t => {
  for (const mode of ['running', 'finished', 'uncertain']) {
    const h = await setup(t, () => mode === 'uncertain' ? { ok: false, unconfirmed: true } : { ok: true });
    if (mode === 'running') h.entry.agentTurnActive = true;
    if (mode === 'finished') h.info.lastCompletedAt = h.clock.t;
    assert.deepEqual(h.check(4 * MIN), []);
    assert.equal(h.sent.filter(x => x.id === sid).length, 1);
  }
});

test('终端底部登录提示按三分钟提醒；焦点停留和停止后的晚到读屏都不发', async t => {
  for (const stop of [false, true]) {
    const h = await setup(t);
    h.info.agentRuntime = 'pty';
    h.entry.pty = { cols: 120, rows: 30 };
    h.manager.getSessionBuffer = () => 'W3 \x1b[1m用户\x1b[0m名';
    h.manager.focusedSessionId = sid;
    h.check(0);
    await h.settle();
    h.check(3 * MIN);
    await h.settle();
    h.manager.focusedSessionId = lead;
    assert.deepEqual(h.check(MIN), []);
    if (stop) h.service.stop();
    await h.settle();
    const alerts = h.team.messages.filter(x => x.wake && x.to === 'lead' && /等待 CodeAgent 登录/.test(x.text));
    assert.equal(alerts.length, stop ? 0 : 1);
  }
});

// 并发跑单测时启动替身可能需要数秒。收到菜单或完整记录就结束，不改变心跳的模拟时钟。
const FIXTURE_TIMEOUT_MS = 20_000;
test('CodeAgent 终端替身实际绘制菜单，读屏不写按键，未关闭的同一菜单只提醒一次', async t => {
  const h = await setup(t);
  const file = path.join(h.dir, 'input.jsonl');
  const proc = require('node:child_process').spawn(process.execPath,
    [path.join(__dirname, 'fixtures/codeagent-permission-standin/fake-permission.js')],
    { cwd: h.dir, windowsHide: true, env: { FAKE_MENU_DELAY_MS: '5', FAKE_MENU_STYLE: 'codeagent', FAKE_INPUT_LOG: file } });
  let output = '';
  const exited = require('node:events').once(proc, 'exit');
  const limit = setTimeout(() => proc.kill(), FIXTURE_TIMEOUT_MS);
  try {
    for await (const chunk of proc.stdout.setEncoding('utf8')) {
      output += chunk;
      if (output.includes('Back esc')) break;
    }
  } finally {
    clearTimeout(limit);
    proc.kill();
    await exited;
  }
  assert.match(output, /Allow this command/);
  h.info.agentRuntime = 'pty';
  h.entry.pty = { cols: 120, rows: 30 };
  h.manager.getSessionBuffer = () => output;
  h.check(0);
  await h.settle();
  h.check(3 * MIN);
  await h.settle();
  assert.equal(h.check(MIN).length, 1);
  assert.match(h.check(0)[0], /等待确认/);
  assert.equal(fs.existsSync(file), false);
});

test('CodeAgent 卡住替身没有发出开工钩子，组队送达不等于开工', async t => {
  const h = await setup(t);
  const deadline = performance.now() + FIXTURE_TIMEOUT_MS;
  const proc = require('node:child_process').spawn(process.execPath,
    [path.join(__dirname, 'fixtures/codeagent-stall-fake/codeagent-stall-fake.js')],
    { cwd: h.dir, windowsHide: true, encoding: 'utf8', timeout: FIXTURE_TIMEOUT_MS, env: {
      CODEAGENT3_CONFIG_DIR: h.dir, CLAUDE_HUB_SESSION_ID: sid, STALL_FAKE_DELAY_MS: '1', STALL_FAKE_MODE: 'stuck',
    } });
  let output = '';
  const exited = require('node:events').once(proc, 'exit');
  proc.stdout.setEncoding('utf8').on('data', s => { output += s; });
  try {
    // 替身写完记录后常驻，等到最后一段未完正文确实落盘。
    const folder = path.join(h.dir, 'projects');
    let log = '';
    for (;;) {
      const f = fs.existsSync(folder) && fs.readdirSync(folder, { recursive: true }).find(x => x.endsWith('.jsonl'));
      if (f) log = fs.readFileSync(path.join(folder, f), 'utf8');
      if (log.includes('先看第一个文件')) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0 || proc.exitCode !== null || proc.signalCode !== null) break;
      await new Promise(r => setTimeout(r, Math.min(25, remaining)));
    }
    assert.match(log, /先看第一个文件/);
  } finally {
    proc.kill();
    await exited;
  }
  h.info.agentRuntime = 'pty';
  h.entry.pty = {};
  h.manager.getSessionBuffer = () => output;
  assert.match(output, /Anything I can assist/);
  assert.match(h.check(3 * MIN)[0], /未发现开工记录/);
});
