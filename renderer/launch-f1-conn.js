'use strict';
// 启动中心 F1 · 连接管理（2026-12-09 定稿的终版原型「连接管理」视图）。
// 右栏一屏管完三类模型来源：免费模型（W3 身份认证一键获取）、部门 API Key、自建服务；底部「添加来源」整段粘贴自动识别并当场测通。
// 只用主进程已有的 IPC（api-gateway:* / api-sources:* / w3-login:*），Key 只在主进程加解密，这里只见打码后的末 4 位。
// 启动中心左下角「连接管理」与状态行按钮进入（window.LaunchF1.openConn）；完整管理（含 CodeAgent 账号、部门 API 高级设置）在 Token 页。

const KINDS = ['claude', 'codex', 'deepseek-acp'];
const FREE_LABEL = '免费模型（W3 领取）';
const PHASES = ['启动后台浏览器', '打开模型网关', 'W3 登录并获取', '验证并保存'];

// 领取失败的 8 种原因 → 正式口吻「现象 + 原因 + 操作」，及给哪几个按钮。
const CLAIM_FAIL = {
  needs_login: { text: '免费模型获取失败：本机 Edge 未登录 W3。完成 W3 登录后将自动重试。', actions: ['w3', 'manual', 'claim'] },
  rate_limited: { text: '免费模型获取失败：模型网关请求过于频繁（限流）。请 1 分钟后重试。', actions: ['claim'] },
  no_sso: { text: '免费模型获取失败：未找到模型网关的 W3 登录入口，网关可能正在维护。可稍后重试，或打开网站手动获取 Key 后粘贴至下方。', actions: ['claim', 'site'] },
  create_failed: { text: '免费模型获取失败：W3 登录成功，但模型网关未允许创建免费令牌。可打开网站，在「API 密钥」中创建 free 分组的 Key 后粘贴至下方。', actions: ['site', 'claim'] },
  key_failed: { text: '免费模型获取失败：令牌已创建，但未能读取完整 Key。可打开网站，在「API 密钥」中复制 Key 后粘贴至下方。', actions: ['site', 'claim'] },
  no_edge: { text: '免费模型获取失败：本机未安装 Edge 浏览器，无法自动获取。可打开网站手动获取 Key 后粘贴至下方。', actions: ['site'] },
  unreachable: { text: '免费模型获取失败：无法连接模型网关（仅公司内网可访问）。请确认已连接公司网络后重试。', actions: ['claim'] },
  failed: { text: '免费模型获取失败：原因未能确定。可重试，或打开网站手动获取 Key 后粘贴至下方。', actions: ['claim', 'site'] },
};
const QUOTA_TEXT = '免费模型额度已用尽（每日 0 点重置）。可签到补充额度，或改用其他免费模型。';

function phaseOf(text) {
  const t = String(text || '');
  if (/验证并保存|已领到/.test(t)) return 3;
  if (/W3|领取/.test(t)) return 2;
  if (/模型网关/.test(t)) return 1;
  return 0;
}
const hostOf = url => { try { return new URL(url).host.toLowerCase(); } catch { return ''; } };
const { isFreeSource } = require('../core/token-free-source');

function createConnView({ document, ipcRenderer, escapeHtml, toast = () => {}, onPicked = () => {}, onBack = () => {}, onStatus = () => {},
  claimUi = require('./api-gateway-claim'), paste = require('./launch-f1-paste'), examples = require('./launch-f1-paste-examples'),
  uiLang = () => (require('../core/i18n').isEnglish() ? 'en' : 'zh'),
  onLangChange = fn => require('../core/i18n').onLanguageChange(fn),
  defaultBaseURL = (() => { try { return require('../core/api-gateway').DEFAULT_BASE_URL; } catch { return ''; } })(),
  openAdvanced = () => { const w = document.defaultView; if (typeof w?.__hubTokenOpen === 'function') { void w.__hubTokenOpen('dept'); return true; } if (typeof w?.__companyApiOpen === 'function') { void w.__companyApiOpen('claude', undefined, { mode: 'gateway' }); return true; } return false; },
  now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
  manualFlow = require('./w3-manual-login').manualLogin } = {}) {
  const esc = escapeHtml || (s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const defaultHost = hostOf(defaultBaseURL);
  let host = null, opened = false, loadSeq = 0, langWatch = null;
  const state = {
    loading: false, gateway: null, sources: [], found: [], loadError: '',
    claim: { phase: 'idle', progress: null, code: '', error: '', note: '', checkin: '' },
    claimedDefault: false,
    w3Wait: false, quotaOut: false,
    dept: { phase: 'idle', ms: 0, error: '', models: 0 },
    own: {}, // id -> { phase, error, ms }
    tails: {}, // 本会话内刚保存过的 key 末 4 位（主进程不回 key）
    paste: { text: '', phase: 'idle', parsed: null, error: '', fixes: [], editUrl: false, url: '', ok: '', ex: { open: false, pick: '', res: null } },
    adopting: '',
  };

  // ---------- 来源分类 ----------
  function classify() {
    const srcs = Array.isArray(state.sources) ? state.sources : [];
    const def = srcs.find(s => s && s.id === 'default') || (state.gateway ? { ...state.gateway, id: 'default' } : null);
    // 免费来源以主干统一判据 core/token-free-source.js 为准；另认本页刚领取写进默认源、主进程尚未回写标记的那一次。
    const isFree = s => !!s && (isFreeSource(s) || s.label === FREE_LABEL || (s.id === 'default' && state.claimedDefault));
    const keyed = srcs.filter(s => s && s.keySet);
    if (def?.keySet && !keyed.some(s => s.id === 'default')) keyed.unshift(def);
    const free = keyed.find(isFree) || null;
    const dept = keyed.find(s => !isFree(s) && (s.id === 'default' || (defaultHost && hostOf(s.baseURL) === defaultHost))) || null;
    const own = keyed.filter(s => !isFree(s) && s !== dept && s.id !== 'default' && !(defaultHost && hostOf(s.baseURL) === defaultHost));
    return { def, free, dept, own };
  }

  function status() {
    const { free, dept, own } = classify();
    const freeState = state.claim.phase === 'run' ? 'run' : (state.claim.phase === 'bad' || (free && state.quotaOut)) ? 'bad' : free ? 'ok' : 'none';
    const parts = [];
    if (freeState === 'ok') parts.push('免费模型已就绪');
    else if (freeState === 'run') parts.push('正在获取免费模型');
    else if (freeState === 'bad') parts.push(state.quotaOut && free ? '免费模型额度已用尽' : '免费模型获取失败');
    if (dept) parts.push(state.dept.phase === 'bad' ? '部门 API Key 连接异常' : '部门 API Key 已保存');
    if (own.length) parts.push(`自建服务 ${own.length} 个`);
    const cl = state.claim, p = cl.progress || {};
    const claimView = { phase: cl.phase, text: cl.phase === 'run' ? (p.text || '正在启动后台浏览器…') : cl.phase === 'bad' ? cl.error : cl.phase === 'ok' ? '免费模型配置完成' : '',
      seconds: cl.phase === 'run' ? (p.seconds || 0) : 0, code: cl.code || '', error: cl.phase === 'bad' ? cl.error : '' };
    return { free: freeState, dept: !!dept, own: own.length > 0, text: parts.length ? parts.join(' · ') : '未配置模型来源', claim: claimView };
  }
  let lastStatus = '';
  function emitStatus() {
    const s = status(), key = JSON.stringify(s);
    if (key !== lastStatus) { lastStatus = key; try { onStatus(s); } catch { /* 负责人回调出错不影响本页 */ } }
  }

  // ---------- 渲染 ----------
  const btn = (act, label, { pri = false, disabled = false, data = '' } = {}) =>
    `<button type="button" class="lc-f1-conn-btn${pri ? ' is-pri' : ''}" data-cn="${act}"${data}${disabled ? ' disabled aria-disabled="true"' : ''}>${esc(label)}</button>`;
  const dot = tone => `<span class="lc-f1-conn-dot${tone ? ' is-' + tone : ''}" aria-hidden="true"></span>`;
  const busyAny = () => state.claim.phase === 'run' || state.paste.phase === 'run' || state.dept.phase === 'run' || !!state.adopting;

  function freeCard(c) {
    const cl = state.claim, available = claimUi.claimAvailable();
    let tone = '', sub = '', acts = '', extra = '';
    if (cl.phase === 'run') {
      const step = phaseOf(cl.progress?.text), sec = cl.progress?.seconds || 0;
      tone = 'run';
      sub = `${esc(cl.progress?.text || '正在启动后台浏览器…')}（已用 <span data-cn-sec>${sec}</span> 秒，${esc(claimUi.EXPECT_TEXT || '通常 15–40 秒')}）`;
      extra = `<ol class="lc-f1-conn-steps" data-cn-steps>${PHASES.map((p, i) => `<li class="${i < step ? 'is-done' : i === step ? 'is-on' : ''}">${esc(p)}</li>`).join('')}</ol>`;
      acts = btn('claim', '正在获取…', { pri: true, disabled: true });
    } else if (cl.phase === 'bad') {
      const f = CLAIM_FAIL[cl.code] || CLAIM_FAIL.failed;
      tone = 'bad'; sub = `<span role="alert">${esc(f.text)}</span>`;
      acts = f.actions.map((a, i) => a === 'w3' ? btn('w3', state.w3Wait ? '等待 W3 登录…' : '打开 W3 登录', { pri: true, disabled: state.w3Wait })
        : a === 'manual' ? btn('manual', '手动登录')
        : a === 'claim' ? btn('claim', '重试', { pri: i === 0, disabled: busyAny() || state.w3Wait })
          : btn('site', '打开网站', { pri: i === 0 })).join('');
    } else if (c.free && state.quotaOut) {
      tone = 'bad'; sub = `<span role="alert">${esc(QUOTA_TEXT)}</span>`;
      const alt = altFreeModel(c.free);
      acts = btn('claim', '签到', { disabled: busyAny() || !available }) + (alt ? btn('swap', '改用其他免费模型', { pri: true }) : '');
    } else if (c.free) {
      tone = 'ok';
      const n = (c.free.enabledModels || c.free.models || []).length;
      sub = ['已就绪', cl.checkin, c.free.model ? '默认 ' + c.free.model : '', n ? `${n} 个模型` : ''].filter(Boolean).map(esc).join(' · ');
      acts = btn('claim', '重新获取 / 签到', { disabled: busyAny() || !available });
    } else if (!available) {
      sub = '仅公司版可用：需本机 Edge 已登录 W3，并连接公司内网。';
    } else {
      sub = '未配置。使用 W3 身份认证自动获取模型网关的免费 Key，无需填写任何内容，通常 15–40 秒。';
      acts = btn('claim', '一键获取', { pri: true, disabled: busyAny() });
    }
    if (cl.note && cl.phase === 'ok') extra += `<div class="lc-f1-conn-note">${esc(cl.note)}</div>`;
    return `<section class="lc-f1-conn-card" data-cn-card="free">${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">免费模型（W3 身份认证）</div><div class="lc-f1-conn-s" data-cn-free-line>${sub}</div>${extra}</div><div class="lc-f1-conn-acts">${acts}</div></section>`;
  }

  function deptCard(c) {
    const d = state.dept;
    let tone = '', sub = '', acts = '', extra = '';
    if (c.dept) {
      const tail = state.tails[c.dept.id];
      const health = d.phase === 'run' ? '正在测试连接…' : d.phase === 'ok' ? `连接正常（${d.ms} ms）` : d.phase === 'bad' ? '' : '';
      tone = d.phase === 'bad' ? 'bad' : d.phase === 'run' ? 'run' : 'ok';
      sub = esc(['已保存', health, c.dept.model, tail ? 'sk-…' + tail : ''].filter(Boolean).join(' · '));
      if (d.phase === 'bad') sub += `<div class="lc-f1-conn-err" role="alert">${esc('连接测试失败：' + d.error)}</div>`;
      acts = btn('test-dept', d.phase === 'run' ? '正在测试…' : '测试连接', { disabled: d.phase === 'run' }) + btn('replace', '更换');
    } else {
      sub = '可选。部门统一发放的 API Key，粘贴至下方「添加来源」即可。';
      const found = (state.found || []).slice(0, 3);
      if (found.length) {
        extra = found.map(f => `<div class="lc-f1-conn-hit"><span>检测到「${esc(f.source)}」中使用过的 API Key <code>${esc(f.masked)}</code></span>${btn('adopt', state.adopting === f.id ? '正在验证…' : '使用此 Key', { pri: true, disabled: busyAny(), data: ` data-id="${esc(f.id)}"` })}</div>`).join('');
      }
    }
    return `<section class="lc-f1-conn-card" data-cn-card="dept">${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">部门 API Key</div><div class="lc-f1-conn-s">${sub}</div>${extra}</div><div class="lc-f1-conn-acts">${acts}</div></section>`;
  }

  function ownCard(c) {
    if (!c.own.length) {
      return `<section class="lc-f1-conn-card" data-cn-card="own">${dot('')}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">自建服务</div><div class="lc-f1-conn-s">可选。团队自行部署的 OpenAI 兼容服务，粘贴地址与 Key 至下方「添加来源」即可。</div></div><div class="lc-f1-conn-acts"></div></section>`;
    }
    const rows = c.own.slice(0, 3).map(s => {
      const t = state.own[s.id] || {};
      const tone = t.phase === 'bad' ? 'bad' : t.phase === 'run' ? 'run' : s.enabled === false ? '' : 'ok';
      const line = [s.enabled === false ? '已停用' : t.phase === 'ok' ? `连接正常（${t.ms} ms）` : t.phase === 'run' ? '正在测试连接…' : '已保存', s.model, state.tails[s.id] ? 'sk-…' + state.tails[s.id] : ''].filter(Boolean).join(' · ');
      return `<div class="lc-f1-conn-row" data-cn-own="${esc(s.id)}">${dot(tone)}<div class="lc-f1-conn-main"><div class="lc-f1-conn-t">${esc(s.label || hostOf(s.baseURL) || s.id)}</div><div class="lc-f1-conn-s">${esc(line)}</div>${t.phase === 'bad' ? `<div class="lc-f1-conn-err" role="alert">${esc('连接测试失败：' + t.error)}</div>` : ''}</div><div class="lc-f1-conn-acts">${btn('setdef', '设为默认', { data: ` data-id="${esc(s.id)}"`, disabled: s.enabled === false })}${btn('test-own', t.phase === 'run' ? '正在测试…' : '测试连接', { data: ` data-id="${esc(s.id)}"`, disabled: t.phase === 'run' })}</div></div>`;
    }).join('');
    const more = c.own.length > 3 ? `<div class="lc-f1-conn-note">另有 ${c.own.length - 3} 个自建服务，可在高级设置中查看。</div>` : '';
    return `<section class="lc-f1-conn-card is-list" data-cn-card="own"><div class="lc-f1-conn-main"><div class="lc-f1-conn-t">自建服务</div>${rows}${more}</div></section>`;
  }

  function pasteBlock() {
    const p = state.paste;
    let msg = '';
    if (p.phase === 'run') msg = `<span class="is-run">${esc(recognizedLine(p.parsed))}　正在测试连接…</span>`;
    else if (p.phase === 'ok') msg = `<span class="is-ok">✓ ${esc(p.ok)}</span>`;
    else if (p.phase === 'bad') msg = `<span class="is-bad" role="alert">${esc(p.error)}</span>`;
    const fixes = p.phase === 'bad' ? p.fixes.map(f => f === 'repaste' ? btn('repaste', '重新粘贴')
      : f === 'editurl' ? btn('editurl', '修改地址') : f === 'free' ? btn('usefree', '改用免费模型')
        : f === 'examples' && !p.ex.open ? btn('examples', '看示例') : '').join('') : '';
    const urlRow = p.editUrl ? `<div class="lc-f1-conn-urlrow"><label><span>接口地址</span><input data-cn-url value="${esc(p.url)}" spellcheck="false" autocomplete="off" placeholder="https://…/v1"></label>${btn('retry-url', '重新测试连接', { pri: true, disabled: p.phase === 'run' })}</div>` : '';
    return `<section class="lc-f1-conn-add" data-cn-card="add"><label class="lc-f1-conn-lbl" for="lc-f1-conn-paste">添加来源：粘贴包含 API Key、地址与模型名的整段文本，将自动识别并测试连接</label>`
      + `<div class="lc-f1-conn-hint"><span>只有一串 Key？直接粘进来就行。识别不出时，下方会说明缺了什么。</span><button type="button" class="lc-f1-conn-exbtn" data-cn="examples" aria-expanded="${p.ex.open}">${p.ex.open ? '收起示例 ▴' : '看示例 ▾'}</button></div>`
      + (p.ex.open ? examplesPanel() : '')
      + `<textarea id="lc-f1-conn-paste" class="lc-f1-conn-paste" data-cn-paste spellcheck="false" placeholder="Ctrl+V 粘贴。支持部门通知、环境变量、curl 命令、JSON 片段"${p.phase === 'run' ? ' readonly' : ''}>${esc(p.text)}</textarea>`
      + `<div class="lc-f1-conn-msgrow">${btn('connect', p.phase === 'run' ? '正在测试连接…' : '识别并连接', { pri: true, disabled: p.phase === 'run' || !p.text.trim() })}${fixes}<span class="lc-f1-conn-msg" role="status" aria-live="polite" data-cn-msg>${msg}</span></div>${urlRow}</section>`;
  }

  // 粘贴示例：默认收起；点开或点某个示例时才现场识别一次（不预先计算、无定时器），只演示、不连接、不保存。
  function examplesPanel() {
    // 界面语言变了（展开着切语言，或切完再打开连接管理）：按新语言重算一次，示例原文跟着换。
    if (state.paste.ex.pick && state.paste.ex.lang !== curLang()) pickExample(state.paste.ex.pick);
    const ex = state.paste.ex, r = ex.res;
    const chips = examples.EXAMPLES.map(e => `<button type="button" class="lc-f1-conn-exchip${e.id === ex.pick ? ' is-on' : ''}" data-cn="ex-pick" data-id="${esc(e.id)}" aria-pressed="${e.id === ex.pick}">${esc(e.label)}</button>`).join('');
    const item = (name, value, fallback) => `<span class="lc-f1-conn-exk">${esc(name)}</span>` + (value ? `<code data-i18n-skip>${esc(value)}</code>` : `<span class="lc-f1-conn-exnone">${esc(fallback)}</span>`);
    const body = r ? `<pre class="lc-f1-conn-exsrc" data-i18n-skip>${esc(r.text)}</pre>`
      + `<div class="lc-f1-conn-exres" data-cn-exres><span class="lc-f1-conn-exlead">它会识别出：</span>`
      + item('地址', r.url, '未写，使用部门模型网关') + (r.kind === 'own' ? '<span class="lc-f1-conn-exnone">（自建服务）</span>' : '')
      + item('Key', r.keyMasked, '未识别到') + item('模型', r.model, '未写，使用该 Key 的默认模型') + '</div>' : '';
    return `<div class="lc-f1-conn-ex" data-cn-ex><div class="lc-f1-conn-exchips"><span class="lc-f1-conn-exlead">示例（假数据，只演示识别结果，不会连接或保存）：</span>${chips}</div>${body}</div>`;
  }
  function curLang() { try { return uiLang(); } catch { return 'zh'; } }
  function pickExample(id) {
    const lang = curLang();
    Object.assign(state.paste.ex, { open: true, pick: id, lang, res: examples.describeExample(id, { lang, defaultHost }) });
    // 第一次用到示例才挂语言监听（之前零开销）；只在连接管理开着且示例展开时重画。
    if (!langWatch) { try { langWatch = onLangChange(() => { if (opened && state.paste.ex.open) render(); }) || true; } catch { langWatch = true; } }
  }

  function recognizedLine(r) {
    if (!r) return '';
    return '已识别：Key ' + paste.maskKey(r.key) + (r.kind === 'own' ? ' · 自建服务地址 ' + hostOf(r.url) : ' · 部门模型网关') + (r.model ? ' · 模型 ' + r.model : '');
  }

  function render() {
    emitStatus();
    if (!host) return;
    const active = document.activeElement, focusPaste = active && host.contains(active) && active.matches?.('[data-cn-paste]');
    const sel = focusPaste ? [active.selectionStart, active.selectionEnd] : null;
    const c = classify();
    const st = status();
    host.innerHTML = `<div class="lc-f1-conn" data-cn-root>`
      + `<header class="lc-f1-conn-head"><span class="lc-f1-conn-logo" aria-hidden="true">🔗</span><div><h2>连接管理</h2><div class="lc-f1-conn-sub">管理模型来源：免费模型、部门 API Key、自建服务。状态为打开时自动检测的结果。</div></div><span class="lc-f1-conn-flex"></span>${btn('back', '‹ 返回')}</header>`
      + (state.loading ? '<div class="lc-f1-conn-note" role="status">正在读取连接状态…</div>' : '')
      + (state.loadError ? `<div class="lc-f1-conn-err" role="alert">${esc(state.loadError)}</div>` : '')
      + `<div class="lc-f1-conn-cards" data-cn-status="${esc(st.free)}">${freeCard(c)}${deptCard(c)}${ownCard(c)}</div>`
      + pasteBlock()
      + `<footer class="lc-f1-conn-foot"><span>高级设置（地址、兼容格式、模型列表、测速）与 CodeAgent 账号位于 Token 页。</span>${btn('advanced', '打开 Token 页 ›')}</footer></div>`;
    if (focusPaste) {
      const ta = host.querySelector('[data-cn-paste]');
      if (ta) { ta.focus(); try { ta.setSelectionRange(sel[0], sel[1]); } catch { /* 只读时不支持 */ } }
    }
  }

  // 领取进行中每秒只改秒数和步骤，不整块重画（不打断粘贴框里的输入）。
  function tickClaim() {
    emitStatus();
    if (!host) return;
    const line = host.querySelector('[data-cn-free-line]');
    const steps = host.querySelector('[data-cn-steps]');
    const p = state.claim.progress || {};
    if (!line || !steps) { render(); return; }
    const step = phaseOf(p.text);
    const lis = steps.querySelectorAll('li');
    lis.forEach((li, i) => { li.className = i < step ? 'is-done' : i === step ? 'is-on' : ''; });
    line.innerHTML = `${esc(p.text || '正在启动后台浏览器…')}（已用 <span data-cn-sec>${p.seconds || 0}</span> 秒，${esc(claimUi.EXPECT_TEXT || '通常 15–40 秒')}）`;
  }

  // ---------- 读取 ----------
  async function refresh({ test = false } = {}) {
    const seq = ++loadSeq;
    state.loading = !state.gateway; state.loadError = '';
    render();
    const [gw, list, det] = await Promise.all([
      ipcRenderer.invoke('api-gateway:get').catch(e => ({ ok: false, error: e.message })),
      ipcRenderer.invoke('api-sources:list').catch(e => ({ ok: false, error: e.message })),
      ipcRenderer.invoke('api-gateway:detect').catch(() => null),
    ]);
    if (seq !== loadSeq) return;
    state.loading = false;
    if (gw?.gateway) state.gateway = gw.gateway;
    if (Array.isArray(list?.sources)) state.sources = list.sources;
    else if (Array.isArray(gw?.sources)) state.sources = gw.sources;
    state.found = Array.isArray(det?.found) ? det.found : [];
    if (!gw?.ok && !list?.ok) state.loadError = '连接状态读取失败：' + (gw?.error || list?.error || '主进程无响应') + '。请稍后点击「返回」后重新打开。';
    render();
    // 打开时自动检测一次默认源（部门 Key 或写在默认源里的免费 Key）：只请求模型列表，不耗额度。
    if (test && state.gateway?.keySet) void testDept({ silent: true });
  }

  // ---------- 免费模型 ----------
  // 负责人接口（12-09 #3）：claim({ auto }) → Promise<{ ok, pick?, error?, code? }>；已在跑就返回同一个 Promise。
  // auto=true 是新用户首次打开时启动中心自动调的：不可用时静默返回，不弹提示。
  let claimRun = null;
  function claim({ auto = false } = {}) {
    if (claimRun) return claimRun;
    if (!claimUi.claimAvailable()) {
      if (!auto) toast('免费模型仅公司版可用：需本机 Edge 已登录 W3，并连接公司内网。');
      render();
      return Promise.resolve({ ok: false, code: 'unavailable', error: '免费模型仅公司版可用' });
    }
    claimRun = runClaimOnce().finally(() => { claimRun = null; });
    return claimRun;
  }
  async function runClaimOnce() {
    state.claim = { phase: 'run', progress: { text: '正在启动后台浏览器…', seconds: 0 }, code: '', error: '', note: '', checkin: state.claim.checkin };
    state.quotaOut = false;
    render();
    const useFor = state.gateway?.keySet ? [] : KINDS;
    let result;
    try {
      result = await claimUi.runClaim({ ipcRenderer, useFor, onTick: p => { state.claim.progress = p; tickClaim(); } });
    } catch (error) { result = { ok: false, code: 'failed', error: error.message }; }
    if (result?.gateway) state.gateway = result.gateway;
    if (Array.isArray(result?.sources)) state.sources = result.sources;
    if (result?.ok) {
      const view = claimUi.savedView(result);
      const checkin = result.checkin?.done ? (result.checkin.already ? '今日已签到' : '已签到') : '';
      if (view.target === 'default') state.claimedDefault = true;
      state.claim = { phase: 'ok', progress: null, code: '', error: '', checkin, note: view.target === 'source' ? `原有 API Key 保持不变，免费 Key 另存为来源「${view.label}」。` : '' };
      render();
      toast('免费模型配置完成');
      const model = view.model || (view.models || [])[0] || '';
      const pick = model ? { source: 'gateway', gatewayId: view.sourceId || 'default', model } : undefined;
      if (pick) onPicked(pick);
      void refresh();
      return { ok: true, ...(pick ? { pick } : {}) };
    }
    const code = CLAIM_FAIL[result?.code] ? result.code : 'failed';
    state.claim = { phase: 'bad', progress: null, code, error: CLAIM_FAIL[code].text, note: '', checkin: '' };
    render();
    return { ok: false, code, error: CLAIM_FAIL[code].text };
  }

  // Edge 未登录 W3：走右上角同一份 W3 登录（公司官方登录小窗），登好后自动重试领取。
  let w3Off = null;
  async function loginW3() {
    if (state.w3Wait) return;
    state.w3Wait = true; render();
    let r = null;
    try { r = await ipcRenderer.invoke('w3-login:login'); } catch (e) { r = { state: 'error', error: e.message }; }
    if (!r || r.enabled === false) {
      state.w3Wait = false;
      claimUi.openSite();
      toast('W3 登录入口不可用，已打开模型网关网站。请在网页中完成 W3 登录后点击「重试」。');
      render();
      return;
    }
    if (r.state === 'ok') { finishW3(r); return; }
    toast('已打开 W3 登录页，登录完成后自动重试');
    if (!w3Off) {
      const onState = (_e, s) => finishW3(s);
      ipcRenderer.on('w3-login:state', onState);
      w3Off = () => { ipcRenderer.removeListener('w3-login:state', onState); w3Off = null; };
    }
  }
  // 「手动登录」：主进程 w3-login:manual 打开登录页（正在登录就先停掉那次再重开）。不置灰，可反复点（再点就换成新的一次等待）；
  // 进度与终态走共用的 w3-manual-login（推送为准、IPC 旧回复不覆盖），登好后自动重试领取。
  let manualRun = null;
  function manualW3() {
    manualRun?.dispose(); w3Off?.();
    state.w3Wait = true; render();
    const run = manualRun = manualFlow({ ipcRenderer, setTimer, clearTimer, onStage: text => toast(text), onDone: (s, info) => {
      if (manualRun === run) manualRun = null;
      if (!state.w3Wait) return;
      state.w3Wait = false;
      if (info.ok) { void claim(); return; }
      toast(`W3 登录未完成：${info.text}`);
      render();
    } });
  }
  function finishW3(s) {
    if (!state.w3Wait || !s) return;
    if (s.state === 'logging-in' || s.state === 'checking' || s.state === 'unknown') return;
    state.w3Wait = false; w3Off?.();
    if (s.state === 'ok') { void claim(); return; }
    let why = '';
    try { why = require('../core/w3-login/state').reasonText(s.reason); } catch { why = ''; }
    toast('W3 登录未完成' + (why ? '：' + why : '。请重试。'));
    render();
  }

  function altFreeModel(src) {
    const list = (src?.enabledModels || src?.models || []).filter(Boolean);
    return list.find(m => m !== src.model) || '';
  }

  // ---------- 部门 Key ----------
  // 测的是部门卡自己的来源：在默认源里就测默认网关，另存的来源按来源 id 重新拉模型列表（都不发对话、不耗额度）。
  // 没有部门 Key、默认源里是免费 Key 时只静默测一次看额度，结果只进免费卡，不落到部门卡上。
  async function testDept({ silent = false } = {}) {
    if (state.dept.phase === 'run') return;
    const c = classify();
    if (!c.dept) {
      if (c.free?.id !== 'default' || !state.gateway?.keySet) return;
      let q;
      try { q = await ipcRenderer.invoke('api-gateway:test'); } catch { q = null; }
      if (q?.gateway) state.gateway = q.gateway;
      state.quotaOut = q?.ok ? false : q?.code === 'quota';
      render();
      return;
    }
    const id = c.dept.id || 'default';
    state.dept = { ...state.dept, phase: 'run', error: '' }; render();
    let r;
    const t0 = now();
    try { r = id === 'default' ? await ipcRenderer.invoke('api-gateway:test') : await ipcRenderer.invoke('api-sources:refresh', { sourceId: id }); } catch (e) { r = { ok: false, error: e.message }; }
    if (r?.gateway) state.gateway = r.gateway;
    if (Array.isArray(r?.sources)) state.sources = r.sources;
    if (r?.ok) {
      state.dept = { phase: 'ok', ms: r.ms || (now() - t0), error: '', models: (r.models || []).length };
      if (classify().free?.id === 'default') state.quotaOut = false;
      if (!silent) toast('连接正常');
    } else {
      if (r?.code === 'quota' && classify().free?.id === 'default') state.quotaOut = true;
      state.dept = { phase: 'bad', ms: 0, error: r?.error || '主进程无响应，请重试。', models: 0 };
    }
    render();
  }
  async function adopt(id) {
    if (busyAny()) return;
    state.adopting = id; render();
    let r;
    try { r = await ipcRenderer.invoke('api-gateway:adopt', { id, useFor: state.gateway?.keySet ? [] : KINDS }); } catch (e) { r = { ok: false, error: e.message }; }
    state.adopting = '';
    if (r?.gateway) state.gateway = r.gateway;
    if (Array.isArray(r?.sources)) state.sources = r.sources;
    if (r?.ok) {
      state.claimedDefault = false;
      state.dept = { phase: 'ok', ms: 0, error: '', models: (r.gateway?.models || []).length };
      toast('部门 API Key 已验证并保存');
      onPicked({ source: 'gateway', gatewayId: 'default', model: r.gateway?.model || '' });
      void refresh();
    } else {
      state.dept = { ...state.dept, phase: 'bad', error: '保存失败：' + (r?.error || '请重试。') };
      render();
    }
  }

  // ---------- 自建服务 ----------
  async function testOwn(id) {
    if (state.own[id]?.phase === 'run') return;
    state.own[id] = { phase: 'run' }; render();
    const t0 = now();
    let r;
    // 重新请求一次模型列表（/models，不发对话、不耗额度），与设置页「重新拉取模型」同一入口。
    try { r = await ipcRenderer.invoke('api-sources:refresh', { sourceId: id }); } catch (e) { r = { ok: false, error: e.message }; }
    if (Array.isArray(r?.sources)) state.sources = r.sources;
    state.own[id] = r?.ok ? { phase: 'ok', ms: now() - t0 } : { phase: 'bad', error: r?.error || '主进程无响应，请重试。' };
    if (r?.ok) toast('连接正常');
    render();
  }
  function setDefault(id) {
    const s = (state.sources || []).find(x => x && x.id === id);
    if (!s) return;
    onPicked({ source: 'gateway', gatewayId: id, model: s.model || (s.enabledModels || s.models || [])[0] || '' });
    toast(`已设为新会话默认来源：${s.label || id}`);
  }

  // ---------- 整段粘贴 ----------
  async function connect(text, { url: overrideUrl } = {}) {
    const p = state.paste;
    if (p.phase === 'run') return;
    p.text = String(text ?? p.text);
    const r = paste.parsePastedSource(p.text, { defaultHost });
    const askUrl = (error, url) => { p.phase = 'bad'; p.error = error; p.fixes = ['repaste']; p.editUrl = true; p.url = url; render(); host?.querySelector('[data-cn-url]')?.focus(); };
    if (overrideUrl != null) {
      const raw = String(overrideUrl).trim();
      r.url = paste.baseOf(raw);
      // 粘的地址写错、地址框又留空：仍就地要地址，不按 sk- 前缀回落部门网关（#2733 二审核对 P1-4）。
      if (!raw && r.problems.some(x => x.code === 'url_invalid')) { p.parsed = r; p.ok = ''; askUrl(paste.PROBLEM_TEXT.url_invalid, ''); return; }
      // 地址框里填的无协议、非法地址：就地提示，保留输入，不发请求（审查 P1-2）。
      if (raw && !paste.isHttpUrl(r.url)) { p.parsed = r; p.ok = ''; askUrl(paste.PROBLEM_TEXT.url_invalid, raw); return; }
      // Key 本身有问题（被截断等）时地址框不能把它洗成可用（#2733 第二家审查 P1-2）。
      r.kind = r.problems.some(x => x.code === 'key_short') ? null : paste.kindOf(r.key, r.url, defaultHost);
    }
    p.parsed = r; p.ok = ''; p.fixes = []; p.urlKey = r.key;
    // 只有 Key、看不出归属（#2733），或粘的地址写错了：就地展开地址输入框，填上地址再连。
    if (!r.kind && r.key && !r.url && r.problems.every(x => ['need_url', 'multiple_keys', 'url_invalid'].includes(x.code))) {
      askUrl((r.problems.find(x => x.code === 'url_invalid') ? paste.PROBLEM_TEXT.url_invalid : paste.PROBLEM_TEXT.need_url), ''); return;
    }
    if (!r.kind) {
      p.phase = 'bad'; p.error = (r.problems[0]?.message) || '未识别到可用的 API Key。'; p.fixes = ['repaste', 'examples'];
      render(); return;
    }
    p.phase = 'run'; p.error = ''; render();
    let res;
    const c = classify();
    try {
      if (r.kind === 'dept' && !(c.free?.id === 'default' && state.gateway?.keySet)) {
        res = await ipcRenderer.invoke('api-gateway:save', { baseURL: r.url || defaultBaseURL, apiKey: r.key, useFor: state.gateway?.keySet ? [] : KINDS, ...(r.model ? { model: r.model } : {}) });
        if (res?.ok) { res.sourceId = 'default'; state.claimedDefault = false; }
      } else {
        // 自建服务；或默认源里存的是免费 Key、又粘贴了部门 Key：另存为新来源，不覆盖已有 Key。
        const label = r.kind === 'dept' ? '部门 API Key' : `自建服务 · ${hostOf(r.url)}`;
        res = await ipcRenderer.invoke('api-sources:add', { label, baseURL: r.url || defaultBaseURL, apiKey: r.key, ...(r.model ? { model: r.model } : {}) });
      }
    } catch (e) { res = { ok: false, error: e.message }; }
    if (res?.gateway) state.gateway = res.gateway;
    if (Array.isArray(res?.sources)) state.sources = res.sources;
    if (res?.ok) {
      const id = res.sourceId || 'default';
      // 本次返回的来源优先：首次自建服务会占用默认来源，这时 state.gateway 还是旧网关（#2733 第二家审查 P1-5）。
      const src = res.source || (id === 'default' ? (res.gateway || state.gateway) : (state.sources || []).find(s => s && s.id === id));
      const models = src?.enabledModels || src?.models || [];
      const model = r.model && (models.includes(r.model) || !models.length) ? r.model : (src?.model || models[0] || '');
      state.tails[id] = r.key.slice(-4);
      p.phase = 'ok'; p.text = ''; p.editUrl = false;
      const warn = r.model && model !== r.model ? `（模型 ${r.model} 不在该 Key 的模型列表中，已改用 ${model}）` : '';
      p.ok = `连接成功，已加密保存至本机。已选择 ${model || '默认模型'}${warn}`;
      toast('已识别并保存');
      onPicked({ source: 'gateway', gatewayId: id, model });
      render();
      void refresh();
      return;
    }
    p.phase = 'bad';
    p.error = '连接失败：' + (res?.error || '主进程无响应，请重试。');
    p.url = r.url || defaultBaseURL;
    p.fixes = ['repaste', 'editurl', ...(claimUi.claimAvailable() ? ['free'] : [])];
    render();
  }

  // ---------- 事件 ----------
  // 地址框开着、填了地址，而粘贴的文本里没有地址：主按钮和 Ctrl+Enter 也带上这个地址（审查 P1-1）。
  // 地址只跟当初要地址的那串 Key 走：换了 Key 就不带，免得新 Key 被发到旧地址（#2733 第二家审查 P1-1）。
  function boxUrl(text) {
    const u = state.paste.editUrl ? String(host?.querySelector('[data-cn-url]')?.value || '').trim() : '';
    if (!u) return {};
    const r = paste.parsePastedSource(text, { defaultHost });
    return !r.url && r.key && r.key === state.paste.urlKey ? { url: u } : {};
  }
  // 地址框里的「重新测试连接」和回车：上框的 Key 已换掉时同样不带旧地址，按新粘贴重新识别（#2733 二审核对 P1-1）。
  function retryUrl(u) {
    const text = state.paste.text, r = paste.parsePastedSource(text, { defaultHost });
    return connect(text, r.key && r.key !== state.paste.urlKey ? {} : { url: u });
  }
  function onClick(event) {
    const b = event.target.closest?.('[data-cn]');
    if (!b || !host?.contains(b) || b.disabled) return;
    const act = b.dataset.cn, id = b.dataset.id;
    // 点下去立刻有可见变化：先改按钮文字并禁用，再交给对应动作重画。
    const instant = { claim: '正在获取…', 'test-dept': '正在测试…', 'test-own': '正在测试…', adopt: '正在验证…', connect: '正在测试连接…', 'retry-url': '正在测试连接…', usefree: '正在获取…' };
    if (instant[act]) { b.textContent = instant[act]; b.disabled = true; }
    if (act === 'back') { close(); onBack(); return; }
    if (act === 'claim' || act === 'usefree') { void claim(); return; }
    if (act === 'w3') { void loginW3(); return; }
    if (act === 'manual') { void manualW3(); return; }
    if (act === 'site') { claimUi.openSite(); toast('已在浏览器中打开模型网关网站'); return; }
    if (act === 'swap') {
      const { free } = classify(), alt = altFreeModel(free);
      if (alt) { state.quotaOut = false; onPicked({ source: 'gateway', gatewayId: free.id, model: alt }); toast('已切换至 ' + alt); render(); }
      return;
    }
    if (act === 'test-dept') { void testDept(); return; }
    if (act === 'replace') { state.paste.phase = 'idle'; render(); const ta = host.querySelector('[data-cn-paste]'); ta?.focus(); toast('请在「添加来源」中粘贴新的部门 API Key'); return; }
    if (act === 'adopt') { void adopt(id); return; }
    if (act === 'test-own') { void testOwn(id); return; }
    if (act === 'setdef') { setDefault(id); return; }
    if (act === 'connect') { const v = host.querySelector('[data-cn-paste]')?.value; void connect(v, boxUrl(v)); return; }
    if (act === 'repaste') { Object.assign(state.paste, { text: '', phase: 'idle', error: '', fixes: [], editUrl: false }); render(); host.querySelector('[data-cn-paste]')?.focus(); return; }
    if (act === 'examples') { if (state.paste.ex.open) state.paste.ex.open = false; else pickExample(state.paste.ex.pick || examples.EXAMPLES[0].id); render(); return; }
    if (act === 'ex-pick') { pickExample(id); render(); return; }
    if (act === 'editurl') { state.paste.editUrl = true; render(); host.querySelector('[data-cn-url]')?.focus(); return; }
    if (act === 'retry-url') { void retryUrl(host.querySelector('[data-cn-url]')?.value ?? state.paste.url); return; }
    if (act === 'advanced') { if (!openAdvanced()) toast('高级设置暂不可用：设置模块尚未加载'); }
  }
  function onPaste(event) {
    if (!event.target?.matches?.('[data-cn-paste]')) return;
    // 等浏览器把粘贴内容写进文本框后再识别。
    setTimer(() => { const v = event.target.value; if (v.trim()) void connect(v); }, 0);
  }
  function onInput(event) {
    if (event.target?.matches?.('[data-cn-paste]')) {
      state.paste.text = event.target.value;
      const go = host.querySelector('[data-cn="connect"]');
      if (go && state.paste.phase !== 'run') go.disabled = !state.paste.text.trim();
    } else if (event.target?.matches?.('[data-cn-url]')) state.paste.url = event.target.value;
  }
  function onKey(event) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target?.matches?.('[data-cn-paste]')) { event.preventDefault(); void connect(event.target.value, boxUrl(event.target.value)); }
    if (event.key === 'Enter' && event.target?.matches?.('[data-cn-url]')) { event.preventDefault(); void retryUrl(event.target.value); }
  }

  // ---------- 对外 ----------
  function mount(el) {
    if (host === el) return;
    if (host) { host.removeEventListener('click', onClick); host.removeEventListener('paste', onPaste); host.removeEventListener('input', onInput); host.removeEventListener('keydown', onKey); }
    host = el || null;
    if (!host) return;
    host.addEventListener('click', onClick); host.addEventListener('paste', onPaste); host.addEventListener('input', onInput); host.addEventListener('keydown', onKey);
    host.hidden = !opened;
    if (opened) render();
  }
  function open() {
    opened = true;
    if (host) host.hidden = false;
    if (state.paste.phase === 'ok') Object.assign(state.paste, { phase: 'idle', ok: '' });
    render();
    return refresh({ test: true });
  }
  // 关掉：收起视图，并摘掉等待 W3 登录结果的监听（不再在后台替用户领取）。
  function close() {
    opened = false;
    if (host) host.hidden = true;
    if (state.w3Wait || w3Off || manualRun) { state.w3Wait = false; w3Off?.(); manualRun?.dispose(); manualRun = null; }
  }
  // 启动中心在会话启动失败、确认是额度问题时调用，免费卡改为「额度已用尽」终态。
  function setQuotaOut(on = true) { state.quotaOut = !!on; render(); }
  // 启动时只读状态、不画界面：给左栏状态灯用。
  async function load() { await refresh(); return status(); }

  return { mount, open, close, refresh: () => refresh(), status, load, setQuotaOut, claim, connect, get isOpen() { return opened; }, _state: state };
}

module.exports = { createConnView, CLAIM_FAIL, QUOTA_TEXT, PHASES, phaseOf };
