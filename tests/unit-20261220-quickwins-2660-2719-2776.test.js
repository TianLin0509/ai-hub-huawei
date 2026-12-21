'use strict';
// #2660 + #2719 + #2776 快赢回归单测：
// 1) #2660：助理非 CodeAgent 后端（Claude / Codex 等）cli-not-ready 超时/退出/进程退出不再写死 CodeAgent；
//    后台自检在 cli-not-ready 等待或失败后不再误报「后台正常」。
// 2) #2719：.turn-thinking 在经典视图和 E2 视图下均有 min-width:0 / max-width:100% / 断词约束，不超出卡片右边界。
// 3) #2776：WeLink 监控页（公共黑板）统计口径明确为「命令成功 N」及 tooltip 说明，不与 AI 起草/回复成功混淆。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CompanyAssistant } = require('../core/company-assistant/service');
const D = require('../renderer/backstage-diagnose');
const WBB = require('../renderer/welink-blackboard-page');
const fx = require('./fixtures/welink-blackboard-snapshots');

const NOW = Date.parse('2026-12-20T10:00:00+08:00');
const DAY = '2026-12-20';

function assistantFixture(t, { kind = 'claude', sendPrompt, readTerminalScreen, isSessionProcessAlive = () => true, clock } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2660-'));
  let now = NOW;
  const nowFn = clock || (() => now);
  const sessions = new Map();
  const deps = {
    dataDir: root,
    now: nowFn,
    noTimer: true,
    noTools: true,
    noPrewarm: true,
    notReadyRetryMs: 1,
    bus: { latest: () => [], publish: () => true },
    welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    createSession: async (_pickedKind, opts) => {
      sessions.set(opts.id, { id: opts.id, kind, ...opts, status: 'idle' });
      return { id: opts.id, cwd: opts.cwd };
    },
    getSession: id => sessions.get(id) || null,
    getSessionMetadata: id => sessions.get(id) || null,
    closeSession: async id => { sessions.delete(id); },
    sendPrompt,
    readTerminalScreen,
    readFinals: () => [],
    isAgentTurnActive: () => false,
    isSessionProcessAlive,
  };
  const a = new CompanyAssistant(deps);
  t.after(() => { a.closed = true; a.welinkGate.flush?.(); fs.rmSync(root, { recursive: true, force: true }); });
  a.cli = () => 'fixture-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write(`raw-${DAY}.json`, { at: NOW - 60000, day: DAY, login: { ok: true, uid: 'owner' }, conversations: [], messages: {}, meetings: [], calendar: [], mails: [], scope: { fetched: 0, known: 0 }, errors: [] });
  return { a, sessions, advance: ms => { now += ms; } };
}

test('#2660 非 CodeAgent 后端（Claude）cli-not-ready 超时与退回 shell 时提示真实后端名，且 status() 暴露会话失败供自检', async t => {
  let step = 0;
  let now = NOW;
  const f = assistantFixture(t, {
    kind: 'claude',
    clock: () => now,
    sendPrompt: async () => {
      step += 1;
      if (step >= 2) now += 6 * 60 * 1000;
      return { ok: false, notSent: true, error: 'cli-not-ready', terminalLastLine: 'Waiting for login' };
    },
  });
  const q = f.a.ask('测试超时文案');
  for (let i = 0; i < 40; i += 1) {
    const cur = f.a.chat().find(c => c.id === q.id);
    if (cur?.state === 'error') break;
    await new Promise(r => setTimeout(r, 10));
  }
  const item = f.a.chat().find(c => c.id === q.id);
  assert.equal(item.state, 'error');
  assert.match(item.error, /Claude Code 等了 6 分钟还没启动好/);
  assert.doesNotMatch(item.error, /CodeAgent/);

  const st = f.a.status();
  assert.ok(st.session?.error, 'status().session 应带出 cli-not-ready 失败信息');
  assert.equal(st.session.errorCode, 'cli-not-ready');
  assert.match(st.session.error, /Claude Code 等了 6 分钟还没启动好/);

  // 进程退出文案同样按真实后端名显示
  const goneMsg = f.a.sessionGone(st.session.id);
  assert.equal(goneMsg, '');
  const f2 = assistantFixture(t, {
    kind: 'claude',
    sendPrompt: async () => ({ ok: false, notSent: true, error: 'cli-not-ready' }),
    readTerminalScreen: () => ({ text: 'PS D:\\work> ' }),
  });
  const q2 = f2.a.ask('测试秒退');
  for (let i = 0; i < 40; i += 1) {
    const cur = f2.a.chat().find(c => c.id === q2.id);
    if (cur?.state === 'error') break;
    await new Promise(r => setTimeout(r, 10));
  }
  const item2 = f2.a.chat().find(c => c.id === q2.id);
  assert.equal(item2.state, 'error');
  assert.match(item2.error, /Claude Code 启动后就退出了/);
  assert.doesNotMatch(item2.error, /CodeAgent/);
});

test('#2660 后台自检在 cli-not-ready 等待或报错时不再误报「后台正常」或落入 other', () => {
  // 1) 等待中（runtime 仍是 idle，但 entry.notReadySince 已记录）：判 stuck，不判 ok
  const waiting = D.diagnoseBackstage({
    sessionId: 's1',
    runtime: { state: 'idle' },
    entry: { notReadySince: NOW - 45000 },
    now: NOW,
  });
  assert.equal(waiting.cause, 'stuck');
  assert.notEqual(waiting.cause, 'ok');
  assert.match(waiting.text, /45 秒.*还没启动好/);
  assert.ok(waiting.actions.some(a => a.act === 'known:session-restart'));

  // 2) 最近一次发送为 cli-not-ready 但未带 error 文案：判 session-failed，不判 ok
  const coded = D.diagnoseBackstage({
    sessionId: 's1',
    runtime: { state: 'idle' },
    entry: { lastSendError: 'cli-not-ready' },
    now: NOW,
  });
  assert.equal(coded.cause, 'session-failed');
  assert.notEqual(coded.cause, 'ok');
  assert.ok(coded.actions.some(a => a.act === 'known:session-restart'));

  // 3) 报错文案「Claude Code 等了 6 分钟还没启动好」：归类为 session-failed，而非 other
  const timedOut = D.diagnoseBackstage({
    sessionId: 's1',
    runtime: { state: 'idle' },
    entry: { error: 'Claude Code 等了 6 分钟还没启动好，这一问没有发出；请打开助理会话处理登录或确认，处理后可以重问' },
    now: NOW,
  });
  assert.equal(timedOut.cause, 'session-failed');
  assert.ok(timedOut.actions.some(a => a.act === 'known:session-restart'));

  // 4) 复审中危 1：非 CodeAgent 后端且本机未装 CodeAgent、未接部门 API 时，当前会话等待/cli-not-ready 不误判为 no-engine
  const nonCaWaiting = D.diagnoseBackstage({
    sessionId: 's1',
    runtime: { state: 'idle' },
    entry: { notReadySince: NOW - 5000, capability: { codeagent: false, api: false } },
    now: NOW,
  });
  assert.equal(nonCaWaiting.cause, 'stuck');
  assert.ok(!nonCaWaiting.actions.some(a => a.act === 'known:codeagent-oneclick'));

  const nonCaOther = D.diagnoseBackstage({
    sessionId: 's1',
    runtime: { state: 'idle' },
    entry: { capability: { codeagent: false, api: false, otherEngine: true } },
    now: NOW,
  });
  assert.equal(nonCaOther.cause, 'ok');

  // 5) 助理页 diagnose 回调透传 notReadySince、lastSendError、otherEngine 且校验会话归属（防团队会话串污染普通会话）
  const pageSrc = fs.readFileSync(path.join(__dirname, '../renderer/company-assistant-page.js'), 'utf8');
  assert.match(pageSrc, /diagnose:\s*async\s+sid\s*=>/);
  assert.match(pageSrc, /!last\.teamOwner/);
  assert.match(pageSrc, /last\.sessionId === targetSid/);
  assert.match(pageSrc, /otherEngine/);
});

test('#2660 复审中危 2 + 低危 1：普通会话与团队会话并存时不串染 session.notReadySince，且重发清零 notReadySince', async t => {
  const f = assistantFixture(t, {
    kind: 'claude',
    sendPrompt: async () => ({ ok: true }),
  });
  // 普通会话 A 已建立，团队会话 B 正在等待 cli-not-ready：status().session 指向 A，不应带上 B 的 notReadySince
  f.sessions.set('sess-normal', { id: 'sess-normal', kind: 'claude', status: 'idle' });
  f.sessions.set('sess-team', { id: 'sess-team', kind: 'claude', status: 'idle' });
  f.a.saveState({ sessionId: 'sess-normal' });
  f.a.lanes.chat.job = { id: 'j-team', type: 'chat', sessionId: 'sess-team', teamOwner: 'team-1', sentAt: null, notReadySince: NOW - 15000 };
  const st = f.a.status();
  assert.equal(st.session.id, 'sess-normal');
  assert.equal(st.session.kind, 'claude');
  assert.equal(st.session.notReadySince, undefined, '团队会话的 notReadySince 不应串到普通会话 A');

  // 普通会话 A 自己处于 notReadySince 时，status().session 才带出
  f.a.lanes.chat.job = { id: 'j-normal', type: 'chat', sessionId: 'sess-normal', sentAt: null, notReadySince: NOW - 12000 };
  const st2 = f.a.status();
  assert.equal(st2.session.notReadySince, NOW - 12000);

  // 低危 1：resendOrFail 重发时清零 job.notReadySince
  const job = { id: 'j-resend', type: 'chat', chatId: 'c-resend', sessionId: 'sess-normal', sentAt: NOW - 1000, notReadySince: NOW - 8000, resent: false };
  f.a.write('chat.json', [{ id: 'c-resend', q: 'hi', state: 'running', notReadySince: NOW - 8000, answeringAt: NOW - 1000 }]);
  f.a.lanes.chat.job = job;
  f.a.pump = async () => {};
  f.a.resendOrFail(job, f.a.lanes.chat, 'chat');
  assert.equal(job.notReadySince, null);
  assert.equal(f.a.chat().find(c => c.id === 'c-resend').notReadySince, null);
});

test('#2719 .turn-thinking 在经典与 E2 样式中均有宽度收敛与断词保护，禁止 max-width: none', () => {
  const baseCss = fs.readFileSync(path.join(__dirname, '../renderer/styles/card-view.css'), 'utf8');
  const e2Css = fs.readFileSync(path.join(__dirname, '../renderer/styles/card-view-e2.css'), 'utf8');

  const baseBlock = baseCss.match(/\.turn-thinking\s*\{[^}]*\}/);
  assert.ok(baseBlock, 'card-view.css 应有 .turn-thinking 规则');
  assert.match(baseBlock[0], /min-width:\s*0/);
  assert.match(baseBlock[0], /max-width:\s*100%/);
  assert.match(baseBlock[0], /overflow-wrap:\s*anywhere/);

  const bodyBlock = baseCss.match(/\.turn-thinking-body\s*\{[^}]*\}/);
  assert.ok(bodyBlock, 'card-view.css 应有 .turn-thinking-body 规则');
  assert.match(bodyBlock[0], /min-width:\s*0/);
  assert.match(bodyBlock[0], /max-width:\s*100%/);
  assert.match(bodyBlock[0], /overflow-wrap:\s*anywhere/);

  const e2Thinking = e2Css.match(/\.msg-overlay\s+\.turn-content\s*>\s*\.turn-thinking\s*\{[^}]*\}/);
  assert.ok(e2Thinking, 'card-view-e2.css 应独立约束 .turn-thinking');
  assert.match(e2Thinking[0], /max-width:\s*100%/);
  assert.match(e2Thinking[0], /min-width:\s*0/);
  assert.doesNotMatch(e2Thinking[0], /max-width:\s*none/);
  assert.doesNotMatch(e2Css, /\.turn-thinking\s*\{[^}]*max-width:\s*none/);
});

test('#2776 WeLink 监控页调用方与总览明确标注「命令成功」，附说明避免与 AI 起草成功混淆', () => {
  const vm = WBB.viewModel(fx.online(), { now: fx.NOW });
  const html = WBB.pageHtml(vm);
  assert.match(html, /命令成功 39/);
  assert.match(html, /class="wbb-caller-s"><span title="仅统计 WeLink 命令行调用成功，不代表 AI 起草或回复成功">命令成功 \d+<\/span>/);
  assert.doesNotMatch(html, /class="wbb-caller-s"><span>成功 \d+<\/span>/);
  assert.match(html, /不代表 AI 回答或分身起草成功/);

  const enDict = JSON.parse(fs.readFileSync(path.join(__dirname, '../core/i18n/locales/en/welink-blackboard.json'), 'utf8'));
  assert.ok(enDict['命令成功 {0}'], '英文词典应补齐「命令成功 {0}」');
  assert.ok(enDict['仅统计 WeLink 命令行调用成功，不代表 AI 起草或回复成功'], '英文词典应补齐 tooltip');
});
