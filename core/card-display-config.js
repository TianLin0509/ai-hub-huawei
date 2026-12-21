'use strict';

const CARD_FONT_SIZE_MIN = 13;
const CARD_FONT_SIZE_MAX = 22;
// 对话正文默认字号：公司版按 8 档字号用 16，其余 15。只决定「没设置过」时的值，用户在显示参数里调过的照旧。
const DEFAULT_CARD_FONT_SIZE = require('./distribution').target === 'company' ? 16 : 15;
const DEFAULT_CARD_FONT_FAMILY = 'system';
const CARD_FONT_FAMILY_IDS = Object.freeze(['system', 'yahei', 'serif', 'mono']);
// 打开会话时停在哪：question = 最新一条提问顶到上方（默认），bottom = 滚到最底下。
const DEFAULT_CARD_OPEN_AT = 'question';
const CARD_OPEN_AT_IDS = Object.freeze(['question', 'bottom']);

function normalizeCardFontSize(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CARD_FONT_SIZE;
  return Math.min(CARD_FONT_SIZE_MAX, Math.max(CARD_FONT_SIZE_MIN, parsed));
}

function normalizeCardFontFamily(value) {
  const id = String(value || '').trim().toLowerCase();
  return CARD_FONT_FAMILY_IDS.includes(id) ? id : DEFAULT_CARD_FONT_FAMILY;
}

function normalizeCardOpenAt(value) {
  if (value === false) return 'bottom';
  const id = String(value ?? '').trim().toLowerCase();
  return CARD_OPEN_AT_IDS.includes(id) ? id : DEFAULT_CARD_OPEN_AT;
}

// 卡片里选中文字后浮出「问一下」（2026-12-21）：默认开，只有明确关掉（false / 'off' / 'false' / '0'）才关。
function normalizeCardSelectionAsk(value) {
  if (value === false || value === 0) return false;
  return !['off', 'false', '0', 'no'].includes(String(value ?? '').trim().toLowerCase());
}

function normalizeCardDisplayConfig(config = {}) {
  return {
    cardFontSize: normalizeCardFontSize(config.cardFontSize),
    cardFontFamily: normalizeCardFontFamily(config.cardFontFamily),
    cardOpenAt: normalizeCardOpenAt(config.cardOpenAt),
    cardSelectionAsk: normalizeCardSelectionAsk(config.cardSelectionAsk),
  };
}

module.exports = {
  CARD_FONT_SIZE_MIN,
  CARD_FONT_SIZE_MAX,
  DEFAULT_CARD_FONT_SIZE,
  DEFAULT_CARD_FONT_FAMILY,
  CARD_FONT_FAMILY_IDS,
  DEFAULT_CARD_OPEN_AT,
  CARD_OPEN_AT_IDS,
  normalizeCardOpenAt,
  normalizeCardSelectionAsk,
  normalizeCardFontSize,
  normalizeCardFontFamily,
  normalizeCardDisplayConfig,
};
