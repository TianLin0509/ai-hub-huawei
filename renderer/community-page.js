'use strict';
// 「社区」页（2026-11-24，按确认过的 mock 1:1 实现）：左栏「帖子」下方的入口。
// 布局：标题与上榜昵称 → 四格数字 → 收件机本机的 30 天趋势与在线版本 → 五榜切换（前三名领奖台 + 4–20 名）→ 右侧我的位置。
// 底栏右侧显示「社区 ● 在线 N」，左栏入口在线时带绿点；这两处只读主进程推来的摘要，不为它们发网络请求。
// 无感约束：这一页之外不弹任何提示；取不到数据只在页内显示一行灰字。数据只读主进程快照（IPC community:*）。
// Beta（2026-11-24）：左栏入口与页标题各带一个 Beta 标。纯离线模式（设置 › 高级 › 隐私）开启时不发任何社区请求，
// 页面只显示锁定的一行字，不给数字和榜单，也不提供一键重新加入——只能回设置里关掉纯离线。

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n || 0).toLocaleString('en-US');
const NICK_MAX = 12;
let R = null;
const rules = () => { if (!R) { try { R = require('../core/profile/rules'); } catch { R = { RANKS: [], ACHIEVEMENTS: [] }; } } return R; };
const rankOf = lv => { const list = rules().RANKS || []; return list.reduce((hit, r) => (lv >= r.from ? r : hit), list[0] || { n: 1, name: '' }); };
const achTotal = () => (rules().ACHIEVEMENTS || []).length || 32;

function tokenText(v) {
  v = Number(v || 0);
  return v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : (v / 1e3).toFixed(0) + 'K';
}
const BOARDS = [
  { id: 'level', name: '等级榜', hint: '平局比本周活力 · 右列为本周活力', fmt: v => num(v) },
  { id: 'wxp', name: '本周活力', hint: '每天封顶、取最好 5 天，刷量和周末加班都不加分', fmt: v => num(v) },
  { id: 'wtok', name: '本周 Token', hint: '只算合计，不分工具和模型', fmt: tokenText },
  { id: 'streak', name: '工作日连胜', hint: '只算工作日，周末不用也不断签', fmt: v => `${num(v)} 天` },
  { id: 'ach', name: '成就', hint: '已点亮的成就枚数', fmt: v => `${num(v)} / ${achTotal()}` },
];
const LINE = {
  offline: '暂时连不上社区，显示的是上次取到的数据，下一小时自动再试',
  paused: '社区收集已暂停',
  error: '暂时取不到社区数据，稍后再看',
  isolated: '本机网络连不到社区收件机，显示的是上次取到的数据，每小时自动再试',
  boardReadOnly: '已从公司内源同步全员榜单（只读，当前所在网络暂无法上报你的统计）',
  boardUplink: '已从公司内源同步全员榜单，你的匿名统计将定时汇总',
  openxNoBoard: '已连上公司内源但暂未读到榜单，请先在 Edge 登录公司内源后刷新',
};

// 心跳里的桌宠是短名（shiba），图片按完整编号存（07-shiba）。
let petRoles = null;
function petThumb(pet) {
  if (!pet) return '';
  if (!petRoles) { try { petRoles = require('../core/hub-pet/state').ROLES.map(r => r.id); } catch { petRoles = []; } }
  const id = petRoles.find(r => r === pet || r.replace(/^\d+-/, '') === pet);
  return id ? `assets/hub-pet/thumbs/${id}.webp` : '';
}
const clock = at => { if (!at) return ''; const d = new Date(at); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const mmdd = d => String(d || '').slice(5, 10);

// 条目在当前榜的右列数值：等级榜显示本周活力（Lv 已在左边一列），其余显示该榜的值。
function entryValue(board, e) {
  const b = BOARDS.find(x => x.id === board) || BOARDS[0];
  const v = board === 'level' ? e.wxp : e.value;
  return v == null ? '' : b.fmt(v);
}

// 把快照整理成页面要显示的内容（纯函数，单测用）。
function viewModel(data, board = 'level') {
  const d = data || {};
  const state = d.state || 'error';
  const cur = BOARDS.find(b => b.id === board) || BOARDS[0];
  const boards = d.boards || {};
  const list = (boards[cur.id] || []).slice(0, 20);
  const hasBoards = BOARDS.some(b => Array.isArray(boards[b.id]) && boards[b.id].length);
  const showData = state === 'ok' || state === 'paused' || (state === 'offline' && !!d.at);
  const deco = e => { const r = rankOf(Number(e.lv) || 1); return { ...e, thumb: petThumb(e.pet), text: entryValue(cur.id, e), big: cur.id === 'level' ? 'Lv.' + num(e.lv) : entryValue(cur.id, e), rankN: r.n, rankShort: String(r.name || '').replace(/驾驭者$/, ''), rankName: r.name || '' }; };
  const meRanks = (d.me && d.me.ranks) || {};
  const vals = (d.me && d.me.values) || {};
  const hiddenSelf = !!d.hiddenSelf;
  const me = d.me && !hiddenSelf ? deco({ ...d.me, wxp: vals.wxp, value: cur.id === 'level' ? vals.lv : vals[cur.id], me: true }) : null;
  const pending = !me && !hiddenSelf && d.mePending && typeof d.mePending === 'object' ? deco({ ...d.mePending, me: true }) : null;
  const meRank = meRanks[cur.id];
  const total = Number(d.total) || 0;
  const meRow = me && meRank && !list.some(e => e.me) ? { ...me, rank: meRank } : null;
  const versions = (d.versions || []).map(v => ({ v: v.v === 'other' ? '其他' : v.v, n: Number(v.n) || 0 }));
  const vMax = Math.max(1, ...versions.map(v => v.n));
  const delta = v => (v == null ? '' : (v >= 0 ? '+' : '') + num(v));
  const host = d.host || null;
  const boardReadOnly = !!d.boardReadOnly;
  const uplinked = !!d.uplinked || !!me;
  const uplinkReady = !!d.uplinkReady || uplinked;
  const line = d.stale
    ? ((d.isolated ? LINE.isolated : (d.note || LINE[state])) || '')
    : (boardReadOnly ? (uplinkReady ? LINE.boardUplink : LINE.boardReadOnly) : d.openxNoBoard ? LINE.openxNoBoard : d.isolated ? (showData ? LINE.isolated : '') : LINE[state]) || '';
  const localNick = (d.me && d.me.nick) || (pending && pending.nick) || d._localNick || '';
  const localThumb = me ? me.thumb : (pending ? pending.thumb : petThumb(d._localPet || ''));
  return {
    state, showData, isHost: !!d.isHost, hasBoards, board: cur.id, hint: cur.hint, total, minK: Number(d.minK) || 5,
    line,
    isolated: !!d.isolated, boardReadOnly, uplinked, uplinkReady, openxNoBoard: !!d.openxNoBoard, updated: clock(d.at),
    // 正在向收件机或黑板取最新数据（页面先显示上一次的数）；请求结束（成功或失败）就去掉
    refreshing: !!d._refreshing,
    nick: localNick, nickThumb: localThumb,
    stats: { online: num(d.online), activeNow: num(d.activeNow), today: num(d.today), week: num(d.week), todayDelta: delta(d.todayDelta), weekDelta: delta(d.weekDelta),
      zones: zoneParts(d.zones, 'online'), zonesToday: zoneParts(d.zones, 'today') },
    podium: list.slice(0, 3).map(deco), rows: list.slice(3).map(deco), meRow,
    me, mePending: pending, hiddenSelf, ranks: BOARDS.map(b => ({ id: b.id, name: b.name, rank: meRanks[b.id] || null })),
    beat: total && meRanks.level ? Math.max(0, total - meRanks.level) : null,
    versions: versions.map(v => ({ ...v, pct: Math.round(v.n / vMax * 100) })),
    daily: d.isHost && Array.isArray(d.daily) ? d.daily.filter(day => day && day.d).slice(-30).map(trendDay) : [],
    host: host ? { paused: !!host.paused, pulsesToday: host.pulsesToday, stored: host.stored } : null,
    // 「等你回复」提醒准不准（只有收件机本机有这份汇总）：几台电脑、有结果的提醒几条、其中回了或标了处理的几条
    awaitAgg: d.awaitAgg && d.awaitAgg.devices > 0 ? { devices: Number(d.awaitAgg.devices) || 0, pushed: Number(d.awaitAgg.pushed) || 0, replied: Number(d.awaitAgg.replied) || 0 } : null,
  };
}

function petImg(thumb, nick, cls) {
  return thumb ? `<img class="${cls}" src="${esc(thumb)}" alt="" draggable="false">` : `<span class="${cls} cmy-noimg">${esc(String(nick || '·').trim().slice(0, 1).toUpperCase())}</span>`;
}
const badge = n => `<img src="assets/profile/rank-${Number(n) || 1}.webp" alt="" draggable="false">`;

// 曲线只用收件机已汇总的逐日人数。升级前保留原合计，不将缺失分区画成零。
const SERIES = [['yellow', '黄区'], ['green', '绿区'], ['other', '其他']];

// 旧快照可能缺合计或缺某个分区：缺的按 0 算，一天缺数不能让整张图算不出来。
const headcount = v => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : 0);
function trendDay(day) {
  return { ...day, dau: headcount(day.dau), ...(day.zones ? { zones: Object.fromEntries(SERIES.map(([key]) => [key, headcount(day.zones[key])])) } : {}) };
}

function trendHtml(days) {
  const n = days.length;
  const title = '<span title="按匿名安装编号去重，多台设备分别统计">近 30 天</span><span class="cmy-tag">仅收件机本机可见</span>';
  if (!days.some(d => !d.missing)) return `<h3>${title}</h3><p class="cmy-empty">还没有数据</p>`;
  const x = i => n === 1 ? 50 : 100 * i / (n - 1);
  const peak = Math.max(1, ...days.map(d => d.zones ? Math.max(...SERIES.map(([k]) => d.zones[k])) : d.dau));
  const magnitude = 10 ** Math.max(0, Math.floor(Math.log10(peak / 4)));
  const step = Math.ceil(peak / 4 / magnitude) * magnitude;
  const top = v => 100 - 25 * v / step;
  const grid = Array.from({ length: 5 }, (_, i) =>
    `<span class="cmy-trend-grid" style="top:${25 * i}%"><span>${num(step * (4 - i))}</span></span>`).join('');
  const paths = SERIES.map(([key]) => {
    const parts = [];
    for (let i = 0; i < n; i++) {
      if (!days[i].zones) continue;
      parts.push(`${days[i - 1]?.zones ? 'L' : 'M'}${(10 * x(i)).toFixed(2)} ${top(days[i].zones[key]).toFixed(2)}`);
    }
    return parts.length ? `<path class="cmy-${key}" d="${parts.join(' ')}"/>` : '';
  }).join('');
  const markers = days.map((day, i) => {
    if (day.missing) return '';
    if (!day.zones) return `<i class="cmy-trend-bar" style="left:${x(i)}%;height:${100 - top(day.dau)}%"></i>`;
    if (days[i + 1]?.zones) return '';
    return SERIES.map(([key]) => `<i class="cmy-trend-point cmy-${key}" style="left:${x(i)}%;top:${top(day.zones[key])}%"></i>`).join('');
  }).join('');
  const ticks = days.map((day, i) => {
    if (i === n - 1) return `<span class="cmy-trend-date cmy-trend-end"><span>今天</span>${day.missing ? '' : ` <b>${num(day.dau)} 人</b>`}</span>`;
    return i % 7 === 0 && n - i > 4 ? `<span class="cmy-trend-date" style="left:${x(i)}%">${esc(mmdd(day.d))}</span>` : '';
  }).join('');
  const legend = !days.some(d => d.zones) ? '' : SERIES.map(([key, label]) =>
    `<span class="cmy-${key}" title="${key === 'other' ? '含蓝区和未识别区域' : ''}">${label}</span>`).join('');
  const old = days.some(d => !d.missing && !d.zones);
  return `<h3>${title}<span class="cmy-legend">${legend}${old ? '<span class="cmy-past">仅有合计</span>' : ''}</span></h3>
    <div class="cmy-trend-plot" tabindex="0" role="slider" aria-label="每日人数" aria-valuemin="1" aria-valuemax="${n}" aria-valuenow="${n}" data-max="${4 * step}">
      ${grid}${markers}
      <svg class="cmy-trend-svg" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>
      ${ticks}
      <div class="cmy-trend-guide" hidden>${SERIES.map(([key]) => `<i class="cmy-trend-point cmy-${key}"></i>`).join('')}</div>
      <div class="cmy-trend-tip" hidden></div>
    </div>`;
}

function bindTrend(root, days, selection) {
  const plot = root.querySelector('.cmy-trend-plot');
  if (!plot) return;
  const guide = plot.querySelector('.cmy-trend-guide'), tip = plot.querySelector('.cmy-trend-tip');
  const last = days.length - 1;
  let index = last;
  function show(i) {
    if (!tip.hidden && index === i) return;
    index = i;
    const day = days[i], pct = last ? i / last * 100 : 50;
    guide.hidden = false;
    guide.style.left = pct + '%';
    const weekday = new Date(day.d + 'T00:00:00Z').getUTCDay();
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][weekday];
    let rows = `<strong>${esc(day.d)} · <span>${week || ''}</span></strong>`;
    SERIES.forEach(([key, label], j) => {
      const point = guide.children[j];
      point.hidden = !day.zones;
      if (!day.zones) return;
      const v = day.zones[key];
      point.style.top = (100 - 100 * v / Number(plot.dataset.max)) + '%';
      rows += `<div><span class="cmy-${key}">${label}</span><b>${num(v)} 人</b></div>`;
    });
    if (day.missing) rows += '<div>暂无记录</div>';
    else {
      if (!day.zones) rows += '<div>当日未记录分区</div>';
      rows += `<div class="cmy-trend-total"><span>合计</span><b>${num(day.dau)} 人</b></div>`;
    }
    tip.innerHTML = rows;
    tip.style.left = `clamp(0px, calc(${pct}% ${pct > 50 ? '- var(--tip-width) -' : '+'} 12px), 100% - var(--tip-width))`;
    tip.hidden = false;
    plot.setAttribute('aria-valuenow', String(i + 1));
    plot.setAttribute('aria-valuetext', tip.textContent);
  }
  function hide() {
    tip.hidden = guide.hidden = true;
    plot.ownerDocument.removeEventListener('pointermove', afterRedraw, true);
  }
  // 重画时鼠标下的节点被替换，新节点可能收不到原来的 pointerleave。
  function afterRedraw(e) {
    if (!plot.contains(e.target)) hide();
  }
  function pointToDay(event) {
    const rect = plot.getBoundingClientRect();
    if (!(rect.width > 0)) return; // 折叠或隐藏时宽度为 0，算不出是哪一天
    show(Math.max(0, Math.min(last, Math.round((event.clientX - rect.left) / rect.width * last))));
  }
  plot.addEventListener('pointermove', pointToDay);
  plot.addEventListener('pointerdown', pointToDay);
  plot.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') hide(); });
  plot.addEventListener('pointercancel', hide);
  plot.addEventListener('focus', () => show(index));
  plot.addEventListener('blur', hide);
  plot.addEventListener('keydown', e => {
    if (e.key === 'Escape') { hide(); return; }
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowDown: index - 1, ArrowUp: index + 1, Home: 0, End: last }[e.key];
    if (typeof next !== 'number') return;
    e.preventDefault();
    show(Math.max(0, Math.min(last, next)));
  });
  // 仅原本就用键盘操作图表时恢复焦点。
  if (selection) {
    const i = days.findIndex(day => day.d === selection.date);
    if (i >= 0) {
      show(i);
      if (selection.focused) plot.focus({ preventScroll: true });
      plot.ownerDocument.addEventListener('pointermove', afterRedraw, { capture: true, once: true });
    }
  }
  return () => {
    if (tip.hidden) return null;
    hide();
    return { date: days[index].d, focused: plot.ownerDocument.activeElement === plot };
  };
}

const OFFLINE_LINE = '已开启纯离线模式，社区页不可用。可在「设置 → 会话与文件 → 组队与隐私 → 隐私」中关闭';

function headHtml(vm) {
  const title = '<h1>AI HUB 社区</h1>';
  if (vm.state === 'disabled') return `<div class="cmy-head"><div>${title}</div></div>`;
  const meta = ['匿名统计', '每小时更新', vm.updated ? `更新于 ${vm.updated}` : '', vm.refreshing ? '更新中…' : ''].filter(Boolean).map(t => `<span>${esc(t)}</span>`).join(' · ');
  const nick = vm.nick ? `<div class="cmy-nickpill">${petImg(vm.nickThumb, vm.nick, 'cmy-nickpet')}<span><span>上榜昵称</span> <b data-slot="nick" data-i18n-skip>${esc(vm.nick)}</b></span><button type="button" class="cmy-edit" data-cmy="rename" title="榜单上显示的匿名昵称，最多 12 个字">改名</button></div>` : '';
  return `<div class="cmy-head"><div>${title}<div class="cmy-meta">${meta}<span class="cmy-line" data-slot="line">${esc(vm.line)}</span></div></div>${nick}</div>`;
}

// 分区人数（2026-11-29）：黄区、绿区总显示；蓝区、其他（旧版本与识别不出的）有人才显示。收件机还没升级、没有分区数据时返回空。
const ZONE_LABELS = [['yellow', '黄区'], ['green', '绿区'], ['blue', '蓝区'], ['other', '其他']];
function zoneParts(zones, key) {
  if (!zones || typeof zones !== 'object') return [];
  return ZONE_LABELS.map(([id, name]) => ({ id, name, n: Number(zones[id] && zones[id][key]) || 0 }))
    .filter(z => z.id === 'yellow' || z.id === 'green' || z.n > 0);
}
const zoneLine = parts => parts.map(z => `<span class="cmy-zone" data-zone="${z.id}">${z.name} <b>${z.n}</b></span>`).join(' · ');

function statsHtml(vm) {
  const s = vm.stats;
  return `<div class="cmy-stats">
    <div class="cmy-stat" title="平滑估计：75 分钟内开过 Hub 的算 1 人，更早的按时间逐步减少，3 小时后不再计入（跨区设备 4 小时内算 1 人，6 小时后不计），避免下班后人数骤降"><div class="cmy-k"><i></i>近几小时在线</div><div class="cmy-v">${s.online}</div><div class="cmy-d">${s.zones.length ? zoneLine(s.zones) : '平滑估计'}</div></div>
    <div class="cmy-stat" title="平滑估计：75 分钟内亲自发过消息的算 1 人，更早的按时间逐步减少，2 小时后不再计入（跨区设备 4 小时内算 1 人，6 小时后不计）"><div class="cmy-k">近几小时在用</div><div class="cmy-v">${s.activeNow}</div><div class="cmy-d">近几小时亲自发过消息</div></div>
    <div class="cmy-stat"><div class="cmy-k">今日</div><div class="cmy-v">${s.today}</div><div class="cmy-d">${s.zonesToday.length ? zoneLine(s.zonesToday) : s.todayDelta ? `<span>比上周同日</span> <b>${s.todayDelta}</b>` : ''}</div></div>
    <div class="cmy-stat"><div class="cmy-k">本周</div><div class="cmy-v">${s.week}</div><div class="cmy-d">${s.weekDelta ? `<span>比上周</span> <b>${s.weekDelta}</b>` : ''}</div></div></div>`;
}

function hostHtml(vm) {
  if (!vm.isHost) return '';
  const h = vm.host;
  const status = h ? `<div class="cmy-priv cmy-hoststat"><span>收件机状态：${h.paused ? '已暂停' : '正常'}</span>${h.pulsesToday != null ? ` · <span>今日收到心跳 ${num(h.pulsesToday)} 次</span>` : ''}${h.stored != null ? ` · <span>存储 ${num(h.stored)} 台</span>` : ''} · <button type="button" class="cmy-edit" data-cmy="host-pause">${h.paused ? '恢复收集' : '暂停收集'}</button> · <button type="button" class="cmy-edit" data-cmy="announce-admin">大厅公告</button></div>` : '';
  const a = vm.awaitAgg;
  const awaitLine = a ? `<div class="cmy-priv cmy-hoststat" title="各台电脑本机统计后只报这两个数，不带会话和内容；按各台最近一次上报的近 7 天统计相加；提醒后 24 小时内结果未定的不算"><span>助理「等你回复」提醒（近 7 天，${num(a.devices)} 台）：有结果的 ${num(a.pushed)} 条，其中随后回了或标了处理 ${num(a.replied)} 条</span></div>` : '';
  return `<div class="cmy-host">
    <div class="cmy-card cmy-trend-card">${trendHtml(vm.daily)}</div>
    <div class="cmy-card"><h3><span>近几小时在线的版本</span> <span class="cmy-tag">仅收件机本机可见</span></h3>${vm.versions.map(v => `<div class="cmy-vbar"><span class="n">${esc(v.v)}</span><span class="b"><i style="width:${v.pct}%"></i></span><span class="c">${num(v.n)}</span></div>`).join('')}
      ${status}${awaitLine}</div></div>`;
}

function rowHtml(p) {
  return `<div class="cmy-row${p.me ? ' me' : ''}"${p.me ? ' aria-current="true"' : ''}><span class="r">${num(p.rank)}</span>${petImg(p.thumb, p.nick, 'pet')}<span class="nm"><span data-i18n-skip>${esc(p.nick)}</span>${p.me ? ' <b class="cmy-me-tag">（我）</b>' : ''}</span><span class="lv">${badge(p.rankN)}Lv.${num(p.lv)}</span><span class="v">${esc(p.text)}</span></div>`;
}

function boardHtml(vm) {
  const order = [1, 0, 2], medal = ['🥇', '🥈', '🥉'];
  const podium = `<div class="cmy-podium">${order.filter(i => vm.podium[i]).map(i => { const p = vm.podium[i]; return `<div class="pd p${i + 1}${p.me ? ' me' : ''}"><span class="medal">${medal[i]}</span>${petImg(p.thumb, p.nick, 'pet')}<div class="nm"><span data-i18n-skip>${esc(p.nick)}</span>${p.me ? '<span>（我）</span>' : ''}</div><div class="val">${esc(p.big)}</div><div class="lv">${badge(p.rankN)}<span>Lv.${num(p.lv)}</span> <span>${esc(p.rankShort)}</span></div></div>`; }).join('')}</div>`;
  let rows = vm.rows.map(rowHtml).join('');
  if (vm.meRow) rows += '<div class="cmy-gap">· · ·</div>' + rowHtml(vm.meRow);
  const count = vm.total ? ` · <span>共 ${num(vm.total)} 人参与</span>` : '';
  return `<div class="cmy-card cmy-boardcard"><div class="cmy-tabs" role="tablist">${BOARDS.map(b => `<button type="button" role="tab" aria-selected="${b.id === vm.board}" data-cmy-board="${b.id}" class="${b.id === vm.board ? 'on' : ''}">${esc(b.name)}</button>`).join('')}</div>
      <div class="cmy-hint"><span>${esc(vm.hint)}</span>${count}</div>${podium}<div class="cmy-rows">${rows}</div></div>`;
}

function meHtml(vm) {
  const me = vm.me;
  const pending = vm.mePending;
  const emptyMe = vm.boardReadOnly
    ? (vm.uplinked ? '匿名数据已上报，等待每小时榜单汇总后显示名次' : vm.uplinkReady ? '已接入定时匿名汇总，首次上报并汇总后显示名次' : '当前所在网络暂无法上报个人数据（只读模式）')
    : '第一次同步后显示';
  const top = vm.hiddenSelf ? '' : me
    ? `<div class="cmy-mctop">${petImg(me.thumb, me.nick, 'pet')}<div><div class="nm" data-i18n-skip>${esc(me.nick)}</div><div class="lv">${badge(me.rankN)}<span>Lv.${num(me.lv)}</span> · <span>${esc(me.rankName)}</span></div></div></div>`
    : pending
      ? `<div class="cmy-mctop">${petImg(pending.thumb, pending.nick, 'pet')}<div><div class="nm" data-i18n-skip>${esc(pending.nick)}</div><div class="lv">${badge(pending.rankN)}<span>Lv.${num(pending.lv)}</span> · <span>${esc(pending.rankName)}</span></div></div></div><p class="cmy-empty">${emptyMe}</p>`
      : `<p class="cmy-empty">${emptyMe}</p>`;
  return `<div class="cmy-card cmy-mecard"><h3>我的位置</h3>${top}
      ${vm.hiddenSelf ? '<p class="cmy-empty">已设为不上榜：下次同步（约 1 小时内）起各榜单不再显示你。</p>' : `<div class="cmy-ranks">${vm.ranks.map(r => `<div data-cmy-board="${r.id}"><span>${esc(r.name)}</span><b>${r.rank ? `第 ${num(r.rank)} 名` : '未上榜'}</b></div>`).join('')}</div>`}
      ${vm.beat != null && !vm.hiddenSelf ? `<div class="cmy-beat"><span>等级超过了</span> <b>${num(vm.beat)}</b> <span>位同事（共 ${num(vm.total)} 人）</span></div>` : ''}
      <div class="cmy-priv"><span>上榜只用昵称和桌宠，不显示真名、工号、部门。</span><br><span>部门只用于全站汇总，不显示在你的名字旁。</span><br><span>每小时匿名同步一次，不含任何对话和文件。</span><br><span>不想上榜或完全不参与：设置 → 会话与文件 → 组队与隐私 → 隐私 → 不上榜 / 纯离线模式。</span></div></div>`;
}

// 各子页共用的「没有数据」几种情形；有数据返回空串。
function gateHtml(vm) {
  const head = headHtml(vm);
  if (vm.state === 'loading') return `${head}<div class="cmy-emptybox"><b>正在加载社区数据…</b><span>正在读取最新统计与榜单，请稍候。</span></div>`;
  if (vm.state === 'outside') return `${head}<div class="cmy-emptybox"><b>社区仅在公司内网可用</b><span>连上公司网络后自动恢复，不影响其他功能。</span></div>`;
  if (vm.state === 'disabled') return `${head}<div class="cmy-emptybox cmy-locked"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg><span>${esc(OFFLINE_LINE)}</span></div>`;
  if (!vm.showData && vm.isolated) return `${head}<div class="cmy-emptybox"><b>本机所在网络连不到社区</b><span>本机网络与社区收件机所在的办公网隔离（例如绿区），连不过去；其他功能不受影响，每小时自动再试。</span></div>`;
  if (!vm.showData) return `${head}<div class="cmy-emptybox"><b>暂时没有数据</b><span>${esc(vm.line)}</span>${vm.openxNoBoard ? '<div style="margin-top:10px"><button type="button" class="cc-btn pri" data-cmy="refresh">立即刷新</button></div>' : ''}</div>`;
  return '';
}

function pageHtml(vm) {
  const head = headHtml(vm);
  const gate = gateHtml(vm);
  if (gate) return gate;
  if (!vm.hasBoards) return `${head}${statsHtml(vm)}${hostHtml(vm)}<div class="cmy-emptybox"><b>参与人数不足 ${vm.minK} 人，暂不显示排行榜</b><span>人数够了会自动出现。</span></div>`;
  return `${head}${statsHtml(vm)}${hostHtml(vm)}<div class="cmy-lb">${boardHtml(vm)}${meHtml(vm)}</div>`;
}

// ---------- 全站动态（2026-12-10）：全站作息热力图 + 部门分布，只显示全站汇总 ----------
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五'];
const SITE_PAGE_ROWS = 10;
const NO_HEAT_LINE = '新版本升级后第二天开始有数据';
const hourSpan = h => `${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00`;
const pctOf = (a, o) => (o > 0 ? Math.round(a / o * 100) : 0);

// 把快照里的 site 整理成页面要显示的内容（纯函数，单测用）。mode：dept 按部门 / bg 按产品线；page：表格第几页（从 0 起）。
function siteViewModel(data, { mode = 'dept', page = 0 } = {}) {
  const site = data && data.site && typeof data.site === 'object' ? data.site : null;
  const heat = site && site.heat ? site.heat : null;
  const wd = WEEKDAYS.map((_, i) => Number(heat && Array.isArray(heat.wd) && heat.wd[i]) || 0);
  const grid = WEEKDAYS.map((_, i) => Array.from({ length: 24 }, (_, h) => Number(heat && heat.w && heat.w[i] && heat.w[i][h]) || 0));
  const today = Array.from({ length: 24 }, (_, h) => Number(heat && heat.today && heat.today[h]) || 0);
  const hasHeat = wd.some(n => n > 0);
  const hasToday = today.some(n => n > 0);
  const max = Math.max(1, ...(hasHeat ? grid.flat() : []), ...today);
  let peak = null;
  if (hasHeat) {
    const rowsWithData = grid.filter((_, i) => wd[i] > 0);
    const avg = Array.from({ length: 24 }, (_, h) => rowsWithData.reduce((a, r) => a + r[h], 0) / rowsWithData.length);
    const h = avg.indexOf(Math.max(...avg));
    if (avg[h] > 0) peak = { h, n: Math.round(avg[h]) };
  }
  const dp = (site && site.dept) || {};
  const asRow = r => ({ n: String((r && r.n) || ''), b: String((r && r.b) || ''), o: Number(r && r.o) || 0, a: Number(r && r.a) || 0 });
  const byBg = mode === 'bg';
  const src = byBg ? dp.bgs : dp.rows;
  const list = (Array.isArray(src) ? src : []).map(asRow).filter(r => r.n);
  const other = (byBg ? dp.bgOther : dp.other) || {};
  if (Number(other.o) > 0) list.push({ n: `其他（${Number(other.k) || 0} 个部门合并）`, b: '', o: Number(other.o) || 0, a: Number(other.a) || 0, other: true });
  const pages = Math.max(1, Math.ceil(list.length / SITE_PAGE_ROWS));
  const cur = Math.min(Math.max(0, Math.floor(Number(page) || 0)), pages - 1);
  const oMax = Math.max(1, ...list.map(r => r.o));
  const rows = list.slice(cur * SITE_PAGE_ROWS, (cur + 1) * SITE_PAGE_ROWS).map(r => ({ ...r, pct: pctOf(r.a, r.o), bar: Math.round(r.o / oMax * 100) }));
  const total = { o: Number(dp.total && dp.total.o) || 0, a: Number(dp.total && dp.total.a) || 0 };
  const unk = { o: Number(dp.unk && dp.unk.o) || 0, a: Number(dp.unk && dp.unk.a) || 0 };
  return {
    hasSite: !!site, few: !site && Number(data && data.today) > 0 && Number(data && data.today) < 5, mode: byBg ? 'bg' : 'dept', page: cur, pages, rows, hasDept: list.length > 0,
    heat: { grid, wd, today, max, hasHeat, hasToday, peak }, total, unk,
  };
}

function heatCell(v, max, title, showNum) {
  const lvl = v > 0 ? Math.max(8, Math.round(v / max * 100)) : 0;
  return `<i style="--v:${lvl}" class="${lvl >= 60 ? 'dk' : ''}" title="${esc(title)}">${showNum && v > 0 ? num(Math.round(v)) : ''}</i>`;
}

function siteHeatHtml(sv) {
  const h = sv.heat;
  const axis = `<span></span>${Array.from({ length: 24 }, (_, i) => `<span>${i}</span>`).join('')}`;
  const rows = h.hasHeat
    ? WEEKDAYS.map((name, i) => `<b>${name}</b>${h.grid[i].map((v, hr) => heatCell(v, h.max, h.wd[i] ? `${name} ${hourSpan(hr)}：平均 ${num(Math.round(v))} 台（近 ${h.wd[i]} 个${name}）` : `${name} ${hourSpan(hr)}：近期还没有${name}的数据`, false)).join('')}`).join('')
    : '';
  const todayRow = `<b>今天</b>${h.today.map((v, hr) => heatCell(v, h.max, `今天 ${hourSpan(hr)}：${num(v)} 台`, true)).join('')}`;
  const empty = h.hasHeat ? '' : `<div class="cmy-site-nodata">${esc(NO_HEAT_LINE)}</div>`;
  const peak = h.peak ? `<span class="cmy-site-peak">工作日高峰 <b>${h.peak.h}–${h.peak.h + 1} 点</b>，平均 <b>${num(h.peak.n)}</b> 台</span>` : '';
  return `<div class="cmy-card cmy-site-heat"><h3><span>全站作息</span><small>工作日每小时用过 HUB-H 的设备数，颜色越深人越多</small>${peak}</h3>
    ${empty}<div class="cmy-heat">${axis}${rows}</div>
    <div class="cmy-heat cmy-heat-today">${todayRow}</div>
    <div class="cmy-site-note">工作日一行是最近两周已升级设备的平均台数，「今天」一行是今天截至目前每小时的台数；鼠标停在格子上看具体数字。只展示全站汇总，不展示任何个人的时间。</div></div>`;
}

function siteDeptHtml(sv) {
  const tabs = `<div class="cmy-tabs" role="tablist"><button type="button" role="tab" data-cmy-site-mode="dept" class="${sv.mode === 'dept' ? 'on' : ''}" aria-selected="${sv.mode === 'dept'}">按部门</button><button type="button" role="tab" data-cmy-site-mode="bg" class="${sv.mode === 'bg' ? 'on' : ''}" aria-selected="${sv.mode === 'bg'}">按产品线</button></div>`;
  const label = sv.mode === 'bg' ? '产品线' : '部门';
  const body = sv.hasDept
    ? `<div class="cmy-dept-table${sv.mode === 'bg' ? ' by-bg' : ''}" role="table"><div class="cmy-dept-row th" role="row"><span>${label}</span>${sv.mode === 'bg' ? '' : '<span>产品线</span>'}<span>今日打开</span><span class="a">今日用 AI</span></div>
      ${sv.rows.map(r => `<div class="cmy-dept-row${r.other ? ' other' : ''}" role="row"><span class="nm" title="${esc(r.n)}" data-i18n-skip>${esc(r.n)}</span>${sv.mode === 'bg' ? '' : `<span class="bg" data-i18n-skip>${esc(r.b || '—')}</span>`}<span class="o"><i style="width:${r.bar}%"></i><b>${num(r.o)}</b></span><span class="a"><b>${num(r.a)}</b><small>${r.pct}%</small></span></div>`).join('')}</div>
      ${sv.pages > 1 ? `<div class="cmy-dept-pager"><button type="button" class="cmy-edit" data-cmy-site-page="prev"${sv.page === 0 ? ' disabled' : ''}>上一页</button><span>第 ${sv.page + 1} / ${sv.pages} 页</span><button type="button" class="cmy-edit" data-cmy-site-page="next"${sv.page >= sv.pages - 1 ? ' disabled' : ''}>下一页</button></div>` : ''}`
    : '<div class="cmy-site-nodata">还没有设备上报部门：新版本升级后开始有数据</div>';
  const foot = sv.total.o
    ? `今天共 ${num(sv.total.o)} 台打开，其中 ${num(sv.total.a)} 台用了 AI${sv.unk.o ? `；${num(sv.unk.o)} 台未上报部门（旧版本、不在公司域或已关闭上报）` : ''}。不足 5 台的${label}合并为「其他」。`
    : `不足 5 台的${label}合并为「其他」。`;
  return `<div class="cmy-card cmy-site-dept"><h3><span>部门分布</span><small>今天</small></h3>${tabs}${body}<div class="cmy-site-note">${esc(foot)}</div></div>`;
}

// 排行榜子页最下方的「全站动态」一段（2026-12-10 用户定：不单开子页，接在四格数字、榜单、我的位置之后，允许往下滚）。
// 页面整体没有数据（加载中、纯离线、连不上等）时不出这一段。
function siteSectionHtml(vm, sv) {
  if (gateHtml(vm)) return '';
  const title = '<h2 class="cmy-site-title">全站动态<small>全站汇总，不显示任何个人</small></h2>';
  if (!sv.hasSite) return `<section class="cmy-site-wrap">${title}<div class="cmy-site-nodata">${sv.few ? '今天参与的设备不足 5 台，暂不显示全站汇总' : `${esc(NO_HEAT_LINE)}；社区收件机升级到新版本后自动出现。`}</div></section>`;
  return `<section class="cmy-site-wrap">${title}<div class="cmy-site">${siteHeatHtml(sv)}${siteDeptHtml(sv)}</div></section>`;
}

// 子页（2026-11-28）：广场（所有人的桌宠，只带公开名片）、我的团队（按 IP 组队的小屋）、排行榜（原来的整页）。
// 团队 tab v2（2026-12-06）：「我的团队」子页从社区下掉，队友的添加、邀请、移除与来往都搬到左栏「团队」页；旧团队成员自动出现在新的队友列表。
// 全站动态（2026-12-10）不单开子页，放在排行榜子页最下方（siteSectionHtml）。
const SUBS = [{ id: 'square', name: '广场' }, { id: 'board', name: '排行榜' }];
const goTeammates = window => { try { window.__communityHide?.(); window.__teammatesShow?.(); } catch { /* 团队页没启动 */ } };

function createCommunityPage({ document, window, ipcRenderer, closeOtherPanels = () => {} }) {
  let siteMode = 'dept', sitePage = 0, dismissTrend = null;
  let page = null, data = null, board = 'level', summary = null, square = null, myPet = null, localNick = '', greetUnseenCount = 0;
  let savedSub = (() => { try { return window.localStorage.getItem('community.sub') || ''; } catch { return ''; } })();
  let sub = SUBS.some(x => x.id === savedSub) ? savedSub : 'board';
  const invoke = async (channel, payload) => ipcRenderer.invoke('community:' + channel, payload);

  function nav() {
    let btn = document.getElementById('btn-community');
    if (btn) return btn;
    const anchor = document.getElementById('btn-company-forum');
    const list = document.querySelector('#scene-rail .rail-navigation');
    if (!anchor && !list) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav'; btn.id = 'btn-community';
    btn.title = '社区 · 广场与排行榜'; btn.setAttribute('aria-label', '社区'); btn.setAttribute('aria-controls', 'community-page');
    btn.innerHTML = '<span class="btn-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 21V11M12 21V5M17 21v-7"/><path d="M4 21h16"/></svg></span><span class="btn-label">社区</span><em class="cmy-live" hidden></em><em class="cmy-unread" hidden></em>';
    if (anchor) anchor.after(btn); else list.append(btn);
    // 功能大全 / Ctrl+K 的「去试试」是模拟点击（isTrusted=false）：页面已开着时只留着，不关（2026-12-11 审查 P1-8）。
    btn.addEventListener('click', event => { if (page && !page.hidden) { if (event.isTrusted !== false) close(); } else void open(); });
    return btn;
  }
  function paintUnread(count) {
    // 2026-12-10（包3#2）：收到轻问候时默认不弹卡片，改为社区侧栏入口红点角标（与「广场」子标签小圆点）提醒。
    greetUnseenCount = Math.max(0, Math.floor(Number(count) || 0));
    const badgeEl = nav()?.querySelector('.cmy-unread');
    if (badgeEl) {
      badgeEl.hidden = !greetUnseenCount;
      badgeEl.textContent = greetUnseenCount > 99 ? '99+' : String(greetUnseenCount);
      badgeEl.title = greetUnseenCount ? `收到 ${greetUnseenCount} 条未读轻问候` : '';
    }
    const tabDot = page?.querySelector('[data-slot="greet-dot"]');
    if (tabDot) tabDot.hidden = !greetUnseenCount;
  }
  // 底栏右侧「社区 ● 在线 N」与左栏绿点：只在社区可用且非过期缓存（state=ok && !stale）时出现。
  function paintSummary(s) {
    if (!s || typeof s !== 'object') return;
    summary = s;
    const live = s.state === 'ok' && !s.stale && s.online != null;
    const dot = nav()?.querySelector('.cmy-live');
    if (dot) dot.hidden = !live;
    const footer = document.getElementById('hub-system-footer');
    if (!footer) return;
    let el = document.getElementById('community-foot');
    if (!el) {
      el = document.createElement('button'); el.type = 'button'; el.id = 'community-foot'; el.className = 'cmy-foot';
      el.title = '打开社区'; footer.append(el);
      el.addEventListener('click', event => { event.stopPropagation(); void open(); });
    }
    el.hidden = !live;
    if (live) el.innerHTML = `<span>社区</span> <i aria-hidden="true">●</i> <span>在线</span> <b>${num(s.online)}</b>`;
  }

  function build() {
    if (page) return;
    page = document.createElement('section'); page.className = 'community-page'; page.id = 'community-page'; page.hidden = true; page.setAttribute('aria-label', '社区');
    page.innerHTML = `<div class="cmy-shell"><div class="cmy-subbar"><h1>AI HUB 社区</h1>
        <div class="cmy-subtabs" role="tablist">${SUBS.map(x => `<button type="button" role="tab" data-cmy-sub="${x.id}">${esc(x.name)}${x.id === 'square' ? '<em class="cmy-tab-dot" data-slot="greet-dot" hidden></em>' : ''}</button>`).join('')}</div>
        <span class="sp"></span><button type="button" class="cc-btn ghost" data-cmy="refresh">刷新</button></div>
      <div class="cmy-sub" data-sub="board"><div class="cmy-page"></div></div></div>`;
    document.body.append(page);
    const shell = page.querySelector('.cmy-shell');
    const toastEl = document.createElement('div'); toastEl.className = 'cc-toast'; page.append(toastEl);
    const toast = text => { if (!text) return; toastEl.textContent = text; toastEl.classList.add('show'); clearTimeout(toastEl.t); toastEl.t = setTimeout(() => toastEl.classList.remove('show'), 2600); };
    page._toast = toast;
    try {
      const { createSquare } = require('./community-square');
      const getCrew = () => ({ me: null, nick: localNick, pet: (myPet && myPet.role) || '' });
      square = createSquare({
        host: shell,
        ipcRenderer,
        toast,
        getBoard: () => data,
        getCrew,
        getCrewSnapshot: () => null,
        goCrew: () => goTeammates(window),
        goAppPage: name => {
          close();
          const btnId = name === 'rules' ? 'btn-rules' : 'btn-skill-plaza';
          document.getElementById(btnId)?.click();
        },
      });
    } catch (e) { console.warn('[community] 广场加载失败：', e && e.message); }
    paintUnread(greetUnseenCount);
    page.addEventListener('click', event => {
      const st = event.target.closest('[data-cmy-sub]');
      if (st) { setSub(st.dataset.cmySub); return; }
      const sm = event.target.closest('[data-cmy-site-mode]');
      if (sm) { siteMode = sm.dataset.cmySiteMode === 'bg' ? 'bg' : 'dept'; sitePage = 0; render(); return; }
      const sp = event.target.closest('[data-cmy-site-page]');
      if (sp) { if (!sp.disabled) { sitePage += sp.dataset.cmySitePage === 'next' ? 1 : -1; render(); } return; }
      const t = event.target.closest('[data-cmy-board]');
      if (t) { board = t.dataset.cmyBoard; render(); return; }
      const b = event.target.closest('[data-cmy]');
      if (b) { event.preventDefault(); void action(b.dataset.cmy, b).catch(e => setLine(e.message)); }
    });
  }
  function setSub(next, mode) {
    subSeq++;
    if (!SUBS.some(x => x.id === next)) next = 'board';
    // 纯离线：广场和团队都不可用，只显示锁定的一行字（排行榜子页里）。
    if (data && data.state === 'disabled') next = 'board';
    if (next !== 'board') dismissTrend?.();
    sub = next;
    try { window.localStorage.setItem('community.sub', sub); } catch { /* 不记也行 */ }
    if (!page) return;
    page.querySelectorAll('[data-cmy-sub]').forEach(b => { b.classList.toggle('on', b.dataset.cmySub === sub); b.setAttribute('aria-selected', String(b.dataset.cmySub === sub)); });
    page.querySelectorAll('.cmy-sub').forEach(el => el.classList.toggle('on', el.dataset.sub === sub));
    if (sub === 'square') square?.show(mode && typeof mode === 'object' ? mode : {}); else square?.hide();
  }
  const setLine = text => { const el = page && page.querySelector('[data-slot="line"]'); if (el) el.textContent = text || ''; };
  async function action(name, button) {
    if (name === 'announce-admin') {
      // 大厅公告的管理员面板（renderer/lobby-announce.js），极少使用，只放在收件机状态行里。
      window.hubLobbyAnnounce?.open();
      return;
    }
    if (name === 'refresh') {
      button.disabled = true;
      try {
        if (sub === 'square' && square && square.refreshCatalog) await square.refreshCatalog(true);
        await load({ force: true });
        page?._toast?.('已刷新');
      } finally { button.disabled = false; }
    } else if (name === 'host-pause') {
      button.disabled = true;
      try { await invoke('set-host-paused', { paused: !(data && data.host && data.host.paused) }); await load(); } finally { button.disabled = false; }
    } else if (name === 'rename') {
      const slot = page.querySelector('[data-slot="nick"]'), old = (data && data.me && data.me.nick) || (data && data.mePending && data.mePending.nick) || localNick || '';
      if (!slot) return;
      const input = document.createElement('input'); input.className = 'cmy-nick-input'; input.maxLength = NICK_MAX; input.value = old; input.placeholder = '留空就用自动生成的昵称';
      slot.replaceWith(input); input.focus(); input.select();
      let done = false;
      const commit = async save => {
        if (done) return; done = true;
        const next = input.value.trim().slice(0, NICK_MAX);
        if (save && next !== old) {
          const r = await invoke('set-nickname', { name: next }).catch(e => ({ ok: false, error: e.message }));
          input.remove();
          if (r && r.ok === false) { render(); setLine('昵称没保存：' + (r.error || '操作未完成')); return; }
          const nextNick = (r && r.nick) || next || old;
          localNick = nextNick;
          if (data && data.me) data.me = { ...data.me, nick: nextNick };
          else if (data && data.mePending) data.mePending = { ...data.mePending, nick: nextNick };
          else if (data) data = { ...data, _localNick: nextNick };
          render(); page?._toast?.('新昵称已保存，下一次同步后出现在榜单上'); return;
        }
        input.remove(); render();
      };
      input.addEventListener('keydown', e => { if (e.key === 'Enter') void commit(true); else if (e.key === 'Escape') { e.stopPropagation(); void commit(false); } });
      input.addEventListener('blur', () => { void commit(true); });
    }
  }
  function render() {
    if (!page) return;
    const disabled = data && data.state === 'disabled';
    if (disabled) {
      setSub('board');
      // 锁定时从页面移走交互区，保留原节点以便重新参与时恢复。
      if (!page.offlineParts) page.offlineParts = [];
      page.querySelectorAll('.cmy-subbar, .cmy-sub:not([data-sub="board"])').forEach(el => {
        const marker = document.createComment('');
        el.hidden = true; el.replaceWith(marker); page.offlineParts.push({ el, marker });
      });
    } else if (page.offlineParts?.length) {
      for (const { el, marker } of page.offlineParts) { el.hidden = false; marker.replaceWith(el); }
      page.offlineParts = []; setSub(sub);
    }
    if (!disabled && page.querySelector('.cmy-nick-input')) return; // 正在改昵称时不重画
    const host = page.querySelector('.cmy-sub[data-sub="board"] .cmy-page');
    const shown = fetching > 0 && data && data.state === 'ok' ? { ...data, _refreshing: true } : data;
    const vm = viewModel(shown, board);
    const sv = siteViewModel(shown, { mode: siteMode, page: sitePage });
    sitePage = sv.page;
    if (host) {
      // 榜单收到新摘要会整体重画。用新统计重建正在看的那天，不沿用旧浮层的数字。
      const selection = dismissTrend?.();
      host.innerHTML = pageHtml(vm) + siteSectionHtml(vm, sv);
      dismissTrend = vm.isHost ? bindTrend(host, vm.daily, selection) : null;
    }
    if (sub === 'square' && square && !page.hidden) square.refresh();
  }
  let loadingBoard = false;
  // 「更新中…」只在联网取数的这次请求期间显示（2026-12-04）；只读本地快照（cachedOnly）不算。
  let fetching = 0;
  async function load(opts = {}) {
    loadingBoard = true;
    const net = !(opts && opts.cachedOnly);
    if (net) { fetching += 1; if (data && data.state === 'ok') render(); }
    try {
      const req = opts && opts.force ? { force: true } : (opts && opts.cachedOnly ? { cachedOnly: true } : undefined);
      const r = await invoke('get-board', req);
      data = r && typeof r === 'object' ? r : { state: 'error' };
      if (data.ok === false && !data.state) data = { ...data, state: 'error' };
      if (localNick && !data.me && !data.mePending) data = { ...data, _localNick: localNick, _localPet: (myPet && myPet.role) || '' };
    } catch {
      data = data && data.at ? { ...data, state: 'offline' } : { state: 'error' };
    } finally {
      loadingBoard = false;
      if (net) fetching -= 1;
    }
    render();
    paintSummary({ state: data.state, online: data.online, at: data.at, stale: data.stale });
  }
  function place() {
    if (!page || page.hidden) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    const top = bar ? bar.getBoundingClientRect().bottom : 0;
    const bottom = footer ? footer.getBoundingClientRect().height : 0;
    Object.assign(page.style, { left: left + 'px', top: top + 'px', bottom: Math.max(0, bottom) + 'px' });
  }
  const onResize = () => place();
  // 打开序号与子页切换序号：打开过程中有 await，期间用户关掉社区、再开一次或自己切了子页，后面的步骤就不再执行（2026-12-04）。
  let openSeq = 0, subSeq = 0;
  async function open(crewTarget = null, opts = null) {
    const myOpen = ++openSeq;
    build(); closeOtherPanels();
    for (const name of ['__teamHide', '__avatarHide', '__teammatesHide', '__weclawHide', '__qingzhouHide', '__skillPlazaHide', '__cloudHide', '__webSessionHide', '__webRoundtableHide', '__webWorkspaceHide', '__welinkBlackboardHide', '__profileHide', '__companyRoomsHide', '__companyMeetingHide', '__assistantHide', '__wirelessHide', '__companyAssistantHide', '__companyForumHide', '__companyPptHide', '__companyAttendanceHide', '__companyW3Hide', '__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[name]?.();
    page.hidden = false; document.body.classList.add('community-page-open'); place();
    nav()?.classList.add('active');
    void invoke('set-page-open', { open: true }).catch(() => {});
    window.addEventListener('resize', onResize);
    // 首屏（2026-12-04）：已有上一次的数就直接显示；第一次打开先显示「加载中」，本地快照读到后回填（不等它再画子页）。
    // 随后 load() 联网取最新，取数期间顶部标「更新中…」。
    if (!data) {
      data = { state: 'loading' }; render();
      void invoke('get-board', { cachedOnly: true }).then(r => {
        if (r && r.state === 'ok' && !r.stale && myOpen === openSeq && data && data.state === 'loading') { data = r; render(); }
      }).catch(() => { /* 没有本地快照就继续显示加载中 */ });
    }
    // 先把子页画出来，再在后台读团队数据（2026-12-04）：原来先 await 桌宠设置和团队数据再显示，主进程一忙整页就空白。
    if (crewTarget) { goTeammates(window); return; }
    if (opts && opts.forceSub && SUBS.some(x => x.id === opts.forceSub)) sub = opts.forceSub;
    if (sub === 'crew') sub = 'board';
    setSub(sub, opts && (opts.openInbox || opts.openSkillShare) ? { openInbox: !!opts.openInbox, openSkillShare: !!opts.openSkillShare } : undefined);
    const mySub = subSeq;
    const stale = () => myOpen !== openSeq || !page || page.hidden;
    try { const r = await ipcRenderer.invoke('hub-pet:get-settings'); myPet = (r && r.settings) || {}; } catch { myPet = myPet || {}; }
    try { const s = await invoke('get-settings'); if (s && s.nick) localNick = s.nick; } catch { /* 旧版无此字段 */ }
    if (stale()) return;
    void mySub;
    await load();
    if (stale()) return;
    if (data && data.state === 'disabled') setSub('board');
  }
  function close() {
    if (!page || page.hidden) return;
    dismissTrend?.();
    page.hidden = true; document.body.classList.remove('community-page-open');
    square?.hide();
    document.getElementById('btn-community')?.classList.remove('active');
    window.removeEventListener('resize', onResize);
    void invoke('set-page-open', { open: false }).catch(() => {});
  }

  // 设置 › 高级 › 隐私 里的「纯离线模式」：勾上＝不参与（community:set-enabled false）。只有带社区的版本才显示这一项。
  function bindOfflineSetting() {
    const field = document.getElementById('cfg-community-offline-field'), box = document.getElementById('cfg-community-offline');
    if (!field || !box || box.dataset.bound) return;
    box.dataset.bound = '1';
    // 「上报部门（只用于全站汇总）」（2026-12-10）：默认开；纯离线时灰掉（本来就什么都不发）。
    const dept = document.getElementById('cfg-community-dept');
    // 「不上榜」（#2577）：默认关；纯离线时同样灰掉。
    const hide = document.getElementById('cfg-community-hide-boards');
    const syncDept = s => { if (dept) { dept.checked = !(s && s.shareDept === false); dept.disabled = box.checked; } if (hide) { hide.checked = !!(s && s.hideFromBoards === true); hide.disabled = box.checked; } };
    const sync = () => invoke('get-settings').then(s => { field.hidden = !(s && s.available); box.checked = !!(s && s.available && s.enabled === false); syncDept(s); }).catch(() => { field.hidden = true; });
    void sync();
    dept?.addEventListener('change', async () => {
      const want = dept.checked;
      dept.disabled = true;
      try { const r = await invoke('set-live-prefs', { shareDept: want }); dept.checked = r && r.ok !== false ? r.shareDept !== false : !want; }
      catch { dept.checked = !want; } finally { dept.disabled = box.checked; }
    });
    hide?.addEventListener('change', async () => {
      const want = hide.checked;
      hide.disabled = true;
      try { const r = await invoke('set-live-prefs', { hideFromBoards: want }); hide.checked = r && r.ok !== false ? r.hideFromBoards === true : !want; if (page && !page.hidden) await load({ cachedOnly: true }); }
      catch { hide.checked = !want; } finally { hide.disabled = box.checked; }
    });
    field.addEventListener('toggle', () => { if (field.open) void sync(); });
    box.addEventListener('change', async () => {
      const offline = box.checked;
      box.disabled = true;
      try {
        const s = await invoke('set-enabled', { enabled: !offline });
        box.checked = !!(s && s.enabled === false);
        if (box.checked) { data = { state: 'disabled' }; setSub('board'); render(); paintSummary({ state: 'disabled', online: null, at: 0 }); paintUnread(0); }
        else { data = null; const r = await invoke('get-board', { cachedOnly: true }).catch(() => null); if (r && r.state) paintSummary({ state: r.state, online: r.online, at: r.at }); }
        if (page && !page.hidden) { if (box.checked) render(); else await load(); }
      } catch { box.checked = !offline; } finally { box.disabled = false; if (dept) dept.disabled = box.checked; if (hide) hide.disabled = box.checked; }
    });
  }

  nav();
  // renderer.js 在 index.html 里排在设置弹窗之前加载，弹窗节点要等文档解析完才有。
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindOfflineSetting, { once: true });
  else bindOfflineSetting();
  document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-community):not(#btn-theme):not(#btn-options)')) close(); });
  // 主进程每次心跳回包后推一份摘要；如果社区页正开着且内容有变化，用 cachedOnly 直接读已更新的本地缓存（避免触网并杜绝 summary↔get-board 循环）。
  ipcRenderer.on?.('community:summary', (_e, s) => {
    paintSummary(s);
    if (!page || page.hidden || loadingBoard || !s || s.state !== 'ok') return;
    const same = data && data.state === s.state && Number(data.at || 0) === Number(s.at || 0) && Number(data.online || 0) === Number(s.online || 0);
    if (!same) void load({ cachedOnly: true });
  });
  window.__communityOpenSquare = () => { void open(null, { forceSub: 'square', openInbox: true }); };
  // 左栏「技能」页的「分享技能」（B15，2026-12-11）：直达 Skill 角的分享面板（脱敏体检后投稿到内源）
  window.__communityOpenSkillShare = () => { void open(null, { forceSub: 'square', openSkillShare: true }); };
  ipcRenderer.on?.('community:greets', (_e, p) => {
    paintUnread(p && p.unseenCount);
    square?.applyGreets?.(p);
  });
  ipcRenderer.on?.('community:live-status', (_e, p) => { square?.applyLiveStatus?.(p); });
  // 旧团队来信桌面通知仍兼容直达新版「团队」页。
  ipcRenderer.on?.('desktop-notification:open-session', (_e, p) => {
    const sid = p && typeof p.sessionId === 'string' ? p.sessionId : '';
    if (sid === 'community-crew' || sid.startsWith('community-crew:')) goTeammates(window);
  });
  void Promise.resolve().then(() => invoke('get-board', { cachedOnly: true })).then(r => { if (r && r.state) paintSummary({ state: r.state, online: r.online, at: r.at, stale: r.stale }); }).catch(() => {});
  void Promise.resolve().then(() => invoke('get-greets', { refresh: false })).then(r => { if (r && r.ok) paintUnread(r.unseenCount); }).catch(() => {});
  return { open, close, isOpen: () => !!page && !page.hidden, _summary: () => summary };
}

module.exports = { createCommunityPage, viewModel, pageHtml, siteViewModel, siteSectionHtml, BOARDS, SUBS, entryValue, tokenText, petThumb, NICK_MAX, NO_HEAT_LINE, SITE_PAGE_ROWS };
