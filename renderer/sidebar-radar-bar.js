'use strict';
// 「在跑 / 后台 / 等你 / 待读 / 出错」一排小胶囊，点一下侧栏只列这一类会话，再点一下回到全部。
// 归类沿用侧栏现有判断（core/session-sidebar-state 的 classify(item).state：error / run / bg / wait / unread / timer / quota / dorm / idle）。
// 「等你」合并计入审批/提问与回复三档里的「等你定」；「出错」仅计真故障（自愈额度与瞬断不计）；0 时自动隐藏。

const RADAR_BUCKETS = [
  { key: 'run', label: '在跑', tip: '正在思考、运行工具或输出的会话' },
  { key: 'bg', label: '后台', tip: '前台已答完、后台任务仍在跑的会话' },
  { key: 'wait', label: '等你', tip: '等你批准、回答或拍板的会话' },
  { key: 'unread', label: '待读', tip: '已经答完、你还没看的会话' },
  { key: 'error', label: '出错', tip: '运行异常、连接断开或上轮未完成的会话' },
];

function bucketOfState(state) {
  if (state === 'error') return 'error';
  if (state === 'wait' || state === 'decide') return 'wait';
  if (state === 'bg') return 'bg';
  if (state === 'run' || state === 'start') return 'run';
  if (state === 'unread') return 'unread';
  return null;
}

// 计数：按 classify(item) 给出的 state 数，群聊条目不计（群聊成员是普通会话，照常计）。
function radarCounts(items, stateOf) {
  const counts = { run: 0, bg: 0, wait: 0, unread: 0, error: 0 };
  for (const item of items || []) {
    if (!item || item._isMeeting) continue;
    const bucket = bucketOfState(stateOf(item));
    if (bucket) counts[bucket] += 1;
  }
  return counts;
}

// glyph(key)：会话栏 S2 给每格配状态图形（renderer/sidebar-s2.js），有它时排成「图形 名称 数字」。
// hideZero（2026-12-10 极简）：数为 0 且没被按下的格子不画；全是 0 时返回空串，调用方把整条藏起来。
// chips（2026-12-10 Opus B，2026-12-22 移植）：彩色小胶囊「在跑 N / 后台 N / 等你 N / 出错 N」，0 时自动隐藏，不画「待读」（新回复看行尾蓝点）。
function radarChipsHtml(counts, active, { escapeHtml } = {}) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  return RADAR_BUCKETS.filter(b => b.key !== 'unread').map(b => {
    const n = Number(counts && counts[b.key]) || 0;
    const on = active === b.key;
    if (!n && !on) return '';
    const tip = on ? `正在只看「${b.label}」，再点一下看全部` : `${b.tip}；点一下只看这 ${n} 个`;
    const icon = b.key === 'run'
      ? '<i class="s2-spin" aria-hidden="true"></i>'
      : b.key === 'bg'
        ? '<i class="s2-ring" aria-hidden="true"></i>'
        : '';
    return `<button type="button" class="sidebar-radar-chip s2-chip" data-radar-filter="${b.key}" data-count="${n}" aria-pressed="${on}" title="${esc(tip)}">`
      + icon + `<span>${esc(b.label)}</span><b>${n}</b></button>`;
  }).join('');
}

function radarBarHtml(counts, active, { escapeHtml, glyph = null, hideZero = false } = {}) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  return RADAR_BUCKETS.map(b => {
    const n = Number(counts && counts[b.key]) || 0;
    const on = active === b.key;
    if ((hideZero || b.key === 'bg') && !n && !on) return '';
    const tip = on ? `正在只看「${b.label}」，再点一下看全部` : `${b.tip}；点一下只看这 ${n} 个`;
    return `<button type="button" class="sidebar-radar-chip" data-radar-filter="${b.key}" data-count="${n}" aria-pressed="${on}"`
      + ` title="${esc(tip)}">${typeof glyph === 'function' ? `${glyph(b.key) || ''}<span>${esc(b.label)}</span><b>${n}</b>` : `<b>${n}</b><span>${esc(b.label)}</span>`}</button>`;
  }).join('');
}

function radarLabel(key) {
  return (RADAR_BUCKETS.find(b => b.key === key) || {}).label || '';
}

module.exports = { radarChipsHtml, RADAR_BUCKETS, bucketOfState, radarCounts, radarBarHtml, radarLabel };
