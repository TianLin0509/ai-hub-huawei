'use strict';
// Token 页外壳与新增子页的 HTML（2026-12-09，T2 向导控制台定稿）：只拼字符串，不碰 DOM、不发 IPC，便于单测。
// 号池、局域网、用量统计、连接与安装沿用原有渲染（codeagent-accounts-view / lan-pool-settings / account-token-view / community-welcome），
// 这里只负责页内子导航、页头签到状态行、概览（一键配齐向导与配置结果）、免费 API、部门 API 列表与 CodeAgent 扩展模型卡。
const { STEPS, TOTAL_EST, findChannel, hasGroup, usd } = require('./token-wizard');

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const svg = (d, size = 16, sw = 1.8) => `<svg class="tkp-i" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  bolt: s => svg('<path d="M13 2.5L4.5 13.5H12l-1 8 8.5-11H12z"/>', s || 16, 1.9),
  check: s => svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', s || 14, 2.2),
  x: s => svg('<path d="M6 6l12 12M18 6L6 18"/>', s || 14, 2),
  skip: s => svg('<path d="M5 12h14"/>', s || 14, 2),
  retry: s => svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>', s || 14, 1.9),
  gift: s => svg('<rect x="3.5" y="8" width="17" height="4" rx="1"/><path d="M5 12v8h14v-8M12 8v12M12 8c-1.5-3.5-5-4-5-1.5S10 8 12 8zm0 0c1.5-3.5 5-4 5-1.5S14 8 12 8z"/>', s),
  cal: s => svg('<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/><path d="M9 14.5l2 2 4-4"/>', s),
  key: s => svg('<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l3 3M14 9l2 2"/>', s),
  users: s => svg('<circle cx="9" cy="8" r="3.5"/><path d="M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2 .6 3 2.8 3 6"/>', s),
  chart: s => svg('<path d="M4 20V4M4 20h16"/><path d="M8 16v-5M12 16V8M16 16v-3"/>', s),
  shield: s => svg('<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/>', s),
  building: s => svg('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2"/>', s),
  chev: s => svg('<path d="M9 6l6 6-6 6"/>', s || 14, 2),
};
const STEP_ICON = { w3: 'shield', key: 'key', def: 'key', ck: 'cal', wc: 'users', ca: 'bolt', wb: 'shield', auto: 'cal' };
const spin = '<span class="tkp-spin" aria-hidden="true"></span>';
const btn = (action, label, cls = '', attrs = '') => `<button type="button" class="tkp-btn ${cls}" data-tk="${action}" ${attrs}>${label}</button>`;
const tag = (text, tone = '') => `<span class="tkp-tag ${tone}">${esc(text)}</span>`;
const sw = (on, action, attrs = '') => `<button type="button" class="tkp-sw${on ? ' on' : ''}" role="switch" aria-checked="${!!on}" data-tk="${action}" ${attrs}><i></i></button>`;

const VIEWS = Object.freeze([
  { id: 'overview', name: '概览', icon: 'bolt', title: '概览', sub: '一键配齐免费模型，查看配置结果与签到状态' },
  { id: 'codeagent', name: 'CodeAgent', icon: 'users', title: 'CodeAgent', sub: '号池账号、局域网共享与扩展模型' },
  { id: 'dept', name: '部门 API', icon: 'building', title: '部门 API', sub: '部门模型网关与自有接口的 API Key，以及本机 Agent 工具安装' },
  { id: 'free', name: '免费 API', icon: 'gift', title: '免费 API', sub: '模型网关 free / default 分组、员工助手与 WeBotClaw' },
  { id: 'usage', name: '用量统计', icon: 'chart', title: '用量统计', sub: '本机各工具、模型与账号的 Token 消耗，只在本机统计' },
]);
// 旧页签名（账号 / Token 开销 / 连接与安装）→ 新子页，外部入口照旧可用。
const LEGACY_VIEW = Object.freeze({ accounts: 'codeagent', token: 'usage', setup: 'dept' });
const normalizeView = v => (VIEWS.some(x => x.id === v) ? v : LEGACY_VIEW[v] || 'overview');

function formatTokens(n) {
  if (!n) return '—';
  if (n >= 1e8) return (n / 1e8).toFixed(1) + ' 亿';
  if (n >= 1e4) return Math.round(n / 1e4).toLocaleString('en-US') + ' 万';
  return Number(n).toLocaleString('en-US');
}

function availableModels(m) {
  const set = new Set();
  for (const ch of m.channels || []) {
    // 模型网关签到失败时状态是 bad，但已领到的令牌照常可用，按令牌计。
    const usable = ch && (ch.state === 'ready' || (ch.id === 'ascend' && (ch.sources || []).length));
    if (usable) for (const x of ch.models || []) set.add(String(x.id || x));
  }
  for (const s of m.deptSources || []) if (s && s.enabled !== false) for (const id of s.enabledModels || []) set.add(String(id));
  return set.size;
}
const configured = m => { const a = findChannel(m, 'ascend'); return !!(a && (hasGroup(a, 'free') || hasGroup(a, 'default'))); };

function navBadge(id, m) {
  const w = m.wiz || {};
  if (id === 'overview') {
    if (w.running) return `<span class="tkp-nb run">${spin}<span class="tkp-num">${w.done}/${w.total}</span></span>`;
    if ((w.fails || []).length) return `<span class="tkp-nb warn"><i class="tkp-dot warn"></i>${w.fails.length} 项待处理</span>`;
    return configured(m) ? '<span class="tkp-nb"><i class="tkp-dot ok"></i>已配置</span>' : '<span class="tkp-nb brand">未配置</span>';
  }
  if (id === 'codeagent') return m.pool && m.pool.loaded ? `<span class="tkp-nb tkp-num">${m.pool.usable}/${m.pool.total} 可用</span>` : '<span class="tkp-nb">—</span>';
  if (id === 'dept') return `<span class="tkp-nb tkp-num">${(m.deptSources || []).length}</span>`;
  if (id === 'free') {
    const list = ['ascend', 'weclaw'].map(x => findChannel(m, x)).filter(Boolean);
    return `<span class="tkp-nb tkp-num">${list.filter(c => c.state === 'ready').length}/2</span>`;
  }
  return `<span class="tkp-nb tkp-num">${m.todayTokens ? formatTokens(m.todayTokens) : '—'}</span>`;
}

function navHtml(m) {
  const a = findChannel(m, 'ascend');
  const bars = [['ascend', '模型网关'], ['weclaw', '员工助手'], ['codeagent-extra', 'CodeAgent 扩展'], ['webotclaw', 'WeBotClaw']].map(([id, name]) => {
    const ch = findChannel(m, id), st = ch ? ch.state : 'none';
    return `<i class="${st === 'ready' ? 'on' : st === 'bad' ? 'fail' : ''}" title="${esc(name + '：' + (st === 'ready' ? '可用' : ch && ch.message || '未接入'))}"></i>`;
  }).join('');
  const foot = a && a.balanceUsd != null ? `余额 <b class="tkp-num">${esc(usd(a.balanceUsd))}</b>` : a && a.state !== 'unavailable' && !configured(m) ? '尚未领取模型网关 API Key' : '模型网关余额待读取';
  return `<aside class="tkp-nav" aria-label="Token 页导航"><div class="tkp-brand"><span class="tkp-bi">${ICON.key(18)}</span><div><b>Token</b><small>模型来源与用量</small></div></div>`
    + VIEWS.map(v => `<button type="button" class="tkp-ni${m.view === v.id ? ' on' : ''}" data-tk="nav" data-v="${v.id}" aria-current="${m.view === v.id ? 'page' : 'false'}"><span class="tkp-nic">${ICON[v.icon]()}</span><span class="tkp-nn">${esc(v.name)}</span>${navBadge(v.id, m)}</button>`).join('')
    + `<span class="tkp-sp"></span><div class="tkp-nf"><div class="tkp-nfl">可用模型</div><div class="tkp-nfv"><b class="tkp-num">${availableModels(m)}</b><span>款</span></div><div class="tkp-nfs">${bars}</div><div class="tkp-nfl">${foot}</div></div></aside>`;
}

// 页头签到状态行：「今日已签到 +$X.XX · 余额 $XXX.XX」+ 立即签到 + 每日自动签到开关。仅模型网关可用时显示。
function checkinLine(m) {
  const a = findChannel(m, 'ascend');
  if (!a || a.state === 'unavailable') return '';
  const ck = a.checkin || {}, has = configured(m), bal = a.balanceUsd != null ? ' · 余额 ' + usd(a.balanceUsd) : '';
  const text = !has ? '尚未领取模型网关 API Key' : ck.disabled ? `模型网关今日未开放签到${bal}` : ck.today ? `今日已签到${ck.awardedUsd != null ? ' +' + usd(ck.awardedUsd) : ''}${bal}` : `今日未签到${bal}`;
  const busy = m.ckBusy || (m.wiz && m.wiz.running && m.wiz.cur === 'ck');
  const action = !has ? btn('start', `${ICON.bolt(13)}一键配齐`, 'sm pri', m.wiz && m.wiz.running ? 'disabled' : '')
    : busy ? `<button type="button" class="tkp-btn sm" disabled>${spin}签到中…</button>`
      : btn('checkin', ck.today ? '再次签到' : '立即签到', 'sm', 'title="手动签到一次；每日签到额度以模型网关规则为准"');
  return `<div class="tkp-ck${has ? '' : ' off'}" role="status"><span class="tkp-cki">${ICON.cal()}</span><span class="tkp-ckt" title="${esc(m.ckNote ? m.ckNote + bal : text)}">${esc(m.ckNote ? m.ckNote + bal : text)}</span>${action}<span class="tkp-ckl">每日自动签到</span>${sw(ck.auto !== false, 'auto', 'aria-label="每日自动签到" title="每日首次连通内网时在后台静默签到，失败最多再试 1 次，不弹窗"')}</div>`;
}

function headHtml(m) {
  const v = VIEWS.find(x => x.id === m.view) || VIEWS[0];
  const extra = m.view === 'overview' ? btn('sources', '更多来源', 'sm') : m.view === 'free' && !(m.wiz && m.wiz.running) && configured(m) && m.wiz && m.wiz.fails.length ? btn('start', `${ICON.bolt(13)}一键配齐`, 'sm pri') : '';
  return `<header class="tkp-hd"><div class="tkp-hdt"><h1>${esc(v.title)}</h1><small>${esc(v.sub)}</small></div><span class="tkp-sp"></span>${extra}${checkinLine(m)}</header>`;
}

// ---------- 概览 ----------
function stepRight(s) {
  if (s.st === 'wait') return `<span class="tkp-est">${s.msg ? esc(s.msg) : `约 ${s.est} 秒`}</span>`;
  if (s.st === 'run') return `<span class="tkp-est run">已用 <b class="tkp-num" data-tk-sec="${s.id}">${s.sec}</b> 秒</span>`;
  if (s.st === 'ok') return `<span class="tkp-est">${s.sec ? s.sec + ' 秒' : ''}</span>${tag('完成', 'green')}`;
  if (s.st === 'fail') return `${tag('失败', 'red')}${btn('retry', `${ICON.retry()}重试`, 'sm pri', `data-step="${s.id}"`)}`;
  return `${tag(s.fold ? '已折叠' : '已跳过', s.fold ? '' : 'amber')}${s.id === 'ca' && s.code === 'no_codeagent' ? btn('nav', '绑定账号', 'sm', 'data-v="codeagent"') : ''}`;
}
function stepRow(s, i) {
  const dot = s.st === 'run' ? spin : s.st === 'ok' ? ICON.check() : s.st === 'fail' ? ICON.x() : s.st === 'skip' ? ICON.skip() : `<span class="tkp-num">${i + 1}</span>`;
  const sub = s.st === 'fail' || s.st === 'skip' ? `<small class="${s.st}" title="${esc(s.msg)}">${esc(s.msg)}</small>` : s.st === 'ok' && s.msg ? `<small>${esc(s.desc)} · ${esc(s.msg)}</small>` : `<small>${esc(s.desc)}</small>`;
  return `<div class="tkp-st ${s.st}" data-step-row="${s.id}"><div class="tkp-dotc">${dot}</div><div class="tkp-sx"><div class="tkp-sn"><span class="tkp-si">${ICON[STEP_ICON[s.id]](14)}</span><b>${esc(s.name)}</b></div>${sub}</div><div class="tkp-sr">${stepRight(s)}</div></div>`;
}
function timelineHtml(m) {
  const w = m.wiz, fresh = !w.running && !w.ran && !configured(m);
  const hd = w.running ? `进行中 · <b class="tkp-num">${w.done}</b>/${w.total} · 已用 <b class="tkp-num" data-tk-elapsed>${w.elapsed}</b> 秒`
    : fresh ? `共 ${w.total} 步 · 预计约 ${Math.round(TOTAL_EST / 10) * 10} 秒` : `${w.done}/${w.total} 步已结束`;
  const note = fresh ? `<div class="tkp-tln"><div>${ICON.shield(14)}<span>仅复用本机 Edge 的 W3 登录态，不读取、不保存 W3 密码；令牌加密保存在本机。</span></div><div>${ICON.retry()}<span>每一步都有终态：失败给出原因并可单独重试；跳过的步骤说明原因，不影响其他步骤。</span></div><div>${ICON.cal(14)}<span>完成后每日首次连通内网时自动签到，失败最多再试 1 次，不弹窗。</span></div></div>` : '';
  return `<section class="tkp-card tkp-tl${fresh ? ' new' : ''}" aria-label="配置步骤"><div class="tkp-tlt"><b>配置步骤</b><span class="tkp-tlh">${hd}</span></div><div class="tkp-steps">${w.steps.map(stepRow).join('')}</div>${note}</section>`;
}
function heroHtml(m) {
  const w = m.wiz;
  if (w.running) {
    const cur = w.steps.find(s => s.st === 'run') || w.steps.find(s => s.st === 'wait') || w.steps[0];
    const pct = Math.round(w.done / w.total * 100);
    return `<section class="tkp-card tkp-hero run" aria-live="polite"><div class="tkp-hk">${spin}<span>正在配置免费模型</span></div><div class="tkp-pg"><b class="tkp-num">${w.done}</b><span class="tkp-num">/ ${w.total}</span></div><div class="tkp-bar"><i style="width:${pct}%"></i></div>`
      + `<div class="tkp-cur"><span class="tkp-si">${ICON[STEP_ICON[cur.id]]()}</span><div><b>${esc(cur.name)}</b><small>${esc(w.progress || cur.desc)}</small></div></div>`
      + `<div class="tkp-meta"><div><span>已用</span><b class="tkp-num"><span data-tk-elapsed>${w.elapsed}</span> 秒</b></div><div><span>预计剩余</span><b class="tkp-num">约 ${w.left} 秒</b></div><div><span>已可用模型</span><b class="tkp-num">${availableModels(m)} 款</b></div></div>`
      + `<div class="tkp-ha">${w.bg ? '<span class="tkp-gd">已转入后台：关闭本页后继续执行，完成时提示。</span>' : btn('bg', '转入后台', '', 'title="配置在后台继续，进度显示在左侧导航；完成后弹出提示"') + '<span class="tkp-gd">每一步失败都会给出原因，可单独重试，不影响其他步骤。</span>'}</div></section>`;
  }
  if (w.ran || configured(m)) {
    return `<section class="tkp-card tkp-hero"><div class="tkp-hk">${ICON.check()}<span>配置结果</span></div><div class="tkp-pg"><b class="tkp-num">${availableModels(m)}</b><span>款模型可用</span></div><p class="tkp-hp">${w.fails.length ? w.fails.length + ' 项未成功，可在左侧逐项重试。' : '全部步骤已结束。'}</p><div class="tkp-ha">${btn('timeline', '返回概览', 'pri')}${btn('start', '重新检测', '', 'title="重新执行全部步骤；已完成的步骤只做确认，不重复领取"')}</div></section>`;
  }
  const gain = [
    ['ascend', '模型网关', 'free · default 两个分组 · 每日签到补充额度', '对话、长上下文、图像理解、生图与语音模型'],
    ['weclaw', '员工助手模型通道', '全员免费 · 可作模型网关限流时的备用线路', '需 W3 登录态'],
    ['codeagent-extra', 'CodeAgent 扩展模型', '需 CodeAgent 账号，无账号时自动跳过', '清单外旗舰模型'],
  ];
  return `<section class="tkp-card tkp-hero"><div class="tkp-hic">${ICON.bolt(26)}</div><h2>一键配齐免费模型</h2>`
    + '<p class="tkp-hp">自动完成 W3 身份认证、领取模型网关 API Key、首次签到与各通道检测，并开启每日自动签到。全程后台运行，无需输入密码。</p>'
    + `<div class="tkp-chips">${tag(`约 ${Math.round(TOTAL_EST / 10) * 10} 秒`, 'brand')}${tag('8 个步骤')}${tag('可随时转入后台')}${tag('失败步骤可单独重试')}</div>`
    + `<button type="button" class="tkp-go" data-tk="start">${ICON.bolt(18)}开始一键配齐</button>`
    + `<div class="tkp-gain"><div class="tkp-gt">完成后可用</div>${gain.map(([, n, d, ms]) => `<div class="tkp-gw"><div class="tkp-gi"><b>${esc(n)}</b><span class="tkp-gd">${esc(d)}</span></div><div class="tkp-gm">${esc(ms)}</div></div>`).join('')}`
    + `<div class="tkp-gi s"><span class="tkp-gd">也可在「免费 API」中逐个开通，或在「部门 API」接入已有 Key</span><span class="tkp-sp"></span><button type="button" class="tkp-lk" data-tk="nav" data-v="free">查看免费 API ${ICON.chev(12)}</button></div></div></section>`;
}
function resultTile(s) {
  const ic = s.st === 'ok' ? ICON.check() : s.st === 'fail' ? ICON.x() : s.st === 'skip' ? ICON.skip() : s.st === 'run' ? spin : `<span class="tkp-num">·</span>`;
  const msg = s.st === 'ok' ? (s.msg || '已完成') : s.st === 'run' ? '进行中…' : s.st === 'wait' ? (s.msg || '待执行') : s.msg;
  const act = s.st === 'fail' ? btn('retry', `${ICON.retry()}重试`, 'sm pri', `data-step="${s.id}"`)
    : s.st === 'skip' && s.id === 'ca' && s.code === 'no_codeagent' ? btn('nav', '绑定账号', 'sm', 'data-v="codeagent"')
      : s.st === 'run' ? `<span class="tkp-gd">已用 <b class="tkp-num" data-tk-sec="${s.id}">${s.sec}</b> 秒</span>`
        : s.st === 'wait' ? btn('retry', '执行', 'sm', `data-step="${s.id}"`) : '';
  return `<div class="tkp-rt ${s.fold ? 'fold' : s.st}" data-step-tile="${s.id}" title="${esc(s.name + '：' + msg)}"><span class="tkp-ri">${ic}</span><div class="tkp-rx"><b>${esc(s.name)}</b><small>${esc(msg)}</small></div>${act}</div>`;
}
function channelMini(m, id, name, view) {
  const ch = findChannel(m, id);
  const st = ch ? ch.state : 'none';
  const text = st === 'ready' ? `${(ch.models || []).length} 款模型可用` : ch && ch.message ? ch.message : st === 'run' ? '正在开通…' : '未接入';
  const t = st === 'ready' ? tag('可用', 'green') : st === 'bad' ? tag('连接失败', 'red') : st === 'run' ? tag('开通中', 'brand') : st === 'unavailable' ? tag('不可用') : tag('未接入');
  return `<button type="button" class="tkp-cm${st === 'ready' ? '' : ' dim'}" data-tk="nav" data-v="${view}" title="${esc(name + '：' + text)}"><div class="tkp-cmx"><b>${esc(name)}</b><small>${esc(text)}</small></div>${t}</button>`;
}
function summaryHtml(m) {
  const w = m.wiz, running = w.steps.find(s => s.st === 'run'), f = w.fails.length;
  const caSkip = w.steps.find(s => s.id === 'ca' && s.st === 'skip');
  const head = running ? `正在重试 · <span class="tkp-num">${availableModels(m)}</span> 款模型可用` : f ? `部分完成 · <span class="tkp-num">${availableModels(m)}</span> 款模型可用` : `${caSkip ? '免费通道已就绪' : '配置完成'} · <span class="tkp-num">${availableModels(m)}</span> 款模型可用`;
  const sub = running ? `${esc(running.name)} · 已用 <span class="tkp-num" data-tk-sec="${running.id}">${running.sec}</span> 秒，完成后自动更新结果`
    : f ? `${f} 项未成功，其余通道已可正常使用` : caSkip ? 'CodeAgent 扩展模型已跳过；绑定账号后可再检测' : '全部步骤已结束，免费通道与签到均已就绪';
  const took = w.ran && w.elapsed ? ` · 用时 ${w.elapsed} 秒` : '';
  const a = findChannel(m, 'ascend') || {}, ck = a.checkin || {};
  const u = m.usageToday || { total: 0, tools: [], days: [] };
  const max = Math.max(1, ...u.days.map(d => d.v));
  const tips = [];
  if (!(m.deptSources || []).length) tips.push(['接入部门 API Key', '部门模型网关或自建服务，与免费通道统一管理', 'dept', '前往添加']);
  if (caSkip && caSkip.code === 'no_codeagent') tips.push(['绑定 CodeAgent 账号', '绑定后可检测清单外的 CodeAgent 扩展模型', 'codeagent', '绑定账号']);
  if (!tips.length) tips.push(['全部来源已就绪', '每日自动签到已开启；用量明细见「用量统计」', 'usage', '查看用量']);
  return `<div class="tkp-sum"><section class="tkp-card tkp-sh ${running ? 'run' : f ? 'warn' : 'ok'}"><div class="tkp-shi">${running ? spin : f ? '<b>!</b>' : ICON.check(22)}</div><div class="tkp-sht"><b>${head}</b><small>${sub}${took}</small></div><span class="tkp-sp"></span>`
    + `${f && !running ? btn('retry-failed', `${ICON.retry()}重试未成功项（${f}）`, 'pri') : ''}${btn('timeline', '查看配置步骤', '', 'title="展开 8 个步骤的时间线与各步用时"')}${btn('start', '重新检测', '', running ? 'disabled' : 'title="重新执行全部步骤；已完成的步骤只做确认，不重复领取"')}</section>`
    + `<div class="tkp-sec"><b>配置结果</b><span class="tkp-gd">${w.steps.filter(s => s.st === 'ok').length} 项完成 · ${w.steps.filter(s => s.st === 'skip').length} 项跳过 · ${f} 项失败</span></div>`
    + `<div class="tkp-rg">${w.steps.map(resultTile).join('')}</div>`
    + `<div class="tkp-sec"><b>通道</b><span class="tkp-sp"></span><button type="button" class="tkp-lk" data-tk="nav" data-v="free">全部免费 API ${ICON.chev(12)}</button></div>`
    + `<div class="tkp-cg">${channelMini(m, 'ascend', '模型网关', 'free')}${channelMini(m, 'weclaw', '员工助手模型通道', 'free')}${channelMini(m, 'codeagent-extra', 'CodeAgent 扩展模型', 'codeagent')}</div>`
    + `<div class="tkp-b3"><section class="tkp-card tkp-bal"><div class="tkp-kh"><b>额度与签到</b><span class="tkp-sp"></span>${tag(ck.auto !== false ? '自动签到已开启' : '自动签到未开启', ck.auto !== false ? 'green' : '')}</div>`
    + `<div class="tkp-bv"><b class="tkp-num">${a.balanceUsd != null ? esc(usd(a.balanceUsd)) : '—'}</b><span>模型网关账户余额</span></div><div class="tkp-gd">free 分组与 default 分组均从该余额扣除；倍率以模型网关为准</div>`
    + `<div class="tkp-bk"><div><span>今日签到</span><b class="tkp-num">${ck.disabled ? '未开放' : ck.today ? (ck.awardedUsd != null ? '+' + esc(usd(ck.awardedUsd)) : '已签到') : '—'}</b></div><div><span>上次签到</span><b>${esc(ck.lastDate || '—')}</b></div></div></section>`
    + `<section class="tkp-card tkp-us"><div class="tkp-kh"><b>今日用量</b><span class="tkp-sp"></span><button type="button" class="tkp-lk" data-tk="nav" data-v="usage">用量统计 ${ICON.chev(12)}</button></div><div class="tkp-bv"><b class="tkp-num">${esc(formatTokens(u.total))}</b><span>token · 本机全部工具</span></div>`
    + `<div class="tkp-src">${u.tools.map(t => `<div><span>${esc(t.name)}</span><div class="tkp-bar sm"><i style="width:${u.total ? t.v / u.total * 100 : 0}%;background:${esc(t.color)}"></i></div><b class="tkp-num">${esc(formatTokens(t.v))}</b></div>`).join('')}</div>`
    + `<div class="tkp-spk">${u.days.map(d => `<div title="${esc(d.label + ' · ' + formatTokens(d.v) + ' token')}"><i style="height:${Math.max(3, d.v / max * 100)}%"></i><span>${esc(d.label)}</span></div>`).join('')}</div></section>`
    + `<section class="tkp-card tkp-nx"><div class="tkp-kh"><b>建议</b></div>${tips.slice(0, 2).map(([t, d, v, b]) => `<div class="tkp-tip"><div><b>${esc(t)}</b><small>${esc(d)}</small></div>${btn('nav', b, 'sm', `data-v="${v}"`)}</div>`).join('')}</section></div></div>`;
}
function overviewHtml(m) {
  const w = m.wiz, wizard = w.running || m.timeline || (!w.ran && !configured(m));
  return wizard ? `<div class="tkp-wz">${timelineHtml(m)}${heroHtml(m)}</div>` : summaryHtml(m);
}

// ---------- 免费 API ----------
const STATE_TAG = { ready: ['可用', 'green'], bad: ['连接失败', 'red'], run: ['开通中', 'brand'], none: ['未开通', ''], unavailable: ['不可用', ''], hidden: ['已折叠', ''] };
function stepOf(m, id) { return (m.wiz && m.wiz.steps || []).find(s => s.id === id) || {}; }
const hms = t => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
function stepAction(m, id, idleLabel, idleAttrs = '') {
  const s = stepOf(m, id);
  const when = s.at && (s.st === 'ok' || s.st === 'skip' || s.st === 'fail') ? `<span class="tkp-gd tkp-num" title="最近一次执行时间">${hms(s.at)} 已执行</span>` : '';
  if (s.st === 'run') return `<button type="button" class="tkp-btn sm" disabled>${spin}进行中 · <span data-tk-sec="${id}">${s.sec}</span> 秒</button>`;
  if (s.st === 'wait' && m.wiz && m.wiz.running) return `<button type="button" class="tkp-btn sm" disabled>${spin}${s.msg ? '已排队' : '准备中…'}</button>`;
  if (s.st === 'fail') return btn('retry', `${ICON.retry()}重试`, 'sm pri', `data-step="${id}"`) + (['w3', 'key', 'def'].includes(id) ? btn('open-site', '打开网站', 'sm') : '') + when;
  return btn('retry', idleLabel, 'sm', `data-step="${id}" ${idleAttrs}`) + when;
}
function freeHtml(m) {
  const a = findChannel(m, 'ascend') || { state: 'none', sources: [], models: [] };
  const free = hasGroup(a, 'free'), def = a.hasDefaultGroup || hasGroup(a, 'default');
  const k = stepOf(m, 'key'), w3 = stepOf(m, 'w3'), d = stepOf(m, 'def');
  const keyFail = w3.st === 'fail' ? w3 : k.st === 'fail' ? k : null;
  const freeModels = (a.models || []).filter(x => x.group === 'free'), defModels = (a.models || []).filter(x => x.group === 'default');
  const ck = a.checkin || {};
  const chip = x => `<span class="tkp-chip" title="${esc(x.id)}">${esc(x.id)}</span>`;
  const card = (title, sub, stKey, body, actions) => { const [t, tone] = STATE_TAG[stKey] || STATE_TAG.none; return `<section class="tkp-card tkp-fc"><div class="tkp-kh"><b>${esc(title)}</b>${tag(t, tone)}<span class="tkp-sp"></span></div><div class="tkp-gd">${esc(sub)}</div><div class="tkp-fb">${body}</div><div class="tkp-fa">${actions}</div></section>`; };
  const unavailable = a.state === 'unavailable';
  const freeCard = card('模型网关 · free 分组', '0.01 倍率，覆盖常用对话模型；W3 认证后自动领取', unavailable ? 'unavailable' : (w3.st === 'run' || k.st === 'run') ? 'run' : free ? 'ready' : keyFail ? 'bad' : 'none',
    unavailable ? `<p class="tkp-msg">${esc(a.message)}</p>` : keyFail ? `<p class="tkp-msg fail">${esc(keyFail.msg)}</p>` : free ? `<div class="tkp-chips">${freeModels.slice(0, 8).map(chip).join('') || '<span class="tkp-gd">模型目录读取中</span>'}${freeModels.length > 8 ? tag('+' + (freeModels.length - 8)) : ''}</div>` : '<p class="tkp-gd">尚未领取。领取约需 15–40 秒，全程后台运行。</p>',
    unavailable ? '' : stepAction(m, keyFail && keyFail.id === 'w3' ? 'w3' : 'key', free ? '重新检测' : '领取 API Key'));
  const defCard = card('模型网关 · default 分组', '1 倍率，用于主力、生图、语音与向量模型', unavailable ? 'unavailable' : d.st === 'run' ? 'run' : def ? 'ready' : d.st === 'fail' ? 'bad' : 'none',
    unavailable ? '' : d.st === 'fail' ? `<p class="tkp-msg fail">${esc(d.msg)}</p>` : def ? `<div class="tkp-chips">${defModels.slice(0, 8).map(chip).join('') || '<span class="tkp-gd">模型目录读取中</span>'}${defModels.length > 8 ? tag('+' + (defModels.length - 8)) : ''}</div>` : `<p class="tkp-gd">${free ? '尚未创建 default 分组令牌。' : '需先领取 free 分组 API Key。'}</p>`,
    unavailable ? '' : stepAction(m, 'def', def ? '重新检测' : '创建 default 令牌', free ? '' : 'disabled title="需先领取 API Key"'));
  const balCard = `<section class="tkp-card tkp-fc"><div class="tkp-kh"><b>额度与签到</b>${tag(ck.auto !== false ? '自动签到已开启' : '自动签到未开启', ck.auto !== false ? 'green' : '')}<span class="tkp-sp"></span></div>`
    + `<div class="tkp-bv"><b class="tkp-num">${a.balanceUsd != null ? esc(usd(a.balanceUsd)) : '—'}</b><span>账户余额${a.checkin && a.checkin.balanceAt ? ' · ' + esc(new Date(a.checkin.balanceAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })) + ' 读取' : ''}</span></div>`
    + `<div class="tkp-bk"><div><span>今日签到</span><b class="tkp-num">${ck.disabled ? '未开放' : ck.today ? (ck.awardedUsd != null ? '+' + esc(usd(ck.awardedUsd)) : '已签到') : '—'}</b></div><div><span>上次签到</span><b>${esc(ck.lastDate || '—')}</b></div></div>`
    + `<div class="tkp-gd">规则：每日首次连通公司内网时在后台签到 1 次，失败最多再试 1 次；关闭开关后不再自动签到。</div>`
    + `<div class="tkp-fa">${m.balBusy ? `<button type="button" class="tkp-btn sm" disabled title="后台浏览器读取余额，通常 10–40 秒">${spin}读取余额中 · <span data-tk-bal-sec>${m.balSec || 0}</span> 秒</button>` : btn('balance', '刷新余额', 'sm', free || def ? '' : 'disabled title="领取 API Key 后可读取余额"')}<span class="tkp-sp"></span><span class="tkp-ckl">每日自动签到</span>${sw(ck.auto !== false, 'auto', 'aria-label="每日自动签到（免费 API 页）"')}</div></section>`;
  const wc = findChannel(m, 'weclaw'), wcStep = stepOf(m, 'wc');
  const wcState = wcStep.st === 'run' ? 'run' : wc ? wc.state : wcStep.st === 'fail' ? 'bad' : 'none';
  const wcCard = card('员工助手模型通道', '全员免费，复用 W3 登录态；可作模型网关限流时的备用线路', wcState,
    wc && wc.state === 'ready' ? `<div class="tkp-chips">${(wc.models || []).map(chip).join('')}</div>` : `<p class="tkp-msg${wcStep.st === 'fail' ? ' fail' : ''}">${esc((wc && wc.message) || wcStep.msg || '尚未检测。')}</p>`,
    stepAction(m, 'wc', wc && wc.state === 'ready' ? '重新检测' : '检测并接入'));
  const wb = findChannel(m, 'webotclaw'), wbStep = stepOf(m, 'wb');
  const wbText = wbStep.st === 'run' ? '正在检查白名单…' : wb && wb.state === 'ready' ? `已开通 · ${(wb.models || []).length} 款模型` : (wb && wb.message) || wbStep.msg || '仅限 GDE MaaS 白名单用户；不在白名单时自动折叠。';
  const wbRow = `<section class="tkp-fold" aria-label="WeBotClaw"><b>WeBotClaw</b><span class="tkp-gd">GDE MaaS · 仅限白名单用户</span>${wb && wb.state === 'ready' ? tag('可用', 'green') : tag('已折叠')}<span class="tkp-gd tkp-fold-t" title="${esc(wbText)}">${esc(wbText)}</span><span class="tkp-sp"></span>${stepAction(m, 'wb', '检查白名单')}</section>`;
  return `<div class="tkp-free"><div class="tkp-fg3">${freeCard}${defCard}${balCard}</div><div class="tkp-fg2">${wcCard}<section class="tkp-card tkp-fc"><div class="tkp-kh"><b>备用线路</b><span class="tkp-sp"></span></div><div class="tkp-gd">模型网关限流（429）时，新请求可改走员工助手模型通道；两条线路的模型目录以各自通道为准。</div><ol class="tkp-ol"><li>模型网关 free 分组 ${free ? tag('可用', 'green') : tag('未开通')}</li><li>模型网关 default 分组 ${def ? tag('可用', 'green') : tag('未开通')}</li><li>员工助手模型通道 ${wc && wc.state === 'ready' ? tag('可用', 'green') : tag('未接入')}</li></ol></section></div>${wbRow}</div>`;
}

// ---------- CodeAgent 扩展模型卡（放在 CodeAgent 子页） ----------
function extCardHtml(m) {
  const ch = findChannel(m, 'codeagent-extra'), s = stepOf(m, 'ca');
  const st = s.st === 'run' ? 'run' : ch ? ch.state : s.st === 'fail' ? 'bad' : 'none';
  const [t, tone] = STATE_TAG[st] || STATE_TAG.none;
  const text = s.st === 'run' ? '正在逐个探测清单外模型…' : ch && ch.state === 'ready' ? `${(ch.models || []).length} 款清单外模型可用：${(ch.models || []).slice(0, 4).map(x => x.id).join('、')}` : (ch && ch.message) || s.msg || '需 CodeAgent 账号；检测清单外旗舰模型的可用性。';
  return `<section class="tkp-ext" aria-label="CodeAgent 扩展模型"><span class="tkp-si">${ICON.bolt(15)}</span><b>CodeAgent 扩展模型</b>${tag(t, tone)}<span class="tkp-gd tkp-ext-t" title="${esc(text)}">${esc(text)}</span><span class="tkp-sp"></span>${stepAction(m, 'ca', ch && ch.state === 'ready' ? '重新检测' : '检测')}</section>`;
}

// ---------- 部门 API ----------
const MODE_TEXT = p => (!p ? '未配置' : p.backend === 'proxy' ? (p.upstream === 'gateway' ? 'API 网关' : '公司模型') : p.baseURL || p.apiKeySet || (p.apiProfiles || []).length ? '自有接口' : '沿用本机配置');
function hostOf(u) { try { return new URL(u).host; } catch { return String(u || ''); } }
function deptHtml(m) {
  const list = m.deptSources || [];
  const rows = list.map(s => {
    const armed = m.confirmRemove === s.id, busy = Array.isArray(m.testing) ? m.testing.includes(s.id) : m.testing === s.id;
    const note = m.rowNote && m.rowNote.id === s.id ? m.rowNote.text : '';
    return `<div class="tkp-kr" data-source-row="${esc(s.id)}"><div class="tkp-krx"><b title="${esc(s.label)}">${esc(s.label || '未命名')}</b><small title="${esc(s.baseURL || '')}">${esc(hostOf(s.baseURL) || '本机网关')} · ${s.keySet ? 'Key 已加密保存' : 'Key 未保存'}${s.model ? ' · 默认 ' + esc(s.model) : ''}</small>${note ? `<small class="${m.rowNote.ok ? 'ok' : 'fail'}">${esc(note)}</small>` : ''}</div>`
      + `<span class="tkp-num tkp-gd">${(s.enabledModels || []).length}/${(s.models || []).length} 模型</span>${s.enabled === false ? tag('已停用') : tag('启用', 'green')}`
      + `${busy ? `<button type="button" class="tkp-btn sm" disabled>${spin}测试中…</button>` : btn('src-test', '测试连接', 'sm', `title="发送一条测试消息，可能消耗少量额度" data-id="${esc(s.id)}"`)}${btn('src-manage', '管理', 'sm', `data-id="${esc(s.id)}"`)}${btn('src-remove', armed ? '确认删除' : '删除', armed ? 'sm danger' : 'sm', `data-id="${esc(s.id)}"`)}</div>`;
  }).join('');
  const kinds = [['claude', 'Claude Code'], ['codex', 'Codex'], ['deepseek-acp', 'DSH']];
  const prov = (m.apiConfig && m.apiConfig.providers) || {};
  const tools = kinds.map(([k, n]) => { const p = prov[k]; return `<div class="tkp-tr"><b>${n}</b><span class="tkp-gd">${esc(MODE_TEXT(p))}${p && p.model ? ' · ' + esc(p.model) : ''}${p && (p.apiProfiles || []).length ? ` · ${p.apiProfiles.length} 个 API 账号` : ''}</span><span class="tkp-sp"></span>${btn('api-kind', '配置接入方式', 'sm', `data-kind="${k}"`)}</div>`; }).join('');
  return `<div class="tkp-dept"><div class="tkp-dl"><section class="tkp-card tkp-keys"><div class="tkp-kh"><b>API Key</b><span class="tkp-gd">部门模型网关或自建服务；Key 加密保存在本机，保存时当场验证</span><span class="tkp-sp"></span>${btn('src-legacy', '原表单', 'sm')}${btn('src-add', '添加 API Key', 'sm pri')}</div>`
    + `<div class="tkp-kl">${m.deptLoaded ? rows || '<p class="tkp-empty">点击「添加 API Key」，填地址和钥匙，或授权导入本机配置。</p>' : `<p class="tkp-empty">${spin}正在读取 API 源…</p>`}</div>`
    + `<p class="tkp-msg" role="status" aria-live="polite">${esc(m.deptMsg || '')}</p></section>`
    + `<section class="tkp-card tkp-tools"><div class="tkp-kh"><b>各工具接入方式</b><span class="tkp-gd">公司模型 / API 网关 / 自有接口；留空沿用 CLI 本机配置</span></div>${m.apiConfig ? tools : `<p class="tkp-empty">${spin}正在读取配置…</p>`}</section></div>`
    // 没有「连接与安装」模块的发行版不画空卡片（与旧版守卫一致）。
    + (m.hasDock === false ? '' : '<section class="tkp-card tkp-dock" aria-label="连接与安装"><div class="tkp-kh"><b>连接与安装</b><span class="tkp-gd">本机 Agent 工具安装状态、用 API Key 开始</span></div><div class="caa-setup-slot" data-ca-setup-slot></div></section>') + '</div>';
}

module.exports = { VIEWS, LEGACY_VIEW, normalizeView, navHtml, headHtml, checkinLine, overviewHtml, freeHtml, deptHtml, extCardHtml, availableModels, configured, formatTokens, esc };
