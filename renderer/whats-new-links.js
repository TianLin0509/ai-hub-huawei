'use strict';
// 更新日志每一条的「去看看 / 怎么用」（Issue #31，2026-12-01）：
//   去看看：这条说明的主语是某个功能时（按「设置页搜索 / Ctrl+K」同一份功能索引 core/help-ask/feature-index.json 的名字认），点了直接跳过去并高亮；
//   怎么用：把这一条连同版本号交给「问问 Hub」（它读的说明书里有界面地图和最近更新），回答怎么找到、怎么用。
// 宁可不给链接也不给错链接（返工 r1）：只看这条说明的「主语」——冒号前的标题，没有标题就看开头几个字，括号里的附带说明不算；
// 不在整句里找最长的名字（以前「…应用到助理、分身、PPT」会跳去 PPT 页）。

// 太泛的名字不拿来匹配：几乎每条说明都会提到，或只是别的词的一部分（「个人」是「个人助手」的一部分）。
const TOO_GENERIC = new Set(['主页', '设置', '隐私', '角色', '回车键', '显示名称', '个人']);
const SUBJECT_HEAD = 16; // 冒号在这个字数以内才算标题
const SUBJECT_OPEN = 8;  // 没有标题时只看开头这么多字
// 名字去掉「（…）」「/ English」和「Beta」后缀再比；中间的空格保留（「CodeAgent 自带的完成提醒」不能退化成只比「CodeAgent」）。
const baseName = name => String(name || '').split(/[（(/]/)[0].replace(/\s+Beta$/i, '').trim();
const stripNotes = text => String(text || '').replace(/（[^）]*）|\([^)]*\)/g, '');

// 这条说明讲的是哪个东西：「会议：…」→「会议」；「一键反馈默认直通…」→「一键反馈默认直」。
function subjectOf(note) {
  const text = stripNotes(note).trim();
  const colon = text.search(/[：:]/);
  return colon > 0 && colon <= SUBJECT_HEAD ? text.slice(0, colon) : text.slice(0, SUBJECT_OPEN);
}

// 返回说明主语里提到的功能索引项：取名字最长的（「会议室」优先于「会议」），一样长取最先出现的；拿不准返回 null。
function featureFor(note, items) {
  const subject = subjectOf(note);
  let best = null, bestLen = 0, bestAt = Infinity;
  for (const item of items || []) {
    const name = baseName(item?.name);
    if (name.length < 2 || TOO_GENERIC.has(name) || !Array.isArray(item.steps) || !item.steps.length) continue;
    const at = subject.indexOf(name);
    if (at < 0) continue;
    if (name.length > bestLen || (name.length === bestLen && at < bestAt)) { best = item; bestLen = name.length; bestAt = at; }
  }
  return best;
}

function askQuestion(version, note) {
  return `v${version} 更新了这一条，怎么找到、怎么用？「${String(note || '').trim()}」`;
}

module.exports = { featureFor, askQuestion, subjectOf, TOO_GENERIC };
