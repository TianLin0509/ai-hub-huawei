'use strict';
// 跳转后台（2026-12-21 改直达真实终端）：助理、分身、会议、PPT、帖子、跨端联动等背后有 Agent 会话的入口，
// 统一用「后台」按钮（文案保持「后台」不变）和状态点。
// 点击「后台」默认立即打开对应业务的真实终端（不经过诊断拦截层）：
//   - 会话已在运行/休眠/报错/卡住：直接切入主页该会话的真实终端（休眠自动唤醒）；
//   - 会话未启动或已退出：2 秒内给出可见反馈并就地调用入口既有拉起逻辑起会话再进终端；起不了给出人话原因 + 「重试」 + 「诊断…」。
// 诊断能力完整保留，挪到终端顶部返回条一行摘要 + 二级「诊断…」按钮展开详情（含一键修复、复制诊断信息、AI 帮看）。

const { SILENCE_MS: STUCK_MS } = require('../core/session-warning');
const TICK_MS = 2000;
const sources = new Map();       // from → { label, reopen, recreate, leave, diagnose, emptyText, closedText }

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7.5 10 2.5 2-2.5 2M12.5 14.5h4"/></svg>';

function seconds(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分 ${s % 60} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

// 状态点的含义。runtime 来自 window.__hubSessionRuntime(id)：null 表示会话表里没有这个会话（已关闭）。
function backstageStatus(sessionId, runtime, now = Date.now()) {
  if (!sessionId) return { tone: 'none', text: '当前没有后台会话' };
  if (!runtime) return { tone: 'closed', text: '后台会话已关闭' };
  const state = runtime.state;
  if (state === 'running' || state === 'starting') {
    const quietFor = runtime.lastOutputAt > 0 ? now - runtime.lastOutputAt : 0;
    if (state === 'running' && quietFor >= STUCK_MS) return { tone: 'stuck', text: `可能卡住 · ${seconds(quietFor)}没有新输出`, short: seconds(quietFor) };
    return { tone: 'running', text: (state === 'starting' ? '启动中' : '运行中') + (runtime.meta ? ` · ${runtime.meta}` : '') };
  }
  // 只放状态短文本，不拼报错原文或等待说明（可能带路径、业务文字），原文在报错区和终端里看。
  if (state === 'waiting') return { tone: 'waiting', text: '等待操作' };
  if (state === 'failed' || state === 'interrupted') return { tone: 'error', text: state === 'failed' ? '报错' : '已中断' };
  if (state === 'dormant') return { tone: 'dormant', text: '休眠中 · 点开会唤醒' };
  if (state === 'idle' || state === 'completed') return { tone: 'idle', text: '空闲' };
  return { tone: 'unknown', text: '状态待确认（可能断连或状态过期）' };
}

function hint(status, label) {
  return `${label ? label + '的' : ''}后台会话：${status.text}\n点一下立即打开对应真实终端`;
}

// 页面头部用的按钮。按钮文案保持「后台」不变（不静默改写成「需配置」）；needsSetup 仅体现在状态点与悬停说明。
const SETUP = { tone: 'setup', text: '需要先配置 CodeAgent 或部门 API' };
function backstageButtonHtml({ sessionId = '', from = '', label = '后台', runtime, needsSetup = false } = {}) {
  let st = backstageStatus(sessionId, runtime === undefined ? currentRuntime(sessionId) : runtime);
  if (needsSetup && (st.tone === 'none' || st.tone === 'closed')) st = SETUP;
  const src = sources.get(from);
  return `<button type="button" class="hub-bs-btn" data-hub-backstage="${esc(sessionId)}" data-hub-backstage-from="${esc(from)}"${needsSetup ? ' data-hub-bs-setup="1"' : ''} data-tone="${st.tone}" title="${esc(hint(st, src?.label))}" aria-label="${esc(label + '：' + st.text)}">`
    + `<span class="hub-bs-dot" aria-hidden="true"></span>${ICON}<span class="hub-bs-label">${esc(label)}</span><span class="hub-bs-sec">${st.tone === 'stuck' ? esc(st.short) : ''}</span></button>`;
}

// 报错提示里用的文字链接：没有会话 id 时不出（报错旁边不该再出一个说「没有会话」的链接）。
function backstageLinkHtml({ sessionId = '', from = '', label = '查看后台' } = {}) {
  if (!sessionId) return '';
  return `<button type="button" class="hub-bs-link" data-hub-backstage="${esc(sessionId)}" data-hub-backstage-from="${esc(from)}">${ICON}${esc(label)}</button>`;
}

function registerBackstageSource(from, spec = {}) {
  if (from) sources.set(String(from), { ...sources.get(String(from)), ...spec });
}

let win = typeof window !== 'undefined' ? window : null;
let doc = typeof document !== 'undefined' ? document : null;
let openSeq = 0;
let panelSeq = 0;
let activeLaunch = null;   // { token, anchor }
let launchTimer = null;

function isUnifiedButton(el) {
  return !!(el && (el.hasAttribute?.('data-hub-backstage') || (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, 'hubBackstage'))));
}

function isAnchorDetached(anchor, wasConnected) {
  if (!wasConnected || !anchor) return false;
  return anchor.isConnected === false || anchor.offsetParent === null;
}

function releaseBusy(anchor, token = null) {
  if (!anchor?.dataset) return;
  if (token != null && anchor.dataset.busyToken && anchor.dataset.busyToken !== String(token)) return;
  delete anchor.dataset.busy;
  delete anchor.dataset.busyToken;
}

function clearLaunchTimer() {
  if (launchTimer && win?.clearInterval) win.clearInterval(launchTimer);
  launchTimer = null;
}

function currentRuntime(sessionId) {
  if (!sessionId || typeof win?.__hubSessionRuntime !== 'function') return null;
  try { return win.__hubSessionRuntime(sessionId); } catch { return null; }
}

function paintButton(button, now) {
  if (button.classList.contains('hub-bs-link')) return;
  const id = button.dataset.hubBackstage || '';
  let st = backstageStatus(id, currentRuntime(id), now);
  if (button.dataset.hubBsSetup === '1' && (st.tone === 'none' || st.tone === 'closed')) st = SETUP;
  if (button.dataset.tone !== st.tone) button.dataset.tone = st.tone;
  const label = button.querySelector('.hub-bs-label')?.textContent || '后台';
  const title = hint(st, sources.get(button.dataset.hubBackstageFrom || '')?.label);
  // 悬停卡（renderer/hub-tooltip.js）显示期间把 title 挪到 data-hub-tip，这时更新那里，别把 title 写回来叠出系统提示。
  const tipKey = button.hasAttribute('data-hub-tip') ? 'data-hub-tip' : 'title';
  if (button.getAttribute(tipKey) !== title) { button.setAttribute(tipKey, title); button.setAttribute('aria-label', `${label}：${st.text}`); }
  const sec = button.querySelector('.hub-bs-sec'), want = st.tone === 'stuck' ? st.short : '';
  if (sec && sec.textContent !== want) sec.textContent = want;
}

function refreshBackstageButtons(now = Date.now()) {
  if (!doc) return 0;
  let painted = 0;
  for (const button of doc.querySelectorAll('.hub-bs-btn[data-hub-backstage]')) {
    if (!button.isConnected || button.offsetParent === null) continue;   // 页面收起时不画
    paintButton(button, now); painted += 1;
  }
  return painted;
}

// ---------- 就地弹层（启动中 / 失败重试 / 二级诊断） ----------
function closePop({ cancelLaunch = false } = {}) {
  panelSeq += 1;
  if (cancelLaunch) {
    openSeq += 1;
    if (activeLaunch) {
      releaseBusy(activeLaunch.anchor, activeLaunch.token);
      activeLaunch = null;
    }
  }
  clearLaunchTimer();
  doc?.getElementById('hub-bs-pop')?.remove();
}

function showLaunching(anchor, from, token) {
  closePop();
  const src = sources.get(from);
  const pop = doc.createElement('div');
  pop.id = 'hub-bs-pop'; pop.className = 'hub-bs-pop hub-bs-launching'; pop.dataset.launching = '1'; pop.setAttribute('role', 'status');
  pop.innerHTML = `<p class="hub-bs-launch-line"><span class="hub-bs-spin" aria-hidden="true"></span><span>正在启动${esc(src?.label || '')}后台会话并打开终端…</span><em class="hub-bs-elapsed" data-hub-bs-elapsed></em></p><button type="button" class="hub-bs-pop-x" data-hub-bs-pop-close aria-label="取消">×</button>`;
  (anchor?.closest?.('dialog[open]') || doc.body).append(pop);
  place(pop, anchor);
  const startedAt = Date.now();
  if (win?.setInterval) {
    launchTimer = win.setInterval(() => {
      if (!pop.isConnected) { clearLaunchTimer(); return; }
      const elapsedEl = pop.querySelector('[data-hub-bs-elapsed]');
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsedEl && sec >= 2) elapsedEl.textContent = `（已等待 ${sec} 秒）`;
    }, 1000);
  }
  pop.addEventListener('click', event => {
    if (event.target.closest('[data-hub-bs-pop-close]')) {
      closePop({ cancelLaunch: openSeq === token });
    }
  });
  return pop;
}

function cleanReason(error, fallback) {
  const raw = typeof error === 'string' ? error : (error?.message || '');
  const text = String(raw || '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
  return text || fallback || '后台会话暂时起不来，请重试或点「诊断…」查看原因。';
}

function showLaunchError(anchor, { from, sessionId = '', error = '' }) {
  closePop();
  const src = sources.get(from);
  const fallback = sessionId
    ? (src?.closedText || '后台会话已退出且暂时无法重新拉起。')
    : (src?.emptyText || '当前还没有后台会话，且暂时无法就地启动。');
  const reason = cleanReason(error, fallback);
  const pop = doc.createElement('div');
  pop.id = 'hub-bs-pop'; pop.className = 'hub-bs-pop hub-bs-err'; pop.setAttribute('role', 'alert');
  pop.innerHTML = `<p class="hub-bs-err-title">没能打开${esc(src?.label || '')}后台终端</p>`
    + `<p class="hub-bs-why">${esc(reason)}</p>`
    + '<div class="hub-bs-panel-foot">'
    + '<button type="button" class="hub-bs-pop-btn" data-hub-bs-retry>重试</button>'
    + '<button type="button" class="hub-bs-ghost" data-hub-bs-open-diag>诊断…</button>'
    + '</div>'
    + '<button type="button" class="hub-bs-pop-x" data-hub-bs-pop-close aria-label="关闭">×</button>';
  (anchor?.closest?.('dialog[open]') || doc.body).append(pop);
  place(pop, anchor);
  pop.addEventListener('click', async event => {
    if (event.target.closest('[data-hub-bs-pop-close]')) { closePop(); return; }
    if (event.target.closest('[data-hub-bs-open-diag]')) {
      await openPanel(anchor, sessionId, from, { showEnter: false });
      return;
    }
    const retry = event.target.closest('[data-hub-bs-retry]');
    if (!retry || retry.disabled) return;
    retry.disabled = true; retry.textContent = '正在重试…';
    const retrySid = anchor?.dataset?.hubBackstage || sessionId;
    await openTerminal(anchor, retrySid, from);
  });
  return pop;
}

// ---------- 诊断（renderer/backstage-diagnose.js，挪至终端顶部返回条摘要与二级「诊断…」） ----------
const LEVEL_ICON = { ok: '✓', info: 'i', warn: '!', error: '!' };
function tryRequire(name) { try { return require(name); } catch { return null; } }
async function pendingUpdateVersion() {
  const ipc = tryRequire('electron')?.ipcRenderer;
  if (!ipc?.invoke) return '';
  try {
    const st = await Promise.race([ipc.invoke('app-update:get-state'), new Promise(resolve => setTimeout(() => resolve(null), 1500))]);
    return st && !st.pinned && st.latest && !st.latest.rollback && st.phase === 'available' ? String(st.latest.version || '') : '';
  } catch { return ''; }
}
// 有没有保存过部门 API key（只要是否，不取 key 本身）。
async function gatewayKeySaved() {
  const ipc = tryRequire('electron')?.ipcRenderer;
  if (!ipc?.invoke) return false;
  try {
    const r = await Promise.race([ipc.invoke('api-gateway:get'), new Promise(resolve => setTimeout(() => resolve(null), 1500))]);
    return !!r?.gateway?.keySet;
  } catch { return false; }
}
function appVersion() { return tryRequire('../package.json')?.version || ''; }

async function diagnoseFor(sessionId, from) {
  const src = sources.get(from);
  const runtime = currentRuntime(sessionId);
  let entry = {};
  try { entry = (await src?.diagnose?.(sessionId)) || {}; } catch { entry = {}; }
  const [version, gatewayKey] = await Promise.all([pendingUpdateVersion(), gatewayKeySaved()]);
  const D = require('./backstage-diagnose');
  const result = D.diagnoseBackstage({ sessionId, runtime, entry, env: { update: version ? { version } : null, gatewayKey }, canRecreate: !!src?.recreate, stuckMs: STUCK_MS });
  const kind = (() => { try { return win.__hubSessionBasics?.(sessionId)?.kind || ''; } catch { return ''; } })();
  const text = D.diagnosticText({ version: appVersion(), label: src?.label || from, sessionId, kind, runtime, entry, result, stuckMs: STUCK_MS });
  try { D.recordDiagnosis(win.localStorage, { cause: result.cause, from }); } catch { /* 本机计数失败不影响 */ }
  // 匿名计数随社区心跳上报（2026-11-26 经确认开启）：只报「入口:原因」，主进程记当天次数，社区关了就不发。
  try { void tryRequire('electron')?.ipcRenderer?.invoke('community:diag-record', { from, cause: result.cause })?.catch?.(() => {}); } catch { /* 老版本没有这个接口 */ }
  return { result, text, src };
}

async function openPanel(anchor, sessionId, from, { cached = null, showEnter = true } = {}) {
  const myPanelSeq = ++panelSeq;
  const wasConnected = !!anchor?.isConnected;
  const { result, text, src } = cached || await diagnoseFor(sessionId, from);
  if (myPanelSeq !== panelSeq || isAnchorDetached(anchor, wasConnected)) return null;
  closePop();
  panelSeq = myPanelSeq;
  const pop = doc.createElement('div');
  pop.id = 'hub-bs-pop'; pop.className = 'hub-bs-pop hub-bs-panel'; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', '后台自检');
  pop.dataset.level = result.level; pop.dataset.cause = result.cause;
  if (sessionId) pop.dataset.sessionId = sessionId;   // 「重启后台会话」等 known:* 动作按它找会话（renderer/hub-error-card.js）
  const fixes = result.actions.filter(a => !a.needsSession || result.canEnter)
    .map(a => `<button type="button" class="hub-bs-fix" ${a.act.startsWith('hub-bs:') ? 'data-hub-bs-act' : 'data-hub-err-act'}="${esc(a.act)}">${esc(a.label)}</button>`).join('');
  const canRecreate = !!src?.recreate && (result.cause === 'not-started' || result.cause === 'session-gone' || !!result.offerRecreate);
  const assist = win.HubErrorCard?.assistHtml ? win.HubErrorCard.assistHtml({ area: 'backstage', title: `${src?.label || ''}后台自检：${result.title}`, symptom: result.text, details: text }) : '';
  const enterBtn = showEnter && result.canEnter ? '<button type="button" class="hub-bs-pop-btn" data-hub-bs-enter>进入后台 →</button>' : '';
  pop.innerHTML = `<header class="hub-bs-panel-head"><span class="hub-bs-level" aria-hidden="true">${LEVEL_ICON[result.level] || 'i'}</span><strong>${esc(result.title)}</strong>${result.capability ? '<em class="hub-bs-chip">需要配置，不是故障</em>' : ''}</header>`
    + `<p class="hub-bs-why">${esc(result.text)}</p>`
    + (result.todo ? `<p class="hub-bs-todo"><b>你可以这样做：</b>${esc(result.todo)}</p>` : '')
    + (fixes ? `<div class="hub-bs-fixes">${fixes}</div>` : '')
    + `<div class="hub-bs-panel-foot">${enterBtn}${canRecreate ? '<button type="button" class="hub-bs-pop-btn" data-hub-bs-recreate>重新打开</button>' : ''}<button type="button" class="hub-bs-ghost" data-hub-bs-copy title="版本、入口、后台状态、最近错误摘要、CodeAgent/API 是否可用；已脱敏，不含对话内容">复制诊断信息</button>${assist}</div>`
    + '<button type="button" class="hub-bs-pop-x" data-hub-bs-pop-close aria-label="关闭">×</button>';
  (anchor?.closest?.('dialog[open]') || doc.body).append(pop);
  place(pop, anchor);
  pop.addEventListener('click', async event => {
    if (event.target.closest('[data-hub-bs-pop-close]')) { closePop(); return; }
    if (event.target.closest('[data-hub-bs-enter]')) { closePop(); await jump(anchor, sessionId, from); return; }
    // 「改用部门 key」：打开「日常功能用哪个 Agent」设置，定位到这个功能（renderer/feature-agent-settings.js）。
    const local = event.target.closest('[data-hub-bs-act]');
    if (local?.dataset.hubBsAct === 'hub-bs:gateway-settings') { closePop(); void win.__companyApiOpen?.('claude'); return; }
    if (local?.dataset.hubBsAct === 'hub-bs:use-gateway') {
      closePop();
      if (typeof win.__featureAgents?.open === 'function') void win.__featureAgents.open([from === 'avatar' ? 'avatar' : 'assistant'], anchor);
      else if (typeof win.__companyApiOpen === 'function') void win.__companyApiOpen('claude');
      return;
    }
    const copy = event.target.closest('[data-hub-bs-copy]');
    if (copy) {
      let ok = false;
      try { tryRequire('electron').clipboard.writeText(text); ok = true; } catch { try { await win.navigator.clipboard.writeText(text); ok = true; } catch { ok = false; } }
      copy.textContent = ok ? '已复制，可直接发给维护人' : '复制没成功';
      setTimeout(() => { if (copy.isConnected) copy.textContent = '复制诊断信息'; }, 2500);
      return;
    }
    const again = event.target.closest('[data-hub-bs-recreate]');
    if (!again) return;
    again.disabled = true; again.textContent = '正在打开…';
    try {
      const id = await src.recreate(sessionId);
      if (!id) throw new Error('没拿到会话');
      if (isUnifiedButton(anchor)) anchor.dataset.hubBackstage = id;
      closePop();
      await jump(anchor, id, from);
    } catch (error) {
      again.disabled = false; again.textContent = '重新打开';
      pop.querySelector('.hub-bs-why').textContent = '没打开：' + cleanReason(error, '重试失败');
    }
  });
  return { result, text };
}

function place(pop, anchor) {
  const vw = win.innerWidth || 1440, vh = win.innerHeight || 900, w = pop.offsetWidth || 340, h = pop.offsetHeight || 200;
  const r = anchor?.isConnected ? anchor.getBoundingClientRect() : { top: 52, bottom: 60, right: vw / 2 + w / 2 };
  const below = r.bottom + 6 + h <= vh - 8;
  pop.style.top = `${Math.round(below ? r.bottom + 6 : Math.max(8, r.top - h - 6))}px`;
  pop.style.left = `${Math.round(Math.max(8, Math.min(vw - w - 8, r.right - w)))}px`;
}

// ---------- 终端顶部返回条（含单行诊断摘要 + 二级「诊断…」入口） ----------
let returnState = null;   // { from, sessionId, at, diag: null }
function closeReturn() {
  returnState = null;
  doc?.getElementById('hub-bs-return')?.remove();
  // 如果当前打开的是挂在返回条上的诊断弹层，一并收起。
  const pop = doc?.getElementById('hub-bs-pop');
  if (pop?.dataset?.fromReturn === '1') closePop();
}

function paintReturnDiag(bar, diag) {
  if (!bar?.isConnected || !diag?.result) return;
  const pill = bar.querySelector('[data-hub-bs-diag-summary]');
  if (!pill) return;
  pill.hidden = false;
  if (pill.dataset) pill.dataset.level = diag.result.level || 'info';
  pill.textContent = diag.result.title || '';
  pill.title = diag.result.text || '';
}

function showReturn(from, sessionId) {
  closeReturn();
  const src = sources.get(from);
  if (!src) return;
  const state = { from, sessionId, at: Date.now(), diag: null, diagSeq: 0 };
  returnState = state;
  const bar = doc.createElement('div');
  bar.id = 'hub-bs-return'; bar.className = 'hub-bs-return'; bar.setAttribute('role', 'navigation');
  const backBtn = src.reopen ? `<button type="button" class="hub-bs-return-go" data-hub-bs-back><span aria-hidden="true">←</span>返回${esc(src.label || '')}</button>` : '';
  bar.innerHTML = `${backBtn}<span class="hub-bs-return-note">正在看${esc(src.label || '')}的后台终端</span>`
    + '<span class="hub-bs-return-diag" data-hub-bs-diag-summary data-level="info" hidden></span>'
    + '<button type="button" class="hub-bs-return-diag-btn" data-hub-bs-diag-toggle title="查看后台诊断详情、一键修复与复制诊断信息">诊断…</button>'
    + '<button type="button" class="hub-bs-pop-x" data-hub-bs-return-close aria-label="关闭返回条">×</button>';
  bar.addEventListener('click', async event => {
    if (event.target.closest('[data-hub-bs-return-close]')) { closeReturn(); return; }
    const diagBtn = event.target.closest('[data-hub-bs-diag-toggle]');
    if (diagBtn) {
      const existing = doc?.getElementById('hub-bs-pop');
      if (existing?.dataset?.fromReturn === '1') { closePop(); return; }
      const myDiagSeq = ++state.diagSeq;
      const myPanelSeq = ++panelSeq;
      const fresh = await diagnoseFor(sessionId, from);
      if (returnState !== state || myDiagSeq !== state.diagSeq || myPanelSeq !== panelSeq) return;
      state.diag = fresh;
      paintReturnDiag(bar, fresh);
      const opened = await openPanel(diagBtn, sessionId, from, { cached: fresh, showEnter: false });
      if (!opened) return;
      const pop = doc?.getElementById('hub-bs-pop');
      if (pop?.dataset) pop.dataset.fromReturn = '1';
      return;
    }
    if (!event.target.closest('[data-hub-bs-back]')) return;
    closeReturn();
    try { await src.reopen(); } catch (error) { win.console?.warn?.('[backstage-jump] 返回失败', error); }
  });
  doc.body.append(bar);
  // 终端已打开后异步补上一行诊断摘要（不阻塞进终端，带递增序号防乱序覆盖）。
  const initDiagSeq = ++state.diagSeq;
  void diagnoseFor(sessionId, from).then(diag => {
    if (returnState !== state || !bar.isConnected || initDiagSeq !== state.diagSeq) return;
    state.diag = diag;
    paintReturnDiag(bar, diag);
  }).catch(() => {});
}

// 用户自己切去别的会话或打开了别的页面：返回条就没意义了，收掉。
function syncReturn() {
  if (!returnState) return;
  const active = typeof win.__hubActiveSessionId === 'function' ? win.__hubActiveSessionId() : returnState.sessionId;
  const pageOpen = typeof win.__hubPageOpen === 'function' ? win.__hubPageOpen() : false;
  if (active !== returnState.sessionId || pageOpen || Date.now() - returnState.at > 30 * 60 * 1000) closeReturn();
}

async function tryOpenSession(sessionId) {
  if (!sessionId || typeof win?.__hubOpenBackstage !== 'function') return { ok: false };
  try {
    const r = await win.__hubOpenBackstage(sessionId);
    return r && typeof r === 'object' ? r : { ok: false };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

// 兼容旧调用方的纯直跳（不自动拉起，失败时弹说明）。
async function jump(anchor, sessionId, from) {
  const src = sources.get(from);
  if (!sessionId) { showLaunchError(anchor, { from, sessionId: '', error: src?.emptyText || '当前没有后台会话：这个功能在处理请求时才会起会话。' }); return { ok: false, reason: 'none' }; }
  const r = await tryOpenSession(sessionId);
  if (!r.ok) {
    showLaunchError(anchor, { from, sessionId, error: r.error ? `没切过去：${r.error}` : (src?.closedText || '后台会话已关闭或已被新会话替换，找不到了。') });
    return { ok: false, reason: 'closed' };
  }
  closePop();
  try { src?.leave?.(); } catch { /* 原入口已经收起 */ }   // 不走 __xxxHide 约定的浮层（如记忆面板）自己收起
  showReturn(from, sessionId);
  return { ok: true };
}

// 默认主路径：点「后台」立即进对应真实终端；未起/已退出就地拉起（2 秒内可见反馈），失败给人话原因 + 重试 + 诊断…。
async function openTerminal(anchor, sessionId, from) {
  const token = ++openSeq;
  const wasConnected = !!anchor?.isConnected;
  const src = sources.get(from);
  if (activeLaunch && activeLaunch.anchor && activeLaunch.anchor !== anchor) {
    releaseBusy(activeLaunch.anchor, activeLaunch.token);
  }
  activeLaunch = { token, anchor };
  if (anchor?.dataset) {
    anchor.dataset.busy = '1';
    anchor.dataset.busyToken = String(token);
  }
  const finish = result => {
    if (activeLaunch?.token === token) activeLaunch = null;
    releaseBusy(anchor, token);
    return result;
  };
  // 1) 已有 sessionId：先直接尝试打开真实终端（休眠会话 __hubOpenBackstage 内部会自动唤醒）。
  // 注意：tryOpenSession 内部会主动隐藏来源业务页（导致 anchor.offsetParent 变为 null），因此跳入后不能再以 offsetParent 误判离页。
  if (sessionId) {
    const r = await tryOpenSession(sessionId);
    if (openSeq !== token) return finish({ ok: false, reason: 'canceled' });
    if (r.ok) {
      closePop();
      try { src?.leave?.(); } catch { /* 原入口已经收起 */ }
      showReturn(from, sessionId);
      return finish({ ok: true, sessionId, launched: false });
    }
    // 若明确返回了阻断/接管失败原因（如群聊回合保护或结构化接管失败），直接给出人话原因 + 重试 + 诊断，不误重建新会话。
    if (r.error) {
      showLaunchError(anchor, { from, sessionId, error: r.error });
      return finish({ ok: false, reason: 'open-failed', error: r.error });
    }
    // 没能直接切入且入口不支持拉起：直接给失败原因 + 重试 + 诊断…。
    if (typeof src?.recreate !== 'function') {
      const msg = src?.closedText || '后台会话已退出或已关闭。';
      showLaunchError(anchor, { from, sessionId, error: msg });
      return finish({ ok: false, reason: 'closed', error: msg });
    }
  } else if (typeof src?.recreate !== 'function') {
    const msg = src?.emptyText || '当前还没有后台会话，且该入口不支持就地启动。';
    showLaunchError(anchor, { from, sessionId: '', error: msg });
    return finish({ ok: false, reason: 'none', error: msg });
  }

  // 2) 会话未起或已退出：立即可见反馈（< 2 秒），复用入口既有拉起逻辑就地起一个，再直接进真实终端。
  showLaunching(anchor, from, token);
  let newId = '';
  try {
    newId = String((await src.recreate(sessionId)) || '').trim();
    if (openSeq !== token) return finish({ ok: false, reason: 'canceled' });
    // 在主动触发跳转（隐藏来源页）之前检查用户是否在等待拉起期间离开了原页面。
    if (isAnchorDetached(anchor, wasConnected)) { closePop(); return finish({ ok: false, reason: 'left-page' }); }
    if (!newId) throw new Error('后台会话没能启动，请稍后重试');
    // 只回写原本带有 data-hub-backstage 的统一按钮，避免污染普通业务按钮（如会议「看后台」）。
    if (isUnifiedButton(anchor)) anchor.dataset.hubBackstage = newId;
    const r2 = await tryOpenSession(newId);
    if (openSeq !== token) return finish({ ok: false, reason: 'canceled' });
    if (!r2.ok) throw new Error(r2.error || '后台会话已启动，但暂时无法打开终端');
    closePop();
    try { src?.leave?.(); } catch { /* 原入口已经收起 */ }
    showReturn(from, newId);
    return finish({ ok: true, sessionId: newId, launched: true });
  } catch (error) {
    if (openSeq !== token) return finish({ ok: false, reason: 'canceled' });
    // 未进入 tryOpenSession（newId 尚未拿到）且用户已离页才静默收起；已进入跳转失败必须保留重试弹层。
    if (!newId && isAnchorDetached(anchor, wasConnected)) { closePop(); return finish({ ok: false, reason: 'left-page' }); }
    const msg = cleanReason(error, '后台会话启动失败，请重试或点「诊断…」查看原因');
    showLaunchError(anchor, { from, sessionId: newId || sessionId, error: msg });
    return finish({ ok: false, reason: 'launch-failed', error: msg });
  }
}

let installed = false, timer = null;
function installBackstageJump({ document: d = doc, window: w = win } = {}) {
  doc = d; win = w;
  if (installed || !doc || !win) return;
  installed = true;
  // 捕获阶段处理：各页面自己的点击委托（closest('[data-xx]')）不会再收到这次点击。
  doc.addEventListener('click', event => {
    const button = event.target?.closest?.('[data-hub-backstage]');
    if (!button) {
      if (!event.target?.closest?.('#hub-bs-pop') && !event.target?.closest?.('#hub-bs-return')) {
        const curPop = doc.getElementById('hub-bs-pop');
        if (curPop) {
          const detachedLaunching = curPop.dataset?.launching === '1' && activeLaunch?.anchor
            && isAnchorDetached(activeLaunch.anchor, true);
          if (detachedLaunching) closePop({ cancelLaunch: true });
          else if (curPop.dataset?.launching !== '1') closePop();
        }
      }
      return;
    }
    event.preventDefault(); event.stopPropagation();
    if (button.dataset.busy === '1') return;
    void openTerminal(button, button.dataset.hubBackstage || '', button.dataset.hubBackstageFrom || '').catch(error => {
      showLaunchError(button, { from: button.dataset.hubBackstageFrom || '', sessionId: button.dataset.hubBackstage || '', error });
    });
  }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape') closePop({ cancelLaunch: true }); });
  timer = win.setInterval(() => {
    if (doc.hidden) return;
    refreshBackstageButtons();
    syncReturn();
  }, TICK_MS);
}

module.exports = {
  STUCK_MS,
  backstageStatus,
  backstageButtonHtml,
  backstageLinkHtml,
  registerBackstageSource,
  refreshBackstageButtons,
  installBackstageJump,
  // 业务页点击「后台」与「看后台」统一默认直达真实终端（未起/退出自动就地拉起）。
  jumpToBackstage: (anchor, sessionId, from) => openTerminal(anchor, sessionId, from),
  openTerminal,
  openDiagnosticPanel: (anchor, sessionId, from, opts) => openPanel(anchor, sessionId, from, opts),
  jumpDirect: (anchor, sessionId, from) => jump(anchor, sessionId, from),
  diagnoseFor,
  _reset() { installed = false; openSeq += 1; panelSeq += 1; activeLaunch = null; clearLaunchTimer(); if (timer && win) win.clearInterval(timer); timer = null; sources.clear(); returnState = null; },
};
