'use strict';

//   在跑：蓝色呼吸点 + 这一轮计时「● 3:20」，每秒走字（超过一小时写「1h05」）；
//   等你：琥珀色「等你」；出错：红色「!」，悬停看原因；
//   其余（空闲 / 休眠 / 答完未读）返回 ''，调用方照旧画「3m」相对时间。
// 计时只放 data-since，由 tickSidebarClocks 每秒改那几个文字节点，不触发整栏重画。

function pad2(n) { return String(n).padStart(2, '0'); }

// 一小时内「3:20」，超过一小时「1h05」（槽宽放不下 1:05:00）。
function compactDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 3600) return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
  return `${Math.floor(total / 3600)}h${pad2(Math.floor(total / 60) % 60)}`;
}

function clockOf(at) {
  const d = new Date(Number(at) || 0);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 槽的 HTML；不换样时返回 ''。
 * state: 'error' | 'wait' | 'run' | 其他；since：这一轮开始时间（在跑时用，可缺）；tip：悬停说明。
 */
function slotHtml({ state, since = 0, at = 0, resuming = false, tip = '', now = Date.now(), escapeHtml = value => String(value) } = {}) {
  const esc = escapeHtml;
  if (state === 'error') {
    const text = tip ? `出错 · ${tip}` : '出错';
    return `<span class="sl-time sl-state" data-slot="err" title="${esc(text)}" aria-label="${esc(text)}">!</span>`;
  }
  if (state === 'wait') {
    const text = tip || '等你回应';
    return `<span class="sl-time sl-state" data-slot="wait" title="${esc(text)}" aria-label="${esc(text)}">等你</span>`;
  }
  if (state === 'decide-reply') {
    const text = tip || '等你定';
    return `<span class="sl-time sl-state" data-slot="decide-reply" title="${esc(text)}" aria-label="${esc(text)}">等你定</span>`;
  }
  if (state === 'bg') {
    const start = Math.floor(Number(since));
    const valid = Number.isFinite(start) && start > 0 && start <= now + 60000;
    const sec = valid ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
    const label = !valid || sec < 60 ? '等后台' : sec < 3600 ? `${Math.floor(sec / 60)}分` : `${Math.floor(sec / 3600)}h${pad2(Math.floor((sec % 3600) / 60))}`;
    const text = tip ? `等后台 · ${tip}` : '等后台任务';
    return `<span class="sl-time sl-state" data-slot="bg" title="${esc(text)}" aria-label="${esc(text)}">${esc(label)}</span>`;
  }
  if (state === 'timer') {
    const target = Math.floor(Number(at));
    const label = Number.isFinite(target) && target > 0 ? `${clockOf(target)}醒` : '定时';
    const text = tip ? `定时 · ${tip}` : '定时待唤醒';
    return `<span class="sl-time sl-state" data-slot="timer" title="${esc(text)}" aria-label="${esc(text)}">${esc(label)}</span>`;
  }
  if (state === 'rate') return `<span class="sl-time sl-state" data-slot="quota" title="${esc(tip || '等限流')}">等限流</span>`;
  if (state === 'quota') {
    const target = Math.floor(Number(at));
    const label = resuming ? '续跑中' : Number.isFinite(target) && target > 0 ? `${clockOf(target)}续` : '等额度';
    const text = tip ? `等额度 · ${tip}` : '等额度恢复';
    return `<span class="sl-time sl-state" data-slot="quota" title="${esc(text)}" aria-label="${esc(text)}">${esc(label)}</span>`;
  }
  if (state === 'run') {
    // 取整保证 data-since 是纯数字；开工时间比本轮时钟晚一点（同一轮渲染里先后取时）照样画计时，差值按 0:00 算。
    const start = Math.floor(Number(since));
    const valid = Number.isFinite(start) && start > 0 && start <= now + 60000;
    const base = tip || '运行中';
    const text = valid ? `${base} · 这一轮 ${clockOf(start)} 开始` : base;
    return `<span class="sl-time sl-state" data-slot="run" title="${esc(text)}" aria-label="${esc(text)}">`
      + '<i class="sl-state-dot" aria-hidden="true"></i>'
      + (valid ? `<span class="sl-clock" data-since="${start}">${esc(compactDuration(now - start))}</span>` : '')
      + '</span>';
  }
  return '';
}

// 每秒只改计时的文字节点；返回是否改过。
function tickSidebarClocks(root, now = Date.now()) {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  let changed = false;
  for (const el of root.querySelectorAll('.sl-clock[data-since]')) {
    const text = compactDuration(now - Number(el.dataset.since));
    if (el.textContent === text) continue;
    const node = el.firstChild;
    if (node && node.nodeType === 3 && !node.nextSibling) node.nodeValue = text; else el.textContent = text;
    changed = true;
  }
  return changed;
}

// 整栏缓存比对用：去掉会被计时器原地改的计时文字。
const CLOCK_RE = /(<span class="sl-clock" data-since="\d+">)[^<]*(<\/span>)/g;
function stripSidebarClocks(html) {
  return String(html || '').replace(CLOCK_RE, '$1$2');
}

module.exports = { compactDuration, clockOf, slotHtml, tickSidebarClocks, stripSidebarClocks };
