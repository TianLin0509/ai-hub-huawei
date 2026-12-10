'use strict';

// Extract the human-readable answer from rendered card DOM. Copying raw markdown
// leaks fences such as ```bash; copying innerText directly leaks hover controls
// such as “Bash · 复制”, “展开 30 行” and meeting escape buttons. Clone first so
// the live card is never mutated, strip UI chrome, then ask Chromium for rendered
// text so paragraphs/lists/code keep their visible line breaks.
function extractVisibleCardText(root) {
  if (!root || typeof root.cloneNode !== 'function') return '';
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || !doc.body) return String(root.textContent || '').trim();

  const clone = root.cloneNode(true);
  clone.querySelectorAll([
    'button',
    '.code-copy',
    '.code-toggle',
    '.body-fold-toggle',
    '.mr-gc-code-copy',
    '.mr-ft-cursor',
    '.mr-truncated-hint',
    '.conversation-entry-head',
    '.conversation-long-preview',
    '[data-copy-exclude]',
  ].join(',')).forEach(node => node.remove());
  clone.querySelectorAll('.conversation-long-message, .conversation-activity, .teh-raw').forEach(details => {
    details.open=true;
    details.querySelector('summary')?.remove();
  });

  // A collapsed code block is still answer content; only its fold control is UI.
  clone.querySelectorAll('pre').forEach(pre => {
    if (pre.style && pre.style.display === 'none') pre.style.display = '';
  });

  // KaTeX carries visual HTML and an accessibility MathML copy. Replace the whole
  // widget with its original TeX annotation to avoid duplicated formula text.
  clone.querySelectorAll('.katex').forEach(math => {
    const annotation = math.querySelector('annotation[encoding="application/x-tex"]');
    if (annotation) math.replaceWith(doc.createTextNode(annotation.textContent || ''));
  });

  const sandbox = doc.createElement('div');
  sandbox.setAttribute('aria-hidden', 'true');
  sandbox.style.cssText = [
    'position:fixed',
    'left:-100000px',
    'top:0',
    // The outer card keeps its box while its content skips layout, so reading its
    // width does not force the skipped content to render just to copy text.
    `width:${Math.max(320, Math.round((root.closest?.('.turn-card, .mr-gc-msg') || root).getBoundingClientRect?.().width || 720))}px`,
    'opacity:0',
    'pointer-events:none',
    'white-space:normal',
  ].join(';');
  sandbox.appendChild(clone);
  doc.body.appendChild(sandbox);
  let text = '';
  try {
    text = clone.innerText || clone.textContent || '';
  } finally {
    sandbox.remove();
  }
  return String(text)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 复制按钮用：打开了「复制为 Markdown」时给 Markdown（公式带 $），否则照旧给看到的纯文本。
function copyableCardText(root) {
  const md = require('./markdown-copy');
  if (md.markdownPreferred()) { const out = md.elementToMarkdown(root); if (out) return out; }
  return extractVisibleCardText(root);
}

module.exports = { extractVisibleCardText, copyableCardText };
