'use strict';
// 「问问 Hub」接口化的选章（2026-12-05）：整本说明书约 5.6 万字，超过接口模型的舒适上下文，也白烧 token。
// 做法：把说明书切成小块（三级标题一块；第 4 节常见问题按每张「Q：」卡一块；第 5 节按版本一块），
// 按问题与每块的字面重合打分（汉字二元组 + 英文词，按稀有度加权；标题和「也有人这么问」行加倍），
// 固定带上界面地图和「能答什么」两块，再按分数从高到低装到预算（默认 15000 字）为止，按原书顺序拼回。
// 再从 feature-index.json（界面功能索引）里挑出最相关的几条入口，附在最前面帮模型写点击路径。
// 纯本地计算，不调模型、不读网络；同一份说明书的切块与词频只算一次。
const fs = require('node:fs');
const path = require('node:path');

const BUDGET = 15000;
const ALWAYS = [/^###\s*2\.1\b/, /^###\s*2\.4\b/, /^##\s*7\./]; // 左侧导航、设置菜单、「问问 Hub 能答什么」
const MAX_INDEX_ITEMS = 8;
const MAX_CHUNK = 4800; // 超过此长度的三级节按顶层条目拆分，避免单个超长节吃光预算
const TARGET_SUBCHUNK = 3600;

function splitOversized(title, part) {
  const trimmed = part.trimEnd();
  if (trimmed.length <= MAX_CHUNK) return [{ title, head: title, text: trimmed }];
  const items = trimmed.split(/\n(?=- \*\*)/);
  if (items.length <= 1) return [{ title, head: title, text: trimmed }];
  const intro = items.shift().trimEnd();
  const out = [];
  let buf = [];
  let bufLen = intro.length;
  const flush = () => {
    if (!buf.length) return;
    const topics = buf.map(it => (/\*\*([^*\n]+)\*\*/.exec(it) || [])[1] || '').filter(Boolean);
    out.push({ title, head: [title, ...topics].join(' '), text: `${intro}\n\n${buf.join('\n')}`.trimEnd() });
    buf = [];
    bufLen = intro.length;
  };
  for (const item of items) {
    if (buf.length && bufLen + item.length + 2 > TARGET_SUBCHUNK) flush();
    buf.push(item);
    bufLen += item.length + 1;
  }
  flush();
  return out;
}

// 切块：返回 [{ i, title, head, text }]；head 是参与加倍打分的「标题 + 也有人这么问」。
function chunk(manual) {
  const out = [];
  const parts = String(manual || '').replace(/\r\n/g, '\n').split(/\n(?=#{1,3} )/);
  for (const part of parts) {
    const title = part.split('\n')[0].trim();
    if (/^##\s*4\./.test(title)) {
      const cards = part.split(/\n(?=\*\*Q：)/);
      const intro = cards.shift();
      if (intro.trim()) out.push({ title, head: title, text: intro });
      for (const card of cards) {
        const lines = card.split('\n');
        const head = [lines[0], ...lines.filter(l => /^也有人这么问/.test(l))].join(' ');
        out.push({ title: lines[0].replace(/\*/g, '').trim(), head, text: card.trimEnd() });
      }
      continue;
    }
    for (const sub of splitOversized(title, part)) out.push(sub);
  }
  return out.map((c, i) => ({ ...c, i }));
}

// 词：汉字二元组 + 英文/数字词（小写）；单个汉字不计（太泛）。
function terms(text) {
  const s = String(text || '').toLowerCase();
  const set = new Set();
  for (const w of s.match(/[a-z][a-z0-9.+-]{1,}|\d+(?:\.\d+)+/g) || []) set.add(w);
  for (const run of s.match(/[㐀-鿿]+/g) || []) for (let k = 0; k + 1 < run.length; k++) set.add(run.slice(k, k + 2));
  return set;
}

// 口语 → 说明书用词（只补少量高频同义，避免「怎么弄」「咋」这类问法完全打不中）。
const SYNONYMS = [
  [/咋|怎么弄|咋弄|怎么搞|如何/g, '怎么'], [/卡住|卡死|没反应|不动了|没动静/g, '没反应 卡住'], [/闪退|打不开|起不来|启动不了/g, '打不开 闪退'],
  [/升级|更新/g, '升级 更新'], [/登不上|登录不了|登陆/g, '登录'], [/黑屏|黑乎乎|黑漆漆|啥也没有|什么都不显示|啥都不显示/g, '全黑 黑屏 不显示'], [/大模型|ai模型/gi, '模型'],
  [/日志|log/gi, '日志'], [/记录|历史/g, '记录'], [/字幕/g, '字幕 会议'], [/数字人|分身/g, '分身'], [/桌宠|宠物/g, '桌宠'],
  [/key|密钥|秘钥/gi, 'key API'], [/D盘|d 盘|d盘/gi, 'D 盘 目录'], [/重置|恢复默认|清空/g, '重置 清空'],
];
function expand(question) {
  let q = String(question || '');
  for (const [re, add] of SYNONYMS) if (re.test(q)) { q += ' ' + add; re.lastIndex = 0; }
  return q;
}

const cache = new Map(); // manual 文本 → { chunks, df }
function prepare(manual) {
  if (cache.has(manual)) return cache.get(manual);
  const chunks = chunk(manual).map(c => ({ ...c, terms: terms(c.text), headTerms: terms(c.head) }));
  const df = new Map();
  for (const c of chunks) for (const t of c.terms) df.set(t, (df.get(t) || 0) + 1);
  const prepared = { chunks, df, n: chunks.length };
  if (cache.size > 4) cache.clear();
  cache.set(manual, prepared);
  return prepared;
}

function score(question, prepared) {
  const q = terms(expand(question));
  const idf = t => Math.log(1 + prepared.n / (1 + (prepared.df.get(t) || 0)));
  return prepared.chunks.map(c => {
    let s = 0;
    for (const t of q) {
      if (!prepared.df.has(t)) continue;
      if (c.terms.has(t)) s += idf(t);
      if (c.headTerms.has(t)) s += 1.5 * idf(t);
    }
    // 长块（如整节）稍降权，免得一大块吃光预算；第 5 节旧版本记录只作补充。
    const len = c.text.length;
    if (len > 2500) s *= 0.8;
    if (/^###\s*v\d/.test(c.title)) s *= 0.7;
    return { c, s };
  });
}

// 主入口：返回 { text, picked:[标题], chars, total }。
function pick(manual, question, { budget = BUDGET, history = [] } = {}) {
  const prepared = prepare(String(manual || ''));
  const past = (Array.isArray(history) ? history : []).slice(-2).map(h => h && h.q ? String(h.q) : '').join(' ');
  const scored = score(`${question} ${question} ${past}`, prepared); // 本问加倍，追问时带上前两问
  const chosen = new Set();
  let used = 0;
  for (const c of prepared.chunks) {
    if (ALWAYS.some(re => re.test(c.title)) || c.i === 0) { chosen.add(c.i); used += c.text.length + 2; }
  }
  const ranked = scored.filter(x => x.s > 0 && !chosen.has(x.c.i)).sort((a, b) => b.s - a.s);
  for (const { c } of ranked) {
    if (used + c.text.length + 2 > budget) {
      // 特别长的块（超过剩余预算）截头部给模型，但只截一次，避免碎片化。
      const room = budget - used - 40;
      if (room > 800 && !chosen.has(`cut-${c.i}`)) { chosen.add(c.i); chosen.add(`cut-${c.i}`); c.cut = room; used = budget; }
      continue;
    }
    chosen.add(c.i); used += c.text.length + 2;
    if (used >= budget - 200) break;
  }
  const blocks = prepared.chunks.filter(c => chosen.has(c.i)).map(c => chosen.has(`cut-${c.i}`) ? c.text.slice(0, c.cut) + '\n…（本节其余内容略）' : c.text);
  // 同一节下的卡片前补上节标题，方便模型知道是「常见问题」。
  const text = blocks.join('\n\n');
  return { text, picked: prepared.chunks.filter(c => chosen.has(c.i)).map(c => c.title), chars: text.length, total: String(manual || '').length };
}

// 界面功能索引：挑最相关的几条「名称 · 位置 · 说明」，帮模型写出点击路径。
let indexCache = null;
function loadIndex(file = path.join(__dirname, 'feature-index.json')) {
  if (indexCache && indexCache.file === file) return indexCache.items;
  let items = [];
  try { items = JSON.parse(fs.readFileSync(file, 'utf8')).items || []; } catch { items = []; }
  indexCache = { file, items };
  return items;
}
function indexHints(question, { items = loadIndex(), max = MAX_INDEX_ITEMS } = {}) {
  const q = terms(expand(question));
  const rows = items.map(it => {
    const line = `${it.name || ''}｜${it.where || ''}｜${it.desc || ''}`;
    const t = terms(line), nameT = terms(it.name || '');
    let s = 0; for (const w of q) { if (t.has(w)) s += 1; if (nameT.has(w)) s += 2; }
    return { line, s };
  }).filter(r => r.s >= 2).sort((a, b) => b.s - a.s).slice(0, max);
  return rows.map(r => '- ' + r.line);
}

module.exports = { BUDGET, chunk, terms, expand, pick, indexHints, loadIndex };
