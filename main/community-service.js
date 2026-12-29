'use strict';
// 社区统计的主进程接线（2026-11-24）：匿名安装编号 + 心跳内容 + 每小时发送 + 社区页 IPC。
// 开关记在可选功能里（optional-features.json 的 community，默认开、不提示）；关掉立即停发，社区页显示「已关闭」。
// 收件机本机（维护人电脑）由 main.js 的成员版段落传入 host：心跳写本地、榜单读本地，并多给 30 天趋势与收件状态。
// 每次心跳有结果、开关变化、收件机收到新心跳（最多每分钟一次）后，向界面推 community:summary { state, online, at }。
const path = require('node:path');
const fs = require('node:fs');
const { ensureInstallId } = require('../core/community/install-id');
const { buildPayload } = require('../core/community/payload');
const { createCommunityClient } = require('../core/community/client');
const { cleanNick, LIVE_STATUSES, GREET_KINDS } = require('../core/community/schema');
const { createStatusSmoother, LIVE_SOURCES } = require('../core/community/live-status-detector');
const { createAnnounceInbox } = require('../core/community/announce-store');

const HOST_SUMMARY_GAP_MS = 60 * 1000;
const SEEN_GREETS_MAX = 200;
const MANUAL_STATUS_TTL_MS = 2 * 60 * 60 * 1000;
const PAGE_CLOSE_GRACE_MS = 5 * 60 * 1000;
const PET_ROLE_PULSE_DEBOUNCE_MS = 10 * 1000;
// 换形象补发之间至少隔 15 分钟：每小时最多 4 次补发 + 1 次例行，不碰收件机每来源每小时 6 次的限流。
const PET_ROLE_PULSE_GAP_MS = 15 * 60 * 1000;

function createLivePrefsStore(file, now = Date.now) {
  let state = null;
  // 2026-12-10 按需降开销（包3#1/#2）：新装与从未用过社区状态/招呼的升级用户（live-prefs.json 不存在）默认不开启自动状态分享、不弹招呼卡（仅侧栏红点）；
  // 已存在 live-prefs.json 的老用户沿用其盘上设置（缺少布尔字段时视作旧版默认 true）。
  // shareDept（2026-12-10）：「上报部门（只用于全站汇总）」，默认开（只在社区开着时随心跳带）。
  // hideFromBoards（#2577）：「不上榜」，默认关＝照旧上榜；开了心跳里的榜单数值归零，下一次计入的心跳后从各榜撤下。
  const defaults = () => ({ shareStatus: false, receiveGreets: false, shareDept: true, hideFromBoards: false, manualStatus: '', manualStatusUntil: 0, seenGreetIds: [] });
  function load() {
    if (state) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ms = raw && typeof raw.manualStatus === 'string' && LIVE_STATUSES.includes(raw.manualStatus) ? raw.manualStatus : '';
      const until = Number(raw && raw.manualStatusUntil) || 0;
      state = {
        shareStatus: raw && typeof raw.shareStatus === 'boolean' ? raw.shareStatus : true,
        receiveGreets: raw && typeof raw.receiveGreets === 'boolean' ? raw.receiveGreets : true,
        shareDept: raw && typeof raw.shareDept === 'boolean' ? raw.shareDept : true,
        hideFromBoards: !!(raw && raw.hideFromBoards === true),
        manualStatus: ms && until > now() ? ms : '',
        manualStatusUntil: ms && until > now() ? until : 0,
        seenGreetIds: Array.isArray(raw && raw.seenGreetIds) ? raw.seenGreetIds.filter(x => typeof x === 'string').slice(-SEEN_GREETS_MAX) : [],
      };
    } catch { state = defaults(); }
    return state;
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(load()));
    } catch { /* 存不下只影响本机偏好 */ }
  }
  function activeManual() {
    const s = load();
    if (s.manualStatus && s.manualStatusUntil > now()) return s.manualStatus;
    if (s.manualStatus) { s.manualStatus = ''; s.manualStatusUntil = 0; save(); }
    return '';
  }
  return {
    get: () => {
      const s = load();
      const manual = activeManual();
      return { shareStatus: s.shareStatus, receiveGreets: s.receiveGreets, shareDept: s.shareDept !== false, hideFromBoards: s.hideFromBoards === true, manualStatus: manual };
    },
    set(patch = {}) {
      const s = load();
      if (typeof patch.shareStatus === 'boolean') s.shareStatus = patch.shareStatus;
      if (typeof patch.receiveGreets === 'boolean') s.receiveGreets = patch.receiveGreets;
      if (typeof patch.shareDept === 'boolean') s.shareDept = patch.shareDept;
      if (typeof patch.hideFromBoards === 'boolean') s.hideFromBoards = patch.hideFromBoards;
      if (typeof patch.manualStatus === 'string') {
        const next = patch.manualStatus.trim();
        if (!next) {
          s.manualStatus = '';
          s.manualStatusUntil = 0;
        } else if (LIVE_STATUSES.includes(next)) {
          s.manualStatus = next;
          s.manualStatusUntil = now() + MANUAL_STATUS_TTL_MS;
        }
      }
      save();
      return { shareStatus: s.shareStatus, receiveGreets: s.receiveGreets, shareDept: s.shareDept !== false, hideFromBoards: s.hideFromBoards === true, manualStatus: activeManual() };
    },
    isSeen: id => load().seenGreetIds.includes(String(id || '')),
    markSeen(ids = []) {
      const s = load();
      let changed = false;
      for (const raw of ids) {
        const id = String(raw || '');
        if (!id || s.seenGreetIds.includes(id)) continue;
        s.seenGreetIds.push(id);
        changed = true;
      }
      if (changed) {
        if (s.seenGreetIds.length > SEEN_GREETS_MAX) s.seenGreetIds = s.seenGreetIds.slice(-SEEN_GREETS_MAX);
        save();
      }
      return changed;
    },
  };
}

function formatGreetNotice(g) {
  const nick = String((g && g.fromNick) || '一位同事').slice(0, 12);
  if (g && g.kind === 'coffee') {
    return { title: `☕ ${nick} 给你递了杯咖啡`, text: '干活辛苦啦！点一下去广场回个礼' };
  }
  if (g && g.kind === 'night') {
    return { title: `🌙 ${nick} 说夜深辛苦啦`, text: '今晚还有同行陪着你，早点休息' };
  }
  return { title: `👋 ${nick} 向你打了个招呼`, text: '正在广场一起干活，点一下去回挥个手' };
}

// 「后台」自检的失败原因计数（renderer/backstage-jump.js 每做一次自检报一次）：只记当天「入口:原因 → 次数」，
// 存在 community/diag-counts.json，跨天清零；随下一次心跳带上（关了社区就不发）。
function createDiagCounter(file, now) {
  const fs = require('node:fs');
  const { cleanDiag } = require('../core/community/schema');
  const pad = n => String(n).padStart(2, '0');
  const today = () => { const d = new Date(now()); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  let data = null, hours = null;
  // 另按小时留最近 25 小时（只在本机，给一键反馈算「最近 24 小时」；心跳只带当天的 d / c）。
  const hourKey = () => require('../core/turn-outcome').hourKey(now());
  const load = () => {
    if (data) return data;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
    data = (raw && cleanDiag(raw)) || null;
    hours = raw && raw.h && typeof raw.h === 'object' && !Array.isArray(raw.h) ? raw.h : {};
    return data;
  };
  return {
    record(from, cause) {
      const key = `${String(from || '')}:${String(cause || '')}`;
      if (!/^[a-z][a-z-]{0,15}:[a-z][a-z-]{0,19}$/.test(key)) return false;
      const d = today(), cur = load();
      data = cur && cur.d === d ? cur : { d, c: {} };
      // 本机小时桶先记（只在本机，不受心跳 24 键限制；审查 P2-1）。
      const hk = hourKey(), bucket = hours[hk] || (hours[hk] = {});
      bucket[key] = Math.min(1000, (bucket[key] || 0) + 1);
      const keep = require('../core/turn-outcome').hourKey(now() - 24 * 3600 * 1000);
      for (const k of Object.keys(hours)) if (k < keep) delete hours[k];
      // 心跳 24 个键：对话结果（turn: / freekey:）之外的键最多 9 个，两边互不挤占。
      const isTurn = k => k.startsWith('turn:') || k.startsWith('freekey:');
      const keys = Object.keys(data.c);
      const room = !(key in data.c) && (keys.length >= 24 || (!isTurn(key) && keys.filter(k => !isTurn(k)).length >= 9)) ? false : true;
      if (room) data.c[key] = Math.min(1000, (data.c[key] || 0) + 1);
      // 先写临时文件再改名（审查 P2-3），中途退出不留半截 JSON。
      try {
        fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
        fs.writeFileSync(file + '.tmp', JSON.stringify({ ...data, h: hours })); fs.renameSync(file + '.tmp', file);
      } catch { /* 记不下只影响统计 */ }
      return room;
    },
    current() { const cur = load(); return cur && cur.d === today() ? cur : null; },
  };
}

function createCommunityService({ dataDir, edition, version, profileController, receiverAddress, isEnabled, setEnabledFlag, getHost = () => null,
  onHostPaused = () => {},
  getLiveStatus = null,
  getAwaitStats = null,
  deptProbe = null,
  onLiveStatusChange = null,
  onGreetNotice = null,
  fgAppWatch = null,
  isPetEnabled = () => false,
  isPetUsingFg = null,
  pageCloseGraceMs = PAGE_CLOSE_GRACE_MS,
  liveStatusPollMs = 0,
  borrowCloudDocsAuth = null,
  cloudDocsTransportOptions = {},
  fetchImpl, logger = console, now = Date.now, sendToRenderer = () => {}, timers = { setTimeout, clearTimeout }, clientOptions = {} } = {}) {
  let iid = '';
  const diag = createDiagCounter(path.join(dataDir, 'community', 'diag-counts.json'), now);
  const livePrefs = createLivePrefsStore(path.join(dataDir, 'community', 'live-prefs.json'), now);
  // 部门（2026-12-10）：域账号里的 department，每天最多查一次；社区关着或「上报部门」关着时不查也不带。
  const dept = deptProbe || require('../core/community/department').createDepartmentProbe({ file: path.join(dataDir, 'community', 'department.json'), now, logger });
  // 「上报部门」每次都读盘上的最新值（复审 P2-1：多开窗口时在别的窗口关掉也立刻生效）。
  const shareDeptNow = () => { try { const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'community', 'live-prefs.json'), 'utf8')); return raw && raw.shareDept === false ? false : livePrefs.get().shareDept !== false; } catch { return livePrefs.get().shareDept !== false; } };
  const deptWanted = () => !!(edition && isEnabled() && shareDeptNow());
  const deptNow = () => { if (!deptWanted()) return ''; try { return dept.get() || ''; } catch { return ''; } };
  const usageNow = c => { try { return typeof c.usageHours === 'function' ? c.usageHours() : null; } catch { return null; } };
  // 零开销红线（2026-12-11）：作息只在社区开着时记（关着不记内存、不写文件）。
  const gateUsage = () => { try { pc()?.setUsageGate?.(() => !!(edition && isEnabled())); } catch { /* 个人页还没准备好，下次再接 */ } };
  gateUsage();
  // 大厅公告本地记录（2026-11-28）：验签通过的清单与已读编号；有新内容就推 community:announce，界面去取 announce-pending。
  const inbox = createAnnounceInbox({ dataDir, now });
  const installId = () => iid || (iid = ensureInstallId(dataDir));
  const smoother = createStatusSmoother({ confirmSamples: 2 });
  const rawAutoLiveInfo = () => {
    if (typeof getLiveStatus !== 'function') return { status: '', reason: '' };
    try {
      const raw = getLiveStatus();
      if (raw && typeof raw === 'object') {
        const s = String(raw.status || '');
        const source = LIVE_SOURCES.has(raw.source) ? raw.source : '';
        return { status: LIVE_STATUSES.includes(s) ? s : '', reason: String(raw.reason || ''), ...(source ? { source } : {}) };
      }
      const s = String(raw || '');
      return { status: LIVE_STATUSES.includes(s) ? s : '', reason: '' };
    } catch { return { status: '', reason: '' }; }
  };
  const autoLiveInfo = ({ smooth = false } = {}) => {
    const raw = rawAutoLiveInfo();
    return smooth ? smoother.push(raw) : raw;
  };
  const autoLiveStatus = () => autoLiveInfo().status;
  const currentLiveStatus = ({ smooth = false } = {}) => {
    const lp = livePrefs.get();
    if (!lp.shareStatus) return '';
    if (lp.manualStatus) return lp.manualStatus;
    return autoLiveInfo({ smooth }).status;
  };
  // 所在区域（2026-11-29）：先用「自有 API → 公司模型」里手动选的区域，再用 CodeAgent 自己缓存的区域（.cac.json），都没有就不带。
  // 只是 yellow / green / blue 三个词之一，不带任何别的身份信息。
  const { ZONES } = require('../core/community/schema');
  let zoneGuess = '', zoneTriedAt = -Infinity;
  const ZONE_RETRY_MS = 30 * 60 * 1000;
  const zoneNow = () => {
    try { const z = require('../core/company-model-proxy').chosenZone(dataDir).zone; if (ZONES.includes(z)) return z; } catch { /* 用识别结果 */ }
    if (!zoneGuess && now() - zoneTriedAt >= ZONE_RETRY_MS) {
      zoneTriedAt = now();
      try { zoneGuess = require('../core/community/zone').detectZoneSync(); } catch { zoneGuess = ''; }
    }
    return zoneGuess;
  };
  const pc = () => (typeof profileController === 'function' ? profileController() : profileController);
  // 新人一道题的四个字段（2026-12-09）：读 onboarding.json 和本机功能用量，读不到就不带。
  const onboardingNow = c => {
    try { const o = require('../core/onboarding'); return o.pulseFields({ state: o.readState(dataDir), features: c.profile.state.features || {} }); } catch { return null; }
  };
  // withDept：只有真要发出去的心跳才取部门（取部门可能触发当天第一次 AD 查询）；设置页读昵称等不触发（零开销红线）。
  // 「等你回复」提醒准不准的两个数（助理本机统计，只取计数）；助理没开、读不到就不带。
  const awaitStatsNow = () => { try { return typeof getAwaitStats === 'function' ? getAwaitStats() || null : null; } catch { return null; } };
  const payload = ({ withDept = false } = {}) => {
    const c = pc();
    if (!c) return null;
    gateUsage();
    return buildPayload({ iid: installId(), edition, version, state: c.profile.state, petRole: c.petRole(), dayTokens: c.dayTokens(),
      lastActiveAt: c.lastUsedAt(), now: new Date(now()), diag: diag.current(), zone: zoneNow(), status: currentLiveStatus(), onboarding: onboardingNow(c),
      usage: usageNow(c), dept: withDept ? deptNow() : '', awaitStats: awaitStatsNow(), hideFromBoards: livePrefs.get().hideFromBoards === true, acks: inbox.ackedLive() });
  };
  // 收件机本机：暂停收集时自己的心跳也不记，但不把自己刹住（本机照样能看榜）。
  const host = {
    isHost: () => { const h = getHost(); return !!(h && h.isHost()); },
    localBoardUrl: () => getHost()?.localBoardUrl?.() || '',
    // 本机心跳时顺带把自己发的公告同步进本地记录（启动时收件端口可能还没就绪，见审查 P2）。
    ingest: p => { const h = getHost(); try { syncHostNotice(); } catch { /* 公告出错不影响统计 */ } if (h.store.readSettings().paused) return { counted: false }; return h.store.ingest(p); },
    board: () => getHost().store.board(installId(), { includeDaily: true }),
    updateStatus: req => { const h = getHost(); if (!h || h.store.readSettings().paused || typeof h.store.updateStatus !== 'function') return { ok: false }; return h.store.updateStatus(req); },
    recordGreet: req => { const h = getHost(); if (!h || h.store.readSettings().paused || typeof h.store.recordGreet !== 'function') return { ok: false, error: '社区收集暂停中' }; return h.store.recordGreet(req); },
    inboxFor: id => { const h = getHost(); if (!h || typeof h.store.inboxFor !== 'function') return []; return h.store.inboxFor(id); },
  };
  const emit = summary => { try { sendToRenderer('community:summary', summary); } catch { /* 窗口没开 */ } };
  const takeNotice = signed => { if (inbox.accept(signed)) { try { sendToRenderer('community:announce', {}); } catch { /* 窗口没开 */ } } };
  const hostAnnounce = () => { const h = getHost(); return h && h.isHost() && h.announce ? h.announce : null; };
  // 收件机本机不走网络：自己发的公告直接进自己的本地记录（发布、撤回后与启动时各同步一次）。
  const syncHostNotice = () => { const a = hostAnnounce(); if (a) takeNotice(a.signed() || null); };
  const notifiedGreetIds = new Set();
  const handleIncomingGreets = (fresh, all) => {
    const unseen = (Array.isArray(all) ? all : []).filter(g => g && g.id && !livePrefs.isSeen(g.id));
    try { sendToRenderer('community:greets', { inbox: Array.isArray(all) ? all : [], unseenCount: unseen.length }); } catch { /* 窗口没开 */ }
    if (!livePrefs.get().receiveGreets || typeof onGreetNotice !== 'function') return;
    for (const g of fresh || []) {
      if (!g || !g.id || livePrefs.isSeen(g.id) || notifiedGreetIds.has(g.id)) continue;
      notifiedGreetIds.add(g.id);
      if (notifiedGreetIds.size > 300) notifiedGreetIds.delete(notifiedGreetIds.values().next().value);
      const msg = formatGreetNotice(g);
      try {
        onGreetNotice({
          id: `community-greet:${g.id}`,
          kind: 'community-greet',
          title: msg.title,
          text: msg.text,
          page: 'community-square',
          noticeId: g.id,
          at: Number(g.at) || now(),
          cta: '去广场回礼',
        });
      } catch { /* 桌宠未开不影响 */ }
    }
  };
  const readViaLogin = require('./openx-login-board').createOpenxBoardReader({ logger });
  const defaultBlackboard = typeof fetchImpl === 'function'
    ? ({ boardReleaseId, signal, acquire, interactive } = {}) => require('../core/community/openx-board').readBlackboard({ releaseId: boardReleaseId, fetchImpl, readViaLogin, signal, acquire, interactive })
    : null;
  // 第二阶段：绿区心跳上行器（只有内源下发了机器人地址、且连不到收件机时才会真的发；节流状态存 community/webhook-uplink.json）。
  const webhookUplink = edition && typeof fetchImpl === 'function'
    ? require('../core/community/webhook-uplink').createWebhookUplink({ stateFile: path.join(dataDir, 'community', 'webhook-uplink.json'), fetchImpl, now, isAllowed: () => !!isEnabled(), logger })
    : null;
  const cloudDocsTransport = edition
    ? (() => {
      const cd = require('./community-clouddocs-transport');
      return cd.createCloudDocsTransport({
        now,
        logger,
        allowEdge: true,
        edgeMinIntervalMs: cd.EDGE_DAILY_LIMIT_MS,
        edgeLimitFile: path.join(dataDir, 'community', 'clouddocs-edge-limit.json'),
        ...(typeof borrowCloudDocsAuth === 'function' ? { borrowAuth: borrowCloudDocsAuth } : {}),
        ...(cloudDocsTransportOptions || {}),
      });
    })()
    : null;
  const cloudDocUplink = edition && cloudDocsTransport
    ? require('../core/community/clouddocs-uplink').createCloudDocsUplink({
      stateFile: path.join(dataDir, 'community', 'clouddocs-uplink.json'),
      sendPulse: (p, doc, opts) => cloudDocsTransport.writePulse(p, doc, opts),
      now,
      isAllowed: () => !!isEnabled(),
      logger,
    })
    : null;
  const client = createCommunityClient({ receiverAddress: edition ? receiverAddress : null, buildPayload: () => payload({ withDept: true }), isEnabled, host, fetchImpl, logger, now,
    readBlackboard: clientOptions.readBlackboard !== undefined ? clientOptions.readBlackboard : defaultBlackboard,
    webhookUplink: clientOptions.webhookUplink !== undefined ? clientOptions.webhookUplink : webhookUplink,
    cloudDocUplink: clientOptions.cloudDocUplink !== undefined ? clientOptions.cloudDocUplink : cloudDocUplink,
    onGreets: handleIncomingGreets,
    onNotice: takeNotice,
    // 带着前一天作息（yh）的心跳被收下：之后当天不再带。
    onPulseSent: p => { try { if (p && p.yh) pc()?.ackYesterday?.(p.yh.d); } catch { /* 下次再带 */ } },
    cacheFile: path.join(dataDir, 'community', 'board-cache.json'), onSummary: emit, ...clientOptions });

  // 收件机收到别人的心跳：在线数可能变了，最多每分钟推一次（1000 台每小时各一次也只是每分钟一条）。
  let hostTimer = null, hostLast = -Infinity;
  function notifyHost() {
    if (!edition || !isEnabled() || hostTimer) return;
    const fire = () => {
      hostTimer = null;
      // 排队期间关了开关：不再推「正常」，免得界面从「已关闭」跳回在线数（复审 P2）。
      if (!isEnabled() || !host.isHost()) return;
      hostLast = now();
      try { const b = host.board(); emit({ state: 'ok', online: b.online, at: b.at }); } catch { /* 收件侧没准备好 */ }
    };
    const wait = Math.max(0, hostLast + HOST_SUMMARY_GAP_MS - now());
    if (wait === 0) fire(); else { hostTimer = timers.setTimeout(fire, wait); hostTimer?.unref?.(); }
  }

  function settings() {
    const h = getHost(), isHost = !!(h && h.isHost());
    const auto = (() => { try { return payload()?.nick || ''; } catch { return ''; } })();
    const lp = livePrefs.get();
    const autoInfo = autoLiveInfo();
    return { ok: true, enabled: !!isEnabled(), available: !!edition, isHost, hostPaused: isHost ? h.store.readSettings().paused : false,
      nickname: cleanNick(pc()?.profile.state.nickname || ''), autoNick: auto, nick: auto,
      shareStatus: lp.shareStatus, receiveGreets: lp.receiveGreets, shareDept: lp.shareDept !== false, hideFromBoards: lp.hideFromBoards === true, myStatus: currentLiveStatus(),
      autoStatus: autoInfo.status, autoReason: autoInfo.reason };
  }
  const outside = () => ({ ok: true, state: 'outside', note: '仅在公司内网可用', isHost: false, boards: { level: [], wxp: [], wtok: [], streak: [], ach: [] },
    versions: [], me: null, minK: 5, online: 0, activeNow: 0, today: 0, week: 0, total: 0, todayDelta: 0, weekDelta: 0, at: 0 });

  const handlers = {
    // { force } 忽略 10 分钟缓存；{ cachedOnly } 只读内存或磁盘里的快照，绝不触网（启动时点亮底栏用）。
    'get-board': async (req = {}) => {
      if (!edition) return outside();
      const r = await client.getBoard({ force: req.force === true, cachedOnly: req.cachedOnly === true, iid: installId() });
      return r && livePrefs.get().hideFromBoards === true ? { ...r, hiddenSelf: true } : r;
    },
    // 底栏用：读缓存，不触发网络。
    'get-online': () => (edition ? client.getOnline() : { ok: true, state: 'outside', online: null, at: 0 }),
    'get-settings': () => settings(),
    'set-enabled': async (req = {}) => {
      await setEnabledFlag(req.enabled === true); client.setEnabled(req.enabled === true);
      if (req.enabled !== true) {
        if (hostTimer) { timers.clearTimeout(hostTimer); hostTimer = null; }
        clearPageGrace();
      }
      syncLiveWatch();
      try { sendToRenderer('community:announce', {}); } catch { /* 窗口没开 */ }
      return settings();
    },
    // 改昵称：复用「个人」页的昵称；黄区下一次心跳带上，绿区在隔离态按最小间隔（15 分钟）后台加急覆写一次云文档单格。返回 nick＝实际会上报的名字。
    'set-nickname': (req = {}) => {
      const c = pc(); if (!c) return { ok: false, error: '个人页数据还没准备好' };
      c.profile.setNickname(cleanNick(req.name));
      if (edition && isEnabled() && typeof client.nudgeUplink === 'function') {
        void client.nudgeUplink().catch(() => {});
      }
      return settings();
    },
    // 「后台」自检报一次原因（只记本机当天计数，不立刻发；随下一次心跳带上）。
    'diag-record': (req = {}) => ({ ok: diag.record(req.from, req.cause) }),
    // 大厅公告·成员端：待弹的（没读过、没过期、没撤回）与确认已读。
    // 纯离线（社区统计关）时不弹缓存的公告，也不记已读（审查 P1-3）；重新打开后从本地记录重查。
    'announce-pending': () => ({ ok: true, items: edition && isEnabled() ? inbox.pending() : [] }),
    'announce-ack': (req = {}) => ({ ok: edition && isEnabled() ? inbox.ack(String(req.id || '')) : false }),
    'announce-host-list': () => { const a = hostAnnounce(); return a ? a.list() : { ok: false, error: '本机不是收件机' }; },
    'announce-publish': (req = {}) => {
      const a = hostAnnounce(); if (!a) return { ok: false, error: '本机不是收件机' };
      const r = a.publish({ level: req.level, title: req.title, body: req.body, days: req.days, passphrase: req.passphrase });
      if (r.ok) syncHostNotice();
      return r;
    },
    'announce-revoke': (req = {}) => {
      const a = hostAnnounce(); if (!a) return { ok: false, error: '本机不是收件机' };
      const r = a.revoke({ id: String(req.id || ''), passphrase: req.passphrase });
      if (r.ok) syncHostNotice();
      return r;
    },
    'set-host-paused': (req = {}) => {
      const h = getHost(); if (!h || !h.isHost()) return { ok: false, error: '本机不是收件机' };
      const s = h.store.setPaused(req.paused === true);
      // 暂停：停黑板发布与群消息拉取并经黑板下发远程刹车；恢复：重新发布正常黑板（2026-11-29 起两个方向都通知）。
      try { onHostPaused(!!s.paused); } catch { /* 黑板发布出错不阻断暂停 / 恢复 */ }
      return { ...settings(), paused: s.paused };
    },
    // 2026-12-08 活人广场：发送真实轻问候（👋 打招呼 / ☕ 递咖啡 / 🌙 加班辛苦啦）。
    'send-greet': async (req = {}) => {
      if (!edition) return { ok: false, error: '仅在公司内网可用' };
      const kind = String(req.kind || '');
      if (!GREET_KINDS.includes(kind)) return { ok: false, error: '问候类型不支持' };
      return client.sendGreet({ toToken: String(req.toToken || ''), kind });
    },
    'get-greets': async (req = {}) => {
      const autoInfo = autoLiveInfo();
      if (!edition || !isEnabled()) return { ok: true, inbox: [], unseenCount: 0, prefs: livePrefs.get(), myStatus: currentLiveStatus(), autoStatus: autoInfo.status, autoReason: autoInfo.reason };
      if (req.refresh === true && typeof client.pollInbox === 'function') await client.pollInbox();
      const inbox = typeof client.getInbox === 'function' ? client.getInbox() : [];
      const unseenCount = inbox.filter(g => g && g.id && !livePrefs.isSeen(g.id)).length;
      return { ok: true, inbox, unseenCount, prefs: livePrefs.get(), myStatus: currentLiveStatus(), autoStatus: autoInfo.status, autoReason: autoInfo.reason };
    },
    'mark-greets-seen': (req = {}) => {
      const inbox = typeof client.getInbox === 'function' ? client.getInbox() : [];
      const ids = Array.isArray(req.ids) && req.ids.length ? req.ids : inbox.map(g => g && g.id).filter(Boolean);
      livePrefs.markSeen(ids);
      const unseenCount = inbox.filter(g => g && g.id && !livePrefs.isSeen(g.id)).length;
      try { sendToRenderer('community:greets', { inbox, unseenCount }); } catch { /* 窗口没开 */ }
      return { ok: true, unseenCount };
    },
    'set-live-prefs': (req = {}) => {
      const prev = livePrefs.get(), before = prev.shareDept !== false;
      const next = livePrefs.set(req || {});
      syncLiveWatch();
      // 关掉「上报部门」：立即补发一次心跳（不带部门），收件机随即清掉旧部门；绿区再加急同步一次（复审 P2-1）。
      // 打开「不上榜」同理补发一次（榜单数值已归零）；收件机 30 分钟内的重复心跳不改数值，最晚下一次整点心跳撤下。
      const hideOn = !prev.hideFromBoards && next.hideFromBoards === true;
      if (((before && next.shareDept === false) || hideOn) && edition && isEnabled()) {
        try { client.pulseNow?.(); } catch { /* 下一次心跳照样不带 */ }
        if (typeof client.nudgeUplink === 'function') void client.nudgeUplink().catch(() => {});
      }
      const autoInfo = autoLiveInfo();
      const mySt = currentLiveStatus();
      if (edition && isEnabled() && typeof client.sendStatus === 'function') {
        client.sendStatus(mySt, { immediate: true });
      }
      emitLiveStatus({ smooth: false });
      return { ok: true, ...next, myStatus: mySt, autoStatus: autoInfo.status, autoReason: autoInfo.reason };
    },
    'set-page-open': (req = {}) => {
      setPageOpen(req && req.open === true);
      return { ok: true, pageOpen };
    },
  };
  let statusWatchTimer = null;
  let lastPushedLiveKey = '';
  let pageOpen = false;
  let inPageGrace = false;
  let pageGraceTimer = null;
  let started = false;

  function petOn() {
    try { return isPetEnabled() === true; } catch { return false; }
  }
  function petNeedsFg() {
    if (!petOn()) return false;
    if (typeof isPetUsingFg === 'function') {
      try { return isPetUsingFg() === true; } catch { return false; }
    }
    return true;
  }
  function clearPageGrace() {
    inPageGrace = false;
    if (pageGraceTimer) { timers.clearTimeout(pageGraceTimer); pageGraceTimer = null; }
  }
  // 2026-12-10（包3 返工）：前台程序读取与「对外展示我的实时状态(shareStatus)」解耦——
  // 桌宠开启且用到前台程序的功能（开会自动静音、跟着干活）开着，或社区页打开/宽限期内即按需启动；
  // 桌宠关闭且社区页未开时严格 0 常驻 PowerShell。只有对外上报与 15 秒状态计算才看 shareStatus。
  function wantFgWatch() {
    if (!started || !edition) return false;
    if (petNeedsFg()) return true;
    return !!isEnabled() && (pageOpen || inPageGrace);
  }
  function wantStatusWatch() {
    if (!started || !(liveStatusPollMs > 0) || !edition || !isEnabled()) return false;
    if (livePrefs.get().shareStatus !== true) return false;
    return pageOpen || inPageGrace || petOn();
  }
  function syncLiveWatch() {
    if (fgAppWatch) {
      if (wantFgWatch()) {
        if (!fgAppWatch.isRunning?.()) fgAppWatch.start();
      } else if (fgAppWatch.isRunning?.()) {
        fgAppWatch.stop();
      }
    }
    if (wantStatusWatch()) {
      if (!statusWatchTimer) scheduleStatusWatch();
    } else if (statusWatchTimer) {
      timers.clearTimeout(statusWatchTimer);
      statusWatchTimer = null;
    }
  }
  function setPageOpen(open) {
    const next = open === true;
    if (next) {
      clearPageGrace();
      pageOpen = true;
      syncLiveWatch();
      if (started && edition && isEnabled() && typeof client.pollInbox === 'function') {
        void client.pollInbox().catch(() => {});
      }
      return;
    }
    if (!pageOpen) return;
    pageOpen = false;
    if (started && edition && isEnabled() && pageCloseGraceMs > 0) {
      clearPageGrace();
      inPageGrace = true;
      pageGraceTimer = timers.setTimeout(() => {
        pageGraceTimer = null;
        inPageGrace = false;
        syncLiveWatch();
      }, pageCloseGraceMs);
      pageGraceTimer?.unref?.();
    } else {
      clearPageGrace();
      syncLiveWatch();
    }
  }
  // 给桌宠本机用（陪干活、开会自动静音、右键状态）：不绑定 shareStatus，即使不对外公开状态也照常生效；
  // 社区对外上报（payload / sendStatus / 广场 myStatus）由 currentLiveStatus() 单独受 shareStatus 控制。
  function getLiveStatusInfo() {
    const lp = livePrefs.get();
    const autoInfo = autoLiveInfo();
    const localSt = lp.manualStatus || autoInfo.status;
    // source：自动识别的来源（桌宠只把前台软件、真在跑的会话当「干活」，见 core/hub-pet/state.js petLiveView）。
    return { status: localSt, manual: !!lp.manualStatus, manualStatus: lp.manualStatus, autoStatus: autoInfo.status, reason: autoInfo.reason, source: lp.manualStatus ? 'manual' : (autoInfo.source || ''), shareStatus: lp.shareStatus };
  }
  function setManualStatus(status) {
    return handlers['set-live-prefs']({ manualStatus: typeof status === 'string' ? status : '' });
  }
  function emitLiveStatus({ smooth = false } = {}) {
    const lp = livePrefs.get();
    const autoInfo = autoLiveInfo({ smooth });
    const mySt = !lp.shareStatus ? '' : (lp.manualStatus || autoInfo.status);
    const key = `${mySt}|${autoInfo.status}|${autoInfo.reason}|${autoInfo.source || ''}|${lp.manualStatus}|${lp.shareStatus}`;
    if (key !== lastPushedLiveKey) {
      lastPushedLiveKey = key;
      const snapshot = {
        myStatus: mySt,
        autoStatus: autoInfo.status,
        autoReason: autoInfo.reason,
        prefs: lp,
      };
      try { sendToRenderer('community:live-status', snapshot); } catch { /* 窗口没开 */ }
      try { onLiveStatusChange?.(snapshot); } catch { /* 桌宠未就绪 */ }
    }
    return mySt;
  }
  function scheduleStatusWatch() {
    if (!wantStatusWatch()) return;
    if (statusWatchTimer) timers.clearTimeout(statusWatchTimer);
    statusWatchTimer = timers.setTimeout(() => {
      statusWatchTimer = null;
      if (!wantStatusWatch()) {
        syncLiveWatch();
        return;
      }
      try {
        const st = emitLiveStatus({ smooth: true });
        client.sendStatus(st);
      } catch { /* 静默 */ }
      scheduleStatusWatch();
    }, liveStatusPollMs);
    statusWatchTimer?.unref?.();
  }
  function registerIpc(ipcMain) {
    for (const [name, fn] of Object.entries(handlers)) {
      ipcMain.handle('community:' + name, async (_e, req = {}) => { try { return await fn(req || {}); } catch (e) { return { ok: false, error: e.message }; } });
    }
  }
  // 换桌宠形象（#2785）：去抖约 10 秒后补发一次心跳，榜单上的形象不用等下一次例行心跳；社区关着（未同意上报）绝不发。
  // 两次补发至少隔 15 分钟，期间再换只记最后一次，到点只发最后选择；到点时形象与上次补发相同就不发。
  let petRoleTimer = null, petRoleWant, petRoleSent, petRolePulsedAt = 0;
  const pulseAllowed = () => !!(started && edition && isEnabled());
  function notePetRoleChanged(role) {
    if (!pulseAllowed()) return false;
    petRoleWant = role;
    if (petRoleTimer) timers.clearTimeout(petRoleTimer);
    const gapLeft = petRolePulsedAt ? petRolePulsedAt + PET_ROLE_PULSE_GAP_MS - now() : 0;
    petRoleTimer = timers.setTimeout(() => {
      petRoleTimer = null;
      if (!pulseAllowed() || (petRoleWant !== undefined && petRoleWant === petRoleSent)) return;
      let sent = false;
      try { sent = client.pulseNow?.() === true; } catch { /* 下一次例行心跳照样带上新形象 */ }
      if (sent) { petRolePulsedAt = now(); petRoleSent = petRoleWant; }
    }, Math.max(PET_ROLE_PULSE_DEBOUNCE_MS, gapLeft));
    petRoleTimer?.unref?.();
    return true;
  }
  function start() {
    started = true;
    try { syncHostNotice(); } catch { /* 收件侧没准备好 */ }
    if (edition && isEnabled()) {
      gateUsage();
      client.start();
    }
    syncLiveWatch();
  }
  return {
    start,
    stop: () => {
      started = false;
      pageOpen = false;
      clearPageGrace();
      client.stop();
      fgAppWatch?.stop?.();
      try { dept.stop?.(); } catch { /* 查询已结束 */ }
      if (hostTimer) { timers.clearTimeout(hostTimer); hostTimer = null; }
      if (statusWatchTimer) { timers.clearTimeout(statusWatchTimer); statusWatchTimer = null; }
      if (petRoleTimer) { timers.clearTimeout(petRoleTimer); petRoleTimer = null; }
    },
    setPageOpen, syncLiveWatch, notePetRoleChanged,
    registerIpc, handlers, client, payload, installId, settings, notifyHost, webhookUplink, cloudDocUplink, cloudDocsTransport, getLiveStatusInfo, setManualStatus,
    // 主进程已有事件上 +1（对话结果计数，core/turn-outcome.js）。
    diag,
    inbox,
  };
}

module.exports = { createCommunityService, formatGreetNotice, PAGE_CLOSE_GRACE_MS, PET_ROLE_PULSE_DEBOUNCE_MS, PET_ROLE_PULSE_GAP_MS, _private: { createDiagCounter } };
