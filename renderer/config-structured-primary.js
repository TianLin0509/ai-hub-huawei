'use strict';

// 取值来自 get-hub-config-raw 的 structuredPrimaryByKind / structuredPrimaryAvailable；
// 没放开的那家（registry STRUCTURED_AVAILABLE=false）置灰并标「验收中」，保存时不提交它。

// 后几家是 ACP 卡片一族（core/acp-cli-families.js），新接一家在这里和 index.html 各加一个勾选。
const KINDS = Object.freeze(['claude', 'codeagent', 'dsh', 'codex', 'opencode', 'kimi', 'pi', 'qwen', 'glm']);
const HINT = 'Claude Code、DSH、Codex、opencode、Kimi Code、pi、Qwen Code 默认开（卡片里逐字流式，点「后台」可开真实终端）；只影响之后新建的会话；出问题自动回终端；CodeAgent 在真实终端里发的话按终端自身的权限档（完全放行）；DSH 结构化会话降版到旧版 HUB-H 后可能无法续接。';

function boxFor(document, kind) { return document.getElementById(`cfg-structured-primary-${kind}`); }

function paintStructuredPrimaryForm(document, cfg = {}) {
  const switches = cfg && typeof cfg.structuredPrimaryByKind === 'object' && cfg.structuredPrimaryByKind ? cfg.structuredPrimaryByKind : {};
  const available = cfg && typeof cfg.structuredPrimaryAvailable === 'object' && cfg.structuredPrimaryAvailable ? cfg.structuredPrimaryAvailable : {};
  for (const kind of KINDS) {
    const box = boxFor(document, kind);
    if (!box) continue;
    const open = available[kind] === true;
    box.checked = switches[kind] === true;
    box.disabled = !open;
    const label = box.closest ? box.closest('label') : null;
    // ZCode 只在公司版且开关开着时是卡片一族；其他情况整行不显示（不是「验收中」）。
    if (label && kind === 'glm') label.hidden = !Object.prototype.hasOwnProperty.call(available, kind);
    // 说明里「默认开」的名单：ZCode 这一行显示时才列上它（说明在标题旁 ⓘ 里，见 config-settings-tabs.js）。
    if (kind === 'glm') {
      const field = document.getElementById('cfg-structured-primary-field');
      const hint = field?.querySelector?.('.config-structured-hint');
      const text = Object.prototype.hasOwnProperty.call(available, kind) ? HINT.replace('Qwen Code 默认开', 'Qwen Code、ZCode 默认开') : HINT;
      if (hint && hint.textContent !== text) {
        try { require('./launch-field-hint').setFieldHint(hint, text, { label: field.previousElementSibling?.querySelector('span') || null }); }
        catch (_) { hint.textContent = text; }
      }
    }
    if (label?.classList) label.classList.toggle('is-unavailable', !open);
    const note = label?.querySelector ? label.querySelector('.config-structured-note') : null;
    if (note) note.textContent = open ? '' : '验收中';
    if (label) label.title = open ? '' : '这一家还在真机验收，暂不能开启';
  }
}

// 只提交可勾的几家；一家都不可勾时返回 null（不动配置里已有的值）。
function readStructuredPrimaryForm(document) {
  const picked = {};
  for (const kind of KINDS) {
    const box = boxFor(document, kind);
    if (box && !box.disabled) picked[kind] = box.checked === true;
  }
  return Object.keys(picked).length ? picked : null;
}

module.exports = { KINDS, HINT, paintStructuredPrimaryForm, readStructuredPrimaryForm };
