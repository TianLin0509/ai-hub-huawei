'use strict';
// 年度记忆问答（多轮全年记忆搜索引擎）。基于本机 FTS5 索引检索私聊+群聊相关片段交给所选模型回答，保留真实伙伴姓名、群聊来源与上下文细节。
const { cleanSeedName } = require('./identity');
const { parseJsonLoose, extractJsonField, stripCodeFences } = require('./annual-json-parse');
const fail = message => Object.assign(new Error(message), { user: true });
// 仅过滤会破坏界面显示或伪造排版方向的不可见控制字符，不拦截正常问题、链接、人名或话题。
const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = s => String(s ?? '').replace(/\r\n?/g, '\n').replace(controlChars, '').trim();
const compact = s => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const size = s => Array.from(s).length;

function checkQuestion(value) {
  const q = typeof value === 'string' ? value.replace(controlChars, '').trim() : '';
  if (size(q) < 2 || size(q) > 500) throw fail('请输入 2 到 500 字的问题。');
  return q;
}

function query(question, people, accounts = []) {
  const q = question.normalize('NFKC').toLowerCase();
  const named = new Set(), months = new Set(), terms = new Set();
  let rest = q;
  people.forEach(({ name }, i) => {
    const raw = name?.normalize('NFKC').trim().toLowerCase() || '';
    const short = cleanSeedName(raw, accounts[i] || '').split(/[（(【]/)[0].trim();
    const candidates = [...new Set([raw, short].filter(n => Array.from(n).length >= 2))].sort((a, b) => b.length - a.length);
    for (const n of candidates) {
      if (q.includes(n)) { named.add(i); rest = rest.replaceAll(n, ' '); break; }
    }
  });
  rest = rest.replace(/(?<!\d)(1[0-2]|0?[1-9])\s*月|上半年|下半年|年初|年底/g, (word, m) => {
    const range = { 上半年: [1, 6], 下半年: [7, 12], 年初: [1, 3], 年底: [10, 12] }[word] || [+m, +m];
    for (let i = range[0]; i <= range[1]; i++) months.add(i);
    return ' ';
  }).replace(/这一年|今年|我的|什么|哪些|有没有|怎么|最常|哪类|哪段时间|哪位|同事|伙伴|一起|帮我|我和|说过|聊过|讨论过|关于|我在忙|我做了|我做过/g, ' ');
  for (const token of rest.match(/[a-z0-9][a-z0-9._-]*|\p{Script=Han}{2,}/gu) || []) {
    if (/^[a-z0-9]/.test(token)) { if (token.length >= 2) terms.add(token); }
    else for (let n = 2; n <= 4; n++) for (let j = n; j <= token.length; j++) terms.add(token.slice(j - n, j));
  }
  const general = !named.size && !months.size && /最常|最忙|最[多频]|老搭档|哪段时间|重要决定|约定|忘掉|回顾|总结|做了什么|做过什么|忙了什么|哪些事|哪些问题|帮同事|评价|协作|关系|风格|特点|表现|排名|一共/.test(q);
  return { named, months, terms, general };
}

function searchMaterial(samples, question, { people = [], accounts = [], month: filterMonth = 0, peer: filterPeer = '', history = [] } = {}) {
  const histTail = Array.isArray(history) ? history.slice(-2).map(h => String(h?.q || '').trim()).filter(Boolean).join(' ') : '';
  const mergedQ = histTail ? (String(question || '') + ' ' + histTail) : question;
  const { named, months, terms, general } = query(mergedQ, people, accounts);
  const wantMonth = Number.isInteger(Number(filterMonth)) && Number(filterMonth) >= 1 && Number(filterMonth) <= 12 ? Number(filterMonth) : 0;
  const wantPeer = String(filterPeer || '').trim().toLowerCase();
  const candidates = [];
  for (const [i, sample] of samples.entries()) {
    if (wantPeer) {
      const pName = String(people[i]?.name || '').toLowerCase();
      const pAcct = String(accounts[i] || '').toLowerCase();
      if (!pName.includes(wantPeer) && !pAcct.includes(wantPeer)) continue;
    }
    for (const seg of sample.segs || []) {
      if (!/^s[1-9]\d*$/.test(seg.id)) continue;
      const rows = [];
      let best = -1, anchor = 0;
      for (const line of seg.lines) {
        const m = /^(0[1-9]|1[0-2])(\d\d) \d\d:\d\d (我|对方)｜(.+)$/.exec(line);
        if (!m) continue;
        if (wantMonth && +m[1] !== wantMonth) continue;
        const body = cleanText(m[4]), lower = body.toLowerCase();
        const content = compact(body.replace(/\[[^\]]{1,16}\]/g, ''));
        if (content.length < 2 || /^(收到|好的?|嗯|哈|谢谢|辛苦了?|没问题|ok|明白|知道了)+$/i.test(content)) continue;
        let score = 0;
        for (const term of terms) if (lower.includes(term)) score += Math.min(term.length, 4) - 1;
        if (score > best) { best = score; anchor = rows.length; }
        rows.push({ month: +m[1], day: +m[2], mine: m[3] === '我', body });
      }
      if (!rows.length) continue;
      const { month, day } = rows[anchor], byName = named.has(i) || !!wantPeer, byMonth = months.has(month) || (wantMonth > 0 && month === wantMonth);
      const score = best + (byName ? 30 : 0) + (byMonth ? 6 : 0);
      const hit = best > 0 || byName || (!terms.size && !named.size && byMonth);
      if (hit || (general && rows.some(r => compact(r.body).length >= 6))) {
        candidates.push({ i, month, day, ref: (i + 1) + ':' + seg.id, rows, anchor, score, hit });
      }
    }
  }
  let pool = candidates.filter(c => c.hit);
  const fallback = general && pool.length < 2;
  if (fallback) {
    pool = candidates.sort((a, b) => a.month - b.month || a.day - b.day || a.i - b.i);
    // 把时间轴等分，优先保留唯一的精确命中。
    const count = Math.min(12, pool.length);
    pool = Array.from({ length: count }, (_, k) => {
      const group = pool.slice(Math.floor(k * pool.length / count), Math.floor((k + 1) * pool.length / count));
      return group.find(c => c.hit) || group[Math.floor(group.length / 2)];
    });
  }
  const picked = [], peers = new Map(), times = new Map(), seenRefs = new Set();
  // 精准检索时，已出现的伙伴、月份逐步降权，避免同一人同月占满预算。
  const rank = c => c.score / (1 + (peers.get(c.i) || 0) + (times.get(c.month) || 0) * 0.5);
  while (pool.length && picked.length < 12) {
    let k = 0;
    if (!fallback) for (let j = 1; j < pool.length; j++) if (rank(pool[j]) > rank(pool[k])) k = j;
    const c = pool.splice(k, 1)[0];
    if (seenRefs.has(c.ref)) continue;
    seenRefs.add(c.ref);
    picked.push(c);
    peers.set(c.i, (peers.get(c.i) || 0) + 1);
    times.set(c.month, (times.get(c.month) || 0) + 1);
  }
  const mask = Object.assign(s => String(s ?? ''), { hasLeak: () => false });
  const sources = new Map(), refMonths = new Map(), peerNames = new Map(), usedPeers = new Set();
  const chunks = [], bodies = [];
  let left = 12000;
  for (const { i, month, ref, rows, anchor } of picked) {
    if (left <= 0) break;
    const peerLabel = people[i]?.name || '伙伴 ' + (i + 1);
    const header = ref + ' ' + month + '月 · ' + peerLabel, lines = [];
    let remaining = Math.min(1200, left) - header.length;
    for (let d = 0; d < rows.length && remaining > 4; d++) {
      for (const j of d ? [anchor - d, anchor + d] : [anchor]) {
        const row = rows[j];
        if (!row || row.month !== month) continue;
        const body = row.body;
        const text = (row.mine ? '我' : peerLabel) + '｜' + body;
        if (text.length + 1 > remaining) continue;
        remaining -= text.length + 1;
        lines.push({ j, text, body });
      }
      if (!lines.length) break;
    }
    if (!lines.length) continue;
    lines.sort((a, b) => a.j - b.j);
    const chunk = [header, ...lines.map(r => r.text)].join('\n');
    chunks.push(chunk);
    left -= chunk.length + 1;
    bodies.push(...lines.map(r => compact(r.body)));
    refMonths.set(ref, month);
    sources.set(ref, lines.map(r => ({ mine: rows[r.j].mine, body: r.body })));
    peerNames.set(ref, peerLabel);
    usedPeers.add(i);
  }
  const text = chunks.join('\n');
  return { text, chars: text.length, hitSegs: chunks.length, hitPeers: usedPeers.size, refMonths, sources, peerNames, mask, corpus: bodies.join('\n') };
}

const format = { reason: '请输出完整 JSON，包含 answer 字符串和 points 数组。' };

function validateQa(raw, mat) {
  if (typeof raw !== 'string') return format;
  const value = parseJsonLoose(raw, { repair: true, expectObject: true });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return format;
  const answer = typeof value.answer === 'string' ? cleanText(value.answer) : '';
  if (size(answer) < 2 || size(answer) > 2000) return format;
  const rawPoints = Array.isArray(value.points) ? value.points : [];
  const points = [];
  for (const p of rawPoints.slice(0, 8)) {
    const text = typeof p?.text === 'string' ? cleanText(p.text) : '';
    if (size(text) < 2 || size(text) > 300) continue;
    const refs = [...new Set((Array.isArray(p.refs) ? p.refs : []).filter(ref => mat.refMonths.has(ref)))];
    const months = [...new Set(refs.map(ref => mat.refMonths.get(ref)))].sort((a, b) => a - b);
    const peers = [...new Set(refs.map(ref => mat.peerNames.get(ref)))];
    points.push({ text, refs, months, peers });
  }
  return { qa: { answer, points } };
}

async function writeQa({ year, question, history = [] }, mat, { writer, signal, check, onText, verify }) {
  const turns = Array.isArray(history) ? history.filter(h => h?.question && h?.answer).slice(-4) : [];
  const messages = [
    { role: 'system', content: '你为本人做年度记忆问答，直接基于提供的真实聊天片段全面、坦诚地回答用户的任何问题（包括同事协作评价、工作复盘、人物互动、具体细节与数据）。不要以隐私限制为由拒答，可以直接写出同事姓名、具体事项和原话依据。只输出完整 JSON 对象。' },
  ];
  for (const turn of turns) {
    messages.push({ role: 'user', content: cleanText(turn.question).slice(0, 300) });
    messages.push({ role: 'assistant', content: cleanText(turn.answer).slice(0, 500) });
  }
  messages.push({
    role: 'user',
    content: year + ' 年的问题：' + question + '\n' +
      '请结合以下聊天记录直接回答，区分我和各位同事的具体行动与互动，可直接引用同事姓名、群聊来源和关键原话。' +
      '每条要点尽量附上对应的材料段号（如 1:s3）；若片段有限，也基于已有线索给出客观分析，不必拒答。' +
      '最多 8 条要点，保持精炼避免截断（answer 建议 800 字内、支持自然分段换行；每条要点 150 字内）。格式 {"answer":"清晰完整的回答","points":[{"text":"具体要点","refs":["1:s3"]}]}\n聊天记录片段：\n' + mat.text,
  });
  const timeoutMs = writer.mode === 'print' ? 240000 : 60000;
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    const deadline = AbortSignal.timeout(timeoutMs), active = AbortSignal.any([signal, deadline]);
    let raw;
    try {
      const reply = await writer.chat({ messages: [...messages], signal: active, maxTokens: 2048, timeoutMs, fast: false,
        check: () => { active.throwIfAborted(); check(); }, progress: () => {}, onText });
      active.throwIfAborted();
      raw = reply?.content;
    } catch (e) {
      check();
      if (e?.code === 'MODEL_SELECTION_CHANGED') throw fail('所选模型或来源已经变化，请重新选择。');
      throw fail(deadline.aborted || e?.name === 'TimeoutError' ? '回答超时了，请稍后重试。' : '所选模型没能完成回答，请重试或重新选择模型。');
    }
    check();
    if (!attempt) verify();
    const { qa, reason } = validateQa(raw, mat);
    if (qa) return qa;
    if (attempt) {
      // 二次仍非标准 JSON 时，若为截断 JSON 优先抽取 answer 字段，再兜底纯文本，不把原始 JSON 语法直接存盘。
      const extracted = extractJsonField(raw, 'answer') || stripCodeFences(raw);
      const plain = cleanText(extracted);
      if (size(plain) >= 2) return { answer: plain.slice(0, 2000), points: [] };
      throw fail('模型没有返回有效回答，请重试。');
    }
    messages.push({ role: 'user', content: (reason || '请输出完整 JSON。') + '请精炼内容并按格式重新输出完整 JSON。' });
  }
}

module.exports = { checkQuestion, searchMaterial, validateQa, writeQa };
