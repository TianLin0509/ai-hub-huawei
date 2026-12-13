'use strict';
// 会议体检（2026-12-12 会议第 1 期）：底部状态行的小圆点与点开的小面板。
// 数据来自主进程 IPC company-assistant:meeting-health（参数 { id }），格式：
// { at, level:'ok'|'warn'|'bad', reason, system:{memTotalGb,memUsedPct,memFreeGb,cpuPct}, meeting:{memMb,cpuCores},
//   parts:[{key,label,memMb,cpuCores,note}], peak:{at,memMb,sysMemUsedPct,topKey,topLabel}, summary }
// 拿不到或格式不对时圆点不显示（不报错、不占位）；拿不到的单项（null）显示「—」，不造数。
// 会议结束后（ended）后台不再采整机和本场的实时数（字段为 null）：面板只给「本场峰值」小结，没有峰值就不显示圆点。
// 内存只用物理内存口径：剩余 = 总内存 ×（1 − 占用率），和任务管理器对得上。

const LEVELS = Object.freeze({ ok: '正常', warn: '偏紧', bad: '很紧' });
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function validHealth(h) {
  return !!h && typeof h === 'object' && Object.prototype.hasOwnProperty.call(LEVELS, h.level);
}

function mem(mb) {
  const v = num(mb); if (v === null) return '—';
  return Math.abs(v) >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`;
}
function cores(c) {
  const v = num(c); if (v === null) return '—';
  return `${v < 1 ? v.toFixed(2) : v.toFixed(1)} 核`;
}
function pct(p) { const v = num(p); return v === null ? '—' : `${Math.round(v)}%`; }
function clock(at) {
  const v = num(at); if (v === null) return '';
  const d = new Date(v), p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 剩余物理内存：优先用后台给的值，没有就按 总内存 ×（1 − 占用率）算。
function freeGb(system) {
  const given = num(system?.memFreeGb); if (given !== null) return given;
  const total = num(system?.memTotalGb), used = num(system?.memUsedPct);
  return total !== null && used !== null ? total * (1 - used / 100) : null;
}

// 占得最多的一项：按当前各部分内存排；都拿不到时用峰值记下的那一项。
function topPart(h) {
  const parts = (h?.parts || []).filter(p => num(p?.memMb) !== null).sort((a, b) => b.memMb - a.memMb);
  if (parts[0]) return { key: parts[0].key, label: parts[0].label };
  return h?.peak?.topKey ? { key: h.peak.topKey, label: h.peak.topLabel } : null;
}

// warn / bad 时给一句下一步：按占得最多的那一项给能马上做的事。
function nextStep(h) {
  if (!validHealth(h) || h.level === 'ok') return '';
  const top = topPart(h)?.key;
  if (top === 'companion') return '会议伴侣占得最多：可以到「设置 › 模型与账号 › 会议功能」把「自动更新理解」调慢或先关掉，会后再整理纪要。';
  if (top === 'asr') return '本地转写占得多：可以先关掉实时字幕，原话会在会后补齐。';
  if (top === 'gpu' || top === 'hub-ui') return '画面预览占得多：保持静态预览（不点「看实时」）；下一场开始前勾「低开销」。';
  return '可以先关掉暂时不用的程序；下一场开始前勾「低开销」。';
}

const hasPeak = h => num(h?.peak?.memMb) !== null;

// 圆点：颜色跟 level，悬停写 reason；会后写本场峰值。
function healthDot(h, { ended = false } = {}) {
  if (!validHealth(h) || (ended && !hasPeak(h))) return null;
  if (ended) return { level: h.level, title: `会议体检：已结束 · 本场最高多占 ${mem(h.peak.memMb)}（点开看小结）` };
  return { level: h.level, title: `会议体检：${LEVELS[h.level]}${h.reason ? ' · ' + h.reason : ''}（点开看详情）` };
}

// 峰值和结论合成一行：有峰值写峰值（时间、多占多少、当时整机内存、主要来自哪一项）；没有峰值才用后台的结论句。
function peakLine(h) {
  const p = h.peak;
  if (!hasPeak(h)) return h.summary ? `<p class="meeting-health-summary">${esc(h.summary)}</p>` : '';
  return `<p class="meeting-health-peak">本场峰值${p.at ? ' ' + clock(p.at) : ''}：多占 ${mem(p.memMb)}${num(p.sysMemUsedPct) !== null ? `，当时整机内存 ${pct(p.sysMemUsedPct)}` : ''}${p.topLabel ? `，主要来自${esc(p.topLabel)}` : ''}</p>`;
}
const partRow = p => `<tr><th scope="row">${esc(p.label)}</th><td>${mem(p.memMb)}</td><td>${cores(p.cpuCores)}</td><td>${esc(p.note || '')}</td></tr>`;
const partsTable = rows => rows ? `<table class="meeting-health-parts"><thead><tr><th>部分</th><th>内存</th><th>CPU</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table>` : '';

// companion：{ text, sub } 会议伴侣此刻的状态（准备中、整理中、排队、重试……），放面板顶部。
// ended：会议已结束，只给本场峰值小结（不出现一片「—」，不写「每 10 秒更新」，不给会中的下一步）。
function healthPanelHtml(h, { companion, ended = false } = {}) {
  if (!validHealth(h)) return '';
  const head = companion?.text ? `<div class="meeting-health-companion"><b>会议伴侣</b><span>${esc(companion.text)}</span>${companion.sub ? `<small>${esc(companion.sub)}</small>` : ''}</div>` : '';
  if (ended) {
    if (!hasPeak(h)) return '';
    const rows = (h.parts || []).filter(p => p && p.label && (num(p.memMb) !== null || num(p.cpuCores) !== null)).map(partRow).join('');
    return `${head}<div class="meeting-health-level" data-level="${h.level}"><i></i><b>本场峰值小结</b><span>会议已结束</span></div>`
      + peakLine(h) + partsTable(rows) + '<small class="meeting-health-at">会议已结束，不再刷新</small>';
  }
  const s = h.system || {}, m = h.meeting || {}, free = freeGb(s), step = nextStep(h);
  const parts = (h.parts || []).filter(p => p && p.label).map(partRow).join('');
  return `${head}<div class="meeting-health-level" data-level="${h.level}"><i></i><b>${LEVELS[h.level]}</b><span>${esc(h.reason || '')}</span></div>`
    + `<dl class="meeting-health-facts"><div><dt>整机内存</dt><dd>已用 ${pct(s.memUsedPct)}<small>剩余 ${free === null ? '—' : free.toFixed(1) + ' GB'}${num(s.memTotalGb) !== null ? ` / 共 ${Math.round(s.memTotalGb)} GB` : ''}</small></dd></div>`
    + `<div><dt>整机 CPU</dt><dd>${pct(s.cpuPct)}</dd></div><div><dt>这场会多背了</dt><dd>${mem(m.memMb)}<small>${cores(m.cpuCores)}</small></dd></div></dl>`
    + partsTable(parts) + peakLine(h)
    + (step ? `<p class="meeting-health-next">${esc(step)}</p>` : '')
    + (h.at ? `<small class="meeting-health-at">${clock(h.at)} 采样 · 每 10 秒更新</small>` : '');
}

module.exports = { LEVELS, validHealth, healthDot, healthPanelHtml, nextStep, topPart, freeGb, mem, cores };
