'use strict';

// 输入框上沿的一行提示（2026-12-07 用户：「全部都优化掉，我不想再看到这么丑的」）。
// 不需要拍板的状态（计划模式、报错、终端在等你操作、要去登录……）一律画成一行：
// 状态小标签 + 一句话 + 小按钮 + ×；内容长就点这一行展开全文，不再另起一张带阴影的大卡片。
// 外观与待发送细条同一套，样式见 renderer/styles/native-strip.css。
// tone：info（品牌色圆点）、busy（品牌色圆点轻轻呼吸）、warn（琥珀）、error（红）。
// legacy：旧结构的类名，留给已有选择器与测试定位（不再承担样式）。

const toggleClass = (el, name, on) => {
  const names = String(el.className || '').split(/\s+/).filter(n => n && n !== name);
  if (on) names.push(name);
  el.className = names.join(' ');
};

function createNativeStrip({ document: doc = globalThis.document, tone = 'info', tag = '', text = '', detail = '', hint = '',
  actions = [], onClose = null, closeTitle = '关闭', kind = '', legacy = '' } = {}) {
  const node = (name, value, className) => {
    const el = doc.createElement(name);
    if (value != null) el.textContent = value;
    if (className) el.className = className;
    return el;
  };
  const row = node('div', null, ['native-strip', 'is-' + tone, legacy].filter(Boolean).join(' '));
  if (kind && row.dataset) row.dataset.strip = kind;
  const tagEl = node('span', null, 'native-strip-tag');
  tagEl.append(node('span', tag));
  if (hint) tagEl.title = hint;
  const raw = String(text ?? '').trim();
  const first = (raw.split('\n').find(line => line.trim()) || '').trim();
  const full = String(detail ?? '').trim() || raw;
  // 一行放得下、也没有更多内容时不给展开；否则整行可点，下面展开全文。
  const expandable = !!full && (full !== first || first.length > 90);
  const main = node(expandable ? 'button' : 'span', null, 'native-strip-main');
  const textEl = node('span', first, 'native-strip-text');
  main.append(textEl);
  let fullEl = null;
  if (expandable) {
    main.type = 'button';
    main.title = '点开看全文';
    main.setAttribute('aria-expanded', 'false');
    main.append(node('span', null, 'native-strip-chevron'));
    fullEl = node('div', null, 'native-strip-full');
    fullEl.hidden = true;
    fullEl.append(node('pre', full));
    main.addEventListener('click', () => {
      const open = fullEl.hidden;
      fullEl.hidden = !open;
      toggleClass(row, 'is-open', open);
      main.setAttribute('aria-expanded', String(open));
    });
  } else if (hint || first) main.title = hint || first;
  const acts = node('span', null, 'native-strip-actions');
  const buttons = {};
  for (const item of actions) {
    if (!item) continue;
    const kindClass = item.primary ? ' is-primary' : item.quiet ? ' is-quiet' : '';
    const b = node('button', item.label, 'native-strip-btn' + kindClass + (item.className ? ' ' + item.className : ''));
    b.type = 'button';
    if (item.title) b.title = item.title;
    b.disabled = !!item.disabled;
    if (b.dataset) for (const [key, value] of Object.entries(item.data || {})) b.dataset[key] = value;
    if (typeof item.onClick === 'function') b.addEventListener('click', event => item.onClick(event, b));
    acts.append(b);
    if (item.id) buttons[item.id] = b;
  }
  let close = null;
  if (typeof onClose === 'function') {
    close = node('button', '×', 'native-strip-x native-notice-x');
    close.type = 'button';
    close.title = closeTitle;
    close.setAttribute('aria-label', closeTitle);
    close.addEventListener('click', event => onClose(event, close));
    acts.append(close);
  }
  const error = node('div', '', 'native-strip-error codex-native-error');
  error.setAttribute('role', 'status');
  row.append(tagEl, main, acts);
  if (fullEl) row.append(fullEl);
  row.append(error);
  return { element: row, error, buttons, close, main, textEl, tagEl };
}

// 决策卡的「收起」（ESC 同效，第 2 轮复审移植）：把卡片收成一行「等你处理」细条——不替用户作答，
// 卡片节点和里面填了一半的内容都保留，点「展开」原样回来。按钮靠 class 找，不靠会被翻译的按钮文字。
function createFoldButton(doc, onFold) {
  const fold = doc.createElement('button');
  fold.type = 'button';
  fold.className = 'native-card-fold';
  fold.textContent = '收起';
  fold.title = '先收起成一行，稍后再处理（不替你作答，已填的内容保留）';
  fold.addEventListener('click', onFold);
  return fold;
}

// 收起后的那一行：标题 + 第一句说明 +「展开」；没有 ×（这是还在等你拍板的事，关掉就找不回了）。
function createFoldedStrip(doc, form, onExpand, { tag = '等你处理', kind = 'request-folded', text = '' } = {}) {
  const title = (typeof form?.querySelector === 'function' && form.querySelector('strong')?.textContent) || '有一项等你处理';
  const first = typeof form?.querySelectorAll === 'function'
    ? [...form.querySelectorAll('p')].map(p => String(p.textContent || '').trim()).find(Boolean) || '' : '';
  return createNativeStrip({ document: doc, kind, tone: 'warn', tag,
    text: text || (first ? title + ' · ' + first : title),
    actions: [{ label: '展开', primary: true, className: 'native-strip-expand', title: '展开继续处理', onClick: onExpand }] }).element;
}

// ESC（焦点在提示带里时）：细条等同它的 ×（没有 × 但能收起的细条等同「收起」）；决策卡等同「收起」（没有「收起」的卡才点右上角 ×）。
// 绝不替用户点「允许」「拒绝」「取消」，也不丢已填的内容；待发送细条不响应（它的 × 会撤回或移除消息）。
// 全部按 class 匹配：英文界面下按钮文字被翻译也照样有效。
function bindEscapeClose(element) {
  element.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const strip = target.closest('.native-strip');
    const card = strip ? null : target.closest('.codex-native-request');
    const button = strip ? strip.querySelector('.native-strip-x') || strip.querySelector('.native-strip-fold')
      : card ? card.querySelector(':scope > .native-card-fold') || card.querySelector('.native-notice-close .native-card-fold')
        || card.querySelector('.native-notice-close .native-notice-x') : null;
    if (!button || button.disabled) return;
    event.preventDefault(); event.stopPropagation();
    button.click();
  });
}

module.exports = { createNativeStrip, toggleClass, bindEscapeClose, createFoldButton, createFoldedStrip };
