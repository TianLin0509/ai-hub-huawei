'use strict';
// 圆桌单测用的点击额度：公开版不带放行模块，单测在两版都要能跑。
// 与成员版原件逐字一致，由 unit-net-pass-click-budget.test.js 核对；改了原件要同步这里。
const CLICK_LIMITS = Object.freeze([{ windowMs: 60000, max: 10 }, { windowMs: 30 * 60000, max: 15 }]);
class ClickBudget {
  constructor({ limits = CLICK_LIMITS, now } = {}) { this.limits = limits; this.now = now || (() => Date.now()); this.clicks = []; this.pending = new Map(); this.tail = null; }
  prune() { const keep = Math.max(...this.limits.map(l => l.windowMs)); const t = this.now(); this.clicks = this.clicks.filter(at => t - at < keep); }
  // 现在还能不能再点一次；不能时给出最早什么时候能点。
  check() {
    this.prune();
    const t = this.now();
    let until = 0;
    for (const l of this.limits) {
      const inWin = this.clicks.filter(at => t - at < l.windowMs);
      if (inWin.length >= l.max) until = Math.max(until, inWin[inWin.length - l.max] + l.windowMs);
    }
    return until ? { ok: false, until } : { ok: true, until: null };
  }
  take() { const at = this.now(); this.clicks.push(at); return at; }
  // 这次开了放行页但没点到按钮：把占的那一格还回去。额度只算真正点下去的次数。
  refund(at) { const i = this.clicks.lastIndexOf(at); if (i >= 0) this.clicks.splice(i, 1); }
  used(windowMs) { const t = this.now(); return this.clicks.filter(at => t - at < windowMs).length; }
  status() { const c = this.check(); return { limits: this.limits.map(l => ({ ...l, used: this.used(l.windowMs) })), blockedUntil: c.until }; }
  // 互斥：同一时刻只开一个放行窗口。同一台主机、同一种请求（key 相同）正在放行时直接共用那次结果；
  // 别的主机排在后面，等前一个结束再自己放行（审查 2026-11-08：两台主机不能共用一个结果）。
  exclusive(fn, key = '') {
    this.pending = this.pending || new Map();
    if (this.pending.has(key)) return this.pending.get(key).then(r => ({ ...r, shared: true }));
    const prev = this.tail || Promise.resolve();
    const run = prev.catch(() => {}).then(fn)
      .finally(() => { if (this.pending.get(key) === run) this.pending.delete(key); if (this.tail === run) this.tail = null; });
    this.pending.set(key, run);
    this.tail = run;
    return run;
  }

}
module.exports = { ClickBudget, sharedBudget: new ClickBudget() };
