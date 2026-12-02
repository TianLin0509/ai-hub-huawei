'use strict';
// 社区统计·发送端（2026-11-24）：每小时一次把匿名心跳投给公司内网的收件机，回复里顺带拿回榜单快照；社区页打开时
// 缓存超过 10 分钟才单独取一次榜单。用户无感：不弹窗、不提示，失败不重试不排队，下一小时再说，原因只给社区页一行灰字。
// 收件地址复用一键反馈的内源发布（core/feedback-receiver-address.js），代码里不写地址；没有地址＝不在公司内网，不发。
// 本机就是收件机时不走网络：心跳直接写本地存储，榜单直接读本地。
// 最近一次榜单另存一份到 <数据目录>/community/board-cache.json：启动时底栏只读它（cachedOnly），不因此触网。
const fs = require('node:fs');
const path = require('node:path');
const { hydrateBoardMe, lookupRanksFromBoard } = require('./openx-board');

const PULSE_PATH = '/community/v1/pulse';
const BOARD_PATH = '/community/v1/board';
const REQUEST_TIMEOUT_MS = 3000;
const FIRST_MIN_MS = 2 * 60 * 1000;
const FIRST_SPAN_MS = 4 * 60 * 1000;
const PERIOD_MS = 60 * 60 * 1000;
const JITTER_MS = 5 * 60 * 1000;
const BOARD_TTL_MS = 10 * 60 * 1000;
// 磁盘上的旧榜单超过 2 小时就标 stale（在线数可能已经不准）。
const STALE_MS = 2 * 60 * 60 * 1000;
const MAX_REPLY_BYTES = 64 * 1024;
// 2026-11-29 真机联调：本次运行里刚判定过「连不到收件机、黑板读到了」，10 分钟内社区页刷新直接读黑板，不再白等收件机 3 秒；
// 每小时的心跳照样先试收件机（换回办公网就自动恢复直连）。
const ISOLATED_SKIP_MS = 10 * 60 * 1000;

const STATE_TEXT = {
  outside: '仅在公司内网可用',
  offline: '暂时连不上统计服务，下个小时自动再试',
  disabled: '已关闭社区统计',
  paused: '社区统计暂停中',
  // 2026-11-28 绿区实测：收件机在黄区，绿区电脑任何端口都连不过去（ping、445、18767 全不通，机器名也解析不了）。
  isolated: '本机所在网络连不到社区收件机（与办公网隔离，例如绿区），社区数据暂不可用，其他功能不受影响',
  boardReadOnly: '已从公司内源同步全员榜单（只读，当前所在网络暂无法上报你的统计）',
  // 第二阶段：下发了心跳机器人、且本机已经成功上报过一次。
  boardUplink: '已从公司内源同步全员榜单，你的匿名统计将定时汇总',
  // 前序审查 P2：没有收件地址、内源连得上、黑板也没读到（多半是没登录内源），不再误报成「仅在公司内网可用」。
  openxNoBoard: '已连上公司内源但暂未读到榜单，请先在 Edge 登录公司内源后刷新',
};

function createCommunityClient({
  receiverAddress, buildPayload, isEnabled = () => true, host = null,
  fetchImpl = (...args) => globalThis.fetch(...args), now = Date.now, random = Math.random,
  timers = { setTimeout, clearTimeout }, timeoutMs = REQUEST_TIMEOUT_MS, logger = console,
  // 可选：连不上收件机且判定为网络隔离（如绿区）时，从内源黑板读取只读榜单 ({ boardReleaseId }) => { ok, board }。
  readBlackboard = null,
  // 最近一次榜单的落盘位置；不传就只记在内存里（单测）。
  cacheFile = '',
  // 每次心跳结果、开关变化后推一次 { state, online, at }（底栏与左栏绿点只靠它更新）。
  onSummary = () => {},
  // 只给隔离测试实例用：首次心跳与之后的间隔改成固定毫秒数（正式运行不传）。
  firstDelayMs = 0, periodMs = 0,
  // 可选（第二阶段）：绿区心跳上行器（core/community/webhook-uplink.js）。连不到收件机、内源通畅且下发了机器人地址时才用。
  webhookUplink = null,
  // 可选（2026-12-01）：绿区云文档心跳上行器（core/community/clouddocs-uplink.js）。下发了 pulseCloudDoc 时优先使用。
  cloudDocUplink = null,
  isolatedSkipMs = ISOLATED_SKIP_MS,
} = {}) {
  let timer = null, running = false, paused = false, inFlight = null;
  // 关开关、收到刹车时 +1：在途的心跳醒来发现代数变了就不再发（审查 P2：地址解析期间关开关仍会发一次）。
  let epoch = 0;
  // 2026-12-02（复审 Codex P1-3）：每次直连收件机成功 +1，并中止所有在途黑板请求与跨区上行，彻底防止晚到黑板覆盖新直连状态。
  let directSeq = 0;
  const controllers = new Set();
  const bbControllers = new Set();
  function markDirectOk() {
    directSeq += 1;
    isolatedAt = 0;
    for (const ctl of bbControllers) ctl.abort();
    try { cloudDocUplink?.abort(); } catch { /* 恢复直连后中止在途/排队云文档上行 */ }
    try { webhookUplink?.abort(); } catch { /* 恢复直连后中止在途机器人上行 */ }
  }
  let cached = null;          // { at, board } 最近一次拿到的榜单
  let diskLoaded = false;
  let last = { state: '', note: '', at: 0 };
  let isolatedAt = 0;          // 本次运行里最近一次「连不到收件机、但黑板读到了」的时刻
  let hooksKnown = false;      // 最近一次取地址时是否下发了心跳机器人
  let cloudDocKnown = false;   // 最近一次取地址时是否下发了云文档心跳表
  const uplinked = () => !!((cloudDocUplink && cloudDocKnown && typeof cloudDocUplink.hasSent === 'function' && cloudDocUplink.hasSent())
    || (webhookUplink && hooksKnown && typeof webhookUplink.hasSent === 'function' && webhookUplink.hasSent()));
  const cloudDocReady = () => !!(cloudDocUplink && cloudDocKnown
    && !(typeof cloudDocUplink.status === 'function' && cloudDocUplink.status()?.reason === 'no-edge'));
  const uplinkReady = () => !!(cloudDocReady() || (webhookUplink && hooksKnown));
  const safePayload = () => {
    try { const p = typeof buildPayload === 'function' ? buildPayload() : null; return p && typeof p === 'object' ? p : null; } catch { return null; }
  };
  const localPendingMe = p => {
    if (!p || typeof p.nick !== 'string' || !p.nick.trim()) return null;
    const lv = Math.max(1, Math.floor(Number(p.lv) || 1));
    return { nick: p.nick.trim(), pet: typeof p.pet === 'string' ? p.pet : '', lv };
  };
  const hasRankFor = (board, p) => !!(p && typeof p.iid === 'string' && lookupRanksFromBoard(board, p.iid, { now }));
  const readOnlyNote = (board = null, p = null) => ((uplinked() || uplinkReady() || hasRankFor(board, p)) ? STATE_TEXT.boardUplink : STATE_TEXT.boardReadOnly);

  function loadDisk() {
    if (diskLoaded || !cacheFile) return;
    diskLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (!cached && raw && raw.board && raw.board.boards && Number(raw.at) > 0) {
        cached = { at: Number(raw.at), board: raw.board, readOnly: raw.readOnly === true };
      }
    } catch { /* 还没有缓存 */ }
  }
  function saveDisk() {
    if (!cacheFile || !cached) return;
    const text = JSON.stringify(cached), tmp = `${cacheFile}.${process.pid}.tmp`;
    fs.promises.mkdir(path.dirname(cacheFile), { recursive: true })
      .then(() => fs.promises.writeFile(tmp, text, 'utf8')).then(() => fs.promises.rename(tmp, cacheFile))
      .catch(() => { /* 存不下就下次再存 */ });
  }

  const summary = state => {
    loadDisk();
    try { onSummary({ state, online: state === 'ok' && cached ? Number(cached.board.online) || 0 : 0, at: cached ? cached.at : 0 }); } catch { /* 界面没开 */ }
  };
  function setLast(state, note = '') { last = { state, note, at: now() }; summary(state); }

  async function addressInfo() {
    try {
      const a = receiverAddress ? await receiverAddress.resolve() : null;
      const pulseWebhooks = a && Array.isArray(a.pulseWebhooks) ? a.pulseWebhooks : [];
      const pulseCloudDoc = a && a.pulseCloudDoc && typeof a.pulseCloudDoc === 'object' ? a.pulseCloudDoc : null;
      hooksKnown = pulseWebhooks.length > 0;
      cloudDocKnown = !!pulseCloudDoc;
      return {
        urls: a && Array.isArray(a.urls) ? a.urls : [],
        boardReleaseId: Number(a && a.boardReleaseId) || 0,
        openxReachable: !!(a && a.openxReachable),
        pulseWebhooks,
        pulseCloudDoc,
      };
    } catch { return { urls: [], boardReleaseId: 0, openxReachable: false, pulseWebhooks: [], pulseCloudDoc: null }; }
  }

  async function request(url, init) {
    const ctl = new AbortController();
    controllers.add(ctl);
    const t = timers.setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: ctl.signal, redirect: 'error', cache: 'no-store' });
      const text = String(await res.text());
      if (text.length > MAX_REPLY_BYTES) return { ok: false, error: '回复过大' };
      let json = null; try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
      if (res.status === 404) return { ok: false, error: '收件机版本还不支持社区统计' };
      if (!res.ok || !json || typeof json !== 'object') return { ok: false, error: `收件机返回 ${res.status}` };
      return { ok: true, json };
    } catch (e) {
      // 对方回了拒绝/重置（ECONNREFUSED/ECONNRESET）＝网络是通的、只是收件机没开，不算隔离（审查 P3）。
      const code = (e && e.cause && e.cause.code) || '';
      return { ok: false, net: !ctl.signal.aborted && /^(ECONNREFUSED|ECONNRESET)$/.test(code) ? false : true, error: ctl.signal.aborted ? `${Math.round(timeoutMs / 1000)} 秒内没有回复` : `连不上（${(e.cause && e.cause.code) || e.message}）` };
    } finally { timers.clearTimeout(t); controllers.delete(ctl); }
  }
  // 收件地址按顺序试（IP 在前、计算机名全称在后）：前一个连不上或报错就试下一个，免得收件机换了 IP 就整体失联。
  // 全部都是网络层不通（超时、拒绝、解析不了）→ isolated：多半是所在网络与收件机隔离（绿区），界面如实说，不说「暂时」。
  async function requestAny(urls, suffix, init, my) {
    let r = { ok: false, error: '没有收件地址' }, allNet = true;
    for (const base of urls) {
      if (!stillWanted(my)) break;
      r = await request(base + suffix, init);
      if (r.ok) return r;
      if (!r.net) allNet = false;
    }
    return allNet && urls.length > 0 ? { ...r, isolated: true } : r;
  }

  function remember(board, { at = now(), readOnly = false } = {}) {
    if (board && typeof board === 'object' && board.boards) {
      cached = { at: Number(at) > 0 ? Number(at) : now(), board, ...(readOnly ? { readOnly: true } : {}) };
      diskLoaded = true; saveDisk();
    }
  }
  async function tryBlackboard(my, boardReleaseId, opts = {}, myDirect = directSeq) {
    if (typeof readBlackboard !== 'function' || !stillWanted(my) || myDirect !== directSeq) return null;
    const ctl = new AbortController();
    controllers.add(ctl);
    bbControllers.add(ctl);
    try {
      const r = await readBlackboard({ boardReleaseId, signal: ctl.signal, ...opts });
      if (!r || !r.ok || !r.board || ctl.signal.aborted || !stillWanted(my) || myDirect !== directSeq) return null;
      // 收件机「暂停收集」时黑板带 pause:true（2026-11-29）：与心跳回复里的 pause 一样当远程刹车——本次运行内停发、中止在途上行。
      if (r.board.pause === true) { brake(); return null; }
      remember(r.board, { at: Number(r.board.at) > 0 ? Number(r.board.at) : now(), readOnly: true });
      return r.board;
    } catch { return null; }
    finally { controllers.delete(ctl); bbControllers.delete(ctl); }
  }
  // 远程刹车：心跳回复和榜单回复里的 pause:true 一样处理——本次运行内停发、清掉定时器并中止在途请求（审查 P1/P2）。
  // 绿区心跳上行：只在判定隔离、内源通畅时尝试；优先走云文档表格上行，
  // 若云文档从未成功且连续失败 >=3 次或本机无 Edge，自动回退兼容群机器人；节流与退避在上行器内。不抛错。
  async function uplink(my, payload, { pulseCloudDoc = null, pulseWebhooks = [] } = {}, myDirect = directSeq) {
    if (!stillWanted(my) || myDirect !== directSeq) return null;
    if (cloudDocUplink && pulseCloudDoc) {
      let res = null;
      try { res = await cloudDocUplink.maybeSend(payload, pulseCloudDoc); } catch (e) { res = { sent: false, reason: (e && e.message) || 'error' }; }
      const st = typeof cloudDocUplink.status === 'function' ? cloudDocUplink.status() : null;
      const cdSent = typeof cloudDocUplink.hasSent === 'function' && cloudDocUplink.hasSent();
      const canFallback = !cdSent && webhookUplink && pulseWebhooks.length > 0 && stillWanted(my) && myDirect === directSeq
        && st && (st.fails >= 3 || st.reason === 'no-edge');
      if (canFallback) {
        try { return await webhookUplink.maybeSend(payload, pulseWebhooks); } catch (e) { return { sent: false, reason: (e && e.message) || 'error' }; }
      }
      return res;
    }
    if (webhookUplink && pulseWebhooks.length) {
      try { return await webhookUplink.maybeSend(payload, pulseWebhooks); } catch (e) { return { sent: false, reason: (e && e.message) || 'error' }; }
    }
    return null;
  }
  function brake() {
    paused = true; epoch++;
    try { cloudDocUplink?.abort(); } catch { /* 上行器没准备好 */ }
    try { webhookUplink?.abort(); } catch { /* 上行器没准备好 */ }
    if (timer) { timers.clearTimeout(timer); timer = null; }
    for (const ctl of controllers) ctl.abort();
    setLast('paused');
  }
  const stillWanted = my => my === epoch && isEnabled() && !paused;

  // 发一次心跳。返回 { sent, state }，不抛错。
  async function pulse() {
    const my = epoch;
    const myDirect = directSeq;
    if (!isEnabled()) { setLast('disabled'); return { sent: false, state: 'disabled' }; }
    if (paused) return { sent: false, state: 'paused' };
    let payload;
    try { payload = buildPayload(); } catch (e) { logger.warn?.('[community] 心跳内容构建失败：', e.message); return { sent: false, state: 'error' }; }
    if (!payload) return { sent: false, state: 'error' };
    if (host && host.isHost()) {
      host.ingest(payload);
      const b = host.board();
      cached = { at: now(), board: b }; diskLoaded = true;
      setLast('ok');
      return { sent: true, state: 'ok', local: true };
    }
    const { urls, boardReleaseId, openxReachable, pulseWebhooks, pulseCloudDoc } = await addressInfo();
    // 等地址期间用户关了开关或收到了刹车：不发。
    if (!stillWanted(my)) return { sent: false, state: isEnabled() ? 'paused' : 'disabled' };
    if (myDirect !== directSeq) return { sent: false, state: 'ok', superseded: true };
    if (!urls.length) {
      if (openxReachable) {
        const bb = await tryBlackboard(my, boardReleaseId, {}, myDirect);
        const up = await uplink(my, payload, { pulseCloudDoc, pulseWebhooks }, myDirect);
        if (!stillWanted(my)) return { sent: false, state: isEnabled() ? 'paused' : 'disabled' };
        if (myDirect !== directSeq) return { sent: false, state: 'ok', superseded: true };
        const upInfo = up ? { uplink: up } : {};
        if (bb) {
          isolatedAt = now();
          setLast('ok', readOnlyNote(bb, payload));
          return { sent: false, state: 'ok', isolated: true, boardReadOnly: true, ...upInfo };
        }
        // 内源连得上就不是「公司外」：有旧榜单说隔离、没有就给登录引导（审查 P2-4）。
        setLast('offline', cached ? STATE_TEXT.isolated : STATE_TEXT.openxNoBoard);
        return { sent: false, state: 'offline', isolated: true, ...(cached ? {} : { openxNoBoard: true }), ...upInfo };
      }
      setLast('outside');
      return { sent: false, state: 'outside' };
    }
    const r = await requestAny(urls, PULSE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, my);
    if (!stillWanted(my)) return { sent: false, state: isEnabled() ? 'paused' : 'disabled' };
    if (!r.ok) {
      if (myDirect !== directSeq) return { sent: false, state: 'ok', superseded: true };
      const bb = r.isolated ? await tryBlackboard(my, boardReleaseId, {}, myDirect) : null;
      // 连不到收件机（隔离）且内源通畅：经云文档或群机器人上报匿名心跳（不到节流窗口直接跳过）。
      const up = r.isolated && openxReachable ? await uplink(my, payload, { pulseCloudDoc, pulseWebhooks }, myDirect) : null;
      if (!stillWanted(my)) return { sent: false, state: isEnabled() ? 'paused' : 'disabled' };
      if (myDirect !== directSeq) return { sent: false, state: 'ok', superseded: true };
      const upInfo = up ? { uplink: up } : {};
      if (bb) {
        isolatedAt = now();
        setLast('ok', readOnlyNote(bb, payload));
        return { sent: false, state: 'ok', isolated: true, boardReadOnly: true, ...upInfo };
      }
      setLast('offline', r.isolated ? STATE_TEXT.isolated : r.error);
      return { sent: false, state: 'offline', ...(r.isolated ? { isolated: true } : {}), ...upInfo };
    }
    markDirectOk();
    if (r.json.pause === true) { brake(); return { sent: true, state: 'paused' }; }
    remember(r.json.board, { readOnly: false });
    setLast('ok');
    return { sent: true, state: 'ok' };
  }

  function schedule(delay) {
    if (!running) return;
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(async () => {
      timer = null;
      try { inFlight = pulse(); await inFlight; } catch (e) { logger.warn?.('[community] 心跳出错：', e.message); } finally { inFlight = null; }
      // 远程刹车：收件机说暂停，本次运行内不再发（下次启动再看）。
      if (!paused) schedule(periodMs > 0 ? periodMs : PERIOD_MS + (random() * 2 - 1) * JITTER_MS);
    }, delay);
    timer?.unref?.();
  }

  function start() {
    if (running || paused) return;
    running = true;
    schedule(firstDelayMs > 0 ? firstDelayMs : FIRST_MIN_MS + random() * FIRST_SPAN_MS);
  }
  function stop() {
    running = false; epoch++;
    if (timer) { timers.clearTimeout(timer); timer = null; }
    for (const ctl of controllers) ctl.abort();
    try { cloudDocUplink?.abort(); } catch { /* 上行器没准备好 */ }
    try { webhookUplink?.abort(); } catch { /* 上行器没准备好 */ }
  }
  // 用户关开关：立即停发并中止在途请求；重新打开后首次心跳仍随机等 2–6 分钟。
  function setEnabled(on) { if (on) { start(); summary(paused ? 'paused' : cached ? 'ok' : (last.state || 'offline')); } else { stop(); setLast('disabled'); } }

  const empty = state => ({ ok: true, state, note: STATE_TEXT[state] || '', at: 0, isHost: false, online: 0, activeNow: 0, today: 0, week: 0, total: 0,
    todayDelta: 0, weekDelta: 0, versions: [], boards: { level: [], wxp: [], wtok: [], streak: [], ach: [] }, me: null, minK: 5 });
  const fromCache = extra => {
    const stale = now() - cached.at > STALE_MS;
    if (cached.readOnly) {
      const p = safePayload();
      const hydrated = hydrateBoardMe(cached.board, p, { now });
      const hasUplink = uplinked() || !!hydrated.me;
      const canUplink = hasUplink || uplinkReady();
      const mePending = !hydrated.me && canUplink ? localPendingMe(p) : null;
      return {
        ...hydrated, state: 'ok', isHost: false, at: cached.at,
        ...(stale ? { stale: true } : {}),
        isolated: true, boardReadOnly: true,
        note: canUplink ? STATE_TEXT.boardUplink : STATE_TEXT.boardReadOnly,
        ...(hasUplink ? { uplinked: true } : {}),
        ...(canUplink ? { uplinkReady: true } : {}),
        ...(mePending ? { mePending } : {}),
        ...extra,
      };
    }
    const { rankTokens: _rt, rankIndex: _ri, ...plain } = cached.board || {};
    return {
      ...plain, state: 'ok', isHost: false, at: cached.at,
      ...(stale ? { stale: true } : {}),
      ...extra,
    };
  };

  // 社区页要数据。force=true 时忽略 10 分钟缓存（页面上的「刷新」）；cachedOnly=true 时只读内存或磁盘里的快照，绝不触网。
  async function getBoard({ force = false, cachedOnly = false, iid = '' } = {}) {
    if (!isEnabled()) return empty('disabled');
    if (paused) return empty('paused');
    if (host && host.isHost()) return { ...host.board(), isHost: true };
    loadDisk();
    if (cachedOnly) return cached ? fromCache() : empty('offline');
    if (!force && cached && now() - cached.at < BOARD_TTL_MS) return fromCache();
    const my = epoch;
    const myDirect = directSeq;
    const boardOpts = { acquire: force || !cached, interactive: force };
    const { urls, boardReleaseId, openxReachable } = await addressInfo();
    // 等地址期间关了开关或收到刹车：不发榜单请求（复审 P2）。
    if (!stillWanted(my)) return isEnabled() ? empty('paused') : empty('disabled');
    if (myDirect !== directSeq) return cached ? fromCache() : empty('offline');
    const readOnlyView = () => fromCache();
    if (!urls.length) {
      if (openxReachable) {
        const bb = await tryBlackboard(my, boardReleaseId, boardOpts, myDirect);
        if (!stillWanted(my)) return isEnabled() ? empty(paused ? 'paused' : 'offline') : empty('disabled');
        if (myDirect !== directSeq) return cached ? fromCache() : empty('offline');
        if (bb) {
          isolatedAt = now();
          summary('ok');
          return readOnlyView();
        }
        if (cached) return fromCache({ stale: true, isolated: true, note: STATE_TEXT.isolated });
        return { ...empty('offline'), openxNoBoard: true, note: STATE_TEXT.openxNoBoard };
      }
      return empty('outside');
    }
    // 10 分钟内刚判定过隔离且黑板读得到：先直接读黑板，读到就不再试收件机；读不到再照常试（网络可能变了）。
    // 只对自动刷新生效：用户手动点「刷新」（force）照样先试一次收件机，切回办公网能立刻恢复直连（审查 P2-5）。
    let triedBoard = false;
    if (!force && isolatedAt && now() - isolatedAt < isolatedSkipMs && typeof readBlackboard === 'function') {
      triedBoard = true;
      const bb = await tryBlackboard(my, boardReleaseId, boardOpts, myDirect);
      if (!stillWanted(my)) return isEnabled() ? empty(paused ? 'paused' : 'offline') : empty('disabled');
      if (myDirect !== directSeq) return cached ? fromCache() : empty('offline');
      if (bb) { summary('ok'); return readOnlyView(); }
    }
    const r = await requestAny(urls, BOARD_PATH + (iid ? `?iid=${encodeURIComponent(iid)}` : ''), { method: 'GET' }, my);
    if (r.ok && r.json.pause === true) { brake(); return empty('paused'); }
    if (my !== epoch) return isEnabled() ? empty(paused ? 'paused' : 'offline') : empty('disabled');
    if (r.ok && r.json.boards) { markDirectOk(); remember(r.json, { readOnly: false }); summary('ok'); return fromCache(); }
    if (myDirect !== directSeq) return cached ? fromCache() : empty('offline');
    const bb = r.isolated && !triedBoard ? await tryBlackboard(my, boardReleaseId, boardOpts, myDirect) : null;
    if (!stillWanted(my)) return isEnabled() ? empty(paused ? 'paused' : 'offline') : empty('disabled');
    if (myDirect !== directSeq) return cached ? fromCache() : empty('offline');
    if (bb) {
      isolatedAt = now();
      summary('ok');
      return readOnlyView();
    }
    // 取不到：有旧榜单就给旧的并在灰字里说明，没有就给 offline。
    if (r.isolated) return cached ? fromCache({ stale: true, isolated: true, note: STATE_TEXT.isolated }) : { ...empty('offline'), isolated: true, note: STATE_TEXT.isolated };
    if (cached) return fromCache({ stale: true, note: STATE_TEXT.offline });
    return { ...empty('offline'), note: r.error ? `${STATE_TEXT.offline}（${r.error}）` : STATE_TEXT.offline };
  }

  // 底栏在线数：只读已有的缓存（最近一次心跳回复或榜单），不发网络请求；收件机本机读本地统计（60 秒内复用）。
  function getOnline() {
    if (!isEnabled()) return { ok: true, state: 'disabled', online: null, at: 0 };
    if (paused) return { ok: true, state: 'paused', online: null, at: 0 };
    if (host && host.isHost()) { const b = host.board(); return { ok: true, state: 'ok', online: b.online, activeNow: b.activeNow, at: b.at, isHost: true }; }
    loadDisk();
    if (cached) return { ok: true, state: 'ok', online: Number(cached.board.online) || 0, activeNow: Number(cached.board.activeNow) || 0, at: cached.at, isHost: false, ...(now() - cached.at > STALE_MS ? { stale: true } : {}) };
    return { ok: true, state: last.state || 'pending', online: null, at: 0, isHost: false };
  }

  // 2026-12-02（复审 Codex P1-3）：仅在本次运行已实证网络隔离（isolatedAt > 0）时允许改名加急同步云文档；
  // 发送前再次复核请求代次、隔离态、开关与刹车，避免等待期间切回直连或收到刹车后仍误写云文档。
  async function nudgeUplink() {
    const my = epoch;
    const myDirect = directSeq;
    if (!stillWanted(my) || (host && host.isHost()) || !cloudDocUplink) return { sent: false, reason: 'skipped' };
    if (!isolatedAt) return { sent: false, reason: 'not-isolated' };
    const { openxReachable, pulseCloudDoc } = await addressInfo();
    if (!stillWanted(my) || myDirect !== directSeq || (host && host.isHost()) || !isolatedAt) return { sent: false, reason: 'aborted' };
    if (!openxReachable || !pulseCloudDoc) return { sent: false, reason: 'no-clouddoc' };
    const payload = safePayload();
    if (!payload) return { sent: false, reason: 'bad-payload' };
    try {
      return await cloudDocUplink.maybeSend(payload, pulseCloudDoc, { urgent: true });
    } catch (e) {
      return { sent: false, reason: (e && e.message) || 'error' };
    }
  }

  return { start, stop, pulse, getBoard, getOnline, setEnabled, nudgeUplink, status: () => ({ ...last, paused, running }), _inFlight: () => inFlight };
}

module.exports = { createCommunityClient, PULSE_PATH, BOARD_PATH, REQUEST_TIMEOUT_MS, PERIOD_MS, JITTER_MS, FIRST_MIN_MS, FIRST_SPAN_MS, BOARD_TTL_MS, STALE_MS, ISOLATED_SKIP_MS, STATE_TEXT };
