'use strict';
// 新用户三条引导提示（2026-12-05）：只对新用户、只在真实触发时就地出现，每条最多两次，「知道了」永久关闭。
//   ① CodeAgent 鉴权失败或没有权限 → 建议先在命令行里跑通 CodeAgent；
//   ② 第一次提问后卡片视图迟迟没有输出 → 建议打开「后台」先手动完成一次问答；
//   ③ 版本明显落后或缺组件（welink-cli 等）→ 一行状态加一键更新或下载。
// 这里只管「是不是新用户」「这条还能不能显示」，不碰界面；界面见 renderer/newbie-hints.js。
// 判定只用本机已有数据（成功问答轮数、首次准备或首次引导的时间），不新增上报；一旦判为老用户就记下，以后不再重判。
const fs = require('node:fs');
const path = require('node:path');

const STATE_FILE = 'newbie-hints.json';
const NEWBIE_DAYS = 3;
const NEWBIE_ROUNDS = 3;
const MAX_SHOWS = 2;
const HINT_IDS = Object.freeze(['auth', 'stall', 'outdated']);
// 第一次提问多久没有任何输出算「卡住」：首轮要冷启动 CLI、加载技能，正常 10–30 秒内出第一段字；留足余量取 45 秒。
const STALL_MS = 45 * 1000;
// 版本落后多少算「明显」：主、次版本号不同，或同一主次版本下落后 20 个以上小版本（发版约每天 10 个，20 个≈两天）。
// 新用户装的安装包常常是几天前的，落后一两个小版本不提醒，免得打扰。
const PATCH_LAG = 20;

function readState(dataDir) {
  try { const s = JSON.parse(fs.readFileSync(path.join(dataDir, STATE_FILE), 'utf8')); return s && typeof s === 'object' ? s : {}; }
  catch { return {}; }
}
function writeState(dataDir, state) {
  try { require('./atomic-write').writeFileAtomic(fs, path.join(dataDir, STATE_FILE), JSON.stringify(state, null, 2)); return true; }
  catch { return false; }
}

// 是不是新用户：还没成功问答过一轮；或装上不满 3 天且成功问答少于 3 轮。老用户的结论写进 state.veteranAt，永不回退。
// rounds            本功能上线后在本机累计的成功问答轮数（state.rounds）
// firstAt           最早的使用痕迹（首次准备、首次引导开始、数据目录与会话目录的创建时间），没有就当作现在
// historySessions   本机已有的会话数（会话文件、休眠会话）
// 本功能第一次见到这台电脑（state 里还没有 firstAt）时，轮数还没开始计：只要有任何历史会话、或最早痕迹早于 3 天前，
// 就直接判老用户——宁可漏掉一个新用户，也不打扰老用户（升级后首次启动的老用户就走这条）。
function decide({ state = {}, rounds = 0, firstAt = 0, historySessions = 0, now = Date.now() } = {}) {
  if (state.veteranAt) return { newbie: false, reason: 'veteran', write: null };
  const n = Math.max(0, Number(rounds) || 0);
  const since = Number(firstAt) > 0 ? Number(firstAt) : now;
  if (!state.firstAt && ((Number(historySessions) || 0) > 0 || now - since >= NEWBIE_DAYS * 24 * 3600 * 1000)) {
    return { newbie: false, reason: 'history', write: { ...state, veteranAt: now, via: 'history' } };
  }
  const young = now - since < NEWBIE_DAYS * 24 * 3600 * 1000;
  const newbie = n === 0 || (young && n < NEWBIE_ROUNDS);
  if (!newbie) return { newbie: false, reason: 'veteran', write: { ...state, veteranAt: now } };
  return { newbie: true, reason: n === 0 ? 'no-round' : 'young', write: state.firstAt ? null : { ...state, firstAt: now } };
}

// 某条提示现在能不能显示：新用户、没点过「知道了」、显示不满两次。
function canShow(state = {}, id, newbie) {
  if (!newbie || !HINT_IDS.includes(id)) return false;
  const h = (state.hints && state.hints[id]) || {};
  return !h.dismissed && (Number(h.shown) || 0) < MAX_SHOWS;
}
function noteShown(state = {}, id) {
  const hints = { ...(state.hints || {}) };
  const h = hints[id] || {};
  hints[id] = { ...h, shown: (Number(h.shown) || 0) + 1 };
  return { ...state, hints };
}
function noteDismissed(state = {}, id) {
  const hints = { ...(state.hints || {}) };
  hints[id] = { ...(hints[id] || {}), dismissed: true };
  return { ...state, hints };
}
// 一轮问答成功完成：轮数加一（老用户就不再记）。
function noteRound(state = {}) {
  if (state.veteranAt) return null;
  return { ...state, rounds: (Number(state.rounds) || 0) + 1 };
}

// 版本是否明显落后：格式异常时一律不算落后（不提醒、不报错）。
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function isOutdated(current, latest, lag = PATCH_LAG) {
  const a = parseVersion(current), b = parseVersion(latest);
  if (!a || !b) return false;
  if (b[0] !== a[0] || b[1] !== a[1]) return b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]);
  return b[2] - a[2] >= lag;
}

// 鉴权或权限类报错：CodeAgent 回的 401/403、未登录、无权限、token 失效等。
const AUTH_RE = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|permission denied|not\s+logged\s*in|login\s+(?:required|needed)|AUTH_FAILURE|(?:token|session|credential)s?\s*(?:is\s*)?(?:expired|invalid)|鉴权失败|认证失败|没有权限|无权限|权限不足|未授权|未登录|登录(?:已)?(?:过期|失效)/i;
function isAuthError(text) { return AUTH_RE.test(String(text || '')); }

module.exports = { STATE_FILE, NEWBIE_DAYS, NEWBIE_ROUNDS, MAX_SHOWS, HINT_IDS, STALL_MS, PATCH_LAG,
  readState, writeState, decide, canShow, noteShown, noteDismissed, noteRound, parseVersion, isOutdated, isAuthError };
