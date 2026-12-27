'use strict';
const { confirmHubAction } = require('./ui-feedback');

function closeCopy(table) {
  const owned = new Set(table.ownedMembers || []);
  const borrowed = new Set(table.borrowedMembers || []);
  const closed = new Set((table.memberInfo || []).filter(m => m.exists === false).map(m => m.id));
  const count = (table.members || []).filter(id => owned.has(id) && !borrowed.has(id) && !closed.has(id)).length;
  const lines = [];
  if (table.busy) lines.push('正在进行的讨论将停止。');
  if (count) lines.push(`将同时关闭为这场圆桌新建的 ${count} 个网页。`);
  lines.push('原有的独立网页会保留。');
  const name = String(table.title || '新的圆桌').trim();
  const title = `关闭圆桌「${name}」${/[?？]$/.test(name) ? '' : '？'}`;
  return { title, body: lines.join('\n') };
}

// 确认期间可能完成一轮、切换圆桌或收到新的网页状态，不能沿用过期的选择。
const closing = new Set();
function closeTarget(table) {
  return table && JSON.stringify([table.id,table.title,table.members,table.ownedMembers,table.borrowedMembers,
    table.busy,table.rounds?.at(-1)?.id,table.memberInfo?.filter(m=>!m.exists).map(m=>m.id)]);
}
async function confirmClose(table, latest = () => table, ask = confirmHubAction) {
  if (!table || closing.has(table.id)) return false;
  const target = closeTarget(table);
  const { title, body } = closeCopy(table);
  closing.add(table.id);
  try {
    const ok = await ask(body, { title, acceptLabel: '关闭圆桌', danger: true });
    return !!ok && target === closeTarget(latest());
  } finally { closing.delete(table.id); }
}
module.exports = { closeCopy, confirmClose };
