'use strict';
// 「年度徽章」页签（年末限定）：年度十佳、我的画像、单独看某个人。
// 分析在主进程后台跑（core/company-assistant/annual-badges-studio.js），这里只取状态、画界面；切走再回来进度还在。
const Art = require('./annual-badges-art');
const Scenes = require('./annual-badges-scenes');
const Report = require('./annual-badges-report');
const Letter = require('./annual-badges-letter');
const Story = require('./annual-badges-story');
const Greetings = require('./annual-badges-greetings');
const QA = require('./annual-badges-qa');
const Merits = require('./annual-badges-merits');
const Postcard = require('./annual-badges-postcard');
const Guide = require('./annual-badges-guide');
const { createBadgeModal } = require('./annual-badges-modal');
const { exportView, span, LIVE } = require('../core/company-assistant/welink-export-view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n || 0).toLocaleString('en-US');
const pct = (a, b) => (b ? Math.round(a * 100 / b) : 0);
const day = t => { const d = new Date(t); return `${d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()} 年 `}${d.getMonth() + 1} 月 ${d.getDate()} 日`; };
const md = s => (s ? `${Number(s.slice(5, 7))} 月 ${Number(s.slice(8, 10))} 日` : '');
const took = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
const SLOT = [[6, '凌晨'], [8, '早上'], [12, '上午'], [14, '中午'], [18, '下午'], [19, '傍晚'], [22, '晚上'], [24, '深夜']];
const slotOf = h => SLOT.find(([end]) => h < end)[1];
function peak(hours) {
  const by = new Map(); (hours || []).forEach((n, h) => by.set(slotOf(h), (by.get(slotOf(h)) || 0) + n));
  const best = [...by].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : '';
}
// 工作 / 生活比例：抽样里分类覆盖不到八成就不给（没分类的不能当 0 算）。
const known = p => { const s = p.split; return !!s?.sampled && s.work + s.life + s.mixed >= s.sampled * .8; };
const nameOf = (p, title = '') => p.name || title || `伙伴 ${p.i + 1}`;
const momentOf = p => (typeof p.moment === 'string' ? p.moment : p.moment?.retell || '');
// 卡片上的四个数：没有的不占位。poster：画在分享图上的不写聊工作还是聊生活，发到公司群里容易被误会；to：发给 TA 本人的，称呼换过来
function tilesOf(p, { poster = false, to = false } = {}) {
  const out = [['条私聊', num(p.n)], ['天有往来', num(p.d)]];
  if (known(p) && !poster) out.push(p.split.life > p.split.work ? ['在聊生活', pct(p.split.life, p.split.sampled) + '%'] : ['在聊工作', pct(p.split.work, p.split.sampled) + '%']);
  if (p.callMe?.[0]) out.push([`${to ? '你' : ''}叫我「${p.callMe[0].word}」`, num(p.callMe[0].n) + ' 次']);
  if ((poster || !p.callMe?.[0]) && peak(p.hours)) out.push(['最常聊', peak(p.hours)]);
  if (out.length < 4 && p.fun?.replyThem) { const [v, u] = Report.span(p.fun.replyThem); out.push([`${to ? '你' : 'TA'} 一半的回话在`.replace('你 ', '你'), `${v} ${u}内`]); }
  return out;
}
// 发给 TA 本人的那张：本机写的那句话把「你、TA」换成「我、你」。Agent 写的故事人称不固定，原样保留
function toTa(p) {
  if (p.relation) return p;
  const turn = t => String(t || '').replace(/你|TA ?/g, x => (x === '你' ? '我' : '你'));
  return { ...p, tag: turn(p.tag), story: turn(p.story) };
}
// own：本人发出的消息按小时的条数（和沟通人格同一份）；旧结果里没有时，用和前几位往来的
function selfTiles(people, own, { poster = false, reply = 0 } = {}) {
  const hours = Array(24).fill(0); if (own) own.forEach((n, h) => { hours[h] = n; }); else people.forEach(p => (p.hours || []).forEach((n, h) => { hours[h] += n; }));
  const all = hours.reduce((a, b) => a + b, 0), late = [22, 23, 0, 1, 2, 3, 4, 5].reduce((t, h) => t + hours[h], 0);
  const kn = people.filter(known), S = kn.reduce((t, p) => t + p.split.sampled, 0), L = kn.reduce((t, p) => t + p.split.life, 0);
  const out = [];
  if (peak(hours)) out.push(['最活跃', peak(hours)]);
  if (all) out.push(['22 点后', pct(late, all) + '%']);
  if (S && !poster) out.push(['在聊生活', pct(L, S) + '%']);
  if (poster && reply) out.push(['一半的回话在', Report.span(reply).join(' ') + '内']);
  return out;
}
const TABS = [['report', '年度报告'], ['top', '年度十佳'], ['self', '我的画像'], ['person', '单独看'], ['letter', '年度来信']];
const STEPS = { top: [['local', '读本机记录'], ['model', '逐位写徽章'], ['self', '写我的画像']], person: [['export', '从 WeLink 取全年'], ['fetch', '取近几个月'], ['local', '读本机记录'], ['model', '写徽章']] };
const WORDS_KEY = 'hub.annualBadges.hideWords', HIDE_KEY = 'hub.annualBadges.hideNav', DEPT_KEY = 'hubAnnualBadges.showDept', MODEL_KEY = 'hubAnnualBadges.modelChoice', QUIET_KEY = 'hubAnnualBadges.noAuto', TOP = 30;

// 先让用户从电脑版一次取全年。只有已经在运行的近期同步才显示它的进度。
function cliStrip(st, tab) {
  if (!st?.ready || tab === 'letter') return null;
  const c = st.cover || {}, im = st.imports || {};
  const local = [im.rows ? `电脑版已导入 <b>${num(im.rows)}</b> 条私聊` : '', im.groups ? `${num(im.groups)} 个群聊` : '',
    c.messages ? `本机档案 <b>${num(c.messages)}</b> 条${c.from ? ' · 从 ' + day(c.from) + ' 起' : ''}` : ''].filter(Boolean).join('　');
  const link = (action, text) => `<button class="ab-link" type="button" data-ab="${action}">${text}</button>`;
  const busy = (im.historyBusy && !['mbti','letter','story'].includes(im.historyBusy)) || im.run?.running || LIVE.includes(im.auto?.state);
  const actions = busy ? link('import-manual', '查看进度') :
    (im.autoAvailable ? link('import', '一键获取全年记录') : '') + link('import-manual', '手动导入') +
    (im.convs || c.messages ? link('history-list', '按人和群查看') : '');
  let cls = 'ok', msg = local || '登录 WeLink 电脑版，一次导入私聊、固定群和讨论组';
  if (busy) {
    cls = 'live';
    msg = im.run?.running ? `正在导入 ${Math.min(im.run.done + 1, im.run.total)} / ${im.run.total} 份记录` :
      im.historyBusy === 'browse' ? '正在按人和群统计' : '正在获取聊天记录';
  } else if (c.job && !st.cliDown) {
    const single = c.job.trigger === 'person';
    const step = single ? '单人补齐' : c.job.phase === '认人名' ? '正在整理联系人姓名' : c.job.total ? `第 ${Math.min(c.job.done + 1, c.job.total)} / ${c.job.total} 个会话` : esc(c.job.phase || '准备中');
    const fetched = Math.max(c.messages || 0, c.job.added || 0);
    const count = single
      ? `已获取 <b>${num(c.job.added || 0)}</b> 条`
      : (c.messages || 0) > (c.job.added || 0) && c.job.added > 0
        ? `本次新获取 <b>${num(c.job.added)}</b> 条，累计已获取 <b>${num(c.messages)}</b> 条`
        : `已获取 <b>${num(fetched)}</b> 条`;
    cls = 'live';
    msg = `<b>${single ? 'welink-cli 正在补齐单人近几个月聊天' : 'welink-cli 正在后台导出近几个月聊天'}</b> · ${step} · ${count}`;
  } else if (!st.cliDown && c.lastRun?.ok === false && !im.convs) {
    cls = 'warn';
    msg = '上次近期同步未取全 · ' + msg;
  }
  return { cls, html: `<span class="ab-cli-msg"><i class="${cls === 'live' ? 'ab-spin' : 'ab-cli-dot'}" aria-hidden="true"></i><span>${msg}</span></span><span class="ab-cli-actions">${actions}</span>` };
}

function createAnnualBadgesPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage = () => {}, drawPoster = (...a) => require('./annual-badges-poster').drawPoster(...a) }) {
  let importOpen = false, importNote = '', scanAt = 0;
  let history = null, busyHistory = '', historySeq = 0, historyResult = null;
  const Ranks = require('./annual-badges-ranks');
  let rank = null, outline = null, pairInfo = null;
  let pendingExport = null, exportIssue = '';
  // 获取全年消息的开始页：选几位、点掉了谁、自己加了谁；done 是已经看过结果的那一次
  const fresh = () => ({ off: new Map(), all: false, manual: false });
  let im = fresh(), done = 0, seen = 0, cliWasSyncing = false, cliStripKey = '';
  let page = null, st = null, tab = 'report', slide = 0, slideDir = 'next', drawn = '', pick = -1, personId = '', found = null, finding = false, query = '', error = '', ticker = null, share = null, wantDraft = 0, focus = '', shown = '', auto = null, picked = '', filling = '', turnedAt = 0, wheelAt = 0, who, lastRaw = '', lastDay = '';
  let contextView = null, ctxSeq = 0, personEdit = null, storyEdit = false, meritEdit = null, meritGroups = null, cacheInfo = null, lastMainSig = '', lastPersonSideSig = '', editingGuardSig = '';
  const call = (action, extra) => ipcRenderer.invoke('annual-badges', { action, ...extra });
  const modal = createBadgeModal({ document });
  const drawer = {
    root: () => page, state: () => st, esc, took, modal, pickModel, resolveModel: resolveModelChoice, withModelFallback, need, load, showMessage,
    remember: rememberModel, showContext,
    copy: text => ipcRenderer.invoke('clipboard:write-text', text),
  };
  const qa = QA.createQA(drawer);
  const greetings = Greetings.createGreetings({
    ...drawer, document,
    postcard: ({ item, name }) => openPostcard({ ...item, wish: item.text, style: item.tone }, name, item.occasion),
  });
  let selection = {}, visiblePair = null;
  let readingMerits = false, meritFilter = 'all';
  let readingType = false, typeRequest = null, typeError = '';
  const store = { get: k => { try { return window.localStorage?.getItem(k); } catch { return null; } }, set: (k, v) => { try { window.localStorage?.setItem(k, v); } catch { /* 只影响下次打开 */ } } };
  const showDept = () => store.get(DEPT_KEY) !== '0';
  const isOpen = () => !!page && !page.hidden;
  // 单独分析可能排着好几位：先看刚点的那位，再看正在跑的、排队的，最后才是失败的。
  const jobOf = kind => { const list = (st?.jobs || []).filter(j => j.kind === kind); return list.find(j => j.id === focus) || list.find(j => j.state === 'running') || list.find(j => j.state === 'queued') || list.at(-1); };
  const live = j => j && ['queued', 'running'].includes(j.state);
  const has = () => !!st?.top;
  const orgOf = p => (showDept() ? [p.dept, p.level ? p.level + ' 级' : ''].filter(Boolean).join(' · ') : '');

  // ---------- 左栏入口 ----------
  function nav() {
    let btn = document.getElementById('btn-annual-badges');
    if (btn) return btn;
    const anchor = document.getElementById('btn-company-assistant');
    if (!anchor) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav ab-nav'; btn.id = 'btn-annual-badges'; btn.hidden = true;
    btn.title = '年度徽章 · 年末限定：看看这一年谁和你并肩最多'; btn.setAttribute('aria-label', '年度徽章');
    btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${Art.medalSvg(2, { cls: 'ab-nav-art' })}</span><span class="btn-label">年度徽章</span><i class="ab-nav-tag" aria-hidden="true">限定</i>`;
    anchor.before(btn);
    btn.addEventListener('click', () => { void open(); });
    return btn;
  }
  // 入口只在年末季显示；旧版里收起过的照旧不出现（助理页头的按钮照旧能进）。分析进行中在入口上走进度圈。
  function syncNav() {
    const btn = nav(); if (!btn || !st) return;
    btn.hidden = !st.season?.on || store.get(HIDE_KEY) === String(st.season.year);
    const j = (st.jobs || []).find(x => x.state === 'running'), tag = btn.querySelector('.ab-nav-tag');
    const mail = st.letter?.job?.state === 'running'; btn.classList.toggle('ab-busy', !!j || mail);
    tag.textContent = !j && mail ? '写信中' : j ? (j.total ? `${j.done}/${j.total}` : '分析中') : '限定';
  }

  // ---------- 页面骨架 ----------
  function build() {
    if (page) return;
    page = document.createElement('section');
    page.id = 'annual-badges-page'; page.className = 'annual-badges-page ab-page'; page.hidden = true; page.setAttribute('aria-label', '年度徽章');
    page.innerHTML = `<header class="ab-head"><div class="ab-brand"><b data-ab-year></b><div><h1>年度徽章</h1><small>练秋湖畔 · 岁序年鉴</small></div><span class="ab-season" data-ab-season></span></div>
      <div class="ab-tabs" role="tablist" aria-label="年度徽章页签">${TABS.map(([k, t]) => `<button type="button" role="tab" data-ab="tab" data-tab="${k}">${t}</button>`).join('')}</div>
      <div class="ab-right" data-ab-right></div></header><div class="ab-cli-strip" data-ab-cli-strip role="status" hidden></div><main class="ab-main" data-ab-main></main><div class="ab-share" data-ab-qa hidden tabindex="-1"></div><div class="ab-share" data-ab-greetings hidden></div><div class="ab-share" data-ab-context hidden tabindex="-1"></div><div class="ab-share" data-ab-share hidden></div><div class="ab-share" data-ab-import hidden></div>`;
    document.body.append(page);
    page.addEventListener('click', e => {
      const b = e.target.closest('[data-ab]'); if (b) { if (!b.disabled) void act(b.dataset.ab, b).catch(err => { b.disabled = false; showMessage(err.message); }); return; }
      // 报告画面：点左半边往回，点右半边往后；选中了文字、点在按钮上的不算
      const stage = tab === 'report' && !share && !importOpen && e.target.closest('.abr-stage'); if (!stage || e.target.closest('button,a,input,summary') || String(window.getSelection?.() || '')) return;
      const r = stage.getBoundingClientRect(); turn(slide + (e.clientX < r.left + r.width / 2 ? -1 : 1));
    });
    // 滚轮翻页：触控板一划会连着来几十下，算一次；一直滚着，隔一会儿再翻下一页
    page.addEventListener('wheel', e => {
      if (tab !== 'report' || share || importOpen || e.ctrlKey || Math.abs(e.deltaY) < 4 || !e.target.closest?.('.abr-stage')) return;
      const t = Date.now(), fresh = t - wheelAt > 160; wheelAt = t; if (t - turnedAt < (fresh ? 350 : 700)) return;
      turnedAt = t; turn(slide + (e.deltaY > 0 ? 1 : -1));
    }, { passive: true });
    page.addEventListener('keydown', e => {
      if (contextView && e.key === 'Escape') { closeContext(); e.stopPropagation(); return; }
      if (qa.isOpen()) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') { qa.close(); e.stopPropagation(); }
        if (e.key === 'Enter' && e.target.matches('[data-ab-question]')) {
          e.preventDefault();
          page.querySelector('[data-ab="qa-ask"]').click();
        }
        return;
      }
      if (e.key === 'Escape' && share) { closeShare(); e.stopPropagation(); return; }
      if (e.key === 'Escape' && greetings.isOpen()) { greetings.close(); e.stopPropagation(); return; }
      if (e.key === 'Escape' && importOpen) { closeImport(); e.stopPropagation(); return; }
      if (tab === 'report' && !share && !importOpen && !greetings.isOpen() && !e.target.matches('input') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { e.preventDefault(); turn(slide + (e.key === 'ArrowRight' ? 1 : -1)); return; }
      if (e.key === 'Enter' && e.target.matches('[data-ab-query]') && !e.isComposing) { e.preventDefault(); void search(); }
    });
    watch();
    const rail = document.getElementById('scene-rail');
    if (rail && window.ResizeObserver) new window.ResizeObserver(place).observe(rail); // 左栏收窄、展开时跟着挪
    page.addEventListener('input', e => {
      if (history && e.target.matches('[data-history-sort]')) { history.order = e.target.value; history.page = 0; renderImport(); return; }
      if (e.target.matches('[data-history-query]')) { if (!e.isComposing) filterHistory(e.target); return; }
      if (!e.target.matches('[data-ab-query]')) return;
      query = e.target.value;
      if (found || finding || error) {
        wantDraft++; found = null; finding = false; error = '';
        // 拼音输入过程中不替换输入框，先撤下过期的候选。
        page.querySelectorAll('.ab-hit').forEach(el => el.remove());
        if (e.isComposing) e.target.dataset.refresh = '1'; else render();
      }
    });
    page.addEventListener('compositionend', e => {
      if (e.target.matches('[data-history-query]')) filterHistory(e.target);
      if (e.target.matches('[data-ab-query][data-refresh]')) { query = e.target.value; render(); }
    });
    page.addEventListener('change', e => { if (e.target.matches('[data-ab-opt]') && share) { share[e.target.dataset.abOpt] = e.target.checked; void paint(); } });
  }
  // 别的整页打开时自己收起（只看打开之后新出现的，免得被还没来得及关的旧页面顶掉）。
  let before = new Set();
  const others = () => [...document.body.classList].filter(c => c !== 'annual-badges-page-open' && /-page-open$|^(rules|hub-workspace|accounts|capabilities|web-session|web-roundtable|memory|disk-release|memory-release)-open$/.test(c));
  function watch() {
    if (!window.MutationObserver) return;
    new window.MutationObserver(() => { if (isOpen() && others().some(c => !before.has(c))) close(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), foot = document.getElementById('hub-system-footer');
    Object.assign(page.style, { left: (rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0) + 'px', top: (bar ? bar.getBoundingClientRect().bottom : 0) + 'px', bottom: (foot ? foot.getBoundingClientRect().height : 0) + 'px' });
  }

  // ---------- 各块内容 ----------
  function coverLine() {
    const im = st.imports || {};
    const busy = im.historyBusy || im.run?.running || LIVE.includes(im.auto?.state);
    const get = im.autoAvailable && !busy;
    return `<div class="ab-cta">${btn(get ? 'import' : 'import-manual', busy ? '查看获取进度' : get ? '一键获取全年记录' : '手动导入聊天记录', { main: true })}${get ? '<button type="button" class="ab-btn ghost" data-ab="import-manual">手动导入</button>' : ''}</div>
      <p class="ab-cover-line">${get ? '会操作 WeLink 电脑版，约需几分钟。期间请勿操作 WeLink，可随时停止。' : '聊天记录只在本机解析。'}</p>`;
  }
  function cover() {
    const fan = [[4, -24, 20], [1, -12, 4], [2, 0, 0], [7, 12, 4], [5, 24, 20]];
    const top = tab === 'top';
    return `<section class="ab-cover">${Art.confettiSvg(1200, 640, 28)}<div class="ab-cover-text"><p class="ab-kicker">练秋湖畔 · ${st.season.year} 年末限定</p>
      <h2>${top ? '今年的徽章，<br>会颁给谁？' : '这一年，<br>你都和谁说了什么？'}</h2>
      <p class="ab-lead">${top ? '按私聊条数选出十位伙伴，点开徽章看你们的故事。' : '从最晚的一条消息，到和你并肩最多的十位伙伴。'}</p>
      ${st.ready ? `${st.cover?.privates || st.imports?.rows ? '<div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="start-local">打开我的年度报告</button><button type="button" class="ab-btn ghost" data-ab="start-top">写徽章故事</button></div>' : coverLine()}
      ${Guide.cover()}${st.topOff ? '<p class="ab-cover-line warn">你改过忽略名单，原来的十佳里有人不该再出现，请重新颁发</p>' : ''}
      <details class="ab-privacy"><summary>会用到哪些内容</summary><p>古法只用本机统计；选择 Agent 后，会把伙伴姓名、统计和私聊样本交给所选本地或内部模型生成故事与分析。结果保存在本机，随时可重写或删除。</p></details>`
    : st.checking ? `<p class="ab-cover-line"><i class="ab-spin"></i>${esc(st.reason)}</p>` : `<p class="ab-cover-line warn">${esc(st.reason)}</p><div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="recheck-login">重新检测</button><button type="button" class="ab-btn ghost" data-ab="assistant">检查助理设置</button></div>`}</div>
      <div class="ab-fan" aria-hidden="true">${fan.map(([i, a, y]) => `<span style="--a:${a}deg;--y:${y}px">${Art.medalSvg(i)}</span>`).join('')}</div>${Guide.location('top')}</section>`;
  }
  function progress(j) {
    const steps = STEPS[j.kind].filter(([k]) => (j.model !== false || !['model', 'self'].includes(k)) && (k !== 'export' || j.full) && (k !== 'fetch' || !j.full || j.step === 'fetch')), at = steps.findIndex(([k]) => k === j.step);
    const share01 = j.total ? j.done / j.total : 0;
    const ratio = j.step === 'local' && j.convs ? .1 * (j.conv / j.convs) : j.step === 'fetch' ? .04 : ['model', 'self'].includes(j.step) ? .1 + .9 * share01 : 0;
    const pctVal = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    const used = j.startedAt ? j.now - j.startedAt : 0;
    const left = share01 > .15 && share01 < 1 ? Math.max(1, Math.round(used * (1 - share01) / share01 / 60000)) : 0;
    const detail = { queued: '前面还有一项在跑，排队中', export: '约半分钟，WeLink 旁边的小条上能看进度、随时停', fetch: j.messages ? `已取到 ${num(j.messages)} 条新消息` : '正在向 WeLink 取记录', local: j.convs ? `第 ${Math.min(j.conv + 1, j.convs)} / ${j.convs} 个私聊，${num(j.messages)} 条` : '正在打开本机记录', model: j.total ? `已完成 ${j.done} / ${j.total}（${pctVal}%）` : `正在连接 ${esc(j.agent || st.agent)}`, self: `正在归纳你的画像（${pctVal}%）` }[j.step] || '';
    const slotHtml = p => `<div class="ab-slot ${p.state}${p.state === 'done' ? ' flipped' : ''}" data-slot-i="${p.i}">${Art.medalSvg(p.i, { blank: p.state !== 'done' })}<b>${esc(p.tag || nameOf(p))}</b><small>${p.tag ? esc(nameOf(p)) : p.retrying ? (p.retrying === 'rate' ? '限流退避重试中' : '超时重试中') : p.state === 'running' ? (p.chars ? `已写 ${p.chars} 字` : '正在读对话') : p.state === 'queued' ? '等候' : '本机统计'}</small>${p.relation ? `<em class="ab-slot-rel" title="${esc(p.relation)}">${esc(p.relation)}</em>` : ''}</div>`;
    return `<section class="ab-run" data-ab-progress-job="${esc(j.id)}"><div class="ab-run-left">${Art.confettiSvg(420, 640, 24)}<div class="ab-ring" data-ab-ring style="--p:${pctVal}">${Art.medalSvg(j.kind === 'person' ? 4 : j.done % 10)}</div>
      <h2>${j.kind === 'person' ? `正在看${j.group ? '' : '和'}${esc(j.title)}的这一年` : '正在颁发年度徽章'}</h2><p class="ab-run-now" role="status">${detail}</p>
      <p class="ab-run-time">${j.agent ? esc(j.agent) + ' · ' : ''}<span data-ab-elapsed="${j.startedAt || ''}">已用 ${took(used)}</span>${left ? `，大约还要 ${left} 分钟` : ''}</p>
      <div class="ab-cta"><button type="button" class="ab-btn ghost" data-ab="cancel" data-id="${j.id}">取消</button></div></div>
      <div class="ab-run-right"><ol class="ab-steps">${steps.map(([k, t], n) => `<li class="${n < at ? 'done' : n === at ? 'on' : ''}">${t}</li>`).join('')}</ol>
      ${j.people.length ? `<div class="ab-slots${j.people.length === 1 ? ' one' : ''}">${j.people.map(slotHtml).join('')}</div>` : ''}
      <ul class="ab-log">${j.log.slice(-5).reverse().map(x => `<li>${esc(x.text)}</li>`).join('')}</ul></div></section>`;
  }
  // UI-2 & UI-3：任务运行期间局部更新进度环、翻牌槽位与日志，避免每 250ms 推倒整页重绘导致闪烁。
  function patchProgress(main, j) {
    const host = main?.querySelector?.(`[data-ab-progress-job="${j.id}"]`);
    if (!host) return false;
    const steps = STEPS[j.kind].filter(([k]) => (j.model !== false || !['model', 'self'].includes(k)) && (k !== 'export' || j.full) && (k !== 'fetch' || !j.full || j.step === 'fetch'));
    const stepEls = host.querySelectorAll?.('.ab-steps li');
    if (!stepEls || stepEls.length !== steps.length) return false; // 步骤数变化（如单人全量导出切入 fetch）走重建
    const at = steps.findIndex(([k]) => k === j.step);
    const share01 = j.total ? j.done / j.total : 0;
    const ratio = j.step === 'local' && j.convs ? .1 * (j.conv / j.convs) : j.step === 'fetch' ? .04 : ['model', 'self'].includes(j.step) ? .1 + .9 * share01 : 0;
    const pctVal = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    const used = j.startedAt ? j.now - j.startedAt : 0;
    const left = share01 > .15 && share01 < 1 ? Math.max(1, Math.round(used * (1 - share01) / share01 / 60000)) : 0;
    const ring = host.querySelector?.('[data-ab-ring]');
    if (ring?.style?.setProperty) ring.style.setProperty('--p', String(pctVal));
    const titleEl = host.querySelector?.('h2');
    if (titleEl) titleEl.textContent = j.kind === 'person' ? `正在看${j.group ? '' : '和'}${j.title}的这一年` : '正在颁发年度徽章';
    const detail = { queued: '前面还有一项在跑，排队中', export: '约半分钟，WeLink 旁边的小条上能看进度、随时停', fetch: j.messages ? `已取到 ${num(j.messages)} 条新消息` : '正在向 WeLink 取记录', local: j.convs ? `第 ${Math.min(j.conv + 1, j.convs)} / ${j.convs} 个私聊，${num(j.messages)} 条` : '正在打开本机记录', model: j.total ? `已完成 ${j.done} / ${j.total}（${pctVal}%）` : `正在连接 ${j.agent || st.agent}`, self: `正在归纳你的画像（${pctVal}%）` }[j.step] || '';
    const nowEl = host.querySelector?.('.ab-run-now');
    if (nowEl) nowEl.textContent = detail;
    const timeEl = host.querySelector?.('.ab-run-time');
    if (timeEl) timeEl.innerHTML = `${j.agent ? esc(j.agent) + ' · ' : ''}<span data-ab-elapsed="${j.startedAt || ''}">已用 ${took(used)}</span>${left ? `，大约还要 ${left} 分钟` : ''}`;
    stepEls.forEach((li, n) => { li.className = n < at ? 'done' : n === at ? 'on' : ''; });
    const slotsEl = host.querySelector?.('.ab-slots');
    if (j.people.length && !slotsEl) return false; // 从 0 人变为有人时走全量建槽位
    if (slotsEl) {
      for (const p of j.people) {
        const slot = slotsEl.querySelector?.(`[data-slot-i="${p.i}"]`);
        if (!slot) continue;
        const nextCls = `ab-slot ${p.state}${p.state === 'done' ? ' flipped' : ''}`;
        const nextKey = `${nextCls}|${p.tag}|${p.chars || 0}|${p.relation || ''}|${p.retrying || ''}`;
        if (slot.dataset.slotKey === nextKey) continue;
        slot.dataset.slotKey = nextKey;
        slot.className = nextCls;
        slot.innerHTML = `${Art.medalSvg(p.i, { blank: p.state !== 'done' })}<b>${esc(p.tag || nameOf(p))}</b><small>${p.tag ? esc(nameOf(p)) : p.retrying ? (p.retrying === 'rate' ? '限流退避重试中' : '超时重试中') : p.state === 'running' ? (p.chars ? `已写 ${p.chars} 字` : '正在读对话') : p.state === 'queued' ? '等候' : '本机统计'}</small>${p.relation ? `<em class="ab-slot-rel" title="${esc(p.relation)}">${esc(p.relation)}</em>` : ''}`;
      }
    }
    const logEl = host.querySelector?.('.ab-log');
    if (logEl) logEl.innerHTML = j.log.slice(-5).reverse().map(x => `<li>${esc(x.text)}</li>`).join('');
    return true;
  }
  function failed(j) {
    return `<section class="ab-failed"><h2>这次没做完</h2><p>${esc(j.error)}</p><div class="ab-cta"><button type="button" class="ab-btn pine" data-ab="retry" data-id="${j.id}">重试</button>${j.kind === 'person' && !j.full && st.imports?.autoAvailable ? `<button type="button" class="ab-btn" data-ab="retry-full" data-id="${j.id}" title="WeLink 会切到和 TA 的聊天，未读会变成已读；不发消息">从 WeLink 取全年（约半分钟，未读会变已读）</button>` : ''}${j.kind === 'person' && j.full ? '<button type="button" class="ab-btn" data-ab="import-manual">手动选 TXT 导入</button>' : ''}<button type="button" class="ab-btn" data-ab="cancel" data-id="${j.id}">关闭</button></div></section>`;
  }
  const fallbackBar = (r, again) => (r.fallback ? `<div class="ab-bar">${esc(r.fallback)}，先显示本机统计<button type="button" class="ab-link" data-ab="${again}">重新分析</button></div>` : '');
  // 单独看一个人：没拿到全年的，说清楚只含哪天以来的，给一个入口
  const yearBar = (r, group) => { const from = r.scope?.from || r.first; return st.imports?.autoAvailable && (!group || st.imports.autoGroup) && from && (r.yearWhy || !/-01-0[1-9]$/.test(from) && !r.scope?.imported && !r.people?.[0]?.whole) ? `<div class="ab-bar">${r.yearWhy ? `${/-01-0[1-9]$/.test(from) ? '没能更新到最新' : '没能取到全年'}：${esc(r.yearWhy)}。` : ''}这里只含 ${md(from)}${/-01-0[1-9]$/.test(from) && r.last ? '到 ' + md(r.last) : '以来'}的聊天 <button type="button" class="ab-link" data-ab="again-person" data-full="1" title="WeLink 会切到${group ? '这个群' : '和 TA 的聊天'}，弹一下文件夹窗口再关掉；不发消息">${r.yearWhy ? (group ? '重试' : '再试一次') : '从 WeLink 取全年（约半分钟，未读会变已读）'}</button>${r.yearWhy ? '<button type="button" class="ab-link" data-ab="import-manual">手动选 TXT 导入</button>' : ''}</div>` : ''; };
  function recoveryBar() {
    const n = st?.recoveryNotice;
    return n ? `<div class="ab-bar ab-recovery-bar" role="status">${esc(n.message)}<button type="button" class="ab-link" data-ab="dismiss-recovery">知道了</button></div>` : '';
  }
  function wall() {
    const r = st.top.result, total = r.people.reduce((t, p) => t + p.n, 0), s = r.scope || {}, full = r.people.filter(p => p.whole).length; // 这一行只说榜上这几位，全部私聊的数在年度报告里
    const doneCards = r.people.filter(p => p.relation && !p.local).length;
    const pendingCards = r.people.length - doneCards;
    const cp = st.topCheckpoint;
    const resumeBar = st.top.partial && pendingCards > 0
      ? `<div class="ab-bar ab-resume-bar">已完成 ${doneCards} / ${r.people.length} 张 AI 伙伴卡，其余 ${pendingCards} 张待补全<button type="button" class="ab-link" data-ab="resume-top">一键续跑剩余卡片</button></div>`
      : cp && cp.done > 0 && cp.done < cp.total
        ? `<div class="ab-bar ab-resume-bar">上次重写已完成 ${cp.done} / ${cp.total} 张卡片断点<button type="button" class="ab-link" data-ab="resume-top">一键续跑剩余卡片</button></div>`
        : '';
    return `${resumeBar}${fallbackBar(r, 'start-top')}<section class="ab-wall">${Art.confettiSvg(1200, 640, 28)}<div class="ab-wall-head"><h2>${r.year || st.season.year}，和你并肩最多的 ${r.people.length} 位</h2><p>这 ${r.people.length} 位共 ${num(total)} 条私聊，${md(s.from || r.first)} — ${md(s.to || r.last)}${s.part && full < r.people.length ? `；${full ? `其中 ${full} 位有全年记录，其余` : ''}从 ${md(s.part.from)}算起` : ''}${s.failing ? '（记录同步停过，可能不全）' : ''}</p></div>
      <div class="ab-grid">${r.people.map((p, k) => `<button type="button" class="ab-card${p.retryable ? ' retryable' : ''}" data-ab="pick" data-i="${k}"><em>${k + 1}</em>${Art.medalSvg(p.i)}<b title="${esc(p.tag)}">${esc(p.tag)}</b><span>${esc(nameOf(p))}</span><small>${p.retryable ? '待重试 · ' : ''}${s.part && !p.whole ? '至少 ' : ''}${num(p.n)} 条</small></button>`).join('')}</div></section>`;
  }
  // 两个人的有记录月份，和几个趣味数；都来自本机统计（最少 1 个月，最多 12 个月）
  function funBox(p) {
    const f = p.fun; if (!f?.months) return '';
    let lo = f.months.findIndex(v => v > 0), hi = f.months.length - 1;
    while (hi > lo && !f.months[hi]) hi--;
    if (lo < 0) { lo = 0; hi = f.months.length - 1; }
    const slice = f.months.slice(lo, hi + 1).map((n, off) => ({ n, m: lo + off + 1 }));
    const max = Math.max(...slice.map(x => x.n), 1), sp = ms => Report.span(ms).join(' ');
    const bits = [f.topDay && f.topDay.n >= 10 ? `聊得最多的一天是 ${md(f.topDay.date)}，${num(f.topDay.n)} 条` : '', f.replyMe !== null && f.replyThem !== null ? `你一半的回话在 ${sp(f.replyMe)}内，TA 在 ${sp(f.replyThem)}内` : '', f.haha >= 5 ? `${num(f.haha)} 条在「哈哈」` : '', f.thanks >= 5 ? `${num(f.thanks)} 条在道谢` : '', f.image >= 5 ? `${num(f.image)} 张图片` : ''].filter(Boolean);
    return `<div class="ab-year"><div class="ab-year-bars" aria-label="每月条数">${slice.map(x => `<i style="--h:${x.n / max}" class="${x.n === max ? 'hot' : ''}" title="${x.m} 月 ${num(x.n)} 条"><b></b><span>${x.m}${slice.length > 8 ? '' : '月'}</span></i>`).join('')}</div><ul>${bits.slice(0, 4).map(t => `<li>${t}</li>`).join('')}</ul></div>`;
  }
  // 十佳里某一位还没有全年记录：就地补这一位，不用回到批量名单
  function fillBar(p, r, account) {
    const from = r.scope?.part?.from || r.scope?.from; if (!account || p.whole || !st.imports?.autoAvailable || !from || /-01-0[1-9]$/.test(from)) return '';
    const j = st.jobs.find(x => x.kind === 'person' && x.account === account && live(x));
    if (j) return `<p class="ab-hint"><i class="ab-spin"></i>${j.state === 'queued' ? '前面还有一项在跑，排队中' : '正在从 WeLink 补和 TA 的全年记录'} <button type="button" class="ab-link" data-ab="cancel" data-id="${j.id}">取消</button></p>`;
    const bad = st.jobs.find(x => x.kind === 'person' && x.account === account && x.full && x.state === 'failed');
    return `<p class="ab-hint">${bad ? esc(bad.error) + '。' : ''}这里只含 ${md(from)}以来的聊天。<button type="button" class="ab-link" data-ab="fill-person" data-id="${esc(account)}" title="WeLink 会切到和 TA 的聊天，未读会变成已读；不发消息">补齐和 TA 的全年（约半分钟，未读会变已读）</button>${bad ? '<button type="button" class="ab-link" data-ab="import-manual">手动选 TXT 导入</button>' : ''}</p>`;
  }
  // 一位伙伴的完整卡片：十佳点开、单独分析共用（支持 UI-4 行内编辑与单卡独立重生成）。
  function personCard(p, r, title, { back = false, id = '', account = '', write = false, agent = '' } = {}) {
    const name = nameOf(p, title), view = Story.resolve(st, account, selection);
    visiblePair = account ? { ...view, name, who: st.who } : null;
    const isStoryEditing = storyEdit && view.reading && view.story;
    const pair = Story.card(view, { esc, num, took, name, year: st.season.year, count: p.n, info: pairInfo?.account === account ? pairInfo : null, editing: isStoryEditing });
    const calls = [p.callMe?.[0] ? `对方叫你「${esc(p.callMe[0].word)}」${num(p.callMe[0].n)} 次` : '', p.callThem?.[0] ? `你叫对方「${esc(p.callThem[0].word)}」${num(p.callThem[0].n)} 次` : ''].filter(Boolean).join('，');
    const row = (k, v) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : ''), s = p.split;
    const editKey = back ? `top:${pick}` : `person:${id}`;
    const editingCard = personEdit === editKey && !view.reading;
    const regenJob = back ? (st.jobs || []).find(j => j.kind === 'regen-card' && j.index === pick && live(j)) : null;
    const cardEditHtml = editingCard ? `<div class="ab-edit-form" data-person-edit="${esc(editKey)}">
      <div class="ab-edit-row"><label>徽章称号<input type="text" data-edit-field="tag" maxlength="20" value="${esc(p.tag)}"></label></div>
      <label>关系点评<textarea rows="2" data-edit-field="story">${esc(p.story)}</textarea></label>
      <label>相处模式<textarea rows="2" data-edit-field="pattern">${esc(p.pattern || '')}</textarea></label>
      <label>代表瞬间<textarea rows="2" data-edit-field="moment">${esc(momentOf(p))}</textarea></label>
      <div class="ab-edit-actions"><button type="button" class="ab-btn pine" data-ab="person-save-edit" data-kind="${back ? 'top-person' : 'person'}" data-id="${esc(id)}" data-i="${back ? pick : 0}">保存修改</button>
        <button type="button" class="ab-btn" data-ab="person-cancel-edit">取消</button></div>
    </div>` : '';
    const cardTools = !view.reading ? `<div class="ab-card-inline-tools"><button type="button" class="ab-link" data-ab="person-edit" data-key="${esc(editKey)}">编辑文案</button>${back ? `<button type="button" class="ab-link" data-ab="regen-top-card" data-i="${pick}"${regenJob ? ' disabled' : ''}>${regenJob ? '正在重生成此卡…' : '重生成这张卡'}</button>` : ''}</div>` : '';
    return `<section class="ab-person"><div class="ab-person-left">${Art.confettiSvg(460, 640, 20)}${back ? '<button type="button" class="ab-back" data-ab="back">‹ 全部徽章</button>' : ''}
      ${Art.medalSvg(p.i)}<h2>${esc(p.tag)}</h2><h3>${esc(nameOf(p, title))}</h3>${orgOf(p) ? `<p class="ab-org">${esc(orgOf(p))}</p>` : ''}
      <div class="ab-cta ab-pair-actions">${pair.main}<button type="button" class="ab-btn ${pair.main ? 'ghost' : 'gold'}" data-ab="share-person" data-id="${id}">分享这枚徽章</button>${write ? `<button type="button" class="ab-pair-short" data-ab="again-person" data-story="1">${agent && p.relation ? '重写' : '写'}和 TA 的故事（短徽章）</button>` : ''}</div>${agent && p.relation ? `<p class="ab-org">由 ${esc(agent)} 写成</p>` : ''}
      ${back ? `<div class="ab-step"><button type="button" data-ab="prev" aria-label="上一位"${pick ? '' : ' disabled'}>‹</button><span>${pick + 1} / ${r.people.length}</span><button type="button" data-ab="next" aria-label="下一位"${pick < r.people.length - 1 ? '' : ' disabled'}>›</button></div>` : ''}</div>
      <div class="ab-person-right ab-pair-right" data-reader="${esc(JSON.stringify([account, view.reading, view.style, view.story?.at, editingCard, isStoryEditing]))}">${pair.head}${pair.body || `${!back && r.partial ? '<p class="ab-hint warn">这段聊天还没补全，数字可能偏少 <button type="button" class="ab-link" data-ab="again-person">继续补并重新分析</button></p>' : ''}${back ? fillBar(p, r, account) : ''}${cardTools}${cardEditHtml || `<p class="ab-story">${esc(p.story)}</p>${p.pattern ? `<p class="ab-pattern">${esc(p.pattern)}</p>` : ''}`}
      <div class="ab-tiles">${tilesOf(p).map(([k, v]) => `<div><b>${esc(v)}</b><span>${esc(k)}</span></div>`).join('')}</div>
      ${!editingCard && momentOf(p) ? `<blockquote><small>这一年的一个瞬间</small>${esc(momentOf(p))}</blockquote>` : ''}
      ${funBox(p)}<dl>${row('常聊', (p.topics || []).map(t => esc(t.t || t)).join('、'))}${row('称呼', calls)}${row('谁先开口', `你 ${num(p.openMe)} 次，对方 ${num(p.openThem)} 次`)}${row('谁说得多', `你 ${num(p.m)} 条，对方 ${num(p.r)} 条`)}${s?.sampled && known(p) ? row('工作和生活', `<i class="ab-split"><i style="width:${pct(s.work, s.sampled)}%"></i><i class="life" style="width:${pct(s.life, s.sampled)}%"></i></i>工作 ${pct(s.work, s.sampled)}%，生活 ${pct(s.life, s.sampled)}%`) : ''}</dl>`}</div></section>`;
  }
  // 一个群的这一年：展示本机统计，同时支持用户主动生成群聊年度总结。
  function groupCard(cur) {
    const g = cur.result.group, p = cur.result.people[0], months = g.months, max = Math.max(...months, 1), row = (k, v) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : '');
    const story = p.relation || (g.m ? `${num(g.speakers)} 个人说了 ${num(g.n)} 条，你说了 ${num(g.m)} 条，排第 ${g.rank}` : `${num(g.speakers)} 个人说了 ${num(g.n)} 条，你一直在听`);
    const bits = [`最热闹的一天是 ${md(g.topDay.date)}，${num(g.topDay.n)} 条`, `${g.peak} 点到 ${g.peak + 1} 点话最多`, g.haha >= 5 ? `${num(g.haha)} 条在「哈哈」` : '', g.image >= 5 ? `${num(g.image)} 张图片` : ''].filter(Boolean);
    return `<section class="ab-person"><div class="ab-person-left">${Art.confettiSvg(460, 640, 20)}${Art.medalSvg(faceOf(cur))}<h2>${esc(p.tag)}</h2><h3>${esc(g.title)}</h3><p class="ab-org">${md(cur.result.first)} — ${md(cur.result.last)}</p>
      <div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="again-group-ai">${p.relation ? '重写群聊总结' : '生成群聊年度总结'}</button></div>${cur.agent && p.relation ? `<p class="ab-org">由 ${esc(cur.agent)} 写成</p>` : ''}</div>
      <div class="ab-person-right"><p class="ab-story">${esc(story)}</p>${p.pattern ? `<p class="ab-pattern">${esc(p.pattern)}</p>` : ''}
      <div class="ab-tiles">${[['群消息', num(g.n)], ['我说的', num(g.m)], ['有消息的天数', num(g.days)], g.atMe ? ['@ 我', num(g.atMe)] : ['说过话的人', num(g.speakers)]].map(([k, v]) => `<div><b>${v}</b><span>${k}</span></div>`).join('')}</div>
      <div class="ab-year"><div class="ab-year-bars" aria-label="每月条数">${months.map((n, i) => `<i style="--h:${n / max}" class="${n === max ? 'hot' : ''}" title="${i + 1} 月 ${num(n)} 条"><b></b><span>${i + 1}</span></i>`).join('')}</div><ul>${bits.map(t => `<li>${t}</li>`).join('')}</ul></div>
      <dl>${row('说得最多', g.others.map(x => `${esc(x.name)} ${num(x.n)}`).join('，'))}${row('常聊', g.words.slice(0, 8).map(x => esc(x.w)).join('、'))}</dl></div></section>`;
  }
  function selfView() {
    const r = st.top?.result, s = r?.self;
    if (readingType && st.ready) return require('./annual-badges-mbti').view(st, outline?.error && !outline.forMbti ? null : outline, typeRequest, typeError, { esc, num });
    if (readingMerits && st.ready) {
      const regenJob = (st.jobs || []).find(j => j.kind === 'regen-merit' && live(j));
      return Merits.view(st, jobOf('merits'), meritFilter, { esc, num, took, live }, { editing: meritEdit, groupState: meritGroups, regenJob });
    }
    if (!s?.strengths?.length && r?.report?.persona) return localSelf(r);
    if (!s?.strengths?.length) return (st.ready ? Merits.switcher(false) : '') + Guide.self(st);
    // 依据段号换成人名，段号留在悬停提示里。
    const ref = x => { const names = [...new Set((x.ref || []).map(v => r.people[Number(String(v).split(':')[0]) - 1]).filter(Boolean).map(p => nameOf(p)))]; return names.length ? `<small title="${esc((x.ref || []).join('、'))}">见于和${esc(names.join('、'))}的对话</small>` : ''; };
    const list = (items, cls) => `<ol class="${cls}">${items.map(x => `<li><b>${esc(x.t)}</b><p>${esc(x.basis)}</p>${ref(x)}</li>`).join('')}</ol>`;
    return `<section class="ab-person ab-self"><div class="ab-person-left">${Art.confettiSvg(460, 640, 26)}${Art.medalSvg(2)}<h2>${esc(s.heading)}</h2><p class="ab-org">${esc(s.portrait)}</p>
      <div class="ab-mini">${selfTiles(r.people, r.report?.hours).map(([k, v]) => `<span><b>${esc(v)}</b>${esc(k)}</span>`).join('')}</div><div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="share-self">分享我的画像</button></div></div>
      <div class="ab-person-right">${Merits.switcher(false)}<div class="ab-cols"><div><h4>你的长处</h4>${list(s.strengths, 'good')}</div><div><h4>可以更好</h4>${list(s.blindspots, 'better')}${s.advice ? `<blockquote><small>下次可以直接说</small>${esc(s.advice)}</blockquote>` : ''}</div></div>
      ${s.modes?.length ? `<dl>${s.modes.map(m => `<div><dt>${esc(m.type)}</dt><dd>${esc(m.text)}</dd></div>`).join('')}</dl>` : ''}</div></section>`;
  }
  // 没有 Agent 也有画像：四个维度来自本机统计，下面是算出它们的数
  function localSelf(r) {
    const p = r.report.persona, x = r.report, [v, u] = Report.span(x.reply.ms), row = (k, t) => `<div><dt>${k}</dt><dd>${t}</dd></div>`, w = x.week, busy = w.indexOf(Math.max(...w));
    return `<section class="ab-person ab-self ab-local"><div class="ab-person-left"><div class="ab-crest">${Report.crest(p, Report.TONE.night, 'self')}</div><h2>${esc(p.name)}</h2><p class="ab-org">${esc(p.line)}</p>
      <div class="ab-mini">${selfTiles(r.people, r.report?.hours).map(([k, t]) => `<span><b>${esc(t)}</b>${esc(k)}</span>`).join('')}</div><div class="ab-cta"><button type="button" class="ab-btn gold" data-ab="share-persona">分享我的画像</button></div></div>
      <div class="ab-person-right">${Merits.switcher(false)}<h4>为什么是「${esc(p.name)}」</h4><ul class="ab-why">${p.dims.map(d => `<li><b>${d.k}</b><span>${esc(d.text)}</span><i><i style="width:${Math.max(6, Math.min(100, d.at))}%"></i></i></li>`).join('')}</ul>
      <dl>${row('最常聊的日子', ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][busy] + `，一共 ${num(w[busy])} 条`)}${row('回话', `一半在 ${v} ${u}内发出，${num(x.reply.quick)} 次不到一分钟`)}${x.phrases.length ? row('口头禅', x.phrases.slice(0, 4).map(q => `${esc(q.w)} ${num(q.n)}`).join('，')) : ''}${row('打过的字', `${num(x.chars)} 个，平均一条 ${Math.round(x.avg)} 个`)}</dl>
      <div class="ab-more"><p>从十佳伙伴的私聊里，看看你的长处和可以更好的地方。</p><button type="button" class="ab-btn" data-ab="start-top">写十佳故事与画像</button></div></div></section>`;
  }
  // ---------- 年度报告 ----------
  const hidden = () => { try { return JSON.parse(store.get(WORDS_KEY) || '[]'); } catch { return []; } };
  const deck = (named = true) => { const r = st.top?.result; return r?.report ? Report.slides(r, { nameOf: i => nameOf(r.people[i]), anon: !named, hide: hidden() }) : []; };
  function reportView() {
    const r = st.top.result;
    if (!r.report) return `<section class="ab-failed"><h2>${st.top.reportOff ? '忽略名单改过，报告要重新统计' : '这份结果还没有年度报告'}</h2><p>几秒就好，已写好的徽章会保留。</p><div class="ab-cta"><button type="button" class="ab-btn pine" data-ab="start-report">生成年度报告</button></div></section>`;
    const list = deck(); slide = Math.max(0, Math.min(slide, list.length - 1));
    const s = list[slide], end = slide === list.length - 1, light = Report.TONE[s.tone]?.[6] ? ' abr-stage-light' : '';
    return `<section class="abr-stage${light}" data-dir="${slideDir}" tabindex="-1" style="${Report.toneCss(s.tone)}" aria-label="年度报告，${esc(s.title)}"><div class="abr-bars">${list.map((x, i) => `<button type="button" data-ab="slide" data-i="${i}" class="${i <= slide ? 'on' : ''}" title="${esc(x.title)}" aria-label="第 ${i + 1} 页：${esc(x.title)}"><i></i></button>`).join('')}</div>
      <div class="abr-frame">${Report.slideHtml(s)}</div>
      <div class="abr-ctl"><button type="button" class="round" data-ab="slide" data-i="${slide - 1}" aria-label="上一页"${slide ? '' : ' disabled'}>‹</button><button type="button" class="round" data-ab="slide" data-i="${slide + 1}" aria-label="下一页"${end ? ' disabled' : ''}>›</button><span>${slide + 1} / ${list.length}</span>${slide ? '' : '<span>点画面或滚轮翻页</span>'}<i class="gap"></i>
      ${end ? `<button type="button" data-ab="tab" data-tab="top">看${r.people.length === 10 ? '十' : ` ${r.people.length} `}枚徽章</button>` : ''}<button type="button" class="main" data-ab="share-slide">${end ? '分享整份报告' : '分享这一页'}</button></div></section>`;
  }
  function turn(i) { const n = deck().length; if (i < 0 || i >= n || i === slide) return; slideDir = i > slide ? 'next' : 'prev'; slide = i; render(); page.querySelector('.abr-stage')?.focus({ preventScroll: true }); }
  // 换页时才播入场动画和数字滚动；同一页因进度刷新重画时直接给终值。
  function enter() {
    const stage = page.querySelector('.abr-stage'), key = `${slide}|${st.top?.at}`; if (!stage) { drawn = ''; return; }
    const fresh = drawn !== key; drawn = key; stage.classList.toggle('abr-still', !fresh);
    const short = stage.querySelector('[data-abr-short]'); if (short) short.innerHTML = '想看完整一年，可以<button type="button" class="ab-link" data-ab="import" title="将操作 WeLink 电脑版，约需几分钟，可随时停止">一键获取全年记录</button>';
    const tip = stage.querySelector('[data-abr-tip]'); if (tip) tip.innerHTML = `点一下词可以藏起来${hidden().length ? '，<button type="button" class="ab-link" data-ab="word-reset">全部恢复</button>' : ''}`;
    if (!fresh || !window.requestAnimationFrame || window.matchMedia?.('(prefers-reduced-motion:reduce)').matches) return;
    const els = [...stage.querySelectorAll('[data-abr-count]')], t0 = window.performance.now();
    const tick = t => { const k = Math.min(1, (t - t0) / 900), e = 1 - (1 - k) ** 4; els.forEach(x => { x.textContent = num(Math.round(Number(x.dataset.abrCount) * e)); }); if (k < 1 && els[0]?.isConnected) window.requestAnimationFrame(tick); };
    if (els.length) window.requestAnimationFrame(tick);
  }
  function personTab() {
    const j = jobOf('person'), cur = st.people.find(p => p.id === personId);
    const hit = found?.people?.map(p => `<button type="button" class="ab-hit" data-ab="analyze" data-account="${esc(p.account)}" data-name="${esc(p.name || p.account)}"${p.group ? ' data-group="1"' : ''}><b>${esc(p.name || (p.group ? '群 ' : '') + p.account)}</b><span>${esc([p.group ? '群' : '', p.name ? p.account : '', p.dept, p.title].filter(Boolean).join(' · '))}</span><small>${p.count ? num(p.count) + ' 条' : '本机暂无'}</small></button>`).join('') || '';
    const auto = !!st.imports?.autoAvailable, ids = st.imports?.autoGroup === false ? '姓名或工号' : '姓名、工号或群号', how = auto ? '点姓名自动操作 WeLink 导出，约半分钟。不发消息，未读会变已读' : '点一下就开始，只在本机统计';
    const side = `<aside class="ab-side">${st.ready && (st.imports?.convs || st.cover?.messages) ? '<button type="button" class="ab-link" data-ab="history-list">按人和群看本机记录</button>' : ''}<div class="ab-search"><input type="search" data-ab-query placeholder="${ids}" aria-label="输入${ids}" value="${esc(query)}"${st.ready ? '' : ' disabled'}><button type="button" class="ab-btn pine" data-ab="search"${finding || !st.ready ? ' disabled' : ''}>${finding ? '查找中' : '查找'}</button></div>
      ${!found && !error && !finding ? Guide.search(st) : ''}${error ? `<p class="ab-hint warn">${esc(error)}</p>` : ''}${found ? (hit ? `<p class="ab-hint">${how}${found.remote ? '' : '。公司通讯录没连上，只找了本机记录'}</p>${hit}` : `<p class="ab-hint">${found.remote ? `没找到「${esc(found.q)}」，换个写法试试，${st.imports?.autoGroup === false ? '工号' : '工号、群号'}最准` : '公司通讯录没连上，本机也没有这个人。输入带字母的完整工号，可以直接去 WeLink 导'}</p>`) : ''}
      ${st.people.length ? `<h4>已经分析过</h4>${st.people.map(p => { const x = p.result.people[0]; return `<div class="ab-done${p.id === personId ? ' on' : ''}"><button type="button" data-ab="show-person" data-id="${p.id}">${Art.faceSvg(faceOf(p))}<b>${esc(nameOf(x))}</b><span>${esc(x.tag)}</span></button><button type="button" class="ab-x" data-ab="remove" data-id="${p.id}" aria-label="删除" title="删除这份分析">×</button></div>`; }).join('')}` : ''}</aside>`;
    let body;
    if (live(j) && !cur) body = progress(j);
    else if (j?.state === 'failed' && !cur) body = failed(j);
    else if (cur) { const x = cur.result.people[0]; body = fallbackBar(cur.result, 'again-person') + yearBar(cur.result, cur.group) + (cur.group ? groupCard(cur) : personCard({ ...x, i: faceOf(cur) }, cur.result, '', { id: cur.id, account: cur.account, write: true, agent: cur.agent })); }
    else body = Guide.person(st);
    return `<div class="ab-split-view">${side}<div class="ab-body">${body}</div></div>`;
  }
  // 单独分析的人各用一张固定的脸，不都是第一名那张。
  const faceOf = p => parseInt(p.id.slice(0, 4), 16) % 10;

  // ---------- 画界面 ----------
  function render() {
    syncNav();
    if (!isOpen() || !st) return;
    const main = page.querySelector('[data-ab-main]'), input = page.querySelector('[data-ab-query]');
    const focused = input && document.activeElement === input ? [input.selectionStart, input.selectionEnd] : null;
    const side = page.querySelector('.ab-side')?.scrollTop || 0;
    page.querySelector('[data-ab-year]').textContent = st.season.year;
    page.querySelector('[data-ab-season]').textContent = st.season.on ? `年末限定，还剩 ${st.season.daysLeft} 天` : '';
    page.querySelectorAll('[data-tab]').forEach(b => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', String(b.dataset.tab === tab)); });
    const j = jobOf('top'), has = !!st.top;
    const groups = tab === 'top' && rank && st.ready;
    const canAsk = st.ready && st.who;
    const ask = canAsk && tab === 'report' ? '<button type="button" class="ab-btn ab-qa-open" data-ab="qa-open">问问这一年</button>' : '';
    const menuItem = canAsk ? '<button type="button" data-ab="qa-open">问问这一年</button>' : '';
    const more = '<button type="button" class="ab-btn" data-ab="menu" aria-haspopup="true">更多</button><div class="ab-menu" data-ab-menu hidden>' + menuItem;
    const askMenu = canAsk && has ? more + '</div>' : '';
    const savedModel = getSavedModel();
    const modelPill = canAsk ? `<button type="button" class="ab-btn ab-model-pill" data-ab="model-switch" title="点击切换默认分析模型，之后生成一键直达">${esc(savedModel ? modelPillText(savedModel) : '选默认模型')}</button>` : '';
    const letterTools = tab === 'letter' && Letter.tools(st);
    const tools = tab === 'letter' || tab === 'person' ? askMenu : live(j) && has ? `<button type="button" class="ab-btn" data-ab="tab" data-tab="top"><i class="ab-spin"></i>${j.model === false ? '正在统计' : `${esc(j.agent || st.agent)} 正在写故事`} ${j.total ? `${j.done}/${j.total}` : ''}</button>`
      : has ? `${tab === 'top' && pick < 0 && (!st.top.agent || st.top.result.people.some(p => !p.relation)) ? `<button type="button" class="ab-btn" data-ab="start-top">${st.top.agent ? '重写' : '写'}故事</button>` : ''}${tab === 'top' && pick < 0 ? '<button type="button" class="ab-btn ab-gr-open" data-ab="greetings-open">给老搭档拜个年</button><button type="button" class="ab-btn pine" data-ab="share-top">分享榜单</button>' : ''}${more}<button type="button" data-ab="greetings-open">给老搭档拜个年</button><button type="button" data-ab="start-report">重新统计</button><button type="button" data-ab="start-top">重写十佳故事与画像</button><button type="button" data-ab="dept">${showDept() ? '不显示部门和级别' : '显示部门和级别'}</button><button type="button" data-ab="import-manual">手动导入与撤销</button><button type="button" data-ab="import">一键获取全年记录</button><button type="button" data-ab="cache-clean">清理旧导入缓存</button><button type="button" data-ab="clear">删除全部结果</button><p>${day(st.top.at)}生成${st.top.agent ? '，' + esc(st.top.agent) + ' 分析' : '，本机统计'}</p></div>` : '';
    const right = page.querySelector('[data-ab-right]');
    right.innerHTML = groups ? '' : (letterTools ? modelPill + letterTools : modelPill + ask + tools);
    if (letterTools && canAsk) right.querySelector('[data-ab-menu]')?.insertAdjacentHTML('afterbegin', menuItem);
    const stripEl = page.querySelector('[data-ab-cli-strip]');
    if (stripEl) {
      const strip = cliStrip(st, tab);
      if (strip && tab === 'top') strip.html = Ranks.switcher(!!groups) + strip.html;
      const nextKey = strip ? `${strip.cls}|${strip.html}` : '';
      if (nextKey !== cliStripKey) {
        cliStripKey = nextKey;
        stripEl.hidden = !strip;
        stripEl.className = 'ab-cli-strip' + (strip ? ' ' + strip.cls : '');
        stripEl.innerHTML = strip ? strip.html : '';
      }
    }
    main.className = 'ab-main ab-main-' + tab;
    const sheetTop = page.querySelector('.ab-letter-scroll')?.scrollTop || 0;
    const previous = page.querySelector('[data-reader]');
    const prevVisiblePair = visiblePair;
    // UI-2：十佳/单人运行页优先原地增量更新进度和翻牌槽位，避免每 250ms 整页 innerHTML 闪烁。
    const showingTopProgress = !groups && tab !== 'letter' && tab !== 'person' && !(tab === 'report' && has && j?.state !== 'failed') && live(j);
    const pJob = tab === 'person' ? jobOf('person') : null;
    const personSideSig = tab === 'person'
      ? JSON.stringify([st.who, query, finding, error, found?.q, found?.remote, found?.people?.length, (st.people || []).map(p => [p.id, p.at])])
      : '';
    const showingPersonProgress = tab === 'person' && live(pJob) && !st.people.find(p => p.id === personId) && personSideSig === lastPersonSideSig;
    const mj = jobOf('merits'), rj = (st.jobs || []).find(x => x.kind === 'regen-merit' && live(x));
    const meritsSig = tab === 'self' && readingMerits && st.ready
      ? JSON.stringify(['merits', st.who, st.merits?.id, st.merits?.at, st.merits?.items?.length, !!st.merits?.hasNewer, meritFilter, meritEdit, !!live(mj), !!live(rj), rj?.index ?? -1, !!meritGroups?.loading, meritGroups?.list?.length || 0, !!meritGroups?.open, meritGroups?.selected ? [...meritGroups.selected] : null])
      : '';
    const meritsStatusHost = meritsSig && meritsSig === lastMainSig ? main.querySelector?.('.ab-merits-status-host') : null;
    // A-13：行内编辑态且目标记录/账号未变化时，跳过被动重绘，保护用户正在输入的表单焦点与草稿
    const activeEditSig = (() => {
      if (groups || !st.ready) return '';
      if (tab === 'top' && pick >= 0 && personEdit === `top:${pick}` && st.top?.result?.people?.[pick]) {
        return JSON.stringify(['edit-top', st.who, st.top.at, pick, personEdit]);
      }
      if (tab === 'person' && personId && personEdit === `person:${personId}`) {
        const cur = st.people.find(p => p.id === personId);
        if (cur) return JSON.stringify(['edit-person', st.who, cur.id, cur.at, personEdit]);
      }
      if (storyEdit && prevVisiblePair?.who === st.who && prevVisiblePair?.story && entryOf(prevVisiblePair.story.id, prevVisiblePair.story.at)) {
        return JSON.stringify(['edit-story', st.who, prevVisiblePair.story.id, prevVisiblePair.story.at, tab, pick, personId]);
      }
      if (tab === 'self' && readingMerits && meritEdit && st.merits) {
        return JSON.stringify(['edit-merits', st.who, st.merits.id, st.merits.at, meritEdit]);
      }
      return '';
    })();
    const keepEditingDom = !!(activeEditSig && activeEditSig === editingGuardSig && main.querySelector?.('.ab-edit-form'));
    if (!keepEditingDom) visiblePair = null;
    if (keepEditingDom) {
      // 保持编辑框与未保存草稿不被后台同步心跳冲掉
    } else if (showingTopProgress && patchProgress(main, j)) {
      editingGuardSig = '';
    } else if (showingPersonProgress && patchProgress(main, pJob)) {
      editingGuardSig = '';
    } else if (meritsStatusHost) {
      editingGuardSig = '';
      meritsStatusHost.innerHTML = Merits.progress(mj, st.merits, { esc, num, took, live }) + (live(rj) ? `<div class="ab-pair-status" role="status"><i class="ab-spin"></i><span>正在重写单条战功……</span><button type="button" class="ab-btn" data-ab="cancel" data-id="${esc(rj.id)}">取消</button></div>` : '');
    } else {
      lastMainSig = meritsSig;
      lastPersonSideSig = personSideSig;
      editingGuardSig = activeEditSig;
      const bodyHtml = groups ? Ranks.render(rank, esc, num) : tab === 'letter' ? Letter.view(st, outline?.forMbti ? null : outline) : tab === 'person' ? personTab() : tab === 'report' && has && j?.state !== 'failed' ? reportView() : live(j) ? progress(j) : j?.state === 'failed' ? failed(j)
        : tab === 'self' ? selfView() : !has ? cover() : pick >= 0 && st.top.result.people[pick] ? personCard(st.top.result.people[pick], st.top.result, '', { back: true, account: st.top.accounts?.[pick] || '' }) : wall();
      main.innerHTML = (groups || tab === 'letter' ? '' : recoveryBar()) + bodyHtml;
    }
    for (const button of page.querySelectorAll('[data-ab="import"]')) button.title = '将操作 WeLink 电脑版，约需几分钟，可随时停止';
    greetings.render();
    qa.render();
    const sheet = page.querySelector('.ab-letter-scroll'); if (sheet) sheet.scrollTop = sheetTop;
    const reader = page.querySelector('[data-reader]');
    if (reader && reader.dataset.reader === previous?.dataset.reader) {
      reader.scrollTop = previous.scrollTop;
      const details = reader.querySelectorAll('details');
      previous.querySelectorAll('details').forEach((d, i) => { if (details[i]) details[i].open = d.open; });
    }
    enter();
    if (focused) { const el = page.querySelector('[data-ab-query]'); el?.focus(); try { el?.setSelectionRange(...focused); } catch { /* 搜索框类型不支持时忽略 */ } }
    const s2 = page.querySelector('.ab-side'); if (s2) s2.scrollTop = side;
    // 没有新进展时也要看得见时间在走。
    const running = (st.jobs || []).some(x => x.state === 'running') || !!st.cover?.job || st.letter?.job?.state === 'running';
    if (running && !ticker) ticker = setInterval(() => {
      if (!isOpen()) { clearInterval(ticker); ticker = null; return; }
      page.querySelectorAll('[data-ab-elapsed]').forEach(x => { if (x.dataset.abElapsed) x.textContent = '已用 ' + took(Date.now() - Number(x.dataset.abElapsed)); });
    }, 1000);
    if (!running && ticker) { clearInterval(ticker); ticker = null; }
  }
  let loading = null, again = false, expiry = null;
  // quiet：别处的变动触发的核对，内容没变就不重画，免得页面跟着助理的心跳闪。
  async function load({ quiet = false } = {}) {
    if (loading) { again = true; return loading; }
    const previousMeritsAt = st?.merits?.at;
    loading = (async () => { do { again = false; const r = await call('state'); if (r?.ok) st = r; } while (again); })();
    try { await loading; } finally { loading = null; }
    lastDay = new Date().toDateString();
    // 登录一直没能确认：到期自己再取一次，把内容收回。
    clearTimeout(expiry); expiry = st?.expiresIn != null ? setTimeout(() => { void load({ quiet: true }).catch(() => {}); }, st.expiresIn + 500) : null;
    const raw = JSON.stringify(st, (k, v) => (k === 'now' || k === 'expiresIn' ? undefined : v)), same = raw === lastRaw; lastRaw = raw;
    // 换了账号或退出：上一个账号搜到的人、选中的人一并清掉，还在路上的搜索结果也不收。
    if ((st?.who || '') !== who) {
      if (who !== undefined) {
        // 弹层独立于主内容，换号时必须同时清除旧名单和已经画好的图片。
        modal.close(); closeImport(); closeShare({ reset: true }); selection = {}; visiblePair = null;
        readingMerits = readingType = false; meritFilter = 'all'; typeRequest = null; typeError = '';
        wantDraft += 1; found = null; finding = false; query = ''; error = ''; personId = ''; focus = ''; picked = ''; filling = '';
        pick = -1; slide = 0; drawn = ''; done = seen = scanAt = 0; cliWasSyncing = false; cliStripKey = ''; im = fresh();
        pendingExport = null; exportIssue = '';
      }
      who = st?.who || '';
    }
    const nowFullSync = !!st?.cover?.job && st.cover.job.trigger !== 'person' && !st?.cliDown;
    if (cliWasSyncing && !nowFullSync && isOpen()) {
      if (importOpen && /^(已启动 welink-cli|单人记录补完后)/.test(importNote)) importNote = '';
      if (!st?.cliDown && st?.cover?.lastRun?.ok === true) {
        showMessage(`welink-cli 导出完成，已获取 ${num(st.cover.messages)} 条近几个月聊天`);
      } else {
        showMessage(`welink-cli 这次没取全，本机已保留 ${num(st?.cover?.messages || 0)} 条，可重新同步`);
      }
    }
    cliWasSyncing = nowFullSync;
    // 重新统计后名次可能变：停在刚才看的那一位
    if (pick >= 0 && picked && st?.top?.accounts) pick = st.top.accounts.findIndex(a => String(a).toLowerCase() === picked.toLowerCase());
    // 结果被收回或换了一份：菜单开着也要立刻重画。
    if (st?.merits?.at !== previousMeritsAt) meritFilter = 'all';
    const now = JSON.stringify([who, st?.ready, st?.top?.at, st?.merits?.at, (st?.stories || []).map(s => [s.id, s.at]), (st?.people || []).map(p => p.id + p.at)]);
    if (now !== shown) { shown = now; const m = page?.querySelector('[data-ab-menu]'); if (m) m.hidden = true; }
    // 正在分享的那份结果已经不能给出去（退出登录、换号、改了忽略名单、被重新生成）：收起预览。
    if (share && !entryOf(share.id, share.at)) { closeShare(); showMessage('这份结果已经变了，请重新打开分享'); }
    if (history && (!st.ready || history.scope !== st.imports?.historyScope || history.who !== st.who)) history = null;
    if (rank && (!st.ready || rank.scope !== st.imports?.historyScope || rank.who !== st.who || st.imports?.run?.running)) rank = null;
    if (pairInfo && (!st.ready || pairInfo.scope !== st.imports?.historyScope || pairInfo.who !== st.who || st.imports?.run?.running)) pairInfo = null;
    if (outline && (!st.ready || outline.scope !== st.imports?.historyScope || outline.who !== st.who || outline.token !== st.letter?.welink || st.imports?.run?.running)) outline = null;
    if (typeof meritGroups !== 'undefined' && meritGroups && (!st.ready || meritGroups.scope !== st.imports?.historyScope || meritGroups.who !== st.who || st.imports?.run?.running)) meritGroups = null;
    if (quiet && same) return;
    // 菜单开着、正在分享时不重画，免得点到一半内容跳走。
    if (!page?.querySelector('[data-ab-menu]:not([hidden])')) render(); else { lastRaw = ''; syncNav(); }
    if (importOpen) renderImport();
    void autoReport();
  }
  // 本机有记录、还没出过报告：打开页面就直接统计，不用先点封面。只在本机算；取消过、删过结果、忽略名单刚改过的不替他再出
  async function autoReport() {
    const j = jobOf('top'), mine = st?.who || '';
    if (!isOpen() || !st?.ready || st.imports?.historyBusy || st.imports?.run?.running || !mine || auto === mine || store.get(QUIET_KEY) === mine || st.top || st.topOff || j || !(st.cover?.privates || st.imports?.rows)) return;
    auto = mine; try { await startTop(false); } catch { return; } await load();
  }
  async function need(action, extra) { const r = await call(action, extra); if (!r?.ok) throw new Error(r?.error || '没有成功，请稍后重试'); return r; }
  async function search() {
    const q = query.trim(), mine = ++wantDraft; error = ''; found = null; finding = false;
    if (q.length < 2) { error = '至少输入两个字'; return render(); }
    finding = true; render();
    try { const r = await need('search', { text: q, who: st?.who }); if (mine === wantDraft) found = { ...r, q }; }
    catch (e) { if (mine === wantDraft) { found = null; error = e.message; } }
    finally { if (mine === wantDraft) { finding = false; render(); } }
  }
  const entryOf = (id, at) => { const e = id === 'letter' ? st?.letter?.letter : id === 'top' ? st?.top : id === st?.merits?.id ? st?.merits : (st?.people?.find(p => p.id === id) || st?.stories?.find(p => p.id === id) || st?.greetings?.find(p => p.id === id) || st?.qa?.find(p => p.id === id)); return e && (at === undefined || e.at === at) ? e : null; };
  function getSavedModel() {
    try {
      const raw = store.get(MODEL_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && (parsed.mode === 'local' || parsed.mode === 'print' || (typeof parsed.model === 'string' && parsed.model))) {
        return parsed;
      }
      return null;
    } catch { return null; }
  }
  function modelPillText(choice) {
    if (!choice) return '选默认模型';
    if (choice.mode === 'local') return '默认：古法撰写';
    const name = String(choice.label || choice.model || (choice.mode === 'print' ? '命令行默认' : '')).slice(0, 18);
    return '模型：' + name;
  }
  function rememberModel(choice) {
    if (choice && (choice.model || choice.mode === 'local' || choice.mode === 'print')) store.set(MODEL_KEY, JSON.stringify(choice));
  }
  function clearSavedModel() {
    store.set(MODEL_KEY, '');
  }
  const isModelStaleError = err => /所选模型或来源已经变化|请先明确选择可用的模型|模型.{0,6}(?:不可用|已停用|已下线|未开启)|来源.{0,6}(?:不可用|已停用|变化)|局域网共享|请重新选择/.test(String(err?.message || ''));
  // UI-1：记住默认模型后点击生成一键直达，仅在未选默认模型、需要 AI 但默认是古法、或主动点切换时才弹窗。
  async function resolveModelChoice(kind, opener, options = false, { forcePick = false, allowLocal = true } = {}) {
    if (!forcePick) {
      const saved = getSavedModel();
      if (saved && (allowLocal || saved.mode !== 'local')) return saved;
    }
    const chosen = await pickModel(kind, opener, options, { allowLocal });
    if (chosen) rememberModel(chosen);
    return chosen;
  }
  // 统一默认模型失效自动回退：直达提交若遇旧模型停用/下线/失效，自动清缓存并弹一次选模确认框重试。
  async function withModelFallback({ kind, opener, options = false, allowLocal = true, valid = () => true, run }) {
    const savedBefore = getSavedModel();
    const usedSaved = !!(savedBefore && (allowLocal || savedBefore.mode !== 'local'));
    let choice = await resolveModelChoice(kind, opener, options, { allowLocal });
    if (!choice || !valid()) return { canceled: true };
    try {
      const res = await run(choice);
      if (valid()) rememberModel(choice);
      return { ok: true, choice, res };
    } catch (e) {
      if (usedSaved && isModelStaleError(e) && valid()) {
        clearSavedModel();
        choice = await pickModel(kind, opener, options, { allowLocal });
        if (!choice || !valid()) return { canceled: true };
        const res = await run(choice);
        if (valid()) rememberModel(choice);
        return { ok: true, choice, res };
      }
      throw e;
    }
  }
  async function switchDefaultModel(opener) {
    const choice = await modal.pick({
      localHint: '切换默认模式为本机古法撰写，之后点击生成无需重复选模型',
      title: '切换默认分析模型',
      description: '选定后将记住为本页默认模型，之后点击十佳、述职、故事、祝福、问答、MBTI 与年度信均直接执行；随时可再切换。',
      opener,
      lastChoice: getSavedModel(),
      loadChoices: () => need('model-choices'),
      onSettings: configureModels,
    });
    if (choice) {
      rememberModel(choice);
      showMessage(`已将默认模型设为「${choice.mode === 'local' ? '古法撰写' : (choice.label || choice.model || '命令行默认')}」`);
      render();
    }
  }
  function closeContext() {
    ctxSeq++;
    contextView = null;
    const el = page?.querySelector?.('[data-ab-context]');
    if (el) { el.hidden = true; el.replaceChildren(); }
  }
  async function showContext({ kind, id, at, ref }) {
    const owner = st?.who;
    if (!owner) return;
    const el = page?.querySelector?.('[data-ab-context]');
    if (!el) return;
    const seq = ++ctxSeq;
    contextView = { owner, kind, id, at, ref, rows: [] };
    el.hidden = false;
    el.innerHTML = `<section class="ab-dialog ab-context-dialog" role="dialog" aria-modal="true" aria-label="原始聊天上下文" tabindex="-1">
      <header><div><h2>正在读取原始聊天上下文…</h2></div><button type="button" class="ab-gr-close" data-ab="context-close" aria-label="关闭">×</button></header></section>`;
    try {
      const r = await need('context-around', { who: owner, kind, id, at, ref, before: 8, after: 8 });
      if (seq !== ctxSeq || !contextView || contextView.owner !== st?.who) return;
      contextView.rows = r.rows || [];
      contextView.convName = r.convName || '';
      const rowsHtml = contextView.rows.map(row =>
        `<div class="ab-ctx-row${row.isMe ? ' mine' : ''}${row.isAnchor ? ' anchor' : ''}">
          <div class="ab-ctx-meta"><b>${esc(row.sender)}</b><span>${esc(row.date)} ${esc(row.time)}</span>${row.isAnchor ? '<em>命中原话</em>' : ''}</div>
          <p>${esc(row.text)}</p>
        </div>`).join('');
      el.innerHTML = `<section class="ab-dialog ab-context-dialog" role="dialog" aria-modal="true" aria-label="原始聊天上下文" tabindex="-1">
        <header><div><h2>${r.isGroup ? '[群聊] ' : ''}${esc(r.convName)}</h2><p>前后共 ${contextView.rows.length} 条本机原始对话（敏感凭据已打码）</p></div>
          <button type="button" class="ab-gr-close" data-ab="context-close" aria-label="关闭">×</button></header>
        <div class="ab-ctx-list">${rowsHtml || '<p class="ab-hint">暂无消息</p>'}</div>
        <footer><button type="button" class="ab-btn pine" data-ab="context-copy">复制这段原话</button>
          <button type="button" class="ab-btn" data-ab="context-close">关闭</button></footer>
      </section>`;
    } catch (e) {
      if (seq !== ctxSeq || !contextView || contextView.owner !== st?.who) return;
      el.innerHTML = `<section class="ab-dialog ab-context-dialog" role="dialog" aria-modal="true" aria-label="原始聊天上下文" tabindex="-1">
        <header><div><h2>无法查看原始上下文</h2></div><button type="button" class="ab-gr-close" data-ab="context-close" aria-label="关闭">×</button></header>
        <p class="ab-hint warn">${esc(e.message)}</p>
        <footer><button type="button" class="ab-btn" data-ab="context-close">关闭</button></footer></section>`;
    }
  }
  async function loadMeritGroups() {
    const owner = st?.who, scope = st?.imports?.historyScope || '';
    if (!owner || (meritGroups?.who === owner && meritGroups?.scope === scope)) return;
    meritGroups = { owner, who: owner, scope, loading: true, list: [], selected: new Set(), touched: false, open: false };
    render();
    try {
      const r = await call('merits-groups', { who: owner });
      if (meritGroups?.who !== owner || meritGroups?.scope !== scope || st?.who !== owner || (st?.imports?.historyScope || '') !== scope) return;
      const list = Array.isArray(r?.groups) ? r.groups : [];
      meritGroups = { owner, who: owner, scope, loading: false, list, selected: new Set(list.filter(g => g.defaultSelected).map(g => g.id)), touched: false, open: false };
    } catch {
      if (meritGroups?.who === owner && meritGroups?.scope === scope) meritGroups = { owner, who: owner, scope, loading: false, list: [], selected: new Set(), touched: false, open: false };
    }
    if (tab === 'self' && readingMerits) render();
  }
  async function loadCacheStats() {
    const owner = st?.who;
    if (!owner) return;
    try {
      const r = await call('cache-stats', { who: owner });
      if (r?.ok && st?.who === owner) { cacheInfo = r; if (importOpen) renderImport(); }
    } catch { /* ignore */ }
  }
  function configureModels() {
    close();
    if (typeof window.__hubTokenOpen === 'function') return window.__hubTokenOpen('overview');
    (document.getElementById('btn-rail-accounts') || document.getElementById('btn-company-assistant'))?.click();
  }
  function pickModel(kind, opener, options = false, { allowLocal = true } = {}) {
    const rewrite = kind === 'story' || kind === 'merits' ? options.rewrite : options;
    let lastChoice;
    try { lastChoice = JSON.parse(store.get(MODEL_KEY)); } catch { /* 旧选择读不到时按可用模型推荐 */ }
    const info = {
      mbti: ['分析我的职场 MBTI', '按月抽取 WeLink 私聊记录（最多 1.2 万字）交由所选模型解读你的沟通风格与职场 MBTI，通常需几十秒。' + (rewrite ? '成功后替换旧分析。' : '')],
      top: ['写十佳故事与画像', '发送十佳伙伴的姓名、统计和每人最多约 1.5 万字的私聊样本。接口预计 1–2 分钟。'],
      qa: ['问问这一年', `本机检索到 ${options.hitSegs} 段相关${options.hitGroups ? '记录' : '私聊'}（来自 ${options.hitPeers} 位伙伴${options.hitGroups ? `与 ${options.hitGroups} 个群聊` : ''}，约 ${options.chars} 字），确认后将问题和完整片段发给所选模型直接回答。`],
      merits: [`${rewrite ? '重新整理' : '整理'} ${st.season.year} 隐形战功`,
        `从最常聊的前 10 位伙伴私聊${options?.groups?.length ? `及所选 ${options.groups.length} 个项目群聊` : ''}中抽取工作记录（合计最多 1.2 万字），交由所选模型提炼年终述职素材。` + (rewrite ? '新稿整理成功后才会替换旧稿。' : '')],
      person: ['写和 TA 的故事', '发送这位伙伴的姓名、统计和最多约 1.5 万字的私聊样本。接口预计 20–40 秒。'],
      story: [`${rewrite ? '重写' : '写'}《你与 ${options.name} 的 ${st.season.year}》`,
        '只用这位伙伴的私聊。长对话先给模型看月份、日期和几句线索，再由它点选最多 12 处细读。发送姓名、统计、最多 3,600 字目录和 2 万字片段。选材会多用一次模型。' + (rewrite ? '新稿写好后再替换旧稿。' : '')],
      letter: [rewrite ? '重写年度来信' : '写年度来信', '发送你对 Agent 说过的话，按月抽取约 2 万字（上限 2.6 万字）。接口预计 30–60 秒。' + (rewrite ? '写好后替换本年度的纯 Agent 来信。结合 WeLink 的来信分开保存。' : '')],
      combined: [rewrite ? '重写年度来信' : '写年度来信', (st.letter?.available ? '会发送你对 Agent 说过的话（最多 1.4 万字）和' : '会发送') + '你在 WeLink 私聊中的文字（最多 1.2 万字），按月抽取交由所选模型写信。' + (st.letter?.available ? '若 Agent 对话不足 12 句或索引尚未就绪，只用 WeLink 写信。' : '') + (rewrite ? '写好后替换本年度这个账号的 WeLink 来信。纯 Agent 来信分开保存。' : '')],
    };
    const [title, description] = kind === 'greetings' ? Greetings.disclosure(options) : info[kind];
    const reading = kind === 'story' ? { quick: '按月抽样，仅发送这位伙伴的姓名、统计和约 1 万字私聊样本。', change: on => { options.readYear = on; } } : undefined;
    const hints = {
      combined: st.letter?.available ? '按月整理本人私聊发言，参考已有的本机 Agent 对话' : '按月整理你在 WeLink 私聊中的发言',
      letter: '只统计你在本机 Agent 对话中的发言',
      top: '按私聊节奏和常用表达，写十佳故事和你的画像',
      person: '用已有私聊写短徽章，暂不补取新消息',
      story: '按月抽样，选出你们聊天的几个片段',
      merits: '从本人发言中找工作线索，结果留给你核实',
      qa: '按关键词列出涉及的月份、伙伴和沟通线索',
      greetings: '按相处细节和选定语气搭配祝福',
      mbti: '用你私聊中的常用表达，在本机分析四项沟通偏好',
    };
    const replace = (kind === 'letter' || kind === 'combined' || kind === 'mbti' || kind === 'merits' || kind === 'story') && rewrite;
    const localHint = hints[kind] + (replace ? '。写好后替换同一份旧稿' : '');
    return modal.pick({ localHint, allowLocal, title, description, opener, reading, lastChoice, loadChoices: () => need('model-choices'), onSettings: configureModels });
  }
  async function startAnalysis(request, opener) {
    const who = st?.who, needPick = request.model && (!request.group || request.aiGroup);
    if (!needPick) {
      const r = await need('start', { ...request, who, showDept: showDept() });
      return r.job;
    }
    const out = await withModelFallback({
      kind: request.kind, opener, allowLocal: !request.aiGroup,
      valid: () => !who || st?.who === who,
      run: choice => need('start', { ...request, who, choice, showDept: showDept() }),
    });
    return out.ok ? out.res.job : null;
  }
  const startTop = (model, opener, resume = false) => startAnalysis({ kind: 'top', model, ...(resume ? { resume: true } : {}) }, opener);
  async function startPerson(account, name, full, model, group, opener, aiGroup = false) {
    const owner = st?.who;
    const job = await startAnalysis({ kind: 'person', account, name, group, full, model, ...(aiGroup ? { aiGroup: true } : {}) }, opener);
    if (job && owner === st?.who) focus = job.id;
    return job;
  }

  async function typeAction(action, opener) {
    if (tab !== 'self' || !readingType || !st.ready || share) return;
    const who = st.who, token = st.letter?.welink, at = st.mbti?.at ?? null;
    if (action === 'mbti-cancel') return need('history-stop', { who });
    if (!token || typeRequest) return;
    const same = () => isOpen() && who === st.who && token === st.letter?.welink;
    if (action === 'mbti-remove') {
      if (!at || !await modal.confirm({title:'删除这份职场 MBTI 分析？',description:'会删除这份分析，不影响聊天记录、沟通画像和年度来信。',action:'删除分析',opener}) || !same()) return;
      await need(action,{who,token,at}); typeError = ''; return load();
    }
    if (action !== 'mbti-start') return;
    const canSubmit = () => same() && readingType && tab === 'self' && !typeRequest;
    let current = null;
    try {
      const out = await withModelFallback({
        kind: 'mbti', opener, options: at != null,
        valid: canSubmit,
        run: async choice => {
          current = typeRequest = { who, token }; typeError = ''; render();
          try { return await need(action, { who, token, at, choice }); }
          finally { if (typeRequest === current) typeRequest = null; }
        },
      });
      if (out.ok && same() && !readingType) showMessage('职场 MBTI 已写好，在「我的画像」查看。');
    } catch (e) { if (same()) typeError = e.message; }
    finally { if (typeRequest === current) typeRequest = null; if (isOpen()) await load(); }
  }

  async function meritsAction(action, opener) {
    if (!isOpen() || tab !== 'self' || !st.ready || share) return;
    const { view, category, i, id, at, ref } = opener.dataset;
    if (action === 'merits-view') {
      readingMerits = view === 'merits';
      readingType = view === 'mbti';
      meritEdit = null;
      if (readingMerits) void loadMeritGroups();
      return render();
    }
    if (!readingMerits) return;
    if (action === 'merits-filter') { meritFilter = category; meritEdit = null; return render(); }
    if (action === 'merits-group-toggle' && meritGroups && id) {
      meritGroups.touched = true;
      meritGroups.open = true;
      if (meritGroups.selected.has(id)) meritGroups.selected.delete(id);
      else meritGroups.selected.add(id);
      return render();
    }
    if (action === 'merits-cancel-edit') { meritEdit = null; return render(); }
    const owner = st.who, draft = st.merits, year = st.season.year;
    // 弹窗或核对期间可能换号、跨年、撤销导入，不能将旧按钮作用到新稿。
    const same = () => isOpen() && tab === 'self' && readingMerits && st.ready && st.who === owner && st.season.year === year
      && (draft ? !!entryOf(draft.id, draft.at) : !st.merits);
    if (draft ? id !== draft.id || at !== String(draft.at) : id) return;
    if (action === 'merits-start') {
      if (live(jobOf('merits'))) return;
      const out = await withModelFallback({
        kind: 'merits', opener, options: { rewrite: !!draft },
        valid: () => same() && !live(jobOf('merits')),
        run: async choice => {
          opener.disabled = true;
          const req = { who: owner, choice };
          if (meritGroups?.touched) req.groups = [...meritGroups.selected];
          try { return await need('merits-start', req); }
          finally { opener.disabled = false; }
        },
      });
      if (!out.ok) return;
      meritEdit = null;
      return load();
    }
    if (!draft) return;
    if (action === 'merits-context' && ref) return showContext({ kind: 'merits', id: draft.id, at: draft.at, ref });
    if (action === 'merits-edit-summary') { meritEdit = { kind: 'summary' }; return render(); }
    if (action === 'merits-edit' && i !== undefined) { meritEdit = { kind: 'item', index: Number(i) }; return render(); }
    if (action === 'merits-save-summary') {
      const box = page.querySelector('[data-merit-edit="summary"]');
      const summary = box?.querySelector?.('[data-edit-field="summary"]')?.value ?? draft.summary;
      await need('edit-item', { who: owner, kind: 'merits', patch: { summary } });
      meritEdit = null;
      showMessage('已保存年度亮点总述');
      return load();
    }
    if (action === 'merits-save-edit' && i !== undefined) {
      const idx = Number(i);
      const box = page.querySelector(`[data-merit-edit="${idx}"]`);
      const val = k => box?.querySelector?.(`[data-edit-field="${k}"]`)?.value;
      await need('edit-item', { who: owner, kind: 'merits', index: idx, patch: { category: val('category'), title: val('title'), context: val('context'), action: val('action'), evidence: val('evidence'), verifyNote: val('verifyNote') } });
      meritEdit = null;
      showMessage('已保存战功修改');
      return load();
    }
    if (action === 'merits-regen' && i !== undefined) {
      const idx = Number(i);
      const out = await withModelFallback({
        kind: 'merits', opener, options: { rewrite: true }, allowLocal: false,
        valid: same,
        run: choice => need('merits-regen-item', { who: owner, index: idx, choice }),
      });
      if (!out.ok) return;
      return load();
    }
    if (action === 'merits-remove') {
      if (!await modal.confirm({ title: '删除隐形战功？', description: '将删除本机这份述职草稿，并停止正在进行的整理。聊天记录会保留。', action: '删除', opener }) || !same()) return;
      await need('merits-remove', { who: owner });
      meritEdit = null;
      return load();
    }
    if (action === 'merits-export-md') {
      const mdText = Merits.markdown(draft, year);
      const r = await need('merits-export-md', { id: draft.id, at: draft.at, name: `${year}年度述职证据包`, markdown: mdText });
      if (!r.canceled) showMessage('已导出 Markdown 述职文档');
      return;
    }
    if (action === 'merits-copy') {
      if (i !== undefined && !draft.items[Number(i)]) return;
      await need('check', { id: draft.id, at: draft.at });
      if (!same()) return;
      const result = await ipcRenderer.invoke('clipboard:write-text', Merits.markdown(draft, year, i));
      showMessage(result?.ok ? (i === undefined ? '已复制整份述职草稿' : '已复制这条战功') : '没能复制，请再试一次');
    }
  }

  async function storyAction(action, opener) {
    const current = visiblePair;
    if (!current || share || current.who !== st?.who || !isOpen()) return;
    const { account, name, who: owner, story, active } = current;
    const style = opener.dataset.style || current.style;
    if (!Object.hasOwn(Story.styles, style) || (opener.dataset.account && opener.dataset.account !== account)) return;
    const same = () => isOpen() && owner === st?.who && visiblePair?.account === account && visiblePair?.name === name;
    const select = data => { selection = { account, style, data }; render(); };
    if (action === 'story-view') return select(opener.dataset.view === 'data');
    if (action === 'story-outline') {
      const request = pairInfo = { who: owner, account, scope: st.imports?.historyScope, busy: true };
      render();
      try {
        const data = await need('story-outline', { who: owner, account });
        if (data.who === owner) Object.assign(request, data);
      } catch (e) { request.error = e.message; }
      finally { request.busy = false; if (pairInfo === request && same()) render(); }
      return;
    }
    const target = Story.resolve(st, account, { account, style });
    const cached = target.style === style ? target.story : undefined;
    if (action === 'story-style' && (cached || target.job?.style === style)) return select(false);
    if (action === 'story-open' || action === 'story-style' || action === 'story-rewrite') {
      if (active) return showMessage('这一篇还在写，请等写好或取消后再试');
      const options = { name, rewrite: !!cached, readYear: true };
      let drifted = false;
      const validStory = () => {
        if (!same()) return false;
        const latest = Story.resolve(st, account, { account, style });
        const latestDraft = latest.style === style ? latest.story : undefined;
        if (latest.active || latestDraft?.id !== cached?.id || latestDraft?.at !== cached?.at) { drifted = true; return false; }
        return true;
      };
      const out = await withModelFallback({
        kind: 'story', opener, options,
        valid: validStory,
        run: choice => need('story-start', { who: owner, account, name, style, choice, readYear: options.readYear }),
      });
      if (drifted) return showMessage('故事已经变化，请重新选择');
      if (!out.ok) return;
      if (same()) { selection = { account, style }; storyEdit = false; }
      return load();
    }
    if (!story || !entryOf(story.id, story.at)) return;
    if (action === 'story-edit') { storyEdit = true; return render(); }
    if (action === 'story-cancel-edit') { storyEdit = false; return render(); }
    if (action === 'story-save-edit') {
      const box = page.querySelector(`[data-story-edit="${story.id}"]`);
      const titleVal = box?.querySelector?.('[data-edit-field="title"]')?.value ?? story.title;
      const paragraphs = story.paragraphs.map((p, idx) => box?.querySelector?.(`[data-edit-para="${idx}"]`)?.value ?? p.text);
      const awardTitle = box?.querySelector?.('[data-edit-field="awardTitle"]')?.value;
      const awardText = box?.querySelector?.('[data-edit-field="awardText"]')?.value;
      const wish = box?.querySelector?.('[data-edit-field="wish"]')?.value ?? story.wish;
      await need('edit-item', { who: owner, kind: 'story', id: story.id, account, style, patch: { title: titleVal, paragraphs, awardTitle, awardText, wish } });
      storyEdit = false;
      showMessage('故事修改已保存');
      return load();
    }
    if (action === 'story-remove') {
      if (active) return;
      if (!await modal.confirm({ title: '删除这篇故事？', description: `将删除你与 ${name} 的「${Story.styles[style]}」故事、奖项和寄语，其他风格会保留。`, action: '删除这篇', opener })) return;
      if (!same() || !entryOf(story.id, story.at)) return;
      await need('story-remove', { who: owner, account, style });
      if (same()) selection = {};
      return load();
    }
    if (action === 'story-copy') {
      if (!story.wish) return;
      await need('check', { id: story.id, at: story.at });
      if (!same() || !entryOf(story.id, story.at)) return;
      const r = await ipcRenderer.invoke('clipboard:write-text', story.wish);
      return showMessage(r?.ok ? '寄语已复制' : '复制失败，请再试一次');
    }
    if (action === 'story-card') return openPostcard(story, name);
  }

  function openPostcard(draft, recipient, occasion) {
    const hasWish = !!draft.wish, hasAward = !occasion && !!(draft.award?.title && draft.award?.text);
    if (!hasWish && !hasAward) return;
    const type = hasWish ? 'wish' : 'award';
    share = { kind: 'postcard', id: draft.id, at: draft.at, draft, recipient, name: false, type, hasWish, hasAward, occasion, index: Postcard.initial(draft) };
    if (occasion) page.querySelector('[data-ab-greetings]').hidden = true;
    const layer = page.querySelector('[data-ab-share]');
    layer.innerHTML = Postcard.dialog({ hasWish, hasAward, type, occasion }); layer.hidden = false;
    layer.querySelector('[data-ab="copy"]').focus();
    return paint();
  }

  async function rankAction(name, button) {
    if (!st.ready || tab !== 'top') return;
    if (name === 'rank-people') { rank = null; pick = -1; return render(); }
    if (name === 'rank-stop') return need('history-stop', { who: st.who });
    if (name === 'rank-sort' && rank) { rank.by = button.dataset.id; return render(); }
    if (name === 'rank-open' && rank) {
      const current = rank;
      const item = current.entries[Number(button.dataset.id)];
      if (item) await openLocal(item, button, () => rank === current && tab === 'top');
      return;
    }
    if (rank?.busy || name !== 'rank-groups') return;
    pick = -1;
    const current = rank = { who: st.who, scope: st.imports?.historyScope, busy: true, entries: [], by: 'mineDays' };
    render();
    try {
      const data = await need('history-list', { who: current.who, groupsOnly: true });
      if (rank !== current || data.who !== current.who || current.scope !== st.imports?.historyScope) return;
      current.entries = data.entries.filter(x => x.type !== 'person');
      if (!current.entries.some(x => x.mineDays)) current.by = 'n';
      current.partial = data.partial;
    } catch (e) { current.error = e.message; }
    finally { current.busy = false; if (rank === current) render(); }
  }
  async function readOutline() {
    if (!st.letter?.welink || outline?.busy) return;
    const request = outline = { who: st.who, token: st.letter.welink, scope: st.imports?.historyScope, forMbti: tab === 'self' && readingType, busy: true };
    render();
    try {
      const r = await need('letter-outline', { who: request.who, forMbti: request.forMbti });
      if (r.who === request.who && r.year === st.season.year) Object.assign(request, r);
      else request.error = '账号或报告年份已经变化';
    } catch (e) { request.error = e.message; }
    finally { request.busy = false; if (outline === request) render(); }
  }
  async function openLocal(item, button, valid) {
    const who = st.who;
    button.disabled = true;
    try {
      const r = await need('history-open', { who, name: item.name, account: item.account, group: item.type !== 'person' });
      if (st.who !== who || !valid()) return;
      closeImport(); tab = 'person'; query = ''; found = null; personId = ''; focus = r.job.id; wantDraft++;
      await load();
      if (st.who === who && focus === r.job.id && tab === 'person' && !st.jobs.some(j => j.id === focus)) {
        const entry = st.people.find(p => p.account === item.account && !!p.group === (item.type !== 'person'));
        if (entry) { focus = ''; personId = entry.id; render(); }
      }
    } finally { button.disabled = false; }
  }

  async function act(name, b) {
    const menu = page.querySelector('[data-ab-menu]');
    if (name === 'menu') { menu.hidden = !menu.hidden; return; }
    const opener = menu?.contains(b) ? page.querySelector('[data-ab="menu"]') : b;
    if (menu) menu.hidden = true;
    const id = b.dataset.id, people = st.top?.result.people || [];
    if (name.startsWith('qa-')) return qa.act(name, b);
    if (name.startsWith('greetings-')) return greetings.act(name, b);
    if (name.startsWith('merits-')) return meritsAction(name, b);
    if (name.startsWith('mbti-')) return typeAction(name, b);
    if (name.startsWith('story-')) return storyAction(name, b);
    if (name === 'postcard-type' || name === 'postcard-scene') {
      if (share?.kind !== 'postcard' || share.busy) return;
      if (name === 'postcard-type') {
        const next = b.dataset.type;
        if ((next === 'wish' && !share.hasWish) || (next === 'award' && !share.hasAward)) return;
        share.type = next;
      }
      else share.index = (share.index + 1) % Postcard.scenes.length;
      return paint();
    }
    if (name === 'model-switch') return switchDefaultModel(opener);
    if (name === 'context-close') return closeContext();
    if (name === 'context-copy' && contextView?.rows?.length) {
      const text = contextView.rows.map(r => `${r.date} ${r.time} ${r.sender}：${r.text}`).join('\n');
      const r = await ipcRenderer.invoke('clipboard:write-text', text);
      return showMessage(r?.ok ? '原始对话已复制' : '复制失败，请重试');
    }
    if (name === 'dismiss-recovery') { await need('dismiss-recovery', { who: st?.who }); return load(); }
    if (name === 'resume-top') {
      if (!await startTop(true, opener, true)) return;
      tab = 'top'; pick = -1;
      return load();
    }
    if (name === 'person-edit') { personEdit = b.dataset.key || null; return render(); }
    if (name === 'person-cancel-edit') { personEdit = null; return render(); }
    if (name === 'person-save-edit') {
      const box = page.querySelector(`[data-person-edit="${personEdit}"]`);
      const val = k => box?.querySelector?.(`[data-edit-field="${k}"]`)?.value;
      await need('edit-item', { who: st?.who, kind: b.dataset.kind, id: b.dataset.id || '', index: Number(b.dataset.i), patch: { tag: val('tag'), story: val('story'), relation: val('story'), pattern: val('pattern'), moment: val('moment') } });
      personEdit = null;
      showMessage('伙伴卡文案已保存');
      return load();
    }
    if (name === 'regen-top-card') {
      const idx = Number(b.dataset.i);
      const owner = st?.who, topAt = st?.top?.at;
      const sameTop = () => isOpen() && !!owner && st?.who === owner && st?.top?.at === topAt;
      const out = await withModelFallback({
        kind: 'person', opener,
        valid: sameTop,
        run: choice => need('regenerate-card', { who: owner, index: idx, choice }),
      });
      if (!out.ok) return;
      personEdit = null;
      return load();
    }
    if (name === 'again-group-ai') {
      const p = st.people.find(x => x.id === personId);
      if (!p || !p.group) return;
      if (await startPerson(p.account, p.result.group?.title || nameOf(p.result.people[0]), false, true, true, opener, true)) { personId = ''; return load(); }
      return;
    }
    if (name === 'cache-clean') {
      const who = st?.who;
      const stats = await call('cache-stats', { who }).catch(() => null);
      const mb = stats?.ok ? (stats.cleanableBytes / (1024 * 1024)).toFixed(2) + ' MB' : '全部旧导入缓存';
      const hasImports = !!(stats?.ok && stats.importsBytes > 0);
      const desc = hasImports
        ? `将清理当前账号的本机导入记录、导出临时文件、可重建全文索引与损坏备份（共约 ${mb}）；依赖导入生成的年度结果将同步清除，原始 WeLink 自动归档与其他账号数据完全保留。`
        : `将仅清理当前账号的可重建全文索引、导出临时文件与损坏备份（共约 ${mb}），保留全部原始归档、已生成结果及其他账号数据。`;
      if (!await modal.confirm({ title: '清理本机旧导入缓存？', description: desc, action: '确认清理', opener })) return;
      if (st?.who !== who) return;
      const r = await need('cache-clean', { who });
      cacheInfo = r.stats || null;
      showMessage(`清理完成，已释放 ${(Number(r.freedBytes || 0) / (1024 * 1024)).toFixed(2)} MB`);
      return load();
    }
    if (['tab', 'pick', 'prev', 'next', 'back', 'show-person'].includes(name)) { selection = {}; personEdit = null; storyEdit = false; }
    if (name.startsWith('rank-')) return rankAction(name, b);
    if (name === 'configure-models') return configureModels();
    if (name === 'letter-outline') return readOutline();
    if (name === 'outline-stop') return need('history-stop', { who: st.who });
    if (name === 'tab') { if (importOpen) closeImport(); tab = b.dataset.tab; readingType = readingMerits = false; pick = -1; return render(); }
    if (name === 'pick') { pick = Number(b.dataset.i); picked = st.top?.accounts?.[pick] || ''; return render(); }
    if (name === 'back') { pick = -1; return render(); }
    if (name === 'prev' || name === 'next') { pick = Math.min(people.length - 1, Math.max(0, pick + (name === 'next' ? 1 : -1))); picked = st.top?.accounts?.[pick] || ''; return render(); }
    if (name === 'slide') return turn(Number(b.dataset.i));
    if (name === 'word-hide') { store.set(WORDS_KEY, JSON.stringify([...new Set([...hidden(), b.dataset.word])].slice(-200))); return render(); }
    if (name === 'word-reset') { store.set(WORDS_KEY, '[]'); return render(); }
    if (name === 'start-report') { b.disabled = true; try { await need('refresh-report', { showDept: showDept() }); } finally { await load(); } return; }
    if (name === 'share-slide') return openShare('slide');
    if (name === 'share-persona') return openShare('slide', '', 'persona');
    if (name === 'start-top' || name === 'start-local') {
      const story = name === 'start-top';
      if (!story) b.disabled = true;
      try {
        if (!await startTop(story, opener)) return;
        store.set(QUIET_KEY, ''); tab = story && has() ? 'top' : 'report'; slide = 0; pick = -1;
      } finally { if (!story) b.disabled = false; }
      return load();
    }
    if (name === 'search') return search();
    if (name === 'analyze') {
      const mine = wantDraft;
      b.disabled = true;
      try { await startPerson(b.dataset.account, b.dataset.name, true, false, !!b.dataset.group); }
      finally { b.disabled = false; }
      if (mine === wantDraft) { personId = ''; found = null; query = ''; }
      return load();
    }
    if (name === 'fill-person') { const p = people[pick]; b.disabled = true; const r = await need('start', { kind: 'person', who: st?.who, account: id, name: nameOf(p), full: true, model: false, showDept: showDept() }); filling = r.job?.id || ''; return load(); }
    if (name === 'again-person') {
      const p = st.people.find(x => x.id === personId);
      if (!p) return;
      const full = !!b.dataset.full, model = !full && (!!b.dataset.story || !p.local);
      if (await startPerson(p.account, nameOf(p.result.people[0]), full, model, !!p.group, opener)) { personId = ''; return load(); }
      return;
    }
    if (name === 'show-person') { personId = id; return render(); }
    if (name === 'retry' || name === 'retry-full') {
      const j = st.jobs.find(x => x.id === id);
      if (!j) return;
      if (j.kind === 'top' && j.keep) await need('refresh-report', { showDept: showDept() });
      else {
        const job = j.kind === 'top' ? await startTop(j.model !== false, opener)
          : await startPerson(j.account, j.title, name === 'retry-full' || !!j.full, j.model !== false, !!j.group, opener, !!(j.group && j.model));
        if (!job) return;
      }
      return load();
    }
    if (name === 'cancel') { b.disabled = true; if (!st.top && st.jobs.find(x => x.id === id)?.kind === 'top') store.set(QUIET_KEY, st.who); await need('cancel', { id }); return load(); }
    if (name === 'remove') { await need('remove', { id, who: st?.who }); if (personId === id) personId = ''; return load(); }
    if (name === 'clear') {
      const who = st?.who;
      if (!await modal.confirm({ title: '删除全部徽章结果？', description: '将删除已生成的徽章、双人故事、定制祝福、隐形战功、记忆问答、画像（含职场 MBTI）和年度报告。聊天记录与年度来信会保留。', action: '删除全部结果', opener })) return;
      const previous = store.get(QUIET_KEY) || '';
      store.set(QUIET_KEY, who || '');
      try { await need('remove', { id: 'all', who }); }
      catch (e) { store.set(QUIET_KEY, previous); throw e; }
      pick = -1; personId = ''; return load();
    }
    if (name === 'backfill') {
      if (st.cliDown) return act('assistant', b);
      b.disabled = true;
      try {
        const r = await need('backfill', { who: st.who });
        const msg = r.waiting ? '单人记录补完后将同步近期聊天' : '已启动 welink-cli 同步近期聊天';
        if (importOpen) importNote = msg;
        else showMessage(msg);
      } catch (e) { if (importOpen) importNote = e.message; else showMessage(e.message); }
      finally { b.disabled = false; }
      return load();
    }
    if (name === 'dept') { store.set(DEPT_KEY, showDept() ? '0' : '1'); return render(); }
    if (name === 'recheck-login') {
      b.disabled = true; b.textContent = '正在检测…';
      try { await need('opened'); await load(); }
      finally { b.disabled = false; b.textContent = '重新检测'; }
      return;
    }
    if (name === 'assistant') { close(); return document.getElementById('btn-company-assistant')?.click(); }
    if (name.startsWith('history-')) return handleHistory(name, b);
    if (name === 'import' || name === 'import-manual') {
      const m = st.imports || {};
      if (name === 'import' && m.autoAvailable && !busyHistory && !m.historyBusy && !m.run?.running && !LIVE.includes(m.auto?.state)) {
        return handleHistory('history-export', b);
      }
      importOpen = true; im.manual = true; importNote = exportIssue; exportIssue = ''; historyResult = null;
      renderImport(); void loadCacheStats(); void call('scan').catch(() => {}); return;
    }
    if (name === 'import-close') return closeImport();
    if (name.startsWith('im-')) return pickAct(name, b);
    // 补到年初的几个按钮：带上页面看到的账号；失败落一句人话，按钮恢复可点
    if (/^(export-start|export-stop|export-pause|export-resume|import-allow|import-stop|import-pick|import-undo)$/.test(name)) {
      const who = st?.who;
      if (name === 'import-undo' && !await modal.confirm({ title: '撤销导出补档？', description: '将删除从 WeLink 导出补进来的记录和用过这些记录的徽章、报告、来信与职场 MBTI，并停止自动认领。原有聊天记录会保留。', action: '撤销补档', opener })) return;
      b.disabled = true;
      try {
        if (name === 'export-start') { await need(name, { who, ...planOf(b.dataset.mode) }); importNote = ''; im = fresh(); }
        else if (name.startsWith('export-')) { await need(name, { who }); importNote = ''; }
        else if (name === 'import-pick') { importNote = '正在选择文件…'; renderImport(); const r = await need('import-pick', { who }); importNote = r.canceled ? '' : resultText(r); }
        else if (name === 'import-undo') { await need('import-undo', { who }); historyResult = null; importNote = '已撤销，导出补的记录已删除'; }
        else { await need('import-allow', { on: name === 'import-allow', who }); importNote = name === 'import-allow' ? '已允许：之后在 WeLink 导出的聊天记录会自动补进来' : '已停止自动认领，已补的记录保留'; }
      } catch (e) { importNote = e.message; }
      finally { b.disabled = false; }
      return load();
    }
    if (name === 'letter-start' || name === 'letter-combined') {
      const combined = name === 'letter-combined', owner = st.who, token = st.letter?.welink;
      if (combined && (!owner || !token)) throw new Error('请重新打开，确认 WeLink 账号');
      const at = st.letter?.letter?.at ?? null;
      const out = await withModelFallback({
        kind: combined ? 'combined' : 'letter', opener, options: at !== null,
        valid: () => !combined || (st.who === owner && token === st.letter?.welink),
        run: choice => need('letter-start', { choice, at, ...(combined ? { who: owner, welink: token } : {}) }),
      });
      if (!out.ok) return;
      return load();
    }
    if (name === 'letter-cancel') { b.disabled = true; await need('letter-cancel'); return load(); }
    if (name === 'letter-remove') {
      const at = st.letter?.letter?.at;
      if (at === undefined || !await modal.confirm({ title: '删除这封年度来信？', description: '只删除眼前这封信，删除后无法找回。如果还留着另一种来源的信，页面会显示那一封。', action: '删除来信', opener })) return;
      await need('letter-remove', { at }); return load();
    }
    if (name === 'letter-copy') {
      const letter = st.letter?.letter; if (!letter) return;
      if (letter.sources) { await need('letter-valid', { at: letter.at }); if (st.letter?.letter?.at !== letter.at) return; }
      await window.navigator.clipboard.writeText(Letter.plain(st)); return showMessage('已复制全文');
    }
    if (name === 'letter-share') return openLetter();
    if (name === 'share-top') return openShare('top');
    if (name === 'share-self') return openShare('self');
    if (name === 'share-person') return openShare('person', id);
    if (name === 'share-close') return closeShare();
    if (name === 'copy' || name === 'save') return deliver(name);
    if (name === 'copy-link') { const r = await ipcRenderer.invoke('clipboard:write-text', `AI HUB-H 年度徽章，装上就能生成你的：${share.url}`).catch(() => null); return note(r?.ok ? '链接已复制，接着粘贴就行' : '链接没复制成功，再点一次'); }
    if (name === 'share-word' || name === 'share-words-back') { store.set(WORDS_KEY, name === 'share-word' ? JSON.stringify([...new Set([...hidden(), b.dataset.word])].slice(-200)) : '[]'); shareWords(); render(); return paint(); }
  }

  // ---------- 分享 ----------
  // 来信也先看一眼要发出去的图，再复制或保存：信里会引用本人说过的话
  async function openLetter() {
    const l = st.letter?.letter; if (!l) return;
    share = { kind: 'letter', id: 'letter', at: l.at, letter: l, busy: false };
    const layer = page.querySelector('[data-ab-share]');
    layer.innerHTML = `<div class="ab-dialog" role="dialog" aria-modal="true" aria-label="分享图片"><div class="ab-preview ab-preview-long"><canvas data-ab-canvas></canvas></div><div class="ab-share-side"><h2>分享图片</h2>
      <button type="button" class="ab-btn gold" data-ab="copy">复制图片</button><button type="button" class="ab-btn" data-ab="save">保存到本机</button><p class="ab-hint" data-ab-note role="status"></p><button type="button" class="ab-link" data-ab="copy-link" hidden>再复制一行安装链接，贴在图后面</button><button type="button" class="ab-link" data-ab="share-close">关闭</button></div></div>`;
    layer.hidden = false; layer.querySelector('[data-ab="copy"]').focus();
    try { const c = await ipcRenderer.invoke('hub-share:get-config', { cachedOnly: true }); if (share) share.url = (c?.config || c)?.downloadUrl || ''; } catch { /* 没有地址就不给链接 */ }
    await paint();
  }
  async function openShare(kind, id = '', key = '') {
    const entry = id ? st.people.find(p => p.id === id) : st.top, r = entry.result;
    const person = kind !== 'person' ? null : id ? { ...r.people[0], i: faceOf(entry) } : r.people[pick];
    // 默认都不带姓名，要显示自己勾。
    const written = (person ? [person] : r.people).some(p => p.relation);
    const page1 = kind === 'slide' ? deck().find((x, i) => (key ? x.key === key : i === slide)) : null;
    share = { kind, page: page1, id: id || 'top', at: entry.at, r, person, name: false, story: false, org: false, busy: false };
    const layer = page.querySelector('[data-ab-share]'), opt = (k, t) => `<label><input type="checkbox" data-ab-opt="${k}"${share[k] ? ' checked' : ''}>${t}</label>`;
    layer.innerHTML = `<div class="ab-dialog" role="dialog" aria-modal="true" aria-label="分享图片"><div class="ab-preview"><canvas data-ab-canvas></canvas></div><div class="ab-share-side"><h2>分享图片</h2>
      ${kind === 'self' || (page1 && !page1.names) ? '' : opt('name', kind === 'person' ? '发给 TA 本人（带姓名，颁奖口吻）' : '显示伙伴姓名')}${page1?.words ? '<p class="ab-hint">点一下词就不画进图里</p><div class="ab-chips" data-ab-words></div>' : ''}${person && momentOf(person) ? opt('story', '带上「一个瞬间」') : ''}${person && orgOf(person) ? opt('org', '带上部门和级别') : ''}
      <button type="button" class="ab-btn gold" data-ab="copy">复制图片</button><button type="button" class="ab-btn" data-ab="save">保存到本机</button><p class="ab-hint" data-ab-note role="status"></p><button type="button" class="ab-link" data-ab="copy-link" hidden>再复制一行安装链接，贴在图后面</button><button type="button" class="ab-link" data-ab="share-close">关闭</button></div></div>`;
    layer.hidden = false; layer.querySelector('[data-ab="copy"]').focus(); shareWords();
    if (!share.url) { try { const c = await ipcRenderer.invoke('hub-share:get-config', { cachedOnly: true }); if (share) share.url = (c?.config || c)?.downloadUrl || ''; } catch { /* 没有地址就只写名称 */ } }
    await paint();
  }
  // 关键词页：在分享框里直接点词藏起来，和页面上点词是同一份名单
  function shareWords() {
    const el = page.querySelector('[data-ab-words]'); if (!el) return; const hide = hidden(), list = (share.r.report?.keywords || []).map(x => x.w).filter(w => !hide.includes(w)).slice(0, 22);
    el.innerHTML = list.map(w => `<button type="button" class="ab-chip" data-ab="share-word" data-word="${esc(w)}">${esc(w)}</button>`).join('') + (hide.length ? '<button type="button" class="ab-link" data-ab="share-words-back">全部恢复</button>' : '');
  }
  // 先画在离屏画布上，画完且仍是最新一次才换上去：连着点选项时，旧图不会盖住新图。
  let painted = 0;
  async function drawLatest(s, canvas, model) {
    const mine = ++painted, off = document.createElement('canvas');
    if (s.kind === 'postcard') await Postcard.draw(document, off, model);
    else if (s.kind === 'letter') { await document.fonts?.ready; const bg = await Scenes.loadSceneImage(document, 'letter'); Letter.draw(off, s.letter, s.letter.year, bg); } else if (s.kind === 'slide') await Report.drawSlide(off, deck(s.name).find(x => x.key === s.page.key), { year: model.year, url: s.url }); else await drawPoster(off, model);
    if (mine !== painted || share !== s) return;
    canvas.width = off.width; canvas.height = off.height; canvas.getContext('2d').drawImage(off, 0, 0);
  }
  async function paint() {
    const s = share, canvas = page.querySelector('[data-ab-canvas]'); if (!s || !canvas) return;
    if (s.kind === 'postcard') {
      page.querySelector('[data-ab-scene]').textContent = Postcard.sceneName(s.index);
      page.querySelectorAll('[data-ab="postcard-type"]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.type === s.type)));
      const allPeople = [...(st.top?.result.people || []), ...st.people.flatMap(p => p.result.people)];
      const known = { people: allPeople.map(p => p.name).filter(Boolean), orgs: allPeople.flatMap(p => [p.dept, p.level ? p.level + ' 级' : '']).filter(Boolean) };
      canvas.style.visibility = 'hidden';
      const pending = s.painting = Promise.resolve().then(() => {
        const card = Postcard.content(s.draft, s.type, s.name, s.recipient, known);
        return drawLatest(s, canvas, { index: s.index, card, year: st.season.year, occasion: s.occasion });
      });
      note('正在绘制…');
      try { await pending; if (s === share && s.painting === pending) { canvas.style.visibility = ''; if (!s.busy) note(''); } }
      catch (e) { if (s === share && s.painting === pending) note('图片没画出来：' + e.message); }
      return;
    }
    if (s.kind === 'letter') { s.painting = drawLatest(s, canvas); try { await s.painting; } catch (e) { note('图片没画出来：' + e.message); } return; }
    const { r } = s, sc = r.scope || {}, known = [r, st.top?.result, ...st.people.map(x => x.result)].flatMap(x => x?.people || []), shown = p => (s.name ? p : Report.unnamed(p, known)), person = s.person && (s.name ? toTa(s.person) : shown(s.person)), people = r.people.map(shown);
    s.painting = drawLatest(s, canvas, { kind: s.kind, year: r.year || st.season.year, from: md(sc.from || r.first), to: md(sc.to || r.last), total: r.people.reduce((t, p) => t + p.n, 0), downloadUrl: s.url,
      people, person: person && { ...person, moment: momentOf(person), topics: (person.topics || []).map(t => t.t || t) }, self: r.self, tiles: person ? tilesOf(person, { poster: true, to: s.name }) : selfTiles(r.people, r.report?.hours, { poster: true, reply: r.report?.reply?.ms }),
      showName: s.name, showStory: s.story, org: s.org && person ? orgOf(person) : '', nameOf: p => (s.name ? nameOf(p) : `伙伴 ${people.indexOf(p) + 1 || p.i + 1}`) });
    try { await s.painting; } catch (e) { note('图片没画出来：' + e.message); }
  }
  const note = t => { const el = page.querySelector('[data-ab-note]'); if (el) el.textContent = t; };
  async function deliver(kind) {
    const s = share; if (!s || s.busy) return;
    s.busy = true; const btns = page.querySelectorAll('.ab-share-side .ab-btn, .ab-postcard input, .ab-postcard [data-ab^="postcard-"]'); btns.forEach(b => { b.disabled = true; }); note('正在生成…');
    try {
      await s.painting;
      if (share !== s) return;
      if (s.kind === 'letter') {
        if (!entryOf(s.id, s.at)) throw new Error('这封信已经变了，请重新打开');
        if (s.letter.sources && kind === 'copy') await need('letter-valid', { at: s.at });
      } else if (kind === 'copy' || s.kind === 'postcard') await need('check', { id: s.id, at: s.at });
      if (share !== s) return; // 校验期间可能关闭或换了一张图
      const url = page.querySelector('[data-ab-canvas]').toDataURL('image/png');
      if (kind === 'copy') {
        const r = await ipcRenderer.invoke('message-image:write', Uint8Array.from(window.atob(url.slice(22)), c => c.charCodeAt(0)));
        if (share !== s) return;
        if (!r?.ok) throw new Error(r?.error || '复制失败');
        note('已复制，去聊天窗口粘贴'); const link = page.querySelector('[data-ab="copy-link"]'); if (link && s.url) link.hidden = false;
      } else {
        const name = `${st.season.year}年度徽章` + (s.kind === 'postcard' ? (s.occasion ? '-' + Postcard.heading(s.occasion) : s.type === 'award' ? '-颁奖卡' : '-寄语卡') : s.kind === 'slide' ? '-' + s.page.title : s.kind === 'self' ? '-我的画像' : s.kind === 'person' && s.name ? '-' + nameOf(s.person) : '');
        const r = s.kind === 'letter' ? await call('letter-save', { png: url, name: `${s.letter.year}年度来信`, at: s.at }) : await call('save', { png: url, name, id: s.id, at: s.at });
        if (share !== s) return;
        if (!r?.ok) throw new Error(r?.error || '保存失败');
        note(r.canceled ? '' : '已保存');
      }
    } catch (e) { if (share !== s) return; note(e.message + '，可以再试一次'); }
    finally { s.busy = false; btns.forEach(b => { b.disabled = false; }); if (share === s && !page.contains(document.activeElement)) btns[0]?.focus(); } // 按钮变灰时焦点会丢，接回来 Esc 才关得掉
  }
  // ---------- 获取全年消息（WeLink 导出的 TXT）----------
  function resultText(r) {
    const bad = [...(r.failed || []).map(f => `${f.n} 份${f.why}`), r.left ? `${r.left} 份没读到（一次最多 500 份）` : ''].filter(Boolean).join('，');
    const head = r.added ? `补进 ${num(r.added)} 条，涉及 ${num(r.convs)} 个会话` : r.convs ? '这些记录本机都有了，没有新增' : '没有补进新记录';
    return head + (bad ? `；${bad}` : '') + (r.stopped ? `；${r.stopped}，剩下的没处理` : '');
  }
  function filterHistory(input) {
    if (!history) return;
    history.filter = input.value; history.page = 0;
    const caret = input.selectionStart;
    renderImport();
    const next = page.querySelector('[data-history-query]'); next?.focus(); next?.setSelectionRange(caret, caret);
  }
  async function handleHistory(action, button) {
    const who = st.who, m = st.imports;
    if (action === 'history-stop') { button.disabled = true; try { await need(action, { who }); } finally { await load(); } return; }
    if (busyHistory || m.historyBusy) return;
    if (action === 'history-back') { history = null; historyResult = null; importNote = ''; return renderImport(); }
    if (history) {
      if (action === 'history-tab') { history.type = button.dataset.id; history.page = 0; history.order = 'n'; history.filter = ''; }
      if (action === 'history-prev') history.page--;
      if (action === 'history-next') history.page++;
      if (action === 'history-open') {
        const current = history, item = history.entries[Number(button.dataset.id)];
        if (!item) return;
        try { return await openLocal(item, button, () => importOpen && history === current); }
        catch (e) { importNote = e.message; }
      }
      return renderImport();
    }
    const seq = ++historySeq, valid = () => seq === historySeq && st?.who === who && importOpen;
    // 关闭进度窗只隐藏界面。整年导出的回执仅向同一账号、同一次请求显示。
    const ticket = action === 'history-export' ? (pendingExport = {}) : null;
    const inBackground = () => ticket && pendingExport === ticket && st?.who === who && !valid();
    const notify = (message, failed) => {
      if (importOpen && im.manual && !history && !busyHistory) { importNote = message; renderImport(); return; }
      if (failed) exportIssue = message;
      if (isOpen()) showMessage(failed ? message + '。点「手动导入」查看图解' : message);
    };
    if (action !== 'history-list') exportIssue = '';
    importOpen = true; im.manual = true; importNote = ''; historyResult = null;
    busyHistory = action === 'history-list' ? 'browse' : action === 'history-export' ? 'export' : 'folder';
    renderImport();
    try {
      const r = await need(action, { who });
      if (r.canceled) return;
      if (!valid()) { if (inBackground()) notify(resultText(r), !r.convs && !r.stopped); return; }
      if (action === 'history-list') {
        if (r.who !== who || m.historyScope !== st.imports?.historyScope) throw new Error('记录范围已变化，请重新查看');
        if (!r.entries?.length) throw new Error(r.partial ? '有记录未能读全，请检查本机档案' : '本机还没有当年可统计的会话');
        history = { ...r, scope: m.historyScope, type: r.entries[0].type, filter: '', page: 0 };
      } else {
        importNote = [resultText(r), r.unreadable && `${r.unreadable} 个项目无法读取`, r.other && `跳过 ${r.other} 个非 TXT 文件`].filter(Boolean).join('。');
        if (r.convs && !r.stopped) historyResult = r;
      }
    } catch (e) {
      if (valid()) importNote = e.message;
      else if (inBackground()) notify(e.message, e.message !== '已停止');
    } finally {
      if (ticket && pendingExport === ticket) pendingExport = null;
      if (valid()) { busyHistory = ''; await load(); renderImport(); }
    }
  }
  function closeImport() { historySeq++; history = null; historyResult = null; busyHistory = ''; done = seen || done; importOpen = false; importNote = ''; im.manual = false; renderImport(); }
  // 名单先截取再去掉，不让没看见的下一位自动递补。
  function plan() {
    const t = st.imports?.todo, batch = (t?.list || []).slice(0, im.all ? TOP : (t?.firstBatch || 10));
    const list = batch.filter(p => !im.off.has(p.id));
    return { t, batch, list, total: list.length };
  }
  const againOf = (a, key = 'again') => (a?.open || []).filter(m => m[key] && m.id); // 前几趟没导成的也算
  function planOf(mode) {
    if (mode === 'list') return { byList: true, limit: TOP };
    const a = st.imports?.auto;
    if (mode === 'again') return { limit: -1, skip: a?.off || [], add: againOf(a).map(m => ({ account: m.id, name: m.name })) };
    if (mode === 'unsure') return { limit: -1, skip: a?.off || [], force: true, add: againOf(a, 'unsure').map(m => ({ account: m.id, name: m.name })) };
    const p = plan(); return p.t ? { limit: p.total || -1, only: p.list.map(x => x.id), skip: [...im.off.keys()], add: [] } : { limit: TOP, skip: [], add: [] };
  }
  async function pickAct(name, b) {
    const { id, name: who } = b.dataset;
    if (name === 'im-off') { if (im.off.has(id)) im.off.delete(id); else im.off.set(id, who); }
    if (name === 'im-on') im.off.clear();
    if (name === 'im-all' || name === 'im-ten') im.all = name === 'im-all';
    if (name === 'im-person') { closeImport(); tab = 'person'; render(); page.querySelector('[data-ab-query]')?.focus(); return; }
    if (name === 'im-manual') im.manual = true;
    if (name === 'im-back') { im.manual = false; importNote = ''; }
    if (name === 'im-again') { done = st.imports?.auto?.endedAt || done; im = fresh(); }
    if (name === 'im-restat') { b.disabled = true; closeImport(); tab = 'report'; slide = 0; pick = -1; try { if (!st.top) await startTop(false); } finally { await load(); } return; }
    renderImport();
  }
  const btn = (act, text, { main, off, data = '' } = {}) => `<button type="button" class="ab-btn${main ? ' gold' : ''}" data-ab="${act}"${data}${off ? ' disabled' : ''}>${text}</button>`;
  const undo = busy => (st.imports.has ? `<button type="button" class="ab-link" data-ab="import-undo"${busy ? ' disabled' : ''}>撤销导出补的记录</button>` : '');
  const privacy = '<details class="ab-privacy"><summary>会用到哪些内容</summary><p>导出的 TXT 只在这台电脑上解析，补完就删掉 Hub 自己导出的那份；你自己导出的文件不动。只收含有你本人发言、能认出是和谁聊的文件，忽略名单里的会话不收；原来的聊天记录不改，补进来的随时可以一键撤销。补进来的记录和本机记录一样参与年度徽章分析，写徽章故事时同样交给你选的助理后端。</p></details>';
  const upgradeReminder = '请先打开并登录 WeLink 电脑版';
  function startView() {
    const job = st.cover?.job, desk = st.cliDown, p = plan(), empty = !p.t?.top;
    const progress = job && !desk ? `<p class="ab-hint" role="status"><i class="ab-spin"></i>welink-cli 正在导出近几个月聊天 · ${job.total ? `已同步 ${job.done} / ${job.total} 个会话` : esc(job.phase)} · 已存 ${num(job.added)} 条</p>` : '';
    const one = st.imports?.autoGroup === false ? '单独看一个人' : '单独看一个人或群';
    const link = (action, text) => `<button type="button" class="ab-link" data-ab="${action}">${text}</button>`;
    const broken = p.t?.status === 'broken';
    const know = `<ul class="ab-im-know">
      <li>${upgradeReminder}</li>
      <li>AI HUB-H 会替你在 WeLink 电脑版里一位一位导出，期间会操作你的 WeLink 窗口。请让窗口露在屏幕上，耐心等待即可。</li>
      <li>WeLink 所在屏幕的右下角有进度条，随时可点暂停或停止。打开聊天后未读会变成已读，绝不打字、不发消息。</li></ul>`;
    const byList = main => btn('export-start', '从 WeLink 自动导出（按最近会话，最多 30 位）', { main, data: ' data-mode="list"' });
    const links = link('im-manual', '自己导出再选 TXT') + link('im-person', one);
    if (empty) {
      const has = st.cover?.privates || st.imports?.rows;
      return `<h2>${broken ? '本机记录暂时读不全' : has ? '从 WeLink 电脑版补到年初' : '本机还没有私聊记录'}</h2>
        ${progress || '<p class="ab-hint">可以从 WeLink 电脑版最近的会话中选择。</p>'}
        ${know}
        <div class="ab-im-foot">${byList(true)}</div>
        <div class="ab-im-foot">${links}${has ? link('im-restat', '看年度报告') : ''}</div>`;
    }
    const ask = againOf(st.imports?.auto, 'unsure');
    const chips = p.batch.map(x => {
      const off = im.off.has(x.id);
      return `<button type="button" class="ab-chip${off ? ' off' : ''}" data-ab="im-off" aria-pressed="${!off}" data-id="${esc(x.id)}" data-name="${esc(x.name)}" title="${esc(x.name)} · ${esc(x.id)} · 点一下${off ? '恢复' : '去掉'}"><b>${esc(x.name)}</b><i>${off ? '已去掉' : num(x.count) + ' 条'}</i></button>`;
    }).join('');
    const none = !p.t.n, partialRoster = p.t.hasArchive === false || (desk && p.t.top < TOP);
    const doneTitle = p.t.hasArchive === false ? `已补齐 ${p.t.top} 位，还可以继续补更多同事` : `最常聊的 ${p.t.top} 位都有全年记录了`;
    return `<h2>${none ? doneTitle : `把最常聊的 ${p.batch.length} 位补成全年`}</h2>
      ${progress}${broken ? '<p class="ab-hint warn">部分本机记录暂时读不到，只列出已核对的会话。</p>' : ''}
      ${none ? (partialRoster ? `${know}<div class="ab-im-foot">${byList(true)}</div>` : `<p class="ab-hint">${upgradeReminder}</p>`) : `<div class="ab-batch"><div role="group" aria-label="补齐范围">
        <button type="button" data-ab="im-ten" aria-pressed="${!im.all}">前 10 位</button>
        <button type="button" data-ab="im-all" aria-pressed="${!!im.all}">前 30 位</button></div>
        <span>选中 ${p.total} 位 · 点名字去掉或恢复 ${p.total < p.batch.length ? link('im-on', '全部恢复') : ''}</span></div>
        <div class="ab-chips ab-roster${im.all ? ' expanded' : ''}">${chips}</div>
        ${know}
        <div class="ab-im-foot ab-auto">${btn('export-start', p.total ? `开始自动导出（${span(p.total)}）` : '请选择要导出的人', { main: true, off: !p.total })}</div>`}
      ${ask.length ? `<p>上次有 ${ask.length} 位可能有未读，打开后会变已读。 <button type="button" class="ab-link" data-ab="export-start" data-mode="unsure">也导这 ${ask.length} 位</button></p>` : ''}
      <div class="ab-im-foot">${links}${none ? btn('im-restat', '看年度报告', { main: !partialRoster }) : ''}</div>`;
  }
  function runView(v) {
    const tip = v.paused ? '继续后会从暂停的这一位重新导出。' : 'AI HUB-H 正在自动操作 WeLink，请让窗口露在屏幕上，耐心等待即可。';
    return `<h2>${esc(v.title)}</h2><div class="ab-im-bar"><i style="width:${Math.round(v.ratio * 100)}%"></i></div>
      <p role="status">${esc([v.count, v.now].filter(Boolean).join('。'))}</p>
      ${v.stopping ? '' : `<p class="ab-hint">${tip}</p>
      <div class="ab-im-foot">${v.paused ? btn('export-resume', '继续', { main: true }) : btn('export-pause', '暂停，我来操作')}${btn('export-stop', '停止')}</div>`}`;
  }
  function doneView(a, v) {
    const again = againOf(a), unsure = againOf(a, 'unsure');
    const miss = v.missed.map(m => `<li><b>${m.names.slice(0, 8).map(esc).join('、')}${m.names.length > 8 ? ` 等 ${m.names.length} 位` : ''}</b>${esc(m.why)}</li>`).join('');
    return `<h2>${esc(v.title)}</h2>${v.facts ? `<p>${esc(v.facts)}</p>` : ''}${v.why ? `<p>${esc(v.why)}</p>` : ''}${miss ? `<ul class="ab-im-know ab-im-miss">${miss}</ul>` : ''}
      ${unsure.length ? `<p>还有 ${unsure.length} 位可能有未读，打开后未读会变已读。 <button type="button" class="ab-link" data-ab="export-start" data-mode="unsure">也导这 ${unsure.length} 位</button></p>` : ''}
      <div class="ab-im-foot">${a.done || a.added ? btn('im-restat', st.top ? '看年度报告' : '出年度报告', { main: true }) : ''}${again.length ? btn('export-start', `只补没导的 ${again.length} 位`, { data: ' data-mode="again"' }) : ''}${btn('im-again', '重新选人', { main: !a.done && !a.added })}${miss || v.why ? '<button type="button" class="ab-link" data-ab="im-manual">手动选 TXT 导入</button>' : ''}</div>`;
  }
  function manualView(run) {
    return require('./annual-badges-history').view({ st, run, history, result: historyResult, notice: importNote, busy: busyHistory, esc, num, btn, cacheStats: cacheInfo });
  }
  let importHtml = '';
  function renderImport() {
    const layer = page?.querySelector('[data-ab-import]'); if (!layer) return;
    if (!importOpen || !st?.ready) { layer.hidden = true; layer.replaceChildren(); importHtml = ''; return; }
    const m = st.imports || {}, run = m.run, a = m.auto, live = LIVE.includes(a?.state), view = live ? 'run' : im.manual || !m.autoAvailable ? 'manual' : a?.endedAt && a.endedAt !== done ? 'done' : 'start';
    // 操作提示和自己选的那批文件的结果分开写，都给出来（同一句不重复）；自动导的有自己的进度和结果
    const status = m.historyBusy || busyHistory || history || view !== 'manual' ? esc(importNote) : run?.running ? `<i class="ab-spin"></i>正在导入第 ${Math.min(run.done + 1, run.total)} / ${run.total} 份` : !importNote && run && !historyResult ? esc(resultText(run)) : '';
    const have = history || m.historyBusy || busyHistory ? '' : m.rows ? `<p class="ab-im-have">私聊已补 <b>${num(m.rows)}</b> 条，最早到 ${day(m.from)}；${m.privates} 个私聊里 ${m.reached} 个补到了 1 月初 ${undo(run?.running || live)}</p>` : m.has ? `<p>${undo(run?.running || live)}</p>` : '';
    const v = exportView(a), html = `<div class="ab-dialog ab-im" role="dialog" aria-modal="true" aria-label="获取全年消息"><button type="button" class="ab-x" data-ab="import-close" aria-label="关闭" title="关闭">×</button>
      ${view === 'run' ? runView(v) : view === 'done' ? doneView(a, v) : view === 'manual' ? manualView(run) : startView()}${status ? `<p class="ab-hint" role="status">${status}</p>` : ''}${view === 'done' || live ? '' : have}${view === 'run' || view === 'done' || history || m.historyBusy || busyHistory ? '' : privacy}</div>`;
    if (view === 'done') seen = a.endedAt;
    layer.hidden = false; if (html === importHtml) return; importHtml = html; // 内容没变就不重画，免得点到一半按钮被换掉
    const open = [...(layer.querySelectorAll?.('details[open]') || [])].map(d => d.className), top = layer.querySelector('.ab-chips')?.scrollTop || 0;
    layer.innerHTML = html;
    for (const d of layer.querySelectorAll?.('details') || []) if (open.includes(d.className)) d.open = true;
    const c = layer.querySelector('.ab-chips'); if (c) c.scrollTop = top;
  }
  function closeShare({ reset = false } = {}) {
    share = null;
    const l = page?.querySelector('[data-ab-share]');
    if (l) { l.hidden = true; l.replaceChildren(); }
    if (reset) { greetings.close(); qa.close(); closeContext(); personEdit = null; storyEdit = false; meritEdit = null; meritGroups = null; cacheInfo = null; lastMainSig = ''; }
    else if (greetings.isOpen()) {
      const layer = page.querySelector('[data-ab-greetings]');
      layer.hidden = false;
      layer.querySelector('.ab-greetings')?.focus({ preventScroll: true });
    }
  }

  // ---------- 打开、关闭 ----------
  async function open() {
    build(); closeOtherPanels();
    before = new Set(others());
    page.hidden = false; document.body.classList.add('annual-badges-page-open');
    window.setShellNavActive?.('annual-badges'); place();
    window.addEventListener('resize', place);
    // 不先画上次的内容：离开期间可能已经退出或换号。先让后台核对登录，再取状态画。
    page.querySelector('[data-ab-main]').innerHTML = '<p class="ab-hint">正在打开…</p>'; page.querySelector('[data-ab-right]').innerHTML = '';
    const stripEl = page.querySelector('[data-ab-cli-strip]');
    if (stripEl) { stripEl.hidden = true; stripEl.replaceChildren(); }
    cliStripKey = ''; cliWasSyncing = false;
    try { await call('opened').catch(() => {}); await load(); } catch { page.querySelector('[data-ab-main]').innerHTML = '<section class="ab-failed"><h2>年度徽章没能打开</h2><p>助理还没启动好，稍等几秒再点一次。</p></section>'; }
    place();
  }
  function close() {
    if (!isOpen()) return;
    rank = null; outline = null; pairInfo = null; readingType = false; typeError = ''; personEdit = null; storyEdit = false; meritEdit = null; meritGroups = null;
    modal.close(); closeContext(); closeShare({ reset: true }); closeImport(); readingMerits = false; page.hidden = true; document.body.classList.remove('annual-badges-page-open');
    window.removeEventListener('resize', place); clearInterval(ticker); ticker = null;
  }
  // 6 大类和头像按钮（.rail-cat）自己不换页，换页时会再点对应的原按钮；固定、主题、设置、更多等也不关页。
  document.addEventListener('click', e => {
    const b = e.target.closest?.('#scene-rail button:not(.rail-cat)');
    if (!b || !isOpen() || b.id === 'btn-annual-badges' || b.dataset?.railGroupTrigger || b.closest('#options-menu, #theme-menu')
      || ['rail-pin', 'rail-edge-trigger', 'nav-edit-done', 'btn-options', 'btn-theme', 'btn-hub-more'].includes(b.id)) return;
    close();
  });
  ipcRenderer.on('annual-badges:changed', (_e, info) => {
    // 右下角小条点了「看结果」：把这一页和结果翻出来
    if (info?.show === 'import') { void (isOpen() ? load() : open()).then(() => { if (st?.ready) { closeShare({ reset: true }); importOpen = true; im.manual = !st.imports?.auto?.endedAt; done = 0; renderImport(); } }, () => {}); return; }
    if (info?.show === 'report') { void (isOpen() ? load() : open()).then(() => { closeShare({ reset: true }); closeImport(); tab = 'report'; slide = 0; pick = -1; drawn = ''; auto = null; store.set(QUIET_KEY, ''); render(); void autoReport(); }, () => {}); return; }
    void load().catch(() => {});
    const f = info?.finished; if (!f) return;
    if (f.job && f.job === filling) { filling = ''; void load().then(() => { const why = st?.people?.find(p => p.id === f.id)?.result.yearWhy; if (why) showMessage('没能补齐：' + why); }, () => {}); return; } // 在十佳里就地补的：不跳到「单独看一个人」
    // 正在等的就是这一位才切过去；看着别人时不抢画面，做好的在左边名单里。
    if (f.kind === 'person' && (f.job === focus || (!focus && !personId))) { personId = f.id; focus = ''; }
    if (f.kind === 'greetings') { if (!greetings.isOpen() && !f.quiet) showMessage(Number(f.done) > 0 ? `已写好 ${Number(f.done)} 位伙伴的祝福，在「年度十佳」里查看` : '这次没能写好祝福，在「年度十佳」里查看原因'); return; }
    if (f.kind === 'qa') { if (!qa.isOpen() && !f.quiet) showMessage('年度记忆问答写好了，点「问问这一年」查看'); return; }
    if (f.kind === 'story') { if (!isOpen() && !f.quiet) showMessage('双人故事写好了，回到年度徽章查看'); return; }
    if (f.kind === 'merits') { if (!isOpen() && !f.quiet) showMessage('隐形战功整理好了，在「我的画像」里查看'); return; }
    if (f.kind === 'letter') { if (!isOpen() || tab !== 'letter') showMessage('你的年度来信写好了，在「年度徽章」的「年度来信」里'); return; }
    if (!isOpen() && !f.quiet) showMessage(f.fallback ? `${f.title}：${f.fallback}，先看本机统计` : f.kind === 'top' ? '你的年度徽章做好了，点左侧「年度徽章」查看' : `和${f.title}的徽章做好了`);
  });
  // 助理那边有变动（登录、忽略名单、补档进度）：开着页面时最多每秒核对一次。
  let recheck = null;
  ipcRenderer.on('company-assistant:changed', () => { if (isOpen() && !recheck) recheck = setTimeout(() => { recheck = null; void load({ quiet: true }).catch(() => {}); }, 1000); });
  // Hub 回到前台或跨了天：开着页面时立即重取状态以清理桌面换号残留，跨天时重算入口和报告年份。
  window.addEventListener('focus', () => {
    if (isOpen() || (lastDay && lastDay !== new Date().toDateString())) void load({ quiet: true }).catch(() => {});
    if (isOpen() && st?.imports?.auth && Date.now() - scanAt > 15000) { scanAt = Date.now(); void call('scan').catch(() => {}); }
  });
  nav(); void load().catch(() => {});
  return { open, close, isOpen };
}
module.exports = { createAnnualBadgesPage, cliStrip, tilesOf, toTa, selfTiles, peak, known };
