'use strict';
// 「团队」页（Beta，团队 tab v3，2026-12-08）：长得和主页一样——
// 左：按队友分目录，目录下是和这位队友的对话（我问的、他来问我的、我在主页会话里 @ 他的）；
// 中：点开一个对话就是卡片式聊天，底部输入框直接追问，像用自己的 CodeAgent；
// 右：当前对话所对应队友的信息（分身、往来、备注名与每天可问），「我的分身与接待」时换成本机信息。
// 页面只经 teammates:* 接口读状态和发操作。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
function when(at) {
  if (!at) return '';
  const d = new Date(at), now = new Date(), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  return d.toDateString() === y.toDateString() ? `昨天 ${hm}` : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}
function dayLabel(at) {
  const d = new Date(at), now = new Date();
  if (d.toDateString() === now.toDateString()) return '今天';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  return d.toDateString() === y.toDateString() ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
const secs = ms => !ms ? '' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
const OUT_STATE = {
  queued: ['排队中', 'w'], delivered: ['已送达', 'b'], answering: ['对方在答', 'b'], 'reply-pending': ['回复待写入', 'b'], replied: ['已回复', 'g'],
  old: ['对方版本过旧，不支持', 'r'], limit: ['对方今天接待次数已满', 'w'], dnd: ['对方开着勿扰', 'w'], expired: ['已过期未送达', 'r'],
  failed: ['失败', 'r'], unknown: ['结果未知', 'w'], 'not-mate': ['对方已不认你', 'r'], 'no-avatar': ['对方没有这个分身', 'r'], disabled: ['对方暂时不能接待', 'w'],
};
const IN_STATE = { accepted: ['等待作答', 'w'], answering: ['正在作答', 'b'], replied: ['已回复', 'g'], done: ['已读到', 'g'], failed: ['失败', 'r'] };
function stateChip(row) {
  const [label, tone] = (row.dir === 'in' ? IN_STATE : OUT_STATE)[row.state] || [row.state || '', ''];
  const why = row.reason && !['replied', 'done', 'delivered', 'answering'].includes(row.state) ? row.reason : '';
  return `<span class="tmx-chip ${tone}" title="${esc(why || label)}">${esc(row.state === 'failed' && why ? '失败：' + why : row.state === 'queued' && why ? why : label)}</span>`;
}
const WHY = { 'not-mate': '不是你的队友', removed: '已被你移除', 'bad-sig': '身份校验不通过（疑似伪造）', 'bad-envelope': '内容校验不通过（疑似伪造）', 'bad-from': '发件人编号无效',
  stale: '请求过期（疑似重放）', 'bad-invite': '邀请码不对、过期或已用过', 'bad-invite-body': '邀请内容无效', 'bad-migrate': '旧团队凭据不对', 'bad-migrate-body': '旧团队迁移请求无效',
  'migrate-not-member': '不在旧团队名册里', 'migrate-bad-answer': '旧团队成员身份对不上', 'unknown-path': '未知请求', 'rekey-by-invite': '同一队友换了身份（重新邀请）' };
function initial(name) { return esc(String(name || '?').trim().slice(0, 1) || '?'); }
const KIND_LABEL = { codeagent: 'CodeAgent', claude: 'Claude', codex: 'Codex' };
// 删分身、移除队友、保存分身后，旧来访会话到等待上限仍没退出（stopPending）时补一句提示；没有就只给原来的成功文字。
const STOP_PENDING_NOTE = '旧来访会话还在停止，它的答复不会再发给队友';
function stopPendingText(r, okText = '') {
  if (!(r && r.stopPending)) return okText;
  return okText ? `${okText}；${STOP_PENDING_NOTE}` : STOP_PENDING_NOTE;
}
function configLine(a) {
  const isFull = a && a.access === 'full';
  const bits = [KIND_LABEL[a.kind] || a.kind || 'CodeAgent'];
  if (!isFull) {
    bits.push('默认模型');
    return bits.join(' · ');
  }
  const model = (a.opts && a.opts.model) || a.model || '';
  if (model) bits.push(model);
  if (a.opts && a.opts.permissionMode) bits.push(a.opts.permissionMode === 'bypassPermissions' ? '全权限' : a.opts.permissionMode);
  return bits.join(' · ');
}
const PENDING = new Set(['queued', 'delivered', 'answering', 'reply-pending', 'accepted']);
// 作答过程可见档位（与 core/teammates/progress.js 一致）
const VIS = [['result', '仅结果'], ['progress', '进度'], ['process', '过程'], ['full', '完整后台']];
const VIS_LABEL = Object.fromEntries(VIS);
const VIS_NOTE = { result: '队友只看到最终回复', progress: '队友看到步骤名（思考中、读文件、执行命令…）和已写字数，不带路径与正文',
  process: '队友看到每一步的对象（文件名、命令截短）、思考摘要和边写边出的正文', full: '队友看到每一步的完整输入与结果（含文件内容、命令输出）和完整思考，只给完全信任的人' };
const visChip = v => `<span class="tmx-chip${v === 'full' ? ' r' : ''}" title="${esc(VIS_NOTE[v || 'process'])}">可见：${esc(VIS_LABEL[v || 'process'])}</span>`;
// 还在等结果：告知（无需回复）送达就算结束，只有还没送达时才算在等。
const waiting = t => PENDING.has(t.state) && !(t.dir === 'out' && t.type === 'tell' && t.state !== 'queued');
const FOLDER_ROWS = 8; // 每个队友目录默认显示最近几个对话，多的点「更多」
const LS_KEY = 'hub.teammates.v3';
// 新建分身的默认来访权限与作答过程可见度（与 core/teammates/service.js 的 DEFAULT_VISITOR_ACCESS、DEFAULT_VISITOR_VISIBILITY 一致）：全开、完整后台。
const DEFAULT_ACCESS = 'full';
const DEFAULT_VISIBILITY = 'full';
// 新建分身 3 个一键场景模板（均为全开档、完整后台，开箱即用；只读仍可在下拉框里选）
const AVATAR_PRESETS = [
  { id: 'code', icon: '💻', name: '代码仓答疑', desc: '查阅本项目代码结构、接口定义与实现细节，解答同事查代码的问题', access: DEFAULT_ACCESS, visibility: DEFAULT_VISIBILITY },
  { id: 'docs', icon: '📚', name: '项目文档助手', desc: '查阅方案文档、设计规范与排障手册，直接给出结论和出处', access: DEFAULT_ACCESS, visibility: DEFAULT_VISIBILITY },
  { id: 'sync', icon: '📋', name: '日常协同同步', desc: '回答本周进展、接口变更口径与排期要点，方便队友快速对齐', access: DEFAULT_ACCESS, visibility: DEFAULT_VISIBILITY },
];

function createTeammatesPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, selectSession = async () => {}, showMessage = () => {} }) {
  let page = null, root = null, data = null, modal = null, busy = '', error = '', refreshTimer = null, offline = false;
  // view：conv（看一个对话）/ new（给某位队友开新对话）/ me（我的分身与接待）/ legacy（旧团队成员）/ none
  let view = { kind: 'none' };
  let turns = [], turnsKey = '', sending = false, menuOpen = false, tickTimer = null;
  const drafts = new Map(); // 每个视图各自的输入草稿，切来切去不丢
  const openBs = new Set(); // 展开着的「后台 / 作答过程」
  const ui = (() => { try { return JSON.parse(window.localStorage?.getItem(LS_KEY) || '{}') || {}; } catch { return {}; } })();
  ui.closed = ui.closed || {}; ui.more = ui.more || {};
  const enterMode = () => { const keys = require('./composer-enter-key'); return keys.readMode(window.localStorage); };
  const saveUi = () => { try { window.localStorage?.setItem(LS_KEY, JSON.stringify(ui)); } catch { /* 存不了就算了 */ } };
  const isOpen = () => !!page && !page.hidden;
  let overview = null;
  function showOverview(roster=data) {
    if (!roster?.me?.id || offline!==!!roster.localOnly || !isOpen()) return;
    if (!overview) {
      const host = document.createElement('div');
      host.className = 'tm-overview';
      host.hidden = true;
      const storage = window.localStorage;
      overview = require('./teammates-overview').createOverview({
        host, storage, call, goChat,
        syncTokens: () => ipcRenderer.invoke('token-usage:sync'),
        copy: text => require('electron').clipboard.writeText(text),
      });
      page.append(host);
      ipcRenderer.on('token-usage-changed', (_event, value) => overview.onTokens(value));
    }
    menuOpen = false;
    overview.show(roster);
    root.hidden = true;
    ui.overview = true; saveUi();
  }
  function hideOverview() {
    overview?.hide();
    root.hidden = false;
    ui.overview = false; saveUi();
  }
  let localRoster=null;
  async function showLocalWeekly(button) {
    if (button) { button.disabled=true; button.textContent='正在打开…'; }
    try {
      const roster=localRoster || await call('local-roster');
      if (!offline || !isOpen()) return;
      localRoster=roster;
      if (overview?.active()) overview.update(roster);
      else showOverview(roster);
    } catch (e) {
      hideOverview();
      render();
      showMessage('本机周报暂时打不开，请重试。'+e.message);
    } finally {
      if (button) { button.disabled=false; button.textContent='打开本机周报'; }
    }
  }
  async function goChat(action, mateId, conv) {
    hideOverview();
    if (action === 'follow' && mateOf(mateId)) {
      ui.closed[mateId] = false;
      if (conv) return openConv(mateId, conv);
      view = { kind: 'new', mateId, avatarId: mateOf(mateId)?.avatars?.[0]?.id || '' };
    }
    if (action === 'me') view = { kind: 'me' };
    render();
    if (action === 'invite') return makeInvite();
    if (action === 'join') { root.querySelector('[data-act="join"]')?.click(); return; }
    await refresh({ force: true });
  }
  async function call(op, payload = {}) {
    const r = await ipcRenderer.invoke('teammates:' + op, payload);
    if (!r || r.ok === false) throw new Error((r && r.error) || '没有收到结果，请重试');
    return r;
  }
  // 回复按 Markdown 渲染（与会话卡片同一套 marked + DOMPurify）。
  let md = null;
  const markdown = text => {
    try {
      if (!md) { const { marked } = require('marked'), purify = require('dompurify'), { tidyMarkdown, restoreBold } = require('../core/hub-assistant/markdown-tidy'); md = t => purify.sanitize(restoreBold(marked.parse(tidyMarkdown(t), { breaks: true, gfm: true })), { ALLOW_DATA_ATTR: false, FORBID_TAGS: ['img', 'video', 'audio', 'iframe', 'form', 'input', 'button', 'style', 'svg', 'math'], FORBID_ATTR: ['style'] }); }
      return md(text);
    } catch { return `<p>${esc(text).replace(/\n/g, '<br>')}</p>`; }
  };
  function nav() { return document.getElementById('btn-teammates'); }
  function paintBadge() {
    const badge = nav()?.querySelector('.tmx-unread');
    const n = Number(data?.unread || 0);
    if (badge) { badge.hidden = !n; badge.textContent = n > 99 ? '99+' : String(n); }
  }
  const mates = () => (data?.mates || []).map(m => ({ ...m, name: m.name || m.nick }));
  const mateOf = id => mates().find(m => m.id === id) || null;
  const convsOf = id => (data?.convs || {})[id] || [];
  const convOf = (mateId, id) => convsOf(mateId).find(c => c.id === id) || null;
  const avatarOf = (m, id) => (m?.avatars || []).find(a => a.id === id) || null;
  const canAsk = m => !!m && m.supported !== false && !m.rejectedMe;
  const viewKey = () => view.kind === 'conv' ? `c:${view.mateId}:${view.conv}` : view.kind === 'new' ? `n:${view.mateId}` : view.kind;

  // ---------- 读数据 ----------
  async function loadTurns(force = false) {
    if (view.kind !== 'conv') { turns = []; turnsKey = ''; return; }
    const key = viewKey();
    const c = convOf(view.mateId, view.conv);
    const stamp = c ? `${key}|${c.rev}|${c.count}` : key;
    if (!force && stamp === turnsKey) return;
    try { const r = await call('conv-turns', { mateId: view.mateId, conv: view.conv }); if (viewKey() === key) { turns = r.turns || []; turnsKey = stamp; } }
    catch (e) { if (viewKey() === key) { turns = []; turnsKey = ''; error = e.message; } }
  }
  async function refresh({ force = false } = {}) {
    const r = await ipcRenderer.invoke('teammates:snapshot').catch(e => ({ ok: false, error: e.message }));
    if (r && r.ok !== false) { data = r; error = ''; offline = false; localRoster=null; }
    else if (r && r.state === 'disabled') { offline = true; error = ''; }
    else error = (r && r.error) || '没有收到结果，请重试';
    paintBadge();
    if (!isOpen()) return;
    if (offline) {
      if (ui.overview) return showLocalWeekly();
      render();
      return;
    }
    if (notifyMate) {
      if (ui.overview || overview?.active()) hideOverview();
    } else if (ui.overview && data?.me?.id) {
      if (overview?.active()) overview.update(data);
      else showOverview();
      return;
    }
    if (notifyMate && data) {
      ui.closed[notifyMate] = false;
      const c = convsOf(notifyMate)[0];
      if (c) view = { kind: 'conv', mateId: notifyMate, conv: c.id };
      else if (mateOf(notifyMate)) view = { kind: 'new', mateId: notifyMate, avatarId: '' };
      notifyMate = '';
    }
    pickDefaultView();
    await loadTurns(force);
    render();
    if (modal && modal.kind === 'multi-ask' && modal.sent) void refreshMultiAsk();
    // 正开着的对话来了新回复：看着就算读过，不留红点。
    const c = view.kind === 'conv' ? convOf(view.mateId, view.conv) : null;
    if (c && c.unread && !markingRead && !overview?.active() && isOpen()) {
      markingRead = true;
      try { await call('mark-read', { mateId: view.mateId, conv: c.id }); } catch { /* 下次再记 */ } finally { markingRead = false; }
      scheduleRefresh();
    }
  }
  let markingRead = false, notifyMate = '';
  function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { void refresh(); }, 250); }
  // 打开时落在哪：上次看的对话还在就接着看；否则最近有往来的对话；没有往来就给第一位队友开新对话；没有队友就看「我的分身」。
  function pickDefaultView() {
    if (!data) return;
    if (view.kind === 'conv' && convOf(view.mateId, view.conv)) return;
    if (view.kind === 'conv' && view.pendingConv && mateOf(view.mateId)) return; // 刚发出的新对话，快照还没带上
    if (view.kind === 'new' && mateOf(view.mateId)) return;
    if (view.kind === 'me') return;
    if (view.kind === 'legacy' && (data.legacy || []).some(l => l.id === view.id)) return;
    const all = mates().flatMap(m => convsOf(m.id).map(c => ({ m, c }))).sort((a, b) => b.c.at - a.c.at);
    if (all.length) { view = { kind: 'conv', mateId: all[0].m.id, conv: all[0].c.id }; return; }
    const first = mates()[0];
    view = first ? { kind: 'new', mateId: first.id, avatarId: (first.avatars || [])[0]?.id || '' } : { kind: 'me' };
  }

  // ---------- 骨架 ----------
  function build() {
    if (page) return;
    page = document.createElement('section');
    page.className = 'teammates-page'; page.id = 'teammates-page'; page.hidden = true; page.setAttribute('aria-label', '团队');
    page.innerHTML = `<div class="tmx-root">
      <aside class="tmx-nav" data-region="side"></aside>
      <main class="tmx-chat"><header class="tmx-chead" data-region="head"></header><div class="tmx-banners" data-region="banners"></div>
        <div class="tmx-stream" data-region="stream"></div><div class="tmx-composer-slot" data-region="composer"></div></main>
      <aside class="tmx-info" data-region="info"></aside>
      <div class="tmx-modal-slot" data-region="modal"></div></div>`;
    document.body.append(page);
    root = page.querySelector('.tmx-root');
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('toggle', e => {
      const d = e.target;
      if (d && d.dataset && d.dataset.bs) {
        if (d.dataset.bs === 'me:network') {
          if (d.open) { openBs.add('me:network'); openBs.delete('me:network:closed'); }
          else { openBs.delete('me:network'); openBs.add('me:network:closed'); }
        } else if (d.dataset.bs === 'recap:today') {
          if (d.open) { openBs.add('recap:today'); openBs.delete('recap:today:closed'); }
          else { openBs.delete('recap:today'); openBs.add('recap:today:closed'); }
        } else if (d.open) openBs.add(d.dataset.bs);
        else openBs.delete(d.dataset.bs);
      }
    }, true);
    root.addEventListener('input', e => {
      if (e.target.dataset.slot === 'ask') { drafts.set(viewKey(), e.target.value); paintSend(); }
      if (e.target.closest('.tmx-modal') && modal && modal.kind === 'avatar' && /^av-(kind|model|perm)$/.test(e.target.dataset.slot || '')) modal.useDefault = false;
    });
    root.addEventListener('keydown', e => {
      if (e.key === 'Escape' && (modal || menuOpen)) { modal = null; menuOpen = false; renderModal(); renderSide(); return; }
      if (e.target.dataset.slot === 'ask' && require('./composer-enter-key').isSendKey(e, enterMode()) && !e.isComposing) { e.preventDefault(); void sendAsk(); }
    });
    // 左栏宽窄切换时跟着让开（同「分身」页的贴边逻辑）。
    try { const rail = document.getElementById('scene-rail'); if (rail && window.ResizeObserver) new window.ResizeObserver(() => place()).observe(rail); } catch { /* 老环境没有 ResizeObserver */ }
    try {
      const app = document.querySelector('.app-container');
      if (app && window.MutationObserver) new window.MutationObserver(() => { place(); setTimeout(place, 120); setTimeout(place, 450); }).observe(app, { attributes: true, attributeFilter: ['class'] });
      document.getElementById('scene-rail')?.addEventListener('transitionend', () => place());
    } catch { /* 没有左栏容器 */ }
    window.addEventListener('resize', () => place());
    // 其他全屏页各有各的打开路径：看到别的页打开就自己让开。
    if (window.MutationObserver) new window.MutationObserver(() => {
      if (isOpen() && [...document.body.classList].some(c => c !== 'teammates-page-open' && /-page-open$/.test(c))) close();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
  // 贴在左栏右侧、工具栏下方、底栏上方，不压住左栏。
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), toolbar = document.getElementById('app-toolbar');
    const left = rail && rail.getBoundingClientRect().width > 0 ? rail.getBoundingClientRect().right : 0;
    const top = toolbar ? toolbar.getBoundingClientRect().bottom : 0;
    const bodyRect = document.getElementById('app-body')?.getBoundingClientRect();
    const bottom = bodyRect?.height > 0 ? Math.max(0, window.innerHeight - bodyRect.bottom) : 0;
    Object.assign(page.style, { left: `${Math.max(0, left)}px`, top: `${Math.max(0, top)}px`, bottom: `${bottom}px` });
  }
  const region = name => root.querySelector(`[data-region="${name}"]`);

  // ---------- 左栏 ----------
  function rowHtml(m, c) {
    const on = view.kind === 'conv' && view.mateId === m.id && view.conv === c.id;
    const tag = c.dir === 'in' ? '<span class="tmx-tag in">来问</span>' : c.dir === 'at' ? '<span class="tmx-tag" title="在主页会话里 @ 发出的提问">@</span>' : '';
    const dot = c.busy ? '<i class="tmx-rdot run" title="在等回复"></i>' : c.unread ? '<i class="tmx-rdot new" title="有新回复"></i>' : (c.state === 'failed' || c.state === 'expired') ? '<i class="tmx-rdot bad" title="失败"></i>' : '';
    return `<button type="button" class="tmx-row${on ? ' on' : ''}" data-conv="${esc(c.id)}" data-mate="${esc(m.id)}" title="${esc(c.title)}">${tag}<span class="tmx-rt">${esc(c.title || '（空）')}</span>${dot}<span class="tmx-rtime">${esc(when(c.at))}</span></button>`;
  }
  function renderSide() {
    const el = region('side');
    if (!el) return;
    const list = mates().map(m => {
      const cs = convsOf(m.id);
      const last = cs[0] ? cs[0].at : (m.addedAt || 0);
      return { m, cs, last, unread: cs.reduce((n, c) => n + (c.unread ? 1 : 0), 0) };
    }).sort((a, b) => b.last - a.last);
    const folders = list.map(({ m, cs, unread }) => {
      const closed = !!ui.closed[m.id], more = !!ui.more[m.id];
      const shown = more ? cs : cs.slice(0, FOLDER_ROWS);
      const sub = m.rejectedMe ? '已不认你' : m.supported === false ? '版本过旧' : m.online ? '在线' : '不在线';
      const isNew = view.kind === 'new' && view.mateId === m.id;
      return `<div class="tmx-folder${closed ? ' closed' : ''}">
        <button type="button" class="tmx-fh" data-folder="${esc(m.id)}" aria-expanded="${!closed}"><span class="tmx-car" aria-hidden="true">▾</span><span class="tmx-av">${initial(m.name)}<i class="tmx-dot ${m.online ? 'g' : ''}"></i></span>
          <span class="tmx-fname">${esc(m.name)}<small>${esc(sub)}</small></span>${unread ? `<span class="tmx-badge">${unread > 99 ? '99+' : unread}</span>` : `<span class="tmx-fcnt">${cs.length || ''}</span>`}</button>
        <div class="tmx-rows">${shown.map(c => rowHtml(m, c)).join('')}
          ${cs.length > FOLDER_ROWS ? `<button type="button" class="tmx-row more" data-more="${esc(m.id)}">${more ? '收起' : `更多（还有 ${cs.length - FOLDER_ROWS} 个）`}</button>` : ''}
          ${canAsk(m) ? `<button type="button" class="tmx-row add${isNew ? ' on' : ''}" data-new="${esc(m.id)}">＋ 新对话</button>` : ''}</div></div>`;
    }).join('');
    const legacy = data?.legacy || [];
    const legacyHtml = legacy.length ? `<div class="tmx-folder legacy${ui.closed.__legacy === false ? '' : ' closed'}">
        <button type="button" class="tmx-fh" data-folder="__legacy"><span class="tmx-car" aria-hidden="true">▾</span><span class="tmx-fname">待重新邀请</span><span class="tmx-fcnt">${legacy.length}</span></button>
        <div class="tmx-rows">${legacy.map(l => `<button type="button" class="tmx-row${view.kind === 'legacy' && view.id === l.id ? ' on' : ''}" data-legacy="${esc(l.id)}"><span class="tmx-rt">${esc(l.nick || '旧团队成员')}</span><span class="tmx-rtime">${l.oldVersion ? '版本过旧' : '需重新邀请'}</span></button>`).join('')}</div></div>` : '';
    const waitingN = mates().reduce((n, m) => n + convsOf(m.id).filter(c => c.busy && c.dir !== 'in').length, 0);
    const today = Number(data?.me?.today || 0);
    const askable = mates().filter(canAsk);
    const menu = menuOpen ? `<div class="tmx-menu" role="menu"><div class="tmx-mt">选一位队友开新对话</div>
        ${askable.map(m => `<button type="button" data-new="${esc(m.id)}"><span class="tmx-av">${initial(m.name)}<i class="tmx-dot ${m.online ? 'g' : ''}"></i></span><span>${esc(m.name)}</span><small>${(m.avatars || []).length} 个分身</small></button>`).join('') || '<div class="tmx-mt">还没有可以提问的队友</div>'}
        ${askable.length ? `<div class="tmx-mt sep">小组协作</div><button type="button" class="tmx-menu-multi" data-act="multi-ask"><span>👥 同时问多位队友</span><small>小组会诊</small></button>` : ''}
        <div class="tmx-mt sep">还没有的同事</div><button type="button" data-act="invite">＋ 邀请队友</button><button type="button" data-act="join">粘贴邀请加入</button></div>` : '';
    const empty = !mates().length ? '<p class="tmx-hint">还没有队友。点下方「邀请」生成一行邀请发给同事，或把同事发来的邀请粘贴到「加入」。</p>' : '';
    el.innerHTML = `<div class="tmx-view-switch"><span>对话</span><button type="button" data-act="overview">团队总览</button></div>
      <div class="tmx-newrow"><button type="button" class="tmx-newbtn" data-act="newmenu" aria-haspopup="menu" aria-expanded="${menuOpen}"><span>＋ 问队友</span><i aria-hidden="true">▾</i></button>${menu}</div>
      <div class="tmx-summary"><span>${waitingN ? `${waitingN} 个问题在等回复` : '没有在等的回复'}</span><span>今天往来 ${today} 次</span></div>
      <div class="tmx-sec">队友</div>
      <div class="tmx-tree">${folders}${legacyHtml}${empty}</div>
      <div class="tmx-navfoot"><button type="button" class="${view.kind === 'me' ? 'on' : ''}" data-act="me" data-person="${esc(data?.me?.id || '')}">我的分身与接待</button><button type="button" data-act="invite">＋ 邀请</button><button type="button" data-act="join">加入</button></div>`;
  }

  // ---------- 中间：标题、提示条、对话流、输入框 ----------
  function bannersHtml() {
    const parts = [];
    if (error) parts.push(`<div class="tmx-bn r"><span>${esc(error)}</span><button type="button" class="tmx-btn s" data-act="retry">重试</button></div>`);
    if (data && data.available === false) parts.push('<div class="tmx-bn w"><span>团队通道只在公司版可用；本机没有启动内网通道。</span></div>');
    for (const n of (data?.notices || []).slice(-2)) parts.push(`<div class="tmx-bn b"><span>${esc(n.text)}${n.kind === 'stop-failed' ? '' : '，可以在右栏给他起备注名。'}</span><button type="button" class="tmx-btn s" data-act="ack" data-id="${esc(n.mateId)}">知道了</button></div>`);
    return parts.join('');
  }
  function headHtml() {
    if (view.kind === 'me') return `<h2>我的分身与接待</h2>${data?.me?.listening ? '<span class="tmx-chip g">可接待</span>' : '<span class="tmx-chip">待机</span>'}`;
    if (view.kind === 'legacy') { const l = (data?.legacy || []).find(x => x.id === view.id); return `<h2>${esc(l?.nick || '旧团队成员')}</h2><span class="tmx-chip">旧团队成员</span>`; }
    const m = mateOf(view.mateId);
    if (!m) return '<h2>团队</h2>';
    if (view.kind === 'new') return `<h2>新对话</h2><span class="tmx-chip">${esc(m.name)}</span>`;
    const c = convOf(m.id, view.conv);
    const av = avatarOf(m, c?.avatarId);
    const who = `<span class="tmx-chip" title="对方的分身">${esc(m.name)} › ${esc(c?.avatarName || av?.name || '由对方挑分身')}</span>`;
    if (!c) return `<h2>新对话</h2>${who}`;
    if (c.dir === 'in') return `<h2>${esc(c.title)}</h2><span class="tmx-chip w">来问我</span><span class="tmx-chip">${esc(m.name)} › 我的「${esc(c.avatarName || '分身')}」</span>
      <div class="tmx-hacts">${c.sessionId ? `<button type="button" class="tmx-btn" data-open-session="${esc(c.sessionId)}" title="在主页看完整作答过程">在主页打开</button>` : ''}</div>`;
    if (c.dir === 'at') return `<h2>${esc(c.title)}</h2><span class="tmx-chip" title="在你自己的会话里用 @ 发出的提问">来自主页会话</span>${who}
      <div class="tmx-hacts"><button type="button" class="tmx-btn" data-open-session="${esc(c.sessionId)}">回到原会话</button></div>`;
    return `<h2>${esc(c.title)}</h2>${who}<div class="tmx-hacts">${canAsk(m) ? `<button type="button" class="tmx-btn" data-new="${esc(m.id)}" data-avatar="${esc(c.avatarId || '')}">新对话</button>` : ''}</div>`;
  }
  function turnActions(t) {
    const b = [];
    if (t.dir === 'out' && t.state === 'queued') b.push(`<button type="button" class="tmx-btn s" data-act="cancel-ask" data-id="${esc(t.mid)}">撤回</button>`);
    if (t.dir === 'out' && (t.state === 'failed' || t.state === 'expired')) b.push(`<button type="button" class="tmx-btn s" data-act="retry-ask" data-id="${esc(t.mid)}">重试</button>`);
    if (t.dir === 'in' && t.state === 'answering' && t.sessionId) b.push(`<button type="button" class="tmx-btn s d" data-act="stop-visitor" data-id="${esc(t.sessionId)}">停止</button>`);
    return b.join('');
  }
  function waitText(t, m) {
    const since = Math.max(0, Date.now() - t.at);
    if (t.dir === 'in') return t.state === 'accepted' ? `排队等待作答 · 已等 ${secs(since) || '0 秒'}` : `我的分身正在作答 · 已用 ${secs(since) || '0 秒'}`;
    if (t.state === 'queued') return `${m.online ? '正在送达' : '对方不在线，已排队，上线后自动送达'} · 已等 ${secs(since) || '0 秒'}`;
    if (t.state === 'delivered') return `已送达对方电脑，等对方分身开始作答 · 已等 ${secs(since) || '0 秒'}`;
    if (t.state === 'reply-pending') return '回复已收到，正在写入发问会话';
    return `对方分身正在作答 · 已等 ${secs(since) || '0 秒'}（通常 20 秒到 1 分钟）`;
  }
  // 作答过程的一步：思考 / 工具（动作 + 对象 + 状态）；完整后台档可再展开看输入与结果。
  function stepHtml(st, i, key) {
    if (st.k === 'think') return `<li class="tmx-step think"><span class="tmx-sic">思</span><span class="tmx-sact">思考</span>${st.text ? `<span class="tmx-stxt">${esc(st.text)}</span>` : ''}</li>`;
    const mark = st.err ? '<span class="tmx-smark bad">✗</span>' : st.done ? '<span class="tmx-smark ok">✓</span>' : '<span class="tmx-spin s"></span>';
    const head = `<span class="tmx-sic">工</span><span class="tmx-sact">${esc(st.act || '调用工具')}</span>${st.target ? `<code class="tmx-starget" title="${esc(st.target)}">${esc(st.target)}</code>` : ''}${mark}`;
    if (!st.input && !st.result) return `<li class="tmx-step">${head}</li>`;
    const k = `${key}:${i}`;
    return `<li class="tmx-step"><details data-bs="${esc(k)}"${openBs.has(k) ? ' open' : ''}><summary>${head}</summary>
      ${st.input ? `<div class="tmx-slabel">输入${st.name ? ` · ${esc(st.name)}` : ''}</div><pre class="tmx-spre">${esc(st.input)}</pre>` : ''}
      ${st.result ? `<div class="tmx-slabel">结果</div><pre class="tmx-spre">${esc(st.result)}</pre>` : ''}</details></li>`;
  }
  function backstageHtml(pr, key, title) {
    const steps = (pr && pr.steps) || [];
    if (!steps.length) return '';
    return `<details class="tmx-bs" data-bs="${esc(key)}"${openBs.has(key) ? ' open' : ''}><summary>${esc(title)} · ${steps.length} 步 <span class="tmx-bslv">${esc(VIS_LABEL[pr.level] || '')}</span></summary>
      <ol class="tmx-steps" data-steps="${esc(key)}">${steps.map((st, i) => stepHtml(st, i, key)).join('')}</ol></details>`;
  }
  // 等待中的那一行：有过程就说正在做哪一步，没有就说等了多久。
  function liveLine(t, m) {
    const pr = t.progress;
    const since = secs(Math.max(0, Date.now() - t.at)) || '0 秒';
    if (!pr) return waitText(t, m);
    const last = pr.steps[pr.steps.length - 1];
    const doing = last && last.k === 'tool' && !last.done ? `正在${last.act}${last.target ? ' ' + last.target : ''}`
      : pr.textLen ? `正在写回答（已写 ${pr.textLen} 字）` : last && last.k === 'think' ? '正在思考' : '对方分身正在作答';
    return `${doing} · 已等 ${since}`;
  }
  function turnHtml(t, m, c) {
    const avName = t.avatarName || c.avatarName || '分身';
    if (t.dir === 'in') {
      const q = `<div class="tmx-turn-a"><span class="tmx-av">${initial(m.name)}</span><div class="tmx-tc"><div class="tmx-th"><b>${esc(m.name)}</b><span>${t.type === 'tell' ? '告知' : '来问'}你的「${esc(avName)}」</span><span>${esc(when(t.at))}</span>${t.type === 'tell' ? `<span class="tmx-chip">告知 · 无需回复</span>${t.state === 'done' ? stateChip(t) : ''}` : ''}</div>
        <div class="tmx-bubble in">${esc(t.q)}</div></div></div>`;
      let a = '';
      if (t.a) a = `<div class="tmx-turn-a"><span class="tmx-av me">我</span><div class="tmx-tc"><div class="tmx-th"><b>我的分身 · ${esc(avName)}</b><span>${esc(when(t.aAt))}</span><span class="tmx-chip g">✓ 已自动作答${t.took ? ' · ' + secs(t.took) : ''}</span></div>
          <div class="tmx-answer">${markdown(t.a)}</div></div></div>`;
      else if (waiting(t)) a = `<div class="tmx-turn-a"><span class="tmx-av me">我</span><div class="tmx-tc"><div class="tmx-wait"><span class="tmx-spin"></span><span data-wait="${esc(t.mid)}">${esc(waitText(t, m))}</span>${turnActions(t)}</div></div></div>`;
      else if (t.state === 'failed') {
        // 本机分身目录、权限守卫等原因没起成会话：失败旁边直接给「编辑分身」。
        const fix = !t.sessionId && t.avatarId && (data?.me?.avatars || []).some(x => x.id === t.avatarId) ? `<span class="tmx-facts"><button type="button" class="tmx-btn s" data-act="av-edit" data-id="${esc(t.avatarId)}">编辑分身</button></span>` : '';
        a = `<div class="tmx-turn-a"><span class="tmx-av me">我</span><div class="tmx-tc"><div class="tmx-fail">${esc(t.reason || '作答失败')}${fix}</div></div></div>`;
      }
      return q + a;
    }
    const q = `<div class="tmx-turn-u"><div class="tmx-um"><b>我</b> · ${esc(when(t.at))}${t.type === 'tell' ? ' · 告知，无需回复' : ''}</div><div class="tmx-bubble">${esc(t.q)}</div></div>`;
    let a = '';
    if (t.type === 'tell' && t.state === 'delivered') return q + `<div class="tmx-told">${stateChip(t)}</div>`;
    if (t.a) a = `<div class="tmx-turn-a"><span class="tmx-av">${initial(m.name)}</span><div class="tmx-tc"><div class="tmx-th"><b>${esc(m.name)} · ${esc(avName)}</b><span>${esc(when(t.aAt))}</span>${t.state === 'failed' ? stateChip(t) : t.state === 'reply-pending' ? '<span class="tmx-chip b">回复正在写入发问会话</span>' : `<span class="tmx-chip g">✓ 已回复${t.took ? ' · ' + secs(t.took) : ''}</span>`}${t.state === 'unknown' ? '<span class="tmx-chip w" title="Hub 重启时未能确认是否已写入发问会话">未确认写入</span>' : ''}</div>
        ${backstageHtml(t.process, 'bs:' + t.mid, '作答过程')}<div class="tmx-answer">${markdown(t.a)}</div></div></div>`;
    else if (waiting(t)) a = `<div class="tmx-turn-a"><span class="tmx-av">${initial(m.name)}</span><div class="tmx-tc"><div class="tmx-th"><b>${esc(m.name)} · ${esc(avName)}</b>${stateChip(t)}</div>
        <div class="tmx-wait"><span class="tmx-spin"></span><span data-wait="${esc(t.mid)}">${esc(liveLine(t, m))}</span>${turnActions(t)}</div>
        ${t.progress ? backstageHtml(t.progress, 'bs:' + t.mid, '后台') : ''}
        ${t.progress && t.progress.text ? `<div class="tmx-answer live">${markdown(t.progress.text)}<span class="tmx-caret"></span></div>` : ''}</div></div>`;
    else a = `<div class="tmx-turn-a"><span class="tmx-av">${initial(m.name)}</span><div class="tmx-tc"><div class="tmx-th"><b>${esc(m.name)}</b>${stateChip(t)}</div>
        <div class="tmx-fail">${esc(t.reason || (OUT_STATE[t.state] || [t.state])[0])}${turnActions(t) ? `<span class="tmx-facts">${turnActions(t)}</span>` : ''}</div></div></div>`;
    return q + a;
  }
  function streamHtml() {
    if (view.kind === 'me') return meHtml();
    if (view.kind === 'legacy') {
      const l = (data?.legacy || []).find(x => x.id === view.id) || {};
      return `<div class="tmx-welcome"><span class="tmx-av xl">${initial(l.nick)}</span><h3>${esc(l.nick || '对方')}还不是你的队友</h3>
        <p>${l.oldVersion ? '对方的 AI HUB-H 版本过旧，请对方先「检查更新」，再' : '旧团队升级后需要重新确认一次：'}点下面按钮生成一条邀请发给对方，对方粘贴加入后就能互相提问。</p>
        <div class="tmx-wacts"><button type="button" class="tmx-btn p" data-act="invite">生成邀请</button><button type="button" class="tmx-btn" data-act="remove" data-id="${esc(l.id)}">不再显示</button></div></div>`;
    }
    const m = mateOf(view.mateId);
    if (!m) {
      return `<div class="tmx-welcome"><h3>还没有队友</h3><p>邀请同事成为队友后，就能像用自己的 CodeAgent 一样问对方电脑上的分身；对方也能问你。</p>
        <div class="tmx-wacts"><button type="button" class="tmx-btn p" data-act="invite">邀请队友</button><button type="button" class="tmx-btn" data-act="join">粘贴邀请加入</button></div></div>`;
    }
    if (view.kind === 'new' || (view.kind === 'conv' && !convOf(m.id, view.conv) && !turns.length)) {
      const avs = m.avatars || [];
      const pick = view.avatarId ?? (avs[0]?.id || '');
      const cards = avs.map(a => `<button type="button" class="tmx-avcard${pick === a.id ? ' on' : ''}" data-pick="${esc(a.id)}"><b>${esc(a.name)}${a.isDefault ? '<span class="tmx-chip">默认</span>' : ''}${a.access === 'full' ? '<span class="tmx-chip r">全开</span>' : '<span class="tmx-chip g">只读</span>'}</b>
          <small>${esc(a.desc || '（没写说明）')}</small><span class="tmx-cfg">${esc(configLine({ kind: a.kind, access: a.access, opts: { model: a.model } }))}</span>${a.visibility ? `<span class="tmx-cfg">作答过程：${esc(VIS_LABEL[a.visibility])}</span>` : ''}</button>`).join('');
      const why = !canAsk(m) ? (m.rejectedMe ? '对方已不再把你当队友，暂时不能提问。' : '对方版本过旧，请对方先「检查更新」。') : '';
      return `<div class="tmx-welcome"><span class="tmx-av xl">${initial(m.name)}<i class="tmx-dot ${m.online ? 'g' : ''}"></i></span><h3>问${esc(m.name)}</h3>
        <p>${why || '选一个分身。新对话在对方电脑上新开一个干净的会话，之后的追问都接着这个会话聊。'}</p>
        ${avs.length ? `<div class="tmx-avcards">${cards}<button type="button" class="tmx-avcard auto${pick === '' ? ' on' : ''}" data-pick=""><b>不指定</b><small>由对方按分身说明自动挑一个</small></button></div>` : `<p class="tmx-hint">${m.online ? '对方还没有分身信息，可以直接提问，由对方自动挑选。' : '还没读到对方的分身，对方上线后自动出现；现在提问会排队。'}</p>`}</div>`;
    }
    const c = convOf(m.id, view.conv) || { dir: 'out', avatarName: '', avatarId: view.avatarId || '' };
    let body = '', lastDay = '';
    for (const t of turns) {
      const d = dayLabel(t.at);
      if (d !== lastDay) { body += `<div class="tmx-day">${esc(d)}</div>`; lastDay = d; }
      body += turnHtml(t, m, c);
    }
    const note = c.dir === 'at' ? `<div class="tmx-notice">这段是你在主页会话「${esc(c.title)}」里用 @ 问${esc(m.name)}的，回复已自动送回那个会话。这里只汇总查看；要追问请回原会话，或开一个新对话。</div>`
      : c.dir === 'in' ? `<div class="tmx-notice">${esc(m.name)}来问你的分身，由分身按你设的配置自动作答，你不需要回复。</div>` : '';
    return `<div class="tmx-col">${note}${body}</div>`;
  }
  function composerHtml() {
    if (view.kind === 'me' || view.kind === 'legacy') return '';
    const m = mateOf(view.mateId);
    if (!m) return '';
    const c = view.kind === 'conv' ? convOf(m.id, view.conv) : null;
    if (c && c.dir === 'in') {
      const busyT = turns.slice().reverse().find(t => waiting(t));
      const bound = (m.boundAvatarIds || []).includes(c.avatarId);
      const text = busyT ? '● 我的分身正在作答' : c.state === 'failed' ? `这次来问没有作答成功：${esc(c.reason || '原因未知')}`
        : bound ? `分身已答完；${esc(m.name)}再来追问会接着这个会话` : `分身已答完；${esc(m.name)}下次来问会开一个新会话`;
      return `<div class="tmx-rbar"><span>${text}</span><span class="tmx-hacts">
        ${busyT && busyT.sessionId ? `<button type="button" class="tmx-btn d" data-act="stop-visitor" data-id="${esc(busyT.sessionId)}">停止</button>` : ''}
        ${bound && !busyT ? `<button type="button" class="tmx-btn" data-act="reset-thread" data-id="${esc(m.id)}" data-avatar="${esc(c.avatarId || '')}" title="下次对方再来问这个分身时，开一个干净的新会话">重置话题</button>` : ''}</span></div>`;
    }
    if (c && c.dir === 'at') {
      return `<div class="tmx-rbar"><span>追问请回到原会话，或在这里开一个新对话</span><span class="tmx-hacts"><button type="button" class="tmx-btn" data-open-session="${esc(c.sessionId)}">回到原会话</button>${canAsk(m) ? `<button type="button" class="tmx-btn p" data-new="${esc(m.id)}" data-avatar="${esc(c.avatarId || '')}">新对话</button>` : ''}</span></div>`;
    }
    if (!canAsk(m)) return `<div class="tmx-rbar"><span>${m.rejectedMe ? '对方已不再把你当队友，暂时不能提问' : '对方版本过旧，不支持提问；请对方先「检查更新」'}</span></div>`;
    const avId = c ? c.avatarId : (view.avatarId ?? ((m.avatars || [])[0]?.id || ''));
    const av = avatarOf(m, avId);
    const avName = c ? (c.avatarName || av?.name || '对方挑的分身') : (av?.name || '由对方挑分身');
    const status = [`<i class="tmx-dot ${m.online ? 'g' : ''}"></i>${m.online ? `${esc(m.name)}在线` : `${esc(m.name)}不在线 · 发出后排队，对方上线自动送达`}`, `问的是「${esc(avName)}」`];
    if (c && turns.length) status.push(m.multiThread ? '对方记得本对话前面的内容' : '对方版本较旧，各对话共用同一段上下文');
    const access = av ? (av.access === 'full' ? '<span class="tmx-chip r" title="对方给这个分身设的来访权限">全开</span>' : '<span class="tmx-chip g" title="对方给这个分身设的来访权限：只能读分身目录">只读</span>') : '';
    return `<div class="tmx-composer"><div class="tmx-cst">${status.join(' · ')}</div>
      <textarea data-slot="ask" rows="3" placeholder="问${esc(m.name)}的「${esc(avName)}」…（${enterMode() === 'newline' ? 'Enter 换行，Ctrl+Enter 发送' : 'Enter 发送，Shift+Enter 换行'}）">${esc(drafts.get(viewKey()) || '')}</textarea>
      <div class="tmx-cbar">${access}${av ? `<span class="tmx-cfg">${esc(configLine({ kind: av.kind, access: av.access, opts: { model: av.model } }))}</span>` : ''}
        <button type="button" class="tmx-send" data-act="send" title="发送（${enterMode() === 'newline' ? 'Ctrl+Enter' : 'Enter'}）" aria-label="发送">${sending ? '…' : '↑'}</button></div></div>`;
  }
  function paintSend() {
    const btn = root?.querySelector('[data-act="send"]');
    const ta = root?.querySelector('[data-slot="ask"]');
    if (btn) { btn.disabled = sending || !(ta && ta.value.trim()); btn.textContent = sending ? '…' : '↑'; btn.classList.toggle('busy', sending); }
  }
  // 分身白名单标签（仅限部分队友时展示，默认全员可见不额外喧宾夺主）
  function aclChip(a) {
    if (!Array.isArray(a?.allowedMates)) return '';
    const n = a.allowedMates.length;
    if (!n) return '<span class="tmx-chip w" title="暂未勾选任何队友，目前无人可见或可提问此分身">限 0 位队友</span>';
    const names = a.allowedMates.map(id => mateOf(id)?.name || id.slice(0, 6)).join('、');
    return `<span class="tmx-chip b" title="仅指定队友可见与提问：${esc(names)}">限 ${n} 位队友</span>`;
  }
  // 我的分身与接待（中间）
  function meHtml() {
    const me = data?.me || {}, r = data?.reception || {};
    const list = me.avatars || [];
    const recap = Array.isArray(me.todayIncoming) ? me.todayIncoming : [];
    const FULL_WARN = '全开：队友的提问能在你电脑上读写文件、执行命令（含身份密钥、其他会话记录），只给完全信任的人用';
    const recapRows = recap.map(item => `<button type="button" class="tmx-recap-row" data-conv="${esc(item.conv)}" data-mate="${esc(item.mateId)}">
        <span class="tmx-recap-head"><b>${esc(item.mateName)}</b><span class="tmx-recap-arrow">→</span><span>${esc(item.avatarName)}</span>${stateChip({ dir: 'in', state: item.state, reason: item.reason })}<span class="tmx-recap-time">${esc(when(item.at))}</span></span>
        <span class="tmx-recap-q">问：${esc(item.question || '（空）')}</span>
        ${item.answer ? `<span class="tmx-recap-a">答：${esc(item.answer)}</span>` : ''}</button>`).join('');
    const recapOpen = openBs.has('recap:today') || (recap.length > 0 && !openBs.has('recap:today:closed'));
    const recapHtml = `<details class="tmx-recap" data-bs="recap:today"${recapOpen ? ' open' : ''}><summary><b>今日代答记录</b><span class="tmx-chip${recap.length ? ' g' : ''}">${recap.length} 条</span><span class="tmx-sub">${recap.length ? '点任意一条跳去查看完整对话' : '今天还没有队友来问你的分身'}</span></summary>
      ${recap.length ? `<div class="tmx-recap-list">${recapRows}</div>` : '<p class="tmx-note tmx-recap-empty">有队友来问时，你的分身会自动按配置作答，并把今天的问答摘要汇总在这里方便复盘。</p>'}</details>`;
    const cards = list.map(a => `<div class="tmx-avcard static"><b>${esc(a.name)}${a.isDefault ? '<span class="tmx-chip">默认</span>' : ''}${a.reception === 'paused' ? '<span class="tmx-chip w">已暂停接待</span>' : ''}${a.access === 'full' ? '<span class="tmx-chip r">全开</span>' : '<span class="tmx-chip g">只读</span>'}${aclChip(a)}${visChip(a.visibility)}</b>
        <small>${esc(a.desc || '（没写说明）')}</small>${a.access === 'full' ? `<p class="tmx-warn">${esc(FULL_WARN)}</p>` : ''}<span class="tmx-cfg">${esc(configLine(a))}</span><span class="tmx-cfg tmx-path" title="${esc(a.cwd)}">目录：${esc(a.cwd || '')}</span>
        <span class="tmx-cardops"><button type="button" class="tmx-btn s" data-act="av-test" data-id="${esc(a.id)}" title="在本机用真实分身配置试问一轮，不入网、不记入往来">试问</button><button type="button" class="tmx-btn s" data-act="av-edit" data-id="${esc(a.id)}">编辑</button>${list.length > 1 ? `<button type="button" class="tmx-btn s d" data-act="av-del" data-id="${esc(a.id)}">删除</button>` : ''}</span></div>`);
    cards.push('<button type="button" class="tmx-avcard add" data-act="av-new"><b>＋ 新建分身</b><small>内置 3 个常用模板，也可在主页会话上右键「设为团队分身」</small></button>');
    return `<div class="tmx-me">${recapHtml}<div class="tmx-sec">我的分身<span class="tmx-sub">队友来问时，Hub 用分身的配置在它的工作目录起会话作答</span></div>
      <div class="tmx-avcards grid">${cards.join('')}</div>
      <p class="tmx-note">每个分身有「来访权限」：只读档只能读分身工作目录里的文件，不能写、不能执行命令；全开档与你本机会话权限相同。两档都不能使用 hub 和组队命令。</p>
      <div class="tmx-sec">接待设置</div>
      <label class="tmx-field"><span>每位队友每天可问</span><input type="number" min="0" max="500" data-field="dailyLimit" value="${esc(r.dailyLimit ?? 20)}"><span>次</span></label>
      <label class="tmx-switch"><input type="checkbox" data-field="dnd" ${r.dnd ? 'checked' : ''}><span>勿扰：暂不接待队友来问（对方会看到「勿扰」）</span></label>
      <p class="tmx-note">队友来问直接按分身配置起会话作答，出现在左栏对应队友目录下、标「来问」，不弹窗、不抢焦点。</p></div>`;
  }

  // ---------- 右栏 ----------
  function infoHtml() {
    const collapsed = !!ui.rpCollapsed;
    const head = t => `<div class="tmx-ih"><b>${collapsed ? '' : esc(t)}</b><button type="button" data-act="rp" title="${collapsed ? '展开' : '收起'}" aria-label="${collapsed ? '展开右栏' : '收起右栏'}">${collapsed ? '‹' : '›'}</button></div>`;
    if (view.kind === 'me') {
      const me = data?.me || {};
      const addr = me.ip ? `${me.ip}${me.port ? ':' + me.port : ''}` : '未读到内网 IP';
      const cands = Array.isArray(me.ipCandidates) ? me.ipCandidates : [];
      const curOver = String(me.ipOverride || '');
      const staleOver = curOver && !cands.includes(curOver);
      const ipPick = (cands.length > 1 || !!curOver)
        ? `<label class="tmx-field col"><span>网卡地址</span><select data-field="ipOverride"><option value="" ${!curOver ? 'selected' : ''}>自动${cands[0] ? `（${esc(cands[0])}）` : ''}</option>${staleOver ? `<option value="${esc(curOver)}" selected>${esc(curOver)}（当前未检测到）</option>` : ''}${cands.map(ip => `<option value="${esc(ip)}" ${curOver === ip ? 'selected' : ''}>${esc(ip)}</option>`).join('')}</select></label>` : '';
      const invites = (data?.invites || []).slice(-3).reverse();
      const rejects = (data?.rejects || []).slice(0, 5);
      return head('本机') + (collapsed ? `<div class="tmx-icol"><span class="tmx-av me">${initial(me.nick || '我')}</span></div>` : `<div class="tmx-ib">
        <div class="tmx-who"><span class="tmx-av me big">${initial(me.nick || '我')}<i class="tmx-dot ${me.listening ? 'g' : ''}"></i></span><div><b>${esc(me.nick || '我')}</b><small>我 · ${(me.avatars || []).length} 个分身</small></div></div>
        <dl class="tmx-kv"><dt>状态</dt><dd class="tmx-listen">${me.listening ? '可接待' : '待机'}<button type="button" class="tmx-link" data-act="poll-now">刷新状态</button></dd><dt>今天往来</dt><dd>${esc(me.today || 0)} 次</dd></dl>
        <details class="tmx-network" data-bs="me:network"${openBs.has('me:network') || (staleOver && !openBs.has('me:network:closed')) ? ' open' : ''}>
          <summary>连接与诊断${staleOver ? ' · 网卡地址失效' : ''}</summary>
          <dl class="tmx-kv"><dt>地址</dt><dd title="${esc(addr)}">${esc(addr)}</dd><dt>版本</dt><dd>${esc(me.ver)}</dd></dl>
        ${ipPick}<div class="tmx-iacts"><button type="button" class="tmx-btn s" data-act="open-firewall">放行防火墙端口</button></div></details>
        ${invites.length ? `<div class="tmx-isec">待使用邀请（${data.invites.length}）</div><ul class="tmx-inv">${invites.map(v => `<li><span>有效至 ${esc(when(v.exp))}</span><button type="button" class="tmx-btn s d" data-act="invite-revoke" data-id="${esc(v.inviteId)}">撤销</button></li>`).join('')}</ul>` : ''}
        ${rejects.length ? `<div class="tmx-isec">最近被拒绝的请求</div><ul class="tmx-rej">${rejects.map(r => `<li><span class="tmx-time">${esc(when(Date.parse(r.at)))}</span><span>${esc(r.ip || '未知地址')}</span><b>${esc(WHY[r.why] || r.why)}</b></li>`).join('')}</ul>` : ''}</div>`);
    }
    if (view.kind === 'legacy') return head('成员信息') + (collapsed ? '' : '<div class="tmx-ib"><p class="tmx-note">对方是旧团队里的成员，还不是队友：不能问对方，对方也问不了你。生成一条邀请发给对方，对方粘贴加入后就成为队友。</p></div>');
    const m = mateOf(view.mateId);
    if (!m) return head('成员信息');
    if (collapsed) return head('') + `<div class="tmx-icol"><span class="tmx-av">${initial(m.name)}<i class="tmx-dot ${m.online ? 'g' : ''}"></i></span></div>`;
    const c = view.kind === 'conv' ? convOf(m.id, view.conv) : null;
    const curAv = c ? c.avatarId : (view.avatarId ?? '');
    const r = data?.reception || {};
    const via = m.via === 'migrated' ? '旧团队自动升级' : '邀请码';
    const avs = (m.avatars || []).map(a => `<div class="tmx-iav${a.id === curAv && c?.dir !== 'in' ? ' on' : ''}"><b>${esc(a.name)}${a.isDefault ? '<span class="tmx-chip">默认</span>' : ''}${a.access === 'full' ? '<span class="tmx-chip r">全开</span>' : '<span class="tmx-chip g">只读</span>'}</b>
        <small>${esc(a.desc || '（没写说明）')}</small><small class="tmx-cfg">${esc(configLine({ kind: a.kind, access: a.access, opts: { model: a.model } }))}${a.visibility ? ` · 作答过程：${esc(VIS_LABEL[a.visibility])}` : ''}</small></div>`).join('');
    return head('成员信息') + `<div class="tmx-ib">
      <div class="tmx-who"><span class="tmx-av big">${initial(m.name)}<i class="tmx-dot ${m.online ? 'g' : ''}"></i></span><div><b>${esc(m.name)}</b><small>${m.rejectedMe ? '对方已不认你' : m.online ? '在线' : '不在线'}${m.lastOkAt ? ' · 上次在线 ' + esc(when(m.lastOkAt)) : ''}</small>${m.nick && m.alias ? `<small>本名 ${esc(m.nick)}</small>` : ''}</div></div>
      <div class="tmx-isec">他的分身${c && c.dir !== 'in' ? '（本对话用的已标出）' : ''}</div>${avs || '<p class="tmx-note">还没读到对方的分身，对方上线后自动出现。</p>'}
      <div class="tmx-isec">往来</div>
      <dl class="tmx-kv"><dt>今天</dt><dd>${esc(m.today || 0)} 次</dd><dt>版本</dt><dd>${esc(m.ver || '未知')}${m.supported === false ? '（过旧）' : m.multiThread ? '' : '（不支持多对话）'}</dd><dt>成为队友</dt><dd>${esc(via)}</dd></dl>
      <div class="tmx-isec">我的设置</div>
      <label class="tmx-field"><span>备注名</span><input type="text" maxlength="24" data-field="alias" data-id="${esc(m.id)}" value="${esc(m.alias || '')}" placeholder="${esc(m.nick || '')}"></label>
      <label class="tmx-field"><span>他每天可问</span><input type="number" min="0" max="500" data-field="perMate" data-id="${esc(m.id)}" value="${esc(m.perMateLimit ?? '')}" placeholder="${esc(r.dailyLimit ?? 20)}"><span>次</span></label>
      <div class="tmx-iacts"><button type="button" class="tmx-btn s" data-act="poll-now">测连通</button>${m.hasThread ? `<button type="button" class="tmx-btn s" data-act="reset-thread" data-id="${esc(m.id)}" title="清除来访会话复用，下次对方再来问时新开干净上下文">重置话题</button>` : ''}<button type="button" class="tmx-btn s d" data-act="remove" data-id="${esc(m.id)}">移除队友</button></div></div>`;
  }

  // ---------- 弹窗（邀请、加入、分身编辑、删除确认） ----------
  function modalHtml() {
    if (!modal) return '';
    let body = '';
    const FULL_WARN = '全开：队友的提问能在你电脑上读写文件、执行命令（含身份密钥、其他会话记录），只给完全信任的人用';
    if (modal.kind === 'invite') {
      body = modal.line
        ? `<h3>把这一行发给队友</h3><p class="tmx-note">对方在「团队」页点「加入」粘贴即可。一人一码，30 分钟内有效，用过即废。</p>
          <div class="tmx-line" data-slot="line">${esc(modal.line)}</div>
          <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="invite">再生成一条</button><button type="button" class="tmx-btn p" data-act="copy">${modal.copied ? '已复制' : '复制'}</button><button type="button" class="tmx-btn" data-act="close">完成</button></div>`
        : `<h3>正在生成邀请…</h3><p class="tmx-note">${esc(modal.error || '正在启动内网通道，通常 1–2 秒。')}</p><div class="tmx-mact">${modal.error ? '<button type="button" class="tmx-btn p" data-act="invite">重试</button>' : ''}<button type="button" class="tmx-btn" data-act="close">关闭</button></div>`;
    } else if (modal.kind === 'join') {
      body = `<h3>加入：粘贴队友发来的那一行</h3><textarea data-slot="join" rows="3" placeholder="AI HUB-H 队友邀请：…  地址 http://…  邀请码 XXXX-XXXX-XXXX">${esc(modal.text || '')}</textarea>
        ${modal.error ? `<p class="tmx-err">${esc(modal.error)}</p>` : ''}
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn p" data-act="join-go" ${modal.busy ? 'disabled' : ''}>${modal.busy ? '正在连接对方…' : '加入'}</button></div>`;
    } else if (modal.kind === 'avatar') {
      const a = modal.avatar || {};
      const isFull = (a.access || DEFAULT_ACCESS) === 'full';
      const kindVal = isFull ? (a.kind || 'codeagent') : 'codeagent';
      const aclRestricted = Array.isArray(a.allowedMates);
      const aclSet = new Set(aclRestricted ? a.allowedMates : []);
      const mateList = mates();
      const presetsBar = !a.id ? `<div class="tmx-presets"><span class="tmx-presets-lb">快速模板</span>${AVATAR_PRESETS.map(p => `<button type="button" class="tmx-preset-btn${modal.preset === p.id ? ' on' : ''}" data-act="av-preset" data-id="${esc(p.id)}" title="${esc(p.desc)}">${esc(p.icon)} ${esc(p.name)}</button>`).join('')}</div>` : '';
      const aclBox = `<div class="tmx-acl-box"><label class="tmx-field col"><span>谁能问这个分身（按项目隔离）</span><select data-slot="av-acl-mode"><option value="all" ${!aclRestricted ? 'selected' : ''}>全部队友（默认）</option><option value="subset" ${aclRestricted ? 'selected' : ''}>仅指定队友（未勾选的队友看不到也问不了）</option></select></label>
        ${aclRestricted ? (mateList.length ? `<div class="tmx-acl-mates">${mateList.map(m => `<label class="tmx-acl-opt"><input type="checkbox" data-slot="av-acl-mate" value="${esc(m.id)}" ${aclSet.has(m.id) ? 'checked' : ''}><span>${esc(m.name)}</span></label>`).join('')}</div>` : '<p class="tmx-note">当前还没有队友，保存后可在加完队友再回来勾选。</p>') : ''}</div>`;
      body = `<h3>${a.id ? '编辑分身' : '新建分身'}</h3>
        ${presetsBar}
        <label class="tmx-field col"><span>名称</span><input type="text" maxlength="30" data-slot="av-name" value="${esc(a.name || '')}" placeholder="例如：调度算法"></label>
        <label class="tmx-field col"><span>一句话说明（给队友的 agent 挑选用）</span><input type="text" maxlength="120" data-slot="av-desc" value="${esc(a.desc || '')}" placeholder="例如：回答调度与资源分配相关问题"></label>
        <label class="tmx-field col"><span>工作目录（来访会话在这里起）</span><span class="tmx-dirrow"><input type="text" data-slot="av-cwd" value="${esc(a.cwd || '')}" placeholder="不填用 Hub 专门建的空目录"><button type="button" class="tmx-btn s" data-act="pick-dir">选择…</button></span></label>
        <div class="tmx-grid2">
          <label class="tmx-field col"><span>AI 种类</span><select data-slot="av-kind" ${isFull ? '' : 'disabled'}>${[['codeagent', 'CodeAgent'], ['claude', 'Claude Code'], ['codex', 'Codex']].map(([v, l]) => `<option value="${v}" ${kindVal === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="tmx-field col"><span>模型${isFull ? '（留空用该 AI 的默认模型）' : '（只读档固定用默认模型）'}</span><input type="text" data-slot="av-model" value="${esc(isFull ? (a.opts?.model || '') : '')}" placeholder="${isFull ? '默认' : '只读档使用默认模型'}" ${isFull ? '' : 'disabled'}></label>
          <label class="tmx-field col"><span>来访权限</span><select data-slot="av-access">${[['readonly', '只读（只能读分身目录内的文件，仅 CodeAgent）'], ['full', '全开（能读写文件、执行命令）']].map(([v, l]) => `<option value="${v}" ${(a.access || DEFAULT_ACCESS) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="tmx-field col"><span>队友能看到的作答过程</span><select data-slot="av-vis">${VIS.map(([v, l]) => `<option value="${v}" ${(a.visibility || 'process') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="tmx-field col"><span>接待方式</span><select data-slot="av-recv"><option value="auto" ${a.reception !== 'paused' ? 'selected' : ''}>自动接待</option><option value="paused" ${a.reception === 'paused' ? 'selected' : ''}>暂停接待</option></select></label>
        </div>
        ${aclBox}
        <p class="tmx-note">作答过程 · ${esc(VIS_LABEL[a.visibility || 'process'])}：${esc(VIS_NOTE[a.visibility || 'process'])}。</p>
        <p class="tmx-note">${a.id ? `当前配置：${esc(configLine(a))}。` : '新建时默认全开档（AI 种类与模型取主页默认）；只读档可在「来访权限」里选。'}${isFull ? '<button type="button" class="tmx-link" data-act="av-default">改用主页默认配置</button>' : ''}</p>
        ${isFull ? `<p class="tmx-warn">${esc(FULL_WARN)}。</p>` : '<p class="tmx-note">只读：来访会话只能读这个分身工作目录里的文件，不能写文件、不能执行命令，读不到身份密钥、Hub 数据和其他会话记录；只支持 CodeAgent。注意：CodeAgent 启动时会自动读入所用账号自己的说明与记忆文件，这部分守卫拦不到。工作目录不能是盘符根、用户主目录，也不能放在或包含 Hub 数据、~/.ssh 等受保护目录。</p>'}
        ${modal.error ? `<p class="tmx-err">${esc(modal.error)}</p>` : ''}
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn p" data-act="av-save" ${modal.busy ? 'disabled' : ''}>${modal.busy ? '保存中…' : '保存'}</button></div>`;
    } else if (modal.kind === 'self-test') {
      const av = (data?.me?.avatars || []).find(x => x.id === modal.id) || {};
      body = `<h3>试问分身「${esc(av.name || modal.name || '分身')}」${av.access === 'full' ? '<span class="tmx-chip r">全开</span>' : '<span class="tmx-chip g">只读</span>'}</h3>
        <p class="tmx-note">用这个分身的真实配置在本机试跑一轮，验证目录、配置${av.access === 'full' ? '' : '和只读守卫'}是否顺畅；不发给队友，也不计入往来和每日次数。</p>
        <textarea data-slot="st-text" rows="3" placeholder="例如：请简要介绍一下这个目录里的主要模块和入口文件">${esc(modal.text || '')}</textarea>
        ${modal.busy ? '<div class="tmx-wait tmx-st-wait"><span class="tmx-spin"></span><span>正在本机试答（通常 15–45 秒）…</span></div>' : ''}
        ${modal.error ? `<p class="tmx-err">${esc(modal.error)}</p>` : ''}
        ${modal.answer ? `<div class="tmx-st-res"><div class="tmx-th"><span class="tmx-chip g">✓ 试答成功${modal.tookMs ? ' · ' + secs(modal.tookMs) : ''}</span>${modal.sessionId ? `<button type="button" class="tmx-btn s" data-open-session="${esc(modal.sessionId)}">在主页查看试答会话</button>` : ''}</div><div class="tmx-answer">${markdown(modal.answer)}</div></div>` : ''}
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="st-sample" ${modal.busy ? 'disabled' : ''}>填示例问题</button><button type="button" class="tmx-btn" data-act="close">关闭</button><button type="button" class="tmx-btn p" data-act="st-run" ${modal.busy ? 'disabled' : ''}>${modal.busy ? '试答中…' : '开始试问'}</button></div>`;
    } else if (modal.kind === 'multi-ask') {
      const askable = mates().filter(canAsk);
      if (!modal.sent) {
        const picked = modal.picked || {};
        const pickedCount = Object.keys(picked).length;
        const rows = askable.map(m => {
          const on = Object.prototype.hasOwnProperty.call(picked, m.id);
          const avs = m.avatars || [];
          const avVal = on ? picked[m.id] : (avs[0]?.id || '');
          const sel = on ? `<select data-slot="ma-av" data-mate="${esc(m.id)}"><option value="" ${!avVal ? 'selected' : ''}>由对方自动挑</option>${avs.map(a => `<option value="${esc(a.id)}" ${avVal === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>` : '';
          return `<div class="tmx-ma-row${on ? ' on' : ''}"><label class="tmx-ma-chk"><input type="checkbox" data-slot="ma-mate" value="${esc(m.id)}" ${on ? 'checked' : ''}><i class="tmx-dot ${m.online ? 'g' : ''}"></i><b>${esc(m.name)}</b><small>${m.online ? '在线' : '不在线'}</small></label>${sel}</div>`;
        }).join('');
        body = `<h3>👥 同时问多位队友（小组会诊）</h3>
          <p class="tmx-note">勾选 2–5 位队友，同一个问题并行发给他们的分身；答复会并排汇总在这里，也各自保留在对应对话中方便继续追问。</p>
          <div class="tmx-ma-list">${rows || '<p class="tmx-note">还没有可提问的队友。</p>'}</div>
          <textarea data-slot="ma-text" rows="3" placeholder="输入想同时向多位队友确认的问题…">${esc(modal.text || '')}</textarea>
          ${modal.error ? `<p class="tmx-err">${esc(modal.error)}</p>` : ''}
          <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn p" data-act="ma-send" ${modal.busy || !pickedCount ? 'disabled' : ''}>${modal.busy ? '正在发出…' : `并行发出（已选 ${pickedCount} 位）`}</button></div>`;
      } else {
        const results = modal.results || [];
        const cards = results.map(r => {
          const t = (modal.live && modal.live[r.mateId]) || null;
          const st = (t && t.state) || r.state || (r.ok ? 'queued' : 'failed');
          const reason = (t && t.reason) || r.error || '';
          const ans = (t && t.a) || '';
          const jump = r.conv ? `<button type="button" class="tmx-btn s" data-act="ma-jump" data-mate="${esc(r.mateId)}" data-conv="${esc(r.conv)}">去对话追问</button>` : '';
          return `<div class="tmx-ma-card"><div class="tmx-ma-ch"><b>${esc(r.mateName)}</b>${stateChip({ dir: 'out', state: st, reason })}${jump}</div>
            ${ans ? `<div class="tmx-answer tmx-ma-ans">${markdown(ans)}</div>` : r.ok ? `<div class="tmx-ma-wait">${PENDING.has(st) ? '<span class="tmx-spin s"></span>' : ''}<span>${esc(reason || (OUT_STATE[st] || ['等待回复'])[0])}</span></div>` : `<div class="tmx-fail">${esc(reason || '发送失败')}</div>`}</div>`;
        }).join('');
        body = `<h3>👥 小组会诊 · 并排进度</h3>
          <div class="tmx-ma-q">问题：${esc(modal.text || '')}</div>
          <div class="tmx-ma-cards">${cards}</div>
          <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="ma-refresh">刷新回复</button><button type="button" class="tmx-btn" data-act="ma-copy">${modal.copied ? '已复制汇总' : '复制汇总'}</button><button type="button" class="tmx-btn p" data-act="close">关闭</button></div>`;
      }
    } else if (modal.kind === 'av-del') {
      body = `<h3>删除分身「${esc(modal.name)}」？</h3><p class="tmx-note">队友之后不能再问这个分身；已有的来访会话保留。</p>
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn dd" data-act="av-del-go" data-id="${esc(modal.id)}">删除</button></div>`;
    } else if (modal.kind === 'remove') {
      body = `<h3>移除队友「${esc(modal.name)}」？</h3><p class="tmx-note">立即生效：之后对方的 agent 发来的任何消息都会被丢弃，不起会话；已有的会话保留。以后要再加，需要重新发邀请。</p>
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn dd" data-act="remove-go" data-id="${esc(modal.id)}">移除</button></div>`;
    }
    return `<div class="tmx-mask"><div class="tmx-modal${modal.kind === 'multi-ask' || modal.kind === 'self-test' ? ' wide' : ''}" role="dialog">${body}</div></div>`;
  }
  // 重画前把弹窗里正在填的内容收进状态，重画后原样回填，不丢草稿。禁用控件不读回，避免只读⇄全开来回切换时抹掉全开配置。
  function captureDraft() {
    if (!root || !modal) return;
    const val = slot => { const el = root.querySelector(`[data-slot="${slot}"]`); return el && !el.disabled ? el.value : undefined; };
    if (modal.kind === 'avatar') {
      const a = { ...(modal.avatar || {}) }, o = { ...(a.opts || {}) };
      for (const [slot, key] of [['av-name', 'name'], ['av-desc', 'desc'], ['av-cwd', 'cwd'], ['av-kind', 'kind'], ['av-recv', 'reception'], ['av-access', 'access'], ['av-vis', 'visibility']]) { const v = val(slot); if (v !== undefined) a[key] = v; }
      const m = val('av-model'); if (m !== undefined) o.model = m;
      const aclMode = val('av-acl-mode');
      if (aclMode === 'all') a.allowedMates = null;
      else if (aclMode === 'subset') {
        const boxes = [...root.querySelectorAll('[data-slot="av-acl-mate"]')];
        if (boxes.length) a.allowedMates = boxes.filter(el => el.checked).map(el => el.value);
        else if (!Array.isArray(a.allowedMates)) a.allowedMates = [];
      }
      modal.avatar = { ...a, opts: o };
    } else if (modal.kind === 'join') { const v = val('join'); if (v !== undefined) modal.text = v; }
    else if (modal.kind === 'self-test') { const v = val('st-text'); if (v !== undefined) modal.text = v; }
    else if (modal.kind === 'multi-ask' && !modal.sent) { const v = val('ma-text'); if (v !== undefined) modal.text = v; }
  }
  function renderModal({ capture = true } = {}) {
    if (!root) return;
    if (capture) captureDraft();
    region('modal').innerHTML = modalHtml();
    if (modal && modal.kind === 'join') root.querySelector('[data-slot="join"]')?.focus();
    if (modal && modal.kind === 'self-test' && !modal.busy && !modal.answer) root.querySelector('[data-slot="st-text"]')?.focus();
    if (modal && modal.kind === 'multi-ask' && !modal.sent) root.querySelector('[data-slot="ma-text"]')?.focus();
  }
  async function refreshMultiAsk() {
    if (!modal || modal.kind !== 'multi-ask' || !modal.sent) return;
    const cur = modal;
    const live = { ...(cur.live || {}) };
    await Promise.all((cur.results || []).map(async r => {
      if (!r.ok || !r.conv) return;
      try {
        const res = await call('conv-turns', { mateId: r.mateId, conv: r.conv });
        const last = (res.turns || []).find(t => t.mid === r.mid) || (res.turns || []).slice(-1)[0];
        if (last) live[r.mateId] = last;
      } catch { /* 下次刷新再拉 */ }
    }));
    if (modal === cur) { cur.live = live; renderModal({ capture: false }); }
  }

  // ---------- 画 ----------
  let composerKey = '', lastInfo = '';
  function render({ forceComposer = false } = {}) {
    if (!root) return;
    root.classList.toggle('rp-collapsed', !!ui.rpCollapsed);
    if (offline) {
      region('side').innerHTML = '';
      region('head').innerHTML = '<h2>团队</h2>';
      region('banners').innerHTML = '';
      region('stream').innerHTML = '<div class="tmx-lock"><b>纯离线模式下，团队收发已暂停</b><span>可以继续写周报、开组会、复制正文。要恢复收发，请到「设置 → 会话与文件 → 组队与隐私 → 隐私」关闭纯离线模式，已排队的消息会保留。</span><button type="button" class="tmx-btn p" data-act="local-weekly">打开本机周报</button></div>';
      region('composer').innerHTML = ''; composerKey = '';
      region('info').innerHTML = ''; lastInfo = '';
      const st = region('stream'); st.__html = ''; st.dataset.view = '';
      return;
    }
    if (!data) { region('stream').innerHTML = `${bannersHtml()}<div class="tmx-loading">正在读取队友…</div>`; return; }
    const tree = root.querySelector('.tmx-tree'), treeTop = tree ? tree.scrollTop : 0;
    renderSide();
    const tree2 = root.querySelector('.tmx-tree'); if (tree2) tree2.scrollTop = treeTop;
    region('head').innerHTML = headHtml();
    region('banners').innerHTML = bannersHtml();
    const stream = region('stream');
    const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40;
    const key = viewKey();
    const switched = stream.dataset.view !== key;
    // 内容没变就不重画：保住滚动位置和正在选中的文字。
    const html = streamHtml();
    // 只差「已等 N 秒」的不算变化（秒数由每秒走表更新）；重画时保住步骤列表的滚动位置，原来在底部的跟到最新一步。
    const cmp = html.replace(/(data-wait="[^"]*">[^<]*?)已[等用] [^<·（]*/g, '$1');
    if (switched || cmp !== stream.__html) {
      const keep = new Map([...stream.querySelectorAll('[data-steps]')].map(el => [el.dataset.steps, { top: el.scrollTop, bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 8 }]));
      stream.innerHTML = html; stream.__html = cmp;
      for (const el of stream.querySelectorAll('[data-steps]')) { const k = keep.get(el.dataset.steps); if (!k || k.bottom) el.scrollTop = el.scrollHeight; else el.scrollTop = k.top; }
    }
    stream.dataset.view = key;
    if (switched || atBottom) stream.scrollTop = stream.scrollHeight;
    // 输入框只在换视图（或状态行变了）时重画，免得后台刷新打断打字。
    const ck = `${key}|${composerSig()}`;
    if (forceComposer || ck !== composerKey) {
      const ta = root.querySelector('[data-slot="ask"]');
      const hadFocus = ta && document.activeElement === ta;
      const html = composerHtml();
      const sameView = !forceComposer && composerKey && composerKey.split('|')[0] === key;
      if (sameView && ta && html.includes('data-slot="ask"')) {
        const tmp = document.createElement('div'); tmp.innerHTML = html;
        for (const sel of ['.tmx-cst', '.tmx-cbar']) { const a = region('composer').querySelector(sel), b = tmp.querySelector(sel); if (a && b) a.replaceWith(b); }
        const ph = tmp.querySelector('[data-slot="ask"]')?.placeholder; if (ph) ta.placeholder = ph;
      } else {
        region('composer').innerHTML = html;
        const nta = root.querySelector('[data-slot="ask"]');
        if (nta && (hadFocus || switched)) { nta.focus(); nta.selectionStart = nta.selectionEnd = nta.value.length; }
      }
      composerKey = ck;
    }
    paintSend();
    // 右栏里有输入框：正在填的时候不重画。
    const info = region('info'), act = document.activeElement;
    const ihtml = infoHtml();
    if (!(info.contains(act) && /^(INPUT|SELECT)$/.test(act.tagName)) && ihtml !== lastInfo) { info.innerHTML = ihtml; lastInfo = ihtml; }
    armTick();
  }
  function composerSig() {
    if (view.kind !== 'conv' && view.kind !== 'new') return '';
    const m = mateOf(view.mateId); const c = view.kind === 'conv' ? convOf(view.mateId, view.conv) : null;
    const busyT = turns.slice().reverse().find(t => waiting(t));
    return [m?.online, m?.supported, m?.rejectedMe, m?.multiThread, (m?.avatars || []).map(a => a.id + a.access + a.name).join(','), c?.dir, c?.avatarId, c?.avatarName, turns.length > 0, busyT?.sessionId || '', view.avatarId].join('|');
  }
  // 等待中的「已等 N 秒」每秒走一次，只改那几行字。
  function armTick() {
    const need = turns.some(t => waiting(t));
    if (need && !tickTimer) tickTimer = setInterval(() => {
      if (!isOpen()) return;
      const m = mateOf(view.mateId);
      for (const t of turns) { const el = m && waiting(t) && root.querySelector(`[data-wait="${t.mid}"]`); if (el) el.textContent = t.dir === 'out' ? liveLine(t, m) : waitText(t, m); }
    }, 1000);
    if (!need && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  // ---------- 动作 ----------
  async function act(fn, label, okText = '') {
    if (busy) return;
    busy = label || '处理中';
    let ok = false, res;
    try { res = await fn(); ok = true; } catch (e) { showMessage(e.message || String(e)); } finally { busy = ''; }
    const text = ok ? (typeof okText === 'function' ? okText(res) : okText) : '';
    if (text) showMessage(text);
    lastInfo = ''; composerKey = '';
    const st = root && region('stream'); if (st) st.__html = '';
    await refresh({ force: true });
  }
  async function makeInvite() {
    modal = { kind: 'invite' }; menuOpen = false; renderSide(); renderModal({ capture: false });
    try { const r = await call('invite-create'); modal = { kind: 'invite', line: r.line }; }
    catch (e) { modal = { kind: 'invite', error: e.message }; }
    renderModal({ capture: false });
  }
  async function openConv(mateId, conv) {
    view = { kind: 'conv', mateId, conv }; menuOpen = false;
    turns = []; turnsKey = '';
    render();
    await loadTurns(true);
    render();
    const c = convOf(mateId, conv);
    if (c && c.unread) { try { await call('mark-read', { mateId, conv }); } catch { /* 下次再记 */ } void refresh(); }
  }
  const newConvId = () => require('crypto').randomBytes(8).toString('hex');
  async function sendAsk() {
    const ta = root.querySelector('[data-slot="ask"]');
    const text = (ta?.value || '').trim();
    if (!text || sending) return;
    const m = mateOf(view.mateId);
    if (!m) return;
    const c = view.kind === 'conv' ? convOf(m.id, view.conv) : null;
    const avatarId = c ? (c.avatarId || '') : (view.avatarId ?? ((m.avatars || [])[0]?.id || ''));
    // 已有对话：带上它的编号追问；升级前的老对话没有编号，用 'none' 接着对方那个共用会话；新对话在这里新编一个。
    let conv, convId;
    if (c) { conv = c.conv || (c.id === 'old' ? 'none' : ''); convId = c.id; }
    else if (view.kind === 'conv' && view.pendingConv) { conv = view.pendingConv; convId = view.conv; }
    else { conv = newConvId(); convId = 'c-' + conv; }
    const startKey = viewKey();
    sending = true;
    // 点下去立刻有变化：输入框清空，问题先放进对话流，显示「正在送达」。
    if (ta) ta.value = '';
    drafts.delete(startKey);
    view = { kind: 'conv', mateId: m.id, conv: convId, avatarId, pendingConv: conv === 'none' ? '' : conv };
    const sendKey = viewKey();
    const temp = { mid: 'tmp-' + Date.now(), dir: 'out', q: text, at: Date.now(), state: 'queued', reason: '', a: '' };
    turns = [...(startKey === sendKey ? turns : []), temp];
    if (startKey !== sendKey) turnsKey = '';
    render(); paintSend();
    let r;
    try { r = await ipcRenderer.invoke('teammates:direct-ask', { mateId: m.id, avatarId, text, conv }); } catch (e) { r = { ok: false, error: e.message }; }
    sending = false;
    if (r && r.ok !== false) {
      if (r.state === 'queued' && !m.online) showMessage('对方不在线，已排队（上线后自动送达）');
    } else if (r && r.mid) {
      // 已经记下但被对方拒收（勿扰、次数满、版本旧等）：对话里会显示原因和「重试」，不再把原文塞回输入框。
      showMessage(r.error || r.message || '对方没有接收');
    } else {
      // 根本没发出去：原文放回发起处的草稿；用户还停在这里就恢复原样（新对话回到选分身页），已切走的不动别的对话。
      const here = viewKey() === sendKey;
      const backTo = startKey.startsWith('n:') ? { kind: 'new', mateId: m.id, avatarId } : null;
      drafts.set(backTo ? startKey : sendKey, text);
      if (here) { turns = turns.filter(t => t !== temp); if (backTo) { view = backTo; turns = []; turnsKey = ''; } composerKey = ''; }
      showMessage((r && r.error) || '发送失败');
    }
    await refresh({ force: true });
  }
  async function onClick(e) {
    if (menuOpen && !e.target.closest('.tmx-menu') && !e.target.closest('[data-act="newmenu"]')) { menuOpen = false; renderSide(); }
    const conv = e.target.closest('[data-conv]');
    if (conv) return openConv(conv.dataset.mate, conv.dataset.conv);
    const folder = e.target.closest('[data-folder]');
    if (folder) { const k = folder.dataset.folder; ui.closed[k] = k === '__legacy' ? ui.closed[k] === false : !ui.closed[k]; saveUi(); return renderSide(); }
    const more = e.target.closest('[data-more]');
    if (more) { ui.more[more.dataset.more] = !ui.more[more.dataset.more]; saveUi(); return renderSide(); }
    const nw = e.target.closest('[data-new]');
    if (nw) {
      const m = mateOf(nw.dataset.new);
      const avatarId = nw.dataset.avatar !== undefined ? nw.dataset.avatar : ((m?.avatars || [])[0]?.id || '');
      view = { kind: 'new', mateId: nw.dataset.new, avatarId }; menuOpen = false; turns = [];
      ui.closed[nw.dataset.new] = false; saveUi();
      return render();
    }
    const pick = e.target.closest('[data-pick]');
    if (pick && view.kind === 'new') { view = { ...view, avatarId: pick.dataset.pick }; return render(); }
    const leg = e.target.closest('[data-legacy]');
    if (leg) { view = { kind: 'legacy', id: leg.dataset.legacy }; return render(); }
    const os = e.target.closest('[data-open-session]');
    if (os && os.dataset.openSession) {
      const id = os.dataset.openSession;
      close();
      try { await selectSession(id); } catch (err) { showMessage('打开会话失败：' + (err.message || err)); }
      return undefined;
    }
    const btn = e.target.closest('[data-act]');
    if (btn) {
      const a = btn.dataset.act, id = btn.dataset.id;
      if (busy && ['stop-visitor', 'cancel-ask', 'retry-ask', 'open-firewall', 'poll-now', 'reset-thread', 'invite-revoke'].includes(a)) { showMessage(`上一个操作（${busy}）还在进行，请稍等`); return undefined; }
      if (a === 'newmenu') { menuOpen = !menuOpen; return renderSide(); }
      if (a === 'overview') return showOverview();
      if (a === 'local-weekly') return showLocalWeekly(btn);
      if (a === 'me') { view = { kind: 'me' }; return render(); }
      if (a === 'rp') { ui.rpCollapsed = !ui.rpCollapsed; saveUi(); lastInfo = ''; return render(); }
      if (a === 'send') return sendAsk();
      if (a === 'invite') return makeInvite();
      if (a === 'join') { modal = { kind: 'join' }; menuOpen = false; renderSide(); return renderModal({ capture: false }); }
      if (a === 'close') { modal = null; return renderModal({ capture: false }); }
      if (a === 'retry') return refresh({ force: true });
      if (a === 'copy') {
        try { require('electron').clipboard.writeText(modal.line); modal.copied = true; } catch { showMessage('复制失败，请手动选中文字复制'); }
        return renderModal();
      }
      if (a === 'join-go') {
        const text = root.querySelector('[data-slot="join"]')?.value || '';
        const cur = { kind: 'join', text, busy: true };
        modal = cur; renderModal({ capture: false });
        try {
          const r = await call('join', { text });
          if (modal === cur) modal = null;
          if (r.mate?.id) view = { kind: 'new', mateId: r.mate.id, avatarId: '' };
          showMessage(`已和「${r.mate?.name || '队友'}」成为队友`);
        } catch (err) {
          if (modal === cur) modal = { kind: 'join', text, error: err.message };
          else showMessage(err.message || '加入失败');
        }
        renderModal({ capture: false });
        return refresh({ force: true });
      }
      if (a === 'ack') return act(() => call('mark-read', { mateId: id }));
      if (a === 'av-new') { const d = data?.me?.defaultLaunch || { kind: 'codeagent', opts: {} }; modal = { kind: 'avatar', avatar: { kind: d.kind, opts: { ...(d.opts || {}) }, access: DEFAULT_ACCESS, visibility: DEFAULT_VISIBILITY, allowedMates: null } }; return renderModal({ capture: false }); }
      if (a === 'av-edit') { modal = { kind: 'avatar', avatar: (data.me.avatars || []).find(x => x.id === id) || {} }; return renderModal({ capture: false }); }
      if (a === 'av-preset' && modal && modal.kind === 'avatar') {
        captureDraft();
        const p = AVATAR_PRESETS.find(x => x.id === id);
        if (p) {
          modal.preset = p.id;
          modal.avatar = { ...(modal.avatar || {}), name: p.name, desc: p.desc, access: p.access, visibility: p.visibility, kind: p.access === 'full' ? ((modal.avatar && modal.avatar.kind) || 'codeagent') : 'codeagent' };
          renderModal({ capture: false });
        }
        return undefined;
      }
      if (a === 'av-test') {
        const av = (data?.me?.avatars || []).find(x => x.id === id);
        modal = { kind: 'self-test', id, name: av ? av.name : '分身', text: '', busy: false, answer: '', error: '', sessionId: '', tookMs: 0 };
        return renderModal({ capture: false });
      }
      if (a === 'st-sample' && modal && modal.kind === 'self-test') {
        modal.text = '请简短介绍你的工作目录里有哪些核心内容，以及你能帮队友回答哪类问题？';
        return renderModal({ capture: false });
      }
      if (a === 'st-run' && modal && modal.kind === 'self-test') {
        const text = (root.querySelector('[data-slot="st-text"]')?.value || '').trim();
        if (!text) { modal.error = '请先输入想试问的问题'; return renderModal({ capture: false }); }
        const cur = { ...modal, text, busy: true, error: '', answer: '', sessionId: '', tookMs: 0 };
        modal = cur; renderModal({ capture: false });
        try {
          const r = await call('avatar-self-test', { id: cur.id, text });
          if (modal === cur) modal = { ...cur, busy: false, answer: r.answer || '', sessionId: r.sessionId || '', tookMs: r.tookMs || 0 };
        } catch (err) {
          if (modal === cur) modal = { ...cur, busy: false, error: err.message || '试问失败' };
        }
        return renderModal({ capture: false });
      }
      if (a === 'multi-ask') {
        menuOpen = false; renderSide();
        const askable = mates().filter(canAsk);
        const picked = {};
        for (const m of askable.slice(0, Math.min(2, askable.length))) picked[m.id] = (m.avatars || [])[0]?.id || '';
        modal = { kind: 'multi-ask', picked, text: '', sent: false, busy: false, error: '', results: [], live: {}, copied: false };
        return renderModal({ capture: false });
      }
      if (a === 'ma-send' && modal && modal.kind === 'multi-ask') {
        captureDraft();
        const text = (modal.text || '').trim();
        const targets = Object.entries(modal.picked || {}).map(([mateId, avatarId]) => ({ mateId, avatarId }));
        if (!targets.length) { modal.error = '请至少勾选一位队友'; return renderModal({ capture: false }); }
        if (!text) { modal.error = '请输入要提问的内容'; return renderModal({ capture: false }); }
        const cur = { ...modal, text, busy: true, error: '' };
        modal = cur; renderModal({ capture: false });
        try {
          const r = await call('multi-ask', { targets, text });
          if (modal === cur) modal = { ...cur, busy: false, sent: true, results: r.results || [], live: {} };
        } catch (err) {
          if (modal === cur) modal = { ...cur, busy: false, error: err.message || '发出失败' };
        }
        renderModal({ capture: false });
        await refresh({ force: true });
        return refreshMultiAsk();
      }
      if (a === 'ma-refresh' && modal && modal.kind === 'multi-ask') {
        await refresh({ force: true });
        return refreshMultiAsk();
      }
      if (a === 'ma-copy' && modal && modal.kind === 'multi-ask') {
        const lines = [`【小组会诊】${modal.text || ''}`, ''];
        for (const r of (modal.results || [])) {
          const t = modal.live && modal.live[r.mateId];
          const bodyText = (t && t.a) || (r.ok ? `（${(OUT_STATE[(t && t.state) || r.state] || ['等待回复'])[0]}）` : `（失败：${r.error || '发送失败'}）`);
          lines.push(`### ${r.mateName}\n${bodyText}\n`);
        }
        try { require('electron').clipboard.writeText(lines.join('\n').trim()); modal.copied = true; }
        catch { showMessage('复制失败，请手动选中文字复制'); }
        return renderModal({ capture: false });
      }
      if (a === 'ma-jump') {
        const mateId = btn.dataset.mate, convId = btn.dataset.conv;
        modal = null; renderModal({ capture: false });
        if (mateId && convId) return openConv(mateId, convId);
        return undefined;
      }
      if (a === 'pick-dir') {
        try { const r = await ipcRenderer.invoke('teammates:pick-dir'); if (r && r.ok) { const input = root.querySelector('[data-slot="av-cwd"]'); if (input) input.value = r.path; } } catch { /* 选目录不可用就手填 */ }
        return undefined;
      }
      if (a === 'av-save') {
        const val = slot => root.querySelector(`[data-slot="${slot}"]`)?.value || '';
        const access = val('av-access') || DEFAULT_ACCESS;
        const isFull = access === 'full';
        const aclMode = val('av-acl-mode') || 'all';
        const allowedMates = aclMode === 'subset' ? [...root.querySelectorAll('[data-slot="av-acl-mate"]')].filter(el => el.checked).map(el => el.value) : null;
        const req = { id: modal.avatar?.id || '', name: val('av-name'), desc: val('av-desc'), cwd: val('av-cwd'),
          kind: isFull ? (val('av-kind') || 'codeagent') : 'codeagent', opts: { model: isFull ? val('av-model').trim() : '' }, reception: val('av-recv') || 'auto', access, visibility: val('av-vis') || 'process',
          allowedMates,
          ...(isFull && modal.useDefault ? { useDefault: true } : {}) };
        if (isFull && modal.useDefault) { delete req.kind; delete req.opts; }
        const cur = { ...modal, avatar: { ...modal.avatar, ...req }, busy: true, error: '' };
        modal = cur; renderModal({ capture: false });
        try {
          const r = await call('avatar-save', req);
          if (modal === cur) modal = null;
          if (r && r.stopPending) showMessage(stopPendingText(r, '已保存'));
        } catch (err) {
          if (modal === cur) modal = { ...cur, busy: false, error: err.message };
          else showMessage(err.message || '保存分身失败');
        }
        renderModal({ capture: false });
        return refresh({ force: true });
      }
      if (a === 'av-default') {
        const keep = { name: root.querySelector('[data-slot="av-name"]')?.value || '', desc: root.querySelector('[data-slot="av-desc"]')?.value || '', cwd: root.querySelector('[data-slot="av-cwd"]')?.value || '' };
        const d = data?.me?.defaultLaunch || { kind: 'codeagent', opts: {} };
        modal = { ...modal, useDefault: true, avatar: { ...modal.avatar, ...keep, kind: d.kind, opts: { ...(d.opts || {}) } } };
        renderModal({ capture: false }); showMessage('保存时改用主页默认配置');
        return undefined;
      }
      if (a === 'av-del') { const av = (data.me.avatars || []).find(x => x.id === id); modal = { kind: 'av-del', id, name: av ? av.name : '分身' }; return renderModal(); }
      if (a === 'av-del-go') { modal = null; renderModal({ capture: false }); return act(() => call('avatar-delete', { id }), '', r => stopPendingText(r, '已删除分身')); }
      if (a === 'remove') { const p = mateOf(id) || (data?.legacy || []).find(x => x.id === id); modal = { kind: 'remove', id, name: p ? (p.name || p.nick || '队友') : '队友' }; return renderModal(); }
      if (a === 'remove-go') { modal = null; renderModal({ capture: false }); view = { kind: 'none' }; return act(() => call('remove', { id }), '', r => (r && r.stopPending ? stopPendingText(r, '已移除队友') : '')); }
      if (a === 'stop-visitor') { btn.disabled = true; btn.textContent = '停止中…'; return act(() => call('stop-visitor', { sessionId: id }), '停止中', '已停止这次来访作答'); }
      if (a === 'reset-thread') return act(() => call('reset-thread', { mateId: id, avatarId: btn.dataset.avatar || '' }), '重置中', '已重置话题：下次对方再来问将新开干净上下文');
      if (a === 'cancel-ask') { btn.disabled = true; btn.textContent = '撤回中…'; return act(() => call('cancel-ask', { mid: id }), '取消中', '已撤回这条排队提问'); }
      if (a === 'retry-ask') { btn.disabled = true; btn.textContent = '重发中…'; return act(() => call('retry-ask', { mid: id }), '重试中', '已重新发送'); }
      if (a === 'invite-revoke') return act(() => call('invite-revoke', { inviteId: id }), '撤销中', '已撤销这条邀请');
      if (a === 'open-firewall') { btn.disabled = true; btn.textContent = '放行中…'; return act(() => call('open-firewall'), '放行中', '已放行防火墙端口'); }
      if (a === 'poll-now') { btn.disabled = true; btn.textContent = '检查中…'; return act(() => call('poll-now'), '刷新中', '已刷新在线状态'); }
      return undefined;
    }
    if (e.target.classList.contains('tmx-mask')) { modal = null; renderModal({ capture: false }); }
    return undefined;
  }
  async function onChange(e) {
    if (e.target && e.target.dataset && ['av-access', 'av-vis', 'av-acl-mode'].includes(e.target.dataset.slot) && modal && modal.kind === 'avatar') { captureDraft(); renderModal({ capture: false }); return; }
    if (e.target && e.target.dataset && e.target.dataset.slot === 'ma-mate' && modal && modal.kind === 'multi-ask' && !modal.sent) {
      captureDraft();
      const mid = e.target.value;
      const picked = { ...(modal.picked || {}) };
      if (e.target.checked) {
        if (Object.keys(picked).length >= 5) { e.target.checked = false; modal.error = '一次最多同时问 5 位队友'; return renderModal({ capture: false }); }
        const m = mateOf(mid);
        picked[mid] = (m?.avatars || [])[0]?.id || '';
      } else {
        delete picked[mid];
      }
      modal.picked = picked; modal.error = '';
      return renderModal({ capture: false });
    }
    if (e.target && e.target.dataset && e.target.dataset.slot === 'ma-av' && modal && modal.kind === 'multi-ask' && !modal.sent) {
      const mid = e.target.dataset.mate;
      if (mid && modal.picked && Object.prototype.hasOwnProperty.call(modal.picked, mid)) modal.picked[mid] = e.target.value;
      return undefined;
    }
    const f = e.target.dataset.field;
    if (!f) return;
    lastInfo = '';
    if (f === 'dailyLimit') return act(() => call('reception-save', { dailyLimit: Number(e.target.value) }), '', '已保存');
    if (f === 'dnd') return act(() => call('reception-save', { dnd: !!e.target.checked }), '', e.target.checked ? '已开勿扰' : '已关勿扰');
    if (f === 'perMate') return act(() => call('reception-save', { perMate: { [e.target.dataset.id]: e.target.value === '' ? null : Number(e.target.value) } }), '', '已保存');
    if (f === 'alias') return act(() => call('alias', { id: e.target.dataset.id, alias: e.target.value }), '', '已保存备注名');
    if (f === 'ipOverride') return act(() => call('set-ip', { ip: e.target.value }), '切换中', '已切换本机网卡地址');
    return undefined;
  }

  async function open(opts = {}) {
    if (opts && opts.mateId) notifyMate = String(opts.mateId);
    closeOtherPanels();
    build();
    page.hidden = false;
    document.body.classList.add('teammates-page-open');
    nav()?.classList.add('active');
    window.setShellNavActive?.('teammates');
    place();
    composerKey = ''; lastInfo = '';
    render();
    await refresh({ force: true });
    if (!offline) void call('poll-now').then(() => refresh()).catch(() => {});
  }
  function close() {
    if (!page) return;
    page.hidden = true; modal = null; menuOpen = false;
    overview?.hide();
    root.hidden = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (root) region('modal').innerHTML = '';
    document.body.classList.remove('teammates-page-open');
    nav()?.classList.remove('active');
  }
  async function init() {
    const btn = nav();
    try {
      const r = await ipcRenderer.invoke('teammates:snapshot');
      if (r && r.state === 'disabled') offline = true;
      else if (!r || r.ok === false) { btn?.remove(); return false; }
      else data = r;
    } catch { btn?.remove(); return false; }
    if (btn) { btn.hidden = false; btn.style.display = ''; if (btn.dataset) btn.dataset.teammatesActive = offline ? '0' : '1'; btn.addEventListener('click', () => { if (isOpen()) close(); else void open(); }); }
    paintBadge();
    ipcRenderer.on('teammates:update', () => scheduleRefresh());
    // 纯离线切换后自动恢复或锁定（不用重启）。
    ipcRenderer.on?.('optional-features:changed', () => scheduleRefresh());
    // 点击团队来问 / 直接回复的桌面通知：直达「团队」页，落到这位队友最近的对话。
    ipcRenderer.on?.('desktop-notification:open-session', (_e, p) => {
      const sid = p && typeof p.sessionId === 'string' ? p.sessionId : '';
      if (sid === 'teammates' || sid.startsWith('teammates:')) {
        notifyMate = sid.startsWith('teammates:') ? sid.slice('teammates:'.length) : '';
        if (isOpen()) void refresh({ force: true }); else void open();
      }
    });
    document.addEventListener?.('visibilitychange', () => { if (!document.hidden && isOpen()) void refresh(); });
    setInterval(() => { if (!document.hidden && isOpen()) void refresh(); }, 15000).unref?.();
    return true;
  }
  return { open, close, refresh, init, isOpen };
}

module.exports = { createTeammatesPage, stateChip, configLine, stopPendingText, OUT_STATE, IN_STATE };
