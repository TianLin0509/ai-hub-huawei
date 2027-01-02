'use strict';
// 公司版「助理」页（5.5.11 起，2026-11-05 用户定稿）：左边是和 CodeAgent 卡片视图一致的对话，右边是可折叠的「今天」栏（原今日简报）。
// 页头只留标题「助理」和一个连接状态点：悬停看 WeLink、邮件日历、手机对话、会话工具各自状态；有问题时页头下出一条提示并给处理按钮。
// 设置分四页：简报与提醒 / WeLink 与邮箱 / 手机 / 桌宠。邮箱 Hub 先从 WeLink 账号自动读、自动配好，读不到才请用户在设置里填一次。
// 写法同无线页：盖在主区域上的一层，点左侧其他按钮自动关闭。左侧按钮只在公司版（gate.js）插入。

// ---- 纯函数（单测直接调用，见 tests/unit-company-assistant-page-chat.test.js）----
const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// PPT 入口发起的问答归 PPT 页，不在助理页显示。
const visibleChat = list => (Array.isArray(list) ? list : []).filter(c => c && c.entry !== 'ppt');
// 旧格式回答：开头一段「> **Hub 核实的查询范围**」引用块。剥出来当查询范围明细，正文只留后面的部分。
const LEGACY_COVERAGE_HEAD = /^>\s*\*\*Hub 核实的查询范围\*\*\s*$/;
function splitLegacyCoverage(text) {
  const lines = String(text || '').split('\n');
  if (!LEGACY_COVERAGE_HEAD.test(lines[0] || '')) return null;
  let i = 1; const details = [];
  for (; i < lines.length && /^>/.test(lines[i]); i++) { const line = lines[i].replace(/^>\s?/, '').trim(); if (line) details.push(line); }
  return { body: lines.slice(i).join('\n').replace(/^\s+/, ''), details };
}
// 回答底部的查询范围：后端给结构化 coverage = {ok, line, details[]}；旧数据从正文前缀或 queryCoverage 里取，line 用「查询范围」。
function answerCoverage(item = {}) {
  const legacy = splitLegacyCoverage(item.a);
  const body = legacy ? legacy.body : String(item.a || '');
  const c = item.coverage;
  if (c && typeof c === 'object' && (c.line || (Array.isArray(c.details) && c.details.length))) {
    return { body, coverage: { ok: c.ok !== false, line: String(c.line || '查询范围'), details: (Array.isArray(c.details) ? c.details : []).map(String).filter(Boolean), legacy: false } };
  }
  const details = legacy?.details?.length ? legacy.details : Array.isArray(item.queryCoverage) ? item.queryCoverage.filter(x => typeof x === 'string' && x.trim()) : [];
  return { body, coverage: details.length ? { ok: null, line: '查询范围', details, legacy: true } : null };
}
// 出处标签表：后端给 item.sources = { 'msg:…': '周工 · 私聊 10:12' }（也认 [{id,label}]）。
function sourceLabels(sources) {
  if (Array.isArray(sources)) return Object.fromEntries(sources.filter(s => s && s.id).map(s => [String(s.id), String(s.label || '')]));
  return sources && typeof sources === 'object' ? sources : {};
}
// 正文里的出处编号 [msg:…] [meeting:…]（旧写法 mtg:）[cal:…] [mail:…]（或包在行内代码里）换成灰色小标签；点开看出处。
// 识别规则放在 renderer/assistant-source-marks.js，和主页的助理会话卡片共用（2026-11-18：主页那边原来直接显示编号原文）。
function tagSources(html, labelOf = () => '出处') {
  return require('./assistant-source-marks').replaceSourceMarks(html, ids => ids.map(id =>
    `<button type="button" class="ca-src-tag" data-ca="source:${escHtml(id)}" title="${String(id).startsWith('olm:') ? '在 Outlook 打开原邮件' : '查看出处'}">${escHtml(labelOf(id) || '出处')}</button>`).join(''));
}
// 本机 Outlook 邮件界面按需加载（出处卡、草稿按钮、搜全量邮件抽屉）。
let outlookUiModule = null;
const outlookUi = () => (outlookUiModule ||= require('./company-assistant-outlook'));
// 「今天」栏折叠：存 localStorage；从没设过时，窗口窄于 1100px 默认收起。
const TODAY_FOLD_KEY = 'hub.companyAssistant.todayFolded';
function todayFolded(storage, width) {
  let v = null; try { v = storage?.getItem(TODAY_FOLD_KEY); } catch { /* 读不到按宽度 */ }
  return v === '1' ? true : v === '0' ? false : Number(width) < 1100;
}
function saveTodayFolded(storage, folded) { try { storage?.setItem(TODAY_FOLD_KEY, folded ? '1' : '0'); } catch { /* 存不了只影响下次默认 */ } }
// 「今天」栏标题下的一句状态和空列表说明。数据正在分批更新时如实说「暂显示上次完成的」，不说成数据没取全。
// 「今天」栏最多列几条提醒：按时间新的在前取（服务端给的是新到旧，这里不再依赖顺序）。
function latestNotices(notices, limit = 2) {
  return (notices || []).filter(n => n.kind !== 'brief').slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit);
}
function todayStatus(d = {}, clock = at => String(at)) {
  const b = d.brief, sections = (b?.sections || []).filter(s => s.items?.length);
  const updating = !!d.updating?.length;
  const up = d.refreshing ? '正在刷新数据…' : updating ? '数据正在更新，暂显示上次完成的简报' : d.refreshedAt ? `数据 ${clock(d.refreshedAt)} 更新` : '还没取过数据';
  let empty = '';
  if (b && b.by !== 'none' && !sections.length) empty = updating ? '数据正在更新，暂显示上次完成的简报；里面没有待处理事项。' : d.errors?.length ? '本次数据尚未取全，已取到的内容里没有待处理事项。' : '已查询的范围内没有需要你处理的会议、消息和邮件。';
  return { up, empty, organizing: !!b?.organizing };
}
// 「今天」栏里会议行只显示时刻：去掉后端完整写法里的日期（今天的会都是今天）和「（上海 UTC+08:00）」「（本机时区 UTC+01:00）」时区说明。
// 首次生成要先把今天的 WeLink 会议、消息读一遍，实测要好几分钟（11-28 真机约 6.5 分钟）；等待时就地说清楚。
const BRIEF_FIRST_WAIT = '正在整理今天的摘要：首次整理要读 WeLink，约几分钟。可以先做别的，好了会自动显示。';
// 今天还没有简报时「今天」栏的内容：正在生成就给等待说明，否则给「现在生成」按钮。
const noBriefHtml = ({ running = false } = {}) => running
  ? `<p class="ca-today-empty" data-slot="brief-wait">${BRIEF_FIRST_WAIT}</p>`
  : '<p class="ca-today-empty">今天的摘要还没生成。</p><button type="button" class="ca-btn small primary" data-ca="brief-now">现在生成</button>';
const shortMeetingText = text => String(text || '').replace(/\d{4}-\d{2}-\d{2}\s*（周.）\s*/g, '').replace(/\s*（(?:上海|本机时区) UTC[+-]\d{2}:\d{2}）/g, '').replace(/\s{2,}/g, ' ').trim();
// 时间按电脑当前时区显示（Issue #29：出差到东一区就显示东一区时间；和后端 D.dayKey / D.clock 同一时区）。
const SHANGHAI = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const shanghaiParts = at => Object.fromEntries(SHANGHAI.formatToParts(new Date(at)).map(p => [p.type, p.value]));
const shanghaiClock = at => { if (!at) return '—'; const p = shanghaiParts(at); return `${p.hour}:${p.minute}`; };
const shanghaiDay = at => { const p = shanghaiParts(at); return `${p.year}-${p.month}-${p.day}`; };
// 「今天」栏会议行的时刻（Issue #29）：按本机时区现算；起止不在今天的标「昨日 / 次日 / 月-日」，免得跨午夜的会只剩一个孤立起点；
// 全天事件标「全天」，源时区和本机不同、换算后不再是本机整天的，括号里给出本机起止。
function meetingWhen(i, day) {
  if (!Number.isFinite(i.start)) return i.allDay ? '全天' : i.when;
  const dayAt = at => { const d = shanghaiDay(at); return Math.round((Date.parse(d + 'T00:00:00Z') - Date.parse(day + 'T00:00:00Z')) / 86400000); };
  const label = at => { const off = dayAt(at), t = shanghaiClock(at); if (!off) return t; if (off === -1) return '昨日 ' + t; if (off === 1) return '次日 ' + t; const [, m, d] = shanghaiDay(at).split('-').map(Number); return `${m}-${d} ${t}`; };
  const hasEnd = Number.isFinite(i.end) && i.end > i.start;
  const sameDayEnd = hasEnd && shanghaiDay(i.end) === shanghaiDay(i.start);
  const range = label(i.start) + (hasEnd ? '–' + (sameDayEnd ? shanghaiClock(i.end) : label(i.end)) : '');
  if (!i.allDay) return range;
  const wholeLocalDay = shanghaiClock(i.start) === '00:00' && (!hasEnd || shanghaiClock(i.end) === '00:00');
  return wholeLocalDay ? '全天' : `全天（${range}）`;
}
// '2026-11-05' → '11月5日 周四'（按日期本身算星期，与时区无关）。
function dayTitle(day) {
  const [y, m, d] = String(day || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  return `${m}月${d}日 周${'日一二三四五六'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}`;
}
// 助理回答进行中的阶段（2026-11-06 用户：等 CodeAgent 时要看到在哪一步、等了多久）；规则与 PPT 检索共用。
const waitPhase = c => require('./wait-progress').assistantChatPhase(c) || { label: '正在查…', verb: '已用', from: c.startedAt || c.askedAt, hint: '' };
const secondsText = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };

function createCompanyAssistantPage({ document, window, ipcRenderer, openSession, closeOtherPanels = () => {}, showMessage }) {
  let badges;
  const { ASSISTANT_AVATAR_SRC, USER_AVATAR_SRC } = require('./chat-avatar');
  const { connectionState, composerState } = require('./company-assistant-connection');
  // 能不能 w3 一键领免费模型（公司版）：没 CodeAgent 时助理的主按钮给它（m34 第 3 项）。
  const freeModelOffered = () => { try { return require('./api-gateway-claim').claimAvailable(); } catch { return false; } };
  // 助理靠本机 CodeAgent 回答：打开时测一次装没装（结果缓存），输入框状态据此如实显示。
  const codeagentPref = require('./codeagent-preference');
  const toolPicker = require('./tool-version-picker').createToolVersionPicker({ document, ipcRenderer });
  const { queryRows, refreshNotice } = require('./company-assistant-query-status');
  const { renderMessageBody } = require('./conversation-message-view');
  let page = null, data = null, timer = null, tick = null, sending = false, gate = null, firstPaint = true, briefRunning = false;
  let initialBrief = null; // 只在这一次打开期间等首次登录确认，关页或用户自己生成就取消。
  // 门户待办读取状态（2026-12-10 门户页删除后搬到「待办」Tab 的门户组）：st 是 company-w3:status，w3 是 w3 登录中心状态，busy 是这页发起的读取。
  const PT = require('./company-assistant-portal');
  const w3ui = { st: null, w3: null, busy: null, draft: '', domainErr: '' };
  let w3Ticker = null;
  const openCoverage = new Set();
  const draftEdits = new Map(), draftGroupAck = new Map();
  let draftImgPreview = null;
  const esc = escHtml;
  const clock = shanghaiClock, dayOf = shanghaiDay;
  const when = at => {
    if (!at) return '';
    const day = dayOf(at), now = Date.now();
    if (day === dayOf(now)) return clock(at);
    if (day === dayOf(now + 86400000)) return '明天 ' + clock(at);
    const [, m, d] = day.split('-').map(Number);
    return `${m}-${d} ${clock(at)}`;
  };
  const backstage = require('./backstage-jump');
  // 「没有这个能力」：本机确认没装 CodeAgent（检测过且为 false），也没接部门 API 网关。
  const noEngine = () => codeagentPref.detectedInstalled() === false && !data?.answerRoute && !data?.interfaceRoute;
  // 公司版能 w3 一键领免费模型：主按钮给它（m34 第 3 项），装 CodeAgent 退为第二个。
  const needsSetupHtml = () => (freeModelOffered()
    ? '<span class="ca-needs-setup">需要先接通模型：没检测到 CodeAgent，也没接部门 API，问题没法送出去。</span><button type="button" class="ca-btn small primary" data-hub-err-act="known:use-free-model">用免费模型（w3 一键领取）</button><button type="button" class="ca-btn small" data-hub-err-act="known:codeagent-oneclick">一键安装 CodeAgent</button>'
    : '<span class="ca-needs-setup">需要先配置：没检测到 CodeAgent，也没接部门 API，问题没法送出去。</span><button type="button" class="ca-btn small primary" data-hub-err-act="known:codeagent-oneclick">一键安装 CodeAgent</button><button type="button" class="ca-btn small" data-hub-err-act="known:open-company-api">接部门 API</button>');
  // 「现在生成」与打开页面时的自动生成共用：生成期间「今天」栏显示等待说明，而不是「还没生成」。
  async function generateBrief(auto = false) {
    initialBrief = null;
    if (briefRunning) return;
    briefRunning = true; render();
    // auto：打开页面时自动补的，按后台处理（「每日 AI 简报」关着就只排规则清单，不调模型）
    try { data = await call('brief-now', auto ? { auto: true } : undefined); } finally { briefRunning = false; render(); }
  }
  const call = async (channel, payload) => { const r = await ipcRenderer.invoke('company-assistant:' + channel, payload); if (r && r.ok === false) throw new Error(r.error || '操作未完成'); return r; };
  let md = null;
  const markdown = text => {
    try {
      if (!md) md = { marked: require('marked').marked, purify: require('dompurify') };
      return md.purify.sanitize(md.marked.parse(String(text || ''), { breaks: true, gfm: true }));
    } catch { return esc(text).replace(/\n/g, '<br>'); }
  };
  // 正文渲染复用卡片视图的 renderMessageBody（用户原文转义、助理 markdown）；助理页不折长消息，正文不套框。
  const body = (text, isUser) => renderMessageBody(text, { isUser, foldLong: false, escapeHtml: esc, renderMarkdown: markdown });

  const svg = d => `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    history: svg('<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"/><path d="M3.5 4.5V9H8"/><path d="M12 7.5V12l3 2"/>'),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M21.5 12h-3M5.5 12h-3M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1M18.7 18.7l-2.1-2.1M7.4 7.4 5.3 5.3"/>'),
    send: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'),
    refresh: svg('<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>'),
    fold: svg('<path d="m9 6 6 6-6 6"/>'),
    unfold: svg('<path d="m15 6-6 6 6 6"/>'),
    mail: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/>'),
    alarm: svg('<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M4.5 5 7 3.2M19.5 5 17 3.2"/>'),
  };
  function nav() {
    let btn = document.getElementById('btn-company-assistant');
    if (btn) return btn;
    // 规则收进了悬停分组（rail-groups.js，2026-10-24）：公司入口要排在整个分组之后，不能塞进分组的抽屉里。
    const rules = document.getElementById('btn-rules');
    const anchor = rules?.closest('.rail-group') || rules || document.getElementById('btn-home');
    if (!anchor) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav'; btn.id = 'btn-company-assistant';
    btn.title = '助理 · 今天的工作与对话（只读 WeLink，数据只留本机）'; btn.setAttribute('aria-label', '助理');
    btn.innerHTML = '<span class="btn-icon" aria-hidden="true"><img src="assets/assistant/penguin.png" alt="" /></span><span class="btn-label">助理</span>';
    anchor.after(btn);
    btn.addEventListener('click', () => { void open(); });
    return btn;
  }

  function build() {
    if (page) return;
    page = document.createElement('section'); page.className = 'company-assistant-page'; page.id = 'company-assistant-page'; page.hidden = true; page.setAttribute('aria-label', '助理');
    page.innerHTML = `<main class="ca-main">
      <header class="ca-head">
        <h1>助理</h1><span data-slot="conn"></span>
        <div class="ca-head-right">
          <span class="ca-head-backstage" data-slot="backstage"></span>
          <button type="button" class="ca-head-btn" data-ca="annual-badges" title="用个人 CodeAgent 分析常聊伙伴和工作习惯"><span>年度徽章</span></button>
          <button type="button" class="ca-head-btn" data-ca="daily" title="每日固定时间提醒：到点桌宠冒泡 + 桌面通知">${ICON.alarm}<span>每日提醒</span></button>
          <button type="button" class="ca-head-btn" data-ca="outlook-drawer" data-slot="outlook-btn" hidden title="只读快搜本机 Outlook 的全部历史邮件（含季度归档），不调模型">${ICON.mail}<span>搜全量邮件</span></button>
          <button type="button" class="ca-head-btn" data-ca="open-session" title="在会话里看助理的完整记录">${ICON.history}<span>历史</span></button>
          <button type="button" class="ca-head-btn" data-ca="settings" title="助理设置：简报与提醒 / WeLink 与邮箱 / 手机 / 桌宠" aria-label="助理设置">${ICON.gear}<span>设置</span></button></div>
      </header>
      <div class="ca-alert" data-slot="alert" role="status"></div>
      <div class="ca-tool-hint" data-slot="tool-hint"></div>
      <div data-slot="action-error" role="alert" hidden></div>
      <div class="ca-panel" data-slot="panel" hidden></div>
      <div class="ca-split" data-slot="split">
        <div class="ca-chat">
          <div class="ca-scroll"><div class="ca-thread"><div data-slot="onboarding"></div><div data-slot="chat"></div></div></div>
          <footer class="ca-foot"><form class="ca-cbox" data-slot="form">
            <div class="ca-cstate" data-slot="job"></div>
            <textarea rows="2" placeholder="问助理任何事，例如「把某个群今天的讨论整理成三点」（Enter 发送，Shift+Enter 换行）" aria-label="问助理"></textarea>
            <div class="ca-cbar"><div class="ca-chips" data-slot="chips"></div><button type="submit" class="ca-send" aria-label="发送" title="发送（Enter）">${ICON.send}</button></div>
          </form></footer>
        </div>
        <aside class="ca-today" data-slot="today" aria-label="今天"></aside>
      </div></main>`;
    document.body.append(page);
    // 可选功能（默认关，renderer/optional-feature-gate.js）：关着时整页提示开启，开着时页头有「已开启 · 关闭」。
    gate = require('./optional-feature-gate').createFeatureGate({ document, window, id: 'assistant', page, showMessage,
      badgeSlot: badge => page.querySelector('.ca-head-right').prepend(badge), onEnabled: () => { void startData(); } });
    // Esc 关掉盖在上面的设置和出处。
    // 扫码安全说明展开后，状态刷新重画面板时保持展开（2026-11-19）。
    page.addEventListener('toggle', event => { if (event.target.matches?.('.ca-login-safety')) safetyOpen[event.target.dataset.where || 'panel'] = event.target.open; }, true);
    // 绑在 document 上：焦点不在页面里（如刚从桌宠右键打开、点了空白处）时 Esc 也能关。
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !page || page.hidden) return;
      if (draftImgPreview) { draftImgPreview = null; render(); return; }
      const panel = page.querySelector('[data-slot="panel"]');
      if (['settings', 'source', 'daily', 'outlook'].includes(panel.dataset.kind) && !panel.hidden) closePanel();
    });
    page.addEventListener('click', event => {
      const panel = page.querySelector('[data-slot="panel"]');
      // 出处浮层：点外面的灰底关闭。
      if (event.target === panel && ['source', 'daily', 'outlook'].includes(panel.dataset.kind)) { closePanel(); return; }
      const b = event.target.closest('[data-ca]');
      if (b && !b.disabled) {
        event.preventDefault();
        const feedback = page.querySelector('[data-slot="action-error"]'); feedback.hidden = true;
        void action(b.dataset.ca, b).catch(e => {
          b.disabled = false;
          feedback.textContent = '操作未完成：' + e.message + '。可以重试，已填写的内容会保留。'; feedback.hidden = false;
          showMessage?.(e.message);
        }).finally(() => { b.disabled = false; if (data) render(); });
      }
    });
    // 今天栏「待办」Tab 的就地输入：回车记下（和桌宠待办同一份数据），输入中途重画不丢字。
    const todaySlot = page.querySelector('[data-slot="today"]');
    PT.injectCss(document);
    todaySlot.addEventListener('input', e => { if (e.target.matches('[data-slot="todo-input"]')) todayUi.draft = e.target.value; else if (e.target.matches('[data-w3-domain]')) { w3ui.draft = e.target.value; if (w3ui.domainErr) { w3ui.domainErr = ''; e.target.removeAttribute('aria-invalid'); e.target.closest('[data-section="portal"]')?.querySelector('[data-w3-domain-err]')?.remove(); } } });
    // 门户缺域名时就地填：回车等于点「保存并继续」。
    todaySlot.addEventListener('keydown', e => { if (e.target.matches('[data-w3-domain]') && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); todaySlot.querySelector('[data-ca="w3p:save-domain"]')?.click(); } });
    todaySlot.addEventListener('keydown', e => {
      if (!e.target.matches('[data-slot="todo-input"]') || e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const btn = todaySlot.querySelector('[data-ca="todo-add"]');
      if (btn && !btn.disabled) btn.click();
    });
    const chatSlot = page.querySelector('[data-slot="chat"]');
    chatSlot.addEventListener('input', e => {
      if (e.target.matches('[data-wld-text]')) draftEdits.set(e.target.dataset.wldText, e.target.value);
    });
    chatSlot.addEventListener('change', e => {
      if (e.target.matches('[data-wld-ack]')) {
        const id = e.target.dataset.wldAck;
        draftGroupAck.set(id, !!e.target.checked);
        const btn = chatSlot.querySelector(`[data-ca="wld-send:${CSS.escape(id)}"]`);
        if (btn && btn.dataset.wldSending !== '1') btn.disabled = !e.target.checked;
      }
    });
    const form = page.querySelector('[data-slot="form"]'), input = form.querySelector('textarea');
    form.addEventListener('submit', e => { e.preventDefault(); void send(input.value); });
    // 每次点进来都按当前设置写提示：设置可能在页面开着时改过
    const paintKeys = () => { const keys = require('./composer-enter-key'), mode = keys.readMode(window.localStorage);
      input.placeholder = keys.placeholderFor(mode, '问助理任何事，例如「把某个群今天的讨论整理成三点」');
      form.querySelector('.ca-send').title = mode === 'newline' ? '发送（Ctrl+Enter）' : '发送（Enter）'; };
    paintKeys(); input.addEventListener('focus', paintKeys);
    input.addEventListener('keydown', e => { if (require('./composer-enter-key').isSendKey(e, require('./composer-enter-key').readMode(window.localStorage)) && !e.isComposing) { e.preventDefault(); void send(input.value); } });
  }
  function place() {
    if (!page || page.hidden) return;
    // 底边按底栏高度算（同云端页）：以前按会话区算，从「规则」切过来时会话区被规则页藏着，量出来高度是 0，页面被压成一条、和规则页叠在一起（2026-10-19 用户）。
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    const top = bar ? bar.getBoundingClientRect().bottom : 0;
    const bottom = footer ? footer.getBoundingClientRect().height : 0;
    Object.assign(page.style, { left: left + 'px', top: top + 'px', bottom: Math.max(0, bottom) + 'px' });
    if (data) applyFold();
  }

  // ---- 页头连接状态点 ----
  // 每一路一行：{ name, color: ok|warn|run|'', text, action }。悬停状态点看全部，点某一行去对应设置。
  function statusRows() {
    const d = data, auth = d.auth || {}, phone = d.phone || {}, p = phone.settings || {};
    const connection = connectionState(d), online = connection.kind === 'online';
    let wlView = null;
    try { wlView = require('../core/company-assistant/auth-keeper').welinkStatusView(d); } catch { wlView = null; }
    const coverages = [['会议', d.meetingCoverage], ['日程', d.calendarCoverage], ['邮件', d.mailCoverage]];
    const mailText = d.calendarNeedsSetup ? '未接入' : coverages.map(([name, c]) => name + ({ complete: '已查', partial: '未取全', failed: '失败', off: '已关' }[c?.status] || '待查')).join(' · ');
    const loginText = wlView
      ? (wlView.kind === 'online' ? `${wlView.label}${auth.lastRenewAt ? ' · 上次续期 ' + clock(auth.lastRenewAt) : ''}` : wlView.label)
      : (online ? (auth.lastRenewAt ? '已连接 · 自动续期，上次 ' + clock(auth.lastRenewAt) : '已连接 · 自动维护登录') : connection.title);
    const bot = phone.bot || {}, privateChat = phone.transport === 'bot';
    const phoneText = privateChat
      ? !p.enabled ? '私聊助理已暂停' : !bot.hasCred ? '请先绑定机器人'
        : phone.channel === 'group-fallback' ? '私聊助理离线，临时使用专用群'
          : bot.phase !== 'ready' ? bot.lastError || '正在连接 WeLink 机器人'
            : phone.lastError || '已接通 · 私聊「' + (bot.name || '助手') + '」'
      : !p.groupId ? '未接通（可在设置·手机里接通）' : phone.lastError ? phone.lastError : !p.enabled ? '已暂停' : '已开启 · ' + (p.groupName || '群 ' + p.groupId.slice(-6));
    const phoneWarn = phone.lastError || (privateChat && p.enabled && (!bot.hasCred || bot.lastError || phone.channel === 'group-fallback'));
    const phoneReady = p.enabled && (privateChat ? bot.hasCred && bot.phase === 'ready' : !!p.groupId);
    const rows = [
      { name: 'WeLink', color: auth.state === 'renewing' ? 'run' : online ? 'ok' : 'warn', text: loginText, action: d.cliFound && auth.state === 'needs-scan' ? 'login' : d.cliFound && auth.state === 'account-mismatch' ? 'login-clean' : d.cliFound && !online && auth.state !== 'renewing' ? 'login' : 'settings-tab:welink' },
      { name: '邮件日历', color: d.calendarNeedsSetup || coverages.some(([, c]) => c?.status === 'failed') ? 'warn' : coverages.every(([, c]) => c?.status === 'complete' || c?.status === 'off') ? 'ok' : '', text: mailText, action: 'settings-tab:welink' },
      { name: '手机对话', color: phoneWarn ? 'warn' : phoneReady ? 'ok' : '', text: phoneText, action: 'settings-tab:phone' },
    ];
    const tools = toolsRow();
    if (tools) rows.push(tools);
    return rows;
  }
  // 会话工具（v3.1.1）：助理会话里查、管其他会话的 hub_sessions 接没接上。
  let toolsTimer = null;
  function toolsRow() {
    const t = data.tools;
    clearTimeout(toolsTimer);
    if (!t || t.state === 'ready') return null;
    // 「正在接通」到期（会话起来满 90 秒）时重新取一次状态，到点翻成「未接上」。
    if (t.state === 'starting' && t.checkAt) toolsTimer = setTimeout(() => { void load().catch(() => {}); }, Math.max(1000, t.checkAt - (data.now || Date.now()) + 500));
    return { name: '会话工具', color: { linked: 'ok', starting: 'run', missing: 'warn' }[t.state] || '', text: t.label || ({ linked: '已接上', starting: '正在接通', missing: '没接上' }[t.state] || t.state), action: t.state === 'missing' ? 'reopen-session' : 'open-session' };
  }
  function status() {
    const rows = statusRows();
    const overall = rows.some(r => r.color === 'warn') ? 'warn' : rows.some(r => r.color === 'run') ? 'run' : rows[0].color === 'ok' ? 'ok' : '';
    const label = { warn: '有问题', run: '正在连接', ok: '已连接' }[overall] || '未连接';
    return `<span class="ca-status" tabindex="0" aria-label="连接状态：${label}"><i class="ca-conn-dot ${overall}"></i><span>${label}</span>
      <span class="ca-status-tip" role="tooltip">${rows.map(r => `<button type="button" class="ca-status-row" data-ca="${r.action}" title="${esc(r.name + ' · ' + r.text)}"><i class="ca-conn-dot ${r.color}"></i><b>${esc(r.name)}</b><span>${esc(r.text)}</span></button>`).join('')}</span></span>`;
  }
  // 页头下的提示条：只在有问题时出现，每个问题一行并附处理按钮（补填邮箱、会话工具告警都只在这里出现）。
  function alerts() {
    const d = data, out = [];
    const connection = connectionState(d);
    const btn = (actionName, label, primary) => `<button type="button" class="ca-btn small${primary ? ' primary' : ''}" data-ca="${actionName}">${esc(label)}</button>`;
    if (connection.kind !== 'online' && !onboardingShown()) {
      const isLogin = !connection.verifying && ['login', 'unknown'].includes(connection.kind);
      const title = connection.kind === 'missing' ? 'WeLink 没装命令行工具' : connection.kind === 'renewing' ? 'WeLink 续期中' : isLogin ? 'WeLink 要登录' : connection.title;
      const actHtml = isLogin ? btn(connection.action === 'login-clean' ? 'login-clean' : 'login', '去登录', true)
        : (connection.action ? btn(connection.action, connection.label, true) : '') + (connection.alt ? btn(connection.alt, connection.altLabel) : '');
      out.push([title, connection.detail, actHtml]);
    }
    if (connection.kind === 'online' && d.calendarNeedsSetup) {
      const auto = d.mailSetup || {};
      const why = auto.reason === 'no-email' ? 'WeLink 账号信息里没读到你的邮箱，需要补填一次。' : auto.email ? `用 ${auto.email} 自动配置没成功${auto.output ? '（' + auto.output + '）' : ''}。` : '还没接入。';
      out.push(['邮件和日历暂不可用', why, `<div class="ca-row"><input type="email" data-ca-email placeholder="填写公司邮箱" value="${esc(auto.email || d.settings?.email || '')}">${btn('configure-mail', '保存并配置', true)}<span class="ca-note" data-ca-mail-msg></span></div>`]);
    }
    const failed = [['会议', d.meetingCoverage], ['日程', d.calendarCoverage], ['邮件', d.mailCoverage]].filter(([, c]) => c?.status === 'failed').map(([n]) => n);
    if (connection.kind === 'online' && !d.calendarNeedsSetup && failed.length) out.push([failed.join('、') + '查询失败', '已取到的内容照常显示，可以稍后刷新。', btn('refresh', '刷新')]);
    const t = d.tools;
    if (t?.state === 'missing') out.push(['会话工具没接上', (t.label || '') + (t.reason ? '。原因：' + t.reason : ''), btn('reopen-session', '重开助理会话')]);
    const phone = d.phone || {};
    if (phone.lastError && phone.settings?.enabled) out.push(['手机对话出错', phone.lastError, btn('settings-tab:phone', '去设置')]);
    return out.map(([title, detail, button]) => `<div class="ca-alert-row"><span class="ca-alert-mark">⚠</span><b>${esc(title)}</b><span class="ca-alert-text">${esc(detail)}</span>${button}</div>`).join('');
  }

  // welink-cli 没找到时（2026-10-19）：后台在全盘找就显示进度；找完还没有就给「再找一次」「手动选择…」。
  const CLI_STAGE = { path: '看系统路径', npm: '问 npm 全局目录', disk: '在各个硬盘里找' };
  function cliChip(d) {
    const s = d.cliSearch || {};
    if (s.state === 'searching') return `<span class="ca-chip run">正在查找 welink-cli…${CLI_STAGE[s.stage] ? '（' + CLI_STAGE[s.stage] + '）' : ''}</span>`;
    const inst = d.cliInstall || {};
    // r59：统一进度条（内部 npm 源不报字节，用动态条 + 当前步骤 + 来源）。
    if (['checking', 'downloading', 'verifying'].includes(inst.phase)) return `<div class="ca-dlp" style="flex:1 1 100%;min-width:240px">${require('./download-progress-view').html({ phase: inst.phase, message: inst.message || '正在安装 welink-cli…', sourceName: '公司内部 npm 源' }, { title: '安装 welink-cli' })}</div>`;
    const installBtn = d.cliInstallAvailable ? `<button type="button" class="ca-btn small primary" data-ca="install-cli">${inst.phase === 'error' ? '重试安装' : '一键安装'}</button>` : '';
    return `<span class="ca-chip bad">${inst.phase === 'error' ? esc(inst.error || '安装未完成') : s.state === 'error' ? '查找未完成' : '尚未检测到 welink-cli'}</span>${installBtn}<button type="button" class="ca-btn small" data-ca="find-cli">再找一次</button><button type="button" class="ca-btn small" data-ca="pick-cli">手动选择…</button>`;
  }
  function installGuide() {
    return `<details class="ca-install-guide"><summary>还没安装？查看安装步骤</summary><ol><li>在公司电脑连接公司网络，按内部 WeLink CLI 文档安装 <code>@welink/welink-cli</code>。已有 Node.js / npm 且配置好公司指定的软件源时，安装命令为：<pre>npm install -g @welink/welink-cli</pre>版本、软件源和权限要求以内部安装文档为准。</li><li>如果拿到的是公司分发的安装包，先完成安装，再点“手动选择…”选择 <code>welink-cli.exe</code> 或 <code>welink-cli.cmd</code>。</li><li>安装后点“已安装，重新检测”，确认连接后按提示扫码登录。邮件和日历可随后配置。</li></ol><p class="ca-note">${data.cliInstallAvailable ? '一键安装不需要这些步骤；只有一键安装失败时才需要手动操作。' : '这里提供操作说明；这个版本不提供一键安装。'}</p></details>`;
  }
  // 首次接入引导：还没连上 WeLink 或还没取过数据时出现在对话区开头（连上并取过数后消失）。
  function onboardingShown() { const c = connectionState(data); return !(c.kind === 'online' && data.refreshedAt); }
  function onboarding() {
    if (!onboardingShown()) return '';
    const c = connectionState(data), ready = c.kind === 'online';
    return `<article class="ca-onboarding" data-connection="${c.kind}"><h2>${esc(ready ? '正在获取今天的工作信息' : c.title)}</h2><p>${esc(c.detail)}</p><div class="ca-onboarding-steps" aria-label="接入进度"><span>${data.cliFound ? '✓' : '1'} 安装工具</span><span>${ready ? '✓' : '2'} 确认登录</span><span>${ready && data.refreshedAt ? '✓' : '3'} 获取工作信息</span></div>${c.action ? `<button type="button" class="ca-btn primary" data-ca="${c.action}">${esc(c.label)}</button>` : ''}${c.alt ? `<button type="button" class="ca-btn" data-ca="${c.alt}">${esc(c.altLabel)}</button>` : ''}${!data.cliFound ? '<button type="button" class="ca-btn" data-ca="pick-cli">手动选择…</button>' + installGuide() : ''}<p class="ca-note">${codeagentPref.detectedInstalled() === false && !data.answerRoute && !data.interfaceRoute ? (freeModelOffered() ? '提问要先接通一条模型线路：一键领免费模型最快，也可以登录 CodeAgent。' : '提问要先接通一条模型线路：登录 CodeAgent，或配好部门 API key（任选其一）。') : data.interfaceRoute?.source === 'gateway' && codeagentPref.detectedInstalled() === false ? '已配好部门 API key：接通前也可以直接提问，讨论已有的材料。' : '接通前也可以直接提问，讨论已有的材料。'}${codeagentPref.detectedInstalled() === false && !data.answerRoute && !data.interfaceRoute ? (freeModelOffered() ? '<button type="button" class="ca-btn small primary" data-hub-err-act="known:use-free-model">用免费模型（w3 一键领取）</button><button type="button" class="ca-btn small" data-hub-err-act="known:codeagent-oneclick">安装并登录 CodeAgent</button>' : '<button type="button" class="ca-btn small primary" data-hub-err-act="known:codeagent-oneclick">安装并登录 CodeAgent</button><button type="button" class="ca-btn small" data-hub-err-act="known:open-company-api">配部门 API key</button>') : ''}</p>${!ready && ['missing', 'login', 'unknown'].includes(c.kind) && window.HubErrorCard ? window.HubErrorCard.assistHtml({ area: 'welink', title: c.title, symptom: c.detail, details: [c.title, c.detail, data.cliSearch?.error].filter(Boolean).join(' · ') }) : ''}</article>`;
  }
  // 扫码安全说明（2026-11-19，回应「扫码登录有信息安全顾虑」）：扫码授权的是什么、凭据存哪、怎么撤销。依据黄区真机 welink-cli 1.0.20。
  // 扫码面板和设置页各记各的展开状态：设置页默认收起，免得把下面的内容挤出一屏。
  const safetyOpen = { panel: false, settings: false };
  function loginSafetyNote(where = 'panel') {
    return `<details class="ca-login-safety" data-where="${where}"${safetyOpen[where] ? ' open' : ''}><summary>扫码授权的是什么？数据存在哪？怎么撤销？</summary><ul>
      <li><b>授权给谁：</b>这台电脑上的 welink-cli（WeLink 官方命令行工具 @welink/welink-cli）。扫码等于在手机 WeLink 上确认「允许这台电脑上的 welink-cli 以我的身份使用 WeLink」，和新电脑扫码登录 WeLink 桌面端是同一类确认。Hub 目前只接了扫码这一种登录方式。</li>
      <li><b>Hub 用它做什么：</b>助理只调用查询类命令（消息、会议、日程、邮件、通讯录）；发消息只在你自己开启的功能里、发给你选定的群，或你在页面上点了「发送」的那一条。Hub 不读取、不保存、不上传登录令牌。</li>
      <li><b>数据存哪：</b>登录凭据由 welink-cli 存在本机 <code>%USERPROFILE%\\.welink-cli\\credentials.json</code>，新版按「这台电脑 + 你的 Windows 账号」加密。助理取到的工作信息存在本机的助理数据目录；你提问时，相关片段交给你在 Hub 里选的模型作答。</li>
      <li><b>怎么撤销：</b>在助理设置的「WeLink 登录」里点「退出 WeLink 登录」，Hub 运行 <code>welink-cli auth logout</code> 清掉本机凭据和 welink-cli 的配置，之后不再自动续期；重新登录后如果邮件、日历取不到，再点一次「配置邮件和日历」。</li>
      <li><b>同一时间只能一台：</b>WeLink 同一时间只能登录在一台电脑上；在别的电脑登录后，这台会掉线，回到这台再扫码即可。</li></ul></details>`;
  }
  function loginPanel() {
    const f = data.loginFlow;
    if (!f || f.state === 'ok') return '';
    const cliBtn = '<button type="button" class="ca-btn" data-ca="login-cli" title="开一个命令行窗口直接运行 welink-cli auth login">在命令行窗口里登录</button>';
    if (f.state === 'external') {
      if (data.login?.ok) return '';
      return `<div class="ca-login"><b>扫码登录 WeLink</b><p>已在命令行窗口里启动 WeLink 登录：在那个窗口用手机 WeLink 扫码，登录成功后点「重新检测」。</p><div class="ca-row"><button type="button" class="ca-btn" data-ca="close-panel">收起</button><button type="button" class="ca-btn primary" data-ca="refresh">重新检测</button>${cliBtn}</div>${loginSafetyNote()}</div>`;
    }
    if (f.state === 'verifying') {
      const v = require('./company-assistant-connection').verifyingText(f);
      return `<div class="ca-login" data-login-state="verifying"><b>${esc(v.title)}</b><p>${esc(v.detail)}</p><div class="ca-row"><button type="button" class="ca-btn" data-ca="close-panel">收起</button><button type="button" class="ca-btn primary" data-ca="refresh">重新检测</button><button type="button" class="ca-btn" data-ca="login-retry">重新扫码</button></div>${loginSafetyNote()}</div>`;
    }
    // 2026-10-22 v3.1.1：真机二维码是字符画，主进程转成 SVG（kind:'blocks'）按原尺寸显示，不缩放免得模块边缘发糊；
    // 登录网页（f.url）不是图片，只做下面那行「在浏览器打开」。
    const p = f.progress || {};
    const failed = f.state === 'failed' || p.phase === 'failed', scanned = !failed && p.phase === 'scanned';
    // 超时或失败后旧二维码已失效、扫码成功后也用不着了，都不再显示。
    let qr = '';
    if (failed || scanned) { /* 不显示 */ } else if (f.qr?.kind === 'blocks') qr = `<img class="ca-qr ca-qr-blocks" src="${esc(f.qr.value)}" width="${Number(f.qr.px) || ''}" height="${Number(f.qr.px) || ''}" alt="WeLink 登录二维码">`;
    else if (f.qr?.kind === 'data') qr = `<img class="ca-qr" src="${esc(f.qr.value)}" alt="WeLink 登录二维码">`;
    else if (f.qr?.kind === 'file') qr = `<img class="ca-qr" src="${esc('file:///' + f.qr.value.replace(/\\/g, '/'))}" alt="WeLink 登录二维码">`;
    // 2026-11-19：失败时按原因说人话（welink.loginDiagnosis：桌面端没开、登录在另一台电脑、网络、授权失效……）。命令原文不上面板，点求助或一键反馈时带上。
    const cause = failed ? f.cause : null;
    const reason = f.error || (p.phase === 'failed' ? '登录工具报错了，正在查原因…' : '');
    // 点了「扫码登录」、CLI 还没把二维码画出来：说明在要码，并给「重新获取」，不再显示一句「扫下面的二维码」而下面什么都没有。
    const noQrYet = f.state === 'waiting' && !failed && !scanned && !f.qr && !f.garbled && p.phase !== 'waiting';
    const state = failed ? (cause ? '<b>登录没成功：' + esc(cause.title) + '</b>' : '登录没成功：' + esc(reason || '原因没认出来')) : scanned ? '已扫码，正在登录…'
      : noQrYet ? '正在向 WeLink 服务器要二维码…一般几秒就出来。'
      // 字符画已经输出完（进入等待扫码）却没能还原成二维码：同样提示改用链接，下面附上原样输出备查。
      : { waiting: f.garbled || (!f.qr && p.phase === 'waiting') ? '二维码显示失败，请用下方链接。' : '用手机 WeLink 扫下面的二维码；扫完这里会自动刷新。', finished: '登录命令已结束，正在核对登录状态…', ok: '' }[f.state] || '';
    // 连不上公司代理：下一步按钮就放在这行提示旁边（打开 Windows 的代理设置页）。
    const proxyBtn = cause?.proxySettings ? ' <button type="button" class="ca-link" data-ca="open-proxy-settings">打开代理设置</button>' : '';
    const nextLine = cause ? `<p class="ca-login-next"><span>${esc(cause.next)}</span>${proxyBtn}</p>`
      : failed ? '<p class="ca-login-next">点「重新获取二维码」再试一次。WeLink 同一时间只能登录在一台电脑上：如果你的 WeLink 正登录在另一台电脑，先在这台电脑的 WeLink 桌面端登录本人账号再扫码。</p>' : '';
    const tickLine = f.state === 'waiting' && !failed && p.phase === 'waiting' ? `<p class="ca-qr-status">等待扫码 · ${Number(p.elapsed) || 0} 秒</p>` : '';
    const link = !scanned && !failed && /^https:\/\//i.test(f.url || '') ? `<p class="ca-qr-link">二维码扫不出来？<button type="button" class="ca-link" data-ca="open-login-url">在浏览器打开</button></p>` : '';
    // 认不出的输出原样给出来（排查用）；框还在流式输出（obtaining）、判成乱码或已结束时不贴。
    const raw = !f.qr && f.text && !f.garbled && !failed && !scanned && p.phase !== 'obtaining' ? `<pre class="ca-qr-text">${esc(f.text.slice(-3000))}</pre>` : '';
    const retry = cause?.action === 'relogin-clean' ? '<button type="button" class="ca-btn primary" data-ca="login-clean">清除并重新扫码</button>'
      : failed || (f.state === 'finished' && !scanned) ? '<button type="button" class="ca-btn primary" data-ca="login-retry">重新获取二维码</button>'
        : noQrYet ? '<button type="button" class="ca-btn" data-ca="login-retry">还没出来？重新获取</button>' : '';
    // 失败时写明用的是哪个 welink-cli、什么版本（2026-11-12：同事 cmd 里能登录、Hub 里不行，原因是 Hub 用着另一份旧版）。
    const which = failed && data.cliPath ? `<p class="ca-note" title="${esc(data.cliPath)}">Hub 用的是 welink-cli${data.cliVersion ? ' ' + esc(data.cliVersion) : ''}：${esc(data.cliPath)}；和命令行里不是同一个时，可在设置里切换。</p>` : '';
    const help = failed && window.HubErrorCard ? window.HubErrorCard.assistHtml({ area: 'welink', title: 'WeLink 扫码登录没成功', symptom: cause ? cause.title : reason || '', details: [cause?.title, cause?.line || (cause ? '' : reason), data.cliVersion ? 'welink-cli ' + data.cliVersion : ''].filter(Boolean).join(' · ') }) : '';
    return `<div class="ca-login" data-hub-err-hover><b>扫码登录 WeLink</b><p>${state}</p>${nextLine}${which}${qr}${tickLine}${link}${raw}<div class="ca-row"><button type="button" class="ca-btn" data-ca="close-panel">收起</button>${retry}${failed || noQrYet ? cliBtn : ''}${help}</div>${loginSafetyNote()}</div>`;
  }

  // ---- 右栏「今天」（原今日简报）----
  const SECTION_SHORT = { meetings: '会', awaiting: '回', commitments: '诺', groups: '群', mail: '邮' };
  const NOTICE_NAMES = { reminder: '重要提醒', digest: '定时汇总', brief: '简报', 'meeting-prep': '会前准备', 'awaiting-reply': '等你回复', 'commitment-due': '答应的事', overbooked: '会议太满', 'day-summary': '下班小结', keyword: '关注词' };
  // 会议节：已结束的置灰，下一场标「下一场」，正在开的标「进行中」。
  function meetingStates(items, now) {
    const next = items.filter(i => Number.isFinite(i.start) && i.start > now).sort((a, b) => a.start - b.start)[0];
    return new Map(items.map(i => [i, Number.isFinite(i.end) && i.end <= now ? 'past' : Number.isFinite(i.start) && i.start <= now && (!Number.isFinite(i.end) || i.end > now) ? 'live' : i === next ? 'next' : '']));
  }
  function briefLabelMap() {
    const map = new Map();
    for (const s of data.brief?.sections || []) for (const i of s.items || []) { if (i.source && i.sourceLabel) map.set(i.source, i.sourceLabel); }
    return map;
  }
  // 「立即入会」（2026-12-09）：有 HiMeeting 入会链接的会议行、会前准备卡显示；点下立即变「正在拉起 WeLink…」，主进程校验后交给 WeLink。
  const joinState = new Map(); // 链接 → 'opening' | 'opened' | 'failed'
  function joinHtml(url, meetingNo) {
    if (!url) return '';
    const st = joinState.get(url) || '';
    const label = st === 'opening' ? '正在拉起 WeLink…' : st === 'opened' ? '已交给 WeLink 入会' : st === 'failed' ? '重试入会' : '立即入会';
    const no = meetingNo ? String(meetingNo).replace(/^(\d{3})(\d{3})(\d+)$/, '$1 $2 $3') : '';
    return `<span class="ca-join"><button type="button" class="ca-join-btn${st ? ' ' + st : ''}" data-ca="join:${esc(url)}" title="用 WeLink 直接进这场会"${st === 'opening' ? ' disabled' : ''}>${label}</button>${no ? `<small>会议号 ${esc(no)}</small>` : ''}</span>`;
  }
  async function joinMeeting(url) {
    joinState.set(url, 'opening'); render();
    try {
      await call('open-meeting', { url });
      joinState.set(url, 'opened'); showMessage?.('已交给 WeLink 入会，稍等 WeLink 窗口弹出');
      setTimeout(() => { if (joinState.get(url) === 'opened') { joinState.delete(url); if (data) render(); } }, 5000);
    } catch (error) { joinState.set(url, 'failed'); throw error; }
  }
  // 待回复 AI 复核（2026-11-16）：工作日 9/13/19 点由助理 CodeAgent 判断「等你回复」里哪些真的要回
  let awaitingUndo = null, awaitingUndoTimer = null;
  function reviewLine() {
    const r = data.replyReview;
    if (!r) return '';
    const c = r.counts;
    // 2026-12-11：AI 复核是可选增强。这台电脑没有可用的模型接口时，说清「现在按规则判断」，不当成出错，按钮写「再试一次」（配好接口后能马上重试）。
    // 2026-12-12：设置里关掉只是不再定时跑——「立即复核」照常给，已有的结论照常显示。
    const off = r.enabled === false;
    const noModel = !r.running && !!r.skipped && (!r.at || r.skipped.at > r.at) && (!off || r.skipped.slot === 'manual'); // 关着时只认本人刚点的那次
    const stamp = r.at ? `AI 复核 ${clock(r.at)}${c ? `：该回 ${c.reply} · 可能要回 ${c.maybe} · 不用回 ${c.no}` : ''}${off ? '（定时复核已关闭）' : ''}` : '';
    // 跳过的原因不是「没有接口」（接口超时、排队已满）时照实说，不让人以为这台电脑没有模型
    const what = r.running ? 'AI 正在复核等你回复…'
      : noModel ? (r.skipped.noModel === false && r.skipped.reason ? `按规则判断 · 这一轮 AI 复核没调通（${r.skipped.reason}），${off ? '可稍后再试' : '下一轮再试'}` : off ? '按规则判断 · 没有可用的模型接口，这次没复核' : '按规则判断 · AI 复核可选，有模型接口后自动启用')
      : stamp || (off ? '按规则判断 · 定时 AI 复核已关闭' : `AI 每个工作日 ${(r.hours || []).join('/')} 点复核`);
    const err = !noModel && r.error ? `（上次没成功：${esc(r.error)}）` : '';
    // 提醒准不准的事后统计（2026-12-11）：放在悬停说明里，不占版面
    const st = r.stats, base = off ? '谁在等你回复由规则判断，不依赖模型；定时 AI 复核已在助理设置的「提醒」里关闭，可随时点「立即复核」手动跑一次'
      : noModel ? '谁在等你回复由规则判断，不依赖模型；AI 复核是可选增强，在助理设置的「提醒」里开关' : 'AI 复核等你回复：只看规则拿不准的会话，判断哪些真的要回';
    const tip = `${base}${st && st.pushed ? `｜近 ${st.days} 天提醒你回复 ${st.pushed} 条，其中 ${st.replied} 条你随后回了` : ''}`;
    return `<span class="ca-review-line" title="${esc(tip)}">${esc(what)}${err}</span>${r.running ? '' : `<button type="button" class="ca-link quiet" data-ca="review-now">${noModel ? '再试一次' : '立即复核'}</button>`}`;
  }
  // ---- D5 来源折叠（2026-12-10 用户定稿）：一句小结 + 现在/今天/稍后三组卡片 + 底部 4 个 Tab ----
  const TD = require('./company-assistant-today');
  // tab：当前 Tab；exp/expPage：总览里展开的组和它的页码；more：来源 Tab 里展开的小节；k：放不下时逐级少露几条（fitToday 自动调，内容和窗口没变就沿用）；focus：跳转后高亮的那一条。
  const todayUi = { tab: 'all', exp: null, expPage: 0, more: null, k: 0, sig: '', pastOpen: false, doneOpen: false, lowOpen: false, noteHidden: '', focus: null, draft: '' };
  const OV_LIMS = [{ now: 4, today: 4, later: 3 }, { now: 4, today: 3, later: 2 }, { now: 3, today: 3, later: 2 }, { now: 3, today: 2, later: 1 }, { now: 2, today: 2, later: 1 }, { now: 2, today: 1, later: 1 }];
  const busyBtn = new Set();   // 点了还没回来的按钮（data-ca 值）：先变「…中」，回来再按结果重画
  function todayModel() {
    const now = data.now || Date.now();
    return TD.buildToday(data, now, { clock, day: data.brief?.day || data.day || dayOf(now), meetingWhen });
  }
  function d5Acts(r) {
    const b = (ca, label, title, cls = '') => { const busy = busyBtn.has(ca); return `<button type="button" class="${cls}" data-ca="${esc(ca)}" title="${esc(title)}"${busy ? ' disabled' : ''}>${esc(busy ? label + '…' : label)}</button>`; };
    if (r.src === 'reminder') {
      const rid = r.notice?.detail?.reminderId;
      // 系统提醒（会前准备、等你回复、关注词、汇总、下班小结等）没有桌宠提醒 id：给「知道了」关掉它（#894）。
      return rid ? `<span class="ca-d5-chips">${b('rem-done:' + rid, r.notice?.chips?.[0]?.label || '完成', '标为完成', 'pri')}${b('rem-snooze:' + rid, '10 分钟后', '10 分钟后再提醒')}</span>`
        : r.notice?.id ? `<span class="ca-d5-chips">${b('notice-off:' + r.notice.id, '知道了', '关掉这条提醒，今天不再显示')}</span>` : '';
    }
    if (r.src === 'todo') return r.done ? `<span class="ca-d5-acts">${b('todo-reopen:' + r.id, '恢复', '放回待办')}</span>` : `<span class="ca-d5-acts">${b('todo-done:' + r.id, '完成', '勾掉这条待办', 'pri')}</span>`;
    if (!r.id || r.src === 'portal') return '';
    return `<span class="ca-d5-acts">${b('ask-about:' + r.id, '问助理', '把这件事填进输入框问助理')}${r.canDone ? b('done:' + r.id, '处理了', '点了以后不再出现在今天里') : ''}</span>`;
  }
  function d5Row(r, inTab) {
    const day = data.brief?.day || data.day || dayOf(Date.now());
    const n = r.notice;
    // 悬停看全文：标题和次要信息在窄栏里会省略，提醒的正文（哪两场会重叠、下班小结内容）也放进悬停说明。
    const full = [r.title, r.sub, n?.text && n.text !== r.title ? n.text : ''].filter(Boolean).join('\n');
    const main = !inTab ? `data-ca="d5go:${esc(r.tab)}|${esc(r.id)}" title="${esc(full + '\n点一下在「' + (TD.TABS.find(t => t.key === r.tab)?.label || '') + '」里查看')}"`
      : r.src === 'todo' ? `title="${esc(full)}"` : r.src === 'reminder' ? (n?.detail?.source ? `data-ca="source:${esc(n.detail.source)}" title="${esc(full + '\n点一下查看出处')}"` : `title="${esc(full)}"`)
        : `data-ca="source:${esc(r.id)}" data-source-day="${esc(day)}" title="${esc(full + '\n点一下查看出处')}"`;
    const em = r.state === 'live' || r.overdue || r.timer || (r.src === 'todo' && r.urg === 'now');
    const prep = inTab && r.item?.preparation ? `<small class="ca-d5-prep">会前准备：${esc(r.item.preparation)}</small>` : '';
    const join = inTab && r.src === 'meetings' && r.canDone && r.item?.joinUrl ? `<div class="ca-ti-joinrow">${joinHtml(r.item.joinUrl, r.item.meetingNo)}</div>`
      : inTab && n?.kind === 'meeting-prep' && n.detail?.joinUrl ? `<div class="ca-ti-joinrow">${joinHtml(n.detail.joinUrl, n.detail.meetingNo)}</div>`
        : inTab && n?.kind === 'digest' ? require('./company-assistant-digest').digestList(n, esc) : '';
    const merged = inTab && r.item?.merged ? ` · ${esc(r.item.mergedLabel || 'WeLink + 日历')}` : '';
    const tag = r.state === 'next' ? '<em class="ca-d5-tag">下一场</em>' : '';
    const wrap = inTab && ['awaiting', 'groups', 'mail', 'commitments'].includes(r.src) ? ' wrap' : '';
    return `<div class="ca-d5-row tone-${r.tone}${r.state === 'cancelled' ? ' cxl' : ''}${r.state === 'past' || r.done || r.low ? ' dim' : ''}" data-row="${esc(r.id)}">
      <span class="ca-d5-ic" aria-hidden="true">${TD.ICON[r.src] || ''}</span>
      <div class="ca-d5-col"><button type="button" class="ca-d5-main" ${main}><span class="ca-d5-l1"><span class="ca-d5-ti${wrap}">${esc(r.title)}</span>${tag}</span>${r.sub || merged ? `<small>${esc(r.sub)}${merged}</small>` : ''}${prep}</button>${r.src === 'reminder' ? d5Acts(r) : ''}${join}</div>
      <span class="ca-d5-tm${em ? ' em' : ''}">${esc(r.time || '')}</span>${r.src === 'reminder' ? '' : d5Acts(r)}</div>`;
  }
  function d5Agg(a) {
    return `<div class="ca-d5-row agg tone-${a.tone}"><span class="ca-d5-ic" aria-hidden="true">${TD.ICON[a.src] || ''}</span>
      <div class="ca-d5-col"><button type="button" class="ca-d5-main" data-ca="d5tab:${esc(a.tab)}" title="${esc(a.rows.map(r => '· ' + r.title).join('\n') + '\n点一下在「' + (TD.TABS.find(t => t.key === a.tab)?.label || '') + '」里逐条看')}"><span class="ca-d5-ti">${esc(a.title)}</span><small>${esc(a.sub)}</small></button></div>
      <span class="ca-d5-tm">${esc(a.time || '')}</span><span class="ca-d5-chev" aria-hidden="true">${TD.ICON.chev}</span></div>`;
  }
  const pager = (key, page, pages) => (pages > 1 ? `<span class="ca-d5-pg"><button type="button" data-ca="${key}:-1"${page ? '' : ' disabled'} aria-label="上一页">‹</button>${page + 1}/${pages}<button type="button" data-ca="${key}:1"${page < pages - 1 ? '' : ' disabled'} aria-label="下一页">›</button></span>` : '');
  function d5Overview(m, lim) {
    const exp = todayUi.exp && m.groups.find(g => g.key === todayUi.exp && g.items.length);
    const html = m.groups.map(g => {
      if (!g.items.length) return '';
      const icon = `<span class="ca-d5-gi" aria-hidden="true">${TD.ICON[g.key === 'now' ? 'now' : g.key === 'today' ? 'meetings' : 'later']}</span>`;
      if (exp && g.key !== exp.key) return `<button type="button" class="ca-d5-card mini g-${g.key}" data-ca="d5exp:${g.key}">${icon}<b>${g.label}</b><em>${g.items.length}</em><span>展开 ›</span></button>`;
      const folded = TD.foldGroup(g.items, g.key);
      const count = `<em>${g.items.length}${folded.length < g.items.length ? ` 项 · ${folded.length} 行` : ''}</em>`;
      if (exp) {
        // 展开的组：其他组收成一行，这一组逐页看全（每页按可用高度），不再有「还有 N 项」。
        const size = Math.max(3, 10 - todayUi.k), pages = Math.ceil(folded.length / size), page = Math.min(todayUi.expPage, pages - 1);
        return `<section class="ca-d5-card g-${g.key}"><h3>${icon}${g.label}${count}${pager('d5exppg', page, pages)}<button type="button" class="ca-link quiet" data-ca="d5exp:">收起</button></h3>
          ${folded.slice(page * size, page * size + size).map(f => (f.kind === 'agg' ? d5Agg(f) : d5Row(f.row, false))).join('')}</section>`;
      }
      // 进行中、已逾期、到点的提醒固定露出，不收进「还有 N 条」。
      const pinned = folded.filter(f => f.kind === 'row' && (f.row.state === 'live' || f.row.overdue || f.row.timer));
      const n = Math.max(pinned.length, lim[g.key]);
      const shown = [...pinned, ...folded.filter(f => !pinned.includes(f))].slice(0, n).sort((a, b) => folded.indexOf(a) - folded.indexOf(b));
      const rest = folded.length - shown.length;
      const unit = folded.some(f => f.kind === 'agg') ? '项' : '条';
      return `<section class="ca-d5-card g-${g.key}"><h3>${icon}${g.label}${count}</h3>
        ${shown.map(f => (f.kind === 'agg' ? d5Agg(f) : d5Row(f.row, false))).join('')}
        ${rest > 0 ? `<button type="button" class="ca-d5-more" data-ca="d5exp:${g.key}">还有 ${rest} ${unit} ›</button>` : ''}</section>`;
    }).join('');
    const low = m.low ? `<p class="ca-d5-lowline">另有 ${m.low} 条低优先已收起<button type="button" class="ca-link quiet" data-ca="d5low">去看</button></p>` : '';
    return html ? html + low : '';
  }
  function d5Sec(key, title, rows, size, extra = '', lead = '') {
    if (!rows.length && !lead) return '';
    const all = todayUi.more === key, n = all ? rows.length : Math.max(1, size - todayUi.k);
    const focusIn = todayUi.focus && rows.findIndex(r => r.id === todayUi.focus);
    const shown = all || !(focusIn >= n) ? rows.slice(0, all ? rows.length : n) : rows.slice(0, n - 1).concat(rows[focusIn]);
    return `<section class="ca-d5-card sec" data-section="${esc(key)}"><h3>${esc(title)}<em>${rows.length}</em>${extra}</h3>${lead}${shown.map(r => d5Row(r, true)).join('')}
      ${rows.length > shown.length ? `<button type="button" class="ca-d5-more" data-ca="d5more:${esc(key)}">还有 ${rows.length - shown.length} 条 ›</button>` : all && rows.length > size ? `<button type="button" class="ca-d5-more" data-ca="d5more:">收起</button>` : ''}</section>`;
  }
  const d5Fold = (key, open, label, rows) => (rows.length ? `<section class="ca-d5-card sec fold"><button type="button" class="ca-d5-fold${open ? ' on' : ''}" data-ca="d5fold:${key}">${TD.ICON.chev}<span>${esc(label)} ${rows.length}</span></button>${open ? rows.map(r => d5Row(r, true)).join('') : ''}</section>` : '');
  // 「等你回复」全部处理了之后 10 秒内的撤销条：在哪个 Tab 都看得见（栏底一行，消息 Tab 顶部再放一条）。
  const undoLine = () => (awaitingUndo ? `<span class="ca-review-line">「等你回复」已处理 ${awaitingUndo.length} 条</span><button type="button" class="ca-link quiet" data-ca="awaiting-undo">撤销</button>` : '');
  // 门户待办组：读取失败时组首一行写原因和下一步按钮（重试、免密登录、登录 w3、缺域名就地填）；读取中显示进度；总览不放这些。
  // 门户功能开着时这个组一直在（0 条、今天还没生成简报也在），「刷新」一直点得到（审查 P1-3）。
  function portalSec(rows) {
    const { head, line } = PT.portalStatus(w3ui, esc);
    const empty = w3ui.st && !rows.length && !line ? '<div class="ca-w3-line" data-w3-state="empty">暂无门户待办</div>' : '';
    return d5Sec('portal', '门户待办', rows, line ? 1 : 2, head, line || empty);
  }
  // 收集来源关掉时（2026-12-11）：「今天」栏对应 Tab 顶部写「已关」并给一键打开；点下立刻变「打开中…」。
  function sourceOffLine(key) {
    const s = data.settings || {};
    if (key === 'meetings' ? s.collectMeetings !== false : s.collectGroups !== false) return '';
    const ca = 'collect-on:' + key, busy = busyBtn.has(ca);
    const text = key === 'meetings' ? '会议收集已关：不读取 WeLink 会议和日程，也不出会前准备卡。' : '群聊收集已关：不读取任何群消息，私聊、邮件和手机对话照常。';
    return `<p class="ca-today-empty" data-slot="source-off-${key}">${esc(text)}<button type="button" class="ca-btn small" data-ca="${ca}"${busy ? ' disabled' : ''}>${busy ? '打开中…' : key === 'meetings' ? '打开会议收集' : '打开群聊收集'}</button></p>`;
  }
  function d5Tab(m) {
    const of = src => m.open.filter(r => r.src === src && !r.low);
    const focusLow = todayUi.focus && m.open.some(r => r.low && r.id === todayUi.focus);
    if (todayUi.tab === 'msg') {
      return sourceOffLine('groups') + (awaitingUndo ? `<p class="ca-d5-undoline">${undoLine()}</p>` : '')
        + d5Sec('awaiting', '等你回复', of('awaiting'), 4, of('awaiting').length ? `<button type="button" class="ca-link quiet ca-d5-hact" data-ca="awaiting-done" title="这一栏全部标为处理了；10 秒内可撤销"${busyBtn.has('awaiting-done') ? ' disabled' : ''}>${busyBtn.has('awaiting-done') ? '处理中…' : '全部处理了'}</button>` : '')
        + (data.settings?.collectGroups === false ? '' : d5Sec('groups', '群里和你相关', of('groups'), 3)) + d5Sec('mail', '重要邮件', of('mail'), 3)
        + d5Fold('low', todayUi.lowOpen || focusLow, '像是已说完 / 可能要回', m.open.filter(r => r.low));
    }
    if (todayUi.tab === 'mtg') {
      if (sourceOffLine('meetings')) return sourceOffLine('meetings');
      const ms = m.rows.filter(r => r.src === 'meetings');
      const past = ms.filter(r => r.state === 'past' || r.state === 'cancelled');
      const focusPast = todayUi.focus && past.some(r => r.id === todayUi.focus);
      return d5Sec('meetings', '接下来', ms.filter(r => !past.includes(r)), 6) + d5Fold('past', todayUi.pastOpen || focusPast, '已结束 / 已取消', past);
    }
    if (todayUi.tab === 'todo') {
      // 输入框的字不写进 HTML（value 由 fitToday 回填）：打字不让整栏重画，定时刷新也不抢走焦点。
      const add = data.todos ? `<div class="ca-d5-add"><span aria-hidden="true">${TD.ICON.plus}</span><input type="text" data-slot="todo-input" maxlength="80" placeholder="记一条待办，回车保存" title="可以写时间，例如「明天 9 点 交周报」" aria-label="新建待办"><button type="button" class="ca-link quiet" data-ca="todo-add"${busyBtn.has('todo-add') ? ' disabled' : ''}>${busyBtn.has('todo-add') ? '添加中…' : '添加'}</button></div>` : '';
      return add + d5Sec('reminder', '提醒', of('reminder'), 3) + d5Sec('todo', '我的待办', of('todo'), 4) + d5Sec('commitments', '答应过的事', of('commitments'), 3) + portalSec(of('portal'))
        + d5Fold('done', todayUi.doneOpen, '今天已完成', m.doneTodos);
    }
    return '';
  }
  function todayHtml() {
    const d = data, b = d.brief, now = d.now || Date.now();
    // 没有简报（还没生成、WeLink 离线）时提醒和我的待办照常显示：模型不依赖简报。
    const m = todayModel();
    const hasBrief = !!(b && b.by !== 'none');
    if (isFolded()) {
      const c = m.counts, nowN = m.groups[0].items.length;
      const badge = (label, n, title, hot) => (n ? `<span class="ca-today-badge${hot ? ' hot' : ''}" title="${esc(title)} ${n} 条">${label} ${n}</span>` : '');
      return `<button type="button" class="ca-fold-btn" data-ca="today-fold" title="展开今天" aria-label="展开今天" aria-expanded="false">${ICON.unfold}</button><button type="button" class="ca-today-vt" data-ca="today-fold" title="展开今天">今天</button>`
        + badge('急', nowN, '现在要处理', true) + badge('会', c.mtg, '会议') + badge('消', c.msg, '消息') + badge('办', c.todo, '待办');
    }
    const { up } = todayStatus(d, clock);
    const head = `<div class="ca-today-hd"><h2>今天 · ${dayTitle(d.day || dayOf(now))}</h2>
        <button type="button" class="ca-fold-btn" data-ca="refresh" title="刷新数据" aria-label="刷新数据"${d.refreshing ? ' disabled' : ''}>${ICON.refresh}</button>
        <button type="button" class="ca-fold-btn" data-ca="today-fold" title="收起" aria-label="收起今天" aria-expanded="true">${ICON.fold}</button></div>
      <div class="ca-today-up">${esc(up)}${b?.organizing ? ' · <span class="ca-today-ai">AI 正在挑重点</span>' : ''}</div>`;
    // 一句小结只在总览顶部（来源 Tab 让出这一行给列表）。
    const sum = hasBrief && todayUi.tab === 'all' ? `<p class="ca-d5-sum">${esc(m.summary)}</p>` : '';
    // 简报批注（AI 没整理完、改用规则清单的原因等）：一条可关闭的提示，关了这一条就不再挂着。
    const note = b?.note && b.by !== 'none' && !b.organizing && todayUi.noteHidden !== b.note ? `<p class="ca-today-note" data-slot="brief-note"><span>${esc(b.note)}</span><button type="button" class="ca-fold-btn" data-ca="d5note-x" title="关闭这条提示" aria-label="关闭这条提示">×</button></p>` : '';
    const lead = !b ? noBriefHtml({ running: briefRunning }) : b.by === 'none' ? `<p class="ca-today-empty">${esc(b.note || '今天暂时没有可整理的信息。')}</p>` : '';
    let body = todayUi.tab === 'all' ? d5Overview(m, OV_LIMS[Math.min(todayUi.k, OV_LIMS.length - 1)]) : d5Tab(m);
    if (!body && hasBrief && todayUi.tab === 'all') body = `<p class="ca-today-empty">${esc(todayStatus(data, clock).empty || '今天没有需要你处理的事。')}</p>`;
    const regenBusy = briefRunning ? ' disabled' : '';
    const foot = hasBrief || awaitingUndo ? `<div class="ca-today-foot">${hasBrief ? `<button type="button" class="ca-link quiet" data-ca="brief-now" title="按最新数据重新整理今天"${regenBusy}>${briefRunning ? '正在整理…' : '重新整理'}</button>` : ''}${awaitingUndo ? undoLine() : reviewLine()}</div>` : '';
    const showTabs = hasBrief || m.open.length || data.todos;
    const tabs = showTabs ? `<nav class="ca-d5-tabs" role="tablist" aria-label="今天的分类">${TD.TABS.map(t => `<button type="button" role="tab" class="${todayUi.tab === t.key ? 'on' : ''}" aria-selected="${todayUi.tab === t.key}" data-ca="d5tab:${t.key}"><span class="ca-d5-ti-ic">${TD.ICON[t.key === 'all' ? 'all' : t.key === 'msg' ? 'awaiting' : t.key === 'mtg' ? 'meetings' : 'todo']}${t.key !== 'all' && m.counts[t.key] ? `<i>${m.counts[t.key]}</i>` : ''}</span>${t.label}</button>`).join('')}</nav>` : '';
    return `${head}${sum}${note}<div class="ca-d5-body" data-tab="${todayUi.tab}">${lead}${body}</div>${foot}${tabs}`;
  }
  // 一屏放下：内容超出可用高度时，逐级少露几条（每组 4→3→2…），实在放不下才出滚动条。
  // Tab、展开状态、条数、窗口高度都没变时沿用上次的档位：定时刷新拼出同样的 HTML，setHtml 直接跳过，不重写 DOM、不抢焦点。
  function fitToday(setHtml) {
    const slot = page.querySelector('[data-slot="today"]');
    const active = document.activeElement, typing = active?.matches?.('[data-slot="todo-input"], [data-w3-domain]') && slot.contains(active);
    const typingDomain = typing && active.matches('[data-w3-domain]');
    const sel = typing ? [active.selectionStart, active.selectionEnd] : null;
    // 翻页不进签名：同一展开组各页共用同一档每页条数，翻页不跳项。
    const sig = [todayUi.tab, todayUi.exp, todayUi.more, todayUi.pastOpen, todayUi.doneOpen, todayUi.lowOpen, window.innerHeight, isFolded(), (data.brief?.sections || []).map(s => s.items?.length).join(','), (data.notices || []).length, (data.todos?.today || []).length, !!awaitingUndo, w3ui.busy?.kind || '', w3ui.st?.syncStep || '', w3ui.st?.lastResult?.at || '', w3ui.st?.lastResult?.ok, !!w3ui.st, w3ui.domainErr, (data.portalItems || []).length].join('|');
    if (sig !== todayUi.sig) { todayUi.sig = sig; todayUi.k = 0; }
    for (; todayUi.k < 6; todayUi.k++) {
      setHtml('today', todayHtml());
      const body = slot.querySelector('.ca-d5-body');
      if (!body || isFolded() || body.clientHeight === 0 || body.scrollHeight <= body.clientHeight + 1) break;
    }
    if (todayUi.k >= 6) todayUi.k = 5;
    const domainBox = slot.querySelector('[data-w3-domain]');
    if (domainBox && domainBox.value !== w3ui.draft) domainBox.value = w3ui.draft;
    const input = typingDomain ? domainBox : slot.querySelector('[data-slot="todo-input"]');
    if (input && !typingDomain && input.value !== todayUi.draft) input.value = todayUi.draft;
    if (typing && input && document.activeElement !== input) { input.focus(); try { input.setSelectionRange(sel[0], sel[1]); } catch { /* 光标位置回不去不影响输入 */ } }
    if (todayUi.focus) {
      const row = [...slot.querySelectorAll('[data-row]')].find(e => e.dataset.row === todayUi.focus);
      todayUi.focus = null;
      if (row) { row.classList.add('focus'); row.scrollIntoView({ block: 'nearest' }); setTimeout(() => row.classList.remove('focus'), 2500); }
    }
  }
  let folded = null;
  const isFolded = () => folded ?? todayFolded(window.localStorage, window.innerWidth);
  function applyFold() { page.querySelector('[data-slot="split"]').classList.toggle('fold', isFolded()); }

  // ---- 左栏对话（卡片视图样式）----
  function labelFor(item) {
    const own = sourceLabels(item.sources), brief = briefLabelMap();
    return id => own[id] || (String(id).startsWith('olm:') && outlookUi().mailLabelOf(item, id)) || brief.get(id) || '出处';
  }
  function coverageLine(c, id) {
    if (!c) return '';
    const open = openCoverage.has(id);
    const link = c.details.length ? `<button type="button" class="ca-cov-link" data-ca="cov:${esc(id)}" aria-expanded="${open}">${open ? '收起' : '查询范围'}</button>` : '';
    const line = c.ok === null ? '' : c.ok ? `<span><span class="ca-cov-ok">✓</span> 已查 ${esc(c.line)}</span>` : `<span>⚠ ${esc(c.line)}</span>`;
    return `<div class="ca-cov${c.ok === false ? ' warn' : ''}">${line}${link}</div>${open && c.details.length ? `<div class="ca-covd">${c.details.map(x => `<div>${esc(x)}</div>`).join('')}</div>` : ''}`;
  }
  function welinkDraftCardHtml(d) {
    const id = esc(d.id), isGroup = d.targetType === 'group';
    const editable = d.status === 'pending' || d.status === 'partial';
    const textLocked = !editable || Boolean(d.sendProgress?.textSent) || d.sending;
    const textVal = draftEdits.has(d.id) && !textLocked ? draftEdits.get(d.id) : (d.text || '');
    const ackChecked = !!draftGroupAck.get(d.id);
    const statusMap = { pending: ['待确认发送', ''], partial: ['部分已发，待重试', 'warn'], sent: ['已发送', 'ok'], recalled: ['已撤回', ''], cancelled: ['已取消', ''] };
    const [stLabel, stTone] = statusMap[d.status] || [d.status, ''];
    const atts = Array.isArray(d.attachments) ? d.attachments : [];
    const attRows = atts.map(att => {
      const thumb = att.previewDataUrl
        ? `<button type="button" class="ca-wld-thumb" data-ca="wld-zoom:${id}:${esc(att.id)}" title="点击放大预览"><img src="${esc(att.previewDataUrl)}" alt="${esc(att.name)}"></button>`
        : `<span class="ca-wld-ico" aria-hidden="true">${att.kind === 'image' ? '图' : '文'}</span>`;
      const modeBtn = editable && !att.sent && !d.sending
        ? (att.kind === 'image'
          ? `<button type="button" class="ca-link" data-ca="wld-kind:${id}:${esc(att.id)}:file">改按文件发</button>`
          : (att.canSwitchToImage ? `<button type="button" class="ca-link" data-ca="wld-kind:${id}:${esc(att.id)}:image">改按图片发</button>` : ''))
        : '';
      const warn = att.warning ? `<div class="ca-wld-warn">${esc(att.warning)}${att.overImageSoftLimit && att.kind === 'image' && editable && !att.sent && !d.sending ? ` <button type="button" class="ca-btn small" data-ca="wld-kind:${id}:${esc(att.id)}:file">改按文件发送</button>` : ''}</div>` : '';
      const err = att.error ? `<div class="ca-wld-err">发送失败：${esc(att.error)}</div>` : '';
      return `<div class="ca-wld-att${att.sent ? ' sent' : ''}">${thumb}<div class="ca-wld-ameta"><div class="ca-wld-aname" title="${esc(att.name)}"><b>${esc(att.name)}</b><span class="ca-chip">${att.kind === 'image' ? '按图片发' : '按文件发'}</span><span class="ca-chip">${esc(att.originLabel || '本机选择')}</span><span class="ca-note">${esc(att.sizeText || '')}</span>${att.sent ? '<span class="ca-chip ok">已发送 ✓</span>' : ''}</div>${warn}${err}<div class="ca-wld-aacts"><button type="button" class="ca-link" data-ca="wld-open:${id}:${esc(att.id)}">打开所在位置</button>${modeBtn}${editable && !att.sent && !d.sending ? `<button type="button" class="ca-link danger" data-ca="wld-del:${id}:${esc(att.id)}">移除</button>` : ''}</div></div></div>`;
    }).join('');
    const rejHtml = (d.rejectedAttachments || []).length
      ? `<div class="ca-wld-warn">以下文件未自动附带：${d.rejectedAttachments.map(r => `${esc(r.name)}（${esc(r.reason)}）`).join('；')}。如确需发送本机文件，请点下方「添加图片/文件」手动选择。</div>`
      : '';
    const oneboxNote = atts.length ? '<p class="ca-note ca-wld-onebox">图片和文件将先上传到你的 WeLink 云盘个人空间并生成查看链接，与文字分条按序发出。</p>' : '';
    const groupAckHtml = editable && isGroup
      ? `<label class="ca-wld-ack"><input type="checkbox" data-wld-ack="${id}" ${ackChecked ? 'checked' : ''} ${d.sending ? 'disabled' : ''}><span>我已确认群名「${esc(d.targetName)}」与收件范围，同意发到此群</span></label>`
      : '';
    const stepLine = d.sending && d.sendStep?.label ? `<p class="ca-note ca-wld-step">${esc(d.sendStep.label)}</p>` : '';
    const errLine = !d.sending && d.lastError ? `<p class="ca-wld-err">${esc(d.lastError)}</p>` : '';
    const sendBtnText = d.sending ? (d.sendStep?.label || '正在发送…') : d.status === 'partial' ? '仅重试未发附件' : '确认发送';
    const sendDisabled = d.sending || (isGroup && !ackChecked);
    const foot = editable
      ? `<div class="ca-wld-foot"><button type="button" class="ca-btn small primary" data-ca="wld-send:${id}" data-wld-sending="${d.sending ? '1' : '0'}" ${sendDisabled ? 'disabled' : ''}>${esc(sendBtnText)}</button><button type="button" class="ca-btn small" data-ca="wld-pick:${id}" ${d.sending || atts.length >= 5 ? 'disabled' : ''}>添加图片/文件${atts.length ? ` (${atts.length}/5)` : ''}</button>${d.status === 'partial' && d.canRecall ? `<button type="button" class="ca-btn small" data-ca="wld-recall:${id}" ${d.sending ? 'disabled' : ''}>撤回已发</button>` : ''}<button type="button" class="ca-btn small" data-ca="wld-cancel:${id}" ${d.sending ? 'disabled' : ''}>取消发送</button></div>`
      : d.status === 'sent'
        ? `<div class="ca-wld-foot"><span class="ca-note">已于 ${esc(when(d.sentAt))} 发出${atts.length ? `（含 ${atts.length} 个附件）` : ''}</span>${d.canRecall ? `<button type="button" class="ca-btn small" data-ca="wld-recall:${id}">撤回</button>` : ''}</div>`
        : '';
    return `<div class="ca-wld-card ${esc(d.status)}" data-wld-id="${id}">
      <div class="ca-wld-head"><span class="ca-chip ${isGroup ? 'warn' : ''}">${isGroup ? '群聊' : '私聊'}</span><b>${esc(d.targetName)}</b><span class="ca-note">${esc(d.targetId)}</span><span class="ca-chip ${stTone} ca-wld-st">${esc(stLabel)}</span></div>
      ${editable || textVal ? `<textarea class="ca-wld-ta" rows="3" data-wld-text="${id}" placeholder="输入或修改要发送的文字（仅有附件时可留空）"${textLocked ? ' readonly' : ''}>${esc(textVal)}</textarea>` : ''}
      ${rejHtml}${atts.length ? `<div class="ca-wld-atts">${attRows}</div>` : ''}${oneboxNote}${groupAckHtml}${stepLine}${errLine}${foot}
    </div>`;
  }
  function welinkDraftsHtml(chatId, seenIds) {
    const all = Array.isArray(data?.welinkDrafts) ? data.welinkDrafts : [];
    const matched = all.filter(d => d && d.chatId === chatId && d.status !== 'cancelled');
    for (const d of matched) seenIds?.add(d.id);
    return matched.map(welinkDraftCardHtml).join('');
  }
  function orphanWelinkDraftsHtml(seenIds) {
    const all = Array.isArray(data?.welinkDrafts) ? data.welinkDrafts : [];
    const orphans = all.filter(d => d && !seenIds.has(d.id) && (d.status === 'pending' || d.status === 'partial'));
    if (!orphans.length) return '';
    return `<div class="ca-wld-orphans">${orphans.map(welinkDraftCardHtml).join('')}</div>`;
  }
  function draftPreviewDialogHtml() {
    if (!draftImgPreview) return '';
    return `<div class="ca-wld-mask" data-ca="wld-zoom-close"><div class="ca-wld-modal" role="dialog" aria-label="图片预览"><div class="ca-wld-mhead"><b>${esc(draftImgPreview.name)}</b><span class="ca-note">${esc(draftImgPreview.sizeText || '')}</span><button type="button" class="ca-btn small" data-ca="wld-zoom-close">关闭</button></div><div class="ca-wld-mbody"><img src="${esc(draftImgPreview.src)}" alt="${esc(draftImgPreview.name)}"></div></div></div>`;
  }
  function chatList() {
    const list = visibleChat(data.chat);
    const seenDrafts = new Set();
    const renderDrafts = (cid) => (typeof welinkDraftsHtml === 'function' ? welinkDraftsHtml(cid, seenDrafts) : '');
    const renderOrphans = () => (typeof orphanWelinkDraftsHtml === 'function' ? orphanWelinkDraftsHtml(seenDrafts) : '');
    const renderPreview = () => (typeof draftPreviewDialogHtml === 'function' ? draftPreviewDialogHtml() : '');
    if (!list.length) {
      const orphans = renderOrphans();
      if (orphans) return orphans + renderPreview();
      return onboardingShown() ? '' : '<p class="ca-empty-chat">还没有提问。下面输入框可以直接问，或点一个常用问题；右边「今天」里的事项悬停后也能直接问助理。</p>';
    }
    let lastDay = '';
    const html = list.map(c => {
      const labelOf = labelFor(c), id = c.id || '';
      const day = c.askedAt ? dayOf(c.askedAt) : '';
      const divider = day && day !== lastDay && lastDay ? `<div class="ca-day-divider"><span>${dayTitle(day).split(' ')[0]}</span></div>` : '';
      lastDay = day || lastDay;
      const words = [...String(c.q || '')].length;
      const user = `<div class="ca-turn user" data-chat-id="${esc(id)}"><span class="ca-turn-avatar av-user"><img src="${USER_AVATAR_SRC}" alt=""></span><div class="ca-turn-content">
          <div class="ca-turn-head"><b class="ca-turn-who">我</b>${c.via === 'phone' ? '<span class="ca-turn-tag">手机</span>' : ''}${c.askedAt ? `<time>${when(c.askedAt)}</time>` : ''}<span>${words} 字</span></div>
          <div class="ca-bubble">${tagSources(body(c.q, true), labelOf)}</div></div></div>`;
      let answer, meta;
      if (c.state === 'done') {
        const { body: text, coverage } = answerCoverage(c);
        const pptLinks = (c.pptResults || []).map(p => `<div class="ca-ppt-reference"><span>${esc(p.name)} · 第 ${esc(p.page)} 页</span><button type="button" class="ca-link" data-ca="ppt-open:${esc(p.id)}">打开到第 ${esc(p.page)} 页</button></div>`).join('');
        answer = `<div class="ca-answer">${tagSources(body(text, false), labelOf)}</div>${renderDrafts(id)}${pptLinks}${c.mailCards?.length ? outlookUi().mailCardsHtml(c, esc) : ''}${coverageLine(coverage, id)}${reminderCard(c)}${runtimeLine(c)}${data.outlookMail === true ? outlookUi().draftFootHtml(c, esc, true) : ''}`;
        // 先判了没答上、后来会话里补出回答的（core/company-assistant/service.js collectLateAnswers）：注明是后台稍后答完补回的。
        meta = `${c.lateAnswer ? `<span class="ca-late-answer" title="${esc(c.lateAnswer.failedWith ? '先前提示：' + c.lateAnswer.failedWith : '')}">后台稍后答完，已补回</span>` : ''}${c.answeredAt ? `<time>${when(c.answeredAt)}</time>` : ''}${c.answeredAt && (c.startedAt || c.askedAt) ? `<span>用时 ${secondsText(c.answeredAt - (c.startedAt || c.askedAt))}${c.startedAt && c.answeringAt ? `（准备 ${secondsText(c.answeringAt - c.startedAt)} · 回答 ${secondsText(c.answeredAt - c.answeringAt)}）` : ''}</span>` : ''}`;
      } else if (c.state === 'error') {
        // 部门 API key（网关）报错另给「打开网关设置 / 换个模型」（core/assistant-gateway-route.js 的 actions），不套 CodeAgent 修复卡。
        const why = c.stopped ? esc(c.error || '已停止这一问') : `没答上：${esc(c.error || '原因未知')}`; // 关助理停下的写明原因（R66）
        answer = `<div class="ca-turn-error${c.stopped ? ' is-stopped' : ''}"><span>${why}</span>${c.providerRepair ? c.providerRepair.canUseManual ? `<button type="button" class="ca-btn small" data-ca="repair-provider:${esc(id)}">改用手动会话在用的供应商</button>` : '<button type="button" class="ca-btn small" data-ca="settings-tab:model">选择模型与供应商</button>' : ''}${(c.gatewayError?.actions || []).includes('gateway-settings') ? '<button type="button" class="ca-btn small" data-ca="gateway-settings">打开网关设置</button>' : ''}${(c.gatewayError?.actions || []).includes('model') ? '<button type="button" class="ca-btn small" data-ca="gateway-model">换个模型</button>' : ''}${c.handoffConfirm ? `<button type="button" class="ca-btn small" data-ca="handoff:${esc(id)}">确认后交给${esc(c.handoffConfirm.label || '会话')}</button>` : ''}<button type="button" class="ca-btn small" data-ca="retry:${esc(id)}">重问</button>${c.stopped ? '' : backstage.backstageLinkHtml({ sessionId: data.session?.id || '', from: 'assistant' })}</div>${!c.stopped && !c.gatewayError && window.HubErrorCard ? window.HubErrorCard.knownHtml({ area: 'codeagent', title: c.error || '助理没答上', details: c.error || '' }) : ''}`;
        answer += runtimeLine(c);
        meta = c.askedAt ? `<time>${when(c.askedAt)}</time>` : '';
      } else {
        // 三段：排队 → CodeAgent 准备中（开会话、送入问题，通常 10–20 秒）→ 正在查（问题已送进去）。
        const guide = c.state === 'running' && c.guide?.kinds?.length ? `按「${c.guide.kinds.join('、')}」作答${c.guide.items ? ` · 已备好材料 ${c.guide.items} 条` : ''} · 正在写…` : '';
        const phase = waitPhase(c);
        const from = phase.from;
        const since = from ? `<span>${phase.verb} <span data-since="${Number(from)}">${secondsText(Date.now() - from)}</span>${phase.hint && !noEngine() ? `<span class="ca-wait-hint">（${phase.hint}）</span>` : ''}</span>` : '';
        const label = guide && phase.label === '正在查…' ? esc(guide) : phase.label;
        // 审计 A3-17：等着的问题可以停下（只结束这一问，其他队列照常）。
        answer = `${actionCard(c)}${renderDrafts(id)}<div class="ca-think"><span class="ca-dots"><i></i><i></i><i></i></span>${label}${c.toolStep ? `<span class="ca-wait-hint">（${esc(c.toolStep)}）</span>` : ''}${c.notReadySince != null && !c.answeringAt ? (noEngine() ? needsSetupHtml() : '<button type="button" class="ca-btn small" data-ca="open-session">打开助理会话</button>') : ''}<button type="button" class="ca-btn small ca-stop" data-ca="stop:${esc(id)}">停止这一问</button></div>`;
        meta = since;
      }
      const assistant = `<div class="ca-turn assistant${c.state === 'done' || c.state === 'error' ? '' : ' is-thinking'}"><span class="ca-turn-avatar"><img src="${ASSISTANT_AVATAR_SRC}" alt=""></span><div class="ca-turn-content">
          <div class="ca-turn-head"><b class="ca-turn-who">助理</b>${meta}</div>${answer}</div></div><div class="ca-turn-sep" aria-hidden="true"></div>`;
      return divider + user + assistant;
    }).join('');
    return html + renderOrphans() + renderPreview();
  }
  // 工具循环（接口 + 工具）里等确认的动作：读过外部材料后要建会话、发话、设提醒等，用户点「执行」才做。
  function actionCard(c) {
    const p = c.pendingAction;
    if (!p) return '';
    return `<div class="ca-turn-error ca-action-confirm"><span>助理要执行：${esc(p.text)}<br><small>${esc(p.reason || '')}</small></span><button type="button" class="ca-btn small" data-ca="action-ok:${esc(c.id)}:${esc(p.id)}">执行</button><button type="button" class="ca-btn small" data-ca="action-no:${esc(c.id)}:${esc(p.id)}">不执行</button></div>`;
  }
  // 没听清提醒时间：给时间框，用户填好再设；不默认马上提醒。
  function reminderCard(c) {
    const r = c.pendingReminder;
    if (!r) return '';
    return `<div class="ca-turn-error ca-remind-time"><span>没听清提醒时间，请改一下：「${esc(r.title || '提醒')}」</span><input type="datetime-local" class="ca-input" data-remind-at="${esc(c.id)}" aria-label="提醒时间"><button type="button" class="ca-btn small" data-ca="remind-at:${esc(c.id)}">设提醒</button><button type="button" class="ca-btn small" data-ca="remind-skip:${esc(c.id)}">不设了</button></div>`;
  }
  // 方式提示一行：改用了别的方式（已改用 X，原因 Y）、被拒绝的动作。
  function runtimeLine(c) {
    const parts = [];
    if (c.runtimeNotice) parts.push(esc(c.runtimeNotice) + (c.runtimeFeature ? ` <button type="button" class="ca-link" data-ca="revert-runtime:${esc(c.runtimeFeature)}">改回接口 + 工具</button>` : ''));
    if (c.reminderSet) parts.push(`已设提醒「${esc(c.reminderSet.title)}」：${esc(String(c.reminderSet.at).replace('T', ' ').slice(0, 16))}`);
    if (c.declinedAction) parts.push(`没有执行：${esc(c.declinedAction.text)}${c.declinedAction.why === 'timeout' ? '（5 分钟内没确认）' : ''}`);
    return parts.length ? `<div class="ca-cov"><span>${parts.join('；')}</span></div>` : '';
  }
  // 进行中的已用秒数每秒刷新（只改数字，不重画）。
  function tickElapsed() {
    if (!page || page.hidden) return;
    page.querySelectorAll('[data-since]').forEach(e => { e.textContent = secondsText(Date.now() - Number(e.dataset.since)); });
  }

  function render() {
    if (!page || !data) return;
    page.querySelector('[data-slot="conn"]').innerHTML = status();
    // 本机 Outlook 邮件（2026-12-10）：只在检测到经典版 Outlook 时显示「搜全量邮件」。
    const outlookBtn = page.querySelector('[data-slot="outlook-btn"]'); if (outlookBtn) outlookBtn.hidden = data.outlookMail !== true;
    // 跳转后台：助理当前（或最近一问）用的那个会话；还没问过就是灰点，点了就地说明。
    // 没装 CodeAgent 也没接 API：按钮写「需配置」（没有这个能力 ≠ 出故障）。
    const bsSlot = page.querySelector('[data-slot="backstage"]'), bsId = data.session?.id || '', bsSetup = noEngine();
    if (bsSlot && bsSlot.dataset.sid !== bsId + (bsSetup ? '|setup' : '')) { bsSlot.dataset.sid = bsId + (bsSetup ? '|setup' : ''); bsSlot.innerHTML = backstage.backstageButtonHtml({ sessionId: bsId, from: 'assistant', needsSetup: bsSetup }); }
    const panel = page.querySelector('[data-slot="panel"]');
    // 「收集与忽略」页签还是空状态（没取过数据），这次数据里有了最近会话：就地重画出勾选列表，保留已选模式与关键字草稿（Issue #2 / #3600）。
    if (panel && !panel.hidden && panel.dataset.kind === 'settings' && panel.dataset.tab === 'ignore' && !panel.querySelector('[data-slot="ignore-list"]') && ignoreCandidates().length) {
      if (ignoreDraft) {
        ignoreDraftRestore = {
          ...ignoreDraft,
          ignoreKeywords: panel.querySelector('[data-f="ignoreKeywords"]')?.value ?? ignoreDraft.ignoreKeywords,
          allowKeywords: panel.querySelector('[data-f="allowKeywords"]')?.value ?? ignoreDraft.allowKeywords,
        };
      }
      openSettings('ignore');
    }
    if (!panel.dataset.kind || panel.dataset.kind === 'login') {
      const html = window.__w3LoginPill?.openWelinkLogin ? '' : loginPanel();
      panel.innerHTML = html; panel.hidden = !html; panel.dataset.kind = html ? 'login' : '';
    }
    const querySlot = panel.querySelector('[data-slot="query-rows"]');
    if (querySlot) querySlot.innerHTML = querySnapshotRows(data);
    const queryTime = panel.querySelector('[data-slot="query-time"]');
    if (queryTime) queryTime.textContent = '最近一次取数（' + (data.refreshedAt ? when(data.refreshedAt) : '还没取过') + '）';
    // 内容没变就不重画；重画时保留折叠块（还有 N 条、查询范围）的展开状态。
    const setHtml = (slot, html) => {
      const el = page.querySelector(`[data-slot="${slot}"]`);
      if (el.dataset.html === html) return false;
      const opened = [...el.querySelectorAll('details')].map(d => d.open);
      el.innerHTML = html; el.dataset.html = html;
      el.querySelectorAll('details').forEach((d, i) => { if (opened[i]) d.open = true; });
      return true;
    };
    const alertHtml = alerts();
    setHtml('alert', alertHtml); page.querySelector('[data-slot="alert"]').hidden = !alertHtml;
    // 装了多个版本的 welink-cli（2026-11-07）：一行不打扰的提示，点开是版本选择器（renderer/tool-version-picker.js）。
    setHtml('tool-hint', toolPicker.hintHtml(data.cliChoice));
    applyFold();
    // 今天栏出错不连累整页：就地说原因（左边对话、输入框照常可用）。
    try { fitToday(setHtml); } catch (error) { console.error('[assistant-today]', error && error.stack || error); setHtml('today', `<p class="ca-today-empty">今天栏没能显示：${esc(error.message)}。</p><button type="button" class="ca-btn small" data-ca="refresh">刷新重试</button>`); }
    setHtml('onboarding', onboarding());
    // 新提问后滚到底（send 里做）；其余重绘保留滚动位置；正在编辑待审发送卡时不重写聊天气泡免丢光标。
    const scroll = page.querySelector('.ca-scroll'), top = scroll.scrollTop;
    const typingDraft = document.activeElement?.matches?.('[data-wld-text]') && page.contains(document.activeElement);
    const changed = typingDraft ? false : setHtml('chat', chatList());
    if (firstPaint) { scroll.scrollTop = scroll.scrollHeight; if (visibleChat(data.chat).length) firstPaint = false; } else if (changed) scroll.scrollTop = top;
    const customChipStart = data.chips.length - data.settings.chips.length;
    page.querySelector('[data-slot="chips"]').innerHTML = data.chips.map((c, i) => {
      const chip = `<button type="button" class="ca-chip-btn${c.custom ? ' custom' : ''}" data-ca="chip:${i}" title="${esc(c.text)}">${esc(c.label)}</button>`;
      return c.custom ? `<span class="ca-chip-wrap">${chip}<button type="button" class="ca-chip-del" data-ca="del-chip:${i - customChipStart}" title="删除常用：${esc(c.label)}" aria-label="删除常用：${esc(c.label)}">×</button></span>` : chip;
    }).join('') + '<button type="button" class="ca-chip-btn add" data-ca="save-chip" title="把输入框里的问题存成常用">＋ 存为常用</button>';
    const cs = composerState(data, { codeagentInstalled: codeagentPref.detectedInstalled(), freeModel: freeModelOffered() });
    const jobEl = page.querySelector('[data-slot="job"]');
    const jobHtml = `<i class="${cs.busy ? 'run' : cs.tone}"></i><span>${esc(cs.text)}</span>${cs.action ? `<button type="button" class="ca-btn small${cs.action === 'use-free-model' ? ' primary' : ''}" ${cs.action === 'use-free-model' ? 'data-hub-err-act="known:use-free-model"' : `data-ca="${esc(cs.action)}"`}>${esc(cs.label)}</button>` : ''}`;
    if (jobEl.dataset.html !== jobHtml) { jobEl.innerHTML = jobHtml; jobEl.dataset.html = jobHtml; }
    jobEl.dataset.tone = cs.tone;
    page.querySelectorAll('[data-ca="refresh"]').forEach(b => { b.disabled = !!data.refreshing; });
  }
  async function loadW3() {
    const on = window.__optionalFeatures?.get?.('w3');
    if (on && !on.on) { w3ui.st = null; return; }
    try { const st = await ipcRenderer.invoke('company-w3:status'); w3ui.st = st && st.ok !== false ? st : null; } catch { w3ui.st = null; }
    if (w3ui.st) { try { w3ui.w3 = await ipcRenderer.invoke('w3-login:status'); } catch { w3ui.w3 = null; } }
  }
  async function load() {
    const opening = initialBrief;
    // 收到托盘或最小化时不计入「在用」。
    data = await call('status', { page: !!page && !page.hidden && document.visibilityState === 'visible' });
    await loadW3().catch(() => {}); render(); syncW3Ticker();
    if (!opening?.waiting || opening !== initialBrief) return;
    if (data.brief || !data.cliFound || page.hidden || !gate.isOn()) { initialBrief = null; return; }
    if (data.auth?.state === 'unknown') return;
    if (connectionState(data).kind !== 'online') { initialBrief = null; return; }
    // 登录可能比打开助理晚到，用同一套状态通知补一次；最小化就等恢复后的状态。
    if (pageInUse()) void generateBrief(true).catch(error => showMessage?.('简报生成失败：' + error.message));
  }
  // 门户读取中：每秒更新「已用 N 秒」，不整栏重画。页面关着不计时（close() 会清掉）。
  function syncW3Ticker() {
    const busy = !!(page && !page.hidden && (w3ui.busy || w3ui.st?.syncing));
    if (busy && !w3Ticker) w3Ticker = setInterval(() => {
      page?.querySelectorAll('[data-w3-elapsed]').forEach(e => { e.textContent = `已用 ${Math.round((Date.now() - Number(e.dataset.w3Elapsed)) / 1000)} 秒`; });
    }, 1000);
    if (!busy && w3Ticker) { clearInterval(w3Ticker); w3Ticker = null; }
  }
  // 门户组的按钮：点下去立刻显示进行中，结束一定落到成功（刷新出数据）或失败（原因 + 下一步）。
  let w3ManualRun = null; // 点过「手动登录」的那一次等待（再点就换成新的一次）
  async function w3Action(what, button) {
    if (what === 'open') { if (w3ui.st?.url) await ipcRenderer.invoke('open-external-url', w3ui.st.url); return; }
    if (what === 'feedback') { window.__hubFeedback?.open?.({ view: PT.FEEDBACK_VIEW, description: PT.feedbackText(w3ui.st?.lastResult || {}) }); return; }
    if (what === 'w3login') {
      w3ui.w3 = { ...(w3ui.w3 || {}), state: 'logging-in' }; render();
      try { w3ui.w3 = await ipcRenderer.invoke('w3-login:login'); } catch { /* 结果以 w3-login:state 推送为准 */ }
      render(); return;
    }
    // 「手动登录」：和「登录 w3」同一条路（按钮转「正在登录 w3…」，结果走 w3-login:state 推送，登好后这里自动重读），只是改在默认浏览器里登。
    // 进度与终态走共用的 w3-manual-login：状态以推送 / 最新 status 为准，不用 IPC 旧回复覆盖（复审 Codex P0-1、P1-4）。
    if (what === 'w3manual') {
      w3ui.w3 = { ...(w3ui.w3 || {}), state: 'logging-in' }; render();
      w3ManualRun?.dispose();
      const run = w3ManualRun = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: text => showMessage?.(text), onDone: async (s, info) => {
        if (w3ManualRun === run) w3ManualRun = null;
        if (!info.synthetic && s) w3ui.w3 = s;
        else { try { w3ui.w3 = await ipcRenderer.invoke('w3-login:status'); } catch { /* 照旧 */ } }
        if (!info.ok) showMessage?.(`w3 没有登录上：${info.text}`);
        if (page && !page.hidden && data) render();
      } });
      return;
    }
    if (w3ui.busy) return;
    if (what === 'save-domain') {
      // 先校验再存：不合法就在输入框旁就地提示，不发起读取，已填的草稿留着改（后台会把不合法的值静默存成空）。
      const box = page.querySelector('[data-w3-domain]');
      const v = String(box?.value || w3ui.draft || '').trim();
      const chk = PT.checkDomain(v, { w3: box?.getAttribute('data-w3-domain') === 'w3' });
      if (chk.error) { w3ui.draft = v; w3ui.domainErr = chk.error; render(); page.querySelector('[data-w3-domain]')?.focus(); return; }
      const r = await ipcRenderer.invoke('company-w3:set-settings', { domain: chk.domain });
      if (r && r.ok === false) { w3ui.draft = v; w3ui.domainErr = '没保存上：' + (r.error || '原因未知'); render(); return; }
      if (r?.settings && !r.settings.domain) { w3ui.draft = v; w3ui.domainErr = '没保存上：后台没认这个域名，例如 corp.com'; render(); return; }
      w3ui.draft = ''; w3ui.domainErr = ''; what = 'sync';
    }
    if (what !== 'sync' && what !== 'relogin') return;
    w3ui.busy = { kind: what, at: Date.now() }; render(); syncW3Ticker();
    let r = null;
    try { r = await ipcRenderer.invoke(what === 'relogin' ? 'company-w3:login' : 'company-w3:sync'); } catch (e) { r = { ok: false, error: e.message }; }
    w3ui.busy = null;
    await loadW3().catch(() => {});
    try { data = await call('status'); } catch { /* 助理状态读不到时照旧用上一份 */ }
    render(); syncW3Ticker();
    const last = w3ui.st?.lastResult;
    if (last?.ok) showMessage?.(`门户已读取：待办 ${w3ui.st.todo?.length ?? 0} 条`);
    else showMessage?.('门户没读到：' + (last ? PT.failureOf(last, w3ui.w3).title : (r?.error || '原因未知')) + '，原因和下一步写在「待办」的门户组里');
  }

  async function send(text) {
    const q = String(text || '').trim();
    if (!q || sending) return;
    sending = true;
    try {
      await call('ask', { text: q });
      page.querySelector('[data-slot="form"] textarea').value = '';
      await load();
      const scroll = page.querySelector('.ca-scroll'); scroll.scrollTop = scroll.scrollHeight;
    } catch (error) { showMessage?.('没发出去：' + error.message); } finally { sending = false; }
  }

  // 点小标签：要补内容的（汇总某个群…）只填进输入框，其余直接发出。
  function useChip(c) {
    if (!c) return;
    const input = page.querySelector('[data-slot="form"] textarea');
    if (c.fill) { input.value = c.text; input.focus(); const at = c.text.indexOf('「」'); if (at >= 0) input.setSelectionRange(at + 1, at + 1); return; }
    return send(c.text);
  }
  // 「今天」条目悬停「问助理」：把「关于这件事：<内容> [出处]」填进输入框，光标停在末尾等你补一句要问什么（不替你直接发）。
  function askAbout(source) {
    const input = page.querySelector('[data-slot="form"] textarea');
    const item = (data.brief?.sections || []).flatMap(s => s.items || []).find(i => i.source === source);
    if (!item) return;
    if (input.value.trim()) { input.focus(); showMessage?.('输入框里已有草稿，请先处理后再问这件事。'); return; }
    input.value = `关于这件事：${item.text} [${source}]\n`;
    input.focus(); input.setSelectionRange(input.value.length, input.value.length);
  }
  // 桌宠（hub-pet，2026-10-16）：点桌宠或右键里的事项，在 window 上发 hub-pet:open-assistant，
  // detail = { source, action?, prompt?, noticeId?, sessionId? }。打开助理页；action 对上小标签就等于点那个标签，
  // 否则把 prompt 填进输入框（输入框里已有内容不覆盖）；noticeId 对应的提醒在「今天」栏里高亮并滚到眼前。
  async function fromPet(detail = {}) {
    // 设置只依赖助理状态。分身或桌宠跳过来时，简报仍照常生成，不让它挡住面板。
    await open({ backgroundBrief: !!detail.settingsTab });
    // 桌宠右键「桌宠设置…」「更多形象…」：直接打开设置的对应分页。助理没开时只揭开设置，不启动助理。
    if (detail.settingsTab) {
      if (gate && !gate.isOn()) { gate.peek(); await load().catch(() => {}); }
      openSettings(String(detail.settingsTab)); return;
    }
    // 桌宠右键「每日提醒…」（2026-12-04）：和设置一样，助理没开也能打开这个小面板（提醒由桌宠负责，不依赖助理）。
    if (detail.dailyReminders) {
      if (gate && !gate.isOn()) gate.peek();
      openDaily(); return;
    }
    // 一键反馈里点了「重新登录」（R32）：统一打开右上角登录状态面板；无胶囊时回退本地面板。
    if (detail.loginPanel) {
      if (window.__w3LoginPill?.openWelinkLogin) { void window.__w3LoginPill.openWelinkLogin({ focusOnly: true }); return; }
      if (gate && !gate.isOn()) gate.peek();
      const panel = page.querySelector('[data-slot="panel"]'); panel.dataset.kind = 'login';
      await load(); return;
    }
    const input = page.querySelector('[data-slot="form"] textarea');
    const chip = detail.action ? (data?.chips || []).find(c => c.action === detail.action) : null;
    if (chip && !(chip.fill && input.value.trim())) await useChip(chip);
    else if (detail.prompt && !input.value.trim()) { input.value = String(detail.prompt); input.focus(); }
    if (detail.noticeId) {
      if (String(detail.noticeId).startsWith('digest:') && !data.notices?.some(notice => notice.id === detail.noticeId)) {
        try { const result = await call('digest-notice', { id: detail.noticeId }); data.notices = [result.notice, ...(data.notices || [])]; render(); }
        catch (error) { showMessage?.(error.message); }
      }
      if (isFolded()) { folded = false; saveTodayFolded(window.localStorage, false); render(); }
      // D5：提醒都在「待办」Tab 的「提醒」小节里，切过去并高亮那一条（不在就停在总览）。
      const id = String(detail.noticeId);
      if (data?.notices?.some(n => n.id === id)) { todayUi.tab = 'todo'; todayUi.exp = null; todayUi.more = null; todayUi.focus = id; render(); }
    }
  }

  // 每日固定提醒的小面板（renderer/company-assistant-daily.js）：盖在助理页上的居中小卡，点灰底或 Esc 关闭。
  // 面板挂在 panel 下新建的子节点上（事件也绑在子节点），关掉或换成别的面板时随 innerHTML 清掉，不会残留到设置页。
  function openDaily() {
    const panel = page.querySelector('[data-slot="panel"]');
    panel.dataset.kind = 'daily'; panel.hidden = false; panel.innerHTML = '';
    const host = document.createElement('div'); host.className = 'cad-host'; panel.append(host);
    require('./company-assistant-daily').mountDailyPanel(host, { call, esc, showMessage, onClose: closePanel });
  }
  // 「✉️ 搜全量邮件」抽屉（renderer/company-assistant-outlook.js）：盖在助理页右侧，关掉时清空 DOM 与主进程里的结果。
  let outlookDrawer = null;
  function openOutlookDrawer() {
    const panel = page.querySelector('[data-slot="panel"]');
    panel.dataset.kind = 'outlook'; panel.hidden = false; panel.innerHTML = '';
    const host = document.createElement('div'); host.className = 'cao-host'; panel.append(host);
    outlookDrawer = outlookUi().mountOutlookDrawer(host, { call, esc, showMessage, onClose: () => { outlookDrawer = null; closePanel(); },
      sendToChat: text => { const input = page.querySelector('[data-slot="form"] textarea'); if (input.value.trim()) { input.value += '\n' + text; input.focus(); showMessage?.('输入框里已有内容，已把邮件追加在后面，确认后再发送'); return; } void send(text); } });
  }
  function closePanel() {
    if (outlookDrawer) { const d = outlookDrawer; outlookDrawer = null; d.close(); return; }
    const panel = page.querySelector('[data-slot="panel"]'), wasDaily = panel.dataset.kind === 'daily';
    panel.hidden = true; panel.innerHTML = ''; panel.dataset.kind = 'closed';
    // 助理没开时为每日提醒临时揭开的那一层，关掉面板后盖回去（数据没读过，不能露出空页面）。
    if (wasDaily && gate && !gate.isOn()) gate.render();
  }
  async function action(name, button) {
    const input = page.querySelector('[data-slot="form"] textarea');
    const [verb, arg] = name.split(/:(.*)/s);
    if (verb === 'chip') return useChip(data.chips[Number(arg)]);
    if (verb === 'w3p') return w3Action(arg, button);
    if (verb === 'save-chip') {
      const text = input.value.trim(); if (!text) { showMessage?.('先在输入框里写好要存的问题'); return; }
      const label = text.replace(/\s+/g, ' ').slice(0, 10);
      await call('set-settings', { chips: [...data.settings.chips, { label, text }] }); showMessage?.('已存为常用：' + label); await load(); return;
    }
    if (verb === 'del-chip') {
      const chip = data.settings.chips[Number(arg)]; if (!chip) return;
      await call('set-settings', { chips: data.settings.chips.filter(c => c !== chip) }); showMessage?.('已删除常用：' + chip.label); await load(); return;
    }
    if (verb === 'today-fold') { folded = !isFolded(); saveTodayFolded(window.localStorage, folded); render(); return; }
    // ---- D5 今天栏：切 Tab、总览跳到具体一条、组内展开、折叠块 ----
    if (verb === 'd5tab') { todayUi.tab = arg || 'all'; todayUi.exp = null; todayUi.more = null; render(); return; }
    if (verb === 'd5go') { const [tab, id] = String(arg).split(/\|(.*)/s); todayUi.tab = tab || 'all'; todayUi.exp = null; todayUi.more = null; todayUi.focus = id || null; render(); return; }
    if (verb === 'd5exp') { todayUi.exp = arg || null; todayUi.expPage = 0; render(); return; }
    if (verb === 'd5exppg') { todayUi.expPage = Math.max(0, todayUi.expPage + Number(arg || 0)); render(); return; }
    if (verb === 'd5low') { todayUi.tab = 'msg'; todayUi.exp = null; todayUi.more = null; todayUi.lowOpen = true; render(); return; }
    if (verb === 'd5more') { todayUi.more = arg || null; render(); return; }
    if (verb === 'd5fold') { const k = { past: 'pastOpen', done: 'doneOpen', low: 'lowOpen' }[arg]; if (k) todayUi[k] = !todayUi[k]; render(); return; }
    if (verb === 'd5note-x') { todayUi.noteHidden = data.brief?.note || ''; render(); return; }
    // 提醒的「完成 / 10 分钟后」、待办的完成与恢复、新建待办：点下先变「…中」，回来按结果重画；失败给原因（外层统一提示）。
    if (['rem-done', 'rem-snooze', 'todo-done', 'todo-reopen', 'todo-add'].includes(verb)) {
      const key = name;
      if (verb === 'todo-add' && !todayUi.draft.trim()) { page.querySelector('[data-slot="todo-input"]')?.focus(); showMessage?.('先写下要做的事，再回车'); return; }
      busyBtn.add(key); render();
      try {
        if (verb === 'rem-done') await call('reminder-done', { id: arg });
        else if (verb === 'rem-snooze') { await call('reminder-snooze', { id: arg, minutes: 10 }); showMessage?.('好的，10 分钟后再提醒'); }
        else if (verb === 'todo-done' || verb === 'todo-reopen') await call('todo-act', { type: verb === 'todo-done' ? 'done' : 'reopen', id: arg });
        else {
          const r = await call('todo-add', { text: todayUi.draft });
          todayUi.draft = ''; showMessage?.(r?.warn || '已记到「我的待办」');
        }
      } finally { busyBtn.delete(key); }
      await load();
      if (verb === 'todo-add') page.querySelector('[data-slot="todo-input"]')?.focus();
      return;
    }
    // 「今天」栏的「打开会议收集 / 打开群聊收集」：先存开关，再按用户优先取一次数，结束说清结果。
    if (verb === 'collect-on') {
      const key = arg === 'groups' ? 'collectGroups' : 'collectMeetings', label = arg === 'groups' ? '群聊收集' : '会议收集';
      busyBtn.add(name); render();
      try { await call('set-settings', { [key]: true }); }
      catch (error) { busyBtn.delete(name); render(); showMessage?.(label + '没打开：' + error.message); return; }
      busyBtn.delete(name); await load();
      showMessage?.(`已打开${label}，正在取数…`);
      try { data = await call('refresh'); render(); }
      catch (error) { showMessage?.(`已打开${label}；这次取数没完成：${error.message}，下一轮自动取数会补上`); return; }
      const after = connectionState(data);
      if (after.kind !== 'online') showMessage?.(`已打开${label}；WeLink 还没连上（${after.title}），连上后自动取数`);
      else if (data.refreshJoined) showMessage?.(`已打开${label}；后台这一轮取数还在进行，完成后自动更新`);
      else showMessage?.(`已打开${label}；` + (refreshNotice(data) || '数据已更新'));
      return;
    }
    if (verb === 'cov') { if (openCoverage.has(arg)) openCoverage.delete(arg); else openCoverage.add(arg); render(); return; }
    if (verb === 'ask-about') return askAbout(arg);
    if (verb === 'join') return joinMeeting(arg);
    // 决策 6-A（Codex P1-4）：缺 CodeAgent 时在本页就地一键安装（用 runOneClick 保持订阅到真正终态），
    // 装好后以 codeagentPref.refresh(ipcRenderer, { force: true }) 强制清缓存并重读页面状态，不再踢去启动中心。
    if (verb === 'install-codeagent') {
      const caMod = require('./codeagent-install-client');
      const client = caMod.sharedClient(ipcRenderer);
      installRun?.stop?.();
      button.disabled = true;
      const origLabel = button.textContent;
      button.textContent = '正在安装 CodeAgent…';
      showMessage?.('正在就地安装 CodeAgent，完成后即可直接向助理提问…');
      installRun = caMod.runOneClick(client, {
        onMessage: msg => showMessage?.(msg),
        onWaiting: msg => showMessage?.(msg),
        onSettled: async r => {
          installRun = null;
          try {
            if (r && r.phase === 'done') {
              await codeagentPref.refresh(ipcRenderer, { force: true }).catch(() => {});
              await load().catch(() => {});
              const pool = await ipcRenderer.invoke('codeagent-pool:list').catch(() => null);
              if (pool?.personal?.state !== 'ready') {
                showMessage?.('CodeAgent 已安装，请完成登录后即可向助理提问。');
                void ipcRenderer.invoke('codeagent-pool:personal-login').catch(() => {});
              } else {
                showMessage?.('CodeAgent 已安装就绪，现在可以直接向助理提问。');
              }
            } else if (r && r.phase === 'error') {
              showMessage?.('CodeAgent 安装没成功：' + (r.error || r.message || '请重试'));
              require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer }).showGuide();
            } else if (r?.message) {
              showMessage?.(r.message);
            }
          } finally {
            if (button.isConnected) { button.disabled = false; button.textContent = origLabel; }
            render();
          }
        },
      });
      return;
    }
    // 点了就有回应（2026-11-06）：先说在干什么；结束后一定给结论——没连上就说原因，以前登录没认出时什么提示都没有，看起来像没点上。
    if (verb === 'refresh') {
      button.disabled = true;
      showMessage?.(data.refreshing ? '后台这一轮先让路，马上按你这次取数（只补有变化和置顶的会话）…' : '正在检查 WeLink 登录并取数…');
      try { data = await call('refresh'); } catch (error) { button.disabled = false; showMessage?.('没完成：' + error.message); return; }
      render();
      const after = connectionState(data);
      if (after.kind !== 'online') { showMessage?.(`${after.title}${after.detail ? '：' + after.detail : ''}`); return; }
      if (data.refreshJoined) { button.disabled = !!data.refreshing; showMessage?.(`WeLink 已连接；后台这一轮取数${data.refreshSince ? '从 ' + clock(data.refreshSince) + ' 开始' : ''}还在进行（最多约 6 分钟），完成后自动更新`); return; }
      showMessage?.(refreshNotice(data) || 'WeLink 已连接，数据已更新');
      return;
    }
    if (verb === 'brief-now') { button.disabled = true; await generateBrief(); return; }
    if (verb === 'notice-off') { busyBtn.add(name); render(); try { await call('mark-done', { source: arg }); } finally { busyBtn.delete(name); } await load(); showMessage?.('已关掉这条提醒'); return; }
    if (verb === 'done') { busyBtn.add(name); render(); try { await call('mark-done', { source: arg }); } finally { busyBtn.delete(name); } await load(); showMessage?.('已标为处理了'); return; }
    if (verb === 'awaiting-done') {
      busyBtn.add('awaiting-done'); render();
      let r; try { r = await call('mark-awaiting-done'); } finally { busyBtn.delete('awaiting-done'); }
      awaitingUndo = r?.items?.length ? r.items : null;
      clearTimeout(awaitingUndoTimer); awaitingUndoTimer = setTimeout(() => { awaitingUndo = null; render(); }, 10000);
      await load(); return;
    }
    if (verb === 'awaiting-undo') {
      const list = awaitingUndo || []; awaitingUndo = null; clearTimeout(awaitingUndoTimer);
      if (list.length) await call('restore-awaiting', { items: list });
      await load(); return;
    }
    if (verb === 'review-now') {
      button.disabled = true;
      const r = await call('reply-review-now');
      if (r && r.started === false) showMessage?.('现在没法复核：' + (r.reason || '稍后再试'));
      else if (r && r.count === 0) showMessage?.('没有需要复核的等你回复');
      await load();
      // 点了之后仍是「跳过」：说清原因，不让按钮看起来没反应
      const rr = data.replyReview;
      if (r && r.started !== false && r.count !== 0 && rr && !rr.running && rr.skipped && (!rr.at || rr.skipped.at > rr.at)) showMessage?.('模型接口现在用不了，继续按规则判断' + (rr.skipped.reason ? '（' + rr.skipped.reason + '）' : ''));
      return;
    }
    if (verb === 'source' && String(arg).startsWith('w3:')) {
      // 门户页 2026-12-10 删除：门户待办只在这里显示，点出处直接在浏览器打开门户首页去处理。
      let url = '';
      try { url = String((await ipcRenderer.invoke('company-w3:status'))?.url || ''); } catch (_) {}
      if (url) await ipcRenderer.invoke('open-external-url', url);
      else showMessage?.('门户待办没有开启：到「选项 → 可选功能」打开「门户待办」后再点');
      return;
    }
    if (verb === 'source' && String(arg).startsWith('olm:')) {
      const chat = (data.chat || []).find(c => (c.mailCards || []).some(m => m.id === arg));
      if (!chat) { showMessage?.('这封邮件的出处卡已不在，请重新搜索'); return; }
      return outlookUi().cardAction('outlook-open', `${chat.id}|${arg}`, button, { chats: data.chat, call, showMessage });
    }
    if (verb === 'source') return openSource(arg, button.dataset.sourceDay);
    if (verb === 'outlook-drawer') { openOutlookDrawer(); return; }
    if (verb === 'outlook-open' || verb === 'outlook-extract' || verb === 'outlook-draft') return outlookUi().cardAction(verb, arg, button, { chats: data.chat, call, showMessage });
    if (verb === 'retry') { await call('retry-chat', { id: arg }); await load(); return; }
    // 「确认后交给会话」（C32）：点了立刻变「正在交给会话…」；失败时按钮回到可点的「重试交给会话」，原因由外层写进页内提示（复审 P1-1）。
    if (verb === 'handoff') {
      button.disabled = true; button.textContent = '正在交给会话…';
      try { await call('handoff-chat', { id: arg }); }
      catch (error) { button.disabled = false; button.textContent = '重试交给会话'; throw error; }
      await load(); return;
    }
    if (verb === 'remind-at' || verb === 'remind-skip') {
      const input = page.querySelector(`[data-remind-at="${CSS.escape(arg)}"]`);
      if (verb === 'remind-at' && !input?.value) { showMessage?.('先选一个提醒时间'); input?.focus(); return; }
      button.disabled = true; button.textContent = verb === 'remind-at' ? '设置中…' : '已取消';
      try { await call('remind-with-time', { chatId: arg, at: input?.value || '', cancel: verb === 'remind-skip' }); }
      catch (error) { showMessage?.(error.message); button.disabled = false; button.textContent = verb === 'remind-at' ? '设提醒' : '不设了'; return; }
      await load(); return;
    }
    if (verb === 'revert-runtime') {
      try { await call('revert-runtime', { feature: arg }); showMessage?.('已改回：下一问先用接口 + 工具'); } catch (error) { showMessage?.(error.message); }
      return;
    }
    if (verb === 'action-ok' || verb === 'action-no') {
      const [chatId, actionId] = String(arg).split(':');
      button.disabled = true; button.textContent = verb === 'action-ok' ? '执行中…' : '已取消';
      try { await call('confirm-action', { chatId, actionId, ok: verb === 'action-ok' }); }
      catch (error) { showMessage?.(error.message); }
      await load(); return;
    }
    if (verb === 'wld-zoom') {
      const [draftId, attId] = String(arg).split(':');
      const d = (data?.welinkDrafts || []).find(x => x.id === draftId);
      const att = (d?.attachments || []).find(x => x.id === attId);
      if (att?.previewDataUrl) { draftImgPreview = { src: att.previewDataUrl, name: att.name, sizeText: att.sizeText }; render(); }
      return;
    }
    if (verb === 'wld-zoom-close') {
      if (button.classList.contains('ca-wld-mask') && !button.isSameNode(document.activeElement) && button.querySelector('.ca-wld-modal')?.contains?.(window.event?.target)) return;
      draftImgPreview = null; render(); return;
    }
    if (verb === 'wld-pick') {
      button.disabled = true;
      try {
        const r = await call('welink-draft-pick-attachment', { draftId: arg });
        if (!r.canceled && Array.isArray(r.warnings) && r.warnings.length) showMessage?.(r.warnings[0]);
      } catch (error) { showMessage?.(error?.message || '添加附件失败'); }
      finally { await load(); }
      return;
    }
    if (verb === 'wld-del') {
      const [draftId, attachmentId] = String(arg).split(':');
      try { await call('welink-draft-remove-attachment', { draftId, attachmentId }); }
      catch (error) { showMessage?.(error?.message || '移除附件失败'); }
      await load(); return;
    }
    if (verb === 'wld-kind') {
      const [draftId, attachmentId, kind] = String(arg).split(':');
      try { await call('welink-draft-toggle-kind', { draftId, attachmentId, kind }); }
      catch (error) { showMessage?.(error?.message || '切换发送方式失败'); }
      await load(); return;
    }
    if (verb === 'wld-open') {
      const [draftId, attachmentId] = String(arg).split(':');
      try { await call('welink-draft-open-attachment', { draftId, attachmentId }); }
      catch (error) { showMessage?.(error?.message || '无法打开所在位置'); }
      return;
    }
    if (verb === 'wld-cancel') {
      try {
        await call('welink-draft-cancel', { draftId: arg });
        draftEdits.delete(arg); draftGroupAck.delete(arg);
      } catch (error) { showMessage?.(error?.message || '取消失败'); }
      await load(); return;
    }
    if (verb === 'wld-recall') {
      button.disabled = true; button.textContent = '撤回中…';
      try {
        const r = await ipcRenderer.invoke('company-assistant:welink-draft-recall', { draftId: arg });
        if (r?.ok) showMessage?.('已撤回');
        else showMessage?.(r?.warning || r?.error || '撤回未全部完成');
      } catch (error) { showMessage?.(error?.message || '撤回失败'); }
      finally { await load(); }
      return;
    }
    if (verb === 'wld-send') {
      const d = (data?.welinkDrafts || []).find(x => x.id === arg);
      const text = draftEdits.has(arg) ? draftEdits.get(arg) : (d?.text || '');
      const ackGroupRisk = d?.targetType === 'group' ? !!draftGroupAck.get(arg) : false;
      button.disabled = true; button.textContent = '正在发送…';
      try {
        const r = await ipcRenderer.invoke('company-assistant:welink-draft-send', { draftId: arg, text, ackGroupRisk });
        if (r?.ok) {
          draftEdits.delete(arg); draftGroupAck.delete(arg);
          const attNote = r.attachmentsSent ? `（含 ${r.attachmentsSent} 个附件）` : '';
          showMessage?.(`已发送到 WeLink${attNote}`);
        } else {
          showMessage?.(r?.error || '发送未完成');
        }
      } catch (error) { showMessage?.(error?.message || '发送失败'); }
      finally { await load(); }
      return;
    }
    if (verb === 'gateway-settings') { window.__companyApiOpen?.('claude'); return; }
    if (verb === 'gateway-model') { void window.__featureAgents?.open(['assistant'], button); return; }
    if (verb === 'repair-provider') {
      const chat = data.chat?.find(c => c.id === arg);
      button.disabled = true;
      try { await call('set-model-choice', { account: chat?.providerRepair?.account || 'personal', useManual: true }); showMessage?.('已改用手动会话成功使用的供应商，可点重问'); }
      catch (error) { showMessage?.(error.message); }
      finally { button.disabled = false; }
      return;
    }
    if (verb === 'stop') {
      button.disabled = true; button.textContent = '正在停止…';
      try { await call('stop-chat', { id: arg }); } catch (error) { showMessage?.('没停下：' + error.message); }
      await load(); return;
    }
    // 在命令行窗口里登录（2026-12-09）：Hub 里出不来二维码时的兜底，开一个可见的命令行窗口跑 welink-cli auth login。
    if (verb === 'login-cli') {
      button.disabled = true; button.textContent = '正在打开…';
      try { await call('login-cli'); } catch (error) { showMessage?.('没能打开命令行窗口：' + error.message); }
      await load(); return;
    }
    if (verb === 'login' || verb === 'login-retry' || verb === 'login-clean') {
      if (window.__w3LoginPill?.openWelinkLogin) {
        void window.__w3LoginPill.openWelinkLogin({ clean: verb === 'login-clean', restart: verb === 'login-retry' });
        return;
      }
      button.disabled = true; const panel = page.querySelector('[data-slot="panel"]'); panel.dataset.kind = 'login';
      await call('login', verb === 'login-retry' ? { restart: true } : verb === 'login-clean' ? { clean: true } : undefined); await load(); return;
    }
    // 退出 WeLink 登录（2026-11-19）：点一次变成「确认退出」，5 秒内再点才执行（不弹系统对话框）。
    if (verb === 'welink-logout') {
      if (button.dataset.armed !== '1') { button.dataset.armed = '1'; button.textContent = '确认退出？再点一次'; setTimeout(() => { if (button.isConnected) { button.dataset.armed = ''; button.textContent = '退出 WeLink 登录'; } }, 5000); return; }
      button.disabled = true;
      try { const r = await call('welink-logout'); showMessage?.(r.ok ? '已退出 WeLink 登录，本机凭据和 welink-cli 配置已清除；需要时扫码重新登录，之后如邮件、日历取不到再点一次「配置邮件和日历」' : '退出命令没成功：' + (r.output || '')); } catch (error) { showMessage?.('退出没成功：' + error.message); }
      await load(); const sp = page.querySelector('[data-slot="panel"]'); if (sp.dataset.kind === 'settings' && !sp.hidden) openSettings(); return;
    }
    if (verb === 'open-proxy-settings') { await require('electron').shell.openExternal('ms-settings:network-proxy'); return; }
    if (verb === 'open-login-url') { const url = data.loginFlow?.url || ''; if (/^https:\/\//i.test(url)) await require('electron').shell.openExternal(url); return; }
    if (verb === 'close-panel') { closePanel(); return; }
    if (verb === 'annual-badges') {
      // 2026-12-22 起有独立页签；页签没起来时仍用原来的弹窗。
      if (window.__annualBadgesShow) return window.__annualBadgesShow();
      badges?.close();
      badges = require('./annual-badges').openBadges({ document, ipcRenderer });
      return;
    }
    if (verb === 'daily') { openDaily(); return; }
    if (verb === 'settings') return openSettings();
    if (verb === 'ppt-open') {
      button.disabled = true;
      try { const r = await call('ppt-open', { id: arg }); if (r.pageFocused === false) showMessage?.(`已打开文件，请查看第 ${r.page} 页；当前环境未能自动跳页`); }
      catch (error) { showMessage?.(error.message); }
      finally { button.disabled = false; }
      return;
    }
    if (verb === 'settings-tab') return openSettings(arg);
    if (verb === 'configure-mail') return setupMail(page.querySelector('[data-ca-email]'), page.querySelector('[data-ca-mail-msg]'), button);
    if (verb === 'open-session') return window.__companyAssistantOpenSession();
    if (verb === 'reopen-session') { button.disabled = true; showMessage?.('正在重开助理会话…'); await call('reopen-session'); await load(); showMessage?.('助理会话已重开，会话工具接上后状态点会变绿'); return; }
    const reopenSettings = () => { const p = page.querySelector('[data-slot="panel"]'); if (p.dataset.kind === 'settings' && !p.hidden) openSettings(); };
    if (verb === 'install-cli') {
      button.disabled = true;
      const r = await call('install-cli');
      await load(); reopenSettings();
      if (!r.ok) { showMessage?.(r.error || '安装未完成，可以重试或手动选择'); return; }
      showMessage?.(r.already ? '这台电脑已经装了 welink-cli，直接用它' : '安装好了，正在进入登录');
      if (data.auth?.login?.ok) return;
      if (window.__w3LoginPill?.openWelinkLogin) { void window.__w3LoginPill.openWelinkLogin(); return; }
      await call('login'); await load(); return;
    }
    if (verb === 'find-cli') { button.disabled = true; await call('find-cli'); await load(); reopenSettings(); showMessage?.(data.cliFound ? '找到 welink-cli 了，正在确认连接' : data.cliSearch?.state === 'error' ? '查找未完成，可以重试或手动选择' : '暂未找到，可查看安装步骤或手动选择已安装的工具'); return; }
    if (verb === 'pick-cli') { const r = await call('pick-cli'); if (!r.canceled) { showMessage?.('已用 ' + r.path); await load(); reopenSettings(); } return; }
    if (verb === 'pick-data-root' || verb === 'reset-data-root') {
      const r = await call(verb === 'pick-data-root' ? verb : 'set-settings', verb === 'reset-data-root' ? { dataRoot: '' } : {});
      if (!r.canceled) { await load(); reopenSettings(); showMessage?.('助理数据目录已保存，重启 Hub 后生效'); }
      return;
    }
    if (verb === 'pick-work-dir' || verb === 'reset-work-dir') {
      try {
        const r = await call(verb === 'pick-work-dir' ? verb : 'set-settings', verb === 'reset-work-dir' ? { workDir: '' } : {});
        if (!r.canceled) { await load(); reopenSettings(); showMessage?.(verb === 'reset-work-dir' ? '工作目录改回跟随最近一次新建会话' : '工作目录已保存，下一个问题起生效'); }
      } catch (error) { showMessage?.('没有保存：' + error.message); }
      return;
    }
  }

  async function openSource(source, day) {
    const panel = page.querySelector('[data-slot="panel"]');
    panel.dataset.kind = 'source'; panel.dataset.source = source; panel.hidden = false;
    const head = '<div class="ca-source-head"><h2>查看出处</h2><button type="button" class="ca-btn small" data-ca="close-panel">关闭</button></div>';
    panel.innerHTML = `<div class="ca-source" role="dialog" aria-label="查看出处">${head}<p class="ca-note">正在读取本机原文…</p></div>`;
    try {
      const result = await call('source', { source, day: day || data?.day });
      if (panel.dataset.kind !== 'source' || panel.dataset.source !== source) return;
      const fullWhen = at => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '时间未提供';
      let html;
      if (result.entry.kind === 'message') {
        // 发送人写「人名 工号」（和 WeLink 一样），悬停看原始账号；只在本机显示。
        const { personLabel } = require('../core/company-assistant/identity');
        html = result.context.map(m => {
          const label = personLabel(m) || m.account || '';
          return `<article class="ca-source-message${m.sourceId === source ? ' selected' : ''}">
          <div class="ca-source-meta"><b${!m.mine && m.account ? ` title="${esc(m.account)}"` : ''}>${esc(label)}</b><time>${esc(fullWhen(m.at))}</time>${m.sourceId === source ? '<span class="ca-chip">这条出处</span>' : ''}</div>
          ${m.nameStatus && m.nameStatus !== 'resolved' && !m.mine ? '<p class="ca-note">姓名尚未确认，账号已保留。</p>' : ''}
          ${m.contentComplete === false ? '<p class="ca-note bad">这是旧版留下的截断内容，刷新数据后会重新补取。</p>' : ''}
          <pre class="ca-source-text">${esc(m.text || m.preview || '消息正文为空')}</pre>
          ${!m.text && m.content ? `<details><summary>原始消息内容</summary><pre class="ca-source-text">${esc(typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2))}</pre></details>` : ''}</article>`;
        }).join('');
      } else {
        const m = result.entry.item;
        html = `<article class="ca-source-message selected"><h3>${esc(m.subject || result.entry.label)}</h3><p>${esc(m.from || '')} ${esc(fullWhen(m.start || m.at))}${m.end ? ' — ' + esc(fullWhen(m.end)) : ''}</p><p>${esc(m.location || '')}</p>${m.preview ? `<p class="ca-note">以下为邮件预览，可让助理进一步查询完整邮件。</p><pre class="ca-source-text">${esc(m.preview)}</pre>` : ''}</article>`;
      }
      panel.innerHTML = `<div class="ca-source" role="dialog" aria-label="查看出处">${head}<p class="ca-note">${esc(result.entry.label)} · 采集于 ${esc(fullWhen(result.capturedAt))} · 原文只读，不会替你发送</p>${result.coverage?.cacheWindowIncomplete || result.coverage?.status && !['complete', 'cached'].includes(result.coverage.status) ? `<p class="ca-note bad">该会话只取到部分消息：${esc(result.coverage.reasonLabel)}</p>` : ''}${html}<p class="ca-note">${result.entry.kind === 'message' ? '显示本机已获取的原文与前后各两条消息。' : '显示本机已获取的这条记录。'}</p></div>`;
      panel.querySelector('.ca-source').scrollTop = 0; panel.querySelector('[data-ca="close-panel"]').focus();
    } catch (error) {
      if (panel.dataset.kind === 'source' && panel.dataset.source === source) panel.innerHTML = `<div class="ca-source" role="dialog" aria-label="查看出处">${head}<p>${esc(error.message)}</p></div>`;
    }
  }

  async function setupMail(input, msg, button) {
    if (button) button.disabled = true;
    if (msg) msg.textContent = '正在配置邮件和日历…';
    try {
      const r = await call('setup-calendar', { email: input ? input.value : '' });
      if (msg) msg.textContent = r.needsSetup ? '还没成功：' + (r.output || '请核对邮箱地址') : '邮箱连接已配置；各项查询状态见下方。';
      await load();
    } catch (error) { if (msg) msg.textContent = '没成功：' + error.message; } finally { if (button) button.disabled = false; }
  }

  const TABS = [['brief', '简报与提醒'], ['ignore', '收集与忽略'], ['model', '模型与供应商'], ['welink', 'WeLink 与邮箱'], ['phone', '手机'], ['pet', '桌宠']];
  let phoneTimer = null, phoneData = null;

  // 「手机」页（2026-10-18）：在手机 WeLink 的专用群里和助理对话。群由用户自己在手机上建，这里只选群、开关和看往来。
  const KIND_TAG = { queued: '等私聊恢复再发', other: '别人发的', stale: '过期没执行', throttled: '太快没处理', unsupported: '不是文字', failed: '没发出去', ack: '回执', done: '会话答完', stuck: '会话卡住', welcome: '接通', test: '测试', error: '没答上', info: '提示', artifact: '回传附件' };
  function phoneLive() {
    const p = phoneData.phone, st = p.settings;
    // 群消息轮询间隔见 core/company-assistant/phone.js 的 POLL_MS（6 秒）。
    const bot = p.bot || {};
    const line = p.transport === 'bot' ? botLine(p, st, bot) : !st.groupId ? '<span class="ca-chip">还没选群</span>' : !st.enabled ? '<span class="ca-chip">没开启</span>'
      : p.lastError ? `<span class="ca-chip warn">出错</span><span class="ca-note">${esc(p.lastError)}</span>`
        : p.lastOkAt ? `<span class="ca-chip ok">已接通</span><span class="ca-note">每 6 秒查一次群消息，上次 ${clock(p.lastOkAt)}${p.pending ? ` · 正在答 ${p.pending} 条` : ''}</span>` : '<span class="ca-chip run">正在接通…</span>';
    const watching = p.watching.length ? `<p class="ca-note">正在盯 ${p.watching.length} 个会话：${p.watching.map(w => esc(w.title || w.id)).join('、')}（答完或卡住时推到手机）</p>` : '';
    const log = p.log.length ? p.log.map(x => `<div class="ca-src-row ca-phone-row"><span>${clock(x.at)} ${x.dir === 'in' ? '手机→' : '→手机'}</span>${x.kind && KIND_TAG[x.kind] ? `<span class="ca-chip${['failed', 'stale', 'throttled'].includes(x.kind) ? ' warn' : ''}">${KIND_TAG[x.kind]}</span>` : ''}<span class="ca-note" title="${esc(x.text)}">${esc(x.text)}</span></div>`).join('')
      : '<p class="ca-note">还没有往来。</p>';
    return `<div class="ca-row">${line}</div>${watching}<div class="ca-sec small">最近往来</div>${log}`;
  }
  // WeLink 私聊助理（beta，2026-11-27）：用户点「绑定到 WeLink」扫码后才启用；没绑定时页面和原来一样，只多一个收起的入口。
  function botLine(p, st, bot) {
    if (!bot.hasCred) return '<span class="ca-chip">还没绑定</span><span class="ca-note">在下面点「绑定到 WeLink」，扫一次码就好</span>';
    if (!st.enabled) return '<span class="ca-chip">没开启</span>';
    // 私聊助理离线超过 2 分钟、配过专用群：临时改用专用群收（core/company-assistant/phone.js channel）。
    if (p.channel === 'group-fallback') return `<span class="ca-chip warn">私聊助理离线</span><span class="ca-note">已临时改用专用群，每 60 秒查一次；私聊助理恢复后自动切回${bot.lastError ? `（${esc(bot.lastError)}）` : ''}</span>`;
    if (bot.phase !== 'ready') return bot.lastError ? `<span class="ca-chip warn">出错</span><span class="ca-note">${esc(bot.lastError)}</span><button type="button" class="ca-btn small" data-x="bot-reconnect">立即重连</button>` : '<span class="ca-chip run">正在连接 WeLink…</span>';
    if (p.lastError) return `<span class="ca-chip warn">出错</span><span class="ca-note">${esc(p.lastError)}</span>`;
    return `<span class="ca-chip ok">已接通</span><span class="ca-note">${bot.talked ? `手机 WeLink 私聊「${esc(bot.name || '助手')}」就是和助理说话${p.pending ? ` · 正在答 ${p.pending} 条` : ''}` : `去 WeLink 找到「${esc(bot.name || '助手')}」，私聊它一句就接通，之后的提醒也发到那里`}</span>`;
  }
  const REG_TEXT = { waiting: '等你扫码…', scanned: '已扫码，请在手机上点确认', confirmed: '创建好了，正在连接…', expired: '二维码过期了', cancelled: '在 WeLink 里取消了', failed: '没生成二维码' };
  function botBlock() {
    const p = phoneData.phone, st = p.settings, bot = p.bot || {}, reg = bot.register;
    if (reg && ['waiting', 'scanned'].includes(reg.status)) {
      return `<div class="ca-row ca-bot-reg"><img class="ca-bot-qr" alt="WeLink 私聊助理二维码" src="${esc(reg.qr || '')}" width="170" height="170">
        <div class="col"><p><b>${REG_TEXT[reg.status]}</b></p>
          <p class="ca-note">用手机 WeLink「扫一扫」扫左边的码，点确认就创建好了。也可以直接在电脑 WeLink 里确认：</p>
          <div class="ca-row"><button type="button" class="ca-btn primary" data-x="bot-open">在电脑 WeLink 里打开</button><button type="button" class="ca-btn small" data-x="bot-register">换一个码</button></div>
          <p class="ca-note">${reg.bindOnly ? '只绑定机器人，保留当前手机对话方式。' : '确认后改用机器人私聊，保留专用群设置。'}二维码约 5 分钟有效。</p></div></div>`;
    }
    if (bot.hasCred) {
      const reconnect = bot.avatarNeedsReconnect && !(p.transport === 'bot' && st.enabled)
        ? `<div class="ca-row"><span class="ca-chip warn">机器人断开</span><span class="ca-note">${esc(bot.lastError)}</span><button type="button" class="ca-btn small" data-x="bot-reconnect">立即重连</button></div>` : '';
      return `<p class="ca-note">已绑定「${esc(bot.name || '助手')}」${bot.createdAt ? `（${clock(bot.createdAt)}）` : ''}。只有你本人私聊它时才能调用助理。群分身单独设置，切换手机对话方式不会替你开启群回复。</p>${reconnect}
        <div class="ca-row">${p.transport === 'bot' ? '<button type="button" class="ca-btn small" data-x="bot-group">改回专用群</button>' : '<button type="button" class="ca-btn primary" data-x="bot-use">改用私聊助理</button>'}<button type="button" class="ca-btn small" data-x="bot-recreate">解除绑定并重新绑定</button><button type="button" class="ca-btn small" data-x="bot-forget">解除绑定</button></div>`;
    }
    const tip = reg && REG_TEXT[reg.status] ? `<p class="ca-note bad">${REG_TEXT[reg.status]}${reg.error ? '：' + esc(reg.error) : ''}，再点一次就行。</p>` : '';
    return `<p class="ca-note">用机器人私聊助理，不用建群。只想让机器人在群里答疑，可以只绑定，保留当前手机对话方式。</p>${tip}
      <div class="ca-row"><button type="button" class="ca-btn primary" data-x="bot-register">绑定到 WeLink 并启用私聊</button><button type="button" class="ca-btn" data-x="bot-bind-only">只绑定机器人</button></div>`;
  }
  // 接通方式、开关、助手有无、是否私聊过：任一变化就整页重画（勾选框、测试按钮要跟着变）。
  const phoneKey = () => { const p = phoneData.phone, b = p.bot || {}; return [p.transport, p.settings.enabled, !!b.hasCred, !!b.talked].join('|'); };
  // 群成员核对结果；群里恰好多 1 个非工号账号时，原样列出账号和名称，由本人点一次确认。
  function phoneCheckHtml(check) {
    const a = check.assistant, ask = a && !check.ok && a.kind !== 'employee';
    const chip = `<span class="ca-chip${check.ok ? ' ok' : ' warn'}">${check.ok ? '成员没问题' : ask ? '待确认' : '不能回传'}</span><span class="ca-note">${esc(check.note)}</span>`;
    if (!ask) return chip;
    return `${chip}<div class="ca-phone-confirm"><p>账号：<b>${esc(a.account)}</b></p><p>名称：<b>${a.name ? esc(a.name) : '名称没查到'}</b></p>
      ${a.kind === 'unsure' ? '<p class="ca-note bad">从账号看不出它是机器人，也可能是真人。请先在 WeLink 群里点开它的头像核对，拿不准就不要确认。</p>' : ''}
      <p class="ca-note">确认后 HUB-H 会把文件发到这个群。换群、换登录账号或群成员有变化，都要重新确认。</p>
      <button type="button" class="ca-btn small" data-x="phone-confirm" data-group="${esc(check.groupId)}" data-account="${esc(a.account)}">这是我的小微助手</button></div>`;
  }
  function phoneTab() {
    const st = phoneData.phone.settings, check = phoneData.phone.groupCheck;
    const groups = (phoneData.conversations || []).filter(c => c.group);
    if (st.groupId && !groups.some(g => g.id === st.groupId)) groups.unshift({ id: st.groupId, name: st.groupName || st.groupId, group: true });
    const options = ['<option value="">从最近会话选择…</option>', ...groups.map(g => `<option value="${esc(g.id)}" data-name="${esc(g.name)}">${esc(g.name)} · ${esc(g.id)}</option>`)].join('');
    const checkLine = check && check.groupId === st.groupId ? phoneCheckHtml(check) : '';
    const viaBot = phoneData.phone.transport === 'bot', bot = phoneData.phone.bot || {};
    const botOpen = viaBot || bot.hasCred || ['waiting', 'scanned'].includes(bot.register?.status);
    return `<fieldset class="col"><legend>接通状态</legend><div data-slot="phone-live">${phoneLive()}</div></fieldset>
      <details class="ca-bot-box"${botOpen ? ' open' : ''}><summary class="ca-note">机器人助理 · WeLink 私聊助理（可选，不用建群）</summary><div data-slot="phone-bot">${botBlock()}</div></details>
      <fieldset class="col"><legend>助理消息群 ID</legend>
        <p class="ca-note">先在 WeLink 建好专用消息群，把群 ID 填在这里。接通后，欢迎消息会发到这个群，之后直接在群里和助理说话。</p>
        <div class="ca-row"><input class="ca-phone-group" data-f="phone-group" type="text" inputmode="numeric" placeholder="粘贴群 ID" aria-label="助理消息群 ID" value="${esc(st.groupId)}"><button type="button" class="ca-btn primary" data-x="phone-connect">接通</button></div>
        <div data-slot="phone-connect-result" role="status"></div>
        <details><summary class="ca-note">不知道群 ID？从最近会话里找</summary><div class="ca-row"><select data-f="phone-recent">${options}</select><button type="button" class="ca-btn small" data-x="phone-refresh">刷新群列表</button></div></details>
        <div class="ca-row"><button type="button" class="ca-btn small" data-x="phone-check">查看群成员</button><span class="ca-note">群内其他人能看到助理的回答，建议用专用群。</span></div>
        <div class="ca-row" data-slot="phone-check">${checkLine}</div></fieldset>
      <fieldset class="col"><legend>额外属于我的账号</legend>
        <p class="ca-note" id="ca-phone-extra-ids-help">换工号后，如果手机消息被识别成“别人发的”，把新工号填在这里。只填写 8 位数字工号，不要带字母，前导零要保留。手机消息里的带字母账号仍按数字部分匹配。</p>
        <textarea data-f="phone-extraIds" rows="3" inputmode="numeric" aria-label="额外属于我的账号" aria-describedby="ca-phone-extra-ids-help ca-phone-extra-ids-error" placeholder="每行一个 8 位工号，或用逗号分隔">${esc((st.extraIds || []).join('\n'))}</textarea>
        <p class="ca-note bad" id="ca-phone-extra-ids-error" role="alert"></p></fieldset>
      <fieldset class="col"><legend>开关与推送</legend>
        <label><input type="checkbox" data-f="phone-enabled"${st.enabled ? ' checked' : ''}>开启手机对话</label>
        ${viaBot ? `<label><input type="checkbox" data-f="phone-botFallback"${st.botFallback !== false ? ' checked' : ''}>机器人离线超过 2 分钟后，临时用上面的专用群接收问题和提醒（群成员可见）</label>` : ''}
        <label><input type="checkbox" data-f="phone-pushWatched"${st.pushWatched ? ' checked' : ''}>助理派出的、让它盯着的会话答完或卡住时，推到手机</label>
        <label><input type="checkbox" data-f="phone-pushStuck"${st.pushStuck ? ' checked' : ''}>其他会话卡住等你时也推到手机（电脑前 5 分钟内有人操作就不推）</label>
        <label title="不勾：先说结论、300 字以内（默认）。勾上：先说结论，再把理由和细节讲完整。手机上可发 /help 看命令"><input type="checkbox" data-f="phone-fullAnswer"${st.style === 'full' ? ' checked' : ''}>手机上要完整回答（默认简洁）</label>
        <div class="ca-row"><label title="专用群轮询间隔下限；遇 429 限流自动逐级退避，降低被限流概率">群轮询间隔<select data-f="phone-pollIntervalSec">${[
          [0, '自动（默认：6 秒起，安静自动放慢）'], [15, '至少 15 秒'], [30, '至少 30 秒'], [60, '至少 60 秒'], [120, '至少 2 分钟'], [300, '至少 5 分钟'],
        ].map(([v, label]) => `<option value="${v}"${Number(st.pollIntervalSec || 0) === v ? ' selected' : ''}>${label}</option>`).join('')}</select></label></div></fieldset>
      <div class="ca-row end"><button type="button" class="ca-btn" data-x="phone-test"${(viaBot ? bot.talked : st.groupId) ? '' : ' disabled'}>发一条测试消息</button><button type="button" class="ca-btn primary" data-x="phone-save">保存</button></div>`;
  }
  async function mountPhoneTab(panel) {
    const tabBody = panel.querySelector('.ca-tab-body');
    if (!tabBody.innerHTML.trim()) tabBody.innerHTML = '<p class="ca-note">正在读取…</p>';
    try { phoneData = await call('phone-status'); } catch (error) { tabBody.innerHTML = `<p class="ca-note bad">手机设置没能打开：${esc(error.message)}</p>`; return; }
    if (panel.dataset.tab !== 'phone' || !tabBody.isConnected) return;
    tabBody.innerHTML = phoneTab();
    tabBody.dataset.transport = phoneKey();
    const groupSel = tabBody.querySelector('[data-f="phone-group"]');
    const extraIdsInput = tabBody.querySelector('[data-f="phone-extraIds"]');
    const settingsError = tabBody.querySelector('#ca-phone-extra-ids-error');
    const showSettingsError = error => {
      settingsError.textContent = error.message;
      settingsError.scrollIntoView({ block: 'center' });
    };
    extraIdsInput.oninput = () => { settingsError.textContent = ''; };
    const chosen = () => {
      const groupId = groupSel.value.trim(), recent = (phoneData.conversations || []).find(g => g.group && g.id === groupId);
      return { groupId, groupName: recent?.name || (groupId === phoneData.phone.settings.groupId ? phoneData.phone.settings.groupName : '') || '' };
    };
    const clearCheck = () => { tabBody.querySelector('[data-slot="phone-check"]').innerHTML = ''; }; // 换了群，上一个群的核对结果和确认按钮立即作废
    groupSel.addEventListener('input', clearCheck);
    tabBody.querySelector('[data-f="phone-recent"]').onchange = e => { if (e.target.value && e.target.value !== groupSel.value) { groupSel.value = e.target.value; clearCheck(); } };
    tabBody.querySelector('[data-x="phone-connect"]').onclick = async e => {
      const g = chosen(), slot = tabBody.querySelector('[data-slot="phone-connect-result"]');
      if (!g.groupId) { slot.textContent = '请先填入群 ID'; return; }
      e.target.disabled = true; settingsError.textContent = ''; slot.textContent = '正在校验设置并发送欢迎消息…';
      try {
        const pollIntervalSec = Number(tabBody.querySelector('[data-f="phone-pollIntervalSec"]')?.value || 0);
        const r = await call('phone-settings', { ...g, enabled: true, ...(phoneData.phone.transport === 'bot' ? { transport: 'group' } : {}), extraIds: extraIdsInput.value, pollIntervalSec });
        if (!r.ok) { slot.innerHTML = `<p class="ca-note bad">${esc(r.error)}</p>`; return; }
        await mountPhoneTab(panel); showMessage?.('手机对话已接通');
      } catch (error) { slot.innerHTML = `<p class="ca-note bad">没有接通：${esc(error.message)}</p>`; showSettingsError(error); }
      finally { e.target.disabled = false; }
    };
    tabBody.querySelector('[data-x="phone-refresh"]').onclick = async e => {
      e.target.disabled = true;
      try { await call('refresh'); await mountPhoneTab(panel); showMessage?.('群列表已刷新'); } catch (error) { e.target.disabled = false; showMessage?.('没刷新：' + error.message); }
    };
    tabBody.querySelector('[data-x="phone-check"]').onclick = async e => {
      const g = chosen(); if (!g.groupId) { showMessage?.('请先填群 ID'); return; }
      e.target.disabled = true;
      const slot = tabBody.querySelector('[data-slot="phone-check"]');
      try { const r = await call('phone-check-group', { groupId: g.groupId }); if (chosen().groupId === g.groupId) slot.innerHTML = phoneCheckHtml(r.check); }
      catch (error) { slot.innerHTML = `<span class="ca-note bad">没查到：${esc(error.message)}</span>`; } finally { e.target.disabled = false; }
    };
    tabBody.querySelector('[data-slot="phone-check"]').onclick = async e => {
      const btn = e.target.closest('[data-x="phone-confirm"]'); if (!btn || btn.dataset.group !== chosen().groupId) return;
      const slot = tabBody.querySelector('[data-slot="phone-check"]');
      btn.disabled = true; btn.textContent = '正在重新核对成员…';
      try { const { check } = await call('phone-confirm-assistant', { groupId: btn.dataset.group, account: btn.dataset.account }); if (chosen().groupId === check.groupId) slot.innerHTML = phoneCheckHtml(check); showMessage?.('已确认，之后可以往这个群回传图片和文件'); }
      catch (error) { slot.innerHTML = `<span class="ca-note bad">没有确认：${esc(error.message)}</span>`; }
    };
    // 接通状态行里的「立即重连」（#537）：点下立刻变「正在重连…」，结果由每几秒的状态刷新换成「已接通」或新的出错原因。
    tabBody.querySelector('[data-slot="phone-live"]').onclick = async e => {
      const btn = e.target.closest('[data-x="bot-reconnect"]');
      if (!btn) return;
      btn.disabled = true; btn.textContent = '正在重连…';
      try { await call('bot-reconnect'); showMessage?.('正在重连 WeLink 私聊助理…'); }
      catch (error) { btn.disabled = false; btn.textContent = '重试'; showMessage?.('没重连上：' + error.message); }
    };
    tabBody.querySelector('[data-slot="phone-bot"]').onclick = async e => {
      const btn = e.target.closest('[data-x]'), x = btn?.dataset.x;
      if (!x) return;
      if ((x === 'bot-recreate' || x === 'bot-forget') && !await require('./ui-feedback').confirmHubAction('解除绑定会断开使用它的所有机器人分身，旧草稿也不能再发。', { title: x === 'bot-recreate' ? '重新创建助手？' : '解除助手绑定？', acceptLabel: x === 'bot-recreate' ? '重新创建' : '解除绑定', danger: true })) return;
      btn.disabled = true;
      try {
        if (x === 'bot-bind-only' || x === 'bot-register') await call('bot-register', {
          bindOnly: x === 'bot-bind-only' || (x === 'bot-register' && ['waiting', 'scanned'].includes(phoneData.phone.bot?.register?.status) && !!phoneData.phone.bot.register.bindOnly),
        });
        else if (x === 'bot-open') { await call('bot-open'); showMessage?.('已在 WeLink 里打开，点确认就创建好了'); }
        else if (x === 'bot-reconnect') { await call('bot-reconnect'); showMessage?.('正在重连 WeLink 机器人…'); }
        else if (x === 'bot-use') { await call('phone-settings', { transport: 'bot', enabled: true }); showMessage?.('已改用私聊助理'); }
        else if (x === 'bot-group') { await call('phone-settings', { transport: 'group', enabled: false }); showMessage?.('已改回专用群；在上面填群 ID 后点「接通」'); }
        else if (x === 'bot-forget') { await call('bot-forget'); showMessage?.('已解除绑定，本机保存的助手身份已删除'); }
        else if (x === 'bot-recreate') {
          const bindOnly = phoneData.phone.transport !== 'bot' || !phoneData.phone.settings?.enabled;
          await call('bot-forget');
          await call('bot-register', { bindOnly });
        }
        await mountPhoneTab(panel);
      } catch (error) { btn.disabled = false; showMessage?.('没办成：' + error.message); }
    };
    tabBody.querySelector('[data-x="phone-test"]').onclick = async e => {
      e.target.disabled = true;
      try { const r = await call('phone-test'); showMessage?.(r.ok ? (phoneData.phone.transport === 'bot' ? '已提交测试消息，请在 WeLink 查看' : '测试消息已发到群里，去手机上看看') : '没发出去，原因见「最近往来」'); } catch (error) { showMessage?.('没发出去：' + error.message); } finally { e.target.disabled = false; }
    };
    tabBody.querySelector('[data-x="phone-save"]').onclick = async e => {
      const g = chosen(), on = f => tabBody.querySelector(`[data-f="phone-${f}"]`).checked;
      const viaBot = phoneData.phone.transport === 'bot';
      if (on('enabled') && !viaBot && !g.groupId) { showMessage?.('请先填群 ID'); return; }
      e.target.disabled = true; settingsError.textContent = '';
      try {
        const pollIntervalSec = Number(tabBody.querySelector('[data-f="phone-pollIntervalSec"]')?.value || 0);
        const r = await call('phone-settings', { ...g, ...(viaBot ? { transport: 'bot', botFallback: on('botFallback') } : {}), enabled: on('enabled'), pushWatched: on('pushWatched'), pushStuck: on('pushStuck'), style: on('fullAnswer') ? 'full' : 'brief', extraIds: extraIdsInput.value, pollIntervalSec });
        if (!r.ok) { showMessage?.('没有接通：' + r.error); e.target.disabled = false; return; }
        showMessage?.(r.welcome ? '已接通：欢迎消息已发到手机群' : '手机设置已保存');
        await mountPhoneTab(panel);
      } catch (error) { e.target.disabled = false; showSettingsError(error); showMessage?.('没有保存：' + error.message); }
    };
    // 开着这页时每 3 秒刷新界面上的状态和往来（只换这一块，不打断正在改的选项）；后台查群消息是 6 秒一次。
    clearInterval(phoneTimer);
    phoneTimer = setInterval(async () => {
      if (panel.hidden || panel.dataset.tab !== 'phone' || !tabBody.isConnected) { clearInterval(phoneTimer); phoneTimer = null; return; }
      try {
        const before = JSON.stringify(phoneData.phone.bot || {});
        phoneData = await call('phone-status');
        // 换了接通方式（如扫码确认后自动改用专属助手）就整页重画，否则只换状态和助手这两块（二维码图不闪）。
        if (phoneKey() !== tabBody.dataset.transport) { await mountPhoneTab(panel); return; }
        const live = tabBody.querySelector('[data-slot="phone-live"]'); if (live) live.innerHTML = phoneLive();
        // 换了登录账号、确认失效后，页面上还留着的核对结果要跟着作废（后台回传本来就会拒）。
        const gc = phoneData.phone.groupCheck, slot = tabBody.querySelector('[data-slot="phone-check"]');
        if (slot?.querySelector('.ca-chip') && (!gc || slot.querySelector('.ca-chip.ok') && !gc.ok)) slot.innerHTML = gc && gc.groupId === chosen().groupId ? phoneCheckHtml(gc) : '<span class="ca-note">登录账号或群成员有变化，请重新点「查看群成员」。</span>';
        if (JSON.stringify(phoneData.phone.bot || {}) !== before) { const b = tabBody.querySelector('[data-slot="phone-bot"]'); if (b) b.innerHTML = botBlock(); }
      } catch { /* 下次再刷 */ }
    }, 3000);
  }

  function querySnapshotRows(d) {
    return queryRows(d).map(status => `<div class="ca-src-row"><span>${status.name}</span>${status.label ? `<span class="ca-chip ${status.color}">${esc(status.label)}</span>` : ''}${status.detail ? `<span class="ca-note">${esc(status.detail)}</span>` : ''}</div>`).join('');
  }
  function welinkTab() {
    const d = data, s = d.settings;
    const connection = connectionState(d);
    const loginLine = !d.cliFound ? `<span class="ca-chip warn">没装命令行工具</span>${cliChip(d)}${installGuide()}`
      : connection.kind === 'online' ? `<span class="ca-chip ok">已连接</span><span class="ca-note">账号 ${esc(d.auth.login.uid || '')}</span><button type="button" class="ca-btn small" data-ca="welink-logout">退出 WeLink 登录</button>`
        : connection.kind === 'renewing' ? '<span class="ca-chip run">续期中</span><span class="ca-note">正在自动续期，结果会显示在这里</span>'
        : `<span class="ca-chip warn">要登录</span><span class="ca-note">${esc(connection.detail)}</span><button type="button" class="ca-btn small primary" data-ca="${d.auth?.state === 'account-mismatch' ? 'login-clean' : 'login'}">去登录</button>`;
    const from = s.emailFrom === 'welink' ? '从 WeLink 账号自动读到' : s.emailFrom === 'git' ? '从本机 Git 自动读到（公司域名已核对）' : s.email ? '你填写的' : '';
    const snapRows = querySnapshotRows(d);
    const VIA = { path: '系统路径里找到的', npm: 'npm 全局目录里找到的', disk: '在硬盘里找到的', manual: '你手动选的' };
    const cliLine = d.cliFound ? `<fieldset class="col"><legend>welink-cli 位置</legend><div class="ca-row"><span class="ca-chip ok">已找到</span><span class="ca-note" title="${esc(d.cliPath)}">${esc(d.cliPath)}${VIA[d.cliSearch?.via] ? '（' + VIA[d.cliSearch.via] + '）' : ''}</span>${d.cliVersion ? `<span class="ca-note">版本 ${esc(d.cliVersion)}</span>` : ''}${toolPicker.switchHtml(d.cliChoice, { className: 'ca-note' })}</div>${toolPicker.hintHtml(d.cliChoice)}
        <div class="ca-row"><button type="button" class="ca-btn small" data-ca="find-cli">重新查找</button><button type="button" class="ca-btn small" data-ca="pick-cli">手动选择…</button></div></fieldset>` : '';
    const storage = d.dataDirectory;
    const storageLine = storage ? `<fieldset class="col"><legend>助理数据目录</legend>
      <p class="ca-note">当前目录：${esc(storage.current)}</p>
      <div class="ca-row"><button type="button" class="ca-btn small" data-ca="pick-data-root">选择文件夹</button><button type="button" class="ca-btn small" data-ca="reset-data-root">恢复默认</button></div>
      ${storage.restartRequired ? `<p class="ca-note">已保存：${esc(storage.requested)}；重启 Hub 后生效。</p>` : ''}
      ${storage.error ? `<p class="ca-note" role="alert">${esc(storage.error)}</p>` : ''}
      <p class="ca-note">留空使用默认位置。重启时复制全部助理数据，设置文件仍留在默认位置；已有数据的目标目录直接使用。旧目录保留，确认新目录正常后可手动删除旧数据（默认目录的 settings.json 请保留）。换目录后，CodeAgent 的旧会话不会出现在新目录的历史里。</p></fieldset>` : '';
    const wd = d.workDir || {};
    const workDirLine = `<fieldset class="col"><legend>我的工作目录</legend>
      <div class="ca-row"><span class="ca-note" data-slot="work-dir" title="${esc(wd.path || '')}">${wd.path ? esc(wd.path) + (wd.from === 'recent' ? '（自动：最近一次新建会话的目录，只读）' : '（你选的，可读写）') : wd.from === 'manual-missing' ? `你选的 ${esc(wd.missing || '')} 已不存在，暂不告诉助理；重新选择或改回跟随最近会话` : '还没有：新建一个会话后自动用它的目录，或手动选择'}</span>
        <button type="button" class="ca-btn small" data-ca="pick-work-dir">选择文件夹</button>${wd.from === 'manual' || wd.from === 'manual-missing' ? '<button type="button" class="ca-btn small" data-ca="reset-work-dir">跟随最近会话</button>' : ''}</div>
      <p class="ca-note">提问时告诉助理你的文件在这里。自动取到的目录只让它读；手动选过的才允许它在这里写文件。助理自己的数据仍放在助理数据目录。</p></fieldset>`;
    return `<fieldset><legend>WeLink 登录</legend><div class="ca-row">${loginLine}</div>${d.cliFound ? loginSafetyNote('settings') : ''}</fieldset>${cliLine}${workDirLine}${storageLine}
      <fieldset class="col"><legend>公司邮箱（邮件和日历要用）</legend>
        <div class="ca-row">${s.emailFrom === 'welink' && s.email ? `<span>邮箱（自动读取）：${esc(s.email)}</span>` : `<input type="email" data-f="email" placeholder="自动读取失败，可补填公司邮箱" value="${esc(s.email || '')}">`}<button type="button" class="ca-btn primary" data-x="mail">${d.calendarNeedsSetup ? '配置邮件和日历' : '重新配置'}</button>${from ? `<span class="ca-note">${from}</span>` : ''}</div>
        <p class="ca-note" data-f="mail-msg">${d.calendarNeedsSetup ? '还没接入。' : '已接入。'}只让 welink-cli 按邮箱找一次公司邮件服务器，不发邮件。</p></fieldset>
      <fieldset class="col"><legend data-slot="query-time">最近一次取数（${d.refreshedAt ? when(d.refreshedAt) : '还没取过'}）</legend><div data-slot="query-rows">${snapRows}</div>
        <div class="ca-row"><button type="button" class="ca-btn small" data-ca="refresh">刷新数据</button></div></fieldset>
      <fieldset><legend>我的名字（用来认群里 @我）</legend><input type="text" data-f="myName" value="${esc(s.myName)}" placeholder="WeLink 里的显示名"><button type="button" class="ca-btn small" data-x="name">保存</button></fieldset><p class="ca-note">WeLink 数据只留在本机。</p>`;
  }

  // 汇总筛选（Issue #2 + #3600 白/黑名单）：默认 'all' 全量收取不漏消息；旧配置 ignoreConversations 自动承接为 'blacklist'。
  function effectiveFilterMode(s) {
    if (s?.filterMode === 'all' || s?.filterMode === 'whitelist' || s?.filterMode === 'blacklist') return s.filterMode;
    return (s?.ignoreConversations?.length || s?.ignoreKeywords?.length) ? 'blacklist' : 'all';
  }
  function ignoreSummary(s) {
    const mode = effectiveFilterMode(s);
    if (mode === 'whitelist') {
      const n = (s.allowConversations || []).length, k = (s.allowKeywords || []).length;
      return n || k
        ? `白名单模式：只监控 ${n ? n + ' 个群或联系人' : ''}${n && k ? '，' : ''}${k ? '名称含「' + (s.allowKeywords || []).join('、') + '」的会话' : ''}。`
        : '白名单模式：尚未选择会话。';
    }
    if (mode === 'all') return '汇总时忽略：无（默认全部会话都看）。';
    const n = (s.ignoreConversations || []).length, k = (s.ignoreKeywords || []).length;
    // 纯文本：放进 HTML 时由调用处 esc，放进 textContent 时直接用（关键字带 & < > 不会显示成转义符）。
    return n || k ? `汇总时忽略：${n ? n + ' 个群或联系人' : ''}${n && k ? '，' : ''}${k ? '名称含「' + (s.ignoreKeywords || []).join('、') + '」的会话' : ''}。` : '汇总时忽略：无（默认全部会话都看）。';
  }
  const IGNORE_PAGE = 24;
  let ignoreDraft = null, ignoreDraftRestore = null;
  function activeFilterMap() {
    if (!ignoreDraft) return new Map();
    return ignoreDraft.mode === 'whitelist' ? ignoreDraft.allowChecked : ignoreDraft.ignoreChecked;
  }
  function ignoreCandidates() {
    const s = data.settings, phoneGroup = s.phone?.groupId || '';
    const list = (data.conversations || []).filter(c => c && c.id && c.id !== phoneGroup).map(c => ({ id: String(c.id), name: c.name || c.id, group: !!c.group, nameDuplicate: !!c.nameDuplicate }));
    const known = new Set(list.map(c => c.id));
    // 已在黑/白名单或本次手动录入、但暂不在最近会话里的，也列出来，方便管理或取消。
    const extras = [...(s.ignoreConversations || []), ...(s.allowConversations || []), ...(ignoreDraft ? ignoreDraft.custom.values() : [])];
    for (const c of extras) if (c && c.id && !known.has(String(c.id))) {
      known.add(String(c.id));
      list.push({ id: String(c.id), name: c.name || c.id, group: !!c.group, nameDuplicate: !!c.nameDuplicate });
    }
    return list;
  }
  function filterModeHint(mode) {
    if (mode === 'whitelist') return '白名单模式：只采集并进入简报所选群/联系人及命中关键词的会话，其余跳过，可大幅降噪并节省简报 token。';
    if (mode === 'blacklist') return '黑名单模式：勾上的群和私聊不再取消息，简报、定时汇总、等你回复提醒和提问时都不看它们。';
    return '全部会话（默认）：收取所有最近群聊与私聊，不漏消息；直接勾选下方会话或填关键词会自动切换为黑名单。';
  }
  function syncIgnoreModeUi(panel) {
    if (!panel || !ignoreDraft) return;
    const isWhite = ignoreDraft.mode === 'whitelist';
    panel.querySelectorAll('input[name="ca-filter-mode"]').forEach(r => { r.checked = r.value === ignoreDraft.mode; });
    const hint = panel.querySelector('[data-slot="filter-hint"]');
    if (hint) hint.textContent = filterModeHint(ignoreDraft.mode);
    const listLegend = panel.querySelector('[data-slot="filter-list-legend"]');
    if (listLegend) listLegend.textContent = isWhite ? '白名单：只监控这些群和联系人' : '黑名单：汇总时忽略的群和联系人';
    const kwLegend = panel.querySelector('[data-slot="filter-kw-legend"]');
    if (kwLegend) kwLegend.textContent = isWhite ? '按名称关键词加入白名单' : '按名称关键字忽略';
    const kwLabel = panel.querySelector('[data-slot="filter-kw-label"]');
    if (kwLabel) {
      kwLabel.innerHTML = isWhite
        ? `名称包含这些词的群或私聊也纳入监控（逗号分隔，不分大小写）<input type="text" data-f="allowKeywords" value="${esc(ignoreDraft.allowKeywords)}" placeholder="如：项目，研发，周会" style="width:280px">`
        : `名称包含这些词的群或私聊也忽略（逗号分隔，不分大小写）<input type="text" data-f="ignoreKeywords" value="${esc(ignoreDraft.ignoreKeywords)}" placeholder="如：通知，值班，闲聊" style="width:280px">`;
    }
    const addBtn = panel.querySelector('[data-x="filter-add-id"]');
    if (addBtn) addBtn.textContent = isWhite ? '加入白名单' : '加入黑名单';
    drawIgnoreList(panel);
  }
  function ignoreTab() {
    const s = data.settings;
    const restored = ignoreDraftRestore;
    ignoreDraftRestore = null;
    const mode = restored?.mode || effectiveFilterMode(s);
    ignoreDraft = restored || {
      mode,
      allowChecked: new Map((s.allowConversations || []).map(c => [String(c.id), c])),
      ignoreChecked: new Map((s.ignoreConversations || []).map(c => [String(c.id), c])),
      allowKeywords: (s.allowKeywords || []).join('，'),
      ignoreKeywords: (s.ignoreKeywords || []).join('，'),
      custom: new Map(),
      page: 0, query: '', kind: 'all',
    };
    const hasConv = ignoreCandidates().length > 0;
    const minSec = Number(s.pollIntervalMinSec || 3);
    const intervalOpts = [3, 5, 10, 15, 30].map(v => `<option value="${v}"${minSec === v ? ' selected' : ''}>${v === 3 ? '3 秒（默认）' : v + ' 秒'}</option>`).join('');
    const isWhite = mode === 'whitelist';
    return `<fieldset class="col"><legend>收集哪些数据（改了立即生效）</legend>
        <div class="ca-row"><label><input type="checkbox" data-f="collectMeetings"${s.collectMeetings !== false ? ' checked' : ''}>收集会议（WeLink 会议和日程）</label>
          <label><input type="checkbox" data-f="collectGroups"${s.collectGroups !== false ? ' checked' : ''}>收集 WeLink 群聊</label>
          <label title="单次 WeLink 查询之间的最小间隔，遇 429 限流会自动逐级退避">请求间隔下限<select data-f="pollIntervalMinSec">${intervalOpts}</select></label>
          <span class="ca-note" data-slot="collect-msg" role="status"></span></div>
        <p class="ca-note">关掉后助理不再读取对应内容，简报、提醒和提问都不看它们；私聊、邮件和「手机」页不受影响。遇 429 限流时自动逐级退避。</p></fieldset>
      <fieldset class="col"><legend data-slot="filter-list-legend">${isWhite ? '白名单：只监控这些群和联系人' : '黑名单：汇总时忽略的群和联系人'}</legend>
        <div class="ca-row ca-filter-modes" role="radiogroup" aria-label="WeLink 消息筛选模式">
          <label><input type="radio" name="ca-filter-mode" value="all"${mode === 'all' ? ' checked' : ''}>全部会话（默认）</label>
          <label><input type="radio" name="ca-filter-mode" value="blacklist"${mode === 'blacklist' ? ' checked' : ''}>黑名单（忽略所选）</label>
          <label><input type="radio" name="ca-filter-mode" value="whitelist"${mode === 'whitelist' ? ' checked' : ''}>白名单（只看所选）</label>
        </div>
        <p class="ca-note" data-slot="filter-hint">${esc(filterModeHint(mode))}</p>
        ${hasConv ? `<div class="ca-row"><input type="text" data-f="ignore-search" placeholder="按名称或 ID 筛选" style="width:200px">
          <select data-f="ignore-kind" aria-label="会话类型"><option value="all">群和私聊</option><option value="group">只看群</option><option value="p2p">只看私聊</option></select>
          <span class="ca-note" data-slot="ignore-count"></span></div>
        <div class="ca-ignore-grid" data-slot="ignore-list"></div>
        <div class="ca-row" data-slot="ignore-pager"></div>`
        : `<p class="ca-note">还没有最近会话可选：先在「WeLink 与邮箱」扫码登录、取一次数据，回到这里就会列出最近的群和私聊；也可以直接按会话 ID 或名称关键字录入。</p>${data.cliFound ? '<div class="ca-row"><button type="button" class="ca-btn small" data-ca="refresh">刷新数据</button></div>' : ''}`}
        <details class="ca-manual-add"><summary class="ca-note">按会话 ID 或联系人账号手动添加…</summary>
          <div class="ca-row"><input type="text" data-f="filter-manual-id" placeholder="群 ID 或联系人账号" style="width:190px;min-width:160px">
            <input type="text" data-f="filter-manual-name" placeholder="备注名称（可选）" style="width:150px;min-width:130px">
            <select data-f="filter-manual-kind" aria-label="手动添加类型"><option value="group">群聊</option><option value="p2p">私聊</option></select>
            <button type="button" class="ca-btn small" data-x="filter-add-id">${isWhite ? '加入白名单' : '加入黑名单'}</button></div></details></fieldset>
      <fieldset class="col"><legend data-slot="filter-kw-legend">${isWhite ? '按名称关键词加入白名单' : '按名称关键字忽略'}</legend>
        <label data-slot="filter-kw-label">${isWhite
          ? `名称包含这些词的群或私聊也纳入监控（逗号分隔，不分大小写）<input type="text" data-f="allowKeywords" value="${esc(ignoreDraft.allowKeywords)}" placeholder="如：项目，研发，周会" style="width:280px">`
          : `名称包含这些词的群或私聊也忽略（逗号分隔，不分大小写）<input type="text" data-f="ignoreKeywords" value="${esc(ignoreDraft.ignoreKeywords)}" placeholder="如：通知，值班，闲聊" style="width:280px">`}</label></fieldset>
      <div class="ca-row end"><span class="ca-note" data-slot="ignore-msg" role="status"></span><button type="button" class="ca-btn primary" data-x="ignore-save">保存</button></div>`;
  }
  function drawIgnoreList(panel) {
    const host = panel.querySelector('[data-slot="ignore-list"]');
    if (!host || !ignoreDraft) return;
    const checked = activeFilterMap();
    const q = ignoreDraft.query.trim().toLowerCase();
    const all = ignoreCandidates();
    const { findDuplicateNames } = require('../core/company-assistant/identity');
    const dups = findDuplicateNames(all.filter(c => !c.group).map(c => [c.id, c.name]));
    const rows = all.filter(c => (ignoreDraft.kind === 'all' || (ignoreDraft.kind === 'group') === c.group) && (!q || String(c.name).toLowerCase().includes(q) || String(c.id).toLowerCase().includes(q)));
    const pages = Math.max(1, Math.ceil(rows.length / IGNORE_PAGE));
    ignoreDraft.page = Math.min(ignoreDraft.page, pages - 1);
    const shown = rows.slice(ignoreDraft.page * IGNORE_PAGE, (ignoreDraft.page + 1) * IGNORE_PAGE);
    host.innerHTML = shown.length ? shown.map(c => {
      const tip = !c.group && c.name !== c.id && (c.nameDuplicate || dups.has(c.name)) ? `${c.name}（${c.id}）` : c.name;
      return `<label title="${esc(tip)}"><input type="checkbox" data-ignore-id="${esc(c.id)}"${checked.has(c.id) ? ' checked' : ''}><span class="ca-tag">${c.group ? '群' : '私聊'}</span><span class="ca-ignore-name">${esc(c.name)}</span></label>`;
    }).join('')
      : '<p class="ca-note">没有符合筛选的会话。</p>';
    const countEl = panel.querySelector('[data-slot="ignore-count"]');
    if (countEl) countEl.textContent = `已勾选 ${checked.size} 个`;
    const pagerEl = panel.querySelector('[data-slot="ignore-pager"]');
    if (pagerEl) pagerEl.innerHTML = pages > 1 ? `<button type="button" class="ca-btn small" data-ignore-page="-1"${ignoreDraft.page ? '' : ' disabled'}>上一页</button><span class="ca-note">第 ${ignoreDraft.page + 1} / ${pages} 页，共 ${rows.length} 个</span><button type="button" class="ca-btn small" data-ignore-page="1"${ignoreDraft.page < pages - 1 ? '' : ' disabled'}>下一页</button>` : '';
  }
  // 收集开关勾一下就保存：保存中先禁用并写「正在保存…」，成功写清现在的状态，失败退回原勾选并说原因。
  async function saveCollect(panel, box) {
    const msg = panel.querySelector('[data-slot="collect-msg"]'), on = box.checked, f = box.dataset.f;
    const label = f === 'collectMeetings' ? '会议收集' : '群聊收集';
    box.disabled = true; if (msg) msg.textContent = '正在保存…';
    try {
      await call('set-settings', { [f]: on });
      await load();
      const text = on ? `已打开${label}，下一轮取数起生效` : `已关${label}：不再读取${f === 'collectMeetings' ? '会议和日程' : '任何群消息'}`;
      if (msg) msg.textContent = text + '。';
      showMessage?.(text);
    } catch (error) { box.checked = !on; if (msg) msg.textContent = '没有保存：' + error.message; }
    finally { box.disabled = false; }
  }
  function mountIgnoreTab(panel) {
    const lookupById = () => new Map(ignoreCandidates().map(c => [c.id, c]));
    drawIgnoreList(panel);
    const search = panel.querySelector('[data-f="ignore-search"]'), kind = panel.querySelector('[data-f="ignore-kind"]');
    if (search) search.oninput = () => { ignoreDraft.query = search.value; ignoreDraft.page = 0; drawIgnoreList(panel); };
    if (kind) kind.onchange = () => { ignoreDraft.kind = kind.value; ignoreDraft.page = 0; drawIgnoreList(panel); };
    const body = panel.querySelector('.ca-tab-body');
    body.oninput = e => {
      const f = e.target?.dataset?.f;
      if (f === 'ignoreKeywords') {
        ignoreDraft.ignoreKeywords = e.target.value;
        if (ignoreDraft.mode === 'all' && e.target.value.trim()) {
          ignoreDraft.mode = 'blacklist';
          panel.querySelectorAll('input[name="ca-filter-mode"]').forEach(r => { r.checked = r.value === 'blacklist'; });
          const hint = panel.querySelector('[data-slot="filter-hint"]'); if (hint) hint.textContent = filterModeHint('blacklist');
        }
      } else if (f === 'allowKeywords') {
        ignoreDraft.allowKeywords = e.target.value;
      }
    };
    body.onchange = e => {
      if (e.target?.name === 'ca-filter-mode') {
        const kwIgnore = panel.querySelector('[data-f="ignoreKeywords"]');
        const kwAllow = panel.querySelector('[data-f="allowKeywords"]');
        if (kwIgnore) ignoreDraft.ignoreKeywords = kwIgnore.value;
        if (kwAllow) ignoreDraft.allowKeywords = kwAllow.value;
        ignoreDraft.mode = e.target.value;
        syncIgnoreModeUi(panel);
        return;
      }
      const f = e.target?.dataset?.f;
      if (f === 'collectMeetings' || f === 'collectGroups') { void saveCollect(panel, e.target); return; }
      if (f === 'pollIntervalMinSec') {
        const sel = e.target, msg = panel.querySelector('[data-slot="collect-msg"]'), sec = Number(sel.value || 3);
        sel.disabled = true; if (msg) msg.textContent = '正在保存…';
        void call('set-settings', { pollIntervalMinSec: sec }).then(async () => {
          await load();
          if (msg) msg.textContent = `已设请求最小间隔为 ${sec} 秒。`;
        }).catch(err => { if (msg) msg.textContent = '没有保存：' + err.message; }).finally(() => { sel.disabled = false; });
        return;
      }
      const id = e.target?.dataset?.ignoreId;
      if (!id) return;
      if (ignoreDraft.mode === 'all' && e.target.checked) {
        ignoreDraft.mode = 'blacklist';
        panel.querySelectorAll('input[name="ca-filter-mode"]').forEach(r => { r.checked = r.value === 'blacklist'; });
        const hint = panel.querySelector('[data-slot="filter-hint"]'); if (hint) hint.textContent = filterModeHint('blacklist');
      }
      const checked = activeFilterMap(), byId = lookupById();
      if (e.target.checked) checked.set(id, byId.get(id) || { id, name: id }); else checked.delete(id);
      const n = panel.querySelector('[data-slot="ignore-count"]'); if (n) n.textContent = `已勾选 ${checked.size} 个`;
    };
    body.onclick = e => {
      if (e.target?.dataset?.x === 'filter-add-id') {
        const idInput = panel.querySelector('[data-f="filter-manual-id"]');
        const nameInput = panel.querySelector('[data-f="filter-manual-name"]');
        const kindSel = panel.querySelector('[data-f="filter-manual-kind"]');
        const msg = panel.querySelector('[data-slot="ignore-msg"]');
        const id = String(idInput?.value || '').trim().slice(0, 120);
        if (!id) { if (msg) msg.textContent = '请先输入群 ID 或联系人账号。'; return; }
        const name = String(nameInput?.value || '').trim().slice(0, 60) || id;
        const group = (kindSel?.value || 'group') === 'group';
        const entry = { id, name, group };
        if (ignoreDraft.mode === 'all') ignoreDraft.mode = 'blacklist';
        ignoreDraft.custom.set(id, entry);
        activeFilterMap().set(id, entry);
        if (idInput) idInput.value = '';
        if (nameInput) nameInput.value = '';
        if (!panel.querySelector('[data-slot="ignore-list"]')) {
          ignoreDraftRestore = {
            ...ignoreDraft,
            ignoreKeywords: panel.querySelector('[data-f="ignoreKeywords"]')?.value ?? ignoreDraft.ignoreKeywords,
            allowKeywords: panel.querySelector('[data-f="allowKeywords"]')?.value ?? ignoreDraft.allowKeywords,
          };
          openSettings('ignore');
          const msgAfter = panel.querySelector('[data-slot="ignore-msg"]');
          if (msgAfter) msgAfter.textContent = `已将「${name}」加入${ignoreDraft.mode === 'whitelist' ? '白名单' : '黑名单'}，点保存生效。`;
          return;
        }
        syncIgnoreModeUi(panel);
        if (msg) msg.textContent = `已将「${name}」加入${ignoreDraft.mode === 'whitelist' ? '白名单' : '黑名单'}，点保存生效。`;
        return;
      }
      const step = Number(e.target?.dataset?.ignorePage || 0);
      if (!step) return;
      ignoreDraft.page = Math.max(0, ignoreDraft.page + step); drawIgnoreList(panel);
    };
    panel.querySelector('[data-x="ignore-save"]').onclick = async e => {
      const msg = panel.querySelector('[data-slot="ignore-msg"]');
      const kwIgnore = panel.querySelector('[data-f="ignoreKeywords"]');
      const kwAllow = panel.querySelector('[data-f="allowKeywords"]');
      if (kwIgnore) ignoreDraft.ignoreKeywords = kwIgnore.value;
      if (kwAllow) ignoreDraft.allowKeywords = kwAllow.value;
      const mode = ignoreDraft.mode;
      if (mode === 'whitelist' && !ignoreDraft.allowChecked.size && !String(ignoreDraft.allowKeywords || '').trim()) {
        msg.textContent = '白名单模式下请至少勾选/添加 1 个群或联系人，或填写名称关键词；如需收取全部会话，请先切回「全部会话（默认）」。';
        return;
      }
      e.target.disabled = true;
      try {
        const pollIntervalMinSec = Number(panel.querySelector('[data-f="pollIntervalMinSec"]')?.value || 3);
        const saved = await call('set-settings', {
          filterMode: mode,
          allowConversations: [...ignoreDraft.allowChecked.values()].map(c => ({ id: c.id, name: c.name, group: !!c.group })),
          allowKeywords: ignoreDraft.allowKeywords,
          ignoreConversations: [...ignoreDraft.ignoreChecked.values()].map(c => ({ id: c.id, name: c.name, group: !!c.group })),
          ignoreKeywords: ignoreDraft.ignoreKeywords,
          pollIntervalMinSec,
        });
        await load();
        msg.textContent = '已保存。' + ignoreSummary(saved?.settings || data.settings);
        showMessage?.(mode === 'whitelist' ? '已保存白名单：后续仅监控所选群和联系人' : mode === 'blacklist' ? '已保存：之后的简报、定时汇总、提醒和提问都不看这些会话' : '已保存：恢复全量收取全部会话');
      } catch (error) { msg.textContent = '没有保存：' + error.message; }
      finally { e.target.disabled = false; }
    };
  }

  function briefTab() {
    const s = data.settings, sc = data.scope;
    const opts = (list, cur, fmt = x => x) => list.map(x => `<option value="${x}"${String(x) === String(cur) ? ' selected' : ''}>${fmt(x)}</option>`).join('');
    // 2026-10-18：不再手动勾「关注群」，默认取回看时间内所有私聊和群。免打扰、置顶 welink-cli 拿不到（Q-1018-10），不做这两个设置。
    const last = sc ? `上次取到 ${sc.withMessages} 个会话（私聊 ${sc.p2p}、群 ${sc.withMessages - sc.p2p}）共 ${sc.messages} 条消息${sc.limited ? `，按设置只取了最近 ${sc.maxConversations} 个会话` : ''}。` : '还没取过数据：先扫码登录、点「刷新数据」。';
    // 自存的常用问题在输入框上方直接悬停 × 删除（5.5.11 起设置里不再重复列一份）。
    return `<fieldset class="col"><legend>聊天记录范围（今天、提醒和对话都用这份数据）</legend>
        <div class="ca-row"><label>回看最近<select data-f="lookbackHours">${opts([12, 24, 36, 48, 72], s.lookbackHours, x => x + ' 小时')}</select></label>
          <label>会话个数<select data-f="maxConversations">${opts([0, 10, 20, 30], s.maxConversations, x => (Number(x) ? '最近 ' + x + ' 个' : '全部（默认）'))}</select></label></div>
        <p class="ca-note">平时更新有变化的会话、估计的置顶组并轮转核对，其余使用后台缓存；定期完整核对最近目录。即时提问只补查变化和置顶会话，并标明缓存时间。每个会话按回看时间翻页，未取全会显示原因。目录外从未发现的会话仍可能遗漏。</p>
        <p class="ca-note">${last}</p>
        <div class="ca-row"><span class="ca-note" data-slot="ignore-summary">${esc(ignoreSummary(s))}</span><button type="button" class="ca-btn small" data-ca="settings-tab:ignore">设置白/黑名单与忽略</button></div></fieldset>
      <fieldset><legend>提醒</legend>
        <label>关注词（逗号分隔）<input type="text" data-f="keywords" value="${esc(s.keywords.join('，'))}"></label>
        <label>定时汇总<select data-f="digestHours">${opts([0, 1, 2, 4], s.digestHours, x => x ? '每 ' + x + ' 小时' : '关闭')}</select></label>
        <p class="ca-note">工作日 9:00–20:00 汇总私聊超过 30 分钟未回、@你后尚未在群里发言、今明到期的承诺和重要未读邮件。有新增才通知，不占每小时提醒名额；开启后不单独发「等你回复」，关闭后按下方时长提醒。使用本机已获取的数据。</p>
        <label>等你回复超过<select data-f="waitHours">${opts([1, 2, 3, 4, 6, 8, 12, 24], s.waitHours, x => x + ' 小时')}</select>提醒</label>
        <label title="谁在等你回复由规则判断，不依赖模型。开着时，工作日 9/13/19 点有公司模型接口就再让 AI 看一遍规则拿不准的会话（只走接口，不开会话），没有接口就只按规则；关掉后不再定时跑，可随时点「立即复核」手动跑一次。">AI 复核等你回复<select data-f="aiReview">${opts(['on', 'off'], s.aiReview === false ? 'off' : 'on', x => (x === 'on' ? '开（工作日定时）' : '关（只手动复核）'))}</select></label>
        <label>开会前<select data-f="prepMinutes">${opts([5, 10, 15, 20, 30], s.prepMinutes, x => x + ' 分钟')}</select>出准备卡</label>
        <label>每小时最多<select data-f="maxPerHour">${opts([1, 2, 3, 4, 5], s.maxPerHour, x => x + ' 条')}</select></label></fieldset>
      <fieldset><legend>时间</legend>
        <label title="工作日到点请 AI 挑重点并发一条「今日简报」通知；不开时「今天」栏只按规则列清单，可随时点「重新整理」"><input type="checkbox" data-f="dailyBrief"${s.dailyBrief ? ' checked' : ''}>每日 AI 简报</label>
        <label>简报（工作日）<input type="time" data-f="briefTime" value="${esc(s.briefTime)}"></label>
        <label>下班前小结<input type="time" data-f="summaryTime" value="${esc(s.summaryTime)}"></label>
        <label>自动取数据间隔<select data-f="refreshMinutes">${opts([5, 10, 15, 30, 60], s.refreshMinutes, x => x + ' 分钟')}</select></label></fieldset>
      <fieldset class="col"><legend>助理记忆</legend><div data-slot="assistant-memory"><p class="ca-note">正在读取…</p></div></fieldset>
      <div class="ca-row end"><button type="button" class="ca-btn primary" data-x="save">保存</button></div>`;
  }

  // 会议室已是左栏独立页面（2026-11-04 起助理页不再放会议室状态、消息和设置页签）；PPT 素材库在左栏 PPT 页（5.5.11 起设置里不再有 PPT 页签）。
  function openSettings(tab) {
    const panel = page.querySelector('[data-slot="panel"]');
    const current = TABS.some(([k]) => k === tab) ? tab : (panel.dataset.kind === 'settings' && TABS.some(([k]) => k === panel.dataset.tab) && panel.dataset.tab) || 'brief';
    panel.dataset.kind = 'settings'; panel.dataset.tab = current; panel.hidden = false;
    // 面板定位在 ca-main 内，保留侧栏可操作。
    panel.innerHTML = `<div class="ca-settings" role="dialog" aria-label="助理设置">
      <div class="ca-settings-head"><h3>助理设置</h3><div class="ca-tabs" role="tablist">${TABS.map(([k, label]) => `<button type="button" role="tab" class="ca-tab${k === current ? ' on' : ''}" aria-selected="${k === current}" data-ca="settings-tab:${k}">${label}</button>`).join('')}</div>
        <button type="button" class="ca-btn small" data-ca="close-panel">关闭</button></div>
      <div class="ca-tab-body" data-tab="${current}">${current === 'brief' ? briefTab() : current === 'ignore' ? ignoreTab() : current === 'welink' ? welinkTab() : current === 'pet' ? '<div data-slot="pet-tab"></div>' : ''}</div></div>`;
    if (current !== 'phone') { clearInterval(phoneTimer); phoneTimer = null; }
    if (current === 'model') { void mountModelTab(panel); return; }
    if (current === 'phone') { void mountPhoneTab(panel); return; }
    if (current === 'pet') {
      const host = panel.querySelector('[data-slot="pet-tab"]');
      try { require('./hub-pet/pet-settings-tab.js').mountPetSettingsTab(host, { ipcRenderer, window, document }); }
      catch (error) { host.innerHTML = `<p class="ca-note">桌宠设置没能打开：${esc(error.message)}</p>`; }
      return;
    }
    if (current === 'ignore') { mountIgnoreTab(panel); return; }
    if (current === 'brief') require('./company-assistant-memory').mountMemory(panel.querySelector('[data-slot="assistant-memory"]'), { call, showMessage });
    if (current === 'welink') {
      panel.querySelector('[data-x="mail"]').onclick = e => setupMail(panel.querySelector('[data-f="email"]'), panel.querySelector('[data-f="mail-msg"]'), e.target).then(() => { if (panel.dataset.tab === 'welink') openSettings('welink'); });
      panel.querySelector('[data-x="name"]').onclick = async () => { try { await call('set-settings', { myName: panel.querySelector('[data-f="myName"]').value }); await load(); showMessage?.('名字已保存'); } catch (error) { showMessage?.('没有保存：' + error.message); } };
      return;
    }
    panel.querySelector('[data-x="save"]').onclick = async e => {
      const v = f => panel.querySelector(`[data-f="${f}"]`).value;
      e.target.disabled = true;
      try {
        await call('set-settings', {
          lookbackHours: Number(v('lookbackHours')), maxConversations: Number(v('maxConversations')),
          keywords: v('keywords'), waitHours: Number(v('waitHours')), aiReview: v('aiReview') !== 'off', digestHours: Number(v('digestHours')), prepMinutes: Number(v('prepMinutes')), maxPerHour: Number(v('maxPerHour')),
          briefTime: v('briefTime'), summaryTime: v('summaryTime'), refreshMinutes: Number(v('refreshMinutes')),
          dailyBrief: panel.querySelector('[data-f="dailyBrief"]').checked,
        });
        panel.hidden = true; panel.innerHTML = ''; panel.dataset.kind = ''; await load(); showMessage?.('助理设置已保存');
      } catch (error) { e.target.disabled = false; showMessage?.('没有保存：' + error.message); }
    };
  }

  async function mountModelTab(panel, account = 'personal') {
    const host = panel.querySelector('.ca-tab-body');
    host.textContent = '正在读取模型与供应商…';
    try {
      const info = await call('model-settings', { account });
      if (panel.dataset.tab !== 'model' || panel.hidden) return;
      const choices = require('../core/codeagent-model-choice');
      const selected = info.choice ? choices.choiceValue({ id: info.choice.model, ...info.choice, provider: info.choice.codeagentModelProvider,
        providerLabel: info.choice.codeagentModelProviderLabel, menuLabel: info.choice.codeagentModelMenuLabel }) : '';
      host.innerHTML = `<div id="fa-assistant-settings" data-feature-agents="assistant,avatar"></div><fieldset><legend>CodeAgent 默认模型与供应商</legend>${info.accounts?.length > 1 ? `<label>账号<select data-model-account>${info.accounts.map(a => `<option value="${esc(a.id)}"${a.id === account ? ' selected' : ''}>${esc(a.label)}</option>`).join('')}</select></label>` : ''}<label>模型与供应商 <select data-model-choice><option value="">沿用默认模型，同名时用手动供应商</option>${info.options.filter(o => o.provider).map(o => `<option value="${esc(choices.choiceValue(o))}"${choices.choiceValue(o) === selected ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label></fieldset>
        ${info.manual ? `<p>手动会话：${esc(info.manual.model)} · ${esc(info.manual.codeagentModelProviderLabel || info.manual.codeagentModelProvider)}</p>` : ''}
        <div class="ca-row"><button class="ca-btn primary" type="button" data-model-save>保存</button><span data-model-message role="status"></span></div>`;
      const accountInput = host.querySelector('[data-model-account]');
      if (accountInput) accountInput.onchange = () => { void mountModelTab(panel, accountInput.value); };
      host.querySelector('[data-model-save]').onclick = async e => {
        e.target.disabled = true;
        try { await call('set-model-choice', { account, value: host.querySelector('[data-model-choice]').value }); void window.__featureAgents?.refresh(); host.querySelector('[data-model-message]').textContent = '已保存，下次任务起生效'; }
        catch (error) { host.querySelector('[data-model-message]').textContent = error.message; }
        finally { e.target.disabled = false; }
      };
    } catch (error) { if (panel.dataset.tab === 'model') host.textContent = error.message; }
  }

  const onResize = () => place();
  async function open(options) {
    build(); closeOtherPanels();
    window.__companyRoomsHide?.();
    window.__companyMeetingHide?.(); window.__assistantHide?.(); window.__wirelessHide?.(); window.__companyForumHide?.(); window.__companyAttendanceHide?.(); window.__companyW3Hide?.(); window.__profileHide?.();
    // 规则、写作、研究等整页面板也关掉（同云端页），不然从这些页切过来会叠在一起。
    for (const name of ['__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[name]?.(); window.setShellNavActive?.('company-assistant');
    const wasHidden = page.hidden;
    page.hidden = false; document.body.classList.add('company-assistant-page-open'); place();
    if (wasHidden) firstPaint = true;
    const btn = nav(); btn?.classList.add('active'); btn?.classList.remove('has-unread');
    window.addEventListener('resize', onResize);
    clearInterval(timer); timer = null;
    if (await gate.check()) await startData(options);
  }
  // 「助理页在用」（包1）＝窗口可见（real-visibility：未最小化、未收托盘）、助理页是当前页、助理开着；
  // 任何一条不满足就立即报 open:false，主进程据此停预开、停窗口外的登录核对。全屏浮层遮挡不算离开。
  let viewSent = null;
  const pageInUse = () => !!page && !page.hidden && !document.hidden && (!gate || gate.isOn());
  function reportView(force = false) {
    const inUse = pageInUse();
    if (!force && inUse === viewSent) return;
    viewSent = inUse;
    void ipcRenderer.invoke('company-assistant:page-view', { open: inUse }).catch(() => {});
  }
  // 窗口收起/恢复：立即报；恢复时补读一次状态。
  document.addEventListener('visibilitychange', () => { const was = viewSent; reportView(); if (!was && viewSent) void load().catch(() => {}); });
  // 在助理页里关掉助理（页头「关闭」或设置菜单）：停掉页面轮询并报关（门禁先重画，这里下一拍再看）。
  window.addEventListener('hub-optional-features', () => setTimeout(() => {
    if (gate && !gate.isOn()) { clearInterval(timer); timer = null; clearInterval(tick); tick = null; initialBrief = null; }
    reportView();
  }, 0));
  async function startData(options) {
    if (!page || page.hidden) return;
    // 开启后才测 CodeAgent（未开启的提示层不读任何数据）；结果出来后重画输入框状态。
    void codeagentPref.refresh(ipcRenderer).then(() => { if (page && !page.hidden && data) render(); }).catch(() => {});
    // 门户待办在这页（原门户页已删）：打开时按需确认一次 w3 登录，不放进轮询的 load()；Cookie 未过期不开浏览器，主进程另有冷却与退避。
    if (window.__optionalFeatures?.get?.('w3')?.on !== false) void ipcRenderer.invoke('w3-login:ensure', { page: 'w3' }).catch(() => {});
    // 告诉主进程助理页在用（20 秒一报）：窗口最小化、收托盘时不报也不刷，见 reportView。
    reportView(true);
    clearInterval(timer); timer = setInterval(() => { if (!pageInUse()) return; reportView(true); void load().catch(() => {}); }, 20000);
    clearInterval(tick); tick = setInterval(tickElapsed, 1000);
    const opening = initialBrief = { waiting: false };
    try {
      await load();
      if (opening !== initialBrief || page.hidden || !gate.isOn()) return;
      if (!data.brief && data.cliFound && data.auth?.state === 'unknown') {
        opening.waiting = true;
        return;
      }
      initialBrief = null;
      // 打开页面时今天还没有简报：当场生成（工作日、非工作日都可以手动看）。
      if (!data.brief && connectionState(data).kind === 'online') {
        if (options?.backgroundBrief) {
          void generateBrief(true).catch(error => showMessage?.('简报生成失败：' + error.message));
        } else await generateBrief(true);
      }
    } catch (error) { showMessage?.('助理状态读取失败：' + error.message); }
  }
  let installRun = null, lastInstallPhase = null;
  function close() {
    initialBrief = null;
    if (typeof installRun !== 'undefined') { installRun?.stop?.(); installRun = null; }
    badges?.close(); badges = null;
    if (!page || page.hidden) return;
    page.hidden = true; document.body.classList.remove('company-assistant-page-open');
    document.getElementById('btn-company-assistant')?.classList.remove('active');
    clearInterval(timer); timer = null; clearInterval(tick); tick = null; clearInterval(phoneTimer); phoneTimer = null; window.removeEventListener('resize', onResize);
    clearInterval(w3Ticker); w3Ticker = null; // 门户读取中的秒数计时：页面关了就停，再打开时 load() 按状态重开（审查 P1）
    reportView();
  }
  nav();
  backstage.registerBackstageSource('assistant', {
    label: '助理',
    diagnose: async sid => {
      // 自检时重测一次 CodeAgent（装好之后不会一直显示「需配置」）；检测出错按「不知道」处理。
      try { await codeagentPref.refresh(ipcRenderer, { force: true }); } catch { /* 按已有结果 */ }
      // 只看最近一问且核对会话归属（#2660 复审：团队会话等独立会话不串污染普通助理会话）。
      const targetSid = sid || data?.session?.id || '';
      const sameSession = !targetSid || !data?.session?.id || data.session.id === targetSid;
      const chat = data?.chat || [], last = chat[chat.length - 1];
      const lastMatchesSession = !!last && !last.teamOwner && (!targetSid || !last.sessionId || last.sessionId === targetSid);
      const failed = lastMatchesSession && last.state === 'error' && !last.stopped;
      const sessionNotReady = sameSession ? Number(data?.session?.notReadySince) || 0 : 0;
      const chatNotReady = lastMatchesSession && (last.state === 'running' || last.state === 'queued') && last.notReadySince != null && !last.answeringAt && (!targetSid || last.sessionId === targetSid)
        ? Number(last.notReadySince) || 0 : 0;
      const notReadySince = sessionNotReady || chatNotReady;
      const sessionErr = sameSession ? (data?.session?.error || '') : '';
      const lastSendError = sameSession ? String(data?.session?.errorCode || '').trim() : '';
      const sessionKind = sameSession ? String(data?.session?.kind || '').trim() : '';
      const otherEngine = !!sessionKind && !/^codeagent(?:-|$)/i.test(sessionKind);
      return { error: (failed ? last.error : '') || sessionErr || '', ...(notReadySince > 0 ? { notReadySince } : {}), ...(lastSendError ? { lastSendError } : {}),
        gatewayError: failed ? last.gatewayError || null : null, area: 'codeagent',
        channel: data?.answerRoute ? 'gateway' : 'codeagent', capability: { codeagent: codeagentPref.detectedInstalled(), api: !!data?.answerRoute, ...(otherEngine ? { otherEngine: true } : {}) } };
    },
    emptyText: '助理还没有后台会话：问一句之后就会起会话，到时这里就能跳过去看它在做什么。',
    reopen: () => open(),
    // 会话关了：按原生身份恢复或新开一个（同「历史」按钮），再跳过去。
    recreate: async () => (await call('open-session')).sessionId,
  });
  // 侧栏「助理」一栏的占位行（助理会话还没打开时）点进来：恢复或新开助理会话，再选中它。
  window.__companyAssistantOpenSession = async () => {
    try { const r = await call('open-session'); close(); await openSession(r.sessionId); }
    catch (error) { showMessage?.('助理会话没能打开：' + error.message); }
  };
  // 主页的助理会话卡片点正文里的「出处」标签（renderer/turn-card-renderer.js）：打开助理页，右侧照常显示本机原文。
  window.__companyAssistantShowSource = async source => {
    const id = String(source || '');
    if (!id) return;
    await open();
    await openSource(id);
  };
  document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-company-assistant)')) close(); });
  // 助理没开时不拉数据（每日提醒、桌宠待办改动也会发这个事件）。
  ipcRenderer.on('company-w3:changed', () => { if (page && !page.hidden && data) void loadW3().then(async () => { try { data = await call('status'); } catch { /* 照旧 */ } render(); syncW3Ticker(); }).catch(() => {}); });
  ipcRenderer.on('w3-login:state', (_e, st) => { if (!w3ui.st) return; w3ui.w3 = st; if (page && !page.hidden && data) render(); });
  ipcRenderer.on('company-assistant:changed', () => { if (page && !page.hidden && (!gate || gate.isOn())) void load().catch(() => {}); });
  // 线路变了（改用免费模型、改选助理用的 Agent、配好 key）：页面开着才重读一次，输入框状态立刻跟上；页面关着不做事。
  for (const channel of ['feature-agents:changed', 'company-api:changed']) ipcRenderer.on(channel, () => { if (page && !page.hidden && (!gate || gate.isOn())) void load().catch(() => {}); });
  // CodeAgent 一键安装（含 known:codeagent-oneclick 与引导框）进入 done 时强制清缓存并刷新助理页（Codex P1-4）。
  ipcRenderer.on('codeagent-install:state', (_e, st) => {
    const phase = st?.phase || null, was = lastInstallPhase; lastInstallPhase = phase;
    if (phase === 'done' && was !== 'done') {
      void codeagentPref.refresh(ipcRenderer, { force: true }).then(() => {
        if (page && !page.hidden && (!gate || gate.isOn())) return load();
      }).catch(() => {});
    }
  });
  document.addEventListener('tool-version-changed', e => { if (['welink', 'ppt-doctor'].includes(e.detail?.tool) && page && !page.hidden) void load().then(() => { const panel = page.querySelector('[data-slot="panel"]'); if (e.detail.tool === 'welink' && panel?.dataset.kind === 'settings' && !panel.hidden) openSettings(); }).catch(() => {}); });
  ipcRenderer.on('company-assistant:notice', (_e, notice) => {
    // quiet：「想看再看」的提醒（简报已生成、下班小结…）只亮未读点、列进今天栏，不出轻提示（2026-12-11 提醒定级）
    if (notice?.title && !notice.quiet) showMessage?.(notice.title);
    if (!page || page.hidden) document.getElementById('btn-company-assistant')?.classList.add('has-unread');
  });
  // 点桌面通知：打开助理页（主进程用固定编号 company-assistant）。
  ipcRenderer.on('desktop-notification:open-session', (_e, payload) => { if (payload?.sessionId === 'company-assistant') void fromPet({ noticeId: payload.noticeId }); });
  window.addEventListener('hub-pet:open-assistant', e => { void fromPet(e.detail || {}).catch(error => showMessage?.(error.message)); });
  return { open, close, isOpen: () => !!page && !page.hidden };
}
module.exports = { createCompanyAssistantPage, BRIEF_FIRST_WAIT, noBriefHtml, latestNotices, todayStatus, shortMeetingText, shanghaiClock, shanghaiDay, meetingWhen, dayTitle, visibleChat, splitLegacyCoverage, answerCoverage, sourceLabels, tagSources, todayFolded, saveTodayFolded, TODAY_FOLD_KEY, secondsText, waitPhase };
