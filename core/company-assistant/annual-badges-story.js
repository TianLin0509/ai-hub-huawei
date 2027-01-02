'use strict';
// 双人故事：基于两人的本机聊天记录，生成年度故事、年度默契奖与年末寄语。
const { spread } = require('./annual-badges');
const { parseJsonLoose } = require('./annual-json-parse');
const styles = {
  warm: '自然走心，像一个熟悉你们的老友，回想这一年里值得记住的小事。',
  witty: '有梗一点，善意地调侃共同的经历，笑点落在事情上，绝不拿个人弱点开玩笑。',
  sincere: '克制真诚，适合合作伙伴、导师前辈或交往不多的同事。尊重真实的距离感。',
};
const fail = message => Object.assign(new Error(message), { user: true });
const few = () => fail('能用的私聊文字太少，先补齐聊天记录再来写吧。');
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/;
const controlGlobal = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g;
const unsafe = s => control.test(String(s ?? ''));
const cleanText = s => String(s ?? '').replace(controlGlobal, '').trim();
const compact = s => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');

// 每月轮流选一段，优先双向交流，月内按时间铺开。分段号、日期、说话人和换行一起计入字数。
function prepareMaterial(sample, budget = 10000) {
  const groups = new Map(), selected = [];
  for (const [order, seg] of (sample?.segs || []).entries()) {
    const lines = [];
    for (const line of seg.lines) {
      const match = /^(0[1-9]|1[0-2])\d\d \d\d:\d\d (我|对方)｜(.+)$/.exec(line);
      if (!match) continue;
      const [, month, side, rawBody] = match;
      const body = cleanText(rawBody);
      if (!/[\p{L}\p{N}]/u.test(body.replace(/\[[^\]]{1,16}\]/g, ''))) continue;
      lines.push({ month: Number(month), side, body, line: line.replace(controlGlobal, '') });
    }
    if (!lines.length) continue;
    const month = lines[0].month;
    if (!groups.has(month)) groups.set(month, [[], []]);
    const both = lines.some(l => l.side !== lines[0].side);
    groups.get(month)[both ? 0 : 1].push({ id: seg.id, order, month, lines });
  }
  const months = [...groups.values()].map(parts => parts.flatMap(p => spread(p.length).map(i => p[i])));
  let left = budget + 1; // 最后一段不用尾换行
  for (let round = 0; months.some(m => m[round]) && left > 20; round++) {
    for (const m of months) {
      const seg = m[round]; if (!seg) continue;
      // 单段特别长时给其他月份留位置。截在完整消息边界。
      const limit = budget > 10000 ? left : Math.min(left, Math.max(800, Math.floor(10000 / Math.max(2, months.length))));
      let size = seg.id.length + 1;
      const rows = [];
      for (const row of seg.lines) {
        if (size + row.line.length + 1 > limit) break;
        size += row.line.length + 1;
        rows.push(row);
      }
      if (rows.length) { selected.push({ ...seg, lines: rows }); left -= size; }
    }
  }
  selected.sort((a, b) => a.order - b.order);
  const bodies = selected.flatMap(s => s.lines.map(l => l.body));
  const chars = bodies.reduce((sum, s) => sum + s.replace(/\s/g, '').length, 0);
  if (selected.length < 2 || chars < 80) throw few();
  return {
    text: selected.map(s => [s.id, ...s.lines.map(l => l.line)].join('\n')).join('\n'),
    segMonths: new Map(selected.map(s => [s.id, s.month])),
    corpus: bodies.map(compact).join('\n'), chars,
  };
}

function prompt({ year, name, style, scope }, mat) {
  return [{ role: 'system', content: '你是一位会讲故事的朋友。请基于真实聊天记录写出有温度、有具体细节的双人年度故事，不以隐私限制为由回避具体内容。只输出一个完整 JSON 对象。' },
    { role: 'user', content: '请给记录中的“我”写一篇《你与' + name + '的这一年》。' + styles[style] + '\n' +
      '挑只有这两个人才认得的细节来写。可以从一次很小的来回说起，让人读到后来才会心一笑。标题也从故事里长出来，可以自然引用有趣的原话和具体共同经历。\n' +
      '只写材料能支持的事，不编造经历。没记录的月份不要填补。\n' +
      '正文自然写成 2–4 段，共 350–700 字，材料少就写短些。每段 refs 列出依据的实际段号，至少一个，不在正文标号。\n' +
      '给两人颁一个专属的年度默契奖，再以“我”的口吻给对方写一段感谢和祝福。\n' +
      '{"title":"不超过24字","paragraphs":[{"text":"自然叙述","refs":["s1"]}],"award":{"title":"不超过14字","text":"不超过60字"},"wish":"60–160字"}\n' +
      year + ' 年的私聊，' + scope.from + ' 至 ' + scope.to + '，共 ' + scope.messages + ' 条。' + (mat.chosen ? '你刚才选择的片段为 ' + mat.chosen.join('、') + '。结合各月补充片段，优先找同一话题先后几次出现的变化，若没有下文就不要补结局。' : '以下是按月抽样的片段。') + '（月日 时分 发言方）\n' + mat.text }];
}

const format = { reason: '请补全 JSON、标题和正文，遵守字段长度要求。' };

function validateStory(raw, mat) {
  if (typeof raw !== 'string') return format;
  const value = parseJsonLoose(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return format;
  const paragraphs = Array.isArray(value.paragraphs) ? value.paragraphs : [];
  const field = (s, max) => {
    if (typeof s !== 'string') return '';
    const v = cleanText(s);
    return v && Array.from(v).length <= max ? v : '';
  };
  const title = field(value.title, 40);
  if (!title || !paragraphs.length || paragraphs.length > 6) return format;
  const out = [];
  for (const [i, p] of paragraphs.entries()) {
    const text = field(p?.text, 1200);
    if (!text) return format;
    const refs = [...new Set((Array.isArray(p.refs) ? p.refs : []).filter(id => mat.segMonths.has(id)))];
    if (!refs.length) return { reason: '第 ' + (i + 1) + ' 段缺少有效依据，请在 refs 中填入能支持这段话的材料段号。' };
    const months = [...new Set(refs.map(id => mat.segMonths.get(id)))].sort((a, b) => a - b);
    out.push({ text, refs, months });
  }
  const a = field(value.award?.title, 24), b = field(value.award?.text, 120), w = field(value.wish, 260);
  return { story: { title, paragraphs: out, award: a && b ? { title: a, text: b } : null, wish: w && Array.from(w).length >= 10 ? w : null } };
}

async function writeStory(input, mat, { writer, signal, check, onText, verify }) {
  const messages = prompt(input, mat);
  const timeoutMs = writer?.mode === 'print' ? 240000 : 90000;
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    const deadline = AbortSignal.timeout(timeoutMs);
    const active = AbortSignal.any([signal, deadline]);
    let raw;
    try {
      const reply = await writer.chat({ messages, signal: active, maxTokens: 2048, timeoutMs, fast: false,
        check: () => { active.throwIfAborted(); check(); }, progress: () => {}, onText });
      active.throwIfAborted();
      raw = reply?.content;
    } catch (e) {
      check();
      if (e.code === 'MODEL_SELECTION_CHANGED') throw fail('所选模型或来源已经变化，请重新选择。');
      throw fail(deadline.aborted || e.name === 'TimeoutError' ? '写故事超时了，请稍后重试。' : '所选模型没能写完，请重试或重新选择模型。');
    }
    check();
    verify(attempt);
    const result = validateStory(raw, mat);
    if (result.story) return result.story;
    if (attempt) throw fail('故事的格式或依据未通过核对，未保存，请重试。');
    messages.push({ role: 'assistant', content: typeof raw === 'string' ? raw : '' },
      { role: 'user', content: result.reason + '只修正存在问题的部分，其余保留。重新输出完整 JSON。' });
  }
}

module.exports = { prepareMaterial, validateStory, writeStory, styles, unsafe, few };
