'use strict';
// WeLink 的聊天记录目录。只看选中的一层及三个明确的分类，不递归扫描磁盘。
const path = require('node:path');
const fs = require('node:fs');
const types = new Map([['联系人', 'person'], ['固定群', 'fixed'], ['讨论组', 'discussion']]);
const isRoot = name => /^HistoryRecord(?:\s*[(（]\d+[)）])?$/i.test(name);
const category = file => types.get(path.basename(path.dirname(file))) || '';
const pause = () => new Promise(resolve => setImmediate(resolve));

async function discover(selected, { signal } = {}) {
  const files = [];
  let unreadable = 0, other = 0;
  const check = () => signal?.throwIfAborted();
  async function walk(dir, level, expected) {
    check();
    let list;
    try {
      const st = await fs.promises.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) { unreadable++; return; }
      // 允许用户所选目录的上层已做文件夹重定向。下层必须仍是原目录的直接子项。
      const real = await fs.promises.realpath(dir);
      if (expected && path.relative(expected, real)) { unreadable++; return; }
      expected = real;
      list = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch { unreadable++; return; }
    for (const entry of list) {
      check();
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) { unreadable++; continue; }
      if (entry.isDirectory()) {
        const child = path.join(expected, entry.name);
        if (level === 'parent' && /^message$/i.test(entry.name)) await walk(file, 'message', child);
        else if ((level === 'parent' || level === 'message') && isRoot(entry.name)) await walk(file, 'root', child);
        else if ((level === 'root' || level === 'parent') && types.has(entry.name)) await walk(file, 'category', child);
      } else if (entry.isFile() && (level === 'root' || level === 'category')) {
        if (!/\.txt$/i.test(entry.name)) { other++; continue; }
        files.push({ path: file, name: entry.name, category: category(file), dir, realDir: expected });
        if (files.length % 200 === 0) await pause();
      }
    }
  }
  const name = path.basename(selected);
  await walk(selected, types.has(name) ? 'category' : isRoot(name) ? 'root' : 'parent');
  return { files, unreadable, other };
}
// 只返回会话级数字。双向联系要求北京时间同一天双方都说过话，不把群员算成私聊伙伴。
function summarize(rows, { start, end }, isMine) {
  const ids = new Set(), days = new Map(), speakers = new Set();
  const months = Array(12).fill(0);
  let mine = 0, laughs = 0, from = Infinity, to = 0;
  for (const r of rows) {
    if (!r.id || !r.a || !Number.isSafeInteger(r.at) || r.at < start || r.at > end || ids.has(r.id) ||
        /RECALL|REVOKE|SYSTEM|NOTIFY|NOTICE|ROBOT/i.test(r.ct || '') || /撤回了一条消息|消息已撤回/.test(r.t || '')) continue;
    ids.add(r.id);
    const me = !!isMine(r.a), day = Math.floor((r.at + 28800000) / 86400000);
    const bucket = days.get(day) || { n: 0, sides: 0 };
    months[new Date(day * 86400000).getUTCMonth()]++;
    bucket.n++; bucket.sides |= me ? 1 : 2; days.set(day, bucket);
    speakers.add(me ? '' : String(r.a).toLowerCase());
    if (me) mine++;
    if (/哈{2,}/.test(r.t || '')) laughs++;
    from = Math.min(from, r.at); to = Math.max(to, r.at);
  }
  if (!ids.size) return null;
  let streak = 0, chain = 0, previous = -2, peak = 0, date = '', mutual = 0;
  for (const [d, b] of [...days].sort(([a], [b]) => a - b)) {
    if (b.n > peak) { peak = b.n; date = new Date(d * 86400000).toISOString().slice(0, 10); }
    if (b.sides === 3) { mutual++; chain = d === previous + 1 ? chain + 1 : 1; previous = d; streak = Math.max(streak, chain); }
  }
  return { n: ids.size, days: days.size, mineDays: [...days.values()].filter(d => d.sides & 1).length, months, mine, speakers: speakers.size, mutual, streak, laughs, peak, date, from, to };
}

async function browse({ owner, archive, index, imported, people, check, signal, now, isMine, excluded }) {
  const range = require('./annual-badges-season').yearRange(now);
  const { dedupe } = require('./welink-export-import');
  const { sameAccount } = require('../self-distill/self-ids');
  const all = [], store = archive.imports();
  let partial = 0, next = 0;
  const groupIds = new Set([index, imported].flatMap(v => Object.keys(v.convs).filter(id => v.convs[id]?.group === true)));
  const candidates = [...people.values()].map(p => ({ ...p, type: 'person' }));
  for (const id of groupIds) {
    const meta = index.convs[id], more = imported.convs[id];
    if (!/^\d{5,20}$/.test(id) || meta?.group === false || more?.group === false) continue;
    const type = ['fixed', 'discussion'].includes(more?.category) ? more.category : 'group';
    candidates.push({ id, meta, type, keys: more ? [id] : [], name: meta?.name || more?.name || id });
  }
  for (const { id, name, meta, type, keys } of candidates) {
    if (Date.now() >= next) { await pause(); signal.throwIfAborted(); check(); next = Date.now() + 40; }
    const group = type !== 'person', extras = keys.map(k => imported.convs[k]);
    if (!group && (groupIds.has(id) || keys.some(k => groupIds.has(k)))) continue;
    const labels = [name, meta?.name, ...extras.flatMap(m => [m.name, ...(m.names || [])])].filter(Boolean);
    const aliases = group ? [] : extras.flatMap(m => m.alts || []);
    if ([id, ...keys, ...aliases].some(a => (!group && isMine(a)) || labels.some(n => excluded(a, { name: n, group })))) continue;
    const canonical = row => !group && row.a && !isMine(row.a) && [id, ...aliases].some(a => sameAccount(a, row.a)) ? { ...row, a: id } : row;
    try {
      const have = meta ? archive.read(owner, id, { since: range.start }).map(canonical) : [];
      const more = keys.map(k => store.readChecked(owner, k));
      if (more.some((m, i) => m.broken || (m.missing && extras[i]?.rows))) partial++;
      const rows = have.concat(dedupe(have, more.flatMap(m => m.rows).map(canonical)));
      const stats = summarize(rows, range, isMine);
      if (stats) all.push({ account: id, name: String(name || id).slice(0, 80), type, ...stats });
    } catch { partial++; }
  }
  return { year: range.year, partial, entries: all.sort((a, b) => b.n - a.n || b.days - a.days || a.account.localeCompare(b.account)) };
}
module.exports = { category, discover, isRoot, summarize, browse };
