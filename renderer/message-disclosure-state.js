'use strict';

// Reading state belongs to the source message, not the current DOM position.
const choices = new Map();
// 长消息折叠与团队消息的一行折叠（来源 af253ce0）：用户点开过的，卡片整张重画后仍保持展开。
// #160 已发消息里的长引用收起开关同样记住（一条消息可有多段引用，按 data-fold-index 区分）。
const FOLDS = 'details.conversation-long-message, details.team-notice-fold, details.conversation-quote-toggle';
const boundDocuments = new WeakSet();
function key(details) {
  const card = details.closest?.('[data-turn-id], [data-gc-msg-id]');
  if (!card) return null;
  const message = details.closest('[data-message-id]');
  return JSON.stringify([card.dataset.sessionId || card.dataset.sourceSid || '',
    card.dataset.turnId || card.dataset.gcMsgId, message?.dataset.messageId || '', details.className + (details.dataset?.foldIndex ? '#' + details.dataset.foldIndex : '')]);
}
function restore(card) {
  const doc = card?.ownerDocument;
  if (!doc) return;
  if (!boundDocuments.has(doc)) {
    boundDocuments.add(doc);
    // Record the explicit action before a synchronous live patch can replace it.
    // Programmatic `open` restoration must never overwrite the user's choice.
    doc.addEventListener('click', event => {
      // summary 里另有用途的按钮（精要折叠的「以后都展开」）不算用户展开或收起了这一条。
      if (event.target.closest?.('[data-disclosure-skip]')) return;
      const summary = event.target.closest?.('summary');
      const details = summary?.parentElement;
      if (!details?.matches(FOLDS)) return;
      const id = key(details);
      if (id) choices.set(id, !details.open);
    }, true);
  }
  for (const details of card.querySelectorAll(FOLDS)) {
    const id = key(details);
    if (choices.has(id)) details.open = choices.get(id);
  }
}
// 精要折叠切换「以后都展开」/「恢复折叠」时，以前单条的记录作废。
function forgetBriefDetails() { for (const id of [...choices.keys()]) if (id && id.includes('brief-detail')) choices.delete(id); }
// 用户亲手点过的展开/收起；没点过返回 undefined（相邻消息分组展开时据此决定单条是否摊开）。
function choice(details) { const id = key(details); return id && choices.has(id) ? choices.get(id) : undefined; }
// 乐观卡转正（pending-user-… → 真实 turn id）：把用户在乐观卡上点过的展开/收起带到真卡上。
function carry(card, nextTurnId) {
  if (!card?.querySelectorAll || !nextTurnId) return;
  for (const details of card.querySelectorAll(FOLDS)) {
    const id = key(details);
    if (!id || !choices.has(id)) continue;
    const parts = JSON.parse(id); parts[1] = String(nextTurnId);
    choices.set(JSON.stringify(parts), choices.get(id));
  }
}
module.exports = { forgetBriefDetails, key, restore, choice, carry };
