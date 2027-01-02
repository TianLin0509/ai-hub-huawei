'use strict';
// 非侵入式「工具选型与信息安全说明」速查弹窗（#3289 / #3606）：
// - 平时不霸屏，通过新建会话弹窗里的「不知道选哪个？」小入口、「问问 Hub」空态引导区、设置帮助页与新手起步卡按需点开；
// - 1 屏大白话讲清 CodeAgent / DSH / Claude Code 差异与适用场景，以及本机直连、不经第三方中转的信息安全口径；
// - 全静态脱敏内容（不含公司专有内部名称或敏感词，零联网、零 token 消耗）。

const TOOL_COMPARISON = Object.freeze([
  Object.freeze({
    kind: 'codeagent',
    name: 'CodeAgent',
    tag: '日常内网工程首选',
    strengths: '原生衔接公司内网工程环境、内部文档检索与默认企业授权模型，装好登录后开箱即用。',
    bestFor: '日常内网代码开发、查内部文档与问题单、直接使用公司已授权模型配额。',
  }),
  Object.freeze({
    kind: 'deepseek',
    name: 'DSH（DeepSeek CLI）',
    tag: '轻量快答与推理首选',
    strengths: '启动轻、响应敏捷，原生适配 DeepSeek 系列推理与编码模型，支持卡片模式和个人技能。',
    bestFor: '日常快问快答、复杂逻辑推理、脚本编写与低开销多轮研发任务。',
  }),
  Object.freeze({
    kind: 'claude',
    name: 'Claude Code',
    tag: '复杂重构与长文任务首选',
    strengths: '长上下文代码仓理解、跨文件重构与复杂任务规划能力突出，支持灵活接入部门 API Key 或企业模型网关。',
    bestFor: '大型代码仓深度阅读、跨模块重构、复杂方案评审与文档/办公自动化。',
  }),
]);

const QUICK_RULE = '一句话选型：日常内网研发优先选 CodeAgent；轻量快答与推理选 DSH；复杂跨文件重构与长文任务选 Claude Code（也可用 AI 群聊让它们互相评审）。';

const SECURITY_SUMMARY = Object.freeze({
  headline: 'AI HUB-H 在本机直接启动你电脑上已安装的公司工具，不经过第三方中转；使用公司工具和公司模型时，信息安全口径与在命令行直接运行公司工具完全一致。',
  points: Object.freeze([
    Object.freeze({
      title: '本机直连，不经第三方中转',
      detail: '会话进程、代码读写与命令执行全部运行在你的本机环境，对话历史和配置仅存在本机数据目录。',
    }),
    Object.freeze({
      title: '沿用本机账号与授权通道',
      detail: '登录状态、模型访问与网络策略直接复用你电脑上已配置的企业工具或部门模型网关，不向外部上传源码。',
    }),
    Object.freeze({
      title: '外发场景按合规自行核对',
      detail: '如果你主动选择外部公开模型，或通过复制功能将内容粘贴到外部网页，请在发送前按组织合规要求自行脱敏核对。',
    }),
  ]),
});

const STYLE = `
.hub-tsg-dialog {
  width: min(760px, 94vw);
  max-height: 88vh;
  padding: 0;
  border-radius: 14px;
  border: 1px solid var(--border-mid, #d8dde8);
  background: var(--surface-overlay, #fff);
  color: var(--fg-strong, #1f2329);
  box-shadow: var(--shadow-lg, 0 18px 48px rgba(15, 23, 42, 0.2));
  overflow: hidden;
}
:root[data-hw-shell] .hub-tsg-dialog {
  background: var(--hw-surface, #fff);
  border-color: var(--hw-line, #d8dde8);
  color: var(--hw-text-1, #1f2329);
}
.hub-tsg-dialog::backdrop {
  background: rgba(var(--rgb-overlay), 0.42);
  backdrop-filter: blur(2px);
}
.tsg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle, #e6e9f0);
}
.tsg-head h2 { margin: 0; font-size: 16px; font-weight: 600; }
.tsg-head p { margin: 2px 0 0; font-size: 12px; color: var(--fg-muted, #6b7080); }
.tsg-close {
  border: 0;
  background: transparent;
  color: var(--fg-muted, #6b7080);
  width: 28px;
  height: 28px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 15px;
}
.tsg-close:hover { background: var(--surface-hover, rgba(var(--rgb-overlay), 0.1)); color: var(--fg-strong, #1f2329); }
.tsg-body {
  padding: 14px 18px 16px;
  overflow-y: auto;
  max-height: calc(88vh - 114px);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tsg-sec-title {
  margin: 0 0 8px;
  font-size: 13.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 6px;
}
.tsg-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 680px) {
  .tsg-grid { grid-template-columns: 1fr; }
}
.tsg-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle, #e2e6ef);
  background: var(--surface-card, #f8fafd);
}
:root[data-hw-shell] .tsg-card {
  background: var(--hw-surface-2, #f8fafd);
  border-color: var(--hw-line, #e2e6ef);
}
.tsg-card-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.tsg-card-top strong { font-size: 13.5px; }
.tsg-tag {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--brand-tint);
  color: var(--brand, #3478f6);
  white-space: nowrap;
}
.tsg-card p { margin: 0; font-size: 12px; line-height: 1.5; color: var(--fg-muted, #5c6270); }
.tsg-card p b { color: var(--fg-strong, #1f2329); font-weight: 600; }
.tsg-pick {
  margin-top: auto;
  align-self: flex-start;
  border: 1px solid var(--border-mid, #d4d9e3);
  background: var(--surface-overlay, #fff);
  color: var(--brand, #3478f6);
  font: inherit;
  font-size: 12px;
  padding: 4px 9px;
  border-radius: 6px;
  cursor: pointer;
}
.tsg-pick:hover { border-color: var(--brand, #3478f6); background: var(--brand-tint); }
.tsg-rule {
  margin: 8px 0 0;
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  background: var(--brand-tint);
  color: var(--fg-strong, #1f2329);
}
.tsg-sec-box {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--status-success, #1d6f42) 30%, transparent);
  background: color-mix(in srgb, var(--status-success, #1d6f42) 7%, transparent);
}
.tsg-sec-box.is-focus {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--brand, #3478f6) 28%, transparent);
}
.tsg-sec-headline {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.55;
  color: var(--fg-strong, #1f2329);
}
.tsg-sec-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fg-muted, #5c6270);
}
.tsg-sec-list strong { color: var(--fg-strong, #1f2329); }
.tsg-foot {
  display: flex;
  justify-content: flex-end;
  padding: 10px 18px;
  border-top: 1px solid var(--border-subtle, #e6e9f0);
}
.tsg-trigger-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: transparent;
  color: var(--brand, #3478f6);
  font: inherit;
  font-size: 12px;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
}
.tsg-trigger-link:hover {
  background: var(--brand-tint);
  text-decoration: underline;
}
`;

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function guideHtml({ focus = 'tools', canPick = false } = {}) {
  const cards = TOOL_COMPARISON.map(tool => ''
    + `<article class="tsg-card" data-tsg-kind="${esc(tool.kind)}">`
    + `  <div class="tsg-card-top"><strong>${esc(tool.name)}</strong><span class="tsg-tag">${esc(tool.tag)}</span></div>`
    + `  <p><b>强项：</b>${esc(tool.strengths)}</p>`
    + `  <p><b>适用：</b>${esc(tool.bestFor)}</p>`
    + (canPick ? `  <button type="button" class="tsg-pick" data-tsg-pick="${esc(tool.kind)}">选用 ${esc(tool.name)}</button>` : '')
    + '</article>').join('');

  const points = SECURITY_SUMMARY.points.map(p => `<li><strong>${esc(p.title)}：</strong>${esc(p.detail)}</li>`).join('');

  return ''
    + '<div class="tsg-head">'
    + '  <div><h2>工具选型与信息安全说明</h2><p>1 分钟看清 CodeAgent / DSH / Claude Code 差异，以及本机运行的安全口径</p></div>'
    + '  <button type="button" class="tsg-close" data-tsg-close aria-label="关闭">✕</button>'
    + '</div>'
    + '<div class="tsg-body">'
    + '  <section data-tsg-section="tools">'
    + '    <h3 class="tsg-sec-title">三款工具怎么选</h3>'
    + `    <div class="tsg-grid">${cards}</div>`
    + `    <p class="tsg-rule">${esc(QUICK_RULE)}</p>`
    + '  </section>'
    + `  <section data-tsg-section="security" class="tsg-sec-box${focus === 'security' ? ' is-focus' : ''}">`
    + '    <h3 class="tsg-sec-title">信息安全说明</h3>'
    + `    <p class="tsg-sec-headline">${esc(SECURITY_SUMMARY.headline)}</p>`
    + `    <ul class="tsg-sec-list">${points}</ul>`
    + '  </section>'
    + '</div>'
    + '<div class="tsg-foot"><button type="button" class="hub-button hub-button-primary" data-tsg-close>知道了</button></div>';
}

function ensureStyle(doc) {
  if (!doc || !doc.head || doc.getElementById('hub-tsg-style')) return;
  const style = doc.createElement('style');
  style.id = 'hub-tsg-style';
  style.textContent = STYLE;
  doc.head.appendChild(style);
}

function openGuide({ document: doc = globalThis.document, window: win = doc && doc.defaultView, focus = 'tools', onPickKind = null } = {}) {
  if (!doc || !doc.body) return null;
  ensureStyle(doc);
  const existing = doc.getElementById('hub-tool-security-guide');
  if (existing) existing.remove();
  const dialog = doc.createElement('dialog');
  dialog.id = 'hub-tool-security-guide';
  dialog.className = 'hub-tsg-dialog';
  dialog.setAttribute('aria-label', '工具选型与信息安全说明');
  dialog.innerHTML = guideHtml({ focus, canPick: typeof onPickKind === 'function' });
  const close = () => {
    try { dialog.close(); } catch {}
    dialog.remove();
  };
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target?.closest?.('[data-tsg-close]')) { close(); return; }
    const pick = event.target?.closest?.('[data-tsg-pick]');
    if (pick && typeof onPickKind === 'function') {
      const kind = pick.dataset.tsgPick;
      close();
      onPickKind(kind);
    }
  });
  dialog.addEventListener('cancel', () => dialog.remove());
  doc.body.appendChild(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  if (focus === 'security') {
    try { dialog.querySelector('[data-tsg-section="security"]')?.scrollIntoView?.({ block: 'nearest' }); } catch {}
  }
  return dialog;
}

if (typeof window !== 'undefined') {
  window.__hubToolSecurityGuide = { open: opts => openGuide({ document, window, ...opts }), TOOL_COMPARISON, SECURITY_SUMMARY };
}

module.exports = {
  TOOL_COMPARISON,
  QUICK_RULE,
  SECURITY_SUMMARY,
  guideHtml,
  openGuide,
};
