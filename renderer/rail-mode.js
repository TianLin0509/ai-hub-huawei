'use strict';
// 左侧功能栏三种互斥样式（2026-12-25）：精简侧栏（默认）/ 完整侧栏 / 6 大类分组。
// 单一状态源，保证 data-hub-compact 与 data-rail-groups 同一时刻最多生效一个，不再互相盖住。
// 同时保留旧键（hub.compactRail.v1 / hub.railGroups.v1）的同步与迁移兼容，不动长按排序键 hub.navigationOrder.hw.v1。

const RAIL_MODE_KEY = 'hub.railMode.v1';
const COMPACT_KEY = 'hub.compactRail.v1';
const GROUPS_KEY = 'hub.railGroups.v1';
const MODES = Object.freeze(['compact', 'full', 'groups']);
const DEFAULT_PINS = Object.freeze(['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt']);

const MODE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'compact', label: '精简侧栏（默认）', note: '只留主页和常用入口，其余在「更多」里随时固定' }),
  Object.freeze({ value: 'full', label: '完整侧栏', note: '全部功能入口直接排在左侧栏，保留你的排序' }),
  Object.freeze({ value: 'groups', label: '6 大类分组', note: '左侧归成 6 个大类，同类功能在窗口顶部切页签' }),
]);

// 红点 / 数字角标识别（与 6 大类、精简侧栏「更多」共用同一套判据）。
const DOTS = '.cmy-unread,.tmx-unread,.wbb-dot,.pf-entry-dot,.pg-nav-count,#accounts-attention';
const COUNTS = '.cmy-unread,.tmx-unread,.pg-nav-count,#accounts-attention';

function readJson(storage, key) {
  try {
    const raw = storage?.getItem?.(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readCompactPins(storage) {
  const saved = readJson(storage, COMPACT_KEY);
  const pins = Array.isArray(saved?.pins) ? saved.pins.filter(id => typeof id === 'string') : DEFAULT_PINS;
  return new Set(pins);
}

// 迁移判据：
// 1) 新版已显式存过 hub.railMode.v1 → 直接按保存的模式；
// 2) 旧记录明确开过精简（含「切回原来 + 开了精简」的组合）→ 保持精简，不出升级提示；
// 3) 旧记录明确关过精简 → 保持完整侧栏，不出升级提示；
// 4) 403 点过「切回原来的侧栏」（classic: true）且没开精简 → 保持完整侧栏，不出升级提示；
// 5) 全新用户 / 400 升级 / 403 默认用着 6 大类的 → 默认精简侧栏（老用户首次打开提示一次）。
function resolveRailMode(storage) {
  const saved = readJson(storage, RAIL_MODE_KEY);
  if (saved && MODES.includes(saved.mode)) {
    return {
      mode: saved.mode,
      told: saved.told === true,
      needsNotice: saved.mode === 'compact' && saved.migrated === true && saved.told !== true,
      fromSaved: true,
    };
  }
  const compact = readJson(storage, COMPACT_KEY);
  const groups = readJson(storage, GROUPS_KEY);
  let res;
  if (compact && compact.enabled === true) {
    res = { mode: 'compact', told: true, needsNotice: false, fromSaved: false };
  } else if (compact && compact.enabled === false) {
    res = { mode: 'full', told: true, needsNotice: false, fromSaved: false };
  } else if (groups && groups.classic === true) {
    res = { mode: 'full', told: true, needsNotice: false, fromSaved: false };
  } else {
    res = { mode: 'compact', told: false, needsNotice: true, fromSaved: false };
  }
  // 首次走旧键迁移分支时立即把结果落盘到新键 hub.railMode.v1，避免旧键被后续改写导致重启回弹。
  try { writeRailMode(storage, res.mode, { told: !res.needsNotice, migrated: res.needsNotice }); } catch { /* 存储不可写时仅当次生效 */ }
  return res;
}

function writeRailMode(storage, mode, { told = true, migrated = false, pins = null } = {}) {
  if (!MODES.includes(mode)) throw new Error('未知侧栏模式：' + mode);
  if (!storage || typeof storage.setItem !== 'function') return false;
  const payload = migrated && !told ? { mode, told: false, migrated: true } : { mode, told: !!told };
  storage.setItem(RAIL_MODE_KEY, JSON.stringify(payload));
  // 同步旧键（只改开关，绝不丢用户的 pins、order、last），方便回退或旧模块读取。
  const prevPins = pins ? [...pins] : [...readCompactPins(storage)];
  storage.setItem(COMPACT_KEY, JSON.stringify({ enabled: mode === 'compact', pins: prevPins }));
  const prevGroups = readJson(storage, GROUPS_KEY);
  if (prevGroups || mode === 'groups') {
    const nextGroups = {
      classic: mode !== 'groups',
      last: prevGroups?.last && typeof prevGroups.last === 'object' ? { ...prevGroups.last } : {},
      order: Array.isArray(prevGroups?.order) ? prevGroups.order.filter(x => typeof x === 'string') : [],
      told: true,
    };
    storage.setItem(GROUPS_KEY, JSON.stringify(nextGroups));
  }
  return true;
}

function markNoticeTold(storage, mode = 'compact') {
  if (!storage || typeof storage.setItem !== 'function') return false;
  const cur = readJson(storage, RAIL_MODE_KEY);
  const nextMode = cur && MODES.includes(cur.mode) ? cur.mode : mode;
  storage.setItem(RAIL_MODE_KEY, JSON.stringify({ mode: nextMode, told: true }));
  return true;
}

function applyRailModeAttrs(root, mode) {
  if (!root) return;
  if (typeof root.toggleAttribute === 'function') {
    root.toggleAttribute('data-hub-compact', mode === 'compact');
  } else if (root.dataset) {
    if (mode === 'compact') root.dataset.hubCompact = '';
    else delete root.dataset.hubCompact;
  }
  if (root.dataset) {
    if (mode === 'groups') root.dataset.railGroups = '1';
    else delete root.dataset.railGroups;
  }
}

const hasDot = button => !!button && (
  /(^|[\s-])has-unread(\s|$)/.test(button.className || '')
  || [...(button.querySelectorAll?.(DOTS) || [])].some(n => !n.hidden)
);

function badgeOf(buttons, { allowLive = true } = {}) {
  const shown = (b, sel) => [...(b?.querySelectorAll?.(sel) || [])].filter(n => !n.hidden);
  const hot = buttons.filter(hasDot);
  const red = hot.some(b =>
    /(^|[\s-])has-unread(\s|$)/.test(b.className || '')
    || shown(b, DOTS).some(n => !n.classList?.contains('wbb-dot') || n.classList?.contains('err'))
  );
  const nums = hot.flatMap(b => shown(b, COUNTS)).map(n => (n.textContent || '').trim()).filter(Boolean);
  const sum = nums.reduce((a, n) => a + (parseInt(n, 10) || 0), 0);
  const text = !sum ? '' : sum > 99 || nums.some(n => n.endsWith('+')) ? '99+' : String(sum);
  const tone = hot.length
    ? (red ? '' : 'warn')
    : buttons.some(b => b?.classList?.contains('tkp-rail-running'))
      ? 'busy'
      : allowLive && buttons.length === 1 && shown(buttons[0], '.cmy-live').length
        ? 'live'
        : null;
  return {
    on: tone !== null,
    tone: tone || '',
    text,
    notes: hot.flatMap(b => shown(b, COUNTS)).map(n => n.getAttribute?.('title')).filter(Boolean),
  };
}

module.exports = {
  RAIL_MODE_KEY,
  COMPACT_KEY,
  GROUPS_KEY,
  MODES,
  MODE_OPTIONS,
  DEFAULT_PINS,
  DOTS,
  COUNTS,
  readJson,
  readCompactPins,
  resolveRailMode,
  writeRailMode,
  markNoticeTold,
  applyRailModeAttrs,
  hasDot,
  badgeOf,
};
