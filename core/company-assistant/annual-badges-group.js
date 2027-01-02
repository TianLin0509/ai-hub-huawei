'use strict';
// 单独看一个群的这一年（2026-12-25）：读本机档案和从 WeLink 导出补进来的记录，只数条数、时刻和常见词。
// 不发给任何模型；结果里有群名和说话最多的几位的名字，只在本机显示，聊天原文不进结果。
const { dayNo, hourOf, dateOf, kindOf, plain, STOP, HALF, wordsIn } = require('./annual-badges-report').parts;
const DAY = 86400000, low = x => String(x || '').toLowerCase();
const NOISE = /RECALL|REVOKE|SYSTEM|NOTIFY|NOTICE|ROBOT/i;
const yieldLoop = () => new Promise(r => setImmediate(r));

// 本人在群里的样子：按发言排名和条数定，只说数得出来的
function tagOf(rank, speakers, mine) {
  if (!mine) return '安静的听众';
  if (rank === 1) return '全群话最多';
  if (rank <= 3) return '群里的顶梁柱';
  return rank <= Math.max(5, Math.round(speakers / 4)) ? '常驻发言人' : '偶尔冒泡';
}

async function analyzeGroup(archive, owner, settings, { id, name = '', now = Date.now(), signal, onProgress, onSamples } = {}) {
  if (!owner || archive.owner() !== owner || settings.archive === false) throw Error('unavailable');
  const { year, start, end } = require('./annual-badges-season').yearRange(now), XI = require('./welink-export-import');
  const AB = require('./annual-badges');
  const { sameAccount, sameStrict } = require('../self-distill/self-ids');
  const isMine = a => sameAccount(a, owner) || settings.extraIds?.some(x => sameStrict(a, x)) === true;
  const idx = archive.loadIndex(owner), imports = archive.imports(), im = imports.loadIndex(owner), meta = idx.convs[id], added = im.convs?.[id];
  const title = [name, meta?.name, added?.name].map(n => String(n || '').replace(/[(（]\d{5,20}[)）](?:\(\d+\))?$/, '').trim()).find(n => n && n !== id) || id; // 只在导出里有的群，名字取自文件名「群名(群号)」
  const why = AB.exclusion(settings), skip = archive.ignored(), hit = [title, meta?.name, ...(added?.names || [])].some(n => why({ id, name: n || '', group: true }) || skip(id, { name: n || '', group: true }));
  if (hit) return { empty: true, year, excluded: { name: 0, ignored: 1 } };
  const base = archive.read(owner, id, { since: start }), got = added ? imports.readChecked(owner, id) : { rows: [] };
  const rows = [...base, ...XI.dedupe(base.map(r => ({ at: r.at, a: r.a, t: r.t })), got.rows)];
  const seen = new Set(), speakers = new Map(), days = new Map(), hours = Array(24).fill(0), months = Array(12).fill(0), words = new Map();
  const sampleItems = [];
  const clock = at => { const s = new Date(at + 8 * 3600000).toISOString(); return s.slice(5, 7) + s.slice(8, 10) + ' ' + s.slice(11, 16); };
  let n = 0, m = 0, first = Infinity, last = 0, image = 0, file = 0, haha = 0, atMe = 0, chars = 0;
  const selves = [idx.names[owner], ...(settings.extraIds || []).map(x => idx.names[x])].filter(x => x && x.length >= 2);
  let k = 0;
  for (const r of rows) {
    if (++k % 512 === 0) { onProgress?.(0, 1, n); await yieldLoop(); signal?.throwIfAborted(); }
    const key = String(r?.id ?? '');
    if (!Number.isSafeInteger(r?.at) || r.at < start || r.at > end || !key || !r.a || seen.has(key) || NOISE.test(r.ct || '') || /撤回了一条消息|消息已撤回/.test(r.t || '')) continue;
    seen.add(key); n++;
    const mine = isMine(r.a), t = typeof r.t === 'string' ? r.t : '', a = mine ? 'me' : low(r.a), s = speakers.get(a) || { n: 0, name: '' };
    s.n++; if (!mine) s.name ||= idx.names[r.a] || r.n || ''; speakers.set(a, s); if (mine) m++;
    first = Math.min(first, r.at); last = Math.max(last, r.at);
    const d = dayNo(r.at); days.set(d, (days.get(d) || 0) + 1); hours[Math.floor(hourOf(r.at))]++; months[new Date(r.at + 8 * 3600000).getUTCMonth()]++;
    const kind = kindOf(r.ct, t.trim()); if (kind === 'image') image++; else if (kind === 'file') file++;
    if (kind !== 'text') continue;
    if (/哈{2,}/.test(t)) haha++;
    if (!mine && selves.some(x => t.includes('@' + x) || t.includes('＠' + x))) atMe++;
    if (onSamples && !AB.holdReason(t)) {
      const cleanBody = AB.maskSecrets(t.trim()).replace(/\s+/g, ' ');
      if (cleanBody && !/^\s*(?:>|引用|转发)/.test(cleanBody)) {
        const trimmed = Array.from(cleanBody).slice(0, 160).join('');
        const who = mine ? '我' : (s.name || '群友');
        sampleItems.push({ at: r.at, mine, body: trimmed.length, line: `${clock(r.at)} ${who}｜${trimmed}` });
      }
    }
    if (chars < 3000000) { const p = plain(t); chars += p.length; for (const w of wordsIn(p)) words.set(w, (words.get(w) || 0) + 1); }
  }
  signal?.throwIfAborted();
  if (archive.owner() !== owner) throw Error('account');
  if (!n) return { empty: true, year, excluded: { name: 0, ignored: 0 } };
  if (onSamples) {
    sampleItems.sort((a, b) => a.at - b.at);
    onSamples([{ ...AB.material(sampleItems), count: () => 0 }]);
  }
  const names = new Set([...Object.values(idx.names), ...[...speakers.values()].map(s => s.name)].filter(Boolean).flatMap(x => [low(x), ...wordsIn(x)].map(low)));
  const hide = (settings.ignoreKeywords || []).map(low).filter(Boolean);
  const top = [...words].filter(([w, c]) => c >= 3 && !STOP.has(w) && !STOP.has(low(w)) && !HALF.test(w) && !names.has(low(w)) && !hide.some(h => low(w).includes(h) || h.includes(low(w)))).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 12).map(([w, c]) => ({ w, n: c }));
  const order = [...speakers].sort((a, b) => b[1].n - a[1].n), rank = m ? order.findIndex(([a]) => a === 'me') + 1 : 0;
  const busiest = [...days].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0], peak = hours.indexOf(Math.max(...hours));
  const whole = !!meta?.oldestAt && meta.oldestAt < start + 2 * DAY || XI.reached(im, id, start), day = at => dateOf(dayNo(at));
  const others = order.filter(([a]) => a !== 'me').slice(0, 5).map(([a, s]) => ({ name: s.name || a, n: s.n }));
  return { year, group: { title, n, m, rank, speakers: speakers.size, days: days.size, others, months, hours, peak, topDay: { date: dateOf(busiest[0]), n: busiest[1] }, words: top, image, file, haha, atMe },
    people: [{ name: title, tag: tagOf(rank, speakers.size, m), n, m, r: n - m, whole, i: 0 }],
    first: day(first), last: day(last), partial: !!got.broken, scope: { from: day(first), to: day(last), convs: 1, messages: n, imported: got.rows.length ? { messages: got.rows.length } : null } };
}
module.exports = { analyzeGroup, tagOf };
