'use strict';
// 退出前「等在跑的答完」（Issue #181，2026-12-06）。
// 关窗口、托盘「退出」时若还有会话在回答（含组队成员、隐藏的子任务会话）或后台单次任务在跑，
// 确认框多一个「等它们答完再退出」：选它后 Hub 不退，每隔几秒看一眼，全部空闲就自动执行；期间窗口上方显示
// 「还剩几个、已等多久」，随时可以「取消」或「现在就退出」。不设截止时间（与「等答完再重启」更新口径一致）。
//   list()          → 此刻在跑的 [{ title, background? }]
//   onIdle(action)  → 全部空闲时执行（目前只有 'quit'；侧栏「重启」按原设计中断后自动续作，不走这里）
//   onChange(view)  → 等待状态变了推给界面（view 为 null 表示不在等）
const POLL_MS = 2000;

function createQuitWaiter({ list, onIdle, onChange = () => {}, pollMs = POLL_MS, now = Date.now,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval, logger = console } = {}) {
  if (typeof list !== 'function' || typeof onIdle !== 'function') throw new Error('退出等待缺少判忙或执行函数');
  let wait = null, timer = null;
  const current = () => { try { return list() || []; } catch { return []; } };
  const stop = () => { if (timer) { clearIntervalFn(timer); timer = null; } };
  const changed = () => { try { onChange(view()); } catch { /* 只影响界面刷新 */ } };

  function view() {
    if (!wait) return null;
    const items = current();
    return { action: wait.action, since: wait.since, count: items.length,
      titles: items.slice(0, 5).map(x => x.title || '未命名会话'), more: Math.max(0, items.length - 5) };
  }
  function fire() {
    const action = wait && wait.action;
    wait = null; stop(); changed();
    if (!action) return;
    try { onIdle(action); } catch (error) { logger.warn?.('[quit-guard] 等完后执行失败：', error && error.message); }
  }
  function tick() {
    if (!wait) return stop();
    const items = current();
    if (!items.length) return fire();
    // 比名单不只比个数：一个答完、一个新开时等待条上的名字也要换。
    const key = JSON.stringify(items.map(x => x.title || ''));
    if (key !== wait.lastKey) { wait.lastKey = key; changed(); }
  }
  // 开始等；已经在等时换成新的动作，等待计时不重置。
  function start(action = 'quit') {
    action = 'quit';
    const items = current();
    if (!items.length) { wait = { action, since: now(), lastKey: '[]' }; fire(); return null; }
    wait = { action, since: wait ? wait.since : now(), lastKey: JSON.stringify(items.map(x => x.title || '')) };
    if (!timer) { timer = setIntervalFn(tick, pollMs); timer?.unref?.(); }
    changed();
    return view();
  }
  // 没在等时也推一次 null：界面上可能还挂着按钮已禁用的等待条（与主进程状态对齐）。
  function cancel() { wait = null; stop(); changed(); return null; }
  // 「现在就退出」：不再等，立刻执行同一个动作。
  function now_() { if (!wait) return null; return fire(); }
  // dispose：Hub 已在退出时停掉，不再推送也不再执行。
  return { start, cancel, runNow: now_, view, waiting: () => !!wait, dispose: () => { wait = null; stop(); } };
}

// 后台单次任务（不是会话、不进侧栏）：问一下、问问 Hub、功能单次任务、PPT 库地图。登记在 core/child-lifecycle.js。
const BACKGROUND_LABELS = { 'ask-aside': '问一下', 'help-ask': '问问 Hub', 'feature-agent': '后台单次任务', 'ppt-map': 'PPT 库地图' };
function backgroundJobs(status) {
  const active = Array.isArray(status && status.active) ? status.active : [];
  return active.filter(e => e && e.kind === 'codeagent-print' && BACKGROUND_LABELS[e.purpose])
    .map(e => ({ title: `后台：${BACKGROUND_LABELS[e.purpose]}`, background: true }));
}

// 确认框（Electron dialog.showMessageBoxSync，按钮下标即返回值）。allowTray：关窗口时多一个「最小化到托盘」。
// 文字按动作写成整句（经 main/i18n-main.js 按词典翻译，不拼动词）。
const TEXT = {
  quit: { title: '退出 AI Hub', wait: '等它们答完再退出（推荐）', now: '仍然退出',
    message: n => `${n} 个任务还在回答，现在退出会把它们打断在半路。`,
    waitNote: '等它们答完再退出：Hub 先不退出，全部答完自动退出；等待中窗口上方会显示还剩几个，可以随时取消。',
    nowNote: '仍然退出：结束所有任务（下次打开后侧栏会提示续跑）。' },
};
function busyQuitDialogOptions(list = [], { action = 'quit', allowTray = false } = {}) {
  const t = TEXT.quit;
  const names = list.slice(0, 5).map(x => `· ${x.title || '未命名会话'}`);
  if (list.length > 5) names.push(`· 另有 ${list.length - 5} 个`);
  const buttons = [t.wait, ...(allowTray ? ['最小化到托盘，任务继续'] : []), t.now, '取消'];
  return {
    type: 'warning',
    title: t.title,
    message: t.message(list.length),
    detail: [...names, '', t.waitNote,
      ...(allowTray ? ['最小化到托盘：窗口收到右下角托盘，任务继续；单击托盘图标打开。只这一次，不改你的设置。'] : []),
      t.nowNote].join('\n'),
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  };
}
function busyQuitChoiceFromButton(index, { allowTray = false } = {}) {
  const order = allowTray ? ['wait', 'tray', 'now', 'cancel'] : ['wait', 'now', 'cancel'];
  return order[index] || 'cancel';
}

module.exports = { createQuitWaiter, backgroundJobs, busyQuitDialogOptions, busyQuitChoiceFromButton, POLL_MS, BACKGROUND_LABELS };
