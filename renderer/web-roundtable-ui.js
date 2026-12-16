'use strict';
// 圆桌群聊界面（2026-10-28 起，2026-12-07 升级为 AI圆桌lite 统一阅读页 + 下属成员网页架构）：
// - 每场圆桌在左侧栏对应 1 个圆桌父节点 + 多个下属 AI 网页成员子节点（成员与网页一一对应）。
// - 主界面对齐 AI圆桌lite：左侧轮次时光机（支持搜索回看）、右侧三段阅读方式（单篇精读 / 双篇对读 / 全员索引）、
//   下方「继续这场圆桌」操作区（左列成员实时状态卡，右列下一轮模式分段：同题提问/独立迭代、观点讨论[互挑错/取长补短]、互相激发、队长总结 + 可编辑预设提示词）。
// - 回答区仅提供干净的「复制全文 / 引用到下一轮 / 打开原网页」及异常恢复按钮。
// - 每轮标题行：「复制整轮」「交给 CodeAgent」（2026-12-13：打开新建会话窗口，本轮材料放进新会话输入框、不发送，见 core/web-roundtable/codeagent-handoff.js）。
//   成员报错属于登录、人机验证、额度、网页打不开时，报错下面指向 AI圆桌lite（core/web-roundtable/lite-hint.js）。
// - 同时支持主区打开与右分屏挂载（createSplitView）。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ACTIVE = new Set(['queued', 'preparing', 'sending', 'sent', 'streaming', 'unconfirmed']);
const SITE_ORDER = ['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao'];
const SITE_NAMES = { deepseek: 'DeepSeek', chatgpt: 'ChatGPT', gemini: 'Gemini', kimi: 'Kimi', qwen: '千问', doubao: '豆包' };
const { TEMPLATES } = require('../core/web-roundtable/hub-prompts');
const liteHint = require('../core/web-roundtable/lite-hint');
const codeagentHandoff = require('../core/web-roundtable/codeagent-handoff');

let md = null;
function markdown(text) {
  if (!md) {
    const { marked } = require('marked');
    const purify = require('dompurify');
    md = t => purify.sanitize(marked.parse(t, { gfm: true, breaks: false }));
  }
  try { return md(String(text || '')); } catch { return '<pre>' + esc(text) + '</pre>'; }
}
function logoHtml(m) {
  if (m?.logo) return `<span class="ai-logo logo-${esc(m.logo)} ws-logo"></span>`;
  return `<span class="ws-logo ws-logo-text">${esc(String(m?.siteName || m?.name || '?').slice(0, 1))}</span>`;
}
function formatClock(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return ''; }
}
function charCount(text) {
  return Array.from(String(text || '').trim()).length;
}
// 失败互指（2026-12-13）：成员报错属于登录、人机验证、额度、网页打不开时，在报错下面指向 AI圆桌lite；其他报错不出这一行。
function liteHintRow(errorText) {
  if (!liteHint.liteHintKind(errorText) || !liteHint.litePageUrl()) return '';
  return `<p class="wrt-lite-hint">${esc(liteHint.HINT_TEXT)} <button type="button" class="wrt-link-btn" data-wrt-lite>${esc(liteHint.LINK_TEXT)}</button></p>`;
}
// 让「正在打开…」先画出来再干活：窗口可见时等两帧；后台或隐藏的窗口里帧回调不来，最多等 50 毫秒。
function afterPaint(win) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 50);
    try { win.requestAnimationFrame(() => win.requestAnimationFrame(() => { clearTimeout(timer); resolve(); })); } catch { /* 没有帧回调就靠计时 */ }
  });
}

function createWebRoundtableUi({
  document, window, ipcRenderer,
  beforeShow = () => {}, afterShow = () => {}, afterLeave = () => {},
  openWebSession = () => {}, showToast = () => {}, copyText = null,
  onSessionClosed = null,
  // 「交给 CodeAgent」：打开新建会话窗口（参数同 openNewSessionModal：kind、handoffDraft、handoffLocalOnly）；没给就不出这个按钮。
  openNewSession = null,
}) {
  let data = { tables: [], candidates: [] };
  const subscribers = new Set();
  const notifySubscribers = () => { for (const fn of subscribers) { try { fn(data); } catch {} } };

  let style = 'debate', depth = '简要结论', layout = 'a', customTemplates = {};
  let defaultSites = ['deepseek', 'chatgpt', 'kimi'];
  try {
    const saved = JSON.parse(window.localStorage.getItem('hubWebRoundtablePrefs') || '{}');
    if (saved.style === 'collab') style = 'collab';
    if (saved.depth === '深入分析') depth = '深入分析';
    if (['a', 'b', 'c'].includes(saved.layout)) layout = saved.layout;
    if (Array.isArray(saved.sites) && saved.sites.length >= 2) defaultSites = saved.sites.filter(s => SITE_ORDER.includes(s));
    if (saved.customTemplates && typeof saved.customTemplates === 'object') customTemplates = { ...saved.customTemplates };
  } catch {}
  const savePrefs = () => {
    try {
      window.localStorage.setItem('hubWebRoundtablePrefs', JSON.stringify({
        style, depth, layout, sites: defaultSites, customTemplates,
      }));
    } catch {}
  };

  async function call(channel, payload) {
    const result = await ipcRenderer.invoke(channel, payload);
    if (!result || result.ok === false) throw new Error(result?.error || '没有收到结果，请重试');
    return result;
  }
  const report = e => showToast(e?.message || String(e));
  function openLitePage() {
    const url = liteHint.litePageUrl();
    if (!url) return;
    void Promise.resolve(ipcRenderer.invoke('open-external-url', url)).then(r => {
      if (r && r.success === false) throw new Error('系统浏览器没能打开 AI圆桌lite 下载页，请稍后重试');
      showToast('已在系统浏览器打开 AI圆桌lite 下载页');
    }).catch(report);
  }
  async function writeClipboard(text) {
    if (copyText) await copyText(text);
    else await window.navigator.clipboard.writeText(text);
  }

  function templateKeyFor(kind, st) {
    if (kind === 'discuss') return st === 'collab' ? 'discuss.collab' : 'discuss.debate';
    if (kind === 'inspire') return 'inspire';
    if (kind === 'summary') return 'summary';
    return '';
  }
  function activeTemplateFor(kind, st) {
    const key = templateKeyFor(kind, st);
    return key ? (customTemplates[key] || TEMPLATES[key] || '') : '';
  }

  // 挂载一套完整的圆桌群聊表面（主面板与右分屏共用同一套逻辑，状态各自独立）
  function mountSurface(host, { isSplit = false, initialTableId = null, onRequestClose = null } = {}) {
    let tableId = initialTableId;
    let setup = false, editingTableId = null;
    let pickedSites = new Set(defaultSites), captainSite = 'deepseek';
    let roundId = null, searchQuery = '';
    let activeMemberA = '', activeMemberB = '';
    let nextKind = 'ask';
    let editingPreset = false, previewList = null;
    let busyAction = false, pendingPaint = false;

    const root = document.createElement('div');
    root.className = 'wrt-surface' + (isSplit ? ' is-split-pane' : '');
    root.innerHTML = `<header class="wrt-bar"></header><div class="wrt-main"></div>`;
    host.append(root);
    const barEl = root.querySelector('.wrt-bar');
    const mainEl = root.querySelector('.wrt-main');

    function currentTable() {
      return data.tables.find(t => t.id === tableId) || null;
    }
    function memberOf(table, id) {
      return table.memberInfo.find(m => m.id === id) || { id, name: '已关闭的网页', exists: false, site: '' };
    }
    // 「交给 CodeAgent」：材料拼好（太长写成文件）后打开新建会话窗口，预选 CodeAgent，建好后材料进输入框、不发送。
    const handoff = codeagentHandoff.createHandoffRunner({
      prepare: ({ table, round }) => codeagentHandoff.prepareHandoff({
        table, round, memberName: id => memberOf(table, id).name, dataDir: require('../core/data-dir').getHubDataDir(),
      }),
      // 材料写成了本机文件时只建本机会话（远程 CodeAgent 读不到本机路径），窗口里说明原因（newSessionOptions 带 handoffLocalOnly）。
      open: prepared => openNewSession(codeagentHandoff.newSessionOptions(prepared)),
      onChange: () => paint(),
      afterPaint: () => afterPaint(window),
    });
    function handoffButtonHtml(round, doneCount) {
      if (typeof openNewSession !== 'function' || !round || doneCount < 1) return '';
      const view = codeagentHandoff.buttonView(handoff.state(), round.id);
      return (view.error ? `<span class="wrt-handoff-err" role="alert">${esc(view.error)}</span>` : '')
        + `<button type="button" class="wrt-link-btn" data-wrt="handoff-codeagent"${view.disabled ? ' disabled aria-busy="true"' : ''}`
        + ` title="新建一个 CodeAgent 会话，把本轮的原问题和各成员的完整回答放进它的输入框（不会自动发送）">${esc(view.label)}</button>`;
    }

    function paintHeader(table) {
      const titleText = setup
        ? (editingTableId ? '编辑圆桌成员' : '新建圆桌群聊')
        : (table?.title || '新的圆桌');
      const switcher = data.tables.length > 1 && !setup
        ? `<select class="wrt-pick" aria-label="切换圆桌群聊">${data.tables.map(t => `<option value="${esc(t.id)}"${t.id === tableId ? ' selected' : ''}>${esc(t.title || '新的圆桌')}${t.busy ? ' · 进行中' : ''}</option>`).join('')}</select>`
        : '';
      barEl.innerHTML = `<span class="wrt-brand"><span class="wrt-brand-dot"></span><strong>AI圆桌</strong></span>`
        + `<span class="wrt-caption">${esc(titleText)}</span>${switcher}`
        + `<span class="wrt-spacer"></span>`
        + (!setup ? `<button type="button" class="wrt-btn small" data-wrt="new">新建圆桌</button>` : '')
        + (table && !setup ? `<button type="button" class="wrt-btn small" data-wrt="edit-members">编辑成员</button>`
          + `<button type="button" class="wrt-btn small" data-wrt="export">导出</button>`
          + `<button type="button" class="wrt-btn small" data-wrt="remove" title="关闭这场圆桌和下属网页">关闭圆桌</button>` : '')
        + (!isSplit && onRequestClose ? `<button type="button" class="wrt-icon" data-wrt="close" title="返回">×</button>` : '');
    }

    function paintSetupView() {
      const chosen = SITE_ORDER.filter(s => pickedSites.has(s));
      if (!chosen.includes(captainSite)) captainSite = chosen.includes('deepseek') ? 'deepseek' : (chosen[0] || 'deepseek');
      const cards = SITE_ORDER.map(s => {
        const on = pickedSites.has(s);
        const logo = s === 'doubao' ? '' : (s === 'chatgpt' ? 'codex' : s);
        return `<label class="wrt-cand${on ? ' on' : ''}">`
          + `<input type="checkbox" data-wrt-site="${esc(s)}"${on ? ' checked' : ''}>`
          + `${logoHtml({ logo, siteName: SITE_NAMES[s] })}`
          + `<span><strong>${esc(SITE_NAMES[s])}</strong><small>${s === 'chatgpt' || s === 'gemini' ? '真浏览器停靠 · 共享谷歌登录' : '内嵌网页 · 共享登录态'}</small></span>`
          + `</label>`;
      }).join('');
      mainEl.innerHTML = `<div class="wrt-setup">
        <h2>${editingTableId ? '编辑这场圆桌群聊的成员' : '选择 2–6 家网页 AI 组成圆桌群聊'}</h2>
        <p class="wrt-note">成员和下属 AI 网页一一对应：创建后左侧栏会生成「圆桌群聊 → 下属 AI 网页成员」树。首次使用某家网站时，点开侧栏对应的下属网页登录一次即可（同一谷歌账号登录 ChatGPT 与 Gemini 自动互通）。</p>
        <div class="wrt-cands">${cards}</div>
        <div class="wrt-row">
          <label>圆桌队长 <select data-wrt-captain-site>${chosen.map(s => `<option value="${esc(s)}"${s === captainSite ? ' selected' : ''}>${esc(SITE_NAMES[s])}</option>`).join('') || '<option value="">请至少选 2 位成员</option>'}</select></label>
          <small>「队长总结」轮次由队长汇总结论，默认 DeepSeek。</small>
        </div>
        <div class="wrt-row">
          <button type="button" class="wrt-primary" data-wrt="start"${chosen.length < 2 ? ' disabled' : ''}>${editingTableId ? `保存成员（${chosen.length} 位）` : `创建圆桌群聊（${chosen.length} 位）`}</button>
          ${(editingTableId || data.tables.length) ? '<button type="button" class="wrt-btn" data-wrt="cancel-setup">返回</button>' : ''}
        </div>
      </div>`;
    }

    function jobActionsHtml(table, job) {
      const m = memberOf(table, job.member), active = ACTIVE.has(job.status);
      const needLogin = /尚未登录|要求登录|人机验证/.test(job.error || '');
      const btns = [];
      if (job.text) {
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="copy">复制全文</button>`);
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="quote-next">引用到下一轮</button>`);
      }
      if (m.exists) {
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="view">${needLogin ? '去登录' : '打开原网页'}</button>`);
      }
      if (active) btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="stop">停止</button>`);
      if (job.status === 'attention') {
        if (job.text) btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="accept">确认完成</button>`);
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="reread">重新提取</button>`);
      }
      if (job.status === 'error') btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="resend">重新发送</button>`);
      if (['attention', 'error', 'stopped'].includes(job.status)) {
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="force" title="直接提取该网页上最新一条回答">读最新回答</button>`);
      }
      if (!['done', 'skipped'].includes(job.status)) {
        btns.push(`<button type="button" class="wrt-pill-btn" data-wrt-job="skip">跳过</button>`);
      }
      return btns.join('');
    }

    function renderAnswerArticle(table, round, job, { showHeader = true } = {}) {
      const m = memberOf(table, job.member), active = ACTIVE.has(job.status);
      const captainMark = round.kind === 'summary' ? '<em class="wrt-tag">队长</em>' : '';
      const words = charCount(job.text);
      return `<article class="wrt-card s-${esc(job.status)}" data-wrt-job-id="${esc(job.id)}">
        ${showHeader ? `<header>${logoHtml(m)}<strong>${esc(m.name)}</strong>${captainMark}${job.mode ? `<small>${esc(job.mode)}</small>` : ''}<span class="wrt-state">${esc(job.statusText)}${words ? ` · ${words} 字` : ''}</span></header>` : ''}
        ${job.error ? `<p class="wrt-err">${esc(job.error)}</p>${liteHintRow(job.error)}` : ''}
        <div class="wrt-md">${job.text ? markdown(job.text) : `<p class="wrt-wait">${active ? '正在等待成员网页回答…' : job.status === 'skipped' ? '本轮已跳过' : '暂无正文'}</p>`}</div>
        <footer>${jobActionsHtml(table, job)}</footer>
      </article>`;
    }

    function renderReadingBody(table, round) {
      if (!round) {
        return `<section class="wrt-empty-hero">
          <h2>一个问题，多种视角</h2>
          <p>下属成员网页已挂入左侧栏该圆桌下方。首次使用某家网页时可先点侧栏成员完成登录，随后在下方输入问题，并发提问所有成员。</p>
        </section>`;
      }
      const jobs = round.jobs || [];
      if (!jobs.length) return '';
      if (!jobs.some(j => j.member === activeMemberA)) activeMemberA = jobs[0]?.member || '';
      if (!jobs.some(j => j.member === activeMemberB) || activeMemberB === activeMemberA) {
        activeMemberB = (jobs.find(j => j.member !== activeMemberA) || jobs[0])?.member || '';
      }

      if (layout === 'a' || jobs.length === 1) {
        const currentJob = jobs.find(j => j.member === activeMemberA) || jobs[0];
        const pills = jobs.map(j => {
          const m = memberOf(table, j.member);
          const words = charCount(j.text);
          const dotCls = j.status === 'done' ? 'done' : ACTIVE.has(j.status) ? 'run' : j.status === 'error' ? 'err' : 'idle';
          return `<button type="button" class="wrt-member-pill${j.member === currentJob.member ? ' on' : ''}" data-wrt-pick-a="${esc(j.member)}">`
            + `${logoHtml(m)}<strong>${esc(m.name)}</strong><i class="wrt-dot ${dotCls}"></i>`
            + `<small>${words ? `${words} 字` : esc(j.statusText)}</small></button>`;
        }).join('');
        return `<div class="wrt-member-pills" role="tablist">${pills}</div>`
          + renderAnswerArticle(table, round, currentJob, { showHeader: false });
      }

      if (layout === 'b') {
        const jobA = jobs.find(j => j.member === activeMemberA) || jobs[0];
        const jobB = jobs.find(j => j.member === activeMemberB) || jobs[1] || jobs[0];
        const opts = sel => jobs.map(j => {
          const m = memberOf(table, j.member);
          return `<option value="${esc(j.member)}"${j.member === sel ? ' selected' : ''}>${esc(m.name)}（${charCount(j.text) ? charCount(j.text) + ' 字' : j.statusText}）</option>`;
        }).join('');
        return `<div class="wrt-compare">
          <div class="wrt-compare-col"><div class="wrt-compare-head"><select data-wrt-select-a aria-label="左侧对读成员">${opts(jobA.member)}</select></div>${renderAnswerArticle(table, round, jobA, { showHeader: false })}</div>
          <div class="wrt-compare-col"><div class="wrt-compare-head"><select data-wrt-select-b aria-label="右侧对读成员">${opts(jobB.member)}</select></div>${renderAnswerArticle(table, round, jobB, { showHeader: false })}</div>
        </div>`;
      }

      return `<div class="wrt-grid${jobs.length === 1 ? ' one' : ''}">${jobs.map(j => renderAnswerArticle(table, round, j, { showHeader: true })).join('')}</div>`;
    }

    function renderController(table) {
      const latestRound = table.rounds.at(-1) || null;
      const doneCount = (latestRound?.jobs || []).filter(j => j.status === 'done' && j.text).length;
      if (!table.rounds.length && nextKind !== 'ask') nextKind = 'ask';
      const draftVal = root.querySelector('.wrt-draft-input')?.value || '';
      const freshChecked = root.querySelector('[data-wrt-fresh]') ? !!root.querySelector('[data-wrt-fresh]').checked : !table.rounds.length;

      // 左侧成员实时状态卡（对齐 AI圆桌lite）
      const memberCards = table.memberInfo.map(m => {
        const job = latestRound?.jobs.find(j => j.member === m.id) || null;
        const words = job ? charCount(job.text) : 0;
        const stateLabel = job
          ? (job.status === 'done' ? `已完成，${words} 字` : `${job.statusText}${words ? `，${words} 字` : ''}`)
          : (m.status === 'running' ? '回答中' : m.status === 'ready' ? '网页已打开' : m.status === 'dormant' ? '休眠（提问自动唤醒）' : m.status === 'error' ? '网页异常' : '就绪');
        const dotCls = job
          ? (job.status === 'done' ? 'done' : ACTIVE.has(job.status) ? 'run' : job.status === 'error' ? 'err' : 'idle')
          : (m.status === 'ready' ? 'done' : m.status === 'error' ? 'err' : 'idle');
        const rowBtns = [];
        if (job && ['attention', 'error', 'stopped', 'done'].includes(job.status)) {
          rowBtns.push(`<button type="button" data-wrt-mjob="reread" data-job-id="${esc(job.id)}">↻ 重新提取</button>`);
        }
        if (job && job.status === 'error') {
          rowBtns.push(`<button type="button" data-wrt-mjob="resend" data-job-id="${esc(job.id)}">▷ 重新发送</button>`);
        }
        if (job && !['done', 'skipped'].includes(job.status)) {
          rowBtns.push(`<button type="button" data-wrt-mjob="skip" data-job-id="${esc(job.id)}">⏭ 跳过</button>`);
        }
        if (m.exists) {
          rowBtns.push(`<button type="button" data-wrt-open-member="${esc(m.id)}">↗ 原网页</button>`);
        }
        return `<div class="wrt-mcard">
          <div class="wrt-mcard-top">${logoHtml(m)}<strong>${esc(m.name)}</strong>${m.id === table.captain ? '<em class="wrt-tag">队长</em>' : ''}<span class="wrt-mcard-state"><i class="wrt-dot ${dotCls}"></i>${esc(stateLabel)}</span></div>
          ${rowBtns.length ? `<div class="wrt-mcard-acts">${rowBtns.join('')}</div>` : ''}
        </div>`;
      }).join('');

      // 右侧下一轮控制器（对齐 AI圆桌lite）
      const hasHistory = table.rounds.length > 0;
      const canDiscuss = !table.busy && doneCount >= 2;
      const canSummary = !table.busy && doneCount >= 1;
      const tplKey = templateKeyFor(nextKind, style);
      const isCustomTpl = !!(tplKey && customTemplates[tplKey]);
      const tplText = activeTemplateFor(nextKind, style);
      const modeDesc = nextKind === 'ask'
        ? (hasHistory ? '向全部成员发送新问题或追问，各家独立作答。' : '输入第一个问题，后台同时发给全部成员网页。')
        : nextKind === 'discuss'
          ? '每位成员收到其他成员上一轮的回答，互相评判，找出分歧与共识。'
          : nextKind === 'inspire'
            ? '把其他成员的回答作为灵感碰撞组合，各自给出升级版方案。'
            : '由圆桌队长综合各家回答，输出有依据的总结结论。';

      let subOptions = '';
      if (nextKind === 'discuss') {
        subOptions = `<div class="wrt-sub-row"><span>讨论方式</span><div class="wrt-seg small">
          <button type="button" class="${style === 'debate' ? 'on' : ''}" data-wrt-set-style="debate">互挑错</button>
          <button type="button" class="${style === 'collab' ? 'on' : ''}" data-wrt-set-style="collab">取长补短</button>
        </div></div>`;
      } else if (nextKind === 'summary') {
        subOptions = `<div class="wrt-sub-row"><span>队长</span>
          <select data-wrt-lead aria-label="队长">${table.memberInfo.map(m => `<option value="${esc(m.id)}"${m.id === table.captain ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
          <div class="wrt-seg small">
            <button type="button" class="${depth === '简要结论' ? 'on' : ''}" data-wrt-set-depth="简要结论">简要结论</button>
            <button type="button" class="${depth === '深入分析' ? 'on' : ''}" data-wrt-set-depth="深入分析">深入分析</button>
          </div></div>`;
      }

      const presetCard = tplKey ? `<div class="wrt-preset-box">
        <div class="wrt-preset-head">
          <span>预设提示词 · ${esc(nextKind === 'discuss' ? '观点讨论 · ' + (style === 'collab' ? '取长补短' : '互挑错') : nextKind === 'inspire' ? '互相激发' : '队长总结')}${isCustomTpl ? ' <em class="wrt-tag">已自定义</em>' : ''}</span>
          <span>
            ${isCustomTpl ? '<button type="button" class="wrt-link-btn" data-wrt="reset-preset">恢复默认</button>' : ''}
            <button type="button" class="wrt-link-btn" data-wrt="toggle-preset">${editingPreset ? '完成' : '编辑'}</button>
          </span>
        </div>
        ${editingPreset
          ? `<textarea class="wrt-preset-editor" rows="4" data-wrt-preset-input>${esc(tplText)}</textarea>`
          : `<div class="wrt-preset-preview">${esc(tplText).replace(/\{(队友回答|各家回答|问题|轮次引导|总结要求)\}/g, '<span class="wrt-slot-chip">$1</span>')}</div>`}
      </div>` : '';

      const previewHtml = Array.isArray(previewList) ? `<div class="wrt-preview-drawer">
        <div class="wrt-preset-head"><strong>各家实际收到的完整内容预览</strong><button type="button" class="wrt-link-btn" data-wrt="close-preview">收起</button></div>
        ${previewList.map(p => `<details class="wrt-preview-item"><summary>${esc(p.name)}（${charCount(p.prompt)} 字）</summary><pre>${esc(p.prompt)}</pre></details>`).join('')}
      </div>` : '';

      const submitLabel = nextKind === 'ask'
        ? (hasHistory ? '发送追问' : '开始圆桌')
        : nextKind === 'discuss' ? '发起讨论' : nextKind === 'inspire' ? '发起激发' : '生成队长总结';
      const submitDisabled = table.busy
        || (nextKind === 'discuss' && !canDiscuss)
        || (nextKind === 'inspire' && !canDiscuss)
        || (nextKind === 'summary' && !canSummary);

      return `<section class="wrt-dock-wrap">
        <details class="wrt-dock-details" open>
          <summary class="wrt-dock-summary">▼ 继续这场圆桌 <span>${hasHistory ? `基于第 ${table.rounds.length} 轮` : '第一轮'}</span></summary>
          <div class="wrt-controller">
            <div class="wrt-ctrl-members">
              <div class="wrt-ctrl-head"><strong>成员 <span>${table.memberInfo.filter(m => m.exists).length}/${table.memberInfo.length}</span></strong><button type="button" class="wrt-link-btn" data-wrt="edit-members">编辑成员</button></div>
              <div class="wrt-mcard-list">${memberCards}</div>
            </div>
            <div class="wrt-ctrl-next">
              <div class="wrt-ctrl-head"><strong>下一轮</strong><small>${hasHistory ? `共 ${table.rounds.length} 轮记录` : '这是第一轮'}</small></div>
              <div class="wrt-seg" role="tablist" aria-label="下一轮方式">
                <button type="button" class="${nextKind === 'ask' ? 'on' : ''}" data-wrt-mode="ask">${hasHistory ? '独立迭代' : '同题提问'}</button>
                <button type="button" class="${nextKind === 'discuss' ? 'on' : ''}" data-wrt-mode="discuss"${!hasHistory ? ' disabled title="先完成第 1 轮提问"' : ''}>观点讨论</button>
                <button type="button" class="${nextKind === 'inspire' ? 'on' : ''}" data-wrt-mode="inspire"${!hasHistory ? ' disabled title="先完成第 1 轮提问"' : ''}>互相激发</button>
                <button type="button" class="${nextKind === 'summary' ? 'on' : ''}" data-wrt-mode="summary"${!hasHistory ? ' disabled title="先完成第 1 轮提问"' : ''}>队长总结</button>
              </div>
              <p class="wrt-mode-desc">${esc(modeDesc)}</p>
              ${subOptions}
              ${presetCard}
              <label class="wrt-input-label">${nextKind === 'ask' ? '提问内容' : '你的补充（可选，附在预设提示词之后）'}</label>
              <textarea class="wrt-draft-input" rows="3" placeholder="${nextKind === 'ask' ? '输入问题，同时发给本圆桌全部成员（Ctrl+Enter 发送）…' : '例如：请用表格对比优缺点，或重点分析边界条件（可留空）…'}"></textarea>
              ${previewHtml}
              <div class="wrt-submit-row">
                <span class="wrt-submit-left">
                  ${nextKind === 'ask' ? `<label class="wrt-check"><input type="checkbox" data-wrt-fresh${freshChecked ? ' checked' : ''}>在新对话里问</label>` : `<button type="button" class="wrt-link-btn" data-wrt="preview-prompts"${submitDisabled ? ' disabled' : ''}>预览各家收到的内容</button>`}
                </span>
                <span class="wrt-submit-right">
                  ${table.busy ? '<button type="button" class="wrt-btn" data-wrt="stop-all">全部停止</button>' : ''}
                  <button type="button" class="wrt-primary wrt-go-btn" data-wrt="submit-round"${submitDisabled ? ' disabled' : ''}>${esc(submitLabel)} <kbd>Ctrl Enter</kbd></button>
                </span>
              </div>
            </div>
          </div>
        </details>
      </section>`;
    }

    function paint() {
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && mainEl.contains(sel.anchorNode)) { pendingPaint = true; return; }
      const focusedInput = document.activeElement && root.contains(document.activeElement)
        && (document.activeElement.classList.contains('wrt-draft-input') || document.activeElement.classList.contains('wrt-preset-editor') || document.activeElement.classList.contains('wrt-time-search'));
      const savedDraft = root.querySelector('.wrt-draft-input')?.value;
      const savedSearch = root.querySelector('.wrt-time-search')?.value;
      const activeClass = focusedInput ? document.activeElement.className : '';

      const table = currentTable();
      if (!setup && !table) {
        if (data.tables.length) tableId = data.tables[0].id;
        else setup = true;
      }
      const cur = currentTable();
      paintHeader(cur);
      if (setup || !cur) {
        paintSetupView();
        return;
      }

      const rounds = cur.rounds || [];
      if (!roundId || !rounds.some(r => r.id === roundId)) {
        roundId = rounds.at(-1)?.id || null;
      }
      const activeRound = rounds.find(r => r.id === roundId) || rounds.at(-1) || null;
      const q = searchQuery.trim().toLowerCase();
      const filteredRounds = rounds.filter((r, idx) => {
        if (!q) return true;
        const hay = [`第${idx + 1}轮`, r.kindName, r.prompt || '', ...r.jobs.map(j => j.text || '')].join(' ').toLowerCase();
        return hay.includes(q);
      });

      const timelineItems = filteredRounds.map(r => {
        const idx = rounds.indexOf(r);
        const doneN = r.jobs.filter(j => j.status === 'done' && j.text).length;
        const title = r.prompt || (idx === 0 ? '圆桌提问' : r.kindName);
        return `<button type="button" class="wrt-time-item${r.id === activeRound?.id ? ' on' : ''}" data-wrt-round-pick="${esc(r.id)}">
          <div class="wrt-time-top"><span class="wrt-time-clock">${esc(formatClock(r.createdAt))}</span><span class="wrt-time-tag">${esc(r.kindName)}</span><span class="wrt-time-cnt">${doneN}/${r.jobs.length}</span></div>
          <div class="wrt-time-q">${esc(title.slice(0, 60))}</div>
        </button>`;
      }).join('');

      const roundDoneCount = activeRound ? activeRound.jobs.filter(j => j.status === 'done' && j.text).length : 0;
      const roundQuestion = activeRound?.prompt || rounds.find(r => r.kind === 'ask')?.prompt || '一个问题，多种视角';

      mainEl.innerHTML = `<div class="wrt-desktop">
        <aside class="wrt-timeline">
          <input type="search" class="wrt-time-search" placeholder="搜索提问与回答" value="${esc(searchQuery)}" aria-label="搜索提问与回答">
          <nav class="wrt-time-list" aria-label="轮次历史">${timelineItems || `<p class="wrt-time-empty">${rounds.length ? '没有匹配的轮次' : '提问后按时间记录在这里'}</p>`}</nav>
          ${rounds.length > 1 && activeRound?.id !== rounds.at(-1)?.id ? '<div class="wrt-time-foot"><button type="button" class="wrt-link-btn" data-wrt="latest-round">回到最新一轮</button></div>' : ''}
        </aside>
        <div class="wrt-work">
          <div class="wrt-reading-scroll">
            ${activeRound ? `<header class="wrt-work-head">
              <h2 class="wrt-question">${esc(roundQuestion)}</h2>
              <div class="wrt-meta-row">
                <span class="wrt-round-badge">${esc(activeRound.kindName)}</span>
                <span>${esc(formatClock(activeRound.createdAt))}</span>
                <span>${roundDoneCount} 份完整回答</span>
                ${roundDoneCount > 1 ? '<button type="button" class="wrt-link-btn" data-wrt="copy-round">复制整轮</button>' : ''}
                ${handoffButtonHtml(activeRound, roundDoneCount)}
                <span class="wrt-spacer"></span>
                <div class="wrt-seg small" role="group" aria-label="阅读方式">
                  <button type="button" class="${layout === 'a' ? 'on' : ''}" data-wrt-layout="a">单篇</button>
                  <button type="button" class="${layout === 'b' ? 'on' : ''}" data-wrt-layout="b"${activeRound.jobs.length < 2 ? ' disabled' : ''}>对读</button>
                  <button type="button" class="${layout === 'c' ? 'on' : ''}" data-wrt-layout="c">索引</button>
                </div>
              </div>
            </header>` : ''}
            <div class="wrt-reader-body">${renderReadingBody(cur, activeRound)}</div>
          </div>
          ${renderController(cur)}
        </div>
      </div>`;

      if (savedDraft !== undefined) {
        const box = root.querySelector('.wrt-draft-input');
        if (box) box.value = savedDraft;
      }
      if (savedSearch !== undefined) {
        const sbox = root.querySelector('.wrt-time-search');
        if (sbox) sbox.value = savedSearch;
      }
      if (activeClass) {
        const selector = '.' + activeClass.trim().split(/\s+/)[0];
        const target = root.querySelector(selector);
        if (target) {
          target.focus();
          try { const len = target.value.length; target.setSelectionRange(len, len); } catch {}
        }
      }
    }

    async function submitRound() {
      if (busyAction) return;
      const table = currentTable();
      if (!table) return;
      const box = root.querySelector('.wrt-draft-input');
      const text = box ? box.value : '';
      const fresh = !!root.querySelector('[data-wrt-fresh]')?.checked;
      const tplKey = templateKeyFor(nextKind, style);
      const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
      busyAction = true;
      try {
        if (box) box.value = '';
        previewList = null;
        const r = await call('web-roundtable:ask', {
          tableId: table.id, kind: nextKind, text, style, depth, fresh, customTemplate,
        });
        roundId = r.roundId || null;
        acceptData(r);
      } catch (e) {
        const nowBox = root.querySelector('.wrt-draft-input');
        if (nowBox && !nowBox.value) nowBox.value = text;
        report(e);
      } finally {
        busyAction = false;
      }
    }

    root.addEventListener('click', async event => {
      const t = event.target;
      if (t.closest('[data-wrt-lite]')) { openLitePage(); return; }
      const layoutBtn = t.closest('[data-wrt-layout]');
      if (layoutBtn) {
        layout = layoutBtn.dataset.wrtLayout;
        savePrefs(); paint(); return;
      }
      const pickABtn = t.closest('[data-wrt-pick-a]');
      if (pickABtn) {
        activeMemberA = pickABtn.dataset.wrtPickA;
        paint(); return;
      }
      const roundPick = t.closest('[data-wrt-round-pick]');
      if (roundPick) {
        roundId = roundPick.dataset.wrtRoundPick;
        paint(); return;
      }
      const modeBtn = t.closest('[data-wrt-mode]');
      if (modeBtn && !modeBtn.disabled) {
        nextKind = modeBtn.dataset.wrtMode;
        editingPreset = false; previewList = null;
        paint(); return;
      }
      const styleBtn = t.closest('[data-wrt-set-style]');
      if (styleBtn) {
        style = styleBtn.dataset.wrtSetStyle === 'collab' ? 'collab' : 'debate';
        editingPreset = false; previewList = null;
        savePrefs(); paint(); return;
      }
      const depthBtn = t.closest('[data-wrt-set-depth]');
      if (depthBtn) {
        depth = depthBtn.dataset.wrtSetDepth === '深入分析' ? '深入分析' : '简要结论';
        previewList = null;
        savePrefs(); paint(); return;
      }
      const openMemberBtn = t.closest('[data-wrt-open-member]');
      if (openMemberBtn) {
        const webId = openMemberBtn.dataset.wrtOpenMember;
        if (!isSplit) onRequestClose?.({ keepOpen: false });
        openWebSession(webId);
        return;
      }
      const mjobBtn = t.closest('[data-wrt-mjob]');
      if (mjobBtn) {
        const table = currentTable();
        if (!table) return;
        const act = mjobBtn.dataset.wrtMjob, jobId = mjobBtn.dataset.jobId;
        const ch = { reread: 'web-roundtable:reread', resend: 'web-roundtable:resend', skip: 'web-roundtable:skip' }[act];
        if (ch) { try { acceptData(await call(ch, { tableId: table.id, jobId })); } catch (e) { report(e); } }
        return;
      }

      const act = t.closest('[data-wrt]')?.dataset.wrt;
      if (act === 'close') { onRequestClose?.(); return; }
      if (act === 'latest-round') {
        const table = currentTable();
        roundId = table?.rounds.at(-1)?.id || null;
        paint(); return;
      }
      if (act === 'new') {
        editingTableId = null;
        pickedSites = new Set(defaultSites);
        captainSite = defaultSites.includes('deepseek') ? 'deepseek' : (defaultSites[0] || 'deepseek');
        setup = true; paint(); return;
      }
      if (act === 'edit-members') {
        const table = currentTable();
        if (!table) return;
        editingTableId = table.id;
        const sites = table.memberInfo.map(m => m.site).filter(Boolean);
        pickedSites = new Set(sites.length >= 2 ? sites : defaultSites);
        captainSite = table.memberInfo.find(m => m.id === table.captain)?.site || 'deepseek';
        setup = true; paint(); return;
      }
      if (act === 'cancel-setup') {
        setup = false; editingTableId = null;
        tableId = tableId || data.tables[0]?.id || null;
        paint(); return;
      }
      if (act === 'start') {
        const sites = SITE_ORDER.filter(s => pickedSites.has(s));
        try {
          if (editingTableId) {
            acceptData(await call('web-roundtable:update', { tableId: editingTableId, sites, captainSite }));
            tableId = editingTableId;
          } else {
            const r = await call('web-roundtable:create', { sites, captainSite });
            tableId = r.tableId;
            acceptData(r);
          }
          defaultSites = sites;
          editingTableId = null; setup = false;
          savePrefs(); paint();
          root.querySelector('.wrt-draft-input')?.focus();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'remove') {
        const table = currentTable();
        if (!table) return;
        if (!window.confirm(`关闭圆桌群聊「${table.title || '新的圆桌'}」并同时关闭它下属的成员网页？`)) return;
        try {
          acceptData(await call('web-roundtable:remove', { tableId: table.id, closeMembers: true }));
          tableId = data.tables[0]?.id || null;
          setup = !tableId;
          paint();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'export') {
        const table = currentTable();
        if (!table) return;
        const mdLines = [`# AI圆桌 · ${table.title || '未命名圆桌'}`, ''];
        table.rounds.forEach((r, idx) => {
          mdLines.push(`## 第 ${idx + 1} 轮 · ${r.kindName}`);
          if (r.prompt) mdLines.push('', `> ${r.prompt.replace(/\n/g, '\n> ')}`);
          for (const j of r.jobs) {
            if (!j.text) continue;
            mdLines.push('', `### ${memberOf(table, j.member).name}`, '', j.text);
          }
          mdLines.push('');
        });
        try {
          await writeClipboard(mdLines.join('\n'));
          showToast('整场圆桌记录已复制为 Markdown');
        } catch (e) { report(e); }
        return;
      }
      if (act === 'copy-round') {
        const table = currentTable();
        const r = table?.rounds.find(x => x.id === roundId) || table?.rounds.at(-1);
        if (!table || !r) return;
        const out = r.jobs.filter(j => j.text).map(j => `【${memberOf(table, j.member).name}】\n${j.text}`).join('\n\n---\n\n');
        try { await writeClipboard(out); showToast('已复制本轮全部回答'); } catch (e) { report(e); }
        return;
      }
      if (act === 'handoff-codeagent') {
        const table = currentTable();
        const r = table?.rounds.find(x => x.id === roundId) || table?.rounds.at(-1);
        if (!table || !r || typeof openNewSession !== 'function') return;
        // 成功时打开的新建会话窗口本身就是反馈，不另弹提示（右下角的提示会盖住窗口的「创建会话」按钮）；失败在按钮旁给原因和「重试」。
        await handoff.run(r.id, { table, round: r });
        return;
      }
      if (act === 'toggle-preset') {
        if (editingPreset) {
          const tplKey = templateKeyFor(nextKind, style);
          const val = root.querySelector('[data-wrt-preset-input]')?.value?.trim() || '';
          if (tplKey) {
            if (val && val !== TEMPLATES[tplKey]) customTemplates[tplKey] = val;
            else delete customTemplates[tplKey];
            savePrefs();
            showToast('预设已保存，之后圆桌都用这一版');
          }
        }
        editingPreset = !editingPreset;
        paint(); return;
      }
      if (act === 'reset-preset') {
        const tplKey = templateKeyFor(nextKind, style);
        if (tplKey) { delete customTemplates[tplKey]; savePrefs(); }
        editingPreset = false;
        paint(); return;
      }
      if (act === 'preview-prompts') {
        const table = currentTable();
        if (!table) return;
        const text = root.querySelector('.wrt-draft-input')?.value || '';
        const tplKey = templateKeyFor(nextKind, style);
        const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
        try {
          const r = await call('web-roundtable:preview', { tableId: table.id, kind: nextKind, text, style, depth, customTemplate });
          previewList = r.prompts || [];
          paint();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'close-preview') { previewList = null; paint(); return; }
      if (act === 'stop-all') {
        try { acceptData(await call('web-roundtable:stop', { tableId })); } catch (e) { report(e); }
        return;
      }
      if (act === 'submit-round') {
        await submitRound();
        return;
      }

      const jobAct = t.closest('[data-wrt-job]')?.dataset.wrtJob;
      const card = t.closest('[data-wrt-job-id]');
      if (jobAct && card) {
        const table = currentTable(), jobId = card.dataset.wrtJobId;
        const job = table?.rounds.flatMap(r => r.jobs).find(j => j.id === jobId);
        if (!job) return;
        try {
          if (jobAct === 'view') {
            if (!isSplit) onRequestClose?.();
            openWebSession(job.member);
            return;
          }
          if (jobAct === 'copy') {
            await writeClipboard(job.text);
            showToast('已复制全文');
            return;
          }
          if (jobAct === 'quote-next') {
            const m = memberOf(table, job.member);
            const snippet = `> 引用【${m.name}】：\n> ${String(job.text || '').trim().split('\n').slice(0, 12).join('\n> ')}\n\n`;
            const box = root.querySelector('.wrt-draft-input');
            if (box) {
              box.value = (box.value ? box.value.trimEnd() + '\n\n' : '') + snippet;
              box.focus();
            }
            showToast('已引用到下一轮输入框');
            return;
          }
          const channel = {
            stop: 'web-roundtable:stop', accept: 'web-roundtable:accept',
            reread: 'web-roundtable:reread', force: 'web-roundtable:reread',
            resend: 'web-roundtable:resend', skip: 'web-roundtable:skip',
          }[jobAct];
          if (jobAct === 'force' && !window.confirm('不核对提问原文，直接读取这个网页上最新的一条回答作为本轮结果？请先确认网页里最新的提问就是这一轮的。')) return;
          acceptData(await call(channel, { tableId: table.id, jobId, force: jobAct === 'force' }));
        } catch (e) { report(e); }
      }
    });

    root.addEventListener('change', event => {
      const t = event.target;
      if (t.matches('[data-wrt-site]')) {
        if (t.checked) pickedSites.add(t.dataset.wrtSite); else pickedSites.delete(t.dataset.wrtSite);
        paint(); return;
      }
      if (t.matches('[data-wrt-captain-site]')) { captainSite = t.value; return; }
      if (t.matches('.wrt-pick')) {
        if (t.value) { tableId = t.value; setup = false; roundId = null; paint(); }
        return;
      }
      if (t.matches('[data-wrt-select-a]')) { activeMemberA = t.value; paint(); return; }
      if (t.matches('[data-wrt-select-b]')) { activeMemberB = t.value; paint(); return; }
      if (t.matches('[data-wrt-lead]')) {
        void call('web-roundtable:update', { tableId, captain: t.value }).then(acceptData).catch(report);
      }
    });

    root.addEventListener('input', event => {
      if (event.target.matches('.wrt-time-search')) {
        searchQuery = event.target.value;
        paint();
      }
    });

    root.addEventListener('keydown', event => {
      if (event.target.matches('.wrt-draft-input') && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void submitRound();
      }
    });

    const onMouseUp = () => {
      if (!pendingPaint) return;
      pendingPaint = false;
      setTimeout(() => {
        const s = window.getSelection?.();
        if (s && !s.isCollapsed && mainEl.contains(s.anchorNode)) pendingPaint = true;
        else paint();
      }, 0);
    };
    document.addEventListener('mouseup', onMouseUp);

    return {
      paint,
      setTarget({ tableId: nextId, sites, setup: wantSetup } = {}) {
        if (Array.isArray(sites) && sites.length) {
          pickedSites = new Set(sites.filter(s => SITE_ORDER.includes(s)));
          setup = true; editingTableId = null;
        } else if (wantSetup) {
          pickedSites = new Set(defaultSites);
          setup = true; editingTableId = null;
        } else if (nextId) {
          tableId = nextId; setup = false; roundId = null;
        } else if (!tableId) {
          tableId = data.tables[0]?.id || null;
          setup = !tableId;
        }
        paint();
      },
      getTableId: () => (!setup ? tableId : null),
      focus: () => root.querySelector('.wrt-draft-input')?.focus(),
      fillDraft(text) {
        const box = root.querySelector('.wrt-draft-input');
        if (box) { box.value = text; box.focus(); return true; }
        return false;
      },
      dispose() {
        document.removeEventListener('mouseup', onMouseUp);
        root.remove();
      },
    };
  }

  // ── 主区圆桌面板 ──
  const panel = document.createElement('section');
  panel.id = 'web-roundtable-panel';
  panel.className = 'web-roundtable-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', '圆桌群聊');
  document.body.append(panel);

  const splitSurfaces = new Set();
  const primarySurface = mountSurface(panel, {
    isSplit: false,
    onRequestClose: () => leave(),
  });

  function place() {
    if (panel.hidden) return;
    const host = document.getElementById('terminal-panel');
    const r = host && host.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) Object.assign(panel.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    else {
      const bar = document.getElementById('app-toolbar'), side = document.getElementById('sidebar');
      const left = side ? side.getBoundingClientRect().right : 0, top = bar ? bar.getBoundingClientRect().bottom : 0;
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: (window.innerWidth - left) + 'px', height: (window.innerHeight - top) + 'px' });
    }
  }
  const observer = window.ResizeObserver ? new window.ResizeObserver(() => place()) : null;

  async function open({ tableId: wanted, sites, setup: wantSetup } = {}) {
    try { beforeShow(); } catch (e) { console.warn('[web-roundtable] 收起其他视图失败：', e.message); }
    panel.hidden = false;
    document.body.classList.add('web-roundtable-open');
    place();
    const host = document.getElementById('terminal-panel');
    if (observer && host) { observer.disconnect(); observer.observe(host); }
    try { acceptData(await call('web-roundtable:list')); } catch (e) { report(e); }
    primarySurface.setTarget({ tableId: wanted, sites, setup: wantSetup });
    afterShow();
  }
  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    document.body.classList.remove('web-roundtable-open');
    observer?.disconnect();
    notifySubscribers();
  }
  function leave() { close(); afterLeave(); }

  async function createAndOpen({ sites, captainSite, title } = {}) {
    const r = await call('web-roundtable:create', { sites, captainSite, title });
    acceptData(r);
    await open({ tableId: r.tableId });
    return r;
  }

  // ── 右分屏挂载（左 CodeAgent + 右 圆桌群聊 同屏双栏） ──
  function createSplitView(wantedTableId, hostEl) {
    hostEl.classList.add('wrt-split-host');
    const surface = mountSurface(hostEl, { isSplit: true, initialTableId: wantedTableId });
    surface.wantedTableId = wantedTableId;
    splitSurfaces.add(surface);
    void call('web-roundtable:list').then(acceptData).catch(() => {});
    surface.setTarget({ tableId: wantedTableId });
    return {
      sessionId: 'wrt:' + wantedTableId,
      setVisible(v) { hostEl.hidden = !v; if (v) surface.paint(); },
      updateStatus() {},
      resize() {},
      focus: () => surface.focus(),
      fillDraft: text => surface.fillDraft(text),
      dispose() {
        splitSurfaces.delete(surface);
        surface.dispose();
        hostEl.classList.remove('wrt-split-host');
      },
    };
  }

  function acceptData(next) {
    if (!next || !Array.isArray(next.tables)) return;
    const hadAny = data.tables.length > 0;
    data = next;
    if (!panel.hidden) primarySurface.paint();
    for (const s of [...splitSurfaces]) {
      if (hadAny && s.wantedTableId && !data.tables.some(t => t.id === s.wantedTableId)) {
        onSessionClosed?.('wrt:' + s.wantedTableId);
      } else {
        s.paint();
      }
    }
    notifySubscribers();
  }

  ipcRenderer.on('web-roundtable:changed', (_e, next) => acceptData(next));
  ipcRenderer.on('web-sessions:changed', () => {
    void call('web-roundtable:list').then(acceptData).catch(() => {});
  });
  window.addEventListener('resize', place);
  void call('web-roundtable:list').then(acceptData).catch(() => {});

  return {
    open,
    close,
    createAndOpen,
    createSplitView,
    isOpen: () => !panel.hidden,
    activeTableId: () => (!panel.hidden ? primarySurface.getTableId() : null),
    state: () => data,
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
  };
}

module.exports = { createWebRoundtableUi };
