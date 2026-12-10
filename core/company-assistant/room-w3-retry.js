'use strict';
// 会议室「登录 w3 并重试」（2026-12-06，设计 v2 §4.6 + 复审 Codex ③）。
// 预订因 HUB-H 的 w3 登录失效没成功（组件报：用的是共享资料、真停在登录页）时，用户点一下：HUB-H 打开 w3 登录小窗，
// 登上后自动重试一次预订。只重放一次，且必须和失败那次是「同一件事」：
//   - 绑定失败那条历史记录（idOf）、目标日期、当时的抢订规则快照（签名）；
//   - 重放前逐项核对：没过期（10 分钟）、目标日期没变（没跨过午夜 / 没改提前天数）、规则与共享资料代际没变、这一天还没订到、
//     失败之后没有更新的预订记录（用户自己又跑过就不重放）、组件空闲；任一不符就放弃并说明原因；
//   - 先落盘「已派出」再发命令，回执丢了也不会再发第二次（与离线补抢同一做法）；
//   - 守护在跑：先内部暂停，重试结束后照原样恢复。
// 失败发生在打开页面 / 登录阶段（LoginRequired），还没提交过，不会重复订。
const { createHash } = require('node:crypto');
const S = require('./room-schedule');

const EXPIRE_MS = 10 * 60000;
const BOOKING_MAX_MS = 10 * 60000;
const idOf = r => createHash('sha256').update(JSON.stringify(r)).digest('hex');
const success = r => /成功|已预订|已预定|抢到/.test(String(r?.状态 || ''));
const loginFailure = r => r?.状态 === '错误' && /登录失效|登录过期|登录页/.test(String(r?.备注 || ''));
const RULE_KEYS = ['主题', '开始时间', '时长小时', '时长分钟', '优先会议室', '抢订日', '地域', '分日时段'];
function helperRules(helper) {
  if (!helper?.rules) return null;
  return { ...helper.rules, 地域: helper.preferences?.地域 ?? helper.rules.地域 };
}

function ruleSig(rules) {
  const pick = {};
  for (const k of RULE_KEYS) if (rules?.[k] !== undefined) pick[k] = rules[k];
  return createHash('sha256').update(JSON.stringify(pick)).digest('hex').slice(0, 16);
}
// 现在点「立即抢」会订哪一天：今天放号时刻 + 提前天数（与组件 hub_control 的 once 口径一致）。
function currentTarget(schedule, now) {
  const d = new Date(now), [h, m, sec] = String(schedule?.openTime || '12:00:00').split(':').map(Number);
  const open = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h || 0, m || 0, sec || 0).getTime();
  return S.targetDateFor(open, schedule?.advanceDays);
}

class RoomW3Retry {
  constructor(rooms) { this.rooms = rooms; }
  task() { return this.rooms.a.state().roomW3Retry || null; }
  save(t) { this.rooms.a.saveState({ roomW3Retry: t }); }
  active() { const t = this.task(); return !!(t && (t.phase !== 'done' || t.resume)); }
  // 组件只为最近的手动预订、且确知没进写阶段的失败发出快照。缺少快照的组件只提供登录。
  eligible(history, helper, now) {
    if (!(helper && helper.loginProfileKind === 'shared' && helper.loginReason === 'password-page')) return null;
    const last = history.at(-1);
    if (!last || !loginFailure(last)) return null;
    const attempt = helper.sharedManualRetry;
    if (!attempt?.record || idOf(attempt.record) !== idOf(last) || !Number.isInteger(attempt.generation) || attempt.generation !== helper.sharedGeneration) return null;
    if (!attempt.rules || !helper.rules || ruleSig(attempt.rules) !== ruleSig(helperRules(helper))) return null;
    if (this.task()?.failedId === idOf(last) && this.task().phase === 'done') return null;
    const at = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(last.时间戳 || '') ? new Date(last.时间戳.replace(' ', 'T')).getTime() : NaN;
    if (!Number.isFinite(at) || now - at > EXPIRE_MS || at > now + 1000) return null;
    if (history.some(r => r.日期 === last.日期 && success(r))) return null;
    return last;
  }
  // 用户点了按钮：记下要重试的那件事（不满足条件就不记，只登录）。返回是否会自动重试。
  arm(history, helper, now) {
    const last = this.eligible(history, helper, now);
    if (!last) return false;
    const target = currentTarget(this.rooms.status().schedule, now);
    if (last.日期 !== target) return false;
    const t = this.task();
    if (t && t.phase !== 'done' && t.failedId === idOf(last)) return true;
    const failedAt = new Date(last.时间戳.replace(' ', 'T')).getTime();
    this.save({ failedId: idOf(last), target, sig: ruleSig(helperRules(helper)), generation: helper.sharedGeneration,
      at: now, expiresAt: failedAt + EXPIRE_MS, phase: 'login', resume: false, result: '' });
    return true;
  }
  cancel(result = '已取消自动重试') {
    const t = this.task();
    if (t && (t.phase === 'login' || t.phase === 'check')) this.save({ ...t, phase: 'done', result });
  }
  summary() {
    const t = this.task();
    if (!t) return null;
    return { phase: t.phase, result: t.result || '', target: t.target, at: t.at };
  }
  // 每拍巡检调用。loginOk：w3 登录中心此刻是否已登录（且确认时间晚于点按钮的时刻）。
  async tick(history, live, now, { loginOk = false, rules = null, generation = null, paused = false } = {}) {
    const t = this.task();
    if (!t) return;
    const done = result => { t.phase = 'done'; t.result = result; this.save(t); };
    if (t.phase === 'done') {
      if (t.resume && live.connected && !live.running) {
        t.resume = false; this.save(t);
        if (this.rooms.settings().enabled) await this.rooms.command('start', {}, { internal: true }).catch(() => {});
      } else if (t.resume && !this.rooms.settings().enabled) { t.resume = false; this.save(t); }
      return;
    }
    if (t.phase === 'booking') {
      const after = history.filter(r => idOf(r) !== t.failedId && r.日期 === t.target).at(-1);
      const idx = history.findIndex(r => idOf(r) === t.failedId);
      const newer = after && idx >= 0 && history.indexOf(after) > idx;
      if (newer && idOf(after) !== t.beforeId) return done(`重试结果：${after.状态}${after.备注 ? '（' + after.备注 + '）' : ''}`);
      if (now - (t.sentAt || 0) > BOOKING_MAX_MS && !live.running) return done('重试结果尚未确认，请查看历史');
      return;
    }
    if (paused) return done('已退出 w3 登录，已取消自动重试');
    if (!Number.isInteger(t.generation) || generation !== t.generation) return done('共享登录资料已变，没有自动重试');
    if (now > t.expiresAt) return done('登录 w3 用时过长，没有自动重试；需要时再点一次「立即抢」');
    if (t.phase === 'login') {
      if (!loginOk) return;
      t.phase = 'check'; this.save(t);
    }
    // 逐项核对是不是「同一件事」（复审 Codex ③）。
    if (currentTarget(live.schedule, now) !== t.target) return done('目标日期已变（跨过了午夜或改了提前天数），没有自动重试');
    if (!rules || ruleSig(rules) !== t.sig) return done('抢订规则已修改或无法确认，没有自动重试');
    if (history.some(r => r.日期 === t.target && success(r))) return done('这一天已订到，无需重试');
    const idx = history.findIndex(r => idOf(r) === t.failedId);
    if (idx < 0 || idx !== history.length - 1) return done('失败之后已经又预订过一次或原记录失效，没有自动重试');
    if (live.loginBusy || live.controlBusy || this.rooms.loginBusyHere?.()) return;
    if (live.running && live.mode !== 'daemon') return; // 正在抢订 / 测试：等它结束
    if (live.running) {
      t.resume = !!this.rooms.settings().enabled; this.save(t);
      await this.rooms.command('pause', {}, { internal: true });
      return;
    }
    // 派出前再读一次，免得巡检间隙里刚好订到。
    const fresh = this.rooms.readHistory();
    if (fresh.some(r => r.日期 === t.target && success(r))) return done('这一天已订到，无需重试');
    if (!fresh.length || idOf(fresh.at(-1)) !== t.failedId) return done('失败之后已有新记录，没有自动重试');
    this.rooms.checkSchedule('once');
    t.phase = 'booking'; t.sentAt = now; t.beforeId = fresh.length ? idOf(fresh.at(-1)) : ''; t.result = '登录 w3 后正在重试预订'; this.save(t);
    // 先落盘再派出：回执丢了也不会再发第二次。
    const snapshot = { target: t.target, generation: t.generation, rules: Object.fromEntries(RULE_KEYS.filter(k => rules[k] !== undefined).map(k => [k, rules[k]])) };
    try { await this.rooms.command('once', { w3Retry: snapshot }, { user: true, internal: true }); }
    catch { done('重试结果尚未确认，请查看历史'); }
  }
}

module.exports = { RoomW3Retry, helperRules, ruleSig, currentTarget, idOf, EXPIRE_MS };
