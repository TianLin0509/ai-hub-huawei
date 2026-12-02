'use strict';
// 自动兜底策略：结构化进程启动失败或意外退出时怎么办。
//
// 设计：docs/design/structured-primary-pty-fallback.md 第 2.4 节。
//   - 第一次失败：立即重连 1 次（Claude resume / Codex thread/resume / agy session/load）；
//   - 同一会话 10 分钟内失败 2 次：自动接管到 PTY，原因写进状态行；之后该会话留在 PTY，
//     直到用户点「回到卡片」（reset）。
//   - 只按会话计数：不做全局冷却，不跨会话改道（全局冷却曾让 30 分钟内的新会话全被静默改道）。

const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURES = 2;

class FallbackPolicy {
  constructor({ windowMs = WINDOW_MS, maxFailures = MAX_FAILURES, now = Date.now } = {}) {
    this.windowMs = windowMs; this.maxFailures = maxFailures; this.now = now;
    this.failures = new Map(); // sessionId -> number[]（失败时刻）
    this.pinned = new Map();   // sessionId -> {reason, at}：已自动转到 PTY
  }

  /**
   * @returns {{action:'reconnect'|'takeover-pty'|'stay-pty', reason:string, attempt:number}}
   */
  onStructuredFailure(sessionId, reason = '结构化进程退出') {
    if (this.pinned.has(sessionId)) return { action: 'stay-pty', reason: this.pinned.get(sessionId).reason, attempt: 0 };
    const t = this.now();
    const list = (this.failures.get(sessionId) || []).filter(at => t - at < this.windowMs);
    list.push(t);
    this.failures.set(sessionId, list);
    if (list.length >= this.maxFailures) {
      this.pinned.set(sessionId, { reason, at: t });
      return { action: 'takeover-pty', reason, attempt: list.length };
    }
    return { action: 'reconnect', reason, attempt: list.length };
  }

  /** 重连成功不清计数：10 分钟窗口内再失败一次就转 PTY。 */
  onStructuredRecovered(_sessionId) {}

  isPinnedToPty(sessionId) { return this.pinned.has(sessionId); }
  pinReason(sessionId) { return this.pinned.get(sessionId)?.reason || null; }

  /** 用户点「回到卡片」：解除钉住并清计数。 */
  reset(sessionId) { this.pinned.delete(sessionId); this.failures.delete(sessionId); }
  forget(sessionId) { this.reset(sessionId); }
}

module.exports = { FallbackPolicy, WINDOW_MS, MAX_FAILURES };
