'use strict';
// 公司版「考勤」页（2026-11-07）：读自己的打卡记录（core/company-attendance/），算加班、80 小时红线和年度统计。
// 首屏只放关键数：本月净加班大数字 + 到 80 小时红线的进度、平均离开时间、折算日均工时、守住红线每天最晚几点走、本月每天的小卡片，
// 下面是年度统计；明细（时间轴 / 账本）点卡片或「查看打卡明细」从右侧抽屉打开。
// 写法同论坛页：盖在主区域上的一层，点左侧其他按钮自动关闭；默认关闭，由可选功能开关（optional-feature-gate）开启。
// 2026-12-08 起分「本月 · 日历 · 年度」三个页签，每页一屏放下；「加班怎么算」收进 ⓘ 悬停；明细抽屉和设置里可导出 CSV。
const A = require('../core/attendance-calc');
const C = require('./attendance-calendar-view');
const F = require('../core/attendance-fun');
const M = require('../core/calendar-marks');
// 分享卡是另一个模块（renderer/attendance-share-card.js）；没有这个模块时不显示「分享」按钮。
const shareCard = (() => { try { const m = require('./attendance-share-card'); return typeof m?.openShareCard === 'function' ? m : null; } catch { return null; } })();
const TABS = [['month', '本月'], ['calendar', '日历'], ['year', '年度']];
const TAB_KEY = 'hub.attendance.tab';

const KIND = { workday: '', lastSaturday: '月末周六 · 正常上班', weekend: '周末 · 全天算加班', holiday: '节假日 · 全天算加班' };

function viewModel(status, now = new Date()) {
  const holidays = {};
  for (const k of Object.keys(status?.holidays || {})) holidays[k] = true;
  const r = status?.rules || A.rulesFromWorkTime({});
  const opts = { holidays, rules: A.calcRules(r), forms: status?.forms || {} };
  const today = status?.today || A.dateKey(now);
  // 月报、年报自己会排除今天；把今天也交给月报，弹性制才能按今天的上班卡推算几点走。
  // 2026-12-10 双源：hrAll 只含 HR 正式记录，本月首屏的红线、月底预计、守线倒推只用它；
  // all 再补上园区门禁估算（只补 HR 没有的日子），给日历、年度、趣味统计和明细用。
  const hrAll = A.buildDays(status?.records || [], opts);
  const est = status?.hicampus?.days || {};
  const all = Object.keys(est).length ? A.buildDays(A.withEstimates(status?.records || [], est, { before: today }), opts) : hrAll;
  const days = A.completedDays(all, today);
  const ym = today.slice(0, 7);
  const month = A.monthReport(hrAll, ym, today, opts);
  const year = A.yearReport(all, Number(today.slice(0, 4)), today, opts);
  return { all, hrAll, days, today, ym, month, year, opts, work: r };
}

/* 本月首屏的补齐情况（#3168）：考勤页只给最近 8 天，更早的日子靠园区门禁估算，只画在日历和年度里。
 * 返回 { est, blank, fail }：est = 本月有几天是门禁估算；blank = 本月到昨天还有几个工作日什么记录都没有；
 * fail = 读取失败的原因（没失败为空）。登录、域名两类失败页面上另有提示，这里不重复。 */
function monthGap(status, vm) {
  const out = { est: 0, blank: 0, fail: '' };
  if (!status?.records?.length || status.syncing || status.hicampus?.running) return out;
  const have = new Map(vm.all.map(x => [x.date, x]));
  for (let k = vm.ym + '-01'; k < vm.today; k = A.shiftDay(k, 1)) {
    const x = have.get(k);
    if (x?.estimated) out.est += 1;
    else if (!x && !vm.opts.forms[k] && A.isWorkKind(A.dayKind(k, vm.opts))) out.blank += 1;
  }
  // service.capture 会拼上「Edge：」「Hub 窗口：」以及多页尝试的「员工考勤页：」「OD 考勤页：」前缀，先剥掉再识别中断。
  const interrupt = /^(?:(?:员工考勤页|OD 考勤页)：)?(?:(?:Edge|Hub 窗口)：)?(?:已取消|临时页面未能完成操作|登录中心查询失败)$/;
  const reason = e => {
    const head = String(e || '').split('详情：')[0].replace(/[。；\s]+$/, '');
    if (!head) return '原因未知';
    const parts = head.split('；').map(s => s.trim()).filter(Boolean);
    return parts.length && parts.every(s => interrupt.test(s)) ? '读到一半被打断了' : head;
  };
  const hr = status.lastResult, hc = status.hicampus;
  if (hr && !hr.ok) { if (!hr.needsLogin && !hr.dnsFail) out.fail = `上次读取考勤没成功：${reason(hr.error)}`; }
  else if (out.blank && hc?.on && hc.lastResult && !hc.lastResult.ok) out.fail = `本月有 ${out.blank} 个工作日没补上：${hc.lastResult.needsLogin ? '园区门户需要登录 w3' : reason(hc.lastResult.error)}`;
  return out;
}

function createCompanyAttendancePage({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage }) {
  let page = null, status = null, vm = null, timer = null, gate = null, panelOpen = false;
  let drawer = { open: false, ym: '', view: 'time', focus: '' };
  let tab = (() => { try { const t = window.localStorage?.getItem(TAB_KEY); return TABS.some(([k]) => k === t) ? t : 'month'; } catch { return 'month'; } })();
  let calYm = '';           // 日历页正在看的月份（空 = 本月）
  // 日历背景：bgs 是可选的图（主进程给）；下载、保存、失败的状态在 bgPicker 里。
  let bgs = null, bgOpen = false;
  let yearSel = 0;          // 年度页正在看的年份（0 = 今年）
  let exported = null;      // 最近一次导出 { file, n }，在抽屉 / 设置里就地显示结果和「打开所在文件夹」
  // 正在免密登录 / 读取：点下去就记下开始时间，每秒刷新「已用 X 秒」（绝不「没有响应」）。
  let busySince = 0;
  // w3 登录中心（2026-12-06）：开着时登录走右上角那份共享登录，失效细横幅可关闭；关掉后同一次失败不再弹出，新的失败才重新出现。
  let w3 = null, dismissedAt = '';
  const w3On = () => !!w3?.enabled;
  const w3Busy = () => w3?.state === 'logging-in';
  let w3Asked = false;
  let manualRun = null; // 点过「手动登录」的那一次等待（再点就换成新的一次）
  // 「手动登录」：默认浏览器打开 w3 登录页（正在登录就先停掉重开）；不置灰，可反复点。只跟在「登录 w3」和失败过的「测试免密登录」后面。
  const w3ManualBtn = () => '<button type="button" class="att-btn" data-att="w3manual">手动登录</button>';
  let loginTestFailed = false;
  const w3Fail = () => { let t = ''; try { t = require('../core/w3-login/state').reasonText(w3?.reason); } catch { t = ''; } return 'w3 没有登录上' + (t ? '：' + t : '，可点右上角 w3 查看原因'); };
  const elapsed = () => Math.max(0, Math.round((Date.now() - (busySince || Date.parse(status?.lastAttemptAt || '') || Date.now())) / 1000));
  // 每次重画后对一下：在读就走秒（包括打开页面时已经在读），读完或页面关掉就停（审查 P1-5）。
  const ticker = require('./elapsed-ticker').createElapsedTicker({
    active: () => page && !page.hidden && (busySince || status?.syncing),
    tick: () => page.querySelectorAll('[data-att-elapsed]').forEach(x => { x.textContent = `已用 ${elapsed()} 秒`; }),
  });
  // 停在登录页时的提醒（主进程体检 xGate 后给出：没运行 / 没打开 w3 免密登录），按钮就在旁边。
  const loginLabel = () => (status?.lastResult?.edgeUnavailable ? '登录考勤' : '重试免密登录');
  function loginHintHtml(compact) {
    const r = status?.lastResult;
    if (!r || r.ok || !r.needsLogin || status.syncing || busySince) return '';
    if (w3On() && !r.edgeUnavailable) {
      const b = `<button type="button" class="att-btn primary" data-att="w3login"${w3Busy() ? ' disabled aria-busy="true"' : ''}>${w3Busy() ? '正在登录 w3…' : '登录 w3'}</button>${w3ManualBtn()}`;
      if (!compact) return '';
      if (dismissedAt && dismissedAt === r.at) return '';
      const head = status.lastSuccessAt ? `w3 登录已失效，数据停在 ${when(status.lastSuccessAt)}` : 'w3 未登录，考勤没读到';
      return `<div class="att-alert warn att-w3-stale" data-att-w3-stale><b>${esc(head)}</b>登录 w3 后自动重新读取。<div class="att-row">${b}<button type="button" class="att-btn" data-att="dismiss-w3" aria-label="关闭提示" title="关闭提示">×</button></div></div>`;
    }
    // 本机 Edge 用不了（没装、没用过）：「登录」退回 Hub 登录窗口（审查 P1-1），提示照实说。
    if (r.edgeUnavailable) return `<div class="att-alert warn"><b>需要登录考勤</b>本机的 Edge 用不了（没装或没用过），没法免密登录。点「${loginLabel()}」，在弹出的窗口里登录一次，以后自动读取。${compact ? `<div class="att-row"><button type="button" class="att-btn primary" data-att="login">${loginLabel()}</button></div>` : ''}</div>`;
    const text = r.loginHint?.text || '后台 Edge 停在公司登录页，没能免密登录。确认 xGate 里打开了「w3 免密登录」，再点「重试免密登录」。';
    return `<div class="att-alert warn"><b>${esc(r.loginHint?.title || '没能免密登录')}</b>${esc(text)}${compact ? `<div class="att-row"><button type="button" class="att-btn primary" data-att="login">${loginLabel()}</button></div>` : ''}</div>`;
  }
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const h1 = m => A.fmtHours(m);
  const hm = m => A.fmtHm(m);
  // 净加班为负（月初、加班少于每天扣除）时说「少上了」，不写「多上了 −0.6 天」。
  const moreLess = d => (d < 0 ? '少上了' : '多上了');
  // 每天卡片、时间轴都显示当天净加班（已扣每日扣除），和账本「净加班」列、月合计对得上。
  // 以前固定制显示的是扣除前的加班，18:20 走的工作日显示 +0h20，实际净 −0h10，同事以为算错（2026-11-20 反馈「应该是负的」）。
  const signedNet = x => (x.net < 0 ? '' : '+') + hm(x.net);
  const clk = m => (m == null ? '—' : A.fmtClock(m) + (m >= 1440 ? '<sup class="att-next">+1</sup>' : ''));
  const md = k => `${Number(k.slice(5, 7))}/${k.slice(8, 10)}`;
  const when = at => { if (!at) return '—'; const d = new Date(at), t = new Date(); const c = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; return d.toDateString() === t.toDateString() ? '今天 ' + c : `${d.getMonth() + 1}/${d.getDate()} ${c}`; };
  const call = async (channel, payload) => { const r = await ipcRenderer.invoke('company-attendance:' + channel, payload); if (r && r.ok === false) throw new Error(r.error || '操作未完成'); return r; };
  const badge = t => `<i class="att-bd${t === '手' ? ' m' : ''}">${esc(t || '·')}</i>`;

  // 班次一句话：「弹性班次 FLXG · 每天 8 小时 · 休息 12:30–14:00、17:30–18:00 · 必在 09:00–17:30」
  function shiftLine(sh) {
    if (!sh) return '';
    const rests = (sh.rests || []).map(([a, b]) => `${a}–${b}`).join('、');
    return [`${esc(sh.type || '班次')}${sh.code ? ' ' + esc(sh.code) : ''}`, `每天 ${esc(sh.duration)} 小时`, rests ? `休息 ${esc(rests)}` : '', sh.coreStart && sh.coreEnd ? `必在 ${esc(sh.coreStart)}–${esc(sh.coreEnd)}` : ''].filter(Boolean).join(' · ');
  }
  // 公司考勤系统自己的月度数（页面加载时一并读到），放在本月大数字下面对账。
  function companyStatsLine() {
    const st = status?.companyStats?.[vm.ym];
    if (!st) return '';
    const n = v => (v == null ? '—' : String(Math.round(v * 100) / 100));
    return `<div class="att-hero-sub att-sys">公司考勤系统本月：请假 ${n(st.leaveDays)} 天 · 公干 ${n(st.businessTripDays)} 天 · 已批加班 ${n(st.overtimeHours)} 小时 · 欠工时 <b class="${st.oweHours > 0 ? 'red' : ''}">${n(st.oweHours)}</b> 小时</div>`;
  }

  function nav() {
    let btn = document.getElementById('btn-company-attendance');
    if (btn) return btn;
    const anchor = document.getElementById('btn-company-forum') || document.getElementById('btn-company-meeting') || document.getElementById('btn-company-assistant') || document.getElementById('btn-home');
    if (!anchor) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav'; btn.id = 'btn-company-attendance';
    btn.title = '考勤 · 打卡记录、加班统计与 80 小时红线（数据只留本机）'; btn.setAttribute('aria-label', '考勤');
    btn.innerHTML = '<span class="btn-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M9.5 2.5h5M12 2.5V5"/></svg></span><span class="btn-label">考勤</span>';
    anchor.after(btn);
    btn.addEventListener('click', () => { void open(); });
    return btn;
  }

  function build() {
    if (page) return;
    page = document.createElement('section'); page.className = 'company-attendance-page'; page.id = 'company-attendance-page'; page.hidden = true; page.setAttribute('aria-label', '考勤');
    page.innerHTML = `<header class="att-head">
        <div class="att-title"><h1>考勤</h1><span data-slot="info"></span></div>
        <div class="att-tabs" role="tablist" aria-label="考勤页签" data-slot="tabs">${TABS.map(([k, t]) => `<button type="button" role="tab" data-att="tab" data-tab="${k}">${t}</button>`).join('')}</div>
        <div class="att-status" data-slot="status"></div>
        ${shareCard ? '<button type="button" class="att-btn soft" data-att="share" title="生成一张本月考勤卡片，可复制或保存">分享</button>' : ''}
        <button type="button" class="att-btn" data-att="drawer" title="逐日时间轴与账本，可导出 CSV">明细</button>
        <button type="button" class="att-btn" data-att="sync" title="现在打开考勤页读一次最近 8 天">刷新</button>
        <button type="button" class="att-btn" data-att="settings">设置</button>
      </header>
      <div class="att-panel" data-slot="panel" hidden></div>
      <div class="att-scroll"><div class="att-body" data-slot="body"></div></div>
      <div class="att-drawer" data-slot="drawer" hidden></div>`;
    document.body.append(page);
    gate = require('./optional-feature-gate').createFeatureGate({ document, window, id: 'attendance', page, showMessage,
      badgeSlot: b => page.querySelector('.att-head').append(b), onEnabled: () => { void startData(); } });
    page.addEventListener('click', event => {
      const b = event.target.closest('[data-att]');
      if (b) { event.preventDefault(); void action(b.dataset.att, b).catch(e => showMessage?.(e.message)); }
    });
    // 选「按自己设定的时间算」时，把折叠的时间设置展开，免得选了却看不到要填的地方。
    page.addEventListener('change', e => { if (e.target?.dataset?.f === 'modeManual' && e.target.checked) { const d = page.querySelector('[data-att-manual]'); if (d) d.open = true; } });
    page.addEventListener('keydown', e => { if (e.key === 'Escape' && drawer.open) { drawer.open = false; renderDrawer(); } });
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
    if (s.syncing || busySince) return `<span class="att-chip run">${busySince && status.lastResult?.edgeUnavailable ? '登录窗口已打开，登录好会自动读取…' : '正在读取考勤…'} <span data-att-elapsed>已用 ${elapsed()} 秒</span></span>`;
    if (s.lastResult && !s.lastResult.ok) return `<span class="att-chip bad" title="${esc(s.lastResult.error)}">${s.lastResult.needsLogin ? '需要登录' : '上次读取失败'} · ${when(s.lastResult.at)}</span>`;
    if (s.lastSuccessAt) return `<span class="att-chip ok" title="最近一次读取成功 · 累计 ${s.records.length} 天打卡记录">${when(s.lastSuccessAt)}</span>`;
    return '<span class="att-chip">还没读取过</span>';
  }
  function capBar() {
    const m = vm.month, pct = Math.max(0, Math.min(100, m.net / m.cap * 100)), pp = Math.max(0, Math.min(100, m.projected / m.cap * 100));
    return `<div class="att-cap"><div class="att-cap-proj${m.willExceed ? ' over' : ''}" style="width:${pp}%"></div><div class="att-cap-now" style="width:${pct}%"></div><div class="att-cap-line"></div></div>
      <div class="att-cap-legend"><span>已净加班 <b>${h1(m.net)}h</b></span>${m.leftWorkdays ? `<span>月底预计 <b class="${m.willExceed ? 'red' : ''}">≈${Math.round(m.projected / 60)}h</b></span>` : ''}<span class="red">红线 ${Math.round(m.cap / 60)}h</span></div>`;
  }
  function alerts() {
    const m = vm.month, out = [];
    if (m.over) out.push(`<div class="att-alert">本月净加班已到 <b>${h1(m.net)}</b> 小时，超过 80 小时红线 <b>${h1(m.net - m.cap)}</b> 小时，可能会被提示加班过长。</div>`);
    else if (m.willExceed && m.workdays >= 2) out.push(`<div class="att-alert"><b>加班过长预警</b>按当前节奏，本月净加班约 <b>${Math.round(m.projected / 60)}</b> 小时，会超过 80 小时红线。想守住：剩下 ${m.leftWorkdays} 个工作日，每天净加班不超过 <b>${h1(Math.max(0, m.perDayAllowance))}</b> 小时${A.formatLeaveBy(m.leaveBy) ? `，约 <b>${A.formatLeaveBy(m.leaveBy)}</b> 前离开` : ''}，周末不来。</div>`);
    // 有历史数据时空状态页不显示，地址解析失败的提示和改域名的框放在这里。
    if (status.lastResult?.dnsFail && !status.syncing) out.push(`<div class="att-alert warn">${esc(status.lastResult.error)}${domainRow()}</div>`);
    // 员工助手读到的考勤首页摘要（当天的才显示）：待处理考勤异常、月结截止提示。
    const ws = status.weclawSummary;
    if (ws && String(ws.at || '').slice(0, 10) === new Date().toISOString().slice(0, 10) && (ws.anomalies > 0 || ws.deadline)) {
      out.push(`<div class="att-alert warn">${ws.anomalies > 0 ? `考勤系统里有 <b>${ws.anomalies}</b> 条待处理考勤异常，记得去处理。` : ''}${ws.deadline ? esc(ws.deadline) + '。' : ''}</div>`);
    }
    if (status.records.length) { const lh = loginHintHtml(true); if (lh) out.push(lh); }
    if (status.lastResult?.needsLogin && status.lastResult?.weclawHint === 'open' && status.records.length) out.push(`<div class="att-alert warn">${require('./weclaw-hint').hintHtml('data-att', 'att-btn', 'attendance')}</div>`);
    if (status.gapRisk) out.push(`<div class="att-alert warn">已经 ${status.staleDays} 天没读到考勤了。考勤页只保留最近 8 天，再过 ${Math.max(0, 8 - status.staleDays)} 天会出现记录缺口，请点「刷新」或检查登录。</div>`);
    return out.join('');
  }
  // 就地改公司域名：没找到域名、或地址解析不到时显示，填好一键「保存并读取」。
  function domainRow() {
    const cur = status.lastResult?.dnsFail ? status.settings?.domain || '' : '';
    return `<div class="att-row"><span>公司域名</span><input class="att-input" data-f="quickDomain" value="${esc(cur)}" placeholder="你的公司邮箱，例如 name@corp.example"><button type="button" class="att-btn primary" data-att="quick-domain">保存并读取</button></div>`;
  }
  // 门禁估算的说明：误差用本机 HR 与门禁都有的日子算（不够 3 天时用绿区实测数）。
  // 到岗偏差（门禁首卡相对正式打卡）：本机对得上的日子够 3 天用本机中位数，否则用绿区实测 36.5 分钟。
  const estMins = v => String(Math.round(Math.abs(v || 0) * 10) / 10);
  function estBias() {
    const v = status?.hicampus?.calib?.inMedian;
    if (v == null) return '';
    return `<b class="att-est-bias">${v >= 0 ? `（到岗常晚约 ${estMins(v)} 分钟）` : `（到岗常早约 ${estMins(v)} 分钟）`}</b>`;
  }
  function estNote() {
    const c = status?.hicampus?.calib || {};
    const mins = estMins;
    const inTxt = c.inMedian == null ? '' : c.inMedian >= 0 ? `到岗时刻平均比正式打卡晚约 ${mins(c.inMedian)} 分钟` : `到岗时刻平均比正式打卡早约 ${mins(c.inMedian)} 分钟`;
    const outTxt = c.outMedian == null ? '' : c.outMedian >= 0 ? `离开时刻平均晚约 ${mins(c.outMedian)} 分钟` : `离开时刻平均早约 ${mins(c.outMedian)} 分钟`;
    const basis = c.probe ? `按 ${c.n} 天实测对照` : `按本机 ${c.n} 天对照`;
    return `<span class="att-info att-est-info" tabindex="0" role="button" aria-label="门禁估算怎么来的"><i aria-hidden="true">i</i><span class="att-pop" role="tooltip"><b>门禁估算怎么来的</b><ul>
      <li>考勤页只给最近 8 天；更早、本机又没有记录的日子，用园区门禁的进出记录估算：取当天最早、最晚一次刷卡。</li>
      <li>和正式打卡比，${[inTxt, outTxt].filter(Boolean).join('，')}（${basis}），个别天差得更多；也不含请假、公干等单据。</li>
      <li>只用来补齐日历、年度热力图和趣味统计；不计入 80 小时红线，也不触发任何提醒。考勤页有正式记录的日子一律以正式记录为准。</li></ul></span></span>`;
  }
  // 本月首屏：今天考勤页还没有记录时，用园区门禁的今日首卡推算几点满工时（考勤页出了今天的正式记录后自动换掉）。
  function todayHtml() {
    const t = status?.hicampus?.today;
    if (!t || t.date !== vm.today) return '';
    const h = t.need % 60 ? (t.need / 60).toFixed(1) : String(t.need / 60);
    const at = t.fullAt == null ? '' : t.fullAt >= 1440 ? '次日 ' + A.fmtClock(t.fullAt) : A.fmtClock(t.fullAt);
    const v = status?.hicampus?.calib?.inMedian;
    const bias = v == null ? '' : `<span class="bias">${v >= 0 ? `门禁首卡通常比正式到岗晚约 ${estMins(v)} 分钟` : `门禁首卡通常比正式到岗早约 ${estMins(v)} 分钟`}</span>`;
    const last = t.last != null ? `<span>最近一次刷卡 ${clk(t.last)}</span>` : '';
    const sub = [bias, last].filter(Boolean).join('<span class="sep">·</span>');
    return `<div class="att-today" title="考勤页还没有今天的记录，先按园区门禁的今日首次刷卡推算；正式记录出来后自动以它为准"><div class="att-today-main"><span>今日 <b>${A.fmtClock(t.arrive)}</b> 门禁首卡</span><span class="sep">·</span><span>${at ? `预计 <b>${at}</b> 满 ${h} 小时` : `${A.fmtClock(vm.work.workTo)} 后不计，今天满不了 ${h} 小时`}</span></div>${sub ? `<div class="att-today-sub">${sub}</div>` : ''}</div>`;
  }
  function kpi(label, value, unit, note, cls = '') { return `<div class="att-kpi"><div class="l">${label}</div><div class="v ${cls}">${value}<small>${unit}</small></div><div class="n">${note}</div></div>`; }
  // 本月每天：固定 8 列；行高随可用高度自适应（64–110px），行数少时整体在卡内居中，不挤在上面。
  function strip(list) {
    const rows = Math.max(1, Math.ceil(list.length / 8));
    const cols = rows === 1 ? Math.max(4, list.length) : 8;
    return `<div class="att-strip-wrap"><div class="att-strip${rows <= 2 ? ' big' : ''}" style="grid-template-columns:repeat(${cols},minmax(0,1fr));grid-template-rows:repeat(${rows},minmax(var(--att-row-min,64px),1fr));${rows <= 2 ? 'height' : 'max-height'}:${rows * 110 + (rows - 1) * 8}px">${list.slice().reverse().map(x => `<button type="button" class="att-day${A.isWorkKind(x.kind) ? '' : ' rest'}" data-att="day" data-date="${x.date}">
      <span class="t">${md(x.date)} 周${x.weekdayName}</span><span class="v">${x.flex && x.singlePunch ? '缺卡' : signedNet(x)}</span><span class="m">${clk(x.arrive)}–${clk(x.leave)}</span>${x.leave >= 1320 ? '<i class="dot"></i>' : ''}</button>`).join('')}</div></div>`;
  }
  // 年度页：卡 1 = 全年总览 + 逐月柱图 + 全年热力图；卡 2 = 4 格年度洞察。
  function yearsWithData() { return [...new Set([...vm.days.map(x => Number(x.date.slice(0, 4))), Number(vm.today.slice(0, 4))])].sort((a, b) => a - b); }
  function yearHtml() {
    const years = yearsWithData();
    const yr = years.includes(yearSel) ? yearSel : Number(vm.today.slice(0, 4));
    const y = yr === vm.year.year ? vm.year : A.yearReport(vm.all, yr, vm.today, vm.opts);
    const cap = 80 * 60, max = Math.max(cap * 1.25, ...y.months.filter(m => m.hasData).map(m => m.net));
    const W = 820, H = 168, T = 18, B = 24, bw = W / 12;
    const Y = v => T + (1 - Math.max(0, v) / max) * (H - T - B);
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${y.year} 年逐月净加班"><line x1="0" x2="${W}" y1="${H - B}" y2="${H - B}" class="ax"/>`;
    svg += `<line x1="0" x2="${W}" y1="${Y(cap)}" y2="${Y(cap)}" class="capline"/><text x="${W - 4}" y="${Y(cap) - 5}" text-anchor="end" class="captext">80 小时红线</text>`;
    y.months.forEach((m, i) => {
      const x = i * bw + bw * 0.27, w = bw * 0.46;
      if (m.hasData) {
        const hgt = H - B - Y(m.net);
        svg += `<g class="bar${m.over ? ' over' : ''}${m.ym === vm.ym ? ' cur' : ''}${m.estDays ? ' est' : ''}" data-att="month" data-ym="${m.ym}">${m.estDays ? `<title>${m.month} 月含 ${m.estDays} 天门禁估算</title>` : ''}<rect x="${x}" y="${Y(m.net)}" width="${w}" height="${Math.max(hgt, 1)}" rx="4"/><text x="${x + w / 2}" y="${Y(m.net) - 5}" text-anchor="middle" class="val">${h1(m.net)}</text></g>`;
      }
      svg += `<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle" class="lab${m.hasData ? '' : ' nodata'}">${m.month} 月</text>`;
    });
    svg += '</svg>';
    let f = null;
    try { f = F.yearHighlights(vm.days, y.year, vm.today, vm.opts); } catch { f = null; }
    const i = years.indexOf(yr);
    const nav = `<span class="att-month"><button type="button" data-att="year-prev" ${i <= 0 ? 'disabled' : ''} aria-label="上一年">‹</button><b>${y.year}</b><button type="button" data-att="year-next" ${i >= years.length - 1 ? 'disabled' : ''} aria-label="下一年">›</button></span>`;
    const tag = f?.tag?.title ? `<span class="att-tagpill" title="${esc(f.tag.desc || '')}">${esc(f.tag.title)}</span><div class="att-tagdesc">${esc(f.tag.desc || '')}</div>` : '';
    const card1 = `<section class="att-card att-year">
      <div class="att-card-head"><h2>${y.year} 年<small>从 ${y.firstDate ? md(y.firstDate) : '—'} 开始记录 · 点柱子看当月明细</small></h2>${y.estimatedDays ? `<span class="att-est">含 ${y.estimatedDays} 天门禁估算${estBias()}${estNote()}</span>` : ''}${nav}<button type="button" class="att-btn att-btn-s" data-att="export" data-scope="year" data-year="${y.year}">导出全年 CSV</button></div>
      <div class="att-year-top"><div class="att-year-big"><div class="l">全年净加班</div><div class="v">${h1(y.net)}<small>小时</small></div>
        <div class="n">${moreLess(y.equivalentDays)} ${Math.abs(y.equivalentDays).toFixed(1)} 天班 · 在岗 ${h1(y.span)} 小时<br>超 80 小时红线 <b class="${y.overMonths ? 'red' : ''}">${y.overMonths}</b> 个月</div>${tag}</div>
        <div class="att-year-chart">${svg}</div></div>
      <div class="att-sep"></div>${heatHtml(y.year)}</section>`;
    return card1 + funHtml(f);
  }
  // 年度打卡热力图：52 周 × 7 天，一种强调色的深浅 = 当天净加班多少；今天以后的格子只描边。
  function heatHtml(year) {
    let cells = [];
    try { cells = F.yearHeatmap(vm.days, year, { ...vm.opts, todayKey: vm.today }) || []; } catch { cells = []; }
    const cols = C.heatWeeks(cells);
    const estSet = new Set(vm.days.filter(x => x.estimated).map(x => x.date));
    const S = 14, G = 4, L = 22, TOP = 16, step = S + G;
    const W = L + cols.length * step - G, H = TOP + 7 * step - G;
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${year} 年每天打卡热力图">`;
    [[0, '一'], [2, '三'], [4, '五'], [6, '日']].forEach(([r, t]) => { svg += `<text x="0" y="${TOP + r * step + S - 3}" class="wk">${t}</text>`; });
    let lastMonth = -1;
    cols.forEach((col, i) => {
      const firstReal = col.find(Boolean);
      const mon = firstReal ? Number(firstReal.date.slice(5, 7)) : -1;
      if (firstReal && mon !== lastMonth && Number(firstReal.date.slice(8)) <= 7) { svg += `<text x="${L + i * step}" y="10" class="mo">${mon} 月</text>`; lastMonth = mon; }
      col.forEach((x, r) => {
        if (!x) return;
        const future = x.date >= vm.today;
        const tip = `${md(x.date)}${x.net != null && !future ? ` · 净加班 ${x.net < 0 ? '' : '+'}${hm(x.net)}` : future ? '' : ' · 没有记录'}${estSet.has(x.date) ? ' · 门禁估算' : ''}`;
        svg += `<rect x="${L + i * step}" y="${TOP + r * step}" width="${S}" height="${S}" rx="3" class="hc l${future ? 'f' : Math.max(0, Math.min(4, x.level | 0))}${x.date === vm.today ? ' td' : ''}"><title>${tip}</title></rect>`;
      });
    });
    svg += '</svg>';
    const legend = `<span class="att-legend heat">少${[0, 1, 2, 3, 4].map(l => `<i class="l${l}"></i>`).join('')}多</span>`;
    return `<div class="att-heat"><div class="att-heat-head"><b>全年热力图</b><small>颜色越深，当天净加班越多 · 悬停看当天</small>${legend}</div>${svg}</div>`;
  }
  // 年度洞察：4 格对称——年度之最、准点连击、周几最拼、下班分布。
  function funHtml(f) {
    if (!f) return '';
    const wk = n => (String(n || '').startsWith('周') ? n : '周' + n);
    const st = C.streakDays(f.onTimeStreak);
    const hist = f.leaveHistogram || [];
    const peak = Math.max(1, ...hist.map(x => x.count));
    const hr = h => (h >= 24 ? `次日${h - 24} 点` : `${h} 点`);
    const bars = hist.length ? `<span class="att-mini">${hist.map(x => `<i class="${x.count === peak ? 'pk' : ''}" style="height:${Math.max(3, Math.round(x.count / peak * 40))}px" title="${hr(x.hour)}多离开 ${x.count} 天"></i>`).join('')}</span><span class="n">多数在 ${hr(hist.find(x => x.count === peak).hour)}多离开</span>` : '<span class="n">工作日记录还不够</span>';
    const tiles = [
      `<div class="att-fun-tile"><span class="l">年度之最</span><b>${f.earliest ? clk(f.earliest.arrive) : '—'}<small>最早到</small> ${f.latest ? clk(f.latest.leave) : '—'}<small>最晚走</small></b><span class="n">${f.earliest ? md(f.earliest.date) : '—'} 到得最早 · ${f.latest ? md(f.latest.date) : '—'} 走得最晚</span></div>`,
      `<div class="att-fun-tile"><span class="l">准点连击</span><b>${st ?? '—'}<small>天</small></b><span class="n">最长连续几个工作日 22 点前离开</span></div>`,
      `<div class="att-fun-tile"><span class="l">周几最拼</span><b>${f.busiestWeekday ? esc(wk(f.busiestWeekday.name)) : '—'}</b><span class="n">${f.busiestWeekday ? `平均 ${clk(f.busiestWeekday.avgLeave)} 离开` : '每个工作日至少两天记录才比较'}</span></div>`,
      `<div class="att-fun-tile"><span class="l">下班分布</span>${bars}</div>`,
    ];
    return `<section class="att-card att-fun">${tiles.join('')}</section>`;
  }
  // 选的那张还没下载或文件被清掉时先用默认图，不留白。
  function bgSrc() {
    const id = status.settings?.calendarBg;
    if (!bgs || !id || id === 'none') return '';
    const src = bgs.find(x => x.id === id)?.src || bgs[0]?.src || '';
    // 样式变量里的相对地址会按样式表位置解析，先换成绝对地址；单引号要转义，否则会截断 url('…')。
    return src && new URL(src, document.baseURI).href.replace(/'/g, '%27');
  }
  function bgPanelHtml() {
    if (!bgOpen || !bgs) return '';
    const cur = status.settings?.calendarBg, bgJob = bgPicker.job();
    const one = (id, name, inner, note) => `<button type="button" class="att-bg-item${cur === id ? ' on' : ''}" data-att="bg-pick" data-id="${id}" aria-pressed="${cur === id}">${inner}<span>${esc(name)}</span>${note ? `<em>${note}</em>` : ''}</button>`;
    const items = bgs.map(x => one(x.id, x.name, `<img src="${esc(x.thumb)}" alt="" loading="lazy">`, bgJob?.id === x.id && !bgJob.error ? `下载中 ${bgJob.pct}%` : x.src ? '' : '下载'));
    const foot = bgJob?.error ? `<div class="att-bg-foot"><span class="red">没换成：${esc(bgJob.error)}</span><button type="button" class="att-btn att-btn-s" data-att="bg-pick" data-id="${bgJob.id}">重试</button></div>`
      : bgJob && bgJob.pct < 100 ? `<div class="att-bg-foot"><span data-att-bg-prog>正在从公司内源下载 ${bgJob.pct}%</span><button type="button" class="att-btn att-btn-s" data-att="bg-cancel">取消</button></div>` : '';
    return `<div class="att-bg-panel" role="dialog" aria-label="日历背景"><div class="att-bg-list">${one('none', '无', '<i class="blank"></i>', '')}${items.join('')}</div>${foot}</div>`;
  }
  function renderBg() { if (page && !page.hidden && status) render(); }
  async function loadBgs() { try { const r = await ipcRenderer.invoke('company-attendance:bg-list'); if (Array.isArray(r)) bgs = r; } catch { /* 没有背景也能用日历 */ } }
  const bgPicker = require('./attendance-background-picker').createBackgroundPicker({
    isReady: id => id === 'none' || !!bgs?.find(x => x.id === id)?.src,
    get: id => ipcRenderer.invoke('company-attendance:bg-get', { id }), cancel: () => call('bg-cancel').catch(() => {}),
    reload: loadBgs, save: async id => { await call('set-settings', { calendarBg: id }); status = await call('status'); }, onChange: renderBg,
  });
  // 日历页：周一开头的月历，每格最多 3 行——日号与 1 个角标、净加班、到–走时刻；加班多少用同一种蓝的 3 档浅阶，周末加班用浅琥珀。
  function calendarHtml() {
    const range = C.monthRange(vm.days, vm.today);
    // 节假日标注（默认开）：开着时可以往后翻到放假安排已公布的月份，提前看假期；关掉就和以前完全一样。
    const marksOn = status.settings?.calendarMarks !== false;
    if (marksOn && M.lastMonth() > range.max) range.max = M.lastMonth();
    if (calYm > range.max) calYm = '';   // 停在以后的月份时关掉了标注：回到本月
    const ym = calYm || vm.ym;
    const weeks = C.monthGrid(ym, vm.all, vm.opts, vm.today);
    const list = vm.days.filter(x => x.date.slice(0, 7) === ym), sum = A.summarize(list);
    const estN = list.filter(x => x.estimated).length;
    const cell = x => {
      const has = !!(x.rec && !x.future && x.inMonth);
      const cn = marksOn && x.inMonth ? M.marksOf(x.date) : null, dm = C.dayMark(x, cn), cnOff = !!cn?.off && dm === '休';
      const tone = !x.inMonth ? 'out' : has && x.rest && x.net > 0 ? 'restot' : has ? 'c' + C.calLevel(x.net) : '';
      const cls = ['att-cell', tone, x.inMonth && x.rec && x.rec.leave >= 1320 && !x.future ? 'haslate' : '', x.rest || cnOff ? 'rest' : '', x.today ? 'today' : '', x.future ? 'future' : '', has ? 'has' : 'none', x.missing ? 'miss' : ''].filter(Boolean).join(' ');
      const est = has && !!x.rec.estimated;
      const mk = x.inMonth ? x.forms[0] || dm || (est ? '估' : '') : '';
      const late = has && x.rec.leave >= 1320;
      const marks = mk ? `<span class="mk"><i class="${mk === '休' ? (cnOff ? 'h off' : 'h') : mk === '班' ? 'w' : mk === '估' ? 'e' : 'f'}">${mk}</i></span>` : '';
      // 日号右边最多写一个名字，同一天的其他名字和放假、调休说明在悬停里。
      const l0 = cn?.labels[0];
      const fest = l0 ? `<span class="fest${l0.type === 'term' ? ' term' : ''}">${l0.name}</span>` : '';
      const tip = cn ? [...cn.labels.map(l => l.name), cn.off ? `${cn.off}放假${dm === '班' ? '（公司月末周六上班）' : ''}` : '', cn.work ? `${cn.work}上班` : ''].filter(Boolean).join(' · ') : '';
      const head = `<span class="d"><span class="dn">${x.day}</span>${fest}</span>${marks}${late ? '<i class="late" title="22 点后离开"></i>' : ''}`;
      if (!has) return `<div class="${cls}"${x.today || tip ? ` title="${[x.today ? '今天' : '', tip].filter(Boolean).join(' · ')}"` : ''}>${head}</div>`;
      const r = x.rec;
      return `<button type="button" class="${cls}${est ? ' est' : ''}" data-att="day" data-date="${x.date}" title="${md(x.date)} 周${r.weekdayName}${tip ? ' · ' + tip : ''}${est ? ' · 门禁估算' : ''} · 点开看明细">${head}
        <span class="nv">${x.missing ? '缺卡' : signedNet(r)}</span><span class="tm">${clk(r.arrive)}–${clk(r.leave)}</span></button>`;
    };
    const legend = `<span class="att-legend">少${[0, 1, 2, 3].map(l => `<i class="c${l}"></i>`).join('')}多<i class="restot" title="周末 / 假日加班"></i>周末</span>`;
    const bgUrl = bgSrc();
    return `<section class="att-card att-cal${bgUrl ? ' bg' : ''}"${bgUrl ? ` style="--att-bg:url('${esc(bgUrl)}')"` : ''}>${bgPanelHtml()}
      <div class="att-cal-head"><span class="att-month"><button type="button" data-att="cal-prev" ${ym <= range.min ? 'disabled' : ''} aria-label="上个月">‹</button><b>${ym.slice(0, 4)} 年 ${Number(ym.slice(5))} 月</b><button type="button" data-att="cal-next" ${ym >= range.max ? 'disabled' : ''} aria-label="下个月">›</button></span>
        <button type="button" class="att-btn att-btn-s" data-att="cal-today" ${ym === vm.ym ? 'disabled' : ''}>今天</button>
        <span class="att-cal-sum">${list.length ? `净加班 <b>${h1(sum.net)}</b> 小时 · 出勤 ${sum.workdays} 天${sum.restDays ? ` · 周末/假日 ${sum.restDays} 天` : ''}${sum.late22 ? ` · ${sum.late22} 天 22 点后` : ''}` : ym > vm.ym ? '' : '这个月没有打卡记录'}</span>${estN ? `<span class="att-est">含 ${estN} 天门禁估算${estBias()}${estNote()}</span>` : ''}${legend}
        ${bgs ? `<button type="button" class="att-btn att-btn-s" data-att="bg" aria-expanded="${bgOpen}">背景</button>` : ''}
        <button type="button" class="att-btn att-btn-s" data-att="export" data-scope="month" data-ym="${ym}" ${list.length ? '' : 'disabled'}>导出</button></div>
      <div class="att-cal-grid" style="grid-template-rows:26px repeat(${weeks.length},minmax(0,1fr))">${C.WEEK_HEAD.map((w, i) => `<div class="att-cal-wk${i >= 5 ? ' rest' : ''}">周${w}</div>`).join('')}${weeks.flat().map(cell).join('')}</div></section>`;
  }
  function rulesHtml() {
    const w = vm.work, t = w.workTime;
    if (w.company) {
      const rests = (Array.isArray(status.shift?.rests) && status.shift.rests.length
        ? status.shift.rests.map(([a, b]) => `${a}–${b}`)
        : (w.restBreaks || []).map(([a, b]) => `${A.fmtClock(a)}–${A.fmtClock(b)}`)).join('、');
      return `<span class="att-info att-rules" tabindex="0" role="button" aria-label="加班怎么算（按公司班次，和公司考勤系统同一算法）"><i aria-hidden="true">i</i><span class="att-pop" role="tooltip"><b>加班怎么算（按公司班次，和公司考勤系统同一算法）</b><p class="att-pop-lead">数据只留在这台电脑，不上传。</p><ul>
      <li>班次自动读取：${shiftLine(status.shift)}。在「设置」里可以改成自己设定的时间。</li>
      <li>工作日：首次到末次打卡的时长${w.workFrom != null ? `（从首次打卡算起，早于班次开始 ${A.fmtClock(w.workFrom)} 的部分不计）` : ''}${w.workTo != null ? `，下班后 ${t.pmEnd}–${t.eveningFrom} 和 ${A.fmtClock(w.workTo)} 以后不计（设置里的「下班后加班时段」）` : ''}，扣掉班次休息段 ${rests || '—'}，再减每天 ${w.flexSettings.dailyHours} 小时，多出是加班、不足为负。</li>
      <li>请假、公干按单据计入：按时段请的，那段算在岗；整天的单据当天按满 ${w.flexSettings.dailyHours} 小时算。只有一次打卡又没有单据的日子标「缺卡」，不计不扣。</li>
      <li>周末、节假日在岗都算加班${w.workFrom != null ? `（早于 ${A.fmtClock(w.workFrom)} 不计${w.workTo != null ? `，${t.pmEnd}–${t.eveningFrom} 与 ${A.fmtClock(w.workTo)} 以后不计` : ''}）` : ''}，同样扣班次休息段；月末周六是正常上班日。一天从 05:00 算起。统计只到昨天。</li>
      <li>大数字旁的「对账」里是公司考勤系统本月给出的请假、公干、已批加班和欠工时，可以拿来核对。</li></ul></span></span>`;
    }
    if (w.flex) {
      const f = w.flexSettings;
      return `<span class="att-info att-rules" tabindex="0" role="button" aria-label="加班怎么算（弹性工作制）"><i aria-hidden="true">i</i><span class="att-pop" role="tooltip"><b>加班怎么算（弹性工作制）</b><p class="att-pop-lead">数据只留在这台电脑，不上传。</p><ul>
      <li>工作日不看几点到几点：当天在岗时长，扣掉午休 ${t.amEnd}–${t.pmStart}${f.dinnerBreak ? `、晚饭 ${t.pmEnd}–${t.eveningFrom}` : ''}，再减规定 ${f.dailyHours} 小时，就是当天净加班（不足为负）。</li>
      <li>弹性制必在时段 ${f.coreStart}–${f.coreEnd}：晚于开始才到、早于结束就走的工作日会标出来，只做提醒，不另扣时间。</li>
      <li>当天只有一次打卡时算不出在岗时长，标「缺卡」，不计加班也不扣。</li>
      <li>周末、节假日在岗都算加班，扣掉午休 ${t.amEnd}–${t.pmStart} 和晚饭 ${t.pmEnd}–${t.eveningFrom}（和公司考勤系统一致）；月末周六是正常上班日，和工作日一样算。一天从 05:00 算起。</li>
      <li>统计只到昨天；「守住 80 小时」按今天的上班卡（没有就按本月平均到岗）推算几点走。可在「考勤设置」里关掉弹性制。</li></ul></span></span>`;
    }
    const owe = w.owePerWorkday ? `规定每天 8 小时，每个出勤工作日扣 ${h1(w.owePerWorkday)} 小时，按月统计` : '已满 8 小时，工作日不扣';
    return `<span class="att-info att-rules" tabindex="0" role="button" aria-label="加班怎么算"><i aria-hidden="true">i</i><span class="att-pop" role="tooltip"><b>加班怎么算</b><p class="att-pop-lead">数据只留在这台电脑，不上传。</p><ul>
      <li>核心工作时间 ${t.amStart}–${t.amEnd}、${t.pmStart}–${t.pmEnd}，共 ${h1(w.ratedMinutes)} 小时；${owe}。可在「考勤设置」里改成你自己的时间。</li>
      <li>工作日 ${t.amStart} 前和 ${t.eveningFrom} 后算加班；一天从 05:00 算起，凌晨 05:00 前的打卡算前一天。</li>
      <li>周末、节假日在岗都算加班，扣掉午休 ${t.amEnd}–${t.pmStart} 和晚饭 ${t.pmEnd}–${t.eveningFrom}（和公司考勤系统一致）；月末周六是正常上班日，和工作日一样算。节假日以考勤系统的假期日历为准。</li>
      <li>统计只到昨天，今天的打卡留待次日结算，不参与工时、加班、扣除及平均值；剩余工作日包含今天。</li>
      <li>只算有打卡的时段：同一天离开后又回来，中间不算。考勤页只给最近 8 天，Hub 每天读一次并按日期拼起来。</li></ul></span></span>`;
  }
  function bodyHtml() {
    if (!status.records.length) {
      return `<div class="att-empty"><h2>还没有考勤数据</h2><p>${busySince && status.lastResult?.edgeUnavailable ? `登录窗口已打开：在窗口里登录好会自动关掉并读取考勤。<span data-att-elapsed>已用 ${elapsed()} 秒</span>` : status.syncing || busySince ? `正在用 Edge 免密打开考勤页读取最近 8 天，通常十几秒，最长约 5 分钟。<span data-att-elapsed>已用 ${elapsed()} 秒</span>` : status.lastResult?.needsLogin ? '' : esc(status.lastResult?.error || '开启后每天会在后台读一次；也可以现在就读。')}</p>
        ${loginHintHtml(false)}
        ${(status.lastResult?.needsDomain && !status.settings?.domain) || status.lastResult?.dnsFail ? domainRow() : ''}
        ${status.lastResult?.triedPages || (status.lastResult && !status.lastResult.ok && status.settings?.page && status.settings.page !== 'auto') ? `<div class="att-row"><span>考勤页</span>${pageSelect(status.settings?.page, 'quickPage')}<button type="button" class="att-btn primary" data-att="quick-page">保存并读取</button></div>` : ''}
        ${status.lastResult?.needsLogin && status.lastResult?.weclawHint === 'open' ? require('./weclaw-hint').hintHtml('data-att', 'att-btn', 'attendance') : ''}
        <div class="att-row">${status.lastResult?.needsLogin && w3On() && !status.lastResult?.edgeUnavailable ? `<button type="button" class="att-btn primary" data-att="w3login"${w3Busy() ? ' disabled aria-busy="true"' : ''}>${w3Busy() ? '正在登录 w3…' : '登录 w3'}</button>${w3ManualBtn()}` : status.lastResult?.needsLogin ? `<button type="button" class="att-btn primary" data-att="login"${status.syncing || busySince ? ' disabled aria-busy="true"' : ''}>${status.syncing || busySince ? '登录中…' : loginLabel()}</button>` + require('./launch-field-hint').iconHintHtml(require('./credential-hints').attendanceLogin()) : `<button type="button" class="att-btn primary" data-att="sync"${status.syncing || busySince ? ' disabled aria-busy="true"' : ''}>${status.syncing || busySince ? '读取中…' : '现在读取'}</button>`}</div></div>`;
    }
    if (tab === 'calendar') return calendarHtml();
    if (tab === 'year') return yearHtml();
    const m = vm.month, gap = monthGap(status, vm);
    const formula = vm.work.company ? `按公司班次${vm.work.shiftCode ? ' ' + esc(vm.work.shiftCode) : ''}：多出 ${h1(m.gross)} − 不足 ${h1(m.owe)}（${m.workdays} 个工作日，每天 ${vm.work.flexSettings.dailyHours} 小时）${m.formDays ? `；${m.formDays} 天请假/公干已计入` : ''}${m.singlePunchDays ? `；${m.singlePunchDays} 天缺卡未计` : ''}`
      : vm.work.flex ? `弹性制：多出 ${h1(m.gross)} − 不足 ${h1(m.owe)}（${m.workdays} 个工作日，每天规定 ${vm.work.flexSettings.dailyHours} 小时）${m.coreMiss ? `；${m.coreMiss} 天没覆盖弹性制必在时段` : ''}${m.singlePunchDays ? `；${m.singlePunchDays} 天缺卡未计` : ''}`
      : `加班 ${h1(m.gross)} − 扣除 ${h1(m.owe)}（${m.workdays} 个工作日 × ${h1(vm.work.owePerWorkday)}）`;
    const st = status?.companyStats?.[vm.ym];
    const shortLine = [vm.work.company ? `${esc(status.shift?.type || '公司班次')}${vm.work.shiftCode ? ' ' + esc(vm.work.shiftCode) : ''}` : vm.work.flex ? '弹性工作制' : '标准工时制', m.formDays ? `${m.formDays} 天单据已计` : '', m.singlePunchDays ? `${m.singlePunchDays} 天缺卡未计` : '', `本月 ${m.monthWorkdays} 个工作日`].filter(Boolean).join(' · ');
    const recon = `<span class="att-info att-recon" tabindex="0" role="button" aria-label="对账">对账<i aria-hidden="true">i</i><span class="att-pop" role="tooltip"><b>这个数怎么来的</b><ul><li>${formula}，本月 ${m.monthWorkdays} 个工作日。</li>${st ? `<li>${companyStatsLine().replace(/<\/?div[^>]*>/g, '')}</li>` : ''}</ul></span></span>`;
    const owe = st && st.oweHours > 0 ? `<span class="red">欠工时 ${Math.round(st.oweHours * 100) / 100} 小时</span>` : '';
    // 两张卡按剩余高度分配：天数少（≤2 行）时每天的格子用最大高度、其余高度给总览；满月时每天的格子按剩余高度自适应。
    const rows = Math.max(1, Math.ceil(m.days.length / 8));
    const hero = `<section class="att-card att-hero" >
      <div class="att-hero-top"><div class="att-hero-num"><div class="l">${Number(vm.ym.slice(5))} 月净加班 · 统计至昨日</div>
        <div class="v">${h1(m.net)}<small>小时</small></div><div class="n">相当于${moreLess(m.equivalentDays)} <b>${Math.abs(m.equivalentDays).toFixed(1)}</b> 天班</div>${todayHtml()}</div>
        <div class="att-hero-cap">${capBar()}<div class="att-hero-sub">${shortLine} · ${recon}${owe ? ' · ' + owe : ''}</div></div></div>
      <div class="att-kpis">${
      kpi('平均离开', m.avgLeave != null ? A.fmtClock(m.avgLeave) : '—', '', m.avgLeave != null ? vm.work.flex ? `平均 ${A.fmtClock(m.avgArrive)} 到 · ${m.late22} 天过了 22 点` : `比 ${vm.work.workTime.eveningFrom} 晚 ${hm(Math.max(0, m.avgLeave - vm.work.pmStart))} · ${m.late22} 天过了 22 点` : '本月还没有工作日记录')}${
      kpi('折算日均工时', h1(m.convertedDaily), '小时', `规定 ${vm.work.flex ? vm.work.flexSettings.dailyHours : 8} 小时 + 日均净加班 ${h1(m.avgNetPerWorkday)}`)}${
      m.leftWorkdays && m.workdayCapped
        ? kpi('守住 80 小时', '工作日不会超', '', `剩 ${m.leftWorkdays} 个工作日 · ${A.fmtClock(vm.work.workTo)} 后不计 · 周末别来`)
        : m.leftWorkdays && m.willExceed && m.leaveBy != null && !A.formatLeaveBy(m.leaveBy)
        ? kpi('离红线还剩', h1(m.budget), '小时', `剩 ${m.leftWorkdays} 个工作日 · 每天净加班 ≤ ${h1(m.perDayAllowance)}h`, 'red')
        : m.leftWorkdays && (m.perDayAllowance >= 14 * 60 || (m.leaveBy != null && !A.formatLeaveBy(m.leaveBy)))
        ? kpi('守住 80 小时', '基本不会超', '', `剩 ${m.leftWorkdays} 个工作日 · 还能净加班 ${h1(m.budget)}h`)
        : m.leftWorkdays && m.leaveBy != null && m.perDayAllowance >= 0
        ? kpi('守住 80 小时', A.formatLeaveBy(m.leaveBy), '前离开', `剩 ${m.leftWorkdays} 个工作日 · 每天净加班 ≤ ${h1(m.perDayAllowance)}h`, m.willExceed ? 'red' : '')
        : kpi('离红线还剩', h1(Math.max(0, m.budget)), '小时', m.over ? '本月已超过红线' : '本月工作日已过完', m.over ? 'red' : '')}</div></section>`;
    const days = m.days.length ? `<section class="att-card att-days${rows <= 2 ? ' few' : ''}"><div class="att-card-head"><h2>本月每天<small>${m.days.length} 天${gap.est ? ` · 更早的 ${gap.est} 天按门禁估算，在日历里看` : ''}</small></h2><span class="att-keys"><i class="dot"></i>22 点后离开<i class="txt">周末</i>周末或节假日</span><button type="button" class="att-link" data-att="tab" data-tab="calendar">日历 ›</button></div>${strip(m.days)}</section>` : '';
    const gapHtml = gap.fail ? `<div class="att-alert warn" data-att-gap><span>${esc(gap.fail)}。</span><button type="button" class="att-btn" data-att="sync">重新读取</button></div>` : '';
    return alerts() + gapHtml + hero + days;
  }

  // 周末、节假日的一段在岗：午休、晚饭不算加班，画成普通在岗（蓝），其余画成加班（橙）。
  function restParts(a, b, breaks = []) {
    const out = []; let t = a;
    for (const [p, q] of breaks.slice().sort((x, y) => x[0] - y[0])) {
      if (q <= t || p >= b) continue;
      if (p > t) out.push([t, p, 1]);
      out.push([Math.max(t, p), Math.min(b, q), 0]); t = Math.min(b, q);
    }
    if (t < b) out.push([t, b, 1]);
    return out;
  }
  function timelineHtml(list) {
    const X = v => ((v - 300) / 1440 * 100).toFixed(2) + '%', W = v => (v / 1440 * 100).toFixed(2) + '%';
    let h = `<div class="att-tl"><div></div><div class="ax">${[[5, 300], [9, 540], [13, 780], [18, 1080], [22, 1320], ['次日 2', 1560]].map(([t, v]) => `<span style="left:${X(v)}">${t}</span>`).join('')}</div><div class="r">加班</div><div></div>`;
    for (const x of list) {
      const R = vm.opts.rules;
      const bands = R.flex ? [[R.coreStart, R.coreEnd]] : [[540, 750], [810, 1050]];
      let tr = `<div class="tr">${A.isWorkKind(x.kind) ? bands.map(([p, q]) => `<div class="std" style="left:${X(p)};width:${W(q - p)}"></div>`).join('') : ''}`;
      for (const s of x.segs) {
        const AM = R.amEnd, PM = R.pmStart;
        const restNonOt = !A.isWorkKind(x.kind) ? [
          ...(R.company && Number.isFinite(R.workFrom) ? [[-Infinity, R.workFrom]] : []),
          ...(R.restBreaks || []),
          ...(R.company && Number.isFinite(R.workTo) ? [[R.workTo, Infinity]] : []),
        ] : null;
        // 弹性制的工作日按时长算，不分哪一段是加班：整段画成在岗。
        const parts = !A.isWorkKind(x.kind) ? restParts(s.a, s.b, restNonOt) : R.flex ? [[s.a, s.b, 0]] : [[s.a, Math.min(s.b, AM), 1], [Math.max(s.a, AM), Math.min(s.b, PM), 0], [Math.max(s.a, PM), s.b, 1]];
        for (const p of parts) if (p[1] > p[0]) tr += `<div class="br${p[2] ? ' ot' : ''}" style="left:${X(p[0])};width:${W(p[1] - p[0])}"></div>`;
        tr += `<span class="pt" style="left:${X(s.a)}">${badge(s.ta)}</span><span class="pt" style="left:${X(s.b)}">${badge(s.tb)}</span>`;
        tr += s.b - s.a < 90 ? `<span class="tx" style="left:${X((s.a + s.b) / 2)}">${clk(s.a)}–${clk(s.b)}</span>` : `<span class="tx" style="left:${X(s.a)}">${clk(s.a)}</span><span class="tx" style="left:${X(s.b)}">${clk(s.b)}</span>`;
      }
      // 只有按时长算（公司班次 / 弹性制）的工作日，单据才计工时，才画虚线块（审查建议 5）。
      for (const g of R.flex && A.isWorkKind(x.kind) ? A.formsOfDay(vm.opts.forms, x.date, R.formWindow).segs : []) {
        tr += `<div class="br fm" style="left:${X(g[0])};width:${W(g[1] - g[0])}" title="请假 / 公干单据"></div>`;
      }
      const tags = [x.estimated ? '<span class="att-tag mute" title="考勤页没有这天的记录，按园区门禁最早、最晚一次刷卡估算">门禁估算</span>' : '', KIND[x.kind] ? `<span class="att-tag ${A.isWorkKind(x.kind) ? 'mute' : 'blue'}">${KIND[x.kind]}</span>` : '', x.leave >= 1320 ? '<span class="att-tag amber">22 点后离开</span>' : '', x.nightReturn ? '<span class="att-tag amber">凌晨回来过</span>' : '', x.manual ? '<span class="att-tag mute">有手动卡</span>' : '', ...(x.forms || []).map(l => `<span class="att-tag blue">${esc(l)}</span>`), x.flex && x.singlePunch ? '<span class="att-tag amber">缺卡 · 未计</span>' : '', x.coreLate ? `<span class="att-tag amber">${x.company ? '班次' : '弹性制'}必在时段开始后才到</span>` : '', x.coreEarly ? `<span class="att-tag amber">${x.company ? '班次' : '弹性制'}必在时段结束前离开</span>` : ''].join('');
      h += `<div class="dd${x.date === drawer.focus ? ' hl' : ''}">${md(x.date)}<small>周${x.weekdayName}</small></div>${tr}</div><div class="hh">${x.flex && x.singlePunch ? '缺卡' : signedNet(x)}</div><div class="tg">${tags}</div>`;
    }
    return h + '</div>';
  }
  const estMark = x => (x.estimated ? '<sup class="att-next" title="门禁估算">估</sup>' : '');
  function ledgerHtml(list, sum) {
    if (vm.work.flex) {
      const frow = x => `<tr class="${x.date === drawer.focus ? 'hl' : ''}${A.isWorkKind(x.kind) ? '' : ' rest'}"><td>${md(x.date)}${estMark(x)}</td><td>周${x.weekdayName}</td><td>${clk(x.arrive)} ${badge(x.arriveTag)}</td><td>${clk(x.leave)} ${badge(x.leaveTag)}</td><td class="r">${hm(x.span)}</td><td class="r">${x.flex ? (x.singlePunch ? '缺卡' : hm(x.worked) + (x.forms ? '<sup class="att-next">单</sup>' : '')) : '—'}</td><td class="r">${x.flex && x.required ? hm(x.required) : '—'}</td><td class="r">${x.otRest ? hm(x.otRest) : '—'}</td><td class="r"><b>${x.net < 0 ? '' : '+'}${hm(x.net)}</b></td></tr>`;
      return `<table class="att-ledger"><thead><tr><th>日期</th><th>星期</th><th>首次</th><th>末次</th><th class="r">在岗</th><th class="r">计工时</th><th class="r">规定</th><th class="r">周末/假日</th><th class="r">净加班</th></tr></thead><tbody>
      <tr class="sum"><td colspan="4">合计 · 工作日 ${sum.workdays} 天 · 周末/假日 ${sum.restDays} 天</td><td class="r">${h1(sum.span)}</td><td class="r">${h1(sum.worked)}</td><td class="r">—</td><td class="r">${h1(sum.rest)}</td><td class="r">${h1(sum.net)}h</td></tr>
      ${list.map(frow).join('')}</tbody></table>`;
    }
    const row = x => `<tr class="${x.date === drawer.focus ? 'hl' : ''}${A.isWorkKind(x.kind) ? '' : ' rest'}"><td>${md(x.date)}${estMark(x)}</td><td>周${x.weekdayName}</td><td>${clk(x.arrive)} ${badge(x.arriveTag)}</td><td>${clk(x.leave)} ${badge(x.leaveTag)}</td><td class="r">${hm(x.span)}</td><td class="r">${x.otAm ? x.otAm + '′' : '—'}</td><td class="r">${x.otPm ? hm(x.otPm) : '—'}</td><td class="r">${x.otRest ? hm(x.otRest) : '—'}</td><td class="r">${x.owe ? hm(-x.owe) : '—'}</td><td class="r"><b>${x.net < 0 ? '' : '+'}${hm(x.net)}</b></td></tr>`;
    return `<table class="att-ledger"><thead><tr><th>日期</th><th>星期</th><th>首次</th><th>末次</th><th class="r">在岗</th><th class="r">早上</th><th class="r">晚上</th><th class="r">周末/假日</th><th class="r">扣除</th><th class="r">净加班</th></tr></thead><tbody>
      <tr class="sum"><td colspan="4">合计 · 工作日 ${sum.workdays} 天 · 周末/假日 ${sum.restDays} 天</td><td class="r">${h1(sum.span)}</td><td class="r">${h1(sum.am)}</td><td class="r">${h1(sum.pm)}</td><td class="r">${h1(sum.rest)}</td><td class="r">−${h1(sum.owe)}</td><td class="r">${h1(sum.net)}h</td></tr>
      ${list.map(row).join('')}</tbody></table>`;
  }
  function monthsWithData() { return [...new Set(vm.days.map(x => x.date.slice(0, 7)))].sort(); }
  function renderDrawer() {
    const el = page?.querySelector('[data-slot="drawer"]');
    if (!el) return;
    if (!drawer.open || !vm) { el.hidden = true; el.innerHTML = ''; return; }
    const months = monthsWithData();
    if (!months.includes(drawer.ym)) drawer.ym = months[months.length - 1] || vm.ym;
    const list = vm.days.filter(x => x.date.slice(0, 7) === drawer.ym);
    const sum = A.summarize(list);
    const i = months.indexOf(drawer.ym);
    el.hidden = false;
    el.innerHTML = `<div class="att-mask" data-att="close"></div><aside class="att-dpanel" role="dialog" aria-label="打卡明细">
      <div class="att-dhead"><b>打卡明细</b>
        <span class="att-month"><button type="button" data-att="prev" ${i <= 0 ? 'disabled' : ''} aria-label="上个月">‹</button><span>${drawer.ym.slice(0, 4)} 年 ${Number(drawer.ym.slice(5))} 月</span><button type="button" data-att="next" ${i >= months.length - 1 ? 'disabled' : ''} aria-label="下个月">›</button></span>
        <span class="att-seg"><button type="button" data-att="view" data-v="time" class="${drawer.view === 'time' ? 'on' : ''}">时间轴</button><button type="button" data-att="view" data-v="ledger" class="${drawer.view === 'ledger' ? 'on' : ''}">账本</button></span>
        <span class="att-dsum">净加班 <b>${h1(sum.net)}</b> 小时</span>
        <span class="att-export">导出 CSV<button type="button" class="att-btn" data-att="export" data-scope="month" ${list.length ? '' : 'disabled'}>本月</button><button type="button" class="att-btn" data-att="export" data-scope="all">全部</button></span>
        <button type="button" class="att-x" data-att="close" aria-label="关闭">×</button></div>
      ${exportResultHtml()}<div class="att-dnote">${list.some(x => x.estimated) ? '估 / 门禁估算 = 考勤页没有这天，按园区门禁估算，不计入红线 · ' : ''}${drawer.view === 'ledger' ? '智 / 手 = 智能 / 手动打卡 · 时长按小时、分钟写 · 单 = 有请假或公干单据' : vm.work.company ? '浅蓝块 = 班次必在时段 · 蓝线 = 工作日在岗（按时长算）· 虚线块 = 请假/公干单据 · 橙线 = 周末/假日' : vm.work.flex ? '浅蓝块 = 弹性制必在时段 · 蓝线 = 工作日在岗（按时长算）· 橙线 = 周末/假日' : '浅蓝块 = 额定上班 · 橙线 = 算加班'}${drawer.view === 'ledger' ? '' : ' · 智 / 手 = 智能 / 手动打卡'}</div>
      <div class="att-dbody">${list.length ? (drawer.view === 'time' ? timelineHtml(list) : ledgerHtml(list, sum)) : '<div class="att-empty"><p>这个月没有记录</p></div>'}</div></aside>`;
    // 只滚抽屉自己的列表：scrollIntoView 会连带滚动整页外框，把页头推出视口。
    const body = el.querySelector('.att-dbody'), hl = drawer.focus && el.querySelector('.hl');
    if (body && hl) body.scrollTop = Math.max(0, hl.offsetTop - body.clientHeight / 2);
  }

  // 提醒开关：服务端给出 settings.reminders 时才显示（提醒功能合入后自动出现，未合入时不放摆设开关）。
  const REMINDERS = [['full', '今天满工时提醒我可以下班'], ['missing', '昨天少打一次卡时提醒补卡'], ['lastSat', '月末周六前一天提醒正常上班'], ['holiday', '节假日前提醒倒计时'], ['care', '连续晚走时提醒早点下班']];
  function remindersHtml(r) {
    if (!r || typeof r !== 'object') return '';
    return `<h3 class="att-group att-group-sep">提醒（由桌宠或右下角通知说，每天最多 2 条）</h3><div class="att-remind">${REMINDERS.map(([k, t]) => `<label class="att-check"><input type="checkbox" data-r="${k}" ${r[k] !== false ? 'checked' : ''}> ${t}</label>`).join('')}</div>`;
  }
  function exportResultHtml() {
    if (!exported) return '';
    return `<div class="att-export-done" data-att-export-done>${exported.error ? `<span class="red">导出没成功：${esc(exported.error)}</span>` : `已导出 ${exported.n} 天到 <code>${esc(exported.file)}</code><button type="button" class="att-link" data-att="open-export">打开所在文件夹</button>`}</div>`;
  }
  // 导出到「下载」文件夹（一键，不弹对话框；目录由主进程给，跟着系统里改过的下载位置走）；同名文件不覆盖，自动加序号。
  async function writeExport(name, content) {
    const fs = require('fs'), path = require('path');
    const r = await call('export-dir');
    const dir = r?.dir || require('os').homedir();
    fs.mkdirSync(dir, { recursive: true });
    let file = path.join(dir, name);
    for (let i = 2; fs.existsSync(file); i += 1) file = path.join(dir, name.replace(/\.csv$/, ` (${i}).csv`));
    fs.writeFileSync(file, content, 'utf8');
    return file;
  }

  // 考勤页选择：自动（先正式员工页、读不到再 OD 页，记住读成功的那页）或指定一页。
  function pageSelect(value, field) {
    const opts = [['auto', '自动（先正式员工页，再 OD 页）'], ...(status.pages || []).map(p => [p.id, '只用 ' + p.label])];
    return `<select class="att-input" data-f="${field}">${opts.map(([v, t]) => `<option value="${v}"${(value || 'auto') === v ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  }
  function renderPanel() {
    const el = page.querySelector('[data-slot="panel"]');
    el.hidden = !panelOpen;
    if (!panelOpen) { el.innerHTML = ''; return; }
    const s = status.settings || {};
    const wt = s.workTime || A.DEFAULT_WORK_TIME;
    const fx = s.flex || A.DEFAULT_FLEX;
    el.innerHTML = `<div class="att-card att-settings"><h2>考勤设置</h2>
      <label class="att-field"><span>公司域名（考勤地址用它拼出）</span><input data-f="domain" value="${esc(s.domain || '')}" placeholder="自动找到；也可填公司邮箱或域名"></label>
      ${status.shift ? `<h3 class="att-group">计算口径</h3>
      <div class="att-field"><label class="att-check"><input type="radio" name="att-mode" data-f="modeAuto" ${s.shiftMode !== 'manual' ? 'checked' : ''}> 按公司班次自动算（推荐，和公司考勤系统同一算法）</label>
        <div class="att-hint">已读到：${shiftLine(status.shift)}</div>
        <label class="att-check"><input type="checkbox" data-f="otWindow" ${s.otWindow ? 'checked' : ''}> 下班后加班时段：下班后 1 小时内和 21:00 以后不算工时（只对固定班次生效，含周末和节假日）</label>
        <label class="att-check"><input type="radio" name="att-mode" data-f="modeManual" ${s.shiftMode === 'manual' ? 'checked' : ''}> 按自己设定的时间算</label></div>
      <details class="att-manual" data-att-manual ${s.shiftMode === 'manual' ? 'open' : ''}><summary>自己设定的时间（选「按自己设定的时间算」时用）</summary>` : `<div class="att-hint">还没读到你的公司班次：读到后自动按公司班次算（和公司考勤系统同一算法），在那之前按下面的时间算。</div><div>`}
      <h3 class="att-group att-group-sep">标准工时制</h3>
      <div class="att-field"><span>核心工作时间（加班按它算）</span>
        <div class="att-time-row">上午 <input type="time" data-w="amStart" value="${esc(wt.amStart)}"> – <input type="time" data-w="amEnd" value="${esc(wt.amEnd)}">
        下午 <input type="time" data-w="pmStart" value="${esc(wt.pmStart)}"> – <input type="time" data-w="pmEnd" value="${esc(wt.pmEnd)}"></div>
        <div class="att-time-row">晚上 <input type="time" data-w="eveningFrom" value="${esc(wt.eveningFrom)}"> 之后算加班（默认下班后 30 分钟）<button type="button" class="att-btn" data-att="worktime-reset">恢复默认</button></div></div>
      <h3 class="att-group att-group-sep">弹性工作制（可选，与上面的核心工作时间是两回事）</h3>
      <div class="att-field"><label class="att-check"><input type="checkbox" data-x="on" ${fx.on ? 'checked' : ''}> 弹性工作制：工作日按在岗时长算加班，不看几点到几点</label>
        <div class="att-time-row">弹性制必在时段${require('./launch-field-hint').iconHintHtml('弹性制必在时段\n只在勾选弹性工作制后使用：晚于开始才到、早于结束就走的工作日会标出来提醒你。\n不参与加班计算、不另扣时间；加班只按每天在岗时长减规定工时算。')} <input type="time" data-x="coreStart" value="${esc(fx.coreStart)}"> – <input type="time" data-x="coreEnd" value="${esc(fx.coreEnd)}">
        每天规定 <input type="number" class="att-num" data-x="dailyHours" min="1" max="16" step="0.5" value="${esc(fx.dailyHours)}"> 小时
        <label class="att-check inline"><input type="checkbox" data-x="dinnerBreak" ${fx.dinnerBreak ? 'checked' : ''}> 晚饭段（下午下班到晚上加班起算）不计工时</label></div>
        <div class="att-hint">午休按上面的「上午下班–下午上班」扣除；没覆盖弹性制必在时段的日子只标出来，不另扣。</div></div>
      ${status.shift ? '</details>' : '</div>'}
      <div class="att-remind"><label class="att-check"><input type="checkbox" data-f="autoDaily" ${s.autoDaily !== false ? 'checked' : ''}> 每天自动读取一次（当天读到就不再访问）</label>${s.calendarMarks !== undefined ? `<label class="att-check"><input type="checkbox" data-f="calendarMarks" ${s.calendarMarks !== false ? 'checked' : ''}> 日历上标出节假日、节日和节气</label>` : ''}</div>
      ${s.hicampus !== undefined ? `<label class="att-check"><input type="checkbox" data-f="hicampus" ${s.hicampus !== false ? 'checked' : ''}> 用园区门禁补齐 8 天前的历史和今日到岗（门禁估算，不计入红线）</label>` : ''}
      ${remindersHtml(s.reminders)}
      <label class="att-field"><span>考勤页</span>${pageSelect(s.page, 'page')}</label>
      <p class="att-note">读取地址：${esc(status.url || '正在自动查找公司域名…')}${s.domainFrom && s.domainFrom !== 'settings' ? '（域名是自动找到的）' : ''}</p>
      ${status.records.length ? `<div class="att-row att-export-row"><span>导出全部打卡记录（${vm ? vm.days.length : 0} 天）</span><button type="button" class="att-btn" data-att="export" data-scope="all">导出 CSV</button></div>${exportResultHtml()}` : ''}
      <div class="att-row"><button type="button" class="att-btn" data-att="login">测试免密登录</button>${loginTestFailed && w3On() ? w3ManualBtn() : ''}${require('./launch-field-hint').iconHintHtml(require('./credential-hints').attendanceLogin())}<span class="att-sp"></span><button type="button" class="att-btn" data-att="settings">取消</button><button type="button" class="att-btn primary" data-att="save">保存</button></div>
      ${status.log?.length ? (() => {
        // 读取记录默认收成一行摘要，点开再看最近 6 次（加了提醒开关后，设置面板要在一屏内放下）。
        const line = e => `<li><span>${when(e.at)}</span><span class="${e.ok ? 'ok' : 'bad'}">${e.ok ? '成功' : '失败'}</span><span>${e.ok ? `拿到 ${e.got} 天，新增 ${e.added}，更新 ${e.updated}${e.via === 'edge' ? '（无头 Edge）' : ''}${e.page === 'servicetime' ? '（OD 考勤页）' : ''}` : esc(e.error)}</span></li>`;
        const e0 = status.log[0];
        return `<details class="att-log-wrap"><summary>最近一次读取：${when(e0.at)} ${e0.ok ? `成功 · 拿到 ${e0.got} 天` : '失败'} <span class="att-log-more">查看记录</span></summary><ul class="att-log">${status.log.slice(0, 6).map(line).join('')}</ul></details>`;
      })() : ''}</div>`;
  }

  function render() {
    if (!page || !status) return;
    vm = viewModel(status);
    page.querySelector('[data-slot="status"]').innerHTML = statusHtml();
    const info = page.querySelector('[data-slot="info"]'), infoHtml = status.records.length ? rulesHtml() : '';
    if (info.dataset.html !== infoHtml) { info.innerHTML = infoHtml; info.dataset.html = infoHtml; }
    const body = page.querySelector('[data-slot="body"]');
    const bgTop = body.querySelector('.att-bg-list')?.scrollTop || 0;   // 重画（含 30 秒定时刷新）不冲掉图墙的滚动位置
    body.innerHTML = bodyHtml();
    if (bgTop && body.querySelector('.att-bg-list')) body.querySelector('.att-bg-list').scrollTop = bgTop;
    body.dataset.tab = status.records.length ? tab : 'empty';
    page.querySelector('[data-att="drawer"]').hidden = !status.records.length;
    const share = page.querySelector('[data-att="share"]');
    if (share) share.hidden = !status.records.length;
    const tabs = page.querySelector('[data-slot="tabs"]');
    tabs.hidden = !status.records.length;
    tabs.querySelectorAll('[data-tab]').forEach(b => { const on = b.dataset.tab === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    // 读取进行中：顶部「刷新」也置灰，免得一边写着「正在读取」一边还能再点（11-21 深查 #11）。
    page.querySelectorAll('[data-att="sync"]').forEach(b => { b.disabled = !!status.syncing; });
    ticker.sync();
    // 设置面板开着时不重画：定时刷新会冲掉用户正在填的内容。
    if (!panelOpen || !page.querySelector('[data-slot="panel"] .att-settings')) renderPanel();
    renderDrawer();
  }
  async function load() { status = await call('status'); render(); }

  async function action(name, el) {
    if (name === 'sync') { el.disabled = true; showMessage?.('正在读取考勤，通常半分钟，最长约 5 分钟'); try { status = await call('sync'); render(); const r = status.lastResult; showMessage?.(r?.ok ? `读到 ${r.got} 天，新增 ${r.added}、更新 ${r.updated}` : '读取失败：' + (r?.error || '')); } finally { el.disabled = false; } return; }
    if (name === 'quick-domain') {
      const v = page.querySelector('[data-f="quickDomain"]').value.trim();
      if (!v) { showMessage?.('填一下公司邮箱或域名'); return; }
      const saved = await call('set-settings', { domain: v });
      if (!(saved?.settings?.domain || saved?.domain)) { showMessage?.('没认出公司域名，请填完整的公司邮箱，例如 name@corp.example'); return; }
      return action('sync', el);
    }
    if (name === 'quick-page') {
      await call('set-settings', { page: page.querySelector('[data-f="quickPage"]').value });
      return action('sync', el);
    }
    if (name === 'worktime-reset') {
      for (const [k, val] of Object.entries(A.DEFAULT_WORK_TIME)) { const i = page.querySelector(`[data-w="${k}"]`); if (i) i.value = val; }
      return;
    }
    if (name === 'settings') { panelOpen = !panelOpen; renderPanel(); return; }
    if (name === 'save') {
      // 表单里缺哪个字段就不提交哪个（终审必改 5）：后端只改给了的项，不会因为少一个输入框就报错或重置。
      const q = sel => page.querySelector(sel);
      const val = sel => { const e = q(sel); return e ? e.value : undefined; };
      const chk = sel => { const e = q(sel); return e ? !!e.checked : undefined; };
      const workTime = {};
      for (const i of page.querySelectorAll('[data-w]')) workTime[i.dataset.w] = i.value;
      const hasWork = Object.keys(workTime).length > 0;
      if (hasWork) { const check = A.normalizeWorkTime(workTime); if (!check.ok) { showMessage?.('核心工作时间不对：' + check.error); return; } }
      // 没开弹性制只提交 { on: false }：其他弹性制输入框空着、填错都不影响保存。
      const flexOn = chk('[data-x="on"]');
      let flex;
      if (flexOn === true) {
        flex = { on: true, coreStart: val('[data-x="coreStart"]'), coreEnd: val('[data-x="coreEnd"]'), dailyHours: Number(val('[data-x="dailyHours"]')), dinnerBreak: chk('[data-x="dinnerBreak"]') };
        const fcheck = A.normalizeFlex(flex);
        if (!fcheck.ok) { showMessage?.('弹性工作制设置不对：' + fcheck.error); return; }
      } else if (flexOn === false) flex = { on: false };
      const rem = page.querySelectorAll('[data-r]');
      const reminders = rem.length ? Object.fromEntries([...rem].map(i => [i.dataset.r, i.checked])) : undefined;
      const manual = chk('[data-f="modeManual"]');
      await call('set-settings', { domain: val('[data-f="domain"]'), autoDaily: chk('[data-f="autoDaily"]'), ...(page.querySelector('[data-f="hicampus"]') ? { hicampus: chk('[data-f="hicampus"]') } : {}), page: val('[data-f="page"]'), calendarMarks: chk('[data-f="calendarMarks"]'),
        workTime: hasWork ? workTime : undefined, flex, reminders, otWindow: chk('[data-f="otWindow"]'), shiftMode: manual === undefined ? undefined : manual ? 'manual' : 'auto' });
      panelOpen = false; await load(); showMessage?.('考勤设置已保存'); return;
    }
    if (name === 'open-weclaw') { try { await require('./weclaw-hint').openWeclaw(); showMessage?.('已打开员工助手；登录后再点「现在读取」'); } catch (e) { showMessage?.(e.message); } return; }
    // 免密登录：用无头 Edge 免密读一次（不弹窗口）；点下去立刻显示进行中和已用时间，结束必有结论。
    if (name === 'dismiss-w3') { dismissedAt = status?.lastResult?.at || 'x'; render(); return; }
    // 登录中心开着：点「登录 w3」走右上角同一份登录（弹公司官方登录小窗），登好后主进程自动重读考勤。
    if (name === 'w3login') {
      el.disabled = true; el.textContent = '正在登录 w3…';
      showMessage?.('正在打开公司官方登录页，登好后考勤自动重新读取');
      let r = null;
      try { r = await ipcRenderer.invoke('w3-login:login'); } catch (e) { r = { state: 'error', reason: e.message }; }
      if (r) w3 = r;
      w3Asked = true;
      if (w3?.state !== 'ok' && w3?.state !== 'logging-in') { w3Asked = false; showMessage?.(w3Fail()); }
      render();
      return;
    }
    // 「手动登录」：主进程 w3-login:manual 打开 w3 登录页（正在登录就先停掉重开），登好后主进程自动重读考勤。
    // 进度与终态走共用的 w3-manual-login：w3 以推送 / 最新 status 为准，不用 IPC 旧回复覆盖（复审 Codex P0-1、P1-4）。
    if (name === 'w3manual') {
      w3Asked = false; manualRun?.dispose();
      const run = manualRun = require('./w3-manual-login').manualLogin({ ipcRenderer, onStage: text => showMessage?.(text), onDone: (s, info) => {
        if (manualRun === run) manualRun = null;
        if (!info.synthetic && s) w3 = s;
        showMessage?.(info.ok ? 'w3 已登录，正在重新读取考勤' : `w3 没有登录上：${info.text}`);
        if (page && !page.hidden && status) render();
      } });
      return;
    }
    if (name === 'login') {
      if (busySince) return;
      busySince = Date.now(); el.disabled = true; el.textContent = status?.lastResult?.edgeUnavailable ? '登录中…' : '免密登录中…';
      if (panelOpen) { panelOpen = false; }
      render();
      let r = null;
      try { r = await call('login'); } catch (e) { r = { ok: false, error: e.message }; } finally { busySince = 0; }
      loginTestFailed = !r?.ok && !r?.viaWindow;
      await load().catch(() => {});
      if (r?.viaWindow) showMessage?.(r.ok ? `登录好了，读到 ${r.entry?.got ?? 0} 天打卡` : '没有登录成功：' + (r.error || '原因未知'));
      else showMessage?.(r?.ok ? `免密登录成功，读到 ${r.entry?.got ?? 0} 天打卡` : '没能免密登录：' + (r?.loginHint?.title || r?.error || '原因未知') + '，按页面提示处理后点「重试免密登录」');
      return;
    }
    if (name === 'tab') {
      tab = el.dataset.tab; try { window.localStorage?.setItem(TAB_KEY, tab); } catch { /* 记不住也能用 */ }
      if (tab === 'calendar') calYm = '';
      bgOpen = false;
      render(); return;
    }
    if (name === 'bg') { bgOpen = !bgOpen; render(); return; }
    if (name === 'bg-cancel') { bgPicker.stop(); return; }
    if (name === 'bg-pick') { await bgPicker.pick(el.dataset.id); return; }
    if (name === 'cal-prev' || name === 'cal-next') { calYm = C.addMonths(calYm || vm.ym, name === 'cal-next' ? 1 : -1); render(); return; }
    if (name === 'cal-today') { calYm = ''; render(); return; }
    if (name === 'year-prev' || name === 'year-next') {
      const ys = yearsWithData(), cur = ys.includes(yearSel) ? yearSel : Number(vm.today.slice(0, 4));
      const nx = ys[ys.indexOf(cur) + (name === 'year-next' ? 1 : -1)];
      if (nx) { yearSel = nx; render(); }
      return;
    }
    if (name === 'share') {
      el.disabled = true;
      try { await shareCard.openShareCard({ document, window, ipcRenderer, vm, status, showMessage }); } finally { el.disabled = false; }
      return;
    }
    if (name === 'export') {
      const scope = el.dataset.scope, all = scope === 'all';
      const range = scope === 'year' ? String(el.dataset.year) : el.dataset.ym || drawer.ym;
      const list = all ? vm.days : vm.days.filter(x => x.date.startsWith(range + '-'));
      el.disabled = true; const label = el.textContent; el.textContent = '导出中…';
      try {
        const file = await writeExport(`${vm.today.replace(/-/g, '')}-考勤-${all ? '全部' : range}.csv`, C.csvFor(list));
        exported = { file, n: list.length };
        showMessage?.(`已导出 ${list.length} 天打卡记录到 ${file}`);
      } catch (e) { exported = { error: e.message }; showMessage?.('导出没成功：' + e.message); }
      finally { el.disabled = false; el.textContent = label; }
      if (drawer.open) renderDrawer();
      // 设置面板里导出：只换结果那一行，不重画面板，免得冲掉还没保存的输入。
      const row = page.querySelector('[data-slot="panel"] .att-export-row');
      if (row) { row.parentElement.querySelector('[data-att-export-done]')?.remove(); row.insertAdjacentHTML('afterend', exportResultHtml()); }
      return;
    }
    if (name === 'open-export') {
      const r = exported?.file ? await ipcRenderer.invoke('show-in-folder', exported.file) : { error: 'file not found' };
      if (r?.error) showMessage?.(r.error === 'file not found' ? '导出的文件已经不在原位置了，重新导出一次' : '没能打开文件夹：' + r.error);
      return;
    }
    if (name === 'drawer') { drawer = { open: true, ym: vm.ym, view: drawer.view, focus: '' }; renderDrawer(); return; }
    if (name === 'day') { drawer = { open: true, ym: el.dataset.date.slice(0, 7), view: drawer.view, focus: el.dataset.date }; renderDrawer(); return; }
    if (name === 'month') { drawer = { open: true, ym: el.dataset.ym, view: drawer.view, focus: '' }; renderDrawer(); return; }
    if (name === 'close') { drawer.open = false; renderDrawer(); return; }
    if (name === 'view') { drawer.view = el.dataset.v; renderDrawer(); return; }
    if (name === 'prev' || name === 'next') {
      const months = monthsWithData(), i = months.indexOf(drawer.ym) + (name === 'next' ? 1 : -1);
      if (months[i]) { drawer.ym = months[i]; drawer.focus = ''; renderDrawer(); }
    }
  }

  const onResize = () => place();
  const onVisible = () => { if (page && !page.hidden && !document.hidden) void load().catch(() => {}); };
  async function open() {
    build(); closeOtherPanels();
    window.__companyRoomsHide?.();
    window.__companyMeetingHide?.(); window.__assistantHide?.(); window.__wirelessHide?.(); window.__companyAssistantHide?.(); window.__companyForumHide?.(); window.__companyPptHide?.(); window.__companyW3Hide?.();
    for (const name of ['__rulesHide', '__writingHide', '__xresearchHide', '__studyHide', '__ranHide']) window[name]?.();
    window.setShellNavActive?.('company-attendance');
    page.hidden = false; document.body.classList.add('company-attendance-page-open'); place();
    nav()?.classList.add('active');
    window.addEventListener('resize', onResize);
    document.addEventListener?.('visibilitychange', onVisible);
    clearInterval(timer); timer = null;
    if (await gate.check()) await startData();
  }
  async function startData() {
    if (!page || page.hidden) return;
    // 打开考勤页时按需确认 w3 登录（不定时巡检，Cookie 未过期不开浏览器）。
    void ipcRenderer.invoke('w3-login:ensure', { page: 'attendance' }).catch(() => {});
    try { w3 = await ipcRenderer.invoke('w3-login:status'); } catch { w3 = null; }
    clearInterval(timer); timer = setInterval(() => { if (!document.hidden && page && !page.hidden) void load().catch(() => {}); }, 30000);
    if (!bgs) await loadBgs();
    try { status = await call('ensure-today'); render(); } catch (error) { showMessage?.('考勤状态读取失败：' + error.message); }
  }
  function close() {
    if (!page || page.hidden) return;
    page.hidden = true; document.body.classList.remove('company-attendance-page-open');
    document.getElementById('btn-company-attendance')?.classList.remove('active');
    clearInterval(timer); timer = null; window.removeEventListener('resize', onResize);
    document.removeEventListener?.('visibilitychange', onVisible);
    ticker.stop();
    drawer.open = false; renderDrawer();
    // 被别的页面切走时，分享弹层和设置面板一起收起，不残留在其他页面上（终审 r2 备注）。
    try { require('./attendance-share-card').closeShareCard?.(); } catch { /* 分享模块不在 */ }
    panelOpen = false; bgOpen = false;
  }
  nav();
  document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-company-attendance)')) close(); });
  // 点过「登录 w3」：登录结束必给一句结论（成功由主进程自动重读考勤，失败说原因）。
  ipcRenderer.on('w3-login:state', (_e, x) => {
    w3 = x;
    if (w3Asked && x?.state !== 'logging-in') { w3Asked = false; showMessage?.(x?.state === 'ok' ? 'w3 已登录，正在重新读取考勤' : w3Fail()); }
    if (page && !page.hidden && status) render();
  });
  ipcRenderer.on('company-attendance:bg-progress', (_e, p) => {
    const job = bgPicker.progress(p);
    if (!job) return;
    const line = page?.querySelector('[data-att-bg-prog]'), tag = page?.querySelector(`.att-bg-item[data-id="${job.id}"] em`);
    if (line) line.textContent = `正在从公司内源下载 ${job.pct}%`;
    if (tag) tag.textContent = `下载中 ${job.pct}%`;
  });
  // 点背景面板以外的地方、按 Esc 就收起。
  document.addEventListener('click', e => { if (bgOpen && page && !page.hidden && e.target.isConnected && !e.target.closest('.att-bg-panel,[data-att="bg"]')) { bgOpen = false; renderBg(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && bgOpen && page && !page.hidden) { bgOpen = false; renderBg(); } });
  ipcRenderer.on('company-attendance:changed', () => { if (page && !page.hidden && status) void load().catch(() => {}); });
  return { open, close, isOpen: () => !!page && !page.hidden };
}

module.exports = { createCompanyAttendancePage, viewModel, monthGap };
