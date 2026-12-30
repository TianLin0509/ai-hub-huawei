'use strict';
// 从 WeLink 导出全年消息时给人看的话：年度徽章页的弹层和右下角小条用同一份，免得两处说法不一样。
// 输入是 ExportRunner.state()，输出纯文字和数字，不碰窗口、不碰文件。
const WHOLE = '已经有全年记录了';
const CUT = '名字太长，认不全，没导';
const PER = 14; // 每位实测约 12–15 秒
const LIVE = ['waiting', 'running', 'paused', 'stopping'];
const STEP = {
  begin: '正在找 WeLink 窗口', window: '正在找 WeLink 窗口', nav: '正在找 WeLink 窗口', link: '正在打开聊天', front: '正在打开聊天', quiet: '正在打开聊天', find: '正在打开聊天', open: '正在打开聊天',
  history: '正在打开聊天记录', export: '正在点导出', date: '正在选日期：1 月 1 日到今天', confirm: '正在保存', folder: '正在保存', file: '正在等文件写完', done: '正在补进统计',
};
// 小条上的四步：每位都从头走一遍，看得出现在到哪了
const STAGES = ['打开聊天', '选日期', '保存', '补进统计'], STAGE = { history: 1, export: 1, date: 1, confirm: 2, folder: 2, file: 2, done: 3 };
const num = n => Number(n || 0).toLocaleString('en-US');
// 批量导出按实测与提速目标（每位约 10 秒）的中间值预估，开始和剩余时间共用。
function span(n) {
  const minutes = Math.max(1, Math.round(n * ((PER + 10) / 2) / 60));
  return minutes < 90 ? `约 ${minutes} 分钟` : `约 ${Math.round(minutes / 30) / 2} 小时`;
}

function exportView(a) {
  if (!a) return null;
  const tried = a.done + a.failed, left = Math.max(0, a.total - tried), live = LIVE.includes(a.state);
  if (live) {
    if (a.state === 'stopping') return { live: true, stopping: true, paused: false, title: '正在停止导出', ratio: a.total ? tried / a.total : 0, count: '', now: a.why };
    const step = STEP[a.step];
    if (a.single) return { live: true, paused: false, single: true, title: `正在导出 ${a.current}`, ratio: ((STAGE[a.step] || 0) + .5) / 4, count: '约半分钟', now: a.why || step || '正在准备', stages: STAGES, stage: STAGE[a.step] || 0 };
    const count = a.total ? `第 ${Math.min(tried + 1, a.total)} / ${a.total} 位，还要${span(left)}` : '';
    const title = a.state === 'paused' ? (a.current ? `停在 ${a.current}` : '先停下了') : a.current ? `正在导出 ${a.current}` : tried ? '正在准备下一位' : '正在准备';
    return { live: true, paused: a.state === 'paused', title, ratio: a.total ? tried / a.total : 0, count, now: a.closing ? '正在停手，马上就好' : a.why || (a.current ? step || (a.visible ? '正在准备' : '正在核对有没有未读') : ''), ...(a.state === 'running' && a.current ? { stages: STAGES, stage: STAGE[a.step] || 0 } : {}) };
  }
  const by = new Map(); for (const m of a.missed || []) by.set(m.why, [...(by.get(m.why) || []), m.name]);
  const title = a.state === 'done' ? (a.done ? `${a.done} 位的全年消息补好了` : a.total ? '这次没有补进新的' : a.why || '没有要导的人') : a.done ? `已停下，补好了 ${a.done} 位` : '已停下';
  const facts = [a.done ? (a.added ? `补进 ${num(a.added)} 条` : '记录本机都有了，没有新增') : '', a.done && a.endedAt > a.startedAt ? `用了 ${Math.max(1, Math.round((a.endedAt - a.startedAt) / 60000))} 分钟` : ''].filter(Boolean).join('，');
  // 小条上只有一行：本来就有全年的不算没导成；等点头的单独说
  const ask = (a.missed || []).filter(m => m.unsure).length, cut = (a.missed || []).filter(m => m.why === CUT).length, bad = (a.missed || []).filter(m => !m.unsure && m.why !== WHOLE && m.why !== CUT).length;
  const tip = [bad ? `${bad} 位没导成` : '', cut ? `${cut} 位名字太长没导` : '', ask ? `${ask} 位可能有未读等你点头` : ''].filter(Boolean).join('，');
  const why = [a.state === 'stopped' ? a.why : '', a.mixed ? '有 ' + a.mixed + ' 个文件夹标签页未自动关闭，可手动关闭' : ''].filter(Boolean).join('。');
  return { live: false, paused: false, title, tip, facts, report: a.done > 0, why, missed: [...by].map(([why, names]) => ({ why, names })) };
}
module.exports = { STAGES, exportView, span, LIVE, WHOLE, CUT };
