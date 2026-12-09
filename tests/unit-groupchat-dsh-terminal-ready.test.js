'use strict';
// 负责人 #799 / #807 / #843（真机 YG0 S31）：群聊里走终端的 DSH 成员，Hub 重启后被拉起，第一条群消息在终端还没就绪时贴进去被吞、
// 撞上一个 Hub 的写锁时干等 150 秒，卡片静等没有任何提示。
// 生产里这类成员是 DshCliSession（isCliProvider），群聊派发经 getNativeSession 直接走 native.send()，
// 所以修在 core/dsh-cli-session.js：群聊终端（groupTerminal）也做首句保护（画面静止）和撞写锁快败；启动失败按「没发出」退回。
// 这里用真实 DshCliSession（只把 node-pty 换成假 PTY），经真实 group-chat-watcher.sendToPty 发，不强传 requireReady。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ptyHost = require('../core/pty-host');
const { DshCliSession } = require('../core/dsh-cli-session');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let nextPid = 3_950_000;

class FakePty {
  constructor() { this.pid = nextPid++; this.dataCbs = []; this.exitCbs = []; this.writes = []; }
  onData(cb) { this.dataCbs.push(cb); return { dispose: () => {} }; }
  onExit(cb) { this.exitCbs.push(cb); return { dispose: () => {} }; }
  write(data) { this.writes.push(data); }
  resize() {}
  kill() { setTimeout(() => this.exit({ exitCode: 1 }), 5); }
  data(text) { for (const cb of this.dataCbs) cb(text); }
  exit(info) { if (this.exited) return; this.exited = true; for (const cb of this.exitCbs) cb(info); }
}

// 群聊成员的 DSH 终端：和 core/session-manager.js 一样，按 opts.meetingId 带 groupTerminal:true，不是结构化交接（managed）。
function harness(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-group-term-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-group-cwd-'));
  const original = ptyHost.spawnPty;
  const pty = new FakePty();
  ptyHost.spawnPty = () => pty;
  const session = new DshCliSession({ id: 'd1', kind: 'deepseek-acp', home, cwd, resumeId: 'sid-A',
    launch: { command: 'x', args: [], env: {} }, groupTerminal: true, watchdogTickMs: 20, ...extra });
  session.on('action-error', () => {});
  const sessionManager = Object.assign(new EventEmitter(), {
    sessions: new Map(),
    getNativeSession: id => (id === 'd1' ? session : null),
    getSession: () => ({ id: 'd1', kind: 'deepseek-acp', runtimeBackend: 'acp', meetingId: 'm1', status: 'idle' }),
    getSessionBuffer: () => '', getGroupChatReady: () => false, setGroupChatReady() {}, getGroupChatLastActivity: () => 0,
    writeToSession: () => { throw new Error('群聊 DSH 终端不该走 PTY 粘贴'); },
  });
  const watcher = require('../core/group-chat-watcher');
  watcher.init({ sessionManager, transcriptTap: null });
  t.after(() => {
    ptyHost.spawnPty = original;
    try { session.kill(); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const servers = sessionId => {
    const file = path.join(home, '.dsh-tui', 'inject', 'servers.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([{ pid: pty.pid, sessionId, cwd }]));
  };
  const bound = (sessionId = 'sid-A') => session.observe({ type: 'bound', sessionId, cwd, events: [], status: 'idle' });
  // 生产里 DshCliSession 在会话创建时就 start()；群聊派发随后 send()。
  const ready = session.start(); ready.catch(() => {});
  const send = () => watcher.sendToPty('d1', '大家好', 'deepseek-acp', { metadata: { attemptId: 'a1', meetingId: 'm1' } }).then(r => ({ r }), e => ({ e }));
  return { session, pty, servers, bound, ready, send };
}
async function spawned(session) {
  for (let i = 0; i < 400 && !session.pty; i++) await wait(5);
  assert.ok(session.pty, '假 PTY 已起');
}

test('#843 开场动画吞字：三个就绪信号到齐但画面还在刷，群聊首句不打进终端，画面静止后才就绪', { timeout: 20000 }, async t => {
  const h = harness(t, { readyQuietMs: 200 });
  await spawned(h.session);
  const pending = h.send();
  h.session.observe({ type: 'ready' });
  h.servers('sid-A');
  h.pty.data('说点什么 ❯');
  h.bound();
  let readyAt = 0, lastData = 0;
  h.ready.then(() => { readyAt = Date.now(); }, () => {});
  for (let i = 0; i < 8; i++) { await wait(30); h.pty.data('探'); lastData = Date.now(); }
  assert.equal(readyAt, 0, '动画还在刷时不就绪');
  assert.equal(h.pty.writes.length, 0, '动画还在刷时一个字都没打进终端');
  await h.ready;
  assert.ok(readyAt - lastData >= 180, `静止 ${readyAt - lastData} ms 后才就绪`);
  h.session.kill();
  await pending;
});

test('#843 撞写锁（上一个 Hub 的写入句柄没放）：立刻按「没发出」退回，不干等 150 秒', { timeout: 20000 }, async t => {
  const h = harness(t);
  await spawned(h.session);
  const pending = h.send();
  const at = Date.now();
  h.session.observe({ type: 'ready' });
  h.pty.data('dsh-tui startup failed: dsh-tui: cannot resume session "sid-A": session "sid-A" is already owned by an active write handle\r\n');
  const { e } = await pending;
  assert.ok(e, '不能当成发出');
  assert.equal(e.notSent, true);
  assert.equal(e.code, 'cli-not-ready');
  assert.equal(e.launchCode, 'DSH_LOCK_BUSY');
  assert.match(e.message, /写入锁.*消息未发出/);
  assert.ok(Date.now() - at < 2000, `${Date.now() - at} ms 内退回`);
  assert.equal(h.pty.writes.length, 0);
});

test('#843 启动超时：按「没发出」退回，带原因和重发；卡片收尾是「这条没有发出」+ 重新发送，不自动重试', { timeout: 20000 }, async t => {
  const prev = process.env.AI_HUB_DSH_START_TIMEOUT_MS;
  process.env.AI_HUB_DSH_START_TIMEOUT_MS = '300';
  t.after(() => { if (prev === undefined) delete process.env.AI_HUB_DSH_START_TIMEOUT_MS; else process.env.AI_HUB_DSH_START_TIMEOUT_MS = prev; });
  const h = harness(t);
  await spawned(h.session);
  h.pty.data('loading plugins…');
  const { e } = await h.send();
  assert.ok(e, '不能当成发出');
  assert.equal(e.notSent, true);
  assert.equal(e.code, 'cli-not-ready');
  assert.match(e.message, /DSH 终端没能启动好（DSH 启动 0 秒还没就绪.*消息未发出；可点「打开 CLI」看一眼，再重发这条/);
  assert.equal(h.pty.writes.length, 0);
  const f = require('../core/groupchat-attempt-protocol').classifyProviderFailure({ code: e.code, notSent: true, reason: e.message, force: true });
  assert.equal(f.summary, '这条没有发出');
  assert.equal(f.action, 'resend');
  assert.equal(f.autoRetry, false);
  assert.equal(f.detail, e.message);
});

test('#843 群聊成员的 DSH 终端都带 groupTerminal（含 Hub 重启后恢复）；非群聊、结构化交接不受影响', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /: isDshCli\s*\n\s*\? new \(require\('\.\/dsh-cli-session'\)\.DshCliSession\)\(\{\.\.\.require[\s\S]{0,400}\.\.\.\(opts\.meetingId \? \{groupTerminal:true\} : \{\}\)\}\)/);
  const plain = new DshCliSession({ id: 'x', kind: 'deepseek-acp', home: fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plain-')), cwd: os.tmpdir(), launch: {} });
  assert.equal(plain.launchGuarded, false, '普通 DSH 终端行为不变');
  assert.equal(plain.composerQuiet(), true);
});

test('#843 DSH 终端成员（DshCliSession，isCliProvider）贴进去 30 秒还没结束先提示；其余终端成员仍按 90 秒', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'groupchat', 'dispatcher.js'), 'utf8');
  assert.match(src, /const DSH_TERMINAL_SOFT_ALERT_MS = 30 \* 1000;/);
  assert.match(src, /\(!native \|\| native\.isCliProvider\) && \/\^deepseek-acp\(\?:-resume\)\?\$\/\.test\(String\(waitKind\)\) \? \{ softAlertT1Ms: DSH_TERMINAL_SOFT_ALERT_MS \}/);
});
