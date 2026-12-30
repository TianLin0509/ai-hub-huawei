'use strict';
// 「年度来信」的材料：本人这一年对 Agent 说过的话，从会话搜索的索引库里取，按月均匀抽样。
// 索引里的「我的提问」还混着自动派发的内容（团队消息、任务书、系统提醒、定时追问），这里先滤掉，不然信会写成工作总结。
const ZONE = 8 * 3600000; // 和年度徽章一样按北京时间
const LINE = 400, MIN = 6;
const local = at => new Date(at + ZONE);
const dayOf = at => local(at).toISOString().slice(0, 10);

const DROP = [
  /^[[【](?!引用会话)/, // 【团队消息】【系统指令】【Hub 通知】、[当前对话] [用户消息] 一类外壳
  /^<\/?[a-z][\w-]*[\s>]/i, /^\/[\w:-]+(?:\s|$)/, // 注入块、斜杠命令
  /^(?:#{1,4}\s|-{3,}|```|\|)/, // 成篇的 Markdown，多半是任务书
  /^"?(?:[A-Za-z]:[\\/]|\\\\|\/(?:mnt|home|Users)\/)\S*"?\s*$/, // 只有一个路径
  /^[A-Z][A-Z\d_-]*$/, /^(?:System|User|Assistant):/i, /^请?调用\s*(?:MCP|\w+\s*工具)/i,
  /^(?:你是(?:一[个位名]|本|四|该)|你的(?:角色|任务|身份)|请(?:只|仅)(?:输出|回复|返回)|You are |Your (?:task|role)|Please (?:analyze|respond|return))/i,
  /(?:只|仅)(?:输出|回复|返回)(?:一个)?\s*(?:JSON|OK|一个字|两个字|一句)|任务书|交卷|回执编号|\bworktree\b.*\bHEAD\b/i,
];
// 一条「我的提问」里本人亲口说的那部分；不是本人说的返回空串
function spoken(raw) {
  if (String(raw || '').length > 60000) return '';
  let t = String(raw || '').replace(/<pasted_content\b[\s\S]*?(?:<\/pasted_content[^>]*>|$)/gi, ' ')
    .replace(/<image\b[^>]*>(?:[\s\S]*?<\/image>)?|\[Image\s*#?\d*[^\]]{0,80}\]/gi, ' ').replace(/```[\s\S]*?(?:```|$)/g, ' ').trim();
  t = t.replace(/^【引用会话】[^\n]*\n?/, '').trim();
  if (!t || t.length > 1200) return ''; // 太长的基本是贴进来的材料或自动生成的任务
  if (DROP.some(re => re.test(t)) || require('./company-assistant/annual-badges').isInstruction(t)) return '';
  t = t.replace(/"?(?:[A-Za-z]:[\\/]|\\\\)[^\s"'，。；、）)]+"?/g, '[文件]').replace(/https?:\/\/\S+/gi, '[链接]').replace(/<\/?材料>/g, ' ').replace(/\s+/g, ' ').trim();
  return t.replace(/\[(?:文件|链接)\]/g, '').replace(/[\s\p{P}\p{S}\d]/gu, '').length < 2 ? '' : t;
}
// 0、1/2、1/4、3/4…：取到哪停都覆盖整段时间
function spread(n) { return require('./company-assistant/annual-badges').spread(n); }

// rows：[{ text, at }]，按时间先后。返回统计和抽样（总字数不超过 maxChars）。
function pickNotes(rows, { maxChars = 26000, mask = s => s } = {}) { return choose(rows.map(r => ({ at: r.at, t: spoken(r.text) })), { maxChars, mask }); }
function choose(rows, { maxChars = 26000, mask = s => s } = {}) {
  const shape = t => t.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, '').slice(0, 60);
  const said = [], exact = new Set(), times = new Map();
  for (const r of rows) {
    const { t } = r; if (!t || !(r.at > 0)) continue;
    const once = Math.floor(r.at / 60000) + t.slice(0, 80); // 群聊里同一句会记进每个成员的记录
    if (exact.has(once)) continue; exact.add(once);
    said.push({ at: r.at, t });
    const k = shape(t); times.set(k, (times.get(k) || 0) + 1);
  }
  // 同一个开头反复出现的长句是模板；「继续」这种短句是本人的口头禅，留着算数但不占抽样
  const own = said.filter(x => x.t.length <= 20 || times.get(shape(x.t)) < 4);
  if (!own.length) return { count: 0, days: 0, months: Array(12).fill(0), late: 0, first: null, last: null, often: [], notes: [] };
  const months = Array(12).fill(0), days = new Set(), short = new Map(); let late = 0;
  for (const x of own) {
    const d = local(x.at), h = d.getUTCHours();
    months[d.getUTCMonth()] += 1; days.add(dayOf(x.at)); if (h >= 23 || h < 5) late += 1;
    if (x.t.length <= 12) short.set(x.t, (short.get(x.t) || 0) + 1);
  }
  // 每个月先各拿一份等额的字数，没用完的再按月轮流补
  const by = Array.from({ length: 12 }, () => []), seen = new Set();
  for (const x of own) { const k = shape(x.t); if (x.t.length < MIN || seen.has(k)) continue; seen.add(k); by[local(x.at).getUTCMonth()].push(x); }
  const queue = by.map(list => spread(list.length).map(i => list[i])), used = Array(12).fill(0), out = []; let total = 0;
  for (let moved = true; moved && total < maxChars;) {
    moved = false;
    const m = queue.map((q, i) => i).filter(i => queue[i].length).sort((a, b) => used[a] - used[b])[0];
    if (m === undefined) break;
    const x = queue[m].shift(), full = mask(x.t), text = full.length > LINE ? full.slice(0, LINE) + '…' : full, cost = text.length + 14;
    moved = true; used[m] += cost;
    if (total + cost > maxChars) break;
    total += cost; out.push({ at: x.at, t: text });
  }
  out.sort((a, b) => a.at - b.at);
  const often = [...short].filter(([t, n]) => n >= 5 && /\p{Script=Han}/u.test(t)).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t, n]) => ({ t: mask(t), n }));
  return { count: own.length, days: days.size, months, late, first: own[0].at, last: own.at(-1).at, often, notes: out };
}
// 大库一年有几万条：一段一段读，边读边滤，原文不全留在内存里；每段之间让一让，不耽误同时在搜的人
async function yearNotes(db, { start, end, maxChars, hide = [] } = {}) {
  const off = hide.map(x => String(x || '').trim().toLowerCase()).filter(x => x.length > 1), kept = t => !off.some(x => t.toLowerCase().includes(x));
  const from = Number(start) || 0, to = Number(end) || Date.now(), rows = [], step = 10 * 86400000;
  const q = db.prepare("SELECT text, timestamp AS at FROM docs WHERE scope='user' AND timestamp>=? AND timestamp<=? ORDER BY timestamp");
  for (let a = from; a <= to; a += step) {
    for (const r of q.iterate(a, Math.min(to, a + step - 1))) { const t = spoken(r.text); if (t && kept(t)) rows.push({ at: r.at, t }); }
    await new Promise(r => setImmediate(r));
  }
  return choose(rows, { maxChars, mask: require('./company-assistant/annual-badges').maskSecrets });
}
module.exports = { yearNotes, pickNotes, spoken };
