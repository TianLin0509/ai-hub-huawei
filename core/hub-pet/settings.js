'use strict';
// 桌宠设置存在 Hub 数据目录的 hub-pet.json。两个版本都默认关，用户在「可选功能」里自己开（2026-10-30 用户：公司版原来默认开，
// 不用的人也白付开销）。公司版老用户升级时统一关一次（optInV 记已关过），之后以用户自己的选择为准。
// 角色合不合法看 roleOk（2026-10-17 起形象可在线下载：以「这台电脑上装没装」为准，没装的回落默认形象）。
// 新装默认形象：2026-12-11 三期起是随程序自带的鲸鱼娘（和 role-packs.js 的 DEFAULT_ROLE 一致）；老用户文件里记着的形象照旧。
const fs = require('fs');
const path = require('path');
const { MODES, ROLES } = require('./state');
const { cleanName, normalizePrefs, normalizeRecent } = require('./talk');
const { normalizeCounts } = require('./recap');

const FILE = 'hub-pet.json';
const SCALE_MIN = 0.6, SCALE_MAX = 1.6;
const BOX_MAX = 0.45;          // 透明边最多占身体框的比例，防止一张奇怪的图把限位算坏
const BOX_ROLES_MAX = 24;

// 桌面回执去哪（2026-11-11 用户反馈右下角回执太烦）：pet＝桌宠开着时由桌宠说、没开时弹右下角小卡（默认，不漏）；
// popup＝一律右下角小卡；off＝不弹，只留要紧的（到点提醒、出错、答应的事今天到期、登录失效、缺卡、硬盘快满、会前提醒）。
// notifyMinor（2026-12-11）：「想看再看」的提醒（今日简报已生成、下班小结、公司发文上新、节假日倒计时、晚走关怀）默认只留在助理页；
// 打开后这类也照常弹出来（回到 12-11 之前的行为）。
const NOTIFY_MODES = Object.freeze(['pet', 'popup', 'off']);
// 要紧＝提醒定级里的 1 级（2026-12-11 少打扰第三步：原来的是 / 否名单换成三级，见 core/notice-level.js）。
const { isUrgentNotice, isQuietNotice, noticeLevel } = require('../notice-level');

const CLICK_MODES = Object.freeze(['play', 'open']);
// 出现方式（Issue #32）：always＝一直待在桌面（默认）；notice＝平时躲起来，有提醒、通知时才出来，说完、处理完再躲回去。
const SHOW_MODES = Object.freeze(['always', 'notice']);
// 2026-11-26：双击桌宠打开待办卡片（todo，默认）还是助理页（assistant）。没有待办来源（非公司版）时照旧打开助理。
const DBL_MODES = Object.freeze(['todo', 'assistant']);
// 轻音效（内源 #162，2026-12-05）：音量三档，默认中（35%）。
const SOUND_VOLUMES = Object.freeze(['low', 'mid', 'high']);
const MEET_TALKS = Object.freeze(['less', 'normal', 'off']);
const OPT_IN_V = 1;
// 2026-12-11 清爽默认（用户按推荐拍板）：散步默认关；老用户升级时统一关一次（calmV 记已关过），之后以用户自己的选择为准。
const CALM_V = 1;
// 全屏时怎么让开：hide＝原地藏起来（默认，最清爽，提醒攒成角标）；peek＝躲到整块桌面的外侧边露个头（旧做法）。
const FULLSCREEN_STYLES = Object.freeze(['hide', 'peek']);
function defaults() {
  return { enabled: false, role: '19-whale-maid', mode: 'gentle', position: null, quietUntil: 0, focusUntil: 0, silentDate: '', peekOnFullscreen: true, notifyMode: 'pet', notifyMinor: false, followSessions: true, showGrowth: true, introduced: false, scale: 1, bodyBoxes: {}, petName: '', talkPrefs: normalizePrefs(null), talkRecent: [],
    // 2026-11-17 r27f：单击＝逗它（play，双击才打开助理）或旧习惯单击打开（open）；第一次单击提示过没有；偶尔在任务栏上走动。
    clickMode: 'play', clickHinted: false, walk: false, dblClick: 'todo', showMode: 'always', fullscreenStyle: 'hide',
    // 2026-12-04：总在最前（默认开）。关掉后桌宠是普通窗口，会被别的程序盖住。
    alwaysTop: true,
    // 2026-12-05 轻音效（#162）：办公室友好，两个开关都默认关。摸它时有声音 / 等你确认时响一声 / 音量。
    soundTouch: false, soundAlert: false, soundVolume: 'mid', inboxBounds: null,
    // 2026-12-05 今日小结（G10）：今天自动举过的日期；在桌宠上批准、勾掉待办的当天计数 { date, approve, todo }（日期变了按 0 算）。
    recapDate: '', recapCounts: null,
    // 2026-12-11 贴边收起：拖到整块桌面左右外侧边松手时记下哪一边（left / right），拖离边缘清空。
    tuck: null,
    // 2026-12-24 会议前台：入会后问一次要不要录；会中理解说多少（less 少说 / normal 正常 / off 不说）。
    meetAsk: true, meetTalk: 'normal', meetMic: true };
}

// 大小（2026-10-18）：身体是原大小的 0.6–1.6 倍，按 0.01 取整。认数字和「数字样子的字符串」（手改文件时常见），
// 其他（空串、null、布尔、NaN、对象）一律不认，返回 null 表示「保留原值」。
function parseScale(v) {
  if (typeof v === 'string') { if (!v.trim()) return null; v = Number(v); }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, v)) * 100) / 100;
}

// 形象图四周的透明边（比例）。渲染端量出来后记进文件，下次启动直接用，不等量完再挪一次窗口。
function parseBox(b) {
  if (!b || typeof b !== 'object') return null;
  const f = v => (Number.isFinite(Number(v)) ? Math.round(Math.min(BOX_MAX, Math.max(0, Number(v))) * 10000) / 10000 : 0);
  return { left: f(b.left), right: f(b.right), top: f(b.top), bottom: f(b.bottom) };
}

// 以 base 为底，只采纳 raw 里合法的字段。
const builtinRole = id => ROLES.some(r => r.id === id);

function normalize(raw, base, roleOk = builtinRole) {
  const out = { ...base };
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw.role === 'string' && roleOk(raw.role)) out.role = raw.role;
  if (MODES.includes(raw.mode)) out.mode = raw.mode;
  if (typeof raw.peekOnFullscreen === 'boolean') out.peekOnFullscreen = raw.peekOnFullscreen;
  if (FULLSCREEN_STYLES.includes(raw.fullscreenStyle)) out.fullscreenStyle = raw.fullscreenStyle;
  // 2026-11-09：通知交给桌宠说（关掉就照旧弹右下角通知卡）；会话在跑时陪着敲键盘。
  if (NOTIFY_MODES.includes(raw.notifyMode)) out.notifyMode = raw.notifyMode;
  else if (raw.notifyViaPet === false) out.notifyMode = 'popup';   // 11-11 前的开关：关＝照旧弹右下角
  if (typeof raw.notifyMinor === 'boolean') out.notifyMinor = raw.notifyMinor;
  if (typeof raw.followSessions === 'boolean') out.followSessions = raw.followSessions;
  // 2026-11-12：身上显示等级与解锁的特效（来自「个人」页）；第一次出来时的自我介绍说过没有。
  if (typeof raw.showGrowth === 'boolean') out.showGrowth = raw.showGrowth;
  if (typeof raw.introduced === 'boolean') out.introduced = raw.introduced;
  if (CLICK_MODES.includes(raw.clickMode)) out.clickMode = raw.clickMode;
  if (typeof raw.clickHinted === 'boolean') out.clickHinted = raw.clickHinted;
  if (DBL_MODES.includes(raw.dblClick)) out.dblClick = raw.dblClick;
  if (typeof raw.walk === 'boolean') out.walk = raw.walk;
  if (SHOW_MODES.includes(raw.showMode)) out.showMode = raw.showMode;
  if (typeof raw.alwaysTop === 'boolean') out.alwaysTop = raw.alwaysTop;
  if (raw.tuck === null || raw.tuck === 'left' || raw.tuck === 'right') out.tuck = raw.tuck;
  if (typeof raw.meetAsk === 'boolean') out.meetAsk = raw.meetAsk;
  if (typeof raw.meetMic === 'boolean') out.meetMic = raw.meetMic;
  if (MEET_TALKS.includes(raw.meetTalk)) out.meetTalk = raw.meetTalk;
  if (typeof raw.soundTouch === 'boolean') out.soundTouch = raw.soundTouch;
  if (typeof raw.soundAlert === 'boolean') out.soundAlert = raw.soundAlert;
  if (SOUND_VOLUMES.includes(raw.soundVolume)) out.soundVolume = raw.soundVolume;
  const scale = parseScale(raw.scale);
  if (scale != null) out.scale = scale;
  // 2026-11-17 r27g：桌宠的名字（空串＝不起名）、对各类闲聊的回应次数、最近说过的句子（短期内不重复）。
  if (typeof raw.petName === 'string') out.petName = cleanName(raw.petName);
  if (raw.talkPrefs && typeof raw.talkPrefs === 'object') out.talkPrefs = normalizePrefs(raw.talkPrefs);
  if (Array.isArray(raw.talkRecent)) out.talkRecent = normalizeRecent(raw.talkRecent);
  const p = raw.position;
  if (p === null) out.position = null;
  else if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) out.position = { x: Math.round(p.x), y: Math.round(p.y) };
  const b = raw.inboxBounds;
  if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width >= 1 && b.height >= 1) {
    out.inboxBounds = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
  }
  if (Number.isFinite(raw.quietUntil) && raw.quietUntil >= 0) out.quietUntil = raw.quietUntil;
  if (Number.isFinite(raw.focusUntil) && raw.focusUntil >= 0) out.focusUntil = raw.focusUntil;   // 专注 25 分钟（2026-12-05），0＝没在专注
  if (raw.silentDate === '' || (typeof raw.silentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.silentDate))) out.silentDate = raw.silentDate;
  if (raw.recapDate === '' || (typeof raw.recapDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.recapDate))) out.recapDate = raw.recapDate;
  if (raw.recapCounts === null) out.recapCounts = null;
  else if (raw.recapCounts !== undefined) { const c = normalizeCounts(raw.recapCounts); if (c) out.recapCounts = c; }
  if (raw.bodyBoxes && typeof raw.bodyBoxes === 'object' && !Array.isArray(raw.bodyBoxes)) {
    const boxes = { ...(base.bodyBoxes || {}) };
    for (const [id, b] of Object.entries(raw.bodyBoxes)) {
      if (!/^[\w-]{1,40}$/.test(id)) continue;
      const box = parseBox(b);
      if (box) boxes[id] = box;
    }
    out.bodyBoxes = Object.fromEntries(Object.entries(boxes).slice(-BOX_ROLES_MAX));
  }
  return out;
}

function createSettingsStore({ dataDir, company = false, logger = console, roleOk = builtinRole } = {}) {
  const file = path.join(dataDir, FILE);
  const base = defaults();
  let value = base;
  let dirty = false;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); value = normalize(raw, base, roleOk); }
  catch (error) { if (error.code !== 'ENOENT') logger.warn?.('[hub-pet] settings unreadable, using defaults:', error.message); }
  // 公司版以前默认开：没经过这次改动的设置文件，开着的一律关一次。
  const migrate = company && raw && typeof raw === 'object' && raw.optInV !== OPT_IN_V;
  if (migrate) value = { ...value, enabled: false };
  // 清爽默认（2026-12-11）：没经过这次改动的设置文件，散步一律关一次。
  const calm = raw && typeof raw === 'object' && raw.calmV !== CALM_V;
  if (calm) value = { ...value, walk: false };

  // 最近一次写盘失败的原因（2026-11-21）：以前只记日志，设置页上开关看着变了、重启后又回去。成功写一次就清空。
  let saveError = null;
  function save() {
    dirty = false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ ...value, optInV: OPT_IN_V, calmV: CALM_V }, null, 1) + '\n', 'utf8');
      fs.renameSync(tmp, file);
      saveError = null;
    } catch (error) {
      saveError = { code: error.code || '', message: error.message || String(error) };
      logger.warn?.('[hub-pet] settings save failed:', error.message);
    }
  }

  if (migrate || calm) save();
  return {
    file,
    get: () => ({ ...value, inboxBounds: value.inboxBounds && { ...value.inboxBounds }, bodyBoxes: { ...value.bodyBoxes }, talkPrefs: normalizePrefs(value.talkPrefs), talkRecent: value.talkRecent.slice(), recapCounts: value.recapCounts && { ...value.recapCounts } }),
    // 不合法的字段保留原值；position 传 null、quietUntil 传 0、silentDate 传空串表示清掉。
    // persist:false 只改内存（拖大小滑块的过程中），之后由 flush() 或下一次普通 update 一起写盘。
    update(patch, { persist = true } = {}) {
      const before = JSON.stringify(value);
      value = normalize(patch, value, roleOk);
      if (persist) save(); else if (JSON.stringify(value) !== before) dirty = true;
      return { ...value };
    },
    flush() { if (dirty) save(); },
    isDirty: () => dirty,
    lastSaveError: () => (saveError ? { ...saveError } : null),
  };
}

module.exports = { MEET_TALKS, FULLSCREEN_STYLES, CLICK_MODES, DBL_MODES, FILE, NOTIFY_MODES, SHOW_MODES, SOUND_VOLUMES, SCALE_MAX, SCALE_MIN, createSettingsStore, defaults, isQuietNotice, isUrgentNotice, normalize, noticeLevel, parseBox, parseScale };
