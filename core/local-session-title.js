'use strict';
// 本地规则起会话标题（2026-10-30 用户：公司版自动起名不再开一个 CodeAgent 会话，改成很轻的本地规则）。
// 起因：公司 AI「会话标题」任务每次开一个完整的 CodeAgent 会话（30–90 秒、几百 MB），还出现在侧栏；
// 那个会话不带 --model，CodeAgent 记着的模型名写错时直接报「模型不存在」。
// 规则：去掉代码块、链接和 Markdown 符号，路径只留文件名 → 去掉开头的口头语（帮我、请、你看下……）
// → 取第一句；超过 16 字宽（汉字算 1、字母数字算半个）先试第一个逗号前，还长就截断 → 去掉句尾语气词和标点。不调用任何模型。

const MAX = 16;
// 显示宽度：汉字等算 1，字母数字和半角符号算 0.5（「PfScheduler.cc 的权重更新」不该比同样长的中文句子先被截断）
const widthOf = str => [...str].reduce((w, ch) => w + (ch.charCodeAt(0) < 0x2e80 ? 0.5 : 1), 0);
// 单字口头语（你、再、那、好、请）只在确实是口头语时去掉：后面是标点 / 空格，或紧跟一个明确的吩咐动作；
// 它们同时是「你们」「你好」「再次」「再生」「那个」「好看」「请假」「请示」的头一个字，不加限制会把标题首字吞掉
// （2026-12-14 用户截图：群聊「再次测试」「你们好」被起名成「次测试」「们好」）。拿不准时宁可留着口头语，也不删坏正词。
// 「那么」要排在「那」前面，否则只吃掉「那」留下「么」。用 String.raw 写，免得 \s 在普通字符串里丢了反斜杠变成字母 s。
const SEP = String.raw`(?=[\s，,、]|$)`;
const DO = '帮|给|把|看下|看一下|看看|查下|查一下|查查|检查|确认|分析|研究|整理|总结|翻译|解释|写|改|跑|试';
// 「再」只在「再 + 动作 + 一下 / 一次 / 一个…」这种明确的「再做一遍」句式里当口头语：「再测信度」「再分析资料」「再加工」是专业词，不删。
const AGAIN = String.raw`(?:测试|测|试|跑|分析|检查|确认|看|查|改|写|做|生成|运行|执行|加|发|问|来|弄|整理|总结)(?:一下|下|一次|一遍|一个|一份|个|次|遍|份)`;
const LEAD = new RegExp(String.raw`^(?:(?:那么|那${SEP}|好的${SEP}|好的(?=${DO})|好${SEP}|嗯|哦|(?:ok|OK)(?![A-Za-z])|麻烦你?|请你|请${SEP}|请(?=${DO}|列|说明|生成)|帮我|帮忙`
  + String.raw`|你先|你(?=再)|你${SEP}|你(?=${DO})|我(?:想要|想|需要|要)|能不能|可不可以|可以|然后|现在|另外`
  + String.raw`|再${SEP}|再(?=${AGAIN}))\s*[，,、]?\s*)+`);
const ASK_LEAD = new RegExp(String.raw`^请问(?:一下|下(?=${SEP}|这|那))?\s*[，,、]?\s*`);
const LEAD_VERB = /^(?:(?:帮我|给我)?(?:看|查|确认|检查|分析|研究)(?:一)?下(?:看)?|看看|查查)\s*[，,、:：]?\s*/;
const TAIL = /[\s，,。.！!？?；;：:、~～…\-—]+$|(?:吗|呢|吧|啊|呀|哈|了吧)+$/;

function stripNoise(text) {
  return String(text || '')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/[^\s)）]+/g, ' ')
    .replace(/(?:[A-Za-z]:|[\w.-]+)?(?:[\\/][^\s\\/：:，,。]+){2,}/g, m => (/^[\d\\/.\s-]+$/.test(m) ? m : ' ' + m.split(/[\\/]/).filter(Boolean).pop() + ' '))
    .replace(/[#*_>\[\]{}<>|]/g, ' ')
    .replace(/^(?:[\s\-+]|\d{1,3}[.、)）](?!\d)\s*)+/gm, ''); // 只去列表序号（1. 2、 3)），不去「5G」「3D」这类词头
}

function firstSentence(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(l => /[\p{L}\p{N}]/u.test(l));
  // 【引用会话】【公司回执】这类系统前缀行不代表这次要做的事
  const line = lines.find(l => !/^【[^】]{1,20}】/.test(l)) || lines[0] || '';
  return (line.split(/[。！？!?；;]/)[0] || '').trim();
}

function trimEnds(s) {
  let out = s.trim();
  for (let i = 0; i < 3 && TAIL.test(out); i += 1) out = out.replace(TAIL, '').trim();
  return out;
}

// 截到 max 字，但不把英文单词、数字或模型名截成半截：落在一串字母数字中间时，这串不长就补完，长就退到它前面。
function cutAt(s, maxWidth) {
  const chars = [...s];
  if (widthOf(s) <= maxWidth) return s;
  let max = 0, w = 0;
  while (max < chars.length && w + widthOf(chars[max]) <= maxWidth) { w += widthOf(chars[max]); max += 1; }
  const word = /[A-Za-z0-9._-]/;
  if (!word.test(chars[max - 1]) || !word.test(chars[max])) return chars.slice(0, max).join('');
  let start = max - 1; while (start > 0 && word.test(chars[start - 1])) start -= 1;
  let end = max; while (end < chars.length && word.test(chars[end])) end += 1;
  if (end <= max + 6) return chars.slice(0, end).join('');
  return start >= 4 ? chars.slice(0, start).join('') : chars.slice(0, max).join('');
}

function titleFromPrompt(text) {
  let s = firstSentence(stripNoise(text));
  // 「请问」单独处理：去掉后就停，不再接着剥「现在」「查下」这类有歧义的前缀（「请问现在完成时…」「请问查下行速率…」，复审 P1）。
  const ask = ASK_LEAD.exec(s);
  if (ask) s = s.slice(ask[0].length).trim();
  else for (let i = 0; i < 3; i += 1) { const next = s.replace(LEAD, '').replace(LEAD_VERB, '').trim(); if (next === s) break; s = next; }
  s = trimEnds(s);
  if (widthOf(s) > MAX) {
    const head = trimEnds(s.split(/[，,]/)[0] || '');
    s = widthOf(head) >= 4 && widthOf(head) <= MAX ? head : trimEnds(cutAt(s, MAX));
  }
  return [...s].length >= 2 ? s : '';
}

module.exports = { titleFromPrompt, MAX };
