'use strict';
// 会议伴侣卡片会话返工 r2（复核 R1b）：
// P1-1 会议卡片标记 meetingLane 全链落盘：公开形状 → 渲染层漏带时主进程回填 → 会话文件 → 恢复参数 → 附图层行为一致；改回终端即不再带。
// P1-3 卡片正改建终端时，会议带图的消息（noServeFallbackRetry）不等改建后用原文发进终端，原样交回 SERVE_FALLBACK_HANDOVER。
// 全部为合成数据。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-card-persist-'));
process.env.CLAUDE_HUB_DATA_DIR = root;
process.env.AI_HUB_DATA_DIR = root;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const HUB = 'cccccccc-1111-4111-8111-000000000003';
const NATIVE = 'dddddddd-2222-4222-8222-000000000004';
const imageModelOf = options => Object.getOwnPropertyDescriptor(require('../core/codeagent-serve-session').CodeAgentServeSession.prototype, 'imageModel')
  .get.call({ options, currentModel: 'text-only-model' });

function persist(list, authoritative) {
  const persistence = require('../main/ipc/persistence-handlers');
  let saved = null, lastSessions = [];
  persistence.handlePersistSessions(list, [], {
    sessionManager: { getSession: id => (id === HUB ? authoritative : undefined), _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    getLiveSession: () => null,
    getLastPersistedSessions: () => lastSessions, setLastPersistedSessions: v => { lastSessions = v; },
    getLastPersistedSessionIds: () => new Set(), setLastPersistedSessionIds() {},
    getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
    getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
    sessionStore: { markDirty: (_id, value) => { saved = value; } }, stateStore: { save() {} },
  });
  return saved;
}

test('会议卡片标记：保存 → 恢复后仍在，附图层仍按会议会话放开（复核 R1b P1-1）', async () => {
  const cwd = path.join(root, 'meeting-x'); fs.mkdirSync(cwd, { recursive: true });
  const { SessionManager } = require('../core/session-manager');
  const info = { id: HUB, kind: 'codeagent', cwd, title: '会议理解 · 例会', status: 'idle', purpose: 'company-assistant', runtimeBackend: 'acp',
    codeagentRunMode: 'serve', codeagentLiteFeature: true, meetingLane: 'job', ccSessionId: NATIVE, acpSid: NATIVE };
  const pub = SessionManager.prototype._toPublic.call(Object.create(SessionManager.prototype), info);
  assert.equal(pub.meetingLane, 'job');
  // 渲染层落盘行不带 meetingLane：主进程权威回填
  const saved = persist([{ hubId: HUB, kind: 'codeagent', cwd, title: info.title, purpose: 'company-assistant', ccSessionId: NATIVE, codeagentRunMode: 'serve' }], pub);
  assert.equal(saved.meetingLane, 'job', '主进程回填会议标记');
  const store = require('../core/session-store');
  store.saveSessionFile(HUB, { ...saved, updatedAt: Date.now() });
  const loaded = store.loadSessionFile(HUB, { strict: true });
  assert.equal(loaded.meetingLane, 'job', '会话文件里有会议标记');
  assert.equal(require('../core/session-capabilities').buildSessionResumeMeta(loaded).meetingLane, 'job', '重启用的恢复元数据也带');
  // 恢复参数
  const calls = [];
  const manager = { sessions: new Map(), getSession: () => null, getAllSessions: () => [], getNativeSession: () => null,
    createSession(kind, opts) { calls.push({ kind, opts }); return { id: opts.id || HUB, kind, cwd: opts.cwd, status: 'idle' }; } };
  const resume = require('../main/ipc/resume-session-handlers').createResumeSessionHandler({
    fs, os, path, getHookPort: () => 0, getHubDataDir: () => root, sessionManager: manager,
    isClaudeFamily: kind => /^codeagent(?:-resume)?$/.test(kind), isCodexBaseKind: () => false,
    findTranscriptByCCSessionId: () => null, meetingManager: { getAllMeetings: () => [] }, registerSessionForTap() {}, sendToRenderer() {}, slotIds: [],
  });
  await resume({ hubId: HUB }, { skipLaunchAuth: true });
  const last = calls.at(-1);
  assert.ok(last, '恢复时建了会话');
  assert.equal(last.opts.codeagentRunMode, 'serve');
  assert.equal(last.opts.meetingLane, 'job', '恢复参数带会议标记（session-manager 据此传给卡片附图层）');
  // 附图层：恢复前后行为一致——会议会话不按主模型名单拦图；没有标记的普通会话照旧按主模型判。
  assert.equal(imageModelOf({ meetingLane: last.opts.meetingLane }), '');
  assert.equal(imageModelOf({}), 'text-only-model');
});

test('改回终端后不再带会议标记：会话文件不落、渲染层残留不落盘', () => {
  const store = require('../core/session-store');
  const cwd = path.join(root, 'meeting-y'); fs.mkdirSync(cwd, { recursive: true });
  store.saveSessionFile(HUB, { hubId: HUB, kind: 'codeagent', cwd, codeagentRunMode: 'pty', meetingLane: 'job', updatedAt: Date.now() });
  assert.equal(store.loadSessionFile(HUB, { strict: true }).meetingLane, undefined, '终端会话不落会议标记');
  const saved = persist([{ hubId: HUB, kind: 'codeagent', cwd, title: 't', meetingLane: 'job' }], { id: HUB, kind: 'codeagent', cwd, codeagentRunMode: 'pty' });
  assert.equal(saved.meetingLane, undefined, '主进程已没有标记时不落渲染层残留');
  assert.equal(require('../core/session-capabilities').buildSessionResumeMeta({ id: HUB, kind: 'codeagent', codeagentRunMode: 'pty', meetingLane: 'job' }).meetingLane, undefined);
  // 改回终端的元数据补丁与失败改回：清掉、能还原
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(src, /fallbackMeta = \{ codeagentRunMode: 'pty', codeagentLiteFeature: false, codeagentMemberCard: false, meetingLane: null,/);
  assert.match(src, /restoreOf = info => \(\{[^\n]*meetingLane: info\?\.meetingLane \|\| null \}\)/);
  assert.match(src, /for \(const key of \['codeagentLiteFeature', 'codeagentMemberCard', 'meetingLane',/);
});

test('卡片正改建终端：会议带图消息直接交回 SERVE_FALLBACK_HANDOVER，不等改建、不发原文；普通消息照旧等改建（复核 R1b P1-3）', async () => {
  const groupChatWatcher = require('../core/group-chat-watcher');
  const original = groupChatWatcher.sendToPty;
  const sends = [];
  groupChatWatcher.sendToPty = async (...args) => { sends.push(args); return { ok: true, sendStatus: 'ok' }; };
  const manager = new EventEmitter();
  let pending = true, waited = 0;
  manager.getSession = id => (id === 's1' ? { kind: 'claude', agentRuntime: 'pty' } : null);
  manager.serveFallbackPending = () => pending;
  manager.waitServeFallback = async () => { waited++; pending = false; return true; };
  manager.isAgentTurnActive = () => false;
  manager.getSessionProcessToken = () => 'pty-1';
  manager.getSessionBuffer = () => '';
  const handlers = new Map();
  const reg = require('../main/ipc/prompt-submit-handlers').registerPromptSubmitIpc({ handle: (n, fn) => handlers.set(n, fn) }, {
    sessionManager: manager, sendToRenderer() {}, logger: { warn() {}, log() {} }, busyQueuedOptions: { autoStart: false },
  });
  try {
    const att = [{ type: 'localImage', path: 'D:/x/page-1.jpg' }];
    const got = await reg.submitPrompt(null, { sessionId: 's1', text: '本消息附了截图', clientSubmissionId: 'm1', attachments: att, noServeFallbackRetry: true });
    assert.equal(got.code, 'SERVE_FALLBACK_HANDOVER'); assert.equal(got.notSent, true);
    const direct = await handlers.get('session:send-prompt')(null, { sessionId: 's1', text: '本消息附了截图', clientSubmissionId: 'm2', attachments: att, noServeFallbackRetry: true });
    assert.equal(direct.code, 'SERVE_FALLBACK_HANDOVER');
    assert.equal(waited, 0, '不替会议等改建'); assert.equal(sends.length, 0, '带图原文没发出');
    const plain = await handlers.get('session:send-prompt')(null, { sessionId: 's1', text: '普通消息', clientSubmissionId: 'p1' });
    assert.equal(waited, 1, '普通消息照旧先等改建'); assert.notEqual(plain.code, 'SERVE_FALLBACK_HANDOVER'); assert.equal(sends.length, 1);
  } finally { groupChatWatcher.sendToPty = original; reg.dispose(); }
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js'), 'utf8');
  assert.match(src, /noServeFallbackRetry === true && request\.memoryIndex !== true\) options = \{ \.\.\.options, serveFallbackOuterRetry: true, serveFallbackNoResend: true \}/);
});

test('已过入口检查、发送当口才开始改建：会议带图消息在 sendToPty 交回，不等改建后用原文发进终端；其他消息照旧补投', async () => {
  const watcher = require('../core/group-chat-watcher');
  let waited = 0;
  watcher.init({ sessionManager: { serveFallbackPending: () => true, waitServeFallback: async () => { waited++; return false; }, getSession: () => null, on() {}, removeListener() {} } });
  try {
    await assert.rejects(watcher.sendToPty('s1', '本消息附了截图', 'codeagent', { serveFallbackOuterRetry: true, serveFallbackNoResend: true }),
      e => e.code === 'SERVE_FALLBACK_HANDOVER' && e.notSent === true);
    assert.equal(waited, 0);
    const other = await watcher.sendToPty('s1', '群聊消息', 'codeagent', {});
    assert.equal(waited, 1, '非会议消息照旧等改建后补投'); assert.equal(other.notSent, true);
    assert.equal(watcher.serveFallbackRetryOptions({ serveFallbackNoResend: true, serveFallbackOuterRetry: true }).serveFallbackNoResend, undefined, '补投选项不带');
  } finally { watcher.init(null); }
});
