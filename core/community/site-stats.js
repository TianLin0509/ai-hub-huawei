'use strict';
// 社区「全站动态」的收件机汇总（2026-12-10）：全站作息热力图 + 部门分布。只出全站汇总，不进榜单，也不和昵称一起出现。
// 输入是 hub-store 的 recent（逐日：ids 当天来过的设备、hr 当天作息位、tn 当天 AI 答完轮数分档）和 devices（每台最新一条心跳）。
// 输出 site = {
//   day: 今天, heat: { w: 周一到周五 × 24 小时的平均台数, wd: 每个星期几取了几天, today: 今天 24 小时各几台 },
//   dept: { rows: [{ n: 部门, b: 产品线, o: 今日打开, a: 其中用了 AI }], other: { o, a, k: 合并的部门数 },
//           bgs: [{ n: 产品线, o, a }], bgOther: 同 other, unk: { o, a } 没报部门的（含并不进「其他」的零散部门）, total: { o, a } } }
// 匿名规则（2026-12-10 复审 P1-3）：
//   - 今天全站不足 5 台时整段不出；
//   - 不足 5 台的部门并入「其他」；「其他」合计仍不足 5 台时再并入「未上报部门」，任何一行都不会小于 5 台；
//   - 按产品线只用「按部门」里单列出来的行汇总，「其他」原样单列一行，两张表相减推不出任何被合并的部门。

const MIN_DEPT = 5;
const MAX_ROWS = 30;
const MAX_BGS = 16;
const RECENT_DAYS = 14;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

// 轮数分档：0 / 1–5 / 6–20 / 21–50 / 50 以上 → 0–4。
function turnTier(n) {
  const x = Math.max(0, Math.floor(Number(n) || 0));
  return x === 0 ? 0 : x <= 5 ? 1 : x <= 20 ? 2 : x <= 50 ? 3 : 4;
}

// 「本部门英文名, 产品线缩写(BG)」→ { dept, bg }；没有逗号的整段当部门、产品线为空。
function parseDept(text) {
  const s = String(text || '').trim();
  if (!s) return { dept: '', bg: '' };
  const i = s.lastIndexOf(',');
  if (i <= 0) return { dept: s, bg: '' };
  const dept = s.slice(0, i).trim(), bg = s.slice(i + 1).trim();
  return dept ? { dept, bg } : { dept: bg, bg: '' };
}

const keyToUtc = k => Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)));
const weekdayOf = k => new Date(keyToUtc(k)).getUTCDay();
const r1 = v => Math.round(v * 10) / 10;
const byOpen = (a, b) => b.o - a.o || b.a - a.a || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0);

function hourCounts(hr) {
  const c = new Array(24).fill(0);
  for (const bits of Object.values(hr || {})) {
    const b = Number(bits) || 0;
    if (!b) continue;
    for (let h = 0; h < 24; h++) if (b & (1 << h)) c[h] += 1;
  }
  return c;
}

// 按产品线：只由单列出来的部门行汇总（每行都 ≥ 5 台，汇总自然也 ≥ 5），「其他」不归任何产品线、单列一行。
function bgsFromRows(rows) {
  const m = new Map();
  for (const r of rows) {
    const n = r.b || '未标注产品线';
    const g = m.get(n) || { n, o: 0, a: 0 };
    g.o += r.o; g.a += r.a; m.set(n, g);
  }
  return [...m.values()].sort(byOpen).slice(0, MAX_BGS);
}

// 「其他」合计不足 minK 台时并入「未上报部门」，不单列（防止只并了一两台时直接看出人数）。
function settleOther(dept, minK) {
  const other = { ...dept.other }, unk = { ...dept.unk };
  if (other.o > 0 && other.o < minK) { unk.o += other.o; unk.a += other.a; other.o = 0; other.a = 0; other.k = 0; }
  return { ...dept, other, bgOther: { ...other }, unk, bgs: bgsFromRows(dept.rows) };
}

function computeSiteStats({ recent = {}, devices = {}, todayK, minK = MIN_DEPT, maxRows = MAX_ROWS } = {}) {
  const todayRec = recent[todayK] || {};
  const todayIds = Object.keys(todayRec.ids || {});
  // 今天全站不足 minK 台：整段不出（和榜单的匿名门槛一致）。
  if (todayIds.length < minK) return null;
  // 作息：今天以前、最近两周（与 recent 保留天数一致）的工作日，只取已经有作息位的日子（新版本升级前的日子不算）。
  const oldest = new Date(keyToUtc(todayK) - (RECENT_DAYS - 1) * 86400000).toISOString().slice(0, 10);
  const sum = Array.from({ length: 5 }, () => new Array(24).fill(0)), wd = [0, 0, 0, 0, 0];
  for (const [k, day] of Object.entries(recent)) {
    if (!DAY_KEY_RE.test(k) || k >= todayK || k < oldest || !day || !day.hr || !Object.keys(day.hr).length) continue;
    const w = weekdayOf(k);
    if (w < 1 || w > 5) continue;
    const c = hourCounts(day.hr);
    for (let h = 0; h < 24; h++) sum[w - 1][h] += c[h];
    wd[w - 1] += 1;
  }
  const w = sum.map((row, i) => row.map(v => (wd[i] ? r1(v / wd[i]) : 0)));
  const today = hourCounts(todayRec.hr);

  // 部门：今天来过的设备，部门取该设备最新一次心跳；用了 AI＝今天报过的轮数分档 > 0。
  const tn = todayRec.tn || {};
  const depts = new Map(), unk = { o: 0, a: 0 }, total = { o: 0, a: 0 };
  for (const h of todayIds) {
    const dev = devices[h];
    const ai = (Number(tn[h]) || 0) > 0 ? 1 : 0;
    total.o += 1; total.a += ai;
    const raw = dev && dev.s && typeof dev.s.dpt === 'string' ? dev.s.dpt : '';
    const { dept, bg } = parseDept(raw);
    if (!dept) { unk.o += 1; unk.a += ai; continue; }
    const key = dept + '\u0000' + bg;
    const row = depts.get(key) || { n: dept, b: bg, o: 0, a: 0 };
    row.o += 1; row.a += ai; depts.set(key, row);
  }
  const rows = [], other = { o: 0, a: 0, k: 0 };
  for (const r of [...depts.values()].sort(byOpen)) {
    if (r.o >= minK && rows.length < maxRows) rows.push(r);
    else { other.o += r.o; other.a += r.a; other.k += 1; }
  }
  return { day: todayK, heat: { w, wd, today }, dept: settleOther({ rows, other, unk, total }, minK) };
}

// 心跳回复要守 8 KB：部门只留前 n 个，其余并进「其他」（合计不变），产品线随之重算，同样不会出现不足 5 台的行。
function trimSite(site, n, minK = MIN_DEPT) {
  if (!site || !site.dept || !Array.isArray(site.dept.rows) || site.dept.rows.length <= n) return site;
  const keep = site.dept.rows.slice(0, n), drop = site.dept.rows.slice(n);
  const other = { ...site.dept.other };
  for (const r of drop) { other.o += r.o; other.a += r.a; other.k += 1; }
  return { ...site, dept: settleOther({ ...site.dept, rows: keep, other }, minK) };
}

// 读黑板 / 读缓存时的清洗：只留结构里的字段，数字钳到非负，文字限长。
const nn = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const ni = v => Math.floor(nn(v));
const txt = (v, max = 80) => [...String(typeof v === 'string' ? v : '')].slice(0, max).join('');
const cleanOther = o => ({ o: ni(o && o.o), a: ni(o && o.a), k: ni(o && o.k) });
const cleanRow = r => ({ n: txt(r && r.n), b: txt(r && r.b), o: ni(r && r.o), a: ni(r && r.a) });
function sanitizeSite(site) {
  if (!site || typeof site !== 'object' || !site.heat || !site.dept) return null;
  const row24 = a => Array.from({ length: 24 }, (_, h) => r1(nn(Array.isArray(a) ? a[h] : 0)));
  const heat = {
    w: Array.from({ length: 5 }, (_, i) => row24(Array.isArray(site.heat.w) ? site.heat.w[i] : null)),
    wd: Array.from({ length: 5 }, (_, i) => ni(Array.isArray(site.heat.wd) ? site.heat.wd[i] : 0)),
    today: row24(site.heat.today).map(Math.floor),
  };
  const dp = site.dept;
  const list = (a, max) => (Array.isArray(a) ? a.slice(0, max).filter(x => x && typeof x === 'object').map(cleanRow).filter(r => r.n) : []);
  return {
    day: DAY_KEY_RE.test(String(site.day || '')) ? site.day : '',
    heat,
    dept: {
      rows: list(dp.rows, MAX_ROWS), other: cleanOther(dp.other),
      bgs: list(dp.bgs, MAX_BGS).map(({ b: _b, ...r }) => r), bgOther: cleanOther(dp.bgOther),
      unk: { o: ni(dp.unk && dp.unk.o), a: ni(dp.unk && dp.unk.a) }, total: { o: ni(dp.total && dp.total.o), a: ni(dp.total && dp.total.a) },
    },
  };
}

module.exports = { computeSiteStats, sanitizeSite, trimSite, bgsFromRows, turnTier, parseDept, hourCounts, MIN_DEPT, MAX_ROWS, MAX_BGS };
