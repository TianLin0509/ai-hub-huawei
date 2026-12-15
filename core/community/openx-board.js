'use strict';
// 社区榜单·内源只读黑板（2026-11-28）：黄区收件机每小时把全员公开榜单原地写入 OpenX 固定版本 community-board 的描述，
// 绿区等与收件机隔离的客户端连不上收件机时，按 by_id 匿名读取这份描述看榜（与版本索引 hub-index 同机制）。
const crypto = require('node:crypto');
const openxConfig = require('../app-update/openx-config');
const { beijingParts, beijingEpoch, beijingDateKey } = require('../beijing-time');
const { sanitizeSite, trimSite } = require('./site-stats');

const BOARD_RELEASE_NAME = 'community-board';
const BOARD_MARK = '#community-board v1';
const BOARD_HEAD = 'AI HUB 社区榜单（Hub 自动读取，请勿手改）';
const BOARD_KEYS = ['level', 'wxp', 'wtok', 'streak', 'ach'];
const MAX_BOARD_DESC_BYTES = 48 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
// 分区人数的四档（与 core/community/hub-store.js ZONE_KEYS 一致）。
const ZONE_KEYS = ['yellow', 'green', 'blue', 'other'];
// Pages 上的黑板超过这个时间没更新就当太旧，改走内源发布（收件机每小时发一次，无变化时最长 2 小时补发一次，再留 1 小时重建裕量）。
const PAGES_MAX_AGE_MS = 3 * 60 * 60 * 1000;
// 2026-12-02：Pages 静态黑板可携带全员分榜轮换匿名名次令牌，上限放宽到 512 KB（可容上万人）。
const PAGES_MAX_BYTES = 512 * 1024;
// 2026-12-02（复审 Codex P1-4）：每榜独立域盐 + 随快照/日期轮换的 6 字节匿名名次令牌数组（base64url）。
// 公开 Top-20 对应的令牌无法跨榜关联其余 4 榜名次，且随变动/跨天轮换，无法长期追踪或关联改名。
const RANK_TOKEN_PREFIX = 'hub-board-rank-v2:';
const RANK_TOKEN_BYTES = 6;
const RANK_SALT_RE = /^[0-9a-f]{16}$/;
const PEER_TOKEN_PREFIX = 'hub-peer-token-v1:';
const PEER_TOKEN_RE = /^[0-9a-f]{16}$/;
const LIVE_STATUS_SET = new Set([
  'working', 'coding', 'meeting', 'ppt', 'writing', 'research', 'discuss', 'focus',
  'coffee', 'lunch', 'stretch', 'recharge', 'offwork', 'idle', 'sleep',
]);
const GREET_KIND_SET = new Set(['wave', 'coffee', 'night']);
const MAX_ACTIVE_PEERS = 64;
const MAX_BOARD_GREETS = 120;
const HASH_IID_RE = /^[0-9a-f]{16}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const MAX_RANK_TOKENS_PER_BOARD = 10000;
const DAY_MS = 24 * 60 * 60 * 1000;

function beijingWeekKey(ms) {
  const p = beijingParts(ms);
  if (!p) return '';
  const wd = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return beijingDateKey(beijingEpoch({ year: p.year, month: p.month, day: p.day, hour: 12 }) - ((wd + 6) % 7) * DAY_MS);
}
function hashIid(iid) {
  return crypto.createHash('sha256').update(String(iid)).digest('hex').slice(0, 16);
}
function rankTokenFromHash(h, boardKey, salt) {
  if (typeof h !== 'string' || !HASH_IID_RE.test(h)) return null;
  if (!BOARD_KEYS.includes(boardKey) || typeof salt !== 'string' || !RANK_SALT_RE.test(salt)) return null;
  return crypto.createHash('sha256').update(`${RANK_TOKEN_PREFIX}${salt}:${boardKey}:${h.toLowerCase()}`).digest().subarray(0, RANK_TOKEN_BYTES);
}
function rankTokenOf(iid, boardKey, salt) {
  if (typeof iid !== 'string' || !iid) return null;
  return rankTokenFromHash(hashIid(iid), boardKey, salt);
}
function peerTokenFromHash(h, salt) {
  if (typeof h !== 'string' || !HASH_IID_RE.test(h) || typeof salt !== 'string' || !RANK_SALT_RE.test(salt)) return '';
  return crypto.createHash('sha256').update(`${PEER_TOKEN_PREFIX}${salt}:${h.toLowerCase()}`).digest('hex').slice(0, 16);
}
function peerTokenOf(iid, salt) {
  if (typeof iid !== 'string' || !iid) return '';
  return peerTokenFromHash(hashIid(iid), salt);
}
function cleanActivePeers(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ACTIVE_PEERS).map(p => {
    if (!p || typeof p !== 'object') return null;
    const nick = typeof p.nick === 'string' ? p.nick : '';
    if (!nick) return null;
    const st = typeof p.st === 'string' && LIVE_STATUS_SET.has(p.st) ? p.st : '';
    const toToken = typeof p.toToken === 'string' && PEER_TOKEN_RE.test(p.toToken.toLowerCase()) ? p.toToken.toLowerCase() : '';
    return {
      nick,
      pet: typeof p.pet === 'string' ? p.pet : '',
      lv: Number.isFinite(Number(p.lv)) ? Math.max(1, Math.floor(Number(p.lv))) : 1,
      on: p.on === true,
      ...(st ? { st } : {}),
      wxp: Number.isFinite(Number(p.wxp)) ? Math.max(0, Math.floor(Number(p.wxp))) : 0,
      streak: Number.isFinite(Number(p.streak)) ? Math.max(0, Math.floor(Number(p.streak))) : 0,
      ach: Number.isFinite(Number(p.ach)) ? Math.max(0, Math.floor(Number(p.ach))) : 0,
      ...(toToken ? { toToken } : {}),
      me: false,
    };
  }).filter(Boolean);
}
function cleanBoardGreets(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_BOARD_GREETS).map(g => {
    if (!g || typeof g !== 'object') return null;
    const id = typeof g.id === 'string' && /^[0-9a-f]{6,16}$/i.test(g.id) ? g.id.toLowerCase() : '';
    const to = typeof g.to === 'string' && PEER_TOKEN_RE.test(g.to.toLowerCase()) ? g.to.toLowerCase() : '';
    const k = typeof g.k === 'string' && GREET_KIND_SET.has(g.k) ? g.k : '';
    if (!id || !to || !k) return null;
    const ft = typeof g.ft === 'string' && PEER_TOKEN_RE.test(g.ft.toLowerCase()) ? g.ft.toLowerCase() : '';
    return {
      id,
      to,
      k,
      fn: typeof g.fn === 'string' ? g.fn.slice(0, 12) : '',
      fp: typeof g.fp === 'string' ? g.fp.slice(0, 24) : 'cat',
      flv: Number.isFinite(Number(g.flv)) ? Math.max(1, Math.floor(Number(g.flv))) : 1,
      ...(ft ? { ft } : {}),
      at: Number.isFinite(Number(g.at)) ? Math.floor(Number(g.at)) : 0,
    };
  }).filter(Boolean);
}
function lookupGreetsFromBoard(board, iid) {
  if (!board || typeof board !== 'object' || !iid) return [];
  const salt = typeof board.peerSalt === 'string' ? board.peerSalt.toLowerCase() : '';
  if (!RANK_SALT_RE.test(salt) || !Array.isArray(board.greets) || !board.greets.length) return [];
  const myTok = peerTokenOf(iid, salt);
  if (!myTok) return [];
  const out = [];
  for (const g of board.greets) {
    if (!g || g.to !== myTok) continue;
    out.push({
      id: g.id,
      kind: g.k,
      fromNick: g.fn || '',
      fromPet: g.fp || 'cat',
      fromLv: Number(g.flv) || 1,
      fromToken: g.ft || '',
      at: Number(g.at) || 0,
    });
    if (out.length >= 20) break;
  }
  return out;
}
function cleanRankTokens(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = typeof raw.s === 'string' ? raw.s.trim().toLowerCase() : '';
  if (!RANK_SALT_RE.test(s) || !raw.b || typeof raw.b !== 'object' || Array.isArray(raw.b)) return null;
  const b = {};
  let any = false;
  for (const k of BOARD_KEYS) {
    const val = raw.b[k];
    if (typeof val !== 'string' || !val || !BASE64URL_RE.test(val)) { b[k] = ''; continue; }
    const buf = Buffer.from(val, 'base64url');
    if (!buf.length || buf.length % RANK_TOKEN_BYTES !== 0 || (buf.length / RANK_TOKEN_BYTES) > MAX_RANK_TOKENS_PER_BOARD) {
      b[k] = '';
      continue;
    }
    b[k] = buf.toString('base64url');
    any = true;
  }
  return any ? { s, b } : null;
}
function findRankInBoardTokens(b64u, tokenBuf) {
  if (typeof b64u !== 'string' || !b64u || !Buffer.isBuffer(tokenBuf) || tokenBuf.length !== RANK_TOKEN_BYTES) return null;
  if (tokenBuf.every(byte => byte === 0)) return null;
  const buf = Buffer.from(b64u, 'base64url');
  if (!buf.length || buf.length % RANK_TOKEN_BYTES !== 0) return null;
  let hit = null;
  for (let off = 0, idx = 0; off + RANK_TOKEN_BYTES <= buf.length; off += RANK_TOKEN_BYTES, idx += 1) {
    let eq = true;
    for (let j = 0; j < RANK_TOKEN_BYTES; j += 1) {
      if (buf[off + j] !== tokenBuf[j]) { eq = false; break; }
    }
    if (eq) {
      if (hit !== null) return null; // 防极罕见重复冲突错配
      hit = idx + 1;
    }
  }
  return hit;
}
function isSameBoardWeek(boardAt, nowMs) {
  const at = Number(boardAt);
  if (!Number.isFinite(at) || at <= 0) return true;
  const bw = beijingWeekKey(at);
  const nw = beijingWeekKey(nowMs);
  return !bw || !nw || bw === nw;
}
function lookupRanksFromBoard(board, iid, { now = Date.now } = {}) {
  const rt = board && board.rankTokens;
  if (!rt || typeof rt !== 'object' || !RANK_SALT_RE.test(String(rt.s || '')) || !rt.b || typeof rt.b !== 'object') return null;
  if (typeof iid !== 'string' || !iid) return null;
  const sameWeek = isSameBoardWeek(board.at, now());
  const ranks = {};
  let any = false;
  for (const k of BOARD_KEYS) {
    if (!sameWeek && (k === 'wxp' || k === 'wtok')) { ranks[k] = null; continue; }
    const tok = rankTokenOf(iid, k, rt.s);
    const r = findRankInBoardTokens(rt.b[k], tok);
    ranks[k] = r;
    if (r) any = true;
  }
  return any ? ranks : null;
}

function cleanBoardReleaseId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 1e9 ? n : 0;
}

function cleanEntries(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 20).map((e, idx) => {
    if (!e || typeof e !== 'object') return null;
    return {
      rank: Number(e.rank) > 0 ? Math.floor(Number(e.rank)) : idx + 1,
      nick: typeof e.nick === 'string' ? e.nick : '',
      pet: typeof e.pet === 'string' ? e.pet : '',
      lv: Number.isFinite(Number(e.lv)) ? Math.floor(Number(e.lv)) : 1,
      value: Number.isFinite(Number(e.value)) ? Number(e.value) : 0,
      wxp: Number.isFinite(Number(e.wxp)) ? Number(e.wxp) : 0,
      ...(typeof e.on === 'boolean' ? { on: e.on } : {}),
      me: false,
    };
  }).filter(Boolean);
}

// 抽出公开可展示的榜单字段（去掉 me、30 天趋势 daily、收件机状态 host、diag）。
function sanitizeBoardSnapshot(board) {
  if (!board || typeof board !== 'object' || !board.boards || typeof board.boards !== 'object') return null;
  const boards = {};
  for (const k of BOARD_KEYS) boards[k] = cleanEntries(board.boards[k]);
  const versions = Array.isArray(board.versions)
    ? board.versions.slice(0, 8).map(x => ({ v: String(x && x.v || ''), n: Number(x && x.n) || 0 })).filter(x => x.v)
    : [];
  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const rankTokens = cleanRankTokens(board.rankTokens);
  const peerSalt = typeof board.peerSalt === 'string' && RANK_SALT_RE.test(board.peerSalt.toLowerCase()) ? board.peerSalt.toLowerCase() : '';
  const activePeers = cleanActivePeers(board.activePeers);
  const greets = cleanBoardGreets(board.greets);
  // 2026-12-10：全站动态（作息热力图 + 部门分布），与心跳回复同一份汇总；旧收件机没有就不写。
  const site = sanitizeSite(board.site);
  const statusCounts = board.statusCounts && typeof board.statusCounts === 'object'
    ? Object.fromEntries([...LIVE_STATUS_SET].map(k => [k, Math.max(0, Math.floor(num(board.statusCounts[k])))]))
    : null;
  return {
    v: 1,
    at: num(board.at),
    online: num(board.online),
    activeNow: num(board.activeNow),
    today: num(board.today),
    week: num(board.week),
    total: num(board.total || board.participants),
    todayDelta: num(board.todayDelta),
    weekDelta: num(board.weekDelta),
    versions,
    // 2026-11-29：分区在线 / 今日人数（旧收件机没有这项时不写，界面照旧只显示总数）。
    ...(board.zones && typeof board.zones === 'object' ? { zones: Object.fromEntries(ZONE_KEYS.map(z => [z, {
      online: Math.max(0, Math.floor(num(board.zones[z] && board.zones[z].online))),
      today: Math.max(0, Math.floor(num(board.zones[z] && board.zones[z].today))),
    }])) } : {}),
    boards,
    ...(site ? { site } : {}),
    ...(peerSalt ? { peerSalt } : {}),
    ...(activePeers.length ? { activePeers } : {}),
    ...(statusCounts ? { statusCounts } : {}),
    ...(greets.length ? { greets } : {}),
    ...(rankTokens ? { rankTokens } : {}),
    minK: num(board.minK, 5) || 5,
    // 2026-11-29：收件机「暂停收集」时经黑板下发远程刹车（只在为 true 时写入，旧客户端忽略）。
    ...(board.pause === true ? { pause: true } : {}),
  };
}

// 不含时间戳 at 的摘要，用来判断榜单有没有实质变化（没变化就不起无头浏览器）。
function boardSignature(board) {
  const snap = sanitizeBoardSnapshot(board);
  if (!snap) return '';
  const { at: _at, ...rest } = snap;
  return JSON.stringify(rest);
}

function serializeBoard(board, maxBytes = MAX_BOARD_DESC_BYTES) {
  const base = sanitizeBoardSnapshot(board);
  if (!base) return '';
  const fit = obj => {
    const text = `${BOARD_HEAD}\n${BOARD_MARK}\n${JSON.stringify(obj)}`;
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : '';
  };
  // 先尝试携带完整前 20 榜、活人列表、问候和全员匿名名次令牌；超限时按优先级依次剥离，绝不为可选字段裁剪前 20 榜单。
  const fullText = fit(base);
  if (fullText) return fullText;
  // 2026-12-10（复审 P3-3）：全站动态的优先级低于名次令牌与榜单：先砍部门行数，再整块去掉，之后才按原顺序剥离。
  if (base.site) {
    const trimmed = fit({ ...base, site: trimSite(base.site, 8) });
    if (trimmed) return trimmed;
    const { site: _site, ...noSite } = base;
    const noSiteText = fit(noSite);
    if (noSiteText) return noSiteText;
  }
  const { rankTokens: _rt, site: _s2, ...withoutRanks } = base;
  const noRanksText = fit(withoutRanks);
  if (noRanksText) return noRanksText;
  const { greets: _gr, ...withoutGreets } = withoutRanks;
  const noGreetsText = fit(withoutGreets);
  if (noGreetsText) return noGreetsText;
  const { activePeers: _ap, peerSalt: _ps, statusCounts: _sc, ...coreOnly } = withoutGreets;
  for (const limit of [20, 15, 10, 5, 0]) {
    const trimmed = {
      ...coreOnly,
      boards: Object.fromEntries(BOARD_KEYS.map(k => [k, coreOnly.boards[k].slice(0, limit)])),
    };
    const text = fit(trimmed);
    if (text) return text;
  }
  return '';
}

// Pages 上 community-board.json 的内容：与内源发布同结构，默认沿用 Pages 512 KB 空间以容纳全员匿名名次令牌。
function serializeBoardJson(board, maxBytes = PAGES_MAX_BYTES) {
  const text = serializeBoard(board, maxBytes);
  if (!text) return '';
  const lines = text.split('\n');
  return lines.slice(lines.indexOf(BOARD_MARK) + 1).join('\n') + '\n';
}

// 2026-12-02：绿区客户端拿黑板快照与本机心跳数据拼出与黄区一致的 me 和 Top-20 高亮；始终剥离 rankTokens 再交给界面层。
// 复审 Codex P2-1：若黑板快照与本机已跨自然周，清空本周榜（wxp/wtok）旧名次与本周分值，不拿上周名次配本周新数。
function hydrateBoardMe(board, payload, { now = Date.now } = {}) {
  if (!board || typeof board !== 'object') return board;
  const { rankTokens: _rt, rankIndex: _legacyRi, greets: _rawGreets, ...clean } = board;
  if (!clean.boards || typeof clean.boards !== 'object') return clean;
  const myIid = payload && typeof payload.iid === 'string' ? payload.iid : '';
  const myPeerTok = myIid && typeof board.peerSalt === 'string' ? peerTokenOf(myIid, board.peerSalt) : '';
  const inbox = myIid ? lookupGreetsFromBoard(board, myIid) : [];
  const activePeers = Array.isArray(clean.activePeers)
    ? clean.activePeers.map(p => ({ ...p, me: !!(myPeerTok && p && p.toToken === myPeerTok) }))
    : clean.activePeers;
  const hasAnyBoard = BOARD_KEYS.some(k => Array.isArray(clean.boards[k]) && clean.boards[k].length > 0);
  const ranks = hasAnyBoard && myIid ? lookupRanksFromBoard(board, myIid, { now }) : null;
  if (!ranks) {
    return { ...clean, ...(activePeers ? { activePeers } : {}), ...(inbox.length ? { inbox } : {}), me: clean.me || null };
  }
  const sameWeek = isSameBoardWeek(board.at, now());
  const boards = {};
  let matched = null;
  for (const k of BOARD_KEYS) {
    const list = Array.isArray(clean.boards[k]) ? clean.boards[k] : [];
    boards[k] = list.map(e => {
      const isMe = !!(ranks[k] && e && Number(e.rank) === ranks[k]);
      if (isMe && !matched) matched = e;
      return { ...e, me: isMe };
    });
  }
  const nonNegInt = (v, d = 0) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : d; };
  const lv = Math.max(1, nonNegInt(payload.lv, matched && Number(matched.lv) > 0 ? Math.floor(Number(matched.lv)) : 1));
  const nick = (typeof payload.nick === 'string' && payload.nick.trim()) ? payload.nick.trim() : ((matched && matched.nick) || '');
  const pet = (typeof payload.pet === 'string' && payload.pet.trim()) ? payload.pet.trim() : ((matched && matched.pet) || '');
  const values = {
    lv,
    wxp: sameWeek ? nonNegInt(payload.wxp, 0) : 0,
    wtok: sameWeek ? nonNegInt(payload.wtok, 0) : 0,
    streak: nonNegInt(payload.streak, 0),
    ach: nonNegInt(payload.ach, 0),
  };
  return {
    ...clean,
    ...(activePeers ? { activePeers } : {}),
    ...(inbox.length ? { inbox } : {}),
    boards,
    me: { nick, pet, lv, ...(payload.st ? { st: payload.st } : {}), ranks, values },
  };
}

function okPagesUrl(value, config) {
  try {
    const u = new URL(String(value || '')), site = new URL(String(config && config.fileSite)).hostname;
    return u.protocol === 'https:' && (u.hostname === site || u.hostname.endsWith('.' + site)) ? u.href : '';
  } catch { return ''; }
}

// 2026-11-29：先读 Pages 上的黑板（匿名、黄区绿区都通，不用登录）。读不到、格式不对或太旧都返回 ok:false，由调用方改走内源发布。
async function readPagesBoard({ config = openxConfig, fetchImpl, signal = null, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now } = {}) {
  const url = okPagesUrl(config && config.boardPagesUrl, config);
  if (!url || typeof fetchImpl !== 'function') return { ok: false, error: '未配置 Pages 黑板' };
  if (signal && signal.aborted) return { ok: false, error: '已取消' };
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: ctl.signal, redirect: 'error', cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
    if (!res || !res.ok) return { ok: false, error: `Pages 黑板 HTTP ${res && res.status}` };
    const rawText = String(await res.text());
    if (Buffer.byteLength(rawText, 'utf8') > PAGES_MAX_BYTES) return { ok: false, error: 'Pages 黑板过大' };
    let raw;
    try { raw = JSON.parse(rawText.replace(/^\uFEFF/, '')); } catch { return { ok: false, error: 'Pages 黑板不是 JSON' }; }
    if (!raw || raw.v !== 1) return { ok: false, error: 'Pages 黑板格式版本不支持' };
    const snap = sanitizeBoardSnapshot(raw);
    if (!snap) return { ok: false, error: 'Pages 黑板结构不完整' };
    if (!snap.at || now() - snap.at > PAGES_MAX_AGE_MS) return { ok: false, error: 'Pages 黑板太旧' };
    return { ok: true, via: 'pages', board: { ...snap, ok: true, state: 'ok', isHost: false, me: null } };
  } catch (e) {
    return { ok: false, error: ctl.signal.aborted ? '读取 Pages 黑板超时或已取消' : `读取 Pages 黑板失败：${e && e.message ? e.message : e}` };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function parseBoardDescription(description) {
  const text = String(description || '');
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex(l => l.trim() === BOARD_MARK);
  if (idx < 0) return { ok: false, error: '黑板缺少版本标记' };
  const payload = lines.slice(idx + 1).join('\n').trim();
  if (!payload) return { ok: false, error: '黑板内容为空' };
  let raw;
  try { raw = JSON.parse(payload); } catch { return { ok: false, error: '黑板内容不是有效 JSON' }; }
  if (!raw || raw.v !== 1) return { ok: false, error: '黑板格式版本不支持' };
  const snap = sanitizeBoardSnapshot(raw);
  if (!snap) return { ok: false, error: '黑板榜单结构不完整' };
  return { ok: true, board: { ...snap, ok: true, state: 'ok', isHost: false, me: null } };
}

async function readBlackboard({ releaseId, config = openxConfig, fetchImpl, readViaLogin = null, signal = null, timeoutMs = DEFAULT_TIMEOUT_MS, acquire = false, interactive = false, now = Date.now } = {}) {
  if (config && config.boardPagesUrl && typeof fetchImpl === 'function') {
    const viaPages = await readPagesBoard({ config, fetchImpl, signal, timeoutMs, now });
    if (viaPages.ok) return viaPages;
    if (signal && signal.aborted) return { ok: false, error: '已取消' };
  }
  // 2026-12-15（公司要求）：后台只读 Pages 上的静态黑板；改读内源发布页（可能借登录）只在用户点「刷新」时做。
  if (!interactive) return { ok: false, error: '后台只读 Pages 黑板' };
  const id = cleanBoardReleaseId(releaseId) || cleanBoardReleaseId(config && config.boardReleaseId);
  if (!id) return { ok: false, error: '未配置黑板发布编号' };
  if (!config || !config.api || typeof fetchImpl !== 'function') return { ok: false, error: '缺少内源配置' };
  if (signal && signal.aborted) return { ok: false, error: '已取消' };
  const url = `${config.api}by_id?id=${encodeURIComponent(id)}`;
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let needLogin = false;
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: ctl.signal, redirect: 'error', cache: 'no-store' });
    if (res && (res.status === 401 || res.status === 403)) {
      needLogin = true;
    } else if (!res || !res.ok) {
      return { ok: false, error: `内源返回 HTTP ${res && res.status}` };
    } else {
      const rawText = String(await res.text());
      if (Buffer.byteLength(rawText, 'utf8') > 256 * 1024) return { ok: false, error: '黑板响应过大' };
      let json;
      try { json = JSON.parse(rawText); } catch { return { ok: false, error: '黑板响应不是 JSON' }; }
      const code = json && String(json.code);
      if (code === '401' || code === '403') {
        needLogin = true;
      } else {
        const data = json && json.data;
        if (code !== '0' || !data) return { ok: false, error: '黑板发布不可用' };
        if (String(data.version || '').trim() !== BOARD_RELEASE_NAME) return { ok: false, error: '黑板发布名称不匹配' };
        return parseBoardDescription(data.description);
      }
    }
  } catch (e) {
    return { ok: false, error: ctl.signal.aborted ? '读取内源黑板超时或已取消' : `读取内源黑板失败：${e && e.message ? e.message : e}` };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  if (needLogin && typeof readViaLogin === 'function' && !(signal && signal.aborted)) {
    const loginRes = await readViaLogin({ releaseId: id, signal, acquire, interactive });
    if (!loginRes || !loginRes.ok) return { ok: false, error: (loginRes && loginRes.error) || '内源要求登录' };
    return parseBoardDescription(loginRes.description);
  }
  return { ok: false, error: '内源要求登录' };
}

module.exports = {
  BOARD_RELEASE_NAME,
  BOARD_MARK,
  BOARD_HEAD,
  MAX_BOARD_DESC_BYTES,
  PAGES_MAX_BYTES,
  RANK_TOKEN_PREFIX,
  RANK_TOKEN_BYTES,
  MAX_RANK_TOKENS_PER_BOARD,
  cleanBoardReleaseId,
  rankTokenFromHash,
  rankTokenOf,
  peerTokenFromHash,
  peerTokenOf,
  cleanRankTokens,
  cleanActivePeers,
  cleanBoardGreets,
  findRankInBoardTokens,
  lookupRanksFromBoard,
  lookupGreetsFromBoard,
  hydrateBoardMe,
  sanitizeBoardSnapshot,
  boardSignature,
  serializeBoard,
  serializeBoardJson,
  parseBoardDescription,
  readPagesBoard,
  readBlackboard,
  ZONE_KEYS,
  PAGES_MAX_AGE_MS,
};
