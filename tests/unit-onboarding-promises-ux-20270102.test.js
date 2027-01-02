'use strict';
// 方向 7 综合回归测试（2027-01-02）：
// 1. 助理「答应过的事」点处理后从长期清单移除落盘、重启与 14 天后不复活、不再进入提醒/简报/AI 问答材料（#3512/#3513）；
// 2. 中文设置无空格子串/双字搜索命中「自动归档」「深色模式」「考勤域名」并保留英文空格多词规则（#3461）；
// 3. 「最近删除」恢复单个会话与群聊均立即推送事件刷新左侧列表、文案统一无矛盾（#3435）；
// 4. 非侵入式 3 步新手起步卡对老用户 100% 零打扰、全新零会话用户可见且可一键永久跳过、建会话后自动毕业（#3527/#3504/#3505）；
// 5. 左侧栏模块显隐默认全开、可按需隐藏与一键恢复、核心入口受保护不可隐藏（#3355/#3580）；
// 6. 工具选型与信息安全速查说明内容完整、入口齐全且通过公开版脱敏规则检查（#3289/#3606）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const madeDirs = [];
const tmpDir = (prefix = 't8-ux-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of madeDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

// =========================================================================
// 1. 助理「答应过的事」点办结后立即移除长期清单，重启与次日/过期均不复活（#3512/#3513）
// =========================================================================
test('#3512/#3513 助理承诺点「处理了」立即落盘移除，重启与 14 天后不复活，且不再进入简报、提醒与问答材料', () => {
  const { CompanyAssistant } = require('../core/company-assistant/service.js');
  const B = require('../core/company-assistant/brief.js');
  const AC = require('../core/company-assistant/answer-context.js');
  const R = require('../core/company-assistant/reminders.js');
  const D = require('../core/company-assistant/data.js');

  const dataDir = tmpDir('t8-assistant-');
  let clock = new Date('2027-01-05T10:00:00+08:00').getTime();
  const makeService = () => new CompanyAssistant({
    dataDir,
    noTools: true,
    now: () => clock,
    welinkRun: async () => ({ ok: true, stdout: '' }),
    getSession: () => null,
    getSessions: () => [],
    onChanged: () => {},
  });

  const svc = makeService();
  const day = D.dayKey(clock);
  const tomorrow = D.dayKey(clock + 86400000);
  const srcA = 'msg:c1:1001';
  const srcB = 'msg:c1:1002';

  // 预置两条长期承诺（一条无截止日、一条明天到期）与当天简报
  svc.saveState({
    commitments: [
      { source: srcA, text: '周五前把接口文档发给老张', due: tomorrow, sourceLabel: '私聊 · 张三', addedAt: clock - 3600000 },
      { source: srcB, text: '帮李四核对测试环境配置', due: null, sourceLabel: '私聊 · 李四', addedAt: clock - 3600000 },
    ],
  });
  svc.write(`brief-${day}.json`, {
    day,
    generatedAt: clock,
    by: 'ai',
    total: 2,
    sections: [{
      key: 'commitments',
      title: '你答应过的事',
      items: [
        { id: `commitments|${srcA}`, source: srcA, text: '周五前把接口文档发给老张', due: tomorrow, sourceLabel: '私聊 · 张三', top: true },
        { id: `commitments|${srcB}`, source: srcB, text: '帮李四核对测试环境配置', sourceLabel: '私聊 · 李四', top: true },
      ],
    }],
  });

  // 点「处理了」办结 srcA（有截止）和 srcB（无截止）中的 srcA
  svc.markDone(srcA, true);

  // 当场从当天简报、状态长期清单和落盘 state.json 移除
  assert.deepEqual(svc.state().commitments.map(c => c.source), [srcB], '点处理后长期清单应立即移除已办结承诺');
  const briefAfter = svc.brief(day);
  assert.deepEqual(briefAfter.sections[0].items.map(i => i.source), [srcB], '当天简报应立即移除已办结承诺');

  // 模拟软件重启（重新创建服务实例读取磁盘 state.json）
  const restarted = makeService();
  assert.deepEqual(restarted.state().commitments.map(c => c.source), [srcB], '重启后已办结承诺不得复活');

  // 再办结无截止日期的 srcB，并把时间快进 16 天（超过 state.done 14 天清理窗口）再触发一次 markDone 清理
  restarted.markDone(srcB, true);
  assert.deepEqual(restarted.state().commitments, [], '全部办结后长期清单应为空');
  clock += 16 * 86400000;
  restarted.markDone('msg:c1:other', true);
  const afterRestartLate = makeService();
  assert.deepEqual(afterRestartLate.state().commitments, [], '超过 14 天 done 记录过期后无截止承诺也绝不复活');

  // 历史遗留脏数据兼容：若旧版 state.json 里某条承诺已在 done 里但残留于 commitments
  const legacySnap = {
    login: { ok: true, uid: 'u1' },
    conversations: [{ id: 'c1', name: '张三', group: false }],
    messages: { c1: [{ sourceId: srcA, conv: 'c1', convName: '张三', mine: true, text: '我来把接口文档发给你', at: clock - 1000 }] },
    meetings: [],
    calendar: [],
    mails: [],
  };
  const legacyCommitments = [{ source: srcA, text: '把接口文档发给老张', due: D.dayKey(clock + 86400000), sourceLabel: '私聊 · 张三' }];
  const doneSet = new Set([srcA]);

  const fb = B.fallbackBrief(legacySnap, { day: D.dayKey(clock), now: clock, commitments: legacyCommitments, done: doneSet });
  assert.equal(fb.sections.some(s => s.key === 'commitments'), false, 'fallbackBrief 不得再输出已办结承诺');

  const prompt = B.briefPrompt(legacySnap, { day: D.dayKey(clock), now: clock, commitments: legacyCommitments, done: doneSet });
  assert.doesNotMatch(prompt, /把接口文档发给老张/, 'briefPrompt 不得把已办结承诺喂给模型');

  const merged = B.mergeCommitments(legacyCommitments, { generatedAt: clock, sections: [{ key: 'commitments', items: legacyCommitments }] }, D.dayKey(clock), { done: doneSet });
  assert.deepEqual(merged, [], 'mergeCommitments 不得把已办结承诺重新写回长期清单');

  const mat = AC.buildMaterial('我答应过什么事？', legacySnap, { now: clock, commitments: legacyCommitments, done: doneSet });
  assert.doesNotMatch(mat.text, /把接口文档发给老张/, '问答材料 commitmentsBlock 不得包含已办结承诺');

  // 到期提醒（前一天 18:00）与下班小结：已办结承诺不再提醒也不计入明天到期数
  const eveClock = new Date('2027-01-05T18:10:00+08:00').getTime();
  const notices = R.dueNotices({
    snapshot: legacySnap,
    settings: { workdays: [1, 2, 3, 4, 5], summaryTime: '18:00' },
    now: eveClock,
    commitments: [{ source: srcA, text: '把接口文档发给老张', due: '2027-01-06', sourceLabel: '私聊 · 张三' }],
    done: doneSet,
  });
  assert.equal(notices.some(n => n.kind === 'commitment-due'), false, '已办结承诺不得触发到期提醒');
  const summary = notices.find(n => n.kind === 'day-summary');
  assert.ok(summary);
  assert.doesNotMatch(summary.text, /明天到期/, '下班小结不得把已办结承诺算作明天到期');
});

test('#3512/#3513 「等你回复」一键全处理撤销时，共享出处的承诺也能完整恢复', () => {
  const { CompanyAssistant } = require('../core/company-assistant/service.js');
  const D = require('../core/company-assistant/data.js');
  const dataDir = tmpDir('t8-assistant-undo-');
  const clock = new Date('2027-01-05T11:00:00+08:00').getTime();
  const day = D.dayKey(clock);
  const svc = new CompanyAssistant({
    dataDir,
    noTools: true,
    now: () => clock,
    welinkRun: async () => ({ ok: true, stdout: '' }),
    getSession: () => null,
    getSessions: () => [],
    onChanged: () => {},
  });
  const shared = 'msg:c2:2001';
  svc.saveState({ commitments: [{ source: shared, text: '今天下午给回复', due: day }] });
  svc.write(`brief-${day}.json`, {
    day,
    generatedAt: clock,
    by: 'ai',
    total: 2,
    sections: [
      { key: 'awaiting', title: '等你回复', items: [{ id: `awaiting|${shared}`, source: shared, text: '王五等你回复' }] },
      { key: 'commitments', title: '你答应过的事', items: [{ id: `commitments|${shared}`, source: shared, text: '今天下午给回复' }] },
    ],
  });
  svc.markAwaitingDone();
  assert.deepEqual(svc.state().commitments, []);
  svc.restoreAwaiting();
  assert.deepEqual(svc.state().commitments.map(c => c.source), [shared]);
});

// =========================================================================
// 2. 中文设置无空格搜索（#3461）
// =========================================================================
test('#3461 中文设置搜索支持无空格子串与双字匹配，输入「自动归档」「深色模式」「考勤域名」立刻命中且保留英文空格规则', () => {
  const { searchFeatures } = require('../renderer/feature-search.js');

  const top = q => (searchFeatures(q)[0] || {});
  assert.equal(top('自动归档').name, '会话自动归档');
  assert.equal(top('关闭自动归档').name, '会话自动归档');
  assert.equal(top('自动归档在哪设置').name, '会话自动归档');
  assert.equal(top('深色模式').name, '主题');
  assert.equal(top('深色模式怎么开').name, '主题');
  assert.equal(top('考勤域名').name, '公司域名');
  assert.match(top('考勤域名').where, /考勤 → 设置/);
  assert.equal(top('OD考勤').name, '考勤页');
  assert.equal(top('MCP市场').name, '使用新版技能与 MCP 市场');
  assert.equal(top('模块显隐').name, '左侧栏模块显示');
  assert.equal(top('信息安全').name, '工具选型与信息安全说明');

  // 仍严格保留多词空格 AND 规则与零误报边界
  assert.deepEqual(searchFeatures('考勤 回车'), []);
  assert.deepEqual(searchFeatures('完全不存在的设置项xyz'), []);
  assert.deepEqual(searchFeatures('完全不存在的中文词'), []);
  assert.equal(top('考勤 域名').name, '公司域名');
});

// =========================================================================
// 3. 「最近删除」恢复会话/群聊立即触发列表更新（#3435）
// =========================================================================
test('#3435 从「最近删除」恢复单个会话与群聊均立即推送实时事件刷新左侧列表，文案统一', async () => {
  const dataDir = tmpDir('t8-trash-');
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  try {
    const trash = require('../core/meeting-trash.js');
    const sessionStore = require('../core/session-store.js');
    const meetingStore = require('../core/meeting-store.js');
    const stateStore = require('../core/state-store.js');
    const { MeetingRoomManager } = require('../core/meeting-room.js');
    const { SessionManager } = require('../core/session-manager.js');
    const { registerMeetingIpc } = require('../main/ipc/meeting-handlers.js');

    const events = [];
    const ipc = { handle(ch, fn) { this[ch] = fn; }, on() {} };
    const mm = new MeetingRoomManager();
    const sm = new SessionManager();
    registerMeetingIpc(ipc, {
      getHubDataDir: () => dataDir,
      groupchat: null,
      meetingManager: mm,
      meetingStore,
      scenes: {},
      sendToRenderer: (ch, payload) => events.push({ ch, payload }),
      sessionManager: sm,
      sessionStore,
      stateStore,
      getLastPersistedSessions: () => [],
    });

    // (a) 单个会话恢复：推送 session-restored（使用真实的 sessionStore.saveSessionFile 写盘）
    const sid = 'sess-restore-live-1';
    const sessPath = path.join(dataDir, 'sessions', `${sid}.json`);
    sessionStore.saveSessionFile(sid, { hubId: sid, kind: 'claude', title: '待恢复会话', cwd: dataDir, updatedAt: Date.now() });
    const sessEntry = trash.trashSession({ dataDir, sessionId: sid, title: '待恢复会话', files: [sessPath] });
    sessionStore.deleteSessionFile(sid);

    const r1 = await ipc['meeting-trash:restore'](null, sessEntry.id);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.live, true);
    assert.match(r1.note, /已回到左侧/);
    assert.ok(events.some(e => e.ch === 'session-restored' && e.payload?.session?.hubId === sid), '恢复单会话后应立刻推送 session-restored');

    // (b) 群聊恢复：推送 meeting-restored 并携带成员会话（使用真实的 meetingStore/sessionStore 写盘）
    const mid = 'mtg-restore-live-1';
    const mSid = 'mtg-member-1';
    const mtgPath = path.join(dataDir, 'meetings', `${mid}.json`);
    const mSessPath = path.join(dataDir, 'sessions', `${mSid}.json`);
    meetingStore.saveMeetingFile(mid, { id: mid, title: '待恢复群聊', groupChat: true, subSessions: [mSid], workspace: dataDir });
    sessionStore.saveSessionFile(mSid, { hubId: mSid, kind: 'codeagent', meetingId: mid, title: '成员甲', cwd: dataDir });
    const mtgEntry = trash.trashMeeting({
      dataDir,
      meetingId: mid,
      title: '待恢复群聊',
      members: [{ sid: mSid, title: '成员甲' }],
      files: [mtgPath, mSessPath],
    });
    meetingStore.deleteMeetingFile(mid);
    sessionStore.deleteSessionFile(mSid);

    const r2 = await ipc['meeting-trash:restore'](null, mtgEntry.id);
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r2.live, true);
    assert.match(r2.note, /已回到左侧/);
    const mEv = events.find(e => e.ch === 'meeting-restored' && e.payload?.meeting?.id === mid);
    assert.ok(mEv, '恢复群聊后应立刻推送 meeting-restored');
    assert.deepEqual(mEv.payload.sessions.map(s => s.hubId), [mSid]);

    // 渲染层：确认 renderer.js 已订阅 meeting-restored 且面板说明统一无矛盾
    const rendererSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
    assert.match(rendererSrc, /ipcRenderer\.on\('meeting-restored'/);
    const panelSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'meeting-trash-panel.js'), 'utf8');
    assert.match(panelSrc, /恢复后会直接回到左侧列表/);
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
  }
});

// =========================================================================
// 4. 非侵入式新手起步卡：老用户零打扰 + 新用户可见且可一键跳过（#3527/#3504/#3505）
// =========================================================================
test('#3527/#3504/#3505 老用户零起步卡打扰，全新零会话新用户展示 3 步起步卡且可一键永久跳过', () => {
  const starter = require('../renderer/home-starter-card.js');
  const memStore = () => {
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  };

  // 老用户各种信号均返回 false（绝不打扰）
  assert.equal(starter.shouldShowStarterCard({ sessionsCount: 1 }), false, '有活跃/休眠会话的老用户不出起步卡');
  assert.equal(starter.shouldShowStarterCard({ meetingsCount: 1 }), false, '有群聊的老用户不出起步卡');
  assert.equal(starter.shouldShowStarterCard({ historySessionsCount: 3 }), false, '磁盘有历史会话的老用户不出起步卡');
  assert.equal(starter.shouldShowStarterCard({ hasHistoryFiles: true }), false, '本机有历史数据文件的老用户不出起步卡');
  assert.equal(starter.shouldShowStarterCard({ state: { dismissed: true } }), false, '点过跳过的用户不出起步卡');
  assert.equal(starter.shouldShowStarterCard({ state: { graduated: true } }), false, '已毕业用户不出起步卡');

  // 真正首次安装、零会话、未跳过的新手 → 展示 3 步起步卡
  const store = memStore();
  assert.equal(starter.shouldShowStarterCard({
    sessionsCount: 0,
    meetingsCount: 0,
    historySessionsCount: 0,
    hasHistoryFiles: false,
    state: starter.readState(store),
  }), true);

  const html = starter.cardHtml({ connected: false });
  assert.match(html, /配好模型/);
  assert.match(html, /选工具开工/);
  assert.match(html, /试试常用能力/);
  assert.match(html, /我熟悉了，不再显示/);
  assert.match(html, /不知道选哪个？/);

  // 一键跳过落盘，重启重读也不再显示
  starter.markDismissed(store, 1700000000000);
  assert.equal(starter.shouldShowStarterCard({
    sessionsCount: 0,
    meetingsCount: 0,
    historySessionsCount: 0,
    hasHistoryFiles: false,
    state: starter.readState(store),
  }), false);

  // 新手建出第一个会话后自动毕业，即使删掉会话也不再回弹
  const store2 = memStore();
  starter.markGraduated(store2, 1700000001000);
  assert.equal(starter.shouldShowStarterCard({ state: starter.readState(store2) }), false);
});

// =========================================================================
// 5. 侧栏模块按需显隐：默认全开、按需隐藏、核心保护、一键恢复（#3355/#3580）
// =========================================================================
test('#3355/#3580 左侧栏模块显隐默认全部开启，支持按需隐藏/恢复且禁止隐藏核心入口', () => {
  const modVis = require('../renderer/sidebar-module-visibility.js');
  const map = new Map();
  const store = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };

  // 默认全部开启（与老用户 100% 一致）
  const initial = modVis.readHiddenModules(store);
  assert.equal(initial.size, 0);
  assert.equal(modVis.isModuleVisible('btn-company-ppt', initial), true);
  assert.equal(modVis.isModuleVisible('btn-skill-plaza', initial), true);
  assert.equal(modVis.buildHideCss(initial), '');

  // 隐藏部分不常用模块
  const r1 = modVis.setModuleVisible(store, 'btn-skill-plaza', false);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.hidden, ['btn-skill-plaza']);
  assert.equal(modVis.isModuleVisible('btn-skill-plaza', modVis.readHiddenModules(store)), false);
  assert.match(modVis.buildHideCss(modVis.readHiddenModules(store)), /data-hub-hidden-modules~="btn-skill-plaza"/);

  // 核心受保护入口不允许隐藏
  for (const coreId of ['btn-home', 'btn-options', 'btn-rail-accounts', 'btn-profile', 'btn-hub-more', 'btn-theme']) {
    const blocked = modVis.setModuleVisible(store, coreId, false);
    assert.equal(blocked.ok, false, `核心入口 ${coreId} 不应允许隐藏`);
    assert.equal(blocked.reason, 'protected');
    assert.equal(modVis.isModuleVisible(coreId, modVis.readHiddenModules(store)), true);
  }

  // 一键恢复全部显示
  const reset = modVis.resetAllVisible(store);
  assert.equal(reset.ok, true);
  assert.deepEqual(reset.hidden, []);
  assert.equal(modVis.readHiddenModules(store).size, 0);
});

// =========================================================================
// 6. 工具选型与信息安全说明：内容完整、入口齐全、符合公开版脱敏规范（#3289/#3606）
// =========================================================================
test('#3289/#3606 内嵌三工具选型与信息安全说明完整且通过公开版脱敏检查', () => {
  const guide = require('../renderer/tool-selection-security-guide.js');
  const audit = require('../scripts/audit-public.js');

  assert.deepEqual(guide.TOOL_COMPARISON.map(t => t.kind), ['codeagent', 'deepseek', 'claude']);
  const html = guide.guideHtml({ focus: 'security', canPick: true });
  assert.match(html, /CodeAgent/);
  assert.match(html, /DSH/);
  assert.match(html, /Claude Code/);
  assert.match(html, /不经过第三方中转/);
  assert.match(html, /与在命令行直接运行公司工具完全一致/);
  assert.match(html, /data-tsg-pick="codeagent"/);

  // 入口核验：启动中心（F1 + 经典）、问问 Hub、设置帮助页均有入口
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'launch-f1.js'), 'utf8'), /lc-f1-tool-guide/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8'), /launch-tool-guide-link/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'help-ask-ui.js'), 'utf8'), /tool-selection-security-guide/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'settings-workspace.js'), 'utf8'), /cfg-tool-security-guide/);

  // 脱敏规则检查：静态源码行 0 违规
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'tool-selection-security-guide.js'), 'utf8');
  for (const [idx, line] of src.split(/\r?\n/).entries()) {
    assert.deepEqual(audit.lineRules(line), [], `第 ${idx + 1} 行触犯公开版脱敏规则`);
  }
});

// =========================================================================
// 7. 独立审查返修回归（P0-1 / P1-1 / P1-2 / P1-3 / P2-1 / P2-2）
// =========================================================================
test('P0-1 回归：恢复群聊后立即可在主进程 meetingManager 查到，不重启即可改参与者、改状态并再次删除', async () => {
  const dataDir = tmpDir('t8-p0-1-');
  const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  try {
    const sessionStore = require('../core/session-store.js');
    const meetingStore = require('../core/meeting-store.js');
    const stateStore = require('../core/state-store.js');
    const { MeetingRoomManager } = require('../core/meeting-room.js');
    const { SessionManager } = require('../core/session-manager.js');
    const groupchat = require('../core/group-chat-orchestrator.js');
    const { registerMeetingIpc } = require('../main/ipc/meeting-handlers.js');

    const mm = new MeetingRoomManager();
    const sm = new SessionManager();
    const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '不重启操作群', workspace: dataDir });
    const sidA = 'p0-1-a';
    const sidB = 'p0-1-b';
    mm.addSubSession(meeting.id, sidA);
    mm.addSubSession(meeting.id, sidB);
    sessionStore.saveSessionFile(sidA, { hubId: sidA, kind: 'codeagent', meetingId: meeting.id, title: '成员A', cwd: dataDir });
    sessionStore.saveSessionFile(sidB, { hubId: sidB, kind: 'codeagent', meetingId: meeting.id, title: '成员B', cwd: dataDir });
    meetingStore.saveMeetingFile(meeting.id, mm.getMeeting(meeting.id));

    const events = [];
    const ipc = { handle(ch, fn) { this[ch] = fn; }, on() {} };
    registerMeetingIpc(ipc, {
      getHubDataDir: () => dataDir,
      groupchat,
      meetingManager: mm,
      meetingStore,
      scenes: {},
      sendToRenderer: (ch, payload) => events.push({ ch, payload }),
      sessionManager: sm,
      sessionStore,
      stateStore,
      getLastPersistedSessions: () => [],
      getImmersiveByMeeting: () => ({}),
    });

    assert.equal(await ipc['close-meeting'](null, meeting.id, { confirmed: true }), true);
    assert.equal(mm.getMeeting(meeting.id), null, '删除后应不在 meetingManager 中');

    const list = await ipc['meeting-trash:list']();
    const entry = list.items.find(i => i.meetingId === meeting.id);
    assert.ok(entry);

    const restored = await ipc['meeting-trash:restore'](null, entry.id);
    assert.equal(restored.ok, true);
    assert.equal(restored.live, true);

    // 核心断言（P0-1）：不重启前主进程 meetingManager 已回填，各项群聊操作全部可用
    const inMgr = mm.getMeeting(meeting.id);
    assert.ok(inMgr, '恢复后 meetingManager.getMeeting 必须立即可查');
    assert.equal(inMgr.title, '不重启操作群');
    assert.deepEqual([...inMgr.subSessions].sort(), [sidA, sidB]);

    const partRes = await ipc['groupchat:set-participants'](null, { meetingId: meeting.id, participants: [0] });
    assert.equal(partRes.ok, true, '不重启直接调整参与者不应报 Meeting not found');
    assert.deepEqual(partRes.meeting?.participants, [0]);

    const updRes = await ipc['update-meeting-sync'](null, { meetingId: meeting.id, fields: { title: '恢复后改名' } });
    assert.equal(updRes, true, '不重启直接更新群聊属性必须成功');
    assert.equal(mm.getMeeting(meeting.id)?.title, '恢复后改名');

    const closeAgain = await ipc['close-meeting'](null, meeting.id, { confirmed: true });
    assert.equal(closeAgain, true, '恢复后不重启再次删除群聊必须成功');
  } finally {
    if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
  }
});

test('P1-1 回归：新手起步卡在 home-connect-hint 探测完成前绝不误打绿勾，收到 hub:connect-state-changed 后精准联动', async () => {
  const starter = require('../renderer/home-starter-card.js');
  const connectHint = require('../renderer/home-connect-hint.js');
  const { computeSteps } = require('../core/first-steps.js');

  class FakeEl extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = String(tag || 'div').toUpperCase();
      this.id = '';
      this.className = '';
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.style = {};
      this.hidden = false;
      this.isConnected = true;
      this._html = '';
      this.textContent = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(child) { this.children.push(child); child.parentElement = this; child.isConnected = true; return child; }
    prepend(child) { this.children.unshift(child); child.parentElement = this; child.isConnected = true; return child; }
    remove() {
      this.isConnected = false;
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    }
    set innerHTML(v) { this._html = String(v); }
    get innerHTML() { return this._html; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const docTarget = new EventTarget();
  const rootEl = new FakeEl('html');
  const headEl = new FakeEl('head');
  const welcomeBody = new FakeEl('div');
  const noticesEl = new FakeEl('div');
  noticesEl.id = 'home-connect';
  const byId = new Map([['home-connect', noticesEl]]);

  const doc = {
    documentElement: rootEl,
    head: headEl,
    addEventListener: (...a) => docTarget.addEventListener(...a),
    dispatchEvent: ev => docTarget.dispatchEvent(ev),
    createElement: tag => {
      const el = new FakeEl(tag);
      return el;
    },
    getElementById: id => {
      if (byId.has(id)) return byId.get(id);
      const inBody = welcomeBody.children.find(c => c.id === id);
      if (inBody) return inBody;
      const inNotices = noticesEl.children.find(c => c.id === id);
      if (inNotices) return inNotices;
      return headEl.children.find(c => c.id === id) || null;
    },
    querySelector: sel => (sel === '#empty-state .home-welcome-body' ? welcomeBody : null),
    querySelectorAll: () => [],
  };
  const win = { CustomEvent, addEventListener() {} };
  doc.defaultView = win;

  let resolveSetup;
  const setupDeferred = new Promise(r => { resolveSetup = r; });
  let gatewayKeySet = false;
  const ipc = {
    invoke: async ch => {
      if (ch === 'card-view-style:facts') return { ok: true, isolated: false, sessions: 0, historyFiles: [] };
      if (ch === 'community:setup') return setupDeferred;
      if (ch === 'codeagent-pool:list') return { ok: true, personal: null, usable: 0 };
      if (ch === 'api-gateway:get') return { ok: true, gateway: { keySet: gatewayKeySet, baseURL: 'https://example.invalid/v1', models: gatewayKeySet ? ['m1'] : [] } };
      return null;
    },
    on() {},
  };

  const mem = new Map();
  const store = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };

  // 先挂载起步卡与连接提示（连接探测仍在异步等待中）
  const starterApi = starter.mount({ document: doc, window: win, ipcRenderer: ipc, storage: store, getSessionCounts: () => ({ sessionsCount: 0, meetingsCount: 0 }) });
  const hintApi = connectHint.mount({ document: doc, ipcRenderer: ipc, window: win, distribution: { community: true, target: 'company' }, computeSteps });

  // 等 facts 完成，但 setup 仍未返回：此时 DOM 中尚无 #home-connect-hint
  await new Promise(r => setTimeout(r, 20));
  assert.equal(starterApi.visible, true);
  const cardBefore = doc.getElementById('home-starter-card');
  assert.ok(cardBefore);
  assert.doesNotMatch(cardBefore.innerHTML, /is-done/, '连接探测未完成前绝不能误打绿勾');
  assert.match(cardBefore.innerHTML, /配好模型/);

  // 探测返回：已装 CLI 但尚未配任何可用模型（ready === false）
  resolveSetup({ providers: [{ id: 'claude', installed: true }] });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(rootEl.dataset.hubModelReady, '0');
  assert.doesNotMatch(cardBefore.innerHTML, /is-done/, '探测确认未连接后第 1 步应保持未完成');

  // 用户配好部门 Key 后刷新：ready === true → 派发 hub:connect-state-changed → 起步卡自动变绿勾
  gatewayKeySet = true;
  await hintApi.refresh();
  assert.equal(rootEl.dataset.hubModelReady, '1');
  assert.match(cardBefore.innerHTML, /is-done/, '配好模型后起步卡应实时更新为已完成');
  assert.match(cardBefore.innerHTML, /已检测到可用模型/);
});

test('P1-2 回归：隐藏侧栏模块不影响 Ctrl+K/设置搜索直达，且 6 大类与精简侧栏监听 data-hub-hidden-modules 变更', () => {
  const modVis = require('../renderer/sidebar-module-visibility.js');
  const fsSearch = require('../renderer/feature-search.js');

  const hidden = new Set(['btn-company-ppt', 'btn-company-attendance', 'rail-group-rules']);
  const css = modVis.buildHideCss(hidden);
  assert.match(css, /:not\(\[data-hub-search-probe\]\)/, '隐藏样式必须豁免搜索探针');
  assert.match(css, /#scene-rail #rail-group-rules \.btn-shell-nav/, '隐藏规则组必须联动子按钮');

  // 构造模拟 DOM：只有同时满足 data-hub-hidden-modules 命中且未打 data-hub-search-probe 时才返回 display:none
  const rootAttrs = new Set();
  const root = {
    dataset: { hubHiddenModules: [...hidden].join(' ') },
    setAttribute(k) { rootAttrs.add(k); },
    hasAttribute(k) { return rootAttrs.has(k); },
    removeAttribute(k) { rootAttrs.delete(k); },
  };
  const makeBtn = (id, parentGroup = '') => ({
    id,
    parentGroup,
    hidden: false,
    style: {},
    ownerDocument: null,
  });
  const btns = {
    '#btn-company-ppt': makeBtn('btn-company-ppt'),
    '#btn-company-attendance': makeBtn('btn-company-attendance'),
    '#btn-rules': makeBtn('btn-rules', 'rail-group-rules'),
    '#options-optional-features': makeBtn('options-optional-features'),
  };
  const win = {
    __optionalFeatures: {
      list: () => [{ id: 'attendance', on: true }],
      get: id => (id === 'attendance' ? { id: 'attendance', on: true } : null),
    },
    getComputedStyle(el) {
      const hiddenIds = new Set(String(root.dataset.hubHiddenModules || '').split(/\s+/).filter(Boolean));
      const hiddenByModVis = hiddenIds.has(el.id) || (el.parentGroup && hiddenIds.has(el.parentGroup));
      const exemptBySearch = root.hasAttribute('data-hub-search-probe');
      return { display: hiddenByModVis && !exemptBySearch ? 'none' : 'flex' };
    },
  };
  const doc = {
    documentElement: root,
    defaultView: win,
    querySelector: sel => btns[sel] || null,
  };
  for (const b of Object.values(btns)) b.ownerDocument = doc;

  // 普通布局探针（只有 data-hub-probe，没有 data-hub-search-probe）→ 仍隐藏
  root.setAttribute('data-hub-probe');
  assert.equal(win.getComputedStyle(btns['#btn-company-ppt']).display, 'none');
  assert.equal(win.getComputedStyle(btns['#btn-rules']).display, 'none');
  root.removeAttribute('data-hub-probe');

  // 全局搜索可用性检查（会临时打 data-hub-search-probe）→ 三项全部为 'go'，且测完自动清理属性
  const pptItem = fsSearch.searchFeatures('PPT')[0];
  const attItem = fsSearch.searchFeatures('考勤')[0];
  const rulesItem = fsSearch.searchFeatures('规则')[0];
  assert.equal(fsSearch.availability(doc, win, pptItem), 'go', '隐藏 PPT 侧栏按钮后搜索仍须直达');
  assert.equal(fsSearch.availability(doc, win, attItem), 'go', '隐藏已开启的考勤侧栏按钮后搜索不得误报未开启');
  assert.equal(fsSearch.availability(doc, win, rulesItem), 'go', '隐藏规则组后搜索规则仍须直达');
  assert.equal(root.hasAttribute('data-hub-search-probe'), false, '测量结束后必须移除探针属性');

  // 6 大类与精简侧栏的 MutationObserver 均监听 data-hub-hidden-modules（6 大类同步保留新版 C 的 data-paper-page）
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'rail-categories.js'), 'utf8'), /attributeFilter:\s*\['data-of-nav-hidden',\s*'data-paper-page',\s*'data-hub-hidden-modules'\]/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'hub-layout.js'), 'utf8'), /attributeFilter:\s*\['data-of-nav-hidden',\s*'data-hub-hidden-modules'\]/);
});

test('P1-3 / P2-1 / P2-2 回归：内置说明书同步、标点/混排虚词/超长搜索防护、撤销窗不复活另行办结承诺', () => {
  // P1-3：feature-index.json 包含新增设置项与别名，且内置说明书版本一致；当本机有问答卡目录时 --check 退出码为 0
  const featureIdx = JSON.parse(fs.readFileSync(path.join(ROOT, 'core/help-ask/feature-index.json'), 'utf8'));
  const idxNames = new Set((featureIdx.items || []).map(i => i.name));
  assert.ok(idxNames.has('左侧栏模块显示'), 'feature-index.json 应包含左侧栏模块显示');
  assert.ok(idxNames.has('会话自动归档'), 'feature-index.json 应包含会话自动归档');
  assert.ok(idxNames.has('工具选型与信息安全说明'), 'feature-index.json 应包含工具选型与信息安全说明');
  const themeEntry = (featureIdx.items || []).find(i => i.name === '主题');
  assert.ok(Array.isArray(themeEntry?.aliases) && themeEntry.aliases.includes('深色模式'), '主题条目应含深色模式别名');
  // 公开版按 public-target.json 裁掉 manual-member.md；发版预检会先提升 package.json 版本再跑公开树单测，
  // 因此这里核对说明书头部与同期生成的 feature-index.json 版本一致，并包含已同步的新增条目。
  const syncedVer = String(featureIdx.version || '').trim();
  assert.ok(syncedVer, 'feature-index.json 应记录生成版本号');
  const memberManualPath = path.join(ROOT, 'core/help-ask/manual-member.md');
  const manualsToCheck = [
    ...(fs.existsSync(memberManualPath) ? ['core/help-ask/manual-member.md'] : []),
    'core/help-ask/manual-public.md',
  ];
  for (const rel of manualsToCheck) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(text.slice(0, 400).includes(`v${syncedVer}`), `${rel} 版本应与 feature-index.json（v${syncedVer}）一致`);
    assert.ok(text.includes('**Q：会话自动归档**'), `${rel} 应包含最新同步的「会话自动归档」条目`);
  }
  const { execFileSync } = require('node:child_process');
  const buildScript = path.join(ROOT, 'tools/help-manual/build-help-manual.js');
  if (fs.existsSync(buildScript)) {
    try {
      const out = execFileSync(process.execPath, [buildScript, '--check'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      assert.match(out, /一致/);
    } catch (err) {
      const msg = `${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`;
      if (!/找不到标准问答卡|ENOENT/.test(msg)) throw err;
    }
  }

  // P2-1：标点、中英混排带虚词与超长输入不卡顿
  const { searchFeatures } = require('../renderer/feature-search.js');
  assert.equal(searchFeatures('自动归档？')[0]?.name, '会话自动归档');
  assert.equal(searchFeatures('深色模式?')[0]?.name, '主题');
  assert.equal(searchFeatures('MCP市场在哪')[0]?.name, '使用新版技能与 MCP 市场');
  assert.equal(searchFeatures('OD考勤怎么看')[0]?.name, '考勤页');
  const t0 = Date.now();
  assert.deepEqual(searchFeatures('不存在的长句子'.repeat(80)), []);
  assert.ok(Date.now() - t0 < 50, '超长无空格中文查询应被长度上限快速剪枝');

  // P2-2：「等你回复」撤销窗内单独办结的无关承诺，撤销时不得被复活
  const { CompanyAssistant } = require('../core/company-assistant/service.js');
  const D = require('../core/company-assistant/data.js');
  const dataDir = tmpDir('t8-p2-2-');
  const clock = new Date('2027-01-05T11:30:00+08:00').getTime();
  const day = D.dayKey(clock);
  const svc = new CompanyAssistant({
    dataDir,
    noTools: true,
    now: () => clock,
    welinkRun: async () => ({ ok: true, stdout: '' }),
    getSession: () => null,
    getSessions: () => [],
    onChanged: () => {},
  });
  svc.saveState({
    commitments: [
      { source: 'msg:c:await1', text: '共享出处承诺', due: day },
      { source: 'msg:c:other1', text: '另一条无关承诺', due: day },
    ],
  });
  svc.write(`brief-${day}.json`, {
    day,
    generatedAt: clock,
    by: 'ai',
    total: 3,
    sections: [
      { key: 'awaiting', title: '等你回复', items: [{ id: 'awaiting|msg:c:await1', source: 'msg:c:await1', text: '某人等你回' }] },
      { key: 'commitments', title: '你答应过的事', items: [
        { id: 'commitments|msg:c:await1', source: 'msg:c:await1', text: '共享出处承诺' },
        { id: 'commitments|msg:c:other1', source: 'msg:c:other1', text: '另一条无关承诺' },
      ] },
    ],
  });
  svc.markAwaitingDone();
  svc.markDone('msg:c:other1', true);
  svc.restoreAwaiting();
  assert.deepEqual(svc.state().commitments.map(c => c.source), ['msg:c:await1'], '撤销不应把窗内另行办结的无关承诺复活回 state.commitments');
});
