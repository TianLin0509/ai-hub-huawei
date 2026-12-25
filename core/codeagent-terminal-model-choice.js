'use strict';
// 用户在 CodeAgent 终端里用 /model 换成了哪个模型（2026-12-24）。只认 CLI 写进这个会话自己原生记录的那一行：
//   type=user，<local-command-stdout>Set model to <模型></local-command-stdout>（绿区真 CodeAgent 记录里核过，新旧模型名都这么写）。
// Auto 模型可能由别家的模型作答，光看回答分不出「自动分流」和「用户换了模型」；看按键或账号默认也不行：开了菜单又取消、
// 按 ↑ 调出 /model、按 s 只改本会话、别的会话同时改了账号默认，都会认错（两家审查）。取消时 CLI 不写这一行。
// 也不看屏幕输出：回答里的教程文字会被当成真的换了（R-04）。
const { assistantEntry, scanBack } = require('./read-last-assistant');
const LINE = /^\s*<local-command-stdout>\s*Set model to\s+(\S[^<\n]{0,160}?)\s*(?:<\/local-command-stdout>|\n|$)/i;

function choiceOf(line) {
  if (!line || !line.includes('local-command-stdout')) return null;
  let entry; try { entry = JSON.parse(line); } catch { return null; }
  if (entry?.type !== 'user' || entry.isSidechain) return null;
  const content = entry.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? String(content[0].text || '') : '';
  const label = (LINE.exec(require('./ansi-utils').stripAnsi(text)) || [])[1] || '', at = Date.parse(entry.timestamp);
  return label && Number.isFinite(at) ? { label, at } : null;
}
// 从文件尾往前找最近一次；碰到不晚于 since 的回答就停（更早的都处理过了）。返回 { label, at } 或 null。
const picker = since => line => {
  const choice = choiceOf(line);
  if (choice) return choice.at > since ? { value: choice } : { value: null };
  if (!(since > 0)) return null;
  const entry = assistantEntry(line), ts = entry && !entry.isSidechain && Date.parse(entry.timestamp);
  return Number.isFinite(ts) && ts <= since ? { value: null } : null;
};
const lastChoice = async (file, since = 0) => (file ? scanBack(file, picker(since)) : null);

// 菜单回显的名字对回账号清单里的一项：整个名字或第一段，忽略大小写相同；再去掉线路前缀，唯一才算。对不回返回 ''。
function matchList(label, ids) {
  const bare = value => String(value || '').toLowerCase().split('/').pop(), list = (ids || []).map(id => String(id || '')).filter(Boolean);
  for (const name of new Set([label, String(label || '').split(/\s+/)[0]])) {
    const exact = list.find(id => id.toLowerCase() === String(name).toLowerCase()); if (exact) return exact;
    const alias = [...new Set(list.filter(id => bare(id) === bare(name)))]; if (alias.length === 1) return alias[0];
  }
  return '';
}

module.exports = { lastChoice, matchList };
