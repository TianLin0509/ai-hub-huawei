'use strict';
// 群聊消息卡片：成员名字旁的工具名小标签（Claude / Codex / CodeAgent ...）。
// 成员会话改过名后，卡片上只剩名字、看不出是哪个工具；名字里已经带工具名（含默认「Codex 2」）时不重复显示。
const { getKindLabel } = require('../core/ai-kinds.js');

function kindTagText(kind, name) {
  if (!kind) return '';
  const label = getKindLabel(kind);
  const base = String(label).split(' · ')[0].trim();
  if (!base) return '';
  if (String(name || '').toLowerCase().includes(base.toLowerCase())) return '';
  return label;
}

function renderKindTag(kind, name, escapeHtml) {
  const text = kindTagText(kind, name);
  return text ? `<span class="mr-gc-kind-tag">${escapeHtml(text)}</span>` : '';
}

module.exports = { kindTagText, renderKindTag };
