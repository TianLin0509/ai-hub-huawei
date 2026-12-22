'use strict';
// 回归测试：侧栏视觉三项（红点只留真故障、回复提醒三档 + 只数未处理、等后台 / 定时 / 等额度）
// 覆盖分类缓存失效、S2 行尾/悬停/图例、顶部胶囊、通知出口（严格遵守静音）、待你看跳转、底栏计数与清爽风格 CSS 优先级。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createSidebarClassifier,
  sidebarItemClassification,
  sidebarItemHasUnread,
  getMeetingUnreadMemberIds,
  buildSidebarView,
  partitionSidebarSessions,
} = require('../core/session-sidebar-state');
const { isItemArchived } = require('../core/sidebar-archive');
const { projectSessionStates } = require('../core/hub-assistant/session-state');
const { createSessionListRenderer } = require('../renderer/session-list-renderer');
const s2 = require('../renderer/sidebar-s2');
const timeSlot = require('../renderer/sidebar-time-slot');
const radar = require('../renderer/sidebar-radar-bar');
const {
  createSessionReadyNotifier,
  isDesktopNotificationReady,
  notificationPayload,
} = require('../renderer/session-ready-notifier');
const { isUrgentNotice } = require('../core/notice-level');
const { attentionQueue } = require('../renderer/attention-jump');
const { buildHomeLanes } = require('../renderer/home-workbench');
const { footerSessionCounts } = require('../renderer/footer-session-counts');
const { QUIET_UPGRADE_MS } = require('../core/reply-attention');
const { STALE_TASK_MS, TIMER_GRACE_MS } = require('../core/session-activity');
const { QUOTA_RESET_GRACE_MS } = require('../core/session-runtime-issue');

test('侧栏分类与缓存：支持 bg / timer / quota / decide / quiet，所有时间边界缓存自动失效，旧会话零字段保持原口径', () => {
  const t0 = Date.UTC(2026, 11, 22, 6, 0, 0);
  const classify = createSidebarClassifier();

  // 1. 等后台（CodeAgent serve 前台已答完，后台命令未结束）
  const sBg = {
    id: 's-bg', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: {
      state: 'completed', connection: 'connected',
      background: { since: t0, tasks: [{ id: 'bg1', type: 'local_bash', description: 'npm test', startedAt: t0 }] },
    },
    runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: t0, completedAt: t0 },
    lastMessageTime: t0,
  };
  const cBg = classify(sBg, { now: t0 + 12 * 60_000 });
  assert.equal(cBg.state, 'bg');
  assert.equal(cBg.activity?.kind, 'bg');
  assert.equal(cBg.activity?.label, 'npm test');
  // 过 6 小时自动收敛为 idle，缓存不粘连
  assert.equal(classify(sBg, { now: t0 + STALE_TASK_MS + 1000 }).state, 'idle');

  // 2. 定时待唤醒（过 2 分钟宽限后缓存自动失效回归 idle）
  const wakeAt = t0 + 25 * 60_000;
  const sTimer = {
    id: 's-timer', kind: 'codeagent', codeagentRunMode: 'serve', runtimeBackend: 'acp', status: 'idle',
    nativeRuntime: { state: 'idle', connection: 'connected', scheduledWakeup: { at: wakeAt, setAt: t0, reason: '复查打包结果' } },
    runtimeTruth: { state: 'idle', source: 'test', confidence: 'authoritative', observedAt: t0 },
    lastMessageTime: t0,
  };
  const cTimer = classify(sTimer, { now: t0 + 60_000 });
  assert.equal(cTimer.state, 'timer');
  assert.equal(cTimer.activity?.at, wakeAt);
  assert.equal(classify(sTimer, { now: wakeAt + TIMER_GRACE_MS + 1000 }).state, 'idle');

  // 3. 等你定未读压过定时待唤醒（不让定时盖住拍板提醒）
  const sDecideAndTimer = {
    ...sTimer,
    id: 's-dec-timer',
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyTier: 'decide', replyTierAt: t0 + 1000, replyEverPinned: true,
  };
  const cDecTimer = classify(sDecideAndTimer, { now: t0 + 60_000 });
  assert.equal(cDecTimer.state, 'unread');
  assert.equal(cDecTimer.replyLevel, 'decide');

  // 4. 等额度（重置前为 quota 不亮红；过重置+宽限后缓存自动失效翻红）
  const resetAt = t0 + 40 * 60_000;
  const sQuota = {
    id: 's-quota', kind: 'claude', runtimeBackend: 'claude-stream-json', status: 'error',
    nativeRuntime: { state: 'failed', connection: 'connected', reason: '5-hour limit', quotaWait: { status: 'armed', resetsAt: resetAt, armedAt: t0, windowLabel: '5 小时' } },
    runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: t0, completedAt: t0, evidence: '5-hour limit' },
    lastMessageTime: t0,
  };
  const cQuota = classify(sQuota, { now: t0 + 60_000 });
  assert.equal(cQuota.state, 'quota');
  assert.equal(cQuota.error, false);
  assert.equal(cQuota.activity?.at, resetAt);
  assert.equal(classify(sQuota, { now: resetAt + QUOTA_RESET_GRACE_MS }).state, 'error');

  // 5. 回复三档「过程中」静音不计未读，停满 30 分钟后缓存自动失效升为 unread(result)
  const sQuiet = {
    id: 's-quiet', kind: 'codeagent', status: 'idle',
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyTier: 'progress', replyTierAt: t0, replyEverPinned: true,
    runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: t0, completedAt: t0 },
    lastMessageTime: t0,
  };
  assert.equal(classify(sQuiet, { now: t0 + 5 * 60_000 }).unread, false);
  assert.equal(classify(sQuiet, { now: t0 + 5 * 60_000 }).state, 'idle');
  assert.equal(sidebarItemHasUnread(sQuiet, new Map(), { now: t0 + 5 * 60_000 }), false);
  const cUpgraded = classify(sQuiet, { now: t0 + QUIET_UPGRADE_MS + 1000 });
  assert.equal(cUpgraded.unread, true);
  assert.equal(cUpgraded.state, 'unread');
  assert.equal(cUpgraded.replyLevel, 'result');

  // 6. 旧会话（无 replyTier/replyEverPinned 等新字段）保持原有未读行为
  const legacy = {
    id: 's-legacy', kind: 'codeagent', status: 'idle',
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: t0, completedAt: t0 },
    lastMessageTime: t0,
  };
  const cLegacy = classify(legacy, { now: t0 + 60_000 });
  assert.equal(cLegacy.unread, true);
  assert.equal(cLegacy.state, 'unread');
  assert.equal(cLegacy.replyLevel, null);

  // 7. buildSidebarView 与 partitionSidebarSessions 把 bg 放进 active 分区不沉进归档
  const parts = partitionSidebarSessions([sBg, sTimer], { now: t0 + 12 * 60_000 });
  const view = buildSidebarView(parts, { now: t0 + 12 * 60_000 });
  assert.equal(view.active.some(x => x.id === 's-bg'), true);
});

test('S2 行尾、悬停详情、图例与非 S2 时间槽：覆盖等后台 / 定时 / 等额度 / 等你定 / 自愈悬停说明', () => {
  const now = Date.UTC(2026, 11, 22, 6, 20, 0);
  const bgHtml = s2.slotB({ kind: 'bg', since: now - 12 * 60_000, now, tip: 'npm test' });
  assert.match(bgHtml, /data-slot="bg"[^>]*>.*s2-ring.*<span>12分<\/span>/);
  const bgShortHtml = s2.slotB({ kind: 'bg', since: 0, now });
  assert.match(bgShortHtml, /data-slot="bg"[^>]*>.*<span>等后台<\/span>/);

  const timerTarget = now + 25 * 60_000;
  const timerHtml = s2.slotB({ kind: 'timer', at: timerTarget, now, tip: '复查构建' });
  assert.match(timerHtml, /data-slot="timer"[^>]*>.*s2-ico.*醒<\/span>/);
  const timerNoAt = s2.slotB({ kind: 'timer', at: 0, now });
  assert.match(timerNoAt, /data-slot="timer"[^>]*>.*<span>定时<\/span>/);

  const quotaTarget = now + 40 * 60_000;
  const quotaAtHtml = s2.slotB({ kind: 'quota', at: quotaTarget, now });
  assert.match(quotaAtHtml, /data-slot="quota"[^>]*>.*s2-ico.*续<\/span>/);
  const quotaNoAtHtml = s2.slotB({ kind: 'quota', at: 0, now });
  assert.match(quotaNoAtHtml, /data-slot="quota"[^>]*>.*<span>等额度<\/span>/);
  const quotaResuming = s2.slotB({ kind: 'quota', at: quotaTarget, resuming: true, now });
  assert.match(quotaResuming, /data-slot="quota"[^>]*>.*<span>续跑中<\/span>/);

  const decideHtml = s2.slotB({ kind: 'decide-reply', now, tip: '选 A 还是 B' });
  assert.match(decideHtml, /data-slot="decide-reply"[^>]*><b>等你定<\/b>/);
  assert.equal(s2.stateOf({ dot: 'bg', replyLevel: 'decide' }), 'decide', '同时存在等后台与等你定时，等你定优先');

  // 选中行进展与悬停浮层：自愈断网不亮红但悬停写明原因
  const detailHeal = s2.detailLineHtml({ state: 'idle', selfHealNote: '网络或服务端临时波动，会自动重试或续跑' });
  assert.match(detailHeal, /class="s2-heal"[^>]*>网络或服务端临时波动/);
  const pgBg = s2.progressLineB({ state: 'bg', activityKind: 'bg', activityLabel: '运行全量单测' });
  assert.match(pgBg, /data-k="bg">等后台：<\/b>.*运行全量单测/);

  // 非 S2 时间槽同样支持四种新状态
  assert.match(timeSlot.slotHtml({ state: 'decide-reply' }), /data-slot="decide-reply"[^>]*>等你定</);
  assert.match(timeSlot.slotHtml({ state: 'bg', since: now - 5 * 60_000, now }), /data-slot="bg"[^>]*>5分</);
  assert.match(timeSlot.slotHtml({ state: 'timer', at: 0, now }), /data-slot="timer"[^>]*>定时</);
  assert.match(timeSlot.slotHtml({ state: 'quota', at: 0, now }), /data-slot="quota"[^>]*>等额度</);

  // 顶部胶囊按推荐口径：含「后台」，0 时隐藏
  assert.equal(radar.radarChipsHtml({ run: 0, bg: 0, wait: 0, error: 0 }, null), '');
  const chips = radar.radarChipsHtml({ run: 1, bg: 1, wait: 2, error: 1 }, null);
  assert.match(chips, /data-radar-filter="bg" data-count="1"[^>]*><i class="s2-ring"/);
});

test('通知出口、待你看跳转与底栏计数：过程中静音不计数、等你定计入等你且严格遵守静音设置（不破例）', () => {
  const now = Date.now();
  const mkCompleted = (id, title, extra = {}) => ({
    id, title, kind: 'codeagent', status: 'idle',
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyReadyText: `${title} 摘要`,
    lastCompletedAt: now - 10_000, lastMessageTime: now - 10_000,
    runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: now - 10_000, completedAt: now - 10_000 },
    ...extra,
  });

  const sQuiet = mkCompleted('q1', '过程巡检', { replyEverPinned: true, replyTier: 'progress', replyTierAt: now - 60_000 });
  const sResult = mkCompleted('r1', '回归校准', { replyEverPinned: true, replyTier: 'result', replyTierAt: now - 50_000 });
  const sDecide = mkCompleted('d1', '方案评审', { replyEverPinned: true, replyTier: 'decide', replyTierAt: now - 40_000 });
  const sLegacy = mkCompleted('l1', '旧版会话');

  // 1. 桌面与桌宠通知出口：quiet 不弹；decide 与 result 均走 2 级普通通知，绝不绕过静音
  assert.equal(isDesktopNotificationReady(sQuiet, { now }), false, '过程中回复禁止弹桌面/桌宠通知');
  assert.equal(isDesktopNotificationReady(sResult, { now }), true);
  assert.equal(isDesktopNotificationReady(sDecide, { now }), true);
  assert.equal(isDesktopNotificationReady(sLegacy, { now }), true, '旧会话无新字段照常通知');

  const decidePayload = notificationPayload(sDecide, 3, 1, { now });
  assert.equal(decidePayload.title, '【等你定】方案评审');
  assert.equal(decidePayload.noticeLevel, 2, '等你定回复必须显式 2 级，不得提升为 1 级');
  assert.equal(isUrgentNotice(decidePayload), false, '等你定回复不属于 1 级紧急，用户静音（notifyMode=off）时一律静音');
  // 与 main.js:650 desktopNoticesAllowed 同口径验证
  const allowWhenMuted = payload => false || isUrgentNotice(payload);
  assert.equal(allowWhenMuted(decidePayload), false, 'notifyMode=off 时等你定回复必须被静音拦截');

  // scan() 同批出现 result + decide 时优先播报 decide，且跳过 quiet
  const sent = [];
  const list = [];
  const notifier = createSessionReadyNotifier({
    ipcRenderer: { send: (ch, payload) => sent.push({ ch, payload }) },
    getSessions: () => list,
  });
  notifier.prime();
  list.push(sQuiet);
  assert.equal(notifier.scan().notified, false, '只有 quiet 回复时不发通知');
  list.push(sResult, sDecide);
  const res = notifier.scan();
  assert.equal(res.notified, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.sessionId, 'd1', '同批优先提醒等你定');
  assert.equal(isUrgentNotice(sent[0].payload), false);

  // 2. 待你看（attentionQueue）：quiet 不进队列；decide 归 needsInput 排在最前
  const queue = attentionQueue([sQuiet, sResult, sDecide, sLegacy]);
  assert.equal(queue.some(row => row.session.id === 'q1'), false, '过程中不进待你看');
  assert.equal(queue[0].session.id, 'd1', '等你定排在待你看首位');
  assert.equal(queue[0].needsInput, true);
  assert.equal(queue.length, 3);

  // 3. 主页与底栏胶囊计数：与侧栏同一口径（quiet 不计未读；decide 计入等你）
  const map = new Map([sQuiet, sResult, sDecide, sLegacy].map(s => [s.id, s]));
  const lanes = buildHomeLanes({ sessions: map, meetings: {}, now });
  assert.equal(lanes.unread.some(x => x.id === 'q1'), false, 'buildHomeLanes.unread 不含过程中');
  assert.equal(lanes.waiting.some(x => x.id === 'd1'), true, 'buildHomeLanes.waiting 含等你定');
  const counts = footerSessionCounts({ sessions: map, meetings: {}, now });
  assert.equal(counts.waiting, 1, '底栏等你计入等你定');
  assert.equal(counts.unread, 3, '底栏未读不含过程中（仅 d1 + r1 + l1）');
});

test('样式规则守卫：清爽风格保持隐藏顶栏雷达，同时高优先级覆盖等后台/定时/等额度/等你定行尾色与状态点', () => {
  const cleanCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'clean-paper.css'), 'utf8');
  assert.match(cleanCss, /#sidebar-radar\s*\{\s*display:\s*none\s*!important;/);
  for (const slot of ['bg', 'timer', 'quota', 'decide-reply']) {
    assert.match(cleanCss, new RegExp(`data-slot="${slot}"`), `clean-paper.css 必须显式为 ${slot} 上色并置 opacity:1`);
  }
  assert.match(cleanCss, /\[data-s2-state="bg"\]::before/);
  assert.match(cleanCss, /\[data-s2-state="timer"\]::before/);

  const s2Css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'sidebar-s2.css'), 'utf8');
  assert.match(s2Css, /\[data-radar-filter="bg"\]/);
  assert.match(s2Css, /\.s2-ring\b/);
  assert.match(s2Css, /\.s2-heal\b/);

  const v3Css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'sidebar-v3.css'), 'utf8');
  for (const slot of ['decide-reply', 'bg', 'timer', 'quota']) {
    assert.match(v3Css, new RegExp(`data-slot="${slot}"`), `非 S2 样式 sidebar-v3.css 须包含 ${slot} 语义色`);
  }
});

test('复审回归：休眠等你定、组队/群聊口径统一、等后台防误休眠误归档、负责人树等额度不翻红与进展卡冲突一致', (t) => {
  const now = Date.now();
  const mk = (id, extra = {}) => ({
    id, title: id, kind: 'codeagent', status: 'idle',
    lastMessageTime: now - 60_000, lastCompletedAt: now - 60_000,
    runtimeTruth: { state: 'completed', source: 'test', confidence: 'authoritative', observedAt: now - 60_000, completedAt: now - 60_000 },
    ...extra,
  });

  // 1. 高危 #1：休眠会话的未读「等你定」照样计入底栏/主页 waiting，与侧栏/Ctrl+J 一致
  const dormDecide = mk('dorm-dec', {
    status: 'dormant', unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyEverPinned: true, replyTier: 'decide', replyTierAt: now - 60_000,
    runtimeTruth: { state: 'dormant', source: 'test', confidence: 'authoritative', observedAt: now - 60_000 },
  });
  const dormCounts = footerSessionCounts({ sessions: new Map([['dorm-dec', dormDecide]]), meetings: {}, now });
  assert.equal(dormCounts.waiting, 1, '休眠会话带未读等你定时底栏等你必须为 1');
  assert.equal(attentionQueue([dormDecide])[0]?.needsInput, true);

  // 2. 高危 #2 + 中危 #1：组队成员 decide 不算面向用户的等你；真正权限等待照常上报负责人；群聊成员 decide 计入、quiet 静音
  const lead = mk('lead-1');
  const memDecide = mk('mem-dec', {
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyEverPinned: true, replyTier: 'decide', replyTierAt: now - 30_000,
  });
  const memWait = mk('mem-wait', {
    attentionState: 'needs-input', needsUserInput: true, isWaiting: true,
    runtimeTruth: { state: 'waiting', source: 'permission', confidence: 'authoritative', observedAt: now - 20_000 },
  });
  const teamSessions = new Map([[lead.id, lead], [memDecide.id, memDecide]]);
  const teamMemberIds = new Set([memDecide.id]);
  assert.equal(footerSessionCounts({ sessions: teamSessions, meetings: {}, now, teamMemberIds }).waiting, 0, '组队成员 decide 不计入底栏等你');
  const qMemberDecideOnly = attentionQueue([lead, memDecide], { leadOf: id => (id === memDecide.id ? lead.id : null) });
  assert.equal(qMemberDecideOnly.length, 0, '组队成员的 decide 回复不作为用户待拍板上报负责人');
  const qMemberRealWait = attentionQueue([lead, memWait], { leadOf: id => (id === memWait.id ? lead.id : null) });
  assert.equal(qMemberRealWait.length, 1, '组队成员的真实审批等待照常汇总到负责人');
  assert.equal(qMemberRealWait[0].session.id, lead.id);

  // 群聊成员：decide 计入群聊 waiting；quiet 不计群聊未读
  const gcQuiet = mk('gc-q', {
    meetingId: 'm-1', unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyEverPinned: true, replyTier: 'progress', replyTierAt: now - 20_000,
  });
  const gcDecide = mk('gc-d', {
    meetingId: 'm-2', unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyEverPinned: true, replyTier: 'decide', replyTierAt: now - 20_000,
  });
  const mQuiet = { id: 'm-1', title: '静默群', groupChat: true, status: 'idle', subSessions: ['gc-q'], unreadAnswered: new Set(['gc-q']), lastMessageTime: now - 20_000 };
  const mDecide = { id: 'm-2', title: '拍板群', groupChat: true, status: 'idle', subSessions: ['gc-d'], unreadAnswered: new Set(['gc-d']), lastMessageTime: now - 20_000 };
  const gcMap = new Map([['gc-q', gcQuiet], ['gc-d', gcDecide]]);
  assert.equal(getMeetingUnreadMemberIds(mQuiet, gcMap, now).size, 0, '群聊里「过程中」回复不计成员未读');
  const gcCounts = footerSessionCounts({ sessions: gcMap, meetings: { 'm-1': mQuiet, 'm-2': mDecide }, now });
  assert.equal(gcCounts.waiting, 1, '群聊成员 decide 计入底栏等你');
  assert.equal(gcCounts.unread, 1, '群聊静默成员不计底栏未读，仅拍板群计 1');

  // 3. 高危 #5：等后台不被归档（含手动记录与自动归档规则）
  const bgSession = mk('s-bg-prot', {
    codeagentRunMode: 'serve', runtimeBackend: 'acp',
    nativeRuntime: { state: 'completed', connection: 'connected', background: { since: now - 10 * 60_000, tasks: [{ id: 't1', type: 'local_bash', description: 'build', startedAt: now - 10 * 60_000 }] } },
    lastMessageTime: now - 72 * 3600_000,
  });
  assert.equal(isItemArchived(bgSession, {
    state: 'bg', unread: false, now,
    archive: { version: 1, migratedAt: 0, auto: { enabled: true, hours: 1, keepGroups: false, keepFoldered: false }, records: { 'session:s-bg-prot': now } },
  }), false, '等后台会话绝不能被手动或自动归档收走');

  // 4. 中危 #2：Hub 助理状态投影支持 bg / timer / quota 且 bg 归活跃
  const projected = projectSessionStates([{ ...bgSession, isOpen: true }], { now });
  assert.equal(projected[0].hubState.state, 'bg');
  assert.equal(projected[0].hubState.label, '等后台');
  assert.equal(projected[0].hubState.isActive, true);
  assert.equal(projected[0].hubState.group, 'active');

  // 5. 高危 #3 + #4：真实侧栏渲染核对「bg+进展卡待定/卡住」与「负责人树等额度不翻红/负责人等你定进目录头」
  const prevWin = global.window;
  const makeEl = () => ({
    children: [], _attrs: {}, style: { setProperty() {} }, dataset: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return this._attrs[k] ?? null; },
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild(c) { this.children.push(c); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    set innerHTML(v) { this._html = v; this.children = []; }, get innerHTML() { return this._html || ''; },
  });
  const findRow = (root, id) => {
    if (root?.dataset?.sessionId === id) return root;
    for (const c of root?.children || []) { const f = findRow(c, id); if (f) return f; }
    return null;
  };
  const radarEl = makeEl();
  const listEl = makeEl();
  const pgMap = { 's-bg-dec': { cls: 'decide', label: '待定', line: '选方案' }, 's-bg-stk': { cls: 'stuck', label: '卡住', line: '旧卡住' } };
  const treeMap = {
    'tree-quota': { sid: 'tree-quota', state5: 'stuck', detail: 'quota', rollup: { stuck: 0, decision: 0, working: 0, waiting: 0, done: 0 }, oneLine: '' },
    'tree-lead-dec': { sid: 'tree-lead-dec', state5: 'done', detail: 'idle', rollup: { stuck: 0, decision: 0, working: 0, waiting: 0, done: 0 }, oneLine: '' },
    'tree-dec-bg': { sid: 'tree-dec-bg', state5: 'decision', detail: 'bg', rollup: { stuck: 0, decision: 0, working: 0, waiting: 0, done: 0 }, oneLine: '待批招人计划' },
  };
  global.window = {
    __progressBadgeFor: id => pgMap[id] || null,
    __teamUi: {
      treeNode: id => treeMap[id] || null,
      memberInfo: () => null,
      memberIdSet: () => new Set(),
      membersOf: () => [],
      isLead: () => false,
      isCollapsed: () => false,
      rowTagParts: () => ({ toggle: '', tags: '' }),
      rowTagHtml: () => '',
      signature: () => '',
    },
  };
  t.after(() => { global.window = prevWin; });

  const sBgDec = { ...bgSession, id: 's-bg-dec', title: '后台加待定', cwd: 'D:/AIWork/p1', lastMessageTime: now - 60_000 };
  const sBgStk = { ...bgSession, id: 's-bg-stk', title: '后台加旧卡住', cwd: 'D:/AIWork/p1', lastMessageTime: now - 60_000 };
  const sTreeQuota = mk('tree-quota', {
    title: '树上等额度', cwd: 'D:/AIWork/p2', status: 'error', runtimeBackend: 'claude-stream-json',
    nativeRuntime: { state: 'failed', connection: 'connected', reason: '5-hour limit', quotaWait: { status: 'armed', resetsAt: now + 30 * 60_000, armedAt: now - 60_000 } },
    runtimeTruth: { state: 'failed', source: 'test', confidence: 'authoritative', observedAt: now - 60_000, completedAt: now - 60_000, evidence: '5-hour limit' },
  });
  const sTreeLeadDec = mk('tree-lead-dec', {
    title: '树上负责人等你定', cwd: 'D:/AIWork/p3',
    unreadCount: 1, attentionState: 'reply-ready', replyReady: true,
    replyEverPinned: true, replyTier: 'decide', replyTierAt: now - 30_000,
  });
  const sTreeDecBg = { ...bgSession, id: 'tree-dec-bg', title: '树上决策叠等后台', cwd: 'D:/AIWork/p3', lastMessageTime: now - 40_000 };
  const sessions = new Map([sBgDec, sBgStk, sTreeQuota, sTreeLeadDec, sTreeDecBg].map(s => [s.id, s]));
  const doc = { createElement: () => makeEl(), getElementById: id => (id === 'sidebar-radar' ? radarEl : null), head: makeEl(), documentElement: makeEl() };
  const renderer = createSessionListRenderer({
    document: doc,
    sidebarS2: true,
    localStorage: { getItem: k => (k === 'hubSidebarS2' ? 'on' : '[]'), setItem() {} },
    sessionListEl: listEl,
    radarBarEl: radarEl,
    getSessions: () => sessions,
    getMeetings: () => ({}),
    getActiveSessionId: () => null,
    getActiveMeetingId: () => null,
    isAiKind: () => true,
    modelShort: () => '',
    modelClass: () => 'codeagent',
    escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    formatTime: () => '09:00',
    pctClass: () => 'ok',
    sessionBurnRate: () => null,
    selectSession() {},
    selectMeeting() {},
    openContextMenu() {},
  });
  renderer.renderSessionList();

  // 顶栏雷达：出错必须为 0（tree-quota 与 s-bg-stk 均不翻红！），等你为 3（s-bg-dec + tree-lead-dec + tree-dec-bg），后台为 1（s-bg-stk）
  assert.doesNotMatch(radarEl.innerHTML, /data-radar-filter="error"/, '负责人树等额度与后台+旧卡住进展卡均不得计入顶栏出错');
  assert.match(radarEl.innerHTML, /data-radar-filter="wait" data-count="3"/, '顶栏等你应计入 s-bg-dec、tree-lead-dec 与 tree-dec-bg');
  assert.match(radarEl.innerHTML, /data-radar-filter="bg" data-count="1"/, '顶栏后台应计入 s-bg-stk');

  // 行尾与 data-s2-state 一致性
  const rBgDec = findRow(listEl, 's-bg-dec');
  assert.equal(rBgDec.dataset.s2State, 'decide');
  assert.match(rBgDec.innerHTML, /data-slot="decide"[^>]*><b>待定<\/b>/, '等后台叠进展卡待定时行尾与顶栏一致走待定');
  const rTreeQuota = findRow(listEl, 'tree-quota');
  assert.equal(rTreeQuota.dataset.s2State, 'quota', '负责人树上等额度必须保持 quota 不翻红');
  assert.match(rTreeQuota.innerHTML, /data-slot="quota"/);
  const rTreeLead = findRow(listEl, 'tree-lead-dec');
  assert.equal(rTreeLead.dataset.s2State, 'decide');
  assert.match(rTreeLead.innerHTML, /data-slot="decide-reply"[^>]*><b>等你定<\/b>/);
  const rTreeDecBg = findRow(listEl, 'tree-dec-bg');
  assert.equal(rTreeDecBg.dataset.s2State, 'decide', '树上决策叠加等后台时不得被等后台盖住');
  assert.match(rTreeDecBg.innerHTML, /data-slot="decide"[^>]*><b>待定<\/b>/);
});
