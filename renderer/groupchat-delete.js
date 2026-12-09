'use strict';

// 删除群聊（负责人 #1075，反馈雷达 #775：「群聊从目录消失、找不回」）：
// 删除会连同群聊记录、成员会话和历史一起永久删掉，必须先弹确认（「取消」默认聚焦），点了以后马上显示进行中，
// 并落到三种明确终态之一：cancelled（什么都没删）/ deleted / failed（附原因，群聊还在原处）。
// 主进程 close-meeting 也要带 { confirmed: true } 才删（main/ipc/meeting-handlers.js），界面漏了确认也删不掉。

const days = 30;   // 与 core/meeting-trash.js TRASH_DAYS 一致
function kindName(meeting) { return meeting?.groupChat === false ? '会议室' : '群聊'; }
function deleteMessage(meeting, sessions) {
  const noun = kindName(meeting);
  const title = meeting?.title || `这个${noun}`;
  // 人数按成员名单算（没有标题、读不到会话的成员也算上，复核 0f43577fe P1-1），名字只列读得到的。
  const subIds = Array.isArray(meeting?.subSessions) ? meeting.subSessions : [];
  const names = subIds.map(id => sessions?.get?.(id)?.title || '').filter(Boolean);
  const shown = names.slice(0, 4);
  const who = subIds.length ? `${subIds.length} 位成员${shown.length ? `（${shown.join('、')}${subIds.length > shown.length ? ' 等' : ''}）` : ''}` : '全部成员';
  return `将删除「${title}」：\n· ${noun}记录（所有轮次的提问和回答）\n· ${who}的会话和它们各自的历史\n\n删除后可以在左侧「最近删除」里恢复 ${days} 天，过期后彻底清除。\n只想先收起来，请点${noun}右上角 ✕ 或右键「休眠会议室」（成员休眠，什么都不删）。`;
}

async function confirmAndDelete({ meeting, sessions, ipcRenderer, confirm, onProgress = () => {} }) {
  if (!meeting?.id) return { status: 'failed', message: '找不到这个群聊。' };
  const noun = kindName(meeting);
  const title = meeting.title || `这个${noun}`;
  let ok = false;
  try {
    ok = await confirm(deleteMessage(meeting, sessions), { title: `删除${noun}「${title}」？`, danger: true, acceptLabel: '删除', cancelLabel: '取消' });
  } catch { ok = false; }
  if (ok !== true) return { status: 'cancelled' };
  onProgress(`正在删除${noun}「${title}」…`);
  let result;
  try { result = await ipcRenderer.invoke('close-meeting', meeting.id, { confirmed: true }); }
  catch (error) { return { status: 'failed', title: `${noun}没有删除`, message: `没能删除${noun}「${title}」（Hub 后台没有回应）。${noun}还在原处，可以再试一次。`, detail: String(error?.stack || error?.message || error) }; }
  if (result === true || result?.ok === true) return { status: 'deleted', message: `已删除${noun}「${title}」，${days} 天内可以在左侧「最近删除」里恢复。` };
  // 主进程给了人话原因（例如没能收进「最近删除」）就照用，原始报错只进「查看技术详情」（负责人 #1153 第 3 项）。
  return { status: 'failed', title: result?.title || `${noun}没有删除`,
    message: `「${title}」：${result?.message || '后台没有删成'}${/还在原处/.test(result?.message || '') ? '' : `${noun}还在原处，可以再试一次。`}`,
    ...(result?.detail ? { detail: String(result.detail) } : {}) };
}

module.exports = { deleteMessage, confirmAndDelete, kindName };
