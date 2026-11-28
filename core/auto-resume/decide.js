'use strict';
const REASON = { 'hub-restart': 'Hub 重启', 'cli-reopen': 'CLI 进程重开' };
// 最后一条回复在问用户（返工单 2 第 3 条补了漏判）。只看末尾 800 字，命中任一类就算在等他：
//   1) 末行以问号结尾；
//   2) 请他拍板 / 确认 / 决定 / 回复的说法，含「你回 X」「回 1 或 2」「回个数字」「选哪个」「要不要」「行不行」；
//   3) 编号选项：末尾有 ≥2 条编号项（1. / 1、/ ① / A. / 方案一），并带「推荐」或「选 / 回」字眼。
// 宁可多拦：误拦只是不自动发、卡片上多一个「续跑」按钮；漏判才会误发，所以规则往宽里写。
const ASK_RE = new RegExp([
  '拍板', '你回一句', '回一行', '回我一句', '回复一下', '等你(?:的)?(?:确认|回复|决定|拍板|回话|一句)?', '待你', '你说了算', '听你的', '请指示',
  '请你?(?:确认|决定|选择|选|定一下|看一下|回复|回)', '你(?:看|定|选)(?:一下)?(?:哪|行不行|可以吗|如何|吧)',
  '你回\\s*[：:]?\\s*[0-9A-Za-z一二三四五①-⑩「“"]', '回(?:复|我)?\\s*[0-9A-Da-d一二三①-⑩]+\\s*(?:或|还是|\\/|／|、|即可|就行)', '回(?:个|一个)?(?:数字|编号|序号)',
  '选哪', '(?:选|用|走)\\s*\\S{1,12}?\\s*还是', '哪个(?:方案|更好|好)', '要不要', '行不行', '可不可以', '是否(?:需要|同意|继续|可以|要)', '需要你', '待确认',
].join('|'));
const OPTION_LINE = /^\s*(?:[*_]{0,2})(?:[0-9]{1,2}\s*[.、)）:：]|[①-⑩]|[A-Da-d]\s*[.、)）:：]|方案\s*[一二三四五A-Da-d0-9])/;
const OPTION_HINT = /推荐|建议选|选|回/;

function looksLikeAskingUser(text) {
  const tail = String(text || '').trim().slice(-800);
  if (!tail) return false;
  // 有人把选项写在一行里、用「／」隔开，按换行看待。
  const lines = tail.split(/\n|／/).map(s => s.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  if (/[？?]\s*[*_`）)」』]*$/.test(lastLine) || ASK_RE.test(tail)) return true;
  return lines.filter(l => OPTION_LINE.test(l)).length >= 2 && OPTION_HINT.test(tail);
}

function skip(code, reason, extra = {}) { return { send: false, code, reason, ...extra }; }

// 点「续跑」发的话：按停住的原因带一句说明。
function patrolResumeText(label) {
  return `【Hub 续跑 · 原因：${label || '疑似停住'}】你上一轮在没做完时停住了。先自查再动手：1) 读进展卡和你最后一条回复，列出已完成和未完成；2) 核对最后一个工具操作的实际结果（文件、进程、远端作业），已完成的不要重做；3) 你挂的后台监视或轮询若已丢失，先确认要等的作业还在，再按原参数重挂，不要重跑作业本身；4) 下一步若涉及删除数据、花钱、对外发布或要用户拍板，停下写明待确认；5) 任务其实已完成就只回报完成结果。然后从停住的地方继续。`;
}

module.exports = { looksLikeAskingUser, patrolResumeText };
