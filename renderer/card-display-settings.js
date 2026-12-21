'use strict';

const {
  DEFAULT_CARD_FONT_SIZE,
  normalizeCardDisplayConfig,
} = require('../core/card-display-config.js');

const CARD_FONT_STACKS = Object.freeze({
  // 默认项跟随设置里的「界面字体」（--hub-ui-font，renderer/appearance-settings.js）；界面字体是系统默认时没有这个变量，用原来的字体栈。
  // 2026-12-10：没选界面字体时跟全局字体变量（公司外壳下就是 --hw-font，中英同一款字体）；变量都没有才用原来的字体栈。
  system: 'var(--hub-ui-font, var(--font-sans, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif))',
  yahei: '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  serif: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", SimSun, serif',
  mono: '"Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace',
});

function codeFontScale(cardFontSize) {
  return (cardFontSize / DEFAULT_CARD_FONT_SIZE).toFixed(3);
}

function applyCardDisplaySettings(document, config = {}) {
  const normalized = normalizeCardDisplayConfig(config);
  const root = document && document.documentElement;
  if (root && root.style && typeof root.style.setProperty === 'function') {
    root.style.setProperty('--card-content-font-size', `${normalized.cardFontSize}px`);
    root.style.setProperty('--card-content-font-family', CARD_FONT_STACKS[normalized.cardFontFamily]);
    // 代码块字号跟着正文字号等比缩放（2026-11-19 反馈：代码字号固定、调不大）。
    // 用「正文字号 / 默认字号」做倍率，没调过字号的用户代码块仍是原来的大小。
    root.style.setProperty('--card-code-scale', codeFontScale(normalized.cardFontSize));
  }
  if (root && root.dataset) {
    root.dataset.cardOpenAt = normalized.cardOpenAt;
    root.dataset.cardSelectionAsk = normalized.cardSelectionAsk ? 'on' : 'off';
  }
  return normalized;
}

module.exports = {
  CARD_FONT_STACKS,
  applyCardDisplaySettings,
  codeFontScale,
};
