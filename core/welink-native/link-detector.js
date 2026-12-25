'use strict';
// F1 自动保护：认出「用户在 CodeAgent 终端里手动 /welink 连上了 WeLink 个人助手」的会话。
//
// 规则（契约 §2 F1）：
// - 只看 CodeAgent 终端会话；用户（或 Hub 的手机助手）往终端敲过 `/wel…` 之后才开始读屏，平时零开销；
// - 屏幕出现「已连接」标记 → welinkLinked=true：进休眠保护名单（闲置巡检、内存压力档、低开销软上限都跳过），卡片显示「WeLink」小标；
// - 出现断开标记、进程退出或会话休眠 → 清除。
// 认命令（审查 2026-11-27）：回车提交了 /welink 只算「待确认」；屏幕上真的出现 WeLink 连接页（菜单、二维码、
//       填 AppKey、选已有助手）才算进了连接流程，之后才认连接状态。敲了又删、Esc 清掉、2 分钟没进连接页都不算。
// 读屏：输出停下约 1.5 秒后渲染一次当前整屏再判断（CodeAgent 整屏重绘，字节流里的文字会错位）；
//       没有渲染器时（单测）退化为读去转义后的最近输出。认不出文案时只是不保护，不会动终端。
// 隐私：认出命令后不再记按键；整屏文字只在判断时用、不保存（填 AppKey 页上显示着用户输入的凭据）。
const { stripAnsi } = require('../ansi-utils');
const { loadMarkers, pageOf, linkOf, WELINK_PAGES } = require('./markers');

const INPUT_LINE_MAX = 64;      // 只记当前这一行的前几十个字，够认出 /welink 就行
const TAIL_MAX = 4096;          // 没有渲染器时的退路：最近 4 KB 去转义文字
const SETTLE_MS = 2000;         // 输出停下多久再读屏
const MIN_GAP_MS = 2000;        // 两次读屏至少隔这么久（审查：别让主进程反复回放）
const MAX_WAIT_MS = 10000;      // 输出一直不停时，最多顺延这么久
const UNSURE_MAX_MS = 60000;    // 进过连接页、现在认不出是哪一页：最多再拦这么久，不让会话一直发不出话
// WeLink 各页实录（1.2615.02.05）都没有「│ >」输入框，底部是「… | Back esc」操作条；填已有助手那一页的两个栏名各占一行。
// 窄屏折行、改了标题时页名认不出，靠这两样仍认得出还在页面里；这时按 Esc 就能离开，所以不设时限。
const STILL_IN_PAGE = /(?:^|\|)\s*(?:Back|返回)\s*esc\s*[│┃]?(?:\s*$|\s{3,}\S)/i; // 右侧信息栏可能和操作条同一行
const FORM_LABELS = new Set(['AppID:', 'AppKey:']);
const stillInPage = lines => lines.some((line, i) => STILL_IN_PAGE.test(line) || FORM_LABELS.has(line.trim())
  || (/(?:^|\|)\s*(?:Back|返回)\s*$/i.test(line) && /^\s*esc\b/i.test(lines[i + 1] || ''))); // 窄屏把「Back esc」折成两行
// 首次菜单（只有「扫码新建」「填已有」两项，没有可连的助手）：只看到这一页就退出，不可能连上。
const plainMenu = (page, text) => ['welinkMenu', 'notWhitelisted'].includes(page) && /Select 1\/2\s*\|/i.test(text)
  && !text.split('\n').some(line => /Select 1\/2/i.test(line) && /空格|\bspace\b/i.test(line)); // 只看操作条，对话和目录名里的字不算
const CONFIRM_MS = 2 * 60000;   // 提交 /welink 后这么久没看到 WeLink 连接页，就当没进连接流程

// 用补全、方向键或历史打开的 /welink，按键里看不到完整命令：回车后这段时间只在输出里找连接页的字样（不读屏），找到才当作打开了 /welink。
const PROBE_MS = 10000;
const PROBE_MAX = 256 * 1024;   // 最多看这么多输出
const PROBE_KEEP = 256;         // 字样可能被切在两段输出之间：留一小段尾巴，认出来或窗口过后的下一段输出时丢
const OPENED = /连接\s*WeLink|Connect\s*to\s*WeLink|(?<![\w./-])\/welink(?:-access)?(?![\w/-])(?!\s*(?:WeLink\s*)?连接管理)/i; // 补全列表、帮助里的「/welink  WeLink 连接管理」不算
const NAV_KEYS = /\x1b(?:\[|O)[AB]|[\x0e\x10\x12]/; // ↑ ↓、Ctrl+N / P / R
const COMMANDS = ['/welink', '/welink-access'];

// 只留真正敲进框里的字：先去掉终端自动上报的鼠标、焦点、颜色应答（不去掉的话，滚一下滚轮再打 /welink 就认不出），再去方向键、粘贴括号等。
const typedText = data => data.replace(require('../pty-user-input').PTY_PROTOCOL_REPLY_RE, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1bO[@-~]/g, '');

// 屏幕最下面就是首次菜单（Connect to Welink）：不靠按键记录也认得出。只看最后几行，对话里提到这些字不算。
function isWelinkMenu(lines) {
  const tail = (Array.isArray(lines) ? lines : []).filter(line => String(line || '').trim()).slice(-10);
  return tail.some(line => /^\s*Connect to Welink\b/i.test(line)) && ['welinkMenu', 'notWhitelisted'].includes(classifyScreen(tail).page);
}

// 纯函数：一屏文字现在是哪一页、连接状态如何。认不出返回 'unknown'。
function classifyScreen(text, markers) {
  const m = markers || loadMarkers();
  const plain = Array.isArray(text) ? text.join('\n') : String(text || '');
  return { page: pageOf(plain, m), link: linkOf(plain, m) };
}

// 这一屏说明还在 WeLink 页（in）、已经回到输入框（left），还是认不出（unsure）。
// 只看最后一个输入框下面的内容：对话里引用的「AppKey」等字在框上面，不算停在那一页；
// 反过来，历史里带「>」的引用在上面、连接页在下面时，也不会把引用当成输入框。
function placeOf(text, page, markers) {
  const lines = (Array.isArray(text) ? text : String(text || '').split(/\r?\n/)).map(line => String(line || ''));
  const box = require('../pty-prompt-submit').codeAgentInputBox(lines);
  const below = box ? lines.slice(box.at + 1) : lines;
  if (stillInPage(below) || (box && WELINK_PAGES.includes(classifyScreen(below, markers).page))) return 'in';
  // 框里还是刚代输的 /welink：命令没提交完，不算离开。
  if (box && !/^\/welink(?:-access)?\b/i.test(box.text)) return 'left';
  if (WELINK_PAGES.includes(page)) return 'in';
  return page === 'idle' ? 'left' : 'unsure';
}

function createWelinkLinkDetector(options = {}) {
  const isEligible = typeof options.isEligible === 'function' ? options.isEligible : () => true;
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  const onScreen = typeof options.onScreen === 'function' ? options.onScreen : null;
  const readScreen = typeof options.readScreen === 'function' ? options.readScreen : null; // async id -> string[]
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const settleMs = Number.isFinite(options.settleMs) ? options.settleMs : SETTLE_MS;
  const enabled = typeof options.enabled === 'function' ? options.enabled : () => true;
  let markers = options.markers || loadMarkers({ dataDir: options.dataDir });
  const sessions = new Map(); // sessionId -> { line, armed, armedAt, linked, linkedAt, tail, page, link, timer, reading, again }

  function entry(sessionId) {
    let e = sessions.get(sessionId);
    if (!e) { e = { line: '', armed: false, armedAt: 0, confirmed: false, linked: false, linkedAt: 0, tail: '', page: 'unknown', link: 'unknown', lastLink: 'unknown', onPage: false, entered: false, unsureAt: 0, over: 0, nav: false, probeUntil: 0, probeSeen: 0, probeTail: '', pastMenu: false, sawInput: false, byHub: false, timer: null, reading: false, again: false }; sessions.set(sessionId, e); }
    return e;
  }

  function setLinked(sessionId, e, linked, reason) {
    if (e.linked === linked) return;
    e.linked = linked;
    e.linkedAt = linked ? now() : 0;
    try { onChange({ sessionId, linked, reason, at: now() }); } catch { /* 通知失败不影响判定 */ }
  }

  // 又一次进入连接流程：上次已断开的话从头算；上次可能还连着的保留记录。
  function restart(e) {
    if (e.lastLink === 'disconnected') e.pastMenu = false;
    e.lastLink = 'unknown';
  }

  // 用户在终端里打开了 /welink（第几次都一样）：直到看见输入框，都当作停在连接页；认不出的画面从现在起最多拦 1 分钟。
  function opened(e) {
    e.armed = true; e.armedAt = now(); e.line = ''; e.over = 0; e.nav = false;
    e.probeUntil = 0; e.probeSeen = 0; e.probeTail = '';
    restart(e);
    e.sawInput = false; e.onPage = true; e.entered = false; e.unsureAt = now();
  }

  function apply(sessionId, e, lines) {
    const { page, link } = classifyScreen(lines, markers);
    e.page = page; e.link = link;
    if (e.onPage && e.unsureAt && now() - e.unsureAt >= UNSURE_MAX_MS) e.onPage = false; // 已经放行过：之后开别的菜单不再重新锁上
    // 刚敲完 /welink 就出现操作条：窄屏认不出页名，也算进了连接页。
    const place = placeOf(lines, page, markers), inPage = place === 'in' && (WELINK_PAGES.includes(page) || (!e.confirmed && !e.sawInput && now() - e.armedAt <= CONFIRM_MS));
    if (place === 'left') e.sawInput = true; // 命令之后已经回到输入框：再出现的操作条是别的菜单（如 /model）
    if (inPage && !e.onPage) restart(e); // 重新进连接页：上次的「已断开」作废，等新的状态
    if (link !== 'unknown') e.lastLink = link; // 重绘后状态行不见了也记得最后一次看到的是连着还是断开
    if (inPage) e.onPage = e.entered = true;
    else if (place === 'left') e.onPage = e.entered = false;
    // 到过能连上的页面：首次菜单以外的 WeLink 页，或 Hub 代输后认不出的页面（选已有助手那一页没有真机核过）。
    if (e.onPage && (e.entered || e.byHub) && place !== 'left' && !plainMenu(page, Array.isArray(lines) ? lines.join('\n') : String(lines || ''))) e.pastMenu = true;
    if (place !== 'unsure') e.unsureAt = 0;
    else if (!e.unsureAt) e.unsureAt = now();
    if (!e.confirmed) {
      // 进了 WeLink 连接页、或窗口期内直接看到 WeLink 已连接状态行（选已有助手很快连上，菜单一闪而过）都算进了连接流程。
      // 状态行本身只认带 WeLink 字样的那一行，所以这里不会被「Database connected」之类带偏。
      // Hub 代输的已排除同名技能，命令后出现的陌生页面就是 WeLink 自己的页面（选已有助手那一页的文案没有真机核过）。
      if (inPage || (e.byHub && e.onPage && page === 'unknown') || (link === 'connected' && now() - e.armedAt <= CONFIRM_MS)) e.confirmed = true;
      else {
        if (now() - e.armedAt > CONFIRM_MS) sessions.delete(sessionId); // 没进连接流程：不再读这个会话的屏
        return { page, link };
      }
    }
    if (link === 'connected') setLinked(sessionId, e, true, 'marker');
    else if (link === 'disconnected') setLinked(sessionId, e, false, 'marker');
    if (onScreen) { try { onScreen({ sessionId, page, link, lines }); } catch { /* 观察方出错不影响判定 */ } }
    return { page, link };
  }

  // 用户往终端敲的字：维护「当前这一行」，看是不是 /wel 开头。粘贴、Hub 自己送的 /welink 也经过这里。
  function noteInput(sessionId, data) {
    if (!sessionId || typeof data !== 'string' || !data) return;
    const existing = sessions.get(sessionId);
    // 认出命令之后就不再记用户敲的字：首次连接时用户会在终端里输入 APPID/APPKEY，Hub 一个字都不留。
    if (existing && existing.armed) { trackAgain(existing, data); return; }
    if (!enabled() || !isEligible(sessionId)) return;
    const e = entry(sessionId);
    if (data === '\x1b') { e.line = ''; e.nav = false; } // 单按 Esc：CodeAgent 输入框清空
    if (NAV_KEYS.test(data)) e.nav = true;
    // 去掉方向键、功能键、粘贴括号等转义序列（CSI / SS3），只留真正敲进框里的字
    const text = typedText(data);
    for (const ch of text) {
      if (e.armed) break;
      if (ch === '\r' || ch === '\n' || ch === '\t') { // 只有回车或 Tab 提交完整命令才算
        checkLine(e);
        if (e.armed) break;
        if (ch === '\t' && e.line.startsWith('/')) { e.nav = true; continue; } // 补全：框里变成什么这里看不到
        if (ch === '\r') maybeOpened(e);
        e.line = ''; e.nav = false; continue;
      }
      if (ch === '\x7f' || ch === '\b') { e.line = e.line.slice(0, -1); continue; }
      if (ch === '\x03' || ch === '\x15') { e.line = ''; e.nav = false; continue; }
      if (ch < ' ' || ch === '\x1b') continue;
      if (e.line.length < INPUT_LINE_MAX) e.line += ch;
    }
    if (!e.armed && !e.linked && !e.line && !e.nav && !e.probeUntil) sessions.delete(sessionId); // 没敲过 /welink 的会话不留状态
  }

  function checkLine(e) {
    if (e.armed || !e.line) return;
    if ((markers.command || []).some(r => r.test(e.line))) opened(e);
  }

  // 回车提交的可能是补全或历史里的 /welink：只有斜杠命令、或用方向键选过的才值得看。已经在连接页里时，方向键加回车是在选菜单。
  function maybeOpened(e) {
    if (e.onPage || (!e.nav && !e.line.startsWith('/'))) return;
    e.probeUntil = now() + PROBE_MS; e.probeSeen = 0; e.probeTail = '';
  }

  // 用过 /welink 之后，只跟踪「这一行到目前为止是不是 /welink 的开头」：line 只会是命令本身的前几个字，
  // 对不上的字只计个数（退格要用），内容不留——用户可能正在填 AppID / AppKey。
  function trackAgain(e, data) {
    if (data === '\x1b') { e.line = ''; e.over = 0; e.nav = false; return; }
    if (NAV_KEYS.test(data)) e.nav = true;
    const text = typedText(data);
    for (const ch of text) {
      if (ch === '\r') {
        if (!e.over && COMMANDS.includes(e.line)) opened(e); else maybeOpened(e);
        e.line = ''; e.over = 0; e.nav = false;
      } else if (ch === '\t') { if (!e.over && COMMANDS.includes(e.line)) opened(e); else if (e.line && !e.over) e.nav = true; else { e.line = ''; e.over = 0; } }
      else if (ch === '\n' || ch === '\x03' || ch === '\x15') { e.line = ''; e.over = 0; e.nav = false; }
      else if (ch === '\x7f' || ch === '\b') { if (e.over) e.over -= 1; else e.line = e.line.slice(0, -1); }
      else if (ch < ' ' || (ch === ' ' && !e.over && (!e.line || COMMANDS.includes(e.line)))) continue; // 命令前后的空格不影响
      else if (!e.over && COMMANDS[1].startsWith(e.line + ch.toLowerCase())) e.line += ch.toLowerCase();
      else e.over += 1;
    }
  }

  // 补全、历史提交之后的十秒里，只在输出文字里找连接页的字样。
  function probe(sessionId, e, data) {
    e.probeSeen += data.length;
    let text = '';
    try { text = stripAnsi(e.probeTail + data); } catch { /* 认不出就等下一段 */ }
    if (now() < e.probeUntil && OPENED.test(text)) { opened(e); return; }
    e.probeTail = (e.probeTail + data).slice(-PROBE_KEEP);
    if (now() < e.probeUntil && e.probeSeen < PROBE_MAX) return;
    e.probeUntil = 0; e.probeSeen = 0; e.probeTail = '';
    if (!e.armed && !e.line && !e.nav) sessions.delete(sessionId);
  }

  async function evaluate(sessionId) {
    const e = sessions.get(sessionId);
    if (!e || !e.armed) return null;
    if (!enabled()) { setLinked(sessionId, e, false, 'disabled'); return null; }
    if (!readScreen) return apply(sessionId, e, e.tail);
    if (e.reading) { e.again = true; return null; }
    e.reading = true;
    try {
      let lines = null;
      try { lines = await readScreen(sessionId); } catch { lines = null; }
      if (sessions.get(sessionId) !== e) return null; // 读屏期间会话没了
      return Array.isArray(lines) ? apply(sessionId, e, lines) : null;
    } finally {
      e.reading = false;
      if (e.again && sessions.get(sessionId) === e) { e.again = false; schedule(sessionId, e); }
    }
  }

  // 输出一直不停（界面在刷新）时也不能一直拖：距第一次待读超过 10 秒就不再顺延。
  function schedule(sessionId, e) {
    const t = now();
    if (!e.pendingSince) e.pendingSince = t;
    if (e.timer) { if (t - e.pendingSince >= MAX_WAIT_MS) return; clearTimer(e.timer); }
    const gap = e.lastEvalAt ? Math.max(0, MIN_GAP_MS - (t - e.lastEvalAt)) : 0;
    e.timer = setTimer(() => { e.timer = null; e.pendingSince = 0; e.lastEvalAt = now(); void evaluate(sessionId); }, Math.max(settleMs, gap));
    if (e.timer && typeof e.timer.unref === 'function') e.timer.unref();
  }

  // 终端输出：只有敲过 /welink 的会话才读屏；有渲染器时等输出停下再读一次整屏。
  function noteOutput(sessionId, data) {
    const e = sessionId && sessions.get(sessionId);
    if (!e || typeof data !== 'string' || !data) return;
    if (e.probeUntil) probe(sessionId, e, data);
    if (!e.armed) return;
    if (readScreen) { schedule(sessionId, e); return; }
    let plain;
    try { plain = stripAnsi(data); } catch { return; }
    e.tail = (e.tail + plain).slice(-TAIL_MAX);
    void evaluate(sessionId);
  }

  // 进程退出、会话关闭或休眠：连接随进程一起没了。
  function noteExit(sessionId, reason = 'exit') {
    const e = sessionId && sessions.get(sessionId);
    if (!e) return;
    if (e.timer) clearTimer(e.timer);
    sessions.delete(sessionId);
    if (e.linked) { e.linked = false; try { onChange({ sessionId, linked: false, reason, at: now() }); } catch {} }
  }

  // Hub 自己（手机助手会话）要读屏时，先把它标为已敲过命令。
  function arm(sessionId) {
    if (!sessionId) return;
    const e = entry(sessionId);
    // 上次没进连接页就算了的：重新计时，不沿用旧的 2 分钟窗口。
    if (!e.armed || !e.confirmed) { e.armed = true; e.armedAt = now(); e.line = ''; }
    restart(e);
    e.sawInput = false;
    e.byHub = true; e.onPage = true; e.unsureAt = 0; // 直到看见输入框（或认不出超过时限），都当作还停在 WeLink 页，不再往里输入
  }

  // 连着，或可能连着：到过能连上的页面、又没看到「已断开」。终端保留与休眠保护都按它算；小标只看确认的。
  const maybeLinked = e => e.linked || (e.confirmed && e.pastMenu && e.lastLink !== 'disconnected');
  function protectedIds() {
    const ids = new Set();
    if (!enabled()) return ids;
    for (const [id, e] of sessions) if (maybeLinked(e)) ids.add(id);
    return ids;
  }

  function linkedIds() {
    const ids = new Set();
    if (!enabled()) return ids;
    for (const [id, e] of sessions) if (e.linked) ids.add(id);
    return ids;
  }

  return {
    noteInput,
    noteOutput,
    noteExit,
    arm,
    evaluate,
    linkedIds,
    protectedIds,
    isLinked: sessionId => enabled() && !!sessions.get(sessionId)?.linked,
    status: sessionId => {
      const e = sessions.get(sessionId);
      return e ? { armed: e.armed, confirmed: e.confirmed, linked: e.linked, linkedAt: e.linkedAt, page: e.page, link: e.link, lastLink: e.lastLink, maybeLinked: maybeLinked(e), onPage: e.onPage, unsureMs: e.unsureAt ? now() - e.unsureAt : 0 } : null;
    },
    reloadMarkers: next => { markers = next || loadMarkers({ dataDir: options.dataDir }); },
    _sessions: sessions,
  };
}

// 终端此刻是不是停在 WeLink 连接页：在那里打字加回车等于替用户按确认，空格会断开已连的助手。
// 先看当前这一屏；认不出时按记录（进了连接页、还没见到输入框）判断，超过 UNSURE_MAX_MS 就放行。没用过 /welink 的会话（只留着没提交的草稿也算没用过）不读屏。
async function atWelinkPage(status, readScreen, { always = false } = {}) {
  if (!status?.armed && !always) return false;
  let place = 'unsure', page = 'unknown';
  try { const lines = await readScreen(); page = classifyScreen(lines).page; place = placeOf(lines, page); } catch { /* 读不到屏：按记录判断 */ }
  if (place === 'left') return false;
  // 只有操作条、认不出页名：别的菜单也有操作条，进过 WeLink 页才算。
  if (place === 'in') return WELINK_PAGES.includes(page) || !!status?.onPage;
  return !!status?.onPage && !(status.unsureMs >= UNSURE_MAX_MS);
}

module.exports = { UNSURE_MAX_MS, atWelinkPage, isWelinkMenu, createWelinkLinkDetector, classifyScreen, INPUT_LINE_MAX, TAIL_MAX, SETTLE_MS };
