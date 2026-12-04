'use strict';
// CodeAgent 版本过旧的就地提示（2026-12-04 提示降级）：启动时不再弹模态框，
// 只在 CodeAgent 会话的卡片真的读不到回答（回答卡只剩「没有正文」占位）时，在那张卡上写一行原因 +「升级 CodeAgent」按钮。
// 这里只存本机版本查询结果、出提示 HTML；查版本和升级动作在 renderer/codeagent-version-notice.js（复用原弹窗里的一键升级）。
// 不依赖 electron，卡片渲染（renderer/turn-card-renderer.js）和单测都能直接 require。

const SLOT_ATTR = 'data-cav-answer-missing';
let versionInfo = null;

function setVersionInfo(info) { versionInfo = info || null; }
function getVersionInfo() { return versionInfo; }
function isOutdated() { return !!(versionInfo && versionInfo.outdated); }

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 版本够新或还没查到版本时返回空串：卡片照原样，不出任何提示。
function inlineHintHtml() {
  if (!isOutdated()) return '';
  const tip = `本机 CodeAgent ${versionInfo.version || ''} · 需要 ${versionInfo.min || ''} 或更新`;
  return `<div class="cav-inline" role="note" title="${esc(tip)}">`
    + '<span class="cav-inline-text">CodeAgent 版本较旧，卡片视图读不到这条回答</span>'
    + '<button type="button" class="cav-inline-btn" data-cav-inline-upgrade>升级 CodeAgent</button></div>';
}

// 读不到回答的卡片里留一个空位（版本没查完时先不显示）；版本查完、确认过旧后把提示补进已经画好的空位。
function slotHtml() {
  return `<div class="cav-inline-slot" ${SLOT_ATTR}>${inlineHintHtml()}</div>`;
}

function fillMissingAnswerSlots(root) {
  if (!root || typeof root.querySelectorAll !== 'function' || !isOutdated()) return 0;
  let filled = 0;
  for (const slot of root.querySelectorAll(`[${SLOT_ATTR}]`)) {
    if (slot.querySelector('.cav-inline')) continue;
    slot.innerHTML = inlineHintHtml();
    filled += 1;
  }
  return filled;
}

module.exports = { SLOT_ATTR, setVersionInfo, getVersionInfo, isOutdated, inlineHintHtml, slotHtml, fillMissingAnswerSlots };
