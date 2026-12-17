'use strict';
// 会议页选共享窗口：云会议窗口排第一并默认选中，卡片标「推荐」。
// 只看窗口名（desktopCapturer 只给名字），大小写不敏感；CloudMeeting 最优先，其次 云会议 / WeLink Meeting。
const RULES = [/cloud\s*meeting/i, /云会议|welink\s*meeting/i];
function meetingRank(name) {
  const text = String(name || '');
  const i = RULES.findIndex(re => re.test(text));
  return i < 0 ? RULES.length : i;
}
// 稳定排序：云会议窗口提前，其余保持 desktopCapturer 原顺序；返回带 recommended 标记的新数组。
function rankSources(list) {
  return (Array.isArray(list) ? list : [])
    .map((s, i) => ({ s, i, r: meetingRank(s?.name) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    // 开了防截屏的窗口（protected，加密会议，见 core/company-assistant/capture-protection.js）录不到画面：不标推荐、卡片改标「防截屏」；默认选择不变。
    .map(({ s, r }) => ({ ...s, recommended: r < RULES.length && !s?.protected }));
}
// 刷新列表后该选谁：用户手动选过且还在 → 保留；否则第一项（有云会议窗口时就是它，没有时与原来的默认一致）。
function initialSource(list, picked) {
  if (picked && list.some(s => s.id === picked)) return picked;
  return list[0]?.id || '';
}
module.exports = { meetingRank, rankSources, initialSource };
