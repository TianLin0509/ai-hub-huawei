'use strict';
// 「三大功能共创调研」活动（2026-12-04 起两周）：数字分身、社区与团队、PPT 三项功能，面向所有用户征集真实建议。
// - 主页活动卡与「提 issue 有奖」卡并排（同一行），右上角 × 一键收起；
//   标题自动带【调研·分身】【调研·社区】【调研·PPT】前缀；本机内源直连不可用时，把写好的内容带进「一键反馈」窗口接着发；
// - 细则沿用 issue-reward.js 的就地展开（同一套 data-ir 标记，由那边的文档级点击统一处理，Issue #73）。
// 活动时间、获奖名单在 core/feature-survey-config.json 里改；样式在 styles/feature-survey.css，颜色全走主题变量。
(() => {
  const KEY = 'hub:featureSurvey:v1:dismissed';
  const VIEW = '三大功能共创调研';
  const TITLE = '三大功能共创调研';
  const SLOGAN = '这三项功能接下来怎么长，由你说了算';
  const PITCH = '这三项是大家用得最多、也最想变好的功能。说说你的真实用法、卡点和最想要的能力，每一条我们都会认真读。';
  const FEATURES = [
    { id: 'avatar', name: '数字分身', tag: '【调研·分身】', icon: '🪞',
      qs: ['你最常让分身替你做什么？', '哪里最让你觉得不像你、用不顺？', '最希望它新增什么本领？'] },
    { id: 'community', name: '社区与团队', tag: '【调研·社区】', icon: '👥',
      qs: ['你在社区、团队里最常做什么？', '和别人协作时最卡你的地方是什么？', '最希望新增什么玩法或功能？'] },
    { id: 'ppt', name: 'PPT', tag: '【调研·PPT】', icon: '📊',
      qs: ['你最常用它做哪类 PPT？', '出图、改稿、转可编辑，哪一步最卡？', '最希望它新增什么能力？'] },
  ];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = text => window.__hubToast?.(text);

  function loadConfig() {
    const fallback = { start: '2026-12-04', end: '2026-12-17', topN: 5, winners: [] };
    try { return { ...fallback, ...require('../core/feature-survey-config.json') }; } catch { return fallback; }
  }
  const CONFIG = loadConfig();
  const mmdd = iso => String(iso || '').slice(5);
  // 活动所处阶段：未开始 / 进行中（附剩余天数，含当天）/ 已结束。日期按本机当天比较。
  function period(now = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const phase = today < CONFIG.start ? 'before' : today > CONFIG.end ? 'over' : 'on';
    const daysLeft = phase === 'on' ? Math.round((Date.parse(CONFIG.end) - Date.parse(today)) / 86400000) + 1 : 0;
    const daysSinceEnd = phase === 'over' ? Math.round((Date.parse(today) - Date.parse(CONFIG.end)) / 86400000) : 0;
    return { phase, daysLeft, daysSinceEnd, start: mmdd(CONFIG.start), end: mmdd(CONFIG.end) };
  }
  const hasWinners = () => Array.isArray(CONFIG.winners) && CONFIG.winners.length > 0;
  // 当前该怎么显示（每次打开窗口、回到主页时重算，不在加载时算一次就定死）：
  // 结束后不再收建议，按钮置灰「活动已结束，感谢参与」；结束满 7 天自动隐藏主页卡，配置了获奖名单的继续显示、按钮改为查看名单。
  function phaseState(now = new Date()) {
    const p = period(now);
    const ended = p.phase === 'over';
    const badge = ended ? '已结束' : p.phase === 'before' ? `${p.start} 开始` : `还剩 ${p.daysLeft} 天`;
    const winners = hasWinners();
    return {
      ended, badge,
      hideCard: ended && p.daysSinceEnd > 7 && !winners,
      goLabel: ended ? (winners ? '查看获奖名单 ›' : '活动已结束，感谢参与') : '去提建议 ›',
      goDisabled: ended && !winners,
    };
  }
  const featureOf = id => FEATURES.find(f => f.id === id) || null;

  // 标题：前缀 + 用户填的标题；没填就取正文第一句（前缀便于后台按功能筛选）。
  function titleFor(featureId, title, desc) {
    const f = featureOf(featureId);
    if (!f) return '';
    const own = String(title || '').replace(/\s+/g, ' ').trim();
    // 点引导问题带进来的那一行是提问不是建议，取标题时跳过。
    const asked = new Set(FEATURES.flatMap(x => x.qs).map(x => x.replace(/[？?]$/, '')));
    const first = String(desc || '').split(/[\r\n。！？!?；;]/).map(s => s.trim()).find(s => s && !asked.has(s)) || '';
    const body = (own || first).replace(/^【调研·[^】]*】\s*/, '');
    const room = 60 - f.tag.length;
    return f.tag + (body.length > room ? body.slice(0, room - 1) + '…' : body);
  }
  function descriptionFor(featureId, desc) {
    const f = featureOf(featureId);
    return `${String(desc || '').trim()}\n\n—— 来自「${VIEW}」· ${f ? f.name : ''} ——`;
  }

  function rulesItems() {
    const p = period();
    return [
      `活动时间：${p.start} 至 ${p.end}（含当天）`,
      '参与方式：在本页选一项功能，写下真实用法、卡点或期望，一键提交；每人可提多条',
      '评分：被采纳的建议由 AI 按真实性、具体程度、可落地性、影响面四个维度打分',
      `奖励：评分最高的 Top ${CONFIG.topN} 位用户，可获得 Gemini Ultra 会员体验`,
      '公布：活动结束后在本页公布获奖昵称',
    ];
  }
  // 细则按钮与列表沿用 issue-reward.js 的标记（data-ir="rules" / data-ir-box / data-ir-rules），点一下就地展开。
  const rulesButton = text => `<button type="button" class="ir-rules" data-ir="rules" aria-expanded="false">${text}</button>`;
  const rulesList = () => '<ol class="ir-rules-list" data-ir-rules hidden>' + rulesItems().map(r => `<li>${esc(r)}</li>`).join('') + '</ol>';
  const rewardLine = () => `评分 Top ${CONFIG.topN} 可获 Gemini Ultra 会员体验`;
  const winnersHtml = () => (hasWinners()
    ? `<div class="fs-winners" data-fs="winners">🏆 获奖名单：${esc(CONFIG.winners.join('、'))}</div>` : '');

  function injectStyle() {
    if (document.getElementById('feature-survey-style')) return;
    const link = Object.assign(document.createElement('link'), { id: 'feature-survey-style', rel: 'stylesheet', href: 'styles/feature-survey.css' });
    document.head.append(link);
  }

  // ---------- 主页活动卡 ----------
  const dismissed = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  function dismiss(card) {
    try { localStorage.setItem(KEY, '1'); } catch {}
    card.classList.add('ir-leaving');
    setTimeout(() => card.remove(), 220);
    // 提示盘点 T92：卡片收起即反馈，不再弹 toast。
  }
  // 批 D D31：活动卡只在主页出现前 SHOW_DAYS 个不同的日子，之后自动不再显示（点 × 仍是立即收起）。
  const SHOW_DAYS = 3;
  const DAYS_KEY = 'hub:featureSurvey:v1:shownDays';
  function shownDaysAllow() {
    const now = new Date(), pad = n => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    let days = [];
    try { days = JSON.parse(localStorage.getItem(DAYS_KEY) || '[]'); if (!Array.isArray(days)) days = []; } catch { days = []; }
    if (days.includes(today)) return true;
    if (days.length >= SHOW_DAYS) return false;
    try { localStorage.setItem(DAYS_KEY, JSON.stringify([...days, today])); } catch { /* 存不下就照常显示 */ }
    return true;
  }
  function mountCard() {
    if (dismissed() || document.getElementById('feature-survey-card') || phaseState().hideCard) return;
    const host = window.__issueReward?.activityRow?.();
    if (!host) return;
    if (!shownDaysAllow()) return;
    injectStyle();
    const card = document.createElement('section');
    card.className = 'ir-card fs-card';
    card.id = 'feature-survey-card';
    card.setAttribute('aria-label', TITLE);
    card.innerHTML = '<span class="ir-confetti" aria-hidden="true"></span>'
      + '<button type="button" class="ir-close" data-fs="close" title="收起，不再显示" aria-label="收起调研活动卡">×</button>'
      + '<div class="ir-gift fs-gift" aria-hidden="true">💡</div>'
      + '<div class="ir-main" data-ir-box>'
      + `<div class="ir-eyebrow"><span class="ir-badge fs-badge">共创调研</span><span data-fs="phase"></span></div>`
      + `<strong class="ir-title">${esc(SLOGAN)}</strong>`
      + `<p class="ir-text">数字分身 · 社区与团队 · PPT，${esc(rewardLine())}。</p>`
      + '<div class="ir-actions"><button type="button" class="ir-go" data-fs="go"></button>'
      + `${rulesButton('活动细则 ⓘ')}</div>${rulesList()}`
      + '</div>';
    card.addEventListener('click', event => {
      const act = event.target.closest('[data-fs]')?.dataset.fs;
      if (act === 'close') dismiss(card);
      else if (act === 'go') open();
    });
    host.append(card);
    paintCard(card);
    // 回到主页（卡片重新可见）或窗口重新获得焦点时重算剩余天数与是否已结束
    if (typeof IntersectionObserver === 'function') new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) paintCard(card); }).observe(card);
    window.addEventListener?.('focus', () => paintCard(card));
  }
  function paintCard(card) {
    const st = phaseState();
    if (st.hideCard) { card.remove(); return; }
    card.querySelector('[data-fs="phase"]').textContent = st.badge;
    const go = card.querySelector('[data-fs="go"]');
    go.textContent = st.goLabel;
    go.disabled = st.goDisabled;
  }

  // ---------- 调研窗口 ----------
  let dialog = null;
  let picked = '';
  let sending = false;
  let submitted = false;
  const q = name => dialog.querySelector(`[data-fs="${name}"]`);

  function featureCards() {
    return FEATURES.map(f => `<button type="button" class="fs-feature" data-fs-pick="${f.id}" role="radio" aria-checked="false">`
      + `<span class="fs-feature-head"><span class="fs-feature-icon" aria-hidden="true">${f.icon}</span><strong>${esc(f.name)}</strong><span class="fs-check" aria-hidden="true">✓</span></span>`
      + '<span class="fs-qs">' + f.qs.map(x => `<span class="fs-q">${esc(x)}</span>`).join('') + '</span>'
      + '</button>').join('');
  }

  function ensureDialog() {
    if (dialog) return dialog;
    injectStyle();
    dialog = document.createElement('dialog');
    dialog.className = 'app-update-dialog fs-dialog';
    dialog.setAttribute('aria-label', TITLE);
    dialog.innerHTML = `
      <div class="au-head"><div class="au-title"><strong>${esc(TITLE)}</strong><span>${esc(SLOGAN)}</span></div>
        <button type="button" class="au-close" data-fs="close" title="关闭">✕</button></div>
      <div class="au-body">
        <p class="fs-pitch">${esc(PITCH)}</p>
        <div class="ir-strip-box" data-ir-box><div class="ir-strip"><span class="ir-badge">🎁 <span data-fs="phase"></span></span>`
        + `<span class="ir-strip-text">${esc(rewardLine())}</span>${rulesButton('细则 ⓘ')}</div>${rulesList()}</div>
        ${winnersHtml()}
        <div class="au-section">1. 选一项功能（点问题可把它带进下方作答）</div>
        <div class="fs-features" role="radiogroup" aria-label="选择功能">${featureCards()}</div>
        <div class="au-section">2. 写下你的建议</div>
        <input class="fs-title" data-fs="title" maxlength="50" placeholder="一句话标题（可不填，自动取下方第一句）">
        <textarea class="fs-desc" data-fs="desc" rows="4" placeholder="先在上面选一项功能，再写你的真实用法、卡点或期望；越具体，越容易被采纳"></textarea>
        <div class="fs-hint"><span data-fs="prefix"></span>将以你的内源账号公开提交为 Issue，不含聊天内容</div>
        <div class="fs-msg" data-fs="msg" aria-live="polite"></div>
      </div>
      <div class="au-foot">
        <div class="fs-foot-left"><button type="button" class="au-btn" data-fs="mine">我的反馈</button></div>
        <button type="button" class="au-btn" data-fs="cancel">关闭</button>
        <button type="button" class="au-btn primary" data-fs="submit">提交建议</button>
      </div>`;
    document.body.appendChild(dialog);
    dialog.addEventListener('click', event => {
      const pick = event.target.closest('[data-fs-pick]');
      if (pick) {
        const qEl = event.target.closest('.fs-q');
        select(pick.dataset.fsPick);
        if (qEl) insertQuestion(qEl.textContent);
        return;
      }
      if (event.target.closest('[data-fs-again]')) { again(); return; }
      if (event.target.closest('[data-fs-handoff]')) { handoff(); return; }
      if (event.target.closest('[data-fs-retry]')) { void submit(); return; }
      if (event.target.closest('[data-fs-force]')) { void submit({ force: true }); return; }
      if (event.target.closest('[data-fs-mine]')) { window.__hubFeedback?.openMine?.(); return; }
      const url = event.target.closest('[data-fs-url]')?.dataset.fsUrl;
      if (url && /^https?:\/\//i.test(url)) { event.preventDefault(); try { require('electron').shell.openExternal(url); } catch {} return; }
      const act = event.target.closest('[data-fs]')?.dataset.fs;
      if (act === 'close' || act === 'cancel') dialog.close();
      else if (act === 'submit') void submit();
      else if (act === 'mine') window.__hubFeedback?.openMine?.();
    });
    const edited = () => { if (submitted) resetButton(); };
    q('desc').addEventListener('input', edited);
    q('title').addEventListener('input', edited);
    return dialog;
  }

  function select(id) {
    if (!featureOf(id)) return;
    picked = id;
    for (const btn of dialog.querySelectorAll('[data-fs-pick]')) {
      const on = btn.dataset.fsPick === id;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', String(on));
    }
    const f = featureOf(id);
    q('prefix').textContent = `标题会自动带上 ${f.tag}，`;
    q('desc').placeholder = f.qs.join('\n');
    if (q('msg').dataset.kind === 'warn') message('', '');
  }

  function insertQuestion(text) {
    const desc = q('desc');
    const line = `${text.trim()}\n`;
    if (!desc.value.includes(text.trim())) desc.value = (desc.value.trim() ? desc.value.trimEnd() + '\n\n' : '') + line;
    desc.focus();
    desc.setSelectionRange(desc.value.length, desc.value.length);
    if (submitted) resetButton();
  }

  function message(kind, html) {
    const box = q('msg');
    box.dataset.kind = kind || '';
    box.className = 'fs-msg' + (kind ? ' ' + kind : '');
    box.innerHTML = html || '';
  }
  function setButton(text, disabled) {
    const btn = q('submit');
    btn.textContent = text;
    btn.disabled = !!disabled;
  }
  function resetButton() {
    submitted = false;
    if (phaseState().ended) setButton('活动已结束，感谢参与', true); else setButton('提交建议', false);
    dialog.querySelector('[data-fs-again]')?.remove();
  }
  function again() {
    q('desc').value = '';
    q('title').value = '';
    message('', '');
    resetButton();
    q('desc').focus();
  }
  function handoff() {
    const input = currentInput();
    if (!input) return;
    const open = window.__hubFeedback?.open;
    if (!open) { toast('一键反馈还没准备好，请稍后在右上角菜单里点「一键反馈」'); return; }
    dialog.close();
    // 一键反馈的 WeLink 方式没有标题框，标题同时写进正文第一行，改发维护人时也不丢
    void open({ description: `${input.title}

${input.description}`, title: input.title, category: 'feature' });
  }

  function currentInput() {
    if (!picked) { message('warn', '请先在上面选一项功能'); return null; }
    const desc = q('desc').value;
    if (!desc.trim()) { message('warn', '请先写下你的建议'); q('desc').focus(); return null; }
    return { title: titleFor(picked, q('title').value, desc), description: descriptionFor(picked, desc) };
  }

  async function submit({ force = false } = {}) {
    if (sending || (submitted && !force)) return;
    if (phaseState().ended) { setButton('活动已结束，感谢参与', true); message('info', '本次调研已结束，感谢参与；日常建议可以继续用「一键反馈」提交。'); return; }
    const input = currentInput();
    if (!input) return;
    let ipc;
    try { ipc = require('electron').ipcRenderer; } catch { ipc = null; }
    if (!ipc) { message('error', '提交通道还没准备好，请稍后重试'); return; }
    sending = true;
    setButton('正在提交…', true);
    message('info', '正在核对内源提交通道…');
    let st = null;
    submitted = false;
    try { st = await ipc.invoke('hub-feedback:issue-state'); } catch { st = null; }
    if (!(st && st.enabled && st.canDirectSubmit)) {
      sending = false;
      setButton('提交建议', false);
      message('warn', '这台电脑暂时不能直接提交内源 Issue（可能还没登录内源）。内容已写好，可以一键转到「一键反馈」窗口，由它帮你登录或改发维护人。'
        + '<div class="fs-msg-actions"><button type="button" class="au-btn small primary" data-fs-handoff>转到一键反馈继续 ›</button></div>');
      return;
    }
    message('info', '正在借本机 Edge 登录态提交到内源 Issue（通常 5–20 秒），内源暂不可用时会自动改发维护人，建议不会丢…');
    const onProgress = (_ev, p) => {
      if (!sending || !p || !p.stage) return;
      const label = { 'launching-edge': '正在打开内源…', navigating: '正在打开内源…', 'checking-login': '正在核对登录…', writing: '正在创建 Issue…', 'fallback-welink': '正在改发维护人…' }[p.stage];
      if (label) setButton(label, true);
    };
    if (typeof ipc.on === 'function') ipc.on('hub-feedback:issue-progress', onProgress);
    let r;
    try {
      r = await ipc.invoke('hub-feedback:issue-submit', {
        ...input, category: 'feature', includeErrors: false, wantGroup: false, view: VIEW, autoFallbackWelink: true, forceRetryAfterUncertain: !!force,
      });
    } catch (error) {
      r = { ok: false, reason: error.message };
    } finally {
      if (typeof ipc.removeListener === 'function') ipc.removeListener('hub-feedback:issue-progress', onProgress);
      sending = false;
    }
    finish({ ...(r || { ok: false }), issuesUrl: (r && r.issuesUrl) || st.issuesUrl || '' });
  }

  // 提交结果 → 终态（纯函数，便于单测）：每种结果都落到一句人话加下一步按钮，不留「正在…」。
  // actions 里的名字对应窗口里的按钮：again 再提一条、url 在浏览器查看、mine 我的反馈、retry 重试、handoff 转一键反馈。
  function outcomeOf(r = {}) {
    if (r.ok) {
      const url = /^https?:\/\//i.test(r.webUrl || '') ? r.webUrl : '';
      return {
        kind: 'ok', button: '已提交 ✓', disabled: true, submitted: true, clear: true, url,
        actions: ['again', ...(url ? ['url'] : []), 'mine'],
        html: r.via === 'welink-fallback'
          ? `内源暂不可用（${esc(r.issueReason || '稍后补提')}），已自动改发维护人，建议不会丢失，同样参与评分。`
          : `已提交为内源 Issue <b>#${esc(r.iid)}</b>，感谢你的真实建议！维护人采纳后会进入 AI 评分。`,
        toast: r.via === 'welink-fallback' ? '调研建议已改发维护人，不会丢失' : `调研建议已提交为 Issue #${r.iid}`,
      };
    }
    if (r.uncertain) {
      const url = /^https?:\/\//i.test(r.issuesUrl || '') ? r.issuesUrl : '';
      return {
        kind: 'warn', button: '待核实，勿重复提交', disabled: true, submitted: true, clear: false, url,
        actions: [...(url ? ['issues'] : []), 'force', 'mine'],
        html: `提交请求已发出，但没有收到内源的确认（${esc(r.reason || '响应超时')}）。为避免重复，请先去内源或「我的反馈」看看是否已创建；确认没有再重试。`,
        toast: '调研建议提交结果待核实，请在「我的反馈」查看',
      };
    }
    if (r.code === 'public-risk') {
      return {
        kind: 'warn', button: '提交建议', disabled: false, submitted: false, clear: false, actions: ['handoff-private'],
        html: esc(r.reason || '内容里有不适合公开的信息，请修改后再提交'),
        toast: '调研建议没有提交成功，打开调研窗口可重试',
      };
    }
    return {
      kind: 'error', button: '提交建议', disabled: false, submitted: false, clear: false, actions: ['retry', 'handoff'],
      html: `没有提交成功：${esc(r.reason || '未知原因')}。内容还在，可以再试一次，或转到一键反馈继续。`,
      toast: '调研建议没有提交成功，打开调研窗口可重试',
    };
  }
  function actionButton(name, o) {
    if (name === 'again') return '<button type="button" class="au-btn small" data-fs-again>再提一条</button>';
    if (name === 'issues') return `<button type="button" class="au-btn small primary" data-fs-url="${esc(o.url)}">去内源看看</button>`;
    if (name === 'force') return '<button type="button" class="au-btn small" data-fs-force>确认没有创建，重试</button>';
    if (name === 'url') return `<button type="button" class="au-btn small" data-fs-url="${esc(o.url)}">在浏览器查看</button>`;
    if (name === 'mine') return '<button type="button" class="au-btn small" data-fs-mine>我的反馈</button>';
    if (name === 'retry') return '<button type="button" class="au-btn small primary" data-fs-retry>重试</button>';
    if (name === 'handoff') return '<button type="button" class="au-btn small" data-fs-handoff>转到一键反馈继续 ›</button>';
    if (name === 'handoff-private') return '<button type="button" class="au-btn small" data-fs-handoff>改用一键反馈（可仅发维护人）›</button>';
    return '';
  }

  function finish(r) {
    const o = outcomeOf(r);
    submitted = o.submitted;
    setButton(o.button, o.disabled);
    message(o.kind, `${o.html}<div class="fs-msg-actions">${o.actions.map(n => actionButton(n, o)).join('')}</div>`);
    if (o.clear) { q('desc').value = ''; q('title').value = ''; }
    if (!dialog.open) toast(o.toast);
  }

  function open(featureId) {
    ensureDialog();
    if (!sending && !submitted && !q('desc').value.trim()) message('', '');
    q('phase').textContent = phaseState().badge;
    if (!sending && !submitted) resetButton();
    if (featureId) select(featureId);
    if (!dialog.open) dialog.showModal();
    (picked ? q('desc') : dialog.querySelector('[data-fs-pick]'))?.focus();
  }

  window.__featureSurvey = { open, outcomeOf, phaseState, titleFor, descriptionFor, period, rulesItems, features: FEATURES, dismissed, config: CONFIG };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountCard, { once: true }); else mountCard();
})();
