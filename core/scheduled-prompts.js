'use strict';
// 定时发送（Issue #18 #27 最小版，2026-12-01）：到点给指定会话或群聊发一条预设指令。
// 频率五种：一次（某日某时）、每天某时、每周几某时、每隔 N 小时、每隔 N 分钟；不做 cron 表达式。时间一律按本机系统时区。
// 会话正忙就挂起等空闲、没打开就按 hub 命令同样的方式恢复；群聊走用户发言同一个入口（groupTurnControls.dispatchGroupChatTurn）。
// Hub 关着（或电脑睡眠）错过的不补发堆积的多次：只记「错过 N 次」，按下一次时间继续。
// 每隔 N 分钟（#2850，2026-12-22）另有两条：这条任务上一次的回答还没结束，这次就跳过（会话在忙别的照旧排队）；电脑睡眠醒来只补一次。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeFileAtomic } = require('./atomic-write');

const MIN = 60000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const KINDS = Object.freeze({ once: '一次', daily: '每天', weekly: '每周', interval: '每隔 N 小时', minutes: '每隔 N 分钟' });
const WEEK_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const MISS_GRACE_MS = 10 * 60000; // 到点后超过 10 分钟才被看到（Hub 关着、睡眠）：算错过，不补发
const PENDING_TTL_MS = DAY; // 一直忙或一直送不进：最多等 24 小时
const SENDING_TTL_MS = 6 * HOUR; // 群聊一轮挂死：最多等 6 小时就不再占着这条任务
const MAX_TRIES = 3;
const TEXT_MAX = 8000;
const MAX_TASKS = 200;
const TICK_MS = 10000;
const MAX_TIMES = 12; // 每天/每周一天里最多几个时刻
const MIN_MINUTES = 5, MAX_MINUTES = 1440;
const OWN_TURN_GRACE_MS = 15000; // 刚交出指令，会话可能还没转成「运行中」：这段时间内看到空闲不算跑完
// 按固定步长推的两种：每隔 N 小时、每隔 N 分钟。
const stepOf = spec => spec.kind === 'minutes' ? spec.everyMinutes * MIN : spec.everyHours * HOUR;

const pad = n => String(n).padStart(2, '0');
function parseHM(value) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) throw Error('时间请写成「09:30」这样的 24 小时制');
  return { h: +m[1], m: +m[2] };
}
function parseLocalDateTime(date, time) {
  const d = String(date || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!d) throw Error('日期请写成「2026-12-01」');
  const { h, m } = parseHM(time);
  const at = new Date(+d[1], +d[2] - 1, +d[3], h, m, 0, 0);
  if (at.getMonth() !== +d[2] - 1) throw Error('没有这一天');
  return at.getTime();
}

// 每天/每周的时刻列表：多个时刻存在 times 里（12-17 起）；老任务只有 time，视作一个时刻。
function specTimes(spec) { return Array.isArray(spec.times) && spec.times.length ? spec.times : [spec.time]; }

// 严格晚于 after 的下一次运行时间（本机时区）；一次性任务过了就返回 null。
function nextRun(spec, after) {
  switch (spec.kind) {
    case 'once': return spec.at > after ? spec.at : null;
    case 'daily': case 'weekly': {
      const hms = specTimes(spec).map(parseHM);
      const base = new Date(after);
      for (let i = 0; i <= 8; i++) {
        if (spec.kind === 'weekly' && !spec.weekdays.includes(new Date(base.getFullYear(), base.getMonth(), base.getDate() + i).getDay())) continue;
        let best = null;
        for (const { h, m } of hms) {
          const t = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, h, m, 0, 0).getTime();
          if (t > after && (best === null || t < best)) best = t;
        }
        if (best !== null) return best;
      }
      return null;
    }
    case 'interval': case 'minutes': {
      const step = stepOf(spec);
      if (after < spec.startAt) return spec.startAt;
      return spec.startAt + (Math.floor((after - spec.startAt) / step) + 1) * step;
    }
    default: return null;
  }
}

// [from, to] 之间（含两端）应运行的次数，用来提示「错过 N 次」。
function countRuns(spec, from, to) {
  if (!(from <= to)) return 0;
  if (spec.kind === 'once') return spec.at >= from && spec.at <= to ? 1 : 0;
  if (spec.kind === 'interval' || spec.kind === 'minutes') {
    const step = stepOf(spec), first = Math.max(from, spec.startAt);
    const k0 = Math.ceil((first - spec.startAt) / step), k1 = Math.floor((to - spec.startAt) / step);
    return Math.max(0, k1 - k0 + 1);
  }
  let n = 0, t = nextRun(spec, from - 1);
  while (t !== null && t <= to && n < 10000) { n++; t = nextRun(spec, t); }
  return n;
}

// 界面提交的频率 → 内部规格。now 用来给「一次」判过期、给「每隔 N 小时」定起点。
function normalizeSpec(input = {}, now = Date.now()) {
  const kind = String(input.kind || '');
  if (!(kind in KINDS)) throw Error('频率只能选：一次、每天、每周、每隔 N 小时、每隔 N 分钟');
  if (kind === 'once') {
    const at = Number.isFinite(input.at) ? input.at : parseLocalDateTime(input.date, input.time);
    if (at <= now) throw Error('这个时间已经过去了，请选一个以后的时间');
    if (at > now + 366 * DAY) throw Error('时间太远了（一年以内）');
    return { kind, at };
  }
  // 一个时刻时和老格式逐字相同（只有 time）；多个时刻另存 times，time 仍是第一个，旧版本读到也能按第一个时刻跑。
  const timeFields = () => {
    // 时刻框没填完（值为空）要报错，不能悄悄少一个时刻；只有没传 times 时才用 time（老调用方式）。
    const raw = Array.isArray(input.times) && input.times.length ? input.times : [input.time];
    const list = [...new Set(raw.map(v => { const { h, m } = parseHM(v); return `${pad(h)}:${pad(m)}`; }))].sort();
    if (list.length > MAX_TIMES) throw Error(`一天最多 ${MAX_TIMES} 个时刻`);
    return list.length > 1 ? { time: list[0], times: list } : { time: list[0] };
  };
  if (kind === 'daily') return { kind, ...timeFields() };
  if (kind === 'weekly') {
    const tf = timeFields();
    const weekdays = [...new Set((Array.isArray(input.weekdays) ? input.weekdays : []).map(Number))].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!weekdays.length) throw Error('每周至少勾一天');
    return { kind, ...tf, weekdays };
  }
  if (kind === 'minutes') {
    const everyMinutes = Number(input.everyMinutes);
    if (!Number.isInteger(everyMinutes) || everyMinutes < MIN_MINUTES || everyMinutes > MAX_MINUTES) throw Error(`间隔请填 ${MIN_MINUTES} 到 ${MAX_MINUTES} 之间的整数分钟`);
    return { kind, everyMinutes, startAt: Number.isFinite(input.startAt) && input.startAt > now ? input.startAt : now + everyMinutes * MIN };
  }
  const everyHours = Number(input.everyHours);
  if (!Number.isInteger(everyHours) || everyHours < 1 || everyHours > 168) throw Error('间隔请填 1 到 168 之间的整数小时');
  const startAt = Number.isFinite(input.startAt) && input.startAt > now ? input.startAt : now + everyHours * HOUR;
  return { kind, everyHours, startAt };
}

function fmtTime(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms), n = new Date(now);
  const sameDay = d.toDateString() === n.toDateString();
  const tomorrow = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1).toDateString() === d.toDateString();
  const day = sameDay ? '今天' : tomorrow ? '明天' : `${d.getFullYear() !== n.getFullYear() ? d.getFullYear() + '-' : ''}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${WEEK_LABELS[d.getDay()]}`;
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function describeSpec(spec, now = Date.now()) {
  switch (spec.kind) {
    case 'once': return `一次 · ${fmtTime(spec.at, now)}`;
    case 'daily': return `每天 ${specTimes(spec).join('、')}`;
    case 'weekly': return `每周${spec.weekdays.length === 7 ? '每天' : spec.weekdays.map(d => WEEK_LABELS[d].slice(1)).join('、')} ${specTimes(spec).join('、')}`;
    case 'interval': return `每隔 ${spec.everyHours} 小时`;
    case 'minutes': return `每隔 ${spec.everyMinutes} 分钟`;
    default: return '';
  }
}

// 送达失败：没进去、明确失败（排队中、未确认、卡在确认上都算已交给会话；与 hub 命令同一口径）。
function notDelivered(receipt) { return !receipt || receipt.notSent || (receipt.ok === false && !receipt.unconfirmed && receipt.sendStatus !== 'stuck'); }

// deps：
//   sessionInfo(id) → null（会话已不存在）| { open, busy, title }
//   resumeSession(id)、sendPrompt(id, text) → 提交回执
//   meetingInfo(id) → null | { busy, title }；sendMeeting(id, text) → 群聊派发结果 { status, reason }
//   onChange(list)、onNotice({ type, task, message })
function createScheduledPromptsService({ dataDir, deps = {}, now = Date.now, tickMs = TICK_MS, logger = console,
  setTimer = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; }, clearTimer = t => clearInterval(t) } = {}) {
  const file = path.join(dataDir, 'scheduled-prompts.json');
  let tasks = null, timer = null, ticking = false, awake = false; // awake：本次启动后已巡检过，之后再出现大段空档就是电脑睡眠，不是 Hub 没开
  const inflight = new Set(), snap = new Map(), ownTurn = new Map(); // ownTurn：发进会话的那次还在回答（任务编号 → { from 交出前, at 交出后 }）

  function readTasks(f) {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!raw || !Array.isArray(raw.tasks)) throw Error('任务表格式不对（没有 tasks 列表）');
    return raw.tasks;
  }
  // 坏文件改名留存，不让下一次保存把它（以及 .bak）覆盖掉。
  function setAside(f, tag) {
    const kept = `${f}.${tag}-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`;
    try { fs.renameSync(f, kept); return kept; } catch (error) { logger.warn?.('[scheduled-prompts] 坏文件改名失败', error.message); return null; }
  }
  // 主文件读不了：先留存坏文件，再试 .bak；.bak 也坏就一并留存，从空表开始（用户的任务原文都还在留存文件里）。
  function load() {
    if (tasks) return tasks;
    try { tasks = readTasks(file); }
    catch (error) {
      tasks = [];
      if (error.code === 'ENOENT') return tasks;
      const kept = setAside(file, 'corrupt');
      try {
        tasks = readTasks(file + '.bak');
        logger.warn?.('[scheduled-prompts] 任务表损坏，已从备份恢复', error.message);
        deps.onNotice?.({ type: 'failed', message: `定时任务表损坏，已从备份恢复 ${tasks.length} 条；坏文件另存为 ${path.basename(kept || file)}` });
      } catch (bakError) {
        const keptBak = bakError.code === 'ENOENT' ? null : setAside(file + '.bak', 'corrupt-bak');
        logger.warn?.('[scheduled-prompts] 任务表和备份都读不了', error.message, bakError.message);
        deps.onNotice?.({ type: 'failed', message: `定时任务表损坏且没有可用备份，已从空表开始；原文件另存为 ${[kept, keptBak].filter(Boolean).map(f => path.basename(f)).join('、') || '（改名失败）'}` });
      }
    }
    let cleaned = false;
    for (const t of tasks) {
      if (!t) continue;
      // 上次 Hub 在发送过程中关闭：已经交出去了，只是没等到结果；不重发。
      if (t.sending) {
        t.sending = null; cleaned = true;
        t.lastResult = { status: 'interrupted', message: 'Hub 在发送过程中关闭：指令已交出，没等到结果', at: now() };
      }
      // 到点时会话正忙、排着队，Hub 就关了：重开时已超过宽限的，和「Hub 关着错过」同一口径，不补发。
      if (t.pending && now() - t.pending.dueAt > MISS_GRACE_MS) {
        t.pending = null; cleaned = true;
        t.missedTotal = (t.missedTotal || 0) + 1;
        t.lastResult = { status: 'missed', message: '排队等空闲时 Hub 关了，重开时已过点，没有补发', at: now(), missed: 1 };
      }
      if (cleaned && t.nextRunAt === null && !t.pending) { t.done = true; t.enabled = false; }
    }
    if (cleaned) save();
    return tasks;
  }
  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      writeFileAtomic(fs, file, JSON.stringify({ version: 1, tasks: load() }, null, 2), { backup: true });
    } catch (error) { logger.warn?.('[scheduled-prompts] 保存失败', error.message); }
    try { deps.onChange?.(list()); } catch { /* 界面通知失败不影响调度 */ }
  }
  const view = t => ({ ...t, frequency: describeSpec(t.spec, now()), nextRunText: t.enabled && t.nextRunAt ? fmtTime(t.nextRunAt, now()) : t.pending ? '等待发送' : t.sending ? '发送中' : t.done ? '已完成' : '已暂停' });
  function list() { return load().map(view).sort((a, b) => (b.enabled - a.enabled) || ((a.nextRunAt || Infinity) - (b.nextRunAt || Infinity))); }
  const find = id => { const t = load().find(x => x.id === id); if (!t) throw Error('没有找到这条定时任务'); return t; };
  // 同一状态同一原因不刷新时间（一直忙时保留「从几点开始等」，也不每 10 秒重写一次文件）。
  function result(t, status, message, extra = {}) {
    if (t.lastResult?.status === status && t.lastResult?.message === message && !Object.keys(extra).length) return;
    t.lastResult = { status, message, at: now(), ...extra };
  }

  function checkTarget(target = {}) {
    const type = target.type === 'meeting' ? 'meeting' : 'session';
    const id = String(target.id || '').trim();
    if (!id) throw Error('请选择要发给哪个会话');
    const info = type === 'meeting' ? deps.meetingInfo?.(id) : deps.sessionInfo?.(id);
    if (!info) throw Error(type === 'meeting' ? '找不到这个群聊' : '找不到这个会话，或它不收消息');
    return { type, id, title: String(info.title || target.title || '').slice(0, 80) };
  }
  function checkText(text) {
    const body = String(text || '').trim();
    if (!body) throw Error('请写要发送的指令');
    if (body.length > TEXT_MAX) throw Error(`指令太长（${TEXT_MAX} 字以内）`);
    return body;
  }

  function create(input = {}) {
    if (load().length >= MAX_TASKS) throw Error(`最多保留 ${MAX_TASKS} 条定时任务，先删掉不用的`);
    const target = checkTarget(input.target), text = checkText(input.text), spec = normalizeSpec(input.spec, now());
    const task = { id: crypto.randomUUID(), target, text, spec, enabled: true, createdAt: now(), nextRunAt: nextRun(spec, now()), lastResult: null, pending: null, runs: 0 };
    load().push(task); save(); arm();
    return view(task);
  }
  function update(id, patch = {}) {
    const t = find(id);
    // 先全部校验再改：时间不对时文字也不动，不留下改了一半的任务。
    const text = patch.text !== undefined ? checkText(patch.text) : undefined;
    const spec = patch.spec ? normalizeSpec(patch.spec, now()) : t.spec;
    const enabled = patch.enabled !== undefined ? !!patch.enabled : t.enabled;
    const recalc = !!(patch.spec || patch.enabled);
    const next = recalc ? nextRun(spec, now()) : t.nextRunAt;
    if (recalc && enabled && next === null) throw Error('这个时间已经过去了，请改一个以后的时间');
    // 只改了文字、时间等：已发次数、错过次数、上次结果都保留。
    if (text !== undefined) t.text = text;
    // 改了时间/频率：旧时间排着队等空闲的那次作废（不然改期后旧的那次仍会发出，一次性任务会发两次）；
    // 记下改的时间，旧那次正在唤醒/发送、失败回来时也不再挂回队列（retry）。
    // 只作废新计划里已经没有的那次（如 09:00 改成 18:00）；新计划仍保留这个时刻的（如 09:00 再加 18:00），排队的照发。
    if (patch.spec) { t.spec = spec; t.done = false; t.specEditedAt = now(); if (t.pending && !keepsRun(spec, t.pending.dueAt)) t.pending = null; }
    t.enabled = enabled;
    if (!enabled) t.pending = null;
    if (recalc) t.nextRunAt = next;
    save(); arm();
    return view(t);
  }
  function remove(id) { find(id); tasks = load().filter(t => t.id !== id); save(); return { ok: true }; }

  // 会话这边：交出指令后还没有一轮结束过、也没空闲过，就算这条任务上一次还没跑完；答完后本人接着追问的不算。群聊的 t.sending 本来就覆盖到成员答完。
  function refreshOwnTurns() {
    for (const [id, sent] of ownTurn) {
      const t = load().find(x => x.id === id), info = t && deps.sessionInfo?.(t.target.id);
      if (!info || !info.open || info.finishedAt > sent.from || (!info.busy && now() - sent.at > OWN_TURN_GRACE_MS)) ownTurn.delete(id);
    }
  }
  // 每隔 N 分钟：上一次还没跑完就跳过；睡眠醒来不论错过几次只补一次。Hub 没开着错过的仍按下面的通用规则。返回 false 表示交给通用规则。
  function advanceMinutes(t, due, at) {
    const late = at - due > MISS_GRACE_MS;
    if (late && !awake) return false;
    const n = countRuns(t.spec, due, at), next = nextRun(t.spec, at);
    t.nextRunAt = next;
    if (!t.pending && (t.sending || ownTurn.has(t.id))) {
      t.skippedTotal = (t.skippedTotal || 0) + n;
      if (!t.sending) result(t, 'skipped', '上一次还没跑完，这次跳过；按下次时间继续');
      return true;
    }
    if (late && n > 1) t.missedTotal = (t.missedTotal || 0) + n - 1;
    if (t.pending) {
      if (late) t.pending.dueAt = next - stepOf(t.spec); // 睡眠的时间不算进「最多等 24 小时」
      t.mergedTotal = (t.mergedTotal || 0) + 1; result(t, 'waiting', '上一次还在等会话空闲，这次和它合并成一次发送');
    } else { t.pending = { dueAt: next - stepOf(t.spec), tries: 0 }; if (late) result(t, 'waiting', n > 1 ? `电脑睡眠错过 ${n} 次，只补这一次` : '电脑睡眠时到点，醒来补上'); }
    return true;
  }

  // 到点处理：不超过宽限的进入待发；超过宽限的（Hub 关着、睡眠）只记错过次数，按下一次继续。
  function advance(t) {
    let due = t.nextRunAt;
    const at = now();
    if (!t.enabled || !Number.isFinite(due) || due > at) return;
    if (t.spec.kind === 'minutes' && advanceMinutes(t, due, at)) return;
    if (at - due > MISS_GRACE_MS) {
      // 只有过点超过宽限的才算错过；一天多个时刻时，最近那个还在宽限内的照常发（12-17：09:00 错过不该连带 12:00 也不发）。
      const cutoff = at - MISS_GRACE_MS;
      const recent = nextRun(t.spec, cutoff - 1);
      const fresh = recent !== null && recent <= at;
      const missed = countRuns(t.spec, due, cutoff - 1);
      t.missedTotal = (t.missedTotal || 0) + missed;
      t.nextRunAt = fresh ? recent : nextRun(t.spec, at);
      result(t, 'missed', `Hub 没开着，错过 ${missed} 次，没有补发${fresh ? '；最近这次照常发' : t.nextRunAt ? '；按下次时间继续' : ''}`, { missed });
      if (t.nextRunAt === null) { t.enabled = false; t.done = true; }
      deps.onNotice?.({ type: 'missed', task: view(t), message: `定时任务「${short(t.text)}」在 Hub 没开时错过 ${missed} 次，没有补发${fresh ? '，最近这次照常发' : t.nextRunAt ? '，按下次时间继续' : ''}` });
      if (!fresh) return;
      due = recent;
    }
    // 只有「还没发出去、在等空闲」的那次才合并；已经在发送中（比如群聊一轮还没答完）的不算，这次另排一次。
    if (t.pending) { t.mergedTotal = (t.mergedTotal || 0) + 1; result(t, 'waiting', '上一次还在等会话空闲，这次和它合并成一次发送'); }
    else t.pending = { dueAt: due, tries: 0 };
    t.nextRunAt = nextRun(t.spec, Math.max(due, at));
  }

  // 收尾只管这一次发送（t.sending）；发送期间新到点排进来的 t.pending 留着，下一轮巡检再发。
  function finish(t, status, message) {
    t.sending = null; result(t, status, message);
    if (status === 'sent') { t.runs = (t.runs || 0) + 1; t.lastRunAt = now(); }
    if (t.nextRunAt === null && !t.pending) { t.done = true; t.enabled = false; }
    if (status === 'failed') deps.onNotice?.({ type: 'failed', task: view(t), message: `定时任务「${short(t.text)}」没发出去：${message}` });
  }
  // 任务还在表里且没被暂停：唤醒、发送这些要等的步骤之后都要再核一次。
  const alive = t => load().includes(t) && t.enabled !== false;

  // 从「等待」转成「发送中」：之后再到点会排成新的一次，不会并进这次已经发出的。
  function take(t) { const p = t.pending; t.pending = null; t.sending = { dueAt: p.dueAt, at: now() }; return t.sending; }
  // 没发出去：放回等待下次重试；任务已被暂停或删除就作废，不复活；重试满 3 次记失败。
  function retry(t, p, error) {
    t.sending = null;
    p.tries += 1;
    if (!alive(t) || (t.specEditedAt && p.dueAt < t.specEditedAt && !keepsRun(t.spec, p.dueAt))) { if (t.pending === p) t.pending = null; return; } // 删、停，或改期后新计划里已没有这次：作废
    if (p.tries >= MAX_TRIES) { if (t.pending === p) t.pending = null; return finish(t, 'failed', error.message); }
    // 发送期间已经又到点排了一次的，两次本来都没发出去，合并成那一次。
    if (t.pending && t.pending !== p) t.mergedTotal = (t.mergedTotal || 0) + 1;
    else t.pending = p;
    result(t, 'retrying', `第 ${p.tries} 次没发出去（${error.message}），稍后重试`);
  }
  async function deliver(t) {
    const p = t.pending, id = t.target.id, isMeeting = t.target.type === 'meeting';
    if (now() - p.dueAt > PENDING_TTL_MS) { take(t); return finish(t, 'failed', '等了 24 小时会话一直没空，这次放弃'); }
    const info = isMeeting ? deps.meetingInfo?.(id) : deps.sessionInfo?.(id);
    if (!info) { take(t); return finish(t, 'failed', isMeeting ? '群聊已经不在了' : '会话已经不在了（可能被删除），跳过'); }
    if (info.busy && (isMeeting || info.open)) return result(t, 'waiting', isMeeting ? '群聊正在回答（或小队、工作流在跑），空闲后再发' : '会话正忙，这一轮结束后再发');
    // 会话被限流、在等自动继续：现在发会再撞一次限流，还会顶掉那条自动继续。分钟任务跳过并计数，其余频率等它接上再发。
    if (info.rateWaiting) {
      if (t.spec.kind !== 'minutes') return result(t, 'waiting', '会话被限流，等它自动继续之后再发');
      t.pending = null; t.skippedTotal = (t.skippedTotal || 0) + 1;
      return result(t, 'skipped', '会话被限流，正在等自动继续，这次跳过；按下次时间继续');
    }
    // 第一步：休眠的先唤醒。这时指令还没交出去，失败、崩溃都只是没发，下次照常重试。
    let note = '';
    try {
      if (isMeeting) note = (await deps.prepareMeeting?.(id)) || '';
      else if (!info.open) {
        if (!deps.resumeSession) throw Error('会话没打开，也没法自动恢复');
        await deps.resumeSession(id);
        if (!deps.sessionInfo?.(id)?.open) throw Error('会话没打开，自动恢复没成功');
        note = '会话原本休眠，已恢复并发送';
      }
    } catch (error) { return retry(t, p, error); }
    // 唤醒期间被暂停、删除，或这次已被别的处理收走：作废，不发。
    if (!alive(t) || t.pending !== p) return;
    // 第二步：先把「发送中」落盘再交出指令。交出后 Hub 崩溃重启，记为结果不明，不会再发一遍。
    const mine = take(t);
    result(t, 'sending', isMeeting ? '已发到群聊，等成员回答' : '正在发送'); save();
    if (isMeeting) {
      const res = await deps.sendMeeting(id, t.text).catch(error => ({ status: 'error', reason: error.message }));
      if (t.sending !== mine) return; // 等太久已被巡检放弃，这次的迟到结果不再改状态
      return res?.status === 'completed' ? finish(t, 'sent', note ? `已发到群聊（${note}）` : '已发到群聊')
        : finish(t, 'failed', res?.reason || `群聊发送没成功（${res?.status || '原因不明'}）`);
    }
    const from = now(), track = () => ownTurn.set(t.id, { from, at: now() }); // 哪种频率都记：回答途中改成每隔 N 分钟也认得出
    try {
      track();
      const receipt = await deps.sendPrompt(id, t.text);
      if (notDelivered(receipt)) throw Error(receipt?.message || receipt?.error || '没有发进这个会话');
      track();
      finish(t, 'sent', note || '已发送');
    } catch (error) { ownTurn.delete(t.id); retry(t, p, error); }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      let changed = false;
      refreshOwnTurns();
      for (const t of load()) {
        const before = JSON.stringify([t.nextRunAt, t.pending, t.lastResult]);
        advance(t);
        if (JSON.stringify([t.nextRunAt, t.pending, t.lastResult]) !== before) changed = true;
      }
      awake = true;
      if (changed) save();
      for (const t of load()) if (inflight.has(t.id) && t.sending && now() - t.sending.at > SENDING_TTL_MS) {
        inflight.delete(t.id); snap.delete(t.id);
        finish(t, 'interrupted', '群聊 6 小时还没答完，不再等这次的结果；之后到点照常发'); save();
      }
      const work = load().filter(t => t.pending && t.enabled !== false && !inflight.has(t.id));
      for (const t of work) {
        inflight.add(t.id); snap.set(t.id, JSON.stringify([t.pending, t.sending, t.lastResult, t.enabled]));
        // 群聊一轮要等成员答完，不能挡住别的任务：各自后台跑，完了再落盘。
        Promise.resolve().then(() => deliver(t)).catch(error => { if (t.pending && !t.sending) take(t); finish(t, 'failed', error.message); })
          .finally(() => { if (!snap.has(t.id)) return; inflight.delete(t.id); if (JSON.stringify([t.pending, t.sending, t.lastResult, t.enabled]) !== snap.get(t.id)) save(); snap.delete(t.id); });
      }
    } catch (error) { logger.warn?.('[scheduled-prompts] 巡检失败', error.message); }
    finally { ticking = false; }
  }
  function arm() { if (!timer && tickMs > 0 && load().some(t => t.enabled || t.pending)) timer = setTimer(() => { void tick(); }, tickMs); }
  function start() { load(); void tick(); arm(); }
  function stop() { if (timer) { clearTimer(timer); timer = null; } }

  return { list, create, update, remove, tick, start, stop, _file: file };
}

// 改期后，到点排队的那次（dueAt）是否仍在新计划里：一次性任务改了就算另一次；每天/每周/间隔看新规格在这一刻是否也要运行。
const keepsRun = (spec, dueAt) => spec.kind !== 'once' && countRuns(spec, dueAt, dueAt) > 0;
const short = (s, n = 20) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

module.exports = { createScheduledPromptsService, nextRun, countRuns, normalizeSpec, describeSpec, fmtTime, parseLocalDateTime, specTimes, KINDS, MISS_GRACE_MS, MAX_TIMES, MIN_MINUTES, MAX_MINUTES };
