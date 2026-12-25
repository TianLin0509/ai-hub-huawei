'use strict';
// 桌宠当会议前台（2026-12-24）：入会后问一次要不要录；点了才录；录制中看得见、能结束、能问；离会自动收尾。
// 这里只有流程和判断，不碰窗口、不读系统、不调模型：检测、录制、整理、提问都用现成的，由调用方传进来。
//
// 入会怎么知道：桌宠自己的前台监视（core/hub-pet/fullscreen-watch.js）本来就每 3 秒报一次「哪些程序在用麦克风」，
// 所以没开会时不为它另起进程。它读不到、或会议程序暂时不占麦克风时，才按 REG_BUSY_MS / REG_IDLE_MS 的间隔读一次系统记录兜底。
const { MEETING_EXE } = require('../company-assistant/companion/detect');

const TICK_MS = 3000;
const CONFIRM_MS = 5000;           // 连续看到这么久才算入会（会前试麦克风一闪而过的不问）
const LEAVE_MS = 60 * 1000;        // 离会这么久没回来，自动结束录制
const REJOIN_MS = 3 * 60 * 1000;   // 这么久以内回来算同一场，不再问
const REG_BUSY_MS = 15 * 1000;     // 在会中但监视没看到麦克风：多久核一次系统记录
const REG_IDLE_MS = 60 * 1000;     // 没开会：多久兜底核一次系统记录
const ASK_MS = 60 * 1000;          // 问句举这么久没人理，收成脚边的小胶囊，不再打扰
const START_TIMEOUT_MS = 60 * 1000;
const INTENT_MS = 5 * 60 * 1000;
const WATCH_MS = 9 * 1000;         // 录制中多久问一次会议页：真的还在录吗
const FINAL_WAIT_MS = 15 * 60 * 1000;
const TALKS = Object.freeze(['less', 'normal', 'off']);
const GAP_MS = Object.freeze({ normal: 5 * 60 * 1000, less: 10 * 60 * 1000 });
const BRIEF_MAX = 3, LINE_MAX = 28;   // 桌宠头顶只有约 185 像素高：3 条各两行正好放下
const CONTENT = new Set(['brief', 'answer', 'ready']);
const KINDS = Object.freeze([['D', '新决定'], ['A', '新待办'], ['Q', '待确认']]);

const isMeetingApp = name => MEETING_EXE.test(String(name || '').replace(/\.exe$/i, '') + '.exe');
const plain = text => String(text || '').replace(/\s*[\[【]事件[^\]】]*[\]】]/g, '');   // 出处标记只在会议页有用，卡片上不念
const clip = (text, max) => { const s = plain(text).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 1) + '…' : s; };
const minutesOf = ms => Math.max(0, Math.floor((Number(ms) || 0) / 60000));
const norm = text => plain(text).replace(/[\s，。、；：,.;:！!？?*]/g, '');

// 纪要里还没说过的决定、待办、待确认。items：meeting-minutes.js parse() 的结果；told：说过的（正文去标点）。
// 模型改编号、调标点不算新；正文真变了（比如时间改了）才算。
function freshItems(items, told, talk = 'normal') {
  const kinds = talk === 'less' ? ['D', 'A'] : ['D', 'A', 'Q'];
  return kinds.flatMap(kind => [...items.values()].filter(x => x.kind === kind && norm(x.text) && !told.has(norm(x.text))).sort((a, b) => a.n - b.n));
}
function briefLines(items) {
  const label = Object.fromEntries(KINDS);
  return items.slice(0, BRIEF_MAX).map(x => ({ tag: label[x.kind], text: clip(x.text, LINE_MAX) }));
}

function createMeetingFlow({
  micApps = () => null,             // → ['welinkmeeting', …]；读不到返回 null
  readMeeting = async () => null,   // 读一次系统记录 → true 在会 / false 不在 / null 没读成
  meetings = () => null,            // 会议服务（core/company-assistant/meeting.js）
  send = () => false,               // 给会议页发一条命令；主窗口不在时返回 false
  windows = async () => null,       // 会议软件的窗口清单（core/hub-pet/meeting-windows.js）
  raise = async () => false,        // 把会议窗口提到前面
  settings = () => ({}), saveSettings = () => {},
  hush = () => false,               // 安静档、今天别说话、专注、只在提醒时出现：询问照弹一次，会上的内容不弹
  companion = () => null,           // 全天伴侣
  openPage = () => {}, openAsk = () => {}, changed = () => {},
  now = () => Date.now(), logger = console,
} = {}) {
  // 用户点过「开始录制」但要到会议页再选一步：until 之前、录的确实是这场会议的窗口，才仍算这一次（别的录制不接管）。
  let intent = { until: 0, hwnds: [] }, hidden = false, watchAt = 0;
  const regReads = [];
  let presence = null;    // { since, confirmed, leftAt }
  let choice = '';        // '' 没问过 / asking 正举着 / parked 没人理 / declined 这次不用 / accepted 点了开始
  let rec = null;         // { id, ours, startedAt, told:Set, lastSaid, revision, lost }
  let after = null;       // 停录后等纪要：{ id, until }
  let question = null;    // { meetingId, id }
  let epoch = 0, oursId = '', reconnecting = false;   // epoch：关掉桌宠就换一代，旧的回包不再改状态；oursId：关掉时还在录的、由桌宠开的那一场
  let card = null, seq = 0, regAt = -Infinity, regBusy = false, pending = null, autoStopping = false, view = '', disposed = false;

  const talk = () => (TALKS.includes(settings().meetTalk) ? settings().meetTalk : 'normal');
  const askOn = () => settings().meetAsk !== false;
  const service = () => { try { return meetings() || null; } catch { return null; } };
  const peek = id => { try { return id ? service()?.peek(id) || null : null; } catch { return null; } };
  const asrReady = () => { try { return service()?.asr?.status?.().ready !== false; } catch { return true; } };
  const liveId = () => { const live = service()?.live; return live && live.size ? [...live][0] : ''; };
  const recording = () => !!rec;

  function show(next) { card = next ? { id: `meet-${++seq}`, at: now(), ...next } : null; notify(); }
  function notify() { const v = JSON.stringify(state()); if (v !== view) { view = v; try { changed(); } catch (error) { logger.warn?.('[pet-meeting]', error?.message); } } }

  // ---------- 在不在会 ----------
  async function detect() {
    const t = now(), apps = micApps();
    if (Array.isArray(apps) && apps.some(isMeetingApp)) return true;
    const gap = presence && !presence.confirmed ? 0 : presence ? REG_BUSY_MS : Array.isArray(apps) ? REG_IDLE_MS : REG_BUSY_MS;
    if (t - regAt < gap) return presence && !presence.leftAt ? true : false;
    regAt = t; regReads.push(t); if (regReads.length > 100) regReads.shift();
    const r = await readMeeting();
    return r == null ? !!(presence && !presence.leftAt) : r;   // 没读成：沿用上次的结论
  }
  function seen(inMeeting) {
    const t = now();
    if (inMeeting) {
      if (!presence) presence = { since: t, confirmed: false, leftAt: 0 };
      const back = presence.leftAt > 0;
      if (rec) rec.away = false;
      presence.leftAt = 0;
      if (!presence.confirmed && t - presence.since >= CONFIRM_MS) presence.confirmed = true;
      // 掉线又进来：会议窗口换了一个，画面多半已断开，请会议页接着往同一场里录。
      if (back && rec?.ours && !autoStopping) void reconnect('rejoin');
      return;
    }
    if (!presence) return;
    if (!presence.confirmed) { presence = null; return; }
    if (!presence.leftAt) presence.leftAt = t;
    // away：离会后用户又点了「接着录」，他比检测更清楚会开没开完；等再次看到在会，才重新按离会收尾。
    if (rec?.ours && !rec.away && !autoStopping && t - presence.leftAt >= LEAVE_MS) void stop({ auto: true });
    if (t - presence.leftAt >= REJOIN_MS) { presence = null; choice = ''; }
    if (card?.kind === 'ask' || (card?.kind === 'error' && !rec && !after)) { choice = 'parked'; card = null; }
  }

  // ---------- 会议页命令：一次一条，等它回结果 ----------
  function command(payload, timeoutMs = START_TIMEOUT_MS) {
    if (pending) return Promise.resolve({ ok: false, code: 'busy', error: '上一步还没做完，请稍等' });
    return new Promise(resolve => {
      const token = `pet-${now()}-${++seq}`;
      const timer = setTimeout(() => finish({ ok: false, code: 'timeout', error: '会议页一直没有回应' }), timeoutMs);
      timer.unref?.();
      const finish = r => { if (pending?.token !== token) return; clearTimeout(timer); pending = null; resolve(r); };
      pending = { token, finish };
      if (send({ ...payload, token }) === false) finish({ ok: false, code: 'no-window', error: 'Hub 主窗口没有打开' });
    });
  }
  function result(r = {}) { if (!pending || r.token !== pending.token) return false; pending.finish(r); return true; }

  // 断了接着往同一场里录。中间有几秒会议服务里没有在录的会，这几秒伴侣照样让着；接上了再确认一次它停着。
  async function reconnect(op) {
    const mine = rec; if (!mine || pending) return;
    reconnecting = true;
    const r = await command({ op: 'rejoin', id: mine.id, mic: mine.mic !== false });
    reconnecting = false;
    if (disposed || rec !== mine) return;
    if (r.ok) { mine.capture = r.state || 'recording'; if (r.hwnd) mine.hwnd = r.hwnd; await takeOver(); notify(); return; }
    if (r.code !== 'busy' && !liveId()) { rec = null; question = null; after = { id: mine.id, until: now() + FINAL_WAIT_MS }; }   // 已录的收好了、没接上：如实说，并留着「接着录」
    mine.gaveUp = true; failed(r, op);
  }

  // ---------- 开始、结束 ----------
  async function start() {
    if (recording() || liveId() || pending) return;
    choice = 'accepted'; const mine = epoch, off = () => disposed || mine !== epoch;
    show({ kind: 'starting', title: '正在打开会议页，选中会议窗口…' });
    let list = null;
    try { list = await windows(); } catch (error) { logger.warn?.('[pet-meeting] 读会议窗口失败：', error?.message); }
    if (off()) return;
    intent = { until: now() + INTENT_MS, hwnds: (list || []).map(w => w.hwnd) };
    const r = await command({ op: 'start', windows: list, mic: settings().meetMic !== false });
    if (off()) return;
    if (!r.ok) { intent.until = now() + INTENT_MS; failed(r, 'start'); return; }
    intent = { until: 0, hwnds: [] };
    rec = { id: String(r.meetingId || liveId()), ours: true, startedAt: now(), told: new Set(), lastSaid: 0, revision: '', mic: r.mic ?? null, hwnd: r.hwnd || '' };
    await takeOver();
    startedCard('开始录了');
  }
  // 会议软件里的静音管不到我们：开录就说清楚，并给一键关掉。
  function startedCard(title) {
    show({ kind: 'started', title, text: rec.mic ? '你的麦克风也在录：会议里静音了，你说的话照样会录进来。' : rec.mic === false ? '按你上次的选择，没录你的麦克风。' : '没有录你的麦克风。',
      buttons: [...(rec.mic ? [{ id: 'mic-off', label: '不录我的麦克风' }] : rec.mic === false ? [{ id: 'mic-on', label: '重新录我的麦克风' }] : []), { id: 'back', label: '回到会议' }], until: now() + 15000 });
  }
  // 不是由这里直接开起来的录制：问一次会议页麦克风在不在录、录的是哪个窗口。
  function learn(mine) {
    mine.mic = null;
    void command({ op: 'info' }, 15000).then(r => { if (rec !== mine || !r.ok) return; mine.mic = r.mic ?? null; mine.hwnd = r.hwnd || ''; mine.capture = r.state;
      if (now() < intent.until && mine.hwnd && intent.hwnds.includes(mine.hwnd)) { mine.ours = true; choice = 'accepted'; void takeOver(); startedCard('开始录了'); }
      intent = { until: 0, hwnds: [] };
    });
  }
  // 会议服务说「在录」不等于真的在录：窗口被关、设备断开时会议页会自己暂停。隔几秒问一次，断了就重接，接不上就如实说。
  function watch() {
    if (!rec || pending || autoStopping || rec.mic === undefined || now() - watchAt < WATCH_MS) return;
    watchAt = now(); const mine = rec;
    void command({ op: 'info' }, 8000).then(r => {
      if (rec !== mine || !r.state) return;
      const was = mine.capture; mine.capture = r.state; if (r.ok) mine.mic = r.mic ?? null;
      if (r.state !== 'lost') { mine.retries = 0; mine.gaveUp = false; notify(); return; }
      if (was !== 'lost' || !mine.ours || !presence || presence.leftAt) { notify(); return; }   // 离会时窗口本来就会关，走离会收尾
      if (mine.gaveUp) return;   // 已经如实说过了，等用户处理
      mine.retries = (mine.retries || 0) + 1;
      if (mine.retries > 3) { mine.gaveUp = true; failed({ error: '画面连着断了几次，没再自动接。已录的都在。' }, 'lost'); return; }   // 刚接上又断：再接，连着三次还不稳就停下说清楚
      void reconnect('lost');
    });
  }
  async function setMic(on) {
    const r = await command({ op: 'mic', on }, 15000);
    if (disposed || !rec) return;
    if (!r.ok) { failed(r, 'mic'); return; }
    rec.mic = r.mic ?? null; saveSettings({ meetMic: on }); controls();   // 记住这次的选择，下次由桌宠开录照用
  }
  async function backToMeeting() {
    let hwnd = rec?.hwnd || '';
    if (!hwnd) { const list = await windows().catch(() => null); hwnd = (list || []).find(w => /cloud\s*meeting/i.test(w.title))?.hwnd || list?.[0]?.hwnd || ''; }
    const ok = hwnd ? await raise(hwnd).catch(() => false) : false;
    if (!ok && !disposed) show({ kind: 'note', tone: 'bad', title: '没找到会议窗口', text: '可能已经关了，录制还在继续。', until: now() + 8000 });
  }
  // 全天伴侣也开着时只留一份：会议页在录，它就停着；会议页一停、人还在会里，它自己接着录。
  async function takeOver() { try { await companion()?.hold?.(() => reconnecting || (!!liveId() && rec?.capture !== 'lost')); } catch (error) { logger.warn?.('[pet-meeting] 全天伴侣没让开：', error?.message); } }
  async function release() { try { await companion()?.hold?.(null); } catch (error) { logger.warn?.('[pet-meeting] 全天伴侣没接上：', error?.message); } }
  // 没录成：原因照会议页给的说，停在会议页能继续的那一步，不装作在录。
  function failed(r, op) {
    logger.warn?.('[pet-meeting]', op, r.code || '', r.error || '');
    show({ kind: 'error', tone: 'bad', title: r.code === 'save' ? '录制保存出错，现在没在录' : op === 'lost' ? '会议画面断开了，现在没在录' : op === 'mic' ? '麦克风没关成' : op === 'stop' ? '还没结束成' : op === 'rejoin' ? '重新入会后没接着录上' : op === 'continue' ? '还没接着录上' : '还没开始录',
      text: clip(r.error || '会议页没说原因', 90), buttons: [{ id: 'page', label: '去会议页处理', primary: true }, ...(op === 'continue' || (!rec && after && op !== 'start') ? [{ id: 'continue', label: '接着录' }] : op === 'lost' ? [{ id: 'stop', label: '结束录制' }] : op === 'stop' ? [{ id: 'stop', label: '再试一次' }] : op === 'start' && r.retry !== false ? [{ id: 'start', label: '再试一次' }] : [])] });
  }
  async function stop({ auto = false } = {}) {
    if (!rec || pending) return;
    const { id, ours } = rec, mine = epoch;
    // 人还在会里、伴侣也开着：先让它接上再停这边，声音不断档。没停成就还让它停着。
    if (!auto && ours) await release();
    if (auto) autoStopping = true;
    show({ kind: 'stopping', title: auto ? '会议结束了，正在停录并保存…' : '正在结束录制并保存…' });
    const r = await command({ op: 'stop', auto }, 120000);
    if (disposed || mine !== epoch) return;
    autoStopping = false;
    if (!r.ok) { if (auto && presence) presence.leftAt = now(); if (!auto && ours) await takeOver(); failed(r, 'stop'); return; }
    ended({ id, ours, auto });
  }
  function ended({ id, ours, auto, broken = false }) {
    if (!rec || rec.id !== id) return;
    oursId = '';
    rec = null; question = null;
    after = { id, until: now() + FINAL_WAIT_MS };
    if (broken) { show({ kind: 'error', tone: 'bad', title: '录制中断了，现在没在录', text: '已录的都保存着，原因见会议页。', buttons: [{ id: 'page', label: '去会议页看', primary: true }, { id: 'continue', label: '接着录' }] }); return; }
    // 本地转写没装、录了声音：要等装好转写才整理得出纪要，不说「正在整理」。
    const waits = !asrReady() && (peek(id)?.events || []).some(e => e.kind === 'audio' && e.asr === 'pending');
    if (waits) after.quiet = true;
    show({ kind: 'ended', title: auto ? '会议结束了，已停录并保存' : '已停录并保存', text: waits ? '本地转写还没装，装好后会自动整理纪要。安装入口在「会议」页。' : '正在整理纪要，好了告诉你。纪要在「会议」页。',
      buttons: [{ id: 'page', label: '看纪要', primary: true }, ...(auto ? [{ id: 'continue', label: '会还没完，接着录' }] : [])], until: now() + 30000 });
  }
  async function resume() {
    const id = after?.id, mine = epoch;
    if (rec || pending || !id) return;
    show({ kind: 'starting', title: '正在接着录…' });
    const r = await command({ op: 'continue', id, mic: settings().meetMic !== false });
    if (disposed || mine !== epoch) return;
    if (!r.ok) { failed(r, 'continue'); return; }
    after = null; choice = 'accepted';
    rec = { id: String(r.meetingId || id), ours: true, startedAt: now(), told: toldOf(id), lastSaid: now(), revision: '', mic: r.mic ?? null, hwnd: r.hwnd || '', away: !presence || presence.leftAt > 0 };
    await takeOver();
    startedCard('接着录了，还是同一场');
  }

  // ---------- 会中理解：只读现成的纪要，不另外调模型 ----------
  const parse = summary => require('../company-assistant/meeting-minutes').parse(summary);
  function toldOf(id) { return new Set([...parse(peek(id)?.summary).values()].map(x => norm(x.text))); }
  function brief(quiet) {
    if (!rec?.ours || talk() === 'off' || card || quiet || question) return;
    if (rec.lastSaid && now() - rec.lastSaid < GAP_MS[talk()]) return;
    const m = peek(rec.id), summary = String(m?.summary || '');
    if (!summary || summary === rec.revision) return;
    const items = parse(summary), fresh = freshItems(items, rec.told, talk());
    rec.revision = summary;
    if (!fresh.length) return;
    for (const x of items.values()) rec.told.add(norm(x.text));   // 没列出来的也算说过：下次只说之后新出现的
    rec.lastSaid = now();
    show({ kind: 'brief', title: '会上刚定下这些', lines: briefLines(fresh), buttons: [{ id: 'page', label: fresh.length > BRIEF_MAX ? `看纪要（还有 ${fresh.length - BRIEF_MAX} 条）` : '看纪要' }, { id: 'ask', label: '问一句' }], until: now() + 20000 });
  }
  function ask(text) {
    const s = service();
    if (!rec || !s) throw new Error('现在没有在录的会议');
    const r = s.control(rec.id, 'ask', { q: text, speed: 'fast' });
    const list = r?.meeting?.answers || peek(rec.id)?.answers || [];
    question = { meetingId: rec.id, id: list.at(-1)?.id || '' };
    return true;
  }
  function answered(quiet) {
    if (!question || quiet || card) return;
    const q = (peek(question.meetingId)?.answers || []).find(x => x.id === question.id);
    if (q && !['done', 'error', 'cancelled'].includes(q.state)) return;
    question = null;
    if (!q || q.state === 'cancelled') return;
    const ok = q.state === 'done';
    show({ kind: 'answer', tone: ok ? '' : 'bad', title: clip(q.q, 40), text: ok ? clip(q.answer, 160) : '没答成：' + clip(q.error || '原因见会议页', 80),
      buttons: [{ id: 'page', label: '看全文', primary: true }, { id: 'ask', label: '再问一句' }], until: now() + 40000 });
  }
  function finalReady(quiet, hushed) {
    if (!after || rec || card || quiet) return;
    const m = peek(after.id);
    if (!m) { after = null; return; }
    if (m.state === 'interrupted') { if (now() >= after.until) after = null; return; }   // 中断的那场不会自己出纪要，已经如实说过
    const done = m.state === 'ended' && !m.finalRequested && !m.job;
    if (!done && now() < after.until) return;
    const quietEnd = after.quiet; after = null;
    if (!done && quietEnd) return;   // 等着装转写：停录时已经说过
    if (done && !m.summary) return;   // 没说话的短会：会议页自己写明原因，不再举一张空卡
    show(done ? { kind: 'ready', title: '纪要整理好了', text: !hushed && m.title && m.title !== require('../company-assistant/meeting-naming').DEFAULT_TITLE ? clip(m.title, 40) : '', buttons: [{ id: 'page', label: '看纪要', primary: true }], until: now() + 30000 }
      : { kind: 'error', tone: 'bad', title: '纪要还没整理好', text: '录像和原话都已保存，到会议页能看到卡在哪一步。', buttons: [{ id: 'page', label: '去会议页看', primary: true }] });
  }

  // ---------- 主循环 ----------
  // quiet：正在全屏或放映，不举任何带会议内容的卡片（桌宠此刻多半也藏着）。
  async function tick({ quiet = false } = {}) {
    if (disposed || regBusy) return;
    regBusy = true; const mine = epoch;
    try {
      if (askOn() || rec?.ours) seen(await detect());
      else if (presence) { presence = null; choice = ''; if (card?.kind === 'ask' || (card?.kind === 'error' && !rec && !after)) card = null; }
      if (disposed || mine !== epoch) return;
      const id = liveId();
      if (!rec && id && !pending) {   // 用户自己在会议页开的录制：也看得到、能结束；关掉桌宠前由它开的那场，重新打开后照样归它收尾
        const ours = id === oursId;
        rec = { id, ours, startedAt: now(), told: ours ? toldOf(id) : new Set(), lastSaid: ours ? now() : 0, revision: '' };
        if (ours) { presence ||= { since: now(), confirmed: true, leftAt: 0 }; presence.confirmed = true; }   // 人要是已经走了，照样按离会收尾
        choice = 'accepted'; if (card?.kind === 'ask') card = null;
      }
      if (rec && !pending && id !== rec.id) { const gone = rec; if (id) { rec = null; } else ended({ id: gone.id, ours: gone.ours, auto: false, broken: peek(gone.id)?.state === 'interrupted' }); }
      if (rec && rec.mic === undefined && !pending) learn(rec);
      if (card?.until && now() >= card.until) card = null;
      if (card?.kind === 'ask' && now() - card.at >= ASK_MS) { choice = 'parked'; card = null; }
      if (presence?.confirmed && !presence.leftAt && !choice && !rec && !card && !pending && askOn()) {
        if (!quiet) { choice = 'asking'; askCard(); }
      }
      if (card?.kind === 'ask') card.text = askNote();   // 伴侣可能比问句晚几秒才录起来
      const hushed = hush(); hidden = quiet;
      if (hushed && card?.kind === 'brief') card = null;   // 刚切到安静：正举着的会议内容马上收
      watch(); answered(quiet); finalReady(quiet, hushed); brief(quiet || hushed);
    } catch (error) { logger.warn?.('[pet-meeting] ', error?.message); }
    finally { regBusy = false; }
    notify();
  }
  const askNote = () => (companion()?.status?.()?.recording === true ? '全天伴侣正在录声音；开始后改由这边录，只留一份。' : '');
  function askCard() {
    show({ kind: 'ask', title: '检测到云会议，要录下来并整理纪要吗？', text: askNote(),
      buttons: [{ id: 'start', label: '开始录制', primary: true }, { id: 'decline', label: '这次不用' }], foot: { id: 'never', label: '以后不再问' } });
  }
  function controls() {
    const m = peek(rec?.id);
    show({ kind: 'controls', title: rec?.capture === 'lost' ? '现在没在录，请到会议页处理' : m?.state === 'paused' ? '录制已暂停' : '正在录这场会', text: rec?.mic ? '会议里静音了，你说的话照样会录。' : rec?.mic === false ? '你的麦克风已关，只录会议的声音。' : '',
      ...(rec?.mic == null ? {} : { mic: rec.mic ? { id: 'mic-off', label: '不录我的麦克风' } : { id: 'mic-on', label: '重新录我的麦克风' } }),
      buttons: [{ id: 'stop', label: '结束录制', primary: true }, { id: 'back', label: '回到会议' }, { id: 'page', label: '看纪要' }, { id: 'ask', label: '问一句' }], ...(rec?.ours ? { talk: talk() } : {}), until: now() + 15000 });
  }

  function act(action, value) {
    const kind = card?.kind;
    if (action === 'pill') { if (rec) controls(); else if (presence && !presence.leftAt) { choice = 'asking'; askCard(); } return true; }
    if (action === 'close') { if (kind === 'ask') choice = 'parked'; show(null); return true; }
    if (action === 'start') { if (kind !== 'ask' && kind !== 'error') return false; void start(); return true; }   // 只有问句和「再试一次」能开始
    if (action === 'decline') { choice = 'declined'; show(null); return true; }
    if (action === 'never') { presence = null; choice = 'declined'; saveSettings({ meetAsk: false }); show(null); return true; }
    if (action === 'stop') { void stop(); return true; }
    if (action === 'continue') { void resume(); return true; }
    if (action === 'page') { show(null); openPage(); return true; }
    if (action === 'mic-off' || action === 'mic-on') { if (!rec) return false; void setMic(action === 'mic-on'); return true; }
    if (action === 'back') { show(null); void backToMeeting(); return true; }
    if (action === 'ask') { if (!rec) return false; show(null); openAsk(); return true; }
    if (action === 'talk') { if (!TALKS.includes(value)) return false; saveSettings({ meetTalk: value }); controls(); return true; }
    return false;
  }

  function state() {
    const pill = rec ? { kind: 'rec', since: startedAt(), paused: rec.capture === 'paused' || peek(rec.id)?.state === 'paused', ...(rec.capture === 'lost' ? { lost: true } : {}) }
      : presence?.confirmed && !presence.leftAt && choice === 'parked' && askOn() ? { kind: 'offer' } : null;
    const shown = card && !(card.kind === 'ask' && !askOn()) && !(hidden && CONTENT.has(card.kind)) ? card : null;   // 正在放映：带会议内容的先不露出来
    if (!pill && !shown) return null;
    const { at: _a, until: _u, ...c } = shown || {};
    return { pill, card: shown ? c : null };
  }
  const startedAt = () => Number(peek(rec.id)?.startedAt || peek(rec.id)?.createdAt) || rec.startedAt;

  return {
    tick, act, ask, result, state, recording,
    wanted: () => askOn() || !!rec || !!after || !!liveId(),
    // 从入会到收尾：桌宠窗口这段时间不进屏幕共享和录屏。
    shielded: () => !!(presence?.confirmed || rec || card),
    // 桌宠关掉：正举着的、等着的都作废。会议页在录的照录（会议页上看得见、能停），重新打开桌宠再接回来。
    reset() {
      epoch++; if (rec?.ours) oursId = rec.id;
      if (pending) pending.finish({ ok: false, code: 'closed', error: '桌宠已关闭' });
      presence = null; choice = ''; rec = null; after = null; question = null; card = null; autoStopping = reconnecting = hidden = false; view = '';
    },
    dispose() { disposed = true; if (pending) pending.finish({ ok: false, code: 'closed', error: '桌宠已关闭' }); card = null; },
    _debug: () => ({ regReads: regReads.filter(t => now() - t <= 60000).length, presence: presence && { ...presence }, choice, rec: rec && { ...rec, told: rec.told.size }, after, question, card }),
  };
}

module.exports = { createMeetingFlow, freshItems, briefLines, isMeetingApp, minutesOf, TALKS, TICK_MS, CONFIRM_MS, LEAVE_MS, REJOIN_MS, REG_BUSY_MS, REG_IDLE_MS, ASK_MS, GAP_MS };
