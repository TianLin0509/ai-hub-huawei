'use strict';
// 群聊成员「详细配置」（2026-12-06）：
// - 主进程 sanitizeMeetingSlot 的详细配置白名单、非法值拒绝、cardRunMode 只认 card / pty；
// - 不配置时成员创建参数与改版前逐字段一致；
// - 弹窗选项（WorkspaceController.memberLaunchFields）与启动中心对每种 AI 给出的选项一致（逐种比对）；
// - 弹窗读写往返不丢字段；已有成员改规格、立即重启带上新配置；
// - 群聊成员的权限模式：显式选了才生效，没选保持完全放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
// 会话文件一律写进临时数据目录，不碰本机 Hub 的数据。
process.env.CLAUDE_HUB_DATA_DIR = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'member-detail-data-'));
const handlers = require('../main/ipc/meeting-create-handlers.js');
const { sanitizeMeetingSlot, sessionOptionsForMeetingSlot, restartOverridesForSlot } = handlers;
const permissionModes = require('../core/permission-modes');
const detailModal = require('../renderer/member-detail-modal');

test('no detail: member launch options are field-for-field identical to before', () => {
  // 期望值取自改版前（f9c1c2d14）的 sessionOptionsForMeetingSlot 输出。
  const cases = [
    [{ index: 0, kind: 'claude', model: 'claude-opus-4-8', effort: 'high', mcpProfile: 'lean', fastMode: false, claudeProfile: 'p2', claudeAccountSwitchable: true },
      { model: 'claude-opus-4-8', effort: 'high', mcpProfile: 'lean', fastMode: false, cwd: 'D:/w' }],
    [{ index: 1, kind: 'codex', model: 'gpt-5.5', effort: 'xhigh', mcpProfile: 'none', codexSpeedTier: 'standard', contextMax: 1000000, codexProfile: 'c1', codexAccountPinned: true },
      { model: 'gpt-5.5', effort: 'xhigh', mcpProfile: 'none', codexSpeedTier: 'standard', contextMax: 1000000, cwd: 'D:/w' }],
    [{ index: 2, kind: 'codeagent', model: 'GLM-5.2-WX', effort: 'max', codeagentModelPick: true, followDefault: false },
      { model: 'GLM-5.2-WX', codeagentModelPick: true, effort: 'max', cwd: 'D:/w' }],
    [{ index: 3, kind: 'deepseek-acp', model: 'deepseek-v4.1-flash', deepseekRoute: 'api', effort: 'high' },
      { model: 'deepseek-v4.1-flash', deepseekRoute: 'api', cwd: 'D:/w' }],
    [{ index: 4, kind: 'gemini', model: 'gemini-3-pro', antigravityProfile: 'default' }, { model: 'gemini-3-pro', cwd: 'D:/w' }],
    [{ index: 5, kind: 'deepseek-claude', effort: 'max', mcpProfile: 'none', deepseekRoute: 'token-plan' }, { effort: 'max', mcpProfile: 'none', cwd: 'D:/w' }],
  ];
  for (const [slot, expected] of cases) {
    assert.deepEqual(sessionOptionsForMeetingSlot(slot, 'D:/w'), expected, slot.kind);
    assert.equal('detail' in sanitizeMeetingSlot(slot, slot.index), false, 'no detail key without a detail');
  }
  // 空 detail、全是非法值的 detail 都等于没配置。
  assert.deepEqual(sessionOptionsForMeetingSlot({ kind: 'claude', detail: {} }, 'D:/w'), { cwd: 'D:/w' });
  assert.deepEqual(sessionOptionsForMeetingSlot({ kind: 'claude', detail: { permissionMode: 'auto', codeagentRunMode: 'serve' } }, 'D:/w'), { cwd: 'D:/w' });
});

test('sanitizeMeetingSlot: detail whitelist per kind, illegal values rejected, remote never accepted', () => {
  const claude = sanitizeMeetingSlot({ kind: 'claude', detail: {
    permissionMode: 'plan', workspaceGuard: true, cardRunMode: 'card', claudeProfile: 'work-2', companyProxyPick: 'personal',
    cliApiProfileId: 'gw1', codeagentRunMode: 'pty', codexProfile: 'x', codeagentRemote: { host: 'h' }, codeagentRemoteRequired: true, evil: '--x',
  } }, 0);
  assert.deepEqual(claude.detail, { permissionMode: 'plan', workspaceGuard: true, claudeProfile: 'work-2', companyProxyPick: 'personal', cliApiProfileId: 'gw1' },
    'group Claude follows the structured channel: no old card run mode');
  assert.deepEqual(sanitizeMeetingSlot({ kind: 'deepseek-acp', detail: { cardRunMode: 'card', cliApiProfileId: 'gw1' } }).detail, { cardRunMode: 'card' }, 'DSH keeps card run mode; no CLI API profile');
  assert.deepEqual(sanitizeMeetingSlot({ kind: 'claude', detail: { permissionMode: 'auto' } }).detail, undefined, 'claude has no auto');
  assert.deepEqual(sanitizeMeetingSlot({ kind: 'codex', detail: { permissionMode: 'acceptEdits', codexProfile: 'c 1; rm' } }).detail, undefined);
  assert.deepEqual(sanitizeMeetingSlot({ kind: 'codex', detail: { permissionMode: 'default', workspaceGuard: true, codexProfile: 'c1' } }).detail,
    { codexProfile: 'c1' }, 'codex: guard unsupported; permission opens in the Codex phase');
  const ca = sanitizeMeetingSlot({ kind: 'codeagent', detail: { permissionMode: 'auto', codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123', workspaceGuard: true } });
  assert.deepEqual(ca.detail, { permissionMode: 'auto', workspaceGuard: true, codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123' });
  for (const bad of ['remote', 'serve ', 'PTY', '']) assert.equal(sanitizeMeetingSlot({ kind: 'codeagent', detail: { codeagentRunMode: bad } }).detail, undefined, bad);
  for (const bad of ['pool:', 'pool:a b', 'personal', 'pool:../x']) assert.equal(sanitizeMeetingSlot({ kind: 'codeagent', detail: { codeagentAccount: bad } }).detail, undefined, bad);
  assert.equal(sanitizeMeetingSlot({ kind: 'deepseek-acp', detail: { permissionMode: 'plan' } }).detail, undefined, 'DSH has no plan at launch');
  assert.deepEqual(sanitizeMeetingSlot({ kind: 'gemini', detail: { antigravityProfile: 'second', permissionMode: 'default' } }).detail, { antigravityProfile: 'second' });
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', detail: 'plan' }).detail, undefined);
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', detail: ['plan'] }).detail, undefined);
  // cardRunMode（B 线）：顶层也认，只认 card / pty，只给 Claude Code / DSH。
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', cardRunMode: 'card' }).cardRunMode, undefined, 'group Claude has no old card run mode');
  assert.equal(sanitizeMeetingSlot({ kind: 'deepseek-acp', cardRunMode: 'pty' }).cardRunMode, 'pty');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', cardRunMode: 'serve' }).cardRunMode, undefined);
  assert.equal(sanitizeMeetingSlot({ kind: 'codex', cardRunMode: 'card' }).cardRunMode, undefined);
});

test('detail becomes the same launch options as the launch center', () => {
  const opts = sessionOptionsForMeetingSlot({ kind: 'codeagent', model: 'GLM-5.2-WX', detail: { permissionMode: 'default', codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123', workspaceGuard: true } }, 'D:/w');
  assert.equal(opts.permissionMode, 'default');
  assert.equal(opts.memberPermissionMode, true, 'explicit marker lets session-manager keep it');
  assert.equal(opts.codeagentRunMode, 'pty');
  assert.equal(opts.codeagentAccount, 'pool');
  assert.equal(opts.codeagentPoolPick, 'abc123');
  assert.equal(opts.workspaceGuard, true);
  assert.deepEqual(opts.memberDetail, { permissionMode: 'default', workspaceGuard: true, codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123' });
  const auto = sessionOptionsForMeetingSlot({ kind: 'codeagent', detail: { codeagentAccount: 'pool' } }, 'D:/w');
  assert.equal(auto.codeagentAccount, 'pool');
  assert.equal('codeagentPoolPick' in auto, false);
  const codex = sessionOptionsForMeetingSlot({ kind: 'codex', detail: { codexProfile: 'c2' } }, 'D:/w');
  assert.deepEqual([codex.codexProfile, codex.codexAccountPinned, codex.codexAutoSwitch], ['c2', true, false]);
  const claude = sessionOptionsForMeetingSlot({ kind: 'claude', detail: { claudeProfile: 'p3', cardRunMode: 'card', companyProxyPick: 'abc123' } }, 'D:/w');
  assert.deepEqual([claude.claudeProfile, claude.claudeAccountSwitchable, claude.cardRunMode, claude.companyProxyPick], ['p3', true, undefined, 'abc123']);
  assert.equal(sessionOptionsForMeetingSlot({ kind: 'deepseek-acp', detail: { cardRunMode: 'card' } }, 'D:/w').cardRunMode, 'card');
});

function fakeMeetingManager(meeting) {
  return {
    meeting,
    getMeeting: id => (id === meeting.id ? { ...meeting, slotSpecs: meeting.slotSpecs && meeting.slotSpecs.slice() } : null),
    setSlotSpecs: (id, specs) => { meeting.slotSpecs = specs; },
    updateMeeting: (id, fields) => { if ('answerSource' in fields) meeting.answerSource = fields.answerSource; return meeting; },
  };
}
function registerWith(deps) {
  const handles = {};
  handlers.registerMeetingCreateIpc({ handle: (name, fn) => { handles[name] = fn; } }, deps);
  return handles;
}

test('existing member: only changed fields are written; restart carries them plus the detail; cleared items go back to default', async () => {
  const meeting = { id: 'm1', groupChat: true, subSessions: ['s1', 's2'], slotSpecs: [
    { memberId: 'm1', kind: 'claude', model: 'opus', effort: 'high', mcpProfile: 'lean', displayName: '甲' }, { memberId: 'm2', kind: 'codex', model: 'gpt-5.5' }] };
  const restarts = [];
  const sent = [];
  const metaPatches = [];
  const live = { s1: { id: 's1', kind: 'claude' }, s2: { id: 's2', kind: 'codex' } };
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: (...a) => sent.push(a),
    sessionManager: { getSession: sid => live[sid] || null, updateSessionMeta: (sid, patch) => metaPatches.push([sid, patch]) },
    restartSession: async (sid, overrides, options) => { restarts.push([sid, overrides, options]); return { ok: true }; } });
  // 用户只改了思考强度和权限：弹窗里显示的其他值（会话当前模型 sonnet 等）不写回，不覆盖。
  const saved = await handles['meeting-member:update-spec'](null, { meetingId: 'm1', index: 0, changed: ['effort'],
    spec: { kind: 'claude', model: 'sonnet', effort: 'medium', mcpProfile: 'none', fastMode: false, detail: { permissionMode: 'acceptEdits', workspaceGuard: true, junk: 1 } } });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.changed, ['effort']);
  assert.deepEqual(saved.restart, { kind: 'overrides' });
  assert.deepEqual(meeting.slotSpecs[0], { memberId: 'm1', kind: 'claude', model: 'opus', effort: 'medium', mcpProfile: 'lean',
    detail: { permissionMode: 'acceptEdits', workspaceGuard: true }, displayName: '甲' });
  assert.equal(sent.at(-1)[0], 'meeting-updated');
  assert.deepEqual(metaPatches.at(-1), ['s1', { effort: 'medium', permissionMode: 'acceptEdits', workspaceGuard: true, launchConfigPending: true }], 'no model / mcp / fast overwrite');
  const restarted = await handles['meeting-member:restart'](null, { meetingId: 'm1', index: 0, changed: ['effort'] });
  assert.equal(restarted.ok, true);
  assert.equal(restarts[0][0], 's1');
  assert.deepEqual(restarts[0][1], { effort: 'medium', permissionMode: 'acceptEdits', workspaceGuard: true, groupChatMember: true }, 'model is not pinned back to the old spec');
  assert.deepEqual(restarts[0][2], { relaunch: true, reason: 'member-detail' }, 'controlled cold restart');
  // 改了模型才带模型。
  await handles['meeting-member:update-spec'](null, { meetingId: 'm1', index: 0, changed: ['model'], spec: { kind: 'claude', model: 'sonnet', detail: { permissionMode: 'acceptEdits' } } });
  await handles['meeting-member:restart'](null, { meetingId: 'm1', index: 0, changed: ['model'] });
  assert.equal(restarts[1][1].model, 'sonnet');
  // 清空详细配置：权限显式回到完全放行、目录限制显式关掉，不沿用会话记录里的旧档。
  await handles['meeting-member:update-spec'](null, { meetingId: 'm1', index: 0, changed: [], spec: { kind: 'claude' } });
  assert.equal('detail' in meeting.slotSpecs[0], false);
  assert.deepEqual(metaPatches.at(-1), ['s1', { permissionMode: 'bypassPermissions', workspaceGuard: false, launchConfigPending: true }]);
  await handles['meeting-member:restart'](null, { meetingId: 'm1', index: 0, changed: [] });
  assert.deepEqual(restarts[2][1], { permissionMode: 'bypassPermissions', workspaceGuard: false, groupChatMember: true });
  // 不能借这个入口换 AI 种类；越界成员、关掉的群如实报错。
  assert.equal((await handles['meeting-member:update-spec'](null, { meetingId: 'm1', index: 1, spec: { kind: 'claude' } })).ok, false);
  assert.equal((await handles['meeting-member:update-spec'](null, { meetingId: 'm1', index: 5, spec: {} })).ok, false);
  assert.equal((await handles['meeting-member:update-spec'](null, { meetingId: 'nope', index: 0, spec: {} })).ok, false);
  // 重启失败把原因带回来（弹窗显示「重试重启」）。
  const sm = { getSession: sid => live[sid] || null };
  const failing = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {}, sessionManager: sm,
    restartSession: async () => ({ ok: false, message: '会话重启失败：旧进程迟迟未退出' }) });
  assert.deepEqual(await failing['meeting-member:restart'](null, { meetingId: 'm1', index: 0 }), { ok: false, message: '会话重启失败：旧进程迟迟未退出' });
  const noService = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {}, sessionManager: sm });
  assert.equal((await noService['meeting-member:restart'](null, { meetingId: 'm1', index: 0 })).ok, false);
});

test('existing member: restart path follows the backend — native says when it applies, ACP relaunches from the record, dormant patches the file', async () => {
  const meeting = { id: 'b1', groupChat: true, subSessions: ['n1', 'a1', 'd1'], slotSpecs: [
    { memberId: 'm1', kind: 'claude' }, { memberId: 'm2', kind: 'codeagent' }, { memberId: 'm3', kind: 'claude', effort: 'high' }] };
  const calls = [];
  const sessions = { n1: { id: 'n1', kind: 'claude', runtimeBackend: 'claude-stream-json' }, a1: { id: 'a1', kind: 'codeagent', runtimeBackend: 'acp' } };
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: sid => sessions[sid] || null, updateSessionMeta: () => {} },
    restartSession: async (...args) => { calls.push(args); return { ok: true }; } });
  // 原生后端：保存时就告诉界面不给「立即重启」，重启也不去调（原地重连不换配置），不建议移出重加。
  const native = await handles['meeting-member:update-spec'](null, { meetingId: 'b1', index: 0, changed: [], spec: { kind: 'claude', detail: { permissionMode: 'plan' } } });
  assert.equal(native.restart.kind, 'native');
  const nativeRestart = await handles['meeting-member:restart'](null, { meetingId: 'b1', index: 0 });
  assert.equal(nativeRestart.unsupported, true);
  assert.doesNotMatch(nativeRestart.message, /移出|重新添加/);
  assert.equal(calls.length, 0);
  // ACP（CodeAgent 卡片）：不带覆盖参数（会被拒），按已同步的会话记录 relaunch；改了模型要说清楚模型不跟着变。
  await handles['meeting-member:update-spec'](null, { meetingId: 'b1', index: 1, changed: ['model'], spec: { kind: 'codeagent', model: 'GLM-5.2-WX', detail: { permissionMode: 'default' } } });
  const acp = await handles['meeting-member:restart'](null, { meetingId: 'b1', index: 1, changed: ['model'] });
  assert.deepEqual(calls[0], ['a1', null, { relaunch: true, reason: 'member-detail' }]);
  assert.match(acp.note, /模型/);
  // 已休眠：改会话文件，恢复时读到。
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-dormant-'));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    for (const key of Object.keys(require.cache)) if (/core[\\/]session-store\.js$/.test(key)) delete require.cache[key];
    const store = require('../core/session-store');
    store.saveSessionFile('d1', { hubId: 'd1', kind: 'claude', title: 'm3', effort: 'high', meetingId: 'b1' });
    const dormant = await handles['meeting-member:update-spec'](null, { meetingId: 'b1', index: 2, changed: ['effort'], spec: { kind: 'claude', effort: 'low', detail: { permissionMode: 'default' } } });
    assert.equal(dormant.restart.kind, 'dormant');
    const file = store.loadSessionFile('d1');
    assert.equal(file.effort, 'low');
    assert.equal(file.permissionMode, 'default');
    assert.equal((await handles['meeting-member:restart'](null, { meetingId: 'b1', index: 2 })).ok, true);
    assert.equal(calls.length, 1, 'dormant member is not restarted');
  } finally {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    for (const key of Object.keys(require.cache)) if (/core[\\/]session-store\.js$/.test(key)) delete require.cache[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart in a squad room does not add groupChatMember; Codex member permission stays closed this phase', async () => {
  const os = require('node:os');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-restart-'));
  try {
    fs.mkdirSync(path.join(dataDir, 'squad'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'squad', 'sq.json'), JSON.stringify({ enabled: true }));
    const meeting = { id: 'sq', groupChat: true, subSessions: ['x1', 'x2'], slotSpecs: [{ memberId: 'm1', kind: 'claude' }, { memberId: 'm2', kind: 'codex' }] };
    const calls = [];
    const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {}, getHubDataDir: () => dataDir, fs, path,
      sessionManager: { getSession: sid => ({ id: sid, kind: 'claude' }), updateSessionMeta: () => {} },
      restartSession: async (...args) => { calls.push(args); return { ok: true }; } });
    await handles['meeting-member:restart'](null, { meetingId: 'sq', index: 0 });
    assert.equal(calls[0][1]?.groupChatMember, undefined);
    // Codex：权限档不收、不写回默认值（本期按完全放行运行，不显示成已生效）。
    const codex = await handles['meeting-member:update-spec'](null, { meetingId: 'sq', index: 1, changed: [], spec: { kind: 'codex', detail: { permissionMode: 'default' } } });
    assert.equal(codex.spec.detail, undefined);
    assert.equal('permissionMode' in handlers.restartOverridesForSlot({ kind: 'codex' }), false);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('answer source: only "file" is stored; transcript escape hatch is left alone', async () => {
  const meeting = { id: 'g1', groupChat: true, subSessions: [], slotSpecs: [] };
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {} });
  assert.equal((await handles['meeting:set-answer-source'](null, { meetingId: 'g1', answerSource: 'file' })).ok, true);
  assert.equal(meeting.answerSource, 'file');
  assert.equal((await handles['meeting:set-answer-source'](null, { meetingId: 'g1', answerSource: 'whatever' })).ok, true);
  assert.equal(meeting.answerSource, null);
  meeting.answerSource = 'transcript';
  assert.equal((await handles['meeting:set-answer-source'](null, { meetingId: 'g1', answerSource: 'file' })).ok, false);
  assert.equal(meeting.answerSource, 'transcript');
});

test('add member: addMeetingSubInternal expands detail into launch options and records it in slotSpecs', async () => {
  const meeting = { id: 'm9', groupChat: true, subSessions: [], participants: [], slotSpecs: [] };
  const created = [];
  const manager = {
    ...fakeMeetingManager(meeting),
    addSubSession: (id, sid) => { meeting.subSessions.push(sid); return { ...meeting }; },
    setParticipants: () => {},
  };
  const add = handlers.createMeetingSubAdder({ meetingManager: manager, slotIds: ['a', 'b'], getHookPort: () => 0, scenes: {},
    isCodexBaseKind: () => false, registerSessionForTap: () => {}, sendToRenderer: () => {}, isIsolatedHub: () => false, fs: { mkdirSync() {} },
    sessionManager: { createSession: (kind, opts) => { created.push([kind, opts]); return { id: 'sid' + created.length, kind }; } } });
  // 群里「+ 成员」直接传 detail（渲染层 opts.detail）。
  const capabilities = require('../core/codeagent-capabilities');
  const realPrepare = capabilities.prepareForKind;
  capabilities.prepareForKind = async () => {};
  try { await add('m9', 'claude', { model: 'opus', cwd: 'D:/w', detail: { permissionMode: 'plan', bogus: 1 } }); }
  finally { capabilities.prepareForKind = realPrepare; }
  assert.equal(created[0][1].permissionMode, 'plan');
  assert.equal(created[0][1].memberPermissionMode, true);
  assert.equal('detail' in created[0][1], false, 'raw detail object never reaches createSession');
  assert.deepEqual(meeting.slotSpecs[0].detail, { permissionMode: 'plan' });
  // 建群路径（sessionOptionsForMeetingSlot 已展开）只记录、不重复展开；没有详细配置时 slotSpecs 不带 detail。
  await add('m9', 'codex', { ...sessionOptionsForMeetingSlot({ kind: 'codex', model: 'gpt-5.5' }, 'D:/w'), memberId: 'm2' });
  assert.equal('memberDetail' in created[1][1], false);
  assert.equal('permissionMode' in created[1][1], false);
  assert.equal('detail' in meeting.slotSpecs[1], false);
});

test('session-manager keeps a group member permission mode only when chosen explicitly (or on resume/restart)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'core/session-manager.js'), 'utf8');
  const at = src.indexOf('if (opts && opts.meetingId && (opts.permissionMode || opts.memberPermissionMode !== undefined))');
  assert.ok(at > 0, 'rule present');
  const block = src.slice(at, at + 400);
  assert.match(block, /const explicit = opts\.memberPermissionMode === true \|\| !!opts\.id;/);
  assert.match(block, /if \(explicit && opts\.permissionMode\) opts\.memberPermissionMode = true;\s+else \{ delete opts\.memberPermissionMode; delete opts\.permissionMode; \}/);
  // 改版前的无条件删除不再存在。
  assert.equal(src.includes('if (opts && opts.meetingId && opts.permissionMode) { opts = { ...opts }; delete opts.permissionMode; }'), false);
});

// ── 渲染层：在桩环境里加载真实的 workspace-controller.js，比对弹窗选项与启动中心的选项来源 ──
function loadController({ config = {}, pool = null, companyProviders = null } = {}) {
  const store = new Map();
  const ipcRenderer = {
    invoke: async (channel) => {
      if (channel === 'get-hub-config') return config;
      if (channel === 'codeagent-pool:list') return pool || { ok: true, usable: 0, accounts: [], personal: {} };
      if (channel === 'company-api:get') return { ok: true, providers: companyProviders || {}, proxy: { state: 'running' } };
      return {};
    },
    on() {}, removeListener() {}, send() {}, emit() {},
  };
  const element = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS };
  global.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: element, body: element(), defaultView: null };
  global.window = global;
  global.CSS = { escape: s => s };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? { ipcRenderer } : originalLoad.call(this, request, ...rest); };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try {
    delete require.cache[file];
    require(file);
    return { wc: global.window.WorkspaceController, restore: () => Object.assign(global, saved) };
  } finally { Module._load = originalLoad; }
}

test('member detail options equal the launch center options for every group member kind', async () => {
  const { GROUP_MEMBER_KINDS } = require('../core/ai-kinds');
  const { wc, restore } = loadController({ config: {
    claudeSubscriptionProfiles: [{ id: 'default', label: '主号' }, { id: 'p2', label: '二号' }], claudeSubscriptionProfile: 'default',
    codexSubscriptionProfiles: [{ id: 'c1', label: 'C1' }], codexSubscriptionProfile: 'c1',
    antigravitySubscriptionProfiles: [{ id: 'default', label: '主账号' }, { id: 'g2', label: '二号' }],
    // 群聊 CodeAgent 成员看的是成员运行方式开关（runtime.memberRunMode），不是普通会话的 codeagentRunMode。
    codeagentRunMode: 'serve', memberRunMode: 'pty', groupChatCardMembers: { dsh: true },
  }, companyProviders: { claude: { backend: 'proxy' }, codex: { backend: 'local' }, 'deepseek-acp': { backend: 'proxy' } },
  pool: { ok: true, usable: 2, personal: { state: 'ready', accountLabel: 'p***1' },
    accounts: [{ id: 'aaaaaa1', state: 'ready', note: '一号' }, { id: 'bbbbbb2', state: 'ready', note: '二号', avoid: { source: 'manual', until: null } }] } });
  try {
    await wc.loadSessionDefaults();
    const company = require('../core/company-api-config').isCompany();
    const kinds = [...new Set([...GROUP_MEMBER_KINDS, 'claude', 'codex', 'codeagent', 'deepseek-acp', 'deepseek-claude', 'gemini'])];
    for (const kind of kinds) {
      await wc.loadMemberLaunchState(kind);
      const { fields, groups } = wc.memberLaunchFields(kind, { kind });
      const byKey = Object.fromEntries(fields.map(field => [field.key, field]));
      const tuning = wc.resolveSessionTuning(kind, undefined, {});
      const pairs = field => field.options.map(o => [o.value, o.label]);
      // 模型与思考：与启动中心同一份 resolveSessionTuning。
      assert.deepEqual(byKey.model.options.map(o => o.value), tuning.modelOptions.length ? tuning.modelOptions.map(o => o.id) : [''], kind + ' model');
      assert.equal(!!byKey.effort, !!tuning.effortVisible, kind + ' effort shown');
      if (byKey.effort) assert.deepEqual(pairs(byKey.effort), tuning.effortOptions, kind + ' effort');
      assert.equal(!!byKey.mcpProfile, !!tuning.showMcp, kind + ' mcp shown');
      if (byKey.mcpProfile) assert.deepEqual(pairs(byKey.mcpProfile), tuning.mcpOptions, kind + ' mcp');
      assert.equal(!!byKey.fastMode, !!tuning.showFast, kind + ' fast shown');
      assert.equal(!!byKey.codexSpeedTier, !!tuning.showCodexTier, kind + ' tier shown');
      if (byKey.codexSpeedTier) assert.deepEqual(pairs(byKey.codexSpeedTier), tuning.codexTierOptions, kind + ' tier');
      // 权限模式：启动中心 paintPermission 用 optionsFor 画全部五档、不支持的灰掉；弹窗多一项「群聊默认」。
      if (kind === 'codex') {
        assert.equal(byKey.permissionMode.disabled, true, 'codex permission greyed out this phase');
        assert.match(byKey.permissionMode.hint, /Codex 适配阶段/);
      } else if (permissionModes.supportsSwitch(kind)) {
        const launch = permissionModes.optionsFor(kind, { userDefault: permissionModes.DEFAULT_MODE });
        assert.deepEqual(byKey.permissionMode.options.slice(1).map(o => [o.value, o.label, !!o.disabled]), launch.map(o => [o.id, o.label, !o.supported]), kind + ' permission');
        assert.equal(byKey.permissionMode.options[0].value, '');
        assert.equal(byKey.permissionMode.value, '', 'default: not set');
      } else assert.equal(byKey.permissionMode, undefined, kind + ' no permission');
      assert.equal(!!byKey.workspaceGuard, require('../core/workspace-guard').supports(kind), kind + ' guard');
      assert.equal(!!byKey.codeagentRunMode, kind === 'codeagent', kind + ' run mode');
      if (byKey.codeagentRunMode) {
        assert.deepEqual(byKey.codeagentRunMode.options.map(o => o.value), ['', 'serve', 'pty'], 'no remote option for groups');
        assert.match(byKey.codeagentRunMode.options[0].label, /终端模式/, 'follows the member run mode switch, not the plain session run mode');
        assert.equal(byKey.codeagentRunMode.options[1].disabled, true, 'member switch off: card mode greyed out');
      }
      if (kind === 'claude' && !company) assert.deepEqual(byKey.claudeProfile.options.map(o => o.value), ['', 'default', 'p2']);
      if (kind === 'codex' && !company) assert.deepEqual(byKey.codexProfile.options.map(o => o.value), ['', 'c1']);
      if (company && ['claude', 'codex'].includes(kind)) assert.equal(byKey.claudeProfile || byKey.codexProfile, undefined, kind + ' company: no subscription account');
      if (company && kind === 'claude') {
        assert.deepEqual(byKey.companyProxyPick.options.map(o => [o.value, !!o.disabled]), [['', false], ['personal', false], ['aaaaaa1', false], ['bbbbbb2', true]], 'same rows as the launch center account list');
      }
      if (company && kind === 'codex') assert.equal(byKey.companyProxyPick, undefined, 'own source: no account pick');
      // 公司版群聊 DSH 走公司模型（proxy）：运行方式必须在（以前被启动中心的结构化判断挡掉，这里条件断言掩盖了它）。
      if (company && kind === 'deepseek-acp') {
        assert.ok(byKey.cardRunMode, 'group DSH on proxy shows its run mode');
        assert.deepEqual(byKey.cardRunMode.options.map(o => o.value), ['', 'card', 'pty']);
        // 这组配置的成员运行方式写了 pty（关停）：关停优先于群聊开关，群聊 DSH 也走终端、运行方式置灰（#684 ③）。
        assert.equal(byKey.cardRunMode.disabled, true);
      } else assert.equal(byKey.cardRunMode, undefined, kind + ' no card run mode');
      if (kind === 'gemini' && byKey.antigravityProfile) assert.deepEqual(byKey.antigravityProfile.options.map(o => o.value), ['', 'default', 'g2']);
      if (kind === 'codeagent') {
        assert.deepEqual(byKey.codeagentAccount.options.map(o => [o.value, !!o.disabled]), [['', false], ['pool', false], ['pool:aaaaaa1', false], ['pool:bbbbbb2', true]]);
      }
      // 远程（SSH）选项群聊不支持：任何一种 AI 都不出现。
      assert.equal(fields.some(field => /remote/i.test(field.key) || field.options?.some(o => o.value === 'remote')), false, kind + ' no remote');
      // 每个详细配置默认都是「不指定」。
      for (const field of fields.filter(item => item.scope === 'detail')) assert.ok(field.value === '' || field.value === false, `${kind}.${field.key} defaults to not set`);
      assert.ok(groups.length >= 1 && groups.every(group => fields.some(field => field.group === group.id)), kind + ' groups');
    }
  } finally { restore(); }
});

test('round trip: values chosen in the dialog come back unchanged, untouched hidden fields are kept', async () => {
  const { wc, restore } = loadController({ config: { claudeSubscriptionProfiles: [{ id: 'default' }, { id: 'p2' }], codeagentRunMode: 'serve' },
    pool: { ok: true, usable: 1, personal: { state: 'ready' }, accounts: [{ id: 'aaaaaa1', state: 'ready' }] } });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    const start = { kind: 'claude', model: '', followDefault: true, detail: { companyProxyPick: 'personal' } };
    const { fields } = wc.memberLaunchFields('claude', start);
    const keys = new Set(fields.map(field => field.key));
    const values = Object.fromEntries(Object.entries({ effort: 'low', mcpProfile: 'browser', fastMode: true, permissionMode: 'plan', workspaceGuard: true, claudeProfile: 'p2' })
      .filter(([key]) => keys.has(key)));
    assert.ok(['permissionMode', 'workspaceGuard', 'mcpProfile'].every(key => key in values), 'core fields present in this edition');
    const next = detailModal.applyFieldValues(start, fields, values);
    const expectedDetail = { companyProxyPick: 'personal', permissionMode: 'plan', workspaceGuard: true, ...('claudeProfile' in values ? { claudeProfile: 'p2' } : {}) };
    assert.deepEqual(next.detail, expectedDetail, 'hidden company pick kept');
    const again = Object.fromEntries(wc.memberLaunchFields('claude', next).fields.map(field => [field.key, field.value]));
    for (const [key, value] of Object.entries(values)) assert.deepEqual(again[key], value, key);
    // 经过主进程白名单、存进 slotSpecs、再读回弹窗：仍是同一组选择。
    const stored = sanitizeMeetingSlot({ ...next, kind: 'claude' }, 0);
    const reread = Object.fromEntries(wc.memberLaunchFields('claude', { ...stored, followDefault: !stored.model }).fields.map(field => [field.key, field.value]));
    for (const key of Object.keys(values).filter(key => key !== 'fastMode')) assert.deepEqual(reread[key], values[key], 'stored ' + key);
    // 选回「不指定」：从 detail 删掉；全删光 detail 整个去掉。
    const cleared = detailModal.applyFieldValues(next, fields, { permissionMode: '', workspaceGuard: false, claudeProfile: '' });
    assert.deepEqual(cleared.detail, { companyProxyPick: 'personal' });
    assert.equal(detailModal.detailCount(next), Object.keys(expectedDetail).length);
    assert.equal('detail' in detailModal.applyFieldValues({ kind: 'claude', detail: { permissionMode: 'plan' } }, fields, { permissionMode: '' }), false);
    // 改模型就不再「跟随默认」。
    const modelField = fields.find(field => field.key === 'model');
    const other = modelField.options.find(o => o.value !== modelField.value);
    if (other) assert.equal(detailModal.applyFieldValues(start, fields, { model: other.value }).followDefault, false);
  } finally { restore(); }
});

test('create dialog sends detail and answer source only when chosen', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  // 终版 F2（12-10）：开发模式下给 CodeAgent 成员补上 memberWritable，其余原样带 spec.detail。
  assert.match(src, /const detail = writableAll && spec\.kind === 'codeagent' \? \{ \.\.\.\(spec\.detail \|\| \{\}\), memberWritable: true \} : spec\.detail;/);
  assert.match(src, /\.\.\.\(detail \? \{ detail \} : \{\}\)/);
  assert.match(src, /#mcm-answer-source'\)\?\.value === 'file' \? \{ answerSource: 'file' \} : \{\}/);
  // B11（12-10）：建群时点成员卡弹出终版「小号新建会话」成员配置弹窗，选项与写回用详细配置同一份代码。
  assert.match(src, /require\('\.\/group-member-dialog'\)\.createGroupMemberDialog/);
  const dialog = fs.readFileSync(path.join(ROOT, 'renderer/group-member-dialog.js'), 'utf8');
  assert.match(dialog, /wc\(\)\.memberLaunchFields\(/);
  assert.match(dialog, /detailModal\.applyFieldValues\(/);
  // 弹窗不复用启动中心的 DOM（new-session-*）。
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/member-detail-modal.js'), 'utf8');
  assert.equal(/new-session-/.test(modal), false);
});

// ── v1.1 R7 / v1.2 P1-6 与回答来源持久化 ──
function memberAdder(meeting, created, { dataDir = null } = {}) {
  const manager = {
    ...fakeMeetingManager(meeting),
    addSubSession: (id, sid) => { meeting.subSessions.push(sid); return { ...meeting }; },
    setParticipants: () => {},
  };
  return handlers.createMeetingSubAdder({ meetingManager: manager, slotIds: ['a', 'b', 'c'], getHookPort: () => 0, scenes: {},
    isCodexBaseKind: () => false, registerSessionForTap: () => {}, sendToRenderer: () => {}, isIsolatedHub: () => false,
    fs: { mkdirSync() {}, readFileSync: (...a) => fs.readFileSync(...a) }, path, getSlotPromptName: () => 'slot',
    getHubDataDir: () => dataDir || path.join(require('node:os').tmpdir(), 'no-such-hub-dir'),
    sessionManager: { createSession: (kind, opts) => { created.push([kind, opts]); return { id: 'sid' + created.length, kind }; } } });
}
async function withNoCapabilityProbe(fn) {
  const capabilities = require('../core/codeagent-capabilities');
  const real = capabilities.prepareForKind;
  capabilities.prepareForKind = async () => {};
  try { return await fn(); } finally { capabilities.prepareForKind = real; }
}

test('groupChatMember: plain group members carry it; orchestration / workflow / dev / squad rooms do not', async () => {
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gcm-flag-'));
  try {
    const rooms = {
      plain: { groupChat: true },
      orchestration: { groupChat: true, orchestration: { enabled: true } },
      delivery: { groupChat: true, serialWorkflow: { enabled: true, deliveryVersion: 1, steps: [['m1']] } },
      loop: { groupChat: true, serialWorkflow: { loop: { enabled: true } } },
      dev: { groupChat: true, mode: 'dev' },
      squad: { groupChat: true },
      notGroup: { groupChat: false },
    };
    fs.mkdirSync(path.join(dataDir, 'squad'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'squad', 'squad.json'), JSON.stringify({ enabled: true }));
    const flags = {};
    for (const [id, extra] of Object.entries(rooms)) {
      const created = [];
      const meeting = { id, subSessions: [], participants: [], slotSpecs: [], ...extra };
      await withNoCapabilityProbe(() => memberAdder(meeting, created, { dataDir })(id, 'claude', { model: 'opus', cwd: 'D:/w', groupChatMember: true }));
      flags[id] = created[0][1].groupChatMember === true;
    }
    assert.deepEqual(flags, { plain: true, orchestration: false, delivery: false, loop: false, dev: false, squad: false, notGroup: false });
    assert.equal(handlers.isPlainGroupChat({ groupChat: true, serialWorkflow: { enabled: false } }), true, 'a disabled workflow config is still a plain room');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('slotSpecs keep every whitelisted field (CodeAgent provider route, model pick) instead of a hand-picked subset', async () => {
  const meeting = { id: 'r1', groupChat: true, subSessions: [], participants: [], slotSpecs: [] };
  const created = [];
  const slot = { kind: 'codeagent', model: 'GLM-5.2-WX', codeagentModelPick: true, codeagentModelProvider: 'w3',
    codeagentModelProviderLabel: 'W3', codeagentModelMenuLabel: 'GLM-5.2-WX (W3)', effort: 'high' };
  const opts = { ...sessionOptionsForMeetingSlot(slot, 'D:/w'), memberId: 'm1' };
  await withNoCapabilityProbe(() => memberAdder(meeting, created)('r1', 'codeagent', opts));
  const expected = sanitizeMeetingSlot({ ...slot, memberId: 'm1' });
  delete expected.index;
  assert.deepEqual(meeting.slotSpecs[0], expected);
});

test('add-meeting-sub goes through the same whitelist; account pins the launch center sends are kept, junk is dropped', () => {
  const { addMemberPassthrough } = handlers;
  const raw = { model: 'opus', effort: 'high', mcpProfile: 'lean', fastMode: false, claudeProfile: 'p2', claudeAccountSwitchable: true,
    codexProfile: 'c1', permissionMode: 'default', workspaceGuard: true, codeagentRemote: { host: 'x' }, detail: { permissionMode: 'plan' }, evil: '--x' };
  const { cwd: _c, ...launch } = sessionOptionsForMeetingSlot({ ...raw, kind: 'claude' }, undefined);
  const opts = { ...addMemberPassthrough('claude', raw), ...launch };
  assert.deepEqual(opts, { model: 'opus', effort: 'high', mcpProfile: 'lean', fastMode: false, permissionMode: 'plan', memberPermissionMode: true,
    memberDetail: { permissionMode: 'plan' }, claudeProfile: 'p2', claudeAccountSwitchable: true });
  // 只有详细配置里的选择算数：顶层直接塞 permissionMode / workspaceGuard 不放行。
  const { cwd: _c2, ...plain } = sessionOptionsForMeetingSlot({ kind: 'claude', permissionMode: 'default', workspaceGuard: true }, undefined);
  assert.deepEqual(plain, {});
  const src = fs.readFileSync(path.join(ROOT, 'main/ipc/meeting-create-handlers.js'), 'utf8');
  assert.match(src, /const opts = \{ \.\.\.addMemberPassthrough\(kind, raw\), \.\.\.launch \};/);
  // 启动中心默认账号在顶层、用户在详细配置里选了另一个号：用户选的胜出（审查 P1-1）。
  const pick = { claudeProfile: 'default', claudeAccountSwitchable: true, detail: { claudeProfile: 'p2' } };
  const { cwd: _c3, ...picked } = sessionOptionsForMeetingSlot({ ...pick, kind: 'claude' }, undefined);
  assert.equal({ ...addMemberPassthrough('claude', pick), ...picked }.claudeProfile, 'p2');
});

test('answer source survives create, update, save and restore (file / transcript / default)', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'answer-source-'));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    for (const key of Object.keys(require.cache)) if (/core[\\/](meeting-room|meeting-store)\.js$/.test(key)) delete require.cache[key];
    const store = require('../core/meeting-store');
    const exported = require('../core/meeting-room');
    const Manager = exported.MeetingRoomManager || exported;
    const make = () => (typeof Manager === 'function' ? new Manager() : Manager);
    const manager = make();
    const a = manager.createMeeting({ answerSource: 'file' });
    const b = manager.createMeeting({ answerSource: 'bogus' });
    assert.equal(manager.getMeeting(a.id).answerSource, 'file');
    assert.equal(manager.getMeeting(b.id).answerSource, null);
    manager.updateMeeting(b.id, { answerSource: 'transcript' });
    assert.equal(manager.getMeeting(b.id).answerSource, 'transcript');
    manager.updateMeeting(a.id, { answerSource: 'nonsense' });
    assert.equal(manager.getMeeting(a.id).answerSource, null);
    manager.updateMeeting(a.id, { answerSource: 'file' });
    for (const [id, want] of [[a.id, 'file'], [b.id, 'transcript']]) {
      store.saveMeetingFile(id, { ...manager.getMeeting(id), subSessions: ['s'] });
      const loaded = store.loadMeetingFile(id);
      assert.equal(loaded.answerSource, want, 'stored ' + want);
      const fresh = make();
      fresh.restoreMeeting({ ...loaded, id, slotSpecs: [] });
      assert.equal(fresh.getMeeting(id).answerSource, want, 'restored ' + want);
    }
  } finally {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dialog reports only the model-group fields the user actually changed', () => {
  const fields = [
    { key: 'model', scope: 'spec', type: 'select', value: 'opus' },
    { key: 'effort', scope: 'spec', type: 'select', value: 'high' },
    { key: 'fastMode', scope: 'spec', type: 'check', value: false },
    { key: 'permissionMode', scope: 'detail', type: 'select', value: '' },
  ];
  const initial = detailModal.fieldValues(fields);
  assert.deepEqual(detailModal.changedKeys(initial, { model: 'opus', effort: 'low', fastMode: false, detail: { permissionMode: 'plan' } }, fields), ['effort']);
  assert.deepEqual(detailModal.changedKeys(initial, { model: 'sonnet', effort: 'high', fastMode: true }, fields), ['model', 'fastMode']);
  assert.deepEqual(detailModal.changedKeys(initial, { model: 'opus', effort: 'high', fastMode: false }, fields), []);
});

// ── Claude 群成员 MCP 档位（负责人 #57）：默认如实显示、None 只在显式选择时生效、重启前后一致 ──
test('Claude member MCP: default shows what actually runs (full); explicit None takes effect; restart keeps the same profile', () => {
  // 1. 界面：没显式选时 Claude 成员的 MCP 显示主进程实际会用的 full。
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.match(modal, /mcpProfile: kind === 'claude' && tuning\.mcpProfile === 'none' && !\(sameRuntime && spec\.mcpProfileExplicit === true\) \? 'full' : tuning\.mcpProfile,/);
  // 2. 主进程：None 没有显式标记 = 和以前一样不收（按 full 启动）；显式选了才收，并把标记留在规格里（重启、编辑沿用）。
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', mcpProfile: 'none' }).mcpProfile, undefined, 'unmarked none keeps the old default');
  const explicit = sanitizeMeetingSlot({ kind: 'claude', mcpProfile: 'none', mcpProfileExplicit: true });
  assert.equal(explicit.mcpProfile, 'none');
  assert.equal(explicit.mcpProfileExplicit, true);
  assert.equal(sessionOptionsForMeetingSlot({ kind: 'claude', mcpProfile: 'none', mcpProfileExplicit: true }, 'D:/w').mcpProfile, 'none');
  assert.equal(sanitizeMeetingSlot(explicit).mcpProfile, 'none', 'stored spec survives re-sanitizing');
  assert.equal(sanitizeMeetingSlot({ kind: 'codex', mcpProfile: 'none' }).mcpProfile, 'none', 'codex none unchanged');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', mcpProfile: 'lean' }).mcpProfile, 'lean', 'other profiles unchanged');
  assert.equal(handlers.restartOverridesFor(explicit, ['mcpProfile']).mcpProfile, 'none');
  // 弹窗里改了 MCP 就记成显式。
  const fields = [{ key: 'mcpProfile', scope: 'spec', type: 'select', value: 'full' }];
  assert.equal(detailModal.applyFieldValues({ kind: 'claude', mcpProfile: 'full' }, fields, { mcpProfile: 'none' }).mcpProfileExplicit, true);
  assert.equal(detailModal.applyFieldValues({ kind: 'claude', mcpProfile: 'full' }, fields, { mcpProfile: 'full' }).mcpProfileExplicit, undefined);
  const { normalizeClaudeMcpProfile } = require('../core/claude-mcp-profile');
  // 3. 重启前后一致：会话记录里没指定档位的 Claude 记成实际启动用的 full（启动处缺省也是 full），恢复时不再变成 none。
  const sm = fs.readFileSync(path.join(ROOT, 'core/session-manager.js'), 'utf8');
  assert.match(sm, /mcpProfile: recordedClaudeMcpProfile\(kind, opts\)/);
  const Module = require('node:module');
  const load = Module._load;
  Module._load = function patched(id, ...args) { return id === 'node-pty' ? { spawn() { throw new Error('no CLI in unit tests'); } } : load.call(this, id, ...args); };
  let recorded;
  try { recorded = require('../core/session-manager')._private.recordedClaudeMcpProfile; } finally { Module._load = load; }
  assert.equal(recorded('claude', { meetingId: 'g1' }), 'full', 'group member without a pick: record what actually runs');
  assert.equal(recorded('claude-resume', { meetingId: 'g1' }), 'full');
  assert.equal(recorded('claude', { meetingId: 'g1', mcpProfile: 'none' }), 'none', 'explicit pick kept');
  assert.equal(recorded('claude', { meetingId: 'g1', mcpProfile: 'lean' }), 'lean');
  // 非群聊会话不受影响：没传档位仍按原来的缺省落盘（本轮不改）。
  assert.equal(recorded('claude', {}), normalizeClaudeMcpProfile(undefined), 'non-group sessions keep the old recorded default');
  assert.equal(recorded('claude', { purpose: 'company-assistant' }), normalizeClaudeMcpProfile(undefined));
  assert.equal(recorded('deepseek-claude', { meetingId: 'g1' }), normalizeClaudeMcpProfile(undefined), 'only Claude Code members');
  assert.match(sm, /function buildClaudePtyLaunch[\s\S]{0,200}mcpProfile: opts\.mcpProfile \|\| 'full'/, 'launch default is full');

});

// ── Antigravity 代码审（m9）修复 ──
test('answer source survives the real persist path: renderer snapshot, state build, store write, lazy load', () => {
  const { buildMeetingsForState } = require('../main/ipc/persistence-handlers');
  const authoritative = { g1: { id: 'g1', groupChat: true, subSessions: ['s'], answerSource: 'file' }, g2: { id: 'g2', groupChat: true, subSessions: ['s'], answerSource: 'transcript' },
    g3: { id: 'g3', groupChat: true, subSessions: ['s'], answerSource: null } };
  const manager = { getMeeting: id => authoritative[id] || null, getAllMeetings: () => Object.values(authoritative) };
  // 渲染层旧快照不带字段或带旧值：都以主进程为准，不冲成空。
  const built = buildMeetingsForState([{ id: 'g1', subSessions: ['s'] }, { id: 'g2', subSessions: ['s'], answerSource: null }, { id: 'g3', subSessions: ['s'], answerSource: 'file' }], manager);
  assert.deepEqual(built.map(m => m.answerSource), ['file', 'transcript', null]);
  // 渲染层存盘投影带上字段。
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(renderer, /answerSource: m\.answerSource === 'file' \|\| m\.answerSource === 'transcript' \? m\.answerSource : null,/);
  // 旧 state.json 没有字段：读群聊记录文件时补回。
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'answer-lazy-'));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    for (const key of Object.keys(require.cache)) if (/core[\\/](meeting-room|meeting-store)\.js$/.test(key)) delete require.cache[key];
    const store = require('../core/meeting-store');
    const exported = require('../core/meeting-room');
    const Manager = exported.MeetingRoomManager || exported;
    const make = () => (typeof Manager === 'function' ? new Manager() : Manager);
    const first = make();
    const m = first.createMeeting({ answerSource: 'file' });
    store.saveMeetingFile(m.id, { ...first.getMeeting(m.id), subSessions: ['s'] });
    const second = make();
    second.restoreMeeting({ ...first.getMeeting(m.id), answerSource: undefined, slotSpecs: [], subSessions: ['s'] });
    assert.equal(second.getMeeting(m.id).answerSource, null);
    second.loadTimelineLazy(m.id);
    assert.equal(second.getMeeting(m.id).answerSource, 'file');
  } finally {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restart now never carries account or run-mode changes (they apply to new members only)', () => {
  const slot = { kind: 'codeagent', model: 'GLM', detail: { permissionMode: 'default', codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123' } };
  const overrides = handlers.restartOverridesFor(sanitizeMeetingSlot(slot), ['model']);
  assert.deepEqual(overrides, { model: 'GLM', permissionMode: 'default', workspaceGuard: false });
  const claude = handlers.restartOverridesFor(sanitizeMeetingSlot({ kind: 'claude', detail: { claudeProfile: 'p2', companyProxyPick: 'personal' } }), []);
  for (const key of ['claudeProfile', 'claudeAccountSwitchable', 'companyProxyPick']) assert.equal(key in claude, false, key);
  const codex = handlers.restartOverridesFor(sanitizeMeetingSlot({ kind: 'codex', detail: { codexProfile: 'c2' } }), []);
  for (const key of ['codexProfile', 'codexAccountPinned', 'codexAutoSwitch']) assert.equal(key in codex, false, key);
});

test('plain group check covers every workflow version field; workflow / orchestration members get no permission mode', async () => {
  for (const sw of [{ fileFlowVersion: 2 }, { deliveryVersion: 1 }, { conversationVersion: 1 }, { enabled: false, deliveryVersion: 1 }]) {
    assert.equal(handlers.isPlainGroupChat({ groupChat: true, serialWorkflow: sw }), false, JSON.stringify(sw));
  }
  for (const extra of [{ orchestration: { enabled: true } }, { serialWorkflow: { deliveryVersion: 1 } }]) {
    const created = [];
    const meeting = { id: 'w', subSessions: [], participants: [], slotSpecs: [], groupChat: true, ...extra };
    await withNoCapabilityProbe(() => memberAdder(meeting, created)('w', 'claude', { ...sessionOptionsForMeetingSlot({ kind: 'claude', detail: { permissionMode: 'plan' } }, 'D:/w') }));
    assert.equal(created[0][1].permissionMode, undefined, JSON.stringify(extra));
    assert.equal(created[0][1].memberPermissionMode, undefined);
  }
});

test('structured Claude restart: an overridden model / effort is applied after the old native config', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main/ipc/resume-session-handlers.js'), 'utf8');
  assert.match(src, /\{ \.\.\.meta\.nativeConfig, nativeRuntime: meta\.nativeRuntime,[\s\S]{0,260}launchOverrides\?\.model && safeResumeModel \? \{ model: safeResumeModel \}[\s\S]{0,160}typeof launchOverrides\.effort === 'string' \? \{ effort: meta\.effort \|\| undefined \}/,
    'an effort cleared back to default (empty string) also replaces the old native effort');
});

test('group member dialog keeps DSH route and CodeAgent provider route; Claude has no old card run mode', async () => {
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.match(modal, /kind === 'deepseek-acp' && sameRuntime && deepseekProfile\.normalizeRoute\(spec\.deepseekRoute\)/);
  assert.match(modal, /kind === 'codeagent' && sameRuntime && spec\.model && spec\.model === tuning\.model \? require\('\.\.\/core\/codeagent-model-choice'\)\.routeFields\(spec\)/);
  const { wc, restore } = loadController({ companyProviders: { claude: { backend: 'proxy' }, 'deepseek-acp': { backend: 'proxy' } },
    config: { cardRunModes: { claude: 'card', 'deepseek-acp': 'card' } } });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    assert.equal(wc.memberLaunchFields('claude', { kind: 'claude' }).fields.some(field => field.key === 'cardRunMode'), false);
  } finally { restore(); }
});

test('forking a whole group keeps its answer source', async () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fork-answer-'));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    for (const key of Object.keys(require.cache)) if (/core[\\/](meeting-room|meeting-store)\.js$/.test(key)) delete require.cache[key];
    const exported = require('../core/meeting-room');
    const Manager = exported.MeetingRoomManager || exported;
    const manager = typeof Manager === 'function' ? new Manager() : Manager;
    const results = {};
    for (const source of ['file', 'transcript', null]) {
      const room = manager.createMeeting({ answerSource: source, title: 'R-' + source });
      manager.addSubSession(room.id, 's-' + source);
      const handles = {};
      let n = 0;
      require('../main/ipc/groupchat-fork-handlers').registerGroupChatForkIpc({ handle: (name, fn) => { handles[name] = fn; } }, {
        meetingManager: manager,
        getHubDataDir: () => dir,
        sendToRenderer: () => {},
        stateStore: { save() {} },
        sessionStore: { loadSessionFile: () => null },
        // 没发过言的 Claude 成员：按同样配置新建（不需要原生会话），不起任何真实进程。
        sessionManager: { getSession: sid => ({ id: sid, kind: 'claude', title: 'm1' }), getAllSessions: () => [] },
        addMeetingSubInternal: async (meetingId) => { const id = 'new-' + (++n); manager.addSubSession(meetingId, id); return { session: { id } }; },
        groupchat: { getOrchestrator: () => ({ getState: () => ({ currentMode: 'idle', messages: [] }), importForkedState() {}, appendSystemNote() {}, setMeetingTitle() {}, syncTranscriptFile() {} }) },
      });
      const result = await handles['groupchat:fork-meeting'](null, { meetingId: room.id });
      assert.equal(result.ok, true, JSON.stringify(result));
      results[String(source)] = manager.getMeeting(result.meeting.id).answerSource;
    }
    assert.deepEqual(results, { file: 'file', transcript: 'transcript', null: null });
  } finally {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Antigravity 复审（m9）修复 ──
test('editing an existing Claude member from full to None really switches it (spec, session record, restart)', async () => {
  const meeting = { id: 'n1', groupChat: true, subSessions: ['s1'], slotSpecs: [{ memberId: 'm1', kind: 'claude', mcpProfile: 'full' }] };
  const patches = [];
  const restarts = [];
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: () => ({ id: 's1', kind: 'claude' }), updateSessionMeta: (sid, patch) => patches.push(patch) },
    restartSession: async (sid, overrides) => { restarts.push(overrides); return { ok: true }; } });
  const fields = [{ key: 'mcpProfile', scope: 'spec', type: 'select', value: 'full' }];
  const spec = detailModal.applyFieldValues({ kind: 'claude', mcpProfile: 'full' }, fields, { mcpProfile: 'none' });
  const saved = await handles['meeting-member:update-spec'](null, { meetingId: 'n1', index: 0, spec, changed: ['mcpProfile'] });
  assert.equal(saved.spec.mcpProfile, 'none');
  assert.equal(patches.at(-1).mcpProfile, 'none');
  await handles['meeting-member:restart'](null, { meetingId: 'n1', index: 0, changed: ['mcpProfile'] });
  assert.equal(restarts.at(-1).mcpProfile, 'none');
});

test('automated rooms: editing a member cannot add a permission mode; account and run mode stay as they were', async () => {
  const meeting = { id: 'o1', groupChat: true, orchestration: { enabled: true }, subSessions: ['s1', 's2'], slotSpecs: [
    { memberId: 'm1', kind: 'claude' }, { memberId: 'm2', kind: 'codeagent', detail: { codeagentAccount: 'pool:abc123', codeagentRunMode: 'pty' } }] };
  const patches = [];
  const restarts = [];
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: sid => ({ id: sid, kind: sid === 's1' ? 'claude' : 'codeagent' }), updateSessionMeta: (sid, patch) => patches.push(patch) },
    restartSession: async (sid, overrides) => { restarts.push(overrides); return { ok: true }; } });
  const saved = await handles['meeting-member:update-spec'](null, { meetingId: 'o1', index: 0, changed: [], spec: { kind: 'claude', detail: { permissionMode: 'plan' } } });
  assert.equal(saved.spec.detail, undefined, 'no permission mode in an orchestration room');
  assert.equal(patches.at(-1).permissionMode, 'bypassPermissions');
  await handles['meeting-member:restart'](null, { meetingId: 'o1', index: 0, changed: [] });
  assert.equal(restarts.at(-1).permissionMode, 'bypassPermissions');
  assert.equal(restarts.at(-1).groupChatMember, undefined);
  // 编辑时换账号、换运行方式不生效：沿用原规格里的值（界面上这两项是置灰的）。
  const kept = await handles['meeting-member:update-spec'](null, { meetingId: 'o1', index: 1, changed: [],
    spec: { kind: 'codeagent', detail: { codeagentAccount: 'pool', codeagentRunMode: 'serve' } } });
  assert.deepEqual(kept.spec.detail, { codeagentRunMode: 'pty', codeagentAccount: 'pool:abc123' });
  // 原来没有账号选择的成员，编辑时也加不上。
  const plain = { id: 'p1', groupChat: true, subSessions: ['s9'], slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }] };
  const handles2 = registerWith({ meetingManager: fakeMeetingManager(plain), sendToRenderer: () => {},
    sessionManager: { getSession: () => ({ id: 's9', kind: 'codeagent' }), updateSessionMeta: () => {} }, restartSession: async () => ({ ok: true }) });
  const added = await handles2['meeting-member:update-spec'](null, { meetingId: 'p1', index: 0, changed: [], spec: { kind: 'codeagent', detail: { codeagentAccount: 'pool', permissionMode: 'default' } } });
  assert.deepEqual(added.spec.detail, { permissionMode: 'default' });
});

test('dialog locks account and run mode when editing, and permission in automated rooms', () => {
  const fields = [
    { key: 'permissionMode', scope: 'detail', type: 'select', value: 'plan' },
    { key: 'claudeProfile', scope: 'detail', type: 'select', value: '' },
    { key: 'codeagentRunMode', scope: 'detail', type: 'select', value: '' },
    { key: 'effort', scope: 'spec', type: 'select', value: 'high' },
  ];
  const edit = detailModal.lockFields(fields, { mode: 'edit' });
  assert.deepEqual(edit.map(field => !!field.disabled), [false, true, true, false]);
  assert.match(edit[1].hint, /移除成员后重新添加/);
  assert.deepEqual(detailModal.lockFields(fields, { mode: 'create' }).map(field => !!field.disabled), [false, false, false, false], 'create keeps everything open');
  const automated = detailModal.lockFields(fields, { mode: 'edit', lockPermission: true });
  assert.equal(automated[0].disabled, true);
  assert.equal(automated[0].value, '');
});

test('restart: CLI ACP members take overrides; clearing effort clears the old level; Claude top-level card run mode is not accepted', async () => {
  const meeting = { id: 'c1', groupChat: true, subSessions: ['q1', 'k1'], slotSpecs: [{ memberId: 'm1', kind: 'deepseek-acp' }, { memberId: 'm2', kind: 'codeagent', effort: 'high' }] };
  const calls = [];
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: sid => ({ id: sid, kind: sid === 'q1' ? 'deepseek-acp' : 'codeagent', runtimeBackend: 'acp' }),
      getNativeSession: sid => (sid === 'q1' ? { isCliProvider: true } : {}), updateSessionMeta: () => {} },
    restartSession: async (...args) => { calls.push(args); return { ok: true }; } });
  const saved = await handles['meeting-member:update-spec'](null, { meetingId: 'c1', index: 0, changed: ['model'], spec: { kind: 'deepseek-acp', model: 'deepseek-v4.1-flash' } });
  assert.equal(saved.restart.kind, 'overrides', 'DSH terminal member restarts with the new model');
  await handles['meeting-member:restart'](null, { meetingId: 'c1', index: 0, changed: ['model'] });
  assert.equal(calls[0][1].model, 'deepseek-v4.1-flash');
  const card = await handles['meeting-member:update-spec'](null, { meetingId: 'c1', index: 1, changed: ['effort'], spec: { kind: 'codeagent', effort: '' } });
  assert.equal(card.restart.kind, 'relaunch');
  assert.equal(handlers.restartOverridesFor({ kind: 'codeagent' }, ['effort']).effort, '', 'cleared effort is written as empty');
  assert.equal(handlers.memberMetaPatch({ kind: 'codeagent' }, ['effort']).effort, '');
  assert.equal(sanitizeMeetingSlot({ kind: 'claude', cardRunMode: 'card' }).cardRunMode, undefined);
});

test('createSession really keeps a group member permission mode only when explicit or on resume', async () => {
  const Module = require('node:module');
  const load = Module._load;
  Module._load = function patched(id, ...args) { return id === 'node-pty' ? { spawn() { throw new Error('no CLI in unit tests'); } } : load.call(this, id, ...args); };
  let SessionManager;
  try { ({ SessionManager } = require('../core/session-manager')); } finally { Module._load = load; }
  const sm = new SessionManager();
  const seen = [];
  sm.reserveSessionOpen = () => {};
  sm._releaseOpenSession = () => {};
  sm._withExtraMcp = (_kind, opts) => opts;
  sm._createSession = (_kind, opts) => { seen.push(opts); return { id: opts.id }; };
  const cases = [
    [{ meetingId: 'g', permissionMode: 'plan' }, [undefined, undefined]],                              // 分支进群 / 没显式选：清掉
    [{ meetingId: 'g', permissionMode: 'plan', memberPermissionMode: true }, ['plan', true]],          // 详细配置显式选
    [{ meetingId: 'g', permissionMode: 'plan', id: 'resume-1' }, ['plan', true]],                      // 恢复、重启已有成员
    [{ permissionMode: 'plan' }, ['plan', undefined]],                                                 // 普通会话不受影响
  ];
  for (const [opts] of cases) await Promise.resolve(sm.createSession('powershell', { cwd: require('node:os').tmpdir(), ...opts }));
  assert.deepEqual(seen.map(opts => [opts.permissionMode, opts.memberPermissionMode]), cases.map(([, want]) => want));
});

test('saving launch-relevant changes marks the session record launchConfigPending; saving nothing does not', async () => {
  const meeting = { id: 'lp', groupChat: true, subSessions: ['s1'], slotSpecs: [{ memberId: 'm1', kind: 'claude', model: 'opus', detail: { permissionMode: 'plan' } }] };
  const patches = [];
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: () => ({ id: 's1', kind: 'claude' }), updateSessionMeta: (sid, patch) => patches.push(patch) },
    restartSession: async () => ({ ok: true }) });
  // 只改模型：不带标记（模型不写进会话记录，走「立即重启」的覆盖参数；弹窗提示要点立即重启）。
  await handles['meeting-member:update-spec'](null, { meetingId: 'lp', index: 0, changed: ['model'], spec: { kind: 'claude', model: 'sonnet', detail: { permissionMode: 'plan' } } });
  assert.equal('launchConfigPending' in (patches.at(-1) || {}), false);
  assert.equal('model' in (patches.at(-1) || {}), false);
  // 直接调 IPC 声称改了运行方式（编辑时锁住、不随重启生效）：不带。
  await handles['meeting-member:update-spec'](null, { meetingId: 'lp', index: 0, changed: ['cardRunMode'], spec: { kind: 'claude', cardRunMode: 'pty', detail: { permissionMode: 'plan', codeagentRunMode: 'pty', claudeProfile: 'p2' } } });
  assert.equal('launchConfigPending' in (patches.at(-1) || {}), false);
  // 改了思考强度：带。
  await handles['meeting-member:update-spec'](null, { meetingId: 'lp', index: 0, changed: ['effort'], spec: { kind: 'claude', effort: 'high', detail: { permissionMode: 'plan' } } });
  assert.equal(patches.at(-1).launchConfigPending, true);
  assert.equal(patches.at(-1).effort, 'high');
  // 只改了权限：也带。
  await handles['meeting-member:update-spec'](null, { meetingId: 'lp', index: 0, changed: [], spec: { kind: 'claude', detail: { permissionMode: 'acceptEdits' } } });
  assert.equal(patches.at(-1).launchConfigPending, true);
  // 什么都没改：不带。
  await handles['meeting-member:update-spec'](null, { meetingId: 'lp', index: 0, changed: [], spec: { kind: 'claude', detail: { permissionMode: 'acceptEdits' } } });
  assert.equal('launchConfigPending' in patches.at(-1), false);
});

// ── 2026-12-08 rebase 后全新审查（与 main 新功能的语义冲突）──
function withDataDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), prefix));
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  const drop = () => { for (const key of Object.keys(require.cache)) if (/core[\\/]session-store\.js$/.test(key)) delete require.cache[key]; };
  drop();
  return Promise.resolve().then(() => fn(require('../core/session-store'), dir)).finally(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    drop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('P1-1 multiple API sources: same-name models stay apart, picking one names its source, edits stay on the member source, no pool account for a source', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('API sources are company-only'); return; }
  const claude = { backend: 'proxy', gatewayModels: [{ id: 'shared-model' }], apiSources: [{ id: 'src_b', label: 'B 源', models: [{ id: 'shared-model' }, { id: 'only-b' }] }] };
  const { wc, restore } = loadController({ companyProviders: { claude },
    pool: { ok: true, usable: 1, personal: { state: 'ready', accountLabel: 'p***1' }, accounts: [{ id: 'aaaaaa1', state: 'ready' }] } });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('claude');
    const modelOf = spec => wc.memberLaunchFields('claude', { kind: 'claude', ...spec }).fields.find(f => f.key === 'model');
    const values = modelOf({}).options.map(o => o.value);
    assert.equal(new Set(values).size, values.length, 'every option value is distinct');
    assert.ok(values.includes('gw:shared-model') && values.includes('gw@src_b:shared-model') && values.includes('gw@src_b:only-b'), values.join(','));
    // 规格点名了 B 源：选中的是 B 源那一项（以前按裸模型名，落到第一条）。
    const fieldsB = wc.memberLaunchFields('claude', { kind: 'claude', model: 'shared-model', companyGatewayId: 'src_b' }).fields;
    assert.equal(fieldsB.find(f => f.key === 'model').value, 'gw@src_b:shared-model');
    // 选另一个源的模型：写回模型名 + 源 id。
    const picked = detailModal.applyFieldValues({ kind: 'claude', model: 'shared-model' }, fieldsB, { model: 'gw@src_b:only-b' });
    assert.equal(picked.model, 'only-b');
    assert.equal(picked.companyGatewayId, 'src_b');
    // 没动下拉：源原样不动（默认行为不变）。
    const plainFields = wc.memberLaunchFields('claude', { kind: 'claude', model: 'shared-model' }).fields;
    const untouched = detailModal.applyFieldValues({ kind: 'claude', model: 'shared-model' }, plainFields, { model: plainFields.find(f => f.key === 'model').value });
    assert.equal('companyGatewayId' in untouched, false);
    // 编辑已有成员：只列它所在源的模型。
    const line = { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_b' };
    assert.deepEqual(modelOf({ model: 'only-b', companyGatewayId: 'src_b', sessionLine: line }).options.map(o => o.value), ['gw@src_b:shared-model', 'gw@src_b:only-b']);
    // 点名了 API 源的成员走 API key：账号页不给号池账号。
    assert.equal(fieldsB.some(f => f.key === 'companyProxyPick'), false);
    assert.equal(wc.memberLaunchFields('claude', { kind: 'claude', model: 'only-b', sessionLine: line }).fields.some(f => f.key === 'companyProxyPick'), false);
    // 编辑态：同源里换模型算改了模型；没换不算。
    const initial = detailModal.fieldValues(fieldsB);
    const asOpened = detailModal.applyFieldValues({ kind: 'claude', model: 'shared-model', companyGatewayId: 'src_b' }, fieldsB, initial);
    assert.deepEqual(detailModal.changedKeys(initial, asOpened, fieldsB), []);
    assert.deepEqual(detailModal.changedKeys(initial, detailModal.applyFieldValues(asOpened, fieldsB, { ...initial, model: 'gw@src_b:only-b' }), fieldsB), ['model']);
  } finally { restore(); }
  // 已有群「详细配置后添加」：点名的源随成员带给 prepareCompanyMembers，不改全局来源设置。
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.match(modal, /prepareCompanyMembers\(\[\{ kind: spec\.kind, model: opts\.model, \.\.\.\(opts\.companyGatewayId \? \{ companyGatewayId: opts\.companyGatewayId \} : \{\}\) \}\]\)/);
  assert.deepEqual(require('../renderer/launch-model-cards').memberSaveRequests([{ kind: 'claude', model: 'only-b', companyGatewayId: 'src_b' }], { claude }), []);
});

test('P1-2 CodeAgent member: an explicit terminal choice is kept; the global member switch still wins; the dialog follows the member switch', async () => {
  const hubConfig = require('../core/hub-config');
  const realGet = hubConfig.getConfig;
  const run = async (memberRunMode, detail) => {
    hubConfig.getConfig = () => ({ ...realGet(), memberRunMode });
    const meeting = { id: 'ca', groupChat: true, subSessions: [], slotSpecs: [] };
    const created = [];
    try {
      await withNoCapabilityProbe(() => memberAdder(meeting, created)('ca', 'codeagent', { model: 'GLM-5.2-WX', cwd: 'D:/w', ...(detail ? { detail } : {}) }));
    } finally { hubConfig.getConfig = realGet; }
    const o = created[0][1];
    return [o.codeagentRunMode, !!o.codeagentMemberCard, !!o.memberReadOnly];
  };
  assert.deepEqual(await run('card', { codeagentRunMode: 'pty' }), ['pty', false, false], 'explicit terminal is not overridden by the card default');
  assert.deepEqual(await run('card', null), ['serve', true, true], 'no choice: card member as before');
  assert.deepEqual(await run('card', { codeagentRunMode: 'serve' }), ['serve', true, true]);
  assert.deepEqual(await run('pty', { codeagentRunMode: 'serve' }), ['pty', false, false], 'global switch off beats an explicit card choice');
  // 卡片成员由成员守卫作答：权限档不起作用，置灰并说明；目录限制说明不再说「改用终端」。
  const { wc, restore } = loadController({ config: { memberRunMode: 'card', codeagentRunMode: 'pty' } });
  try {
    await wc.loadSessionDefaults();
    const byKey = Object.fromEntries(wc.memberLaunchFields('codeagent', { kind: 'codeagent' }).fields.map(f => [f.key, f]));
    assert.match(byKey.codeagentRunMode.options[0].label, /卡片模式/, 'follows the member switch (card), not the plain session run mode (pty)');
    assert.equal(byKey.permissionMode.disabled, true);
    assert.match(byKey.permissionMode.hint, /成员守卫/);
    assert.doesNotMatch(byKey.workspaceGuard.hint, /改用终端/);
    const pty = Object.fromEntries(wc.memberLaunchFields('codeagent', { kind: 'codeagent', detail: { codeagentRunMode: 'pty' } }).fields.map(f => [f.key, f]));
    assert.notEqual(pty.permissionMode.disabled, true, 'terminal members can pick a tier');
  } finally { restore(); }
});

test('P1-3 editing a running member also writes the session file, so restart / resume does not read the old workspace guard back', async () => {
  await withDataDir('member-live-', async store => {
    store.saveSessionFile('l1', { hubId: 'l1', kind: 'claude', title: 'x', meetingId: 'lv', permissionMode: 'bypassPermissions' });
    const meeting = { id: 'lv', groupChat: true, subSessions: ['l1'], slotSpecs: [{ memberId: 'm1', kind: 'claude' }] };
    const patches = [];
    const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
      sessionManager: { getSession: () => ({ id: 'l1', kind: 'claude' }), updateSessionMeta: (sid, patch) => patches.push(patch) },
      restartSession: async () => ({ ok: true }) });
    await handles['meeting-member:update-spec'](null, { meetingId: 'lv', index: 0, changed: [], spec: { kind: 'claude', detail: { workspaceGuard: true } } });
    assert.equal(patches.at(-1).workspaceGuard, true, 'memory record');
    const file = store.loadSessionFile('l1');
    assert.equal(file.workspaceGuard, true, 'session file written right away');
  });
  // 主线的安全边界不动：目录限制仍不随重启覆盖参数生效。
  assert.match(fs.readFileSync(path.join(ROOT, 'main/ipc/resume-session-handlers.js'), 'utf8'), /PROTECTED_OVERRIDE_KEYS = new Set\(\[[^\]]*'workspaceGuard'/);
});

test('P1-5 a bound CodeAgent terminal member keeps its permission (restart cannot change it); the dialog locks it with the reason', async () => {
  const meeting = { id: 'ct', groupChat: true, subSessions: ['c1', 'c2'],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent', detail: { permissionMode: 'plan' } }, { memberId: 'm2', kind: 'codeagent', detail: { permissionMode: 'plan' } }] };
  const sessions = { c1: { id: 'c1', kind: 'codeagent', ccSessionId: 'cc-1' }, c2: { id: 'c2', kind: 'codeagent', codeagentRunMode: 'serve', ccSessionId: 'cc-2' } };
  const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {},
    sessionManager: { getSession: sid => sessions[sid] || null, updateSessionMeta() {} }, restartSession: async () => ({ ok: true }) });
  const bound = await handles['meeting-member:update-spec'](null, { meetingId: 'ct', index: 0, changed: [], spec: { kind: 'codeagent', detail: { permissionMode: 'default' } } });
  assert.equal(bound.spec.detail.permissionMode, 'plan', 'terminal member keeps the permission it was opened with');
  assert.deepEqual(await handles['meeting-member:edit-info'](null, { meetingId: 'ct', index: 0 }), { ok: true, plain: true, codeagentTerminal: true });
  // 卡片成员不在此列（不受这条限制）。
  assert.equal((await handles['meeting-member:edit-info'](null, { meetingId: 'ct', index: 1 })).codeagentTerminal, false);
  const locked = detailModal.lockFields([{ key: 'permissionMode', value: 'plan', options: [] }], { mode: 'edit', lockPermission: 'terminal' })[0];
  assert.equal(locked.disabled, true);
  assert.equal(locked.value, 'plan', 'shows the tier it keeps');
  assert.match(locked.hint, /移除成员后重新添加/);
});

test('P2-3 orchestration ticked at create time and squad rooms lock the permission tier in the dialog', async () => {
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.match(modal, /lockPermission: \(\) => !!_orchestrationPayload\(\)/);
  const dialog = fs.readFileSync(path.join(ROOT, 'renderer/group-member-dialog.js'), 'utf8');
  assert.match(dialog, /lockFields\(result\.fields, \{ mode: 'create', lockPermission: !!adapter\.lockPermission\?\.\(\) \}\)/);
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'edit-info-squad-'));
  try {
    fs.mkdirSync(path.join(dataDir, 'squad'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'squad', 'sq.json'), JSON.stringify({ enabled: true }));
    const meeting = { id: 'sq', groupChat: true, subSessions: ['x1'], slotSpecs: [{ memberId: 'm1', kind: 'claude' }] };
    const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: () => {}, getHubDataDir: () => dataDir, fs, path,
      sessionManager: { getSession: () => ({ id: 'x1', kind: 'claude' }) } });
    assert.equal((await handles['meeting-member:edit-info'](null, { meetingId: 'sq', index: 0 })).plain, false);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('P2-4 unticking and re-ticking the same box is not a change (key order does not matter)', () => {
  assert.equal(detailModal.sameDetail({ permissionMode: 'plan', workspaceGuard: true }, { workspaceGuard: true, permissionMode: 'plan' }), true);
  assert.equal(detailModal.sameDetail({ workspaceGuard: true }, {}), false);
  assert.equal(detailModal.sameDetail(undefined, {}), true);
});

test('P1-4 group DSH run mode follows the routes group DSH cards actually allow (proxy, named source, own API), and the release switch', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('DSH card run mode is company-only'); return; }
  const fieldOf = async (backend, config, spec = {}, provider = {}) => {
    const { wc, restore } = loadController({ config, companyProviders: { 'deepseek-acp': { backend, ...provider } } });
    try {
      await wc.loadSessionDefaults();
      await wc.loadMemberLaunchState('deepseek-acp');
      return wc.memberLaunchFields('deepseek-acp', { kind: 'deepseek-acp', ...spec }).fields.find(f => f.key === 'cardRunMode');
    } finally { restore(); }
  };
  const on = { groupChatCardMembers: { dsh: true }, cardRunModes: { 'deepseek-acp': 'card' } };
  const proxy = await fieldOf('proxy', on);
  assert.ok(proxy, 'company model / gateway');
  assert.match(proxy.options[0].label, /卡片模式/);
  const ownApi = await fieldOf('api', on, {}, { baseURL: 'https://dsh.example/v1' });
  assert.ok(ownApi && ownApi.disabled !== true, 'own API (group chat only, switch on)');
  // 自有接口没填接口地址：建卡片会直接报错，置灰并指路去设置填写。
  const noUrl = await fieldOf('api', on);
  assert.equal(noUrl.disabled, true);
  assert.match(noUrl.hint, /接口地址/);
  // 「跟随设置」的当前值：设置里没显式写过 cardRunModes 时跟随 DSH 结构化开关（出厂开 = 卡片），写过按写的。
  assert.match((await fieldOf('proxy', { groupChatCardMembers: { dsh: true } })).options[0].label, /卡片模式/);
  assert.match((await fieldOf('proxy', { groupChatCardMembers: { dsh: true }, structuredPrimaryByKind: { dsh: false } })).options[0].label, /终端模式/);
  assert.match((await fieldOf('proxy', { groupChatCardMembers: { dsh: true }, cardRunModes: { 'deepseek-acp': 'pty' }, cardRunModesSet: { 'deepseek-acp': true } })).options[0].label, /终端模式/);
  assert.ok(await fieldOf('local', on, { companyGatewayId: 'src_b' }), 'named API source');
  assert.equal(await fieldOf('local', on), undefined, 'no usable route: no run mode');
  assert.equal(await fieldOf('api', on, { sessionLine: { companyRoute: 'api', cliApiProfileId: 'p1' } }), undefined, 'named API account: not a card route');
  // 开关关着：照样显示但置灰，说明成员走终端。
  const off = await fieldOf('proxy', { groupChatCardMembers: { dsh: false }, cardRunModes: { 'deepseek-acp': 'card' } });
  assert.equal(off.disabled, true);
  assert.match(off.hint, /开关未打开/);
  assert.match(off.options[0].label, /终端模式/);
});

// ── 2026-12-08 复核 67d8249e2 残留 ──
function persistWith(list, sessions, previous = []) {
  const persistence = require('../main/ipc/persistence-handlers');
  const saved = {};
  let last = previous;
  persistence.handlePersistSessions(list, [], {
    sessionManager: { getSession: id => sessions[id], _openOwners: () => ({ owner: () => null, editClosed: (_i, f) => f(), editSessions: (_i, f) => f() }) },
    getLiveSession: () => null,
    getLastPersistedSessions: () => last, setLastPersistedSessions: v => { last = v; },
    getLastPersistedSessionIds: () => new Set(previous.map(s => s.hubId)), setLastPersistedSessionIds() {},
    getLastPersistedMeetingIds: () => new Set(), setLastPersistedMeetingIds() {},
    getImmersiveByMeeting: () => ({}), meetingManager: { getAllMeetings: () => [] }, meetingStore: {},
    sessionStore: { markDirty: (id, value) => { saved[id] = value; }, loadSessionFile: () => null }, stateStore: { save() {} },
  });
  return saved;
}

test('P1-1a a model that defaults onto a named API source names the source even when the dropdown was not touched', () => {
  const fields = [{ key: 'model', scope: 'spec', type: 'select', value: 'gw@src_b:only-b', options: [{ value: 'gw@src_b:only-b' }] }];
  const spec = detailModal.applyFieldValues({ kind: 'claude' }, fields, { model: 'gw@src_b:only-b' });
  assert.equal(spec.model, 'only-b');
  assert.equal(spec.companyGatewayId, 'src_b', 'named source carried even without touching the dropdown');
  assert.deepEqual(require('../renderer/launch-model-cards').memberSaveRequests([{ kind: 'claude', model: spec.model, companyGatewayId: spec.companyGatewayId }],
    { claude: { backend: 'proxy', apiSources: [{ id: 'src_b', label: 'B', models: [{ id: 'only-b' }] }] } }), [], 'global source setting untouched');
  // 默认源、非网关模型没动下拉时照旧不写源（默认路径不变）。
  const plain = detailModal.applyFieldValues({ kind: 'claude' }, [{ ...fields[0], value: 'gw:shared' }], { model: 'gw:shared' });
  assert.equal('companyGatewayId' in plain, false);
});

test('P1-3a/b autosave keeps the main-process launch config of running group members (unticked guard is not revived, saved edits are not reverted)', () => {
  const live = { m1: { id: 'm1', kind: 'claude', meetingId: 'g', permissionMode: 'plan', mcpProfile: 'none', effort: 'low', workspaceGuard: undefined } };
  const stale = { hubId: 'm1', kind: 'claude', cwd: 'D:/w', title: 'm', meetingId: 'g', permissionMode: 'bypassPermissions', mcpProfile: 'full', effort: 'high', workspaceGuard: true };
  // 上次落盘里还是旧的 true / 旧档；界面快照也是旧值。
  const saved = persistWith([{ ...stale }], live, [{ ...stale, updatedAt: 1 }]);
  assert.deepEqual([saved.m1.workspaceGuard, saved.m1.permissionMode, saved.m1.mcpProfile, saved.m1.effort], [false, 'plan', 'none', 'low']);
  // 非群聊会话不受影响（仍按原来的合并规则）。
  const plain = persistWith([{ hubId: 'p1', kind: 'claude', cwd: 'D:/w', title: 'p', permissionMode: 'acceptEdits' }], { p1: { id: 'p1', kind: 'claude', permissionMode: 'plan' } });
  assert.equal(plain.p1.permissionMode, 'acceptEdits');
});

test('P1-3b saving a running member tells the renderer (session-updated), so its snapshot is not stale', async () => {
  await withDataDir('member-notify-', async () => {
    const meeting = { id: 'nt', groupChat: true, subSessions: ['n1'], slotSpecs: [{ memberId: 'm1', kind: 'claude' }] };
    const record = { id: 'n1', kind: 'claude', meetingId: 'nt' };
    const sent = [];
    const handles = registerWith({ meetingManager: fakeMeetingManager(meeting), sendToRenderer: (...a) => sent.push(a),
      sessionManager: { getSession: () => record, updateSessionMeta: (_sid, patch) => Object.assign(record, patch) }, restartSession: async () => ({ ok: true }) });
    await handles['meeting-member:update-spec'](null, { meetingId: 'nt', index: 0, changed: [], spec: { kind: 'claude', detail: { permissionMode: 'plan' } } });
    const update = sent.find(([channel]) => channel === 'session-updated');
    assert.ok(update, 'session-updated sent');
    assert.equal(update[1].session.permissionMode, 'plan');
  });
});

test('P2-5 / P2-6 dormant members fall back to the spec line; CodeAgent edits follow the actual run mode; hidden choices do not linger', async () => {
  const modal = fs.readFileSync(path.join(ROOT, 'renderer/meeting-create-modal.js'), 'utf8');
  assert.match(modal, /const lineSource = live \|\| raw;/);
  const { wc, restore } = loadController({ config: { memberRunMode: 'card' } });
  try {
    await wc.loadSessionDefaults();
    // 卡片成员退回了终端：权限档可选（以实际运行方式为准）。
    const fell = wc.memberLaunchFields('codeagent', { kind: 'codeagent', sessionLine: { codeagentRunMode: 'pty' } }).fields.find(f => f.key === 'permissionMode');
    assert.notEqual(fell.disabled, true);
  } finally { restore(); }
  const src = fs.readFileSync(path.join(ROOT, 'renderer/member-detail-modal.js'), 'utf8');
  assert.match(src, /field\.scope === FIELD_SCOPES\.detail && field\.disabled && field\.key in spec\.detail/);
});

test('P2-8 group DSH on a local line whose default model sits on a named API source shows the run mode on first open, and saving names that source', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('DSH card run mode is company-only'); return; }
  const { wc, restore } = loadController({ config: { groupChatCardMembers: { dsh: true } },
    companyProviders: { 'deepseek-acp': { backend: 'local', apiSources: [{ id: 'src_b', label: 'B 源', models: [{ id: 'only-b' }] }] } } });
  try {
    await wc.loadSessionDefaults();
    await wc.loadMemberLaunchState('deepseek-acp');
    const fields = wc.memberLaunchFields('deepseek-acp', { kind: 'deepseek-acp' }).fields;
    const model = fields.find(f => f.key === 'model');
    assert.equal(model.value, 'gw@src_b:only-b', 'default lands on the named source');
    assert.ok(fields.some(f => f.key === 'cardRunMode'), 'run mode shown on first open');
    const saved = detailModal.applyFieldValues({ kind: 'deepseek-acp' }, fields, detailModal.fieldValues(fields));
    assert.equal(saved.companyGatewayId, 'src_b', 'untouched dropdown still names the source');
  } finally { restore(); }
});

test('#684 ③ member run mode stopped (memberRunMode=pty) greys out the group DSH run mode even with the group switch on', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('DSH card run mode is company-only'); return; }
  const fieldOf = async config => {
    const { wc, restore } = loadController({ config, companyProviders: { 'deepseek-acp': { backend: 'proxy' } } });
    try {
      await wc.loadSessionDefaults();
      await wc.loadMemberLaunchState('deepseek-acp');
      return wc.memberLaunchFields('deepseek-acp', { kind: 'deepseek-acp' }).fields.find(f => f.key === 'cardRunMode');
    } finally { restore(); }
  };
  const stopped = await fieldOf({ memberRunMode: 'pty', groupChatCardMembers: { dsh: true } });
  assert.equal(stopped.disabled, true);
  assert.match(stopped.hint, /关停/);
  assert.match(stopped.options[0].label, /终端模式/);
  const running = await fieldOf({ memberRunMode: 'card', groupChatCardMembers: { dsh: true } });
  assert.notEqual(running.disabled, true);
});

// ── 负责人 #1036：讨论群里成员只读，界面却显示「完全放行 / Bypass Permissions」，被拦时用户不知道为什么、怎么办 ──
// 用真实的会议创建分支（createMeetingSubAdder）、真实的 IPC（meeting-member:set-writable）和真实的成员守卫（createMemberGuard）。
test('#1036 讨论群只读成员：被拦时拒绝原因写清、界面收到提示并有「让这位成员可写」按钮；点了以后守卫当场放行，重启这位成员、会话只读标记撤掉', async () => {
  const os = require('node:os');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-ux-'));
  const hubConfig = require('../core/hub-config');
  const realGet = hubConfig.getConfig;
  hubConfig.getConfig = () => ({ ...realGet(), memberRunMode: 'card' });
  try {
    const meeting = { id: 'ro1', groupChat: true, subSessions: [], participants: [], slotSpecs: [] };
    const created = [];
    await withNoCapabilityProbe(() => memberAdder(meeting, created)('ro1', 'codeagent', { model: 'GLM-5.2-WX', cwd: 'D:/w' }));
    const [, opts] = created[0];
    const sid = meeting.subSessions[0];
    assert.equal(opts.memberReadOnly, true, '讨论群的 CodeAgent 卡片成员默认只读（默认不改）');
    const live = { [sid]: { id: sid, kind: 'codeagent', cwd: 'D:\\Work\\x', meetingId: 'ro1', memberReadOnly: true, codeagentRunMode: 'serve' } };
    const manager = fakeMeetingManager(meeting);
    const blocked = [];
    const guard = require('../main/team/member-guard').createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }),
      getSession: id => live[id] || null, getMeeting: id => manager.getMeeting(id), hubDataDir: dataDir, isolated: true,
      logger: { warn() {} }, workRoots: [], onReadOnlyBlocked: info => blocked.push(info) });
    const write = () => guard.checkCard({ sessionId: sid, meetingId: 'ro1', readOnly: true, cwd: 'D:\\Work\\x',
      toolName: 'Write', toolInput: { file_path: 'D:\\Work\\x\\agents.md' } });

    // ① 被拦：成员收到的原因说清是讨论群只读、和权限档无关、出路是什么；界面收到这一位的拦截提示。
    const denied = await write();
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /讨论群.*只读/);
    assert.match(denied.reason, /和你的权限档无关/);
    assert.match(denied.reason, /详细配置 · 运行与权限.*在讨论群里允许改文件与运行命令/);
    assert.doesNotMatch(denied.reason, /<[^>]*成员名>/, '不露占位符');
    assert.doesNotMatch(denied.reason, /卡片上点/, '按钮在群面板顶部横幅里，不在成员卡片上（#1041）');
    assert.deepEqual(blocked.map(b => [b.sessionId, b.meetingId]), [[sid, 'ro1']]);
    // 界面横幅：一句人话 + 按钮（按钮带这位成员的会话号，点了走 meeting-member:set-writable）。
    const notice = require('../renderer/groupchat-readonly-notice');
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const banner = notice.bannerHtml({ kind: 'readonly', sid, name: 'm1', phase: 'idle' }, esc);
    assert.match(banner, /这是讨论群，成员只读/);
    assert.ok(banner.includes(`data-gc-banner-readonly-writable="${sid}"`) && banner.includes('让 m1 可写'), banner);
    assert.match(notice.bannerHtml({ kind: 'readonly', sid, name: 'm1', phase: 'working' }, esc), /disabled>正在放开并重启 m1…/);

    // ② 点「让这位成员可写」：记进成员详细配置、会话只读标记撤掉、原地重启这位成员。
    const restarts = [], patches = [], sent = [];
    const handles = registerWith({ meetingManager: manager, sendToRenderer: (...a) => sent.push(a),
      sessionManager: { getSession: id => live[id] || null, updateSessionMeta: (id, patch) => { patches.push([id, patch]); Object.assign(live[id], patch); } },
      restartSession: async (id, overrides, options) => { restarts.push([id, overrides, options]); return { ok: true }; } });
    const result = await handles['meeting-member:set-writable'](null, { meetingId: 'ro1', sessionId: sid, writable: true });
    assert.equal(result.ok, true);
    assert.equal(result.restarted, true);
    assert.match(result.note, /可写.*重启/);
    assert.equal(meeting.slotSpecs[0].detail.memberWritable, true);
    assert.deepEqual(patches, [[sid, { memberReadOnly: undefined }]]);
    assert.deepEqual(restarts, [[sid, null, { relaunch: true, reason: 'member-writable' }]]);
    assert.ok(sent.some(([channel]) => channel === 'meeting-updated'));
    assert.match(notice.bannerHtml({ kind: 'readonly', sid, name: 'm1', ...notice.resultPatch(result, 'm1') }, esc), /已放开/);

    // ③ 守卫当场按可写判（重启前旧的 readOnly 标记还在也放行）；同一个工作目录里改文件放行。
    assert.equal((await write()).decision, 'allow');
    assert.equal((await guard.checkCard({ sessionId: sid, meetingId: 'ro1', readOnly: false, cwd: 'D:\\Work\\x',
      toolName: 'Edit', toolInput: { file_path: 'D:\\Work\\x\\a.js' } })).decision, 'allow');
    assert.equal(blocked.length, 1, '放开后不再弹拦截提示');

    // ④ 重建这位成员走同一个创建分支：放开过的不再设只读。
    const again = [];
    const room2 = { id: 'ro2', groupChat: true, subSessions: [], participants: [], slotSpecs: [] };
    await withNoCapabilityProbe(() => memberAdder(room2, again)('ro2', 'codeagent', { model: 'GLM-5.2-WX', cwd: 'D:/w', detail: { memberWritable: true } }));
    assert.equal(!!again[0][1].memberReadOnly, false);
    assert.equal(handlers.sanitizeMemberDetail('claude', { memberWritable: true }), null, '只有 CodeAgent 讨论群成员有这个开关');

    // ⑤ 改回只读：守卫当场恢复拦截。
    const back = await handles['meeting-member:set-writable'](null, { meetingId: 'ro1', sessionId: sid, writable: false });
    assert.equal(back.ok, true);
    assert.equal((await write()).decision, 'deny');
    // 开发群不需要放开。
    const devRoom = { id: 'dv', groupChat: true, mode: 'dev', subSessions: ['d1'], slotSpecs: [{ kind: 'codeagent' }] };
    const devHandles = registerWith({ meetingManager: fakeMeetingManager(devRoom), sendToRenderer() {}, sessionManager: { getSession: () => null } });
    assert.match((await devHandles['meeting-member:set-writable'](null, { meetingId: 'dv', sessionId: 'd1' })).note, /开发群/);
  } finally { hubConfig.getConfig = realGet; fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('#1036 只读成员的权限显示和实际一致：权限条写「只读（讨论群）」、详细配置的默认项也写只读，不再写「完全放行」', async () => {
  const sw = require('../core/session-permission-switch');
  const member = { id: 'g1', kind: 'codeagent', meetingId: 'ro1', memberReadOnly: true, codeagentRunMode: 'serve' };
  const info = sw.menuFor(member);
  assert.equal(info.currentLabel, '只读（讨论群）');
  assert.match(info.reason, /讨论群.*只读.*在讨论群里允许改文件与运行命令/);
  assert.doesNotMatch(info.reason, /<成员名>/);
  assert.doesNotMatch(info.reason, /卡片上点/);
  assert.notEqual(sw.menuFor({ ...member, memberReadOnly: undefined }).currentLabel, '只读（讨论群）', '放开或开发群的成员照旧显示权限档');
  const { wc, restore } = loadController({ config: { memberRunMode: 'card', codeagentRunMode: 'pty' } });
  try {
    await wc.loadSessionDefaults();
    const field = spec => wc.memberLaunchFields('codeagent', spec).fields.find(f => f.key === 'permissionMode');
    const ro = field({ kind: 'codeagent', sessionLine: { memberReadOnly: true } });
    assert.equal(ro.options[0].label, '只读（讨论群）');
    assert.doesNotMatch(ro.options[0].label + ro.hint, /完全放行|Bypass/i);
    assert.match(ro.hint, /在讨论群里允许改文件与运行命令/);
    assert.doesNotMatch(ro.hint, /<成员名>/);
    assert.doesNotMatch(ro.hint, /卡片上点/);
    assert.equal(field({ kind: 'codeagent', detail: { memberWritable: true } }).options[0].label, '可写（讨论群里已单独放开）');
  } finally { restore(); }
  // 渲染层存会话时残留的只读标记，以主进程为准撤掉（放开后不被盖回）。
  const src = fs.readFileSync(path.join(ROOT, 'main/ipc/persistence-handlers.js'), 'utf8');
  assert.match(src, /else if \(authoritative\) delete session\.memberReadOnly;/);
});
