'use strict';
// 会话栏 S2「单行极简 + 悬停展开」（2026-12-09 用户选定的会话栏方案 S2）。
//   每个会话一行 28px：[折叠键][状态图形][标题 + 标签][未读条数][后端 logo][时间槽]。
//   状态只说一次：行首图形（图形 + 颜色双编码，色弱也分得清），右侧时间槽给「!」「等你」或本轮计时。
//   五态（工作 / 等待 / 决策 / 卡住 / 完结）+ 空闲，另有唤醒中 / 休眠 / 状态未知；「新回复」不算状态，用加粗 + 红色条数表示。
//   悬停 0.3 秒在这一行正下方浮出进展一句话（浮层挂在 body 上，不盖住这一行本身、不推开下面的行，列表不重排）；选中的行原地多一行进展。
// 这里只放纯函数和交互控制器；行的拼装仍在 renderer/session-list-renderer.js（appendItem）。

const PREF_KEY = 'hubSidebarS2';

const STATES = {
  work: { name: '工作', tip: '正在干活（右侧是这一轮的计时）' },
  wait: { name: '等待', tip: '在等下级成员或外部作业，正常' },
  bg: { name: '等后台', tip: '前台已答完，后台任务仍在跑，跑完会自动继续' },
  timer: { name: '定时', tip: '已排定定时唤醒，到点会自动继续' },
  quota: { name: '等额度', tip: '额度受限，到点或换号后会自动继续' },
  decide: { name: '决策', tip: '等你拍板或回应（右侧「等你」或「等你定」）' },
  stuck: { name: '卡住', tip: '卡住或出错（右侧「!」，悬停看原因）' },
  done: { name: '完结', tip: '这件事已完成' },
  idle: { name: '空闲', tip: '空闲' },
  wake: { name: '唤醒中', tip: '正在唤醒原生 CLI 与历史上下文' },
  dorm: { name: '休眠', tip: '休眠中，点开唤醒' },
  unknown: { name: '状态未知', tip: '暂时拿不到运行状态' },
};
// 越小越要紧：折叠的负责人行尾、目录头用它挑「最要紧的一个」。
const RANK = { stuck: 0, decide: 1, work: 2, wake: 3, bg: 4, quota: 5, wait: 6, timer: 7, unknown: 8, done: 9, idle: 10, dorm: 11 };
const PROGRESS_ONGOING = new Set(['ok', 'risk', 'stale']);

function isEnabled(storage) {
  try { return storage?.getItem?.(PREF_KEY) !== 'off'; } catch { return true; }
}

/**
 * 把现有的运行状态（侧栏 dotCls：run / start / wait / bg / quota / timer / error / unread / dorm / idle / unknown）和进展卡状态
 * （progress-view.js statusOf：ok / risk / stuck / done / decide / stale / unknown）合成一个 S2 状态。
 * 顺序就是优先级：出错 > 等你 / 待定 / 等你定 > 唤醒 > 在跑 > 等后台 > 等额度 > 休眠 > 进展卡卡住 > 定时 > 未知 > 完结 > 成员在跑 > 空闲。
 */
function stateOf({ dot = 'idle', progress = '', dormant = false, membersBusy = false, replyLevel = null } = {}) {
  if (dot === 'error') return 'stuck';
  if (dot === 'wait' || progress === 'decide' || replyLevel === 'decide') return 'decide';
  if (dot === 'start') return 'wake';
  if (dot === 'run') return 'work';
  if (dot === 'bg') return 'bg';
  if (dot === 'quota') return 'quota';
  if (dormant || dot === 'dorm') return 'dorm';
  if (progress === 'stuck') return 'stuck';
  if (dot === 'timer') return 'timer';
  if (dot === 'unknown') return 'unknown';
  if (progress === 'done') return 'done';
  if (membersBusy) return 'wait';
  if (PROGRESS_ONGOING.has(progress)) return 'wait';
  return 'idle';
}

function worst(states) {
  let best = null;
  for (const s of states || []) if (STATES[s] && (best === null || RANK[s] < RANK[best])) best = s;
  return best || 'idle';
}

const defaultEsc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function glyphHtml(state, { tip = '', escapeHtml = defaultEsc, small = false } = {}) {
  const def = STATES[state] || STATES.idle;
  const key = STATES[state] ? state : 'idle';
  const text = tip ? `${def.name} · ${String(tip).slice(0, 80)}` : def.name;
  // 图形由 CSS 遮罩画（styles/sidebar-s2.css），这里只给一个空元素，几百行时解析与比对都便宜。
  return `<i class="s2-st${small ? ' s2-st-sm' : ''}" data-s2="${key}" role="img" title="${escapeHtml(text)}" aria-label="${escapeHtml(def.name)}"></i>`;
}

// 未读：有条数写红色数字（只有这里用红色），没条数但有新回复给一个品牌色小点。
function unreadHtml(count, hasNew, { escapeHtml = defaultEsc } = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const tip = `${n} 条未读`;
  if (n > 0) return `<span class="s2-un" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">${n > 99 ? '99+' : n}</span>`;
  return hasNew ? '<span class="s2-nd" title="有新回复" aria-label="有新回复"></span>' : '';
}

// 负责人 / 群聊折叠后行尾的「最要紧的状态」：不展开也知道子树里有没有卡住的。
// 2026-12-10 极简：不再写「+N」（折叠键和成员 logo 已说明下面有人，人数在悬停里）；子树全是常态时什么都不画。
function aggHtml(count, state, { escapeHtml = defaultEsc } = {}) {
  if (!count || !(RANK[state] <= RANK.wait)) return '';
  const def = STATES[state] || STATES.idle;
  const tip = `${count} 个成员已收起；最要紧：${def.name}`;
  return `<span class="s2-agg" title="${escapeHtml(tip)}">${glyphHtml(state, { escapeHtml, small: true })}</span>`;
}

// ---------- 2026-12-10 Opus B「单行精致」：行尾时间槽、选中行一句进展、目录头例外说明 ----------
// 行尾只说一件事：有例外写例外（计时 / 等后台 / 定时 / 等额度 / 等你 / 等你定 / 待定 / 出错 / 卡住 / 已离队），没有就写中文相对时间；
// 有新回复（有结论）时蓝点 + 蓝色加粗时间，刚完成（进展卡写完结）绿勾 + 时间。计时节点沿用 .sl-clock[data-since]，每秒原地走字。
const SLOT_WORDS = { wait: '等你', decide: '待定', 'decide-reply': '等你定', err: '出错', stuck: '卡住', left: '已离队', wake: '唤醒中' };
const TIMER_ICO_SVG = '<svg class="s2-ico" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="4.5"/><path d="M6 3.5V6l1.7 1.1"/></svg>';
const QUOTA_ICO_SVG = '<svg class="s2-ico" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 1.8h6M3 10.2h6M3.8 1.8c0 2.2 2.2 2.8 2.2 4.2s-2.2 2-2.2 4.2M8.2 1.8c0 2.2-2.2 2.8-2.2 4.2s2.2 2 2.2 4.2"/></svg>';

function bgElapsedLabel(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return '等后台';
  if (sec < 3600) return `${Math.floor(sec / 60)}分`;
  const h = Math.floor(sec / 3600);
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  return `${h}h${m}`;
}

function slotB({ kind = '', since = 0, at = 0, resuming = false, now = Date.now(), timeText = '', timeTip = '', tip = '', unread = false, done = false, escapeHtml = defaultEsc } = {}) {
  const esc = escapeHtml;
  const t = tip || timeTip;
  if (kind === 'run') {
    const start = Math.floor(Number(since));
    const valid = Number.isFinite(start) && start > 0 && start <= now + 60000;
    const clock = valid ? require('./sidebar-time-slot').compactDuration(now - start) : '';
    // 拿不到开工时间（如负责人收起、成员在跑但没报时间）就写「在跑」，不留一个孤零零的转圈。
    return `<span class="sl-time s2-slot" data-slot="run" title="${esc(t || '运行中')}"><i class="s2-spin" aria-hidden="true"></i>`
      + (valid ? `<span class="sl-clock" data-since="${start}">${esc(clock)}</span>` : '<b>在跑</b>') + '</span>';
  }
  if (kind === 'bg') {
    const start = Math.floor(Number(since));
    const valid = Number.isFinite(start) && start > 0 && start <= now + 60000;
    const label = valid ? bgElapsedLabel(now - start) : '等后台';
    return `<span class="sl-time s2-slot" data-slot="bg" title="${esc(t || '等后台任务')}"><i class="s2-ring" aria-hidden="true"></i><span>${esc(label)}</span></span>`;
  }
  if (kind === 'timer') {
    const target = Math.floor(Number(at));
    const valid = Number.isFinite(target) && target > 0;
    const label = valid ? `${require('./sidebar-time-slot').clockOf(target)}醒` : '定时';
    return `<span class="sl-time s2-slot" data-slot="timer" title="${esc(t || '定时待唤醒')}">${TIMER_ICO_SVG}<span>${esc(label)}</span></span>`;
  }
  if (kind === 'rate') return `<span class="sl-time s2-slot" data-slot="quota" title="${esc(t || '等限流')}">${QUOTA_ICO_SVG}<span>等限流</span></span>`;
  if (kind === 'quota') {
    const target = Math.floor(Number(at));
    const valid = Number.isFinite(target) && target > 0;
    const label = resuming ? '续跑中' : valid ? `${require('./sidebar-time-slot').clockOf(target)}续` : '等额度';
    return `<span class="sl-time s2-slot" data-slot="quota" title="${esc(t || '等额度恢复')}">${QUOTA_ICO_SVG}<span>${esc(label)}</span></span>`;
  }
  if (SLOT_WORDS[kind]) return `<span class="sl-time s2-slot" data-slot="${kind}" title="${esc(t || SLOT_WORDS[kind])}">${kind === 'wake' ? '<i class="s2-spin" aria-hidden="true"></i>' : ''}<b>${SLOT_WORDS[kind]}</b></span>`;
  if (unread) return `<span class="sl-time s2-slot" data-slot="unread" title="${esc(t || '有新回复')}"><i class="s2-ud" aria-hidden="true"></i>${esc(timeText)}</span>`;
  if (done) return `<span class="sl-time s2-slot" data-slot="done" title="${esc(t || '已完成')}"><svg class="s2-ok" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.6l4.5-5"/></svg>${esc(timeText)}</span>`;
  return `<span class="sl-time s2-slot" title="${esc(t)}">${esc(timeText)}</span>`;
}

// 选中行名字下面的一句进展（只此一行）：等什么 / 出错原因 / 等后台 / 定时 / 等额度 / 进展卡一句话；群聊、负责人前面带人数。没有内容就不展开。
function progressLineB(info, { escapeHtml = defaultEsc } = {}) {
  if (!info) return '';
  const actMap = { bg: '等后台：', timer: '定时：', quota: '等额度：' };
  const lead = info.ask ? ['等你：', info.ask, 'wait']
    : info.warn && (info.state === 'stuck') ? ['出错：', info.warn, 'err']
    : info.decideReply && info.line ? ['等你定：', info.line, 'wait']
    : info.activityKind && info.activityLabel ? [actMap[info.activityKind] || '', info.activityLabel, info.activityKind]
    : info.state === 'decide' && info.line ? [info.prefix === '在等：' ? '等你：' : '待你定：', info.line, 'wait']
    : null;
  const body = lead ? `<b class="s2-pgk" data-k="${lead[2]}">${escapeHtml(lead[0])}</b><span data-i18n-skip>${escapeHtml(String(lead[1]).slice(0, 160))}</span>`
    : info.line ? `${info.ghost ? '<span class="s2-ghost">［代写］</span>' : ''}<span data-i18n-skip>${escapeHtml(String(info.line).slice(0, 160))}</span>` : '';
  const who = info.who ? `<span>${escapeHtml(info.who)}</span>${body ? '<span class="s2-dot">·</span>' : ''}` : '';
  if (!who && !body) return '';
  return `<div class="s2-pgb">${who}${body}</div>`;
}

// 目录头右侧：有例外才写（出错 > 等你 > 在跑 > 等后台，只写最要紧的一类），折叠后没有例外写「共 N 个」。
function folderNoteB(states, { collapsed = false, total = 0, escapeHtml = defaultEsc } = {}) {
  let err = 0, wait = 0, run = 0, bg = 0;
  for (const s of states || []) {
    if (s === 'stuck') err += 1;
    else if (s === 'decide') wait += 1;
    else if (s === 'work' || s === 'wake') run += 1;
    else if (s === 'bg') bg += 1;
  }
  const one = err ? ['err', `${err} 个出错`] : wait ? ['wait', `${wait} 个等你`] : run ? ['run', `${run} 个在跑`] : bg ? ['bg', `${bg} 个等后台`] : null;
  if (one) return `<span class="s2-fnote" data-k="${one[0]}">${escapeHtml(one[1])}</span>`;
  return collapsed && total ? `<span class="s2-fnote">${escapeHtml(`共 ${total} 个`)}</span>` : '';
}

// 只有负责人 / 群聊有折叠键；其余行不放空槽。经典风格下折叠键浮在图标位上、悬停或键盘聚焦才显示，不再为它留一整列空白（2026-12-16）。
function caretHtml(buttonHtml) {
  return buttonHtml ? `<span class="s2-car">${buttonHtml}</span>` : '';
}

// 收起的负责人 / 群聊：标题后写淡色「+N」，平时不悬停也看得出下面藏了几个成员（折叠键不再常显后补的常驻提示）。
function moreHtml(hidden, { escapeHtml = defaultEsc } = {}) {
  const n = Math.floor(Number(hidden) || 0);
  if (n <= 0) return '';
  const tip = `${n} 个成员已收起`;
  return `<span class="s2-more" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">+${n}</span>`;
}

function stateName(state) { return (STATES[state] || STATES.idle).name; }

// 选中行原地展开、悬停浮层共用的第二行：进展一句话 + 「状态 · 身份/型号」。
function detailLineHtml(info, { escapeHtml = defaultEsc, actionsHtml = '' } = {}) {
  if (!info) return '';
  // 进展正文、待拍板的问题、会话名、型号是用户 / AI 的原文，标 data-i18n-skip 不让英文界面去改写；固定前缀照常翻译。
  // 2026-12-10 极简：没有进展卡就不写「未写进展卡」这一行（没有信息量）。
  const line = info.line ? `${info.ghost ? '<span class="s2-ghost">［代写］</span>' : ''}${info.prefix ? `<span class="s2-muted">${escapeHtml(info.prefix)}</span>` : ''}<span data-i18n-skip>${escapeHtml(info.line)}</span>` : '';
  const ask = info.ask && info.ask !== info.line ? `<div class="s2-ask"><span>等你拍板：</span><span data-i18n-skip>${escapeHtml(info.ask)}</span></div>` : '';
  // 告警是 Hub 自己生成的提示文字（如「上轮未完成：…」），照常翻译。
  const warn = info.warn ? `<div class="s2-warn">${escapeHtml(String(info.warn).slice(0, 160))}</div>` : '';
  // 等待状态或自愈原因（不亮红点，只在悬停里告知用户原因）。
  const actPrefix = { bg: '等后台：', timer: '定时：', quota: '等额度：' }[info.activityKind] || '';
  const actHtml = info.activityLabel ? `<div class="s2-heal" data-k="${escapeHtml(info.activityKind || '')}"><span>${escapeHtml(actPrefix)}</span><span data-i18n-skip>${escapeHtml(String(info.activityLabel).slice(0, 160))}</span></div>` : '';
  const healHtml = !actHtml && info.selfHealNote ? `<div class="s2-heal">${escapeHtml(String(info.selfHealNote).slice(0, 160))}</div>` : '';
  // 多级负责人树：五态 · 细分原因 · 等确认超时 · 一句话现状（一句话是原文，不翻译）。
  const t = info.tree;
  const tree = t ? '<div class="s2-tree">' + [t.state, t.detail, t.note].filter(Boolean).map(x => `<span>${escapeHtml(x)}</span>`).join('<span class="s2-dot">·</span>')
    + (t.line ? `<span class="s2-dot">·</span><span data-i18n-skip>${escapeHtml(String(t.line).slice(0, 120))}</span>` : '') + '</div>' : '';
  // 角色（「成员 m1」「负责人 · 3 名成员」）各占一个节点才能整段命中词典；型号是原文不翻。
  const parts = [
    info.role ? `<span>${escapeHtml(info.role)}</span>${info.roleNote ? `<span>${escapeHtml(info.roleNote)}</span>` : ''}` : '',
    info.model ? `<span data-i18n-skip>${escapeHtml(info.model)}</span>` : '',
    // 账号说明是 Hub 自己的句式「账号 {0}（{1}）」，英文界面要能翻，不加 data-i18n-skip（复审 P2）。
    info.account ? `<span>${escapeHtml(info.account)}</span>` : '',
    info.when ? `<span>${escapeHtml(info.when)}</span>` : '',
  ].filter(Boolean);
  const meta = parts.length ? '<span class="s2-meta"><span class="s2-dot">·</span>' + parts.join('<span class="s2-dot">·</span>') + '</span>' : '';
  // 常态（空闲 / 休眠）不写状态名，只有例外状态才值得写出来；元信息前也就不再需要分隔点。
  const quiet = !info.state || info.state === 'idle' || info.state === 'dorm';
  const stn = quiet ? '' : `<b class="s2-stn" data-s2="${escapeHtml(info.state)}">${escapeHtml(stateName(info.state))}</b>`;
  const metaHtml = quiet ? meta.replace('<span class="s2-meta"><span class="s2-dot">·</span>', '<span class="s2-meta">') : meta;
  return `<div class="s2-l2">${line ? `<div class="s2-pg">${line}</div>` : ''}${ask}${warn}${actHtml}${healHtml}${tree}<div class="s2-mt">${stn}${metaHtml}${actionsHtml}</div></div>`;
}

/**
 * 悬停浮层 + 多选 + 左右键折叠。全部挂在列表容器上（列表节点会被原地复用，事件统一委托）。
 * getInfo(id) 取这一行的进展信息（渲染时记下的）；openMenu(id, x, y) 打开现有右键菜单。
 * 浮层贴在这一行的正下方（下面放不下就贴在正上方），从不盖住这一行本身：折叠键、群聊成员 logo、
 * Ctrl+点击多选、拖拽起手都还落在原来的行上（S2 审查 P0-2）。浮层出现后这一行不再弹全局悬停卡，
 * 两张卡不叠在一起抢鼠标（P0-1）；标题全文、告警原因改由浮层给出。
 */
// withPeek / keys（2026-12-10，Issue #89 批量删除与归档）：关掉 S2 时只装 Ctrl+点击多选与 Esc 清除，不装悬停浮层和 ←→ 折叠，
// 原版侧栏除了多选之外行为不变。
function installSidebarS2({ document: doc = globalThis.document, listEl, getInfo = () => null, openMenu = () => {},
  onMultiChange = () => {}, onToggle = () => false, hoverDelay = 300, withPeek = true, keys = true,
  // onReject(text)：点了不能进多选的行（群聊）时的轻提示；isBusy()：批量删除 / 归档进行中，Esc 不清多选。
  onReject = () => {}, isBusy = () => false } = {}) {
  if (!doc || !listEl) return null;
  const win = doc.defaultView || globalThis;
  const multi = new Set();
  let peek = null, timer = null, hoverId = null, hoverRow = null, quietRow = null, hoverTop = 0;
  let peekMarkup = '';
  const tipCard = () => doc.__hubTooltip?.element || doc.getElementById?.('hub-tip') || null;
  const inTip = node => { const card = tipCard(); return !!(card && node && card.contains?.(node)); };

  function ensurePeek() {
    if (peek && peek.isConnected) return peek;
    peek = doc.createElement('div');
    peek.className = 's2-peek'; peek.id = 'sidebar-s2-peek'; peek.hidden = true;
    peek.setAttribute('role', 'tooltip');
    doc.body.appendChild(peek);
    // 只有回到这一行本身（或移进悬停卡）才保留；移到别的行由列表的 mouseover 接手，移到目录头、工具行、留白都收起（复审 r2 P1-1）。
    peek.addEventListener('mouseleave', event => { const to = event.relatedTarget; if ((hoverRow && hoverRow.contains(to)) || inTip(to)) return; hidePeek('peek-leave'); });
    // 浮层是这一行的延伸：点它等于点这一行，Ctrl+点击等于在这一行上多选；右键同样是这一行的菜单。
    peek.addEventListener('click', event => {
      const id = peek.dataset.id; if (!id) return;
      event.preventDefault(); event.stopPropagation();
      const row = rowById(id);
      const menuBtn = event.target?.closest?.('[data-s2-act="menu"]');
      // 先量按钮位置再收起浮层：收起后按钮 display:none，量出来恒为 (0, 0)（P0-1）。
      const r = menuBtn ? menuBtn.getBoundingClientRect() : null;
      hidePeek('peek-click');
      if (menuBtn) { openMenu(id, r.left, r.bottom + 4); return; }
      if ((event.ctrlKey || event.metaKey || event.shiftKey) && row?.dataset?.sessionId) {
        if (selectable(row)) { if (event.shiftKey) rangeMulti(row); else toggleMulti(row); }
        return;
      }
      if (row) { row.focus?.({ preventScroll: true }); row.click(); }
    });
    peek.addEventListener('contextmenu', event => {
      const id = peek.dataset.id; if (!id) return;
      event.preventDefault(); hidePeek('peek-menu'); openMenu(id, event.clientX, event.clientY);
    });
    return peek;
  }
  const rowId = row => row?.dataset?.sessionId || row?.dataset?.meetingId || '';
  // 「助理」页签（.sidebar-bg-section）里有同一会话的隐藏副本（0×0），只认看得见的那一行（复审 r2 P1-2）。
  const rowById = id => [...listEl.querySelectorAll('.session-item')].find(r => rowId(r) === id && (!r.getClientRects || r.getClientRects().length > 0)) || null;

  function quiet(row) {
    if (quietRow && quietRow !== row) quietRow.removeAttribute('data-no-hub-tip');
    quietRow = row || null;
    if (quietRow) quietRow.setAttribute('data-no-hub-tip', '');
  }
  function hidePeek(reason = '') {
    if (peek && !peek.hidden) peek.dataset.lastHide = typeof reason === 'string' ? reason : reason?.type || '';
    if (timer) { win.clearTimeout(timer); timer = null; }
    hoverId = null; hoverRow = null; peekMarkup = ''; quiet(null);
    if (peek) { peek.hidden = true; peek.classList.remove('show'); delete peek.dataset.id; }
  }
  function showPeek(row, refresh = false) {
    const id = rowId(row);
    if (!id || !row.isConnected) return;
    const info = getInfo(id);
    if (!info) return;
    const p = ensurePeek();
    // 标题被省略号截断时，浮层第一行给全文。
    const titleEl = row.querySelector('.sl-title');
    const full = info.title && titleEl && titleEl.scrollWidth > titleEl.clientWidth + 1 ? `<div class="s2-peek-title" data-i18n-skip>${defaultEsc(info.title)}</div>` : '';
    const urgent = info.state === 'decide' || info.state === 'stuck';
    const markup = full + detailLineHtml(info, { actionsHtml: `<span class="s2-sp"></span><button type="button" class="s2-act${urgent ? ' primary' : ''}" data-s2-act="open">${urgent ? '去处理' : '打开'}</button><button type="button" class="s2-act" data-s2-act="menu" aria-label="更多操作（同右键菜单）">⋯</button>` });
    if (refresh && markup === peekMarkup) return;
    p.innerHTML = markup;
    peekMarkup = markup;
    p.dataset.id = id;
    // 这一行和浮层上不再弹全局悬停卡（浮层已经给了全文和原因），已经弹出来的收掉。
    quiet(row);
    const tip = doc.__hubTooltip;
    if (tip?.anchor && row.contains(tip.anchor)) tip.hide?.();
    const r = row.getBoundingClientRect(), box = listEl.getBoundingClientRect();
    p.style.left = r.left + 'px'; p.style.width = r.width + 'px'; p.style.top = r.bottom + 'px'; p.dataset.rowTop = String(r.top);
    p.hidden = false;
    // 下面放不下就贴在这一行正上方，仍不盖住这一行。
    const h = p.offsetHeight;
    if (r.bottom + h > box.bottom - 2 && r.top - h >= box.top + 2) { p.style.top = (r.top - h) + 'px'; p.dataset.side = 'top'; } else p.dataset.side = 'bottom';
    p.classList.add('show');
  }
  if (withPeek) {
  listEl.addEventListener('mouseover', event => {
    const row = event.target?.closest?.('.session-item');
    if (!row || !listEl.contains(row)) {
      // 移到目录头、工具行、留白：收起浮层并取消没到点的悬停计时（复审 r2 P1-1）。
      // 但后台重绘替换节点时，浏览器会对列表容器补发一次 mouseover，指针其实还停在这一行上：
      // 稍等一拍用 :hover 核实指针确实离开了这一行和浮层，才收起（一次性计时，不常驻）。
      if (!hoverId && !timer) return;
      const at = hoverId;
      win.setTimeout(() => {
        if (hoverId !== at) return;
        const cur = at ? rowById(at) : null;
        if (cur && cur.matches?.(':hover')) { hoverRow = cur; return; }
        if (peek && !peek.hidden && peek.matches?.(':hover')) return;
        hidePeek('over-non-row');
      }, 60);
      return;
    }
    const id = rowId(row);
    if (!id || row.classList.contains('selected') || row.classList.contains('resident-placeholder')) { if (hoverId) hidePeek('over-selected'); return; }
    if (id === hoverId && row === hoverRow) return;
    hidePeek();
    hoverId = id; hoverRow = row; hoverTop = listEl.scrollTop || 0;
    timer = win.setTimeout(() => { timer = null; if (hoverRow === row && !row.matches?.(':active')) showPeek(row); }, hoverDelay);
  });
  listEl.addEventListener('mouseleave', event => {
    const to = event.relatedTarget;
    if ((peek && peek.contains(to)) || inTip(to)) return;
    hidePeek('list-leave');
  });
  // 只有列表真的滚动了才收起：整栏重画会先拆再恢复 scrollTop（session-list-renderer.js 末尾），也会触发一次 scroll，
  // 位置没变就不该把浮层冲掉（否则列表不在顶部时，后台每次重画都会让浮层闪掉）。
  listEl.addEventListener('scroll', () => { if (Math.abs((listEl.scrollTop || 0) - hoverTop) >= 1) hidePeek('scroll'); }, { passive: true });
  for (const type of ['pointerdown', 'contextmenu', 'dragstart', 'wheel']) listEl.addEventListener(type, hidePeek, { passive: true });
  // 列表本身变了尺寸（侧栏收起 / 拖宽 / 切页签）就收起：浮层是按行的位置贴上去的。只在尺寸变化时回调，不常驻。
  if (typeof win.ResizeObserver === 'function') {
    let first = true;
    new win.ResizeObserver(() => { if (first) { first = false; return; } if (peek && !peek.hidden) hidePeek('list-resize'); }).observe(listEl);
  }
  // 侧栏收起 / 展开（#app-container 的 sidebar-collapsed 类）时收起：收起动画期间列表尺寸未必已变。只在类名变化时回调。
  const shell = doc.getElementById?.('app-container');
  if (shell && typeof win.MutationObserver === 'function') {
    new win.MutationObserver(() => { if (peek && !peek.hidden) hidePeek('sidebar-toggle'); }).observe(shell, { attributes: true, attributeFilter: ['class'] });
  }
  // 窗口真的变了尺寸才收起（截图、DevTools 等也会发 resize / blur，不该把浮层冲掉）。
  let winSize = `${win.innerWidth}x${win.innerHeight}`;
  win.addEventListener?.('resize', () => { const now = `${win.innerWidth}x${win.innerHeight}`; if (now !== winSize) { winSize = now; hidePeek(); } });
  }

  // 多选只认看得见的普通会话行：群聊行、「助理」页里的副本、常驻助理占位都不进（批量删除只能删看得见的，审查 P0-1 / P1-5）。
  const selectable = row => !!row?.dataset?.sessionId && !row.classList?.contains?.('resident-placeholder') && !row.closest?.('.sidebar-bg-section')
    && (!row.getClientRects || row.getClientRects().length > 0);
  const rowsAll = sel => [...(listEl.querySelectorAll?.(sel) || [])];
  const visibleIds = () => rowsAll('.session-item[data-session-id]').filter(selectable).map(r => r.dataset.sessionId);
  let anchorId = null;
  let selectMode = false;
  const typing = el => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '') || !!el.closest?.('.xterm, [contenteditable="true"]'));
  const syncSelectModeClass = () => {
    listEl.classList?.toggle?.('s2-select-mode', selectMode);
    listEl.closest?.('#session-sidebar')?.classList?.toggle?.('s2-select-mode', selectMode);
  };
  const paintMulti = () => {
    syncSelectModeClass();
    for (const el of rowsAll('.session-item.s2-multi')) if (!multi.has(el.dataset.sessionId)) el.classList.remove('s2-multi');
    for (const el of rowsAll('.session-item[data-session-id]')) if (multi.has(el.dataset.sessionId)) el.classList.add('s2-multi');
  };
  function toggleMulti(row) {
    const id = rowId(row);
    if (multi.has(id)) multi.delete(id); else multi.add(id);
    anchorId = id;
    row.classList.toggle('s2-multi', multi.has(id));
    takeFocus(row);
    hidePeek();
    onMultiChange([...multi]);
  }
  // Shift+点击：从上次 Ctrl / Shift 点的那一行连选到这一行（按当前看得见的顺序，含两端）。
  function rangeMulti(row) {
    const ids = visibleIds(), b = ids.indexOf(rowId(row));
    if (b < 0) return;
    const a = anchorId && ids.includes(anchorId) ? ids.indexOf(anchorId) : b;
    for (const id of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) multi.add(id);
    if (!anchorId) anchorId = rowId(row);
    takeFocus(row);
    paintMulti(); hidePeek();
    onMultiChange([...multi]);
  }
  // Ctrl / Shift 点侧栏行时捕获阶段拦掉了默认的焦点转移：主动把焦点放到这一行，焦点不再留在输入框或终端里，
  // 之后按 Esc 才清得掉多选（复核 r2 P1-1）；行不可聚焦时至少让输入框 / 终端失焦。
  function takeFocus(row) {
    try { row.focus?.({ preventScroll: true }); } catch { /* 行不可聚焦 */ }
    const active = doc.activeElement;
    if (active && active !== row && typing(active)) { try { active.blur?.(); } catch { /* 忽略 */ } }
  }
  let exitOnClick = null;
  function exitMulti() {
    exitOnClick = null;
    if (!multi.size && !selectMode) return;
    selectMode = false;
    multi.clear(); anchorId = null; paintMulti(); onMultiChange([]);
  }
  function enterSelectMode(initialId = '') {
    selectMode = true;
    exitOnClick = null;
    if (initialId) {
      const row = rowsAll('.session-item[data-session-id]').find(r => r.dataset.sessionId === initialId && selectable(r));
      if (row) { multi.add(initialId); anchorId = initialId; takeFocus(row); }
    }
    hidePeek();
    paintMulti();
    onMultiChange([...multi]);
  }
  // 两种布局的多选都归这里管；负责人树（sidebar-tree-ops.js）看到这个标记就让路，从这里取所选。
  if (listEl.dataset) listEl.dataset.multiOwner = 's2';
  // 行里的折叠键、成员 logo、按钮照常各管各的，不当作「点这一行」。
  const onControl = event => !!event.target?.closest?.('button, [data-action], [data-sub-id], [data-team-toggle], a');
  // Ctrl / Shift +点击多选，或显式多选模式下普通左键点击勾选：在捕获阶段截住，原来的「按下记录、松开切换」不接手。
  const multiTarget = event => {
    if (event.button !== 0) return null;
    if (!(event.ctrlKey || event.metaKey || event.shiftKey || selectMode)) return null;
    if (selectMode && !(event.ctrlKey || event.metaKey || event.shiftKey) && onControl(event)) return null;
    const row = event.target?.closest?.('.session-item');
    return row && listEl.contains(row) ? row : null;
  };
  listEl.addEventListener('pointerdown', event => {
    const row = multiTarget(event);
    if (!row) {
      // 普通单击另一行：照常打开那个会话，并退出多选（和负责人树原来的约定一致）。
      const plain = event.button === 0 && multi.size && !selectMode && event.target?.closest?.('.session-item');
      if (!plain || onControl(event)) return;
      // 按在已选的行上：可能是要把所选整组拖到负责人上（复核 r2 P1-2），先不清；没拖、松手成了点击再退出多选。
      if (multi.has(rowId(plain))) { exitOnClick = rowId(plain); return; }
      exitMulti();
      return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    if (!selectable(row)) {
      if (row.dataset?.meetingId) onReject('群聊不进多选：请在群聊上单独右键操作');
      return;
    }
    if (event.shiftKey) rangeMulti(row); else toggleMulti(row);
  }, true);
  for (const type of ['pointerup', 'click', 'mousedown']) listEl.addEventListener(type, event => {
    if (multiTarget(event)) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (type === 'click' && exitOnClick) {
      const row = event.target?.closest?.('.session-item');
      // 放到这次点击处理完之后再退：当场重画会把正被点的这一行换掉，打开会话的点击就落空了。
      if (row && rowId(row) === exitOnClick && !onControl(event)) (doc.defaultView?.setTimeout || setTimeout)(exitMulti, 0);
      exitOnClick = null;
    }
  }, true);
  // 真拖起来了就不是点击：多选留着给 drop 用。
  listEl.addEventListener('dragstart', () => { exitOnClick = null; }, true);
  // Esc 清掉多选——只在没有更上层的东西要先处理时：弹窗、菜单、图例、负责人树小面板开着，焦点在输入框或终端里，
  // 或批量删除 / 归档正在进行，都不动多选（审查 P1-3）。
  doc.addEventListener?.('keydown', event => {
    if (event.key !== 'Escape' || (!multi.size && !selectMode) || event.defaultPrevented || isBusy()) return;
    if (doc.querySelector?.('dialog[open], #sidebar-s2-menu, #sidebar-s2-legend, .tree-pop') || typing(event.target) || typing(doc.activeElement)) return;
    const cm = doc.getElementById?.('context-menu');
    if (cm && cm.style?.display === 'block') return;
    exitMulti();
  });
  // ←→ 收起 / 展开负责人或群聊（↑↓ Enter 原来就有）。
  if (keys) listEl.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const row = event.target?.closest?.('.session-item');
    if (!row || event.target !== row) return;
    if (onToggle(rowId(row), event.key === 'ArrowRight', row)) { event.preventDefault(); event.stopPropagation(); }
  });

  return {
    hidePeek,
    multi: () => [...multi],
    isMulti: id => multi.has(id),
    isSelectMode: () => selectMode,
    enterSelectMode,
    exitSelectMode: exitMulti,
    clearMulti() { exitMulti(); },
    // 「全选本目录」：一次加进多选（已选的保留）。
    selectMany(ids) {
      let changed = false;
      for (const id of ids || []) if (id && !multi.has(id)) { multi.add(id); changed = true; }
      if (changed) onMultiChange([...multi]);
    },
    // 删掉的会话从多选里拿走（不触发重画，调用方随后会重画）。
    dropMulti(ids) { for (const id of ids || []) { multi.delete(id); if (id === anchorId) anchorId = null; } if (!multi.size) exitOnClick = null; },
    // 当前看得见、能进多选的会话行（按侧栏顺序）。
    visibleIds,
    paintMulti,
    // 整栏重画后：浮层对应的行没了就收起，还在就跟着新位置。
    afterRender() {
      if (!peek || peek.hidden) return;
      const row = rowById(peek.dataset.id);
      if (!row || row.classList.contains('selected')) { hidePeek('render-gone'); return; }
      const r = row.getBoundingClientRect();
      if (Math.abs(r.left - parseFloat(peek.style.left)) > 1 || Math.abs(r.top - Number(peek.dataset.rowTop)) > 1) { hidePeek('render-moved'); return; }
      // 侧栏对账（sidebar-dom-reconciler）会把行上动态加的 data-no-hub-tip 洗掉，浮层还开着就重新压住全局悬停卡。
      hoverRow = row; quiet(row);
      // 树状态可能在浮层出现以后才到。只刷新已经打开的这一张，
      // 不要在按键按下到松开之间或键盘聚焦时替换正在操作的按钮。
      if (!peek.matches?.(':active, :focus-within')) showPeek(row, true);
    },
  };
}


// ---------- 组队动作：拖到会话上挂成员、多选「新建负责人统筹所选」 ----------
// 挂成员走启动中心选负责人同一条主进程路径（team:attach-member，main/team/service.js attachMember）：
// 负责人只能是 CodeAgent、已是成员或本身是负责人的不能再挂——主进程会给人话原因，这里原样提示。
const baseKind = s => String(s?.kind || '').replace(/-(?:resume|lite)$/, '');

function showMiniMenu(doc, x, y, items) {
  doc.getElementById('sidebar-s2-menu')?.remove();
  const menu = doc.createElement('div');
  menu.className = 's2-menu'; menu.id = 'sidebar-s2-menu'; menu.setAttribute('role', 'menu');
  for (const it of items) {
    if (it.group) { const g = doc.createElement('div'); g.className = 's2-menu-grp'; g.textContent = it.group; menu.appendChild(g); continue; }
    if (it.hint) { const h = doc.createElement('div'); h.className = 's2-menu-hint'; h.textContent = it.hint; menu.appendChild(h); continue; }
    const b = doc.createElement('button'); b.type = 'button'; b.className = 's2-menu-item' + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : '');
    b.setAttribute('role', it.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (it.checked !== undefined) b.setAttribute('aria-checked', String(!!it.checked));
    if (it.control) b.dataset.sidebarControl = it.control;
    b.textContent = it.label;
    // 右侧灰字说明（如自动组右键「转成目录 · 以后手动管」）；disabled 的项灰掉、点了不动
    if (it.note) { const n = doc.createElement('span'); n.className = 's2-menu-note'; n.textContent = it.note; b.appendChild(n); }
    if (it.disabled) { b.disabled = true; b.setAttribute('aria-disabled', 'true'); }
    b.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); if (it.disabled) return; close(); it.onClick?.(); });
    menu.appendChild(b);
  }
  doc.body.appendChild(menu);
  const win = doc.defaultView || globalThis;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(4, Math.min(x, (win.innerWidth || 1440) - w - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, (win.innerHeight || 900) - h - 4)) + 'px';
  const onDown = event => { if (!menu.contains(event.target)) close(); };
  // 只关这一层：吞掉这次 Esc，不再往下清多选（审查 P1-3）。
  const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
  function close() { menu.remove(); doc.removeEventListener('pointerdown', onDown, true); doc.removeEventListener('keydown', onKey, true); }
  win.setTimeout(() => { doc.addEventListener('pointerdown', onDown, true); doc.addEventListener('keydown', onKey, true); }, 0);
  menu.querySelector('button')?.focus?.({ preventScroll: true });
  return { close, el: menu };
}

const LEGEND_HINT = '标题加粗 + 红色数字 = 有新回复和条数；缩进 = 负责人下的成员，收起后行尾的小图形 = 成员里最要紧的状态；空闲、休眠不画图形（休眠的标题变灰）；logo 右下角小字 = 账号；⚠ = 告警；悬停一行 0.3 秒看进展和告警原因，Ctrl+点击多选，拖到 CodeAgent 会话上 = 挂成员。';
// 图例：每个图形代表什么（工具行「图例」）。点别处或 Esc 关。
// Opus B 图例（2026-12-10）：状态只在行尾说一次，图例照行尾的样子画（审查 P1-3）。
const LEGEND_ROWS = [
  ['run', '<i class="s2-spin" aria-hidden="true"></i>3:20', '在跑', '这一轮已经跑了多久'],
  ['bg', '<i class="s2-ring" aria-hidden="true"></i><span>12分</span>', '等后台', '前台已答完，后台任务跑完自动继续'],
  ['timer', `${TIMER_ICO_SVG}<span>14:30醒</span>`, '定时待唤醒', '排了定时唤醒，到点自动继续'],
  ['quota', `${QUOTA_ICO_SVG}<span>15:00续</span>`, '等额度', '额度受限等重置或换号，过点未续才翻红'],
  ['wait', '<b>等你</b>', '等你', '等你回应、批准或输入'],
  ['decide-reply', '<b>等你定</b>', '等你定', '回复里有明确拍板项，计入顶部「等你」'],
  ['decide', '<b>待定</b>', '待定', '进展卡里有事等你拍板'],
  ['err', '<b>出错</b>', '出错 / 卡住', '仅真故障亮红，悬停看原因'],
  ['done', '<svg class="s2-ok" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.3 5 8.6l4.5-5"/></svg>2 小时', '刚完成', '进展卡写了完结'],
  ['unread', '<i class="s2-ud" aria-hidden="true"></i>12 分', '有新回复', '有结论未读：名字加粗，行尾蓝点蓝字'],
  ['', '昨天', '常态 / 过程中', '只写最近活动时间；过程汇报静音不加粗；休眠、已离队变灰'],
];
const LEGEND_TIP_B = '只有选中的那一行在名字下展开一句进展；悬停 0.3 秒看详情；Ctrl+点击多选；拖到目录改分类，拖到 CodeAgent 会话上挂成员。';
function showLegend(doc, x, y) {
  doc.getElementById('sidebar-s2-legend')?.remove();
  const box = doc.createElement('div');
  box.className = 's2-menu s2-legend'; box.id = 'sidebar-s2-legend'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '会话栏图例');
  const esc = defaultEsc;
  box.innerHTML = '<div class="s2-menu-grp">行尾状态与颜色</div><div class="s2-legend-g s2-legend-b">'
    + LEGEND_ROWS.map(([k, sample, name, tip]) => `<span class="sl-time s2-slot"${k ? ` data-slot="${k}"` : ''}>${sample}</span><span><b>${esc(name)}</b> ${esc(tip)}</span>`).join('')
    + '</div><div class="s2-menu-hint">' + esc(LEGEND_TIP_B) + '</div>';
  doc.body.appendChild(box);
  const win = doc.defaultView || globalThis;
  box.style.left = Math.max(4, Math.min(x, (win.innerWidth || 1440) - box.offsetWidth - 4)) + 'px';
  box.style.top = Math.max(4, Math.min(y, (win.innerHeight || 900) - box.offsetHeight - 4)) + 'px';
  const close = () => { box.remove(); doc.removeEventListener('pointerdown', onDown, true); doc.removeEventListener('keydown', onKey, true); };
  const onDown = event => { if (!box.contains(event.target)) close(); };
  // 只关这一层：吞掉这次 Esc，不再往下清多选（审查 P1-3）。
  const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
  win.setTimeout(() => { doc.addEventListener('pointerdown', onDown, true); doc.addEventListener('keydown', onKey, true); }, 0);
  return { close, el: box };
}

function createS2TeamActions({ document: doc = globalThis.document, ipcRenderer, getSessions = () => new Map(), notify = () => {},
  confirm = async () => true, openLauncher = () => {}, getSelected = () => [], clearSelection = () => {}, teamUi = () => globalThis.window?.__teamUi,
  // extraItems(ids)：多选菜单里额外的项（批量归档 / 删除 / 全选本目录，renderer/sidebar-batch-actions.js）；dragHint：拖到会话上挂成员只在 S2 下有。
  extraItems = () => [], dragHint = true } = {}) {
  const titleOf = id => String(getSessions().get(id)?.title || '会话').slice(0, 40);
  function canDrop(dragId, targetId) {
    const target = getSessions().get(targetId);
    if (!target || dragId === targetId || baseKind(target) !== 'codeagent') return false;
    return !teamUi()?.memberInfo?.(targetId);
  }
  async function attachAll(leadSid, ids) {
    const fails = [];
    let ok = 0;
    for (const id of ids) {
      if (id === leadSid) continue;
      try {
        const result = await ipcRenderer.invoke('team:attach-member', { leadSid, sessionId: id, task: '', title: titleOf(id) });
        if (!result?.ok) throw new Error(result?.error || '挂到负责人失败');
        ok += 1;
      } catch (error) { fails.push(`「${titleOf(id)}」：${error?.message || error}`); }
    }
    if (fails.length) notify(`挂上 ${ok} 个，${fails.length} 个没挂上——${fails.join('；')}`, 'error');
    else if (ok) notify(`已把 ${ok} 个会话挂到「${titleOf(leadSid)}」下面`, 'info');
    return { ok, fails };
  }
  async function drop(dragId, targetId) {
    const picked = getSelected();
    const ids = picked.length > 1 && picked.includes(dragId) ? picked.filter(id => id !== targetId) : [dragId];
    const names = ids.length > 1 ? `${ids.length} 个会话` : `「${titleOf(ids[0])}」`;
    // 两句分开写：弹窗按行查英文词典。
    const ask = `把${names}挂到「${titleOf(targetId)}」下面当成员？`;
    const yes = await confirm(ask + '\n' + '它们会收到组队说明（怎么汇报、交付），负责人也会收到一条通知。',
      { title: '挂到负责人下面', acceptLabel: '挂过去' });
    if (!yes) return;
    await attachAll(targetId, ids);
    clearSelection();
  }
  // 多选 → 新建负责人：打开启动中心，建好后把所选会话挂到它名下（仅放行支持带队的工具，免得不支持的工具误消费 pending）。
  let pending = null;
  const ALLOWED_FALLBACK_LEAD_KINDS = new Set(['codeagent', 'claude', 'codex', 'deepseek-acp']);
  const isAllowedFallbackLead = s => ALLOWED_FALLBACK_LEAD_KINDS.has(baseKind(s));
  ipcRenderer?.on?.('session-created', (_event, payload) => {
    const session = payload?.session;
    if (!pending || !payload?.createRequestId || !session?.id || !isAllowedFallbackLead(session) || session.purpose || session.meetingId) return;
    if (Number(session.createdAt) && Number(session.createdAt) < pending.at - 1000) return;
    const ids = pending.ids; pending = null;
    void attachAll(session.id, ids);
  });
  const win = doc?.defaultView || globalThis;
  // 启动中心关掉 = 这次「新建负责人」结束：建成的 session-created 一定先于关闭事件到（workspace-controller 先建再关），
  // 所以关掉时直接作废，不留窗口期——否则取消后几秒内另开的普通 CodeAgent 会话会被误挂（S2 审查 P2-5）。
  win?.addEventListener?.('launch-center:closed', () => { pending = null; });
  function startLeadForSelection(ids) {
    pending = { ids: [...ids], at: Date.now() };
    clearSelection();
    openLauncher();
    notify(`在启动中心建一个可统筹的 AI 会话（CodeAgent / Claude Code / Codex / DSH）当负责人；建好后自动把所选 ${ids.length} 个会话挂到它下面`, 'info');
  }
  function openMultiMenu(ids, x, y, clear = clearSelection) {
    // 多级负责人树（renderer/sidebar-tree-ops.js）装上时：新建负责人就地填标题与目标（team:create-parent），另有挂到负责人下、移到顶层。
    const tree = win?.__sidebarTree;
    const useTree = !!tree?.openFor && tree.canTree?.(ids);
    const run = action => () => { clear(); tree.openFor(action, ids, { x, y }); };
    return showMiniMenu(doc, x, y, [
      { group: `已选 ${ids.length} 个会话` },
      ...extraItems(ids),
      useTree ? { label: `新建负责人统筹所选（${ids.length}）`, onClick: run('tree-new-parent') }
        : { label: `新建负责人统筹所选（${ids.length}）`, onClick: () => startLeadForSelection(ids) },
      ...(useTree ? [{ label: `挂到负责人下面…（${ids.length}）`, onClick: run('tree-attach-to') }] : []),
      ...(useTree && tree.hasParent?.(ids) ? [{ label: '移到顶层', onClick: run('tree-detach') }] : []),
      { label: '取消多选', onClick: () => clear() },
      ...(dragHint ? [{ hint: '也可以把所选拖到某个 CodeAgent 会话上，挂到它下面' }] : []),
    ]);
  }
  return { canDrop, drop, attachAll, openMultiMenu, startLeadForSelection, pending: () => pending };
}

module.exports = { slotB, progressLineB, folderNoteB, PREF_KEY, STATES, RANK, isEnabled, stateOf, worst, glyphHtml, unreadHtml, aggHtml, caretHtml, moreHtml, stateName, detailLineHtml, installSidebarS2, showMiniMenu, showLegend, createS2TeamActions };
