'use strict';
// 助理桌宠的纯逻辑（2026-10-16 用户选定设计稿 D:\AI-Artifacts\20261016-助理桌宠设计-claude1.html）。
// 这里只决定「现在摆什么姿态」「这句话说不说、什么时候收」，不碰窗口和动画，方便单测。
// 姿态优先级借鉴 WorkMate 的 PetStateMachine：全屏躲边 > 按消息情绪开口 > 助理干活敲键盘 > 打盹 > 有点累 > 待机。

const { pickLine } = require('./talk');
const { hourOf: shanghaiHour } = require('../self-distill/stats');

const POSES = Object.freeze(['idle', 'typing', 'happy', 'sleep', 'peek', 'tired']);
const MODES = Object.freeze(['lively', 'gentle', 'quiet']);
const ROLES = Object.freeze([
  { id: '01-cat', name: '小猫' },
  { id: '03-penguin', name: '企鹅' },
  { id: '05-rabbit', name: '兔子' },
  { id: '07-shiba', name: '柴犬' },
  { id: '09-hamster', name: '仓鼠' },
  { id: '11-cockatiel', name: '玄凤' },
  // 拟人形象（2026-11-18 r49b）：包里带形象来源与授权全文，设置页卡片上可点开看。
  // 2026-12-11 三期：鲸鱼娘随程序自带并做新装默认形象；其余在线下载，补全动作，新增 Gemini / Kimi / GLM / Grok，显示名去掉「娘」字。
  { id: '19-whale-maid', name: '鲸鱼娘' },
  { id: '21-claude-girl', name: 'Claude' },
  { id: '23-gpt-girl', name: 'GPT' },
  { id: '25-gemini', name: 'Gemini' },
  { id: '27-kimi', name: 'Kimi' },
  { id: '29-glm', name: 'GLM' },
  { id: '31-grok', name: 'Grok' },
]);

const SHOW_MS = 8000;           // 气泡停留 8 秒后收成小圆点
const MAX_PER_HOUR = 3;         // 每小时主动开口最多 3 次
const IDLE_SLEEP_SEC = 600;     // 10 分钟没操作就打盹
const NIGHT_FROM = 19;          // 19:00 后打盹
const NIGHT_UNTIL = 7;
const NIGHT_IDLE_SLEEP_SEC = 120; // 夜里还在操作电脑就陪着不睡，停手 2 分钟才打盹（2026-11-12：加班到深夜时桌宠整晚在睡，提醒都说不出来）
const PETTED_AWAKE_MS = 60000;  // 夜里被点一下，醒一分钟
const SIT_LONG_MS = 90 * 60000; // 活泼档：连续坐 90 分钟提醒起来走走
const AWAY_BACK_SEC = 1800;     // 活泼档：离开 30 分钟回来打个招呼
// 通知卡片（2026-11-09）：开着桌宠时，会话完成、联动消息、助理提醒等原来弹在右下角的通知卡，改由桌宠举着卡片说。
// 停留时间和原通知卡一致；鼠标停在卡片上时不收。
const NOTIFY_SHOW_MS = 9000;
// 按字数给够读的时间（2026-12-05 桌宠专项）：短句照旧 8 / 9 秒；长句按每字 150 毫秒（约每秒 6–7 字）加 2.5 秒起步，
// 最多给到基准的两倍。原来一律 8 秒，三行的长提醒还没读完就收进小圆点了。
function readMs(item, base) {
  const n = (String((item && item.title) || '') + String((item && item.text) || '')).replace(/\s+/g, '').length;
  return Math.min(base * 2, Math.max(base, 2500 + n * 150));
}

// 右键菜单里交给助理办的事。prompt 是发给助理页的默认问题，助理页可以按 action 换成自己的流程。
const ASSISTANT_ACTIONS = Object.freeze([
  { action: 'meetings-today', label: '今天的会', prompt: '今天有哪些会？按时间列出来，标出需要我提前准备的。' },
  { action: 'meeting-prep', label: '下午会前准备', prompt: '帮我准备下午的会：每个会的材料要点、上次讨论到哪、我该问什么。' },
  { action: 'awaiting-reply', label: '谁在等我回', prompt: '谁在等我回复？按等待时间从长到短排。' },
  { action: 'group-summary', label: '汇总某个群', prompt: '帮我汇总一个群今天的讨论。' },
  { action: 'mail-triage', label: '未读邮件分拣', prompt: '把未读邮件分拣一下：要我处理的、知会我的、可以忽略的。' },
  { action: 'weekly-report', label: '起草周报', prompt: '根据本周的会、邮件和群消息起草一份周报。' },
]);

function localDateKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function isNight(ms) {
  const h = new Date(ms).getHours();
  return h >= NIGHT_FROM || h < NIGHT_UNTIL;
}

// 作息像主人（2026-11-28 蒸馏自己）：habits.hours 是本人每小时发消息数。某小时不到峰值的 1/5 算「主人通常不在」，
// 这时桌宠和以前的夜里一样，停手 2 分钟就打盹；主人常在的时段（哪怕是深夜）陪着不睡。没有作息（没勾应用到桌宠）时用固定的夜里。
const OWNER_AWAY_RATIO = 0.2;
function ownerAway(ms, habits) {
  const hours = habits && Array.isArray(habits.hours) && habits.hours.length === 24 ? habits.hours.map(n => Math.max(0, Number(n) || 0)) : null;
  const max = hours ? Math.max(...hours) : 0;
  if (!hours || !(max > 0)) return isNight(ms);
  // 作息表是按上海时间统计的钟点，这里也按上海时间取，和蒸馏口径一致。
  return hours[shanghaiHour(ms)] < max * OWNER_AWAY_RATIO;
}

// 实时工作状态联动（2026-12-09）：检测到外部正在写代码 / 做 PPT / 写文档 / 查资料时，桌宠陪着敲键盘；右键菜单提供常用 8 种快捷状态。
const LIVE_WORK_STATUSES = Object.freeze(['coding', 'working', 'ppt', 'writing', 'research', 'discuss']);
const LIVE_MENU_STATUSES = Object.freeze([
  { id: 'coding', label: '写代码', img: 'coding' },
  { id: 'meeting', label: '开会中', img: 'meeting' },
  { id: 'ppt', label: '做PPT', img: 'ppt' },
  { id: 'writing', label: '写文档', img: 'writing' },
  { id: 'focus', label: '专注中', img: 'focus' },
  { id: 'coffee', label: '喝咖啡', img: 'coffee' },
  { id: 'lunch', label: '干饭中', img: 'lunch' },
  { id: 'sleep', label: '小憩中', img: 'sleep' },
]);
// 2026-12-10：社区广场和自动识别还会给出菜单 8 项以外的状态（查资料、短暂休整、搬砖……），
// 桌宠菜单「状态：X」一行要能如实显示，不退回成「自动识别」。有道具图的带图，没有的用默认小图标。
const LIVE_STATUS_LABELS = Object.freeze({
  working: { label: '搬砖中' }, research: { label: '查资料', img: 'research' }, discuss: { label: '讨论中' },
  stretch: { label: '伸懒腰' }, recharge: { label: '短暂休整', img: 'recharge' }, offwork: { label: '准备下班' }, idle: { label: '空闲' },
});

// 桌宠看到的实时状态（2026-12-11 Issue #1019「一直显示干活中，明明没有会话在跑」）。
// 自动识别里有两类「干活」不是真在干活：人在电脑前、没认出前台软件时的兜底「working」（source=active），
// 以及会话最近 3 分钟动过的余温（source=recent，会话其实已答完、被关掉或崩了）。桌宠只认真信号：
// 手动选的、前台软件认出来的、助理在跑的、会话此刻真在跑的（source=session）照常；余温和兜底一律不算。
// 不算时整个状态对桌宠不可见（不敲键盘、不冒「干活中」）；广场上分享的状态不受影响。没带来源的（旧数据、调试覆盖）按原样。
function petLiveView(live) {
  if (!live || !live.status) return null;
  if (live.manual || !LIVE_WORK_STATUSES.includes(live.status)) return live;
  if (live.source === 'active' || live.source === 'recent') return null;
  return live;
}

// 会话条目已经不在干活了（复审 P1-1）：进程已确认退出（confirmedExit）、正在关闭或休眠（closeRequestedAt / suspendRequestedAt / suspending），
// 或状态是退出、出错、休眠、关闭。这时回合标记（agentTurnActive）可能没被收尾钩子收掉，不能再算在跑。
function sessionGone(s) {
  if (!s) return true;
  if (s.exited || s.confirmedExit || s.closeRequestedAt || s.suspendRequestedAt) return true;
  return /^(exited|error|dormant|closed|suspending)$/.test(String((s.info && s.info.status) || ''));
}
// 桌宠、助理忙碌、社区实时状态共用的「这个会话此刻真在跑」：没走、不在等用户确认，且回合在途（终端钩子或卡片会话自报）。
function sessionWorking(s, { needsInput = false } = {}) {
  if (sessionGone(s) || needsInput) return false;
  let liteBusy = false;
  try { liteBusy = typeof s.pty?.turnInFlight === 'function' && s.pty.turnInFlight() === true; } catch (_) { liteBusy = false; }
  return !!(s.agentTurnActive || liteBusy);
}

// ctx：{ now, fullscreen, speaking, speakingTone, speakingKind, assistantBusy, sessionsBusy, workActive, liveSleep, idleSec, quotaLow, pettedAt, habits }
// sessionsBusy（2026-11-09）：有会话正在跑时桌宠陪着敲键盘，看一眼就知道活还没干完。
function decidePose(ctx = {}) {
  const now = Number(ctx.now) || Date.now();
  if (ctx.fullscreen) return 'peek';
  if (ctx.speaking) {
    if (ctx.speakingTone === 'bad') return 'tired';
    // 只为完成类好消息欢呼；等回复、到点提醒、新版本和闲聊都平静地说。
    return ['session', 'web', 'answer', 'growth'].includes(ctx.speakingKind) ? 'happy' : 'idle';
  }
  if (ctx.liveSleep) return 'sleep';
  if (ctx.assistantBusy || Number(ctx.sessionsBusy) > 0 || ctx.workActive) return 'typing';
  const petted = Number(ctx.pettedAt) > 0 && now - Number(ctx.pettedAt) < PETTED_AWAKE_MS;
  const idle = Number(ctx.idleSec) || 0;
  if (idle >= IDLE_SLEEP_SEC || (ownerAway(now, ctx.habits) && !petted && idle >= NIGHT_IDLE_SLEEP_SEC)) return 'sleep';
  if (ctx.quotaLow) return 'tired';
  return 'idle';
}

// 硬门禁：命中时连正在显示的气泡也撤下（安静档、安静一小时、今天静音、全屏、开会）。
const HARD_GATES = new Set(['quiet-mode', 'quiet-hour', 'silent-today', 'focus', 'fullscreen', 'meeting', 'notification-mode', 'minor']);

// 专注 25 分钟（2026-12-05）：和「安静一小时」一样不闲聊、普通通知只进小圆点；要紧的照常说——
// 等你确认的会话、到点提醒（桌宠的和助理的），以及对用户刚点的东西的回应。
const FOCUS_PASS_KINDS = new Set(['session-wait', 'reminder', 'hub-reminder']);
const focusPasses = item => !!(item && (item.ack === true || FOCUS_PASS_KINDS.has(item.kind)));

// 现在能不能开口；不能就只亮小圆点。返回 { ok, reason }。
// settings：{ mode, quietUntil, focusUntil, silentDate }；ctx：{ now, pose, fullscreen }
function speakGate(settings = {}, ctx = {}, spokenAt = [], item = null) {
  const now = Number(ctx.now) || Date.now();
  // 用户刚点完、当面回他的一句（direct，如切到「只在提醒时出现」时说去哪改回来）：人就在电脑前，安静档、静音、专注也照说；
  // 全屏、开会时屏幕可能在放映或共享，照旧不说（2026-12-05 复审 P2-3）。
  if (item?.direct && !ctx.fullscreen && !ctx.meeting) return { ok: true, reason: '' };
  if (settings.mode === 'quiet') return { ok: false, reason: 'quiet-mode' };
  if (Number(settings.quietUntil) > now) return { ok: false, reason: 'quiet-hour' };
  if (settings.silentDate && settings.silentDate === localDateKey(now)) return { ok: false, reason: 'silent-today' };
  if (Number(settings.focusUntil) > now && !focusPasses(item)) return { ok: false, reason: 'focus' };
  if (ctx.fullscreen) return { ok: false, reason: 'fullscreen' };
  // 开会录制中（2026-11-09）：屏幕可能正在共享，任何卡片都只亮小圆点，散会后点开看。
  if (ctx.meeting) return { ok: false, reason: 'meeting' };
  // 通知卡片是用户在等的结果（会话答完、抢到会议室、助理答好了）：不受打盹和每小时上限约束，桌宠会被叫醒来说。
  if (item?.notify) return { ok: true, reason: '' };
  // 点了回应按钮、刚起了名字后它回的一句：是对用户动作的回应，不受打盹和每小时上限约束（2026-11-17 r27g）。
  if (item?.ack) return { ok: true, reason: '' };
  if (ctx.pose === 'sleep' && !item?.sticky) return { ok: false, reason: 'sleeping' };
  const recent = spokenAt.filter(t => now - t < 3600000).length;
  if (recent >= MAX_PER_HOUR && !item?.sticky && item?.kind !== 'digest') return { ok: false, reason: 'hourly-cap' };
  return { ok: true, reason: '' };
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// 一次一句的气泡队列。提醒先排队；轮到时能开口就说 8 秒，再收进小圆点；不能开口直接进小圆点。
class SpeechQueue {
  constructor({ now = () => Date.now(), showMs = SHOW_MS, notifyMs = NOTIFY_SHOW_MS, keepDots = 20 } = {}) {
    this.now = now;
    this.showMs = showMs;
    this.notifyMs = notifyMs;
    this.held = null;
    this.keepDots = keepDots;
    this.pending = [];
    this.current = null;
    this.dots = [];
    this.spokenAt = [];
    this.seen = new Set();
    this.unseen = new Set();   // 收进小圆点、用户还没机会看到的（「只在提醒时出现」时躲着收进去的，Issue #32）
  }

  // item：{ id, kind, title, text, sessionId?, sticky?, notify?, tone?, page?, noticeId?, count? }。同一 id 只收一次。
  // notify：通知卡片（会话完成等）。它插到队首，正在说的话先收进小圆点，让最新的结果马上出来（连续完成几个会话时不排队干等）。
  // quiet：「想看再看」的提醒（2026-12-12 提醒定级）。直接进小圆点——不排队、不顶掉正在说的那条，也不算「还没看到」（不为它把躲着的桌宠叫出来）。
  push(item, { quiet = false } = {}) {
    const id = cleanText(item && item.id, 160);
    const title = cleanText(item && item.title, 80);
    if (!id || !title || this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value);
    const entry = { id, kind: cleanText(item.kind, 32), title, text: require('../brief-detail-split').stripDetailMarkers(item.text), sessionId: cleanText(item.sessionId, 160) || null, sticky: item.sticky === true,
      receivedAt: Number(item.at) || this.now() };
    if (item.notify !== true) {
      // 闲聊的回应按钮与话术信息（2026-11-17 r27g）；到点提醒的「完成 / 10 分钟后」（done / snooze10，2026-11-26）；专注到点的「再来一轮 / 好的」（again / ok，2026-12-05）；ack：回应后的一句，停留 ms 毫秒，不计入每小时开口次数，不能说时直接丢掉。
      const chips = Array.isArray(item.chips) ? item.chips.filter(c => c && ['up', 'down', 'snooze', 'done', 'snooze10', 'again', 'ok'].includes(c.id)).slice(0, 2).map(c => ({ id: c.id, label: cleanText(c.label, 12) })).filter(c => c.label) : [];
      if (chips.length) entry.chips = chips;
      if (item.talk && typeof item.talk === 'object') entry.talk = { line: cleanText(item.talk.line, 40), type: cleanText(item.talk.type, 12), ctx: cleanText(item.talk.ctx, 20) };
      if (item.named === true) entry.named = true;
      if (item.ack === true) entry.ack = true;
      if (item.direct === true) entry.direct = true;
      const ms = Math.round(Number(item.ms) || 0);
      if (ms >= 1000 && ms <= 20000) entry.ms = ms;
    }
    if (item.notify === true) {
      entry.notify = true;
      if (item.err === true) entry.err = true;
      entry.at = this.now();
      for (const key of ['tone', 'page', 'noticeId', 'cta']) { const v = cleanText(item[key], key === 'cta' ? 20 : 160); if (v) entry[key] = v; }
      const count = Math.round(Number(item.count) || 0);
      if (count > 1) entry.count = Math.min(99, count);
      if (/^(?:(?:rank|badge)-\d{1,2}|evolve-[2-6])$/.test(String(item.art || ''))) entry.art = String(item.art);
      if (item.later === true) entry.later = true;   // 用户点过「10 分钟后」、这次是重新举起（2026-12-05）
      if (item.direct === true) entry.direct = true;   // 用户当面点出来的卡片（右键「今日小结」）：安静档、静音、专注也照举
      // 第二轮：等你确认卡上的「允许一次 / 拒绝」。请求号只留在主进程，渲染端只拿要批的全文给悬停看。
      if (item.kind === 'session-wait' && item.approve && cleanText(item.approve.requestId, 160)) {
        entry.approve = { requestId: cleanText(item.approve.requestId, 160), epoch: Number(item.approve.epoch) || 0,
          submissionId: item.approve.submissionId == null ? null : String(item.approve.submissionId).slice(0, 200),
          key: String(item.approve.key || '').slice(0, 400), full: String(item.approve.full == null ? '' : item.approve.full).slice(0, 600) };
      }
      // 不能在桌宠上批的审批（看不全、有风险）：原因单独一行显示，不被正文的 3 行截断吃掉（复审 P1-5）。
      if (item.kind === 'session-wait' && item.approveNote) entry.approveNote = cleanText(item.approveNote, 60);
      if (quiet) { this.toDot(entry, { unseen: false }); return true; }
      if (this.current) { if (!this.current.ack) this.toDot(this.current); this.current = null; this.held = null; }
      this.pending.unshift(entry);
    } else if (quiet) this.toDot(entry, { unseen: false });
    else if (entry.ack) this.pending.unshift(entry);   // 回应那句紧跟着用户的点击说，不排在别的闲聊后面
    else this.pending.push(entry);
    return true;
  }

  // 锁屏期间气泡的倒计时不算（r2f 复审 P1-3）：解锁后把正在显示的那条往后顺延锁屏的时长，至少再留 2.5 秒。
  postpone(ms) {
    const cur = this.current;
    if (!cur || cur.sticky || !Number.isFinite(cur.until) || !(ms > 0)) return false;
    cur.until = Math.max(cur.until + ms, this.now() + 2500);
    return true;
  }

  // 鼠标停在通知卡片上：暂停倒计时；移开后至少再留 2.5 秒。
  hold(on) {
    const cur = this.current;
    if (!cur || cur.sticky) return false;
    const now = this.now();
    if (on && !this.held) { this.held = { id: cur.id, left: Math.max(0, cur.until - now) }; cur.until = Infinity; return true; }
    if (!on && this.held && this.held.id === cur.id) { cur.until = now + Math.max(2500, this.held.left); this.held = null; return true; }
    return false;
  }

  // 每次状态变化或定时器到点调用；gate(spokenAt) 返回 speakGate 的结果。返回是否有可见变化。
  tick(gate) {
    const now = this.now();
    let changed = false;
    // 正在显示的普通气泡（含鼠标悬停暂停了倒计时的）也要重新过一遍硬门禁：切到安静档、静音、开会、全屏时立刻收进小圆点，
    // 不然悬停中的闲聊会一直挂着（r27g 审查第 1 项）。打盹、每小时上限只管「能不能开口」，不撤已经在说的话。
    const blocked = () => { const v = typeof gate === 'function' ? gate(this.spokenAt, this.current) : null; return !!v && !v.ok && (this.current.sticky || HARD_GATES.has(v.reason)); };
    if (this.current && (!this.current.sticky && now >= this.current.until || blocked())) {
      if (!this.current.ack) this.toDot(this.current);   // 回应后的那一句说完就散，不进小圆点
      this.current = null;
      this.held = null;
      changed = true;
    }
    // 到点提醒先于常驻气泡（新手自我介绍、单击提示）：常驻那句退回队里，等提醒说完再接着说。
    // 2026-11-28 黄区：新装第一次出来正赶上提醒到点，介绍挂着没人点，提醒被收进小圆点，只看到角标。
    if (this.current?.sticky && this.current.kind !== 'reminder' && this.pending.some(p => p.kind === 'reminder')) {
      const { until: _u, at: _a, ...back } = this.current;
      const reminders = this.pending.filter(p => p.kind === 'reminder');
      this.pending = [...reminders, back, ...this.pending.filter(p => p.kind !== 'reminder')];
      this.current = null; this.held = null; changed = true;
    }
    while (!this.current && this.pending.length) {
      const next = this.pending.shift();
      const verdict = typeof gate === 'function' ? gate(this.spokenAt, next) : { ok: true };
      if (verdict && verdict.ok) {
        if (!next.sticky && !next.notify && !next.ack && next.kind !== 'digest') this.spokenAt.push(now);
        this.spokenAt = this.spokenAt.filter(t => now - t < 3600000);
        // dur 固定下这一条该停多久：悬停暂停（until=Infinity）时倒计时条的总长不跟着跳（AG 复审）。
        const dur = next.notify ? readMs(next, this.notifyMs) : next.ms || readMs(next, this.showMs);
        this.current = { ...next, at: now, dur, until: next.sticky ? null : now + dur };
      } else if (!next.ack) {
        this.toDot(next);
      }
      changed = true;
    }
    // 常驻气泡挡住队列时，后续提醒保留在圆点中，不丢弃也不忙等。
    // 给提醒让位的常驻闲聊（自我介绍等）留在队里，提醒处理完再说。
    if (this.current?.sticky) {
      const wait = [];
      while (this.pending.length) { const next = this.pending.shift(); if (next.sticky && next.kind !== 'reminder') wait.push(next); else if (!next.ack) this.toDot(next); changed = true; }
      this.pending = wait;
    }
    return changed;
  }

  toDot(item, { unseen = true } = {}) {
    if (this.held && this.held.id === item.id) this.held = null;
    // 卡片上的审批按钮只在举着时有效：进小圆点时去掉请求信息，面板里只能「打开」（复审 P2-1：请求号不出主进程）。
    const { until, at, approve: _approve, ...rest } = item;
    this.dots.push(item.notify ? { ...rest, at } : rest);   // 通知卡片收进小圆点后，面板里要显示几点到的
    if (unseen && item.kind !== 'chatter') this.unseen.add(item.id);
    while (this.dots.filter(item => item.kind !== 'reminder').length > this.keepDots) this.dots.splice(this.dots.findIndex(item => item.kind !== 'reminder'), 1);
  }

  // 持久化存储是提醒的事实来源：取消/确认后移除；窗口重建或错过总线事件时补回。
  syncReminders(items) {
    const active = new Map(items.map(item => [item.id, item]));
    const keep = item => item.kind !== 'reminder' || active.has(item.id);
    this.pending = this.pending.filter(keep); this.dots = this.dots.filter(keep);
    if (this.current && !keep(this.current)) this.current = null;
    const present = new Set([...this.pending, ...this.dots, ...(this.current ? [this.current] : [])].map(item => item.id));
    for (const item of active.values()) if (!present.has(item.id)) { this.seen.delete(item.id); this.push(item); }
  }

  // 「只在提醒时出现」且正躲着时（Issue #32）：闲聊、自我介绍这类不是提醒的话不说，也不让常驻闲聊挡住后面的提醒。
  dropChatter() {
    const chat = item => item && item.kind === 'chatter' && !item.ack;
    const before = this.pending.length + (chat(this.current) ? 1 : 0);
    if (chat(this.current)) { this.current = null; this.held = null; }
    this.pending = this.pending.filter(item => !chat(item));
    return before !== this.pending.length;
  }

  // 有没有要人看的东西（Issue #32）：正在说的提醒、通知卡片或回应，以及还没确认的到点提醒。
  hasNotice() {
    const cur = this.current;
    return !!(cur && (cur.kind !== 'chatter' || cur.ack)) || this.pending.some(item => item.kind !== 'chatter') || this.dots.some(item => item.kind === 'reminder');
  }

  // 小圆点里有没有用户还没机会看到的提醒/通知（打盹、静音、全屏、开会时没开口直接收进去的，Issue #32）。
  hasUnseenDots() {
    if (!this.unseen.size) return false;
    const ids = new Set(this.dots.map(item => item.id));
    for (const id of this.unseen) if (!ids.has(id)) this.unseen.delete(id);
    return this.unseen.size > 0;
  }
  // 桌宠露面、小圆点角标被看到了。
  markDotsSeen() { this.unseen.clear(); }

  // 用户点了气泡：提前收起，内容交给展开面板；不算进小圆点。
  takeCurrent() {
    const item = this.current;
    this.current = null;
    this.held = null;
    if (!item) return null;
    const { until, at, ...rest } = item;
    return item.notify ? { ...rest, at } : rest;
  }

  // 用户点了小圆点：只看、不取走（2026-12-05）。最新的在前；面板里逐条打开或标已读时再用 takeDot 拿掉。
  peekDots({ markSeen = true } = {}) {
    if (markSeen) this.unseen.clear();
    return this.dots.slice().reverse();
  }
  findDot(id) { const key = String(id || ''); return key ? this.dots.find(item => item.id === key) || null : null; }
  // 面板里打开了这一条或点了它的 ×：只拿掉这一条。
  takeDot(id) {
    const i = this.dots.findIndex(item => item.id === String(id || ''));
    if (i < 0) return null;
    this.unseen.delete(this.dots[i].id);
    return this.dots.splice(i, 1)[0];
  }

  // 取走全部（面板「全部已读」），最新的在前。
  takeDots() {
    const items = this.dots.slice().reverse();
    this.dots = [];
    this.unseen.clear();
    return items;
  }

  // 用户已经在 Hub 里看过的会话：从小圆点里拿掉（不然点开小圆点还是一堆早看过的「已完成」）。
  dropSession(sessionId) {
    const sid = cleanText(sessionId, 160);
    if (!sid) return false;
    const before = this.dots.length;
    this.dots = this.dots.filter(item => !(item.notify && item.sessionId === sid));
    return this.dots.length !== before;
  }

  // 等你确认已处理（2026-12-05）：只撤这个会话的「在等你确认」卡片（正在说的、排队的、小圆点里的），
  // 同一会话答完、出错的通知不动。
  // 只撤这一张（按卡片 id）：批完或过期后收卡，不误伤同一会话刚举起的下一张（复审 P1-2）。
  dropId(id) {
    const key = cleanText(id, 160);
    if (!key) return false;
    const before = this.pending.length + this.dots.length;
    this.pending = this.pending.filter(item => item.id !== key);
    this.dots = this.dots.filter(item => item.id !== key);
    let changed = before !== this.pending.length + this.dots.length;
    if (this.current && this.current.id === key) { this.current = null; this.held = null; changed = true; }
    return changed;
  }
  dropWait(sessionId) {
    const sid = cleanText(sessionId, 160);
    if (!sid) return false;
    const mine = item => item && item.notify && item.kind === 'session-wait' && item.sessionId === sid;
    const before = this.pending.length + this.dots.length;
    this.pending = this.pending.filter(item => !mine(item));
    this.dots = this.dots.filter(item => !mine(item));
    let changed = before !== this.pending.length + this.dots.length;
    if (mine(this.current)) { this.current = null; this.held = null; changed = true; }
    return changed;
  }

  // 会话已读（点了状态灯、或在主界面打开）：正在展示的卡片、排队中的通知和小圆点一起清，
  // 不然卡片仍挂着绿灯、超时后又回到未读（r27d 审查第 1 项）。
  seenSession(sessionId) {
    const sid = cleanText(sessionId, 160);
    if (!sid) return false;
    const mine = item => item && item.notify && item.sessionId === sid;
    let changed = this.dropSession(sid);
    const before = this.pending.length;
    this.pending = this.pending.filter(item => !mine(item));
    if (this.pending.length !== before) changed = true;
    if (mine(this.current)) { this.current = null; this.held = null; changed = true; }
    return changed;
  }

  nextDeadline() {
    if (this.current) return this.current.sticky || !Number.isFinite(this.current.until) ? null : this.current.until;
    return this.pending.length ? this.now() : null;
  }

  snapshot() {
    return {
      bubble: this.current ? { id: this.current.id, kind: this.current.kind, title: this.current.title, until: Number.isFinite(this.current.until) ? this.current.until : null, sticky: this.current.sticky,
        ...(this.current.chips ? { chips: this.current.chips.map(c => ({ ...c })), held: !!this.held } : {}), ...(this.current.named ? { named: true } : {}),
        ...(this.current.notify ? { notify: true, text: this.current.text.slice(0, 400), tone: this.current.tone || '', cta: this.current.cta || '', count: this.current.count || 0, sessionId: this.current.sessionId,
          held: !!this.held, ms: Number(this.current.dur) || this.notifyMs, at: this.current.at, ...(this.current.err === true ? { err: true } : {}), ...(this.current.art ? { art: String(this.current.art) } : {}), ...(this.current.later ? { later: true } : {}), ...(this.current.approve ? { approve: { full: this.current.approve.full } } : {}), ...(this.current.approveNote ? { approveNote: this.current.approveNote } : {}) } : {}) } : null,
      dots: this.dots.length,
      dotTones: dotTones(this.dots),
      finished: finishedSessions(this.current ? [...this.dots, this.current] : this.dots),
      pending: this.pending.length,
    };
  }
}

// 小圆点分色计数（2026-11-17 r27c）：出错和警示色（磁盘、考勤等）算橙，会话答完算绿，其余算蓝。
// 只有 err:true 写「出错了」；警示色只决定颜色，不改类别抬头。
const DONE_KINDS = new Set(['session', 'web', 'answer']);
function dotTone(item = {}) {
  if (item.err === true || item.tone === 'bad') return 'bad';
  return DONE_KINDS.has(item.kind) ? 'ok' : 'info';
}
function dotTones(items = []) {
  const out = { ok: 0, bad: 0, info: 0 };
  for (const item of items) out[dotTone(item)] += 1;
  return out;
}
// 答完、出错但还没看的会话：会话状态灯里的绿灯和橙灯。同一会话只留最新一条。
function finishedSessions(items = []) {
  const map = new Map();
  for (const item of items) {
    if (!item || !item.notify || !item.sessionId || !DONE_KINDS.has(item.kind)) continue;
    map.delete(item.sessionId);
    map.set(item.sessionId, { id: item.sessionId, title: String(item.title || '').slice(0, 40), st: item.err === true ? 'err' : 'done', at: Number(item.at) || 0 });
  }
  return [...map.values()].reverse();
}

// 活泼档的闲聊（温和档只说助理的提醒，安静档什么都不说）。返回要说的话或 null。
// track：调用方保存的 { greetedDate, activeSince, sitRemindedAt, lastIdleSec, ... }，本函数会更新它。
// 2026-11-17 r27g：说什么由 talk.js 按情境、日子、说过没有和用户的回应挑（100 多句）；这里只决定「现在是哪个情境」。
// ctx：{ now, idleSec, meeting, doneAt }（doneAt：最近答完的会话时刻）；talk：{ name, prefs, recent, rng }。
function chatterFor(mode, ctx = {}, track = {}, talk = {}) {
  const now = Number(ctx.now) || Date.now();
  // 开会状态在任何档都跟着记，散会那一刻才认得出来。
  const meeting = ctx.meeting === true;
  if (track.inMeeting && !meeting) track.meetingEndedAt = now;
  track.inMeeting = meeting;
  if (mode !== 'lively') return null;
  const idleSec = Number(ctx.idleSec) || 0;
  const d = new Date(now), hour = d.getHours(), min = d.getMinutes(), day = d.getDay();
  const prevIdle = Number(track.lastIdleSec) || 0;
  track.lastIdleSec = idleSec;
  // 离开 5 分钟以上算休息过：这一轮「再等 20 分钟」的延后提醒作废，回来重新计久坐（r27g 审查第 4 项）。
  if (idleSec >= 300) { track.activeSince = 0; track.sitSnoozeUntil = 0; return null; }
  if (meeting) return null;
  if (!track.activeSince) track.activeSince = now;
  const today = localDateKey(now);
  const say = (ctxKey, idKey) => {
    const line = pickLine(ctxKey, { now, ...talk });
    if (!line) return null;
    return { id: 'chatter-' + ctxKey + '-' + idKey, kind: 'chatter', title: line.text, chips: line.chips, named: line.named, talk: { line: line.id, type: line.type, ctx: ctxKey } };
  };
  // 每天一次的情境：先记下「今天说过」，再挑句子（挑不出或被「少说」跳过也不再反复试）。
  const daily = (flag, ctxKey) => { track[flag] = today; return say(ctxKey, today); };
  if (track.greetedDate !== today && hour >= NIGHT_UNTIL && hour < 11) return daily('greetedDate', 'greet');
  if (track.lunchDate !== today && hour === 12 && min < 30) return daily('lunchDate', 'noon');
  // 深夜：23 点到次日 5 点算同一晚（日期往前推 6 小时），一晚一次。
  const night = localDateKey(now - 6 * 3600000);
  if (track.lateDate !== night && (hour >= 23 || hour < 5)) { track.lateDate = night; return say('late', night); }
  if (track.meetingEndedAt && now - track.meetingEndedAt < 10 * 60000 && idleSec < 120) { const at = track.meetingEndedAt; track.meetingEndedAt = 0; return say('meetingAfter', at); }
  if (prevIdle >= AWAY_BACK_SEC && idleSec < 60) return say('back', now);
  const done = (Array.isArray(ctx.doneAt) ? ctx.doneAt : []).filter(t => now - t < 30 * 60000 && t <= now).length;
  if (done >= 3 && now - (Number(track.doneSaidAt) || 0) >= 2 * 3600000) { track.doneSaidAt = now; return say('done', now); }
  if (track.sitSnoozeUntil && now >= track.sitSnoozeUntil) {
    track.sitSnoozeUntil = 0; track.sitRemindedAt = now; track.activeSince = now;
    return say('sitAgain', now);
  }
  if (!track.sitSnoozeUntil && now - track.activeSince >= SIT_LONG_MS && now - (Number(track.sitRemindedAt) || 0) >= SIT_LONG_MS) {
    track.sitRemindedAt = now;
    track.activeSince = now;
    return say('sit', now);
  }
  const afternoon = (hour === 14 && min >= 30) || hour === 15 || (hour === 16 && min < 30);
  if (track.afternoonDate !== today && afternoon && now - track.activeSince >= 10 * 60000) return daily('afternoonDate', 'afternoon');
  const offwork = day >= 1 && day <= 5 && (hour === 18 || (hour === 19 && min < 30));
  if (track.offworkDate !== today && offwork) return daily('offworkDate', 'offwork');
  return null;
}

// 周五下午问一句要不要让助理起草周报（2026-11-09）：温和、活泼档都说，每周一次；人不在电脑前时不说。
// 点卡片 → 助理页按「起草周报」开问。
function weeklyNudge(mode, ctx = {}, track = {}) {
  if (mode === 'quiet') return null;
  const now = Number(ctx.now) || Date.now();
  const d = new Date(now), today = localDateKey(now);
  if (d.getDay() !== 5 || d.getHours() < 15 || d.getHours() >= 18 || (Number(ctx.idleSec) || 0) >= 300 || track.weeklyDate === today) return null;
  track.weeklyDate = today;
  return { id: 'weekly-' + today, kind: 'weekly', notify: true, action: 'weekly-report', cta: '让助理起草',
    title: '周五了，周报要不要让助理先起个草？', text: '助理按本周的会、邮件和群消息起草，你改改就能交。' };
}

// 额度快用完（r27d）：当前账号 5 小时或 7 天窗口用到 ≥90%，且这个窗口还没重置。
// 已过重置时间、或读数太旧（不知道重置时间时超过 1 小时）都算已恢复；切号后读的是新账号的读数。
const QUOTA_LOW_PCT = 90;
function quotaIsLow(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return false;
  const ts = Number(entry.ts) || 0;
  return ['usage5h', 'usage7d'].some(key => {
    const w = entry[key];
    const pct = w && Number(w.pct);
    if (!Number.isFinite(pct) || pct < QUOTA_LOW_PCT || pct > 100) return false;
    const resetsAt = Number(w.resetsAt) || 0;
    return resetsAt > 0 ? resetsAt > now : ts > 0 && now - ts < 3600000;
  });
}

// 会话真实失败 → 交给桌宠的通知（r27d）。session 是会话管理器给的会话信息；助理、隐藏、群聊成员的会话不亮灯。
// 只有权威失败事件调用这里，带 err:true 和警示色；同一次失败 failedAt 相同，桌宠按 id 去重。
function failureNotice(session, sessionId, failedAt, message, assistantPurposes = new Set()) {
  const sid = cleanText(sessionId, 160);
  if (!sid || !session || assistantPurposes.has(session.purpose) || session.hiddenFromSidebar || session.meetingId) return null;
  return { sessionId: sid, title: `${String(session.title || 'AI 会话').slice(0, 40)} 出错了`,
    body: String(message || '这一轮没有答完').slice(0, 200), completedAt: Number(failedAt) || Date.now(), tone: 'bad', err: true };
}

module.exports = {
  ASSISTANT_ACTIONS,
  IDLE_SLEEP_SEC,
  LIVE_MENU_STATUSES,
  LIVE_STATUS_LABELS,
  LIVE_WORK_STATUSES,
  MAX_PER_HOUR,
  MODES,
  NOTIFY_SHOW_MS,
  readMs,
  POSES,
  QUOTA_LOW_PCT,
  failureNotice,
  quotaIsLow,
  ROLES,
  SHOW_MS,
  SpeechQueue,
  chatterFor,
  decidePose,
  ownerAway,
  petLiveView,
  sessionGone,
  sessionWorking,
  dotTone,
  finishedSessions,
  isNight,
  localDateKey,
  speakGate,
  focusPasses,
  weeklyNudge,
};
