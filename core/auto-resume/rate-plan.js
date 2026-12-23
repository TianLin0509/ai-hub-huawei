'use strict';

// 消息送达不等于限流解除。同一后端、账号先试一个，等模型有实质进展。
const MIN = 60_000;
const WINDOW = 120 * MIN;
const { LEASE_TTL_MS } = require('./claims');
const DELAYS = [1, 2, 4, 8, 15];
const TOKEN_DELAYS = [5, 10, 15];
const STOP = '限流已持续约 2 小时，已停止自动尝试，可手动续跑';
function scope(session) {
  const kind = String(session.kind || '').replace(/-resume$/, '');
  const account = session.codeagentPoolAccount || session.codexProfile || session.claudeProfile || '';
  return kind + ':' + String(account);
}

class RatePlan {
  constructor({ now, random = Math.random, cards, onStop = () => {}, onReschedule }) {
    Object.assign(this, { now, random, cards, onStop, onReschedule });
    this.peers = new Set([this]);
    this.sent = new Map(); // 发出到下一轮真正结束之间，保留首次失败时间、次数、同组试探权
  }
  // 群聊和普通会话各自持久化、认领和发送，只共享同账号的试探顺序。
  fork(cards) {
    const plan = new RatePlan({ now: this.now, random: this.random, cards });
    plan.peers = this.peers;
    this.peers.add(plan);
    return plan;
  }
  *entriesOf(key) {
    for (const plan of this.peers) yield* plan[key].values();
  }
  // 本计划由调用方保存，跨计划改动需通知原持有者刷新倒计时和磁盘副本。
  notifyPeers(group) {
    for (const peer of this.peers) {
      if (peer !== this && peer.onReschedule && [...peer.cards.values()].some(c => c.rateGroup === group && c.autoAt)) {
        peer.onReschedule();
      }
    }
  }
  restore(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.id && row.start && row.at && row.at + WINDOW > this.now()) this.sent.set(row.id, row);
    }
  }
  expired(card) {
    if (card.cause !== 'rate' || !card.autoAt || this.now() < card.rateStart + WINDOW) return false;
    delete card.autoAt;
    card.autoOffCode = 'rate-timeout';
    card.reason = card.autoOffReason = card.tokenRate ? STOP + '（可能是当日额度已用完）' : STOP;
    try { this.onStop(card.sessionId, card.reason); } catch { /* 不因团队通知失败重发 */ }
    return true;
  }
  schedule(card, session, retryAt) {
    const id = card.sessionId;
    const prev = this.sent.get(id);
    const group = scope(session);
    const next = prev?.group === group ? prev.n + 1 : 1;
    this.sent.delete(id);
    card.rateStart = next > 1 ? prev.start : card.since;
    card.rateAttempt = next;
    card.rateGroup = group;
    const deadline = card.rateStart + WINDOW;
    const delays = card.tokenRate ? TOKEN_DELAYS : DELAYS;
    const due = retryAt || card.since + delays[Math.min(next, delays.length) - 1] * MIN;
    // 服务端给的时间是下界，随机量只往后加。过期计划也保留手动按钮。
    card.autoAt = Math.min(deadline, Math.max(this.now() + 1000, due) + Math.floor(this.random() * 5000));
    if (this.expired(card)) return;
    // 探测再次被限流，其他同组会话同样不能早于下一次探测。
    if (prev?.group === group) {
      for (const c of this.entriesOf('cards')) {
        if (c.rateGroup === group && c.autoAt) {
          delete c.rateReleased;
          c.autoAt = Math.min(c.rateStart + WINDOW, Math.max(c.autoAt, card.autoAt + 5000));
        }
      }
      this.notifyPeers(group);
    }
  }
  deferIfBusy(card) {
    if (card.rateReleased) return false;
    for (const row of this.entriesOf('sent')) {
      // 一次试探不占用整组超过发送租约。原会话仍保留认领和退避，不会自己再发一遍。
      if (row.group !== card.rateGroup || row.at + LEASE_TTL_MS <= this.now()) continue;
      card.autoAt = Math.min(card.rateStart + WINDOW, this.now() + 15_000);
      return true;
    }
    return false;
  }
  begin(card, token, pid) {
    const id = card.sessionId;
    this.sent.set(id, { id, pid, group: card.rateGroup, n: card.rateAttempt, start: card.rateStart,
      at: this.now(), since: card.since, token });
  }
  complete(id, at) {
    const row = this.sent.get(id);
    if (!row || !(at >= row.at)) return false;
    this.sent.delete(id);
    if ([...this.entriesOf('sent')].some(other => other.group === row.group && other.at > row.at)) return true;
    let due = this.now();
    const waiting = [...this.entriesOf('cards')].filter(c => c.rateGroup === row.group && c.autoAt && c.sessionId !== id);
    for (const c of waiting.sort((a, b) => a.autoAt - b.autoAt)) {
      due = Math.max(c.autoAt, due + 5000 + Math.floor(this.random() * 5000));
      c.autoAt = Math.min(c.rateStart + WINDOW, due);
      c.rateReleased = true;
    }
    this.notifyPeers(row.group);
    return true;
  }
}
module.exports = { RatePlan, WINDOW, scope };
