'use strict';
// 2026-12-30：早期建的群没存成员种类，模型下架后「详细配置」打不开、换不了模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-member-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir; process.env.AI_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄晚释放 */ } });
const sessionStore = require('../core/session-store');
const { MeetingRoomManager } = require('../core/meeting-room');
const { registerMeetingCreateIpc } = require('../main/ipc/meeting-create-handlers');
const RETIRED = 'MiniMax-M2.7', NEXT = 'GLM-5.2-WX-Auto';

test('休眠成员：没存种类也能保存新模型，恢复时用新模型；种类对不上仍拒绝', async () => {
  sessionStore.saveSessionFile('s1', { hubId: 's1', kind: 'codeagent-resume', title: '老成员', fixedModel: RETIRED, currentModel: { id: RETIRED, displayName: RETIRED }, meetingId: 'g', ccSessionId: 'cc-1' });
  const manager = new MeetingRoomManager(), handlers = new Map();
  manager.restoreMeeting({ id: 'g', title: '老群', groupChat: true, subSessions: ['s1', 'gone'], participants: [0, 1] });
  registerMeetingCreateIpc({ handle: (n, fn) => handlers.set(n, fn) }, { meetingManager: manager, sessionManager: { getSession: () => null }, getHubDataDir: () => dataDir, sendToRenderer() {} });
  const save = (index, kind) => handlers.get('meeting-member:update-spec')({}, { meetingId: 'g', index, spec: { kind, model: NEXT }, changed: ['model'] });
  assert.equal((await save(0, 'claude')).ok, false);
  assert.equal((await handlers.get('meeting-member:edit-info')({}, { meetingId: 'g', index: 0 })).codeagentTerminal, true);
  const r = await save(0, 'codeagent');
  assert.equal(r.ok, true, r.message);
  assert.deepEqual([r.spec.kind, r.spec.model, r.spec.memberId], ['codeagent', NEXT, 'm1']);
  assert.equal(sessionStore.loadSessionFile('s1').pendingModel.id, NEXT);
  assert.equal((await save(1, 'codeagent')).ok, false, '会话已丢失的成员没有可改的配置');
});

test('界面：老群成员的详细配置能打开，显示它现在记着的模型', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-create-modal.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('async function _editMemberDetail('), body = src.slice(at, src.indexOf('\n}\n', at) + 2);
  const edit = (sessions, live = []) => {
    let opened = null;
    const fn = new Function('window', 'ipcRenderer', 'sessions', 'require', '_normalizeSlotSpec', '_memberDetailModal', '_memberLabel', body + '\nreturn _editMemberDetail;')(
      { WorkspaceController: { loadSessionDefaults: async () => {} } }, { invoke: async n => (n === 'get-sessions' ? live : null) }, sessions,
      () => ({ editEffortFlags: () => ({}), liveCardRunMode: () => '' }), s => ({ ...s }), () => ({ open: o => { opened = o; return o; } }), k => k);
    return async (meeting, index) => { await fn(meeting, index); return opened; };
  };
  const old = { id: 'g', subSessions: ['s1', 'gone'], slotSpecs: [{ memberId: 'm1' }, { memberId: 'm2' }] };
  const listed = new Map([['s1', { id: 's1', kind: 'codeagent-resume', status: 'dormant', currentModel: { id: RETIRED } }]]);
  const r = await edit(listed)(old, 0);
  assert.equal(r.kind, 'codeagent');
  assert.equal(r.spec.model, RETIRED);
  await assert.rejects(edit(listed)(old, 1), /找不到这位成员的配置/);
  // 规格里存了种类的成员照旧：休眠时用规格里的模型。
  const fresh = { ...old, slotSpecs: [{ memberId: 'm1', kind: 'codeagent', model: NEXT }] };
  assert.equal((await edit(listed)(fresh, 0)).spec.model, NEXT);
});
