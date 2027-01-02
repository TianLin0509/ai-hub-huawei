'use strict';

const { spread } = require('./annual-badges');
const { parseJsonLoose } = require('./annual-json-parse');

const occasions = {
  newyear: '跨年祝福，回望今年的一件小事，说一句对明年的期待。',
  spring: '新春拜年，带点过年的喜气，祝对方新年顺遂。',
};
const tones = {
  warm: '走心温暖，真诚不煽情，45–140 字。',
  witty: '轻松幽默，善意打趣共同的经历，不调侃人，45–140 字。',
  brief: '简短得体，40–75 字。',
};
const fail = message => Object.assign(new Error(message), { user: true });
const compact = text => text.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const flat = text => text.replace(/\r?\n/g, '');
const controlGlobal = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = text => String(text ?? '').replace(controlGlobal, '').trim();

function fromMemory(story, card, usedImports) {
  const parts = story
    ? [story.title, ...story.paragraphs.map(p => p.text), story.award?.title, story.award?.text]
    : [card.relation, ...(card.topics || []).map(t => t.t), card.moment?.retell];
  const text = parts.filter(s => typeof s === 'string').map(cleanText).filter(Boolean).join('\n').trim();
  if (!text) return null;
  return { source: 'story', text, corpus: compact(text), usedImports: !!usedImports };
}

function fromArchive(sample, usedImports) {
  const segments = (sample?.segs || []).map(seg => seg.lines.flatMap(line => {
    const m = /^\d{4} \d\d:\d\d (我|对方)｜(.+)$/.exec(line);
    if (!m) return [];
    const body = cleanText(m[2]);
    if (!body) return [];
    return [{ line: line.replace(controlGlobal, ''), body }];
  })).filter(rows => rows.length);
  const meaningful = rows => Array.from(rows.map(r => r.body).join('').replace(/\[[^\]]{1,16}\]|[^\p{L}\p{N}]/gu, '')).length;
  const order = spread(segments.length);
  const first = order.find(i => meaningful(segments[i]) >= 30);
  if (first === undefined) throw fail('本机对话太少，暂时写不出专属祝福。');
  // 先保证至少有一段有效对话，其他片段沿时间轴均匀抽取，时间、说话人和换行也计入预算。
  let left = 3501;
  const picked = [];
  for (const i of new Set([first, ...order])) {
    const rows = [];
    for (const row of segments[i]) {
      if (row.line.length + 1 > left) break;
      left -= row.line.length + 1;
      rows.push(row);
    }
    if (rows.length) picked.push({ i, rows });
  }
  const rows = picked.sort((a, b) => a.i - b.i).flatMap(s => s.rows);
  return { source: 'archive', text: rows.map(r => r.line).join('\n'),
    corpus: compact(rows.map(r => r.body).join('')), usedImports: !!usedImports };
}

// 跨人只传固定词表的命中项，避免多条祝福开头雷同。
const openings = ['今年最庆幸', '这一年', '回想这一年', '还记得', '谢谢你', '新年快乐', '给你拜年', '过去一年', '最难忘的'];
function opening(text) {
  return openings.find(s => compact(text).startsWith(s));
}
function prompt({ occasion, tone, year }, mat, avoid) {
  const banned = openings.filter(s => avoid.has(s)).slice(0, 4);
  return [{ role: 'system', content: '只输出一个完整的 JSON 对象。' },
    { role: 'user', content: '请以“我”的第一人称，给这位老搭档写一条能直接发出去的私聊祝福。' + occasions[occasion] + tones[tone] +
      '\n像本人平时聊天一样自然，点出至少一个真实的共同经历或默契。不编造，不用“值此辞旧迎新之际”等群发套话。' +
      (banned.length ? '\n避免再以这些词开头：' + banned.join('、') + '。' : '') +
      '\n{"hook":"不超过24字的共同记忆点","text":"祝福正文"}\n' +
      year + ' 年两人的' + (mat.source === 'story' ? '共同记忆' : '私聊片段') + '：\n' + mat.text }];
}

const format = { reason: '请输出包含 hook 和 text 两个非空字符串的完整 JSON。' };

function validateGreeting(raw) {
  if (typeof raw !== 'string') return format;
  const obj = parseJsonLoose(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return format;
  if (typeof obj.hook !== 'string' || typeof obj.text !== 'string') return format;
  const hook = cleanText(obj.hook), text = cleanText(obj.text);
  const length = Array.from(flat(text)).length;
  if (!hook || Array.from(hook).length > 36 || length < 10 || length > 300) return format;
  return { greeting: { hook, text } };
}

async function writeGreeting(input, mat, { writer, signal, check, avoid = new Set() }) {
  const messages = prompt(input, mat, avoid);
  const timeoutMs = writer.mode === 'print' ? 240000 : 60000;
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    const deadline = AbortSignal.timeout(timeoutMs);
    const active = AbortSignal.any([signal, deadline]);
    let reply;
    try {
      reply = await writer.chat({ messages: [...messages], signal: active, timeoutMs, maxTokens: 2048, fast: false,
        check: () => { active.throwIfAborted(); check(); }, onText() {}, progress() {} });
      active.throwIfAborted();
    } catch (e) {
      check();
      if (e?.code === 'MODEL_SELECTION_CHANGED') throw fail('所选模型或来源已经变化，请重新选择。');
      throw fail(deadline.aborted || e?.name === 'TimeoutError' ? '写祝福超时，请稍后重试。' : '所选模型没能写完，请稍后重试。');
    }
    check();
    const result = validateGreeting(reply?.content);
    if (result.greeting) return result.greeting;
    if (attempt) throw fail('祝福未返回有效格式，请重试。');
    messages.push({ role: 'user', content: result.reason + '按原材料重新生成完整 JSON。' });
  }
}

function similar(a, b) {
  if (a.start && (a.start === b.start || a.end === b.end)) return true;
  if (Math.min(a.pairs.size, b.pairs.size) < 0.65 * Math.max(a.pairs.size, b.pairs.size)) return false;
  let common = 0;
  for (const pair of a.pairs) if (b.pairs.has(pair)) common++;
  return common > 0 && common / (a.pairs.size + b.pairs.size - common) >= 0.65;
}
function markSimilar(list) {
  const seen = new Map();
  const records = [...list].sort((a, b) => a.at - b.at).map(p => {
    const key = p.occasion + ':' + p.tone, group = seen.get(key) || [];
    const chars = Array.from(compact(p.text));
    const item = { account: p.account, start: chars.length >= 8 && chars.slice(0, 8).join(''),
      end: chars.length >= 8 && chars.slice(-8).join(''), pairs: new Set(chars.slice(1).map((c, i) => chars[i] + c)) };
    const match = group.some(prev => prev.account !== item.account && similar(prev, item));
    group.push(item); seen.set(key, group);
    return { ...p, similar: match };
  });
  return records.reverse();
}

module.exports = { occasions, tones, fromMemory, fromArchive, opening, validateGreeting, writeGreeting, markSimilar };
