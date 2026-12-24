'use strict';
// 助理桌宠的窗口与行为（主进程）。设计：docs/design/hub-pet.md。
// 一个透明、无边框、置顶、不进任务栏的小窗，Hub 开着时出现；动画全在渲染端（renderer/hub-pet/pet.js），
// 这里负责：窗口位置（拖动、惯性、贴边、躲边、记住位置）、姿态判断、气泡排队、右键菜单、打开助理页。
const fs = require('fs');
const path = require('path');
const { ASSISTANT_ACTIONS, LIVE_MENU_STATUSES, LIVE_STATUS_LABELS, LIVE_WORK_STATUSES, MODES, ROLES, SpeechQueue, chatterFor, decidePose, localDateKey, petLiveView, speakGate, weeklyNudge } = require('../core/hub-pet/state');
const { applyReply, cleanName, noteSpoken, normalizePrefs, pickLine } = require('../core/hub-pet/talk');
const { allowedRange, clampRest, clampTo, restRange, cubicOut, dockOf, flingPlan, flyAt, isThrow, peekSide, releasePlan, walkIntervals, walkPlan } = require('../core/hub-pet/motion');
const { MEET_TALKS, CLICK_MODES, DBL_MODES, NOTIFY_MODES, SHOW_MODES, SOUND_VOLUMES, SCALE_MAX, SCALE_MIN, createSettingsStore, isQuietNotice, isUrgentNotice, parseBox, parseScale } = require('../core/hub-pet/settings');
const { DEFAULT_ROLE, createRolePackStore } = require('../core/hub-pet/role-packs');
const { MEETING_APPS, createFullscreenWatch } = require('../core/hub-pet/fullscreen-watch');
const { createDiskWatch } = require('../core/hub-pet/disk-watch');
const { THEME_IDS, isLightTheme } = require('../core/theme-config');
const { createTodoCard } = require('./hub-pet-todo-card');
const { createInboxCard } = require('./hub-pet-inbox-card');
const { COMBO_WINDOW_MS, FOCUS_MS, comboTap, focusDueFresh, focusInfo, focusLabel, muteExpiry, muteInfo } = require('../core/hub-pet/feel');
const { bumpCount, countsFor, recapBlock, recapCard } = require('../core/hub-pet/recap');
// 只有桌宠会说的卡片：不受回执三档（右下角小卡 / 关闭）影响。
const PET_ONLY_KINDS = new Set(['disk', 'growth', 'recap']);

const WIN_W = 280;
const WIN_H = 340;                       // 原大小时的窗口高度；放大后按身体加高（winH）
const BODY = 150;                        // 原大小时宠物身体的显示尺寸（DIP），在窗口底部居中
const INSET = { left: (WIN_W - BODY) / 2, right: (WIN_W - BODY) / 2, top: 0, bottom: 6 };
// 大小（2026-10-18 用户：设置里滑动条连续调）：身体 = BODY × scale（SCALE_MIN–SCALE_MAX，见 core/hub-pet/settings.js）；
// 窗口宽不变（放到最大 240 也装得下），高度按身体加高。
const HEAD_ROOM = WIN_H - BODY;          // 身体上方留给气泡、提醒列表的高度
const MARGIN = 24;
const EDGE_CUT_MAX = 120;                // 告诉渲染端「窗口伸出屏幕」的宽度上限，见 edgeCut
const PEEK_VISIBLE = 0.42;               // 躲边时露出身体的比例
// 贴边收起（2026-12-11 用户定）：拖到整块桌面的外侧边（左右）松手就缩进去只露半身；鼠标停在露出的半截上 0.15 秒探出来，
// 离开 0.6 秒缩回去；有话要说、菜单或卡片开着时探出来，说完再缩回。两屏交界处不缩（那里本来就不吸边，见 motion.js edgeInfo）。
const TUCK_VISIBLE = 0.5;
const TUCK_OUT_MS = 150;
const TUCK_BACK_MS = 600;
// 躲边时告诉用户为什么躲（2026-12-05 同事反馈「有时候出现，有时候又不见了」，以前看不出原因）：悬停露出的那一截、右键菜单状态行都写这句。
const PEEK_WHY = '检测到全屏，先躲在边上（拖出来这次就不躲）';
const PEEK_MENU = '全屏中先躲着，拖出来就不躲';   // 右键菜单状态行（宽 160px、最多两行）用短句，悬停露出的那一截仍用完整一句
const NOTICE_LINGER_MS = 6000;           // 「只在提醒时出现」：提醒说完、处理完后再待 6 秒才躲回去（Issue #32）
const DOT_LINGER_MS = 12000;             // 躲着时没开口、直接收进小圆点的提醒：等用户在电脑前时出来亮 12 秒角标
const PRESENT_IDLE_SEC = 120;            // 键鼠 2 分钟内动过才算人在电脑前
const POLL_MS = 4000;                    // 看助理忙不忙、有没有离开电脑
const DRAG_TICK_MS = 16;
// 鼠标是否落在桌宠身上：每 100ms 看一次光标位置，只有光标进了桌宠窗口的方框才问渲染端「点到身体没有」。
// 以前用 setIgnoreMouseEvents 的 forward（Windows 上是全局低级鼠标钩子）：Hub 主进程一忙，全系统鼠标都卡顿、漂移（2026-10-30 同事反馈）。
const HOVER_TICK_MS = 100;
// 人走开了（2026-12-05 G13）：系统 60 秒没有键鼠输入、光标也不在桌宠附近时，光标巡视退到 400ms 一次，渲染端待机降到 10 帧/秒；
// 光标一动、敲一下键盘或凑近桌宠就当场恢复（最迟 400ms）。平时每秒看一次系统空闲时间，不额外起定时器。
const AWAY_IDLE_SEC = 60;
const AWAY_TICK_MS = 400;
const AWAY_CHECK_TICKS = 10;
// 光标离桌宠窗口至少这么远才算「走开」（复审 P2-3）：400ms 才看一次光标，人回来直接去点桌宠时，
// 要先移过这 300 DIP，巡视在半路就看到光标动了、恢复 100ms，到身体上时已经接住，第一下不会点穿到下面的窗口。
const AWAY_FAR_DIP = 300;
// 锁屏自检（复审 P1）：远程桌面断开重连、快速切换用户时系统未必发「解锁」。锁屏 10 秒后起，每 4 秒巡视时看一眼：
// 系统明确报「不在锁屏界面」（active / idle）就当已解锁；系统说不清（unknown、拿不到）时，要 5 秒内有人动过键鼠
// （盖住一整个 4 秒巡视间隔，r2f 复审 P1-1）。巡视在跑本身说明电脑醒着，所以「睡眠」也一并解除。
const LOCK_GRACE_MS = 10000;
const UNLOCK_ACTIVE_SEC = 5;
const UNLOCK_PEEK_GRACE_MS = 5000;       // 解锁后这么久内，读到的「全屏」不让桌宠开始躲边（锁屏界面正在退场，Issue #578）
const CLICK_SLOP = 4;
const MODE_LABELS = { lively: '活泼', gentle: '温和', quiet: '安静' };
const MODE_HINTS = { lively: '提醒之外，早上问候、久坐提醒', gentle: '只说助理的提醒', quiet: '不说话，只亮小圆点' };

const MODE_SET = new Set(MODES);
// 2026-11-17 r27f：鼠标离身体中心多近算「靠近」（身体半宽 + 这么多 DIP）；按住多久算抱抱；两次单击隔多久内算双击。
const NEAR_PAD = 110;
const HUG_MS = 600;
const DOUBLE_MS = 400;
// 在任务栏上走动：出来后 4–8 分钟第一次，之后每 8–15 分钟一次；条件不满足（在说话、在开会、人走开了……）1–2 分钟后再看。
const WALK_FIRST = [240000, 480000];
const WALK_EVERY = [480000, 900000];
const WALK_RETRY = [60000, 120000];
const between = ([lo, hi]) => Math.round(lo + Math.random() * (hi - lo));

// Chromium 自己退到软件合成时（显卡驱动被拉黑、远程桌面、虚拟机），没开兼容模式也一样是 CPU 在画每一帧（2026-12-05 同事反馈「桌宠好卡」）。
// 以前只认「启动时关了硬件加速」，这种电脑上桌宠照显卡档排帧。刚启动那几秒显卡进程还没起来，状态会先报 software
// （本机实测：ready 时 disabled_software，1.5 秒后 enabled），所以启动 SOFT_GRACE_MS 内不认；之后每次巡视按当时状态算。
const SOFT_GRACE_MS = 10000;
const MODULE_AT = Date.now();
function softCompositing(app, t = Date.now(), since = MODULE_AT) {
  if (t - since < SOFT_GRACE_MS) return false;
  try {
    const v = app && typeof app.getGPUFeatureStatus === 'function' ? app.getGPUFeatureStatus()?.gpu_compositing : '';
    // 只认明确的软件或关闭状态；以后出现不认识的新状态时不降级（复审 P2-2）。
    return typeof v === 'string' && /^(?:disabled|unavailable)_/.test(v);
  } catch (_) { return false; }
}

function createHubPetController({
  BrowserWindow, BaseWindow = null, screen, ipcMain, Menu, powerMonitor, app,
  htmlPath, preloadPath, assetsDir, dataDir,
  company = false, available = true,
  getMainWindow, focusPrimaryWindow, sendToRenderer,
  noticeBus, isAssistantBusy = () => false,
  // 2026-12-12 提醒定级：quietAllowed() → 「想看再看」的提醒现在有没有别处可看（助理开着才有助理页）；没有就照原样说。
  quietAllowed = () => true,
  // 2026-11-09 联动：getSessionActivity() → { running }（正在跑的会话数）；askAssistant(text) → 交给助理的一问；
  // getPages() → { assistant: bool, rooms: { label, hint } | null }（右键菜单里放哪些入口）。
  getSessionActivity = () => null, askAssistant = null, getPages = () => ({}),
  // 2026-11-12 等级联动：getProfile() → { level, rank, perks }（「个人」页的等级、段位、已解锁特效）；onPetted() 被摸了一下。
  getProfile = () => null, onPetted = null,
  // diskRoots() → 要看的盘（系统盘、Hub 数据所在盘）；不给就不看。
  diskRoots = null, diskStatfs = undefined,
  // inMeeting() → 会议页正在录制：这时只亮小圆点，不举卡片（屏幕可能在共享）。
  inMeeting = () => false,
  // 2026-12-09 实时工作状态联动：getLiveStatus() → { status, manual, reason }；setLiveStatus(status) → 同步更新广场手动状态（'' 恢复自动）。
  getLiveStatus = () => null, setLiveStatus = null, onEnabledChange = null,
  // onRoleChange(role) → 形象真换了（#2785，社区据此尽快补发心跳，榜单形象不用等一小时）。
  onRoleChange = null,
  // r27d：isQuotaLow() → 当前账号额度是否快用完（main.js 按账号用量读数判断，每次轮询都问，切号/重置后自动熄）。
  isQuotaLow = () => false,
  // getMeetings() → 会议服务；getCompanion() → 全天伴侣（2026-12-24 会议前台，不给就整块不启用）。
  getMeetings = null, getCompanion = () => null, listMeetingWindows = undefined, readMeetingRegistry = undefined,
  // softGpu() → 本次是否软件渲染：启动时关了硬件加速（core/gpu-mode.js 判定，main-bootstrap 记在 process 上），
  // 或 Chromium 自己退到了软件合成（显卡驱动被拉黑、远程桌面、虚拟机，见 softCompositing）。
  softGpu = () => !!process.__hubGpuDisabledReason || softCompositing(app),
  // lowOverhead() → 低开销模式是否开着（2026-11-23 P1 L3）：开着时渲染端静默省电，提醒气泡照常。
  lowOverhead = () => false,
  // getSelfLike() → 蒸馏自己的画像应用到桌宠时的精简内容 { catchphrases, examples, habits }，没勾「应用到桌宠」时 null（2026-11-28）。
  getSelfLike = () => null,
  // respondApproval(sessionId, requestId, 'allow'|'deny') → { ok, error?, stale? }：卡片上直接批原生 Claude 的工具审批（第二轮）。
  respondApproval = null,
  canShow = () => true, debug = false, watchFullscreen = true,
  logger = console, now = () => Date.now(),
  fetchImpl = globalThis.fetch, roleSources = null, autoRoleDelayMs = 2500,
} = {}) {
  // now 是「现在几点」（可在单测里固定）；窗口移动的动画计时一律用真实时钟 Date.now()。
  if (typeof BrowserWindow !== 'function') throw new Error('BrowserWindow is required');
  // 形象：程序自带的（小猫、企鹅、鲸鱼娘）+ 在线下载到数据目录的（core/hub-pet/role-packs.js）。
  const roles = createRolePackStore({ assetsDir, dataDir, logger, fetchImpl, ...(roleSources ? { sources: roleSources } : {}),
    emit: (channel, payload) => { try { sendToRenderer?.(channel, payload); } catch (_) {} } });
  // r58：桌宠形象包的下载源标识，和 role-packs.js download() 查内源的版本名、文件名一致（pet-role-<包版本>）。
  // 「pet-role:<id>」只看这一个形象；「pet-role」看目录里全部可下载的形象。
  // 目录还没读过时只替用户查一次（check 会推送界面状态，每次刷新都查会让设置页反复重画）。
  let roleCatalogTried = false;
  require('../core/app-update/download-points').register('pet-role', async point => {
    let catalog = roles.snapshot().catalog;
    if (!catalog && !roleCatalogTried) { roleCatalogTried = true; try { await roles.check(); } catch (_) {} catalog = roles.snapshot().catalog; }
    const id = String(point).split(':')[1] || '';
    const packs = (catalog && Array.isArray(catalog.packs) ? catalog.packs : []).filter(p => !id || p.id === id);
    return packs.length ? { items: packs.map(p => ({ file: p.file, release: `pet-role-${p.version}`, version: p.version })) } : null;
  });
  require('../core/app-update/download-points').register('pet-role:', point => require('../core/app-update/download-points').lookup('pet-role')(point));
  // 设置里记住的形象：装了的，或者是在线可下载的已知形象（2026-10-18：2.1.8 选了兔子等的用户升级后，
  // 记忆不能因为一次别的设置写盘就被改成小猫；显示时没装照样先用小猫，见 currentRole）。
  const knownRole = id => ROLES.some(r => r.id === id);
  const settings = createSettingsStore({ dataDir, company, logger, roleOk: id => roles.installed(id) || knownRole(id) });
  const speech = new SpeechQueue({ now });
  const chatterTrack = {};
  // 存的形象被删掉（或换到没带这只的版本）时用小猫顶上。
  const currentRole = () => { const r = settings.get().role; return roles.installed(r) ? r : DEFAULT_ROLE; };

  let win = null;
  let started = false;
  let disposed = false;
  let pollTimer = null;
  let deadlineTimer = null;
  let moveTimer = null;
  let drag = null;
  let lastSent = '';
  let reminderSyncWarned = false;
  let pose = 'idle';
  let fullscreen = false;
  let peekPulledOut = false;     // 躲边时被用户拖出来了：这次全屏期间不再躲，全屏结束后复位        // 正在躲边（全屏且设置里开着「全屏时躲边」）
  let hiddenByMode = false;     // 「只在提醒时出现」时正躲着（窗口藏起来，但提醒照样交给它）
  let outUntil = 0;              // 出来后至少待到这个时刻
  let hadNotice = false;         // 上一次评估时有没有要人看的提醒（变成没有时从那一刻起倒数）
  let panelOpen = false;         // 桌宠窗口里的详情面板开着（点气泡、点小圆点后打开；用户正在读，不能躲）
  let panelDotIds = null;        // 小面板当前显示的消息范围
  let screenFull = false;        // 桌宠所在屏是否有前台全屏（关了躲边也照样不说话）
  let foregroundFullscreen = false; // 浮窗可以在另一块屏，因此它也要感知其它屏的前台全屏
  let peekFrom = null;           // 躲边前的位置，全屏结束后回去
  let peekAt = 'right';          // 躲在哪：right / left / bottom / hide（2026-12-11，见 peekTarget）
  let tuckOut = false, tuckHoverAt = 0, tuckLeaveAt = 0;   // 贴边收起：探出来了没有、鼠标停上来 / 离开的时刻（2026-12-11，见 tuckTick）
  let dock = null;
  let pettedAt = 0;
  let lastRelease = null;       // 最近一次松手的速度与计划（隔离测试读）
  let signals = { quotaLow: null };   // null＝跟随真实额度；调试 setSignal 可强制 true/false
  // 形象图里身体四周的透明边（占身体框的比例，渲染端量出来的）。贴边按看得见的身体算，
  // 不然图里那圈透明边会像「空气墙」一样，离屏幕边还有二三十像素就停住（2026-10-18 用户在公司反馈）。
  // 量过的形象记在 hub-pet.json 的 bodyBoxes 里，启动时直接用，不再「先按整张图摆、量完又挪一下」（2026-10-18 审核）。
  const ZERO_BOX = { left: 0, right: 0, top: 0, bottom: 0 };
  const cachedBox = id => parseBox((settings.get().bodyBoxes || {})[id]);
  let boxRole = currentRole();
  let bodyBox = cachedBox(boxRole) || { ...ZERO_BOX };
  let flushTimer = null;          // 拖大小滑块时，停下 300ms 再写盘
  const overrides = {};          // 隔离测试注入（idleSec / busy / fullscreen / cursor）

  const fsWatch = createFullscreenWatch({ logger, foreground: true, onSample: (value, rect) => { if (overrides.fullscreen == null) setScreenFull(value, rect); } });

  const enabled = () => available && !disposed && settings.get().enabled;
  const alive = () => !!(win && !win.isDestroyed());
  const send = (channel, payload) => { if (alive()) win.webContents.send(channel, payload); };
  // 会议前台（2026-12-24）：入会问一次要不要录、录制中的胶囊和操作、会上新定下的事。流程在 core/hub-pet/meeting-flow.js。
  let meetTimer = null, shieldOn = false, shieldForced = null;   // shieldForced：只给隔离测试对照「不保护时看得到」用
  const meetFlow = typeof getMeetings === 'function' ? require('../core/hub-pet/meeting-flow').createMeetingFlow({
    micApps: () => (Array.isArray(overrides.mic) ? overrides.mic : fsWatch.micKnown() ? fsWatch.micApps() : null),
    readMeeting: readMeetingRegistry || (async () => {
      const d = require('../core/company-assistant/companion/detect'), r = await d.readOnce();
      if (!r.ok) return null;
      let unsure = false;
      for (const c of d.meetingCandidates(r.entries)) { const a = await d.processAlive(c.exe); if (a) return true; if (a == null) unsure = true; }
      return unsure ? null : false;
    }),
    meetings: getMeetings, companion: getCompanion, now,
    raise: hwnd => require('../core/hub-pet/meeting-windows').raiseWindow(hwnd),
    windows: listMeetingWindows || (() => require('../core/hub-pet/meeting-windows').listMeetingWindows()),
    send: cmd => {
      const m = getMainWindow?.();
      if (!m || m.isDestroyed?.()) return false;
      if (cmd.op === 'start' || cmd.op === 'continue') { try { focusPrimaryWindow?.(); } catch (_) {} }
      m.webContents.send('hub-pet:meeting-command', cmd);
      return true;
    },
    settings: () => settings.get(),
    saveSettings: patch => { updateSettings(patch); try { sendToRenderer?.('hub-pet:settings-changed', publicSettings()); } catch (_) {} },
    hush: () => { const s = settings.get(), t = clock(); return s.mode === 'quiet' || s.quietUntil > t || s.focusUntil > t || s.silentDate === localDateKey(t) || s.showMode === 'notice'; },
    openPage: () => openItem({ page: 'meeting' }), openAsk: () => openAsk({ meeting: true }),
    changed: () => { shield(); evaluate(); }, logger,
  }) : null;
  const MEET_FIXED = ['会上有新决定时', '少说', '正常', '不说', '录这场会', '录制暂停', '画面断开，没在录', '正在录 · 刚开始', '正在录会，点开可以结束、看纪要、提问', '在云会议里，点一下可以开始录制', '新待办', '待确认'];
  function meetText(v) {
    const i18n = require('../core/i18n');
    if (!v || !i18n.isEnglish()) return v;
    const tr = s => (s ? i18n.translate(s) : s), c = v.card;
    return { ...v, en: Object.fromEntries(MEET_FIXED.map(s => [s, tr(s)])),
      card: c && { ...c, title: tr(c.title), text: tr(c.text), ...(c.lines ? { lines: c.lines.map(l => ({ ...l, label: tr(l.tag) })) } : {}), ...(c.buttons ? { buttons: c.buttons.map(b => ({ ...b, label: tr(b.label) })) } : {}), ...(c.foot ? { foot: { ...c.foot, label: tr(c.foot.label) } } : {}), ...(c.mic ? { mic: { ...c.mic, label: tr(c.mic.label) } } : {}) } };
  }
  const meetTick = () => { void meetFlow.tick({ quiet: foregroundFullscreen || screenLocked }).then(() => shield()); };
  // 从入会到收尾，桌宠的几个窗口都不进屏幕共享和录屏：自己看得见，对方看不见。
  function shield() {
    const want = shieldForced ?? !!meetFlow?.shielded();
    if (!want && !shieldOn) return;
    shieldOn = want;
    for (const w of [win, menuWin, todoCard.getWindow?.(), inboxCard.getWindow()]) {
      try { if (w && !w.isDestroyed?.()) w.setContentProtection?.(want); } catch (error) { logger.warn?.('[hub-pet] content protection:', error?.message); }
    }
  }
  // 会中才新开的窗口：建好就设，不等下一次巡视。
  const shieldNew = w => { if (!meetFlow?.shielded()) return; shieldOn = true; try { w.setContentProtection?.(true); } catch (error) { logger.warn?.('[hub-pet] content protection:', error?.message); } };
  let ignoring = null, hoverTimer = null, lastProbe = ''; // 点穿状态，见 setIgnore / hoverTick
  let idleAway = false, hoverMs = HOVER_TICK_MS, lastCursor = null, awayChecks = 0; // 人走开了：见 awayTick

  const scaleNow = () => parseScale(settings.get().scale) ?? 1;
  // 某个大小、某组透明边下的几何：身体边长、窗口高、身体相对窗口的边距。改大小或量出透明边时，新旧两套都要算。
  function geom(scale = scaleNow(), box = bodyBox) {
    const b = Math.round(BODY * scale), side = (WIN_W - b) / 2;
    const h = Math.max(WIN_H, HEAD_ROOM + b);
    return { body: b, h, size: { width: WIN_W, height: h },
      inset: { left: side + Math.round(box.left * b), right: side + Math.round(box.right * b), top: 0, bottom: INSET.bottom } };
  }
  const bodyPx = () => geom().body;
  const winH = () => geom().h;
  const winSize = () => geom().size;
  const inset = () => geom().inset;
  // 全部屏幕（每次现取：热插拔、改缩放后自然是新的）。取不到按单屏算，吸边规则和以前一样。
  function allDisplays() {
    try { const list = screen.getAllDisplays(); return Array.isArray(list) ? list : []; } catch (_) { return []; }
  }
  function displayFor(point) {
    try { return screen.getDisplayNearestPoint(point); } catch (_) { return screen.getPrimaryDisplay(); }
  }
  // 身体中心所在屏幕。
  function petDisplayFor(pos, g = geom()) {
    return displayFor({ x: Math.round(pos.x + WIN_W / 2), y: Math.round(pos.y + g.h - INSET.bottom - g.body / 2) });
  }
  function areaFor(pos, g = geom()) { return petDisplayFor(pos, g).workArea; }
  const areaAt = pos => areaFor(pos);
  function rangeFor(pos, g = geom()) { return allowedRange(areaFor(pos, g), g.size, g.inset); }
  const rangeAt = pos => rangeFor(pos);
  // 「可以停的地方」：单屏就是 rangeFor；多屏时身体可以伸过被隔壁屏盖住的交界线（core/hub-pet/motion.js 的 clampRest）。
  // 松手、启动恢复、调大小都用它，免得松手允许的位置下次打开又被拉回。
  function restCtx(pos, g = geom()) { return { area: areaFor(pos, g), size: g.size, inset: g.inset, body: g.body, displays: allDisplays() }; }
  const clampHome = (pos, g = geom()) => clampRest(pos, restCtx(pos, g));
  // 隔离测试（调试入口 override virtual）：测试窗口被压在屏幕外、挪不动，这时以「自己放的位置」当窗口位置，走动、甩出去的规划照真实屏幕算。
  function winBounds() { const b = win.getBounds(); return overrides.virtual && placed ? { ...b, x: placed.x, y: placed.y } : b; }
  function currentPos() { const b = winBounds(); return { x: b.x, y: b.y }; }
  // 最近一次自己放窗口的位置。混合 DPI 下 getBounds 读回来可能和设的差 1px，连续改大小时按读回值算会一点点漂；
  // 读回值和它相差不超过 2px 就以它为准（2026-10-18 审核）。
  let placed = null;
  function place(pos) {
    if (!alive()) return;
    placed = { x: Math.round(pos.x), y: Math.round(pos.y), height: winH() };
    win.setBounds({ x: placed.x, y: placed.y, width: WIN_W, height: placed.height }, false);
  }
  function placedBounds() {
    const b = winBounds();
    if (placed && Math.abs(b.x - placed.x) <= 2 && Math.abs(b.y - placed.y) <= 2 && Math.abs(b.height - placed.height) <= 2) return { ...placed };
    return { x: b.x, y: b.y, height: b.height };
  }

  // 存的位置不在现在的任何屏幕上（副屏拔了），窗口被拉回最近的屏幕时为 true：这时不拿窗口的位置覆盖存的副屏位置，
  // 只有用户真的拖过才写（2026-10-18 审核）。
  let savedDetached = false;
  function defaultPosition(g = geom(), display = null) {
    const area = (display || screen.getPrimaryDisplay()).workArea;
    return { x: area.x + area.width - WIN_W + g.inset.right - MARGIN, y: area.y + area.height - g.h + INSET.bottom - 8 };
  }
  function initialPosition() {
    const saved = settings.get().position;
    if (saved) {
      // 存的位置所在的屏幕已经拔掉时，clamp 会把它拉回最近的屏幕。
      const pos = clampHome(saved);
      savedDetached = pos.x !== saved.x || pos.y !== saved.y;
      return pos;
    }
    savedDetached = false;
    return defaultPosition();
  }
  // 大小或透明边变了，存的位置怎么换算：脚的位置不动（窗口底边对齐），原来贴边的继续贴边。
  // 窗口开没开都按这个算（桌宠关着时改大小，下次打开不会悬在半空）。存的位置不在现有屏幕上时只按脚换算，不往现有屏幕上拉。
  function convertSaved(saved, g0, g1) {
    const feetShift = { x: saved.x, y: saved.y + g0.h - g1.h };
    const c = clampHome(saved, g0);
    if (c.x !== saved.x || c.y !== saved.y) return feetShift;
    const d = dockOf({ position: saved, ...restCtx(saved, g0) });
    const r1 = rangeFor(feetShift, g1);
    return clampHome({ x: d === 'left' ? r1.minX : d === 'right' ? r1.maxX : feetShift.x, y: feetShift.y }, g1);
  }
  // 窗口伸出所在屏幕工作区的宽度（左、右）。告诉渲染端，气泡、提醒面板、小圆点都只放在看得见的那一段里（2026-10-18 审核：
  // 原来写死 65px，小猫 100% 贴右边时会被裁约 30px，60% 时约 48px）。
  // 窗口和工作区完全不相交时（隔离测试把窗口停在屏幕外，或系统暂时没报对位置）按 0 算；每边最多 EDGE_CUT_MAX，
  // 保证气泡和面板总有地方放（正常贴边最多伸出约 113px：60%、贴右边；躲边时本来就不冒气泡）。
  function edgeCut() {
    if (!alive()) return { left: 0, right: 0 };
    // 调试覆盖（r27d）：隔离测试的窗口被压在屏幕外、挪不到真实屏幕边，用它模拟贴边伸出多少。
    if (overrides.edge && typeof overrides.edge === 'object') return { left: Math.max(0, Number(overrides.edge.left) || 0), right: Math.max(0, Number(overrides.edge.right) || 0) };
    const b = placedBounds();
    const area = areaFor(b);
    const h = winH();
    const apart = b.x + WIN_W <= area.x || b.x >= area.x + area.width || b.y + h <= area.y || b.y >= area.y + area.height;
    if (apart) return { left: 0, right: 0 };
    const cut = v => Math.min(EDGE_CUT_MAX, Math.max(0, Math.round(v)));
    return { left: cut(area.x - b.x), right: cut(b.x + WIN_W - (area.x + area.width)) };
  }

  // 隐藏的宿主窗口（2026-10-17，公司 CI 39030602842）：桌宠是置顶窗，Windows 挑「进程主窗口」时（Get-Process 的
  // MainWindowTitle、按标题里 PID/版本认实例）会先挑到它，读成「AI Hub 桌宠」。有宿主的窗口和看不见的窗口都不参与挑选，
  // 所以给桌宠挂一个永不显示的宿主：主窗口照旧被认出来。不挂在 Hub 主窗口下——那样主窗口最小化时桌宠会跟着消失。
  let owner = null;
  function ensureOwner() {
    if (!BaseWindow) return null;
    if (owner && !owner.isDestroyed?.()) return owner;
    try {
      owner = new BaseWindow({ show: false, width: 1, height: 1, frame: false, skipTaskbar: true, focusable: false, resizable: false, title: 'AI Hub 桌宠宿主' });
      owner.on?.('closed', () => { owner = null; });
    } catch (error) { owner = null; logger.warn?.('[hub-pet] owner window failed:', error && error.message); }
    return owner;
  }
  // ---------- 总在最前（2026-12-04） ----------
  // 实测（Electron 在 Windows 上）：'floating' / 'screen-saver' 等置顶级别都落在同一个「置顶窗口」带里，不分高低；
  // 带里谁最后被抬到前面谁在上。别的置顶程序（会议悬浮条、截图工具、通知窗）一抬，桌宠就被压在下面，且不会自己回来。
  // 所以做法是：按设置保持置顶标记，并在事件（显示、显示器变化、解锁 / 醒来）和每 6 秒一次的复查里把桌宠抬回最前。
  // 抬前不激活窗口（moveTop 走 SWP_NOACTIVATE，实测前台窗口不变），不抢键盘焦点。
  // 让位：拖动中、右键菜单 / 待办卡片 / 问答框开着（它们要在桌宠之上）、前台程序全屏（看视频、放 PPT）、锁屏时都不碰层级；
  // 桌宠隐藏时不碰；在任务栏上走动时不抬（moveTop 会按当时位置重设窗口，走动中会抖一下）。
  const TOP_LEVEL = 'screen-saver', TOP_RECHECK_MS = 6000, RETOP_DELAY_MS = 1500, RESTORE_MIN_MS = 1000, RESTORE_MAX_MS = 30000;
  let topTimer = null, topError = '', reTopTimer = null, restoreTimer = null, restoreDelay = RESTORE_MIN_MS;
  const wantTop = () => settings.get().alwaysTop !== false;
  const topBlocked = () => !!drag || askOpen || panelOpen || !!inboxCard.getWindow() || todoCardOpen() || (menuAlive() && menuWin.isVisible()) || screenFull || screenLocked;
  // raise：顺带抬到最前（复查、事件时）；false 只保证置顶标记（重复设置也会把窗口抬一下，所以让位时连标记也不碰）。
  function applyTop(raise) {
    if (!alive()) return;
    try {
      if (!wantTop()) { if (win.isAlwaysOnTop?.() !== false) win.setAlwaysOnTop(false); return; }
      if (topBlocked() || !win.isVisible()) return;
      win.setAlwaysOnTop(true, TOP_LEVEL);
      // 只在任务栏上走着（出去、回家）时不抬；走到窗口边上坐着那 5–40 秒照常抬（2026-12-05：以前整段走动都不抬，
      // 坐下时被会议悬浮条之类的置顶窗盖住就一直在下面，直到走回家）。
      if (raise && !(excursion && excursion.phase !== 'dwell')) win.moveTop?.();
    } catch (error) { topError = String(error && error.message || error); }
  }
  // 显示器变化、解锁 / 醒来：1.5 秒后抬一次；短时间内连着来的事件合成一次。
  const reTop = () => {
    if (reTopTimer) clearTimeout(reTopTimer);
    reTopTimer = setTimeout(() => { reTopTimer = null; fitDisplays(); applyTop(true); }, RETOP_DELAY_MS);
    reTopTimer.unref?.();
  };
  // 置顶标记被系统或别的程序摘掉：按 1→2→4…→30 秒退避补回，不和对方来回抢成死循环；标记稳住后（复查时看到还在）退避归零。
  function onTopChanged(on) {
    if (on || !wantTop() || restoreTimer) return;
    restoreTimer = setTimeout(() => { restoreTimer = null; applyTop(false); }, restoreDelay);
    restoreTimer.unref?.();
    restoreDelay = Math.min(restoreDelay * 2, RESTORE_MAX_MS);
  }
  function topTick() {
    try { if (alive() && win.isAlwaysOnTop?.()) restoreDelay = RESTORE_MIN_MS; } catch (_) {}
    applyTop(true);
  }
  function startTopWatch() {
    // 只重置复查定时器：换屏后 1.5 秒内切「总在最前」时，待执行的那次重摆、抬回不能被一起取消（2026-12-05 复审 P2-2）。
    if (topTimer) clearInterval(topTimer);
    topTimer = null;
    if (!wantTop()) return;
    topTimer = setInterval(topTick, TOP_RECHECK_MS);
    topTimer.unref?.();
  }
  function stopTopWatch() {
    if (topTimer) clearInterval(topTimer);
    if (reTopTimer) clearTimeout(reTopTimer);
    if (restoreTimer) clearTimeout(restoreTimer);
    topTimer = reTopTimer = restoreTimer = null; restoreDelay = RESTORE_MIN_MS;
  }
  const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];
  // 拔副屏、改分辨率或缩放、任务栏挪位置之后（和抬回最前同一个 1.5 秒合并）：按现在的屏幕重新摆一次（2026-12-05）。
  // 以前只抬层级不挪位置，桌宠可能留在已经没有的屏上或压在任务栏下，看起来就是「不见了」。
  // 目标是存下的位置收进现有屏幕：副屏拔了就落到最近的屏上（不覆盖存的副屏位置，副屏插回来时回到原处）；没存过的回默认位置。
  // 拖着、走动、躲边、动画中不动，等下一次事件或下次打开时再按存的位置摆。
  // 拖着、走动、躲边、动画中来的显示器事件先记成「待补」，忙完后下一次巡视（evaluate）再补摆（2026-12-05 复审 P1、P2-1：
  // 以前直接丢掉，全屏躲边时拔掉投影或远程桌面改分辨率，全屏结束就回到已经没有的屏上）。
  let fitPending = false;
  function fitDisplays() {
    if (!alive()) return false;
    if (drag || excursion || fullscreen || moveTimer) {
      fitPending = true;
      // 全屏让开期间屏幕变了（插拔显示器、改缩放）：按现在的屏幕重新让一次，免得停在新出现的交界线上或已经没有的屏上（审查 P2-2）。
      // 全屏结束后照旧按存的位置补摆。
      if (fullscreen && peekFrom && !drag && !moveTimer && alive()) {
        const home = clampHome(peekFrom);
        const t = peekTarget(home);
        peekAt = t.side;
        place(t.side === 'hide' ? home : t);
        lastSent = '';
        evaluate();
      }
      return false;
    }
    fitPending = false;
    const saved = settings.get().position;
    const want = saved ? clampHome(saved) : defaultPosition();
    savedDetached = !!saved && (want.x !== saved.x || want.y !== saved.y);
    const cur = currentPos();
    // 位置没变也要重算贴哪条边（异构审查 P1-1）：贴右边收起时在右边插上一块屏，那条边就成了交界线，要当场取消收起；
    // 拔掉后又回到外侧边，再缩回去。
    const nextDock = dockOf({ position: want, ...restCtx(want) });
    const moved = want.x !== cur.x || want.y !== cur.y;
    if (!moved && nextDock === dock) return false;
    if (moved) place(want);
    dock = nextDock;
    lastSent = '';
    evaluate();
    return true;
  }
  const onDisplayChange = () => { reTop(); inboxCard.refit(); };
  let darkTheme = false;
  const themeState = () => darkTheme ? { dark: true } : {};

  function setTheme(theme) {
    if (!THEME_IDS.includes(theme)) return;
    const dark = !isLightTheme(theme);
    if (dark === darkTheme) return;
    darkTheme = dark;
    const state = themeState();
    send('hub-pet:theme', state);
    if (menuAlive() && menuReady) menuWin.webContents.send('hub-pet:theme', state);
    todoCard.updateTheme();
    inboxCard.updateTheme();
  }

  function ensureWindow() {
    if (alive()) return win;
    // 关着时换过形象：用新形象量过的透明边摆位置。
    if (boxRole !== currentRole()) { boxRole = currentRole(); bodyBox = cachedBox(boxRole) || bodyBox; }
    const parent = ensureOwner();
    win = new BrowserWindow({
      ...(parent ? { parent } : {}),
      width: WIN_W, height: winH(), show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: true /* 右键菜单要能拿到焦点，点别处才会收起 */, alwaysOnTop: true, hasShadow: false, title: 'AI Hub 桌宠',
      webPreferences: { preload: preloadPath, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: true },
    });
    if (typeof shieldNew === 'function') shieldNew(win);
    win.setMenuBarVisibility?.(false);
    // 系统或别的程序把置顶摘掉了（极少见）：退避补回。显示出来时设好置顶并抬到最前（隐藏期间不碰层级）。
    win.on('always-on-top-changed', (_e, on) => onTopChanged(on));
    win.on('show', () => applyTop(true));
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    ignoring = null; setIgnore(true);
    const pos = initialPosition();
    place(pos);
    dock = dockOf({ position: pos, ...restCtx(pos) });
    win.on('hide', () => inboxCard.close());
    win.on('closed', () => { win = null; inboxCard.close(); lastSent = ''; hiddenByMode = false; panelOpen = false; panelDotIds = null; stopMove(); drag = null; if (muteTimer) clearTimeout(muteTimer); muteTimer = null; muteDue = null; if (focusTimer) clearTimeout(focusTimer); focusTimer = null; focusDue = 0; focusNow = false; });
    win.webContents.once('did-finish-load', () => {
      if (!alive()) return;
      lastSent = '';
      if (darkTheme) send('hub-pet:theme', themeState());
      hiddenByMode = noticeOnly();   // 「只在提醒时出现」：先躲着，有提醒才由 applyShowMode 放出来
      evaluate();
      if (canShow() && !hiddenByMode) win.showInactive();
    });
    Promise.resolve(win.loadFile(htmlPath)).catch(error => logger.warn?.('[hub-pet] load failed:', error && error.message));
    return win;
  }

  // ---------- 姿态与说话 ----------
  // 隔离测试可以把「现在几点」挪到白天（nowShift），避免夜里跑测试时一直在打盹。
  const clock = () => now() + (Number(overrides.nowShift) || 0);

  function idleSeconds() {
    if (Number.isFinite(overrides.idleSec)) return overrides.idleSec;
    try { return powerMonitor.getSystemIdleTime(); } catch (_) { return 0; }
  }
  function assistantBusy() {
    if (typeof overrides.busy === 'boolean') return overrides.busy;
    try { return !!isAssistantBusy(); } catch (_) { return false; }
  }
  function liveStatusRaw() {
    if (overrides.liveStatus !== undefined) {
      const o = overrides.liveStatus;
      return o && typeof o === 'object' && o.status ? { status: String(o.status), manual: !!o.manual, reason: String(o.reason || ''), source: String(o.source || '') } : null;
    }
    try {
      const raw = getLiveStatus?.();
      if (!raw || typeof raw !== 'object' || !raw.status) return null;
      return { status: String(raw.status), manual: !!raw.manual, reason: String(raw.reason || ''), source: String(raw.source || '') };
    } catch (_) { return null; }
  }
  // Issue #1019：会话余温、兜底的「人在电脑前」不算桌宠在干活（见 petLiveView）。
  function liveStatusNow() { return petLiveView(liveStatusRaw()); }
  function meetingNow() {
    if (typeof overrides.meeting === 'boolean') return overrides.meeting;
    try { if (inMeeting() === true) return true; } catch (_) {}
    // 会议软件正在用麦克风（2026-12-11）：会议软件退到后台、前台在投 PPT 或别的窗口时也算开会（同事反馈汇报时怕弹窗）。
    if (Array.isArray(overrides.mic)) { if (overrides.mic.some(n => MEETING_APPS.has(String(n).toLowerCase()))) return true; }
    else { try { if (fsWatch.micMeeting()) return true; } catch (_) {} }
    const live = liveStatusNow();
    return !!(live && live.status === 'meeting');
  }
  // 这条现在按「想看再看」处理吗：出错、读不到一律按不是算（照常说，不丢提醒）。
  function quietNow(item) {
    try { return quietAllowed() !== false && isQuietNotice(item, settings.get()); } catch (_) { return false; }
  }
  function gate(spokenAt, item) {
    // Recheck queued/current notices as well as newly arriving ones. Changing
    // the routing setting must also withdraw an already displayed pet bubble.
    if (item?.notify && !PET_ONLY_KINDS.has(item.kind) && !petTakes(item)) {
      return { ok: false, reason: 'notification-mode' };
    }
    // 「想看再看」的提醒（简报已生成、下班小结、发文上新…，2026-12-11 提醒定级）：不开口，只进小圆点；设置里选了「这类也弹出来」才说。
    // 正常情况下这类在 onNotice 里就直接进了小圆点；这里管的是已经举着、用户刚把「这类也弹出来」关掉的那一条。
    if (quietNow(item)) return { ok: false, reason: 'minor' };
    return speakGate(settings.get(), { now: clock(), pose, fullscreen: fullscreen || screenFull, meeting: meetingNow() || !!meetFlow?.state()?.card }, spokenAt, item);
  }

  // 画像每 5 分钟取一次（读本机小文件），不在每次巡视时读；取不到或出错当作没应用。
  const SELF_TTL_MS = 5 * 60000;
  let selfCache = null, selfAt = -Infinity;
  function selfLike(t) {
    if (t - selfAt < SELF_TTL_MS && t >= selfAt) return selfCache;
    selfAt = t;
    try { const v = getSelfLike(); selfCache = v && typeof v === 'object' ? v : null; } catch (_) { selfCache = null; }
    return selfCache;
  }
  // 画像改了（保存、开关、删除、蒸馏完成）：清掉缓存，下一次巡视就按新画像来，不等 5 分钟。
  function selfLikeChanged() { selfCache = null; selfAt = -Infinity; }

  // 一次巡视里会话列表只取一次（2026-12-05 复审）：在跑数、等你确认、状态灯原来各取一遍，会话多时重复遍历。
  let actCache = null, evalDepth = 0;
  function activity() {
    if (evalDepth > 0 && actCache) return actCache;
    const a = getSessionActivity?.();
    if (evalDepth > 0) actCache = a || {};
    return a;
  }
  function evaluate() {
    if (evalDepth === 0) actCache = null;
    evalDepth++;
    try { evaluateOnce(); } finally { evalDepth--; if (evalDepth === 0) actCache = null; }
  }
  function evaluateOnce() {
    if (!alive()) return;
    if (fitPending && !drag && !excursion && !fullscreen && !moveTimer) { if (fitDisplays()) return; }   // 挪了的话 fitDisplays 已经重新 evaluate 过
    if (excursion) guardExcursion({ quiet: true });
    lockSelfCheck();
    // 换了形象：量过的就直接用它的透明边（refit 里会再进 evaluate，boxRole 先改掉，不会绕圈）。
    if (boxRole !== currentRole()) {
      boxRole = currentRole();
      const box = cachedBox(boxRole);
      if (box && JSON.stringify(box) !== JSON.stringify(bodyBox)) { applyBodyBox(box); return; }
    }
    const t = clock();
    const idleSec = idleSeconds();
    const running = sessionsRunning();
    const follow = settings.get().followSessions !== false;
    const waitingRead = follow ? sessionsWaiting() : [];
    const waitingList = waitingRead || [];
    trackWaiting(waitingRead, t);
    let quotaLow = signals.quotaLow;
    if (typeof quotaLow !== 'boolean') { try { quotaLow = isQuotaLow?.() === true; } catch (_) { quotaLow = false; } }
    // 像我（蒸馏自己）：作息按主人习惯定打盹时段，闲聊混进像我句；没应用到桌宠时两项都是空，行为与以前一致。
    const me = selfLike(t);
    const live = liveStatusNow();
    const workActive = follow && !meetingNow() && !!(live && LIVE_WORK_STATUSES.includes(live.status));
    const liveSleep = !!(live && live.status === 'sleep' && live.manual);
    const ctxBase = { now: t, fullscreen, assistantBusy: assistantBusy(), sessionsBusy: follow ? running : 0, ...(workActive ? { workActive: true } : {}), ...(liveSleep ? { liveSleep: true } : {}), idleSec, quotaLow, pettedAt, ...(me && me.habits ? { habits: me.habits } : {}) };
    // 先按「没在说话」定姿态（决定能不能开口：打盹时不说），再推进气泡队列，最后按是否在说话定最终姿态。
    pose = decidePose({ ...ctxBase, speaking: false });
    // 闲聊（2026-11-17 r27g）：按情境挑句子，说过的记进 hub-pet.json，短期内不重复；名字和回应偏好也从那里来。
    const s0 = settings.get();
    // 「只在提醒时出现」（Issue #32）：不闲聊、不主动搭话；躲着时也不让常驻闲聊挡住提醒。
    const noticeMode = noticeOnly();
    if (noticeMode) speech.dropChatter();
    // 专注中（2026-12-05）：和安静档一样不起闲聊、不问周报（开会状态照样跟着记）。
    const talkMode = s0.focusUntil > t ? 'quiet' : s0.mode;
    // 今日小结排在闲聊之前：同一刻举了小结，就不再说「下班了」那句（复审 P2-3）。
    maybeRecap(t, idleSec);
    const chatter = noticeMode ? null : chatterFor(talkMode, { now: t, idleSec, meeting: meetingNow(), doneAt: chatterTrack.doneAt }, chatterTrack, { name: s0.petName, prefs: s0.talkPrefs, recent: s0.talkRecent, ...(me ? { self: me } : {}) });
    if (chatter && speech.push(chatter)) settings.update({ talkRecent: noteSpoken(s0.talkRecent, chatter.talk.line) });
    if (!noticeMode && typeof askAssistant === 'function') { let pages = {}; try { pages = getPages?.() || {}; } catch (_) {} if (pages.assistant) { const nudge = weeklyNudge(talkMode, { now: t, idleSec }, chatterTrack); if (nudge) { remember(nudge); speech.push(nudge); } } }
    if (noticeHintWanted) { if (!noticeOnly()) noticeHintWanted = false; else pushNoticeHint(); }
    // 锁屏、睡眠期间气泡队列不走（r2f 复审 P1-3）：新到的提醒、等你确认的卡片排着，正在显示的那条不倒数，
    // 解锁后从头说、按钮都在，不会在没人看的锁屏上说完收进小圆点。紫灯、小圆点计数照常更新。
    if (!screenLocked) speech.tick(gate);
    if (noticeHintWanted && isNoticeHint(speech.current)) noticeHintWanted = false;   // 说出来了：照常说完再待几秒才躲
    const snap = speech.snapshot();
    pose = decidePose({ ...ctxBase, speaking: !!snap.bubble, speakingTone: snap.bubble && snap.bubble.tone, speakingKind: snap.bubble && snap.bubble.kind });
    // 贴边收起：没在说话、没开菜单卡片、鼠标没停在身上时缩进去，姿态用扒边（渲染端按 tuck 把身体往屏幕外平移半身）。
    const tSide = tuckSide();
    const meetView = meetText(meetFlow?.state() || null);   // 会议卡片、「正在录」胶囊
    const tuckIn = !!tSide && !tuckOut && !snap.bubble && !meetView && !tuckUiOpen();
    if (tuckIn) pose = 'peek';
    const s = settings.get();
    const role = currentRole();
    const state = {
      growth: growthView(),
      pose, role, roleVersion: (typeof roles.version === 'function' && roles.version(role)) || null, assetBase: roles.assetBase(role), mode: s.mode, dock: fullscreen ? peekAt : excursion ? null : dock, peeking: fullscreen, ...(tSide ? { tuck: { side: tSide, in: tuckIn, visible: TUCK_VISIBLE } } : {}), scale: scaleNow(),
      // 躲边原因（2026-12-05）：只在躲着时带，平时状态逐字节不变。
      ...(fullscreen ? { peekWhy: PEEK_WHY } : {}),
      // r27f：悬停快捷钮里「问」能不能就地提问（没接助理时改为打开助理页）；单击是逗它还是打开；正在走动。
      // 2026-12-05：悬停快捷钮里的「记待办」只在待办可用时出现。
      quickAsk: canAsk(), quickTodo: todoCard.available(), clickMode: s.clickMode === 'open' ? 'open' : 'play', walking: !!excursion,
      // 安静档、临时安静、今天静音：悬停不冒快捷钮（r27f 审查第 5 项；开会看 meeting）。
      hush: s.mode === 'quiet' || s.quietUntil > t || s.focusUntil > t || s.silentDate === localDateKey(t),
      // 专注 25 分钟（2026-12-05）：专注中脚边挂「专注 N 分」小胶囊（代替静音月牙）；没在专注时不带这个键。
      ...(() => { const focus = focusInfo(s, t); return focus ? { focus } : {}; })(),
      // 静音挂件（2026-12-05）：安静一小时、今天别说话、安静档任一开着时脚边挂个小月牙，悬停写清是哪种；都没开时不带这个键。
      ...(() => { const mute = muteInfo(s, t); return mute ? { mute } : {}; })(),
      bubble: snap.bubble ? bubbleView(snap.bubble) : null,
      ...(meetView ? { meet: meetView } : {}),
      running: follow ? running : 0,
      // r27c：会话状态灯（在跑 / 答完 / 出错，点灯直达会话）、小圆点分色计数、开会与额度低时身上的道具。
      lamps: follow ? sessionLamps(snap.finished) : [], dotTones: snap.dotTones, meeting: meetingNow(), quotaLow,
      // 等你确认的会话数（2026-12-05）：没在说话时身上冒「…」招手；只有大于 0 才带，平时状态逐字节不变。
      ...(waitingList.length ? { waiting: waitingList.length } : {}),
      dots: snap.dots, quiet: !gate([]).ok, sequences: (roles.meta(role) && roles.meta(role).sequences) || [], clipped: (roles.meta(role) && roles.meta(role).clipped) || {},
      // 走路序列朝向（2026-12-11 三期）：只有正面横着走的形象（鲸鱼娘）才带，平时状态逐字节不变。
      ...(roles.meta(role) && roles.meta(role).walkFaces === 'front' ? { walkFaces: 'front' } : {}),
      night: pose === 'sleep', edge: edgeCut(),
      // 软件渲染（启动时关了硬件加速）：渲染端据此降帧、停无限循环动画（2026-11-23 开销优化）。
      softGpu: softGpu() === true,
      // 低开销模式：空闲不排帧、停装饰循环动画；只有开着时才带这个字段，关闭时状态和原来逐字节一致。
      ...(lowOverhead() === true ? { lowPower: true } : {}),
      // 锁屏、睡眠：渲染端不排帧；人走开了：待机降到 10 帧/秒（2026-12-05 G13）。只在为真时带，平时状态逐字节不变。
      ...(screenLocked ? { locked: true } : {}),
      ...(idleAway ? { away: true } : {}),
      // 轻音效（#162）：两个开关任一开着才带，都关（默认）时状态逐字节不变。能不能响、冷却由渲染端 pet-sound.js 判断。
      ...(s.soundTouch || s.soundAlert ? { sound: { touch: s.soundTouch === true, alert: s.soundAlert === true, volume: s.soundVolume || 'mid', ...(screenFull && !fullscreen ? { fullscreen: true } : {}) } } : {}),
      // 实时工作状态（2026-12-09）：只在有有效状态时带，省略时与以前逐字节一致。
      ...(live && live.status ? { liveStatus: { status: live.status, manual: live.manual } } : {}),
    };
    const key = JSON.stringify(state);
    if (key !== lastSent) { lastSent = key; send('hub-pet:state', state); }
    scheduleDeadline();
    scheduleMuteExpiry(s, t);
    scheduleFocusEnd(s, t);
    applyShowMode({ idleSec });
    syncInboxViews();
  }

  // ---------- 出现方式（Issue #32） ----------
  // 「只在提醒时出现」：平时把窗口藏起来；有提醒、通知卡片（或用户正在拖、开着菜单和输入框）时放出来，
  // 说完、处理完再待 NOTICE_LINGER_MS 就躲回去。默认「一直在桌面」时什么都不做，和以前一样。
  const noticeOnly = () => settings.get().showMode === 'notice';
  // 刚切到「只在提醒时出现」时说一句再躲（2026-12-05）：以前从右键菜单一切，几秒后桌宠就不见了，像是丢了；躲起来后右键菜单也够不着，
  // 所以指到设置页。用 ack 句：不算开口次数、算「有话要说」（说完再待 6 秒才躲）。只在从「一直在」切过来时说。
  // 这句没说出来之前桌宠不躲（复审 P2-3）：全屏、开会时说不了，或前面有句常驻的挡着被丢掉，就留在外面，每次巡视再排一次，说出来为止；
  // 切回「一直在」就作罢。安静档、静音、专注不挡它（direct，见 state.js speakGate）。
  let noticeHintWanted = false, noticeHintSeq = 0;
  const NOTICE_HINT = '好，平时我先躲起来，有提醒再出来。想让我一直在，到「助理 → 设置 → 桌宠」改回来';
  const isNoticeHint = item => !!item && String(item.id || '').startsWith('notice-mode-');
  function pushNoticeHint() {
    if (isNoticeHint(speech.current) || (speech.pending || []).some(isNoticeHint)) return;
    speech.push({ id: 'notice-mode-' + now() + '-' + (++noticeHintSeq), kind: 'chatter', ack: true, direct: true, ms: 6000, title: NOTICE_HINT });
  }
  function hintNoticeMode(prevMode) {
    if (prevMode === 'notice' || !noticeOnly() || !alive()) return;
    noticeHintWanted = true;
    pushNoticeHint();
  }
  let outTimer = null;
  function todoCardOpen() { try { return !!todoCard.visible(); } catch (_) { return false; } }
  function applyShowMode({ idleSec = 0 } = {}) {
    if (!alive() || !canShow()) return;
    // 锁屏期间不出来也不躲、不把小圆点标成已看（r2f 复审 P1-3）：「只在提醒时出现」时，等解锁后人在了再出来。
    if (screenLocked) return;
    if (!noticeOnly()) {
      if (hiddenByMode) { hiddenByMode = false; win.showInactive(); }
      hadNotice = false;
      return;
    }
    const t = now();   // 和气泡队列同一个时钟（clock() 在隔离测试里会被挪到白天）
    // 有提醒时：会自己收的气泡按它收起的时刻再加几秒；常驻的（到点提醒）每次评估都往后续，处理完才开始倒数。
    // 提前点掉的：从点掉那一刻起再待几秒，不等原来的倒计时走完。
    const notice = speech.hasNotice();
    if (notice) {
      const until = speech.nextDeadline();
      outUntil = Math.max(outUntil, (Number.isFinite(until) && until > t ? until : t) + NOTICE_LINGER_MS);
    } else if (hadNotice) outUntil = Math.min(outUntil, t + NOTICE_LINGER_MS);
    hadNotice = notice;
    // 打盹、静音、全屏、开会时提醒没开口就收进了小圆点：躲着的桌宠也要让人看到。
    // 人在电脑前（且不是全屏、开会）时出来亮一下角标；已经在外面的，角标当场就看得到。
    if (speech.hasUnseenDots()) {
      const present = idleSec < PRESENT_IDLE_SEC && !fullscreen && !screenFull && !meetingNow();
      if (!hiddenByMode) speech.markDotsSeen();
      else if (present) { speech.markDotsSeen(); outUntil = Math.max(outUntil, t + DOT_LINGER_MS); }
    }
    // 用户正在用（拖着、开着菜单或输入框、读着详情面板或待办卡片）算忙：忙完再从头倒数。
    const meetNow = meetFlow?.state();   // 会议卡片举着、正在录：一直看得见
    const busy = !!drag || !!meetNow?.card || meetNow?.pill?.kind === 'rec' || askOpen || !!excursion || panelOpen || inboxCard.getWindow() || todoCardOpen() || (menuAlive() && menuWin.isVisible()) || noticeHintWanted;
    if (busy) outUntil = Math.max(outUntil, t + NOTICE_LINGER_MS);
    const want = busy || t < outUntil;
    if (want && hiddenByMode) { hiddenByMode = false; win.showInactive(); }
    else if (!want && !hiddenByMode) { hiddenByMode = true; win.hide(); }
    if (outTimer) { clearTimeout(outTimer); outTimer = null; }
    if (want && !busy) { outTimer = setTimeout(() => { outTimer = null; evaluate(); }, Math.max(50, outUntil - t + 20)); outTimer.unref?.(); }
  }

  // 等级装饰与进化共用等级规则；设置里可以整体关掉。
  function growthView() {
    if (settings.get().showGrowth === false) return null;
    let p = null;
    try { p = getProfile?.() || null; } catch (_) {}
    if (!p || !Number.isFinite(p.level)) return null;
    const { evolutionOf, perksOf } = require('../core/profile/rules');
    return { level: p.level, rank: p.rank || 1, perks: perksOf(p.level), evolution: evolutionOf(p.level) };
  }
  // 「个人」页的等级变了：马上换装饰，不等下一次轮询。
  function setProfile() { if (alive()) evaluate(); }
  // 升级、解锁成就：连跳撒花 + 举一张卡片，点卡片打开「个人」页。只有桌宠会庆祝，不受回执三档影响。
  function celebrate({ id, title, text, big = false, art = '', evolution, fromEvolution } = {}) {
    if (!canNotify()) return false;
    pettedAt = clock();
    const evolve = evolution && settings.get().showGrowth !== false;
    send('hub-pet:motion', evolve ? { phase: 'evolve', evolution, fromEvolution } : { phase: 'celebrate', big: big === true });
    onNotice({ id: 'growth:' + String(id || now()), kind: 'growth', notify: true, page: 'profile', cta: '看看我的成就', title: String(title || '').slice(0, 60), text: String(text || '').slice(0, 200), ...(/^(?:(?:rank|badge)-\d{1,2}|evolve-[2-6])$/.test(art) ? { art } : {}) });
    return true;
  }
  // ---------- 今日小结（2026-12-05，第二轮 G10） ----------
  // 工作日 18:00–19:30、人在电脑前、没静音没开会没全屏没专注时，每天自动举一次；右键「今日小结」随时手动看（不占这一次）。
  // 数据全来自本机：答完轮数和经验取「个人」页（getProfile），批准次数、勾掉待办由桌宠自己按日计数（存 hub-pet.json，跨日归零），
  // 待办另取今天完成的列表，两者取大。拿不到或是 0 的那项不写。
  function countRecap(key, delta = 1) { const t = clock(); settings.update({ recapCounts: bumpCount(settings.get().recapCounts, key, t, delta) }); }
  function recapData(t) {
    const c = countsFor(settings.get().recapCounts, t);
    let p = null;
    try { p = getProfile?.() || null; } catch (_) {}
    let doneToday = 0;
    try { const d = noticeBus?.hasTodos?.() ? noticeBus.todos() : null; doneToday = d && Array.isArray(d.done) ? d.done.length : 0; } catch (_) {}
    return { turns: p && Number(p.todayTurns), approve: c.approve, todo: Math.max(c.todo, doneToday), level: p && Number(p.level), toNext: p && Number(p.toNext) };
  }
  let recapSeq = 0;
  function showRecap({ manual = false } = {}) {
    if (!canNotify()) return false;
    const t = clock();
    const card = recapCard(recapData(t));
    if (!manual && !(card && card.work)) return false;   // 自动举：今天得有实际记录，只有经验进度不举（复审 P1-2）
    const item = { id: 'recap:' + localDateKey(t) + (manual ? ':m' + now() + '-' + (++recapSeq) : ''), kind: 'recap', notify: true, page: 'profile', cta: '看看成长',
      title: card ? card.title : '今天的进度', text: card ? card.text : '今天还没攒下记录，答完、批过、勾掉的事都会记在这里',
      // 手动点的：人就在跟前，安静档、静音、专注也照举（全屏、开会照旧只亮小圆点）。
      ...(manual ? { direct: true } : {}) };
    remember(item);
    // 旧的小结（看过、收进小圆点的）先撤掉，小圆点里只留最新一张，不重复堆（复审 P2-4）。
    for (const old of (speech.dots || []).filter(d => d.kind === 'recap')) speech.dropId(old.id);
    if (!speech.push(item)) return false;
    if (!manual) { settings.update({ recapDate: localDateKey(t) }); chatterTrack.offworkDate = localDateKey(t); }
    pettedAt = clock();
    return true;
  }
  // 每次巡视只做几个比较；真要取数（读待办、个人页）时一分钟最多一次（今天一项记录都没有时不会每 4 秒读一遍）。
  let recapTriedAt = -Infinity;
  // 自动小结只在桌宠闲着时举（复审 P1-1）：正在说话（等你确认卡、到点提醒、专注完成）、还有排队的、用户正开着面板、输入框、
  // 待办卡或菜单时先不举，也不记「试过」，下一次巡视再看；绝不把别的卡顶进小圆点。
  const recapIdle = () => !speech.current && !(speech.pending || []).length && !panelOpen && !askOpen && !todoCardOpen() && !(menuAlive() && menuWin.isVisible());
  function maybeRecap(t, idleSec) {
    if (recapBlock(settings.get(), t, { idleSec, fullscreen: fullscreen || screenFull, meeting: meetingNow(), locked: screenLocked })) return;
    if (!recapIdle()) return;
    if (!canNotify()) return;   // 窗口还没显出来（刚启动）：不记「试过」，显出来后的下一次巡视就举（复审 P2-1）
    if (t - recapTriedAt < 60000 && t >= recapTriedAt) return;
    recapTriedAt = t;
    showRecap();
  }

  // 被摸了（鼠标在身上来回蹭）：醒一分钟、冒爱心，记一次亲密度。3 秒内只算一次。
  // 摸摸飘「+1」（2026-12-05）：摸摸（蹭两个来回、快捷钮、菜单）和摸头真的记上一次亲密度时，爱心旁飘个「+1」；
  // 个人页没启动（拿不到等级）时亲密度记不上，不飘。抱抱照旧只冒爱心。
  const profileOn = () => { try { const p = getProfile?.(); return !!(p && Number.isFinite(p.level)); } catch (_) { return false; } };
  let lastPetAt = 0;
  function petted(motion = 'petted', { plus = motion === 'petted' } = {}) {
    const t = now();
    if (t - lastPetAt < 3000) return false;
    lastPetAt = t; pettedAt = clock();
    const plusOn = plus === true && profileOn();
    if (motion) send('hub-pet:motion', { phase: motion, ...(plusOn ? { plus: true } : {}) });
    else if (plusOn) send('hub-pet:motion', { phase: 'plus' });
    try { onPetted?.(); } catch (_) {}
    evaluate();
    return true;
  }
  // 第一次出来：说一句自我介绍，告诉用户能做什么（只说一次）。
  let introTimer = null;
  function introduce() {
    if (settings.get().introduced) return;
    settings.update({ introduced: true });
    speech.push({ id: 'intro', kind: 'chatter', sticky: true, title: '你好，我是桌宠。答完来报信，蹭蹭是摸摸；右键问助理、换形象。' });
  }

  // 静音挂件到点撤下（复审 P2-5）：安静一小时到点、「今天别说话」过午夜时重算一次，不等下一次别的事件。
  let muteTimer = null, muteDue = null;
  function scheduleMuteExpiry(s, t) {
    const due = muteExpiry(s, t);
    if (due === muteDue && (muteTimer || due == null)) return;
    if (muteTimer) clearTimeout(muteTimer);
    muteTimer = null; muteDue = due;
    if (due == null) return;
    muteTimer = setTimeout(() => { muteTimer = null; muteDue = null; evaluate(); }, Math.min(2147483000, Math.max(50, due - t + 50)));
    muteTimer.unref?.();
  }
  // 专注到点（2026-12-05）：小跳撒花，说一句「起来活动一下」，带「再来一轮 / 好的」。
  // 重启后剩余时间照算（focusUntil 存在设置里）；Hub 关着期间过期、或到点很久才醒来的，不再提醒。
  let focusTimer = null, focusDue = 0;
  let focusNow = false;   // 已排了「马上收尾」的定时，别重复排
  function scheduleFocusEnd(s, t) {
    const due = Number(s.focusUntil) || 0;
    // 已经过点（睡眠唤醒时旧定时器被冻住还剩余量）：丢掉旧定时，50ms 内收尾，不等它慢慢走到 10 分钟以外被判过期（v4 复审 P1-1）。
    if (due && t >= due) {
      if (focusNow && focusDue === due) return;
      if (focusTimer) clearTimeout(focusTimer);
      focusDue = due; focusNow = true;
      focusTimer = setTimeout(() => { focusTimer = null; focusDue = 0; focusNow = false; focusEnded(); }, 50);
      focusTimer.unref?.();
      return;
    }
    if (due === focusDue && (focusTimer || !due)) return;
    focusNow = false;
    if (focusTimer) clearTimeout(focusTimer);
    focusTimer = null; focusDue = due;
    if (!due) return;
    focusTimer = setTimeout(() => { focusTimer = null; focusDue = 0; focusEnded(); }, Math.min(2147483000, Math.max(50, due - t + 50)));   // 到点后 evaluate 里会走上面的「已过点」分支
    focusTimer.unref?.();
  }
  function focusEnded() {
    const until = Number(settings.get().focusUntil) || 0, t = clock();
    if (!until || t < until) { evaluate(); return; }
    settings.update({ focusUntil: 0 });
    if (focusDueFresh(until, t) && started && alive()) {
      pettedAt = clock();
      const done = { id: 'focus-done-' + until, kind: 'chatter', ack: true, ms: 15000, title: '专注 25 分钟完成，起来活动一下吧',
        chips: [{ id: 'again', label: '再来一轮' }, { id: 'ok', label: '好的' }] };
      // 门禁不让说（静音、开会、全屏）时不撒花，只推那句话（v4 复审 P2-2、P1-2）。
      if (gate([], done).ok) send('hub-pet:motion', { phase: 'cheer' });
      speech.push(done);
    }
    evaluate();
  }
  function startFocus(on) { const t = clock(); settings.update({ focusUntil: on ? t + FOCUS_MS : 0 }); }
  function scheduleDeadline() {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = null;
    // 锁屏时气泡队列暂停、不倒数：不排到点重算，否则过点的卡片会让这里每 50ms 空转一次（复审 r2f 窄审 P1）。解锁时 applyLock 会重算。
    if (screenLocked) return;
    const due = speech.nextDeadline();
    if (due == null) return;
    deadlineTimer = setTimeout(() => { deadlineTimer = null; evaluate(); }, Math.max(50, due - now() + 20));
  }

  // 发给渲染端的气泡：去掉会变的到点时刻（停留暂停时会改，不然每次都算「有变化」），倒计时由渲染端按 ms 自己走。
  // 起了名字：闲聊气泡左上角标出名字（句子里已经带名字的不重复标）。
  function bubbleView(b) {
    const { until: _u, named: _n, ...rest } = b;
    const name = settings.get().petName;
    return b.kind === 'chatter' && !b.notify && name && !b.named ? { ...rest, name } : rest;
  }
  // 气泡下的回应按钮（2026-11-17 r27g）：记进回应偏好（hub-pet.json），之后少说不喜欢的那类；
  // 「再等 20 分钟」只推迟久坐提醒。回应后它回一句（2.6 秒，不计入每小时开口次数）。
  let ackSeq = 0;
  function reply(id, choice) {
    const cur = speech.current;
    if (!cur || cur.id !== String(id || '') || !Array.isArray(cur.chips) || !cur.chips.some(c => c.id === choice)) return false;
    // 到点提醒气泡上的「完成 / 10 分钟后」（2026-11-26）：不记进闲聊偏好。
    if (cur.kind === 'reminder') {
      speech.takeCurrent();
      pettedAt = clock();
      let ok = false;
      if (choice === 'done') ok = confirmReminders([cur]);
      else if (choice === 'snooze10') { try { ok = !!noticeBus?.snoozeReminder?.(cur.id, 10 * 60000); } catch (_) { ok = false; } }
      if (!ok) { syncReminders(); speech.push({ id: 'ack-' + now() + '-' + (++ackSeq), kind: 'chatter', title: '没改成，点开提醒再试一次', ack: true, ms: 2600 }); }
      else speech.push({ id: 'ack-' + now() + '-' + (++ackSeq), kind: 'chatter', title: choice === 'done' ? '好，划掉了' : '好，10 分钟后再叫你', ack: true, ms: 2600 });
      evaluate();
      return ok;
    }
    // 专注到点那句的「再来一轮 / 好的」（2026-12-05）：不记进闲聊偏好。
    if (/^focus-done-/.test(cur.id)) {
      speech.takeCurrent();
      pettedAt = clock();
      if (choice === 'again') startFocus(true);
      speech.push({ id: 'ack-' + now() + '-' + (++ackSeq), kind: 'chatter', title: choice === 'again' ? '好，再专注 25 分钟' : '好，伸个懒腰', ack: true, ms: 2600 });
      evaluate();
      return true;
    }
    speech.takeCurrent();
    const s = settings.get();
    const { prefs, ack } = applyReply(s.talkPrefs, { type: cur.talk && cur.talk.type, ctx: cur.talk && cur.talk.ctx, choice, name: s.petName });
    settings.update({ talkPrefs: prefs });
    if (choice === 'snooze') chatterTrack.sitSnoozeUntil = clock() + 20 * 60000;
    pettedAt = clock();
    if (choice === 'up') send('hub-pet:motion', { phase: 'petted' });
    if (ack) speech.push({ id: 'ack-' + now() + '-' + (++ackSeq), kind: 'chatter', title: ack, ack: true, ms: 2600 });
    evaluate();
    return true;
  }

  function onNotice(notice) {
    if (!notice || !notice.id) return;
    // direct（当面点出来的，安静档也照说）只给控制器自己推的卡，外部来的一律去掉（复审 P2-4）。
    if (notice.direct) { const { direct: _d, ...rest } = notice; notice = rest; }
    // 回执不交给桌宠（选了右下角小卡或关闭）：总线上的通知卡片也不由桌宠说；硬盘快满只有桌宠会说，照说（2026-11-11）。
    if (notice.notify && !PET_ONLY_KINDS.has(notice.kind) && !petTakes(notice)) return;
    // 有去处的通知（会话、页面）记下来：点卡片或面板里的「打开」时按它跳。
    if (notice.sessionId || notice.page || notice.noticeId || notice.action) remember(notice);
    // 「想看再看」的直接进小圆点：不顶掉正在举着的提醒（到点提醒、等你确认…），也不把躲着的桌宠叫出来。
    const quiet = quietNow(notice);
    if (speech.push(notice, { quiet })) {
      // 答完的会话记个时刻：30 分钟内答完 3 个，活泼档会说一句「连着答完好几个」（2026-11-17 r27g）。
      if (notice.notify && notice.kind === 'session' && notice.tone !== 'bad' && notice.err !== true) chatterTrack.doneAt = [...(chatterTrack.doneAt || []), clock()].slice(-10);
      // 被通知叫醒：夜里打盹时也醒过来说完（和被点一下一样醒一分钟）。
      if (notice.notify && !quiet) pettedAt = clock();
      evaluate();
    }
  }

  // ---------- 通知交给桌宠（2026-11-09） ----------
  // 原来弹在右下角的通知卡（会话答完、联动消息、网页会话、到点提醒），开着桌宠时改由桌宠举着卡片说：
  // 点卡片直接打开会话；不点 9 秒后收进小圆点，点小圆点能翻到。桌宠没开、被收起或设置里关了「通知交给桌宠」时返回 false，
  // 调用方照旧弹原通知卡。
  const opened = new Map();       // 通知 id → 去处（sessionId / page / noticeId）
  function remember(item) {
    opened.set(String(item.id), { sessionId: item.sessionId || null, page: item.page || null, noticeId: item.noticeId || null, kind: item.kind || '', action: item.action || null, notify: item.notify === true });
    while (opened.size > 300) opened.delete(opened.keys().next().value);
  }
  const NOTIFY_KIND = { reminder: 'hub-reminder', bridge: 'bridge' };
  const diskWatch = typeof diskRoots === 'function' ? createDiskWatch({ roots: diskRoots, statfs: diskStatfs, now,
    active: () => canNotify(), notify: item => { if (!canNotify()) return false; onNotice({ ...item, notify: true }); return true; } }) : null;
  let diskFirst = null;   // 不用 reminder：那是桌宠提醒（要点了才算确认）的类别
  function canNotify() {
    return enabled() && started && alive() && (win.isVisible?.() !== false || hiddenByMode);
  }
  // 回执三档（2026-11-11）：pet 交给桌宠；off 只把要紧的交给桌宠；popup 一律不交。
  function petTakes(item) {
    const mode = settings.get().notifyMode;
    return mode === 'pet' || (mode === 'off' && isUrgentNotice(item));
  }
  // 右下角通知卡的分流：true＝已有着落（桌宠说了，或关了回执、这条不要紧），false＝照旧弹右下角小卡。
  function routeDesktopNotice(payload = {}) {
    const mode = settings.get().notifyMode;
    if (mode === 'popup') return false;
    if (mode === 'off' && !isUrgentNotice(payload)) return true;
    return notify(payload);
  }
  function notify(payload = {}) {
    if (!canNotify() || !petTakes(payload)) return false;
    const sessionId = String(payload.sessionId || '').slice(0, 160);
    // 公司助理的提醒本来就经提醒总线交给了桌宠（onNotice），这里只拦掉重复的那张通知卡。
    // 团队来信（community-crew / teammates）同样已经经提醒总线交给桌宠，不再重复说一遍（2026-11-30 RSI）。
    // 指向某一页的提醒（考勤 page:attendance，2026-12-08）也已经经提醒总线交给桌宠。
    if (payload.kind === 'assistant' && (sessionId === 'company-assistant' || sessionId.startsWith('page:') || sessionId === 'community-crew' || sessionId.startsWith('community-crew:') || sessionId === 'teammates' || sessionId.startsWith('teammates:'))) return true;
    const kind = NOTIFY_KIND[payload.kind] || (sessionId.startsWith('web:') ? 'web' : 'session');
    const at = Number(payload.completedAt) || now();
    onNotice({
      id: `notify:${sessionId}:${at}`, kind, notify: true, title: String(payload.title || 'AI 会话'), text: String(payload.body || ''), at,
      sessionId: sessionId || null, count: Number(payload.readyCount) || 0, tone: payload.tone === 'bad' ? 'bad' : '', ...(payload.err === true ? { err: true } : {}),
      cta: kind === 'hub-reminder' ? '打开助理' : kind === 'bridge' ? '打开联动' : '打开会话',
    });
    return true;
  }
  function sessionsRunning() {
    if (Number.isFinite(overrides.running)) return overrides.running;
    try { const a = activity(); return Math.max(0, Math.round(Number(a && a.running) || 0)); } catch (_) { return 0; }
  }
  // 会话状态灯（2026-11-17 r27c）：正在跑的会话一盏转圈灯；答完、出错但还没看的会话各一盏绿灯、橙灯。
  // 在跑的排前面；同一会话又跑起来了就只亮转圈灯。最多给渲染端 30 盏，超过 6 盏由渲染端合并成数字。
  // r27d：活动里带 known（侧栏还活着的全部会话）时，按它校正：已关闭/休眠的不亮，标题取当前名字，
  // 通知早于该会话最近一轮开始的（上一轮的结果）不再亮。调试覆盖 sessions 时可一并给 known。
  function sessionLamps(finished = []) {
    let list = [], known = null;
    if (Array.isArray(overrides.sessions)) { list = overrides.sessions; if (Array.isArray(overrides.known)) known = overrides.known; }
    else {
      try {
        const a = activity();
        list = Array.isArray(a && a.sessions) ? a.sessions : [];
        if (Array.isArray(a && a.known)) known = a.known;
      } catch (_) {}
    }
    const live = known ? new Map(known.filter(k => k && k.id).map(k => [String(k.id), k])) : null;
    const out = [], seen = new Set();
    // 悬停速览（2026-12-05）：每盏灯带上「从什么时候起」（at）和等你确认时它问的话（hint），渲染端据此写「在跑 12 分钟」。
    const add = (id, title, st, extra = {}) => {
      id = String(id || '').slice(0, 160); if (!id || seen.has(id)) return; seen.add(id);
      const at = Number(extra.at) || 0, hint = String(extra.hint || '').slice(0, 80);
      out.push({ id, title: String(title || '').slice(0, 40), st, ...(at > 0 ? { at } : {}), ...(hint ? { hint } : {}) });
    };
    // 等你确认（2026-12-05）：停在审批或提问上的会话排最前，亮「等你」灯，不再混在转圈灯里。
    // 第二轮「谁最需要我」：几个会话同时在等时，等得最久的排最前（第一盏灯就是该先处理的）。
    const waitAt = w => { const r = waitSince.get(String((w && w.id) || '').slice(0, 160)); return r ? r.at : Infinity; };
    for (const w of (sessionsWaiting() || []).slice().sort((a, b) => waitAt(a) - waitAt(b))) { const wid = String((w && w.id) || ''); add(wid, live?.get(wid)?.title || (w && w.title), 'ask', { at: waitSince.get(wid.slice(0, 160))?.at, hint: w && w.hint }); }
    for (const s of list) { const sid = String((s && s.id) || ''); add(sid, live?.get(sid)?.title || (s && s.title), 'run', { at: live?.get(sid)?.startedAt }); }
    for (const f of finished || []) {
      if (live) {
        const k = live.get(String(f.id));
        if (!k || (Number(k.startedAt) || 0) > (Number(f.at) || 0)) continue;
        add(f.id, k.title || f.title, f.st === 'err' ? 'err' : 'done', { at: f.at });
      } else add(f.id, f.title, f.st === 'err' ? 'err' : 'done', { at: f.at });
    }
    return out.slice(0, 30);
  }
  // ---------- 等你确认（2026-12-05 桌宠专项） ----------
  // 会话停在权限审批或提问上：灯变成「等你」；持续 WAIT_NUDGE_MS 还没人处理、且用户不在 Hub 窗口里时，
  // 桌宠举一张「在等你确认」的卡片（每次等待只说一次，点卡片直达）。处理掉以后卡片和小圆点里的这条自动撤下。
  const WAIT_NUDGE_MS = 15000;
  const waitSince = new Map();   // 会话 id → { at: 开始等的时刻, nudged: 说过没有, key: 卡上那条审批的请求号 }
  // 刚在桌宠卡片上批过这个会话的一条审批（1 分钟内）：它接着来的审批只等 1.2 秒就举卡，不再等 15 秒。
  // 按会话记（复审 P2-4）：别的会话的新审批照常等 15 秒。1.2 秒让「✓ 已允许」那张先演完，新卡按钮渲染端另有防连点。
  const approveStreak = new Map();   // 会话 id → 截止时刻
  const APPROVE_STREAK_MS = 60000, APPROVE_NEXT_MS = 1200;
  let waitSeq = 0;
  const approveTimers = new Set();   // 批完 / 过期后收卡的定时器，桌宠关掉时一并取消（复审 P2-4）
  // 读不到会话列表（偶发抛错）时返回 null：这一轮不清记录、不撤卡片，免得下一轮又从头计 15 秒再弹一次。
  function sessionsWaiting() {
    if (Array.isArray(overrides.waiting)) return overrides.waiting;
    try { const a = activity(); return a && Array.isArray(a.waiting) ? a.waiting : []; } catch (_) { return null; }
  }
  // 用户正在任一 Hub 窗口里（主窗口或弹出的会话窗口；桌宠自己的窗口不算）。
  // 刚在 Hub 里待过也算（AG 复审）：在 Hub 里干活时点一下桌宠菜单或待办，焦点挪到桌宠自己的窗口，不该立刻弹卡打断。
  const HUB_FOCUS_GRACE_MS = 20000;
  let hubFocusAt = -Infinity;
  function hubFocused() {
    if (typeof overrides.hubFocused === 'boolean') return overrides.hubFocused;
    let now_ = false;
    try {
      const f = typeof BrowserWindow.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null;
      if (f && !f.isDestroyed?.() && f !== win && f !== menuWin && f !== inboxCard.getWindow() && !(todoCard.owns?.(f))) now_ = true;
      else { const w = getMainWindow?.(); now_ = !!(w && !w.isDestroyed?.() && w.isFocused?.()); }
    } catch (_) { now_ = false; }
    const t = clock();
    if (now_) hubFocusAt = t;
    return now_ || t - hubFocusAt < HUB_FOCUS_GRACE_MS;
  }
  function trackWaiting(list, t) {
    hubFocused();   // 每轮都刷新「最近在 Hub 里」的时刻；下面的判断会短路，不能只靠它（AG 复审）
    if (!Array.isArray(list)) return;
    const ids = new Set();
    for (const w of list || []) {
      const id = String((w && w.id) || '').slice(0, 160);
      if (!id) continue;
      ids.add(id);
      let rec = waitSince.get(id);
      // 同一会话换了一条审批（上一条批完紧接着下一条）：按新的一条重新计时，旧卡片收掉，免得按钮还指着已结束的请求。
      const approve = w && w.approve && w.approve.requestId ? w.approve : null;
      // 记账键带上轮次和提交号：重连或换了一轮后同名的请求也算新的一条（复审 P1-1）。
      const key = approve ? `${approve.requestId}#${Number(approve.epoch) || 0}#${approve.submissionId == null ? '' : approve.submissionId}` : '';
      if (rec && rec.key !== key) { if (rec.nudged) speech.dropWait?.(id); rec = null; }
      // 终端会话的记账带着「从何时开始等」，桌宠重开或晚看到时按真实开始时刻算。
      if (!rec) { const since = Number(w && w.since) || 0; rec = { at: since > 0 && since <= t ? since : t, nudged: false, key }; waitSince.set(id, rec); }
      // 刚在桌宠上批过一条：接着来的审批不再等 15 秒，人还在桌宠这儿。
      const wait = approve && t < (approveStreak.get(id) || 0) ? APPROVE_NEXT_MS : WAIT_NUDGE_MS;
      if (rec.nudged || t - rec.at < wait || hubFocused()) continue;
      // 回执选了右下角小卡时桌宠不说，也不再每轮重试。这里在 evaluate 里面：直接入队，不走 onNotice（它会重入 evaluate）。
      rec.nudged = true;
      const title = String((w && w.title) || '会话').slice(0, 40);
      const hint = String((w && w.hint) || '').slice(0, 80);
      // 卡片 id 带自增序号：同一毫秒换了一条请求也不会撞上「说过」被吞掉（复审 P1-3）。
      const item = { id: `wait:${id}:${rec.at}:${++waitSeq}`, kind: 'session-wait', notify: true, sessionId: id, cta: '去处理', at: t,
        title: `「${title}」在等你确认`, text: hint ? `它在问：${hint}` : '它停在权限确认或提问上，你处理完它才会接着跑。' };
      if (approve) {
        const short = String(approve.short || '').slice(0, 170);
        if (short) item.text = `它要${short}`;
        // 看不全或有风险（删文件、强推、下载即执行、改密钥文件……）：说清原因，不给按钮，只留「去处理」。
        if (approve.blocked) item.approveNote = String(approve.blocked).slice(0, 60);
        else if (typeof respondApproval === 'function') {
          item.approve = { requestId: String(approve.requestId).slice(0, 160), epoch: Number(approve.epoch) || 0,
            submissionId: approve.submissionId == null ? null : String(approve.submissionId), key, full: String(approve.full || '').slice(0, 600) };
          item.cta = '去 Hub 看';
        }
      }
      if (!petTakes(item)) continue;
      remember(item);
      if (speech.push(item)) pettedAt = clock();   // 打盹时也醒过来说
    }
    for (const [id, rec] of [...waitSince]) {
      if (ids.has(id)) continue;
      waitSince.delete(id);
      if (rec.nudged) speech.dropWait?.(id);
    }
  }
  function openSession(sessionId) {
    const sid = String(sessionId || '').slice(0, 160);
    if (!sid) return false;
    try { focusPrimaryWindow?.(); } catch (_) {}
    try { sendToRenderer?.('desktop-notification:open-session', { sessionId: sid }); } catch (_) {}
    dropLater(sid);   // 已经打开看过：它的「10 分钟后」作废（v2 复审 P1-2）
    speech.seenSession(sid);
    evaluate();
    return true;
  }
  // 值得提醒的新版本：每个版本说一次，点开「检查更新」窗口。
  function announceUpdate(version) {
    const v = String(version || '').replace(/[^0-9A-Za-z.-]/g, '').slice(0, 24);
    if (!v || !canNotify()) return false;
    onNotice({ id: 'update:' + v, kind: 'update', notify: true, page: 'update', cta: '去更新', title: 'AI HUB 有新版本 ' + v, text: '点开看这版改了什么，一键升级，会话和设置都保留。' });
    return true;
  }
  // 用户已经在 Hub 里点开了这个会话：小圆点里它的「已完成」就不用再留着。
  function sessionSeen(sessionId) { if (sessionId) dropLater(sessionId); if (alive() && speech.seenSession(sessionId)) evaluate(); }
  function syncReminders() {
    let items = [];
    try { items = noticeBus?.reminders?.() || []; }
    catch { if (!reminderSyncWarned) { reminderSyncWarned = true; logger.warn?.('[hub-pet] 提醒存储不可用，暂不恢复提醒'); } }
    speech.syncReminders(items); evaluate();
  }
  function confirmReminders(items) {
    const ids = items.filter(item => item.kind === 'reminder').map(item => item.id);
    if (!ids.length) return true;
    try { noticeBus?.acknowledgeReminders?.(ids); return true; }
    catch (error) { syncReminders(); logger.warn?.('[hub-pet] reminder confirmation failed:', error.message); return false; }
  }

  // ---------- 全屏躲边 ----------
  function fullscreenDisplayFor(monitorRect) {
    let rect;
    // 用全屏矩形选换算基准屏，保留混合缩放时每块屏的坐标原点。
    try { rect = screen.screenToDipRect?.(null, monitorRect); } catch (_) { return null; }
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null;
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const displays = allDisplays();
    const contains = ({ bounds: b }, tolerance) => b &&
      x >= b.x - b.width * tolerance && x < b.x + b.width * (1 + tolerance) &&
      y >= b.y - b.height * tolerance && y < b.y + b.height * (1 + tolerance);
    const exact = displays.find(display => contains(display, 0));
    if (exact) return exact;
    // 仅在中心落入屏间缝隙时使用 2% 容差，避免吞掉确实落在邻屏的读数。
    const nearby = displays.filter(display => contains(display, 0.02));
    return nearby.length === 1 ? nearby[0] : null;
  }
  function setScreenFull(value, monitorRect) {
    const display = value && monitorRect && alive() ? fullscreenDisplayFor(monitorRect) : null;
    // 躲边会让身体中心越过屏幕交界线，躲着时仍以原来的位置归属屏幕。
    const next = !!value && (!display || display.id === petDisplayFor(peekFrom || currentPos()).id);
    const changed = screenFull !== next || foregroundFullscreen !== !!value;
    foregroundFullscreen = !!value;
    screenFull = next;
    if (!screenFull) peekPulledOut = false; // 全屏结束：下次再全屏照常躲边
    // 锁屏界面本身就是铺满整屏的前台窗口，会被读成「全屏」（Issue #578：每次锁屏解锁后卡在两屏中间，2026-12-11）。
    // 锁着时、解锁后几秒内不因此开始躲边；已经在躲的照旧。之后真全屏的，下一次读数（3 秒一次）照常躲。
    // 锁屏界面可能比锁屏通知先到前台，这时直接问一次系统（只在「要开始躲」的那一刻问，平时不花开销；审查 P2-1）；
    // 时钟往回拨时差值为负，不当成还在宽限期里。
    const sinceUnlock = now() - unlockedAt;
    const lockQuiet = !fullscreen && !!screenFull && (screenLocked || (sinceUnlock >= 0 && sinceUnlock < UNLOCK_PEEK_GRACE_MS) || systemLocked() === true);
    const shouldPeek = screenFull && settings.get().peekOnFullscreen !== false && !peekPulledOut && !lockQuiet;
    // 拖住时仍按屏幕禁言，松手后由下一次巡检决定是否躲边。
    if (!drag && shouldPeek !== fullscreen) setFullscreen(shouldPeek);
    else if (changed) evaluate();
  }
  // 躲到哪（2026-12-11）：from 是躲之前的位置（按它的身体中心认屏）。返回 { x, y, side }，side 是 right / left / bottom / hide。
  // 多屏时只往「伸出去的那一截不会落到别的屏上」的边躲（core/hub-pet/motion.js 的 peekSide）；往左躲时渲染端把形象左右翻过来。
  function peekTarget(from, g = geom()) {
    // 全屏时默认原地藏起来（2026-12-11 用户定，最清爽）；设置里 fullscreenStyle 为 peek 才躲到边上露个头。
    if (settings.get().fullscreenStyle !== 'peek') return { x: from.x, y: from.y, side: 'hide' };
    const home = petDisplayFor(from, g);
    const area = home.workArea;
    const b = g.body, side = (WIN_W - b) / 2;
    const visW = b * (1 - bodyBox.left - bodyBox.right);
    const visH = b * (1 - bodyBox.top - bodyBox.bottom);
    const y = area.y + area.height - g.h + INSET.bottom;   // 脚踩工作区底边
    const range = allowedRange(area, g.size, g.inset);
    const prefer = from.x + WIN_W / 2 < area.x + area.width / 2 ? 'left' : 'right';
    const feet = area.y + area.height;
    const displays = allDisplays();
    // 从底边探头时贴哪个角：先试离得近的角，那一段底下挨着别的屏就换另一个角（复审 P3-1：按身体实际占的横向范围判，不按整屏宽度）。
    let s = 'hide', corner = prefer;
    for (const c of prefer === 'left' ? ['left', 'right'] : ['right', 'left']) {
      const x1 = (c === 'left' ? range.minX : range.maxX) + g.inset.left;
      s = peekSide({ home, displays, span: { x1, x2: x1 + visW, y1: feet - visH, y2: feet }, overX: visW * (1 - PEEK_VISIBLE), prefer });
      corner = c;
      if (s !== 'hide') break;
    }
    if (s === 'right') return { x: area.x + area.width - g.inset.left - Math.round(visW * PEEK_VISIBLE), y, side: 'right' };
    // 左边：形象左右翻过来，看得见的右缘按翻过来后的透明边算（原来左边的透明边跑到右边）。
    if (s === 'left') return { x: area.x + Math.round(visW * PEEK_VISIBLE) - (WIN_W - side) + Math.round(bodyBox.left * b), y, side: 'left' };
    if (s === 'bottom') {
      // 从屏幕底边探头：贴着离得近的那个角，露出身体上面一截（全屏时任务栏被盖住，按整块屏幕的底边算）。
      const bottom = home.bounds.y + home.bounds.height;
      // 渲染端把身体往下挪了脚底透明边那么多（pet.css 的 --feet），看得见的脚底就在窗口底边上方 INSET.bottom 处，
      // 看得见的头顶再往上 visH（2026-12-11 异构审查 P1-1：以前漏算这一截，小猫只露出 24%）。
      return { x: corner === 'left' ? range.minX : range.maxX, y: Math.round(bottom - (g.h - INSET.bottom) + visH * (1 - PEEK_VISIBLE)), side: 'bottom' };
    }
    return { x: from.x, y: from.y, side: 'hide' };
  }
  function setFullscreen(value) {
    if (value === fullscreen) return;
    fullscreen = value;
    if (alive() && !drag) {
      if (fullscreen) {
        // 正在任务栏上走动：躲边结束后回到它原来的家，不回到走到一半的地方。
        const home = excursion ? excursion.home : null;
        abortExcursion();
        peekFrom = home || currentPos();
        const pos = currentPos();
        const t = peekTarget(peekFrom);
        peekAt = t.side;
        const to = { x: t.x, y: t.y };
        // 原地隐身：先停掉还在跑的滑行、归位动画，窗口放回家（走动中被打断的回到它原来的家），全屏结束时原地现身（审查 P1-2）。
        if (t.side === 'hide') { stopMove(); place(peekFrom); }
        else animateTo([{ from: pos, to, durationMs: 420 }], () => send('hub-pet:motion', { phase: 'land', impact: 0.2 }));
      } else if (peekFrom) {
        // 躲边期间屏幕可能变了（拔投影、改分辨率）：回去的位置先收进现有屏幕。
        const back = clampHome(peekFrom);
        peekFrom = null;
        const cur = currentPos();
        // 原地藏起来的（没挪过窗口）：直接现身，不做落地动作（2026-12-11 复审 P3-3）。
        // 躲边动画刚开始、还没挪动就结束全屏时，也要先停掉那段动画，不然它会接着把桌宠挪到边上。
        if (cur.x === back.x && cur.y === back.y) { stopMove(); evaluate(); }
        else animateTo([{ from: cur, to: back, durationMs: 420 }], () => { send('hub-pet:motion', { phase: 'land', impact: 0.4 }); evaluate(); });
      }
    }
    evaluate();
  }

  // ---------- 移动动画（滑行、贴边、躲边） ----------
  function stopMove() { if (moveTimer) clearInterval(moveTimer); moveTimer = null; }
  function animateTo(steps, done) {
    stopMove();
    const queue = steps.filter(s => s.durationMs > 0);
    if (!queue.length || !alive()) { done?.(); return; }
    let step = queue.shift();
    let startAt = Date.now();
    moveTimer = setInterval(() => {
      if (!alive()) { stopMove(); return; }
      // 走动的每一步先核一遍：前台窗口、工作区、安静/开会/减少动态/锁屏变了就当场停下回原处（r27f 审查第 1、2 项）。
      if (step.kind === 'walk' && guardExcursion()) return;
      const elapsed = Date.now() - startAt;
      const p = Math.min(1, elapsed / step.durationMs);
      // fly：甩出去的抛物线（core/hub-pet/motion.js 的 flyAt）；walk：匀速踱步；其余 cubic-out 缓动。
      if (step.kind === 'fly') place(flyAt(step, elapsed));
      else {
        const k = step.kind === 'walk' ? p : cubicOut(p);
        place({ x: step.from.x + (step.to.x - step.from.x) * k, y: step.from.y + (step.to.y - step.from.y) * k });
      }
      if (p < 1) return;
      if (queue.length) { step = queue.shift(); startAt = Date.now(); return; }
      stopMove();
      done?.();
    }, DRAG_TICK_MS);
  }

  // ---------- 拖动 ----------
  // ---------- 点穿与接住（不挂全局鼠标钩子） ----------
  function setIgnore(v) {
    if (!alive() || ignoring === v) return;
    ignoring = v;
    win.setIgnoreMouseEvents(v);
  }
  // 鼠标靠近（r27f）：光标离身体中心不到「身体半宽 + NEAR_PAD」就告诉渲染端在哪一侧，它侧身看过去、轻跳一下。
  // 只在进出、换边时发一次；躲边、拖动时不算。动作开不开由渲染端按安静档、开会、减少动态效果定。
  let nearKey = '';
  function nearTick(c, b) {
    const g = geom();
    const cx = b.x + WIN_W / 2 + (bodyBox.left - bodyBox.right) * g.body / 2;
    const cy = b.y + b.height - INSET.bottom - g.body / 2;
    const dx = c.x - cx, dy = c.y - cy, r = g.body / 2 + NEAR_PAD;
    const near = !fullscreen && !drag && !(tuckSide() && !tuckOut) && dx * dx + dy * dy < r * r;   // 缩在边上时不侧身看鼠标（审查 P2-2）
    const key = near ? (dx >= 0 ? 'right' : 'left') : '';
    if (key === nearKey) return;
    // 鼠标凑近桌宠时当场抬回最前（2026-12-05）：被别的置顶窗盖住时不用等每 6 秒一次的复查，伸手去找它就出来；只在进入时抬一次。
    if (key && !nearKey) applyTop(true);
    nearKey = key;
    send('hub-pet:near', { near, side: dx >= 0 ? 1 : -1 });
  }
  // ---------- 贴边收起（2026-12-11） ----------
  // 窗口不动（还停在贴边的「家」），只让渲染端把身体往屏幕外平移半身：拔屏、改大小、躲边、记位置都照旧按家算，不多出一个窗口位置。
  function tuckSide() {
    const side = settings.get().tuck;
    if ((side !== 'left' && side !== 'right') || side !== dock || fullscreen || excursion || drag) return null;
    return side;
  }
  const tuckUiOpen = () => askOpen || panelOpen || !!inboxCard.getWindow() || todoCardOpen() || (menuAlive() && menuWin.isVisible());
  // 跟着光标巡视（每 100ms）：渲染端说鼠标在身体或气泡、快捷钮上（ignoring === false）就算停在身上。
  function tuckTick() {
    if (!tuckSide()) { tuckHoverAt = tuckLeaveAt = 0; return; }
    const t = Date.now();
    let next = tuckOut;
    if (ignoring === false) {
      tuckLeaveAt = 0;
      if (!tuckHoverAt) tuckHoverAt = t;
      if (t - tuckHoverAt >= TUCK_OUT_MS) next = true;
    } else {
      tuckHoverAt = 0;
      if (tuckOut) { if (!tuckLeaveAt) tuckLeaveAt = t; if (t - tuckLeaveAt >= TUCK_BACK_MS) next = false; }
    }
    if (next !== tuckOut) { tuckOut = next; tuckLeaveAt = 0; evaluate(); }
  }
  function hoverTick() {
    if (!alive()) return;
    // 录制开始后尽快收起已打开的全文，复用已有的光标巡视。
    if (inboxCard.getWindow() && inboxInterrupted()) evaluate();
    if (drag || !win.isVisible?.()) return;
    const c = cursor(), b = winBounds();
    nearTick(c, b);
    awayTick(c, b);
    tuckTick();
    const inside = c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height;
    if (!inside) { lastProbe = ''; if (ignoring === false) setIgnore(true); return; }
    if (ignoring === false) return; // 已接住：离开身体由渲染端的 mousemove / mouseleave 报
    const key = `${Math.round(c.x)},${Math.round(c.y)},${b.x},${b.y}`;
    if (key === lastProbe) return;
    lastProbe = key;
    send('hub-pet:probe', { x: c.x - b.x, y: c.y - b.y });
  }
  function awayTick(c, b) {
    const moved = !!lastCursor && (c.x !== lastCursor.x || c.y !== lastCursor.y);
    lastCursor = { x: c.x, y: c.y };
    const close = c.x > b.x - AWAY_FAR_DIP && c.x < b.x + b.width + AWAY_FAR_DIP && c.y > b.y - AWAY_FAR_DIP && c.y < b.y + b.height + AWAY_FAR_DIP;
    if (moved || nearKey || close) { awayChecks = 0; setAway(false); return; }
    if (!idleAway && ++awayChecks < AWAY_CHECK_TICKS) return;
    awayChecks = 0;
    setAway(idleSeconds() >= AWAY_IDLE_SEC);
  }
  function setAway(v) {
    if (idleAway === v) return;
    idleAway = v;
    hoverMs = v ? AWAY_TICK_MS : HOVER_TICK_MS;
    if (hoverTimer) { clearInterval(hoverTimer); hoverTimer = setInterval(hoverTick, hoverMs); hoverTimer.unref?.(); }
    if (started && alive()) evaluate();
  }
  function startHover() { if (!hoverTimer) { hoverTimer = setInterval(hoverTick, hoverMs); hoverTimer.unref?.(); } }
  function stopHover() { if (hoverTimer) clearInterval(hoverTimer); hoverTimer = null; lastProbe = ''; idleAway = false; hoverMs = HOVER_TICK_MS; lastCursor = null; awayChecks = 0; }
  function cursor() {
    if (overrides.cursor) return overrides.cursor; // 隔离测试不动真鼠标，用注入的位置模拟拖动
    try { return screen.getCursorScreenPoint(); } catch (_) { return { x: 0, y: 0 }; }
  }
  function onPress(target, zone) {
    if (!alive()) return;
    stopMove();
    // 走动途中被按住：先停下。拖走了就以落点为新家；只是点一下或抱一下，过一会儿自己走回家。
    const away = excursion ? excursion.home : null;
    abortExcursion();
    const c = cursor();
    const pos = currentPos();
    drag = { target: target || 'pet', zone: zone === 'head' ? 'head' : 'belly', start: c, offset: { x: c.x - pos.x, y: c.y - pos.y }, moved: false, samples: [{ t: Date.now(), x: pos.x, y: pos.y }], startedAt: Date.now(), last: pos, away, hug: false };
    if (nearKey) { nearKey = ''; send('hub-pet:near', { near: false, side: 1 }); }
    setIgnore(false);
    moveTimer = setInterval(dragTick, DRAG_TICK_MS);
  }
  function dragTick() {
    if (!drag || !alive()) { stopMove(); return; }
    if (!drag.releasing && Date.now() - drag.startedAt > 120000) { onRelease(); return; }
    const c = cursor();
    if (fullscreen) {
      // 躲边（只露个头）时：没拖开只算点击；真拖开了就从边上拽出来，这次全屏期间不再躲（2026-11-22 同事反馈「桌宠拖不动」，
      // 隔离 Hub 复现：以前躲边时按住拖，位移 0px）。
      if (Math.hypot(c.x - drag.start.x, c.y - drag.start.y) < CLICK_SLOP) return;
      peekPulledOut = true;
      fullscreen = false;
      peekFrom = null;
      evaluate();
    }
    if (!drag.moved && Math.hypot(c.x - drag.start.x, c.y - drag.start.y) < CLICK_SLOP) {
      // 按住不放（单击只逗它的新习惯下）：抱抱。慢慢压扁、冒爱心，记一次亲密度（和摸摸共用 3 秒一次的限制）。
      if (!drag.hug && drag.target === 'pet' && clickPlays() && Date.now() - drag.startedAt >= HUG_MS) {
        drag.hug = true;
        send('hub-pet:motion', { phase: 'hug', on: true });
        petted(null);
      }
      return;
    }
    if (!drag.moved) {
      drag.moved = true;
      if (drag.hug) { drag.hug = false; send('hub-pet:motion', { phase: 'hug', on: false }); }
      send('hub-pet:motion', { phase: 'lift' });
    }
    // 限位取「鼠标所在屏」和「宠物现在所在屏」的并集：以前只按现在所在的屏，宠物出不了这块屏（双屏拖不过去）；
    // 只按要去的位置所在屏时，身体中心一过两屏中线范围就整个换掉，会闪跳一下（2026-10-18 审核）。松手后再按落点所在屏贴好。
    const want = { x: c.x - drag.offset.x, y: c.y - drag.offset.y };
    const g = geom();
    const a = allowedRange(displayFor({ x: Math.round(c.x), y: Math.round(c.y) }).workArea, g.size, g.inset);
    // 宠物现在所在屏按「可以停的地方」算（多屏时可伸过交界线），免得停在半跨交界处的桌宠一拖就被弹回本屏范围。
    const b = restRange(drag.last, restCtx(drag.last, g));
    const range = { minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX), minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY) };
    let pos = clampTo({ ...range, minY: range.minY - 40 }, want.x, want.y);
    // 再按这一帧自己的位置收进「可以停的地方」（多屏：伸过交界线只在隔壁屏盖得住身体时允许）；单屏和上面结果相同。
    for (let i = 0; i < 2; i++) { const rc = restCtx(pos, g), rr = restRange(pos, rc), top = rc.area.y; pos = clampTo({ ...rr, minY: rr.minY < top ? rr.minY : rr.minY - 40 }, pos.x, pos.y); }
    const t = Date.now();
    const prev = drag.samples[drag.samples.length - 1];
    const lastWant = drag.lastWant || prev;
    drag.lastWant = want;
    // 手停住超过 40ms 就记一个静止点（2026-12-05 复审 P1-1：以前 100ms 才记，停手 60–99ms 后松开时，判断「甩」的最后 60ms 里没有静止点）。
    if (pos.x === prev.x && pos.y === prev.y && t - prev.t < 40) return;
    // 多屏限位范围变了（比如拖过不等高屏的拐角）时窗口会被收一下，这一下比鼠标走得远，不能算成甩的速度：从这一帧重新计速。
    // 单屏限位范围固定，窗口位移不会超过鼠标位移，不受影响。
    if (Math.abs(pos.x - prev.x) > Math.abs(want.x - lastWant.x) + 1 || Math.abs(pos.y - prev.y) > Math.abs(want.y - lastWant.y) + 1) drag.samples = [];
    drag.samples.push({ t, x: pos.x, y: pos.y });
    if (drag.samples.length > 30) drag.samples.shift();
    const dt = Math.max(1, t - prev.t) / 1000;
    place(pos);
    drag.last = pos;
    send('hub-pet:motion', { phase: 'drag', vx: (pos.x - prev.x) / dt, vy: (pos.y - prev.y) / dt });
  }
  function onRelease() {
    if (!drag) return;
    drag.releasing = true;
    if (drag.moved) dragTick(); // 先跟上松手那一刻的鼠标位置，再按最后 180ms 的速度规划滑行
    if (!drag) return;
    const d = drag;
    drag = null;
    stopMove();
    if (!d.moved) {
      if (d.hug) { send('hub-pet:motion', { phase: 'hug', on: false }); evaluate(); }
      else handleClick(d.target, d.zone);
      if (d.away) scheduleReturn(d.away);
      return;
    }
    pettedAt = clock();
    const position = currentPos();
    // 甩出去（手还在动、一直很快、不是往上为主，见 motion.js isThrow）：沿抛物线落到任务栏上；
    // 其余都是「放」：拖到哪停哪（只顺势滑一小段、离边 28 DIP 内贴边），不擅自掉回底边（2026-12-05 同事反馈）。
    const args = { samples: d.samples, position, ...restCtx(position) };
    const plan = (isThrow(d.samples, Date.now(), { from: { x: d.start.x - d.offset.x, y: d.start.y - d.offset.y } }) && flingPlan(args)) || releasePlan(args);
    send('hub-pet:motion', { phase: 'release', speed: plan.speed, vx: plan.vx, vy: plan.vy });
    if (plan.fling) send('hub-pet:motion', { phase: 'fly', durationMs: plan.steps[0].durationMs, vx: plan.vx });
    lastRelease = { speed: Math.round(plan.speed), samples: d.samples.length, steps: plan.steps.map(st => st.kind), dock: plan.dock, fling: !!plan.fling, final: plan.final };
    // 先存落点再播动画：滑行、贴边途中恰好进全屏躲边时动画会被打断，落点照样记住（复审 P2-3）。
    // 松手贴到整块桌面的外侧边（左右）就收起；拖离边缘就不收（2026-12-11）。刚松手时鼠标还在身上，先不缩，移开 0.6 秒再缩进去。
    settings.update({ position: plan.final, tuck: plan.dock === 'left' || plan.dock === 'right' ? plan.dock : null });
    tuckOut = true; tuckHoverAt = 0; tuckLeaveAt = 0;
    savedDetached = false;
    animateTo(plan.steps, () => {
      place(plan.final); // 没有动画步骤但限位改了位置时，窗口也要落到保存的那个位置
      dock = plan.dock;
      send('hub-pet:motion', { phase: 'land', impact: plan.fling ? plan.impact : Math.min(1, 0.35 + plan.speed / 2400) });
      lastSent = '';
      evaluate();
    });
  }

  // 按着或拖着桌宠时锁屏、睡眠、远程桌面断开（r2f 复审 P1-2）：当场按「放下」结束，不当成单击（不会在锁屏里打开助理），
  // 也不让每 16ms 一次的拖动循环在锁屏里空转。拖动过的停在当前位置（收进屏幕内、存下来），不滑行不甩；没拖动的原地松开。
  function dropDragForLock() {
    if (!drag) return;
    const d = drag;
    drag = null;
    stopMove();
    if (d.hug) send('hub-pet:motion', { phase: 'hug', on: false });
    if (d.moved && alive()) {
      const position = currentPos();
      const plan = releasePlan({ samples: [{ t: Date.now(), x: position.x, y: position.y }], position, ...restCtx(position) });
      settings.update({ position: plan.final, tuck: plan.dock === 'left' || plan.dock === 'right' ? plan.dock : null });
      savedDetached = false;
      place(plan.final);
      dock = plan.dock;
    } else if (d.away) scheduleReturn(d.away);
    send('hub-pet:motion', { phase: 'release', speed: 0, vx: 0, vy: 0, forced: true });
    setIgnore(true);
  }

  // ---------- 点击与菜单 ----------
  function openAssistant(payload = {}) {
    try { focusPrimaryWindow?.(); } catch (_) {}
    try { sendToRenderer?.('hub-pet:open-assistant', { source: 'pet', ...payload }); } catch (_) {}
  }
  // 打开一条通知的去处：页面 → 打开那一页；会话 → 切到那个会话；其余（助理提醒）→ 助理页并定位到这条。
  function openItem(item = {}) {
    const known = opened.get(String(item.id || '')) || {};
    const sessionId = item.sessionId || known.sessionId;
    const page = item.page || known.page;
    const noticeId = item.noticeId || known.noticeId;
    const kind = item.kind || known.kind;
    if (kind === 'chatter') return;
    const action = ASSISTANT_ACTIONS.find(a => a.action === (item.action || known.action));
    if (action) { openAssistant({ action: action.action, prompt: action.prompt }); return; }
    if (page) {
      try { focusPrimaryWindow?.(); } catch (_) {}
      try { sendToRenderer?.('hub-pet:open-page', { page: String(page).slice(0, 40), ...(noticeId ? { noticeId: String(noticeId).slice(0, 160) } : {}) }); } catch (_) {}
      return;
    }
    // 团队来信：去「团队」页，不去助理页（2026-11-30 RSI）。
    if (sessionId === 'community-crew' || sessionId === 'teammates' || (typeof sessionId === 'string' && (sessionId.startsWith('community-crew:') || sessionId.startsWith('teammates:')))) {
      try { focusPrimaryWindow?.(); } catch (_) {}
      try { sendToRenderer?.('desktop-notification:open-session', { sessionId: String(sessionId).slice(0, 160) }); } catch (_) {}
      return;
    }
    // 只有通知卡片（会话完成等）直接跳会话；助理的简报、会前准备等仍打开助理页并定位到那一条。
    if (sessionId && (item.notify || known.notify) && kind !== 'reminder' && sessionId !== 'company-assistant') {
      try { focusPrimaryWindow?.(); } catch (_) {}
      try { sendToRenderer?.('desktop-notification:open-session', { sessionId: String(sessionId).slice(0, 160) }); } catch (_) {}
      dropLater(String(sessionId).slice(0, 160));
      speech.seenSession(sessionId);
      return;
    }
    openAssistant({ noticeId: String(noticeId || item.id || '').slice(0, 160), sessionId: sessionId ? String(sessionId).slice(0, 160) : undefined });
  }
  // 小圆点面板逐条处理（2026-12-05）：打开 / 已读只拿掉这一条；提醒先确认成功再拿掉，确认失败就留着。
  // 确认失败（复审 P2-4）：渲染端已先删了行，重发一次面板，让面板和小圆点里的真实状态一致。
  function resyncPanel() { const items = speech.peekDots(); if (items.length) openPanel(items, true); }
  function readDot(id, onFailure = resyncPanel) {
    const item = speech.findDot(id);
    if (!item) return false;
    if (!confirmReminders([item])) { onFailure?.(); return false; }
    speech.takeDot(item.id);
    return true;
  }
  // 「全部已读」只处理面板里显示着的那些条（复审 P1-1）：面板打开后才进来的不算、不确认。
  function readAllDots(ids, onFailure = resyncPanel) {
    if (!Array.isArray(ids)) return false;
    const selected = new Set(ids);
    const items = inboxItems().filter(item => selected.has(item.id));
    if (!items.length) return false;
    if (!confirmReminders(items)) { onFailure?.(); return false; }
    for (const item of items) speech.takeDot(item.id);
    return true;
  }
  function openNoticeItem(item) {
    // 「形象没下载下来」的提示直接打开桌宠设置。
    if (/^pet-role-missing-/.test(String(item.id || ''))) openAssistant({ settingsTab: 'pet' });
    else openItem(item);
  }
  function inboxAction(request) {
    if (request?.type === 'all') {
      const ok = readAllDots(request.ids, null);
      if (ok) evaluate();
      return { ok };
    }
    if (request?.type !== 'read' && request?.type !== 'open') return { ok: false };
    const item = typeof request.id === 'string' ? speech.findDot(request.id) : null;
    if (!item || (request.type === 'open' && item.kind === 'chatter') || !readDot(item.id, null)) return { ok: false };
    if (request.type === 'open') openNoticeItem(item);
    evaluate();
    return { ok: true };
  }
  const inboxItems = () => speech.peekDots({ markSeen: false });
  const inboxInterrupted = () => foregroundFullscreen || meetingNow();
  const canShowInbox = () => alive() && win.isVisible() && canShow() && !inboxInterrupted();
  function syncInboxViews() {
    if (!inboxCard.getWindow()) return;
    if (!canShowInbox()) { inboxCard.close(); return; }
    const items = inboxItems();
    inboxCard.update(items);
    if (panelOpen && panelDotIds?.length) {
      const currentIds = new Set(items.map(item => item.id));
      const removed = panelDotIds.filter(id => !currentIds.has(id));
      if (removed.length) {
        panelDotIds = panelDotIds.filter(id => currentIds.has(id));
        send('hub-pet:panel-remove', removed);
      }
    }
  }
  // 卡片按钮作用的必须是用户点的那张（复审 P1-2）：已换成下一张或已收起就不动，回报失败。
  const isCard = id => !!(id && speech.current && speech.current.notify && speech.current.id === String(id));
  function cardResult(action, id, ok) { send('hub-pet:card-result', { action, id: String(id || '').slice(0, 160), ok }); return ok; }
  // 卡片「另有 N 个 ›」：当前卡片收进小圆点，打开面板（它排第一）。
  function cardMore(id) {
    if (!isCard(id)) return cardResult('more', id, false);
    const item = speech.takeCurrent();
    if (item && !item.ack) speech.toDot(item);
    cardResult('more', id, true);
    handleClick('dot');
    return true;
  }
  // 卡片「允许一次 / 拒绝」（第二轮）：只认用户点的那张卡、卡上记的那条请求；主进程再核对请求还在，过期就说清楚不假装成功。
  let approving = '';
  async function cardApprove(id, action) {
    const item = isCard(id) ? speech.current : null;
    if (!item || item.kind !== 'session-wait' || !item.approve || (action !== 'allow' && action !== 'deny') || approving) {
      return cardResult('approve', id, false);
    }
    approving = item.id;
    let r;
    try { r = await respondApproval(item.sessionId, item.approve.requestId, action, { epoch: item.approve.epoch, submissionId: item.approve.submissionId }); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    finally { approving = ''; }
    const ok = !!(r && r.ok);
    send('hub-pet:card-result', { action: 'approve', id: String(id || '').slice(0, 160), ok, choice: action,
      ...(ok ? {} : { error: String((r && r.error) || '没成功').slice(0, 80), stale: !!(r && r.stale) }) });
    if (ok) {
      if (action === 'allow') countRecap('approve');   // 今日小结：在桌宠上批准了几次
      approveStreak.set(item.sessionId, clock() + APPROVE_STREAK_MS);
      if (approveStreak.size > 50) approveStreak.delete(approveStreak.keys().next().value);
    }
    // 批成了（让「✓ 已允许」留 0.7 秒）或请求已过期（让原因留 1.6 秒）：只撤这一张卡（含它被顶进小圆点的情况），
    // 记账仍是这一条时清掉，同一会话还在等的按新的一次重新计时、重新举卡；同会话已经举起的下一张不受影响（复审 P1-2）。
    if (ok || (r && r.stale)) {
      const sid = item.sessionId, cardKey = item.approve.key;
      item.ack = true;   // 这 0.7 / 1.6 秒里被别的通知顶掉，也不进小圆点
      const timer = setTimeout(() => {
        approveTimers.delete(timer);
        if (!alive()) return;
        const rec = waitSince.get(sid);
        if (rec && rec.key === cardKey) waitSince.delete(sid);
        if (speech.dropId?.(item.id)) evaluate();
      }, ok ? 700 : 1600);
      timer.unref?.();
      approveTimers.add(timer);
    }
    return ok;
  }
  // 卡片「10 分钟后」（2026-12-05）：收起、不进小圆点，10 分钟后同一条重新举起，抬头带「稍后提醒」。
  // 只在内存里等，Hub 退出或桌宠关掉就算了；这期间在 Hub 里看过那个会话也不再举。
  const LATER_MS = 10 * 60000;
  const LATER_KINDS = new Set(['session', 'hub-reminder', 'bridge', 'web']);
  const laterTimers = new Map();   // 通知 id → { timer, sessionId }
  function cardLater(id) {
    if (!isCard(id) || !LATER_KINDS.has(speech.current.kind)) return cardResult('later', id, false);
    const item = speech.takeCurrent();
    // 「另有 N 个」是 10 分钟前的数，重举时不带（v2 复审 P2）。
    const { at: _at, later: _l, count: _c, ...again } = item;
    const old = laterTimers.get(item.id);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      laterTimers.delete(item.id);
      if (!started || !alive()) return;
      // 同一条已经在说或排着，就不再举一遍；在小圆点里的先拿出来，免得一边在圆点、一边又举起（复审 P2-5）。
      if (speech.current?.id === item.id || speech.pending.some(p => p.id === item.id)) return;
      speech.takeDot(item.id);
      speech.seen.delete(item.id);
      onNotice({ ...again, later: true });
    }, LATER_MS);
    timer.unref?.();
    laterTimers.set(item.id, { timer, sessionId: item.sessionId || '' });
    cardResult('later', id, true);   // 先告诉渲染端「好」，再收卡片
    evaluate();
    return true;
  }
  // 在 Hub 里看过这个会话：它的稍后提醒作废。空 id 什么都不动（复审 P2-3）。
  function dropLater(sessionId) {
    if (!sessionId) return;
    for (const [id, v] of laterTimers) if (v.sessionId === sessionId) { clearTimeout(v.timer); laterTimers.delete(id); }
  }
  function dropAllLater() { for (const v of laterTimers.values()) clearTimeout(v.timer); laterTimers.clear(); }
  // 详情面板：主进程先记下「开着」，免得渲染端回报前就被「只在提醒时出现」藏掉；关掉由渲染端 hub-pet:panel-open 回报。
  // inbox：从小圆点打开的面板（每条带 ×、头部有「全部已读」）。
  // 面板只在用户点了入口后打开：给桌宠窗焦点，Esc 和点别处才关得掉（右键菜单点「看 N 条」时焦点本来不在桌宠窗，v2 复审 P2）。
  function openPanel(items, inbox = false) {
    panelOpen = true;
    panelDotIds = inbox ? items.map(item => item.id) : null;
    send('hub-pet:panel', { items: items.map(item => ({ ...item, text: item.text.slice(0, 4000) })), ...(inbox ? { inbox: true } : {}) });
    try { win?.focus?.(); } catch (_) {}
    evaluate();
  }
  function handleClick(target, zone) {
    pettedAt = clock();
    if (target === 'bubble') {
      const item = speech.takeCurrent();
      // 闲聊（含首次介绍）点完就地收起，不展开没有实际去处的助理入口。
      if (item && item.kind === 'chatter') { evaluate(); return; }
      // 通知卡片：点一下就去（和原来的通知卡一样），不再多展开一层。
      if (item && item.notify && confirmReminders([item])) { send('hub-pet:motion', { phase: 'poke' }); openItem(item); }
      else if (item && confirmReminders([item])) openPanel([item]);
    } else if (target === 'dot') {
      // 2026-12-05：打开面板只是看，不清空、不确认提醒；逐条「打开」「×」或「全部已读」时才拿掉、才算确认。
      const items = speech.peekDots();
      if (items.length) openPanel(items, true);
    } else if (!clickPlays()) {
      // 旧习惯（设置里可切回）：单击就打开助理。
      send('hub-pet:motion', { phase: 'poke' });
      openAssistant({});
    } else {
      // 新习惯（2026-11-17 r27f，用户拍板）：单击只是逗它一下，双击才打开助理。第一次单击时说一句新玩法。
      const t = Date.now();
      // 连点彩蛋（2026-12-05）：2 秒内连点 4 下，转圈晕一下、说一句（回应句，不计入每小时开口次数；静音时只演不说），30 秒内不重复。
      // 连点途中双击弹出的待办卡片顺手收掉，免得一顿猛点后留着一张卡片。
      // 复审 P2-3 / v3 复审 P2-1：快点 4 下（含被判成双击的那几下）就算；只有「双击、停一下、再双击」（开一次、关一次待办）不算。
      const isDouble = t - lastPetClick < DOUBLE_MS;
      const combo = comboTap(clickCombo, t, { doubleMs: DOUBLE_MS });
      clickCombo = combo.track;
      if (combo.fire) {
        lastPetClick = 0;
        send('hub-pet:motion', { phase: 'poke' });
        send('hub-pet:motion', { phase: 'dizzy' });
        if (comboCardAt && t - comboCardAt < COMBO_WINDOW_MS) todoCard.hide();
        comboCardAt = 0;
        if (!muteInfo(settings.get(), clock())) speech.push({ id: 'ack-dizzy-' + now() + '-' + (++ackSeq), kind: 'chatter', title: DIZZY_LINES[Math.floor(Math.random() * DIZZY_LINES.length)], ack: true, ms: 2600 });
      } else if (isDouble) {
        lastPetClick = 0;
        send('hub-pet:motion', { phase: 'poke' });
        // 2026-11-26：双击默认打开待办卡片（卡片右上角有「助理页」）；设置里可改回双击打开助理。
        const card = settings.get().dblClick === 'assistant' ? false : todoCard.toggle({ focus: 'add' });
        if (card === 'opened') comboCardAt = t;
        if (card === false) openAssistant({});
      } else {
        lastPetClick = t;
        // 正在录会：点它就是要操作（结束、看纪要、问一句），不逗着玩；双击记待办照旧。
        if (meetFlow?.recording()) { meetFlow.act('pill'); evaluate(); return; }
        // 2026-12-05：点在头上＝摸头（眯眼开心＋小爱心），点在肚子上＝戳一下（原来的三选一）。
        send('hub-pet:motion', { phase: 'poke', play: true, zone: zone === 'head' ? 'head' : 'belly' });
        // 摸头也算摸了一下（记亲密度，和摸摸共用 3 秒一次的限制），成功时头顶爱心旁飘「+1」。
        if (zone === 'head') petted(null, { plus: true });
        if (!settings.get().clickHinted) {
          settings.update({ clickHinted: true });
          speech.push({ id: 'click-hint', kind: 'chatter', sticky: true, title: settings.get().dblClick !== 'assistant' && todoCard.available()
            ? '单击是逗我玩，双击记待办，按住是抱抱。右键还能问助理。' : '单击是逗我玩，双击打开助理，按住是抱抱。想要单击就打开，可在设置里改回来。' });
        }
      }
    }
    evaluate();
  }
  let lastPetClick = 0, clickCombo = null, comboCardAt = 0;
  const DIZZY_LINES = ['晕了晕了……', '别戳啦，眼冒金星了', '哎哟，头好晕'];
  const clickPlays = () => settings.get().clickMode !== 'open';
  function canAsk() {
    if (typeof askAssistant !== 'function') return false;
    let pages = {};
    try { pages = getPages?.() || {}; } catch (_) {}
    return pages.assistant !== false;
  }
  // 悬停快捷钮（r27f）：问＝就地问助理（没接助理时打开助理页），信＝翻没看的消息，摸＝摸摸它；
  // 待办（2026-12-05）＝打开待办卡片并聚焦输入框，和右键菜单「添加待办…」同一条路径。
  function quick(type) {
    pettedAt = clock();
    if (type === 'ask') { if (canAsk()) openAsk(); else openAssistant({}); return true; }
    if (type === 'inbox') { handleClick('dot'); return true; }
    if (type === 'pet') { petted(); return true; }
    if (type === 'todo') return todoCard.open({ focus: 'add' }) !== false;
    return false;
  }

  // ---------- 在任务栏上走动（2026-11-17 r27f） ----------
  // 偶尔沿任务栏上沿踱几步，或走到前台窗口边上坐一会儿，然后走回原处（不改存的位置）。
  // 只在桌面空白处走：身体不进前台窗口在底带上占的横向范围，窗口铺满底带（最大化）就不走；拿不到前台窗口位置也不走。
  // 走的时候主进程 16ms 挪一次窗口、渲染端满帧，走完立即停下、降回平时的帧率。
  let walkTimer = null, dwellTimer = null, excursion = null, lastWalk = null, askOpen = false;
  let rendererPrefs = { reducedMotion: false };
  // 锁屏、睡眠（r27f 审查第 2 项）：收到就停下回原处、暂停排期；解锁、醒来后过 1–2 分钟再按当时的前台窗口和工作区重新核。
  let screenLocked = false;
  // 锁屏期间也停掉每 100ms 的光标巡视和每 6 秒的置顶复查，并告诉渲染端不排帧（2026-12-05 G13）：锁着时没人看得见，也够不着鼠标。
  // 每 4 秒的巡视（提醒、等你确认）照常跑，锁屏期间到的提醒照常排进去，解锁后看得到。
  // 锁屏和睡眠分开记（复审 P2-1）：锁屏后再睡眠、醒来时仍停在锁屏界面，不能因为 resume 就当成已解锁；两样都解除才恢复。
  let lockedScreen = false, sleeping = false, lockedAt = 0, unlockedAt = -Infinity;
  // 系统此刻是否在锁屏界面：true / false；拿不到（老版本、测试替身）为 null。
  function systemLocked() {
    if (typeof overrides.sysLocked === 'boolean') return overrides.sysLocked;
    let st;
    try { st = powerMonitor?.getSystemIdleState?.(AWAY_IDLE_SEC); } catch (_) { return null; }
    if (st === 'locked') return true;
    if (st === 'active' || st === 'idle') return false;
    return null;   // unknown 或拿不到：说不清
  }
  function lockSelfCheck() {
    // 锁屏期间 Hub 重启、关掉桌宠再开，或锁屏通知漏了：系统报锁屏就按锁屏办（复审 P2-2）。
    if (!screenLocked) { if (systemLocked() === true) { lockedScreen = true; applyLock({ quiet: true }); } return; }
    if (now() - lockedAt < LOCK_GRACE_MS) return;
    const sys = systemLocked();
    if (sys === true || (sys == null && idleSeconds() >= UNLOCK_ACTIVE_SEC)) return;
    lockedScreen = sleeping = false;
    applyLock({ quiet: true });
    reTop();   // 和解锁通知一样：1.5 秒后按现在的屏幕重摆并抬回最前（远程桌面连回来常换分辨率）
  }
  function applyLock({ quiet = false } = {}) {
    const want = lockedScreen || sleeping;
    if (want === screenLocked) return;
    screenLocked = want;
    if (want) {
      lockedAt = now();
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      dropDragForLock();
      if (excursion) guardExcursion(); if (walkTimer) clearTimeout(walkTimer); walkTimer = null;
      stopHover(); stopTopWatch();
      if (!quiet && started && alive()) evaluate();
    } else {
      unlockedAt = now();
      speech.postpone(now() - lockedAt);
      scheduleWalk(WALK_RETRY);
      if (started) { startHover(); startTopWatch(); }
      if (!quiet && started && alive()) evaluate();   // 重排到点重算（锁屏期间没排）
    }
  }
  const onLock = () => { lockedScreen = true; applyLock(); };
  const onSleep = () => { sleeping = true; applyLock(); };
  const onUnlock = () => { lockedScreen = false; applyLock(); };
  const onResume = () => { sleeping = false; applyLock(); };
  // 唤醒、解锁后马上重算一次（专注过点、静音到期等定时器在睡眠中被冻住，v4 复审 P1-1）。
  const onWake = () => { if (started && alive()) evaluate(); };
  const POWER_EVENTS = [['lock-screen', onLock], ['suspend', onSleep], ['unlock-screen', onUnlock], ['resume', onResume], ['unlock-screen', reTop], ['resume', reTop], ['unlock-screen', onWake], ['resume', onWake]];
  function scheduleWalk(range) {
    if (walkTimer) clearTimeout(walkTimer);
    walkTimer = null;
    if (!started || screenLocked) return;   // 锁屏期间（包括锁着屏启动）不排散步，解锁时再排（r2f 复审 P2-2）
    walkTimer = setTimeout(() => { walkTimer = null; walkTick(false); }, between(range));
    walkTimer.unref?.();
  }
  // 前台窗口（DIP）：{ kind: 'desk' } 或 { kind: 'win', rect }；拿不到返回 null。物理像素按各屏缩放换算（多屏、混合缩放）。
  function foregroundDip() {
    if ('foreground' in overrides) return overrides.foreground || null;
    const f = fsWatch.foreground();
    if (!f || f.kind === 'unknown') return null;
    if (f.kind === 'desk') return { kind: 'desk' };
    let r = f.rect;
    try { if (typeof screen.screenToDipRect === 'function') r = screen.screenToDipRect(null, r); } catch (_) { return null; }
    if (!r || !(r.width > 0)) return null;
    // 前台就是桌宠自己（刚点过它）：不知道用户真正在用哪个窗口，这次不走。
    if (alive()) { const b = winBounds(); if (Math.abs(r.x - b.x) <= 4 && Math.abs(r.y - b.y) <= 4 && Math.abs(r.width - b.width) <= 4) return null; }
    return { kind: 'win', rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } };
  }
  function walkBlocked() {
    const s = settings.get(), t = clock();
    if (!alive() || !started || !win.isVisible?.()) return 'hidden';
    if (s.walk === false) return 'off';
    if (noticeOnly()) return 'notice-only';   // 只在提醒时出现：出来是为了提醒，不散步，免得滞留（Issue #32）
    if (s.mode === 'quiet' || s.quietUntil > t || s.focusUntil > t || s.silentDate === localDateKey(t)) return 'quiet';
    if (meetingNow()) return 'meeting';
    if (fullscreen || screenFull || peekFrom) return 'fullscreen';
    if (rendererPrefs.reducedMotion) return 'reduced-motion';
    if (screenLocked) return 'locked';
    if (drag || moveTimer || excursion) return 'moving';
    if (tuckSide()) return 'tucked';   // 贴边收起着：不出来散步（2026-12-11）
    if ((menuAlive() && menuWin.isVisible()) || askOpen || inboxCard.getWindow()) return 'menu';
    if (pose !== 'idle') return 'pose';
    if (speech.snapshot().bubble) return 'speaking';
    if (idleAway || idleSeconds() > 120) return 'away';   // 和「人走开了」降频同一口径：降频时不出去走（r2f 复审 P2-1）
    return '';
  }
  // force（隔离测试）：跳过「在说话、人走开、频率」这类软条件，但关掉、安静、开会、全屏、减少动态效果照样不走。
  const HARD_BLOCKS = new Set(['hidden', 'off', 'quiet', 'meeting', 'fullscreen', 'reduced-motion', 'locked', 'moving', 'tucked']);
  // 走动途中（出去、坐着、回来）随时要停下的：这些一出现就立即停、直接回原处，不再慢慢走回去。
  const STOP_NOW = new Set(['hidden', 'off', 'quiet', 'meeting', 'fullscreen', 'reduced-motion', 'locked']);
  const sameArea = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  // 走动还安不安全：返回停下的原因，安全返回 ''。
  // 剩下要走的路（现在的位置、原处、出去时的目标）必须整段落在同一段空白里：前台窗口换了、最大化了、挪到底带上，
  // 或屏幕工作区变了（任务栏挪位、分辨率/缩放改了），都按新的算；拿不到前台窗口（比如前台就是桌宠自己）时沿用上一次的判断。
  function excursionUnsafe() {
    const why = walkBlocked();
    if (STOP_NOW.has(why)) return why;
    const home = excursion.home, pos = currentPos(), g = geom();
    const area = areaAt(home);
    if (excursion.area && !sameArea(area, excursion.area)) return 'work-area';
    const fg = foregroundDip();
    if (!fg || fg.kind !== 'win') return '';
    const range = allowedRange(area, g.size, g.inset);
    const floorBottom = home.y + g.size.height - g.inset.bottom;
    const free = walkIntervals({ range, size: g.size, inset: g.inset, band: { top: floorBottom - g.body, bottom: floorBottom }, foreground: fg.rect });
    const xs = [pos.x, home.x];
    if (excursion.phase === 'out' && excursion.plan) xs.push(excursion.plan.to.x);
    const lo = Math.min(...xs), hi = Math.max(...xs);
    return free.some(([a, b]) => lo >= a - 0.5 && hi <= b + 0.5) ? '' : 'foreground';
  }
  // 不安全就中止：停在哪儿都直接放回原处（原处是用户自己放的位置，不会穿过窗口走回去）。quiet：从 evaluate 里调，不再回调 evaluate。
  function guardExcursion({ quiet = false } = {}) {
    if (!excursion || drag || !alive()) return false;
    const why = excursionUnsafe();
    if (!why) return false;
    abortExcursion({ snapHome: true });
    lastWalk = { ...(lastWalk || {}), at: now(), aborted: why };
    if (why === 'locked') { if (walkTimer) clearTimeout(walkTimer); walkTimer = null; }
    else scheduleWalk(WALK_RETRY);
    if (!quiet) evaluate();
    return true;
  }
  function walkTick(force, rnd) {
    if (excursion) return lastWalk;
    const why = walkBlocked();
    if (why && !(force && !HARD_BLOCKS.has(why))) { lastWalk = { at: now(), skipped: why }; scheduleWalk(WALK_RETRY); return lastWalk; }
    const fg = foregroundDip();
    if (!fg) { lastWalk = { at: now(), skipped: 'no-foreground' }; scheduleWalk(WALK_RETRY); return lastWalk; }
    const pos = currentPos(), g = geom();
    const res = walkPlan({ position: pos, area: areaAt(pos), size: g.size, inset: g.inset, body: g.body, foreground: fg.kind === 'win' ? fg.rect : null, ...(rnd ? { rnd } : {}) });
    if (!res.plan) { lastWalk = { at: now(), skipped: res.reason }; scheduleWalk(WALK_RETRY); return lastWalk; }
    lastWalk = { at: now(), plan: { from: res.plan.from, to: res.plan.to, sit: res.plan.sit, durationMs: res.plan.durationMs, dwellMs: res.plan.dwellMs }, foreground: fg };
    excursion = { home: res.plan.from, plan: res.plan, phase: 'out', area: areaAt(pos) };
    startGuard();
    walkLeg(res.plan.from, res.plan.to, res.plan.durationMs, () => {
      if (!excursion) return;
      excursion.phase = 'dwell';
      if (res.plan.sit) send('hub-pet:motion', { phase: 'sit', on: true });
      dwellTimer = setTimeout(() => { dwellTimer = null; walkHome(); }, res.plan.dwellMs);
      dwellTimer.unref?.();
    });
    return lastWalk;
  }
  function walkLeg(from, to, durationMs, done) {
    send('hub-pet:motion', { phase: 'walk', on: true, dir: to.x >= from.x ? 1 : -1, durationMs });
    lastSent = ''; evaluate();
    animateTo([{ kind: 'walk', from, to, durationMs }], () => { send('hub-pet:motion', { phase: 'walk', on: false }); done(); });
  }
  function walkHome() {
    if (!excursion || !alive()) return;
    if (dwellTimer) { clearTimeout(dwellTimer); dwellTimer = null; }
    send('hub-pet:motion', { phase: 'sit', on: false });
    excursion.phase = 'back';
    const from = currentPos(), to = excursion.home;
    const dist = Math.abs(to.x - from.x);
    if (dist < 2 && Math.abs(to.y - from.y) < 2) { endExcursion(); return; }
    walkLeg(from, { x: to.x, y: to.y }, Math.round(Math.min(6000, Math.max(700, dist / 70 * 1000))), endExcursion);
  }
  // 坐着、停着的时候没有逐帧挪动，靠这个 120ms 的小定时器盯着（走动时每帧本来就核）。
  let guardTimer = null;
  function startGuard() {
    if (guardTimer) return;
    guardTimer = setInterval(() => { if (!excursion) stopGuard(); else if (excursion.phase === 'dwell') guardExcursion(); }, 120);
    guardTimer.unref?.();
  }
  function stopGuard() { if (guardTimer) clearInterval(guardTimer); guardTimer = null; }
  function endExcursion() {
    stopGuard();
    excursion = null;
    lastSent = ''; evaluate();
    scheduleWalk(WALK_EVERY);
  }
  // 中途打断（被按住、躲边、改大小、关掉）：snapHome 时直接回原处。
  function abortExcursion({ snapHome = false } = {}) {
    if (dwellTimer) { clearTimeout(dwellTimer); dwellTimer = null; }
    stopGuard();
    if (!excursion) return;
    const home = excursion.home;
    excursion = null;
    if (moveTimer && !drag) stopMove();
    send('hub-pet:motion', { phase: 'walk', on: false });
    send('hub-pet:motion', { phase: 'sit', on: false });
    if (snapHome && alive()) place(home);
    lastSent = '';
  }
  // 点了一下或抱了一下（没拖走）：1.5 秒后自己走回家。
  function scheduleReturn(home) {
    if (dwellTimer) clearTimeout(dwellTimer);
    excursion = { home, plan: null, phase: 'dwell', area: areaAt(home) };
    startGuard();
    dwellTimer = setTimeout(() => { dwellTimer = null; walkHome(); }, 1500);
    dwellTimer.unref?.();
  }

  // ---------- 右键菜单（2026-10-17：自绘浮层，替换系统原生菜单） ----------
  // 一个透明小窗，第一次右键时建好，之后只是显示/隐藏（打开快）。同样挂在隐藏宿主下，不抢 Hub 主窗口的标题。
  // 点菜单外面（失焦）、按 Esc、或点了会离开的项目就收起；切换开关、换频率、换形象后菜单留着，结果当场可见。
  // 2026-12-10 压缩：主卡片（CARD_W，含四周阴影边）旁边放二级菜单（FLY_W）。窗口一直按两者合起来的宽度开，
  // 悬停弹二级菜单时不用再改窗口大小（改大小在 Windows 透明窗上会闪、有延迟）。多出来的透明处点一下就收起菜单。
  const CARD_W = 260, FLY_W = 228;
  const MENU_W = CARD_W + FLY_W;
  const menuHtml = path.join(path.dirname(htmlPath || ''), 'pet-menu.html');
  const menuPreload = path.join(path.dirname(preloadPath || ''), 'pet-menu-preload.js');
  let menuWin = null;
  let menuReady = false;
  let menuAnchor = null;
  // 初始高度按压缩后菜单的常见全高（约 474–491）取 500（复审 r2 P1-3 双保险）：万一首次 show 早于渲染端报高，也只多出透明底边、不截断。
  let menuSize = { width: MENU_W, height: 500 };
  const menuAlive = () => !!(menuWin && !menuWin.isDestroyed());
  function petBody() {
    const w = win.getBounds(), g = geom();
    return { x: w.x + (WIN_W - g.body) / 2, y: w.y + g.h - INSET.bottom - g.body, width: g.body, height: g.body };
  }
  // 待办卡片（2026-11-26）：贴着桌宠身体弹出；身体框按窗口位置和当前大小算（屏幕坐标）。
  const todoCard = createTodoCard({ BrowserWindow, ipcMain, themeState, rendererDir: path.dirname(htmlPath || ''), noticeBus, ensureOwner, displayFor, logger, now, onCreate: w => shieldNew(w),
    openAssistant: payload => openAssistant(payload),
    onShown: () => { hideMenu(); pettedAt = clock(); evaluate(); },
    onHidden: () => evaluate(),
    // 2026-12-05：卡片里勾掉一条，桌宠小跳一下、撒一小把彩纸（安静档、低开销、减少动态效果时渲染端只跳不撒）。
    onDone: () => { countRecap('todo'); if (alive()) send('hub-pet:motion', { phase: 'cheer' }); },
    onReopen: () => countRecap('todo', -1),
    petBody: () => alive() ? petBody() : null });
  const inboxCard = createInboxCard({ BrowserWindow, ipcMain, themeState, rendererDir: path.dirname(htmlPath || ''), ensureOwner, petBody, screen, onCreate: w => shieldNew(w),
    petWorkArea: () => areaAt(currentPos()), getSavedBounds: () => settings.get().inboxBounds,
    saveBounds: inboxBounds => settings.update({ inboxBounds }), getItems: inboxItems, act: inboxAction, wantTop, canShow: canShowInbox,
    onStatus: status => {
      send('hub-pet:inbox-status', status);
      if (status === 'closed' && started) evaluate();
    }, logger });
  const POSE_TEXT = { idle: '在旁边陪着你', typing: '助理正在干活', happy: '有话要跟你说', sleep: '在打盹', peek: '躲在屏幕边上', tired: '有点累了' };
  const pad2 = n => String(n).padStart(2, '0');

  function menuState() {
    const s = settings.get(), t = clock();
    const role = currentRole();
    const list = roleList();
    const me = list.find(r => r.id === role) || { id: role, name: (ROLES.find(r => r.id === role) || {}).name || '桌宠' };
    const dots = speech.snapshot().dots;
    const quietHour = s.quietUntil > t;
    const running = sessionsRunning();
    // 2026-12-10：「N 条没看」只留下面那行可点的「看 N 条没看的」，名字下面不再重复。
    const status = [fullscreen ? PEEK_MENU : running ? `${running} 个会话在跑` : (POSE_TEXT[pose] || ''), s.mode === 'quiet' ? '只亮小圆点' : meetingNow() ? '开会中，只亮小圆点' : ''].filter(Boolean).join(' · ');
    // 快捷入口（2026-11-09）：问助理、翻没看的通知、会议室。
    let pages = {};
    try { pages = getPages?.() || {}; } catch (_) {}
    const quick = [];
    // 2026-11-26：待办入口放最上面（桌宠提醒就是待办的数据）。
    if (todoCard.available()) {
      const n = todoCard.todayCount();
      quick.push({ type: 'todo-add', label: '添加待办…', icon: 'plus' }, { type: 'todo', label: '打开待办', hint: n ? `今天 ${n}` : '', icon: 'check' });
      // 2026-12-04：每日固定提醒（每天 / 工作日 / 指定星期几的某个时刻），打开助理页上的小面板设置。
      let on = 0;
      try { on = (noticeBus?.dailyReminders?.()?.rules || []).filter(rule => rule.enabled).length; } catch (_) {}
      quick.push({ type: 'daily', label: '每日提醒…', hint: on ? `${on} 条` : '', icon: 'alarm' });
    }
    if (typeof askAssistant === 'function' && pages.assistant !== false) quick.push({ type: 'ask', label: '问助理一句…', icon: 'ask' });
    if (dots) quick.push({ type: 'inbox', label: `看 ${dots} 条没看的`, icon: 'inbox' });
    // 2026-11-12：摸摸（和鼠标在身上蹭一样），带上现在的等级。
    const growth = growthView();
    quick.push({ type: 'pet', label: '摸摸它', hint: growth ? 'Lv.' + growth.level + ' · ' + growth.evolution.name : '', icon: 'heart' });
    // 今日小结（2026-12-05 G10）：随时手动看一次，不占每天自动举的那一次。
    quick.push({ type: 'recap', label: '今日小结', icon: 'recap' });
    if (pages.rooms) quick.push({ type: 'page', page: 'rooms', label: String(pages.rooms.label || '会议室'), hint: String(pages.rooms.hint || ''), icon: 'room' });
    const live = liveStatusNow();
    return {
      role: { id: me.id, name: me.name, preview: me.preview || '' }, status, mode: s.mode, quick,
      ...(typeof setLiveStatus === 'function' ? { liveStatus: { current: live ? live.status : '', manual: !!(live && live.manual), items: LIVE_MENU_STATUSES, ...(live && LIVE_STATUS_LABELS[live.status] ? { other: LIVE_STATUS_LABELS[live.status] } : {}) } } : {}),
      modes: MODES.map(id => ({ id, label: MODE_LABELS[id], hint: MODE_HINTS[id] })),
      focus: !!focusInfo(s, t), focusText: focusLabel(s, t), focusLeft: (focusInfo(s, t) || {}).left || 0,
      quietHour, quietUntilText: quietHour ? `${pad2(new Date(s.quietUntil).getHours())}:${pad2(new Date(s.quietUntil).getMinutes())}` : '',
      silentToday: s.silentDate === localDateKey(t), noticeOnly: s.showMode === 'notice', alwaysTop: s.alwaysTop !== false, soundTouch: s.soundTouch === true,
      actions: ASSISTANT_ACTIONS.map(a => ({ action: a.action, label: a.label })),
      roles: list.filter(r => r.installed).map(r => ({ id: r.id, name: r.name, preview: r.preview || '' })),
      moreRoles: list.some(r => !r.installed),
    };
  }
  function sendMenuState() { if (menuAlive() && menuReady) menuWin.webContents.send('hub-pet-menu:state', menuState()); }

  function ensureMenu() {
    if (menuAlive()) return menuWin;
    const parent = ensureOwner();
    menuReady = false;
    menuWin = new BrowserWindow({
      ...(parent ? { parent } : {}),
      width: MENU_W, height: menuSize.height, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: true, alwaysOnTop: true, hasShadow: false, title: 'AI Hub 桌宠菜单',
      webPreferences: { preload: menuPreload, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    try { menuWin.setAlwaysOnTop(true, 'pop-up-menu'); } catch (_) {}
    shieldNew(menuWin);
    menuWin.setMenuBarVisibility?.(false);
    menuWin.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    menuWin.webContents.on('will-navigate', event => event.preventDefault());
    menuWin.on('blur', () => hideMenu());
    menuWin.on('closed', () => { menuWin = null; menuReady = false; });
    Promise.resolve(menuWin.loadFile(menuHtml)).catch(error => logger.warn?.('[hub-pet] menu load failed:', error && error.message));
    return menuWin;
  }
  function menuBounds() {
    const c = menuAnchor || cursor();
    const area = displayFor(c).workArea;
    const h = Math.max(120, Math.min(area.height, menuSize.height));
    const areaRight = area.x + area.width;
    const right = c.x + CARD_W > areaRight;
    const up = c.y + h > area.y + area.height;
    // 卡片在窗口里左留 14px、上留 10px：让卡片的角正好落在鼠标处。
    const cardX = Math.max(area.x, Math.min(areaRight - CARD_W, right ? c.x - CARD_W + 14 : c.x - 14));
    // 二级菜单优先往右开；右边放不下就开在卡片左边（屏幕边缘自动换方向）。
    const fly = cardX + MENU_W <= areaRight || cardX - FLY_W < area.x ? 'right' : 'left';
    const x = Math.max(area.x, Math.min(areaRight - MENU_W, fly === 'right' ? cardX : cardX - FLY_W));
    const y = up ? c.y - h + 18 : c.y - 10;
    return { bounds: { x: Math.round(x), y: Math.round(Math.max(area.y, Math.min(area.y + area.height - h, y))), width: MENU_W, height: Math.round(h) },
      origin: { right, up, fly, cardLeft: Math.round(cardX - x) } };
  }
  function popupMenu() {
    if (!alive()) return;
    menuAnchor = cursor();
    ensureMenu();
    const open = () => {
      if (!menuAlive()) return;
      if (darkTheme) menuWin.webContents.send('hub-pet:theme', themeState());
      sendMenuState();
      const { bounds, origin } = menuBounds();
      menuWin.setBounds(bounds, false);
      menuWin.show();
      menuWin.focus();
      menuWin.webContents.send('hub-pet-menu:open', origin);
      evaluate();
    };
    if (menuReady) open(); else menuWin.webContents.once('did-finish-load', () => { menuReady = true; open(); });
  }
  // 开关「总在最前」：立刻按新设置调层级；菜单还开着时把菜单抬回桌宠之上。
  function topChanged() {
    if (!alive()) return;
    try { if (wantTop()) win.setAlwaysOnTop(true, TOP_LEVEL); else win.setAlwaysOnTop(false); } catch (_) {}
    inboxCard.setTop(wantTop());
    try { if (menuAlive() && menuWin.isVisible()) menuWin.moveTop(); } catch (_) {}
    if (started && !screenLocked) startTopWatch(); else stopTopWatch();
  }
  // 收起时告诉渲染端关掉二级菜单（2026-12-10 复审 P2-4），隐藏期间不再为它排版。
  function hideMenu() { if (menuAlive() && menuWin.isVisible()) { menuWin.hide(); try { menuWin.webContents.send('hub-pet-menu:hidden'); } catch (_) {} evaluate(); } }
  // 打开桌宠头顶的输入框：窗口要拿到焦点才能打字（平时 showInactive，不抢焦点）。
  function openAsk(opts = {}) {
    if (!alive()) return;
    askOpen = true;
    setIgnore(false);
    try { win.focus(); } catch (_) {}
    send('hub-pet:ask-open', opts.meeting === true ? { meeting: true } : {});
  }
  function menuAct(a = {}) {
    const t = clock();
    if (a.type === 'action') {
      const item = ASSISTANT_ACTIONS.find(x => x.action === a.action);
      hideMenu();
      if (item) openAssistant({ action: item.action, prompt: item.prompt });
      return;
    }
    if (a.type === 'settings') { hideMenu(); openAssistant({ settingsTab: String(a.tab || 'pet') }); return; }
    if (a.type === 'ask') { hideMenu(); openAsk(); return; }
    if (a.type === 'todo' || a.type === 'todo-add') { hideMenu(); todoCard.open({ focus: a.type === 'todo-add' ? 'add' : 'list' }); return; }
    if (a.type === 'daily') { hideMenu(); openAssistant({ dailyReminders: true }); return; }
    if (a.type === 'inbox') { hideMenu(); handleClick('dot'); return; }
    if (a.type === 'pet') { hideMenu(); petted(); return; }
    // 开会、全屏时卡片只进小圆点，桌宠也不戳一下（复审 P2-4）。
    if (a.type === 'recap') { hideMenu(); if (showRecap({ manual: true })) { evaluate(); if (speech.current && speech.current.kind === 'recap') send('hub-pet:motion', { phase: 'poke' }); } return; }
    if (a.type === 'page' && typeof a.page === 'string') { hideMenu(); openItem({ page: a.page }); return; }
    if (a.type === 'hide') { hideMenu(); setSettings({ enabled: false }); return; }
    if (a.type === 'close') { hideMenu(); return; }
    if (a.type === 'mode' && MODE_SET.has(a.mode)) settings.update({ mode: a.mode });
    else if (a.type === 'quietHour') settings.update({ quietUntil: a.value ? t + 3600000 : 0 });
    else if (a.type === 'focus') startFocus(!!a.value);   // 手动结束专注不撒花、不提醒
    else if (a.type === 'silentToday') settings.update({ silentDate: a.value ? localDateKey(t) : '' });
    else if (a.type === 'showMode') { const prev = settings.get().showMode; settings.update({ showMode: a.value ? 'notice' : 'always' }); hintNoticeMode(prev); }
    else if (a.type === 'alwaysTop') { settings.update({ alwaysTop: !!a.value }); topChanged(); }
    else if (a.type === 'soundTouch') settings.update({ soundTouch: !!a.value });
    else if (a.type === 'liveStatus' && typeof setLiveStatus === 'function') {
      const nextSt = typeof a.status === 'string' ? a.status.trim() : '';
      try { setLiveStatus(nextSt); } catch (_) {}
      pettedAt = clock();
      if (alive() && ['coffee', 'lunch', 'offwork', 'focus'].includes(nextSt)) send('hub-pet:motion', { phase: 'poke', play: true, zone: 'belly' });
      evaluate();
      sendMenuState();
      return;
    }
    else if (a.type === 'role' && typeof a.role === 'string' && roles.installed(a.role)) updateSettings({ role: a.role });
    else return;
    evaluate();
    sendMenuState();
    try { sendToRenderer?.('hub-pet:settings-changed', publicSettings()); } catch (_) {}
  }

  // ---------- IPC ----------
  const fromPet = event => !!(event && alive() && event.sender === win.webContents);
  const fromMenu = event => !!(event && menuAlive() && event.sender === menuWin.webContents);
  const fromMain = event => { const m = getMainWindow?.(); return !!(event && m && !m.isDestroyed?.() && event.sender === m.webContents); };
  const handlers = {
    'hub:ui-theme': (event, theme) => { if (fromMain(event)) setTheme(theme); },
    'hub-pet:ready': (event) => { if (fromPet(event)) { lastSent = ''; evaluate(); } },
    'hub-pet:hit': (event, hit) => { if (fromPet(event) && !drag) setIgnore(!hit); },
    'hub-pet:press': (event, payload) => { if (fromPet(event)) onPress(payload && payload.target, payload && payload.zone); },
    'hub-pet:release': (event) => { if (fromPet(event)) onRelease(); },
    'hub-pet:pet': (event) => { if (fromPet(event)) petted(); },
    // Ctrl+滚轮调大小（2026-12-05）：每格实时挪窗口（脚底不动，同设置页拖滑块）；停手 600ms 后渲染端发 final，这时才写盘并通知设置页。
    'hub-pet:scale': (event, p) => {
      if (!fromPet(event) || !p) return;
      const scale = parseScale(p.scale);
      if (scale == null) return;
      // 拖动中只拦实时帧；停手后的 final 照常写盘（复审 P1-2：滚完马上按住时不丢最后一次）。
      if (p.final === true) { setSettings({ scale }); try { sendToRenderer?.('hub-pet:settings-changed', publicSettings()); } catch (_) {} }
      else if (!drag) setSettings({ scale, live: true, wheel: true });
    },
    'hub-pet:menu': (event) => { if (fromPet(event)) { if (drag) { drag = null; stopMove(); } popupMenu(); } },
    'hub-pet-menu:ready': (event) => { if (fromMenu(event)) { menuReady = true; sendMenuState(); } },
    'hub-pet-menu:size': (event, box) => {
      if (!fromMenu(event) || !box) return;
      const h = Math.round(Number(box.height) || 0);
      if (h < 80 || h > 1200 || h === menuSize.height) return;
      menuSize = { width: MENU_W, height: h };
      if (menuWin.isVisible()) menuWin.setBounds(menuBounds().bounds, false);
    },
    'hub-pet-menu:act': (event, payload) => { if (fromMenu(event)) menuAct(payload || {}); },
    'hub-pet:open-notice': (event, item) => {
      if (!fromPet(event) || !item) return;
      // 面板里打开的是小圆点里的一条：确认（提醒）并只拿掉这一条；不在小圆点里的（点气泡展开的）照旧。
      // 要不要确认按主进程记下的类别定，不信渲染端传来的 kind（复审 P2-6）。
      const dot = speech.findDot(item.id);
      if (dot) { if (!readDot(dot.id)) return; }
      else if (item.inbox || !confirmReminders([{ id: String(item.id || ''), kind: (opened.get(String(item.id || '')) || {}).kind || '' }])) return;
      openNoticeItem(dot || item);
      if (dot) evaluate();
    },
    // 鼠标停在通知卡片上暂停倒计时；点卡片上的 × 收进小圆点。
    'hub-pet:hold': (event, on) => { if (fromPet(event) && speech.hold(on === true)) evaluate(); },
    'hub-pet:reply': (event, payload) => { if (fromPet(event) && payload) reply(payload.id, String(payload.choice || '')); },
    // 2026-12-05：面板里单条「×」、「全部已读」；卡片「另有 N 个 ›」「10 分钟后」。
    'hub-pet:dot-read': (event, id) => { if (fromPet(event) && readDot(String(id || '').slice(0, 160))) evaluate(); },
    'hub-pet:dot-read-all': (event, ids) => { if (fromPet(event) && Array.isArray(ids) && readAllDots(ids.slice(0, 200))) evaluate(); },
    'hub-pet:card-more': (event, id) => { if (fromPet(event)) cardMore(id); },
    'hub-pet:card-later': (event, id) => { if (fromPet(event)) cardLater(id); },
    'hub-pet:card-approve': (event, req) => { if (fromPet(event)) cardApprove(String((req && req.id) || '').slice(0, 160), String((req && req.action) || '')); },
    'hub-pet:dismiss': (event) => {
      if (!fromPet(event)) return;
      const item = speech.takeCurrent();
      if (item) { if (!item.ack) speech.toDot(item); evaluate(); }
    },
    // 桌宠头顶的「问助理」输入框：交给助理，答完由助理发通知回来（kind answer），桌宠举卡片说。
    'hub-pet:ask': (event, payload) => {
      if (!fromPet(event)) return;
      const text = String(payload && payload.text || '').trim().slice(0, 2000);
      const reply = r => send('hub-pet:ask-result', r);
      if (!text) { reply({ ok: false, error: '先写一句要问的' }); return; }
      if (payload.meeting === true) {
        try { if (!meetFlow) throw new Error('现在没有在录的会议'); meetFlow.ask(text); reply({ ok: true }); } catch (error) { reply({ ok: false, error: String(error?.message || error).slice(0, 160) }); }
        return;
      }
      if (typeof askAssistant !== 'function') { reply({ ok: false, error: '这个版本没有接入助理，暂时不能从桌宠提问。' }); return; }
      Promise.resolve().then(() => askAssistant(text, { enableAssistant: payload?.enableAssistant === true })).then(() => { reply({ ok: true }); evaluate(); },
        error => reply({ ok: false, enableAssistant: error?.code === 'ASSISTANT_DISABLED', error: String(error && error.message || error).slice(0, 160) }));
    },
    'hub-pet:meet': (event, p) => { if (fromPet(event) && p && meetFlow) { meetFlow.act(String(p.action || ''), String(p.value || '')); evaluate(); } },
    'hub-pet:meeting-result': (event, r) => { if (fromMain(event) && r && meetFlow) meetFlow.result(r); },
    'hub-pet:ask-close': (event) => { if (fromPet(event)) { askOpen = false; setIgnore(true); evaluate(); } },
    // 详情面板开/关（Issue #32）：开着时「只在提醒时出现」不躲，关了再倒数。
    'hub-pet:panel-open': (event, on) => {
      if (!fromPet(event)) return;
      panelOpen = on === true;
      if (!panelOpen) panelDotIds = null;
      evaluate();
    },
    'hub-pet:inbox-expand': event => {
      if (!fromPet(event)) return;
      if (!panelOpen || !panelDotIds?.length || !canShowInbox() || !inboxItems().length) {
        send('hub-pet:inbox-status', inboxInterrupted() ? 'blocked' : 'closed');
        return;
      }
      try { inboxCard.open(); } catch (error) {
        inboxCard.close();
        logger.warn?.('[hub-pet] inbox window failed:', error?.message);
        send('hub-pet:inbox-status', 'error');
      }
      evaluate();
    },
    'hub-pet:inbox-collapse': event => { if (fromPet(event)) inboxCard.close(); },
    // r27f：悬停快捷钮（问 / 信 / 摸）；渲染端的系统偏好（减少动态效果时不走动）。
    'hub-pet:quick': (event, type) => { if (fromPet(event)) { quick(String(type || '')); evaluate(); } },
    'hub-pet:prefs': (event, prefs) => { if (fromPet(event) && prefs && typeof prefs === 'object') { rendererPrefs = { reducedMotion: prefs.reducedMotion === true }; if (excursion) guardExcursion(); } },
    // 点会话状态灯：直达那个会话；答完、出错的灯随即熄掉。
    'hub-pet:open-session': (event, id) => { if (fromPet(event)) openSession(id); },
    'hub-pet:signal': (event, patch) => { if (fromMain(event)) setSignal(patch); },
    'hub-pet:session-seen': (event, id) => { if (fromMain(event)) sessionSeen(String(id || '').slice(0, 160)); },
    // 渲染端量出的身体透明边（比例）。只认 0–0.45 的数，防止一张奇怪的图把限位算坏；量的是别的形象（刚换过）就不认。
    // 量出来就记进 hub-pet.json，下次启动直接用。
    'hub-pet:body-box': (event, box) => {
      if (!fromPet(event) || !box) return;
      const role = currentRole();
      if (typeof box.role === 'string' && box.role && box.role !== role) return;
      const next = parseBox(box);
      if (!next) return;
      boxRole = role;
      applyBodyBox(next, JSON.stringify(cachedBox(role)) !== JSON.stringify(next) ? { bodyBoxes: { [role]: next } } : {});
    },
  };
  for (const [channel, fn] of Object.entries(handlers)) ipcMain.on(channel, fn);

  // roles：[{ id, name, bundled, installed, available, update, bytes, preview, previewMain }]，「换形象」只列 installed 的。
  function roleList() { return roles.listRoles(); }
  function publicSettings() {
    const { bodyBoxes: _boxes, talkRecent: _recent, recapDate: _rd, recapCounts: _rc, ...s } = settings.get();
    const t = clock();
    return { available, settings: { ...s, role: currentRole() }, roles: roleList(), modes: MODES.map(id => ({ id, label: MODE_LABELS[id] })),
      quietHour: s.quietUntil > t, silentToday: s.silentDate === localDateKey(t), running: alive() };
  }
  ipcMain.handle('hub-pet:get-settings', (event) => (fromMain(event) ? publicSettings() : null));
  // 写盘失败时带上 saveError（{ code, message }），设置页据此在开关旁说「没存上」；拖滑块的 live 不写盘，不带。
  ipcMain.handle('hub-pet:set-settings', (event, patch) => {
    if (!fromMain(event)) return null;
    setSettings(patch);
    const saveError = patch && patch.live === true ? null : settings.lastSaveError();
    // 形象没装上时 setSettings 不换（换了也画不出来）；告诉调用方原因，不当成保存成功。
    const want = patch && typeof patch.role === 'string' ? patch.role : '';
    const roleMissing = want && !roles.installed(want) ? { id: want, name: (ROLES.find(r => r.id === want) || {}).name || want } : null;
    return { ...publicSettings(), ...(saveError ? { saveError } : {}), ...(roleMissing ? { roleMissing } : {}) };
  });
  // 形象下载：只在用户点「下载 / 检查新形象」时联网；进度经 hub-pet:roles-state 推给主窗口。
  ipcMain.handle('hub-pet:roles', (event) => (fromMain(event) ? roles.snapshot() : null));
  ipcMain.handle('hub-pet:roles-check', (event) => (fromMain(event) ? roles.check() : null));
  ipcMain.handle('hub-pet:role-download', async (event, id) => {
    if (!fromMain(event)) return null;
    const snap = await roles.download(String(id || ''));
    lastSent = '';
    evaluate();
    return snap;
  });
  if (debug) {
    ipcMain.handle('hub-pet:debug', (event, req = {}) => {
      if (!fromMain(event)) return null;
      if (req.op === 'notice') return noticeBus?.publish(req.notice) || false;
      if (req.op === 'notify') return notify(req.payload || {});
      if (req.op === 'click') { handleClick(req.target || 'bubble', req.zone); return true; }
      if (req.op === 'menu-state') return menuState();
      if (req.op === 'meet') { if (!meetFlow) return null;
        if ('forceShield' in req) { shieldForced = typeof req.forceShield === 'boolean' ? req.forceShield : null; shieldOn = true; shield(); return true; } if (req.act) meetFlow.act(req.act, req.value); shield(); evaluate(); return { state: meetFlow.state(), debug: meetFlow._debug(), shield: shieldOn }; }
      if (req.op === 'menu-act') { menuAct(req.act || {}); return true; }
      if (req.op === 'ask-open') { openAsk(); return true; }
      if (req.op === 'signal') { setSignal(req.patch || {}); return true; }
      if (req.op === 'push') { onNotice(req.notice); return true; }   // 隔离测试：新版本、硬盘等不走提醒总线的通知
      if (req.op === 'update') return announceUpdate(req.version);
      if (req.op === 'open-session') return openSession(req.id);
      if (req.op === 'celebrate') return celebrate(req.payload || {});
      if (req.op === 'pet') return petted();
      // 截图与端到端用：直接说某个情境的一句（不走时段判断），或点气泡下的回应按钮。
      if (req.op === 'talk') {
        const s0 = settings.get();
        const line = pickLine(String(req.ctx || 'greet'), { now: clock(), name: s0.petName, prefs: s0.talkPrefs, recent: s0.talkRecent, rng: () => 0.5 });
        if (!line) return null;
        speech.push({ id: 'chatter-dbg-' + now(), kind: 'chatter', title: line.text, chips: line.chips, named: line.named, talk: { line: line.id, type: line.type, ctx: line.ctx } });
        evaluate();
        return line;
      }
      if (req.op === 'reply') return reply(speech.current && speech.current.id, String(req.choice || ''));
      if (req.op === 'disk-check') return diskWatch ? diskWatch.check() : [];
      if (req.op === 'override') {
        for (const k of ['mic', 'idleSec', 'sysLocked', 'busy', 'fullscreen', 'nowShift', 'running', 'meeting', 'sessions', 'known', 'edge', 'waiting', 'hubFocused']) if (k in req) overrides[k] = req[k];
        // r27f：前台窗口（DIP，{ kind:'win', rect } / { kind:'desk' } / null）；传 'real' 改回真实读数。
        if ('virtual' in req) { overrides.virtual = req.virtual === true; if (overrides.virtual && alive()) place(initialPosition()); }
        if ('foreground' in req) { if (req.foreground === 'real') delete overrides.foreground; else overrides.foreground = req.foreground; }
        if ('fullscreen' in req) setScreenFull(req.fullscreen === true);
        evaluate();
        return true;
      }
      if (req.op === 'idle-state') return { locked: screenLocked, away: idleAway, hover: hoverTimer ? hoverMs : 0, topWatch: !!topTimer };
      if (req.op === 'state') return { lastSent: lastSent ? JSON.parse(lastSent) : null, bounds: alive() ? winBounds() : null, area: alive() ? areaAt(currentPos()) : null, bodyBox: { ...bodyBox }, inset: inset(), edge: edgeCut(), scale: scaleNow(), dock, savedPosition: settings.get().position, savedDetached, visible: alive() && win.isVisible(), petPid: alive() ? win.webContents.getOSProcessId() : null, fullscreenWatch: fsWatch.isRunning(), lastRelease, autoRole: { ...autoRole }, role: settings.get().role,
        excursion: excursion ? { home: excursion.home, phase: excursion.phase, sit: excursion.plan && excursion.plan.sit } : null, lastWalk, walkScheduled: !!walkTimer, near: nearKey, clickMode: settings.get().clickMode, clickHinted: settings.get().clickHinted, dblClick: settings.get().dblClick, todoCard: todoCard.debug(), top: { want: wantTop(), on: alive() && !!win.isAlwaysOnTop?.(), visible: alive() && win.isVisible(), watching: !!topTimer, blocked: topBlocked(), error: topError }, askOpen, panelOpen, hiddenByMode, drag: drag ? { target: drag.target, moved: drag.moved, hug: drag.hug, start: drag.start } : null, moving: !!moveTimer };
      if (req.op === 'metrics') {
        const pid = alive() ? win.webContents.getOSProcessId() : null;
        return (app?.getAppMetrics?.() || []).filter(m => m.pid === pid || m.type === 'GPU').map(m => ({ pid: m.pid, type: m.type, cpu: m.cpu && m.cpu.percentCPUUsage }));
      }
      // rnd（隔离测试）：固定随机数，0.1 ≈ 能坐就坐到窗口边上、0.9 ≈ 随便踱几步
      if (req.op === 'walk') return walkTick(true, Number.isFinite(req.rnd) ? () => req.rnd : null);
      if (req.op === 'walk-home') { walkHome(); return true; }
      if (req.op === 'quick') return quick(String(req.type || ''));
      if (req.op === 'foreground') return { raw: fsWatch.foreground(), dip: foregroundDip() };
      if (req.op === 'press') { onPress(req.target, req.zone); return true; }
      if (req.op === 'release') { onRelease(); return true; }
      if (req.op === 'move') { if (alive()) place(req.pos); return true; }
      if (req.op === 'cursor') { overrides.cursor = req.pos || null; return true; }
      if (req.op === 'hide') { if (alive()) win.hide(); return true; }
      if (req.op === 'show') { if (alive()) win.showInactive(); return true; }
      return null;
    });
  }

  function setSignal(patch = {}) {
    if (typeof patch.quotaLow === 'boolean' || patch.quotaLow === null) signals = { ...signals, quotaLow: patch.quotaLow };
    evaluate();
  }

  // 换形象的两个入口（设置页 setSettings、右键菜单 menuAct）共用：形象真变了才通知（#2785）。
  function updateSettings(patch, opts) {
    const prevRole = settings.get().role;
    settings.update(patch, opts);
    const role = settings.get().role;
    if ('role' in patch && role !== prevRole) { try { onRoleChange?.(role); } catch (_) {} }
  }
  function setSettings(patch = {}) {
    // live：设置页正在拖大小滑块。只改内存、实时挪窗口，停下 300ms（或松手发来不带 live 的最后一次）再写一次盘（2026-10-18 审核：
    // 原来每 60ms 一次、每次写两遍盘）。
    const live = patch.live === true;
    const clean = {};
    if (typeof patch.enabled === 'boolean') clean.enabled = patch.enabled;
    if (typeof patch.role === 'string' && roles.installed(patch.role)) clean.role = patch.role;
    if (MODE_SET.has(patch.mode)) clean.mode = patch.mode;
    if (typeof patch.peekOnFullscreen === 'boolean') clean.peekOnFullscreen = patch.peekOnFullscreen;
    if (patch.fullscreenStyle === 'hide' || patch.fullscreenStyle === 'peek') clean.fullscreenStyle = patch.fullscreenStyle;
    if (NOTIFY_MODES.includes(patch.notifyMode)) clean.notifyMode = patch.notifyMode;
    if (typeof patch.notifyMinor === 'boolean') clean.notifyMinor = patch.notifyMinor;
    if (typeof patch.followSessions === 'boolean') clean.followSessions = patch.followSessions;
    if (typeof patch.showGrowth === 'boolean') clean.showGrowth = patch.showGrowth;
    if (typeof patch.clickPlay === 'boolean') clean.clickMode = patch.clickPlay ? 'play' : 'open';
    if (CLICK_MODES.includes(patch.clickMode)) clean.clickMode = patch.clickMode;
    if (DBL_MODES.includes(patch.dblClick)) clean.dblClick = patch.dblClick;
    if (typeof patch.dblTodo === 'boolean') clean.dblClick = patch.dblTodo ? 'todo' : 'assistant';
    if (typeof patch.walk === 'boolean') clean.walk = patch.walk;
    if (SHOW_MODES.includes(patch.showMode)) clean.showMode = patch.showMode;
    if (typeof patch.alwaysTop === 'boolean') clean.alwaysTop = patch.alwaysTop;
    if (typeof patch.soundTouch === 'boolean') clean.soundTouch = patch.soundTouch;
    if (typeof patch.soundAlert === 'boolean') clean.soundAlert = patch.soundAlert;
    if (SOUND_VOLUMES.includes(patch.soundVolume)) clean.soundVolume = patch.soundVolume;
    if (typeof patch.meetAsk === 'boolean') clean.meetAsk = patch.meetAsk;
    if (typeof patch.meetMic === 'boolean') clean.meetMic = patch.meetMic;
    if (MEET_TALKS.includes(patch.meetTalk)) clean.meetTalk = patch.meetTalk;
    const t = clock();
    if (typeof patch.quietHour === 'boolean') clean.quietUntil = patch.quietHour ? t + 3600000 : 0;
    if (typeof patch.focus === 'boolean') clean.focusUntil = patch.focus ? t + FOCUS_MS : 0;
    if (typeof patch.silentToday === 'boolean') clean.silentDate = patch.silentToday ? localDateKey(t) : '';
    // 「回到当前屏右下角」（2026-12-11，多屏时回到鼠标所在的那块屏，以前总回主屏）：同时取消贴边收起。
    const reset = patch.resetPosition === true;
    if (reset) {
      let display = null;
      try { display = displayFor(cursor()); } catch (_) { display = null; }
      clean.position = display && display.id !== screen.getPrimaryDisplay()?.id ? defaultPosition(geom(), display) : null;
      clean.tuck = null;
      tuckOut = false; tuckHoverAt = tuckLeaveAt = 0;
    }
    // 起名（2026-11-17 r27g）：空串＝不起名；「忘掉我的回应」清空回应偏好和说过的句子。
    let renamed = '';
    if (typeof patch.petName === 'string') { clean.petName = cleanName(patch.petName); if (clean.petName && clean.petName !== settings.get().petName) renamed = clean.petName; }
    if (patch.resetTalk === true) { clean.talkPrefs = normalizePrefs(null); clean.talkRecent = []; }
    const scale = parseScale(patch.scale);
    const g0 = geom();
    if (scale != null && scale !== scaleNow()) {
      clean.scale = scale;
      // 存的位置按脚换算（窗口开没开都换算；没存过位置的照旧用默认位置，不写）。
      const saved = settings.get().position;
      if (saved && !('position' in clean)) clean.position = convertSaved(saved, g0, geom(scale));
    }
    const prevShow = settings.get().showMode;
    updateSettings(clean, { persist: !live });
    if ('showMode' in clean) hintNoticeMode(prevShow);
    if (reset || clean.position === null) savedDetached = false;
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (live && settings.isDirty()) {
      // 滚轮调大小时由渲染端停手 600ms 后发最后一次来写盘；这里只留一个兜底（渲染端没发来时 1.5 秒后也写上）。
      flushTimer = setTimeout(() => { flushTimer = null; settings.flush(); }, patch.wheel === true ? 1500 : 300);
      flushTimer.unref?.();
    }
    if ('scale' in clean && excursion) abortExcursion({ snapHome: true });
    if ((reset || clean.position === null) && excursion) abortExcursion();
    // 关掉走动：和安静档一样，由 evaluate 里的 guardExcursion 当场停下放回原处。
    if ('scale' in clean) refitWindow(g0);
    if ('peekOnFullscreen' in clean) setFullscreen(screenFull && clean.peekOnFullscreen);
    if ('alwaysTop' in clean) topChanged();
    if ((reset || clean.position === null) && alive() && !drag) {
      // 「回到当前屏右下角」：滑过去。
      const to = initialPosition();
      animateTo([{ from: currentPos(), to, durationMs: 420 }], () => {
        dock = dockOf({ position: to, ...restCtx(to) });
        send('hub-pet:motion', { phase: 'land', impact: 0.3 }); lastSent = ''; evaluate();
      });
    }
    if (renamed && alive()) speech.push({ id: 'ack-name-' + now() + '-' + (++ackSeq), kind: 'chatter', title: '好，以后我就叫「' + renamed + '」了。', ack: true, ms: 3500 });
    if ('enabled' in clean) { if (clean.enabled) start(); else stop(); }
    else evaluate();
  }

  // 大小或身体透明边变了，挪窗口（g0 是变之前的几何）：脚的位置不动（窗口底边对齐），窗口按新高度往上长；
  // 原来贴着边的继续贴着，超出屏幕的拉回来；没存过位置的回到新大小下的默认位置；躲边中的按新大小重新躲。
  // 只挪窗口，不写盘：存的位置由调用方按 convertSaved 换算后写。返回是否挪了（挪了就已经 evaluate 过）。
  function refitWindow(g0) {
    if (!alive() || drag) return false;
    stopMove();
    const g1 = geom();
    const base = placedBounds();
    if (fullscreen) {
      if (peekFrom) peekFrom = { x: peekFrom.x, y: peekFrom.y + g0.h - g1.h };
      // 按躲之前的位置认屏（躲着时身体中心可能已经越过本屏边线，按现在的位置会认成隔壁屏）。
      const t = peekTarget(peekFrom || { x: base.x, y: base.y + base.height - g1.h }, g1);
      peekAt = t.side;
      place(t);
    } else if (!settings.get().position) {
      const pos = defaultPosition(g1);
      place(pos);
      dock = dockOf({ position: pos, ...restCtx(pos, g1) });
    } else {
      const want = { x: base.x, y: base.y + base.height - g1.h };
      const range = rangeFor(want, g1);
      const pos = clampHome({ x: dock === 'left' ? range.minX : dock === 'right' ? range.maxX : want.x, y: want.y }, g1);
      place(pos);
      dock = dockOf({ position: pos, ...restCtx(pos, g1) });
    }
    lastSent = '';
    evaluate();
    return true;
  }
  // 换上新的身体透明边。存过位置、且不是「副屏拔了被拉回来」的，按贴边换算后写盘；没存过位置的不写（2026-10-18 审核）。
  function applyBodyBox(next, extraPatch = {}) {
    const patch = { ...extraPatch };
    const changed = JSON.stringify(next) !== JSON.stringify(bodyBox);
    const g0 = geom();
    if (changed) {
      bodyBox = { ...next };
      const saved = settings.get().position;
      if (saved && !savedDetached) patch.position = convertSaved(saved, g0, geom());
    }
    if (Object.keys(patch).length) settings.update(patch);
    if (changed && !refitWindow(g0)) evaluate();
  }

  // ---------- 记住的形象没装：后台补下载（2026-10-18） ----------
  // 2.1.9 起兔子、柴犬、仓鼠、玄凤改成在线下载。之前选了它们的用户升级后，设置里还记着，但这台电脑上没有图：
  // 启动后在后台用设置页同一条下载路径（多源、字节数 + SHA-256 校验）补装，装好就换上；
  // 下载不成功时，只说一次温和的提示，指到「助理 → 设置 → 桌宠」。每次启动最多试一次，不反复联网。
  let autoRoleTimer = null;
  let autoRole = { phase: 'idle', id: null, error: null };   // 隔离测试读
  function rememberedMissingRole() {
    const want = settings.get().role;
    return want && knownRole(want) && !roles.installed(want) ? want : null;
  }
  async function restoreRememberedRole() {
    const want = rememberedMissingRole();
    if (!want || disposed || autoRole.phase !== 'idle') return autoRole;
    // 用户正在设置页里自己下载，就交给那边，不抢。
    if (roles.snapshot().state.phase === 'downloading') { autoRole = { phase: 'skipped', id: want, error: null }; return autoRole; }
    autoRole = { phase: 'downloading', id: want, error: null };
    logger.info?.(`[hub-pet] remembered role ${want} is not installed; downloading it in the background`);
    let error = null;
    try {
      const snap = await roles.download(want);
      if (!roles.installed(want)) error = (snap && snap.state && snap.state.error) || '下载没成功';
    } catch (e) { error = (e && e.message) || String(e); }
    if (disposed) return autoRole;
    if (!error) {
      autoRole = { phase: 'installed', id: want, error: null };
      lastSent = '';
      evaluate();
      try { sendToRenderer?.('hub-pet:settings-changed', publicSettings()); } catch (_) {}
      return autoRole;
    }
    autoRole = { phase: 'failed', id: want, error: String(error).slice(0, 200) };
    logger.warn?.(`[hub-pet] background download of ${want} failed:`, autoRole.error);
    // 用户这期间自己换了别的形象，就不打扰了。
    if (settings.get().role !== want) return autoRole;
    const name = (ROLES.find(r => r.id === want) || {}).name || '你选的形象';
    onNotice({ id: `pet-role-missing-${want}`, kind: 'pet-role', title: `${name}还没下载下来，先由小猫陪你`,
      text: `新版里${name}改成在线下载了，刚才自动下载没成功。网络好的时候，在「助理 → 设置 → 桌宠」里点「下载」就能换回${name}。` });
    return autoRole;
  }
  // 2026-12-15（公司要求，后台不再从内源下载）：记住的形象没装时不在后台自动下载，先由小猫陪着，
  // 说一声去哪里点「下载」（本次运行只说一次）；用户点了才从内源下。
  function scheduleRoleRestore() {
    if (autoRoleTimer || autoRole.phase !== 'idle') return;
    const want = rememberedMissingRole();
    if (!want) return;
    autoRole = { phase: 'manual', id: want, error: null };
    const name = (ROLES.find(r => r.id === want) || {}).name || '你选的形象';
    try {
      onNotice({ id: `pet-role-missing-${want}`, kind: 'pet-role', title: `${name}还没下载，先由小猫陪你`,
        text: `在「助理 → 设置 → 桌宠」里点「下载」就能换回${name}。` });
    } catch (_) {}
  }

  // ---------- 生命周期 ----------
  function start() {
    if (!enabled() || started) return false;
    started = true;
    // Hub 关着期间专注已经到点：过点很久的悄悄清掉、不补提醒；刚过点（10 分钟内）的留着，由 evaluate 的定时走 focusEnded 提醒一次（v4 复审 P2-1）。
    { const f = Number(settings.get().focusUntil) || 0, t = clock(); if (f && f <= t && !focusDueFresh(f, t)) settings.update({ focusUntil: 0 }); }
    ensureWindow();
    noticeBus?.on?.('notice', onNotice);
    noticeBus?.on?.('reminders-changed', syncReminders);
    syncReminders();
    pollTimer = setInterval(evaluate, POLL_MS);
    if (meetFlow) { meetTimer = setInterval(meetTick, require('../core/hub-pet/meeting-flow').TICK_MS); meetTimer.unref?.(); }
    if (!screenLocked) startHover();   // 开窗口时的第一次巡视可能已按系统状态进了锁屏态
    if (watchFullscreen && overrides.fullscreen == null) fsWatch.start();
    scheduleRoleRestore();
    for (const [ev, fn] of POWER_EVENTS) { try { powerMonitor?.on?.(ev, fn); } catch (_) {} }
    for (const ev of DISPLAY_EVENTS) { try { screen?.on?.(ev, onDisplayChange); } catch (_) {} }
    if (!screenLocked) startTopWatch();
    scheduleWalk(WALK_FIRST);
    if (systemLocked() === true) { lockedScreen = true; applyLock({ quiet: true }); }   // 锁屏期间启动：先歇着，第一次巡视就带上 locked
    // 出来 6 秒后再自我介绍：先让用户看到它，再开口。
    if (!settings.get().introduced) { introTimer = setTimeout(() => { introTimer = null; if (started && alive()) { introduce(); evaluate(); } }, 6000); introTimer.unref?.(); }
    if (diskWatch) { diskWatch.start(); diskFirst = setTimeout(() => { diskFirst = null; void diskWatch.check().catch(() => {}); }, 60000); diskFirst.unref?.(); }
    try { onEnabledChange?.(true); } catch (_) {}
    return true;
  }
  function stop() {
    if (!started) return;
    started = false;
    try { onEnabledChange?.(false); } catch (_) {}
    waitSince.clear();   // 关掉再开：按那时的等待重新计时，不沿用旧的「说过」
    tuckOut = false; tuckHoverAt = tuckLeaveAt = 0;   // 关掉再开：贴边收起从缩着开始（审查 P2-1）
    approveStreak.clear();
    for (const timer of approveTimers) clearTimeout(timer);
    approveTimers.clear();
    if (introTimer) { clearTimeout(introTimer); introTimer = null; }
    abortExcursion();
    for (const [ev, fn] of POWER_EVENTS) { try { powerMonitor?.removeListener?.(ev, fn); } catch (_) {} }
    for (const ev of DISPLAY_EVENTS) { try { screen?.removeListener?.(ev, onDisplayChange); } catch (_) {} }
    stopTopWatch();
    screenLocked = lockedScreen = sleeping = false;
    if (walkTimer) clearTimeout(walkTimer);
    walkTimer = null; askOpen = false; nearKey = '';
    dropAllLater();
    noticeBus?.removeListener?.('notice', onNotice);
    noticeBus?.removeListener?.('reminders-changed', syncReminders);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (meetTimer) clearInterval(meetTimer);
    meetTimer = null; shieldOn = false; meetFlow?.reset();
    stopHover();
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = null;
    if (muteTimer) clearTimeout(muteTimer);
    muteTimer = null; muteDue = null;
    if (focusTimer) clearTimeout(focusTimer);
    focusTimer = null; focusDue = 0; focusNow = false;
    if (autoRoleTimer) clearTimeout(autoRoleTimer);
    autoRoleTimer = null;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    settings.flush();
    stopMove();
    drag = null;
    fsWatch.stop();
    diskWatch?.stop();
    if (diskFirst) clearTimeout(diskFirst);
    diskFirst = null;
    if (outTimer) clearTimeout(outTimer);
    outTimer = null; hiddenByMode = false; outUntil = 0; hadNotice = false; panelOpen = false;
    fullscreen = false;
    screenFull = false;
    foregroundFullscreen = false;
    peekFrom = null;
    inboxCard.close();
    if (alive()) win.destroy();
    win = null;
    placed = null;
    if (menuAlive()) menuWin.destroy();
    menuWin = null; menuReady = false;
    todoCard.close();
    if (owner && !owner.isDestroyed?.()) { try { owner.destroy(); } catch (_) {} }
    owner = null;
    lastSent = '';
  }
  function dispose() {
    if (disposed) return;
    stop();
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    settings.flush();
    meetFlow?.dispose();
    roles.cancel();
    disposed = true;
    for (const [channel, fn] of Object.entries(handlers)) ipcMain.removeListener?.(channel, fn);
    inboxCard.dispose();
    todoCard.dispose();
    ipcMain.removeHandler?.('hub-pet:get-settings');
    ipcMain.removeHandler?.('hub-pet:set-settings');
    for (const ch of ['hub-pet:roles', 'hub-pet:roles-check', 'hub-pet:role-download']) ipcMain.removeHandler?.(ch);
    if (debug) ipcMain.removeHandler?.('hub-pet:debug');
  }

  // 低开销模式切换后立即重发一次状态（没开桌宠或还没启动时什么都不做）。
  function refreshLowOverhead() { if (enabled() && started && alive()) evaluate(); }
  // 广场或后台识别到实时状态变化时，立即刷新桌宠姿态、静音门禁与右键菜单。
  function refreshLiveStatus() { if (enabled() && started && alive()) { evaluate(); sendMenuState(); } }

  return { _todoCard: todoCard, _top: { apply: applyTop, tick: topTick, blocked: topBlocked, watching: () => !!topTimer, pending: () => ({ reTop: !!reTopTimer, restore: !!restoreTimer, delay: restoreDelay }), setScreenFull }, selfLikeChanged, start, stop, dispose, refreshLowOverhead, refreshLiveStatus, setSignal, setSettings, setProfile, celebrate, petted, roleList, notify, routeDesktopNotice, canNotify, sessionSeen, announceUpdate, isActive: () => enabled() && started && alive(), getWindow: () => win, getWindows: () => [win, menuWin, inboxCard.getWindow()].filter(Boolean), getSettings: () => settings.get(), _evaluate: evaluate, _speech: speech, _roles: roles, _reply: reply, _menuAct: menuAct, _menuState: menuState, _chatterTrack: chatterTrack,
    _restoreRememberedRole: restoreRememberedRole, _autoRole: () => ({ ...autoRole }) };
}

module.exports = { BODY, INSET, SCALE_MAX, SCALE_MIN, WIN_H, WIN_W, createHubPetController, softCompositing };
