'use strict';
// 会议页「统计」页签（Issue #2223 第 1 期）：按天看开了几场会、总时长、按小时的时间分布。
// 数据在主进程现算（core/company-assistant/meeting-stats.js），这里只负责画：打开即算、点下即有反馈、出错给原因和重试。
// 一个页签一屏：7 天一行一天，下面是选中那天的会议清单（超出一屏翻页，不出纵向滚动条）。
const DETAIL_PAGE = 5;
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const SOURCE_LABEL = { record: '本机录制', meeting: 'WeLink 会议', calendar: '日历' };

function tabsHtml(active = 'meeting') {
  const tab = (key, label) => `<button type="button" role="tab" data-page-tab="${key}" aria-selected="${active === key}">${label}</button>`;
  return `<div class="meeting-page-tabs" role="tablist" aria-label="会议页签">${tab('meeting', '会议')}${tab('stats', '统计')}</div>`;
}

const pad = n => String(n).padStart(2, '0');
const weekday = day => WEEK[new Date(day + 'T00:00:00Z').getUTCDay()];
const shiftDay = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
function duration(min) {
  const m = Math.max(0, Math.round(min || 0));
  if (m < 60) return `${m} 分钟`;
  return m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m / 60} 小时`;
}
// 页面按本机时区显示时刻（主进程按同一时区切天）。
function clock(ms) { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function hourOf(ms, dayStart) { return (ms - dayStart) / 3600000; }
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// 前 / 后 7 天翻到哪天：还没算出过（endDay 空）不翻；往后不超过今天，已到今天返回 null（复审 P1-3）。
function rangeTarget(act, endDay, today) {
  if (!DAY_RE.test(String(endDay || ''))) return null;
  if (act === 'prev') return shiftDay(endDay, -7);
  if (act !== 'next' || !DAY_RE.test(String(today || '')) || endDay >= today) return null;
  const next = shiftDay(endDay, 7);
  return next > today ? today : next;
}

// 时间轴范围：默认 8:00–22:00，有会落在外面就往外扩到整点。
function axisRange(days) {
  let lo = 8, hi = 22;
  for (const d of days) for (const p of d.meetings) {
    lo = Math.min(lo, Math.floor(hourOf(p.start, d.start)));
    hi = Math.max(hi, Math.ceil(hourOf(p.end, d.start)));
  }
  return { lo: Math.max(0, lo), hi: Math.min(24, hi) };
}

function createMeetingStats({ document, call, onGoMeeting }) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let root = null, data = null, endDay = '', selected = '', page = 0, request = 0, loading = false, tick = null;
  const el = k => root.querySelector(`[data-mst="${k}"]`);

  function shell() {
    root = document.createElement('section');
    root.className = 'meeting-stats'; root.hidden = true;
    root.innerHTML = `<header class="mst-head"><div class="mst-title"><h3>会议统计</h3><span>按天看开了几场会、开了多久、集中在什么时段</span></div>
      <div class="mst-range"><button type="button" class="ca-btn" data-mst-act="prev" title="往前看 7 天">‹ 前 7 天</button><input type="date" data-mst="end" aria-label="统计截止日期"><button type="button" class="ca-btn" data-mst-act="next" title="往后看 7 天">后 7 天 ›</button><button type="button" class="ca-btn" data-mst-act="latest">最近 7 天</button></div></header>
      <div class="mst-status" data-mst="status" role="status"></div>
      <div class="mst-facts" data-mst="facts"></div>
      <div class="mst-days" data-mst="days" aria-label="按天统计"></div>
      <section class="mst-detail" data-mst="detail" aria-label="当天的会议"></section>
      <p class="mst-note">来源：会议页录过的会（实色）+ 助理已取到的 WeLink 会议和日历（浅色，只算已开始的）；同一时段既有日程又有录制算一场，时长用录制。WeLink 临时呼叫（点对点、语音）暂时统计不到，开了录制的会照常计入。</p>`;
    root.addEventListener('click', e => {
      const act = e.target.closest('[data-mst-act]')?.dataset.mstAct;
      if (act === 'prev' || act === 'next') { const target = rangeTarget(act, endDay, data?.today); if (target) void load(target); }
      if (act === 'latest' || act === 'retry') void load(act === 'retry' ? endDay : '');
      if (act === 'go-meeting') onGoMeeting?.();
      if (act === 'page-prev' && page > 0) { page--; renderDetail(); }
      if (act === 'page-next') { page++; renderDetail(); }
      const day = e.target.closest('[data-mst-day]')?.dataset.mstDay;
      if (day && day !== selected) { selected = day; page = 0; renderDays(); renderDetail(); }
    });
    root.addEventListener('keydown', e => {
      const row = e.target.closest('[data-mst-day]');
      if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
    });
    el('end').addEventListener('change', () => { if (/^\d{4}-\d{2}-\d{2}$/.test(el('end').value)) void load(el('end').value); });
  }

  // 翻周按钮：加载中、还没算出过时禁用；「后 7 天」到今天就禁用。
  function syncNav() {
    const prev = root.querySelector('[data-mst-act="prev"]'), next = root.querySelector('[data-mst-act="next"]');
    prev.disabled = loading || !rangeTarget('prev', endDay, data?.today);
    next.disabled = loading || !rangeTarget('next', endDay, data?.today);
    root.querySelector('[data-mst-act="latest"]').disabled = loading;
  }
  function setBusy(on) {
    loading = on;
    syncNav();
    el('end').disabled = on;
    clearInterval(tick); tick = null;
    if (on) {
      const t0 = Date.now();
      el('status').innerHTML = '<span class="mst-spin" aria-hidden="true"></span><span>正在统计会议…</span>';
      // 超过 2 秒写已用时间，不让人以为卡住。
      tick = setInterval(() => { const s = Math.round((Date.now() - t0) / 1000); if (s >= 2) el('status').innerHTML = `<span class="mst-spin" aria-hidden="true"></span><span>正在统计会议…已用 ${s} 秒</span>`; }, 1000);
    }
  }

  async function load(day) {
    const my = ++request;
    setBusy(true);
    try {
      const r = await call('meeting-stats', { endDay: day || undefined, days: 7 });
      if (my !== request) return;
      data = r; endDay = r.endDay; el('end').value = endDay; el('end').max = r.today;
      // 有几天的日程文件读不了（损坏或过大）：就地说明，这几天只算了本机录制（复审 P1-1）。
      const bad = Array.isArray(r.agendaCorruptDays) ? r.agendaCorruptDays : [];
      el('status').innerHTML = bad.length ? `<span class="mst-warn">${esc(bad.map(d => d.slice(5)).join('、'))} 的日程记录读不了（文件损坏或过大），这几天只统计了本机录制的会。</span>` : '';
      const withMeetings = [...r.days].reverse().find(d => d.count);
      if (!r.days.some(d => d.day === selected)) selected = (withMeetings || r.days[r.days.length - 1])?.day || '';
      page = 0;
      render();
    } catch (error) {
      if (my !== request) return;
      el('status').innerHTML = `<span class="mst-error">统计没算出来：${esc(error.message || '未知原因')}</span><button type="button" class="ca-btn" data-mst-act="retry">重试</button>`;
      if (!data) el('facts').innerHTML = '';
    } finally {
      if (my === request) setBusy(false);
    }
  }

  function render() {
    const r = data;
    const avg = r.days.length ? r.totalMinutes / r.days.length : 0;
    const busiest = r.days.reduce((a, d) => (d.totalMinutes > (a?.totalMinutes || 0) ? d : a), null);
    el('facts').innerHTML = `<div><b>${r.count}</b><small>场会议</small></div><div><b>${esc(duration(r.totalMinutes))}</b><small>总时长</small></div><div><b>${esc(duration(avg))}</b><small>日均</small></div>`
      + `<div><b>${busiest ? esc(busiest.day.slice(5)) : '—'}</b><small>${busiest ? '最忙的一天 · ' + esc(duration(busiest.totalMinutes)) : '最忙的一天'}</small></div>`
      + (r.upcomingToday ? `<p class="mst-upcoming">今天还有 ${r.upcomingToday} 场日程没开始，开完后计入。</p>` : '');
    renderDays(); renderDetail();
  }

  function renderDays() {
    const r = data, { lo, hi } = axisRange(r.days), span = Math.max(1, hi - lo);
    const ticks = [];
    for (let h = lo; h <= hi; h += 2) ticks.push(`<i style="left:${((h - lo) / span) * 100}%">${pad(h)}:00</i>`);
    const rows = r.days.map(d => {
      const blocks = d.meetings.map(p => {
        const left = ((hourOf(p.start, d.start) - lo) / span) * 100, width = Math.max(0.6, ((p.end - p.start) / 3600000 / span) * 100);
        const kind = p.sources.includes('record') ? 'rec' : 'agenda';
        return `<span class="mst-block is-${kind}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" title="${esc(clock(p.start) + '–' + clock(p.end) + ' ' + p.title)}"></span>`;
      }).join('');
      const today = d.day === r.today ? '<em>今天</em>' : '';
      return `<div class="mst-row${d.day === selected ? ' is-selected' : ''}${d.count ? '' : ' is-empty'}" role="button" tabindex="0" data-mst-day="${d.day}" aria-pressed="${d.day === selected}">
        <span class="mst-date"><b>${d.day.slice(5)}</b><small>${weekday(d.day)}</small>${today}</span>
        <span class="mst-count">${d.count ? `${d.count} 场` : '—'}</span><span class="mst-total">${d.count ? esc(duration(d.totalMinutes)) : '没有会议'}</span>
        <span class="mst-strip">${blocks}</span></div>`;
    }).join('');
    el('days').innerHTML = `<div class="mst-row mst-axis" aria-hidden="true"><span></span><span>场次</span><span>总时长</span><span class="mst-ticks">${ticks.join('')}</span></div>${rows}`;
  }

  function renderDetail() {
    const r = data, box = el('detail');
    if (r.empty) {
      box.innerHTML = `<div class="mst-empty"><strong>这 7 天还没有会议记录</strong><p>开会时在会议页点「开始会议」录制，或者助理取到了你日历里的会议，这里就会按天算出场次、时长和时间分布。</p><button type="button" class="ca-btn primary" data-mst-act="go-meeting">去会议页</button>${endDay !== r.today ? '<button type="button" class="ca-btn" data-mst-act="latest">看最近 7 天</button>' : ''}</div>`;
      return;
    }
    const d = r.days.find(x => x.day === selected) || r.days[r.days.length - 1];
    if (!d.count) { box.innerHTML = `<h4>${d.day}（${weekday(d.day)}）</h4><p class="mst-none">这天没有会议记录。</p>`; return; }
    const pages = Math.ceil(d.meetings.length / DETAIL_PAGE); page = Math.min(page, pages - 1);
    const list = d.meetings.slice(page * DETAIL_PAGE, (page + 1) * DETAIL_PAGE).map(p => {
      const cross = p.fromPrevDay ? '（接前一天）' : p.toNextDay ? '（开到第二天）' : '';
      const tags = p.sources.map(s => `<i class="mst-tag is-${s}">${SOURCE_LABEL[s] || s}</i>`).join('');
      return `<li><span class="mst-time">${clock(p.start)}–${clock(p.end)}</span><span class="mst-name" title="${esc(p.title)}">${esc(p.title)}${cross}${p.live ? '<em>录制中</em>' : ''}</span><span class="mst-len">${esc(duration(p.ms / 60000))}</span><span class="mst-tags">${tags}</span></li>`;
    }).join('');
    const pager = pages > 1 ? `<span class="mst-pager"><button type="button" class="ca-btn" data-mst-act="page-prev" ${page ? '' : 'disabled'}>上一页</button><span>${page + 1} / ${pages}</span><button type="button" class="ca-btn" data-mst-act="page-next" ${page < pages - 1 ? '' : 'disabled'}>下一页</button></span>` : '';
    box.innerHTML = `<h4>${d.day}（${weekday(d.day)}）· ${d.count} 场 · ${esc(duration(d.totalMinutes))}${pager}</h4><ul>${list}</ul>`;
  }

  return {
    // 每次打开都重算（数据可能刚变）；手里有上一次的结果先画出来，算完再换。
    open(parent) {
      if (!root) shell();
      if (!root.isConnected) parent.append(root);
      root.hidden = false;
      if (!loading) void load(endDay && data && endDay !== data.today ? endDay : '');
    },
    close() { clearInterval(tick); tick = null; if (root) root.hidden = true; },
  };
}

module.exports = { createMeetingStats, tabsHtml, axisRange, duration, rangeTarget };
