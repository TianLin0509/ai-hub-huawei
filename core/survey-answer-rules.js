'use strict';
// 「AI HUB 用户调研」5 题版的共用规则（2026-12-07）：题目与 Issue 前缀、有效作答判定、标题与正文生成、抽奖。
// 界面（renderer/feature-survey.js）和开奖脚本（scripts/survey-draw.js）共用这一份，保证「页面上算有效」和「开奖时算有效」是同一把尺子。
const crypto = require('crypto');

const VIEW = 'AI HUB 用户调研';
// 题面是产品负责人定的原话，一字不改；tag 写进 Issue 标题，后台和开奖脚本都按它认题。
const QUESTIONS = [
  { n: 1, tag: '【调研·最好用】', text: '你觉得AI HUB最好用的功能是哪个？ 你愿意把AI HUB推荐给同事吗？' },
  { n: 2, tag: '【调研·问题】', text: '你觉得AI HUB最大的问题是什么？ 你希望如何改进？' },
  { n: 3, tag: '【调研·新功能】', text: '你最希望AI HUB增加的功能或者优化的功能是哪个？' },
  { n: 4, tag: '【调研·渠道】', text: '你是从什么渠道了解到AI HUB的？' },
  { n: 5, tag: '【调研·寄语】', text: '你最想对AI HUB团队说的话' },
];
const MIN_CHARS = 15;
const TITLE_MAX = 60;

// 去掉所有空白后的字数（按字符计，emoji 记 1 个）
const effectiveLength = s => Array.from(String(s == null ? '' : s).replace(/\s+/g, '')).length;

// 凑字判定：去掉标点和「无 / 挺好 / 不错 / 没有」这类空话后，剩下的实义内容不足 6 个字，或整段只用了不到 5 种不同的字。
const PUNCT = /[\s\p{P}\p{S}]+/gu;
const FILLER = /(暂时?没有|没有了?|暂无|无|挺好的?|很好的?|都好|好用|不错|还行|还可以|一般般?|没意见|没想法|没什么|随便|哈+|啊+|嗯+|呵+|的|了|吧|呢|啦|吗|是|就|也|都|很|挺|比较|非常)/g;
function isFiller(s) {
  const plain = String(s == null ? '' : s).replace(PUNCT, '');
  if (new Set(Array.from(plain)).size < 5) return true;
  return Array.from(plain.replace(FILLER, '')).length < 6;
}
// 有效作答：去空白后 ≥ 15 字，且不是凑字。
function answerState(s) {
  const len = effectiveLength(s);
  if (!len) return { len, valid: false, reason: 'empty' };
  if (len < MIN_CHARS) return { len, valid: false, reason: 'short' };
  if (isFiller(s)) return { len, valid: false, reason: 'filler' };
  return { len, valid: true, reason: '' };
}
const isValidAnswer = s => answerState(s).valid;

const questionOf = n => QUESTIONS.find(q => q.n === Number(n)) || null;

// 标题 = 前缀 + 回答的第一句（总长 ≤ 60，超长截断加「…」）
function titleFor(n, answer) {
  const q = questionOf(n);
  if (!q) return '';
  const first = String(answer || '').split(/[\r\n。！？!?；;]/).map(x => x.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  const body = first.replace(/^【调研·[^】]*】\s*/, '');
  const room = TITLE_MAX - q.tag.length;
  return q.tag + (Array.from(body).length > room ? Array.from(body).slice(0, room - 1).join('') + '…' : body);
}
const footerFor = q => `—— 来自「${VIEW}」· 第 ${q.n} 题：${q.text} ——`;
function descriptionFor(n, answer) {
  const q = questionOf(n);
  return q ? `${String(answer || '').trim()}\n\n${footerFor(q)}` : String(answer || '').trim();
}
// 从 Issue 认题：标题以哪个前缀开头就是第几题；正文去掉来源标记后是原回答。
function parseIssue(issue = {}) {
  const title = String(issue.title || '');
  const q = QUESTIONS.find(x => title.startsWith(x.tag));
  if (!q) return null;
  const desc = String(issue.description ?? issue.body ?? '');
  // 同时核对正文里的来源标记（「—— 来自「AI HUB 用户调研」· 第 N 题：」，N 与标题前缀一致），防手写前缀冒充（审查 P2）
  const marker = `—— 来自「${VIEW}」· 第 ${q.n} 题：`;
  const cut = desc.lastIndexOf(marker);
  if (cut < 0) return null;
  const answer = desc.slice(0, cut).trim();
  const a = issue.author && typeof issue.author === 'object' ? issue.author : {};
  const plain = typeof issue.author === 'string' ? issue.author : '';
  const author = String(a.username || a.name || issue.author_username || issue.author_name || plain || '').trim();
  const iid = Number(issue.iid ?? issue.number ?? issue.id);
  const createdAt = String(issue.created_at || issue.createdAt || '');
  return { n: q.n, author, iid, answer, createdAt };
}

// 北京时间的日期 YYYY-MM-DD；解析不了返回 ''（不按日期排除）
function cnDate(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t + 8 * 3600000).toISOString().slice(0, 10);
}

// 资格名单：同一作者 5 题都有效作答（每题取最早一条有效的），活动期内提交；按首条 Issue 编号升序排。
function eligibleList(issues, { start = '', end = '' } = {}) {
  const byAuthor = new Map();
  for (const raw of Array.isArray(issues) ? issues : []) {
    const it = parseIssue(raw);
    if (!it || !it.author || !Number.isFinite(it.iid)) continue;
    const day = cnDate(it.createdAt);
    if (day && ((start && day < start) || (end && day > end))) continue;
    if (!isValidAnswer(it.answer)) continue;
    const m = byAuthor.get(it.author) || new Map();
    const prev = m.get(it.n);
    if (!prev || it.iid < prev) m.set(it.n, it.iid);
    byAuthor.set(it.author, m);
  }
  const list = [];
  for (const [author, m] of byAuthor) {
    if (m.size !== QUESTIONS.length) continue;
    const iids = QUESTIONS.map(q => m.get(q.n));
    list.push({ author, firstIid: Math.min(...iids), iids });
  }
  return list.sort((a, b) => a.firstIid - b.firstIid || (a.author < b.author ? -1 : 1));
}

// 种子规范化：上证指数收盘点数保留两位小数（3412.5 → "3412.50"）。
// 空值、空串、非数字一律报错（Number('') 会得 0，不能让空种子静默开奖）。
function normalizeSeed(seed) {
  const raw = typeof seed === 'number' ? String(seed) : String(seed == null ? '' : seed).trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`种子不是数字：${seed}`);
  return Number(raw).toFixed(2);
}
// 抽签：第 k 轮取 SHA-256("<种子>#<k>") 的整数值对剩余人数取余，抽中的从名单移走；任何人拿同一名单和种子都能复算。
function draw(eligible, seed, seats) {
  const s = normalizeSeed(seed);
  const pool = [...eligible];
  const winners = [];
  for (let k = 1; k <= Math.max(0, Number(seats) || 0) && pool.length; k++) {
    const hex = crypto.createHash('sha256').update(`${s}#${k}`).digest('hex');
    const idx = Number(BigInt('0x' + hex) % BigInt(pool.length));
    winners.push({ round: k, hash: hex, index: idx, poolSize: pool.length, ...pool[idx] });
    pool.splice(idx, 1);
  }
  return { seed: s, winners };
}

module.exports = {
  VIEW, QUESTIONS, MIN_CHARS, TITLE_MAX,
  effectiveLength, isFiller, answerState, isValidAnswer, questionOf,
  titleFor, descriptionFor, footerFor, parseIssue, cnDate, eligibleList, normalizeSeed, draw,
};
