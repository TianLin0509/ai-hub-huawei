'use strict';

// 发送失败后的「重发」条（体验 6，2026-11-20）。
// 以前发送失败只弹一个几秒就消失的提示，原文虽然放回了输入框，用户常看不出「这条没发出去」，
// 还得自己再按回车。现在在输入框上方挂一条不会自己消失的提示：原因 + 「重发」+ 关闭。
// 「重发」不拼回车、不直接写终端，交回输入框自己的发送函数（session:send-prompt 提交闭环：
// 等 CLI 就绪、分块提交、语义确认），和用户手动按发送走完全同一条路。
//
// 两种失败分开说：
//   - 明确没发出（notSent）：按钮写「重发」；
//   - 送达未知（可能已部分写进终端）：按钮写「确认没收到，重发」，先提醒核对，避免重复提问。
//
// 同一会话可能先后有几条没发出（rsi-q 返工）：按会话存成列表，一次显示最早的一条并注明还有几条，逐条重发，
// 后来的不会顶掉先前的。「重发」把这条的原文交给 resend(text)，由输入框决定放回还是直接发，
// 不覆盖用户正在写的新草稿。原文在不在输入框里由 inputHas(text) 实时判断，提示照实说。

// store/key（可选）：按会话记住待重发的列表。切换会话、输入框重建后，新输入框照样挂出提示条。
const { reasonText } = require('../core/message-text');

// entry.help（可选，core/codeagent-send-stall.js）：{ text, primary, alt } —— 换一段说明、改主按钮文字，并亮出第二个按钮，点了交给 alt(text, entry)。
// 只跟踪本次提交，不保留原文，也不放进可重发列表。切换或拆分窗口后按会话重新画。
function createSendWaits(refresh) {
  const sessions = new Map();
  // 只存最近两次处理记录及最后一次被抑制的提交号，不存正文。
  const missed = new Map();
  function finish(key, id, status) {
    const pending = sessions.get(key);
    const state = pending?.get(id);
    if (status === 'confirmed' || status === 'delivered') {
      const recent = missed.get(key);
      const ids = recent?.ids;
      if (state || recent?.suppressed === id) missed.delete(key);
      else if (ids?.includes(id)) {
        const newer = ids.slice(ids.indexOf(id) + 1);
        if (newer.length) missed.set(key, { ids: newer });
        else missed.delete(key);
      }
    }
    if (!state) return;
    clearTimeout(state.timer);
    pending.delete(id);
    if (!pending.size) sessions.delete(key);
    if (state.visible) refresh(key);
  }
  function processed(key, id) {
    // 追发时前一轮也可能还在回答。可撤显示，但不能据此认定本条已处理。
    if (sessions.get(key)?.get(id)?.overlap) missed.delete(key);
    else missed.set(key, { ids: [...(missed.get(key)?.ids || []), id].slice(-2) });
    finish(key, id);
  }
  return {
    progress(key, at) {
      const pending = sessions.get(key);
      if (!pending || !Number.isFinite(at)) return;
      // 一次会话级信号只能解释一条提交。旧轮次和历史重绘不算新回答。
      const [id, state] = Array.from(pending).at(-1);
      if (at < state.sentAt || state.handled) return;
      state.handled = true;
      if (state.awaitingConfirmation) return processed(key, id);
      if (state.visible) { state.visible = false; refresh(key); }
    },
    start(key, id, startedAt = Date.now(), wasRunning = false) {
      const pending = sessions.get(key) || new Map();
      if (pending.has(id)) return pending.get(id).end;
      sessions.set(key, pending);
      const state = { visible: false, sentAt: Date.now(), overlap: wasRunning || pending.size > 0, awaitingConfirmation: false, end: result => {
        // 已确认、手动关闭或休眠后，迟到的结果不能重新挂回提示。
        if (sessions.get(key)?.get(id) !== state) return;
        if (result?.ok && result.sendStatus === 'stuck' && !result.notSent
            && !['confirmed', 'delivered'].includes(result.receipt?.status)) {
          if (state.handled) return processed(key, id);
          const recent = missed.get(key);
          if (recent?.ids.length === 2) {
            recent.suppressed = id;
            return finish(key, id);
          }
          state.awaitingConfirmation = true;
          if (state.visible) refresh(key);
          return;
        }
        missed.delete(key);
        finish(key, id);
      } };
      pending.set(id, state);
      state.timer = setTimeout(() => {
        // 最长展示两分钟。计时只撤显示，不判定发送结果。
        state.timer = setTimeout(() => {
          if (sessions.get(key)?.get(id) !== state) return;
          missed.delete(key);
          finish(key, id);
        }, 120000);
        if (state.handled) return;
        state.visible = true;
        refresh(key);
      }, 1000 - Math.min(1000, Math.max(0, Date.now() - startedAt)));
      return state.end;
    },
    awaitingConfirmation(key, id) {
      return sessions.get(key)?.get(id)?.awaitingConfirmation;
    },
    count(key) {
      let count = 0;
      for (const state of sessions.get(key)?.values() || []) if (state.visible) count++;
      return count;
    },
    visible(key) {
      const pending = sessions.get(key);
      if (pending) for (const [id, state] of pending) if (state.visible) return id;
      return null;
    },
    finish,
    drop(key) {
      missed.delete(key);
      const pending = sessions.get(key);
      if (!pending) return;
      for (const state of pending.values()) clearTimeout(state.timer);
      sessions.delete(key);
      refresh(key);
    },
  };
}

function createResendStrip(doc, host, { resend, alt: onAlt = null, inputHas = () => false, store = null, key = '', waits = null,
  openBackstage = null, foldToggle = null, onWarningChange = null } = {}) {
  const strip = doc.createElement('div');
  strip.className = 'composer-resend-strip';
  strip.hidden = true;
  strip.setAttribute('role', 'alert');
  const msg = doc.createElement('span');
  msg.className = 'composer-resend-msg';
  const retry = doc.createElement('button');
  retry.type = 'button';
  retry.className = 'composer-resend-btn';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'composer-resend-close';
  close.textContent = '×';
  close.setAttribute('aria-label', '关闭这条提示');
  const alt = doc.createElement('button');
  alt.type = 'button';
  alt.className = 'composer-resend-btn composer-resend-alt';
  alt.hidden = true;
  // 第二个按钮排在最后（视觉位置由样式定），已有调用方按 [msg, retry, close] 取子元素不受影响。
  strip.append(msg, retry, close, alt);
  host.append(strip);

  let entries = [];
  let blocked = false;
  const save = () => {
    if (!store || !key) return;
    if (entries.length) store.set(key, entries.map(entry => ({ ...entry }))); else store.delete(key);
  };
  const paint = () => {
    const entry = entries[0];
    if (foldToggle) {
      foldToggle.hidden = !entry || (!entry.folded && !blocked);
      if (!foldToggle.hidden) foldToggle.textContent = `待发送记录（${entries.length} 条）`;
      foldToggle.disabled = blocked;
      if (entry && (entry.folded || blocked)) { strip.hidden = true; return; }
    }
    if (!entry) {
      const id = waits?.visible(key);
      if (!id) { strip.hidden = true; return; }
      strip.setAttribute('role', 'status');
      strip.dataset.kind = 'sending';
      const count = waits.count(key);
      msg.title = msg.textContent = waits.awaitingConfirmation(key, id)
        ? count > 1 ? `还有 ${count} 条消息未确认，可能仍在处理，可先查看后台` : '还没收到确认，可能仍在处理，可先查看后台'
        : count > 1 ? `正在发送 ${count} 条消息，请勿重复提交。` : '正在发送，请勿重复提交。';
      retry.hidden = true;
      alt.hidden = !openBackstage;
      alt.textContent = alt.hidden ? '' : '查看后台';
      strip.hidden = false;
      return;
    }
    strip.setAttribute('role', 'alert');
    retry.hidden = false;
    const why = reasonText(require('../core/session-warning').warningText(entry.reason));
    const where = inputHas(entry.text) ? '原文已放回输入框' : '原文保存在这条提示里，点按钮直接发出（不动输入框里正在写的内容）';
    const more = entries.length > 1 ? `（还有 ${entries.length - 1} 条待处理）` : '';
    const help = entry.help && typeof entry.help === 'object' && entry.help.text ? entry.help : null;
    msg.textContent = help ? `${help.text}。${where}${more}`
      : entry.uncertain
        ? `这条消息可能没送到：${why}。${where}，请先到终端看一眼是否已收到${more}`
        : `消息没发出去：${why}。${where}${more}`;
    msg.title = msg.textContent; // 一行放不下时省略，悬停看全文
    retry.textContent = help?.primary || (entry.uncertain ? '确认没收到，重发'
      : why.includes('CodeAgent 两次都没收到这条消息') ? '重试' : '重发');
    alt.hidden = !(help?.alt && typeof onAlt === 'function');
    alt.textContent = alt.hidden ? '' : help.alt;
    strip.dataset.kind = entry.uncertain ? 'uncertain' : 'not-sent';
    strip.hidden = false;
  };
  // 发送失败和迟到的回执可能发生在两次界面刷新之间。显示变化时同步让其他提示收起或恢复。
  const render = () => {
    paint();
    onWarningChange?.(blocked || (!strip.hidden && strip.dataset.kind !== 'sending'));
  };
  foldToggle?.addEventListener('click', () => {
    if (blocked) return;
    for (const item of entries) delete item.folded;
    save(); render();
  });
  const removeFirst = () => {
    if (!entries.length) {
      const id = waits?.visible(key);
      if (id) waits.finish(key, id);
      return;
    }
    entries.shift(); save(); render();
  };
  close.addEventListener('click', removeFirst);
  // 焦点在条内时 ESC 等同 ×（只收起这一条，不重发）。
  strip.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || strip.hidden) return;
    event.preventDefault(); event.stopPropagation();
    removeFirst();
  });
  retry.addEventListener('click', () => {
    const entry = entries[0];
    if (!entry) return;
    if (typeof resend === 'function') resend(entry.text, entry);
    // 发送闭环可能已按原文消费了本条；只移除捕获的这一条，不能再 shift 下一条同文提交。
    const index = entries.indexOf(entry);
    if (index >= 0) { entries.splice(index, 1); save(); render(); }
  });

  // 第二个出路只是打开别的窗口，不代表这条已处理：条照旧挂着，原文还能在这里重发（复审 #183）。
  alt.addEventListener('click', () => {
    const entry = entries[0];
    if (!entry && !alt.hidden && waits?.visible(key)) { openBackstage?.(); return; }
    if (!entry || typeof onAlt !== 'function') return;
    onAlt(entry.text, entry);
  });

  const sameEntry = (a, b) => (a.submissionId && b.submissionId ? a.submissionId === b.submissionId : a.text === b.text);
  const api = {
    waitFor: (id, startedAt, wasRunning) => waits?.start(key, id, startedAt, wasRunning),
    show({ text, reason, uncertain = false, submissionId = '', help = null, folded = false } = {}) {
      const entry = { text: String(text || ''), reason, uncertain: !!uncertain, submissionId: String(submissionId || ''),
        ...(folded ? { folded: true } : {}),
        ...(help && typeof help === 'object' ? { help: { text: String(help.text || ''), primary: String(help.primary || ''), alt: String(help.alt || '') } } : {}) };
      if (!entry.text.trim()) return;
      entries = entries.filter(old => !sameEntry(old, entry));
      const hidden = entries.findIndex(old => old.folded);
      if (!folded && hidden >= 0) entries.splice(hidden, 0, entry);
      else entries.push(entry);
      save(); render();
    },
    // 继续对话时收起旧提示，原文仍可找回。只有确实收到回执才按编号移除。
    fold() {
      if (!foldToggle || !entries.length || entries[0].folded) return;
      for (const item of entries) item.folded = true;
      save(); render();
    },
    setBlocked(value) {
      if (!foldToggle || blocked === !!value) return;
      blocked = !!value;
      render();
    },
    // 全部收起（会话被清空等）。
    clear() { entries = []; save(); render(); },
    // 用户自己从输入框把这段原文发出去了：对应的那条不再挂着。
    forgetText(text) {
      const value = String(text || '').trim();
      const index = entries.findIndex(entry => entry.text.trim() === value);
      if (index >= 0) { entries.splice(index, 1); save(); render(); }
    },
    // 送达未知的那条后来收到了确认回执（或迟到执行）：已经送到，收起它，免得用户重复提问。
    clearIfSubmission(id) {
      if (!id) return;
      const next = entries.filter(entry => entry.submissionId !== String(id));
      if (next.length !== entries.length) { entries = next; save(); render(); }
    },
    refresh: render,
    isShown: () => !strip.hidden,
    count: () => entries.length,
    element: strip,
  };
  const saved = store && key ? store.get(key) : null;
  for (const entry of Array.isArray(saved) ? saved : saved ? [saved] : []) api.show(entry);
  if (!entries.length) render();
  return api;
}

// 没有挂着的输入框时（会话在后台）收到确认回执，也把记住的那条清掉。
function forgetConfirmed(store, key, id) {
  const saved = store && key ? store.get(key) : null;
  if (!saved || !id) return;
  const list = (Array.isArray(saved) ? saved : [saved]).filter(entry => entry.submissionId !== String(id));
  if (list.length) store.set(key, list); else store.delete(key);
}

// 会话在后台时追加一条待重发（输入框重建时 createResendStrip 会全部挂出来）。
function rememberPending(store, key, entry) {
  if (!store || !key || !String(entry?.text || '').trim()) return;
  const saved = store.get(key);
  const list = (Array.isArray(saved) ? saved : saved ? [saved] : [])
    .filter(old => !(entry.submissionId && old.submissionId ? old.submissionId === entry.submissionId : old.text === entry.text));
  list.push({ ...entry });
  store.set(key, list);
}

module.exports = { createSendWaits, createResendStrip, forgetConfirmed, rememberPending, reasonText };
