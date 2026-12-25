'use strict';
const { MeetingCapture, releaseStale } = require('./meeting-capture');
const { probeHardwareEncode, HW_ENCODE_LABELS } = require('./meeting-recorder');
const lowOverheadChoice = require('./meeting-low-overhead');
const { meetingTemplate, meetingSettingsTemplate } = require('./company-meeting-template');
const meetingHealth = require('./company-meeting-health');
const { openMeetingSettings, readDefaults, saveDefault, startDefaults } = require('./company-meeting-settings');
const { flowEntries, flowStamp, entryVersion, meetingNavigation } = require('./company-meeting-flow');
const { meetingAsrState } = require('./company-meeting-asr-state');
const { createScrollGuard, scrollWithin, nearBottom } = require('./company-meeting-scroll-guard');
const { questionQueue, questionStatus, cardVersion, chatCardHtml, applyQuestionPush, mergeQuestionState, createChatBadge, laneAlert, isInFlight } = require('./company-meeting-chat');
const { backstageHtml, fallbackLog, logText, isMissingHandler } = require('./company-meeting-backstage');
const { tickWait } = require('./wait-progress');
const understandingView = require('./company-meeting-understanding');
const { routeView } = require('./company-meeting-route');
const replay = require('./company-meeting-replay');
const meetingSpeakers = require('../core/company-assistant/meeting-speakers');
// 男女是按声音高低（基频）推测的，名字旁悬停说明（core/company-assistant/meeting-speakers.js）。
const GUESS_HINT = '按声音高低推测，可能不准，可点名字改';
const { createStatusPuller } = require('./company-meeting-delta');
const { createCaptionToggle } = require('./company-meeting-caption');
const { createCompanionToggle } = require('./company-meeting-companion');
const { rankSources, initialSource, meetingRank } = require('./meeting-source-pick');
// 会议页轮询（2026-11-25 后台开销）：显示时每 2.5 秒按版本增量拉（只回新增和改过的部分）；会议页隐藏时一律不拉，切回立即全量补齐；
// 低开销模式下显示时放慢到 5 秒。录音、录屏、转写、理解、问答都在主进程和采集模块里跑，不靠这条轮询。
const POLL_MS = 2500, POLL_LOW_OVERHEAD_MS = 5000;
const backstageJump = require('./backstage-jump');
function createCompanyMeetingPage({ document, window, call, markdown, openSession, openBackstage, openPage = null }) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const time = ms => `${String(Math.floor((ms || 0) / 60000)).padStart(2, '0')}:${String(Math.floor((ms || 0) / 1000) % 60).padStart(2, '0')}`;
  let root, settingsBlock = null, id = null, capture, state, poll, sourceList = [], pickedSource = '', playback = null, playRequest = 0;
  let defaults = readDefaults(window);
  let captionToggle = null, companionToggle = null, unmountPetSwitch = null;
  let busy = false, refreshing = false, evidenceRequest = 0, thumbsObserver, meterTimer, autoStopTimer, activeSeq = null, refreshAgain = false, lastPollAt = 0;
  const puller = createStatusPuller({ call, hidden: () => !root || (root.hidden && !settingsOpen()) }); // 隐藏不拉、切回全量的规则都在这里；设置弹窗开着「会议」分组时照常拉
  const EXCLUSIVE_ACTS = new Set(['start', 'start-without-asr', 'continue', 'release-retry', 'pause', 'stop', 'new', 'delete-meeting', 'delete-video', 'cancel-record-only', 'retry-save']);
  const running = new Set();
  let lastStartOp = '';
  let lowOverheadSource = 'default';
  // 开录前探测显卡编码（同窗口周期缓存一次，避免每次重复询问驱动）。
  let hwProbePromise = null, hwProbeResult = null;
  function ensureHwProbe() {
    if (hwProbeResult) return Promise.resolve(hwProbeResult);
    return hwProbePromise ||= probeHardwareEncode(window).then(r => { hwProbeResult = r; return r; }, () => { hwProbeResult = { hwEncode: 'unknown', label: HW_ENCODE_LABELS.unknown, method: 'none', mime: '', powerEfficient: null }; return hwProbeResult; });
  }
  // 右栏 tab、聊天列表、角标、后台抽屉（2026-11-24）。
  let asideTab = 'minutes', chatReveal = false, chatFollow = true, chatTimer = null, backstage = null, backstageUnsupported = false, pushBound = false;
  const chatBadge = createChatBadge();
  const QSPEED_HINT = { fast: '快速：只带纪要和最近原话，先出字', normal: '中等：多带一些早期原话，更全', deep: '深入：逐项核对全文，最慢' };
  const thumbCache = new Map(); // 缩略图 LRU：命中时挪到最新，满了丢最久没用的
  const THUMB_LIMIT = 120;
  const scrollGuard = createScrollGuard({ log: fixed => console.warn('[meeting] 外层容器被滚动，已复位', fixed) });
  // 切走再回来保留各列表的滚动位置（页面 display:none 会把 scrollTop 清零）。
  let savedScroll = null, summaryKey = null, dismissedMessage = '';
  // 提示条：文字变了才更新（按钮不重建、点击不丢）。只有轮询带来的同一条错误，在用户关掉后不再弹；
  // 用户自己操作触发的提示照常显示（并清掉「已关闭」记忆），轮询发现错误已消失也清掉。
  function message(s, { fromPoll = false } = {}) {
    if (!root) return;
    const text = String(s || '').replace(/cli-not-ready/g, 'CodeAgent 还没启动好，稍后点重试');
    if (fromPoll && text && text === dismissedMessage) return;
    if (!fromPoll) dismissedMessage = '';
    const box = root.querySelector('[data-m="message"]');
    if (box.textContent === text) return;
    box.textContent = text;
    const help = window.HubErrorCard?.knownHtml({ area: 'codeagent', details: s }) || '';
    const helpBox = root.querySelector('[data-m="agent-help"]');
    if (helpBox.dataset.html !== help) { helpBox.innerHTML = help; helpBox.dataset.html = help; }
  }
  let inlineSettingsPop = null;
  // 设置页「会议」分组（2026-12-12 返工 r1）或页内就地设置浮层：操作结果写在分组自己的状态行里。
  const settingsOpen = () => !!settingsBlock?.isConnected
    && ((!root?.contains(settingsBlock) && !document.getElementById('config-modal')?.classList.contains('hidden'))
      || !!(inlineSettingsPop && !inlineSettingsPop.hidden));
  function settingsNote(text, tone = '') {
    const box = settingsBlock?.querySelector('[data-m="settings-status"]'); if (!box) return;
    box.hidden = !text; box.dataset.tone = tone; if (box.textContent !== text) box.textContent = text;
  }
  function fail(text) { message(text); if (settingsOpen()) settingsNote(String(text || ''), 'error'); }
  function dismissMessage() {
    dismissedMessage = root.querySelector('[data-m="message"]').textContent;
    root.querySelector('[data-m="message"]').textContent = '';
    const helpBox = root.querySelector('[data-m="agent-help"]'); helpBox.innerHTML = ''; helpBox.dataset.html = '';
    el('release-retry').hidden = true;
  }
  // 改会议名称：点标题旁的笔变成输入框，回车或点别处保存，Esc 放弃。
  function startRename() {
    const title = el('session-title'), meetingId = id, current = state?.meeting?.title || '';
    if (!meetingId || root.querySelector('.meeting-rename-input')) return;
    const input = document.createElement('input');
    input.className = 'meeting-rename-input'; input.value = current; input.maxLength = 160; input.setAttribute('aria-label', '会议名称');
    let finished = false;
    const finish = async save => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      input.remove(); title.hidden = false; el('rename-title').hidden = false;
      if (!save || !next || next === current) return;
      title.textContent = next;
      try { await call('meeting-rename', { id: meetingId, title: next }); await refresh(); }
      catch (error) { title.textContent = current; message('改名没成功：' + error.message); }
    };
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void finish(false); }
    });
    input.addEventListener('blur', () => { void finish(true); });
    title.hidden = true; el('rename-title').hidden = true;
    title.after(input); input.focus({ preventScroll: true }); input.select();
  }
  const EMPTY_SUMMARY = '<div class="meeting-summary-empty"><strong>讨论的脉络，在这里慢慢清晰</strong><p>结论、待确认的问题与行动项会随理解更新；点击来源标记，回到对应画面和原话。</p><small>理解与问答需要 CodeAgent；未安装也可先采集和回看。</small></div>';
  function meters() {
    const box = root && el('levels'); if (!box) return;
    const tracks = capture?.running ? (state?.meeting?.audio || []) : [];
    const key = tracks.join(',');
    if (box.dataset.key !== key) { box.dataset.key = key; box.innerHTML = tracks.map(k => `<span class="meeting-meter" data-track="${k}" title="${k === 'mic' ? '麦克风' : '系统声音'}音量">${k === 'mic' ? '麦克风' : '系统声音'}<i>${'<b></b>'.repeat(5)}</i></span>`).join(''); }
    for (const meter of box.querySelectorAll('[data-track]')) { const lit = Math.round(Math.sqrt(capture.paused ? 0 : capture.levels[meter.dataset.track] || 0) * 5); meter.querySelectorAll('b').forEach((b, i) => b.classList.toggle('on', i < lit)); }
  }
  function citations(element) {
    const walker = document.createTreeWalker(element, window.NodeFilter.SHOW_TEXT), nodes = []; let node;
    while ((node = walker.nextNode())) if (!node.parentElement.closest('a,button,code,pre') && /\[(?:事件\s*\d+|画面\s*\d+:\d{2})\]/.test(node.textContent)) nodes.push(node);
    for (const node of nodes) {
      const fragment = document.createDocumentFragment(), text = node.textContent; let last = 0;
      for (const match of text.matchAll(/\[(?:事件\s*(\d+)|画面\s*(\d+):(\d{2}))\]/g)) { fragment.append(document.createTextNode(text.slice(last, match.index))); const button = document.createElement('button'); button.className = 'ca-link'; if(match[1]){button.dataset.event = match[1]; const at = state.meeting?.events?.find(x => x.seq === Number(match[1]))?.at; button.textContent = '事件 ' + match[1]; button.title = Number.isFinite(at) ? '跳到 ' + time(at) : '查看事件 ' + match[1];}else{button.dataset.playAt=String((Number(match[2])*60+Number(match[3]))*1000); button.textContent = '画面 ' + match[2] + ':' + match[3]; button.title = '跳到 ' + match[2] + ':' + match[3];} fragment.append(button); last = match.index + match[0].length; }
      fragment.append(document.createTextNode(text.slice(last))); node.replaceWith(fragment);
    }
  }
  const shortDate = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  // 设置页「会议」分组的控件建在会议页里、挪进设置弹窗后不在 root 下：按名字找时两处都找。
  const el = name => root.querySelector(`[data-m="${name}"]`) || settingsBlock?.querySelector(`[data-m="${name}"]`);
  const one = sel => root.querySelector(sel) || settingsBlock?.querySelector(sel);
  const all = sel => [...root.querySelectorAll(sel), ...(settingsBlock && !root.contains(settingsBlock) ? settingsBlock.querySelectorAll(sel) : [])];
  const recordingInterrupted = () => !!capture?.running && !!(capture.ending || capture.released || capture.recorder?.full?.recorder.state === 'inactive');
  function updateLiveStatus() {
    const still = root.querySelector('.meeting-stage').dataset.still === 'true', every = capture?.profile?.frameEvery || (capture?.lowOverhead ? 2 : 1);
    const status = recordingInterrupted() ? '已中断' : capture?.paused ? '已暂停' : !still ? '实时' : `静态画面 · 每 ${every} 秒刷新${capture?.lowOverhead ? ' · 低开销' : ''}${liveWanted && !foreground() ? ' · 窗口不在前台' : ''}`;
    const stage = root.querySelector('.meeting-stage');
    stage.dataset.liveStatus = status;
    el('live').setAttribute('aria-label', '共享画面 · ' + status); el('live-still').setAttribute('aria-label', '共享画面 · ' + status);
    if (stage.dataset.view === 'live') el('viewer-label').textContent = '共享画面 · ' + status;
  }
  // 采集画面接到页面（2026-12-12 会议第 1 期「预览默认静态」）：两档都默认画定时刷新的静态画面（复用低开销档的 meeting-capture.js drawStill，
  // 随采集心跳每 frameEvery 秒一张），省显卡和渲染进程；点「看实时」才播实时视频。
  // 窗口不在前台、最小化或会议页被切走时自动回到静态画面：HUB-H 关了后台节流（backgroundThrottling:false），
  // 最小化时 document.visibilityState 仍是 visible，靠不住；窗口失焦（含最小化、切到别的程序）在渲染进程必定收到 blur，回前台收到 focus，
  // 不用新加主进程通知。会议页切走（root.hidden）时连静态画面也不画。
  let liveWanted = false;
  const foreground = () => !!root && !root.hidden && document.hasFocus();
  function syncPreview() {
    if (!root) return;
    const c = capture, stage = root.querySelector('.meeting-stage'), video = el('live'), toggle = root.querySelector('[data-act-local="live-toggle"]');
    toggle.hidden = !c?.running || !c.video || stage.dataset.view !== 'live'; // 回看出处、录像时不显示
    toggle.setAttribute('aria-pressed', String(liveWanted)); toggle.textContent = liveWanted ? '看静态' : '看实时';
    if (!c?.running || !c.video) return;
    const live = liveWanted && foreground() && stage.dataset.view === 'live';
    if (live) {
      c.stillCanvas = null; delete stage.dataset.still;
      if (video.srcObject !== c.video.srcObject) video.srcObject = c.video.srcObject;
      if (video.paused) void video.play().catch(() => {});
    } else {
      if (video.srcObject) { video.pause(); video.srcObject = null; }
      stage.dataset.still = 'true';
      const was = c.stillCanvas; c.stillCanvas = root.hidden ? null : el('live-still');
      if (c.stillCanvas && !was) c.drawStill(); // 切回静态或回到会议页时先补一张，不等下一次心跳
    }
    updateLiveStatus();
  }
  async function attachPreview(c) {
    // 先清空画布：上一场会议留下的最后一帧不在新会议的第一张画上来之前闪出来。
    const still = el('live-still'); still.width = 0; still.height = 0; c.stillCanvas = null;
    liveWanted = false; syncPreview();
  }
  const onWindowFocus = () => syncPreview();
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowFocus);
  function view(mode, label) {
    root.querySelector('.meeting-viewer > .meeting-ppt-results')?.remove();
    root.querySelector('.meeting-stage').dataset.view = mode;
    // 回看（会后）点一条不自动放大：放大会把时间流挤没。会中只有画面区下方还留得出 160px 时间流才自动放大。
    if (mode === 'evidence' || mode === 'replay') { if (root.dataset.phase !== 'review' && roomToExpand()) setViewerExpanded(true); }
    else setViewerExpanded(false);
    el('viewer-label').textContent = label || ({ live:'共享画面 · 实时', replay:'会议录像回放', evidence:'会议出处', empty:'共享画面' })[mode];
    updateLiveStatus();
    root.querySelector('[data-act="live"]').hidden = !capture?.running || mode === 'live';
    syncPreview();
    if (mode !== 'replay') el('player').pause();
    if (mode !== 'evidence') el('evidence').querySelector('audio')?.pause();
  }
  function setViewerExpanded(expanded) {
    root.querySelector('.meeting-viewer').classList.toggle('is-expanded', expanded);
    const button = root.querySelector('[data-act-local="expand-viewer"]');
    button.setAttribute('aria-pressed', String(expanded)); button.textContent = expanded ? '收起' : '放大';
  }
  function roomToExpand() {
    const pane = root.querySelector('.meeting-evidence-pane');
    return (pane?.clientHeight || 0) >= 640;
  }
  function updateFollowButton() {
    root.querySelector('[data-act-local="latest"]').hidden = nearBottom(el('timeline'));
  }
  function renderFlow(meeting) {
    const list = el('timeline'), entries = flowEntries(meeting), stamp = flowStamp(id, meeting, entries);
    if (list.dataset.stamp === stamp) return;
    const follow = nearBottom(list);
    // 找视口里第一条当锚点：先按 scrollTop 二分定位，不逐条量几千个节点。
    const anchor = follow ? null : firstVisibleRow(list);
    const anchorTop = anchor?.getBoundingClientRect().top;
    const existing = new Map([...list.querySelectorAll(':scope > [data-flow-key]')].map(n => [n.dataset.flowKey, n]));
    list.querySelector(':scope > .meeting-empty')?.remove();
    for (const [index, entry] of entries.entries()) {
      let row = existing.get(entry.key); existing.delete(entry.key);
      if (!row) { row = document.createElement('div'); row.dataset.flowKey = entry.key; }
      const cls = `meeting-flow-event is-${entry.kind}`, at = entry.at === null ? '' : String(entry.at);
      if (row.className !== cls) row.className = cls;
      if (row.dataset.at !== at) row.dataset.at = at;
      const version = entryVersion(entry) + (entry.event?.speaker ? '\u0001' + speakerName(entry.event) : '');
      if (row.dataset.version !== version) {
        const label = entry.at === null ? '未记录' : time(entry.at), e = entry.event;
        const content = e.kind === 'slide' ? `<div class="meeting-frame-item"><button class="meeting-frame" data-event="${e.seq}" aria-label="查看 ${time(e.at)} 的截图"><img data-thumb="${e.seq}" alt="会议截图"></button><div><strong>共享画面${e.revisit ? ' · 再次展示' : ''}</strong><p>${e.forced ? '手动截图' : '自动精选'}</p><button class="ca-link" data-find-ppt="${e.seq}">找原稿</button></div></div>`
          : `<button class="meeting-event ${e.kind === 'mark' ? 'is-mark' : ''}${e.seq === activeSeq ? ' is-active' : ''}" data-event="${e.seq}"><b${e.kind !== 'mark' && speakerGuessed(speakerOf(e)) ? ` title="${GUESS_HINT}"` : ''}>${e.kind === 'mark' ? '★ 重点' : esc(speakerName(e))}</b><span>${esc(e.text)}</span></button>`;
        row.innerHTML = `<time>${label}</time><div class="meeting-flow-content">${content}</div>`;
        citations(row); row.dataset.version = version;
      }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    }
    for (const node of existing.values()) node.remove();
    if (!entries.length) list.innerHTML = '<p class="meeting-empty">开始后，截图、原话和重点会按时间显示在这里；问答在右栏「助手对话」。</p>';
    list.dataset.stamp = stamp; thumbnails(); markActive();
    el('flow-count').textContent = `${entries.filter(e => e.kind === 'slide').length} 张画面 · ${entries.filter(e => ['transcript','mark'].includes(e.kind)).length} 条原话与重点`;
    if (follow) list.scrollTop = list.scrollHeight;
    else if (anchor?.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    updateFollowButton();
  }
  // ---------- 右栏页签：「会议理解」「助手对话」（2026-11-24 用户反馈：问答别淹没在纪要和时间流里）、「本场」（2026-12-12：发言人、词库、会话入口） ----------
  function switchTab(name) {
    asideTab = ['chat', 'room'].includes(name) ? name : 'minutes';
    root.dataset.asideTab = asideTab;
    root.querySelectorAll('[data-aside-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.asideTab === asideTab)));
    root.querySelectorAll('[data-aside-panel]').forEach(p => { p.hidden = p.dataset.asidePanel !== asideTab; });
    if (asideTab === 'chat') { const list = el('chat-list'); if (chatFollow) list.scrollTop = list.scrollHeight; }
    else closeBackstage();
    if (asideTab !== 'chat') el('quick-menu').open = false;
    syncBadge(state?.meeting);
    scrollGuard.check(root);
  }
  function syncBadge(m) {
    const n = chatBadge.sync(m, asideTab === 'chat' && !root.hidden), badge = el('chat-badge');
    badge.hidden = !n; badge.textContent = n ? String(n) : '';
    badge.title = n ? `${n} 条新回答` : '';
  }
  function chatContext(q, queue) {
    return { queueAhead: queue.has(q.id) ? queue.get(q.id) : null, engines: (state?.engines || []).map(e => e.id).join(','), backstageOpen: backstage?.id === q.id };
  }
  function renderChat(m) {
    const list = el('chat-list'), answers = m?.answers || [], queue = questionQueue(m), engines = state?.engines || [];
    const follow = chatReveal || nearBottom(list);
    const existing = new Map([...list.querySelectorAll(':scope > [data-answer]')].map(n => [n.dataset.answer, n]));
    let index = 0;
    for (const q of answers) {
      if (!q?.id) continue;
      const card = upsertCard(q, existing.get(q.id), queue, engines); existing.delete(q.id);
      if (list.children[index + 1] !== card) list.insertBefore(card, list.children[index + 1] || null); // 第 0 个是空状态说明
      index++;
    }
    for (const node of existing.values()) node.remove();
    el('chat-empty').hidden = index > 0;
    syncChatSummary(m);
    const alert = laneAlert(state, m), alertBox = el('lane-alert');
    alertBox.hidden = !alert; alertBox.dataset.kind = alert?.kind || '';
    if (el('lane-alert-text').textContent !== (alert?.text || '')) el('lane-alert-text').textContent = alert?.text || '';
    if (follow) list.scrollTop = list.scrollHeight;
    chatFollow = nearBottom(list); chatReveal = false;
    if (backstage) { renderBackstage(); syncBackstageFinal(); }
    syncChatTimer();
  }
  // 一张卡：版本没变（只是多出了字）就就地改文字；阶段等变了才整卡重画。
  function upsertCard(q, card, queue, engines) {
    const ctx = chatContext(q, queue), version = cardVersion(q, ctx);
    if (card && card.dataset.version === version) { patchPartial(card, q, ctx); return card; }
    const box = document.createElement('div');
    box.innerHTML = chatCardHtml(q, { markdown, queueAhead: ctx.queueAhead, engines, clock: clockText(q.queuedAt ?? q.at) });
    const next = box.firstElementChild;
    if (card?.querySelector('.meeting-chat-history')?.open) next.querySelector('.meeting-chat-history')?.setAttribute('open', '');
    citations(next); next.dataset.version = version; tickWait(next);
    if (card) card.replaceWith(next);
    return next;
  }
  function syncChatSummary(m) {
    const inFlight = (m?.answers || []).filter(isInFlight).length, busyBox = el('chat-busy');
    busyBox.hidden = !inFlight; const text = inFlight ? ` · ${inFlight} 题在答` : ''; if (busyBox.textContent !== text) busyBox.textContent = text;
    syncBadge(m);
  }
  // 抽屉开着时这题从在途变成完成/失败：补读一次后台记录，最后的 stderr 尾巴、退出码、结束时间才会出现。
  function syncBackstageFinal() {
    const q = backstage && findQuestion(backstage.id); if (!q) return;
    const now = isInFlight(q);
    if (backstage.wasInFlight && !now) void loadBackstage(true);
    backstage.wasInFlight = now;
  }
  // 出字时只改这张卡的文字和状态行，不整卡重画（选中、展开不丢）。
  function patchPartial(card, q, ctx) {
    const partial = isInFlight(q) ? String(q.live?.partial || '') : '', box = card.querySelector('.meeting-chat-partial');
    if (box && box.textContent !== partial) { box.textContent = partial; box.hidden = !partial; }
    const label = card.querySelector('.meeting-chat-label'), text = questionStatus(q, ctx).label;
    if (label && label.textContent !== text) label.textContent = text;
  }
  function clockText(at) { if (!Number.isFinite(at)) return ''; const d = new Date(at), p = n => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}`; }
  // 在途卡才跑 1 秒计时器（「已等 N 秒」只改数字）；后台抽屉开着且这题在途时同一个计时器每秒刷新记录。
  function syncChatTimer() {
    const need = (state?.meeting?.answers || []).some(isInFlight);
    if (need && !chatTimer) chatTimer = setInterval(() => {
      if (!root || root.hidden) return;
      tickWait(el('chat-list'));
      const q = backstage && findQuestion(backstage.id);
      if (q && isInFlight(q)) void loadBackstage();
    }, 1000);
    else if (!need && chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  }
  const findQuestion = qid => (state?.meeting?.answers || []).find(q => q.id === qid);
  // 主进程推送一题的阶段 / 流式文字：就地更新这一张卡，不等 2.5 秒轮询（契约第 2 节）。
  function onQuestionPush(_event, payload) {
    const m = state?.meeting;
    if (!root || !m || payload?.meetingId !== m.id) return;
    const before = findQuestion(payload.questionId)?.phase;
    const q = applyQuestionPush(m, payload);
    if (!q) return;
    // 阶段切换（启动、等首字、失败、完成）：推送不带步骤、引擎、错误原因，立即补拉一次状态（最多每 400ms 一次）。
    if (payload.phase && payload.phase !== 'streaming' && payload.phase !== before) scheduleDetailRefresh();
    // 只更新这一张卡（契约：推送就地更新，不整列重画）；阶段变了 upsertCard 会整卡重画这一张。
    const list = el('chat-list'), card = list.querySelector(`:scope > [data-answer="${CSS.escape(q.id)}"]`);
    if (!card) { renderChat(m); return; }
    const follow = nearBottom(list);
    upsertCard(q, card, questionQueue(m), state?.engines || []);
    syncChatSummary(m);
    if (follow) list.scrollTop = list.scrollHeight;
    if (backstage?.id === q.id) { renderBackstage(); syncBackstageFinal(); }
    syncChatTimer();
  }
  let detailTimer = null, detailAt = 0;
  function scheduleDetailRefresh() {
    if (detailTimer) return;
    const wait = Math.max(0, 400 - (Date.now() - detailAt));
    detailTimer = setTimeout(() => { detailTimer = null; detailAt = Date.now(); void refresh().catch(e => message(e.message, { fromPoll: true })); }, wait);
  }
  // 会议独立变更通知（不再借 company-assistant:changed）：页面隐藏时忽略，可见且状态/列表切换时及时补拉。
  function onMeetingChanged(_event, payload) {
    if (!root || root.hidden) return;
    if (payload?.stateChanged || payload?.removed) scheduleDetailRefresh();
  }
  // ---------- 看后台：右栏内抽屉 ----------
  function openBackstageFor(qid) {
    backstage = { id: qid, log: null, error: '', fallback: !!backstageUnsupported, loading: false, wasInFlight: isInFlight(findQuestion(qid)) };
    el('backstage').hidden = false; renderBackstage(); void loadBackstage();
  }
  function closeBackstage() { backstage = null; const box = el('backstage'); if (box) { box.hidden = true; box.innerHTML = ''; box.dataset.html = ''; } }
  async function loadBackstage(force = false) {
    const b = backstage; if (!b || b.fallback || !id) return;
    if (b.loading) { if (force) b.reload = true; return; } // 正在读：读完再补一次，不丢「结束时」那一读
    b.loading = true; b.reload = false;
    try { const log = await call('meeting-question-log', { meetingId: id, questionId: b.id }); if (backstage === b) { b.log = log; b.error = ''; } }
    catch (error) { if (backstage === b) { if (isMissingHandler(error)) { b.fallback = true; backstageUnsupported = true; } else b.error = error.message; } }
    finally { b.loading = false; }
    if (backstage === b) { renderBackstage(); if (b.reload) void loadBackstage(true); }
  }
  function renderBackstage() {
    const b = backstage, box = el('backstage'), q = b && findQuestion(b.id);
    if (!b || !q) { closeBackstage(); return; }
    const html = backstageHtml(q, currentLog(q.id), { engines: state?.engines || [], error: b.error, sessionNote: b.sessionNote });
    if (box.dataset.html === html) return;
    const lines = box.querySelector('.meeting-backstage-lines'), stick = !lines || nearBottom(lines), linesTop = lines?.scrollTop || 0;
    const menuOpen = box.querySelector('.meeting-engine-menu')?.open;
    const openLong = [...box.querySelectorAll('.meeting-backstage-long[open]')].map(d => d.dataset.long);
    box.innerHTML = html; box.dataset.html = html;
    if (menuOpen) box.querySelector('.meeting-engine-menu')?.setAttribute('open', '');
    for (const d of box.querySelectorAll('.meeting-backstage-long')) if (openLong.includes(d.dataset.long)) d.open = true;
    const nextLines = box.querySelector('.meeting-backstage-lines'); if (nextLines && !stick) nextLines.scrollTop = linesTop;
    const next = box.querySelector('.meeting-backstage-lines'); if (next && stick) next.scrollTop = next.scrollHeight;
  }
  // 新后端的记录到了用它；老后端（没有读取接口）用题目上的持久字段并注明；第一次读取还没回来时先显示持久字段、不下结论。
  function currentLog(qid) {
    const base = fallbackLog(findQuestion(qid), state?.meeting);
    if (backstage?.fallback) return base;
    return backstage?.log || { ...base, fallback: false };
  }
  // 问答控制（重答、取消）：老后端不认识的操作，说清是版本问题。
  async function questionControl(op, value) {
    if (!id) return;
    try { await call('meeting-control', { id, op, value }); }
    catch (error) {
      if (/不支持这个操作/.test(error.message)) throw new Error(({ reanswer: '换档重答', 'cancel-question': '取消这题', 'question-speed': '问答档位' })[op] + '需要新版 Hub 后端，当前版本还不支持。');
      throw error;
    }
    await refresh();
  }
  function firstVisibleRow(list) {
    const rows = list.children, top = list.getBoundingClientRect().top;
    if (root.dataset.hideTranscripts === 'true') return [...rows].find(n => n.offsetParent && n.getBoundingClientRect().bottom > top) || null;
    let lo = 0, hi = rows.length - 1, found = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid].getBoundingClientRect().bottom > top) { found = rows[mid]; hi = mid - 1; } else lo = mid + 1; }
    return found;
  }
  function renderNavigation(meeting) {
    const nav = meetingNavigation(meeting), box = el('topics');
    // 会中两栏（2026-12-12）：议题做成右栏纪要上方一排小标签（复用会后页的议题标签行）；还没整理出议题时会中不显示这一行（时间流就在左边）。
    root.dataset.navKind = nav.kind === 'topics' && nav.items.length ? 'topics' : 'time';
    const stamp = JSON.stringify([id, nav]);
    if (box.dataset.stamp !== stamp) {
      el('topics-label').textContent = nav.kind === 'topics' ? '议题' : '时间定位';
      el('topics-hint').textContent = nav.kind === 'topics' ? '来自纪要，点击回到出处' : '议题尚未整理，先按画面与重点回看';
      box.innerHTML = nav.items.map((t, i) => `<button class="meeting-topic" data-topic="${t.seq}" data-event="${t.seq}"><span>${i + 1}. ${esc(t.title)}</span><small>${time(t.at)}</small></button>`).join('') || '<p class="meeting-empty">采集开始后，这里会逐步留下定位入口。</p>';
      box.dataset.stamp = stamp;
    }
    markActive();
  }
  function thumbnails() {
    thumbsObserver?.disconnect();
    const meetingId = id;
    const queue = []; let active = 0;
    async function load(img) {
      const key = meetingId + ':' + img.dataset.thumb;
      try {
        let url = thumbGet(key);
        if (!url) {
          const asset = await call('meeting-asset', { id: meetingId, seq: Number(img.dataset.thumb) });
          const image = new window.Image(); image.src = 'data:image/jpeg;base64,' + asset.data;
          await image.decode();
          const canvas = document.createElement('canvas'); canvas.width = 240; canvas.height = Math.max(1, Math.round(240 * image.height / image.width));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          url = canvas.toDataURL('image/jpeg', .72); thumbSet(key, url);
        }
        if (id === meetingId && img.isConnected) { img.src = url; img.dataset.loaded = '1'; }
      } catch (error) { if (img.isConnected) { img.alt = '预览未加载，点击查看'; img.title = error.message; } }
      finally { active--; drain(); }
    }
    function drain() { while (active < 3 && queue.length) { active++; void load(queue.shift()); } }
    thumbsObserver = new window.IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) { thumbsObserver.unobserve(e.target); queue.push(e.target); }
      drain();
    }, { root: el('timeline'), rootMargin: '200px' });
    // 已加载的不再观察；缓存里有的直接贴上，不排队。
    el('timeline').querySelectorAll('img[data-thumb]:not([data-loaded])').forEach(img => {
      const url = thumbGet(meetingId + ':' + img.dataset.thumb);
      if (url) { img.src = url; img.dataset.loaded = '1'; } else thumbsObserver.observe(img);
    });
  }
  function thumbGet(key) { const url = thumbCache.get(key); if (url) { thumbCache.delete(key); thumbCache.set(key, url); } return url; }
  function thumbSet(key, url) { thumbCache.delete(key); thumbCache.set(key, url); while (thumbCache.size > THUMB_LIMIT) thumbCache.delete(thumbCache.keys().next().value); }
  // 材料位置（2026-11-19 用户反馈「升级后找不到以前会议的录屏、纪要」）：写明当前文件夹；旧目录并进来的、读不出的都说清在哪。
  function renderStorage(st) {
    if (!st) return;
    const where = `材料保存在 ${st.root}`, notes = [];
    for (const x of st.extra || []) notes.push(`另有 ${x.count} 场在以前的数据目录 ${x.dir}，已一并列出`);
    if (st.corrupt?.length) notes.push(`${st.corrupt.length} 场的记录文件读不出，原文件仍在 ${st.corrupt[0].dir}${st.corrupt.length > 1 ? ' 等处' : ''}`);
    for (const c of st.copies || []) notes.push(`这场会议在 ${c.dir} 还有一份（${({ older: '较旧', newer: '较新' })[c.relation] || '时间相同'}），当前显示的是 ${st.current}`);
    if (st.dataRootError) notes.push(st.dataRootError);
    if (el('storage-text').textContent !== where) { el('storage-text').textContent = where; el('storage-text').title = where; }
    const note = notes.join('；');
    if (el('storage-note').textContent !== note) { el('storage-note').textContent = note; el('storage-note').hidden = !note; }
  }
  async function refresh() {
    if (!root || !((root.isConnected && !root.hidden) || settingsOpen())) return; // 会议页隐藏且设置弹窗没开时任何入口都不拉，切回时 open() 全量补齐
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true; refreshAgain = false;
    try {
      // 手里有这场的版本就带上，只要增量；切回页面、换会议、上次出错后拉全量。
      const requested = id, pulled = await puller.pull(id, () => state);
      if (!pulled || requested !== id) return;
      if (pulled.retry) { refreshAgain = true; return; }
      const next = pulled.next;
      // 推送可能比这次轮询更新：旧轮询不把卡片退回去（partial 变短、完成闪回在答）。
      if (next.meeting && state?.meeting?.id === next.meeting.id) next.meeting = mergeQuestionState(state.meeting, next.meeting);
      state = next;
      const m = state.meeting, asr = state.asr || {};
      if (state.meetingError) message(`这场会议暂时读不出：${state.meetingError}。文件仍在原处，其他会议不受影响。`, { fromPoll: true });
      const history = '<option value="">历史会议…</option>' + state.meetings.map(x => `<option value="${esc(x.id)}" ${x.id === id ? 'selected' : ''}>${shortDate(x.startedAt)} ${esc(x.title)}${x.videoBytes ? ' · ' + size(x.videoBytes) : ''}</option>`).join('');
      renderSpeakers(m); renderGlossaryHints(m);
      // 还叫「未命名会议」的历史会议：菜单里给「一键补名」（2026-12-03）。
      const unnamed = state.meetings.filter(x => (!x.title || x.title === '未命名会议') && !['recording', 'paused'].includes(x.state)).length;
      el('autoname').hidden = !unnamed; el('autoname-text').textContent = unnamed ? `${unnamed} 场会议还没有名字` : '';
      const videoTotal = state.meetings.reduce((n, x) => n + (x.videoBytes || 0), 0);
      el('video-total').textContent = videoTotal ? `全部录像占用 ${size(videoTotal)}` : '';
      renderStorage(state.storage);
      renderResume(state.lastInterrupted);
      if (el('history').dataset.html !== history) { el('history').innerHTML = history; el('history').dataset.html = history; }
      const asrQueue = asr.queueText || '';
      el('asr').textContent = asr.error || (asr.progress ? '正在安装本地转写组件，可以先录音，装好后自动补转写。' : asr.phase) || (asr.upgrade ? `本地转写可用（旧引擎，较慢）。升级到新引擎更快、中文更准，约 ${asr.sizeText}。` : asr.ready ? `本地转写已就绪 · ${asr.voiceprint ? '自动区分发言人 · ' : ''}CPU 模式${asrQueue ? ' · ' + asrQueue : ''}` : `首次使用需下载本地转写组件（约 ${asr.sizeText || '300 MB'}，断了可续）；未安装也可先录音，之后补转写。`);
      asrBar(asr.progress);
      const speech = meetingAsrState(asr, m, state);
      el('setup-asr').textContent = speech.setupText;
      el('setup-asr-install').hidden = !speech.install;
      el('setup-asr-install').textContent = speech.installLabel;
      // r58：本地转写包的内源状态，最多每分钟刷新一次（render 很频繁）。
      if (!(Date.now() - Number(root.dataset.dlSourceAt || 0) < 60000)) { root.dataset.dlSourceAt = String(Date.now()); void require('./download-source-view').fill(root).catch(() => {}); if (settingsBlock && !root.contains(settingsBlock)) void require('./download-source-view').fill(settingsBlock).catch(() => {}); }
      all('[data-act="install"]').forEach(button => { button.disabled = speech.installing; });
      if (asr.ready) el('record-only-confirm').hidden = true;
      const phase = m ? recordingInterrupted() ? '已中断' : ({ recording: capture?.paused ? '已暂停' : '采集中', paused:'已暂停', ended:'已结束', interrupted:'采集已中断' })[m.state] : '尚未开始';
      el('record-label').textContent = phase;
      updateLiveStatus();
      el('record-dot').dataset.state = capture?.running && !capture.paused ? 'recording' : capture?.running ? 'paused' : m ? 'ended' : 'idle';
      el('footer-dot').dataset.state = m?.state === 'interrupted' || capture?.saveError ? 'error' : el('record-dot').dataset.state;
      root.dataset.phase = capture?.running ? 'live' : m ? 'review' : 'idle';
      root.dataset.recording = String(!!capture?.running && !capture.paused);
      root.dataset.thinking = String(!!m?.job && ['understand', 'question'].includes(m.job.kind) && m.job.state !== 'error' && !m.job.timedOut);
      const reviewing = root.dataset.phase === 'review', exportButton = root.querySelector('[data-act="export"]');
      const exportParent = root.querySelector(reviewing ? '.meeting-actions' : '.meeting-summary-heading');
      if (exportButton.parentElement !== exportParent) {
        if (reviewing) exportParent.prepend(exportButton); else exportParent.append(exportButton);
      }
      exportButton.classList.toggle('primary', reviewing);
      exportButton.querySelector('span').hidden = !reviewing;
      el('duration').textContent = time(m?.capturedMs);
      meters();
      el('clock').textContent = time(capture?.running ? capture.displayMs() : m?.capturedMs);
      if (!root.querySelector('.meeting-rename-input')) el('session-title').textContent = m?.title || '准备开始一场会议';
      el('rename-title').hidden = !m;
      el('source-label').textContent = m ? m.sourceName || '本地会议记录' : '选择共享窗口，让会议内容有据可查';
      el('progress').textContent = m ? `${phase} · 已采集 ${time(m.capturedMs)} · 转写至 ${time(m.transcribedMs)}${asrQueue ? '（' + asrQueue + '）' : ''} · 理解至 ${time(m.understoodMs)}` : '尚未开始采集 · 先选窗口和音源';
      for (const name of ['pause','stop']) root.querySelector(`[data-act="${name}"]`).disabled = !capture?.running;
      const cannotResume = capture?.paused && recordingInterrupted();
      const pauseButton = root.querySelector('[data-act="pause"]');
      if (cannotResume) pauseButton.disabled = true;
      pauseButton.title = cannotResume ? '这场不能再继续录了，请结束会议' : '';
      root.querySelector('[data-act="pause"]').classList.toggle('is-paused', !!capture?.paused);
      captionToggle?.render();
      for (const name of ['mark','snap']) root.querySelector(`[data-act="${name}"]`).disabled = !capture?.running || capture.paused;
      for (const name of ['understand','ask','export','formal-minutes']) root.querySelector(`[data-act="${name}"]`).disabled = !m;
      all('[data-act="retry-asr"]').forEach(b => { b.disabled = !m; });
      root.querySelector('[data-act="start"]').disabled = !!capture?.running || !el('record-only-confirm').hidden;
      root.querySelector('[data-act="pause"] span').textContent = capture?.paused ? '继续' : '暂停';
      root.querySelector('[data-act="retry-save"]').hidden = !(capture?.saveError || capture?.recorder?.error || capture?.recorder?.lifecycleError || capture?.recorder?.queue.length || capture?.queue.length);
      el('history').disabled = busy || !!capture?.running;
      for (const name of ['source','title','system','mic','low-overhead']) el(name).disabled = !!capture?.running;
      all('[data-crop]').forEach(input => { input.disabled = !!capture?.running; });
      const rec = m?.recording, replayable = canReplayFull(rec) || !!rec?.segments.some(replay.playable);
      for (const op of ['open-full','save-video']) root.querySelector(`[data-act="${op}"]`).disabled = !canReplayFull(rec);
      for (const op of ['play','extract']) root.querySelector(`[data-act="${op}"]`).disabled = !replayable;
      root.querySelector('[data-act="delete-video"]').disabled = !replayable || !!capture?.running;
      root.querySelector('[data-act="delete-meeting"]').disabled = !m || ['recording', 'paused'].includes(m.state) || !!capture?.running;
      el('seek').max = String(Math.max(0, (m?.capturedMs || 0) / 1000));
      // 录像补索引（m6）：进行中/等待/失败都写清，别让人以为「保存视频」「完整录像」卡死。
      const repair = understandingView.repairText(rec?.full);
      el('recording-status').textContent = rec?.deleted ? '录像已删除，纪要、转写和截图都保留' : rec ? `本地录像已保存至 ${time(rec.savedThrough)} · ${(rec.bytes / 1024 / 1024).toFixed(1)} MB${rec.full?.status === 'writing' ? ' · 保存中' : ''}${repair ? ' · ' + repair : ''}` : m ? '此会议没有录像，仍可查看截图与录音' : '材料仅保存到本机';
      el('recording-status').title = m?.hwEncode ? `显卡编码：${HW_ENCODE_LABELS[m.hwEncode] || HW_ENCODE_LABELS.unknown}` : '';
      for (const op of ['open-full', 'save-video']) root.querySelector(`[data-act="${op}"]`).title = repair;
      el('gaps').textContent = [...(rec?.gaps || []), ...(rec?.openGap ? [{...rec.openGap,end:null}] : [])].map(g => `${time(g.at)}—${g.end==null || g.open ? '未恢复' : time(g.end)} ${g.reason}`).join('；');
      const waited = m?.job?.sentAt ? Math.max(0, Math.round((Date.now() - m.job.sentAt) / 1000)) : 0;
      // 按实际路线写（走接口时是「公司模型接口」「部门 API key 接口」，不写 CodeAgent）。
      const route = routeView(state);
      renderRoute(route);
      const aiName = route?.interface ? route.who : String(m?.engineLabel || state.engineCurrent || 'CodeAgent').split(' · ')[0];
      // 右上角「⚙」入口写这场会议实际用的理解引擎（没开会时写「会议所选」），不写泛称「⚙ Agent」；
      // 经 data-route-label 交给入口模块（renderer/feature-agent-settings.js），重挂时也不丢。
      const actions = root.querySelector('.meeting-topbar .meeting-actions');
      if (actions) {
        const { label: routeLabel, title: routeTitle } = meetingEntryRoute({ route, meeting: m, engineCurrent: state.engineCurrent, aiName });
        actions.dataset.routeLabel = routeLabel;
        actions.dataset.routeTitle = routeTitle;
        // 按钮文字和悬停提示由入口模块在同一处一起算（切换引擎后两者同时变，不会一个新一个旧）；入口模块没装上时就地写同样的两样。
        if (!window.__featureAgents?.applyRoute?.(actions, 'meeting')) {
          const entry = actions.querySelector('[data-feature-agent="meeting"]');
          if (entry) { entry.textContent = '⚙ ' + routeLabel; entry.title = `${actions.dataset.routeTitle} · 点开选择 Agent 与模型`; }
        }
      }
      // 理解线此刻在哪一步（契约 7.1 understandingStage.text，已是白话、引擎名取实际）；老后端退回原来的写法。
      const stageText = understandingView.stageLine(state);
      const jobText = stageText || (!m?.job ? '' : m.job.state === 'error' ? (m.job.kind === 'question' ? '回答失败，可重试' : '理解失败，可重试')
        : m.job.kind === 'prime' ? `${aiName} 正在预热（${waited} 秒）` : m.job.kind === 'question' ? `正在回答提问（${waited} 秒）` : `${aiName} 正在整理（${waited} 秒）`);
      el('understanding-status').textContent = m ? `第 ${m.revision} 版 · 理解至 ${time(m.understoodMs)}${jobText ? ' · ' + jobText : m.summary ? ' · 来源可点击回查' : ` · 等待 ${aiName} 理解`}${m.lastDuration && !m.job ? ` · 上轮用时 ${Math.round(m.lastDuration / 1000)} 秒` : ''}` : '采集、本地转写与会议理解独立进行';
      // 一眼看出这一轮改了什么（模型写的「本轮小结」），不用逐条对比纪要。
      if (m?.lastChange && !m.job) el('understanding-status').textContent += ` · 刚更新：${m.lastChange.length > 40 ? m.lastChange.slice(0, 40) + '…' : m.lastChange}`;
      el('understanding-status').title = m?.lastChange ? '本轮变化：' + m.lastChange : '';
      const reviewNotice = reviewing && !!(speech.pending || speech.reviewFailed);
      if (reviewNotice) el('understanding-status').textContent = m.summary ? `第 ${m.revision} 版 · 理解至 ${time(m.understoodMs)}` : '';
      renderUnderstandingHealth(m, reviewNotice);
      // 会议专属 CodeAgent：状态、速度档、自动间隔、打开会话（2026-10-25）。
      const agent = m?.agent?.state || (m?.sessionId ? 'ready' : 'none');
      const agentBox = el('agent-state'); agentBox.dataset.state = m?.job && m.job.state !== 'error' && m.job.kind !== 'prime' ? 'busy' : agent;
      const who = aiName; /* 底栏也用实际引擎名（engineLabel → engineCurrent），不硬写 CodeAgent */
      agentBox.querySelector('span').textContent = route?.interface ? route.footer(m, !!(m?.job && m.job.state !== 'error')) : !m ? `${who} 未启动` : agent === 'starting' ? `${who} 预热中` : agent === 'error' ? `${who} 启动异常` : m.job && m.job.state !== 'error' ? `${who} 工作中` : `${who} 已就绪`;
      agentBox.title = m?.engineLabel ? '会议 AI：' + m.engineLabel : '';
      // 会议伴侣此刻的状态收进体检面板顶部；有体检圆点时状态行只在出错时还显示它（样式按 footer[data-health]）。
      lastCompanion = m ? { text: agentBox.querySelector('span').textContent, sub: jobText || '' } : null;
      syncHealth(); renderHealth();
      // 跳转后台（renderer/backstage-jump.js）：底栏 AI 状态旁的「后台」看会议理解会话；状态点读会话表，不新增 IPC 和定时器。
      const bsSlot = el('bs-slot'), bsId = m?.sessionId || '';
      if (bsSlot && bsSlot.dataset.sid !== bsId) { bsSlot.dataset.sid = bsId; bsSlot.innerHTML = backstageJump.backstageButtonHtml({ sessionId: bsId, from: 'meeting' }); }
      root.querySelectorAll('[data-speed]').forEach(b => { const on = b.dataset.speed === (m?.speed || 'normal'); b.setAttribute('aria-checked', String(on)); b.disabled = !m; });
      const settingsLine = m ? `仅此会议：${m.title || '未命名会议'}` : '新会议默认设置';
      if (el('settings-meeting').textContent !== settingsLine) el('settings-meeting').textContent = settingsLine;
      root.querySelector('[data-act-local="open-agent"]').disabled = !m?.sessionId || !openSession;
      // 会议 AI（2026-11-08）：本机装了、接上了模型的终端都列出来，自动 = 按评测排出的推荐；能选时旧的「快速档模型」收起来。
      renderOptions(route);
      const questionSessionButton = root.querySelector('[data-act-local="open-question-agent"]');
      questionSessionButton.hidden = !m?.questionSessionId;
      questionSessionButton.disabled = !m?.questionSessionId || !openSession;
      // 问答档位：本场默认（契约 questionSpeed），与纪要档位互不影响；老后端没有这个字段时按「快速」显示。
      const qspeed = m?.questionSpeed || state.questionSpeed || 'fast';
      root.querySelectorAll('[data-qspeed]').forEach(b => { b.setAttribute('aria-checked', String(b.dataset.qspeed === qspeed)); b.disabled = !m; });
      el('qspeed-hint').textContent = QSPEED_HINT[qspeed] || '';
      // 新后端的理解出错已在「会议理解」tab 顶部带原因和按钮显示，提示条不再重复；问答异常在「助手对话」顶部。
      const pollError = state.recordingError || (state.understandingStage || reviewNotice ? '' : m?.error) || ('questionLaneError' in state ? '' : m?.questionError) || m?.asrError || rec?.full?.durationError;
      if (pollError) message(pollError, { fromPoll: true });
      else if (!state.meetingError) dismissedMessage = '';
      renderFlow(m); renderChat(m); renderNavigation(m); renderReviewHero(m, speech);
      // 纪要文本没变就不重跑 Markdown 与消毒（长纪要每 2.5 秒一次很费）。
      const nextSummaryKey = (m?.id || '') + '\u0000' + (m?.summary || '') + '\u0000' + reviewNotice;
      if (summaryKey !== nextSummaryKey) {
        const summary = el('summary'), html = m?.summary ? markdown(plainMinutes(m.summary)) : reviewNotice ? '' : EMPTY_SUMMARY;
        if (summary.dataset.html !== html) { summary.innerHTML = html; citations(summary); summary.dataset.html = html; }
        summaryKey = nextSummaryKey;
      }
      scrollGuard.check(root);
    } finally { refreshing = false; if (refreshAgain) { refreshAgain = false; void refresh().catch(e => message(e.message)); } }
  }
  // ---------- 会议体检（2026-12-12 会议第 1 期）：底部状态行的小圆点 + 点开的小面板（renderer/company-meeting-health.js） ----------
  // 录制中、会议页在前台时每 10 秒读一次 company-assistant:meeting-health；会后换到哪场就读一次（后台留下的峰值与结论）。
  // 后端没有这个 IPC 或返回空：圆点不显示、不报错；没有这个 IPC 时本次运行不再读。
  const HEALTH_MS = 10000;
  let health = null, healthFor = null, healthTimer = null, healthMissing = false, healthBusy = false, healthAgain = false, healthWasLive = false, lastCompanion = null;
  async function loadHealth() {
    if (healthMissing || !root || root.hidden || !id) return;
    if (healthBusy) { healthAgain = true; return; } // 读的路上换了会议：读完再按新场读一次，不丢
    const meetingId = id; healthBusy = true; healthAgain = false;
    try { const r = await call('meeting-health', { id: meetingId }); if (meetingId === id) health = meetingHealth.validHealth(r) ? r : null; }
    catch (error) { if (isMissingHandler(error)) { healthMissing = true; stopHealth(); } if (meetingId === id) health = null; }
    finally { healthBusy = false; }
    renderHealth();
    if (healthAgain) { healthAgain = false; void loadHealth(); }
  }
  function syncHealth() {
    const live = !!capture?.running && !!root && !root.hidden && !healthMissing;
    if (live && !healthTimer) { healthTimer = setInterval(() => { void loadHealth(); }, HEALTH_MS); healthFor = id; void loadHealth(); }
    else if (!live) { stopHealth(); if (healthWasLive && healthFor === id) void loadHealth(); } // 刚结束：补读一次，拿本场峰值小结
    healthWasLive = live;
    if (healthFor !== id) { healthFor = id; health = null; renderHealth(); if (id && !live && !root?.hidden) void loadHealth(); }
  }
  function stopHealth() { if (healthTimer) { clearInterval(healthTimer); healthTimer = null; } }
  function renderHealth() {
    if (!root) return;
    const dot = el('health-dot'), panel = el('health-panel'), v = meetingHealth.healthDot(health, { ended: !capture?.running });
    dot.hidden = !v; root.querySelector('.meeting-footer').dataset.health = v ? 'on' : '';
    if (!v) { if (!panel.hidden) toggleHealthPanel(false); return; }
    if (dot.dataset.level !== v.level) dot.dataset.level = v.level;
    if (dot.title !== v.title) dot.title = v.title;
    if (!panel.hidden) paintHealthPanel();
  }
  function paintHealthPanel() {
    const panel = el('health-panel'), html = meetingHealth.healthPanelHtml(health, { companion: lastCompanion, ended: !capture?.running });
    if (panel.dataset.html !== html) { panel.innerHTML = html; panel.dataset.html = html; }
  }
  function toggleHealthPanel(open) {
    const panel = el('health-panel'), dot = el('health-dot'), show = open ?? panel.hidden;
    panel.hidden = !show || dot.hidden; dot.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) paintHealthPanel();
  }
  // 意外中断后的一行提示（R51）：最近一场会议录制中途闪退、界面崩溃或重新载入时，顶部提示已保存到哪，给「继续录制」「查看记录」。
  function renderResume(li) {
    const box = el('resume'), show = !!li && !capture?.running;
    box.hidden = !show; if (!show) return;
    const text = li.auto ? (li.kind === 'left' ? `《${li.title || '未命名会议'}》离会后没有回来，已自动停止并保存到 ${time(li.savedMs)}。会还没开完可以接着录` : li.kind === 'quiet' ? `《${li.title || '未命名会议'}》录制中长时间没有声音，已自动停止并保存到 ${time(li.savedMs)}。会还没开完可以接着录` : `《${li.title || '未命名会议'}》共享结束后一直没有声音，已自动停止并保存到 ${time(li.savedMs)}。会还没开完可以接着录`) : `上次录制《${li.title || '未命名会议'}》意外中断，已保存到 ${time(li.savedMs)}`;
    if (el('resume-text').textContent !== text) { el('resume-text').textContent = text; el('resume-text').title = li.reason ? `${li.auto ? '停止原因' : '中断原因'}：${li.reason}` : ''; }
  }
  // 「继续录制」：接着往中断的那一场里录。共享窗口优先用原来那个（按名字找），声音来源沿用原来的。
  // 原窗口找不到时回到准备页（只有准备页露出选窗网格），让人在网格里选好再点一次；第二次点时不重刷列表，免得冲掉刚选的。
  async function continueInterrupted() {
    const li = state?.lastInterrupted; if (!li) throw new Error('没有可以继续的中断会议');
    if (capture?.running) throw new Error('已有会议在采集，请先结束它');
    const m = (await call('meeting-status', { id: li.id }))?.meeting; if (!m || m.id !== li.id) throw new Error('这场会议暂时读不出，请稍后再试');
    // 正在挑窗口（原窗口找不到后让人选的，或上次打开失败、点了「释放并重试」）：用当前选中的，不按名字覆回旧窗口。
    const picking = root.dataset.resumePick === li.id;
    if (!picking || !sourceList.length) await action('sources');
    await protectionGate(''); // 加密会议先说清楚，不被「原窗口找不到」盖住
    const select = root.querySelector('[data-m="source"]'), same = !picking && sourceList.find(s => s.name && s.name === m.sourceName);
    if (same) { select.value = same.id; preview(); }
    else if (!picking) {
      if (id) selectMeeting(''); root.dataset.resumePick = li.id; // 先切空白页（会清挑选状态）再记下
      throw new Error(`原来共享的窗口「${m.sourceName || '未记录'}」现在找不到了，请在下面选好要共享的窗口，再点一次「继续录制」`);
    }
    const selected = select.value; if (!selected) throw new Error('先刷新并选择共享窗口');
    const crop = {}; for (const k of ['x', 'y', 'w', 'h']) crop[k] = Number(one(`[data-crop="${k}"]`).value) / 100;
    if (Object.values(crop).some(v => !Number.isFinite(v)) || crop.x < 0 || crop.y < 0 || crop.w <= 0 || crop.h <= 0 || crop.x + crop.w > 1 || crop.y + crop.h > 1) throw new Error('截图区域应在画面范围内');
    const tracks = Array.isArray(m.audio) ? m.audio : [], audio = { system: tracks.includes('system'), mic: tracks.includes('mic') };
    const meetingId = li.id;
    // 先打开共享窗口和声音，再把会议改回「采集中」：设备打不开时这一场仍是「已中断」，什么都不动。
    const next = new MeetingCapture({ document, window, save: x => call('meeting-capture', { id: meetingId, ...x }), status: message, segment: true, lowOverhead: m.lowOverhead === true, hwEncode: m.hwEncode || hwProbeResult?.hwEncode || 'unknown', keep: [capture?.running && capture] });
    next.micOff = micOffId === meetingId;   // 这场关过本人麦克风：断线重接、接着录都还关着
    // 打不开时记住「正在挑窗口」，「释放并重试」接着用这次选的窗口；打开成功才清掉。
    root.dataset.resumePick = li.id;
    await openDevices(next, selected, audio, 'continue');
    delete root.dataset.resumePick;
    let resumeAt;
    try { const r = await call('meeting-control', { id: meetingId, op: 'continue' }); resumeAt = r?.meeting?.resumeAt ?? r?.meeting?.capturedMs ?? 0; }
    catch (e) { try { await next.dispose(); } catch (_) { /* 设备关不上不掩盖原因 */ } throw e; }
    next.offsetMs = resumeAt;
    id = meetingId; resetPlayer(); capture = next; capture.start(crop); await attachPreview(capture); view('live'); el('setup').open = false;
    message(next.warning || `已接着录，从 ${time(resumeAt)} 往后记；之前的截图、原话、纪要和录像都保留。`);
  }
  // 打开共享画面和声音。画面被占用时 MeetingCapture 已自己释放 Hub 的残留并重试过一次；仍不行就在提示条旁亮出「释放并重试」，
  // 并尽量说出是哪类程序在占用（只读进程名，从不结束别的程序）。
  async function openDevices(next, selected, audio, op) {
    el('release-retry').hidden = true;
    await protectionGate(selected);
    message('正在打开共享画面…'); // 点下即有反馈；超过 2 秒由 MeetingCapture 报「已用 N 秒」，重试时报「正在释放并重试」
    try { await next.open(selected, audio); }
    catch (e) {
      if (e.code !== 'MEETING_DEVICE_BUSY') throw e;
      message('共享画面打不开，正在查看是哪类程序占着…');
      let holders = [], guarded = false, timer, timer2;
      // 同时核一次所选窗口是否刚被设了防录屏（列表是早先取的）。只对窗口核；查完占用程序后最多再等 1 秒，没结果就按原来的「被占用」说。
      const asked = String(selected).startsWith('window:') ? Promise.resolve().then(() => call('meeting-protection-check', { ids: [selected] })).catch(() => null) : null;
      try { holders = (await Promise.race([call('meeting-device-holders'), new Promise(r => { timer = setTimeout(() => r(null), 4000); })]))?.holders || []; } catch (_) { /* 认不出就不写 */ }
      finally { clearTimeout(timer); }
      if (asked) try { guarded = (await Promise.race([asked, new Promise(r => { timer2 = setTimeout(() => r(null), 1000); })]))?.results?.[selected] === true; } finally { clearTimeout(timer2); }
      if (guarded) {
        const src = sourceList.find(s => s.id === selected) || { id: selected, name: '' };
        src.protected = true; src.recommended = false; renderSourceGrid(); preview();
        throw protectedError(isMeetingWindow(src) ? PROTECTED_TEXT : PROTECTED_WINDOW_TEXT);
      }
      // 原因写好了才亮出「释放并重试」：不出现「空提示条 + 按钮」，也不在查进程时就被点（那时整页还在忙）。
      lastStartOp = op; el('release-retry').hidden = false;
      // 程序名逐个翻译后再拼：整串「A、B」查不到词条，英文模式会露出中文；分隔符跟着界面语言走。
      const i18n = require('../core/i18n'), names = holders.map(h => i18n.translate(h)).join(i18n.isEnglish() ? ', ' : '、');
      throw new Error(holders.length ? `${e.message}。这台电脑上正开着：${names}，可以先关掉它的录屏或共享` : e.message);
    }
  }
  // 加密会议（会议发起人开了加密，会议软件给会议窗口设了系统级防录屏）：公司安全控制，Hub 不绕过。
  // 12-17 定（B）：认出会议窗口开了防录屏就一律不录——画面和声音都不录，选屏幕也不录；只提示一句，不亮「释放并重试」。
  // 别的（非会议）窗口开了防录屏：只是这个窗口录不了，换一个就行。
  const PROTECTED_TEXT = '这场会议开了加密，HUB-H 不录制；请会后使用会议自带纪要';
  const PROTECTED_WINDOW_TEXT = '所选窗口开了防录屏，HUB-H 不录制它的画面；请换一个窗口';
  const isMeetingWindow = s => /^window:/.test(String(s?.id || '')) && meetingRank(s.name) < 2;
  // encryptedSeen：上次核出「有加密会议」（含列表里没有的会议窗口）；只有再核明确「没有」才清掉，核不出来时仍按加密挡住。
  let encryptedSeen = false;
  const encryptedMeeting = () => sourceList.find(s => s.protected && isMeetingWindow(s)) || null;
  function protectedError(text = PROTECTED_TEXT) {
    el('release-retry').hidden = true;
    return Object.assign(new Error(text), { code: 'MEETING_SOURCE_PROTECTED' });
  }
  // 开始 / 继续录制前按现状逐个核：列表里的云会议窗口和所选窗口（列表是早先取的，可能漏标或后来才开加密）。
  // 有会议窗口开了防录屏 → 一律不录；只是所选的非会议窗口开了 → 这个窗口不录。都不去试打开设备。
  // 已标了防录屏的：只有明确核出「没保护」才解除；核不出来（超时、出错）仍按防录屏挡住。没标的：核不出来就照原路。
  // 核过且放行的结果 5 秒内复用（「开始」在转写确认前已核过，打开设备时不再核一遍）。
  let gate = { key: '', at: 0 };
  async function protectionGate(selected) {
    // 选屏幕、列表里也没有会议窗口时同样要查：打开会议页后才进的加密会议不在列表里，只能靠枚举全部窗口认出。
    const ids = [...new Set([...sourceList.filter(isMeetingWindow).map(s => s.id), ...(String(selected).startsWith('window:') ? [selected] : [])])];
    const key = ids.join('|') || '-';
    if (gate.key === key && Date.now() - gate.at < 5000 && !ids.some(id => sourceList.find(s => s.id === id)?.protected)) return gate.sure;
    if (ids.some(id => sourceList.find(s => s.id === id)?.protected)) message('正在确认会议是否开了加密…');
    let timer;
    const now = await Promise.race([Promise.resolve().then(() => call('meeting-protection-check', { ids })).catch(() => null), new Promise(r => { timer = setTimeout(() => r(null), 3000); })]).finally(() => clearTimeout(timer));
    let changed = false;
    for (const id of ids) {
      const src = sourceList.find(s => s.id === id), v = now?.results?.[id];
      if (typeof v !== 'boolean' || !src || !!src.protected === v) continue; // 核不出来：保留原标记
      src.protected = v; src.recommended = rankSources([{ ...src, protected: v }])[0].recommended; changed = true;
    }
    if (changed) { renderSourceGrid(); preview(); }
    if (now?.encrypted === true) encryptedSeen = true; else if (now?.encrypted === false) encryptedSeen = false;
    if (encryptedSeen || encryptedMeeting()) throw protectedError();
    const chosen = sourceList.find(s => s.id === selected);
    if (chosen?.protected || (!chosen && now?.results?.[selected] === true)) throw protectedError(PROTECTED_WINDOW_TEXT);
    // sure：明确核出没有加密会议、所选窗口也没有防录屏；核不出来是 false（用户自己点开始时照旧放行，替用户开录时不放行）。
    gate = { key, at: Date.now(), sure: now?.encrypted === false && (!String(selected).startsWith('window:') || now?.results?.[selected] === false) };
    return gate.sure;
  }
  // 「释放并重试」：只停 Hub 自己还握着的采集（不在录的），再按上次的方式重新开始。
  async function releaseAndRetry() {
    el('release-retry').hidden = true;
    const freed = releaseStale([capture?.running && capture]);
    message(freed ? `已释放 Hub 自己残留的 ${freed} 路采集，正在重新开始…` : '正在重新打开共享画面…');
    // 刷新可选画面：窗口关掉又重开后旧的窗口编号已失效，不刷新会一直报「读不到」。选中的窗口还在就保留。
    // 选中的窗口编号失效（窗口关掉重开）时按原窗口名重找；找不到就让人重选，不静默退回列表第一项。
    const select = root.querySelector('[data-m="source"]'), keep = select.value, keepName = sourceList.find(s => s.id === keep)?.name || '';
    await action('sources');
    await protectionGate(''); // 加密会议先说清楚，不被「原窗口找不到」盖住
    const again = sourceList.find(s => s.id === keep) || (keepName && sourceList.find(s => s.name === keepName));
    if (again) { select.value = again.id; renderSourceGrid(); preview(); }
    else if (keep) { lastStartOp = ''; throw new Error(`原来选的窗口「${keepName || '未记录'}」现在找不到了，请在下面重新选好要共享的窗口，再点开始`); }
    if (lastStartOp === 'continue') return continueInterrupted();
    return action(lastStartOp || 'start', { retry: true });
  }
  // 自动停止（#2253）：共享断开后连续几分钟没声音，按「结束会议」同一条路径停止并保存，不弹确认；
  // 停完在提示条和顶部横条说清楚，并给「继续录制」。会议页不在前台时另发一条 Hub 提示。别的录制操作在跑就等下一轮再看。
  async function autoStopIfDue() {
    const c = capture, kind = c?.autoStopReason?.();
    if (!kind || busy || running.has('stop')) return;
    c.autoStopTried = true; running.add('stop'); busy = true; el('history').disabled = true;
    const reason = kind === 'quiet' ? `录制中连续 ${Math.round(c.longQuietMs / 60000)} 分钟没有声音` : `共享结束后连续 ${Math.round(c.autoStopQuietMs / 60000)} 分钟没有声音`;
    const toast = (text, level) => { if (root.hidden && typeof window.showToast === 'function') try { window.showToast(text, level); } catch (_) { /* 提示失败不影响录制收尾 */ } };
    message(reason + '，正在自动停止并保存…');
    try {
      await action('stop', { auto: reason, autoKind: kind });
      message(reason + '，已自动停止并保存。会还没开完？点顶部「继续录制」接着录。');
      toast('会议录制已自动停止并保存（' + reason + '）。会还没开完可在会议页点「继续录制」。', 'info');
    } catch (e) {
      message('想自动停止并保存，但没完成：' + e.message);
      toast('会议录制自动停止没完成，请打开会议页处理：' + e.message, 'warning');
    } finally { running.delete('stop'); busy = false; void refresh().catch(e => message(e.message)); }
  }
  async function action(op, { retry = false, auto = '', autoKind = '' } = {}) {
    if (op === 'live') { evidenceRequest++; view('live'); return; }
    if (op === 'new') { if (capture?.running) throw new Error('请先点「结束会议」，没存完的内容会留在这一场里。'); selectMeeting(''); el('title').value = ''; el('title').focus({ preventScroll: true }); await action('sources'); return; }
    if (op === 'sources') {
      if ([PROTECTED_TEXT, PROTECTED_WINDOW_TEXT].includes(root.querySelector('[data-m="message"]').textContent)) message(''); // 刷新后按新列表重新判断
      // 列表在独立小进程里取，第一次要 2–3 秒：网格还空着时先给一句进行中，失败时清掉（错误照常由外层提示）。
      const grid = el('source-grid'), firstLoad = !sourceList.length && grid && !grid.children.length;
      if (firstLoad) grid.innerHTML = '<p class="meeting-source-loading" role="status">正在列出可共享的窗口…</p>';
      let r; try { r = await call('meeting-sources'); } catch (error) { if (firstLoad && grid.querySelector('.meeting-source-loading')) grid.innerHTML = ''; throw error; }
      const select = root.querySelector('[data-m="source"]'), before = new Map(sourceList.map(s => [s.id, !!s.protected]));
      // 这次没识别成：同一窗口沿用上次的防录屏标记，不当成「没保护」。
      const unsure = new Set(r.protectionKnown === false ? (r.sources || []).map(s => s.id) : (r.unknownIds || []));
      sourceList = rankSources((r.sources || []).map(s => unsure.has(s.id) && before.get(s.id) ? { ...s, protected: true } : s)); select.innerHTML = sourceList.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join(''); select.value = initialSource(sourceList, pickedSource); renderSourceGrid(); preview();
      // 会议开了加密：刷新后就说一句（不自动换来源）。
      if (!capture?.running) { if (encryptedMeeting()) { el('release-retry').hidden = true; message(PROTECTED_TEXT); } else if (sourceList.find(s => s.id === select.value)?.protected) { el('release-retry').hidden = true; message(PROTECTED_WINDOW_TEXT); } }
      return; }
    if (op === 'install') { if (settingsOpen()) settingsNote('正在开始安装本地转写组件…'); await call('meeting-asr-install'); if (settingsOpen()) settingsNote('已开始安装本地转写组件，进度见下方；可以关掉设置，装好后自动补转写。'); await refresh(); return; }
    if (op === 'autoname') {
      message('正在补名…');
      const r = await call('meeting-autoname');
      message(r.named.length ? `已给 ${r.named.length} 场会议补上名字${r.left ? `；另有 ${r.left} 场没找到可用的名字，打开后点标题旁的笔可手动改` : ''}` : '没找到可用的名字（当天没有 WeLink 会议记录，纪要里也没有议题）；打开会议后点标题旁的笔可手动改');
      el('history').dataset.html = ''; return;
    }
    if (op === 'cancel-record-only') { micOffNext = null; el('record-only-confirm').hidden = true; const start = root.querySelector('[data-act="start"]'); start.disabled = false; start.focus({ preventScroll: true }); return; }
    if (op === 'start' || op === 'start-without-asr') {
      const selected = root.querySelector('[data-m="source"]').value; if (!selected) throw new Error('先刷新并选择共享窗口');
      // 防录屏窗口在「只录不转写」确认之前就挡住，不先弹确认再报错。
      try { await protectionGate(selected); } catch (e) { el('record-only-confirm').hidden = true; throw e; }
      if (op === 'start' && !state?.asr?.ready) {
        el('record-only-confirm').hidden = false;
        root.querySelector('[data-act="start-without-asr"]').focus({ preventScroll: true });
        return;
      }
      if (op === 'start-without-asr' && el('record-only-confirm').hidden && !retry) return;
      el('record-only-confirm').hidden = true;
      const crop = {}; for (const k of ['x', 'y', 'w', 'h']) crop[k] = Number(one(`[data-crop="${k}"]`).value) / 100;
      if (Object.values(crop).some(v => !Number.isFinite(v)) || crop.x < 0 || crop.y < 0 || crop.w <= 0 || crop.h <= 0 || crop.x + crop.w > 1 || crop.y + crop.h > 1) throw new Error('截图区域应在画面范围内');
      const audio = { system: root.querySelector('[data-m="system"]').checked, mic: root.querySelector('[data-m="mic"]').checked };
      const hwInfo = await ensureHwProbe();
      // 非用户手选时在开录前按当前剩余物理内存与显卡探测结果再算一次，避免打开页面后内存变紧没跟上。
      if (lowOverheadSource !== 'user') applyLowOverhead();
      const lowOverhead = el('low-overhead').checked; lowOverheadChoice.saveChoice(window.localStorage, lowOverhead, globalLowOverhead(), lowOverheadSource === 'user' ? 'user' : 'auto');
      const preferences = startDefaults(defaults, state);
      if ((preferences.engine && !state.engines.some(x => x.id === preferences.engine))
        || (preferences.fastModel && !state.models?.some(x => x.id === preferences.fastModel))) {
        el('defaults').open = true;
        throw new Error('默认模型暂不可用，请在「新会议默认设置」里重新选择或改用自动。');
      }
      let captureId;
      const next = new MeetingCapture({ document, window, save: r => call('meeting-capture', { id: captureId, ...r }), status: message, lowOverhead, hwEncode: hwInfo.hwEncode, keep: [capture?.running && capture] });
      next.micOff = !!micOffNext && Date.now() < micOffNext.until && micOffNext.hwnds.includes((/^window:(\d+):/.exec(selected) || [])[1]);   // 桌宠上选过「不录我的麦克风」，只管那场会议的窗口
      await openDevices(next, selected, audio, op);
      root.querySelector('[data-m="mic"]').checked = audio.mic;
      try { const r = await call('meeting-start', { defaults: preferences, title: root.querySelector('[data-m="title"]').value, sourceName: sourceList.find(s => s.id === selected)?.name, audio: Object.keys(audio).filter(k => audio[k]), hwEncode: hwInfo.hwEncode, ...(lowOverhead ? { lowOverhead: true } : {}) }); id = captureId = r.meeting.id; micOffId = next.micOff ? id : ''; micOffNext = null; resetPlayer(); capture = next; capture.start(crop); await attachPreview(capture); view('live'); el('setup').open = false; message([next.warning, next.micOff && next.micStream ? '按你在桌宠上的选择，没录你的麦克风；想录就在桌宠上点「重新录我的麦克风」' : '', r.diskWarning].filter(Boolean).join('；') || (lowOverhead ? '已开始低开销录制（画面 720p、每秒 2 帧）。声音和转写照常；' : '已开始连续录屏。') + '原始画面和声音本地留底，CodeAgent 默认只读取提炼图文；截图区域不裁掉原始录像。'); }
      catch (e) {
        let cleanupError;
        try { await next.dispose(); } catch (error) { cleanupError = error; }
        if (capture === next) {
          if (cleanupError || next.queue.length || next.saving || next.recorder?.queue.length || next.recorder?.saving) {
            next.running = true; next.paused = true; next.ending = true;
            throw new Error('会议没能开始：' + e.message + '。请先点「重试保存」，再点「结束会议」。');
          }
          try { await call('meeting-control', { id: captureId, op: 'stop' }); }
          catch (error) { next.running = true; next.ending = true; throw error; }
          next.running = false; capture = null;
        }
        throw cleanupError || e;
      }
    } else if (op === 'continue') await continueInterrupted();
    else if (op === 'release-retry') { await releaseAndRetry(); return; }
    else if (op === 'retry-save') { await capture?.retry(); message(capture?.ending || capture?.released ? '已补存好，请再点一次「结束会议」。' : capture?.recorder?.full?.recorder.state === 'inactive' ? '已补存好。录像已中断，请点「结束会议」，再新开一场。' : '已重试保存，点击继续恢复采集。'); }
    else if (op === 'pause') { if (capture.paused) { capture.assertCanResume(); await call('meeting-control', { id, op: state.meeting.state === 'paused' ? 'resume' : 'auto', value: state.meeting.autoUnderstand }); capture.resume(); } else { await capture.pause(); await call('meeting-control', { id, op: 'pause' }); } }
    else if (op === 'stop') {
      await capture.stop(); capture.running = true;
      // Keep ownership until the meeting service confirms its terminal state, including a lost reply.
      try { await capture.wait(call('meeting-control', { id, op: 'stop', ...(auto ? { value: { auto: true, kind: autoKind, reason: auto } } : {}) }), '会议还没结束完，请稍后再点一次「结束会议」，先别关 Hub。'); }
      catch (error) {
        let confirmed;
        try { confirmed = await capture.wait(call('meeting-status', { id }), '会议还没结束完，请稍后再点一次「结束会议」，先别关 Hub。'); } catch (_) {}
        if (confirmed?.meeting?.id !== id || confirmed.meeting.state !== 'ended') throw error;
      }
      capture.running = false;
      el('live').srcObject = null; capture.stillCanvas = null; delete root.querySelector('.meeting-stage').dataset.still; const latest = state.meeting?.events.filter(e => e.kind === 'slide').at(-1); if (latest) await showEvidence(latest.seq); else view('empty'); message('采集已结束，剩余转写和会后复核继续处理。');
    }
    else if (op === 'snap') await capture.frame(true);
    else if (op === 'mark') { if (capture.paused) throw new Error('请先继续采集'); capture.enqueue({ kind: 'mark', at: capture.elapsed(), text: root.querySelector('[data-m="note"]').value || '重点' }); root.querySelector('[data-m="note"]').value = ''; await capture.frame(true); }
    else if (op === 'open-folder') { await call('meeting-open-folder', { id }); }
    else if (op === 'export') { if (!id) throw new Error('先选择会议'); await call('meeting-export', { id }); }
    else if (op === 'formal-minutes') { if (!id) throw new Error('先选择会议'); const requested = id; await call('meeting-control', { id: requested, op: 'formal-minutes' }); if (id === requested) { chatReveal = true; switchTab('chat'); message('正在按模板整理会议纪要，结果会出现在「助手对话」里。'); } }
    else if (op === 'open-full') { if (!id) throw new Error('先选择会议'); await call('meeting-open-full', { id }); }
    else if (op === 'play' && playback && !el('player').paused) { el('player').pause(); return; }
    else if (op === 'delete-video') { if (!id) throw new Error('先选择会议'); const done = await call('meeting-delete-video', { id }); if (!done.canceled) { resetPlayer(); message(`录像已删除，腾出 ${size(done.freed)}。纪要、转写和截图都保留。`); await refresh(); } }
    else if (op === 'delete-meeting') {
      if (!id) throw new Error('先选择会议');
      const target = id, m = state?.meeting?.id === target ? state.meeting : null, title = m?.title || '这场会议';
      const video = m?.recording?.bytes ? `，含录像 ${size(m.recording.bytes)}` : '';
      const ok = await require('./ui-feedback').confirmHubAction(`删除「${title}」${video}？\n纪要、原话、截图、录音和录像都会删掉，不能恢复。只删这一场，其他会议和专业词库不受影响。${state?.storage?.copies?.length ? '\n另一个目录还有这场会议的一份，下一步再选要不要一起删。' : ''}`,
        { document, title: '删除这场会议？', acceptLabel: '删除这场会议', danger: true });
      if (!ok || id !== target) return;
      // 同一场在别的目录还有一份：再问一次要不要一起删，默认（取消、Esc）只删当前显示的这份。
      const copies = state?.storage?.copies || [];
      const alsoCopies = copies.length > 0 && await require('./ui-feedback').confirmHubAction(`另一个目录还有这场会议的一份（${({ older: '较旧', newer: '较新' })[copies[0].relation] || '时间相同'}）：\n${copies.map(c => c.dir).join('\n')}\n\n默认只删当前显示的这份，另一份留在原处、不再显示；选「一起删」会把它也删掉，不能恢复。`,
        { document, title: '另一份也删吗？', acceptLabel: '一起删', cancelLabel: '只删显示的这份', danger: true });
      if (id !== target) return;
      const done = await call('meeting-delete', { id: target, alsoCopies });
      const keptNote = done.kept?.length ? `另一份仍在 ${done.kept[0]}，已不再显示。` : '';
      selectMeeting(''); message(done.warning || `已删除「${done.title || title}」，其他会议不受影响。${keptNote}`); await refresh(); return;
    }
    else if (op === 'save-video') { if (!id) throw new Error('先选择会议'); const saved = await call('meeting-save-video', { id }); if (saved.file) message('视频已保存：' + saved.file); }
    else if (op === 'play') { const rec=state.meeting?.recording, first=canReplayFull(rec)?rec.full:rec?.segments.find(replay.playable); await playAt(Number(root.querySelector('[data-m="seek-seconds"]').value)*1000 || first?.at || 0,true); }
    else if (op === 'extract') { const at=playback ? playbackTime(root.querySelector('[data-m="player"]').currentTime) : Number(root.querySelector('[data-m="seek-seconds"]').value)*1000; const requested = id; const result=await call('meeting-frames',{id,timesMs:[Math.round(at)]}); if(requested!==id)return; view('evidence', '录像回查'); const frame=result.frames[0]; root.querySelector('[data-m="evidence"]').innerHTML=`<p>录像回查 · ${time(frame.at)}</p><img class="meeting-slide" src="data:image/jpeg;base64,${frame.data}" alt="从录像提取的画面">`; addPptLookup(frame.path); }
    else if (op === 'ask') { const input = el('question'), value = input.value, requested = id; if (!requested) throw new Error('先选择会议'); await call('meeting-control', { id: requested, op: 'ask', value }); if (id === requested) { if (input.value === value) input.value = ''; chatReveal = true; switchTab('chat'); } }
    else { if (!id) throw new Error('先选择会议'); await call('meeting-control', { id, op }); }
    await refresh();
  }
  function preview() {
    const s = sourceList.find(s => s.id === root.querySelector('[data-m="source"]').value); el('preview').src = s?.thumbnail || '';
    root.querySelectorAll('[data-source-id]').forEach(b => { const on = b.dataset.sourceId === s?.id; b.classList.toggle('is-on', on); b.setAttribute('aria-checked', String(on)); });
  }
  // 共享窗口缩略图网格：只是原下拉框的另一种选法，选中后同步下拉框（2026-11-04 定稿 C）。
  const hasThumb = t => typeof t === 'string' && t.length > 0 && (!t.startsWith('data:') || (t.includes(',') && t.length > t.indexOf(',') + 8));
  function renderSourceGrid() {
    el('source-grid').innerHTML = sourceList.map(s => `<button type="button" class="meeting-source" role="radio" data-source-id="${esc(s.id)}" title="${esc(s.protected ? `${s.name}：开了防录屏，画面不能被录制` : s.name)}">${hasThumb(s.thumbnail) ? `<img src="${esc(s.thumbnail)}" alt="">` : '<span class="meeting-source-ph" aria-hidden="true"></span>'}<span>${s.recommended ? '<em class="meeting-source-tag">推荐</em>' : s.protected ? '<em class="meeting-source-tag is-protected">防录屏</em>' : ''}${esc(s.name)}</span></button>`).join('');
  }
  // 「会议理解」tab 顶部：卡在哪、为什么、能点什么；会议 AI 用的是谁、来自哪里。
  function renderUnderstandingHealth(m, reviewNotice) {
    const line = m ? understandingView.engineLine(state) : '', lineBox = el('engine-line');
    lineBox.hidden = !line; if (lineBox.textContent !== line) lineBox.textContent = line;
    const alert = m ? understandingView.understandingAlert(reviewNotice ? { pendingClose: state.pendingClose, lifecycle: state.lifecycle } : state,
      { live: !!capture?.running }) : null, box = el('und-alert');
    box.hidden = !alert; box.dataset.tone = alert?.tone || '';
    if (el('und-alert-text').textContent !== (alert?.text || '')) el('und-alert-text').textContent = alert?.text || '';
    el('und-alert-sub').hidden = !alert?.sub; if (el('und-alert-sub').textContent !== (alert?.sub || '')) el('und-alert-sub').textContent = alert?.sub || '';
    const ops = (alert?.ops || []).map(o => `<button type="button" class="ca-btn" data-und-op="${esc(o.op)}">${esc(o.label)}</button>`).join('');
    if (el('und-alert-ops').dataset.html !== ops) { el('und-alert-ops').innerHTML = ops; el('und-alert-ops').dataset.html = ops; }
  }
  // 换引擎：优先在会议页内展开轻量设置浮层（不遮挡正在看的会议纪要）；也可一键切到完整设置弹窗，弹窗不在时回退提示。
  function closeInlineSettingsPop() {
    if (!inlineSettingsPop) return;
    inlineSettingsPop.hidden = true;
    const cfgHost = document.querySelector?.('#cfg-meeting-section [data-meeting-settings-host]');
    if (cfgHost && settingsBlock && settingsBlock.parentElement !== cfgHost) cfgHost.append(settingsBlock);
  }
  function openInlineSettingsPop() {
    if (!root || !root.isConnected || root.hidden || typeof document.createElement !== 'function') return false;
    build();
    if (!inlineSettingsPop) {
      inlineSettingsPop = document.createElement('div');
      inlineSettingsPop.className = 'meeting-inline-settings-pop';
      inlineSettingsPop.dataset.m = 'inline-settings-pop';
      inlineSettingsPop.setAttribute('role', 'dialog');
      inlineSettingsPop.setAttribute('aria-label', '会议引擎与设置');
      inlineSettingsPop.style.cssText = 'position:fixed;top:52px;right:20px;z-index:860;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 84px);overflow-y:auto;padding:12px 14px;border-radius:12px;background:var(--hw-surface,var(--surface-raised,#fff));color:var(--hw-text-1,var(--fg-default,#182431));border:1px solid var(--hw-line,var(--border-subtle,#dce1e8));box-shadow:0 12px 36px rgba(24,36,49,.16);';
      inlineSettingsPop.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--hw-line,var(--border-subtle,#e6e9ef));"><strong style="font-size:13.5px;flex:1;">会议引擎与设置（改完即生效）</strong><button type="button" class="ca-btn" data-inline-settings="full" style="font-size:12px;padding:2px 8px;">完整设置 ›</button><button type="button" class="ca-btn" data-inline-settings="close" aria-label="关闭" style="font-size:13px;padding:2px 7px;">✕</button></div><div data-inline-settings-body></div>';
      root.append(inlineSettingsPop);
      inlineSettingsPop.addEventListener('click', ev => {
        const act = ev.target?.closest?.('[data-inline-settings]')?.dataset?.inlineSettings;
        if (act === 'close') { ev.stopPropagation(); closeInlineSettingsPop(); return; }
        if (act === 'full') {
          ev.stopPropagation();
          closeInlineSettingsPop();
          const pick = el('engine-field')?.hidden ? el('fast-model') : el('engine');
          void openMeetingSettings({ window, focus: pick }).then(ok => { if (!ok) message('会议 AI 和快速档模型在「设置 › 模型与账号 › 会议功能」里换。'); }).catch(err => message(err.message));
          return;
        }
        // settingsBlock 自带独立 onClick 监听，挂在页内浮层时不继续冒泡到 root 以防重复触发
        if (settingsBlock && settingsBlock.contains?.(ev.target)) ev.stopPropagation();
      });
      document.addEventListener?.('mousedown', ev => {
        if (inlineSettingsPop && !inlineSettingsPop.hidden && !inlineSettingsPop.contains?.(ev.target)) closeInlineSettingsPop();
      }, true);
      document.addEventListener?.('keydown', ev => {
        if (inlineSettingsPop && !inlineSettingsPop.hidden && ev.key === 'Escape') { ev.stopPropagation(); closeInlineSettingsPop(); }
      }, true);
    }
    const body = inlineSettingsPop.querySelector('[data-inline-settings-body]');
    if (body && settingsBlock && settingsBlock.parentElement !== body) body.append(settingsBlock);
    inlineSettingsPop.hidden = false;
    settingsNote('');
    const pick = el('engine-field')?.hidden ? el('fast-model') : el('engine');
    try { pick?.focus?.({ preventScroll: true }); } catch {}
    return true;
  }
  function pickEngine() {
    if (openInlineSettingsPop()) return;
    ensureSettings(document.querySelector('#cfg-meeting-section [data-meeting-settings-host]'));
    const pick = el('engine-field').hidden ? el('fast-model') : el('engine');
    void openMeetingSettings({ window, focus: pick }).then(ok => { if (!ok) message('会议 AI 和快速档模型在「设置 › 模型与账号 › 会议功能」里换。'); }).catch(err => message(err.message));
  }
  // 会后大卡片的头部：会议名、版本与时长等真实读数（纯展示）。
  function renderReviewHero(m, speech) {
    const box = el('review-hero'); if (!box) return;
    if (!m) { if (box.dataset.html) { box.innerHTML = ''; box.dataset.html = ''; } return; }
    const slides = (m.events || []).filter(e => e.kind === 'slide').length, minutes = Math.round((m.capturedMs || 0) / 60000);
    const op = speech.reviewAction;
    const attr = ['install', 'retry-asr'].includes(op) ? `data-act="${op}"` : `data-und-op="${esc(op)}"`;
    const action = op ? `<button class="ca-btn" ${attr}${op === 'install' && speech.installing ? ' disabled' : ''}>${esc(speech.reviewLabel)}</button>` : '';
    const extra = op === 'retry-asr' && state.understandingStage?.ops?.includes('skip-failed-asr')
      ? '<button class="ca-btn" data-und-op="skip-failed-asr">跳过失败段出纪要</button>'
      : op === 'install-codeagent' || op === 'pick-engine' ? '<button class="ca-btn" data-und-op="understand">重新整理</button>'
      : op === 'understand' ? '<button class="ca-btn" data-und-op="pick-engine">换引擎</button>' : '';
    const html = `<div class="hw-row"><span class="hw-tag ${speech.reviewReady ? 'green' : speech.reviewFailed?.tone === 'red' ? 'red' : 'amber'}" title="${esc(speech.reviewFailed?.detail || '')}">${esc(speech.reviewText)}</span>${action}${extra}<span class="hw-meta">${esc(shortDate(m.startedAt))} · 第 ${esc(m.revision ?? 0)} 版</span></div>`
      + `<h2>${esc(m.title || '本地会议记录')}</h2>`
      + `<div class="hw-facts"><div><b>${minutes}<span> 分钟</span></b><small>会议时长</small></div><div><b>${slides}</b><small>张画面</small></div><div><b>${(m.events || []).filter(e => e.kind === 'mark').length}</b><small>条重点</small></div><div><b>${m.answers?.length || 0}</b><small>条问答</small></div></div>`;
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  }
  const globalLowOverhead = () => window.__hubLowOverhead?.isEnabled?.() === true;
  function applyLowOverhead() {
    if (!root || capture?.running) return;
    const metrics = lowOverheadChoice.readMachineMetrics({ hwEncode: hwProbeResult?.hwEncode || 'unknown' });
    const decision = lowOverheadChoice.resolveLowOverhead(lowOverheadChoice.readChoice(window.localStorage), globalLowOverhead(), metrics);
    el('low-overhead').checked = decision.on;
    lowOverheadSource = decision.source;
    const reasonEl = el('low-overhead-reason');
    if (reasonEl) { reasonEl.textContent = decision.reason || ''; reasonEl.hidden = !decision.reason; }
  }
  // 建页面（只建一次）：会议页第一次打开、或设置弹窗第一次打开（要挂「会议」分组的控件）时建。
  // 没挂进文档时轮询、刷新都不跑（refresh 先看 root.isConnected），建了也不多花开销。
  function build() {
    if (root) return;
    {
      root = document.createElement('section'); root.className = 'company-meeting'; root.dataset.phase = 'idle'; root.innerHTML = meetingTemplate();
      const holder = document.createElement('div'); holder.innerHTML = meetingSettingsTemplate(); settingsBlock = holder.firstElementChild;
      const onClick = e => {
        const button = e.target.closest('[data-act]'); if (button && !button.disabled) {
          // 提问、截图、记重点等各自防重，不被别的按钮没跑完挡掉（以前点了会被静默丢弃）；录制生命周期类操作互斥。
          const act = button.dataset.act, exclusive = EXCLUSIVE_ACTS.has(act);
          if (!(exclusive && busy) && !running.has(act)) {
            running.add(act); if (exclusive) { busy = true; el('history').disabled = true; } button.disabled = true;
            void action(act).catch(e => fail(e.message)).finally(() => { running.delete(act); if (exclusive) busy = false; button.disabled = false; void refresh().catch(e => message(e.message)); });
          }
        }
        if (!e.target.closest('.meeting-more')) el('more').open = false;
        if (!e.target.closest('.meeting-quick-menu') && el('quick-menu').open) el('quick-menu').open = false;
        if (e.target.closest('[data-act-local="dismiss"]')) dismissMessage();
        if (e.target.closest('[data-act-local="view-interrupted"]') && state?.lastInterrupted && !capture?.running) selectMeeting(state.lastInterrupted.id);
        if (e.target.closest('[data-act-local="dismiss-resume"]') && state?.lastInterrupted) { const mid = state.lastInterrupted.id; el('resume').hidden = true; void call('meeting-control', { id: mid, op: 'dismiss-interruption' }).then(() => refresh()).catch(err => message(err.message)); }
        if (e.target.closest('[data-act-local="meeting-settings"]')) { el('more').open = false; pickEngine(); }
        if (e.target.closest('[data-act-local="rename-title"]')) startRename();
        if (e.target.closest('[data-act-local="add-hints"]')) addGlossaryHints();
        const transcriptToggle = e.target.closest('[data-act-local="toggle-transcript"]');
        if (transcriptToggle) { const hide = root.dataset.hideTranscripts !== 'true'; root.dataset.hideTranscripts = String(hide); transcriptToggle.setAttribute('aria-pressed', String(hide)); transcriptToggle.textContent = hide ? '显示时间流中的原话' : '隐藏时间流中的原话'; }
        if (e.target.closest('[data-act-local="health"]')) toggleHealthPanel();
        else if (!e.target.closest('.meeting-health-panel') && root.contains(e.target)) toggleHealthPanel(false);
        if (e.target.closest('[data-act-local="live-toggle"]')) { liveWanted = !liveWanted; syncPreview(); }
        if (e.target.closest('[data-act-local="expand-viewer"]')) setViewerExpanded(!root.querySelector('.meeting-viewer').classList.contains('is-expanded'));
        if (e.target.closest('[data-act-local="latest"]')) el('timeline').scrollTop = el('timeline').scrollHeight;
        if (e.target.closest('[data-act-local="open-agent"]') && state?.meeting?.sessionId && openSession) void openSession(state.meeting.sessionId).catch(err => message(err.message));
        if (e.target.closest('[data-act-local="open-question-agent"]') && state?.meeting?.questionSessionId && openSession) void openSession(state.meeting.questionSessionId).catch(err => message(err.message));
        const tab = e.target.closest('[data-aside-tab]'); if (tab) switchTab(tab.dataset.asideTab);
        const undOp = e.target.closest('[data-und-op]'); if (undOp && id && !undOp.disabled) {
          if (undOp.dataset.undOp === 'pick-engine') pickEngine();
          else { undOp.disabled = true; void call('meeting-control', { id, op: undOp.dataset.undOp }).then(() => refresh()).catch(err => message(err.message)).finally(() => { undOp.disabled = false; }); }
        }
        const qspeed = e.target.closest('[data-qspeed]'); if (qspeed && id && !qspeed.disabled) void questionControl('question-speed', qspeed.dataset.qspeed).catch(err => message(err.message));
        const reanswer = e.target.closest('[data-reanswer]'); if (reanswer && id && !reanswer.disabled) {
          reanswer.disabled = true; const value = { id: reanswer.dataset.reanswer };
          if (reanswer.dataset.speedTo) value.speed = reanswer.dataset.speedTo; if (reanswer.dataset.engineTo) value.engine = reanswer.dataset.engineTo;
          chatReveal = true; void questionControl('reanswer', value).catch(err => message(err.message)).finally(() => { reanswer.disabled = false; });
        }
        const cancelQ = e.target.closest('[data-cancel-question]'); if (cancelQ && id && !cancelQ.disabled) { cancelQ.disabled = true; void questionControl('cancel-question', cancelQ.dataset.cancelQuestion).catch(err => message(err.message)).finally(() => { cancelQ.disabled = false; }); }
        const openLog = e.target.closest('[data-backstage]'); if (openLog) openBackstageFor(openLog.dataset.backstage);
        if (e.target.closest('[data-backstage-close]')) closeBackstage();
        const copyLog = e.target.closest('[data-backstage-copy]'); if (copyLog) { const q = findQuestion(copyLog.dataset.backstageCopy); if (q) void Promise.resolve().then(() => require('electron').clipboard.writeText(logText(q, currentLog(q.id)))).then(() => { copyLog.textContent = '已复制'; }).catch(err => message(`复制未完成：${err.message}`)); }
        const sessionLog = e.target.closest('[data-open-backstage-session]'); if (sessionLog) void openUnderstandingBackstage(sessionLog.dataset.openBackstageSession, sessionLog);
        if (e.target.closest('[data-act-local="lane-engine"]')) pickEngine();
        const laneBs = e.target.closest('[data-act-local="lane-backstage"]'); if (laneBs) void backstageJump.jumpToBackstage(laneBs, state?.meeting?.sessionId || '', 'meeting');
        const retry = e.target.closest('[data-retry-question]'); if (retry && id && !retry.disabled) { retry.disabled = true; void call('meeting-control', { id, op: 'retry-question', value: retry.dataset.retryQuestion }).then(() => refresh()).catch(err => message(err.message)).finally(() => { retry.disabled = false; }); }
        const followup = e.target.closest('[data-followup-question]'); if (followup) { const q = state?.meeting?.answers?.find(q => q.id === followup.dataset.followupQuestion); if (q) { switchTab('chat'); el('question').value = q.q; el('question').focus({ preventScroll: true }); scrollGuard.check(root); } }
        const copy = e.target.closest('[data-copy-answer]'); if (copy) {
          const body = copy.closest('[data-answer]')?.querySelector('.meeting-answer-body');
          // 同时放纯文本和带格式的 HTML：贴进邮件、文档保留表格和标题，贴进纯文本框仍是干净文字。
          if (body) { copy.disabled = true; void Promise.resolve().then(() => require('electron').clipboard.write({ text: body.innerText.trim(), html: body.innerHTML })).then(() => { copy.textContent = '已复制'; }).catch(err => message(`复制未完成：${err.message}`)).finally(() => { copy.disabled = false; }); }
        }
        const findPpt = e.target.closest('[data-find-ppt]'); if (findPpt) void showEvidence(Number(findPpt.dataset.findPpt)).then(file => file && lookupPpt(file)).catch(err => message(err.message));
        const findImage = e.target.closest('[data-find-image]'); if (findImage) void lookupPpt(findImage.dataset.findImage).catch(err => message(err.message));
        const openPpt = e.target.closest('[data-ppt-open]'); if (openPpt) void call('ppt-open', { id: openPpt.dataset.pptOpen }).then(r => { if (r.pageFocused === false) message('原文件已打开，请手动切到候选页面。'); }).catch(err => message(err.message));
        const speedButton = e.target.closest('[data-speed]'); if (speedButton && id && !speedButton.disabled) void call('meeting-control', { id, op: 'speed', value: speedButton.dataset.speed }).then(() => refresh()).catch(err => message(err.message));
        const quick = e.target.closest('[data-quick]'); if (quick) { el('quick-menu').open = false; switchTab('chat'); el('question').value = quick.dataset.quick; el('question').focus({ preventScroll: true }); const ask = root.querySelector('[data-act="ask"]'); if (!ask.disabled) ask.click(); }
        const event = e.target.closest('[data-event]'); if (event) {
          const seq = Number(event.dataset.event), entry = state.meeting?.events.find(x => x.seq === seq);
          if (event.dataset.topic) { const row = el('timeline').querySelector(`:scope > [data-flow-key="event-${seq}"]`); scrollWithin(el('timeline'), row, 'center'); scrollGuard.check(root); }
          if (entry && event.closest('.meeting-flow') && entry.kind !== 'slide' && !capture?.running && canReplayAt(entry.at)) { activeSeq = seq; markActive(); void playAt(entry.at, true).catch(e => message(e.message)); }
          else void showEvidence(seq).catch(e => message(e.message));
        }
        const sourceTile = e.target.closest('[data-source-id]'); if (sourceTile && !capture?.running) { const select = el('source'); select.value = sourceTile.dataset.sourceId; select.dispatchEvent(new window.Event('change', { bubbles: true })); }
        const frame=e.target.closest('[data-play-at]');if(frame)void playAt(Number(frame.dataset.playAt),true).catch(e=>message(e.message));
      };
      root.addEventListener('click', onClick); settingsBlock.addEventListener('click', onClick);
      // 决策 6-A（Codex P1-3/P1-4；与 27084e13d 零冲突）：捕获阶段拦截 [data-m="install-codeagent"]，
      // 保留底部原默认绑定供无 IPC 单测退回；有 IPC 时先核 codeagent:available，明确 installed===false 且无报错才安装。
      const installCodeAgent = e => {
        const btn = e.target?.closest?.('[data-m="install-codeagent"],[data-und-op="install-codeagent"]');
        if (!btn || btn.disabled) return;
        const inPage = btn.hasAttribute('data-und-op');
        if (!ipcRenderer && !inPage) return;
        e.stopImmediatePropagation?.();
        e.stopPropagation?.();
        if (!ipcRenderer) { window.__hubAccountsOpenSetup?.(); return; }
        void runMeetingInstallCodeAgent({
          btn, event: e, ipcRenderer, document, window, settingsNote: inPage ? text => message(text) : settingsNote,
          showRetry: () => { el('model-catalog-retry').hidden = false; },
          modelSync, refresh,
          setInstallRun: r => { installRun?.stop?.(); installRun = r; },
          setLoginFocus: fn => {
            if (loginFocusRetry) window.removeEventListener('focus', loginFocusRetry);
            loginFocusRetry = fn;
            if (fn) window.addEventListener('focus', fn);
          },
        });
      };
      settingsBlock.addEventListener('click', installCodeAgent, true);
      root.addEventListener('click', installCodeAgent, true);
      root.querySelector('[data-m="source"]').addEventListener('change', e => { pickedSource = e.target.value; if (root.querySelector('[data-m="message"]').textContent === PROTECTED_WINDOW_TEXT) message(''); preview(); }); // 人手选过的窗口，刷新列表时不被推荐项覆盖
      // 「低开销」录制开关：打开页面时按上次选择、全局低开销模式和本机状态（显卡编码 / 可用物理内存 / 核数）定默认值；
      // 全局模式切换或探测完成时没在录就跟着刷新；用户手动改过就尊重（meeting-low-overhead.js）。
      applyLowOverhead();
      void ensureHwProbe().then(() => applyLowOverhead());
      window.__hubLowOverhead?.onChange?.(applyLowOverhead);
      el('low-overhead').addEventListener('change', e => {
        lowOverheadSource = 'user';
        lowOverheadChoice.saveChoice(window.localStorage, e.target.checked, globalLowOverhead(), 'user');
        const reasonEl = el('low-overhead-reason');
        if (reasonEl) { reasonEl.textContent = ''; reasonEl.hidden = true; }
      });
      root.addEventListener('keydown', e => {
        if (e.key === 'Escape' && el('more').open) { el('more').open = false; el('more').querySelector('summary').focus({ preventScroll: true }); }
        if (e.key === 'Escape' && el('quick-menu').open) { el('quick-menu').open = false; el('quick-menu').querySelector('summary').focus({ preventScroll: true }); }
        if (e.key === 'Escape' && !el('health-panel').hidden) { toggleHealthPanel(false); el('health-dot').focus({ preventScroll: true }); }
      });
      el('timeline').addEventListener('scroll', updateFollowButton, { passive: true });
      el('chat-list').addEventListener('scroll', () => { chatFollow = nearBottom(el('chat-list')); }, { passive: true });
      if (ipcRenderer && !pushBound) {
        pushBound = true;
        ipcRenderer.on('company-assistant:meeting-question', onQuestionPush);
        ipcRenderer.on('company-assistant:meeting-changed', onMeetingChanged);
      }
      if (ipcRenderer && !captionToggle) {
        // 字幕开关走采集对象：开成功后采集开始切短句送识别；ok:false 原样交回开关显示原因（不经 call，call 会把 ok:false 变成异常丢掉原因）。
        const raw = (channel, payload) => ipcRenderer.invoke('company-assistant:' + channel, payload);
        captionToggle = createCaptionToggle({ root, ipc: ipcRenderer, getMeetingId: () => id, isRecording: () => !!capture?.running && !capture.paused && !capture.ending,
          setCaption: (meetingId, enabled) => capture ? capture.toggleCaption(raw, meetingId, enabled) : raw('meeting-caption:set', { meetingId, enabled }),
          onOff: () => capture?.setCaption(null) });
      }
      // 全天伴侣：开关与列表各自问主进程，和这场会议录不录无关。
      if (ipcRenderer && !unmountPetSwitch) unmountPetSwitch = require('./company-meeting-pet').mountPetSwitch({ root, ipcRenderer });
      if (ipcRenderer && !companionToggle) companionToggle = createCompanionToggle({ root, ipc: ipcRenderer });
      root.querySelector('[data-m="history"]').addEventListener('change', e => selectMeeting(e.target.value));
      void call('meeting-glossary', {}).then(r => { if (document.activeElement !== el('glossary')) el('glossary').value = r.text || ''; }).catch(() => {});
      el('glossary').addEventListener('change', e => { void call('meeting-glossary-save', { text: e.target.value }).then(r => message(`专业词库已保存：${r.terms.length} 个词${r.fixes.length ? `，${r.fixes.length} 条替换（对之后的转写生效）` : ''}`)).catch(err => message(err.message)); });
      el('speakers').addEventListener('change', e => { const sid = e.target.dataset?.speaker; if (id && sid) void call('meeting-control', { id, op: 'speaker-name', value: { id: Number(sid), name: e.target.value } }).then(() => refresh()).catch(err => message(err.message)); });
      for (const prefix of ['', 'default-']) {
        for (const name of ['interval', 'engine', 'fast-model']) settingControl(prefix, name);
        el(prefix + 'engine').addEventListener('focus', () => { readCatalog(); });
      }
      el('install-codeagent').addEventListener('click', () => { try { window.__hubAccountsOpenSetup?.(); } catch (e) { message(e.message); } });
      el('model-catalog-retry').addEventListener('click', () => { void modelSync.retry(); });
      el('note').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); root.querySelector('[data-act="mark"]').click(); } });
      el('question').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); root.querySelector('[data-act="ask"]').click(); } });
      const player = el('player'), playIcon = () => root.querySelector('.meeting-play').classList.toggle('is-playing', !player.paused);
      for (const type of ['play', 'pause', 'ended']) player.addEventListener(type, playIcon);
      meterTimer = setInterval(() => { if (capture?.running && !root.hidden) meters(); }, 150);
      autoStopTimer = setInterval(() => { if (capture?.running) void autoStopIfDue(); }, 5000); // 会议页隐藏时也看：录制在后台照常跑
      root.querySelector('[data-m="seek"]').addEventListener('change',e=>{root.querySelector('[data-m="seek-seconds"]').value=e.target.value;void playAt(Number(e.target.value)*1000,false).catch(e=>message(e.message));});
            player.addEventListener('timeupdate',()=>{if(!playback)return;const at=playbackTime(player.currentTime);root.querySelector('[data-m="seek"]').value=String(at/1000);root.querySelector('[data-m="play-time"]').textContent=time(at);root.querySelector('[data-m="seek-seconds"]').value=(at/1000).toFixed(1);});
      el('rate').addEventListener('change',e=>{const rate=Number(e.target.value);player.defaultPlaybackRate=rate;player.playbackRate=rate;});
      player.addEventListener('ended',()=>{if(!playback)return;const next=replay.nextSegment(state.meeting?.recording,playback.segment);if(next){if(next.at>playback.segment.end+1000)message(`跳过未录制时段 ${time(playback.segment.end)}—${time(next.at)}`);void playAt(Math.max(next.at,playback.segment.end),true).catch(e=>message(e.message));}});
      poll = setInterval(() => {
        if (root.hidden && !settingsOpen()) return; // 隐藏时不拉：采集和问答推送都不依赖它，切回时 open() 立即全量刷新；设置弹窗开着「会议」分组时照常拉
        const slow = window.__hubLowOverhead?.isEnabled?.() === true, now = Date.now();
        if (slow && now - lastPollAt < POLL_LOW_OVERHEAD_MS - 100) return;
        lastPollAt = now; void refresh().catch(e => message(e.message, { fromPoll: true }));
      }, POLL_MS);
    }
  }
  function renderOptions(route) {
    const m = state.meeting, engines = state.engines || [];
    const defaultLine = el('default-route');
    defaultLine.hidden = !route?.line; defaultLine.textContent = route?.line || '';
    const recommended = engines.find(x => x.id === state.recommendedEngine);
    const engineHtml = `<option value="">自动${recommended ? ' · ' + esc(recommended.label) : ''}</option>` + engines.map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('');
    const modelHtml = `<option value="">自动${state.defaultFastModel ? ' · ' + esc(state.defaultFastModel) : ' · 沿用当前模型'}</option>` + (state.models || []).map(x => `<option value="${esc(x.id)}">${esc(x.label || x.id)}</option>`).join('');
    // 选中会议时只更新设置弹窗，准备区隐藏。没有打开会议时两处同步。
    for (const prefix of m ? [''] : ['', 'default-']) {
      el(prefix + 'engine-field').hidden = !engines.length || !!route?.interface;
      el(prefix + 'fast-model-field').hidden = engines.length > 0 || !!route?.interface;
      for (const [name, html] of [['interval', ''], ['engine', engineHtml], ['fast-model', modelHtml]]) {
        const select = el(prefix + name);
        const value = m ? SETTING_NOW[name](m) : String(defaults[name === 'fast-model' ? 'fastModel' : name]);
        const choices = name === 'engine' ? engines : state.models || [];
        const missing = html && value && !choices.some(x => x.id === value);
        const options = missing ? html + `<option disabled value="${esc(value)}">${esc(value)}（不可用）</option>` : html;
        const changed = options && select.dataset.html !== options;
        if (changed) { select.innerHTML = options; select.dataset.html = options; }
        if (changed || document.activeElement !== select || select.dataset.meeting !== (id || '')) select.value = value;
        select.dataset.meeting = id || '';
        select.disabled = !!id && m?.id !== id;
      }
    }
  }
  const SETTING_NOW = { interval: m => String(m.autoUnderstand === false ? 0 : (m.autoIntervalMin ?? 1)), engine: m => m.engine || '', 'fast-model': m => m.fastModel || '' };
  function settingControl(prefix, name) {
    const select = el(prefix + name), op = name, cast = name === 'interval' ? Number : String;
    select.addEventListener('change', () => {
      const meetingId = id, m = state?.meeting;
      const label = select.selectedOptions[0]?.textContent || select.value;
      if (!meetingId && !m) {
        const status = el('default-status');
        try {
          defaults = saveDefault(window, name, select.value);
          status.dataset.tone = ''; status.textContent = '已保存，新会议生效。';
        } catch {
          select.value = String(defaults[name === 'fast-model' ? 'fastModel' : name]);
          status.dataset.tone = 'error'; status.textContent = '默认设置未保存，请检查本机存储空间后重试。';
        }
        status.hidden = !prefix;
        if (!prefix) settingsNote(status.textContent, status.dataset.tone);
        renderOptions(routeView(state));
        return;
      }
      if (prefix || !meetingId || m?.id !== meetingId) return;
      const before = SETTING_NOW[name](m);
      select.disabled = true; settingsNote(`正在改为「${label}」…`);
      void call('meeting-control', { id: meetingId, op, value: cast(select.value) })
        .then(() => { settingsNote(`已改为「${label}」，已生效。`); return refresh(); })
        .catch(err => { if (meetingId === id) select.value = before; message(err.message); settingsNote(`没改成：${err.message}。已恢复为原来的设置。`, 'error'); })
        .finally(() => { select.disabled = !!id && state?.meeting?.id !== id; });
    });
  }
  // 设置弹窗打开时把「会议」分组的控件挂进去（renderer/company-meeting-settings.js）。
  function ensureSettings(host) {
    build();
    if (host && settingsBlock.parentElement !== host) host.append(settingsBlock);
    if (settingsOpen()) { settingsNote(''); void refresh().catch(e => fail(e.message)); }
  }
  async function open(parent) {
    build();
    if (!root.isConnected) parent.append(root); root.hidden = false; applyLowOverhead(); puller.markFull(); restoreScroll(); syncPreview(); void companionToggle?.refresh(); await refresh(); readCatalog(); if (!sourceList.length) await action('sources');
  }
  const SCROLLERS = ['timeline', 'summary-scroll', 'chat-list'];
  const scroller = name => name === 'summary-scroll' ? root.querySelector('.meeting-summary-scroll') : el(name);
  function rememberScroll() {
    if (!root) return;
    if (savedScroll && savedScroll.id === id && !root.querySelector('[data-m="timeline"]').clientHeight) return; /* 已隐藏时不覆盖上次记下的位置 */
    savedScroll = { id, lists: Object.fromEntries(SCROLLERS.map(name => { const n = scroller(name); return [name, n && n.clientHeight ? { top: n.scrollTop, follow: nearBottom(n) } : null]; /* 没在排版（已隐藏）读到的都是 0，不记 */ })) };
  }
  function restoreScroll() {
    const saved = savedScroll; savedScroll = null;
    if (!saved || saved.id !== id) return;
    for (const name of SCROLLERS) { const n = scroller(name), s = saved.lists[name]; if (n && s) n.scrollTop = s.follow ? n.scrollHeight : s.top; }
    updateFollowButton(); scrollGuard.check(root);
  }
  async function showEvidence(seq) {
    const e = state.meeting?.events.find(e => e.seq === seq); if (!e) return;
    const request = ++evidenceRequest, meetingId = id;
    const target = el('evidence');
    activeSeq = seq; markActive();
    let imagePath;
    if (e.kind === 'slide') { const r = await call('meeting-asset', { id, seq }); if(request!==evidenceRequest || meetingId!==id)return; view('evidence', '精选画面 · ' + time(e.at)); target.innerHTML = `<p>事件 ${seq} · ${time(e.at)}</p><img class="meeting-slide" src="data:image/jpeg;base64,${r.data}" alt="会议页面">`; imagePath = r.path; addPptLookup(imagePath); }
    else if (e.audioSeq) { const r = await call('meeting-asset', { id, seq: e.audioSeq }), audio = state.meeting.events.find(x => x.seq === e.audioSeq); if(request!==evidenceRequest || meetingId!==id)return; view('evidence','原音回查 · ' + time(e.at)); target.innerHTML = `<p>${esc(e.text)}</p><audio controls src="data:audio/wav;base64,${r.data}"></audio>`; target.querySelector('audio').currentTime = Math.max(0, (e.at - audio.at) / 1000); }
    else { view('evidence', '会议重点 · ' + time(e.at)); target.innerHTML = `<p>${esc(e.text)}</p>`; }
    if(canReplayAt(e.at)){const b=document.createElement('button');b.className='ca-btn';b.dataset.playAt=String(e.at);b.textContent='回放此处';target.append(b);}
    return imagePath;
  }
  // 「打开理解会话后台」：统一走 backstageJump 直达真实终端（未起或已退出时自动就地拉起，2 秒内反馈，失败给原因与重试）。
  async function openUnderstandingBackstage(sessionId, anchor = null) {
    const sid = sessionId || state?.meeting?.sessionId || '';
    const targetAnchor = anchor || root?.querySelector('[data-m="bs-slot"] .hub-bs-btn') || root;
    const r = await backstageJump.jumpToBackstage(targetAnchor, sid, 'meeting');
    if (!r?.ok && backstage && r?.error) { backstage.sessionNote = r.error; renderBackstage(); }
    return r;
  }
  function addPptLookup(file) {
    if (!file) return;
    const button = document.createElement('button'); button.className = 'ca-btn meeting-find-original'; button.dataset.findImage = file; button.textContent = '找原稿'; el('evidence').append(button);
  }
  async function lookupPpt(imagePath) {
    const meetingId = id, request = ++evidenceRequest, target = root.querySelector('.meeting-viewer');
    target.querySelector('.meeting-ppt-results')?.remove();
    const box = document.createElement('section'); box.className = 'meeting-ppt-results'; box.setAttribute('role', 'status'); box.textContent = '正在识别此页并查找原稿…'; target.append(box);
    try {
      const result = await call('ppt-lookup-frame', { imagePath, limit: 5 }); if (request !== evidenceRequest || meetingId !== id || !box.isConnected) return;
      if (result.ok === false) throw new Error(result.error || '原稿查找失败，请重试');
      box.innerHTML = '<strong>候选原稿 · 请核对画面</strong>' + (result.candidates?.length ? result.candidates.map(c => `<div><button class="ca-link" data-ppt-open="${esc(c.id)}">${esc(c.ref?.name || c.title || '候选文件')} · 第 ${esc(c.ref?.page || '?')} 页</button><span>${esc(c.snippet || c.title || '')}</span></div>`).join('') : '<div>本次没有找到匹配文字的素材。</div>');
    } catch (error) {
      if (request !== evidenceRequest || meetingId !== id || !box.isConnected) return;
      box.innerHTML = `<strong>${esc(error.message)}</strong><button class="ca-btn" data-find-image="${esc(imagePath)}">重试找原稿</button>`;
    }
  }
  // 只动「上一个高亮」和「当前该高亮」的那几个按钮，不遍历整条时间流（长会议几千条）。
  function markActive() {
    const want = activeSeq == null ? [] : [...root.querySelectorAll(`[data-m="timeline"] [data-event="${activeSeq}"], [data-m="topics"] [data-event="${activeSeq}"]`)];
    for (const b of root.querySelectorAll('[data-m="timeline"] .is-active[data-event], [data-m="topics"] .is-active[data-event]')) if (!want.includes(b)) { b.classList.remove('is-active'); if (b.dataset.topic) b.setAttribute('aria-current', 'false'); }
    for (const b of want) { b.classList.add('is-active'); if (b.dataset.topic) b.setAttribute('aria-current', 'true'); }
  }
  function selectMeeting(value) {
    if (capture?.running) { el('history').value = id || ''; message('请先点「结束会议」，没存完的内容会留在这一场里。'); return; }
    el('record-only-confirm').hidden = true;
    el('release-retry').hidden = true; lastStartOp = ''; delete root.dataset.resumePick; // 换了会议：上一场的「释放并重试」和续录挑窗口状态都不再适用，免得误按旧方式开录
    id = value || null; activeSeq = null; chatReveal = false; chatFollow = true; closeBackstage(); evidenceRequest++; resetPlayer(); view('empty'); message(''); el('more').open = false;
    el('history').value = value || ''; el('timeline').dataset.stamp = ''; el('timeline').innerHTML = ''; el('chat-list').querySelectorAll(':scope > [data-answer]').forEach(n => n.remove()); el('evidence').innerHTML = '';
    void refresh().catch(e => message(e.message));
  }
  // 回放优先走整场录像；只有 5.5.0 之前的老会议才退回分段。
  // 发言人：按声音自动区分，名字在右栏「本场」里改（core/company-assistant/meeting-speakers.js）。
  function speakerOf(e){return (state?.meeting?.speakers?.list||[]).find(x=>x.id===e.speaker);}
  function speakerName(e){const s=speakerOf(e);return s?meetingSpeakers.display(s):e.track==='mic'?'麦克风':'系统声音';}
  function speakerGuessed(s){return !!s&&!s.name&&!!s.gender;}
  // 会后复核给的「词库建议」：词库里已有的不再提示；点一下追加进词库并保存。
  function pendingHints(m){const have=el('glossary').value;return (m?.glossaryHints||[]).filter(h=>!have.split(/\r?\n/).some(l=>l.replace(/\s/g,'')===h.replace(/\s/g,'')));}
  function renderGlossaryHints(m){const hints=pendingHints(m),box=el('glossary-hints');box.hidden=!hints.length;el('glossary-hint-text').textContent=hints.length?`本场常听错：${hints.join('、')}`:'';if(hints.length&&box.dataset.shown!==m.id){box.dataset.shown=m.id;message(`本场发现 ${hints.length} 个常听错的专业词，可在右栏「本场」一键加入词库`);}}
  function addGlossaryHints(){const hints=pendingHints(state?.meeting);if(!hints.length)return;const box=el('glossary');box.value=(box.value.replace(/\s+$/,'')+'\n'+hints.join('\n')).replace(/^\n/,'')+'\n';void call('meeting-glossary-save',{text:box.value}).then(r=>{message(`已加入词库，之后的转写会自动改对（共 ${r.fixes.length} 条替换）`);renderGlossaryHints(state?.meeting);}).catch(err=>message(err.message));}
  function renderSpeakers(m){
    const box=el('speakers'),list=m?.speakers?.list||[];el('speakers-empty').hidden=!!list.length;const key=(m?.id||'')+':'+list.map(s=>`${s.id}/${s.name}/${s.n}/${meetingSpeakers.autoLabel(s)}`).join(',');
    if(box.dataset.key===key||box.contains(document.activeElement))return; box.dataset.key=key; box.hidden=!list.length;
    box.innerHTML=list.length?`<p>按声音自动区分；改名后时间流和纪要都用新名字，同一人被分成两位时改成同一个名字。</p>`+list.map(s=>`<label><span>${esc(s.track==='mic'?'麦克风':'系统声音')} · ${s.n} 句${speakerGuessed(s)?` <i class="meeting-speaker-hint" title="${GUESS_HINT}">ⓘ</i>`:''}</span><input data-speaker="${s.id}" maxlength="40" value="${esc(s.name)}" placeholder="${esc(meetingSpeakers.autoLabel(s))}"${speakerGuessed(s)?` title="${GUESS_HINT}"`:''}></label>`).join(''):'';
  }
  // 路线说明行、CodeAgent 安装提示（只有确实要用 CodeAgent 会话且缺它时才出，按钮就地打开「账号 → 连接与安装」）、准备卡说明。
  function renderRoute(route) {
    const line = el('route-line');
    if (line) { line.hidden = !route?.line; line.textContent = route?.line || ''; }
    if (route?.setupText && el('setup-text')) el('setup-text').textContent = route.setupText;
    const install = el('install-codeagent');
    if (!install) return;
    if (route?.installHint) {
      el('model-catalog').hidden = false; el('model-catalog-status').textContent = route.installHint; el('model-catalog-retry').hidden = true; install.hidden = false;
    } else if (!install.hidden) { install.hidden = true; el('model-catalog').hidden = true; }
    if (route?.interface) el('model-catalog').hidden = true;
  }
  // 只有走 CodeAgent 会话时才去读 CodeAgent 的模型清单（走接口时读它只会报「没找到 CodeAgent」）。
  function readCatalog() { const route = routeView(state); if (route && !route.needCodeAgentCatalog) return; void modelSync.read(); }
  const ipcRenderer = (() => { try { return require('electron').ipcRenderer; } catch { return null; } })();
  const modelSync = require('./company-meeting-models').createMeetingModelSync({ ipcRenderer,
    onUpdate: () => refresh(),
    onCatalog: catalog => {
      if (!root) return;
      const route = routeView(state); if (route && (route.interface || route.installHint)) return; // 走接口或正提示安装：不显示清单读取状态
      const loading = catalog.state === 'loading', failed = catalog.state === 'failed';
      el('model-catalog').hidden = !loading && !failed;
      el('model-catalog-status').textContent = loading ? '正在读取账号可用模型，通常几秒，最久约 3 分钟；现有选项仍可使用。'
        : failed ? `模型清单读取失败：${catalog.error || '请稍后重试'}。现有选项仍可使用。` : '';
      el('model-catalog-retry').hidden = !failed;
    },
  });
  // r59：本地转写包下载的统一进度条（两处：顶部本地转写行、「本地转写」折叠区）。2.5 秒轮询之间由进度总线实时推。
  let asrBusSub = null;
  function asrBar(progress) {
    if (!root) return;
    if (!asrBusSub && ipcRenderer) asrBusSub = require('./download-progress-view').subscribe('meeting-asr', p => asrBar(p), ipcRenderer);
    const html = progress ? require('./download-progress-view').html(progress, { title: '下载本地转写组件' }) : '';
    all('[data-asr-dlp]').forEach(host => { if (host.dataset.html !== html) { host.innerHTML = html; host.dataset.html = html; } });
  }
  // 纪要条目编号（[D2] 等）只给模型对齐用，界面不显示（core/company-assistant/meeting-minutes.js）。
  function plainMinutes(s){return String(s||'').replace(/^(\s*[-*]\s*)\[[TFDAQ]\d{1,3}\]\s*/gm,'$1');}
  function size(bytes){return bytes>=1024**3?(bytes/1024**3).toFixed(1)+' GB':Math.max(1,Math.round(bytes/1024**2))+' MB';}
  function canReplayFull(rec){return !!rec?.full?.bytes&&rec.full.status!=='writing';}
  function canReplayAt(at){return replay.canReplayAt(state.meeting?.recording,at);}
  function playbackTime(seconds){const ms=seconds*1000;if(!playback.spans)return playback.segment.at+ms;const span=[...playback.spans].reverse().find(x=>x.mediaAt<=ms)||playback.spans[0];return span.at+ms-span.mediaAt;}
  function resetPlayer(){playRequest++;playback=null;const p=root.querySelector('[data-m="player"]');p.pause();p.removeAttribute('src');p.load();root.querySelector('[data-m="seek-seconds"]').value='0';root.querySelector('[data-m="seek"]').value='0';}
  async function playAt(at,autoplay){
    if(!id)throw new Error('先选择会议');const request=++playRequest,meetingId=id;
    const r=await call('meeting-playback',{id,at:Math.round(at)});if(request!==playRequest||meetingId!==id)return;
    const video=root.querySelector('[data-m="player"]');video.pause(); evidenceRequest++; view('replay');
    if(playback?.segment.key!==r.segment.key){await new Promise((resolve,reject)=>{const timer=setTimeout(()=>done(new Error('回放加载超时')),15000);const ok=()=>done();const bad=()=>done(new Error('录像无法播放'));function done(e){clearTimeout(timer);video.removeEventListener('loadeddata',ok);video.removeEventListener('error',bad);e?reject(e):resolve();}video.addEventListener('loadeddata',ok,{once:true});video.addEventListener('error',bad,{once:true});video.src=r.url;video.load();});}
    if(request!==playRequest||meetingId!==id)return;playback=r;video.currentTime=r.offsetMs/1000;root.querySelector('[data-m="play-time"]').textContent=time(at);if(autoplay)await video.play();
  }
  // 窗口真的卸载时把还握着的设备全停掉（Chromium 收尾慢时，下一次开始不再撞上自己的残留）。
  // 只停残留；正在录的那一路不在这里硬停（退出前已由下面的退出确认停录、存完；真卸载时浏览器自己收尾）。
  const onPageHide = () => { try { releaseStale([capture?.running && capture]); } catch (_) { /* 卸载中 */ } };
  window.addEventListener('pagehide', onPageHide);
  const holdsUnload = () => !!(capture?.running || capture?.queue.length || capture?.saving || capture?.recorder?.queue.length || capture?.recorder?.saving);
  // 录制中退出（Issue #148）：退出被下面的 beforeunload 拦下后，主进程发 hub:quit-blocked，这里接手问一句再停录、存完、退出。
  const { createMeetingQuitGuard, wireMeetingQuit } = require('./meeting-quit-guard');
  const quitGuard = createMeetingQuitGuard({
    document,
    confirm: info => require('./ui-feedback').confirmHubAction('会议正在录制。退出前先停止录制并把已录的内容存好，一般几秒就完；存完 Hub 会自动退出。' + (info?.updateRestart ? '\n这次是「重启装更新」：更新这回没有装上，下次启动 Hub 后再点一次更新。' : ''), { document, title: '会议正在录制，要退出吗？', acceptLabel: '停止并保存后退出', cancelLabel: '取消' }),
    isActive: holdsUnload,
    stopAndSave: async step => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      while (running.has('stop')) { step('正在等手头的「结束会议」完成'); await sleep(300); }
      if (capture?.saveError || capture?.recorder?.error) { step('正在重试保存'); await capture.retry(); }
      if (capture?.running) { step('正在停止录制'); await action('stop'); }
      step('正在保存已录内容');
      while (holdsUnload()) { if (capture?.saveError || capture?.recorder?.error) throw new Error(capture.saveError || capture.recorder.error); await sleep(300); }
    },
    quit: () => ipcRenderer.invoke('hub:quit-after-meeting'),
    cancelled: () => ipcRenderer.invoke('hub:meeting-quit-cancelled').catch(() => {}), // 不退出了：撤销主进程的一次性放行
    saveLimitMs: () => window.__hubMeetingQuitLimitMs, // 只给隔离测试调短用；不设就是 60 秒
  });
  const unwireQuit = wireMeetingQuit({ ipcRenderer, window, guard: quitGuard, holdsUnload, message });
  let installRun = null, loginFocusRetry = null, micOffNext = null, micOffId = '';
  // 桌宠上的「开始录制 / 结束录制 / 接着录」（2026-12-24）：走的就是这一页自己的步骤和互斥，见 company-meeting-pet.js。
  const petBridge = {
    // 只管接下来这一次、这场会议的窗口；要在页上多选一步的，5 分钟内有效。用户自己去录别的窗口不受影响。
    startMicOff: (off, hwnds) => { micOffNext = off ? { until: Date.now() + 5 * 60 * 1000, hwnds } : null; },
    open: async () => { if (openPage) await openPage(); else build(); },
    refresh: () => (root ? refresh() : Promise.resolve()),
    say: text => { if (root) message(text); }, lastMessage: () => root?.querySelector('[data-m="message"]')?.textContent || '',
    capturing: () => !!capture?.running, disconnected: () => capture?.disconnected === true, captureState: () => (!capture?.running ? 'off' : capture.disconnected || capture.saveError || capture.recorder?.error ? 'lost' : capture.paused ? 'paused' : 'recording'), meetingId: () => id || '',
    meetingLive: () => ['recording', 'paused'].includes(state?.meeting?.state),
    exclusive: async (op, fn) => {
      if (busy || running.has(op)) return null;
      running.add(op); busy = true; if (root) el('history').disabled = true;
      try { return await fn(); }
      finally { running.delete(op); busy = false; if (root) { el('history').disabled = false; void refresh().catch(e => message(e.message)); } }
    },
    newMeeting: () => { selectMeeting(''); el('title').value = ''; pickedSource = ''; },
    // 电脑忙时第一次核加密可能超时：清掉缓存真的再查一次。
    loadSources: () => action('sources'), checkEncrypted: async selected => { if (await protectionGate(selected)) return true; gate.at = 0; return protectionGate(selected); },
    sources: () => sourceList,
    select: value => { const select = el('source'); select.value = value; pickedSource = value; renderSourceGrid(); preview(); },
    start: () => action('start'), waitingAsrChoice: () => !el('record-only-confirm').hidden,
    hasMic: () => !!capture?.micStream, micOn: () => capture?.micOn === true,
    setMic: on => { const now = capture?.setMic?.(on) === true; micOffId = now ? '' : id; message(now ? '麦克风这一路已打开，你说的话会录进来。' : '麦克风这一路已关：你说的话不再录，会议里其他人的声音照录。'); return now; },
    sourceId: () => root?.querySelector('[data-m="source"]')?.value || '',
    stop: async opts => { await action('stop', opts); return { ok: true, meetingId: id }; }, 
    // 会议页切走时 refresh() 不拉数据，这里直接问一次最新的「可以接着录的那场」；不是桌宠说的那一场就不接，免得录进别的会。
    resume: async (want, micOff) => {
      const li = (await call('meeting-status', { id: want || id }))?.lastInterrupted;
      if (!li || (want && li.id !== want)) throw new Error('这场会议现在不能接着录，请到会议页看看');
      delete root.dataset.resumePick;   // 上次没接上留下的「正在挑窗口」不算数：每次都重新找原来那个窗口，免得录到别的窗口
      if (micOff) micOffId = li.id;   // 主窗口重载过也记得：这场关过麦克风
      state = { ...(state || {}), lastInterrupted: li }; await continueInterrupted();
    },
  };
  const unwirePet = require('./company-meeting-pet').wirePetMeeting({ ipcRenderer, page: petBridge });
  return { open, close: () => { if (root) { if (!root.hidden) rememberScroll(); root.hidden = true; el('player').pause(); el('evidence').querySelector('audio')?.pause(); syncPreview(); stopHealth(); } }, dispose: () => { unwireQuit(); unwirePet(); unmountPetSwitch?.(); installRun?.stop?.(); installRun = null; if (loginFocusRetry) { window.removeEventListener('focus', loginFocusRetry); loginFocusRetry = null; } window.removeEventListener('focus', onWindowFocus); window.removeEventListener('blur', onWindowFocus); window.removeEventListener('pagehide', onPageHide); captionToggle?.dispose(); companionToggle?.dispose(); modelSync.dispose(); clearInterval(poll); clearInterval(chatTimer); stopHealth(); if (pushBound) { ipcRenderer?.removeListener('company-assistant:meeting-question', onQuestionPush); ipcRenderer?.removeListener('company-assistant:meeting-changed', onMeetingChanged); } clearInterval(meterTimer); clearInterval(autoStopTimer); thumbsObserver?.disconnect(); void capture?.dispose().catch(e => message(e.message)); releaseStale([capture?.running && capture]); }, ensureSettings, currentMeeting: () => state?.meeting || null, currentState: () => state || null };
}
// 会议右上角「⚙」入口的文字和悬停提示：同一个来源算出，两者永远一致。走接口时两者都写接口来源，
// 不取 m.engineLabel——那是之前用 CLI 跑理解时落盘的旧值，切到接口后它还停在「CodeAgent」（审查发现的矛盾）。
function meetingEntryRoute({ route, meeting, engineCurrent, aiName } = {}) {
  const engine = route?.interface ? route.who : meeting?.engineLabel || engineCurrent ? (meeting?.engineLabel || engineCurrent) : '';
  const label = route?.interface ? route.who : engine ? (aiName || String(engine).split(' · ')[0]) : '会议所选';
  return { label, title: `这场会议的理解引擎：${engine || label}` };
}

// 决策 6-A（Codex P1-3/P1-4）：会议缺模型/缺 CodeAgent 的统一分流。
// 仅在 codeagent:available 明确返回 installed === false 且无 error 时才允许安装；检测出错或状态未知就地提示重试，绝不误触发升级。
async function runMeetingInstallCodeAgent({ btn, event, ipcRenderer, document, window, settingsNote, showRetry, modelSync, refresh, setInstallRun, setLoginFocus }) {
  const origLabel = btn.textContent;
  btn.disabled = true; btn.textContent = '正在检查…';
  try {
    let avail;
    try { avail = await ipcRenderer.invoke('codeagent:available'); }
    catch (e) {
      settingsNote('没能检查本机 CodeAgent 状态（' + (e?.message || e) + '），请稍后重试。', 'error');
      if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
      return 'check-error';
    }
    if (!avail || avail.error || typeof avail.installed !== 'boolean') {
      settingsNote('没能确认本机是否已装 CodeAgent（' + (avail?.error || '状态未知') + '），请稍后重试。', 'error');
      if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
      return 'check-error';
    }
    if (avail.installed === true) {
      const pool = await ipcRenderer.invoke('codeagent-pool:list').catch(() => null);
      if (pool?.personal?.state !== 'ready') {
        btn.textContent = '正在打开登录…';
        const lr = await ipcRenderer.invoke('codeagent-pool:personal-login').catch(e => ({ ok: false, error: e.message }));
        if (lr && lr.ok === false) {
          settingsNote('本机已安装 CodeAgent，但没能打开登录：' + (lr.error || '请到 Token 页登录'), 'error');
        } else {
          settingsNote('本机已安装 CodeAgent，已打开登录窗口；登录完成后回到本页自动重新获取模型。');
          showRetry?.();
          setLoginFocus?.(() => {
            setLoginFocus?.(null);
            void modelSync?.retry?.().then(() => refresh?.()).catch(() => {});
          });
        }
        if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
        return 'login';
      }
      settingsNote('本机已安装并登录 CodeAgent，但当前账号暂无可用模型；请切换其他模型或部门 API。');
      showRetry?.();
      event?.stopPropagation?.();
      if (typeof window?.__featureAgents?.open === 'function') void window.__featureAgents.open(['meeting'], btn);
      else window?.__companyApiOpen?.('claude', undefined, { mode: 'gateway' });
      if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
      return 'pick-model';
    }
    const caMod = require('./codeagent-install-client');
    const client = caMod.sharedClient(ipcRenderer);
    btn.textContent = '正在安装…';
    settingsNote('正在就地安装 CodeAgent…');
    const run = caMod.runOneClick(client, {
      onMessage: msg => settingsNote(msg),
      onWaiting: msg => settingsNote(msg),
      onSettled: async res => {
        setInstallRun?.(null);
        if (res?.phase === 'done') {
          try { await require('./codeagent-preference').refresh(ipcRenderer, { force: true }); } catch {}
          const pool = await ipcRenderer.invoke('codeagent-pool:list').catch(() => null);
          settingsNote(pool?.personal?.state === 'ready'
            ? 'CodeAgent 已安装就绪，正在刷新可用模型…'
            : 'CodeAgent 已装好，请登录 CodeAgent 账号后点击「重新获取模型」。');
          showRetry?.();
          await modelSync?.retry?.().catch(() => {});
          await refresh?.().catch(() => {});
        } else if (res?.phase === 'error') {
          settingsNote('安装没成功：' + (res.error || res.message || '请重试'), 'error');
          require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer }).showGuide();
        } else if (res?.message) {
          settingsNote(res.message);
        }
        if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
      },
    });
    setInstallRun?.(run);
    return 'install';
  } catch (e) {
    settingsNote('检查或安装没成功：' + (e?.message || e), 'error');
    if (btn.isConnected !== false) { btn.disabled = false; btn.textContent = origLabel; }
    return 'error';
  }
}

module.exports = { createCompanyMeetingPage, meetingEntryRoute, runMeetingInstallCodeAgent };
