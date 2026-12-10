'use strict';
// #928 / 负责人 #1419（m20 复审 E5）：群聊停止时只给 CodeAgent 终端按 Esc，CodeAgent 被 Esc 打断后往往不发收尾钩子，
// 真实 SessionManager 的回合标记（agentTurnActive）一直留在 true；带残留草稿的屏幕判不出空闲（unknown），
// 清残留时两次 Esc 被当成「会打断正在跑的回合」而跳过，停止后放回的整段提示（光标在最前面）又清不掉。
// 现在停止时把已按 Esc 的终端成员记成「中止」；这里走真实 SessionManager + 真实群聊派发的停止 + 真实输入守卫。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const gc = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const { SessionManager } = require('../core/session-manager');
const { createCodeAgentInputGuard } = require('../core/codeagent-input-guard');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await sleep(25); } };
const box = rows => [
  '      ╭────────────────────────────────────────────────────────────────────╮     ',
  ...rows.map(row => `      │ ${row.padEnd(66)} │     `),
  '      │ Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto          @  ✲  ↵  ▷   │     ',
  '      ╰────────────────────────────────────────────────────────────────────╯     ',
];

test('#1419 开工 → 群聊停止（只按 Esc、没有收尾钩子）→ 40 行残留光标在最前面：回合标记已收、清残留按两次 Esc 清空，发送放行', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-stop-turn-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const sid = 'ca-leader';
  const info = { id: sid, kind: 'codeagent', agentRuntime: 'pty', codeagentRunMode: 'pty', status: 'idle', permissionMode: 'bypassPermissions' };
  const meeting = { id: 'room-stop', groupChat: true, subSessions: [sid], participants: [0], slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] };

  // 真实 SessionManager：回合标记、写终端都走它自己的方法
  const sm = new SessionManager();
  const writes = [];
  sm.sessions.set(sid, { info, pty: { write: d => writes.push(d) }, pendingTimers: [], lastOutputAt: Date.now(), lastInputAt: 0, agentTurnActive: false, confirmedExit: false });
  sm.writeToSession = (_id, data) => { writes.push(data); };
  Object.assign(sm, { getSession: () => info, getNativeSession: () => null, getNativeCodex: () => null, getNativeClaude: () => null,
    getGroupChatReady: () => true, getSessionBuffer: () => '', getGroupChatLastActivity: () => 0 });

  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, clearLastTokens() {}, getLastTokens() {}, getStreamingText: () => [], getStreamingBlocks: () => [] });
  const orch = new gc._private.GroupChatOrchestrator(dataDir, meeting.id);
  const dispatcher = createGroupChatDispatcher({
    sessionManager: sm, transcriptTap: tap, groupchat: { ...gc, getOrchestrator: () => orch },
    getHubDataDir: () => dataDir, meetingManager: { getMeeting: () => meeting, getAllMeetings: () => [meeting] }, isCodexBaseKind: () => false,
    maybeAutoTitleMeetingFromPrompt() {}, logger: { warn() {}, log() {}, error() {} }, sendToRenderer() {},
    getPtyInputWaiting: () => null, clearPtyInputWaiting() {},
  });
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', () => Promise.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'fixture' }));

  // 1. 派发：成员开工（真机由 UserPromptSubmit 钩子记开工）
  const turn = dispatcher.dispatchGroupChatTurn(meeting.id, { userInput: '请按 8 步做这件事' });
  await until(() => dispatcher.getActiveWatchers().has(sid));
  sm.noteAgentTurnStarted(sid, { startedAt: Date.now(), signalSource: 'claude-user-prompt-submit' });
  assert.equal(sm.isAgentTurnActive(sid), true);

  // 2. 用户点「停止」：群聊给终端按 Esc；CodeAgent 不发收尾钩子
  dispatcher.interruptMeetingTurn(meeting.id);
  await turn;
  assert.ok(writes.includes('\x1b'), '停止时按了 Esc');
  assert.equal(sm.isAgentTurnActive(sid), false, '停止后回合标记已收（不再卡在「在跑」）');

  // 3. 终端已停，输入框放回 40 行整段提示、光标在最前面：Ctrl+U / 退格删不动，连按两次 Esc 整框清空
  let lines = ['## 规则', '- 这里是AI群聊，你是成员 1', ...Array.from({ length: 38 }, (_, i) => `任务第 ${i + 1} 行`)];
  let escPending = false;
  writes.length = 0;
  sm.writeToSession = (_id, data) => {
    writes.push(data);
    for (const ch of String(data)) {
      if (ch === '\x1b') { if (escPending) { lines = ['']; escPending = false; } else escPending = true; }
      else escPending = false;
    }
  };
  let clock = 0;
  const guard = createCodeAgentInputGuard(sm, {
    openScreen: async () => ({ lines: async () => box(['> ' + lines[0], ...lines.slice(1, 10)]), dispose() {} }),
    sleep: async ms => { clock += ms; }, now: () => Date.now() + clock, diagnose: () => {},
  });
  const result = await guard.check(sid);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(writes, ['\x1b', '\x1b'], '按了两次 Esc 清空');
  assert.equal(lines.join(''), '');
});
