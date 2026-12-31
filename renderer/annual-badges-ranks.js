'use strict';
// 排行均为本机统计。排序和筛选只用汇总，点进详情才读取该群。
const labels = { mineDays: ['我常去的群', '天发过言'], n: ['最热闹', '条消息'], laughs: ['笑声最多', '条含哈哈'], speakers: ['发言人数', '人发言'], streak: ['连续互动', '天互聊'] };
const types = { fixed: '固定群', discussion: '讨论组', group: '群聊' };
const button = (action, label, id, active) => `<button type="button" data-ab="${action}" data-id="${id}" aria-pressed="${active}">${label}</button>`;
const switcher = groups => `<nav class="ab-rank-nav" aria-label="年度十佳分类">${button('rank-people','伙伴十佳','',!groups)}${button('rank-groups','群聊十佳','',groups)}</nav>`;
function sorted(entries, by) {
  return entries.filter(x => Object.hasOwn(types,x.type) && x[by] > 0)
    .sort((a,b) => b[by] - a[by] || b.mine - a.mine || b.n - a.n || a.account.localeCompare(b.account)).slice(0,10);
}
function bars(months) {
  const max = Math.max(1, ...months);
  return '<span class="ab-year-bars" aria-label="1 月到 12 月消息分布">' + months.map((v,i) =>
    `<i title="${i + 1} 月 · ${v} 条" style="height:${Math.max(7,Math.round(v/max*100))}%;opacity:${v ? 1 : .18}"></i>`).join('') + '</span>';
}
function render(rank, esc, num) {
  const link = (act,title) => `<button type="button" class="ab-link" data-ab="${act}">${title}</button>`;
  if (rank.busy) return `<section class="ab-failed" role="status"><h2><i class="ab-spin"></i>正在统计每个群的聊天记录</h2><p>群多时可能要几十秒，只在本机处理。</p>${link('rank-stop','停止')}</section>`;
  if (rank.error) return `<section class="ab-failed"><h2>${esc(rank.error)}</h2>${link('rank-groups','重新统计')}</section>`;
  const by = rank.by, entries = rank.entries;
  if (!entries.length) return `<section class="ab-failed"><h2>今年还没读到可统计的群聊</h2><p>从 WeLink 导入固定群和讨论组，就可以看群聊十佳。</p>${link('import-manual','选择导出文件夹')}</section>`;
  const top = sorted(entries, by);
  const options = Object.keys(labels).filter(k => k === by || entries.some(x=>x[k]>0)).map(k => button('rank-sort',labels[k][0],k,k===by)).join('');
  const header = {mineDays:'按我在各群发言的天数排序', n:'按全群消息总数排序', speakers:'按一年中发过言的人数排序', laughs:'按含连续两个或更多“哈”的消息数排序',streak:'按我和其他成员同日发言的最长连续天数排序'}[by];
  const cards = top.map((x,i) => {
    const m = x.months.indexOf(Math.max(...x.months)) + 1;
    const detail = by === 'mineDays' ? '我发了 ' + num(x.mine) + ' 条' : by === 'n' ?
      Number(x.date.slice(5,7)) + ' 月 ' + Number(x.date.slice(8)) + ' 日最多，' + num(x.peak) + ' 条' :
      by === 'laughs' ? '每百条约 ' + (100*x.laughs/x.n).toFixed(1) + ' 条' :
      by === 'speakers' ? '全年活跃 ' + x.days + ' 天' : '全年互动 ' + x.mutual + ' 天';
    return `<button class="ab-rank-card" type="button" data-ab="rank-open" data-id="${entries.indexOf(x)}">
      <em>${String(i+1).padStart(2,'0')}</em><span class="ab-rank-kind">${types[x.type]}</span>
      <b title="${esc(x.name)}">${esc(x.name)}</b>
      <span class="ab-rank-value"><strong>${num(x[by])}</strong> ${labels[by][1]}</span>
      <span class="ab-rank-detail">${detail}</span>${bars(x.months)}
      <small>${m} 月最热闹　<span>查看群画像 ›</span></small></button>`;
  }).join('');
  return `<section class="ab-group-ranks">
    <header><div><h2>群聊十佳</h2><p>${num(entries.length)} 个群 · ${header}${rank.partial ? ' · 部分记录未读全' : ''}</p></div><nav class="ab-rank-nav">${options}</nav></header>
    ${cards ? '<div class="ab-rank-grid">'+cards+'</div>' : '<p>这个维度没有记录。换个排序看一看。</p>'}
    <footer>柱形图按 1–12 月展示各群的消息量。群名与群消息只在本机查看。${link('rank-groups','重新统计')}</footer></section>`;
}
module.exports = { render, switcher, sorted, bars };
