'use strict';
// 底栏会话胶囊「会话 N | 运行 | 等你 | 未读」：数字与主页概览同一口径（home-workbench.js 的 buildHomeLanes），
// 底栏不另算一套。只是纯函数：输入会话表和群聊表，输出几个数和悬停说明；何时重算由会话列表渲染决定，不另起定时器。
const { buildHomeLanes, formatDurationShort } = require('./home-workbench.js');

function footerSessionCounts({ sessions, meetings, now = Date.now(), teamMemberIds = null } = {}) {
  const lanes = buildHomeLanes({ sessions, meetings, now, teamMemberIds });
  const active = lanes.items.filter(item => !item.dormant);
  const longest = lanes.running.reduce((max, item) => Math.max(max, Number(item.elapsedMs) || 0), 0);
  return {
    total: active.length,
    // 底栏「运行」与「会话」同一口径（不含隐藏子任务，免得出现运行数大于会话数）；子任务只写进悬停。
    running: lanes.running.filter(item => !item.subTask).length,
    runningSubTasks: lanes.running.filter(item => item.subTask).length,
    waiting: lanes.waiting.length,
    unread: lanes.unread.length,
    firstWaitingTitle: lanes.waiting[0] ? lanes.waiting[0].title : '',
    longestRunMs: longest,
  };
}

function capsuleTitles(c) {
  return {
    total: `活跃会话 ${c.total}（不含休眠）\n运行中 ${c.running} · 等你回复 ${c.waiting} · 待阅读 ${c.unread}\n和主页概览同一口径`,
    running: c.running ? `运行中 ${c.running}${c.runningSubTasks ? `（另有子任务 ${c.runningSubTasks}）` : ''}${c.longestRunMs ? ` · 最长已跑 ${formatDurationShort(c.longestRunMs)}` : ''}\n点击打开「在跑一览」` : '没有运行中的会话',
    waiting: c.waiting ? `等你回复 ${c.waiting}${c.firstWaitingTitle ? `：${c.firstWaitingTitle}${c.waiting > 1 ? ' 等' : ''}` : ''}\n点击依次跳到（Ctrl+J）` : '没有等你回复的会话',
    unread: c.unread ? `待阅读 ${c.unread}\n点击依次跳到有新回复的会话（Ctrl+J）` : '没有待阅读的会话',
  };
}

// 胶囊四段都是按钮；为 0 的段变淡但不隐藏，位置不跳。
function sessionCapsuleHtml(c, escapeHtml) {
  const t = capsuleTitles(c);
  const seg = (key, dot, value, label) => `<button type="button" class="strip-ses-seg${value ? '' : ' strip-ses-zero'}" data-ses="${key}" title="${escapeHtml(t[key])}" aria-label="${escapeHtml(t[key].split('\n')[0])}">${dot ? `<span class="strip-ses-dot strip-ses-dot-${key}" aria-hidden="true"></span>` : ''}${key === 'total' ? `<span class="strip-ses-label">${label}</span><b>${value}</b>` : `<b>${value}</b><span class="strip-ses-label">${label}</span>`}</button>`;
  return `<div class="strip-sessions" role="group" aria-label="会话概况">${seg('total', false, c.total, '会话')}${seg('running', true, c.running, '运行')}${seg('waiting', true, c.waiting, '等你')}${seg('unread', true, c.unread, '未读')}</div>`;
}

module.exports = { footerSessionCounts, capsuleTitles, sessionCapsuleHtml };
