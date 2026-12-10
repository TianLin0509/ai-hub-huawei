'use strict';
// 公司版「门户」页（2026-11-13，选定版式 A「大数字 + 久拖榜」）：读公司门户首页上自己的待办、提的申请和公司要闻（core/company-w3/）。
// 每个页签一屏：上面三个大数字，下面按「拖得最久」排的清单；点一行从右侧滑出详情，「打开处理页」在浏览器里办。
// 写法同考勤页：盖在主区域上的一层，点左侧其他按钮自动关闭；默认关闭，由可选功能开关（optional-feature-gate）开启。
const TABS = [['todo', '待办'], ['apply', '申请'], ['news', '公司要闻']];
const NEWS_COLS = [['policy', '政策与讲话'], ['corporate', '公司文件'], ['bulletins', '公告']];
// 读不到门户时按原因说清下一步（2026-11-19 反馈 3b80a678）：类别由 core/company-w3/service.js 的 failureKind 给。
// at = 停在哪个域名；按钮：retry 重试、portal 在浏览器打开门户、feedback 一键反馈（带门户日志）、domain 就地填域名。
const FAILURES = {
  domain: { title: '没找到公司域名', why: () => '门户地址要用公司域名拼出来，这台电脑的助理、帖子设置里都没找到。', next: '在下面填公司邮箱或域名，点「保存并重试」。', acts: ['domain'] },
  'no-edge': { title: '这台电脑没找到 Edge 浏览器', why: () => '门户是在后台用无头 Edge 读的（不弹窗），没有 Edge 就读不了。', next: '安装或修复 Microsoft Edge 后点「重试」。', acts: ['retry', 'feedback'] },
  edge: { title: '后台浏览器没起来', why: r => '这次后台的无头 Edge 没能启动或中途断开（' + (r.error || '') + '）。', next: '点「重试」；连着几次都这样，点「一键反馈」，会带上门户日志。', acts: ['retry', 'feedback'] },
  // 停在登录页（2026-12-02 改）：主进程体检 xGate 后给出 loginHint（没运行 / 没打开 w3 免密登录），按钮「重试免密登录」用后台 Edge 再读，不弹窗口。
  login: { title: '门户停在登录页，没能免密登录', why: r => (r.loginHint?.text || '后台 Edge 借用你本机 Edge 的登录状态和公司 xGate 免密登录；这次等了 45 秒仍停在' + (r.finalHost ? ' ' + r.finalHost : '登录页') + '。'), next: '在 xGate 里打开「w3 免密登录」，再点「重试免密登录」。仍不行就点「在浏览器打开门户」确认不用输密码，或点「一键反馈」。', acts: ['relogin', 'portal', 'feedback'] },
  unreachable: { title: '门户页面没打开', why: r => netWhy(r) || '后台浏览器停在' + (r.finalHost && !/^chromewebdata$/.test(r.finalHost) ? ' ' + r.finalHost : '空白页') + '，多半是公司网络、VPN 或代理这会儿连不上门户。', next: '点「在浏览器打开门户」看能不能打开：能打开就回来点「重试」，打不开先检查网络。', acts: ['portal', 'retry', 'feedback'] },
  timeout: { title: '门户打开了，但读待办超时', why: () => '门户这会儿响应慢，查询没在 2 分钟内返回。', next: '过一两分钟点「重试」；连着几次都这样，点「一键反馈」。', acts: ['retry', 'feedback'] },
  query: { title: '门户的查询出错了', why: r => r.error || '', next: '点「重试」；连着几次都这样，点「一键反馈」，门户可能改版了。', acts: ['retry', 'feedback'] },
  other: { title: '这次没读到', why: r => r.error || '', next: '点「重试」；连着几次都这样，点「一键反馈」，会带上门户日志。', acts: ['retry', 'feedback'] },
};
// 后台浏览器停在 Edge 自己的「无法访问此页面」错误页时，按错误码说清是哪一类网络问题（2026-11-24；错误码由 company-edge-capture.js 读出）。
function netWhy(r = {}) {
  const c = String(r.netError || '');
  if (!c && r.finalHost !== 'chromewebdata') return '';
  const tail = c ? '（错误码 ' + c + '）' : '';
  if (/^(DNS_PROBE|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED)/.test(c)) return '这台电脑解析不了门户的地址' + tail + '，多半是没连上公司内网或 VPN。';
  if (/^ERR_(PROXY|TUNNEL_CONNECTION_FAILED|MANDATORY_PROXY)/.test(c)) return '经代理连门户失败' + tail + '，多半是系统代理或公司安全客户端这会儿没生效。';
  if (/^ERR_(CERT|SSL|BAD_SSL)/.test(c)) return '门户的证书校验没通过' + tail + '，多半是公司安全客户端的证书没装好或系统时间不对。';
  if (/^ERR_INTERNET_DISCONNECTED/.test(c)) return '这台电脑现在没有网络' + tail + '。';
  return '后台浏览器打不开门户，停在 Edge 的「无法访问此页面」' + tail + '，多半是公司网络、VPN 或代理这会儿连不上门户。';
}
// 2026-12-06 w3 登录中心开着时，「没登录」改为引导右上角同一个 w3 登录（登一次门户、会议室、考勤、内源共用），
// 没开免密的人也能在官方登录页手动登一次；按钮「登录 w3」，登好后门户自动刷新。
const W3_CENTER_LOGIN = { title: '门户需要先登录 w3', why: r => (r.loginHint?.text ? r.loginHint.text + ' ' : '') + 'w3 登录一次，门户、会议室、考勤、内源共用。', next: '点「登录 w3」，在弹出的公司官方登录页完成（开了 xGate 免密会自动登好），登好后这里自动刷新。', acts: ['w3login', 'portal', 'feedback'] };
// 2026-12-02：不再提供「在 Hub 里登录一次门户」（公司 xGate 免密在 Hub 窗口里不生效），登录一律走后台 Edge 免密。
// 卡在哪一步（#194）：把主进程给的步骤码翻成一句人话，页面和一键反馈都带上（步骤码本身不含账号、路径）。
function stepText(r = {}) {
  const code = String(r.step || '');
  if (!code) return '';
  const bits = [];
  if (/(?:^|-)W3(?:-|$)/.test(code)) bits.push('已使用 w3 登录中心的共享资料');
  const copy = /(?:^|-)C0(?::([A-Z_]+))?/.exec(code);
  if (copy) bits.push(copy[1] === 'EBUSY' ? '没复制到本机 Edge 的登录状态（Edge 开着，Cookie 文件被占用）' : '没复制到本机 Edge 的登录状态');
  else if (/(?:^|-)C1/.test(code)) bits.push('已借到本机 Edge 的登录状态');
  if (/(?:^|-)L1/.test(code)) bits.push('门户停在登录页');
  if (/(?:^|-)L2/.test(code)) bits.push('进了门户，但账号接口没返回账号');
  const blank = /(?:^|-)B0(?::([A-Z]\d))?/.exec(code);
  if (blank) bits.push('换空白配置（只靠 xGate 免密）再试也没成' + ({ L1: '，仍停在登录页', L2: '，进了门户但没拿到账号', N1: '，门户页面没打开', T1: '，查询超时', E1: '，后台 Edge 没起来' }[blank[1]] || ''));
  if (/(?:^|-)B1/.test(code)) bits.push('换空白配置后免密成功');
  return bits.length ? '卡在：' + bits.join(' → ') + '（步骤码 ' + code + '）' : '步骤码 ' + code;
}
function failureOf(r = {}, _status, w3 = null) {
  const f = FAILURES[r.kind] || (r.needsDomain ? FAILURES.domain : r.needsLogin ? FAILURES.login : FAILURES.other);
  return f === FAILURES.login && w3?.enabled ? W3_CENTER_LOGIN : f;
}

function createCompanyW3Page({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage }) {
  let page = null, status = null, timer = null, gate = null, tab = 'todo', detail = null, loggingIn = 0, w3 = null, dismissedAt = '';
  // 「已用 X 秒」：登录进行中才走秒，结束或页面关掉就停（审查 P1-5）。
  const ticker = require('./elapsed-ticker').createElapsedTicker({
    active: () => page && !page.hidden && !!loggingIn,
    tick: () => page.querySelectorAll('[data-w3-elapsed]').forEach(x => { x.textContent = `已用 ${Math.round((Date.now() - loggingIn) / 1000)} 秒`; }),
  });
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const two = n => String(n).padStart(2, '0');
  const when = at => { if (!at) return '—'; const d = new Date(at), t = new Date(); const c = `${two(d.getHours())}:${two(d.getMinutes())}`; return d.toDateString() === t.toDateString() ? '今天 ' + c : `${d.getMonth() + 1}/${d.getDate()} ${c}`; };
  const call = async (channel, payload) => { const r = await ipcRenderer.invoke('company-w3:' + channel, payload); if (r && r.ok === false) throw new Error(r.error || '操作未完成'); return r; };
  const ageCls = a => (a == null ? '' : a >= 30 ? 'bad' : a >= 7 ? 'warn' : '');
  const ageText = a => (a == null ? '—' : a === 0 ? '今天' : a + ' 天');
  const byAge = list => [...(list || [])].sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));

  function nav() {
    let btn = document.getElementById('btn-company-w3');
    if (btn) return btn;
    const anchor = document.getElementById('btn-company-attendance') || document.getElementById('btn-company-rooms') || document.getElementById('btn-company-forum') || document.getElementById('btn-home');
    if (!anchor) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav'; btn.id = 'btn-company-w3';
    btn.title = '门户 · 自己的待办、申请和公司要闻（数据只留本机）'; btn.setAttribute('aria-label', '门户');
    btn.innerHTML = '<span class="btn-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9.5l1.6 1.6L12.5 8M8 15.5h8M14.5 10h1.5"/></svg></span><span class="btn-label">门户</span>';
    anchor.after(btn);
    btn.addEventListener('click', () => { void open(); });
    return btn;
  }

  function build() {
    if (page) return;
    page = document.createElement('section'); page.className = 'company-w3-page'; page.id = 'company-w3-page'; page.hidden = true; page.setAttribute('aria-label', '门户');
    page.innerHTML = `<header class="w3p-head">
        <div class="w3p-title"><h1>门户</h1></div>
        <div class="w3p-tabs" role="tablist" data-slot="tabs"></div>
        <div class="w3p-status" data-slot="status"></div>
        <button type="button" class="w3p-btn" data-w3="sync" title="现在打开门户首页读一次">刷新</button>
      </header>
      <div class="w3p-alert" data-slot="alert" hidden></div>
      <div class="w3p-body" data-slot="body"></div>
      <div class="w3p-drawer" data-slot="drawer" hidden></div>`;
    document.body.append(page);
    gate = require('./optional-feature-gate').createFeatureGate({ document, window, id: 'w3', page, showMessage,
      badgeSlot: b => page.querySelector('[data-w3="sync"]').before(b), onEnabled: () => { void startData(); } });
    page.addEventListener('click', event => {
      const b = event.target.closest('[data-w3]');
      if (b) { event.preventDefault(); void action(b.dataset.w3, b).catch(e => showMessage?.(e.message)); return; }
      if (detail && !event.target.closest('.w3p-panel')) { detail = null; renderDrawer(); }
    });
    page.addEventListener('keydown', e => { if (e.key === 'Escape' && detail) { detail = null; renderDrawer(); } });
  }
  function place() {
    if (!page || page.hidden) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    const top = bar ? bar.getBoundingClientRect().bottom : 0;
    const bottom = footer ? footer.getBoundingClientRect().height : 0;
    Object.assign(page.style, { left: left + 'px', top: top + 'px', bottom: Math.max(0, bottom) + 'px' });
  }

  function statusHtml() {
    const s = status;
    if (loggingIn) return `<span class="w3p-chip run">正在用 Edge 免密登录门户…（停在登录页时会换空白配置再试一次，最长约 2 分 45 秒） <span data-w3-elapsed>已用 ${Math.round((Date.now() - loggingIn) / 1000)} 秒</span></span>`;
    if (s.syncing) return '<span class="w3p-chip run">正在读取门户…</span>';
    if (s.lastResult && !s.lastResult.ok) return `<span class="w3p-chip bad" title="${esc(s.lastResult.error)}">${esc(failureOf(s.lastResult, s).title)} · ${when(s.lastResult.at)}</span>`;
    if (s.lastSuccessAt) return `<span class="w3p-chip ok">${when(s.lastSuccessAt)} 读取</span>`;
    return '<span class="w3p-chip">还没读取过</span>';
  }
  function tabsHtml() {
    const n = { todo: status?.todo?.length, apply: status?.apply?.length };
    return TABS.map(([id, name]) => `<button type="button" role="tab" data-w3="tab" data-tab="${id}" aria-selected="${tab === id}">${name}${n[id] != null && status?.lastSuccessAt ? ` <b>${n[id]}</b>` : ''}</button>`).join('');
  }
  function hero(cells) {
    return `<div class="w3p-hero">${cells.map(([v, unit, line1, line2, cls]) => `<div><div class="v ${cls || ''}">${esc(v)}${unit ? `<small>${unit}</small>` : ''}</div><div class="l">${line1}${line2 ? '<br>' + line2 : ''}</div></div>`).join('')}</div>`;
  }
  function rows(list, kind) {
    if (!list.length) return `<div class="w3p-empty">${kind === 'todo' ? '没有待办，门户上已经清空了。' : '没有在途的申请。'}</div>`;
    const max = Math.log(Math.max(30, ...list.map(x => x.ageDays || 0)) + 1);
    return `<div class="w3p-list">${list.map((x, i) => `<div class="w3p-row" data-w3="detail" data-kind="${kind}" data-i="${i}" role="button" tabindex="0">
        <span class="w3p-age ${ageCls(x.ageDays)}">${ageText(x.ageDays)}</span>
        <span class="w3p-bar"><i class="${ageCls(x.ageDays)}" style="width:${Math.max(3, Math.round(Math.log((x.ageDays || 0) + 1) / max * 100))}%"></i></span>
        <b class="w3p-app" title="${esc(x.app)}">${esc(x.app)}</b>
        <span class="w3p-t" title="${esc(x.title)}">${esc(x.title)}</span>
        <span class="w3p-m">${kind === 'todo' ? esc(x.from || '') : x.handler ? '在 ' + esc(x.handler) + ' 手上' : ''}</span>
        ${x.url ? `<button type="button" class="w3p-btn sm" data-w3="open" data-url="${esc(x.url)}">打开</button>` : '<span></span>'}
      </div>`).join('')}</div>`;
  }
  function todoHtml() {
    const list = byAge(status.todo), apply = byAge(status.apply), oldest = list[0];
    const over30 = list.filter(x => (x.ageDays ?? 0) >= 30).length, fresh = (status.added?.todo || []).length;
    const stuck = apply.filter(x => (x.ageDays ?? 0) >= 5);
    return hero([
      [list.length, '', '条待办', fresh ? `这次新来 ${fresh} 条` : '这次没有新来的'],
      [oldest ? oldest.ageDays ?? '—' : 0, '天', '最久的一条已挂', over30 ? `${over30} 条超过 30 天` : (oldest ? esc(oldest.app) : '没有待办'), ageCls(oldest?.ageDays)],
      [stuck.length, '', '条申请卡了 5 天以上', stuck[0] ? `${esc(stuck[0].app)} · ${stuck[0].ageDays} 天` : '申请都在正常流转', stuck.length ? 'warn' : ''],
    ]) + '<div class="w3p-cap">久拖榜 · 按挂的天数排</div>' + rows(list, 'todo');
  }
  function applyHtml() {
    const list = byAge(status.apply), top = list[0];
    return hero([
      [list.length, '', '条在途申请', `来自 ${new Set(list.map(x => x.app)).size} 个系统`],
      [top ? top.ageDays ?? '—' : 0, '天', '卡得最久', top ? esc(top.app) + (top.handler ? ' · 在 ' + esc(top.handler) + ' 手上' : '') : '没有在途申请', (top?.ageDays ?? 0) >= 5 ? 'warn' : ''],
      [list.filter(x => (x.ageDays ?? 0) >= 5).length, '', '条超过 5 天', '第 5 天、第 14 天各提醒一次'],
    ]) + '<div class="w3p-cap">按卡住时长排</div>' + rows(list, 'apply');
  }
  function newsHtml() {
    const cols = NEWS_COLS.map(([key, name]) => {
      const docs = (status.docs?.[key] || []).slice(0, 9);
      return `<div class="w3p-ncol"><h2>${name}<small>${(status.docs?.[key] || []).length} 篇</small></h2>${docs.length ? docs.map(d => `<a href="#" class="w3p-doc" data-w3="open" data-url="${esc(d.url)}" title="${esc(d.title)}"><span>${esc(String(d.date).slice(5, 10))}</span><em>${esc(d.title)}</em></a>`).join('') : '<div class="w3p-empty">没有读到</div>'}</div>`;
    }).join('');
    return `<div class="w3p-news">${cols}</div>`;
  }
  function emptyState() {
    const r = status.lastResult;
    if (status.syncing || !r) return '<div class="w3p-blank"><b>正在打开门户读取…</b><p>后台用无头浏览器打开门户首页，一般 10 秒左右，不会弹窗。</p></div>';
    return `<div class="w3p-blank" data-fail-kind="${esc(r.kind || '')}">${failHtml(r)}</div>`;
  }
  function failHtml(r, compact = false) {
    const f = failureOf(r, status, w3);
    const w3Busy = w3?.state === 'logging-in';
    const canFeedback = !!window.__hubFeedback?.open;
    const btn = { relogin: `<button type="button" class="w3p-btn primary${compact ? ' sm' : ''}" data-w3="relogin"${loggingIn ? ' disabled aria-busy="true"' : ''}>${loggingIn ? '免密登录中…' : '重试免密登录'}</button>`,
      w3login: `<button type="button" class="w3p-btn primary${compact ? ' sm' : ''}" data-w3="w3login"${w3Busy ? ' disabled aria-busy="true"' : ''}>${w3Busy ? '正在登录 w3…' : '登录 w3'}</button>`,
      retry: `<button type="button" class="w3p-btn primary${compact ? ' sm' : ''}" data-w3="sync">重试</button>`,
      portal: status?.url ? `<button type="button" class="w3p-btn${compact ? ' sm' : ''}" data-w3="open" data-url="${esc(status.url)}">在浏览器打开门户</button>` : '',
      feedback: canFeedback ? `<button type="button" class="w3p-btn${compact ? ' sm' : ''}" data-w3="feedback">一键反馈（带门户日志）</button>` : '',
      domain: `<span class="w3p-domain"><input type="text" data-w3-domain placeholder="公司邮箱或域名" aria-label="公司邮箱或域名"><button type="button" class="w3p-btn primary${compact ? ' sm' : ''}" data-w3="save-domain">保存并重试</button></span>` };
    const acts = f.acts.map(a => btn[a]).join('');
    const step = stepText(r);
    // 细横幅可关闭，保留步骤码与悬停诊断，登录失效时标注数据停留时间。
    const stale = f === W3_CENTER_LOGIN && status?.lastSuccessAt ? `w3 登录已失效，数据停在 ${when(status.lastSuccessAt)}` : f.title;
    if (compact) return `<b>${esc(stale)}</b><span title="${esc(f.why(r) + f.next + (step ? '\n' + step : ''))}">${esc(f.next)}</span>${r.step ? `<span class="w3p-step-code">${esc(r.step)}</span>` : ''}<span class="w3p-alert-acts">${acts}<button type="button" class="w3p-btn sm" data-w3="dismiss" aria-label="关闭提示" title="关闭提示">×</button></span>`;
    return `<b>${esc(f.title)}</b><p>${esc(f.why(r))}</p>${step ? `<p class="w3p-step">${esc(step)}</p>` : ''}<p class="w3p-next">下一步：${esc(f.next)}</p><div class="w3p-acts">${acts}</div>`;
  }
  function render() {
    if (!page || !status) return;
    page.querySelector('[data-slot="status"]').innerHTML = statusHtml();
    // 以前读到过、这次失败：照常显示旧数据，上面一条细横幅写原因和下一步。
    const alert = page.querySelector('[data-slot="alert"]'), last = status.lastResult;
    const quietRetry = last && ['auto', 'w3-login-ok'].includes(last.reason);
    const showAlert = !!(status.lastSuccessAt && last && !last.ok && !status.syncing) && !(dismissedAt && (dismissedAt === last.at || quietRetry));
    alert.hidden = !showAlert; alert.innerHTML = showAlert ? failHtml(last, true) : '';
    page.querySelector('[data-slot="tabs"]').innerHTML = tabsHtml();
    const btn = page.querySelector('[data-w3="sync"]'); if (btn) btn.disabled = !!status.syncing;
    page.querySelector('[data-slot="body"]').innerHTML = !status.lastSuccessAt ? emptyState() : tab === 'apply' ? applyHtml() : tab === 'news' ? newsHtml() : todoHtml();
    renderDrawer();
    ticker.sync();
  }
  function renderDrawer() {
    const box = page?.querySelector('[data-slot="drawer"]');
    if (!box) return;
    const x = detail && (byAge(status?.[detail.kind]) || [])[detail.i];
    if (!x) { box.hidden = true; box.innerHTML = ''; return; }
    const todo = detail.kind === 'todo';
    box.hidden = false;
    box.innerHTML = `<div class="w3p-panel" role="dialog" aria-label="详情"><button type="button" class="w3p-x" data-w3="close" aria-label="关闭">×</button>
      <span class="w3p-tag ${ageCls(x.ageDays)}">${todo ? '待办' : '申请'} · ${esc(x.app)}</span>
      <h2>${esc(x.title)}</h2>
      <dl class="w3p-kv">
        <dt>${todo ? '发起' : '当前处理'}</dt><dd>${esc((todo ? x.from : x.handler) || '—')}</dd>
        <dt>${todo ? '收到' : '提交'}</dt><dd>${esc(x.time || '—')}（${x.ageDays == null ? '—' : x.ageDays === 0 ? '今天' : '已 ' + x.ageDays + ' 天'}）</dd>
        <dt>处理页</dt><dd>${esc(x.host || '—')}</dd>
        <dt>提醒</dt><dd>${todo ? '挂到第 7 天、第 30 天各提醒一次' : '卡到第 5 天、第 14 天各提醒一次'}；办完后会自动从这里消失</dd>
      </dl>
      ${x.url ? `<button type="button" class="w3p-btn primary" data-w3="open" data-url="${esc(x.url)}">在浏览器打开处理页</button>` : ''}
      <p class="w3p-note">Hub 只读门户，不替你审批；处理请在打开的页面里完成。</p></div>`;
  }

  async function load() {
    status = await call('status');
    try { w3 = await ipcRenderer.invoke('w3-login:status'); } catch { w3 = null; }
    render();
  }
  async function action(name, el) {
    if (name === 'tab') { tab = el.dataset.tab; detail = null; render(); return; }
    if (name === 'detail') { detail = { kind: el.dataset.kind, i: Number(el.dataset.i) }; renderDrawer(); return; }
    if (name === 'close') { detail = null; renderDrawer(); return; }
    if (name === 'dismiss') { dismissedAt = status?.lastResult?.at || 'x'; render(); return; }
    // 登录 w3：交给右上角的 w3 登录中心（主进程），登好后主进程会让门户自动重读；这里只显示进行中。
    if (name === 'w3login') {
      w3 = { ...(w3 || {}), state: 'logging-in' }; render();
      try { w3 = await ipcRenderer.invoke('w3-login:login'); } catch { /* 结果以推送为准 */ }
      render();
      return;
    }
    if (name === 'open') { const url = el.dataset.url; if (url) await ipcRenderer.invoke('open-external-url', url); return; }
    if (name === 'feedback') {
      const r = status?.lastResult || {};
      window.__hubFeedback?.open?.({ description: `门户读取不到：${failureOf(r).title}（${r.error || '无详细原因'}${r.finalHost && !String(r.error || '').includes(r.finalHost) ? '，停在 ' + r.finalHost : ''}，${when(r.at)}）${r.step ? '\n' + stepText(r) : ''}
日志附在下面的 company-w3.log 里。` });
      return;
    }
    // 重试免密登录：后台 Edge 免密读一次（不弹窗口）；点下去立刻显示进行中和已用秒数，结束必有结论。
    if (name === 'relogin') {
      if (loggingIn) return;
      loggingIn = Date.now(); render();
      let r;
      try { r = await ipcRenderer.invoke('company-w3:login'); } catch (e) { r = { ok: false, error: e.message }; } finally { loggingIn = 0; ticker.stop(); await load().catch(() => {}); }
      if (r?.ok) showMessage?.('免密登录成功，门户待办已更新');
      else showMessage?.('没能免密登录：' + (r?.loginHint?.title || r?.error || '原因未知') + '，按页面提示处理后再点「重试免密登录」');
      return;
    }
    if (name === 'save-domain') {
      const v = String(page.querySelector('[data-w3-domain]')?.value || '').trim();
      if (!v) { showMessage?.('先填公司邮箱或域名'); return; }
      await call('set-settings', { domain: v });
      name = 'sync';
    }
    if (name === 'sync') {
      dismissedAt = '';
      status = { ...(status || {}), syncing: true }; render();
      try { status = await call('sync'); } finally { await load().catch(() => {}); }
      if (status.lastResult && !status.lastResult.ok) showMessage?.('门户读取失败：' + status.lastResult.error);
    }
  }

  const onResize = () => place();
  async function open() {
    build(); closeOtherPanels();
    for (const name of ['__companyRoomsHide', '__companyMeetingHide', '__assistantHide', '__wirelessHide', '__companyAssistantHide', '__companyForumHide', '__companyPptHide', '__companyAttendanceHide', '__profileHide', '__avatarHide', '__teammatesHide',
      '__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[name]?.();
    window.setShellNavActive?.('company-w3');
    page.hidden = false; document.body.classList.add('company-w3-page-open'); place();
    nav()?.classList.add('active');
    window.addEventListener('resize', onResize);
    clearInterval(timer); timer = null;
    if (await gate.check()) await startData();
  }
  async function startData() {
    if (!page || page.hidden) return;
    // 打开门户页时按需确认一次 w3 登录（不放进 30 秒轮询；Cookie 未过期不开浏览器，主进程另有冷却与出错退避）。
    void ipcRenderer.invoke('w3-login:ensure', { page: 'w3' }).catch(() => {});
    try { w3 = await ipcRenderer.invoke('w3-login:status'); } catch { w3 = null; }
    clearInterval(timer); timer = setInterval(() => { void load().catch(() => {}); }, 30000);
    try { status = await call('ensure-fresh'); render(); } catch (error) { showMessage?.('门户状态读取失败：' + error.message); }
  }
  function close() {
    if (!page || page.hidden) return;
    page.hidden = true; document.body.classList.remove('company-w3-page-open');
    document.getElementById('btn-company-w3')?.classList.remove('active');
    clearInterval(timer); timer = null; window.removeEventListener('resize', onResize);
    ticker.stop();
    detail = null; renderDrawer();
  }
  nav();
  document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-company-w3)')) close(); });
  ipcRenderer.on('company-w3:changed', () => { if (page && !page.hidden && status) void load().catch(() => {}); });
  // w3 登录状态变化（登录中 / 登好了）：按钮跟着变，不等门户重读。
  ipcRenderer.on('w3-login:state', (_e, s) => { w3 = s; if (page && !page.hidden && status) render(); });
  return { open, close, isOpen: () => !!page && !page.hidden };
}

module.exports = { createCompanyW3Page, failureOf, netWhy, stepText };
