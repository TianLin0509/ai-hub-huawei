'use strict';
// 负责人 #895 / #904（真机 S31D1，公司线路，群里 1 名 DSH 终端成员）：
// A：第一条启动失败（输入框没画出来）后 DSH 进程没被收掉，一直挂着；
// B：Hub 重启后「唤醒并重发」接回原会话，DSH 报「cannot resume session …」退出码 1，之后每次都一样，成员永久恢复不了。
// F1：群聊 DSH 终端未就绪阶段失败时把进程收干净。F2：接回原会话时 DSH 明说会话读不出来（不是写锁）→ 换新会话起来、新会话号写回；写锁绝不换。
// 走真实 SessionManager.createSession 的 DSH 终端恢复分支（带 meetingId + acpSid → DshCliSession groupTerminal + resumeId），
// 只把 node-pty 换成假 PTY、把 DSH 运行时解析换成写一份真实补丁文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dsh-resume-'));
process.env.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR || TEMP;
const ptyHost = require('../core/pty-host');
const profile = require('../core/dsh-cli-profile');
const companyApi = require('../core/company-api-config');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const NOT_FOUND = 'dsh-tui startup failed: dsh-tui: cannot resume session "sid-A": session "sid-A" not found\r\n';
const LOCKED = 'dsh-tui startup failed: dsh-tui: cannot resume session "sid-L": session "sid-L" is already owned by an active write handle — the stored log is unreadable or corrupt; no fresh session was started instead.\r\n';

let nextPid = 4_100_000;
class FakePty extends EventEmitter {
  constructor(env, args) { super(); this.pid = nextPid++; this.env = env; this.args = args; this.killed = 0; }
  onData(cb) { this.on('d', cb); return { dispose() {} }; }
  onExit(cb) { this.on('x', cb); return { dispose() {} }; }
  write() {}
  resize() {}
  kill() { this.killed++; setTimeout(() => this.exit({ exitCode: 1 }), 5); }
  data(text) { this.emit('d', text); }
  exit(info) { if (this.exited) return; this.exited = true; this.emit('x', info); }
}

async function memberSession(t, { acpSid = 'sid-A', extra = {}, pinned = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dsh-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dsh-cwd-'));
  const spawned = [];
  const orig = { spawn: ptyHost.spawnPty, build: profile.buildDshCliOptions, assert: companyApi.assertLaunchConfigured };
  ptyHost.spawnPty = (_m, _cmd, args, o) => { const p = new FakePty(o.env, args); spawned.push(p); return p; };
  // 与 core/acp-profiles.js 一致：接回会话号同时在环境变量 DSH_TUI_RESUME_SESSION 和补丁里 dsh-tui 的 config.sessionId。
  const patchFile = path.join(home, 'cli-route.yaml');
  profile.buildDshCliOptions = (kind, opts) => {
    fs.writeFileSync(patchFile, JSON.stringify([{ id: 'llm-pi-ai', config: {} }, { id: 'dsh-tui', config: { workspace: opts.cwd, sessionId: opts.acpSid } }]));
    return { ...extra, id: opts.id, kind, cwd: opts.cwd, home, model: pinned ? opts.model : 'Glm-5.3', resumeId: opts.acpSid,
      launch: { command: process.execPath, args: ['dsh-cli-launch.mjs', '--profile', 'hub-cli', '--patch', patchFile],
        env: opts.acpSid ? { DSH_TUI_RESUME_SESSION: opts.acpSid } : {}, cwd: opts.cwd, secrets: [] } };
  };
  companyApi.assertLaunchConfigured = () => {};
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const notices = [];
  sm.on('session-notice', n => notices.push(n));
  const created = await sm.createSession('deepseek-acp', { meetingId: 'm1', groupChatMember: true, acpSid, cwd, title: 'DSH',
    ...(pinned ? { companyRoute: 'proxy', model: 'GLM-5.2-WX', cardRunMode: 'pty' } : {}) });
  const native = sm.getNativeSession(created.id);
  native.on('action-error', () => {});
  t.after(() => {
    ptyHost.spawnPty = orig.spawn; profile.buildDshCliOptions = orig.build; companyApi.assertLaunchConfigured = orig.assert;
    try { native.kill(); } catch {}
    fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true });
  });
  for (let i = 0; i < 400 && !spawned.length; i++) await wait(5);
  assert.ok(spawned.length, '会话创建后 DSH 终端已拉起');
  return { sm, id: created.id, native, spawned, notices, patchFile, cwd, home, created };
}

if (require('../core/coding-driver').enabled()) test('公司群聊的 DSH 成员在首次回答前显示所选型号，不冒充实际回执也不能组队', async t => {
  const { created } = await memberSession(t, { pinned: true, acpSid: null });
  assert.equal(created.companyRoute, 'proxy');
  assert.equal(created.currentModel?.id, 'GLM-5.2-WX');
  assert.ok(!created.actualModel);
  assert.equal(require('../core/coding-driver').canLead(created), false);
  assert.equal(require('../core/team-guide').teamGuideFor(created), null);
});

test('#904 F2 接回原会话时 DSH 报「会话找不到」：换新会话起来（去掉接回会话号），新会话号写回成员记录，并提示上下文不在了', { timeout: 20000 }, async t => {
  const h = await memberSession(t);
  assert.equal(h.native.groupTerminal, true, '真实恢复分支带上 groupTerminal');
  assert.equal(h.spawned[0].env.DSH_TUI_RESUME_SESSION, 'sid-A');
  const ready = h.native.start(); ready.catch(() => {});
  h.native.observe({ type: 'ready' });
  h.spawned[0].data(NOT_FOUND);
  for (let i = 0; i < 200 && h.spawned.length < 2; i++) await wait(5);
  assert.equal(h.spawned.length, 2, '换新会话重新拉起一次');
  assert.ok(h.spawned[0].killed >= 1, '读不出原会话的那次进程被收掉');
  assert.equal(h.spawned[1].env.DSH_TUI_RESUME_SESSION, undefined, '新进程不再接回原会话');
  const patches = JSON.parse(fs.readFileSync(h.patchFile, 'utf8'));
  assert.equal(patches.find(p => p.id === 'dsh-tui').config.sessionId, undefined, '补丁里的接回会话号也去掉');
  assert.match(h.notices.map(n => n.message).join(' '), /原会话读不出来，已换新会话，之前的上下文不在了/);
  // 新进程正常起来：bound 新会话 → 成员记录写回新会话号；旧进程迟到的退出不把会话判成已退出。
  h.spawned[0].exit({ exitCode: 1 });
  const dir = path.join(h.home, '.dsh-tui', 'inject');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify([{ pid: h.spawned[1].pid, sessionId: 'sid-NEW', cwd: h.cwd }]));
  h.native.observe({ type: 'ready' });
  h.spawned[1].data('说点什么 ❯');
  h.native.observe({ type: 'bound', sessionId: 'sid-NEW', cwd: h.cwd, events: [], status: 'idle' });
  await ready;
  assert.equal(h.native.threadId, 'sid-NEW');
  assert.equal(h.sm.getSession(h.id).acpSid, 'sid-NEW', '成员记录写回新会话号，下次唤醒接的是新会话');
  assert.equal(h.native.closed, false);
});

test('#904 F2 写锁（原进程还活着）：绝不换新会话，按 DSH_LOCK_BUSY 退回，只拉起一次', { timeout: 20000 }, async t => {
  const h = await memberSession(t, { acpSid: 'sid-L' });
  const ready = h.native.start(); ready.catch(() => {});
  h.native.observe({ type: 'ready' });
  h.spawned[0].data(LOCKED);
  await assert.rejects(ready, e => e.code === 'DSH_LOCK_BUSY');
  await wait(100);
  assert.equal(h.spawned.length, 1, '不换新会话');
  assert.equal(h.spawned[0].env.DSH_TUI_RESUME_SESSION, 'sid-L');
});

test('#904 F1 群聊 DSH 终端启动没成功（超时）：把这次 DSH 进程收干净，不让它挂着占住会话', { timeout: 20000 }, async t => {
  const prev = process.env.AI_HUB_DSH_START_TIMEOUT_MS;
  process.env.AI_HUB_DSH_START_TIMEOUT_MS = '200';
  t.after(() => { if (prev === undefined) delete process.env.AI_HUB_DSH_START_TIMEOUT_MS; else process.env.AI_HUB_DSH_START_TIMEOUT_MS = prev; });
  const h = await memberSession(t, { acpSid: null });
  const exited = new Promise(resolve => h.native.once('exit', resolve));
  h.spawned[0].data('▀▀▀▀▄ ▄▄▀▀▀');
  await assert.rejects(h.native.start());
  await Promise.race([exited, wait(3000)]);
  assert.ok(h.spawned[0].killed >= 1, '启动失败后 DSH 进程被结束');
  assert.equal(h.native.closed, true);
});

test('#904 识别 dsh-tui 0.16.1 的几种接回失败原文：会话找不到才换新会话；被另一个终端挂载、挂载账本被占、写锁都按占用处理，不换', () => {
  const { dshLockBusyText, dshResumeMissingText } = require('../core/dsh-cli-session');
  const mounted = 'dsh-tui: cannot resume session "x": it is mounted by another TUI terminal (pid 12) — two processes driving one session log would corrupt it.';
  const ledger = 'dsh-tui: cannot resume session "x": another process is holding the session mount ledger right now, so its occupancy could not be checked. Retry in a moment.';
  for (const text of [mounted, ledger, LOCKED]) {
    assert.ok(dshLockBusyText(text), text.slice(0, 60));
    assert.equal(dshResumeMissingText(text), '', text.slice(0, 60));
  }
  assert.ok(dshResumeMissingText(NOT_FOUND));
  assert.equal(dshLockBusyText(NOT_FOUND), '');
});

test('#912 F5 开场鲸鱼动画把「说点什么 ❯」挤出 32 KB 输出窗口：输入框画出来过就算，不再干等 55 秒（真实 DshCliSession + session-manager 接线）', { timeout: 20000 }, async t => {
  // 画面一直不静止：首句保护最多多等 readyQuietMaxMs（生产 8 秒，这里 300 ms）后放行。
  const h = await memberSession(t, { acpSid: null, extra: { readyQuietMaxMs: 300 } });
  assert.equal(h.native.groupTerminal, true);
  let readyAt = 0;
  const ready = h.native.start().then(() => { readyAt = Date.now(); });
  ready.catch(() => {});
  h.native.observe({ type: 'ready' });
  h.spawned[0].data('\x1b[2J\x1b[H 说点什么 ❯ ');
  // 鲸鱼 logo 每帧带颜色转义整块重画（这里每 20 ms 一帧、每帧约 4 KB，几百毫秒就超过 32 KB）。
  const frame = ('\x1b[38;5;33m▀▀▀▀▄ ▄▄▀▀▀\x1b[0m\r\n').repeat(200);
  const spinner = setInterval(() => h.spawned[0].data(frame), 20);
  t.after(() => clearInterval(spinner));
  await wait(200);
  const dir = path.join(h.home, '.dsh-tui', 'inject');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify([{ pid: h.spawned[0].pid, sessionId: 'sid-W', cwd: h.cwd }]));
  h.native.observe({ type: 'bound', sessionId: 'sid-W', cwd: h.cwd, events: [], status: 'idle' });
  await Promise.race([ready, wait(4000)]);
  clearInterval(spinner);
  assert.ok(readyAt > 0, '输入框画出来过、其余信号到齐：动画不停也在首句保护上限后就绪，不干等 55 秒');
  assert.ok(String(h.native.output).length >= 32000 && !/说点什么/.test(h.native.output), '输入框那段已被动画挤出输出窗口');
  assert.equal(h.native.runtime.connection, 'connected');
});

test('#917 ProbeA 未就绪失败（启动超时，没有错误代码）后 F1 收进程：原因只认第一次，不被「已关闭」「启动前就退出了」覆盖，只报一次错', { timeout: 20000 }, async t => {
  const prev = process.env.AI_HUB_DSH_START_TIMEOUT_MS;
  process.env.AI_HUB_DSH_START_TIMEOUT_MS = '200';
  t.after(() => { if (prev === undefined) delete process.env.AI_HUB_DSH_START_TIMEOUT_MS; else process.env.AI_HUB_DSH_START_TIMEOUT_MS = prev; });
  const h = await memberSession(t, { acpSid: null });
  const errors = [];
  h.native.on('action-error', message => errors.push(message));
  const exited = new Promise(resolve => h.native.once('exit', resolve));
  await assert.rejects(h.native.start(), /DSH 启动 0 秒还没就绪/);
  await Promise.race([exited, wait(3000)]);
  await wait(50);
  assert.ok(h.spawned[0].killed >= 1, 'F1 收掉了进程');
  assert.match(h.native.runtime.reason, /DSH 启动 0 秒还没就绪/, '原因不被后来的「已关闭 / 退出码 1」覆盖');
  assert.equal(errors.length, 1, `只报一次错：${JSON.stringify(errors)}`);
});

test('#917 ProbeB 单 DSH 群启动失败：卡片给「恢复后重发」；成员已转休眠时「重新发送」如实回「没发出」，不再假报已安排', { timeout: 20000 }, async t => {
  const prev = process.env.AI_HUB_DSH_START_TIMEOUT_MS;
  process.env.AI_HUB_DSH_START_TIMEOUT_MS = '200';
  t.after(() => { if (prev === undefined) delete process.env.AI_HUB_DSH_START_TIMEOUT_MS; else process.env.AI_HUB_DSH_START_TIMEOUT_MS = prev; });
  const h = await memberSession(t, { acpSid: null });
  // 1) 群聊派发：真实 DshCliSession.send 抛出的错误经真实 dispatcher 结算。
  const sendError = await h.native.send('你好').then(() => null, e => e);
  assert.ok(sendError && sendError.notSent === true && sendError.code === 'cli-not-ready');
  const gc = require('../core/group-chat-orchestrator');
  const watcher = require('../core/group-chat-watcher');
  const answers = require('../core/group-answer-files');
  const origEnabled = answers.enabled, origInit = watcher.init, origSend = watcher.sendToPty;
  answers.enabled = () => false; watcher.init = () => {};
  watcher.sendToPty = async () => { throw sendError; };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-dsh-probeb-'));
  t.after(() => { answers.enabled = origEnabled; watcher.init = origInit; watcher.sendToPty = origSend; fs.rmSync(dataDir, { recursive: true, force: true }); });
  const meeting = { id: 'meet-probeb', title: 'dsh', groupChat: true, subSessions: ['sid-d'], participants: [0], slotSpecs: [{ memberId: 'm1' }] };
  const tap = new EventEmitter(); tap.clearStreamingBuf = () => {}; tap.clearLastTokens = () => {};
  const quiet = { log() {}, warn() {}, error() {} };
  const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
  const dispatcher = createGroupChatDispatcher({ meetingManager: { getMeeting: () => meeting }, groupchat: { ...gc, buildSystemPromptText: () => '' },
    getHubDataDir: () => dataDir, sessionManager: { getSession: () => ({ id: 'sid-d', kind: 'deepseek-acp', status: 'idle' }), getGroupChatReady: () => true,
      writeToSession() {}, getNativeClaude: () => null, getNativeCodex: () => null },
    logger: quiet, sendToRenderer() {}, transcriptTap: tap, isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {} });
  const result = await dispatcher.dispatchGroupChatTurn(meeting.id, { userInput: '你好', recipientSids: ['sid-d'] });
  const outcome = (result.results || result.turn?.results || []).find(r => r.sid === 'sid-d');
  assert.ok(outcome, JSON.stringify(result).slice(0, 300));
  assert.equal(outcome.failure.action, 'resume_then_retry', '卡片按钮是「恢复后重发」（先恢复成员）');
  // 2) 用户仍点了「重新发送」：成员已转休眠、派发返回「没有在线成员」→ 如实回 ok:false。
  answers.enabled = () => true;
  const orch = { state: { currentTurn: 1, pendingPrompts: {}, messages: [{ role: 'user', turnNum: 1, content: '你好' },
    { role: 'assistant', sid: 'sid-d', turnNum: 1, status: 'errored', failure: { code: 'send_not_sent', action: 'resend' } }] } };
  const ipc = new Map();
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (key, fn) => ipc.set(key, fn), on() {} }, {
    dispatchGroupChatTurn: async () => ({ status: 'no_subs', reason: '当前没有在线成员，消息未发出。请唤醒成员后重发。', turnNum: null }),
    getHubDataDir: () => dataDir, getActiveWatchers: () => new Map(), groupchat: { getOrchestrator: () => orch }, groupChatWatcher: {}, logger: quiet,
    meetingManager: { getMeeting: () => meeting }, roomHasCard: () => false, sendToRenderer() {}, sessionManager: { getSession: () => undefined }, transcriptTap: tap,
  });
  const r = await ipc.get('groupchat:resend-member')({}, { meetingId: meeting.id, sid: 'sid-d', turnNum: 1 });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.reason, /没有在线成员/);
});

test('#917 ProbeC 换新会话后，旧进程迟到写进旧事件日志的 ready 不会把新进程判成已启动', { timeout: 20000 }, async t => {
  const h = await memberSession(t, { acpSid: 'sid-C' });
  const ready = h.native.start(); ready.catch(() => {});
  const oldLog = h.native.log;
  h.native.observe({ type: 'ready' });
  h.spawned[0].data(NOT_FOUND.replace(/sid-A/g, 'sid-C'));
  for (let i = 0; i < 200 && h.spawned.length < 2; i++) await wait(5);
  assert.equal(h.spawned.length, 2);
  assert.notEqual(h.native.log, oldLog, '新进程用新的事件日志');
  assert.equal(h.spawned[1].env.AI_HUB_DSH_EVENT_LOG, h.native.log);
  fs.appendFileSync(oldLog, JSON.stringify({ type: 'ready' }) + '\n');
  await wait(400);
  assert.equal(h.native.bootReady, false, '旧进程迟到的 ready 不算新进程的');
  fs.appendFileSync(h.native.log, JSON.stringify({ type: 'ready' }) + '\n');
  for (let i = 0; i < 100 && !h.native.bootReady; i++) await wait(10);
  assert.equal(h.native.bootReady, true, '新日志里的 ready 照常生效');
});

test('#924 输入框在 bound 之前就画出来、bound 晚到（动画已把它挤出 32 KB 窗口）：照样就绪，不干等 55 秒', { timeout: 20000 }, async t => {
  const h = await memberSession(t, { acpSid: null, extra: { readyQuietMaxMs: 300 } });
  let readyAt = 0;
  const ready = h.native.start().then(() => { readyAt = Date.now(); });
  ready.catch(() => {});
  h.native.observe({ type: 'ready' });
  // 输入框跨两块到达
  h.spawned[0].data('\x1b[2J\x1b[H 说点');
  h.spawned[0].data('什么 ❯ ');
  const frame = ('\x1b[38;5;33m▀▀▀▀▄ ▄▄▀▀▀\x1b[0m\r\n').repeat(200);
  for (let i = 0; i < 12; i++) h.spawned[0].data(frame);
  assert.ok(!/说点什么/.test(h.native.output), 'bound 之前输入框已被挤出窗口');
  const spinner = setInterval(() => h.spawned[0].data(frame), 20);
  t.after(() => clearInterval(spinner));
  const dir = path.join(h.home, '.dsh-tui', 'inject');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify([{ pid: h.spawned[0].pid, sessionId: 'sid-B', cwd: h.cwd }]));
  h.native.observe({ type: 'bound', sessionId: 'sid-B', cwd: h.cwd, events: [], status: 'idle' });
  await Promise.race([ready, wait(4000)]);
  clearInterval(spinner);
  assert.ok(readyAt > 0, '输入框画出来过：bound 晚到也照样就绪');
  assert.equal(h.native.runtime.connection, 'connected');
});
