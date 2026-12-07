'use strict';
// 《用户心声》稿件生成（2026-12-07 产品负责人定）：用户在「AI HUB 用户调研」或「一键反馈」里勾选「以合并方式收进《用户心声》」后，
// 把他本人手写的文字整理成 docs/voices/<YYYYMM>/<日期>-<短码>.md，以本人内源账号提合并请求，由维护者审核合并。
// 只收用户手写的文字——截图、日志、诊断信息、会话内容一律不进稿件。
const { publicLeakHits } = require('./hub-feedback-issue');

const OPT_LABEL = '以合并方式收进《用户心声》';
const TITLE_PREFIX = '【用户心声】';
const TITLE_MAX = 60;
const SOURCES = Object.freeze({ survey: 'AI HUB 用户调研', feedback: '一键反馈' });

const pad = n => String(n).padStart(2, '0');
// 本机日期 YYYYMMDD
function dayStamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}
// 6 位小写字母数字短码；rand 可注入（单测固定）
function shortCode(rand = Math.random) {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += abc[Math.floor(rand() * abc.length) % abc.length];
  return s;
}
const branchName = (day, code) => `voices/${day}-${code}`;
const filePath = (day, code) => `docs/voices/${String(day).slice(0, 6)}/${day}-${code}.md`;

// 首句：按换行和句末标点切，去掉【…】前缀
function firstSentence(text) {
  const first = String(text || '').split(/[\r\n。！？!?；;]/).map(x => x.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  return first.replace(/^【[^】]*】\s*/, '');
}
function voiceTitle(text) {
  const body = firstSentence(text);
  const room = TITLE_MAX - TITLE_PREFIX.length;
  const chars = Array.from(body);
  return TITLE_PREFIX + (chars.length > room ? chars.slice(0, room - 1).join('') + '…' : body);
}

// Markdown 里只转义会破坏结构的字符：行首 # / > / - 等保留原样会被当标题或引用，这里整段放进引用块，逐行加「> 」。
const quoteBlock = text => String(text || '').replace(/\r\n/g, '\n').trim().split('\n').map(l => (l.trim() ? `> ${l}` : '>')).join('\n');
const oneLine = s => String(s || '').replace(/[\r\n]+/g, ' ').trim();

// 稿件正文。source：survey / feedback；question：调研题面（可空）；issue：{ iid, url } 对应的 Issue（可空）
function voiceMarkdown({ text, author = '', source = 'feedback', question = '', questionNo = 0, issue = null, day = dayStamp() } = {}) {
  const title = voiceTitle(text);
  const date = `${String(day).slice(0, 4)}-${String(day).slice(4, 6)}-${String(day).slice(6, 8)}`;
  const from = SOURCES[source] || SOURCES.feedback;
  const lines = [`# ${oneLine(title)}`, ''];
  lines.push(`- 来源：${from}${questionNo ? ` · 第 ${questionNo} 题` : ''}`);
  if (question) lines.push(`- 题目：${oneLine(question)}`);
  lines.push(`- 署名：${oneLine(author) || '（内源账号）'}`);
  lines.push(`- 日期：${date}`);
  if (issue && Number(issue.iid) > 0) lines.push(`- 对应 Issue：#${Number(issue.iid)}${/^https?:\/\//i.test(issue.url || '') ? `（${issue.url}）` : ''}`);
  lines.push('', quoteBlock(text), '');
  return lines.join('\n');
}

// MR 描述：互链 Issue，说明由维护者审核合并
function mrDescription({ issue = null, source = 'feedback', questionNo = 0 } = {}) {
  const from = SOURCES[source] || SOURCES.feedback;
  const parts = [`来自「${from}」${questionNo ? `第 ${questionNo} 题` : ''}，由作者本人提交，收进《用户心声》。`];
  if (issue && Number(issue.iid) > 0) parts.push(`对应 Issue：#${Number(issue.iid)}`);
  parts.push('由维护者审核后合并。');
  return parts.join('\n\n');
}

// 隐私命中：沿用一键反馈公开级自查（工号、手机号、邮箱、内网地址、密钥样式等）；返回命中类别名单，空数组表示可公开
// 隐私命中：沿用一键反馈公开级自查（工号、邮箱、内网地址、密钥样式、内部标识词等），它不认手机号，这里补一条
// （只作用于调研与心声的预检，不改一键反馈的共用规则）。手机号按原文匹配：11 位连写，或 3-4-4 用空格/短横分隔。
// 前后不能紧挨字母、数字或小数点（排除版本号、长数字串）；分隔符前后一致，「138 20261207」这类日期拼接不算。
const PHONE_RE = /(?<![0-9A-Za-z.])(?:\+?86[ -]?)?1[3-9][0-9](?:[0-9]{8}|([ -])[0-9]{4}\1[0-9]{4})(?![0-9A-Za-z])/;
function voiceRiskHits(text) {
  const s = String(text || '');
  let hits = [];
  try { hits = publicLeakHits(s); } catch { hits = []; }
  const m = s.match(PHONE_RE);
  if (m) hits.push({ name: '手机号', sample: m[0] });
  return hits;
}
const voiceRisks = text => [...new Set(voiceRiskHits(text).map(h => h.name))];
// 给用户看的一句话：「员工工号「z00123456」、手机号「13812345678」」
const describeHits = hits => hits.map(h => (h.sample ? `${h.name}「${h.sample}」` : h.name)).join('、');

// 一篇稿件的全部内容（服务端和界面预览共用）
function buildVoice({ text, author = '', source = 'feedback', question = '', questionNo = 0, issue = null, day = dayStamp(), code = shortCode() } = {}) {
  return {
    branch: branchName(day, code),
    path: filePath(day, code),
    title: voiceTitle(text),
    content: voiceMarkdown({ text, author, source, question, questionNo, issue, day }),
    description: mrDescription({ issue, source, questionNo }),
    risks: voiceRisks(text),
  };
}

module.exports = {
  OPT_LABEL, TITLE_PREFIX, TITLE_MAX, SOURCES,
  dayStamp, shortCode, branchName, filePath, firstSentence, voiceTitle, voiceMarkdown, mrDescription, voiceRisks, voiceRiskHits, describeHits, buildVoice,
};
