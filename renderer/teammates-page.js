'use strict';
// 「团队」页（Beta，团队 tab v2，2026-12-06）：跨机会话间对话。
// 左：队友（第一个是自己）；中：此人的分身卡片 + 与此人有关的会话列表（点一行跳到主页打开那个会话）；右：队友信息与我的接待设置。
// 页面只经 teammates:* 接口读状态和发操作；不放聊天气泡。一屏放不下就翻页，不出滚动条。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
function when(at) {
  if (!at) return '';
  const d = new Date(at), now = new Date(), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}
const OUT_STATE = {
  queued: ['排队中', 'w'], delivered: ['已送达', 'b'], answering: ['对方在答', 'b'], replied: ['已回复', 'g'],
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
function paginate(list, page, size) {
  const pages = Math.max(1, Math.ceil(list.length / size)), at = Math.min(Math.max(0, page), pages - 1);
  return { rows: list.slice(at * size, at * size + size), at, pages };
}
const KIND_LABEL = { codeagent: 'CodeAgent', claude: 'Claude', codex: 'Codex' };
function configLine(a) {
  const bits = [KIND_LABEL[a.kind] || a.kind || 'CodeAgent'];
  if (a.opts && a.opts.model) bits.push(a.opts.model);
  if (a.opts && a.opts.permissionMode) bits.push(a.opts.permissionMode === 'bypassPermissions' ? '全权限' : a.opts.permissionMode);
  return bits.join(' · ');
}

function createTeammatesPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, selectSession = async () => {}, showMessage = () => {} }) {
  let page = null, root = null, data = null, sel = '', modal = null, busy = '', error = '', avPage = 0, thPage = 0, refreshTimer = null, offline = false;
  const isOpen = () => !!page && !page.hidden;
  async function call(op, payload = {}) {
    const r = await ipcRenderer.invoke('teammates:' + op, payload);
    if (!r || r.ok === false) throw new Error((r && r.error) || '没有收到结果，请重试');
    return r;
  }
  function nav() { return document.getElementById('btn-teammates'); }
  function paintBadge() {
    const badge = nav()?.querySelector('.tmx-unread');
    const n = Number(data?.unread || 0);
    if (badge) { badge.hidden = !n; badge.textContent = n > 99 ? '99+' : String(n); }
  }
  let pendingRender = false;
  // 正在填写：有弹窗，或焦点在页面里的输入框 / 下拉框上。
  function editing() {
    const el = document.activeElement;
    return !!modal || !!(root && el && root.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }
  async function refresh({ force = false } = {}) {
    const r = await ipcRenderer.invoke('teammates:snapshot').catch(e => ({ ok: false, error: e.message }));
    if (r && r.ok !== false) { data = r; error = ''; offline = false; }
    else if (r && r.state === 'disabled') { offline = true; error = ''; }
    else error = (r && r.error) || '没有收到结果，请重试';
    paintBadge();
    if (!isOpen()) return;
    if (!force && editing()) { pendingRender = true; return; }
    render();
  }
  function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { void refresh(); }, 250); }

  function build() {
    if (page) return;
    page = document.createElement('section');
    page.className = 'teammates-page'; page.id = 'teammates-page'; page.hidden = true; page.setAttribute('aria-label', '团队');
    page.innerHTML = '<div class="tmx-root"></div>';
    document.body.append(page);
    root = page.querySelector('.tmx-root');
    root.addEventListener('click', onClick);
    // 记住展开过的原回复：后台刷新重画时保持展开（toggle 不冒泡，用捕获）。
    root.addEventListener('toggle', e => { const d = e.target; if (d && d.classList && d.classList.contains('tmx-unknown') && d.dataset.mid) { if (d.open) openUnknown.add(d.dataset.mid); else openUnknown.delete(d.dataset.mid); } }, true);
    root.addEventListener('change', onChange);
    root.addEventListener('keydown', e => { if (e.key === 'Escape' && modal) { modal = null; render(); } });
    root.addEventListener('focusout', () => { setTimeout(() => { if (pendingRender && isOpen() && !editing()) render(); }, 0); });
    root.addEventListener('input', e => { if (e.target.closest('.tmx-modal') && modal && modal.kind === 'avatar' && /^av-(kind|model|perm)$/.test(e.target.dataset.slot || '')) modal.useDefault = false; });
    // 左栏宽窄切换时跟着让开（同「分身」页的贴边逻辑）。
    try { const rail = document.getElementById('scene-rail'); if (rail && window.ResizeObserver) new window.ResizeObserver(() => place()).observe(rail); } catch { /* 老环境没有 ResizeObserver */ }
    // 左栏固定 / 收起是切 .app-container 的类名并带过渡动画，宽度可能不变：类名一变就在动画前后各贴一次边。
    try {
      const app = document.querySelector('.app-container');
      if (app && window.MutationObserver) new window.MutationObserver(() => { place(); setTimeout(place, 120); setTimeout(place, 450); }).observe(app, { attributes: true, attributeFilter: ['class'] });
      document.getElementById('scene-rail')?.addEventListener('transitionend', () => place());
    } catch { /* 没有左栏容器 */ }
    window.addEventListener('resize', () => { place(); if (isOpen()) render(); });
    // 其他全屏页各有各的打开路径：看到别的页打开就自己让开（同「分身」页）。
    if (window.MutationObserver) new window.MutationObserver(() => {
      if (isOpen() && [...document.body.classList].some(c => c !== 'teammates-page-open' && /-page-open$/.test(c))) close();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
  // 贴在左栏右侧、工具栏下方、底栏上方（同「分身」页），不压住左栏。
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), toolbar = document.getElementById('app-toolbar');
    const left = rail && rail.getBoundingClientRect().width > 0 ? rail.getBoundingClientRect().right : 0;
    const top = toolbar ? toolbar.getBoundingClientRect().bottom : 0;
    const bodyRect = document.getElementById('app-body')?.getBoundingClientRect();
    const bottom = bodyRect?.height > 0 ? Math.max(0, window.innerHeight - bodyRect.bottom) : 0;
    Object.assign(page.style, { left: `${Math.max(0, left)}px`, top: `${Math.max(0, top)}px`, bottom: `${bottom}px` });
  }
  const meRow = () => data && data.me ? { id: data.me.id, name: data.me.nick || '我', me: true, online: !!data.me.listening, avatars: data.me.avatars || [], unread: 0 } : null;
  function people() {
    if (!data) return [];
    const list = [meRow(), ...(data.mates || []).map(m => ({ ...m, name: m.name || m.nick }))];
    for (const l of data.legacy || []) list.push({ id: l.id, name: l.nick || '旧团队成员', legacy: true, oldVersion: !!l.oldVersion, avatars: [], unread: 0 });
    return list.filter(Boolean);
  }
  const current = () => people().find(p => p.id === sel) || meRow();

  function headHtml() {
    return `<header class="tmx-head"><div class="tmx-htitle"><h1>团队<span class="tmx-beta">Beta</span></h1>
      <p>让你的 agent 问队友的分身：对方电脑起会话作答，回复自动送回你发问的会话。</p></div>
      <div class="tmx-hact"><button type="button" class="tmx-btn" data-act="join">加入</button><button type="button" class="tmx-btn p" data-act="invite">邀请队友</button></div></header>`;
  }
  function bannerHtml() {
    const parts = [];
    if (error) parts.push(`<div class="tmx-bn r"><span>${esc(error)}</span><button type="button" class="tmx-btn s" data-act="retry">重试</button></div>`);
    if (data && data.available === false) parts.push('<div class="tmx-bn w"><span>团队通道只在公司版可用；本机没有启动内网通道。</span></div>');
    for (const n of (data?.notices || []).slice(-2)) parts.push(`<div class="tmx-bn b"><span>${esc(n.text)}${n.kind === 'stop-failed' ? '' : '，可以在左边点开查看、给他起备注名。'}</span><button type="button" class="tmx-btn s" data-act="ack" data-id="${esc(n.mateId)}">知道了</button></div>`);
    return parts.join('');
  }
  function peopleHtml() {
    const rows = people().map(p => {
      const dot = p.me ? (p.online ? 'g' : '') : p.legacy ? '' : p.online ? 'g' : '';
      const sub = p.me ? `我 · ${p.avatars.length} 个分身` : p.legacy ? (p.oldVersion ? '旧团队成员 · 对方版本过旧' : '旧团队成员 · 需要重新邀请')
        : p.rejectedMe ? '对方已不认你' : !p.supported ? '版本过旧，不支持' : `${p.online ? '在线' : '不在线'} · ${p.avatars.length} 个分身`;
      return `<button type="button" class="tmx-person${p.id === (sel || data?.me?.id) ? ' on' : ''}${p.legacy ? ' legacy' : ''}" data-person="${esc(p.id)}">
        <span class="tmx-av">${initial(p.name)}<i class="tmx-dot ${dot}"></i></span>
        <span class="tmx-pmain"><b>${esc(p.name)}${p.me ? '<em>（我）</em>' : ''}</b><small>${esc(sub)}</small></span>
        ${p.unread ? `<span class="tmx-badge">${p.unread > 99 ? '99+' : p.unread}</span>` : ''}</button>`;
    }).join('');
    const empty = (data?.mates || []).length || (data?.legacy || []).length ? '' : '<p class="tmx-hint">还没有队友。点右上「邀请队友」生成一行邀请发给同事，或把同事发来的邀请粘贴到「加入」。</p>';
    return `<aside class="tmx-people"><div class="tmx-sec">队友</div>${rows}${empty}</aside>`;
  }
  // 来访会话权限（规格修订 5）：只读＝只能读分身目录内的文件；全开＝队友的提问能在你电脑上读写文件、执行命令。
  const FULL_WARN = '全开：队友的提问能在你电脑上读写文件、执行命令（含身份密钥、其他会话记录），只给完全信任的人用';
  function accessChip(a) { return a.access === 'full' ? '<span class="tmx-chip r">全开</span>' : '<span class="tmx-chip g">只读</span>'; }
  function avatarsHtml(p) {
    const list = p.me ? (data.me.avatars || []) : (p.avatars || []);
    const cards = list.map(a => `<div class="tmx-card"><div class="tmx-card-h"><b>${esc(a.name)}</b>${a.isDefault ? '<span class="tmx-chip">默认</span>' : ''}${a.reception === 'paused' ? '<span class="tmx-chip w">已暂停接待</span>' : ''}${accessChip(a)}</div>
      <p>${esc(a.desc || '（没写说明）')}</p>${p.me && a.access === 'full' ? `<p class="tmx-warn">${esc(FULL_WARN)}</p>` : ''}${p.me ? '' : `<small>${esc(configLine({ kind: a.kind, opts: { model: a.model } }))}</small>`}
      ${p.me ? `<small>${esc(configLine(a))}</small><small class="tmx-path" title="${esc(a.cwd)}">目录：${esc(a.cwd || '')}</small>
        <div class="tmx-card-a"><button type="button" class="tmx-btn s" data-act="av-edit" data-id="${esc(a.id)}">编辑</button>${list.length > 1 ? `<button type="button" class="tmx-btn s d" data-act="av-del" data-id="${esc(a.id)}">删除</button>` : ''}</div>` : ''}</div>`);
    if (p.me) cards.push('<button type="button" class="tmx-card add" data-act="av-new"><b>＋ 新建分身</b><small>也可以在主页会话上右键「设为团队分身」</small></button>');
    const pg = paginate(cards, avPage, (window.innerWidth || 1440) <= 1360 ? 2 : 3);
    avPage = pg.at;
    const pager = pg.pages > 1 ? `<span class="tmx-pager"><button type="button" class="tmx-btn s" data-act="av-prev" ${pg.at ? '' : 'disabled'}>‹</button>${pg.at + 1}/${pg.pages}<button type="button" class="tmx-btn s" data-act="av-next" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>›</button></span>` : '';
    const note = p.me ? '<p class="tmx-note">队友来问时，Hub 用分身的配置在它的工作目录起会话作答。每个分身有「来访权限」：只读档只能读分身工作目录里的文件，不能写、不能执行命令；全开档与你本机会话权限相同。两档都不能使用 hub 和组队命令。</p>' : '';
    const empty = !list.length ? `<p class="tmx-hint">${p.legacy ? '对方用你发的邀请加入后，会出现他的分身。' : '还没读到对方的分身，对方上线后自动出现。'}</p>` : '';
    return `<section class="tmx-block"><div class="tmx-sec">${p.me ? '我的分身' : '他的分身'}${pager}</div><div class="tmx-cards">${pg.rows.join('')}</div>${empty}${note}</section>`;
  }
  // 重启时未能确认是否已写入发问会话的回复：不再往会话里写（怕重复），在这里展开看原回复全文。
  const openUnknown = new Set();
  function unknownHtml(r) {
    if (!r.unknown || !r.unknown.length) return '';
    return r.unknown.map(u => `<details class="tmx-unknown" data-mid="${esc(u.mid)}"${openUnknown.has(u.mid) ? ' open' : ''}><summary>回复可能已写入发问会话，Hub 重启时未能确认 · 展开原回复</summary>
      <p class="tmx-note">你问的是：${esc(u.question)}</p><pre class="tmx-reply">${esc(u.reply)}</pre></details>`).join('');
  }
  function threadsHtml(p) {
    let list = [];
    if (p.me) { const seen = new Set(); for (const rows of Object.values(data.threads || {})) for (const r of rows) if (r.dir === 'in' && !seen.has(r.sessionId)) { seen.add(r.sessionId); list.push(r); } }
    else list = (data.threads || {})[p.id] || [];
    list = list.slice().sort((a, b) => b.at - a.at);
    const pg = paginate(list, thPage, 7);
    thPage = pg.at;
    const rows = pg.rows.map(r => `<button type="button" class="tmx-srow" data-session="${esc(r.sessionId)}" title="打开这个会话">
      <span class="tmx-dir ${r.dir}">${r.dir === 'in' ? '来问' : '我问'}</span>
      <span class="tmx-smain"><b>${esc(r.title)}</b><small>${esc(r.preview)}${r.count > 1 ? `　共 ${r.count} 次往来` : ''}</small></span>
      ${stateChip(r)}<span class="tmx-time">${esc(when(r.at))}</span></button>${unknownHtml(r)}`).join('');
    const pager = pg.pages > 1 ? `<span class="tmx-pager"><button type="button" class="tmx-btn s" data-act="th-prev" ${pg.at ? '' : 'disabled'}>‹</button>${pg.at + 1}/${pg.pages}<button type="button" class="tmx-btn s" data-act="th-next" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>›</button></span>` : '';
    const empty = list.length ? '' : `<p class="tmx-hint">${p.me ? '队友来问时，这里和主页「团队」目录里会出现对应的会话。' : '在主页任意会话里说「问一下 ' + esc(p.name) + '……」，或在输入框打 @ 选他，往来的会话会列在这里。'}</p>`;
    return `<section class="tmx-block grow"><div class="tmx-sec">${p.me ? '队友来问的会话' : '与他有关的会话'}${pager}</div><div class="tmx-slist">${rows}</div>${empty}</section>`;
  }
  function centerHtml(p) {
    const title = p.me ? `${esc(p.name)}<em>（我）</em>` : esc(p.name);
    const sub = p.me ? '你的分身与接待' : p.nick && p.alias ? `本名 ${esc(p.nick)}` : '';
    return `<main class="tmx-center"><div class="tmx-ctitle"><span class="tmx-av big">${initial(p.name)}</span><div><h2>${title}</h2><small>${sub}</small></div></div>
      ${avatarsHtml(p)}${threadsHtml(p)}</main>`;
  }
  function sideHtml(p) {
    const r = data.reception || {};
    const mine = `<section class="tmx-side-b"><div class="tmx-sec">我的接待设置</div>
      <label class="tmx-field"><span>每位队友每天可问</span><input type="number" min="0" max="500" data-field="dailyLimit" value="${esc(r.dailyLimit ?? 20)}"><span>次</span></label>
      <label class="tmx-switch"><input type="checkbox" data-field="dnd" ${r.dnd ? 'checked' : ''}><span>勿扰：暂不接待队友来问（对方会看到「勿扰」）</span></label>
      <p class="tmx-note">队友来问直接按分身配置起会话作答，只出现在主页「团队」目录和这里的角标里，不弹窗、不抢焦点。</p></section>`;
    if (p.me) {
      return `<aside class="tmx-side"><section class="tmx-side-b"><div class="tmx-sec">本机</div>
        <dl><dt>状态</dt><dd>${data.me.listening ? '<i class="tmx-dot g"></i>可接待' : '<i class="tmx-dot"></i>待机（加队友或发邀请时自动启动）'}</dd><dt>版本</dt><dd>${esc(data.me.ver)}</dd><dt>今天往来</dt><dd>${esc(data.me.today || 0)} 次</dd></dl></section>${mine}${rejectsHtml()}</aside>`;
    }
    if (p.legacy) {
      return `<aside class="tmx-side"><section class="tmx-side-b"><div class="tmx-sec">旧团队成员</div><p class="tmx-note">他是旧团队里的成员，还不是队友：不能问他，他也问不了你。${p.oldVersion ? '他的 AI HUB-H 版本过旧，请他先升级到最新版，' : ''}点下面按钮生成一条邀请发给他，他粘贴加入后就成为队友。</p>
        <button type="button" class="tmx-btn p" data-act="invite">给他发邀请</button> <button type="button" class="tmx-btn d" data-act="remove" data-id="${esc(p.id)}">不再显示</button></section>${mine}</aside>`;
    }
    const via = p.via === 'migrated' ? '旧团队自动升级（首次信任）' : '邀请码';
    return `<aside class="tmx-side"><section class="tmx-side-b"><div class="tmx-sec">队友信息</div>
      <dl><dt>状态</dt><dd><i class="tmx-dot ${p.online ? 'g' : ''}"></i>${p.rejectedMe ? '对方已不认你' : p.online ? '在线' : '不在线'}</dd><dt>版本</dt><dd>${esc(p.ver || '未知')}${p.supported ? '' : '（过旧）'}</dd>
      <dt>今天往来</dt><dd>${esc(p.today || 0)} 次</dd><dt>成为队友</dt><dd>${esc(via)}</dd></dl>
      <label class="tmx-field"><span>备注名</span><input type="text" maxlength="24" data-field="alias" data-id="${esc(p.id)}" value="${esc(p.alias || '')}" placeholder="${esc(p.nick || '')}"></label>
      <label class="tmx-field"><span>他每天可问</span><input type="number" min="0" max="500" data-field="perMate" data-id="${esc(p.id)}" value="${esc(p.perMateLimit ?? '')}" placeholder="${esc(r.dailyLimit ?? 20)}"><span>次</span></label>
      <button type="button" class="tmx-btn d" data-act="remove" data-id="${esc(p.id)}">移除队友</button></section>${mine}</aside>`;
  }
  function rejectsHtml() {
    const list = (data.rejects || []).slice(0, 5);
    const rows = list.map(r => `<li><span class="tmx-time">${esc(when(Date.parse(r.at)))}</span><span>${esc(r.ip || '未知地址')}</span><b>${esc(WHY[r.why] || r.why)}</b></li>`).join('');
    return `<section class="tmx-side-b"><div class="tmx-sec">最近被拒绝的请求</div>${rows ? `<ul class="tmx-rej">${rows}</ul>` : '<p class="tmx-note">没有。非队友、已移除或伪造的请求会被丢弃，不起会话，并记在这里。</p>'}</section>`;
  }
  function modalHtml() {
    if (!modal) return '';
    let body = '';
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
      body = `<h3>${a.id ? '编辑分身' : '新建分身'}</h3>
        <label class="tmx-field col"><span>名称</span><input type="text" maxlength="30" data-slot="av-name" value="${esc(a.name || '')}" placeholder="例如：调度算法"></label>
        <label class="tmx-field col"><span>一句话说明（给队友的 agent 挑选用）</span><input type="text" maxlength="120" data-slot="av-desc" value="${esc(a.desc || '')}" placeholder="例如：回答调度与资源分配相关问题"></label>
        <label class="tmx-field col"><span>工作目录（来访会话在这里起）</span><span class="tmx-row"><input type="text" data-slot="av-cwd" value="${esc(a.cwd || '')}" placeholder="不填用 Hub 专门建的空目录"><button type="button" class="tmx-btn s" data-act="pick-dir">选择…</button></span></label>
        <div class="tmx-grid2">
          <label class="tmx-field col"><span>AI 种类</span><select data-slot="av-kind">${[['codeagent', 'CodeAgent'], ['claude', 'Claude Code'], ['codex', 'Codex']].map(([v, l]) => `<option value="${v}" ${(a.kind || 'codeagent') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="tmx-field col"><span>模型（留空用该 AI 的默认模型）</span><input type="text" data-slot="av-model" value="${esc(a.opts?.model || '')}" placeholder="默认"></label>
          <label class="tmx-field col"><span>来访权限</span><select data-slot="av-access">${[['readonly', '只读（只能读分身目录内的文件，仅 CodeAgent）'], ['full', '全开（能读写文件、执行命令）']].map(([v, l]) => `<option value="${v}" ${(a.access || 'readonly') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label class="tmx-field col"><span>接待方式</span><select data-slot="av-recv"><option value="auto" ${a.reception !== 'paused' ? 'selected' : ''}>自动接待</option><option value="paused" ${a.reception === 'paused' ? 'selected' : ''}>暂停接待</option></select></label>
        </div>
        <p class="tmx-note">${a.id ? `当前配置：${esc(configLine(a))}。` : '新建时按主页默认配置填好，可再改。'}<button type="button" class="tmx-link" data-act="av-default">改用主页默认配置</button></p>
        ${(a.access || 'readonly') === 'full' ? `<p class="tmx-warn">${esc(FULL_WARN)}。</p>` : '<p class="tmx-note">只读：来访会话只能读这个分身工作目录里的文件，不能写文件、不能执行命令，读不到身份密钥、Hub 数据和其他会话记录；只支持 CodeAgent。注意：CodeAgent 启动时会自动读入所用账号自己的说明与记忆文件，这部分守卫拦不到。工作目录不能是盘符根、用户主目录，也不能放在或包含 Hub 数据、~/.ssh 等受保护目录。</p>'}
        ${modal.error ? `<p class="tmx-err">${esc(modal.error)}</p>` : ''}
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn p" data-act="av-save" ${modal.busy ? 'disabled' : ''}>${modal.busy ? '保存中…' : '保存'}</button></div>`;
    } else if (modal.kind === 'av-del') {
      body = `<h3>删除分身「${esc(modal.name)}」？</h3><p class="tmx-note">队友之后不能再问这个分身；已有的来访会话保留在主页「团队」目录里。</p>
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn dd" data-act="av-del-go" data-id="${esc(modal.id)}">删除</button></div>`;
    } else if (modal.kind === 'remove') {
      body = `<h3>移除队友「${esc(modal.name)}」？</h3><p class="tmx-note">立即生效：之后他的 agent 发来的任何消息都会被丢弃，不起会话；已有的会话保留。以后要再加，需要重新发邀请。</p>
        <div class="tmx-mact"><button type="button" class="tmx-btn" data-act="close">取消</button><button type="button" class="tmx-btn dd" data-act="remove-go" data-id="${esc(modal.id)}">移除</button></div>`;
    }
    return `<div class="tmx-mask"><div class="tmx-modal" role="dialog">${body}</div></div>`;
  }
  // 重画前把弹窗里正在填的内容收进状态，重画后原样回填，不丢草稿。
  function captureDraft() {
    if (!root || !modal) return;
    const val = slot => { const el = root.querySelector(`[data-slot="${slot}"]`); return el ? el.value : undefined; };
    if (modal.kind === 'avatar') {
      const a = { ...(modal.avatar || {}) }, o = { ...(a.opts || {}) };
      for (const [slot, key] of [['av-name', 'name'], ['av-desc', 'desc'], ['av-cwd', 'cwd'], ['av-kind', 'kind'], ['av-recv', 'reception'], ['av-access', 'access']]) { const v = val(slot); if (v !== undefined) a[key] = v; }
      const m = val('av-model'); if (m !== undefined) o.model = m;
      modal.avatar = { ...a, opts: o };
    } else if (modal.kind === 'join') { const v = val('join'); if (v !== undefined) modal.text = v; }
  }
  function render() {
    if (!root) return;
    pendingRender = false;
    captureDraft();
    if (offline) {
      root.innerHTML = `${headHtml()}<div class="tmx-lock"><b>本机开着纯离线模式，团队收发已暂停</b><span>队友发来的消息不会收，你的发问也不会发出（已排队的会保留）。要用团队功能，请到「设置 › 高级 › 隐私」关掉纯离线模式，这里会自动恢复。</span></div>`;
      return;
    }
    if (!data) { root.innerHTML = `${headHtml()}${bannerHtml()}<div class="tmx-loading">正在读取队友…</div>`; return; }
    const p = current();
    if (!sel && p) sel = p.id;
    root.innerHTML = `${headHtml()}${bannerHtml()}<div class="tmx-main">${peopleHtml()}${p ? centerHtml(p) : '<main class="tmx-center"></main>'}${p ? sideHtml(p) : ''}</div>${modalHtml()}`;
    if (modal && modal.kind === 'join') root.querySelector('[data-slot="join"]')?.focus();
  }

  async function act(fn, label, okText = '') {
    if (busy) return;
    busy = label || '处理中';
    let ok = false;
    try { await fn(); ok = true; } catch (e) { showMessage(e.message || String(e)); } finally { busy = ''; }
    if (ok && okText) showMessage(okText);
    await refresh({ force: true });
  }
  async function makeInvite() {
    modal = { kind: 'invite' }; render();
    try { const r = await call('invite-create'); modal = { kind: 'invite', line: r.line }; }
    catch (e) { modal = { kind: 'invite', error: e.message }; }
    render();
  }
  async function onClick(e) {
    const person = e.target.closest('[data-person]');
    if (person) {
      sel = person.dataset.person; avPage = 0; thPage = 0; render();
      if (sel !== data?.me?.id) { try { await call('mark-read', { mateId: sel }); } catch { /* 下次再记 */ } void refresh({ force: true }); }
      return;
    }
    const srow = e.target.closest('[data-session]');
    if (srow) {
      const id = srow.dataset.session;
      srow.classList.add('opening');
      close();
      try { await selectSession(id); } catch (err) { showMessage('打开会话失败：' + (err.message || err)); }
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) { if (e.target.classList.contains('tmx-mask')) { modal = null; render(); } return; }
    const a = btn.dataset.act, id = btn.dataset.id;
    if (a === 'invite') return makeInvite();
    if (a === 'join') { modal = { kind: 'join' }; return render(); }
    if (a === 'close') { modal = null; return render(); }
    if (a === 'retry') return refresh({ force: true });
    if (a === 'copy') {
      try { require('electron').clipboard.writeText(modal.line); modal.copied = true; } catch { showMessage('复制失败，请手动选中文字复制'); }
      return render();
    }
    if (a === 'join-go') {
      const text = root.querySelector('[data-slot="join"]')?.value || '';
      modal = { kind: 'join', text, busy: true }; render();
      try {
        const r = await call('join', { text });
        modal = null; sel = r.mate?.id || sel;
        showMessage(`已和「${r.mate?.name || '队友'}」成为队友`);
      } catch (err) { modal = { kind: 'join', text, error: err.message }; }
      return refresh({ force: true });
    }
    if (a === 'ack') return act(() => call('mark-read', { mateId: id }));
    if (a === 'av-new') { const d = data?.me?.defaultLaunch || { kind: 'codeagent', opts: {} }; modal = { kind: 'avatar', avatar: { kind: d.kind, opts: { ...(d.opts || {}) } } }; return render(); }
    if (a === 'av-edit') { modal = { kind: 'avatar', avatar: (data.me.avatars || []).find(x => x.id === id) || {} }; return render(); }
    if (a === 'pick-dir') {
      try { const r = await ipcRenderer.invoke('community-crew:pick-dir'); if (r && r.ok) { const input = root.querySelector('[data-slot="av-cwd"]'); if (input) input.value = r.path; } } catch { /* 选目录不可用就手填 */ }
      return undefined;
    }
    if (a === 'av-save') {
      const val = slot => root.querySelector(`[data-slot="${slot}"]`)?.value || '';
      const req = { id: modal.avatar?.id || '', name: val('av-name'), desc: val('av-desc'), cwd: val('av-cwd'),
        kind: val('av-kind') || 'codeagent', opts: { model: val('av-model').trim() }, reception: val('av-recv') || 'auto', access: val('av-access') || 'readonly',
        ...(modal.useDefault ? { useDefault: true } : {}) };
      if (modal.useDefault) { delete req.kind; delete req.opts; }
      modal = { ...modal, avatar: { ...modal.avatar, ...req }, busy: true, error: '' }; render();
      try { await call('avatar-save', req); modal = null; } catch (err) { modal = { ...modal, busy: false, error: err.message }; }
      return refresh({ force: true });
    }
    if (a === 'av-default') {
      const keep = { name: root.querySelector('[data-slot="av-name"]')?.value || '', desc: root.querySelector('[data-slot="av-desc"]')?.value || '', cwd: root.querySelector('[data-slot="av-cwd"]')?.value || '' };
      const d = data?.me?.defaultLaunch || { kind: 'codeagent', opts: {} };
      modal = { ...modal, useDefault: true, avatar: { ...modal.avatar, ...keep, kind: d.kind, opts: { ...(d.opts || {}) } } };
      render(); showMessage('保存时改用主页默认配置');
      return undefined;
    }
    if (a === 'av-del') { const av = (data.me.avatars || []).find(x => x.id === id); modal = { kind: 'av-del', id, name: av ? av.name : '分身' }; return render(); }
    if (a === 'av-del-go') { modal = null; return act(() => call('avatar-delete', { id }), '', '已删除分身'); }
    if (a === 'remove') { const p = people().find(x => x.id === id); modal = { kind: 'remove', id, name: p ? p.name : '队友' }; return render(); }
    if (a === 'remove-go') { modal = null; sel = data?.me?.id || ''; return act(() => call('remove', { id })); }
    if (a === 'av-prev') { avPage -= 1; return render(); }
    if (a === 'av-next') { avPage += 1; return render(); }
    if (a === 'th-prev') { thPage -= 1; return render(); }
    if (a === 'th-next') { thPage += 1; return render(); }
    return undefined;
  }
  async function onChange(e) {
    if (e.target && e.target.dataset && e.target.dataset.slot === 'av-access' && modal && modal.kind === 'avatar') { captureDraft(); render(); return; }
    const f = e.target.dataset.field;
    if (!f) return;
    if (f === 'dailyLimit') return act(() => call('reception-save', { dailyLimit: Number(e.target.value) }), '', '已保存');
    if (f === 'dnd') return act(() => call('reception-save', { dnd: !!e.target.checked }), '', e.target.checked ? '已开勿扰' : '已关勿扰');
    if (f === 'perMate') return act(() => call('reception-save', { perMate: { [e.target.dataset.id]: e.target.value === '' ? null : Number(e.target.value) } }), '', '已保存');
    if (f === 'alias') return act(() => call('alias', { id: e.target.dataset.id, alias: e.target.value }), '', '已保存备注名');
    return undefined;
  }

  async function open() {
    closeOtherPanels();
    build();
    page.hidden = false;
    document.body.classList.add('teammates-page-open');
    nav()?.classList.add('active');
    window.setShellNavActive?.('teammates');
    place();
    render();
    await refresh({ force: true });
    void call('poll-now').then(r => { data = r; paintBadge(); if (isOpen() && !editing()) render(); else pendingRender = true; }).catch(() => {});
  }
  function close() {
    if (!page) return;
    page.hidden = true; modal = null;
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
    if (btn) { btn.hidden = false; btn.style.display = ''; btn.addEventListener('click', () => { if (isOpen()) close(); else void open(); }); }
    paintBadge();
    ipcRenderer.on('teammates:update', () => scheduleRefresh());
    // 纯离线切换后自动恢复或锁定（不用重启）。
    ipcRenderer.on?.('optional-features:changed', () => scheduleRefresh());
    setInterval(() => { if (offline || (isOpen() && !editing())) void refresh(); }, 15000).unref?.();
    return true;
  }
  return { open, close, refresh, init, isOpen };
}

module.exports = { createTeammatesPage, stateChip, OUT_STATE, IN_STATE };
