'use strict';

// Async, document-scoped dialogs. Never replace window.confirm with a Promise:
// each destructive caller explicitly awaits its decision before doing work.
const documents = new WeakMap();
const GLYPHS = {
  info: 'M12 8h.01M12 11v6M22 12A10 10 0 1 1 2 12a10 10 0 0 1 20 0',
  lock: 'M5 10h14v11H5ZM8 10V6a4 4 0 0 1 8 0v4',
  warning: 'm12 3 10 18H2ZM12 9v5m0 3h.01',
};
function noticeContent(message, options = {}) {
  const raw = message instanceof Error ? message.message : message && typeof message === 'object'
    ? (() => { try { return JSON.stringify(message, null, 2); } catch { return String(message); } })() : String(message ?? '');
  // 二选一的确认框（删除等用户主动发起的操作）：正文原样显示。报错提示那套「占用 / 人话改写」只给报错用，
  // 否则正文里碰巧有「active writer」之类的词（比如群聊名），删除警告会被整段换掉（复核 0f43577fe P1-2）。
  if (options.confirm === true) return { title: options.title || '请确认', body: raw, detail: options.detail || '', icon: options.danger ? 'warning' : 'info' };
  const occupied = /active writer|原 Hub 仍持有|已有.*写入权/i.test(raw);
  // 2026-11-20 用户反馈：报错不给人读英文前缀和 JSON。正文换成人话，原文进「查看技术详情」。
  const human = require('../core/human-readable').humanError(message instanceof Error || typeof message !== 'object' || message === null ? raw : message);
  return {
    title: options.title || (occupied ? '这个会话正在另一窗口中使用' : /失败|错误|无法|Error/i.test(raw) ? '操作未完成' : '请留意这条提示'),
    body: occupied ? '请先在原 Hub 窗口结束该会话，再回来恢复。当前窗口没有启动第二个任务。' : human.text,
    detail: occupied ? raw : [options.detail, human.detail].filter(Boolean).join('\n\n'),
    icon: occupied ? 'lock' : options.danger ? 'warning' : 'info',
  };
}
function requestDialog(message, options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc?.body) {
    console.error('[ui-feedback] dialog unavailable:', message);
    return Promise.resolve(false); // A confirmation must fail closed.
  }
  let state = documents.get(doc);
  if (!state) { state = { queue: [], active: null }; documents.set(doc, state); }
  const key = JSON.stringify([String(message), options.title, options.danger]);
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  state.queue.push({ key, message, options, resolve, promise, trigger: doc.activeElement });
  if (!state.active) presentNext(doc, state);
  return promise;
}
function presentNext(doc, state) {
  const item = state.queue.shift();
  if (!item) return;
  state.active = item;
  const { options } = item;
  const content = noticeContent(item.message, options);
  const make = (tag, cls, text) => {
    const el = doc.createElement(tag); if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const dialog = make('dialog', 'hub-dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'hub-dialog-title');
  dialog.setAttribute('aria-describedby', 'hub-dialog-body');
  const glyph = make('div', 'hub-dialog-icon');
  glyph.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${GLYPHS[content.icon]}"/></svg>`;
  const title = make('h2', '', content.title); title.id = 'hub-dialog-title';
  const body = make('p', 'hub-dialog-body', content.body); body.id = 'hub-dialog-body';
  dialog.classList.add('hub-decision');
  if (options.danger) dialog.classList.add('hub-decision-danger');
  const head = make('div', 'hub-decision-heading');
  head.append(glyph, title);
  dialog.append(head, body);
  if (content.detail) {
    const details = make('details', 'hub-dialog-details');
    details.append(make('summary', '', '查看技术详情'), make('pre', '', content.detail));
    dialog.append(details);
  }
  const footer = make('footer', 'hub-dialog-actions');
  let settled = false;
  const finish = accepted => {
    if (settled) return;
    settled = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (item.trigger?.isConnected) item.trigger.focus({ preventScroll: true });
    state.active = null;
    item.resolve(accepted);
    presentNext(doc, state);
  };
  // 只剩二选一的确认框（用户主动发起的操作）：「取消」默认聚焦，ESC 等同取消。单按钮提示一律走 showHubAlert 的角落小提示。
  const cancel = make('button', 'hub-button', options.cancelLabel || '取消');
  cancel.type = 'button'; cancel.autofocus = true;
  cancel.addEventListener('click', () => finish(false)); footer.append(cancel);
  const accept = make('button', 'hub-button hub-button-primary' + (options.danger ? ' hub-button-danger' : ''), options.acceptLabel || '确认继续');
  accept.type = 'button';
  accept.addEventListener('click', () => finish(true)); footer.append(accept); dialog.append(footer);
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
  dialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); } });
  const dismiss = make('button', 'hub-decision-dismiss', '×');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', '关闭');
  dismiss.addEventListener('click', () => finish(false));
  dialog.append(dismiss);
  dialog.addEventListener('close', () => finish(false));
  doc.body.appendChild(dialog);
  try { dialog.showModal(); }
  catch (error) {
    console.error('[ui-feedback] could not present dialog:', error);
    finish(false);
  }
}
// 失败、报错类的提示才挂求助按钮；普通「请留意」信息不挂（正常使用时不打扰）。
function isErrorNotice(message, options = {}, content = {}) {
  if (options.assist === false) return false;
  if (options.assist === true || options.detail) return true;
  return /失败|错误|无法|出错|异常|公司模型暂时用不了|Error|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONN/i.test(String(message || '')) && content.icon !== 'lock';
}
// 2026-12-07：只有一个「知道了 / 确定」按钮、不需要用户决策的提示框全局禁止。所有单按钮提示改为右下角非模态小提示
// （有 ×、不抢焦点、不遮罩，12 秒自动消失；options.sticky 时常驻到手动关）。二选一、危险操作确认仍用 confirmHubAction。
// 报错类（isErrorNotice）沿用原来报错卡的能力，但画成小提示里的一行按钮：
//   已知问题的一键修复（如重启反代）做主按钮；原因与建议放进「查看技术详情」折叠的第一段；
//   「问问 Hub / 问问 Agent / 一键反馈」是安静的小按钮。按钮带 data-hub-err-act / data-hub-err-assist，
//   点击由 hub-error-card 的全局委托执行（与原报错卡同一条路）。有一键修复的提示常驻到手动关。
function showHubAlert(message, options = {}) {
  try {
    const content = noticeContent(message, options);
    const error = isErrorNotice(message, options, content);
    const key = 'hub-alert:' + JSON.stringify([String(message), options.title || '']);
    let assist = null;
    if (error) {
      const firstLine = String(message instanceof Error ? message.message : message).split(/\r?\n/)[0].slice(0, 120);
      // 已知问题按原文匹配：调用方另给了 detail 时原文也要带上（原来的报错卡只看 detail，会漏认）。
      const raw = String(message instanceof Error ? message.message : message);
      const ctx = { area: options.area || 'hub-alert', title: content.title === '操作未完成' ? firstLine : content.title,
        symptom: content.body, details: content.detail && !content.detail.includes(raw) ? content.detail + '\n\n' + raw : (content.detail || raw) };
      try { assist = require('./hub-error-card').noticeAssist(ctx); } catch (e) { console.warn('[ui-feedback] error assist unavailable:', e && e.message); }
    }
    const detail = content.detail;
    const sticky = options.sticky || !!(assist && assist.actions.length);
    showHubNotice({ ...options, key, title: content.title, text: content.body, detail, hints: assist ? assist.hints : [],
      errorActions: assist ? assist.actions : [], assists: assist ? assist.assists : [], assistAttrs: assist ? assist.attrs : null,
      knownIssue: assist ? assist.knownId : '',
      level: options.danger || error ? 'error' : (options.level || 'info'), timeoutMs: sticky ? 0 : (options.timeoutMs ?? (error ? 20000 : 12000)) });
  } catch (error) { console.error('[ui-feedback] notice unavailable:', message, error); }
  return Promise.resolve(true);
}
function confirmHubAction(message, options) { return requestDialog(message, { ...options, confirm: true }); }

// 非模态角落提示：不遮罩、不 focus()、不 inert，始终有 ×；同 key 去重；默认 12 秒自动消失（timeoutMs:0 常驻）。
// dismissKey 给了就多一个「不再提示」，持久记在 localStorage。
const NOTICE_MUTE_PREFIX = 'hub-notice-muted:';
function noticeMuted(dismissKey, storage) {
  if (!dismissKey) return false;
  try { return (storage || globalThis.localStorage)?.getItem(NOTICE_MUTE_PREFIX + dismissKey) === '1'; } catch { return false; }
}
function muteNotice(dismissKey, storage) {
  try { (storage || globalThis.localStorage)?.setItem(NOTICE_MUTE_PREFIX + dismissKey, '1'); } catch {}
}
function showHubNotice(options = {}) {
  const opts = typeof options === 'string' ? { text: options } : options;
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  if (!doc?.body) { console.warn('[ui-feedback] notice unavailable:', opts.title || '', opts.text || ''); return null; }
  if (noticeMuted(opts.dismissKey, opts.storage)) return null;
  const key = opts.key ? String(opts.key) : '';
  const existing = doc.getElementById('hub-notice-stack');
  if (key && existing) {
    const old = [...existing.children].find(el => el.dataset && el.dataset.noticeKey === key);
    if (old && old._hubNoticeClose) old._hubNoticeClose(true);
  }
  let stack = doc.getElementById('hub-notice-stack');
  if (!stack) {
    stack = doc.createElement('div'); stack.id = 'hub-notice-stack'; stack.className = 'hub-notice-stack';
    stack.setAttribute('aria-live', 'polite');
    doc.body.appendChild(stack);
  }
  const make = (tag, cls, text) => {
    const el = doc.createElement(tag); if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const card = make('section', 'hub-notice' + (opts.level ? ' hub-notice-' + opts.level : ''));
  card.setAttribute('role', opts.level === 'error' ? 'alert' : 'status');
  if (key) card.dataset.noticeKey = key;
  // 报错上下文挂在卡片上：一键修复 / 求助按钮被点时，hub-error-card 的全局委托按 closest('[data-hub-err-area]') 取现象与原文。
  if (opts.assistAttrs) for (const [k, v] of Object.entries(opts.assistAttrs)) if (v) card.dataset[k] = String(v);
  if (opts.knownIssue) card.dataset.knownIssue = String(opts.knownIssue);
  let timer = null, closed = false;
  const close = (replaced) => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    card.remove();
    if (!stack.children.length) stack.remove();
    if (!replaced && typeof opts.onClose === 'function') { try { opts.onClose(); } catch {} }
  };
  card._hubNoticeClose = close;
  // ESC 只在焦点落在卡片里时关闭：不全局拦 Esc（终端里 Esc 是中断 CLI 的键）。
  card.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
  const x = make('button', 'hub-notice-close', '×');
  x.type = 'button'; x.title = '关闭'; x.setAttribute('aria-label', '关闭提示');
  x.addEventListener('click', () => close());
  card.append(x);
  if (opts.title) card.append(make('strong', 'hub-notice-title', opts.title));
  if (opts.text) card.append(make('p', 'hub-notice-text', String(opts.text)));
  // 「查看技术详情」：先是原因与建议（标签和正文分开，可翻译），再是原始报错（等宽小字，不翻译）。
  const hints = Array.isArray(opts.hints) ? opts.hints.filter(h => h && h.text) : [];
  if (opts.detail || hints.length) {
    const details = make('details', 'hub-notice-details');
    details.append(make('summary', '', '查看技术详情'));
    for (const hint of hints) {
      const row = make('p', 'hub-notice-hint');
      if (hint.label) row.append(make('span', 'hub-notice-hint-label', hint.label));
      row.append(make('span', 'hub-notice-hint-text', String(hint.text)));
      details.append(row);
    }
    if (opts.detail) {
      const pre = make('pre', '', String(opts.detail)); pre.setAttribute('data-i18n-skip', '');
      details.append(pre);
    }
    card.append(details);
  }
  const actions = Array.isArray(opts.actions) ? opts.actions.filter(a => a && a.label) : [];
  const errorActions = Array.isArray(opts.errorActions) ? opts.errorActions.filter(a => a && a.act && a.label) : [];
  const assists = Array.isArray(opts.assists) ? opts.assists.filter(a => a && a.assist && a.label) : [];
  if (actions.length || errorActions.length || assists.length || opts.dismissKey) {
    const row = make('div', 'hub-notice-actions');
    for (const action of errorActions) {
      const btn = make('button', 'hub-button' + (action.primary ? ' hub-button-primary' : ''), action.label);
      btn.type = 'button'; btn.dataset.hubErrAct = action.act;
      row.append(btn);
    }
    for (const action of actions) {
      const btn = make('button', 'hub-button' + (action.primary ? ' hub-button-primary' : ''), action.label);
      btn.type = 'button';
      if (action.disabled) btn.disabled = true;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { if (typeof action.onClick === 'function') await action.onClick(); }
        catch (error) { console.error('[ui-feedback] notice action failed:', error); }
        if (action.keepOpen) btn.disabled = false; else close();
      });
      row.append(btn);
    }
    for (const item of assists) {
      const btn = make('button', 'hub-button hub-button-quiet hub-notice-assist', item.label);
      btn.type = 'button'; btn.dataset.hubErrAssist = item.assist;
      if (item.title) btn.title = item.title;
      if (item.disabled) btn.disabled = true;
      row.append(btn);
    }
    if (opts.dismissKey) {
      const mute = make('button', 'hub-button hub-button-quiet', opts.dismissLabel || '不再提示');
      mute.type = 'button';
      mute.addEventListener('click', () => { muteNotice(opts.dismissKey, opts.storage); close(); });
      row.append(mute);
    }
    card.append(row);
  }
  stack.appendChild(card);
  const timeoutMs = opts.timeoutMs == null ? 12000 : Number(opts.timeoutMs);
  if (timeoutMs > 0) {
    timer = setTimeout(() => close(), timeoutMs);
    // 鼠标停在卡片上时不让它跑掉。
    card.addEventListener('mouseenter', () => { if (timer) { clearTimeout(timer); timer = null; } });
    card.addEventListener('mouseleave', () => { if (!timer && !closed) timer = setTimeout(() => close(), Math.min(timeoutMs, 4000)); });
  }
  return { element: card, close: () => close() };
}
module.exports = { showHubAlert, confirmHubAction, noticeContent, isErrorNotice, showHubNotice, noticeMuted, muteNotice };
