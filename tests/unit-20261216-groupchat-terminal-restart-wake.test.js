'use strict';
// #827（2026-12-16）：Hub 重启后休眠的「终端」群成员（Codex / Claude / Gemini 走终端、DSH 开关关时按终端恢复），
// 用户群发或点名它时先唤醒再派发——以前只唤醒卡片和结构化成员，终端成员这条话直接落成「当前没有在线成员，消息未发出」。
// 会话记录按真实落盘再读回（core/session-store，同 main.js 的 loadMeta），字段形态取自真实终端成员记录（kind + agentRuntime:'pty'）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-827-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
const sessionStore = require('../core/session-store');
const tierWake = require('../main/groupchat/tier-member-wake');

const TERMINAL = {
  codex: { kind: 'codex', runtimeBackend: null, agentRuntime: 'pty' },
  claude: { kind: 'claude', runtimeBackend: null, agentRuntime: 'pty' },
  gemini: { kind: 'gemini', runtimeBackend: null, agentRuntime: 'pty' },
  // 结构化记录但已接管到终端
  codexTakeover: { kind: 'codex', runtimeBackend: null, agentRuntime: 'pty', channel: 'pty', channelPrimary: 'structured' },
};

let seq = 0;
function rig(meta, { reason = 'shutdown-cancelled', awakeA = true } = {}) {
  const resumed = [], events = [];
  const live = new Map(awakeA ? [['sa', { status: 'idle' }]] : []);
  const meeting = { id: 'g827', groupChat: true, status: 'idle', subSessions: ['sa', 'sb'], participants: [0, 1], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }] };
  const wake = tierWake.createTierMemberWake({
    isEnabled: () => false, logger: { log() {}, warn() {} }, timeoutMs: 50, getConfig: () => ({}),
    getSession: sid => live.get(sid) || null,
    loadMeta: sid => {
      if (sid === 'sa' && awakeA) return null;
      const id = 'r827-' + (++seq);
      sessionStore.saveSessionFile(id, { hubId: id, title: sid === 'sb' ? '成员B' : '成员A', meetingId: 'g827', status: 'dormant', suspendReason: reason, groupChatMember: true, ...meta });
      return sessionStore.loadSessionFile(id, { strict: true });
    },
    resumeSession: async m => { resumed.push(m.meetingId); live.set(m.hubId, { status: 'starting' }); return true; },
    emit: (channel, payload) => events.push(payload),
  });
  const awake = awakeA ? [{ sid: 'sa', index: 0, memberId: 'm1', displayName: '成员A', aliases: ['m1', '成员A'] }] : [];
  return { prepare: args => wake.prepareTurn(meeting, { awakeMembers: awake, ...args }), resumed, events };
}

for (const [label, meta] of Object.entries(TERMINAL)) {
  test(`#827 ${label} 终端成员：Hub 重启休眠后，群发先唤醒再派发（横幅「正在唤醒 1 位成员…」）`, async () => {
    for (const reason of ['shutdown-cancelled', 'process-exit', '']) {
      const r = rig(meta, { reason });
      const out = await r.prepare({ userInput: '大家好' });
      assert.ok(out && out.woke === 1, `${reason || '无原因'}：应唤醒 1 位，实际 ${JSON.stringify(out)}`);
      assert.deepEqual(r.resumed, ['g827'], '唤醒时带上群聊编号');
      assert.deepEqual(tierWake.bannerText(r.events[0]), { level: 'info', text: '正在唤醒 1 位成员…' });
    }
  });
}

test('#827 全员都是重启休眠的终端成员：群发不再整条落空，两位都唤醒', async () => {
  const r = rig(TERMINAL.codex, { awakeA: false });
  const out = await r.prepare({ userInput: '大家看看这个' });
  assert.ok(out && !out.abort && out.woke === 2, JSON.stringify(out));
});

test('#827 点名才唤醒被点到的；手动休眠的终端成员不顺手叫醒', async () => {
  const named = rig(TERMINAL.codex);
  await named.prepare({ recipientSids: ['sb'], userInput: '你来' });
  assert.equal(named.resumed.length, 1, '点名它：唤醒');
  const other = rig(TERMINAL.codex);
  assert.equal(await other.prepare({ recipientSids: ['sa'], userInput: '只问A' }), null, '没点到它就不唤醒');
  const manual = rig(TERMINAL.codex, { reason: 'user-suspend' });
  assert.equal(await manual.prepare({ userInput: '大家好' }), null, '手动休眠：档位关时不唤醒');
  assert.deepEqual(manual.resumed, []);
});

test.after(() => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ } });
