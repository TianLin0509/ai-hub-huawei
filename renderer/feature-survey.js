'use strict';
// 「AI HUB 用户调研」5 题版（2026-12-07 起，产品负责人定题；取代 12-04 的「三大功能共创调研」）：
// - 主页活动卡与「提 issue 有奖」卡并排（同一行），右上角 × 一键收起（收起键名换了新版本号，收起过旧卡的老用户也能再看到一次）；
// - 点「去答题」打开调研窗口：5 题一页列出，每题一个输入框、实时字数；点一次「提交」按题序逐条走一键反馈的内源 Issue 链路
// - 已成功的题记在本机，部分失败时只重试失败的那几条，再次打开显示「已提交 #iid」不重发；
//   本机内源直连不可用时，把还没提交的回答整理成一条带进「一键反馈」窗口接着发，内容不丢；
// - 奖励是随机抽奖（Gemini Ultra 家庭组车位），细则沿用 issue-reward.js 的就地展开（同一套 data-ir 标记）。
// 题目、有效作答判定、标题与正文生成在 core/survey-answer-rules.js（开奖脚本 scripts/survey-draw.js 共用同一把尺子）；
// 活动时间、名额、开奖规则、中签名单在 core/feature-survey-config.json 里改；样式在 styles/feature-survey.css，颜色全走主题变量。
(() => {
  const RULES = require('../core/survey-answer-rules.js');
  const VOICE = require('../core/user-voice.js');
  const FOLLOW = { boxHtml: () => '', mount() {}, refresh() {}, hide() {}, afterSubmit() {} };
  const QUESTIONS = RULES.QUESTIONS;
  const KEY = 'hub:userSurvey5:v2:dismissed';
  const DAYS_KEY = 'hub:userSurvey5:v2:shownDays';
  const DONE_KEY = 'hub:userSurvey5:v2:submitted';
  const DRAFT_KEY = 'hub:userSurvey5:v2:draft';
  const UNSURE_KEY = 'hub:userSurvey5:v2:uncertain'; // 待核实的题（请求发出没收到确认），重开窗口、重启后仍给核实与重试入口
  const VOICE_KEY = 'hub:userVoice:optOut'; // 用户取消过「收进《用户心声》」就记住；默认勾选
  const VIEW = RULES.VIEW;
  const TITLE = 'AI HUB 用户调研';
  const SLOGAN = '答 5 题抽 Gemini Ultra 家庭组车位';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = text => window.__hubToast?.(text);

  function loadConfig() {
    const fallback = { start: '2026-12-07', end: '2026-12-24', drawDate: '2026-12-25', seats: 5, seedRule: '12-24 上证指数收盘点数', winners: [] };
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
    return { phase, daysLeft, daysSinceEnd, start: mmdd(CONFIG.start), end: mmdd(CONFIG.end), draw: mmdd(CONFIG.drawDate) };
  }
  const hasWinners = () => Array.isArray(CONFIG.winners) && CONFIG.winners.length > 0;
  // 当前该怎么显示（每次打开窗口、回到主页时重算）：结束后不再收答卷，按钮置灰；
  // 结束满 7 天自动隐藏主页卡，配置了中签名单的继续显示、按钮改为查看名单。
  function phaseState(now = new Date()) {
    const p = period(now);
    const ended = p.phase === 'over';
    const badge = ended ? '已结束' : p.phase === 'before' ? `${p.start} 开始` : `还剩 ${p.daysLeft} 天`;
    const winners = hasWinners();
    return {
      ended, badge,
      hideCard: ended && p.daysSinceEnd > 7 && !winners,
      goLabel: ended ? (winners ? '查看中签名单 ›' : '活动已结束，感谢参与') : '去答题 ›',
      goDisabled: ended && !winners,
    };
  }

  function rulesItems() {
    const p = period();
    const items = [
      `活动时间：${p.start} 至 ${p.end}（含当天）；${p.draw} 开奖`,
      '参与方式：在本页回答 5 道题，点一次提交，每题以你的内源账号公开提交为 1 条 Issue',
      `抽奖资格：5 题均有效作答（每题去掉空白后不少于 ${RULES.MIN_CHARS} 字，不能是「无」「挺好」这类凑字），每人 1 次`,
      `奖品：Gemini Ultra 家庭组车位，共 ${CONFIG.seats} 个`,
      `开奖：以 ${CONFIG.seedRule} 为随机种子，资格名单按首条 Issue 编号排序后抽取；名单与过程公布在项目动态，任何人可复算`,
    ];
    return items;
  }
  // 细则按钮与列表沿用 issue-reward.js 的标记（data-ir="rules" / data-ir-box / data-ir-rules），点一下就地展开。
  const rulesButton = text => `<button type="button" class="ir-rules" data-ir="rules" aria-expanded="false">${text}</button>`;
  const rulesList = () => '<ol class="ir-rules-list" data-ir-rules hidden>' + rulesItems().map(r => `<li>${esc(r)}</li>`).join('') + '</ol>';
  const rewardLine = () => `5 题都有效作答，即可参与抽奖：Gemini Ultra 家庭组车位共 ${CONFIG.seats} 个`;
  const winnersHtml = () => (hasWinners()
    ? `<div class="fs-winners" data-fs="winners">🏆 中签名单：${esc(CONFIG.winners.join('、'))}</div>` : '');

  function injectStyle() {
    if (document.getElementById('feature-survey-style')) return;
    const link = Object.assign(document.createElement('link'), { id: 'feature-survey-style', rel: 'stylesheet', href: 'styles/feature-survey.css' });
    document.head.append(link);
  }

  // ---------- 本机记录：已成功提交的题（防重复）与草稿（关窗不丢） ----------
  const readJson = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && typeof v === 'object' ? v : fallback; } catch { return fallback; } };
  const writeJson = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不下不影响提交 */ } };
  const loadDone = () => readJson(DONE_KEY, {});
  function markDone(n, rec) { const all = loadDone(); all[n] = { ...rec, at: Date.now() }; writeJson(DONE_KEY, all); }

  // ---------- 主页活动卡 ----------
  const dismissed = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  function dismiss(card) {
    try { localStorage.setItem(KEY, '1'); } catch {}
    card.classList.add('ir-leaving');
    setTimeout(() => card.remove(), 220);
  }
  // 活动卡只在主页出现前 SHOW_DAYS 个不同的日子，之后自动不再显示（点 × 仍是立即收起）。
  const SHOW_DAYS = 3;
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
    if (!hasWinners() && !shownDaysAllow()) return; // 公布中签名单后不受「只显示 3 天」限制
    injectStyle();
    const card = document.createElement('section');
    card.className = 'ir-card fs-card';
    card.id = 'feature-survey-card';
    card.setAttribute('aria-label', TITLE);
    card.innerHTML = '<span class="ir-confetti" aria-hidden="true"></span>'
      + '<button type="button" class="ir-close" data-fs="close" title="收起，不再显示" aria-label="收起调研活动卡">×</button>'
      + '<div class="ir-gift fs-gift" aria-hidden="true">🎲</div>'
      + '<div class="ir-main" data-ir-box>'
      + `<div class="ir-eyebrow"><span class="ir-badge fs-badge">用户调研</span><span data-fs="phase"></span></div>`
      + `<strong class="ir-title">${esc(TITLE)}</strong>`
      + `<p class="ir-text">${esc(SLOGAN)}，共 ${esc(CONFIG.seats)} 个名额。5 个问题，说说你的真实感受。</p>`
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

  // ---------- 提交计划（纯函数，便于单测） ----------
  // answers: {n: 文本}；done: 本机已成功的题；status: 本次会话里每题的结果（failed / uncertain）。
  // 返回：要提交哪几题、哪些题字数不够或像凑字（拦下让用户改）、按钮该显示什么。
  function planOf(answers = {}, done = {}, status = {}) {
    const todo = [], invalid = [], uncertain = [];
    let failed = 0;
    for (const q of QUESTIONS) {
      if (status[q.n]?.state === 'uncertain' && !done[q.n]?.iid) { uncertain.push(q.n); continue; } // 含补提时待核实的改发题
      if (done[q.n]) continue;
      const st = RULES.answerState(answers[q.n]);
      if (st.reason === 'empty') continue;
      if (!st.valid) { invalid.push({ n: q.n, ...st }); continue; }
      todo.push(q.n);
      if (status[q.n]?.state === 'failed') failed++;
    }
    const doneCount = QUESTIONS.filter(q => done[q.n]).length;
    // 走了「改发维护人」的题：内容已送到，但没有内源 Issue，不计入抽奖；内源恢复后可补提为 Issue
    const reissue = QUESTIONS.filter(q => done[q.n] && !done[q.n].iid && status[q.n]?.state !== 'uncertain').map(q => q.n);
    let button = '提交';
    if (todo.length && failed === todo.length) button = `重试失败的 ${failed} 条`;
    else if (todo.length && doneCount) button = `提交剩下的 ${todo.length} 条`;
    else if (!todo.length && uncertain.length) button = `核实待确认的 ${uncertain.length} 条`;
    else if (!todo.length && !invalid.length && doneCount) button = '完成';
    return { todo, invalid, uncertain, reissue, doneCount, failed, button, finished: button === '完成' };
  }
  // 抽奖资格：5 题都已提交为内源 Issue（有 #iid，开奖脚本只认 Issue）、且提交时都是有效作答；改发维护人的不算
  const eligible = (done = {}) => QUESTIONS.every(q => done[q.n] && Number(done[q.n].iid) > 0 && done[q.n].valid !== false);

  // 单条提交结果 → 本题状态
  function itemOutcome(r = {}) {
    if (r.ok && r.via === 'welink-fallback') return { state: 'ok', done: { via: 'welink' }, chip: '已改发维护人' };
    if (r.ok) return { state: 'ok', done: { iid: r.iid, url: /^https?:\/\//i.test(r.webUrl || '') ? r.webUrl : '' }, chip: `已提交 #${r.iid}` };
    if (r.uncertain) return { state: 'uncertain', chip: '待核实', reason: r.reason || '响应超时' };
    return { state: 'failed', chip: '失败', reason: r.reason || '未知原因', code: r.code || '' };
  }

  // ---------- 调研窗口 ----------
  let dialog = null;
  let sending = false;
  const status = {}; // n -> { state: 'sending'|'failed'|'uncertain'|'reissue-failed', reason }
  for (const [n, v] of Object.entries(readJson(UNSURE_KEY, {}))) if (v && v.state === 'uncertain') status[n] = { state: 'uncertain', reason: String(v.reason || '') };
  const saveUnsure = () => writeJson(UNSURE_KEY, Object.fromEntries(Object.entries(status).filter(([, v]) => v.state === 'uncertain').map(([n, v]) => [n, { state: 'uncertain', reason: v.reason || '' }])));
  const q = name => dialog.querySelector(`[data-fs="${name}"]`);
  const box = n => dialog.querySelector(`[data-fs-answer="${n}"]`);
  const answers = () => Object.fromEntries(QUESTIONS.map(x => [x.n, box(x.n).value]));

  function questionsHtml() {
    return QUESTIONS.map(x => `<div class="fs-item" data-fs-item="${x.n}">`
      + `<div class="fs-item-head"><span class="fs-no">${x.n}</span><label class="fs-item-q" for="fs-answer-${x.n}">${esc(x.text)}</label>`
      + `<span class="fs-count" data-fs-count="${x.n}"></span><span class="fs-chip" data-fs-chip="${x.n}"></span></div>`
      + `<textarea class="fs-answer" id="fs-answer-${x.n}" data-fs-answer="${x.n}" rows="2" placeholder="写下你的真实想法，至少 ${RULES.MIN_CHARS} 字"></textarea>`
      + '</div>').join('');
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
        <div class="ir-strip-box" data-ir-box><div class="ir-strip"><span class="ir-badge">🎲 <span data-fs="phase"></span></span>`
        + `<span class="ir-strip-text">${esc(rewardLine())}</span>${rulesButton('细则 ⓘ')}</div>${rulesList()}</div>
        ${winnersHtml()}
        <div class="fs-items">${questionsHtml()}</div>
        <div class="fs-hint"><span data-fs="eligible"></span>每题以你的内源账号公开提交为 1 条 Issue，不含聊天内容；可以只答部分题，5 题都有效作答才获得 1 次抽奖资格。</div>
        <div class="fs-msg" data-fs="msg" aria-live="polite"></div>
      </div>
      <div class="au-foot">
        <div class="fs-foot-left"><button type="button" class="au-btn" data-fs="mine">我的反馈</button>
          ${CONFIG.voiceEnabled === true ? `<label class="fs-voice"><input type="checkbox" data-fs="voice"> ${esc(VOICE.OPT_LABEL)}</label>` : ''}
          ${FOLLOW.boxHtml()}</div>
        <button type="button" class="au-btn" data-fs="cancel">关闭</button>
        <button type="button" class="au-btn primary" data-fs="submit">提交</button>
      </div>`;
    document.body.appendChild(dialog);
    FOLLOW.mount(dialog);
    const voiceBox = q('voice');
    if (voiceBox) try { voiceBox.checked = localStorage.getItem(VOICE_KEY) !== '1'; } catch { voiceBox.checked = true; }
    if (voiceBox) voiceBox.addEventListener('change', () => { try { localStorage.setItem(VOICE_KEY, voiceBox.checked ? '0' : '1'); } catch { /* 存不下就只管本次 */ } });
    dialog.addEventListener('click', event => {
      if (event.target.closest('[data-fs-handoff]')) { handoff(); return; }
      if (event.target.closest('[data-fs-force]')) { void submit({ force: true }); return; }
      if (event.target.closest('[data-fs-reissue]')) { void submit({ reissue: true }); return; }
      if (event.target.closest('[data-fs-mine]')) { window.__hubFeedback?.openMine?.(); return; }
      const url = event.target.closest('[data-fs-url]')?.dataset.fsUrl;
      if (url && /^https?:\/\//i.test(url)) { event.preventDefault(); try { require('electron').shell.openExternal(url); } catch {} return; }
      const act = event.target.closest('[data-fs]')?.dataset.fs;
      if (act === 'close' || act === 'cancel') dialog.close();
      else if (act === 'submit') {
        if (!sending && planOf(answers(), loadDone(), status).finished) dialog.close();
        else void submit();
      } else if (act === 'mine') window.__hubFeedback?.openMine?.();
    });
    dialog.addEventListener('input', event => {
      const n = event.target.closest?.('[data-fs-answer]')?.dataset.fsAnswer;
      if (!n) return;
      if (status[n]?.state === 'failed') delete status[n]; // 改过的失败题重新算一条新回答
      saveDraft();
      paint();
      if (q('msg').dataset.kind === 'warn') { message('', ''); restoreEntry(); } // 改过回答后，旧的拦截提示不再挂着
    });
    return dialog;
  }
  function saveDraft() {
    const done = loadDone();
    writeJson(DRAFT_KEY, Object.fromEntries(QUESTIONS.filter(x => !done[x.n]).map(x => [x.n, box(x.n).value])));
  }

  // 每题字数、状态小标签、资格进度和主按钮，全部按当前状态重画
  function paint() {
    const done = loadDone();
    let validCount = 0;
    for (const x of QUESTIONS) {
      const el = box(x.n);
      const d = done[x.n];
      const count = dialog.querySelector(`[data-fs-count="${x.n}"]`);
      const chip = dialog.querySelector(`[data-fs-chip="${x.n}"]`);
      const st = RULES.answerState(el.value);
      const hits = d ? [] : VOICE.voiceRiskHits(el.value);
      const risks = hits.map(h => h.name);
      el.readOnly = !!d || sending || status[x.n]?.state === 'uncertain';
      el.classList.toggle('risk', risks.length > 0);
      if (d) {
        validCount += d.valid === false ? 0 : 1;
        count.textContent = '';
        count.className = 'fs-count';
      } else {
        if (st.valid) validCount++;
        count.textContent = st.reason === 'empty' ? `0/${RULES.MIN_CHARS} 字`
          : st.valid ? `${st.len} 字 ✓` : st.reason === 'filler' ? `${st.len} 字 · 请写具体些` : `${st.len}/${RULES.MIN_CHARS} 字`;
        count.className = 'fs-count' + (st.valid ? ' ok' : st.reason === 'empty' ? '' : ' warn');
        if (hits.length) { count.textContent = `含${VOICE.describeHits(hits)}，请改掉再提交`; count.className = 'fs-count risk'; }
      }
      const s = status[x.n];
      let chipHtml = '', kind = '';
      if (d && !d.iid && s?.state === 'uncertain') { kind = 'warn'; chipHtml = '待核实'; }
      else if (d) {
        kind = 'ok';
        chipHtml = d.iid ? (d.url ? `<a href="#" data-fs-url="${esc(d.url)}">已提交 #${esc(d.iid)}</a>` : `已提交 #${esc(d.iid)}`) : '已改发维护人，不计入抽奖';
        if (!d.iid) kind = 'warn';
      } else if (s?.state === 'sending') { kind = 'busy'; chipHtml = '提交中…'; }
      else if (s?.state === 'waiting') { kind = ''; chipHtml = '排队中'; }
      else if (s?.state === 'failed') { kind = 'error'; chipHtml = `失败：${esc(s.reason)}`; }
      else if (s?.state === 'uncertain') { kind = 'warn'; chipHtml = '待核实'; }
      chip.className = 'fs-chip' + (kind ? ' ' + kind : '');
      chip.innerHTML = chipHtml;
      chip.title = s?.reason || '';
      dialog.querySelector(`[data-fs-item="${x.n}"]`).classList.toggle('done', !!d);
    }
    q('eligible').textContent = eligible(done) ? '🎉 你已获得 1 次抽奖资格。' : `有效作答 ${validCount}/5。`;
    if (!sending) {
      const btn = q('submit');
      if (phaseState().ended && !planOf(answers(), done, status).finished) { btn.textContent = '活动已结束，感谢参与'; btn.disabled = true; return; }
      btn.textContent = planOf(answers(), done, status).button;
      btn.disabled = false;
    }
  }

  function message(kind, html) {
    const el = q('msg');
    el.dataset.kind = kind || '';
    el.className = 'fs-msg' + (kind ? ' ' + kind : '');
    el.innerHTML = html || '';
  }
  const sp = html => `<span>${html}</span>`;
  const actionsHtml = list => `<div class="fs-msg-actions">${list.join('')}</div>`;
  const HANDOFF_BTN = '<button type="button" class="au-btn small" data-fs-handoff>转到一键反馈继续 ›</button>';

  function handoffInput() {
    const done = loadDone(), a = answers();
    const rest = QUESTIONS.filter(x => !done[x.n] && RULES.effectiveLength(a[x.n]));
    if (!rest.length) return null;
    const title = `【调研】${VIEW} · ${rest.length} 题回答`;
    const body = rest.map(x => `第 ${x.n} 题 ${x.tag}${x.text}\n${a[x.n].trim()}`).join('\n\n');
    return { title, description: `${title}\n\n${body}\n\n—— 来自「${VIEW}」——` };
  }
  function handoff() {
    const input = handoffInput();
    if (!input) { message('warn', '还没有需要转交的回答'); return; }
    const openFb = window.__hubFeedback?.open;
    if (!openFb) { toast('一键反馈还没准备好，请稍后在右上角菜单里点「一键反馈」'); return; }
    dialog.close();
    void openFb({ description: input.description, title: input.title, category: 'feature' });
  }

  // reissue：改发过维护人的题，内源恢复后补提为 Issue（不再改发维护人），补上后才计入抽奖。
  async function submit({ force = false, reissue = false } = {}) {
    if (sending) return;
    if (phaseState().ended) { paint(); message('info', '本次调研已结束，感谢参与；日常建议可以继续用「一键反馈」提交。'); return; }
    const a = answers();
    const plan = planOf(a, loadDone(), status);
    const list = force ? plan.uncertain : reissue ? plan.reissue : plan.todo;
    // 强制重试、补提也要先过隐私与字数检查（审查 P2）
    const risky = (force || reissue)
      ? list.filter(n => VOICE.voiceRiskHits(a[n]).length).map(n => QUESTIONS.find(x => x.n === n))
      : QUESTIONS.filter(x => !loadDone()[x.n] && RULES.effectiveLength(a[x.n]) && VOICE.voiceRiskHits(a[x.n]).length);
    if (risky.length) {
      const why = risky.map(x => sp(esc(`第 ${x.n} 题含${VOICE.describeHits(VOICE.voiceRiskHits(a[x.n]))}`))).join('；');
      message('warn', `${why}，${sp('这些内容会公开，请改掉后再提交（已标黄）。')}`);
      box(risky[0].n).focus();
      return;
    }
    const badList = (force || reissue) ? list.filter(n => !RULES.isValidAnswer(a[n])) : [];
    if (badList.length) {
      message('warn', sp(`第 ${badList.join('、')} 题现在不是有效作答（至少 ${RULES.MIN_CHARS} 字、不能凑字），请补充后再重试。`));
      return;
    }
    if (!force && !reissue && plan.invalid.length) {
      const why = plan.invalid.map(x => sp(x.reason === 'filler' ? `第 ${x.n} 题像是凑字` : `第 ${x.n} 题还差 ${RULES.MIN_CHARS - x.len} 字`)).join('；');
      message('warn', `${why}。${sp('补充具体些，或清空这题再提交。')}`);
      box(plan.invalid[0].n).focus();
      return;
    }
    if (!list.length) {
      if (plan.uncertain.length) message('warn', sp(`还有 ${plan.uncertain.length} 条待核实，请先去「我的反馈」看看是否已创建。`) + actionsHtml(['<button type="button" class="au-btn small" data-fs-force>确认没有创建，重试</button>']));
      else message('warn', '请先回答至少一题（每题至少 15 字）');
      return;
    }
    let ipc;
    try { ipc = require('electron').ipcRenderer; } catch { ipc = null; }
    if (!ipc) { message('error', '提交通道还没准备好，请稍后重试'); return; }
    sending = true;
    const btn = q('submit');
    btn.textContent = '提交中…';
    btn.disabled = true;
    message('info', '正在核对内源提交通道…');
    for (const n of list) status[n] = { state: 'waiting' };
    paint();
    let st = null;
    try { st = await ipc.invoke('hub-feedback:issue-state'); } catch { st = null; }
    if (!(st && st.enabled && st.canDirectSubmit)) {
      sending = false;
      for (const n of list) delete status[n];
      paint();
      message('warn', '这台电脑暂时不能直接提交内源 Issue（可能还没登录内源）。回答都还在，可以一键转到「一键反馈」窗口，由它帮你登录或改发维护人。'
        + actionsHtml([HANDOFF_BTN.replace('class="au-btn small"', 'class="au-btn small primary"')]));
      return;
    }
    let k = 0;
    let stage = '';
    const onProgress = (_ev, p) => {
      if (!sending || !p || !p.stage) return;
      const label = { 'launching-edge': '正在打开内源…', navigating: '正在打开内源…', 'checking-login': '正在核对登录…', writing: '正在创建 Issue…', 'fallback-welink': '正在改发维护人…' }[p.stage];
      if (label) { stage = label; message('info', `正在提交第 ${k}/${list.length} 条… ${esc(stage)}`); }
    };
    if (typeof ipc.on === 'function') ipc.on('hub-feedback:issue-progress', onProgress);
    try {
      for (const n of list) {
        k++;
        stage = '';
        status[n] = { state: 'sending' };
        btn.textContent = `正在提交第 ${k}/${list.length} 条…`;
        message('info', `正在提交第 ${k}/${list.length} 条…（每条通常 5–20 秒）`);
        paint();
        let r;
        // 已改发维护人的题（补提，或补提后待核实再强制重试）：只走内源，不再二次改发
        const relayedItem = reissue || !!(loadDone()[n] && !loadDone()[n].iid);
        try {
          r = await ipc.invoke('hub-feedback:issue-submit', {
            title: RULES.titleFor(n, a[n]), description: RULES.descriptionFor(n, a[n]),
            category: 'feature', includeErrors: false, wantGroup: false, view: VIEW, autoFallbackWelink: !relayedItem, forceRetryAfterUncertain: !!force,
          });
        } catch (error) {
          r = { ok: false, reason: error.message };
        }
        const o = itemOutcome(r || {});
        if (o.state === 'ok') { delete status[n]; markDone(n, { ...o.done, valid: RULES.isValidAnswer(a[n]), text: String(a[n]).trim() }); }
        else if (relayedItem && o.state === 'failed') status[n] = { state: 'reissue-failed', reason: o.reason, code: o.code }; // 补提失败：维护人那份仍在，保持「已改发」
        else status[n] = { state: o.state, reason: o.reason, code: o.code };
        saveUnsure();
        saveDraft();
        paint();
      }
    } finally {
      if (typeof ipc.removeListener === 'function') ipc.removeListener('hub-feedback:issue-progress', onProgress);
      sending = false;
      paint(); // 异常退出时按钮也回到可点状态，不留置灰
    }
    // 本轮至少有一题成功提交为内源 Issue 才关注（改发维护人、失败、待核实都不算）；不等结果、不弹窗
    const doneNow = loadDone();
    if (list.some(n => doneNow[n] && doneNow[n].iid && !status[n])) void FOLLOW.afterSubmit(dialog, 'survey');
    finish(list, st.issuesUrl || '');
  }

  // 一轮提交后的终态：全部成功「完成」，有失败「重试失败的 N 条」，有待核实给核实入口；不留「正在…」。
  function finish(list, issuesUrl) {
    paint();
    const done = loadDone();
    const ok = list.filter(n => done[n] && !['reissue-failed', 'uncertain'].includes(status[n]?.state));
    const failed = list.filter(n => status[n]?.state === 'failed');
    const unsure = list.filter(n => status[n]?.state === 'uncertain');
    const okText = ok.length ? `${sp(`已提交 ${ok.length} 条`)}：${ok.map(n => sp(done[n].iid ? `第 ${n} 题 #${esc(done[n].iid)}` : `第 ${n} 题（改发维护人）`)).join('，')}。` : '';
    const lottery = eligible(done) ? sp(`🎉 5 题都已有效提交，你已获得 1 次抽奖资格，${esc(period().draw)} 开奖。`) : '';
    const relayed = QUESTIONS.filter(x => done[x.n] && !done[x.n].iid && status[x.n]?.state !== 'uncertain').map(x => x.n);
    const reissueFailed = list.filter(n => status[n]?.state === 'reissue-failed');
    if (!failed.length && !unsure.length && relayed.length) {
      const why = reissueFailed.length ? sp(`补提没有成功（${esc(status[reissueFailed[0]].reason)}）。`) : '';
      message('warn', `${okText}${why}${relayedText(relayed)}` + REISSUE_ACTS());
      return;
    }
    if (!failed.length && !unsure.length) {
      message('ok', `${okText}${lottery || sp('感谢你的真实反馈！')}`); // 「我的反馈」在底栏常驻，提示框里不再重复
      if (!dialog.open) toast(`调研回答已提交 ${ok.length} 条`);
      return;
    }
    const parts = [okText];
    const acts = [];
    if (failed.length) {
      parts.push(sp(`第 ${failed.join('、')} 题没有提交成功（${esc(status[failed[0]].reason)}），回答还在，点「重试失败的 ${failed.length} 条」只重发这几题。`));
      if (failed.some(n => status[n].code === 'public-risk')) parts.push(sp('有内容不适合公开，请改一下再重试，或转到一键反馈只发维护人。'));
      acts.push(HANDOFF_BTN);
    }
    if (unsure.length) {
      parts.push(unsureText(unsure));
      if (/^https?:\/\//i.test(issuesUrl)) acts.push(`<button type="button" class="au-btn small primary" data-fs-url="${esc(issuesUrl)}">去内源看看</button>`);
      acts.push('<button type="button" class="au-btn small" data-fs-force>确认没有创建，重试</button>');
    }
    message(failed.length ? 'error' : 'warn', parts.join('') + actionsHtml(acts));
    if (!dialog.open) toast('调研回答有几条没提交成功，打开调研窗口可重试');
  }

  const relayedText = ns => sp(`第 ${ns.join('、')} 题已改发维护人，不计入抽奖；内源恢复后可点「补提为 Issue」。`);
  const REISSUE_ACTS = () => actionsHtml(['<button type="button" class="au-btn small primary" data-fs-reissue>补提为 Issue</button>']);
  const unsureText = ns => sp(`第 ${ns.join('、')} 题请求已发出但没收到内源确认，为避免重复不会自动重发；请先去内源或「我的反馈」看看是否已创建，确认没有再重试。`);
  // 重开窗口时按保存的状态重画入口：待核实给「确认没有创建，重试」，改发维护人给「补提为 Issue」
  function restoreEntry() {
    const done = loadDone();
    const unsure = QUESTIONS.filter(x => !done[x.n]?.iid && status[x.n]?.state === 'uncertain').map(x => x.n);
    const relayed = QUESTIONS.filter(x => done[x.n] && !done[x.n].iid && status[x.n]?.state !== 'uncertain').map(x => x.n);
    if (unsure.length) message('warn', unsureText(unsure) + actionsHtml(['<button type="button" class="au-btn small" data-fs-force>确认没有创建，重试</button>']));
    else if (relayed.length) message('warn', relayedText(relayed) + REISSUE_ACTS());
  }

  function open() {
    ensureDialog();
    q('phase').textContent = phaseState().badge;
    if (!sending) {
      const done = loadDone();
      const draft = readJson(DRAFT_KEY, {});
      for (const x of QUESTIONS) {
        const el = box(x.n);
        if (done[x.n]) el.value = String(done[x.n].text || el.value || '');
        else if (!el.value && typeof draft[x.n] === 'string') el.value = draft[x.n];
      }
      if (!q('msg').dataset.kind || q('msg').dataset.kind === 'warn') message('', '');
    }
    paint();
    if (!sending) restoreEntry();
    if (!sending) void FOLLOW.refresh(dialog); // 已关注 / 非公司版不显示「同时关注 AI HUB」
    if (!dialog.open) dialog.showModal();
    const done = loadDone();
    (QUESTIONS.map(x => box(x.n)).find((el, i) => !done[QUESTIONS[i].n]) || q('cancel'))?.focus();
  }

  window.__featureSurvey = { voiceWanted: () => !!(dialog && q('voice')?.checked), open, phaseState, period, rulesItems, planOf, itemOutcome, eligible, questions: QUESTIONS, rules: RULES, dismissed, config: CONFIG, keys: { KEY, DAYS_KEY, DONE_KEY, DRAFT_KEY, UNSURE_KEY } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountCard, { once: true }); else mountCard();
})();
