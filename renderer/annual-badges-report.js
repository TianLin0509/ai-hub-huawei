'use strict';
// 年度报告：每页一件主角实物的翻页故事，全部来自本机统计。
// 配色沿用松绿、鎏金、宣纸、朱砂、子夜、天青体系，明暗交替；页面与 1080×1440 竖版分享图共用同一套 HTML/CSS。
// 兼容真实用户「只有最近 4–5 个月」与「补到年初」两种跨度，大数字（如 3.6 万条、23 万字）与英文词均自适应不溢出。
const Art = require('./annual-badges-art');
const Scenes = require('./annual-badges-scenes');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n || 0).toLocaleString('en-US');
const md = s => `${Number(s.slice(5, 7))} 月 ${Number(s.slice(8, 10))} 日`;
const mdShort = s => `${Number(s.slice(5, 7))}.${Number(s.slice(8, 10))}`;
const DAY = 86400000, utc = s => Date.parse(s + 'T00:00:00Z');
const MONTH = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'], WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const span = ms => (ms < 60000 ? [Math.max(1, Math.round(ms / 1000)), '秒'] : ms < 3600000 ? [Math.round(ms / 60000), '分钟'] : [Math.round(ms / 360000) / 10, '小时']);
const f1 = n => n.toFixed(1);

// 底色、主字、强调色、辅色、柔和径向高光、暗边、是否浅底（明暗有节奏，相邻两页不重底色）
const TONE = {
  night: ['#0C201C', '#FBF4E4', '#EBC46A', '#1E463B', '#183F35', '#071512', 0],
  red:   ['#94261E', '#FFF5E4', '#F8D47E', '#671812', '#BA3428', '#60140F', 0],
  paper: ['#F5ECD8', '#1A2B26', '#C83E2B', '#DFD0B2', '#FCF7EB', '#E8DAC0', 1],
  gold:  ['#F2DFB4', '#222018', '#B83324', '#DFC58A', '#FAF0D6', '#E4C990', 1],
  dusk:  ['#111B36', '#F1F5FF', '#FFC76C', '#263868', '#1F315D', '#090F22', 0],
  coral: ['#F4E4D4', '#271E1A', '#C43D2B', '#E2C9B2', '#FBF1E6', '#E8D2BE', 1],
  sky:   ['#DCEBE8', '#152C29', '#C83E2B', '#BED7D2', '#EEF6F4', '#C8DFDA', 1],
  ink:   ['#161920', '#FBF4E4', '#EBC46A', '#2D323E', '#252A36', '#0D0F14', 0],
  pine:  ['#10332B', '#FBF4E4', '#F2C96B', '#215246', '#1B4D41', '#091E19', 0],
  ivory: ['#F4ECE0', '#182A25', '#B93A29', '#E0D2BC', '#FBF6EE', '#E7DAC6', 1],
};

// ---------- 各页主角实物（全部由本人真实数据生成） ----------

// 01 开场 & 12 总结副券：黑胶年轮唱片。
// 有记录的日子铺满整圈（不足 330 天时留出正上方 32° 缺口并在两端标起止日期，绝不留大半圈空白；补到年初后自然变密）。
function ring(r, { size = 640, year, label = '', tone = TONE.night, id = 'r0', arm = false } = {}) {
  const c = size / 2, r0 = size * .202, room = size * .228, by = new Map(r.daily);
  const firstKey = r.daily[0]?.[0] || `${year}-01-01`, lastKey = r.daily.at(-1)?.[0] || `${year}-12-31`;
  const t0 = utc(firstKey), t1 = utc(lastKey), spanDays = Math.max(1, Math.round((t1 - t0) / DAY) + 1);
  const full = spanDays >= 330;
  const startMs = full ? Date.UTC(year, 0, 1) : t0;
  const n = full ? Math.round((Date.UTC(year + 1, 0, 1) - startMs) / DAY) : spanDays;
  const gapRad = full ? 0 : 32 * Math.PI / 180;
  const arcRad = 2 * Math.PI - gapRad;
  const startAngle = -Math.PI / 2 + gapRad / 2;

  const top = [...by.values()].sort((a, b) => a - b), cap = Math.max(1, top[Math.floor(top.length * .96)] || 1);
  let grooves = '', lines = '', hotPt = null;
  for (let k = 1; k <= 5; k++) {
    grooves += `<circle cx="${c}" cy="${c}" r="${f1(r0 + room * (k / 5.2))}" fill="none" stroke="#FBF4E4" stroke-opacity=".075" stroke-width="1"/>`;
  }
  const strokeW = size * (n <= 170 ? .0048 : .0031);
  for (let i = 0; i < n; i++) {
    const key = new Date(startMs + i * DAY).toISOString().slice(0, 10), v = by.get(key) || 0;
    const frac = n <= 1 ? .5 : i / (full ? n : Math.max(1, n - 1));
    const a = startAngle + frac * arcRad, x = Math.cos(a), y = Math.sin(a);
    if (!v) { if (key <= lastKey) lines += `<circle cx="${f1(c + x * r0)}" cy="${f1(c + y * r0)}" r="${f1(size * .0018)}" fill="#FBF4E4" opacity=".24"/>`; continue; }
    const len = Math.max(.08, Math.sqrt(Math.min(v, cap) / cap)) * room, hot = key === r.busiest.date, m = new Date(startMs + i * DAY).getUTCMonth();
    const r2 = r0 + (hot ? room * 1.07 : len);
    if (hot) hotPt = [c + x * r2, c + y * r2];
    const col = hot ? '#E8563C' : m % 3 === 0 ? '#EBC46A' : m % 3 === 1 ? '#F7E7C4' : '#85BFA9';
    lines += `<line x1="${f1(c + x * r0)}" y1="${f1(c + y * r0)}" x2="${f1(c + x * r2)}" y2="${f1(c + y * r2)}" stroke="${col}" stroke-width="${f1(hot ? size * .0062 : strokeW)}" stroke-linecap="round" opacity="${hot ? 1 : .88}" style="--i:${i}"/>`;
  }
  const hotMark = hotPt ? `<circle cx="${f1(hotPt[0])}" cy="${f1(hotPt[1])}" r="${f1(size * .018)}" fill="#E8563C" opacity=".32"/><circle cx="${f1(hotPt[0])}" cy="${f1(hotPt[1])}" r="${f1(size * .0068)}" fill="#FF967D"/>` : '';
  // 非全年时，在缺口两端清晰标出起止日期
  let gapLabels = '';
  if (!full) {
    const aStart = startAngle, aEnd = startAngle + arcRad, rr = r0 + room * .78;
    gapLabels = `<line x1="${f1(c + Math.cos(aStart) * (r0 - 6))}" y1="${f1(c + Math.sin(aStart) * (r0 - 6))}" x2="${f1(c + Math.cos(aStart) * (r0 + room + 10))}" y2="${f1(c + Math.sin(aStart) * (r0 + room + 10))}" stroke="#EBC46A" stroke-opacity=".42" stroke-width="1" stroke-dasharray="3 4"/>
      <line x1="${f1(c + Math.cos(aEnd) * (r0 - 6))}" y1="${f1(c + Math.sin(aEnd) * (r0 - 6))}" x2="${f1(c + Math.cos(aEnd) * (r0 + room + 10))}" y2="${f1(c + Math.sin(aEnd) * (r0 + room + 10))}" stroke="#EBC46A" stroke-opacity=".42" stroke-width="1" stroke-dasharray="3 4"/>
      <text x="${f1(c + Math.cos(aStart) * rr + 14)}" y="${f1(c + Math.sin(aStart) * rr)}" text-anchor="start" font-size="${f1(size * .023)}" font-weight="700" fill="#FCE8B2" class="abr-num">${mdShort(firstKey)}</text>
      <text x="${f1(c + Math.cos(aEnd) * rr - 14)}" y="${f1(c + Math.sin(aEnd) * rr)}" text-anchor="end" font-size="${f1(size * .023)}" font-weight="700" fill="#FCE8B2" class="abr-num">${mdShort(lastKey)}</text>`;
  }
  // 唱针：外层 g 定位，内层 g 做旋转动效，避免 CSS transform 覆盖 SVG translate
  const armSvg = arm ? `<g transform="translate(${f1(size * .885)} ${f1(size * .145)})"><g class="abr-arm-pivot">
    <circle cx="0" cy="0" r="${f1(size * .042)}" fill="#20433A" stroke="#EBC46A" stroke-width="2.2"/>
    <circle cx="0" cy="0" r="${f1(size * .015)}" fill="#EBC46A"/>
    <path d="M0 10 L${f1(-size * .022)} ${f1(size * .27)} L${f1(-size * .125)} ${f1(size * .42)}" fill="none" stroke="url(#rg-g-${id})" stroke-width="${f1(size * .011)}" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="${f1(-size * .145)}" y="${f1(size * .40)}" width="${f1(size * .034)}" height="${f1(size * .056)}" rx="4" fill="#D44835" stroke="#FCE8B2" stroke-width="1.5" transform="rotate(34 ${f1(-size * .128)} ${f1(size * .428)})"/>
  </g></g>` : '';
  return `<svg class="abr-ring" viewBox="-8 -8 ${size + 16} ${size + 16}" aria-hidden="true">
    <defs>
      <radialGradient id="rg-d-${id}" cx="36%" cy="30%" r="70%"><stop offset="0%" stop-color="#22443B"/><stop offset="48%" stop-color="#102520"/><stop offset="100%" stop-color="#071310"/></radialGradient>
      <linearGradient id="rg-sh-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FFF5D6" stop-opacity=".11"/><stop offset="46%" stop-color="#FFF5D6" stop-opacity="0"/><stop offset="56%" stop-color="#EBC46A" stop-opacity=".08"/><stop offset="100%" stop-color="#000" stop-opacity="0"/></linearGradient>
      <linearGradient id="rg-g-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FCEAB8"/><stop offset="52%" stop-color="#E5B655"/><stop offset="100%" stop-color="#A87828"/></linearGradient>
      <radialGradient id="rg-lbl-${id}" cx="42%" cy="34%" r="68%"><stop offset="0%" stop-color="#D44A36"/><stop offset="100%" stop-color="#8C2219"/></radialGradient>
    </defs>
    <g class="abr-disc">
      <circle cx="${c}" cy="${c}" r="${f1(size * .468)}" fill="url(#rg-d-${id})" stroke="url(#rg-g-${id})" stroke-width="2.2"/>
      <circle cx="${c}" cy="${c}" r="${f1(size * .464)}" fill="url(#rg-sh-${id})"/>
      <circle cx="${c}" cy="${c}" r="${f1(size * .448)}" fill="none" stroke="#EBC46A" stroke-opacity=".24" stroke-width="1"/>
      ${grooves}${lines}${hotMark}${gapLabels}
      <circle cx="${c}" cy="${c}" r="${f1(r0)}" fill="url(#rg-lbl-${id})" stroke="url(#rg-g-${id})" stroke-width="2.2"/>
      <circle cx="${c}" cy="${c}" r="${f1(r0 - size * .022)}" fill="none" stroke="#FCE8B2" stroke-opacity=".42" stroke-width="1" stroke-dasharray="3 4"/>
      <circle cx="${c}" cy="${c}" r="${f1(size * .022)}" fill="#0A1B17" stroke="#EBC46A" stroke-width="1.5"/>
      <text x="${c}" y="${f1(c - size * .042)}" text-anchor="middle" font-size="${f1(size * .088)}" class="abr-num" fill="#FFF3D6" letter-spacing="1.5">${year}</text>
      ${label ? `<text x="${c}" y="${f1(c + size * .092)}" text-anchor="middle" font-size="${f1(size * .028)}" fill="#FCE2A6" font-weight="600">${esc(label)}</text>` : ''}
    </g>
    ${armSvg}
  </svg>`;
}

// 02 消息总数：有记录的月份精装书脊（最少 1 个月、最多 12 个月，月份少时自动放大更厚实）
function months(r) {
  let lo = r.months.findIndex(v => v > 0), hi = r.months.length - 1;
  while (hi > lo && !r.months[hi]) hi--;
  if (lo < 0) { lo = 0; hi = r.months.length - 1; }
  const slice = r.months.slice(lo, hi + 1).map((n, off) => ({ n, m: lo + off + 1 }));
  const max = Math.max(...slice.map(x => x.n), 1);
  const hotM = slice.reduce((a, b) => (b.n > a.n ? b : a), slice[0]).m;
  const few = slice.length <= 6 ? ' abr-months-few' : '';
  return `<div class="abr-shelf"><div class="abr-months${few}">${slice.map((x, i) => `<div class="${x.m === hotM ? 'hot' : ''}${x.n ? '' : ' none'}" style="--h:${x.n / max};--i:${i}"><b>${x.m === hotM ? num(x.n) : ''}</b><i><em></em><u></u></i><span>${x.m}月</span></div>`).join('')}</div><div class="abr-shelf-ledge" aria-hidden="true"></div></div>`;
}

// 03 打字：写满格子的中文稿纸（每 800 字一页，底叠厚度由真实页数决定；格子用用户自己的口头禅与关键词填满，跳过隐藏词，没有词时画横线，绝不画假字）
// 分享图（anon）只填口头禅：关键词可能带项目名，那一页另有提醒，这里不夹带
function sheets(r, hide = [], anon = false) {
  const pages = Math.max(1, Math.round(r.chars / 800)), stack = Math.min(9, Math.max(2, Math.round(Math.log2(pages + 1) * 1.3)));
  let s = '';
  for (let i = stack; i >= 1; i--) {
    const ox = i * 5.2, oy = i * 5.2;
    s += `<rect x="${42 + ox}" y="${26 + oy}" width="490" height="532" rx="8" fill="${i % 2 ? '#EFE2C5' : '#E6D4AE'}" stroke="#BFA983" stroke-width="1.2" style="--i:${stack - i}"/>`;
  }
  s += `<g class="abr-sheet-top"><rect x="42" y="26" width="490" height="532" rx="8" fill="#FFFBF2" stroke="#C7A680" stroke-width="1.8"/>`;
  s += `<line x1="62" y1="54" x2="62" y2="532" stroke="#C84632" stroke-opacity=".28" stroke-width="1.2" stroke-dasharray="6 6"/>`;
  s += `<rect x="76" y="62" width="426" height="456" fill="none" stroke="#C84632" stroke-width="1.8" opacity=".8"/>`;
  s += `<rect x="80" y="66" width="418" height="448" fill="none" stroke="#C84632" stroke-width=".7" opacity=".45"/>`;
  const cols = 12, rows = 9, gx = 86, gy = 76, cw = 33.8, rh = 47.6;
  const hideSet = new Set(hide);
  const words = [
    ...(r.phrases || []).map(x => String(x.w || '')),
    ...(anon ? [] : r.keywords || []).filter(x => !hideSet.has(x.w)).map(x => String(x.w || '')),
  ].filter(w => /[\u4e00-\u9fff]/.test(w));
  const chars = [];
  if (words.length) {
    const stream = words.map(w => [...w].filter(ch => /[\u4e00-\u9fffA-Za-z0-9]/.test(ch))).filter(a => a.length);
    while (chars.length < cols * rows) {
      for (const a of stream) {
        for (const ch of a) chars.push(ch);
        if (chars.length % cols) chars.push(chars.length % 11 === 0 ? '。' : '，'); // 标点不落行首
        if (chars.length >= cols * rows) break;
      }
    }
  }
  const filled = Math.min(cols * rows - 4, Math.max(24, Math.round(Math.min(1, r.chars / 50000) * (cols * rows - 4))));
  let idx = 0;
  for (let row = 0; row < rows; row++) {
    const y0 = gy + row * rh;
    s += `<line x1="80" y1="${f1(y0 + 34)}" x2="498" y2="${f1(y0 + 34)}" stroke="#C84632" stroke-opacity=".35" stroke-width=".9"/>`;
    if (row < rows - 1) s += `<line x1="80" y1="${f1(y0 + rh)}" x2="498" y2="${f1(y0 + rh)}" stroke="#C84632" stroke-opacity=".55" stroke-width="1"/>`;
    for (let col = 0; col < cols; col++) {
      const x0 = gx + col * cw;
      if (col > 0) s += `<line x1="${f1(x0)}" y1="${f1(y0)}" x2="${f1(x0)}" y2="${f1(y0 + 34)}" stroke="#C84632" stroke-opacity=".28" stroke-width=".8"/>`;
      if (idx < filled && chars.length) {
        const ch = chars[idx];
        s += `<text x="${f1(x0 + cw / 2)}" y="${f1(y0 + 25)}" text-anchor="middle" font-size="21" fill="#1E302B" opacity="${idx < filled - 10 ? .78 : .4}" class="abr-serif">${esc(ch)}</text>`;
      }
      idx++;
    }
    if (!chars.length && row < 7) {
      s += `<line x1="94" y1="${f1(y0 + 22)}" x2="${row === 6 ? 330 : 484}" y2="${f1(y0 + 22)}" stroke="#1E302B" stroke-opacity=".25" stroke-width="2" stroke-linecap="round"/>`;
    }
  }
  s += `<text x="289" y="544" text-anchor="middle" font-size="17" font-weight="600" fill="#A93B2A" class="abr-serif">约 ${num(pages)} 页 · 每页 800 字</text></g>`;
  return `<svg class="abr-sheets" viewBox="20 10 564 584" aria-hidden="true">${s}</svg>`;
}

// 04 最热闹的一天：撕下来的那张日历页 + 当月分布（无论全年还是 5 个月都饱满清晰）
function calendar(r, year) {
  const b = r.busiest, mo = Number(b.date.slice(5, 7)), da = Number(b.date.slice(8)), wd = WEEK[new Date(utc(b.date)).getUTCDay()];
  const by = new Map(r.daily), first = Date.UTC(year, mo - 1, 1), o = (new Date(first).getUTCDay() + 6) % 7, len = new Date(Date.UTC(year, mo, 0)).getUTCDate();
  let mini = '';
  for (let d = 0; d < len; d++) {
    const key = new Date(first + d * DAY).toISOString().slice(0, 10), v = by.get(key) || 0, hot = key === b.date;
    const k = o + d, x = 94 + (k % 7) * 53, y = 414 + Math.floor(k / 7) * 24;
    mini += `<rect x="${x}" y="${y}" width="36" height="16" rx="4" fill="${hot ? '#C83E2B' : v ? '#234C41' : '#E7DCC4'}" opacity="${hot ? 1 : v ? .58 : .7}"/>`;
  }
  const holes = [130, 215, 300, 385, 470].map(x => `<circle cx="${x}" cy="58" r="9" fill="#E8D1A1" stroke="#B7985E" stroke-width="2"/><rect x="${x - 3}" y="22" width="6" height="36" rx="3" fill="#B8934A"/>`).join('');
  return `<svg class="abr-cal" viewBox="24 12 552 576" aria-hidden="true">
    <defs><linearGradient id="cal-hd" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#CA412E"/><stop offset="100%" stop-color="#9B261B"/></linearGradient></defs>
    <rect x="64" y="42" width="472" height="532" rx="18" fill="#E4D2AC" stroke="#C7B082" stroke-width="1.5"/>
    <g class="abr-cal-tear">
      <rect x="52" y="34" width="472" height="524" rx="18" fill="#FFFDF7" stroke="#D2BE94" stroke-width="1.8"/>
      <path d="M52 52 A18 18 0 0 1 70 34 H506 A18 18 0 0 1 524 52 V136 H52 Z" fill="url(#cal-hd)"/>
      ${holes}
      <text x="92" y="114" font-size="30" font-weight="700" fill="#FFF5E2" class="abr-serif">${year} 年 ${mo} 月</text>
      <text x="484" y="114" text-anchor="end" font-size="24" font-weight="600" fill="#FCE0A6">${wd}</text>
      <text x="288" y="318" text-anchor="middle" font-size="188" font-weight="700" fill="#182C26" class="abr-num" letter-spacing="-6">${da}</text>
      <line x1="92" y1="354" x2="484" y2="354" stroke="#E2D3B5" stroke-width="1.5"/>
      <text x="288" y="390" text-anchor="middle" font-size="22" font-weight="700" fill="#C83E2B">当日 ${num(b.n)} 条私聊 · ${mo} 月分布</text>
      ${mini}
    </g>
  </svg>`;
}

// 05 最晚一条：拱形夜窗（内部保留完整 24 小时暖灯分布 + 月亮 + 星星，窗灯一盏盏亮起）
function skyline(r, t, id = 'sk0') {
  const max = Math.max(...r.hours, 1), order = [...Array(24)].map((_, i) => (i + 6) % 24);
  const lateHr = r.late ? Number(r.late.time.slice(0, 2)) : -1;
  const latePos = r.late ? ((Number(r.late.time.slice(0, 2)) + Number(r.late.time.slice(3)) / 60 - 6 + 24) % 24) / 24 : .78;
  const innerL = 56, innerR = 504, innerW = innerR - innerL, base = 502, bw = innerW / 24;
  const moonX = Math.min(innerR - 62, Math.max(innerL + 62, innerL + latePos * innerW));
  let stars = '', bldgs = '', labels = '';
  for (let k = 0; k < 28; k++) {
    const sx = innerL + 22 + ((k * 79 + 19) % (innerW - 44)), sy = 64 + ((k * 41 + 17) % 180);
    stars += `<circle cx="${sx}" cy="${sy}" r="${k % 4 === 0 ? 2.1 : 1.2}" fill="#FFF1C9" opacity="${k % 3 === 0 ? .82 : .38}"/>`;
  }
  order.forEach((h, i) => {
    const v = r.hours[h], bh = v ? 28 + 214 * (v / max) : 8, x = innerL + i * bw, y = base - bh;
    const night = h >= 20 || h < 6, isLate = h === lateHr;
    bldgs += `<rect x="${f1(x + 1.3)}" y="${f1(y)}" width="${f1(bw - 2.6)}" height="${f1(bh)}" rx="2" fill="${isLate ? '#6D4F4A' : night ? '#2D4174' : '#22315B'}"/>`;
    if (isLate) bldgs += `<rect x="${f1(x + 1.3)}" y="${f1(y)}" width="${f1(bw - 2.6)}" height="4" fill="#FFDC91"/>`;
    for (let row = 0, wy = y + 9; wy < base - 10; wy += 13, row++) {
      for (const dx of [4.2, 10.6]) {
        const lit = isLate ? true : night ? (row * 5 + i * 3 + dx) % 3 !== 0 : (row * 3 + i) % 4 === 0;
        if (lit) {
          const step = (i + row * 2) % 20;
          bldgs += `<rect class="abr-win" style="--w:${step}" x="${f1(x + dx)}" y="${f1(wy)}" width="4" height="6.2" rx=".8" fill="${isLate ? '#FFF4CC' : '#FFC066'}" opacity="${isLate ? .98 : night ? .9 : .32}"/>`;
        }
      }
    }
    if (i % 4 === 0) labels += `<text x="${f1(x + bw / 2)}" y="534" text-anchor="middle" font-size="16" fill="#C9D6F2" class="abr-num">${String(h).padStart(2, '0')}:00</text>`;
  });
  return `<svg class="abr-window" viewBox="14 14 532 536" aria-hidden="true">
    <defs>
      <clipPath id="win-c-${id}"><path d="M56 502 V246 A224 224 0 0 1 504 246 V502 Z"/></clipPath>
      <linearGradient id="win-sky-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#0B132B"/><stop offset="56%" stop-color="#1B2C58"/><stop offset="100%" stop-color="#313A66"/></linearGradient>
      <radialGradient id="win-mg-${id}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#FFD98A" stop-opacity=".56"/><stop offset="55%" stop-color="#FFB74D" stop-opacity=".14"/><stop offset="100%" stop-color="#142042" stop-opacity="0"/></radialGradient>
      <linearGradient id="win-bm-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFD98A" stop-opacity=".72"/><stop offset="100%" stop-color="#FFD98A" stop-opacity=".08"/></linearGradient>
      <linearGradient id="win-fr-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#EBC46A"/><stop offset="55%" stop-color="#B88B3A"/><stop offset="100%" stop-color="#6F5122"/></linearGradient>
    </defs>
    <path d="M40 512 V246 A240 240 0 0 1 520 246 V512 Z" fill="#182240" stroke="url(#win-fr-${id})" stroke-width="5"/>
    <g clip-path="url(#win-c-${id})">
      <rect x="52" y="20" width="456" height="486" fill="url(#win-sky-${id})"/>
      ${stars}
      <circle cx="${f1(moonX)}" cy="146" r="84" fill="url(#win-mg-${id})"/>
      <line x1="${f1(moonX)}" y1="178" x2="${f1(moonX)}" y2="${base}" stroke="url(#win-bm-${id})" stroke-width="1.8" stroke-dasharray="3 6"/>
      <circle cx="${f1(moonX)}" cy="146" r="28" fill="#FFE4A6"/><circle cx="${f1(moonX + 12)}" cy="138" r="24" fill="#131E3E"/>
      ${bldgs}
      <line x1="280" y1="24" x2="280" y2="502" stroke="#0C1329" stroke-width="9" opacity=".66"/>
      <line x1="280" y1="24" x2="280" y2="502" stroke="#EBC46A" stroke-width="1.2" opacity=".32"/>
      <line x1="56" y1="262" x2="504" y2="262" stroke="#0C1329" stroke-width="9" opacity=".66"/>
      <line x1="56" y1="262" x2="504" y2="262" stroke="#EBC46A" stroke-width="1.2" opacity=".32"/>
    </g>
    <rect x="28" y="500" width="504" height="14" rx="7" fill="url(#win-fr-${id})"/>
    ${labels}
  </svg>`;
}

// 名字按显示宽度算（汉字 1，字母数字 .58）：放不下先缩字号，再截断
const wide = s => [...s].reduce((n, c) => n + (c.codePointAt(0) < 0x2e80 ? .58 : 1), 0);
function cut(s, max) { if (wide(s) <= max) return s; let out = ''; for (const c of s) { if (wide(out + c) > max - 1) break; out += c; } return out.trim() + '…'; }
// 06 并肩的人：圆桌合影
function crowd(people, nameOf) {
  const max = people[0].n, put = [];
  people.forEach((p, k) => {
    const rad = Math.max(42, 124 * Math.sqrt(p.n / max));
    for (let a = 0; a < 900; a++) {
      const d = a * .64, th = a * .47 + k, x = Math.cos(th) * d * 1.08, y = Math.sin(th) * d * .96;
      if (put.every(o => Math.hypot(o.x - x, o.y - y) > o.rad + rad + 10)) { put.push({ x, y, rad, p, k }); break; }
    }
  });
  // 桌面是装下每个人的最小的圆（圆心一步步挪向最远的人），画框再装下整张桌子
  let cx = 0, cy = 0;
  const reach = o => Math.hypot(o.x - cx, o.y - cy) + o.rad;
  for (let i = 1; i <= 300; i++) { const far = put.reduce((a, b) => (reach(b) > reach(a) ? b : a)), d = Math.hypot(far.x - cx, far.y - cy) || 1, step = reach(far) / (i + 1) / d; cx += (far.x - cx) * step; cy += (far.y - cy) * step; }
  const tr = Math.max(...put.map(reach)) + 20, half = tr + 4;
  return `<svg class="abr-crowd" viewBox="${f1(cx - half)} ${f1(cy - half)} ${f1(half * 2)} ${f1(half * 2)}" aria-hidden="true">
    <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(tr)}" fill="#FBF5E8" stroke="#D5B887" stroke-width="2.5"/>
    <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(tr - 14)}" fill="none" stroke="#C89B42" stroke-opacity=".35" stroke-width="1.2" stroke-dasharray="5 6"/>
    ${put.map(o => {
      const first = o.k === 0, room = o.rad * 1.42, base = Math.max(14, o.rad * .21), name = String(nameOf(o.p.i)), size = Math.max(Math.min(12, base), Math.min(base, room / Math.max(1, wide(name))));
      return `<g style="--i:${o.k}">
        <circle cx="${f1(o.x)}" cy="${f1(o.y)}" r="${f1(o.rad)}" fill="${first ? '#FFFDF8' : '#F6E7C8'}" stroke="${first ? '#C83E2B' : '#C99B45'}" stroke-width="${first ? 3.5 : 1.8}"/>
        <g transform="translate(${f1(o.x - o.rad * .54)} ${f1(o.y - o.rad * .7)}) scale(${(o.rad * 1.08 / 100).toFixed(3)})">${Art.face(o.p.i)}</g>
        <text x="${f1(o.x)}" y="${f1(o.y + o.rad * .71)}" text-anchor="middle" font-size="${f1(size)}" font-weight="700" fill="#1E2B26">${esc(cut(name, room / size))}</text>
      </g>`;
    }).join('')}
  </svg>`;
}

// 07 回话速度：精密机械秒表（刻度 60/15/30/45；<60秒整圈=60秒，>=60秒整圈=60分，表盘标「秒」或「分」）
function stopwatch(ms, t, id = 'sw0') {
  const inSec = ms < 60000, unit = inSec ? '秒' : '分';
  const frac = Math.min(.985, inSec ? ms / 60000 : ms / 3600000), deg = frac * 360, a = frac * 2 * Math.PI - Math.PI / 2, c = 320, R = 236;
  let ticks = '';
  for (let i = 0; i < 60; i++) {
    const b = i / 60 * 2 * Math.PI, maj = i % 5 === 0, l = maj ? 24 : 11;
    ticks += `<line x1="${f1(c + Math.sin(b) * (R - 20))}" y1="${f1(c - Math.cos(b) * (R - 20))}" x2="${f1(c + Math.sin(b) * (R - 20 - l))}" y2="${f1(c - Math.cos(b) * (R - 20 - l))}" stroke="${maj ? '#162D29' : '#6A837E'}" stroke-width="${maj ? 4.5 : 2}" stroke-linecap="round"/>`;
  }
  const nums = [[60, 0], [15, 90], [30, 180], [45, 270]].map(([n, d]) => {
    const rad = d * Math.PI / 180;
    return `<text x="${f1(c + Math.sin(rad) * (R - 66))}" y="${f1(c - Math.cos(rad) * (R - 66) + 9)}" text-anchor="middle" font-size="25" font-weight="700" fill="#162D29" opacity=".78" class="abr-num">${n}</text>`;
  }).join('');
  return `<svg class="abr-watch" viewBox="36 0 568 604" aria-hidden="true">
    <defs>
      <linearGradient id="sw-b-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#224942"/><stop offset="100%" stop-color="#0D221E"/></linearGradient>
      <linearGradient id="sw-g-${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#F6DC9B"/><stop offset="50%" stop-color="#C9963D"/><stop offset="100%" stop-color="#8F631F"/></linearGradient>
      <radialGradient id="sw-f-${id}" cx="45%" cy="38%" r="62%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="100%" stop-color="#F2ECE0"/></radialGradient>
    </defs>
    <rect x="286" y="14" width="68" height="38" rx="10" fill="url(#sw-g-${id})"/>
    <rect x="304" y="46" width="32" height="36" fill="url(#sw-b-${id})"/>
    <rect x="448" y="96" width="32" height="44" rx="7" fill="url(#sw-g-${id})" transform="rotate(36 464 118)"/>
    <circle cx="${c}" cy="${c}" r="${R + 22}" fill="url(#sw-b-${id})"/>
    <circle cx="${c}" cy="${c}" r="${R + 10}" fill="none" stroke="url(#sw-g-${id})" stroke-width="5"/>
    <circle cx="${c}" cy="${c}" r="${R - 4}" fill="url(#sw-f-${id})"/>
    <path d="M${c} ${c}L${c} ${c - R + 20}A${R - 20} ${R - 20} 0 ${frac > .5 ? 1 : 0} 1 ${f1(c + Math.cos(a) * (R - 20))} ${f1(c + Math.sin(a) * (R - 20))}Z" fill="${t[2]}" opacity=".86"/>
    ${ticks}${nums}
    <text x="${c}" y="${c + 78}" text-anchor="middle" font-size="22" font-weight="600" fill="#46605B">${unit}</text>
    <g class="abr-hand" style="--deg:${f1(deg)}deg;transform-origin:${c}px ${c}px">
      <line x1="${c}" y1="${c + 28}" x2="${c}" y2="${c - R + 42}" stroke="#162D29" stroke-width="8" stroke-linecap="round"/>
    </g>
    <circle cx="${c}" cy="${c}" r="16" fill="#162D29"/><circle cx="${c}" cy="${c}" r="7" fill="#EBC46A"/>
  </svg>`;
}

// 11 沟通人格：16 种四维组合纹章（每维都有一眼看清的结构变化，16 张绝不雷同！）
// 昼/夜 = 暖绿金阳天幕 vs 深靛月星天幕；快/稳 = 雕塑闪电 vs 定盘双峰水纹；
// 起/接 = 八角星芒外扩框 + 顶部灯塔射线 vs 圆满双弧承托框 + 怀抱桂环；
// 详/简 = 繁复星盘双圈刻度 + 底部三道铭文书卷 vs 极简留白单环 + 单枚朱砂圆印。
const CREST_PAL = {
  昼快起: { bg0: '#2E5F47', bg1: '#143226', bg2: '#091A14', hi: '#F8D477', acc: '#E55A3C', sky: '#FAD270' },
  昼快接: { bg0: '#355A3F', bg1: '#193323', bg2: '#0B1A12', hi: '#F6DC8C', acc: '#D9633B', sky: '#F5C468' },
  昼稳起: { bg0: '#1F5650', bg1: '#0E2F2C', bg2: '#061A18', hi: '#F2D68B', acc: '#D98E32', sky: '#9CE0C9' },
  昼稳接: { bg0: '#265345', bg1: '#133029', bg2: '#081B17', hi: '#EED79B', acc: '#C98A36', sky: '#B2DEC2' },
  夜快起: { bg0: '#243C64', bg1: '#10213B', bg2: '#071121', hi: '#F9CF6B', acc: '#E8533A', sky: '#7AB4F0' },
  夜快接: { bg0: '#1D3354', bg1: '#0D1B32', bg2: '#060E1C', hi: '#F5D682', acc: '#E06043', sky: '#89B2E6' },
  夜稳起: { bg0: '#1C354C', bg1: '#0D1E2E', bg2: '#06101B', hi: '#EAD2A2', acc: '#5BB8A8', sky: '#8EC5D6' },
  夜稳接: { bg0: '#182D42', bg1: '#0B1726', bg2: '#050C16', hi: '#DFCFA8', acc: '#70A8C8', sky: '#96B2DC' },
};
// 16 种沟通人格专属主角插画（统一线宽、统一金色渐变、占徽章圆 60%+，缩到 120px 仍一眼认得出，每张 < 40 节点）
function personaHero(code, pal, uid) {
  const G = `url(#cr-hero-${uid})`, D = '#081412', W = '#FFF7DF', A = pal.acc, H = pal.hi, B = pal.bg1;
  switch (code) {
    // 昼快起简：发令枪和一圈声波
    case '昼快起简': return `
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <path d="M94 246 L118 188 L156 184 L136 254 Z" fill="${A}"/>
        <path d="M116 172 L226 112 L240 138 L146 190 Z" fill="${G}"/>
        <rect x="132" y="148" width="44" height="34" rx="6" transform="rotate(-29 154 165)" fill="${H}"/>
        <path d="M148 192 Q158 214 176 204 L168 184" fill="none" stroke="${H}" stroke-width="3"/>
      </g>
      <g fill="none" stroke-linecap="round">
        <path d="M244 102 A28 28 0 0 1 262 144" stroke="${W}" stroke-width="4"/>
        <path d="M256 84 A48 48 0 0 1 284 156" stroke="${H}" stroke-width="3.4" opacity=".88"/>
        <path d="M268 68 A68 68 0 0 1 304 168" stroke="${A}" stroke-width="2.6" opacity=".78"/>
      </g>`;
    // 昼快起详：老式话筒
    case '昼快起详': return `
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <rect x="142" y="84" width="76" height="106" rx="38" fill="${G}"/>
        <path d="M148 112 H212 M145 128 H215 M145 144 H215 M148 160 H212" stroke="${D}" stroke-width="3" opacity=".7"/>
        <path d="M126 144 V166 A54 54 0 0 0 234 166 V144" fill="none" stroke="${H}" stroke-width="5.5"/>
        <line x1="180" y1="220" x2="180" y2="258" stroke="${H}" stroke-width="6.5"/>
        <path d="M138 264 Q180 250 222 264 Z" fill="${G}"/>
        <circle cx="180" cy="136" r="6" fill="${A}" stroke="none"/>
      </g>`;
    // 昼快接简：带笑脸光芒的太阳
    case '昼快接简': return `
      <g>${Array.from({ length: 12 }, (_, k) => `<polygon points="180,68 190,104 170,104" fill="${k % 2 ? H : A}" stroke="${D}" stroke-width="2" transform="rotate(${k * 30} 180 176)"/>`).join('')}</g>
      <circle cx="180" cy="176" r="64" fill="${G}" stroke="${D}" stroke-width="3.4"/>
      <circle cx="158" cy="166" r="5.5" fill="${D}"/><circle cx="202" cy="166" r="5.5" fill="${D}"/>
      <circle cx="144" cy="182" r="7" fill="${A}" opacity=".55"/><circle cx="216" cy="182" r="7" fill="${A}" opacity=".55"/>
      <path d="M158 188 Q180 210 202 188" fill="none" stroke="${D}" stroke-width="4.5" stroke-linecap="round"/>`;
    // 昼快接详：云、雨丝和一把撑开的伞
    case '昼快接详': return `
      <path d="M118 122 A22 22 0 0 1 136 86 A28 28 0 0 1 188 78 A24 24 0 0 1 232 96 A18 18 0 0 1 236 122 Z" fill="${W}" stroke="${D}" stroke-width="3" opacity=".95"/>
      <g stroke="${H}" stroke-width="3.2" stroke-linecap="round" opacity=".88">
        <line x1="136" y1="132" x2="128" y2="152"/><line x1="166" y1="130" x2="158" y2="150"/>
        <line x1="196" y1="130" x2="188" y2="150"/><line x1="224" y1="132" x2="216" y2="152"/>
      </g>
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <path d="M98 214 A82 72 0 0 1 262 214 Q236 202 214 214 Q194 202 180 214 Q166 202 146 214 Q124 202 98 214 Z" fill="${G}"/>
        <path d="M180 142 V254 A14 14 0 0 1 154 254" fill="none" stroke="${H}" stroke-width="5"/>
        <line x1="180" y1="142" x2="180" y2="132" stroke="${H}" stroke-width="4"/>
      </g>`;
    // 昼稳起简：舵轮
    case '昼稳起简': return `
      <g stroke="${D}" stroke-width="3" stroke-linecap="round">
        ${Array.from({ length: 8 }, (_, k) => `<line x1="180" y1="74" x2="180" y2="176" stroke="${H}" stroke-width="7.5" transform="rotate(${k * 45} 180 176)"/><circle cx="180" cy="74" r="6" fill="${A}" stroke="${D}" stroke-width="2" transform="rotate(${k * 45} 180 176)"/>`).join('')}
        <circle cx="180" cy="176" r="68" fill="none" stroke="${G}" stroke-width="15"/>
        <circle cx="180" cy="176" r="76" fill="none" stroke="${D}" stroke-width="2.6"/>
        <circle cx="180" cy="176" r="60" fill="none" stroke="${D}" stroke-width="2.4"/>
        <circle cx="180" cy="176" r="22" fill="${G}" stroke="${D}" stroke-width="3"/>
        <circle cx="180" cy="176" r="8" fill="${A}" stroke="none"/>
      </g>`;
    // 昼稳起详：展开的图纸和圆规
    case '昼稳起详': return `
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <rect x="96" y="114" width="168" height="122" rx="8" fill="${W}" opacity=".95"/>
        <rect x="86" y="106" width="18" height="138" rx="9" fill="${H}"/>
        <rect x="256" y="106" width="18" height="138" rx="9" fill="${H}"/>
        <path d="M120 144 H240 M120 174 H240 M120 204 H240 M150 128 V222 M210 128 V222" stroke="#1E4B40" stroke-width="1.6" opacity=".32"/>
        <circle cx="180" cy="96" r="13" fill="${G}"/>
        <line x1="180" y1="76" x2="180" y2="86" stroke="${H}" stroke-width="5"/>
        <path d="M174 108 L130 248" stroke="${A}" stroke-width="6.5"/>
        <path d="M186 108 L230 248" stroke="${G}" stroke-width="6.5"/>
        <path d="M146 196 A52 52 0 0 0 214 196" fill="none" stroke="${D}" stroke-width="3"/>
      </g>`;
    // 昼稳接简：立在浪里的定海神针
    case '昼稳接简': return `
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <rect x="166" y="76" width="28" height="178" rx="6" fill="${G}"/>
        <rect x="160" y="88" width="40" height="14" rx="5" fill="${A}"/>
        <rect x="160" y="196" width="40" height="14" rx="5" fill="${A}"/>
        <path d="M180 62 L192 78 H168 Z" fill="${W}"/>
        <path d="M88 228 Q116 206 144 228 T200 228 T256 228 T276 222" fill="none" stroke="${W}" stroke-width="5"/>
        <path d="M102 250 Q130 232 158 250 T214 250 T262 246" fill="none" stroke="${H}" stroke-width="4" opacity=".88"/>
      </g>`;
    // 昼稳接详：冒热气的砂锅
    case '昼稳接详': return `
      <g fill="none" stroke-linecap="round">
        <path d="M148 124 Q138 104 152 88 Q162 76 150 64" stroke="${W}" stroke-width="4" opacity=".88"/>
        <path d="M180 116 Q170 96 184 80 Q194 68 182 56" stroke="${H}" stroke-width="4.5"/>
        <path d="M212 124 Q202 104 216 88 Q226 76 214 64" stroke="${W}" stroke-width="4" opacity=".88"/>
      </g>
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <path d="M106 182 H90 A12 12 0 0 0 90 206 H112 M254 182 H270 A12 12 0 0 1 270 206 H248" fill="none" stroke="${H}" stroke-width="5.5"/>
        <path d="M110 176 H250 V204 C250 244 220 260 180 260 C140 260 110 244 110 204 Z" fill="${G}"/>
        <path d="M114 176 C122 140 150 130 180 130 C210 130 238 140 246 176 Z" fill="${A}"/>
        <circle cx="180" cy="126" r="10" fill="${H}"/>
        <line x1="104" y1="176" x2="256" y2="176" stroke="${W}" stroke-width="3.5"/>
      </g>`;
    // 夜快起简：灯塔和光束
    case '夜快起简': return `
      <polygon points="180,126 72,88 72,158" fill="${H}" opacity=".28"/>
      <polygon points="180,126 288,88 288,158" fill="${H}" opacity=".28"/>
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <polygon points="154,256 164,144 196,144 206,256" fill="${W}"/>
        <polygon points="159,204 201,204 203,228 157,228" fill="${A}"/>
        <polygon points="162,162 198,162 200,182 160,182" fill="${A}"/>
        <rect x="158" y="110" width="44" height="34" rx="4" fill="${G}"/>
        <path d="M152 110 L180 82 L208 110 Z" fill="${A}"/>
        <rect x="134" y="254" width="92" height="14" rx="6" fill="${H}"/>
      </g>
      <circle cx="180" cy="127" r="9" fill="${W}"/>`;
    // 夜快起详：打字机和一张稿纸
    case '夜快起详': return `
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <rect x="130" y="76" width="100" height="84" rx="5" fill="${W}"/>
        <path d="M146 98 H214 M146 114 H206 M146 130 H196" stroke="#182C3E" stroke-width="2.8" opacity=".65"/>
        <rect x="108" y="144" width="144" height="22" rx="10" fill="${H}"/>
        <path d="M96 166 H264 L276 244 A10 10 0 0 1 266 256 H94 A10 10 0 0 1 84 244 Z" fill="${G}"/>
        <rect x="112" y="182" width="136" height="58" rx="8" fill="${B}"/>
        <g fill="${W}" stroke="none">
          <circle cx="132" cy="198" r="5.5"/><circle cx="152" cy="198" r="5.5"/><circle cx="172" cy="198" r="5.5"/><circle cx="192" cy="198" r="5.5"/><circle cx="212" cy="198" r="5.5"/><circle cx="228" cy="198" r="5.5"/>
          <circle cx="142" cy="214" r="5.5"/><circle cx="162" cy="214" r="5.5"/><circle cx="182" cy="214" r="5.5"/><circle cx="202" cy="214" r="5.5"/><circle cx="220" cy="214" r="5.5"/>
          <rect x="148" y="226" width="64" height="8" rx="4" fill="${A}"/>
        </g>
      </g>`;
    // 夜快接简：午夜闪电（保留经典）
    case '夜快接简': return `
      <path d="M204 72 L126 186 H178 L154 276 L242 154 H186 Z" fill="${G}" stroke="${D}" stroke-width="3.6" stroke-linejoin="round"/>
      <path d="M198 84 L140 178 H178" fill="none" stroke="${W}" stroke-width="2.4" opacity=".68"/>
      <line x1="84" y1="154" x2="118" y2="154" stroke="${H}" stroke-width="3" stroke-linecap="round" opacity=".68"/>
      <line x1="242" y1="204" x2="276" y2="204" stroke="${H}" stroke-width="3" stroke-linecap="round" opacity=".68"/>`;
    // 夜快接详：收音机和电波
    case '夜快接详': return `
      <g fill="none" stroke-linecap="round">
        <path d="M214 88 A24 24 0 0 1 244 88" stroke="${W}" stroke-width="3.4"/>
        <path d="M202 74 A42 42 0 0 1 256 74" stroke="${H}" stroke-width="3" opacity=".82"/>
      </g>
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <line x1="150" y1="142" x2="230" y2="96" stroke="${H}" stroke-width="4.5"/>
        <circle cx="230" cy="96" r="5.5" fill="${A}"/>
        <rect x="94" y="140" width="172" height="114" rx="18" fill="${G}"/>
        <rect x="112" y="158" width="76" height="78" rx="10" fill="${B}"/>
        <path d="M122 174 H178 M122 190 H178 M122 206 H178 M122 222 H178" stroke="${H}" stroke-width="3.2"/>
        <circle cx="224" cy="184" r="22" fill="${W}"/>
        <line x1="224" y1="184" x2="236" y2="172" stroke="${A}" stroke-width="4"/>
        <circle cx="212" cy="224" r="8" fill="${A}"/><circle cx="236" cy="224" r="8" fill="${H}"/>
      </g>`;
    // 夜稳起简：棋子和月影棋盘
    case '夜稳起简': return `
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <polygon points="88,244 126,184 234,184 272,244" fill="${B}" stroke="${H}" stroke-width="2.4"/>
        <path d="M107 214 H253 M156 184 L138 244 M204 184 L222 244 M180 184 V244" stroke="${H}" stroke-width="1.6" opacity=".55"/>
        <ellipse cx="180" cy="212" rx="34" ry="12" fill="${A}" opacity=".42" stroke="none"/>
        <path d="M148 214 C156 176 164 148 164 134 H196 C196 148 204 176 212 214 Z" fill="${G}"/>
        <ellipse cx="180" cy="214" rx="36" ry="11" fill="${H}"/>
        <circle cx="180" cy="112" r="20" fill="${G}"/>
        <path d="M180 76 V94 M171 85 H189" stroke="${W}" stroke-width="4"/>
      </g>`;
    // 夜稳起详：信封和羽毛笔
    case '夜稳起详': return `
      <g stroke="${D}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round">
        <rect x="98" y="138" width="152" height="104" rx="10" fill="${W}"/>
        <path d="M102 142 L174 196 L246 142" fill="none" stroke="#1E344A" stroke-width="3.2"/>
        <circle cx="174" cy="196" r="14" fill="${A}"/>
        <path d="M198 204 C216 148 246 102 274 84 C264 126 244 166 206 206 Z" fill="${G}"/>
        <line x1="186" y1="224" x2="264" y2="94" stroke="${D}" stroke-width="2.8"/>
        <path d="M186 224 L196 202 L206 208 Z" fill="${H}"/>
      </g>`;
    // 夜稳接简：提灯
    case '夜稳接简': return `
      <circle cx="180" cy="186" r="68" fill="${H}" opacity=".2"/>
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <circle cx="180" cy="84" r="16" fill="none" stroke="${H}" stroke-width="5"/>
        <path d="M138 134 C146 106 164 98 180 98 C196 98 214 106 222 134 Z" fill="${G}"/>
        <rect x="142" y="134" width="76" height="96" rx="14" fill="${W}"/>
        <ellipse cx="180" cy="182" rx="18" ry="28" fill="${A}"/>
        <ellipse cx="180" cy="186" rx="9" ry="15" fill="${W}" stroke="none"/>
        <line x1="158" y1="134" x2="158" y2="230" stroke="${D}" stroke-width="3"/>
        <line x1="202" y1="134" x2="202" y2="230" stroke="${D}" stroke-width="3"/>
        <rect x="132" y="230" width="96" height="16" rx="6" fill="${G}"/>
        <rect x="122" y="246" width="116" height="12" rx="6" fill="${H}"/>
      </g>`;
    // 夜稳接详：潜水头盔和气泡
    case '夜稳接详': return `
      <g fill="none" stroke="${W}" stroke-width="2.6" opacity=".88">
        <circle cx="258" cy="108" r="11"/><circle cx="272" cy="84" r="6.5"/><circle cx="242" cy="86" r="5"/>
      </g>
      <g stroke="${D}" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round">
        <path d="M110 236 C126 218 234 218 250 236 L258 256 H102 Z" fill="${A}"/>
        <circle cx="180" cy="166" r="68" fill="${G}"/>
        <circle cx="180" cy="166" r="34" fill="${B}" stroke="${H}" stroke-width="5"/>
        <path d="M180 132 V200 M146 166 H214" stroke="${H}" stroke-width="3.4"/>
        <circle cx="122" cy="166" r="12" fill="${H}"/><circle cx="238" cy="166" r="12" fill="${H}"/>
        <rect x="166" y="88" width="28" height="14" rx="5" fill="${H}"/>
      </g>`;
    default: return `<path d="M204 72 L126 186 H178 L154 276 L242 154 H186 Z" fill="${G}" stroke="${D}" stroke-width="3.6" stroke-linejoin="round"/>`;
  }
}

function crest(p, t, id = '') {
  const code = String(p?.code || '昼快起简');
  const [ch1, ch2, ch3, ch4] = code.split('');
  const uid = (id || 'c') + '-' + code.split('').map(c => c.codePointAt(0).toString(16)).join('');
  const day = ch1 === '昼', init = ch3 === '起', detail = ch4 === '详';
  const pal = CREST_PAL[ch1 + ch2 + ch3] || CREST_PAL['夜快接'];

  // 外框按「起 / 接」变：起 = 八角星芒框；接 = 圆环双拱框
  const frameShape = init
    ? `<polygon points="180,10 296,64 350,180 296,296 180,350 64,296 10,180 64,64" fill="url(#cr-bg-${uid})" stroke="url(#cr-g-${uid})" stroke-width="2.8" stroke-linejoin="round"/>
       <polygon points="180,24 286,74 336,180 286,286 180,336 74,286 24,180 74,74" fill="none" stroke="${pal.hi}" stroke-width="1" opacity="${detail ? .55 : .25}"/>`
    : `<circle cx="180" cy="180" r="170" fill="url(#cr-bg-${uid})" stroke="url(#cr-g-${uid})" stroke-width="2.8"/>
       <circle cx="180" cy="180" r="156" fill="none" stroke="${pal.hi}" stroke-width="1" opacity="${detail ? .55 : .24}"/>`;

  // 繁简按「详 / 简」变：详 = 细密星环 + 底部三道金杠；简 = 干净留白 + 单枚朱砂圆印
  const ornament = detail
    ? `<circle cx="180" cy="180" r="142" fill="none" stroke="${pal.hi}" stroke-width="1.2" stroke-dasharray="3 5" opacity=".52"/>`
      + Array.from({ length: 12 }, (_, k) => `<line x1="180" y1="28" x2="180" y2="40" stroke="${pal.hi}" stroke-width="1.8" opacity=".68" transform="rotate(${k * 30} 180 180)"/>`).join('')
    : `<circle cx="180" cy="180" r="142" fill="none" stroke="${pal.hi}" stroke-width=".9" opacity=".2"/>`;

  // 星月氛围按「昼 / 夜」变，轻柔衬在主角背后不抢主体
  const skyArt = day
    ? `<circle cx="180" cy="168" r="102" fill="url(#cr-sky-${uid})"/>`
    : `<circle cx="180" cy="168" r="102" fill="url(#cr-sky-${uid})"/>
       <path d="M92 90 A16 16 0 1 0 112 110 A12 12 0 1 1 92 90 Z" fill="${pal.hi}" opacity=".75"/>
       <circle cx="266" cy="96" r="2.6" fill="#FFF3D2" opacity=".82"/><circle cx="96" cy="242" r="2" fill="${pal.hi}" opacity=".6"/>`;

  const lenArt = detail
    ? `<rect x="136" y="290" width="88" height="4.5" rx="2.2" fill="${pal.hi}"/><rect x="150" y="301" width="60" height="4.5" rx="2.2" fill="${pal.acc}"/><rect x="164" y="312" width="32" height="4.5" rx="2.2" fill="#FFF2CE"/>`
    : `<circle cx="180" cy="300" r="8" fill="${pal.acc}" stroke="#FFF4DC" stroke-width="2.2"/>`;

  return `<svg class="abr-crest" viewBox="0 0 360 360" aria-hidden="true">
    <defs>
      <radialGradient id="cr-bg-${uid}" cx="50%" cy="38%" r="66%"><stop offset="0%" stop-color="${pal.bg0}"/><stop offset="65%" stop-color="${pal.bg1}"/><stop offset="100%" stop-color="${pal.bg2}"/></radialGradient>
      <linearGradient id="cr-g-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FFF2C8"/><stop offset="50%" stop-color="${pal.hi}"/><stop offset="100%" stop-color="#9E7128"/></linearGradient>
      <linearGradient id="cr-hero-${uid}" x1="0" y1="0" x2=".35" y2="1"><stop offset="0%" stop-color="#FFF6D8"/><stop offset="56%" stop-color="${pal.hi}"/><stop offset="100%" stop-color="${pal.acc}"/></linearGradient>
      <radialGradient id="cr-sky-${uid}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${pal.sky}" stop-opacity=".34"/><stop offset="100%" stop-color="${pal.bg1}" stop-opacity="0"/></radialGradient>
    </defs>
    ${frameShape}${ornament}${skyArt}${personaHero(code, pal, uid)}${lenArt}
  </svg>`;
}

// 从 dims[].text 提炼真实依据（绝不拿标尺位置 d.at 当百分比）
function dimFootFacts(dims) {
  const out = [];
  for (const d of (dims || [])) {
    const t = String(d?.text || '');
    const mNight = t.match(/^(不到\s*1|\d+)%\s*的消息在\s*20\s*点后/);
    const mReply = t.match(/一半的回话在\s*([^\s内]+(?:\s*[^\s内]+)?)\s*内/);
    const mAvg = t.match(/平均一条\s*(\d+)\s*个字/);
    if (mNight) out.push(`20 点后 ${mNight[1]}%`);
    else if (mReply) out.push(`${mReply[1]}内回话`);
    else if (mAvg) out.push(`均 ${mAvg[1]} 字`);
  }
  return out;
}

// 11 沟通人格收藏卡主体（桌面右侧与竖版分享图共用，零英文装饰字、零虚假排名、底部只放真实依据或留四字）
function personaCard(p, year, id = 'card') {
  const code = String(p.code || '夜快接简');
  const pal = CREST_PAL[code.slice(0, 3)] || CREST_PAL['夜快接'];
  const cls = code[3] === '详' ? ' abr-foil-rich' : '';
  const facts = dimFootFacts(p.dims);
  const footHtml = facts.length
    ? facts.map(f => `<span>${esc(f)}</span>`).join('')
    : code.split('').map(c => `<span><b>${c}</b></span>`).join('');
  return `<div class="abr-foil${cls}" style="--c-bg0:${pal.bg0};--c-bg1:${pal.bg1};--c-bg2:${pal.bg2};--c-hi:${pal.hi};--c-acc:${pal.acc}">
    <div class="abr-foil-top"><span>${year} 沟通人格</span><span>${code.split('').join(' · ')}</span></div>
    <div class="abr-foil-art">${crest(p, TONE.night, id)}</div>
    <div class="abr-foil-title">${esc(p.name)}</div>
    <div class="abr-foil-code">${code.split('').map(c => `<i>${c}</i>`).join('')}</div>
    <div class="abr-foil-line">${esc(p.line)}</div>
    <div class="abr-foil-foot">${footHtml}</div>
  </div>`;
}

// ---------- 每一页 ----------
// 不带姓名的图里，徽章名不能露出榜上任何一个人（Agent 写的徽章名可能提到别的同事）
const calls = p => {
  const n = String(p.name || '').normalize('NFKC'), han = n.match(/[\u4e00-\u9fff]{2,}/)?.[0] || '', x = han[0], latin = n.toLowerCase().match(/[a-z]{2,}/g) || [];
  const kin = x && new RegExp(`${x}(?:总|工|哥|姐|老师|博|经理|主任|师傅)|[老小阿]${x}`);
  return t => [...han].some((ch, i) => i && t.includes(han[i - 1] + ch)) || latin.some(w => t.toLowerCase().includes(w)) || !!(kin && kin.test(t));
};
const safeTag = (p, people = [p]) => { const t = String(p.tag); return people.some(q => calls(q)(t)) ? '老搭档' : t; };
// 不带姓名的徽章图：徽章名和那句话都不提认识的人；known 是十佳和单独分析过的所有人
function unnamed(p, known = []) {
  let story = String(p.story || '');
  for (const q of [p, ...known]) if (String(q.name || '').length > 1) story = story.replaceAll(q.name, q === p || q.name === p.name ? 'TA' : '同事');
  const topics = p.topics && p.topics.filter(t => ![p, ...known].some(q => calls(q)(String(t.t || t)))); // 话题里提到人的也不画
  return { ...p, tag: safeTag(p, [p, ...known]), story, ...(topics ? { topics } : {}) };
}
function slides(res, { nameOf: real, hide = [], anon = false }) {
  const nameOf = i => {
    if (!res.people[i]) return '一位伙伴';
    const s = String(anon ? safeTag(res.people[i], res.people) : real(i));
    return s.toWellFormed ? s.toWellFormed() : s;
  };
  const r = res.report, y = res.year, s = res.scope || {}, out = [];
  const add = (key, tone, title, body, art, o = {}) => out.push({ key, tone, title, html: `<div class="abr-text">${body}</div><div class="abr-art">${art}</div>`, ...o });
  // 23 万字等超长数字自动缩一档字号，绝不溢出
  const big = (v, unit = '', n = '') => {
    const cls = String(v).length >= 7 ? ' abr-big-long' : '';
    return `<p class="abr-big${cls}"><b class="abr-num"${n === '' ? '' : ` data-abr-count="${n}"`}>${v}</b>${unit ? `<span>${unit}</span>` : ''}</p>`;
  };
  const at = i => (i === null || i === undefined ? '' : `<em>${anon ? '一位老搭档' : esc(nameOf(i))}</em>`);
  const T = TONE;

  // 主力伙伴（占八成条数，或十佳）都补到全年了：不再催着补
  const main = !!s.part && (s.part.share >= 80 || res.people.every(p => p.whole));
  // 01 开场（深墨松）：黑胶年轮唱片
  add('open', 'night', '年轮',
    `<p class="abr-kick">${y} 年度报告</p><h2>这是你的<br>${y} 年轮</h2><p class="abr-copy">一圈是一段时光，一根线是一天。<br>那天聊得越多，线就越长。</p><p class="abr-foot">${s.from ? `${md(s.from)}到 ${md(s.to)}，` : ''}有 ${r.days} 天留下了消息。${main ? `主要的伙伴都有全年记录，其余从 ${md(s.part.from)}算起。` : s.part ? `其中 ${s.part.full} 位有全年记录，占 ${s.part.share}% 的条数，其余从 ${md(s.part.from)}算起。` : ''}${s.whole || main ? '' : '<span data-abr-short></span>'}</p>`,
    ring(r, { year: y, tone: T.night, label: `${num(r.days)} 天`, id: 'open', arm: true }));

  // 02 消息总数（朱砂暖红）：精装书脊（只画有记录的月份）
  const k = r.months.indexOf(Math.max(...r.months));
  add('total', 'red', '消息总数',
    `<p class="abr-kick">翻开聊天记录，你一共有</p>${big(num(r.total), '条私聊', r.total)}<p class="abr-copy">发出 ${num(r.sent)} 条，收到 ${num(r.received)} 条，<br>和 ${num(r.people)} 个人说过话。</p><p class="abr-foot">${MONTH[k]}最热闹，一共 ${num(r.months[k])} 条${r.monthsOf ? `（按有全年记录的 ${num(r.monthsOf)} 位算）` : ''}</p>`,
    months(r));

  // 03 打字（宣纸浅底）：写满格子的中文稿纸（左图右文；格子填本人真实词）
  if (r.chars >= 2000) {
    const pages = Math.max(1, Math.round(r.chars / 800));
    add('chars', 'paper', '打字',
      `<p class="abr-kick">你敲下了</p>${big(num(r.chars), '个字', r.chars)}<p class="abr-copy">按一篇稿子 800 字算，够写 ${num(pages)} 页。<br>平均一条 ${Math.round(r.avg)} 个字。</p>${r.longest >= 40 ? `<p class="abr-foot">最长的一条有 ${num(r.longest)} 个字</p>` : ''}`,
      sheets(r, hide, anon), { flip: true });
  }

  // 04 最热闹的一天（暖金浅底）：撕下来的日历页
  {
    const b = r.busiest, wd = WEEK[new Date(utc(b.date)).getUTCDay()];
    add('day', 'gold', '最热闹的一天',
      `<p class="abr-kick">最热闹的一天</p>${big(`${Number(b.date.slice(5, 7))}.${Number(b.date.slice(8))}`, wd)}<p class="abr-copy">这天你们聊了 ${num(b.n)} 条${b.who === null ? '。' : `，<br>其中 ${num(b.whoN)} 条是和${at(b.who)}。`}</p>${r.streak.n >= 5 ? `<p class="abr-foot">最长连续 ${r.streak.n} 天有消息，${md(r.streak.from)}到 ${md(r.streak.to)}</p>` : ''}`,
      calendar(r, y), { names: b.who !== null });
  }

  // 05 最晚的一条（子夜靛蓝）：拱形夜窗（左）+ 机械翻页钟（右）
  if (r.late) {
    const [hh, mm] = r.late.time.split(':');
    add('late', 'dusk', '最晚的一条',
      `<p class="abr-kick">你最晚的一条</p><div class="abr-flip-clock" aria-label="${esc(r.late.time)}"><b class="abr-num">${esc(hh)}</b><i>:</i><b class="abr-num">${esc(mm)}</b></div><p class="abr-copy">${md(r.late.date)}${/^(23|0[0-4])/.test(r.late.time) ? '，楼里的灯都快灭了' : ''}，<br>你还给${r.late.who === null ? '同事' : at(r.late.who)}发了消息。</p>${r.early ? `<p class="abr-foot">最早的一条在 ${r.early.time}，${md(r.early.date)}</p>` : ''}`,
      skyline(r, T.dusk, 'late'), { names: r.late.who !== null, flip: true });
  }

  // 06 并肩的人（暖杏浅底）：圆桌合影
  {
    const p = res.people[0];
    add('people', 'coral', '并肩的人',
      `<p class="abr-kick">和你说话最多的是</p><h2 class="abr-name">${anon ? '先不说是谁' : esc(cut(String(nameOf(0)), 9))}</h2><p class="abr-copy">${num(p.n)} 条消息，${num(p.d)} 天有往来，<br>占你全部私聊的 ${Math.round(p.n * 100 / Math.max(1, r.total))}%。</p><p class="abr-foot">圆越大，聊得越多</p>`,
      crowd(res.people, nameOf), { names: true });
  }

  // 07 回话速度（天青浅底）：精密机械秒表（左图右文）
  if (r.reply) {
    const [v, u] = span(r.reply.ms);
    const row = (x, label) => { if (!x) return ''; const [a, b] = span(x.ms); return `<li><span>${label}</span><em>${esc(nameOf(x.who))}</em><b class="abr-num">${a} ${b}</b></li>`; };
    add('reply', 'sky', '回话速度',
      `<p class="abr-kick">别人找你，一半的时候你在</p>${big(v, u + '内回话')}<p class="abr-copy">有 ${num(r.reply.quick)} 次，你一分钟之内就回了。</p><ul class="abr-list">${row(r.fastThem, '回你最快的')}${row(r.fastMe, '你回得最快的')}</ul>`,
      stopwatch(r.reply.ms, T.sky, 'rep'), { names: !!(r.fastMe || r.fastThem), flip: true });
  }

  // 08 口头禅（炭墨深底）：满墙回声印章字
  if (r.phrases.length) {
    const p = r.phrases[0];
    add('phrase', 'ink', '口头禅',
      `<p class="abr-kick">你的年度口头禅</p><h2 class="abr-name">${esc(p.w)}</h2><p class="abr-copy">有 ${num(p.n)} 条消息里带着它。</p><ul class="abr-list">${r.phrases.slice(1, 5).map(x => `<li><span>${esc(x.w)}</span><b class="abr-num">${num(x.n)}</b></li>`).join('')}</ul>`,
      `<div class="abr-echo">${Array.from({ length: 7 }, (_, i) => `<p style="--i:${i}">${Array(10).fill(esc(p.w)).join(' ')}</p>`).join('')}</div>`);
  }

  // 09 关键词（宣纸浅底）：活字铅字盘（兼容 5–6 字母英文词）
  {
    const list = r.keywords.filter(x => !hide.includes(x.w)).slice(0, 22);
    // 藏到一个不剩也留着这一页：「全部恢复」在这里
    if (r.keywords.length >= 6 && !list.length) add('words', 'paper', '关键词', '<p class="abr-kick">你说得最多的词</p><h2 class="abr-name">都藏起来了</h2><p class="abr-foot" data-abr-tip></p>', '<div class="abr-tray"></div>', { words: true });
    else if (r.keywords.length >= 6) {
      const max = list[0].n, min = list.at(-1).n, size = n => 22 + 48 * Math.sqrt((n - min) / Math.max(1, max - min));
      const mix = list.map((x, i) => ({ ...x, i })).sort((a, b) => (a.i * 7) % 11 - (b.i * 7) % 11);
      add('words', 'paper', '关键词',
        `<p class="abr-kick">你说得最多的词</p><h2 class="abr-name">${esc(list[0].w)}</h2><p class="abr-copy">你有 ${num(list[0].n)} 条消息提到它。</p><p class="abr-foot" data-abr-tip></p>`,
        `<div class="abr-tray"><div class="abr-cloud">${mix.map(x => `<button type="button" data-ab="word-hide" data-word="${esc(x.w)}" class="c${x.i % 4}" style="--s:${Math.round(size(x.n))}">${esc(x.w)}</button>`).join('')}</div></div>`,
        { words: true });
    }
  }

  // 10 冷知识（深松绿底）：集邮页（锯齿纪念邮票 + 邮戳细纹）
  {
    const pc = r.weekend * 100 / Math.max(1, r.total);
    const facts = [
      [r.haha, `条消息里你在「哈哈」${r.laugh >= 4 ? `，最长一次连打 ${r.laugh} 个哈` : ''}`],
      [r.ask, '条消息带着问号'],
      [r.wow, '条消息用了感叹号'],
      [r.image, '张图片从你这里发出'],
      [r.file, '个文件从你这里发出'],
      [r.openMe, '次是你先开的口'],
      [r.weekend, `条消息发生在周末，占 ${pc < 1 ? '不到 1' : Math.round(pc)}%`],
    ].filter(x => x[0] >= 5).slice(0, 6);
    if (facts.length >= 4) {
      out.push({
        key: 'facts', tone: 'pine', title: '冷知识', wide: true,
        html: `<div class="abr-facts-wrap">
          <div class="abr-facts-hd"><p class="abr-kick">还有几件小事</p><h2>你的年度冷知识</h2></div>
          <div class="abr-facts">${facts.map(([n, text], i) => `<div class="f${i}" style="--i:${i}"><b class="abr-num" data-abr-count="${n}">${num(n)}</b><span>${text}</span></div>`).join('')}</div>
        </div>`,
      });
    }
  }

  // 11 沟通人格（暖玉浅底托起深色实体鎏金收藏卡）
  if (r.persona) {
    out.push({
      key: 'persona', tone: 'ivory', title: '沟通人格', persona: true,
      html: `<div class="abr-persona">
        <div class="abr-text">${personaHtml(r.persona)}</div>
        <div class="abr-art">${personaCard(r.persona, y, 'card')}</div>
      </div>`,
    });
  }

  // 12 年度总结（深墨松底托起奶白实体年度票根）
  out.push({ key: 'sum', tone: 'night', title: '年度总结', html: summary(res, { nameOf }), sum: true, names: true });
  // 最想转发的「最晚一条」「沟通人格」放在前五页；明暗照旧交替
  const ORDER = ['open', 'total', 'chars', 'late', 'persona', 'phrase', 'people', 'day', 'facts', 'reply', 'words', 'sum'];
  return out.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
}

function personaHtml(p) {
  return `<p class="abr-kick">你的沟通人格</p><h2 class="abr-name">${esc(p.name)}</h2><p class="abr-code">${p.code.split('').map(c => `<i>${c}</i>`).join('')}</p><p class="abr-copy">${esc(p.line)}。</p><ul class="abr-dims">${p.dims.map(d => `<li><b>${d.k}</b><span class="abr-bar"><i style="width:${Math.max(8, Math.min(100, d.at))}%"></i></span><small>${esc(d.text)}</small></li>`).join('')}</ul>`;
}

// 12 年度总结：实体年度票根（主券信息 + 虚线撕口 + 副券黑胶年轮与朱砂年戳）
function summary(res, { nameOf }) {
  const r = res.report, y = res.year, p = r.persona;
  const cells = [
    [num(r.total), '条私聊'],
    [num(r.days), '天有消息'],
    [num(r.chars), '个字'],
    r.reply ? [span(r.reply.ms).join(' '), '一半的回话在此之内'] : [num(r.people), '个人聊过'],
    r.late ? [r.late.time, '最晚的一条'] : [num(r.openMe), '次先开口'],
    r.phrases[0] ? [esc(r.phrases[0].w), '年度口头禅'] : r.haha >= 5 ? [num(r.haha), '条「哈哈」'] : [num(r.months[r.months.indexOf(Math.max(...r.months))]), `条在${MONTH[r.months.indexOf(Math.max(...r.months))]}，最热闹`],
  ];
  const range = res.scope?.from ? `${md(res.scope.from)} — ${md(res.scope.to)}` : '';
  return `<div class="abr-sum">
    <div class="abr-ticket">
      <div class="abr-ticket-main">
        <div class="abr-sum-head">
          <div class="abr-sum-id">
            ${p ? `<div class="abr-sum-crest">${crest(p, TONE.night, 'sumcr')}</div>` : ''}
            <div><p class="abr-kick">我的 ${y}</p><h2 class="abr-name">${p ? esc(p.name) : '年度报告'}</h2></div>
          </div>
          ${p ? `<p class="abr-code">${p.code.split('').map(c => `<i>${c}</i>`).join('')}</p>` : ''}
        </div>
        <div class="abr-cells">${cells.map(([v, k]) => `<div><b class="abr-num">${v}</b><span>${k}</span></div>`).join('')}</div>
        <div class="abr-top">${res.people.slice(0, 5).map(x => `<div><span class="abr-top-av">${Art.faceSvg(x.i)}</span><span>${esc(nameOf(x.i))}</span></div>`).join('')}</div>
      </div>
      <div class="abr-ticket-tear" aria-hidden="true"></div>
      <div class="abr-ticket-stub">
        <div class="abr-sum-ring">${ring(r, { year: y, tone: TONE.night, label: `${num(r.days)} 天`, id: 'sum' })}</div>
        ${range ? `<p class="abr-sum-range">${range}</p>` : ''}
        <div class="abr-stamp" aria-hidden="true"><b>${y}</b><span>留念</span></div>
      </div>
    </div>
  </div>`;
}

const toneCss = t => {
  const [bg, fg, hi, lo, glow = bg, deep = bg, light = 0] = TONE[t] || TONE.night;
  return `--bg:${bg};--fg:${fg};--hi:${hi};--lo:${lo};--glow:${glow};--deep:${deep};--light:${light}`;
};
const slideHtml = (s, { inlineScene = false } = {}) => {
  const light = TONE[s.tone]?.[6] ? ' abr-light' : '';
  const sc = Scenes.sceneStyle(s.key, { inline: inlineScene });
  const backdrop = sc ? `<div class="abr-scene" style="${sc}" aria-hidden="true"></div><span class="abr-place">${Scenes.sceneName(s.key)}</span>` : '';
  return `<section class="abr s-${s.key}${s.wide ? ' abr-wide' : ''}${s.flip ? ' abr-flip' : ''}${light}${sc ? ' abr-has-scene' : ''}" style="${toneCss(s.tone)}">${backdrop}${s.html}</section>`;
};

// ---------- 竖版分享图 ----------
const css = () => require('node:fs').readFileSync(require('node:path').join(__dirname, 'styles', 'annual-report.css'), 'utf8').replace(/^\uFEFF/, '');
function qrSvg(text) {
  const m = require('./hub-share').qrMatrix(text), n = m.length; let d = '';
  m.forEach((row, y) => row.forEach((v, x) => { if (v) d += `M${x} ${y}h1v1h-1z`; }));
  return `<svg class="abr-qr" viewBox="-2 -2 ${n + 4} ${n + 4}" shape-rendering="crispEdges"><rect x="-2" y="-2" width="${n + 4}" height="${n + 4}" fill="#FFFDF7"/><path d="${d}" fill="#172A25"/></svg>`;
}
async function drawSlide(canvas, slide, { year, url = '', styles = css() }) {
  const document = canvas.ownerDocument, W = 1080, H = 1440, holder = document.createElement('div');
  const short = String(url || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  holder.innerHTML = Art.resolveColors(`<div class="abr-poster" style="width:${W}px;height:${H}px;${toneCss(slide.tone)}">${slideHtml(slide, { inlineScene: true })}<footer><div><b>AI HUB-H</b><span>${year} 年度报告，测测你的</span><small>${esc(short || '公司内源搜索 AI HUB-H')}</small></div>${url ? qrSvg(url) : ''}</footer></div>`);
  holder.querySelectorAll('[data-abr-short],[data-abr-tip]').forEach(e => e.remove());
  const xml = new (document.defaultView.XMLSerializer)().serializeToString(holder.firstElementChild);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><foreignObject width="${W}" height="${H}"><style xmlns="http://www.w3.org/1999/xhtml">${styles.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</style>${xml}</foreignObject></svg>`;
  const img = document.createElement('img');
  await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('图案没能画出来')); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
  canvas.width = W; canvas.height = H; canvas.getContext('2d').drawImage(img, 0, 0);
  return canvas;
}
module.exports = { unnamed, calls, slides, slideHtml, drawSlide, ring, crest, personaCard, personaHtml, toneCss, TONE, num, span };
