'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const D = require('./data');
const { whenText, bjDay } = require('../hub-pet/todo-parse');

const FILE = 'pet-reminders.json';
const MAX_PENDING = 50;
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
const RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_HOURLY_LIMIT = 5;
const ORDINARY_HOURLY_LIMIT = 20;
const SESSION_PENDING_LIMIT = 10;
const HOUR_MS = 60 * 60 * 1000;
// 桌宠待办卡片（2026-11-26）：不定时待办也存在这里。未完成的不定时待办存成 state='delivered' + todoOpen + untimed，
// at 记创建时刻、deliveredAt 同写——这样回退到旧版本时：文件照样能读（旧版要求 at 是数字），旧版也只认 pending 才提醒、
// 只认 pending 才列出，所以这些待办在旧版里既不弹也不丢，升级回来照常显示。不用 at=null：旧版会判整个文件损坏、停掉全部提醒。
const isOpen = item => item.state === 'pending' || (item.state === 'delivered' && item.todoOpen === true);
const SNOOZE_MAX_MS = 7 * 24 * HOUR_MS;
const DONE_SHOW = 20;
// 待办紧急程度（2026-12-04）：绿 / 黄 / 红三档，点圆点循环；旧待办没有这个字段，按绿灯显示。
const URGENCY = ['green', 'yellow', 'red'];

// ---------- 每日固定提醒（2026-12-04） ----------
// 规则存在同一个 pet-reminders.json 的 daily 数组里（旧版本只认 items，写回时会原样保留这个字段）。
// 到点时生成一条普通桌宠提醒（带 daily 标记），复用现有的桌宠气泡、桌面通知、「10 分钟后」和待办卡片。
// 时间按本机时区的墙上时刻算（和待办卡片一致，夏令时切换日也是「9:00 就是 9:00」）。
// Hub 关着时错过的：开机后只补最近一次，且只补 24 小时内的，标「错过」。
const DAILY_MAX = 20;
const DAILY_LATE_MS = 2 * 60 * 1000;      // 晚于原定时刻 2 分钟以上才送达（Hub 关着、电脑睡眠）算「错过」
const DAILY_CATCHUP_MS = 24 * HOUR_MS;
const WEEK_NAMES = '日一二三四五六';
function parseHM(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim());
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return { h: +m[1], m: +m[2], text: m[1].padStart(2, '0') + ':' + m[2] };
}
function cleanDays(days) {
  if (days === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  if (days === 'weekdays') return [1, 2, 3, 4, 5];
  if (!Array.isArray(days)) return [];
  return [...new Set(days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
}
function repeatText(days) {
  const key = days.join(',');
  if (key === '0,1,2,3,4,5,6') return '每天';
  if (key === '1,2,3,4,5') return '工作日';
  if (key === '0,6') return '周末';
  return '每周' + [1, 2, 3, 4, 5, 6, 0].filter(d => days.includes(d)).map(d => WEEK_NAMES[d]).join('、');
}
// 本机日历上 now 那天往前 back 天（负数是往后）的 h:m。
function wallAt(now, back, h, m) { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, h, m).getTime(); }
// 最近一次已到的时刻（≤ now），没有返回 null。
function dailyPrev(rule, now) {
  const t = parseHM(rule.time), days = cleanDays(rule.days);
  if (!t || !days.length) return null;
  for (let k = 0; k <= 7; k++) { const at = wallAt(now, k, t.h, t.m); if (at <= now && days.includes(new Date(at).getDay())) return at; }
  return null;
}
// 下一次（> now），没有返回 null。
function dailyNext(rule, now) {
  const t = parseHM(rule.time), days = cleanDays(rule.days);
  if (!t || !days.length) return null;
  for (let k = 0; k <= 8; k++) { const at = wallAt(now, -k, t.h, t.m); if (at > now && days.includes(new Date(at).getDay())) return at; }
  return null;
}
const validRule = rule => !!(rule && typeof rule.id === 'string' && rule.id && typeof rule.title === 'string' && rule.title && parseHM(rule.time) && cleanDays(rule.days).length);

class PetReminders {
  constructor(assistant) {
    this.a = assistant;
    this.timer = null;
    this.running = false;
    this.createdInProcess = new Set();
    this.setTimer = assistant.deps.reminderSetTimeout || setTimeout;
    this.clearTimer = assistant.deps.reminderClearTimeout || clearTimeout;
    this.a.bus.setReminderSource?.(this);
  }
  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.a.file(FILE), 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.items) || data.items.some(item => !item || typeof item.id !== 'string' || !item.id
        || typeof item.title !== 'string' || !Number.isFinite(item.at) || !['pending', 'acknowledged', 'cancelled', 'delivered'].includes(item.state)
        || item.deliveredAt != null && !Number.isFinite(item.deliveredAt))) throw new Error('不支持的提醒文件结构');
      data.daily = Array.isArray(data.daily) ? data.daily.filter(validRule) : [];
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, items: [], daily: [] };
      throw new Error('提醒文件读取失败，请修复或恢复 pet-reminders.json 后重试');
    }
  }
  warn() {
    if (this.warned) return;
    this.warned = true;
    (this.a.deps.logger || console).warn?.('[pet-reminder] 提醒文件不可用，已暂停后台提醒；请检查 pet-reminders.json');
  }
  write(data) { this.a.write(FILE, { ...data, items: data.items.filter(item => item.state === 'pending' || !Number.isFinite(item.completedAt) || item.completedAt >= this.a.now() - RETAIN_MS) }); }
  changed() { this.a.bus.emit?.('reminders-changed'); this.a.changed(); }
  view(item) { return { ...item, atDisplay: item.untimed ? '不定时' : D.displayTime(item.at) }; }
  list() { return this.read().items.filter(isOpen).sort((a, b) => a.at - b.at).map(item => this.view(item)); }
  notice(item) {
    return { id: item.id, kind: 'reminder', title: item.missed ? '错过的提醒：' + item.title : item.title,
      text: [item.missed ? `${item.daily ? '没能准时提醒' : 'Hub 关闭期间错过'}，原定 ${D.displayTime(item.at)}` : '', item.daily ? '每日提醒' : '', item.detail].filter(Boolean).join('\n'),
      sticky: item.sticky, at: item.deliveredAt, scheduledAt: item.at, detail: { reminderId: item.id }, sessionId: this.a.state().sessionId || null,
      chips: [{ id: 'done', label: item.daily ? '知道了' : '完成' }, { id: 'snooze10', label: '10 分钟后' }] };
  }
  notices() {
    try { return this.read().items.filter(item => item.state === 'pending' && !item.untimed && item.deliveredAt != null && item.at <= this.a.now()).map(item => this.notice(item)); }
    catch { this.warn(); return []; }
  }
  execute(args = {}, source = null) {
    // #517（2026-12-10）：助理记的待办要能过几天再问回来。list 列未完成的提醒和待办；includeDone 再带上 30 天内完成的（最多 30 条）。
    if (args.op === 'list') {
      if (args.includeDone !== true) return { reminders: this.list() };
      // 只算真正做完的（取消、删掉、每日提醒自动收起的都是 cancelled，不算）；按 30 天窗口读，不靠写文件时的清理（复审 P1-2）。
      const cutoff = this.a.now() - RETAIN_MS;
      const done = this.read().items.filter(item => !isOpen(item) && (item.state === 'acknowledged' || item.state === 'delivered') && Number.isFinite(item.completedAt) && item.completedAt >= cutoff)
        .sort((a, b) => b.completedAt - a.completedAt).slice(0, 30)
        .map(item => ({ ...this.view(item), detail: String(item.detail || '').slice(0, 200), completedAtDisplay: D.displayTime(item.completedAt) }));
      return { reminders: this.list(), done };
    }
    // 记一条不定时待办（不弹提醒）：和今天栏「我的待办」、桌宠待办卡片是同一份，完成前一直保留。
    if (args.op === 'todo') {
      if (String(args.at || '').trim()) throw new Error('带提醒时间请用 op=add；不定时待办不要传 at');
      if (args.detail !== undefined && (typeof args.detail !== 'string' || args.detail.length > 4000)) throw new Error('待办详情必须是最多 4000 字的文本');
      const todo = this.addTodo({ title: args.title, later: args.later === true, detail: args.detail || '' });
      return { todo, message: '已记到「我的待办」：助理页今天栏和桌宠待办卡片里都能看到，勾掉前一直保留；以后问起用 list 查。' };
    }
    if (args.op === 'cancel') {
      if (typeof args.id !== 'string' || !args.id) throw new Error('取消提醒需要 list 返回的 id');
      const data = this.read(), item = data.items.find(item => item.id === args.id);
      if (!item) throw new Error('找不到这条提醒');
      if (!isOpen(item)) return { cancelled: false, reminder: this.view(item), message: '这条提醒已完成或取消' };
      item.state = 'cancelled'; item.completedAt = this.a.now(); delete item.todoOpen;
      this.write(data); this.schedule(); this.changed();
      return { cancelled: true, reminder: this.view(item) };
    }
    if (args.op !== 'add') throw new Error('op 只能为 add、todo、list 或 cancel');
    if (typeof args.title !== 'string' || !args.title.trim() || [...args.title.trim()].length > 80 || /[\u0000-\u001f\u007f]/.test(args.title)) throw new Error('提醒标题不能为空、不能含控制字符，且最多 80 字');
    if (args.detail !== undefined && (typeof args.detail !== 'string' || args.detail.length > 4000)) throw new Error('提醒详情必须是最多 4000 字的文本');
    if (args.sticky !== undefined && typeof args.sticky !== 'boolean') throw new Error('sticky 必须是布尔值');
    const now = this.a.now();
    let at = now;
    if (args.at !== undefined) {
      if (typeof args.at !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(args.at)) throw new Error(`提醒时间请用${D.ZONE_WORD}时间 YYYY-MM-DDTHH:mm:ss，可带时区偏移`);
      at = D.timeValue(args.at, D.DISPLAY_ZONE).at;
      if (!Number.isFinite(at)) throw new Error('提醒时间无效，请核对日期和时区');
      if (at <= now) throw new Error('提醒时间已过去；立即提醒请省略 at');
    }
    const data = this.read();
    if (source) {
      const recent = data.items.filter(item => item.sourceSessionId && item.createdAt > now - HOUR_MS);
      if (recent.filter(item => item.sourceSessionId === source.id).length >= SESSION_HOURLY_LIMIT) throw new Error(`每个会话每小时最多创建 ${SESSION_HOURLY_LIMIT} 条提醒，请稍后重试`);
      if (recent.length >= ORDINARY_HOURLY_LIMIT) throw new Error(`全部普通会话每小时最多创建 ${ORDINARY_HOURLY_LIMIT} 条提醒，请稍后重试`);
      if (data.items.filter(item => item.sourceSessionId === source.id && item.state === 'pending').length >= SESSION_PENDING_LIMIT) throw new Error(`这个会话的未完成提醒已达 ${SESSION_PENDING_LIMIT} 条，请先确认一些提醒`);
      if ((args.detail || '').length + '\n\n来自会话：'.length + source.title.length > 4000) throw new Error('提醒详情加上来源会话说明后不能超过 4000 字');
    }
    if (data.items.filter(isOpen).length >= MAX_PENDING) throw new Error('未完成提醒已达 50 条，请先确认或取消一些提醒');
    const item = { id: 'pet-reminder:' + randomUUID(), title: args.title.trim(), detail: args.detail || '', at,
      sticky: args.sticky !== false, state: 'pending', createdAt: now, deliveredAt: null, missed: false };
    if (source) {
      item.sourceSessionId = source.id; item.sourceSessionTitle = source.title;
      item.detail = [item.detail, '来自会话：' + source.title].filter(Boolean).join('\n\n');
    }
    data.items.push(item); this.write(data); this.createdInProcess.add(item.id);
    this.tick();
    const petEnabled = this.a.deps.isPetEnabled?.() === true;
    const saved = this.read().items.find(row => row.id === item.id);
    return { reminder: this.view(saved), delivery: at > now ? 'scheduled' : saved.deliveredAt == null ? 'queued' : saved.state === 'delivered' ? 'desktop-only' : 'pet-and-desktop',
      message: at > now ? `已安排 ${D.displayTime(at)} 的提醒；${petEnabled ? '到时交给桌宠并发送桌面通知' : '桌宠未开启，到时只发送桌面通知'}`
        : saved.deliveredAt == null ? '提醒已保存，通知通道就绪后发送'
          : saved.state !== 'delivered' ? '已发送桌面通知，并交给桌宠保留在气泡或小圆点中，点击后确认' : '已发送桌面通知；桌宠未开启，未通过桌宠显示，本次提醒已完成' };
  }
  acknowledge(ids) {
    const wanted = new Set(ids), data = this.read(), completed = [];
    for (const item of data.items) if (wanted.has(item.id) && isOpen(item)) {
      item.state = 'acknowledged'; item.completedAt = this.a.now(); delete item.todoOpen; completed.push(item.id);
    }
    if (completed.length) { this.write(data); this.schedule(); this.changed(); }
    return completed;
  }
  // ---------- 桌宠待办卡片（2026-11-26） ----------
  // 用户在卡片里手建的一条：at 为毫秒或 null（不定时）；later 放进「稍后」。不受会话限额，受 50 条未完成上限。
  addTodo({ title, at = null, later = false, detail = '' } = {}) {
    const name = String(title || '').trim();
    if (!name || [...name].length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('待办不能为空、不能含控制字符，且最多 80 字');
    const now = this.a.now();
    if (at != null && (!Number.isFinite(at) || at <= now || at > now + 366 * 24 * HOUR_MS)) throw new Error('提醒时间要在现在之后、一年以内');
    const data = this.read();
    if (data.items.filter(isOpen).length >= MAX_PENDING) throw new Error('未完成的待办已有 50 条，先勾掉几条再记');
    const untimed = at == null;
    const item = { id: 'pet-reminder:' + randomUUID(), title: name, detail: String(detail || '').slice(0, 4000), at: untimed ? now : at, sticky: true, state: untimed ? 'delivered' : 'pending',
      createdAt: now, deliveredAt: untimed ? now : null, missed: false, todo: true };
    if (untimed) { item.untimed = true; item.todoOpen = true; }
    if (later && untimed) item.later = true;
    const group = this.groupOf(item, now), orders = data.items.filter(row => isOpen(row) && Number.isFinite(row.order) && this.groupOf(row, now) === group).map(row => row.order);
    if (orders.length) item.order = Math.min(...orders) - 1;   // 有人排过序的组：新记的放最上面
    data.items.push(item); this.write(data); this.createdInProcess.add(item.id);
    if (!untimed) this.schedule();
    this.changed();
    return this.view(item);
  }
  // 今天 / 稍后：定了时间的按北京日期分（今天及以前算今天）；不定时的看 later 标记。
  groupOf(item, now = this.a.now()) {
    if (item.untimed) return item.later ? 'later' : 'today';
    return bjDay(item.at) <= bjDay(now) ? 'today' : 'later';
  }
  todos() {
    const now = this.a.now(), items = this.read().items;
    const order = (a, b) => (Number.isFinite(a.order) ? a.order : Infinity) - (Number.isFinite(b.order) ? b.order : Infinity)
      || (a.untimed ? 1 : 0) - (b.untimed ? 1 : 0) || (a.untimed ? a.createdAt - b.createdAt : a.at - b.at);
    const row = item => ({ id: item.id, title: item.title, when: item.untimed ? '' : whenText(item.at, now), due: !item.untimed && item.at <= now,
      fromSession: !!item.sourceSessionId, daily: !!item.daily, missed: !!item.missed, urgency: URGENCY.includes(item.urgency) ? item.urgency : 'green', done: !isOpen(item) });
    const open = items.filter(isOpen);
    const done = items.filter(item => !isOpen(item) && (item.state === 'acknowledged' || item.state === 'delivered') && Number.isFinite(item.completedAt) && bjDay(item.completedAt) === bjDay(now))
      .sort((a, b) => b.completedAt - a.completedAt).slice(0, DONE_SHOW);
    return {
      today: open.filter(item => this.groupOf(item, now) === 'today').sort(order).map(row),
      later: open.filter(item => this.groupOf(item, now) === 'later').sort(order).map(row),
      done: done.map(row), max: MAX_PENDING,
    };
  }
  // op：done 完成 / reopen 恢复 / remove 删掉（记为取消）/ reorder 按 ids 的顺序重排 / urgency 紧急程度（level 不给就循环）。
  todoAction({ op, id, ids, level } = {}) {
    if (op === 'done') return this.acknowledge([String(id || '')]).length > 0;
    const data = this.read(), now = this.a.now();
    if (op === 'reorder') {
      if (!Array.isArray(ids) || !ids.length || ids.length > 200) return false;
      const byId = new Map(data.items.filter(isOpen).map(item => [item.id, item]));
      let n = 0;
      for (const key of ids) { const item = byId.get(String(key)); if (item) item.order = n++; }
      if (!n) return false;
      this.write(data); this.changed(); return true;
    }
    const item = data.items.find(row => row.id === String(id || ''));
    if (!item) return false;
    if (op === 'reopen') {
      if (isOpen(item) || (item.state !== 'acknowledged' && item.state !== 'delivered')) return false;
      if (data.items.filter(isOpen).length >= MAX_PENDING) throw new Error('未完成的待办已有 50 条，先勾掉几条再恢复');
      delete item.completedAt;
      // 还没到点的照常到点提醒；已经提醒过的（或本来就不定时的）改成不定时待办，免得桌宠再说一遍。
      if (!item.untimed && item.at > now) { item.state = 'pending'; item.deliveredAt = null; }
      else { item.state = 'delivered'; item.untimed = true; item.todoOpen = true; item.deliveredAt = item.deliveredAt ?? now; }
    } else if (op === 'urgency') {
      if (!isOpen(item)) return false;
      const cur = URGENCY.includes(item.urgency) ? item.urgency : 'green';
      const next = URGENCY.includes(level) ? level : URGENCY[(URGENCY.indexOf(cur) + 1) % URGENCY.length];
      if (next === 'green') delete item.urgency; else item.urgency = next;
      this.write(data); this.changed();
      return true;
    } else if (op === 'remove') {
      if (!isOpen(item)) return false;
      item.state = 'cancelled'; item.completedAt = now; delete item.todoOpen;
    } else return false;
    this.write(data); this.schedule(); this.changed();
    return true;
  }
  // 气泡上的「10 分钟后」：把这条推后，到时再说一次。
  snooze(id, ms = 10 * 60 * 1000) {
    const data = this.read(), now = this.a.now(), item = data.items.find(row => row.id === String(id || ''));
    if (!item || !isOpen(item) || !(ms >= 60 * 1000 && ms <= SNOOZE_MAX_MS)) return false;
    item.state = 'pending'; item.at = now + ms; item.deliveredAt = null; item.missed = false;
    delete item.untimed; delete item.later; delete item.todoOpen;
    this.write(data); this.schedule(); this.changed();
    return true;
  }
  // ---------- 每日固定提醒 ----------
  dailyView(rule, now = this.a.now()) {
    const days = cleanDays(rule.days), next = rule.enabled === false ? null : dailyNext(rule, now);
    return { id: rule.id, title: rule.title, time: rule.time, days, enabled: rule.enabled !== false, repeatText: repeatText(days), next, nextText: next ? (bjDay(next) === bjDay(now) ? '今天 ' : '') + whenText(next, now) : '' };
  }
  dailyList() { const now = this.a.now(); return { rules: this.read().daily.map(rule => this.dailyView(rule, now)), max: DAILY_MAX }; }
  // 新建或修改：{ id?, title, time 'HH:MM', days 'daily'|'weekdays'|[0..6], enabled? }。
  // 刚建好、改了时间或重新打开的规则，今天已经过去的那次不算错过（不会一保存就弹）。
  dailySave(input = {}) {
    const title = String(input.title || '').trim();
    if (!title || [...title].length > 80 || /[\u0000-\u001f\u007f]/.test(title)) throw new Error('提醒内容不能为空、不能换行，最多 80 字');
    const t = parseHM(input.time);
    if (!t) throw new Error('时间请写成 09:00 这样的格式');
    const days = cleanDays(input.days);
    if (!days.length) throw new Error('至少选一天');
    const data = this.read(), now = this.a.now();
    let rule = input.id ? data.daily.find(row => row.id === String(input.id)) : null;
    if (input.id && !rule) throw new Error('找不到这条每日提醒，可能已被删除');
    if (!rule) {
      if (data.daily.length >= DAILY_MAX) throw new Error(`每日提醒最多 ${DAILY_MAX} 条，先删掉几条再加`);
      rule = { id: 'pet-daily:' + randomUUID(), createdAt: now };
      data.daily.push(rule);
    }
    const enabled = input.enabled !== false;
    const retime = rule.time !== t.text || cleanDays(rule.days).join() !== days.join() || (rule.enabled === false && enabled);
    Object.assign(rule, { title, time: t.text, days, enabled, updatedAt: now });
    if (retime || !Number.isFinite(rule.lastAt)) rule.lastAt = dailyPrev(rule, now) ?? now;
    this.write(data); this.schedule(); this.changed();
    return this.dailyView(rule, now);
  }
  dailyToggle(id, enabled) {
    const rule = this.read().daily.find(row => row.id === String(id || ''));
    if (!rule) throw new Error('找不到这条每日提醒，可能已被删除');
    return this.dailySave({ ...rule, enabled: !!enabled });
  }
  dailyRemove(id) {
    const data = this.read(), n = data.daily.length;
    data.daily = data.daily.filter(row => row.id !== String(id || ''));
    if (data.daily.length === n) return false;
    this.write(data); this.schedule(); this.changed();
    return true;
  }
  // 到点的规则各生成一条提醒；同一规则上一次还没点「知道了」的自动收起，免得一天天堆在待办里。
  dueDaily(data, now, petEnabled) {
    const fired = [];
    for (const rule of data.daily) {
      if (rule.enabled === false) continue;
      const at = dailyPrev(rule, now);
      if (at == null || at <= (Number.isFinite(rule.lastAt) ? rule.lastAt : -Infinity)) continue;
      rule.lastAt = at;
      if (now - at > DAILY_CATCHUP_MS) continue;
      for (const old of data.items) if (old.daily === rule.id && isOpen(old)) { old.state = 'cancelled'; old.completedAt = now; delete old.todoOpen; fired.collapsed = true; }
      const item = { id: 'pet-reminder:' + randomUUID(), title: rule.title, detail: '', at, sticky: true, state: 'pending', createdAt: now,
        deliveredAt: now, missed: now - at > DAILY_LATE_MS, daily: rule.id };
      if (!petEnabled) { item.state = 'delivered'; item.completedAt = now; }
      data.items.push(item); fired.push(item);
    }
    return fired;
  }
  tick({ startup = false } = {}) {
    if (!this.running) return;
    try {
      const data = this.read(), now = this.a.now(), due = data.items.filter(item => item.state === 'pending' && item.deliveredAt == null && item.at <= now);
      const petEnabled = this.a.deps.isPetEnabled?.() === true;
      for (const item of due) {
        item.missed = startup && item.at < now && !this.createdInProcess.has(item.id); item.deliveredAt = now;
        if (!petEnabled) { item.state = 'delivered'; item.completedAt = now; }
      }
      const before = JSON.stringify(data.daily), daily = this.dueDaily(data, now, petEnabled);
      if (due.length || daily.length || JSON.stringify(data.daily) !== before) this.write(data);
      // 先让桌宠按存储收掉被自动收起的上一条（它可能还占着常驻气泡），新的一条才能冒泡而不是进小圆点。
      if (daily.collapsed) this.changed();
      for (const item of [...due, ...daily]) this.a.bus.publish(this.notice(item));
      this.schedule(); this.changed();
    } catch { this.warn(); }
  }
  schedule() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    if (!this.running) return;
    try {
      const data = this.read(), now = this.a.now();
      const next = Math.min(data.items.filter(item => item.state === 'pending' && item.deliveredAt == null).reduce((at, item) => Math.min(at, item.at), Infinity),
        ...data.daily.filter(rule => rule.enabled !== false).map(rule => dailyNext(rule, now) ?? Infinity));
      if (!Number.isFinite(next)) return;
      this.timer = this.setTimer(() => { this.timer = null; this.tick(); }, Math.max(1, Math.min(MAX_TIMER_MS, next - this.a.now())));
      this.timer?.unref?.();
    } catch { this.warn(); }
  }
  // 电脑醒来、解锁时补查一次：长定时器在睡眠期间可能不准，醒来立刻按当前时间核对。
  recheck() { if (this.running) this.tick(); }
  start() { if (this.running) return; this.running = true; this.tick({ startup: true }); }
  close() {
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    if (this.a.bus.reminderSource === this) this.a.bus.setReminderSource(null);
  }
}

module.exports = { PetReminders, dailyPrev, dailyNext, repeatText, URGENCY, DAILY_MAX, MAX_PENDING, MAX_TIMER_MS, RETAIN_MS, SESSION_HOURLY_LIMIT, ORDINARY_HOURLY_LIMIT, SESSION_PENDING_LIMIT };
