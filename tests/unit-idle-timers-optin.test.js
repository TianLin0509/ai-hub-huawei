'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

function trackIntervals() {
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  const active = new Map();
  let created = 0;
  global.setInterval = function wrappedSetInterval(fn, ms, ...args) {
    const handle = origSet.call(global, fn, ms, ...args);
    created += 1;
    active.set(handle, { ms, fn });
    return handle;
  };
  global.clearInterval = function wrappedClearInterval(handle) {
    active.delete(handle);
    return origClear.call(global, handle);
  };
  return {
    get activeCount() { return active.size; },
    get createdCount() { return created; },
    activeDelays() { return [...active.values()].map(v => v.ms); },
    restore() {
      for (const h of [...active.keys()]) origClear.call(global, h);
      active.clear();
      global.setInterval = origSet;
      global.clearInterval = origClear;
    },
  };
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('包4#12 LanPoolService: 未开启共享也未连接主机时 startWatchdog 不挂定时器，启用后挂起、关闭后清理', async t => {
  const dir = mkTempDir('hub-lanpool-optin-');
  const tracker = trackIntervals();
  const { LanPoolService } = require('../main/lan-pool-service');
  const pool = require('../core/lan-pool');
  const svc = new LanPoolService({
    dataDir: dir,
    proxyService: { state: 'stopped', syncWithConfig: async () => {}, lastStatus: {} },
  });
  t.after(async () => {
    await svc.stop();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  svc.startWatchdog();
  assert.equal(tracker.activeCount, 0, '未开共享未连主机时应 0 定时器');

  const cur = pool.read(dir);
  pool.write(dir, { ...cur, client: { enabled: true, url: 'http://127.0.0.1:1', token: 't' } });
  svc.syncWatchdog();
  assert.equal(tracker.activeCount, 1, '开启 client 后应挂起 watchdog 定时器');
  assert.deepEqual(tracker.activeDelays(), [30000]);

  await svc.disconnect();
  assert.equal(tracker.activeCount, 0, '断开连接后应立即清掉 watchdog 定时器');
});

test('包4#12 claude-account-switch: 无托管 Claude 会话且未开 prefresh 时 0 定时器，出现会话拉起、关闭即停', t => {
  const dir = mkTempDir('hub-claude-switch-optin-');
  const tracker = trackIntervals();
  const { createClaudeAccountSwitch } = require('../main/claude-account-switch');

  const sessions = new Map();
  const emitter = new EventEmitter();
  const sessionManager = Object.assign(emitter, {
    getAllSessions: () => [...sessions.values()],
    getSession: id => sessions.get(id) || null,
    updateSessionMeta: (id, patch) => {
      const s = sessions.get(id);
      if (!s) return null;
      Object.assign(s, patch);
      return s;
    },
  });
  let prefresh = false;
  const sw = createClaudeAccountSwitch({
    sessionManager,
    broker: { getCredentials: async () => ({}), prefresh: async () => {} },
    profiles: () => [],
    scopeFor: () => 'default',
    sendToPty: async () => ({ ok: true }),
    saveSession: () => {},
    prefreshEnabled: () => prefresh,
  });
  t.after(() => {
    sw.stop();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  sw.start();
  assert.equal(tracker.activeCount, 0, '无托管 Claude 会话且未开 prefresh 时应 0 定时器');

  const claudeSession = {
    id: 's1', kind: 'claude', agentRuntime: 'pty',
    claudeRuntimeHome: path.join(dir, 'home'), claudeProfile: 'p1', ccSessionId: 'cc-1',
  };
  sessions.set('s1', claudeSession);
  sessionManager.emit('session-updated', claudeSession);
  assert.equal(tracker.activeCount, 1, '出现托管 Claude PTY 会话后应拉起 30s 定时器');
  assert.deepEqual(tracker.activeDelays(), [30000]);

  sessions.delete('s1');
  sw.forget('s1');
  assert.equal(tracker.activeCount, 0, '托管会话关闭后应清掉 30s 定时器');

  prefresh = true;
  sw.syncTimer();
  assert.equal(tracker.activeCount, 1, '开启 prefresh 后应挂起 30s 定时器');
});

test('包4#12 answer-file-monitor: 0 个活跃群聊时 0 定时器，新建第一个群聊/唤醒群聊立即自动挂上监视、休眠或关闭即撤', t => {
  const dir = mkTempDir('hub-answer-monitor-optin-');
  const tracker = trackIntervals();
  const { createAnswerFileMonitor } = require('../main/groupchat/answer-file-monitor');
  const { MeetingRoomManager } = require('../core/meeting-room');

  const meetingManager = new MeetingRoomManager();
  // 模拟重启恢复的休眠群聊：不应拉起监视
  meetingManager.restoreMeeting({ id: 'dormant-room', title: '休眠群', groupChat: true });

  const monitor = createAnswerFileMonitor({
    getHubDataDir: () => dir,
    getOrchestrator: () => ({ state: { answerFiles: null, revision: 1, messages: [] } }),
    meetingManager,
    sendToRenderer: () => {},
    logger: { warn() {}, error() {} },
  });
  t.after(() => {
    monitor.dispose();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  monitor.start();
  assert.equal(tracker.activeCount, 0, '仅有休眠群聊时不应挂 15s 定时器');

  // 新建第一个活跃群聊：无需等渲染进程 get-state 或先有 answerFiles，监视器立即自动挂起
  const created = meetingManager.createMeeting({ title: '首个新建群聊', groupChat: true });
  assert.equal(tracker.activeCount, 1, '新建第一个群聊应立刻拉起 15s 定时器与目录订阅');
  assert.deepEqual(tracker.activeDelays(), [15000]);

  // 休眠该群聊 → 立即自动撤下定时器
  meetingManager.updateMeeting(created.id, { status: 'dormant' });
  assert.equal(tracker.activeCount, 0, '全部群聊休眠后应立即撤下 15s 定时器');

  // 唤醒该群聊 → 立即重新拉起
  meetingManager.updateMeeting(created.id, { status: 'idle' });
  assert.equal(tracker.activeCount, 1, '唤醒群聊后应重新拉起 15s 定时器');

  // 关闭该群聊 → 立即自动撤下
  meetingManager.closeMeeting(created.id);
  assert.equal(tracker.activeCount, 0, '关闭最后一个群聊后应立即撤下 15s 定时器');

  // dispatcher 接线核验：registerAnswerFile 后经 onAnswerFileRegistered 触发 monitor.reconcile
  const dispatcherSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'groupchat', 'dispatcher.js'), 'utf8');
  assert.match(dispatcherSrc, /onAnswerFileRegistered\?\.\(meetingId\)/, 'dispatcher 在 registerAnswerFile 后应触发 onAnswerFileRegistered');
});

test('包4#12 delivery-engine: 无交付任务时 startWatching 0 定时器，start 拉起、cancel 立即停掉', async t => {
  const dir = mkTempDir('hub-delivery-optin-');
  const tracker = trackIntervals();
  const { createDeliveryEngine } = require('../main/groupchat/delivery-engine');

  const meeting = {
    id: 'm-deliv',
    groupChat: true,
    workspace: dir,
    status: 'idle',
    subSessions: ['sub-1'],
    slotSpecs: [{ memberId: 'm1', title: 'M1' }],
    serialWorkflow: {
      deliveryVersion: 1,
      enabled: true,
      deliveryKind: 'analysis',
      deliveryStages: [{ name: '阶段1', phase: 'research', members: ['m1'], after: 'end', prompt: '执行' }],
    },
  };
  const engine = createDeliveryEngine({
    meetingManager: {
      getMeeting: id => (id === 'm-deliv' ? meeting : null),
      setParticipants: () => {},
      updateMeeting: () => meeting,
    },
    sessionManager: { getSession: () => null },
    getHubDataDir: () => dir,
    getDispatcher: () => ({
      dispatchGroupChatTurn: () => new Promise(() => {}),
      interruptMeetingTurn: () => {},
    }),
    ensureMemberReady: async () => {},
    getMembers: () => [{ memberId: 'm1', displayName: 'M1', sid: 'sub-1' }],
    logger: { warn() {}, error() {} },
  });
  t.after(() => {
    engine.dispose();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  engine.startWatching();
  assert.equal(tracker.activeCount, 0, '无进行中交付任务时 startWatching 应 0 定时器');

  await engine.start('m-deliv', '测试交付目标');
  assert.equal(tracker.activeCount, 1, '发起交付任务后应拉起 2s 定时器');
  assert.deepEqual(tracker.activeDelays(), [2000]);

  engine.cancel('m-deliv');
  assert.equal(tracker.activeCount, 0, '取消交付任务后应清掉 2s 定时器');
});

test('包4#12 orchestration/service: 0 个编排群时不启 bridge 不挂 3s 定时器，建群按需拉起、关群自动停掉', async t => {
  const dir = mkTempDir('hub-orch-optin-');
  const tracker = trackIntervals();
  const { createOrchestrationService, PURPOSE } = require('../main/orchestration/service');

  const meetings = new Map();
  const sessions = new Map();
  const service = createOrchestrationService({
    meetingManager: {
      getAllMeetings: () => [...meetings.values()],
      getMeeting: id => meetings.get(id) || null,
      updateMeeting: (id, patch) => {
        const m = meetings.get(id);
        if (m) Object.assign(m, patch);
        return m;
      },
      setParticipants: () => {},
    },
    sessionManager: {
      getSession: id => sessions.get(id) || null,
      isAgentTurnActive: () => false,
    },
    getHubDataDir: () => dir,
    getDispatcher: () => ({ groupMembersForMeeting: () => [] }),
    getDeliveryEngine: () => ({ stop: () => {} }),
    logger: { warn() {}, error() {} },
  });
  t.after(() => {
    service.stop();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { endpointFile } = await service.start();
  assert.equal(tracker.activeCount, 0, '0 个编排群时不应挂 3s 定时器');
  assert.equal(fs.existsSync(endpointFile), false, '0 个编排群时不应启动 HTTP bridge / 写 endpointFile');

  const launch = service.launchOptions('claude', 'orch-sid-1');
  sessions.set(launch.id, { id: launch.id, purpose: PURPOSE, status: 'idle', kind: 'claude' });
  meetings.set('om1', {
    id: 'om1',
    groupChat: true,
    status: 'idle',
    subSessions: [launch.id],
    slotSpecs: [{ memberId: 'm1' }],
    orchestration: { enabled: true },
  });
  service.onMeetingCreated('om1');

  assert.equal(tracker.activeCount, 1, '创建编排群后应拉起 3s 定时器');
  assert.deepEqual(tracker.activeDelays(), [3000]);

  for (let i = 0; i < 40 && !fs.existsSync(endpointFile); i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(endpointFile), true, '建编排群后 bridge 应自动启动并写出 endpointFile');

  // 关闭编排群后，下一次 tick 应自动清掉定时器
  meetings.get('om1').status = 'closed';
  const ticks = [];
  // 直接手动通过 freeze/unfreeze 触发 syncRuntime，再验证 tickAll 也会自停
  service.freeze();
  assert.equal(tracker.activeCount, 0, 'freeze 应暂停 3s 定时器');
  service.unfreeze();
  assert.equal(tracker.activeCount, 0, '全部编排群已关闭时 unfreeze 不应重启定时器');
  void ticks;
});

test('包4#12 team/service: 0 个活跃组队时 0 定时器，建队拉起、全员结束自动停掉', async t => {
  const dir = mkTempDir('hub-team-optin-');
  const tracker = trackIntervals();
  const { createTeamService } = require('../main/team/service');

  // 预先放一个「全部成员已离队且无待处理消息」的历史团队文件，验证不会触发空转定时器
  const teamsDir = path.join(dir, 'teams');
  fs.mkdirSync(teamsDir, { recursive: true });
  fs.writeFileSync(path.join(teamsDir, 'lead-old1.json'), JSON.stringify({
    leadSid: 'lead-old1',
    createdAt: Date.now() - 3600_000,
    updatedAt: Date.now() - 3600_000,
    plans: [],
    members: [{ memberId: 'm1', sid: 'sub-old', status: 'dismissed', dismissReason: 'lead' }],
    grants: [],
    messages: [{ id: 'msg1', from: 'lead', to: 'm1', state: 'sent', at: Date.now() - 3600_000 }],
  }));

  const sessions = new Map([
    ['lead-1', { id: 'lead-1', kind: 'codeagent', status: 'idle', cwd: dir }],
    ['mem-1', { id: 'mem-1', kind: 'codeagent', status: 'idle', cwd: dir }],
  ]);
  const service = createTeamService({
    getHubDataDir: () => dir,
    sessionManager: {
      getSession: id => sessions.get(id) || null,
      isAgentTurnActive: () => false,
    },
    createSession: async () => ({ id: 'mem-1' }),
    submitPrompt: async () => ({ ok: true }),
    logger: { warn() {}, error() {}, info() {} },
  });
  t.after(() => {
    service.stop();
    tracker.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  service.start();
  assert.equal(tracker.activeCount, 0, '仅有已全员离队的历史团队时不应挂 3s 定时器');

  service.attachMember({ leadSid: 'lead-1', sessionId: 'mem-1', role: '测试位', title: '测试成员' });
  assert.equal(tracker.activeCount, 1, '建立活跃团队成员后应立刻拉起 3s 定时器');
  assert.deepEqual(tracker.activeDelays(), [3000]);

  const team = service.teamOfLead('lead-1');
  const memberId = team.members[0].memberId;
  await service.invoke('lead-1', 'dismiss', { memberId });
  await service.flush('lead-1');
  service.tick();
  assert.equal(tracker.activeCount, 0, '全部成员离队且排队消息处理完后应自动停掉 3s 定时器');
});

test('包4#12 main.js devChatHistoryTimer: 改为按需启停而非顶层常驻 5s 定时器', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.doesNotMatch(src, /const\s+devChatHistoryTimer\s*=\s*setInterval\s*\(/, 'devChatHistoryTimer 不应无条件常驻启动');
  assert.match(src, /function\s+syncDevChatHistoryTimer\s*\(/, '应提供按需同步启停函数 syncDevChatHistoryTimer');
  assert.match(src, /if\s*\(\s*!found\s*&&\s*devChatHistoryTimer\s*\)/, '无活跃群聊会话时应在 tick 内自动清理定时器');
});
