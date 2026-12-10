'use strict';
// 本机作息位（2026-12-10，社区「全站动态」）：今天北京时间哪几个整点小时里在 HUB-H 有过使用动作（发消息、新建会话、终端输入、AI 答完一轮），
// 按天存成 24 位整数；另存每天（北京时间）AI 答完的轮数、最近一次「亲自用过」的时间（lastUsedAt，重启 Hub 不再清零），
// 以及前一天作息已经送达收件机的日期（yhAck：送达后心跳不再带 yh）。
// 文件：<数据目录>/community/usage-hours.json，形如 { v: 1, days: { 日: 位 }, turns: { 日: 轮数 }, lastUsedAt, yhAck }。只留最近 8 天。
// 多个 Hub 窗口共用一份：存盘前重读文件，作息位按位或、轮数按增量相加、时间取较大值；读取时也先和文件合一次（复审 P3-2），
// 发心跳的窗口能看到别的窗口记下的使用。
const fs = require('node:fs');
const path = require('node:path');
const { beijingParts, beijingDateKey } = require('../beijing-time');
const { writeFileAtomic } = require('../atomic-write');

const KEEP_DAYS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const HRS_MAX = 0xffffff;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanFile(raw) {
  const out = { v: 1, days: {}, turns: {}, lastUsedAt: 0, yhAck: '' };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days)) {
    for (const [k, v] of Object.entries(raw.days)) if (DAY_RE.test(k) && Number.isInteger(v) && v > 0 && v <= HRS_MAX) out.days[k] = v;
  }
  if (raw.turns && typeof raw.turns === 'object' && !Array.isArray(raw.turns)) {
    for (const [k, v] of Object.entries(raw.turns)) if (DAY_RE.test(k) && Number.isInteger(v) && v > 0) out.turns[k] = Math.min(v, 1e6);
  }
  const at = Number(raw.lastUsedAt);
  if (Number.isFinite(at) && at > 0) out.lastUsedAt = at;
  if (typeof raw.yhAck === 'string' && DAY_RE.test(raw.yhAck)) out.yhAck = raw.yhAck;
  return out;
}

function createUsageHours({ file, now = Date.now, saveDelayMs = 2000, logger = console } = {}) {
  // mine：本窗口看到的全量；base：上次与文件对齐时的轮数（只用来算本窗口新增了多少轮）。
  let mine = null, base = null, diskText = null, timer = null, dirty = false;
  const readDiskText = () => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  const parse = text => { try { return cleanFile(JSON.parse(text)); } catch { return cleanFile(null); } };
  const load = () => {
    if (!mine) { diskText = readDiskText(); mine = parse(diskText); base = { ...mine.turns }; }
    return mine;
  };
  // 和文件里的最新内容合一次：别的窗口记的位与轮数并进来，本窗口还没存盘的增量保留。
  function mergeDisk() {
    const m = load();
    const text = readDiskText();
    if (text === diskText) return m;
    const disk = parse(text);
    for (const [k, v] of Object.entries(disk.days)) m.days[k] = (m.days[k] || 0) | v;
    const turns = { ...disk.turns };
    for (const [k, v] of Object.entries(m.turns)) { const add = v - (base[k] || 0); if (add > 0) turns[k] = (turns[k] || 0) + add; }
    m.turns = turns; base = { ...disk.turns };
    m.lastUsedAt = Math.max(m.lastUsedAt || 0, disk.lastUsedAt || 0);
    if ((disk.yhAck || '') > (m.yhAck || '')) m.yhAck = disk.yhAck;
    diskText = text;
    return m;
  }
  function prune(d, t) {
    const keep = beijingDateKey(t - (KEEP_DAYS - 1) * DAY_MS);
    for (const k of Object.keys(d.days)) if (k < keep) delete d.days[k];
    for (const k of Object.keys(d.turns)) if (k < keep) delete d.turns[k];
  }
  function save() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty) return;
    const m = mergeDisk();
    prune(m, now());
    const text = JSON.stringify(m);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(fs, file, text);
    diskText = text; base = { ...m.turns }; dirty = false;
  }
  function touch() {
    dirty = true;
    if (saveDelayMs <= 0) { save(); return; }
    if (!timer) {
      timer = setTimeout(() => { timer = null; try { save(); } catch (e) { logger.warn?.('[community] 作息位保存失败：', e.message); } }, saveDelayMs);
      timer.unref?.();
    }
  }

  // 记一次使用动作；used=true 表示用户亲自操作（同时刷新 lastUsedAt，社区「在用」据此判断）；turn=true 表示 AI 答完一轮。
  function mark(t = now(), { used = false, turn = false } = {}) {
    const d = load(), p = beijingParts(t);
    if (!p) return;
    const k = beijingDateKey(t), bit = 1 << p.hour;
    let changed = false;
    if (!((d.days[k] || 0) & bit)) { d.days[k] = (d.days[k] || 0) | bit; changed = true; }
    if (used && t > (d.lastUsedAt || 0)) { d.lastUsedAt = t; changed = true; }
    if (turn) { d.turns[k] = (d.turns[k] || 0) + 1; changed = true; }
    if (changed) touch();
  }
  const fresh = () => mergeDisk();
  return {
    mark,
    lastUsedAt: () => fresh().lastUsedAt || 0,
    // 今天（北京时间）的日期、作息位、AI 答完轮数——心跳的 hd / hrs / trn 都按这一天。
    today(t = now()) { const k = beijingDateKey(t), m = fresh(); return { d: k, h: m.days[k] || 0, turns: m.turns[k] || 0 }; },
    // 前一天完整的作息位；前一天没用过、或已送达收件机，返回 null（心跳就不带 yh）。
    yesterday(t = now()) { const k = beijingDateKey(t - DAY_MS), m = fresh(), h = m.days[k] || 0; return h && m.yhAck !== k ? { d: k, h } : null; },
    // 带着 yh 的心跳已被收件机收下：这一天之后不再带。
    ackYesterday(d) { if (!DAY_RE.test(String(d || ''))) return; const m = load(); if (d > (m.yhAck || '')) { m.yhAck = d; touch(); } },
    flush() { try { save(); } catch (e) { logger.warn?.('[community] 作息位保存失败：', e.message); } },
    file,
  };
}

module.exports = { createUsageHours, KEEP_DAYS };
