'use strict';
// 「分身」页（Beta）：左边分身列表，右边待确认、试答、它学到的、运行记录、生效范围、上下文、后端与前缀，每个页签一屏。
// 2026-11-25 阶段 2 第 1 批：首屏自检与就地扫码、5 段状态流水与巡检健康、结构化报错就地修、待确认里的进度与「可能已回答」。
// 2026-11-26 阶段 2 第 3 批：草稿「答错了，这样改」就地纠偏（存本机纠错卡 + 同题重答 + 新旧并排）、回复对象改配 / 不是问我的、群分身转交、「它学到的」页签、反馈附脱敏现场。
// 页面只经 avatar:* 接口读状态和发操作；发送只有「本人点发送」这一条路，收信方由主进程从事项记录里取。

const TEMPLATES = [
  ['watch', '帮我盯消息', '只盯你选的几个重要的群和人，谁在等你、哪条重要，及时提醒。不替你发任何消息。', '选定的群和人 · 只提醒'],
  ['draft', '帮我起草回复', '私聊和群里 @我 的消息先写好草稿，你点了才发。', '私聊和 @我 · 起草'],
  ['qa', '群答疑助手', '学习群里的历史问答，帮你答重复的问题，你确认后发出。', '选定的群 · 起草'],
  ['blank', '空白分身', '从零开始，每一项都由你来定。', '全部自选'],
];
const ACT = { watch: '只看', remind: '提醒', draft: '起草' };
const KINDS = [['pick', '只盯选中的群或人'], ['all', '全部会话'], ['groups', '全部群'], ['dm', '全部私聊']];
const PICK_SIZE = 14;
const LOG = { draft: ['起草', 'w'], remind: ['提醒', 'b'], skip: ['跳过', ''], sent: ['已发送', 'g'], 'auto-sent': ['自动发送', 'r'], 'auto-failed': ['自动没发出', 'w'], answered: ['已有人回', ''], dropped: ['已丢弃', ''], done: ['已处理', ''], recalled: ['已撤回', ''], moved: ['已转走', ''] };
const LOG_FILTER = { all: () => true, you: r => ['draft', 'remind'].includes(r.act), sent: r => ['sent', 'auto-sent', 'recalled'].includes(r.act), skip: r => ['skip', 'answered', 'dropped', 'done', 'moved'].includes(r.act) };
const EFFORT = [['', '默认'], ['low', '低'], ['medium', '中'], ['high', '高'], ['max', '最高']];
const COMMIT_HINT = /今天|明天|今晚|马上|我来|没问题|保证|一定/;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const { findDuplicateNames, looksLikeAccount } = require('../core/company-assistant/identity');
const dupTitleAttr = (name, account, isDup) => (isDup && account && name && name !== account ? ` title="${esc(account)}"` : '');
const cellTitle = (name, account, isDup) => (isDup && account && name && name !== account ? `${name}（${account}）` : (name || ''));
const pad = n => String(n).padStart(2, '0');
function when(at) {
  if (!at) return '';
  const d = new Date(at), now = new Date(), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}
function waited(since, now = Date.now()) {
  const m = Math.max(0, Math.round((now - since) / 60000));
  return m < 60 ? `等了 ${m} 分钟` : m < 1440 ? `等了 ${Math.floor(m / 60)} 小时` : `等了 ${Math.floor(m / 1440)} 天`;
}
// 一页放不下就翻页，不出滚动条。
function paginate(list, page, size) {
  const pages = Math.max(1, Math.ceil(list.length / size)), at = Math.min(Math.max(0, page), pages - 1);
  return { rows: list.slice(at * size, at * size + size), at, pages };
}
// 待确认每页条数（#2256）：按窗口高度估一行约 70 像素，扣掉页头、批量栏和翻页栏；画出来若仍放不下，fitInbox() 再按实测收。
function inboxSize(height) { return Math.min(30, Math.max(3, Math.floor(((Number(height) || 0) - 320) / 70))); }
function scopeText(a) {
  if (a.kind === 'all') return a.atOnly ? '私聊和群里 @我' : '全部会话';
  if (a.kind === 'groups') return a.atOnly ? '群里 @我' : '全部群';
  if (a.kind === 'dm') return '全部私聊';
  if (a.kind === 'dm_pick') {
    const gCnt = (a.targets || []).filter(t => t.type === 'group').length;
    return gCnt ? `全部私聊 + ${gCnt} 个群` : '全部私聊';
  }
  const names = (a.targets || []).map(t => t.name);
  return names.length ? names.slice(0, 2).join('、') + (names.length > 2 ? ` 等 ${names.length} 个` : '') : '还没选目标';
}
function modeText(a) {
  if (a.kind !== 'pick') return ACT[a.action] || '提醒';
  return ACT[['draft', 'remind', 'watch'].find(k => (a.targets || []).some(t => t.action === k))] || ACT[a.action];
}
// 名单很长时只列前几个，免得把卡片挤出一屏。
const namesBrief = (list, n = 5) => `${list.slice(0, n).map(x => x.name).join('、')}${list.length > n ? ` 等 ${list.length} 个` : ''}`;
function scopeSummary(a) {
  if (a.kind !== 'pick') {
    const who = a.only?.length ? `只听 ${a.only.map(x => x.name).join('、')}` : '听所有人';
    const what = { watch: '只记录不打扰', remind: '重要的消息提醒你', draft: '写好草稿等你确认' }[a.action];
    return `在${scopeText(a)}里，${who}，${what}。${a.skip?.length ? `不看：${namesBrief(a.skip)}。` : ''}`;
  }
  if (!a.targets?.length) return '还没有选择目标，这个分身暂时不处理任何消息。';
  return `${a.targets.slice(0, 6).map(t => `${t.name}（${ACT[t.action]}）`).join('、')}${a.targets.length > 6 ? ` 等 ${a.targets.length} 个` : ''}。上级的消息最多起草，所有消息都由你点了才发。`;
}
// 扫码失败的报错：不含中文、或像命令行崩溃输出（Node.js 版本行、调用栈、多行日志）时，主提示换成人话，原文放进折叠的「原始报错」。
const SCAN_HUMAN = '扫码登录没成功，请重新获取二维码或到助理页扫码';
const CRASH_LIKE = /Node\.js v\d|node:internal|^\s*at\s|\bat\s.+:\d+:\d+|Error:|Traceback|\bERR_[A-Z_]+|exit code|[\r\n]/m;
function humanScanError(message) {
  const s = String(message ?? '').trim();
  if (!s) return { head: '', raw: '' };
  if (!/[一-鿿]/.test(s) || CRASH_LIKE.test(s)) return { head: SCAN_HUMAN, raw: s };
  return { head: s, raw: '' };
}
// 试答：题目来源的标签、处理方式的名字、评价三选一。
const TRY_TAG = { group: ['群真实题', 'b'], example: ['示例题', ''], dm: ['私聊 · 需你同意', 'w'] };
const TRY_ACT = { draft: '会起草', remind: '只提醒你', skip: '不用回' };
const VERDICTS = [['like', '像我'], ['unlike', '不像'], ['issue', '有问题']];
const TRY_CONSENT_HINT = '这是私聊消息：先在左边勾选「同意送模型试答」，再点试答。';
// 依据不足：后端标了 lowConfidenceFallback，或把握为 0 且一条依据都没有（与第 1 批待确认同一口径）。
const tryoutLow = r => !!r && (!!r.lowConfidenceFallback || (!(Number(r.confidence) > 0) && !(r.basis || []).length));
// 第 3 批：答错一键就地纠偏。错因六选一；纠错卡只存公司本机该分身目录，默认不外发。
const FIX_REASONS = [['fact', '事实错'], ['tone', '语气不像'], ['should_not_reply', '不该回'], ['too_long', '太长'], ['missing_point', '漏关键点'], ['wrong_target', '回错人']];
const FIX_PH = { should_not_reply: '比如：这类催进度的消息不用回，提醒我就行', wrong_target: '比如：这条是问别人的，我不用回', tone: '比如：说短一点，用「我这边」开头', too_long: '比如：一句话说清结论，细节让他私聊问' };
const FIX_LOCAL = '只存公司本机，默认不外发';
const reasonName = k => (FIX_REASONS.find(r => r[0] === k) || [])[1] || '其他';
// 卡号对用户只显示数字部分（cor-3 → #3）；依据里写到「纠错卡 #…」的地方高亮。
const cardNo = c => String(c?.id ?? '').replace(/^cor-/, '');
const markCards = html => String(html).replace(/(你的)?纠错卡\s*#[\w-]+(\s*v\d+)?/g, m => `<mark class="avx-hit">${m.replace('#cor-', '#')}</mark>`);
// 群分身转交（外部只读转交文件）：只取待处理的，统一成待确认事项的形状；key 前缀 ext| 与本人分身的事项分开。
function externalRows(list, avatars) {
  const fallback = (avatars || []).find(a => a.tpl === 'qa') || (avatars || [])[0];
  return (Array.isArray(list) ? list : []).filter(x => x && x.id && (x.status || 'pending') === 'pending').map(x => ({
    _key: `ext|${x.id}`, id: x.id, external: true, kind: x.kind === 'promise' ? 'promise' : 'draft', avatarId: x.avatarId || fallback?.id || '', avatarName: '群分身',
    who: x.askerName || '群成员', convName: x.convName || '群', group: true, at: Number(x.at) || 0, since: Number(x.at) || 0, text: x.question || '', draft: x.answer || '',
    confidence: Number(x.confidence) || 0, basis: Array.isArray(x.basis) ? x.basis.join('、') : String(x.basis || ''), flags: [], state: 'ready' }));
}
const extTag = r => (r.kind === 'promise' ? '承诺待回收' : `群分身低把握 · 把握 ${r.confidence || 0}`);

const backstage = require('./backstage-jump');
const { createSelfPortrait } = require('./self-portrait');
const { createAvatarS3View } = require('./avatar-page-s3');
const LEGACY_UI_KEY = 'hubh_avatar_ui_legacy';
function createAvatarPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage = () => {}, selectSession = () => {}, legacyUi = undefined }) {
  let page, root, data = null, targets = null, sel = 'all', tab = 'inbox', error = '', busy = '', wiz = null, confirmBox = null, notice = null, imgPreview = null, logFilter = 'all', logPage = 0, logPick = -1, noticeTimer = null;
  let legacyMode = legacyUi === true ? true : legacyUi === false ? false : (() => {
    try { return window?.localStorage?.getItem?.(LEGACY_UI_KEY) === '1'; } catch { return false; }
  })();
  const itemSel = {}, edits = {}, ack = {}, ackNote = {}, rawOpen = {};
  // 待确认翻页与批量（#2256）：inboxPg 按视图记页码；picked 是勾选的事项键（跨页保留）；batch 是正在跑或刚跑完的批量（进度、逐条失败原因）；
  // inboxFit 是按实测收过的每页条数（窗口改大小后重算）。
  const inboxPg = {}, picked = new Set();
  let batch = null, inboxFit = 0, lastProgN = 0;
  // 第 3 批：fixes 按「分身|事项」存就地纠偏的进度（切分身、切页签不丢、不串）；retargetOpen：改配消息的候选列表是否展开；learned：每个分身「它学到的」。
  const fixes = {}, retargetOpen = {}, learned = {};
  const learnOf = id => (learned[id] ||= { loaded: false, loading: false, error: '', cards: [], examplesCount: null, persona: '', memoryLines: null, page: 0, pick: '', busy: '' });
  // 试答（第 2 批）：每个分身各一份，切分身、切页签不丢；personaNote：「从我的发言重新生成」没归纳出来时的说明。
  const tryouts = {}, personaNotes = {};
  const tryOf = id => (tryouts[id] ||= { loaded: false, loading: false, error: '', samples: [], history: [], consent: {}, ask: '', pick: null, running: null, failure: null, lastQ: null, hint: '', verdict: '', note: '', rating: false, rateMsg: '', rateErr: '', seq: 0 });
  // checking：打开页面后的首次自检（含一次自动「重新检查」）还没结束，期间只显示一行平静的「正在检查」，不先报「用不了」。
  // scan：就地扫码弹层；focus：报错条「去账号卡」后要高亮的那一项（几秒后自动淡掉）。
  // selfView：右侧显示「我的画像」（蒸馏自己，2026-11-28）；画像按本人一份，不属于某个分身。
  let selfView = false;
  // 免确认自动回复（默认关）：autoBox 是打开前的风险确认弹层（勾了「我已了解」才能确认）；autoPage 是自动发出记录的页码。
  let autoBox = null, autoPage = 0;
  let checking = false, autoRechecked = false, clockTimer = null, scopePage = 0, focus = null, welinkAuth = null;
  // 群和人的搜索多选（新建向导和范围页共用）：一屏内翻页，不出滚动条。key → { q, page, rows, chosen, op }。
  const pickers = {};
  const isOpen = () => !!page && !page.hidden;
  const avatar = id => data?.avatars?.find(a => a.id === id);
  const cur = () => avatar(sel);
  const keyOf = it => it._key || `${it.avatarId}|${it.id}`;
  const extList = () => externalRows(data?.externalItems, data?.avatars);
  // 外部条目纠正后主进程立刻结案、从 externalItems 移除；新旧对照或重答失败面板还要给用户看，就用发起时的快照留在原位，点「×」才移出。
  const extKept = () => { const live = new Set(extList().map(keyOf)); return Object.entries(fixes).filter(([k, f]) => f.snap?.external && f.mode && f.mode !== 'edit' && !live.has(k)).map(([, f]) => ({ ...f.snap, resolved: true })); };
  const rowOf = key => [...extList(), ...(data?.items || [])].find(r => keyOf(r) === key) || (fixes[key]?.snap?.external ? fixes[key].snap : null);
  async function call(op, payload = {}) {
    const result = await ipcRenderer.invoke('avatar:' + op, payload);
    if (!result || (result.ok === false && !result.needAck && !result.partial && !result.partialRecall)) throw new Error(result?.error || '没有收到结果，请重试');
    return result;
  }
  async function callAny(ops, payload = {}) {
    let last = null;
    for (const op of ops) {
      try { return await call(op, payload); } catch (e) { last = e; if (!/No handler registered/i.test(e?.message || '')) throw e; }
    }
    throw last || new Error('没有收到结果，请重试');
  }
  const RECHECK = ['recheck', 'relogin'];
  let confirmedOwner = '', identityConfirmed = false;
  const ownerOfStatus = st => String(st?.owner || st?.login?.uid || '').trim();
  const accept = next => {
    if (!next || next.available === undefined) return;
    const nextOwner = ownerOfStatus(next);
    const ownerChanged = !!(nextOwner && confirmedOwner && nextOwner !== confirmedOwner);
    data = next;
    identityConfirmed = Boolean(nextOwner);
    if (ownerChanged) {
      confirmedOwner = nextOwner;
      stopTargets();
      targets = null;
      targetsFailed = '';
      targetsNote = '';
      sel = 'all';
      tab = 'inbox';
      wiz = null;
      confirmBox = null;
      autoBox = null;
      for (const k of Object.keys(pickers)) delete pickers[k];
      s3View?.resetForOwner?.(nextOwner);
      portrait.reset(nextOwner);
      if (isOpen() && data?.available) void loadTargets();
      if (isOpen()) {
        let reloadedGroup = false;
        if (!reloadedGroup && (selfView || (!legacyMode && s3View?.state?.subtab === 'portrait'))) {
          void portrait.load();
        }
      }
    } else if (nextOwner && !confirmedOwner) {
      confirmedOwner = nextOwner;
      if (wiz && wiz.owner && wiz.owner !== nextOwner) wiz = null;
      s3View?.syncOwner?.(nextOwner);
      if (portrait.st.loaded && portrait.st.owner && portrait.st.owner !== nextOwner) {
        portrait.reset(nextOwner);
        if (isOpen() && (selfView || (!legacyMode && s3View?.state?.subtab === 'portrait' && s3View?.state?.portraitMode !== 'group'))) void portrait.load();
      }
    }
    if (sel !== 'all' && !avatar(sel)) { sel = 'all'; tab = 'inbox'; }
  };
  const typing = () => { const el = document.activeElement; return !!el && page?.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.type !== 'checkbox'; };
  const pf = () => data?.preflight || null;
  // WeLink 需要人去登录：自检明说过期 / 未连接，或当前失败就是 WeLink 登录过期；旧主进程没有自检时按原因文字判断。
  // 电脑上压根没有 welink-cli：扫码也登不上，先给一键安装（以前只给「就地扫码登录」，扫码弹窗又让人去点页面上不存在的「一键安装」）。
  // 主进程给的 cliMissing 标记为准（auth-keeper 记的 WELINK_MISSING）；老主进程没有这个字段时才按原因文字认。
  const welinkCliMissing = () => {
    const w = pf()?.welink;
    if (w && typeof w.cliMissing === 'boolean') return w.cliMissing;
    return /没找到 welink-cli/.test(`${w?.detail || ''}
${data?.reason || ''}`);
  };
  // 安装进度条的宿主只建一个：整页重画时把它挪进新位置，进度和「已用 X 秒」不被擦掉；页面关掉时退订，再打开时回显最近进度。
  let cliInstall = null, cliInstallOff = null, dlpHost = null;
  function mountCliInstallProgress() {
    if (!cliInstall?.busy || cliInstallOff) return;
    dlpHost ||= document.createElement('div');
    cliInstallOff = require('./download-progress-view').mount(dlpHost, 'welink', { title: '安装 welink-cli', ipcRenderer, replay: true });
  }
  function unmountCliInstallProgress() { if (cliInstallOff) { cliInstallOff(); cliInstallOff = null; } }
  function placeCliInstallProgress() {
    const slot = root?.querySelector('[data-av-dlp]');
    if (slot && dlpHost && cliInstall?.busy) slot.replaceWith(dlpHost);
  }
  async function installWelinkCli() {
    if (cliInstall?.busy) return;
    cliInstall = { busy: true }; error = ''; mountCliInstallProgress(); render();
    let r;
    try { r = await ipcRenderer.invoke('company-assistant:install-cli'); }
    catch (e) { r = { ok: false, error: /No handler registered/i.test(String(e?.message)) ? '这个版本还不能一键安装 welink-cli，请到助理页按安装步骤手动安装' : require('./ipc-error-text').cleanIpcError(e) }; }
    unmountCliInstallProgress();
    if (!r || r.ok === false) { cliInstall = { error: (r && r.error) || '安装没有完成' }; render(); return; }
    cliInstall = null;
    flash(r.already ? '这台电脑已经装了 welink-cli，点「去登录」连接 WeLink' : 'welink-cli 装好了，点「去登录」连接 WeLink');
    await runAny('正在检查', RECHECK);
  }
  async function loadWelinkAuth() {
    try {
      const s = await ipcRenderer.invoke('company-assistant:status');
      if (s && s.auth) {
        const prevState = welinkAuth?.state || '';
        welinkAuth = s.auth;
        if (prevState !== (welinkAuth?.state || '') && isOpen() && !typing()) render();
      }
    } catch { /* 独立单测或旧主进程无此字段时回退到 preflight */ }
  }
  const welinkNeedsLogin = () => {
    const w = pf()?.welink;
    // 只要自检没说在线、也不是正在检查，就稳定给登录入口（过期 / 未连接 / 续期没成功的未知状态都算）。
    if (w) return w.ok !== true && w.state !== 'online' && w.state !== 'checking';
    if (data?.activeFailure?.code === 'welink_expired') return true;
    return !!data && !data.missing && (!data.available ? /登录|WeLink/.test(data.reason || '') : data.login && !data.login.ok);
  };
  // 后台刷新不清掉操作报错（发送失败的提示要留到下一次操作）。
  // 首次打开带 autoCheck（主进程会顺手查一次登录）；若仍显示「没确认登录」，前端再自动点一次「重新检查」，
  // 已登录的新用户不会先看到「分身暂时用不了」（B1：登录恢复时分身页收不到通知，以前只能手点「重新检查」才好）。
  async function load({ soft = false, first = false } = {}) {
    try {
      accept(await call('status', first ? { autoCheck: true } : {}));
      void loadWelinkAuth();
      if (!soft) error = '';
      if (first && !autoRechecked && data && !data.missing && (!data.available || data.login?.ok === false || pf()?.welink?.state === 'checking')) {
        autoRechecked = true; checking = true; render();
        try { accept(await callAny(RECHECK)); } catch (e) { error = e.message; }
      }
      if (data?.available && !(targets?.groups?.length || targets?.people?.length) && !targetsLoading) {
        void loadTargets();
      }
    } catch (e) { error = e.message; } finally { if (first) checking = false; }
    if (!(soft && typing())) render();
  }
  async function runAny(label, ops, payload) {
    busy = label; error = ''; render();
    try { const r = await callAny(ops, payload); accept(r); return r; } catch (e) { error = e.message; return null; } finally { busy = ''; render(); }
  }
  // 失败动作带 avatarId / itemId 时一并传给主进程，只重排那一条失败任务。
  const retryTick = async (extra = {}) => { if (await runAny('正在重试', RECHECK, { retryTick: true, ...extra })) flash('已重新检查并重试巡检'); };
  // 群/人名单：读不到时带原因（没登录、助理还没取到会话、取数出错）；向导或「范围」页开着且还没读到时每 5 秒再读一次，最多 3 分钟。
  // R34（2026-11-24）：读过的名单先显示（主进程按账号缓存，stale = 当天快照还没出来、显示的是上次的），后台继续刷新；
  // 正在读时写「正在读取…」，超时或出错写原因并给「重试」。
  // targetsSeq：每次读取自增，过期的返回（切页签、点重试后旧请求才回来）直接丢掉，不覆盖新状态。
  // targetsNote：用户点「重新读取」后的一行终态（读到几个群、何时读的或失败原因），显示在搜不到提示旁。
  let targetsTimer = null, targetsTries = 0, targetsLoading = false, targetsFailed = '', targetsSeq = 0, targetsNote = '';
  const stopTargets = () => { clearTimeout(targetsTimer); targetsTimer = null; targetsSeq++; targetsLoading = false; };
  const TARGETS_TIMEOUT_MS = 20000;
  async function loadTargets(retry = false, { force = false } = {}) {
    clearTimeout(targetsTimer); targetsTimer = null;
    const seq = ++targetsSeq;
    const reqOwner = confirmedOwner;
    if (!retry) targetsTries = 0;
    if (force) targetsNote = '';
    targetsLoading = true;
    if (!retry) render();
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`读取超时（${TARGETS_TIMEOUT_MS / 1000} 秒没有结果）`)), TARGETS_TIMEOUT_MS); });
      const next = await Promise.race([call('targets', force ? { force: true } : {}), timeout]);
      const resOwner = String(next?.owner || '').trim();
      if (seq !== targetsSeq) return;
      if (confirmedOwner && ((reqOwner && reqOwner !== confirmedOwner) || (resOwner && resOwner !== confirmedOwner))) return;
      targets = next; targetsFailed = '';
      if (force && next?.refreshError) targetsNote = `重新读取没成功：${next.refreshError}；先显示已有的 ${(next?.groups || []).length} 个群`;
      else if (force) targetsNote = `已重新读取（${hhmm(Date.now())}），共 ${(next?.groups || []).length} 个群${next?.stale && next?.reasonKind && next.reasonKind !== 'waiting' ? `；WeLink 没读成：${next.reason}` : ''}`;
    } catch (e) {
      if (seq !== targetsSeq) return;
      if (confirmedOwner && reqOwner && reqOwner !== confirmedOwner) return;
      targetsFailed = e.message || '读群列表出错';
      if (force) targetsNote = `重新读取没成功：${targetsFailed}`;
      targets = { groups: targets?.groups || [], people: targets?.people || [], ready: !!(targets?.groups?.length || targets?.people?.length), stale: !!targets?.groups?.length || !!targets?.people?.length, at: targets?.at || 0, reason: targetsFailed, ...(confirmedOwner ? { owner: confirmedOwner } : {}) };
    } finally { clearTimeout(timer); if (seq === targetsSeq) targetsLoading = false; }
    if (!page || page.hidden) return;
    // 首屏打开时若 loadTargets 比 checkIdentity 先到主进程而拿到 ready:false，此刻身份已确认则立即补读一次，不让新用户空等 5 秒。
    if (data?.available && targets?.ready === false && !(targets?.groups?.length || targets?.people?.length) && targetsTries === 0) {
      targetsTries = 1;
      void loadTargets(true);
      return;
    }
    render();
    const s3NeedsTargets = !legacyMode && (!data?.avatars?.length || s3View.state.initOpen || ['scope', 'ctx'].includes(s3View.state.subtab));
    const waiting = !!page && !page.hidden && (s3NeedsTargets || wiz?.step === 2 || ['scope', 'ctx', 'auto'].includes(tab)) && (!(targets?.groups || []).length || targets?.stale);
    if (waiting && targetsTries < 36) { targetsTries++; targetsTimer = setTimeout(() => void loadTargets(true), 5000); }
  }
  const noGroupsText = () => (targetsFailed ? `没读到群：${targetsFailed}` : targets?.reason ? targets.reason : targets ? '还没读到群，正在自动刷新' : '正在读取…') + (targetsTries >= 36 ? '（3 分钟还没读到：到左侧「助理」页看 WeLink 是否在更新）' : '');
  const hhmm = at => { const d = new Date(at); return Number.isFinite(d.getTime()) && at ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '上次'; };
  // 名单上方的一行状态：正在读取 / 先显示上次的、后台刷新中 / 没读到的原因 + 重试。
  function targetsBar() {
    const retry = targetsLoading ? '' : '<button class="avx-btn s" data-av="targets-retry">重试</button>';
    if (!targets && targetsLoading) return '<p class="avx-m">正在读取…</p>';
    // 主进程带回的原因只要不是「还在等助理取数」（没登录、读出错）就照实写；轮询 3 分钟停了也说清楚，不再一直写「正在后台刷新」。
    const failed = targetsFailed || (targets?.stale && targets.reasonKind && targets.reasonKind !== 'waiting' ? targets.reason : '');
    if (targets?.stale) return `<p class="avx-m">先显示 ${esc(hhmm(targets.at))} 读到的名单，${failed ? `刷新没成功：${esc(failed)}` : !targetsLoading && !targetsTimer && targetsTries >= 36 ? '3 分钟还没刷新出来：到左侧「助理」页看 WeLink 是否在更新' : '正在后台刷新'}${targetsLoading ? '…' : ''} ${retry}</p>`;
    if (!(targets?.groups || []).length && !(targets?.people || []).length && (targetsFailed || targets?.reason)) return `<p class="avx-m">${esc(noGroupsText())} ${retry}</p>`;
    return '';
  }
  async function run(label, op, payload, done = '') {
    busy = label; error = ''; render();
    try {
      const r = await call(op, payload);
      accept(r);
      if (done) flash(done, null, { deferRender: true });
      return r;
    } catch (e) { error = e.message; return null; } finally { busy = ''; render(); }
  }
  const save = (patch, done = '') => run('正在保存', 'update', { avatarId: sel, patch }, done);
  async function setGateway(choice, done = '') {
    busy = '正在保存'; error = ''; render();
    try {
      const r = await ipcRenderer.invoke('feature-agents:set', { feature: 'avatar', choice });
      if (!r || r.ok === false) throw new Error(r?.error || '没有保存成功');
      accept(await call('status'));
      if (done) flash(done);
      return true;
    } catch (e) { error = e.message; return false; } finally { busy = ''; render(); }
  }
  const portrait = createSelfPortrait({ ipcRenderer, getOwner: () => confirmedOwner, rerender: () => { if (isOpen() && (selfView || (!legacyMode && s3View?.state?.subtab === 'portrait' && s3View?.state?.portraitMode !== 'group')) && !typing()) render(); }, flash: t => flash(t), confirm: box => { confirmBox = box; render(); } });
  const flash = (text, action = null, { deferRender = false } = {}) => { notice = { text, action }; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { notice = null; if (isOpen() && !typing()) render(); }, action ? 12000 : 4000); noticeTimer.unref?.(); if (!deferRender && isOpen() && !typing()) render(); };
  function setLegacyUi(on) {
    legacyMode = !!on;
    try {
      if (legacyMode) window?.localStorage?.setItem?.(LEGACY_UI_KEY, '1');
      else window?.localStorage?.removeItem?.(LEGACY_UI_KEY);
    } catch { /* ignore */ }
    render();
  }
  const s3View = createAvatarS3View({
    esc, when, paginate,
    getData: () => data, getOwner: () => confirmedOwner, isIdentityConfirmed: () => identityConfirmed, getTargets: () => targets, setTargets: v => { if (v) targets = v; }, getSel: () => sel, setSel: v => { sel = v; }, getCur: () => cur(),
    getBusy: () => busy, getError: () => error, setError: v => { error = v; }, getNotice: () => notice, flash,
    call, run, runAny, save: (patch, done) => save(patch, done), autoSet: (p, d) => autoSet(p, d), loadTargets: (r, o) => loadTargets(r, o),
    openModelPickerInPlace: (a, e) => openModelPickerInPlace(a, e), openWelinkLogin: o => openWelinkLogin(o), installWelinkCli: () => installWelinkCli(),
    welinkCliMissing, welinkNeedsLogin, getCliInstall: () => cliInstall, getChecking: () => checking,
    openSelfView: () => { selfView = true; render(); void portrait.load(); },
    renderSelfPortrait: () => portrait.html({ back: false }),
    loadSelfPortrait: () => { void portrait.load(); },
    openFeedback: () => openFeedback(),
    setLegacyUi,
    openLegacyWizard: () => startWizard(),
    getTryOf: id => tryOf(id), loadTryout: (id, f) => loadTryout(id, f), runTryout: (id, q) => runTryout(id, q), tryAct: (op, b) => tryAct(op, b),
    getLearnOf: id => learnOf(id), loadLearned: (id, f) => loadLearned(id, f), toggleCard: (id, cid) => toggleCard(id, cid),
    getEdits: () => edits, setEdit: (k, v) => { edits[k] = v; }, getAck: () => ack, getAckNote: () => ackNote,
    getFixes: () => fixes, renderFixPanel: (it, k, fx, tx) => fixPanel(it, k, fx, tx),
    confirm: box => { confirmBox = box; render(); },
    pickWorkCwd: r => pickWorkCwd(r), render: () => render(), failureBox: (f, k, s, sid) => failureBox(f, k, s, sid), extList, keyOf,
  });

  function build() {
    if (page) return;
    page = document.createElement('section'); page.id = 'avatar-page'; page.className = 'avatar-page'; page.hidden = true; page.setAttribute('aria-label', '分身');
    page.innerHTML = '<div class="avx-root"></div>'; root = page.firstChild; document.body.append(page);
    page.addEventListener('click', event => {
      const b = event.target?.closest?.('[data-av]');
      let inDistill = selfView;
      if (!legacyMode && !inDistill) {
        const s3Btn = event.target?.closest?.('[data-s3]');
        if (s3Btn && s3Btn.dataset?.s3 && !s3Btn.disabled) { void s3View.onClick(s3Btn, event, root).catch(e => { error = e.message; render(); }); return; }
        void s3View.onClick({ dataset: {} }, event, root);
      }
      if (b && b.dataset?.av && !b.disabled) void act(b, event).catch(e => { error = e.message; render(); });
    });
    page.addEventListener('input', event => {
      if (!legacyMode && s3View.onInput(event.target, event, root)) return;
      onInput(event);
    });
    page.addEventListener('compositionend', event => {
      if (!legacyMode) s3View.onCompositionEnd(event.target, root);
      if (event.target?.dataset?.pickQ) onPickQuery(event.target);
    });
    // 「自己问一句」或主页底部交代框回车直接执行（输入法选词时的回车不算）。
    page.addEventListener('keydown', event => {
      if (!legacyMode) {
        void s3View.onKeyDown(event).then(handled => {
          if (handled) return;
          const t = event.target;
          if (event.key === 'Enter' && !event.isComposing && t?.dataset && 'tryAsk' in t.dataset) {
            event.preventDefault();
            void tryAct('try-ask', t).catch(e => { error = e.message; render(); });
          }
        }).catch(e => { error = e.message; render(); });
        return;
      }
      const t = event.target;
      if (event.key === 'Enter' && !event.isComposing && t?.dataset && 'tryAsk' in t.dataset) { event.preventDefault(); void tryAct('try-ask', t).catch(e => { error = e.message; render(); }); }
    });
    // 「原始报错」展开后，后台刷新重画时保持展开。
    page.addEventListener('toggle', event => { const d = event.target; if (d?.dataset?.raw) rawOpen[d.dataset.raw] = d.open; }, true);
    page.addEventListener('change', event => {
      void (async () => {
        if (!legacyMode && await s3View.onChange(event.target)) return;
        await onChange(event);
      })().catch(e => { error = e.message; render(); });
    });
    window.addEventListener('resize', onResize);
    // 其他全屏页各有各的打开路径，不一定都会来关这一页：看到别的页打开就自己让开。
    if (window.MutationObserver) new window.MutationObserver(() => {
      if (isOpen() && [...document.body.classList].some(c => c !== 'avatar-page-open' && /-page-open$/.test(c))) close();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
  function onResize() { inboxFit = 0; place(); if (isOpen() && !typing()) render(); }
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), toolbar = document.getElementById('app-toolbar');
    const left = rail && rail.getBoundingClientRect().width > 0 ? rail.getBoundingClientRect().right : 0;
    const top = toolbar ? toolbar.getBoundingClientRect().bottom : 0;
    const bodyRect = document.getElementById('app-body')?.getBoundingClientRect();
    const bottom = bodyRect?.height > 0 ? Math.max(0, window.innerHeight - bodyRect.bottom) : 0;
    Object.assign(page.style, { left: `${Math.max(0, left)}px`, top: `${Math.max(0, top)}px`, bottom: `${bottom}px` });
  }

  // ---- 画面 ----
  function renderS3DistillSubview() {
    if (selfView) {
      return { kind: 'self', bar: `<header class="s3-subview-bar" data-s3-subview="self"><button type="button" class="s3-btn sm" data-av="self-back">← 返回数字分身</button><b>我的说话画像（蒸馏自己）</b></header>`, body: portrait.html({ back: false }) };
    }
    return null;
  }
  function render() {
    if (!root) return;
    const keep = {}; root.querySelectorAll('[data-sc]').forEach(e => { keep[e.dataset.sc] = e.scrollTop; });
    if (!legacyMode) {
      const sub = renderS3DistillSubview();
      const modalHtml = (wiz ? wizard() : '') + (confirmBox ? confirmDialog() : '') + (autoBox ? autoDialog() : '') + (imgPreview ? imagePreviewDialog() : '');
      if (sub && !modalHtml) {
        const curBar = root.querySelector?.('.s3-subview-bar'), curBody = root.querySelector?.('[data-s3-subview-body]');
        if (curBar && curBody && curBar.getAttribute?.('data-s3-subview') === sub.kind && root.children?.length === 2) {
          root.__s3LastHtml = '';
          curBody.innerHTML = sub.body;
          root.querySelectorAll('[data-sc]').forEach(e => { if (keep[e.dataset.sc]) e.scrollTop = keep[e.dataset.sc]; });
          placeCliInstallProgress();
          return;
        }
      }
      const nextHtml = (sub ? `${sub.bar}<div class="avx-main" data-s3-subview-body>${sub.body}</div>` : s3View.renderHtml()) + modalHtml;
      if (root.__s3LastHtml === nextHtml) {
        placeCliInstallProgress();
        return;
      }
      root.__s3LastHtml = nextHtml;
      const prevKeep = new Map([...root.querySelectorAll('[data-keep]')].map(e => [e.dataset.keep, e]));
      root.innerHTML = nextHtml;
      root.querySelectorAll('[data-keep]').forEach(e => { const old = prevKeep.get(e.dataset.keep), html = e.outerHTML; if (old && old.__avxHtml === html) e.replaceWith(old); else e.__avxHtml = html; });
      root.querySelectorAll('[data-sc]').forEach(e => { if (keep[e.dataset.sc]) e.scrollTop = keep[e.dataset.sc]; });
      placeCliInstallProgress();
      return;
    }
    root.__s3LastHtml = '';
    const prevKeep = new Map([...root.querySelectorAll('[data-keep]')].map(e => [e.dataset.keep, e]));
    // 页头按钮组内容没变时沿用原来的元素（2026-12-04 实测）：页面刚打开时状态每几百毫秒刷新一次、整页重画，
    // 鼠标按下和松开之间按钮被换成新元素，这一下点击就丢了（点了没反应）。按钮组原样保留，点击不会丢。
    const prevAct = root.querySelector('.avx-head .avx-hact');
    root.innerHTML = head() + banners() + health() + main() + (wiz ? wizard() : '') + (confirmBox ? confirmDialog() : '') + (autoBox ? autoDialog() : '') + (imgPreview ? imagePreviewDialog() : '');
    const nextAct = root.querySelector('.avx-head .avx-hact');
    if (nextAct) { const html = nextAct.outerHTML; if (prevAct && prevAct.__avxHtml === html) nextAct.replaceWith(prevAct); else nextAct.__avxHtml = html; }
    root.querySelectorAll('[data-keep]').forEach(e => { const old = prevKeep.get(e.dataset.keep), html = e.outerHTML; if (old && old.__avxHtml === html) e.replaceWith(old); else e.__avxHtml = html; });
    root.querySelectorAll('[data-sc]').forEach(e => { if (keep[e.dataset.sc]) e.scrollTop = keep[e.dataset.sc]; });
    applyFocus();
    placeCliInstallProgress();
    fitInbox();
  }
  // 顶栏的模型徽标只认自检里「实际生效」的那一项（和 R45 账号卡的 selected 同源）：不可用时写「模型不可用」，不亮绿灯。
  function modelChip() {
    const g = pf()?.agent;
    if (!g) return '';
    // 不可用时点一下就到那个分身的「后端与前缀」模型卡（R53b）：以前是不能点的静态徽标，要自己找原因。
    if (!g.ok) return `<button class="avx-ch r" data-av="fix" data-kind="open_account_card" data-hl="model" data-avatar="${esc(g.avatarId || '')}" title="${esc(g.label)}"><i class="avx-dot r"></i>模型不可用</button>`;
    return `<span class="avx-ch" title="${esc(g.label)}"><i class="avx-dot g"></i>${esc(String(g.label || '模型就绪').slice(0, 28))}</span>`;
  }
  function welinkChip() {
    const w = pf()?.welink;
    if (checking || w?.state === 'checking') return '<span class="avx-ch"><i class="avx-dot"></i>正在检查 WeLink</span>';
    if (welinkCliMissing()) return '<span class="avx-ch w"><i class="avx-dot w"></i>WeLink 没装命令行工具</span>';
    if (!data?.available) return '';
    if (welinkAuth?.state === 'renewing') return '<span class="avx-ch"><i class="avx-dot"></i>WeLink 续期中</span>';
    const ok = w ? w.state === 'online' : data.login.ok;
    return ok ? '<span class="avx-ch g"><i class="avx-dot g"></i>WeLink 已连接</span>' : '<span class="avx-ch w"><i class="avx-dot w"></i>WeLink 要登录</span>';
  }
  function head() {
    const on = data?.avatars?.filter(a => a.state.code === 'on').length || 0, ready = data?.available;
    // 右侧分两组：状态标签组（可收缩，窄窗时省略）在左，按钮组（不收缩）在右；「⚙ Agent」入口由 CSS 排到最左，变宽也不推按钮。
    return `<header class="avx-head"><div class="avx-htitle"><h1>分身</h1><p>替你盯消息、写回复，所有消息都由你点了才发</p></div><div class="avx-right">
      <div class="avx-hstat">${welinkChip()}${ready ? modelChip() : ''}
      ${data?.avatars?.length ? `<span class="avx-ch" title="${on} 个运行中${data.snapAt ? ` · 消息 ${when(data.snapAt)} 更新` : ''}">${on} 个运行中${data.snapAt ? ` · 消息 ${when(data.snapAt)} 更新` : ''}</span>` : ''}</div>
      ${headActions(ready, !!data?.avatars?.length)}</div></header>`;
  }
  // 页头按钮（2026-12-04，实测发现：打开分身页立刻点「蒸馏自己」，会误点到「全部暂停」）：
  // 以前「新建分身」「全部暂停」要等数据回来才出现，出现时把左边的按钮整体往左推，鼠标落点就换成了别的按钮。
  // 现在按钮位置从第一帧起就固定：还没数据时用占位（看不见、点不到、不进 Tab 顺序）把位置先占住；
  // 「全部暂停」放到最右边，和常用按钮之间隔一条分隔线，不和「蒸馏自己」挨着。
  //   只在分身「还没定下来」时占位；定下来后不需要的按钮（0 个分身时的「全部暂停」和分隔线）直接不画，不留空洞和悬空竖线。
  //   去掉按钮只会让左边的按钮往右挪、不会有新按钮挪到鼠标下，所以不会误点。
  function headActions(ready, hasAvatars) {
    // 「还没定下来」：数据没回来，或分身还不可用（正在确认 WeLink 登录、没登录）——这时最终有哪些按钮还不知道，先占位；
    // 实测：页面先拿到「正在确认登录」的状态、几百毫秒后才拿到分身列表，只按「有没有数据」判断，按钮仍会整体左移。
    const loading = !data?.available;
    const slot = (show, html) => show ? html : loading ? html.replace('<button ', '<button disabled aria-hidden="true" tabindex="-1" data-slot-hold="1" ') : '';
    const pause = loading || hasAvatars;
    let gdHeadBtn = '';
    return `<div class="avx-hact">
      <button class="avx-btn" data-av="new-ui" title="切换到新版对话主页风数字分身界面">新版界面</button>
      <button class="avx-btn${selfView ? ' p' : ''}" data-av="self-open" title="把你本人的说话和习性蒸馏成本机画像，可应用到助理、分身、桌宠、社区、PPT">蒸馏自己</button>
      ${gdHeadBtn}
      <button class="avx-btn" data-av="feedback">反馈意见</button>
      ${slot(ready, '<button class="avx-btn p" data-av="new">新建分身</button>')}
      ${pause ? `<span class="avx-hsep${hasAvatars ? '' : ' hold'}" aria-hidden="true"></span>` : ''}
      ${slot(hasAvatars, `<button class="avx-btn ${data?.paused ? 'p' : 'd'}" data-av="pause-all">${data?.paused ? '恢复全部' : '全部暂停'}</button>`)}</div>`;
  }
  // 结构化报错：一句人话 + 紧挨着的修复按钮 + 折叠的原始报错。整页（activeFailure）和单条事项（item.failure）共用。
  const FIX_LABEL = { provider_repair: '改用手动会话在用的供应商', open_account_card: '去账号卡换', open_model_settings: '选择模型与供应商', welink_login: '去登录', retry_tick: '重试巡检', open_account_page: '去账号页登录', pick_trusted_cwd: '选公司代码仓库目录' };
  function failureBox(f, key, slim = false, sessionId = '') {
    if (!f) return '';
    const sev = f.severity === 'warn' ? 'w' : 'r';
    const auto = f.retryable && f.retryAfterMs ? `${Math.max(1, Math.round(f.retryAfterMs / 1000))} 秒后自动重试${f.retryMax ? `（第 ${f.retryAttempt || 1} 次，最多 ${f.retryMax} 次）` : ''}，不用你做什么。` : '';
    const acts = (f.actions || []).map((x, i) => `<button class="avx-btn s ${i ? '' : sev === 'r' ? 'p' : ''}" data-av="fix" data-kind="${esc(x.kind)}" data-hl="${esc(x.highlight || '')}" data-account="${esc(x.payload?.account || '')}" data-payload="${esc(JSON.stringify(x.payload || {}))}">${esc(x.label || FIX_LABEL[x.kind] || '去处理')}</button>`).join('');
    const raw = f.raw ? `<details class="avx-raw" data-raw="${esc(key)}"${rawOpen[key] ? ' open' : ''}><summary>原始报错</summary><pre>${esc(f.raw)}</pre></details>` : '';
    return `<div class="avx-fx ${sev}${slim ? ' slim' : ''}"><div class="avx-line"><span class="avx-fx-t">${esc(f.headline || '遇到问题')}${auto ? ` <small>${esc(auto)}</small>` : ''}</span><span class="avx-fx-a">${acts}${backstage.backstageLinkHtml({ sessionId, from: 'avatar' })}</span></div>${raw}</div>`;
  }
  function banners() {
    const out = [];
    if (error) out.push(`<div class="avx-bn r">${esc(error)}</div>`);
    if (notice) out.push(`<div class="avx-bn b">${esc(notice.text)}${notice.action ? `<button class="avx-btn s" data-av="${notice.action.op}" data-a="${esc(notice.action.a)}" data-i="${esc(notice.action.i)}" data-k="${esc(notice.action.k)}">${esc(notice.action.label)}</button>` : ''}</div>`);
    if (!data?.available) return out.join('');
    if (data.paused) out.push('<div class="avx-bn r"><b>全部分身已暂停。</b>不读取新消息，不起草，也不能发送。已写好的草稿还在。</div>');
    else if (data.activeFailure) out.push(failureBox(data.activeFailure, 'page'));
    else if (welinkNeedsLogin()) out.push(`<div class="avx-bn w"><b>WeLink 要登录。</b>${esc(pf()?.welink?.detail || data.login?.reason || '')}。<button class="avx-btn s p" data-av="scan">去登录</button><button class="avx-btn s" data-av="relogin">重新检查</button></div>`);
    else if (data.readError && !data.health) out.push(`<div class="avx-bn w">${esc(data.readError)}</div>`);
    return out.join('');
  }
  // ---- 巡检健康与 5 段流水 ----
  const STAGES = [['read', '读消息'], ['route', '判断归属'], ['context', '找依据'], ['draft', '生成'], ['confirm', '等你确认']];
  const HEALTH = { ok: ['运行正常', 'g'], degraded: ['部分没读成', 'w'], error: ['巡检出错', 'r'], waiting: ['等 WeLink', 'w'], paused: ['已暂停', ''], off: ['未运行', ''] };
  const span = ms => (!ms ? '' : ms < 1000 ? `${ms} 毫秒` : ms < 60000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60000)} 分钟`);
  function untilText(at) {
    if (!at) return '';
    const s = Math.round((at - Date.now()) / 1000);
    return s <= 0 ? '马上' : s < 60 ? `${s} 秒后` : `${Math.round(s / 60)} 分钟后`;
  }
  function health() {
    if (!data?.available || !data.avatars?.length || data.paused) return '';
    const h = data.health;
    // 旧主进程只有顶层 lastError：至少不再假亮绿灯，把它显示出来并给「重试巡检」。
    if (!h) return data.lastError ? `<div class="avx-bn w"><b>后台巡检出错，新消息可能没人看。</b>${esc(data.lastError)}<button class="avx-btn s" data-av="retry-tick">重试巡检</button></div>` : '';
    const st = HEALTH[h.state] || HEALTH.ok, stages = data.stages || [];
    const pipe = STAGES.map(([k, n]) => {
      const s = stages.find(x => x.key === k) || {}, cls = { ok: 'ok', running: 'run', warn: 'w', error: 'r' }[s.state] || '';
      const sub = s.state === 'running' ? `进行中${s.at ? ` · <span data-since="${s.at}">${span(Date.now() - s.at)}</span>` : ''}` : s.at ? `${when(s.at)}${s.durationMs ? ` · ${span(s.durationMs)}` : ''}` : '—';
      return `<li class="${cls}" title="${esc(s.detail || '')}"><b>${esc(s.label || n)}</b><small>${sub}</small></li>`;
    }).join('');
    const mode = `${h.pollMode === 'lowOverhead' ? '低开销模式' : '正常模式'}：指定群每 ${span(h.hotIntervalMs) || '—'}、全部会话每 ${span(h.wideIntervalMs) || '—'}`;
    const bad = h.state === 'error' || h.state === 'degraded' || h.readFailStreak > 0 || !!h.lastError;
    const dup = ['tick_error', 'read_failed'].includes(data.activeFailure?.code);
    // 有具体原因（报错文字或连续失败次数）才单列一条；整页已有结构化报错时不重复。
    const why = (h.lastError || h.readError || h.readFailStreak > 0) && !dup && !data.activeFailure ? `<div class="avx-bn ${h.state === 'error' ? 'r' : 'w'} slim"><b>${h.readFailStreak ? `巡检连续 ${h.readFailStreak} 次没读成` : '后台巡检出错'}，新消息可能没人看。</b>${esc(h.lastError || h.readError || '')}<button class="avx-btn s" data-av="retry-tick">重试巡检</button></div>` : '';
    const retry = h.retryAfterAt ? ` · ${esc(h.retryReason || '等待重试')}：${untilText(h.retryAfterAt)}` : '';
    return `<div class="avx-hb"><span class="avx-ch ${bad ? (h.state === 'error' ? 'r' : 'w') : st[1]}"><i class="avx-dot ${bad ? (h.state === 'error' ? 'r' : 'w') : st[1]}"></i>${bad && h.state === 'ok' ? '巡检有问题' : st[0]}</span><ol class="avx-pipe">${pipe}</ol>
      <span class="avx-m">最后成功读到消息 ${h.lastReadSuccessAt ? when(h.lastReadSuccessAt) : '还没有'}${h.nextReadAt ? ` · 下次读 ${untilText(h.nextReadAt)}` : ''}${retry}</span><span class="avx-m" title="${esc(mode)}">${esc(mode)}</span></div>${why}`;
  }
  // ---- 首屏自检 ----
  function preflightList() {
    const p = pf();
    if (!p) return '';
    const w = p.welink || {}, g = p.agent || {};
    const wl = welinkCliMissing() ? ['没装命令行工具', 'w']
      : welinkAuth?.state === 'renewing' ? ['续期中', '']
      : w.state === 'online' ? ['已连接', 'g']
      : w.state === 'checking' ? ['正在检查…', '']
      : ['要登录', 'w'];
    const rows = [['WeLink', wl[0] + (w.detail && w.state !== 'online' && w.detail !== wl[0] && !welinkCliMissing() ? `：${w.detail}` : ''), wl[1]],
      ['模型账号', g.ok ? g.label || '已就绪' : `未就绪${g.label ? `：${g.label}` : ''}`, g.ok ? 'g' : 'r'],
      ['群名单', Number.isFinite(p.groupsCount) ? (p.groupsCount ? `已读到 ${p.groupsCount} 个群` : '还没读到群') : '还没读到', p.groupsCount ? 'g' : 'w']];
    // 模型没就绪时，修复按钮就放在这一行旁边（开箱即用：不让用户自己去找设置）。
    const fix = { 模型账号: g.ok ? '' : '<button class="avx-btn s" data-av="fix" data-kind="open_model_settings">去配置模型</button>' };
    return `<div class="avx-pf">${rows.map(([k, v, c]) => `<div><i class="avx-dot ${c}"></i><b>${k}</b><span title="${esc(v)}">${esc(v)}</span>${fix[k] || ''}</div>`).join('')}${p.checkedAt ? `<small>${when(p.checkedAt)} 自检</small>` : ''}</div>`;
  }
  const CAN = '这里创建你自己的提醒 / 起草分身，你点了才发，不会自动发言；群里运营的答疑分身是另一套服务。';
  function main() {
    // 我的画像：有分身时左边照常是分身列表；还没有分身或分身用不了时整屏显示，左上角给返回。
    if (selfView) return `<div class="avx-main">${data?.available && data.avatars?.length ? list() : ''}${portrait.html({ back: !(data?.available && data.avatars?.length) })}</div>`;
    if (!data || (checking && !data.avatars?.length)) return '<div class="avx-empty"><p class="avx-m">正在检查 WeLink 与模型环境…</p></div>';
    if (!data.available) {
      if (data.missing) return `<div class="avx-empty"><h2>分身暂时用不了</h2><p>${esc(data.reason)}</p></div>`;
      if (welinkCliMissing()) {
        const inst = cliInstall?.busy ? '<button class="avx-btn p" disabled>正在安装…</button>' : `<button class="avx-btn p" data-av="install-cli">${cliInstall?.error ? '重试安装' : '一键安装 welink-cli'}</button>`;
        const note = cliInstall?.busy ? '先在本机找一遍已装的（最多约 2 分钟），没有再从公司内部软件源安装，需要连着公司网络。'
          : cliInstall?.error ? `安装没成功：${cliInstall.error}` : '分身靠 WeLink 命令行工具读消息。一键安装装进 Hub 自己的目录，需要连着公司网络；装好后点「去登录」。';
        return `<div class="avx-empty"><h2>WeLink 没装命令行工具</h2><p${cliInstall?.error ? ' role="alert"' : ''}>${esc(note)}</p>${preflightList()}<div data-av-dlp></div><div class="avx-line">${inst}<button class="avx-btn" data-av="relogin"${cliInstall?.busy ? ' disabled' : ''}>重新检查</button></div><p class="avx-m">${CAN}</p></div>`;
      }
      const login = welinkNeedsLogin();
      return `<div class="avx-empty"><h2>${login ? 'WeLink 要登录' : '分身还没准备好'}</h2><p>${esc(login ? 'WeLink 登录在右上角登录面板统一完成，点「去登录」立即获取二维码。' : data.reason)}</p>${preflightList()}<div class="avx-line">${login ? '<button class="avx-btn p" data-av="scan">去登录</button>' : ''}<button class="avx-btn" data-av="relogin">重新检查</button></div><p class="avx-m">${CAN}</p></div>`;
    }
    if (!data.avatars.length) return `<div class="avx-empty"><h2>让第一个分身替你盯消息</h2><p>${pf() ? '下面是刚刚自检的结果；选一个最接近的用途，之后什么都能改。' : '选一个最接近的用途，之后什么都能改。'}</p>${preflightList()}<div class="avx-tpls">${TEMPLATES.map(tplCard).join('')}</div><p class="avx-m">${CAN}</p></div>`;
    return `<div class="avx-main">${list()}${detail()}</div>`;
  }
  const tplCard = ([k, n, d, m]) => `<button class="avx-tpl" data-av="tpl" data-t="${k}"><b>${n}</b><span>${d}</span><small>${m}</small></button>`;
  function list() {
    const total = data.items.length + extList().length;
    let gdListBtn = '';
    let anyDistillView = selfView;
    return `<aside class="avx-list" aria-label="分身列表"><button class="avx-row ${!anyDistillView && sel === 'all' ? 'on' : ''}" data-av="sel" data-id="all"><div class="n"><span>全部待确认</span>${total ? `<b>${total}</b>` : ''}</div><small>所有分身交给你的事</small></button><button class="avx-row ${selfView ? 'on' : ''}" data-av="self-open"><div class="n"><span>我的画像</span></div><small>蒸馏自己：说话、习性、应用到</small></button>${gdListBtn}<hr>
      <div class="avx-rows" data-sc="av">${data.avatars.map(a => `<button class="avx-row ${!anyDistillView && sel === a.id ? 'on' : ''}" data-av="sel" data-id="${esc(a.id)}"><div class="n"><i class="avx-dot ${dotOf(a)}" title="${esc(a.state.text)}"></i><span>${esc(a.name)}</span>${a.pending ? `<b>${a.pending}</b>` : ''}</div><small>${esc(scopeText(a))}</small><small>${esc(modeText(a))} · 今日处理 ${a.stats.model} 条</small></button>`).join('')}</div>
      <p class="avx-foot">每个分身是一个独立会话，在会话栏「助理」页签里也能看到。</p></aside>`;
  }
  const dotOf = a => ({ on: 'g', waiting: 'w', error: 'r', paused: 'r' }[a.state.code] || '');
  function detail() {
    if (sel === 'all') return `<section class="avx-detail"><div class="avx-dh line"><h2>全部待确认</h2><span class="avx-ch">${data.items.length + extList().length} 条</span></div><div class="avx-body">${inbox(null)}</div></section>`;
    const a = cur(), tabs = [['inbox', '待确认'], ['try', '试答'], ['learn', '它学到的'], ['log', '运行记录'], ['scope', '生效范围'], ['auto', '自动回复'], ['ctx', '上下文'], ['back', '后端与前缀']];
    const body = { inbox: () => inbox(a), try: () => tryTab(a), learn: () => learnTab(a), log: () => logs(a), scope: () => scope(a), auto: () => autoTab(a), ctx: () => context(a), back: () => backend(a) }[tab]();
    return `<section class="avx-detail"><div class="avx-dh"><h2>${esc(a.name)}</h2><span class="avx-ch ${{ on: 'g', error: 'r', paused: 'r', waiting: 'w' }[a.state.code] || ''}">${esc(a.state.text)}</span><span class="avx-ch b">${esc(modeText(a))}</span>${a.autoSend?.on && !['paused', 'off'].includes(a.state.code) ? '<span class="avx-ch r" data-auto-on>自动回复中</span>' : ''}
      <div class="avx-right">${a.autoSend?.on ? '<button class="avx-btn s d" data-av="auto-off">关闭自动回复</button>' : ''}${backstage.backstageButtonHtml({ sessionId: a.session?.id || '', from: 'avatar' })}<button class="avx-btn s" data-av="toggle">${a.enabled ? '暂停这个分身' : '恢复'}</button><button class="avx-btn s d" data-av="remove">删除</button></div></div>
      ${a.state.failure ? failureBox(a.state.failure, 'av:' + a.id, true, a.session?.id || '') : a.state.error && !data.activeFailure ? `<div class="avx-bn r slim">${esc(a.state.error)}${backstage.backstageLinkHtml({ sessionId: a.session?.id || '', from: 'avatar' })}${a.state.providerRepair ? a.state.providerRepair.canUseManual ? `<button class="avx-btn s" data-av="repair-provider" data-account="${esc(a.state.providerRepair.account)}">改用手动会话在用的供应商</button>` : '<button class="avx-btn s" data-av="provider-settings">选择模型与供应商</button>' : ''}</div>` : ''}
      <nav class="avx-tabs">${tabs.map(([k, n]) => `<button class="${tab === k ? 'on' : ''}" data-av="tab" data-k="${k}">${n}${k === 'inbox' && a.pending ? `<em>${a.pending}</em>` : ''}</button>`).join('')}</nav><div class="avx-body ${tab === 'log' ? 'col' : ''}">${body}</div></section>`;
  }
  // 正在排队 / 生成 / 重写的事项：点了「让分身重写」以后这里一直有进度，不再闪一句话就没影。
  const STAGE_NAME = { queued: '排队中', read: '读消息', route: '判断归属', context: '找依据', draft: '生成中' };
  function progress(a) {
    const rows = (data.inProgress || []).filter(p => !a || p.avatarId === a.id);
    const dups = findDuplicateNames(rows.filter(p => !p.group && p.account).map(p => [p.account, p.convName]));
    return rows.map(p => `<div class="avx-it prog"><b${dupTitleAttr(p.convName, p.account, !p.group && (p.nameDuplicate || dups.has(p.convName)))}><i class="avx-dot b"></i>${esc(p.convName || '处理中')}<em>已用 <span data-since="${Number(p.since) || 0}">${span(Date.now() - (Number(p.since) || Date.now())) || '0 秒'}</span></em></b><span>${esc(p.question || '')}</span><small>${STAGE_NAME[p.stage] || '处理中'}${p.queuePos ? ` · 前面还有 ${p.queuePos} 条` : ''}</small></div>`).join('');
  }
  function inbox(a) {
    // 群分身转交只在「全部待确认」顶部出现；没有外部条目时这一组完全不画。
    const ext = a ? [] : [...extList(), ...extKept()], own = data.items.filter(i => !a || i.avatarId === a.id), rows = [...ext, ...own], scopeKey = a?.id || 'all', prog = progress(a);
    // 空态给一个醒目的试答入口：新建完不用干等真实消息，先挑几道题看看分身怎么答。「全部」视图只有一个分身时直达它。
    const tryTo = a ? `<button class="avx-btn p" data-av="tab" data-k="try">先试答几道题看看效果</button>` : data.avatars.length === 1 ? `<button class="avx-btn p" data-av="try-go" data-id="${esc(data.avatars[0].id)}">先试答几道题看看效果</button>` : '';
    if (!rows.length) return `<div class="avx-empty"><h2>没有待确认的消息</h2><p>${prog ? '下面这些正在处理，好了会出现在这里；写不出也会说明原因。' : a?.working ? `分身正在处理 ${a.working} 条，好了会出现在这里。` : '新的草稿和提醒会出现在这里。'}</p>${prog ? `<div class="avx-card ls avx-progbox">${prog}</div>` : ''}${tryTo ? `<div class="avx-try-cta">${tryTo}<span class="avx-m">挑近期真实问题或示例题，看分身会怎么答；试答不会发到群里。</span></div>` : ''}</div>`;
    const progN = (data.inProgress || []).filter(p => !a || p.avatarId === a.id).length;
    if (progN !== lastProgN) { lastProgN = progN; inboxFit = 0; }
    const pg = paginate(rows, inboxPg[scopeKey] || 0, pageSizeOf(a)); inboxPg[scopeKey] = pg.at;
    const it = rows.find(r => keyOf(r) === itemSel[scopeKey]) || pg.rows[0] || rows[0]; itemSel[scopeKey] = keyOf(it);
    const dups = findDuplicateNames(own.map(r => [r.account || (!r.group ? r.conv : ''), r.who]));
    const isDupRow = r => Boolean(!r.external && (r.whoDuplicate || dups.has(r.who)));
    const key = keyOf(it), text = edits[key] ?? it.draft ?? '', leader = (it.flags || []).some(f => f === 'leader' || f === 'leader-present'), remind = it.state === 'remind', fx = fixes[key];
    const rowBtn = r => `<button class="avx-it ${keyOf(r) === key ? 'on' : ''}${r.external ? ' ext' : ''}" data-av="item" data-k="${esc(scopeKey)}" data-id="${esc(keyOf(r))}"><b><span${dupTitleAttr(r.who, r.account || (!r.group ? r.conv : ''), isDupRow(r))}>${esc(r.who)}</span>${(r.flags || []).includes('leader') ? '<span class="avx-ch r">上级</span>' : ''}${r.external ? `<span class="avx-ch w">${esc(r.kind === 'promise' ? '承诺待回收' : `把握 ${r.confidence || 0}`)}</span>` : r.failure ? '<span class="avx-ch w">没写成</span>' : r.lowConfidenceFallback ? '<span class="avx-ch w">依据不足</span>' : ''}${r.correctedCardId || r.resolved ? '<span class="avx-ch b">已纠错</span>' : ''}<em>${when(r.at)}</em></b><span>${esc(r.text)}</span><small>${r.external ? esc(r.convName) + ' · 群分身转交' : `${esc(r.avatarName)} · ${r.state === 'remind' ? '提醒' : '起草'}`} · ${waited(r.since || r.at)}</small></button>`;
    // 自己分身的条目可勾选批量处理；群分身转交（ext|）只在本机纠正，不进批量。
    const pickRow = r => r.external ? rowBtn(r) : `<div class="avx-itw${picked.has(keyOf(r)) ? ' pk' : ''}"><input type="checkbox" class="avx-pick" data-ipick="${esc(keyOf(r))}" ${picked.has(keyOf(r)) ? 'checked' : ''} ${batch?.running ? 'disabled' : ''} aria-label="选中这条">${rowBtn(r)}</div>`;
    const pExt = pg.rows.filter(r => r.external), pOwn = pg.rows.filter(r => !r.external);
    const listHtml = pExt.length ? `<div class="avx-grp">群分身转交<em>${ext.length}</em></div>${pExt.map(pickRow).join('')}${pOwn.length || prog ? '<div class="avx-grp">分身待确认</div>' : ''}${prog}${pOwn.map(pickRow).join('')}` : prog + pOwn.map(pickRow).join('');
    const pager = pg.pages > 1 ? `<div class="avx-pager" data-keep="pager"><span class="avx-m">第 ${pg.at + 1} / ${pg.pages} 页，共 ${rows.length} 条</span><button class="avx-btn s" data-av="inbox-page" data-k="${esc(scopeKey)}" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="inbox-page" data-k="${esc(scopeKey)}" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button></div>` : '';
    const head = `<div class="avx-line"><h3${dupTitleAttr(it.who, it.account || (!it.group ? it.conv : ''), isDupRow(it))}>${esc(it.who)}</h3><span class="avx-m">${esc(it.group ? it.convName : '私聊')} · ${when(it.at)} · ${it.external ? '群分身转交' : `来自「${esc(it.avatarName)}」`}</span>${it.external ? `<span class="avx-ch w">${esc(extTag(it))}</span>` : ''}${(it.flags || []).includes('leader') ? '<span class="avx-ch r">回上级</span>' : (it.flags || []).includes('leader-present') ? '<span class="avx-ch r">群里有上级</span>' : ''}${it.external ? '' : it.lowConfidenceFallback ? '<span class="avx-ch w">依据不足，转你处理</span>' : it.confidence ? `<span class="avx-ch">把握 ${it.confidence}</span>` : ''}</div>`;
    const extra = it.external ? '' : `${reassignLine(it, key)}${maybeLine(it)}${failureBox(it.failure, 'it:' + key, true)}`;
    const why = (it.why ? `<p class="avx-m"><b>为什么交给你：</b>${esc(it.why)}</p>` : '') + (it.autoHeld ? `<p class="avx-m"><b>没自动发：</b>${esc(it.autoHeld)}</p>` : '');
    const basis = it.basis ? `<p class="avx-m"><b>依据：</b>${markCards(esc(it.basis))}</p>` : '';
    // 批量进行中右侧单条按钮全部禁用，结束即恢复（不和批量并发处理同一批条目）。
    const lock = busy || batch?.running ? ' disabled' : '', lockNote = batch?.running ? '<span class="avx-m">批量处理进行中，完成后再单独操作</span>' : '';
    let foot;
    if (fx) foot = fixPanel(it, key, fx, text);
    else if (it.external) foot = `${it.draft ? `<label class="avx-lb">群分身在群里的草稿</label><div class="avx-q dim">${esc(it.draft)}</div>` : `<div class="avx-note"><span>${it.kind === 'promise' ? '群分身在群里答应了「确认后再回」，等你给出正确说法。' : '群分身没写出草稿。'}</span></div>`}
      <div class="avx-line act"><button class="avx-btn p" data-av="fix-open" data-key="${esc(key)}">答错了，这样改</button><span class="avx-m">纠正只记在本地，不自动替群分身发群。</span></div>`;
    else if (remind) foot = `<div class="avx-line act"><button class="avx-btn p" data-av="done" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock}>知道了</button><button class="avx-btn" data-av="redraft" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock}>让分身起草一条</button><button class="avx-btn" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock}>不用管</button>${lockNote}</div>`;
    else {
      const atts = Array.isArray(it.attachments) ? it.attachments : [];
      const textLocked = Boolean(it.sendProgress?.textSent);
      const partialRetry = Boolean(it.sendProgress || atts.some(a => a.sent));
      const sendLabel = ack[key] ? '确认发送' : busy === '正在发送' ? (it.sendStep?.label || '正在发送…') : partialRetry ? '仅重试未发附件' : '发送';
      const attBlock = attachmentBlock(it, key, lock);
      foot = `<label class="avx-lb" for="avx-draft">${textLocked ? '文字部分已发出，以下仅重试未发附件' : partialRetry ? '部分附件已发出，以下仅重试未发附件' : '草稿，可以直接改'}</label><textarea id="avx-draft" class="avx-ta" rows="5" data-edit="${esc(key)}"${batch?.running || textLocked ? ` readonly title="${textLocked ? '文字已发出，不可再改' : '批量处理进行中，完成后再改'}"` : ''}>${esc(text)}</textarea>
      ${attBlock}
      <p class="avx-hint" id="avx-risk">${ack[key] ? esc(ackNote[key] || '这句话在向上级应承一件事。确认无误就点「确认发送」。') : leader && COMMIT_HINT.test(text) ? '这句话可能在向上级应承一件事，请确认后再发。' : ''}</p>
      <div class="avx-line act"><button class="avx-btn p" data-av="send" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-key="${esc(key)}"${lock}>${esc(sendLabel)}</button><button class="avx-btn" data-av="att-add" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-key="${esc(key)}"${lock || atts.length >= 5 ? ' disabled' : ''}>添加图片/文件${atts.length ? ` (${atts.length}/5)` : ''}</button>${it.canRecallPartial ? `<button class="avx-btn" data-av="recall" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock}>撤回已发</button>` : ''}<button class="avx-btn fixb" data-av="fix-open" data-key="${esc(key)}"${lock}>答错了，这样改</button><button class="avx-btn" data-av="redraft" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock || partialRetry ? ' disabled' : ''}>让分身重写</button><button class="avx-btn" data-av="remind-only" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock || partialRetry ? ' disabled' : ''}>改成只提醒</button><button class="avx-btn" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}"${lock}>丢弃</button><span class="avx-m">${batch?.running ? '批量处理进行中，完成后再单独操作' : atts.length ? '带附件草稿仅由你确认发送，不走自动回复' : it.prefixed ? `发出时带「🤖【${esc(it.prefix)}】」` : '以你本人名义发出，不带前缀'}</span></div>`;
    }
    return `<div class="avx-split"><div class="avx-card ls" data-sc="il">${batchBar(own, pOwn, scopeKey)}<div class="avx-ilist" data-inbox-rows>${listHtml}</div>${pager}</div>
      <div class="avx-card scroll" data-sc="id">${head}<div class="avx-q">${esc(it.text)}</div>${extra}${fx ? '' : why + basis}${foot}</div></div>`;
  }
  // 每页条数：正在处理的进度行也占列表位置，扣掉它们（最少 3 条）。
  const pageSizeOf = a => Math.max(3, (inboxFit || inboxSize(window.innerHeight)) - (data?.inProgress || []).filter(p => !a || p.avatarId === a.id).length);
  // 批量栏（#2256）：全选本页 + 已选几条 + 「确认发送 / 忽略」；跑的时候原地变进度（发送可停），跑完写成功几条、失败几条和原因，失败的一键重试。
  const BATCH_VERB = { send: ['正在发送', '已发送'], drop: ['正在忽略', '已忽略'] };
  function batchBar(own, pageOwn, scopeKey) {
    if (!own.length) return '';
    if (batch?.running) return `<div class="avx-bbar run" data-keep="bbar-run"><span class="avx-bprog"><i class="avx-dot b"></i>${BATCH_VERB[batch.op][0]} ${batch.at} / ${batch.total}…</span>${batch.op === 'send' && batch.total > 1 ? `<button class="avx-btn s" data-av="batch-stop" ${batch.stop ? 'disabled' : ''}>${batch.stop ? '这条发完就停' : '停止'}</button>` : ''}</div>`;
    const n = own.filter(r => picked.has(keyOf(r))).length, all = pageOwn.length > 0 && pageOwn.every(r => picked.has(keyOf(r)));
    let res = '';
    if (batch && batch.scope === scopeKey) {
      const retry = batch.fails.filter(retryable).length, noDraft = batch.fails.filter(f => f.noDraft).length, other = batch.fails.filter(f => !f.noDraft);
      const why = other.slice(0, 2).map(f => `<li>${esc(f.who || '这条')}：${esc(f.error)}</li>`).join('') + (other.length > 2 ? `<li>等 ${other.length} 条，没成功的还留在列表里</li>` : '') + (noDraft ? `<li>提醒 ${noDraft} 条没有草稿，需单独处理（点开选「知道了」或「不用管」）</li>` : '');
      res = `<div class="avx-bres ${batch.fails.length ? 'w' : 'g'}" data-keep="bres"><b>${BATCH_VERB[batch.op][1]} ${batch.ok} 条${batch.fails.length ? `，${batch.fails.length} 条没成功` : ''}</b>${why ? `<ul>${why}</ul>` : ''}<span class="avx-line">${retry ? `<button class="avx-btn s" data-av="batch-retry">重试没成功的 ${retry} 条</button>` : ''}<button class="avx-btn s" data-av="batch-close">知道了</button></span></div>`;
    }
    return `${res}<div class="avx-bbar" data-keep="bbar"><span class="avx-line"><label class="avx-line"><input type="checkbox" data-ipick-all="${esc(scopeKey)}" ${all ? 'checked' : ''} ${pageOwn.length ? '' : 'disabled title="这一页都是群分身转交，不能批量处理"'}> 全选本页</label><span class="avx-m">${n ? `已选 ${n} 条` : '勾选后可批量处理'}</span></span>
      <span class="avx-line"><button class="avx-btn s p" data-av="batch" data-op="send" ${n && !busy ? '' : 'disabled'}>确认发送</button><button class="avx-btn s" data-av="batch" data-op="drop" ${n && !busy ? '' : 'disabled'}>忽略</button></span></div>`;
  }
  // 「全选本页」：和 inbox() 同样的切页口径，只取本页自己分身的条目。
  function pageRowsOf(scopeKey) {
    const a = scopeKey === 'all' ? null : avatar(scopeKey), ext = a ? [] : [...extList(), ...extKept()], own = (data?.items || []).filter(i => !a || i.avatarId === a.id);
    return paginate([...ext, ...own], inboxPg[scopeKey] || 0, pageSizeOf(a)).rows.filter(r => !r.external).map(keyOf);
  }
  // 当前视图里勾选的、还在待确认里的条目（处理掉的自动不算）。
  function pickedRows() {
    const a = sel === 'all' ? null : cur();
    return (data?.items || []).filter(i => (!a || i.avatarId === a.id) && picked.has(keyOf(i)));
  }
  // 可重试：回上级的应承话（要单条确认）、带附件草稿（要单条预览）、点了停止的、提醒类（没有草稿）都不算。
  const retryable = f => !f.needAck && !f.hasAttachments && !f.stopped && !f.noDraft;
  function attachmentBlock(it, key, lock) {
    const atts = Array.isArray(it.attachments) ? it.attachments : [];
    if (!atts.length && !it.sendProgress) return '';
    const rows = atts.map(att => {
      const thumb = att.previewDataUrl
        ? `<button type="button" class="avx-att-thumb" data-av="att-zoom" data-key="${esc(key)}" data-att="${esc(att.id)}" title="点击放大预览"><img src="${esc(att.previewDataUrl)}" alt="${esc(att.name)}"></button>`
        : `<span class="avx-att-ico" aria-hidden="true">${att.kind === 'image' ? '图' : '文'}</span>`;
      const modeBtn = !att.sent
        ? (att.kind === 'image'
          ? `<button type="button" class="avx-lk" data-av="att-kind" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}" data-kind="file"${lock}>改按文件发</button>`
          : (att.canSwitchToImage ? `<button type="button" class="avx-lk" data-av="att-kind" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}" data-kind="image"${lock}>改按图片发</button>` : ''))
        : '';
      const warn = att.warning ? `<div class="avx-att-warn">${esc(att.warning)}${att.overImageSoftLimit && att.kind === 'image' && !att.sent ? ` <button type="button" class="avx-btn s" data-av="att-kind" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}" data-kind="file"${lock}>改按文件发送</button>` : ''}</div>` : '';
      const err = att.error ? `<div class="avx-att-err">发送失败：${esc(att.error)}</div>` : '';
      return `<div class="avx-att-item${att.sent ? ' sent' : ''}">${thumb}<div class="avx-att-meta"><div class="avx-att-name" title="${esc(att.name)}"><b>${esc(att.name)}</b><span class="avx-ch">${att.kind === 'image' ? '按图片发' : '按文件发'}</span><span class="avx-ch b">${esc(att.originLabel || '本机选择')}</span><span class="avx-m">${esc(att.sizeText || '')}</span>${att.sent ? '<span class="avx-ch g">已发送 ✓</span>' : ''}</div>${warn}${err}<div class="avx-att-acts"><button type="button" class="avx-lk" data-av="att-open" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}">打开所在位置</button>${modeBtn}${att.sent ? '' : `<button type="button" class="avx-lk d" data-av="att-del" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}"${lock}>移除</button>`}</div></div></div>`;
    }).join('');
    const stepLine = it.sendStep?.label ? `<div class="avx-m avx-att-step">${esc(it.sendStep.label)}</div>` : '';
    const partialLine = it.sendProgress?.lastError ? `<div class="avx-att-err">上次发送中断：${esc(it.sendProgress.lastError)}（已发出的部分不会重复发送）</div>` : '';
    return `<div class="avx-att-box" data-att-box><div class="avx-att-list">${rows}</div>${stepLine}${partialLine}<p class="avx-m avx-att-note">图片和文件将先上传到你的 WeLink 云盘个人空间并生成查看链接，与文字分条按序发出。</p></div>`;
  }
  function imagePreviewDialog() {
    if (!imgPreview) return '';
    return `<div class="avx-mask" data-av="att-zoom-close"><div class="avx-modal avx-imgpv" role="dialog" aria-label="图片预览"><div class="avx-line"><h3>${esc(imgPreview.name)}</h3><span class="avx-m">${esc(imgPreview.sizeText || '')}</span><button type="button" class="avx-x big avx-push" data-av="att-zoom-close" aria-label="关闭">×</button></div><div class="avx-imgpv-body"><img src="${esc(imgPreview.src)}" alt="${esc(imgPreview.name)}"></div></div></div>`;
  }
  const batchItem = r => ({ key: keyOf(r), avatarId: r.avatarId, itemId: r.id, who: r.who, ...(edits[keyOf(r)] !== undefined ? { text: String(edits[keyOf(r)]).trim() } : {}) });
  // 忽略一次调用批量接口；发送逐条调用，才能报「正在发送 x / n」，中途能停。每条都有结果，整批必有终态。
  async function runBatch(op, list) {
    if (!list.length || batch?.running) return;
    batch = { op, scope: sel === 'all' ? 'all' : sel, total: list.length, at: 0, ok: 0, fails: [], running: true, stop: false }; error = '';
    const chunks = op === 'send' ? list.map(x => [x]) : [list];
    try {
      for (const chunk of chunks) {
        if (batch.stop) { for (const x of chunk) batch.fails.push({ ...x, stopped: true, error: '你点了停止，没有发' }); continue; }
        batch.at += chunk.length; render();
        try {
          const r = await call('finish-many', { action: op, items: chunk.map(x => ({ avatarId: x.avatarId, itemId: x.itemId, ...(x.text !== undefined ? { text: x.text } : {}) })) });
          accept(r);
          for (const x of chunk) {
            const got = (r.results || []).find(y => y.avatarId === x.avatarId && y.itemId === x.itemId) || { ok: false, error: '没有收到这条的结果，请重试' };
            if (got.ok) { batch.ok += 1; picked.delete(x.key); delete edits[x.key]; delete ack[x.key]; delete ackNote[x.key]; continue; }
            batch.fails.push({ ...x, error: got.error || '没处理成功', needAck: !!got.needAck, noDraft: !!got.noDraft });
            // 回上级的应承话：和单条发送一样，按钮原地变「确认发送」，本人点开看过再发。
            if (got.needAck) { ack[x.key] = true; ackNote[x.key] = got.error || ''; }
          }
        } catch (e) { for (const x of chunk) batch.fails.push({ ...x, error: e.message }); }
      }
    } finally {
      batch.running = false;
      // 全部成功：一句提示就够，不留结果框。
      if (!batch.fails.length) { flash(`${BATCH_VERB[batch.op][1]} ${batch.ok} 条`); batch = null; }
      render();
    }
  }
  // 批量发送的二次确认正文：按收信方汇总「发给谁几条」（超过 5 个收口），再写明混进来的提醒、不在当前页的、回上级的各几条。
  function sendSummary(rows) {
    const to = new Map(), reminds = rows.filter(r => r.state === 'remind').length;
    for (const r of rows) { if (r.state === 'remind') continue; const k = r.group ? r.convName || '群聊' : `${r.who || '对方'}（私聊）`; to.set(k, (to.get(k) || 0) + 1); }
    const list = [...to.entries()], here = new Set(pageRowsOf(sel === 'all' ? 'all' : sel)), away = rows.filter(r => !here.has(keyOf(r))).length;
    const leaders = rows.filter(r => r.state !== 'remind' && (r.flags || []).some(f => f === 'leader' || f === 'leader-present')).length;
    return [list.length ? `将发给：${list.slice(0, 5).map(([k, c]) => `${k}${/）$/.test(k) ? '' : ' '}${c} 条`).join('、')}${list.length > 5 ? ` 等 ${list.length} 个会话` : ''}。` : '选中的都是提醒，没有可发的草稿。',
      reminds ? `其中 ${reminds} 条是提醒，没有草稿，不会发出。` : '', away ? `其中 ${away} 条不在当前页（之前翻页时勾的），请确认也要发。` : '',
      leaders ? `其中 ${leaders} 条是回上级的，带应承语气的不会批量发出，留给你单独确认。` : ''].join('');
  }
  function startBatch(op) {
    const rows = pickedRows(), list = rows.map(batchItem), n = list.length, sendable = rows.filter(r => r.state !== 'remind').length;
    if (!n) return;
    // 确认按钮写真正会发的条数；勾的全是提醒就不弹确认，直接说清楚。
    if (op === 'send' && !sendable) { flash('选中的都是提醒，没有草稿可发；不用回就点「忽略」'); render(); return; }
    confirmBox = op === 'send'
      ? { title: `发送选中的 ${n} 条草稿？`, body: sendSummary(rows) + '每条按各自的草稿（你改过的按改后的）发给原来的提问人，和单条点「发送」做同样的发送前检查。', yes: `发送 ${sendable} 条`, run: () => runBatch('send', list) }
      : { title: `忽略选中的 ${n} 条？`, body: '忽略后不再出现在待确认里，运行记录里还能看到；不会给任何人发消息。', yes: `忽略 ${n} 条`, run: () => runBatch('drop', list) };
    render();
  }
  // 按实测收每页条数：列表区真出了纵向滚动，就少放一条再画（最少 3 条）。
  function fitInbox() {
    const box = root?.querySelector?.('[data-inbox-rows]');
    if (!box || !(box.clientHeight > 0) || box.scrollHeight <= box.clientHeight + 1) return;
    const size = inboxFit || inboxSize(window.innerHeight);
    if (size <= 3 || pageSizeOf(sel === 'all' ? null : cur()) <= 3) return;
    inboxFit = size - 1; render();
  }
  // 回复对象：「回的是哪条」+「改成回别的消息」「不是问我的，忽略」。候选是同群近期别的提问（主进程给就列，没给就友好说明）。
  const candOf = it => (Array.isArray(it.targetCandidates) ? it.targetCandidates : Array.isArray(it.candidates) ? it.candidates : []).filter(c => c && (c.msgKey || c.key));
  function reassignLine(it, key) {
    const rt = it.replyTarget;
    if (!rt && !it.group) return '';
    const open = retargetOpen[key], cands = candOf(it);
    const dups = findDuplicateNames([...(rt ? [[rt.account || it.account, rt.sender || it.who]] : []), ...cands.map(c => [c.account, c.sender])]);
    const rtName = rt ? (rt.sender || it.who) : '', rtAcct = rt ? (rt.account || it.account) : '';
    const who = rt ? `<span${dupTitleAttr(rtName, rtAcct, rt.senderDuplicate || dups.has(rtName))}>${esc(rtName)}</span> ${rt.at ? when(rt.at) : ''} 这条「${esc(String(rt.snippet || '').slice(0, 60))}」` : '上面这条提问';
    const pick = open ? `<div class="avx-cands">${cands.map((c, n) => `<button class="avx-it" data-av="retarget-pick" data-key="${esc(key)}" data-n="${n}"${batch?.running ? ' disabled' : ''}><b><span${dupTitleAttr(c.sender, c.account, c.senderDuplicate || dups.has(c.sender))}>${esc(c.sender || '同事')}</span><em>${c.at ? when(c.at) : ''}</em></b><span>${esc(c.text || c.snippet || '')}</span></button>`).join('')}<div class="avx-line"><span class="avx-m">点一条，分身改回那条并重新起草</span><button class="avx-btn s avx-push" data-av="retarget-close" data-key="${esc(key)}">收起</button></div></div>` : '';
    return `<div class="avx-tgt"><span class="avx-m"><b>回的是：</b>${who}</span><span class="avx-tgt-a"><button class="avx-lk" data-av="retarget-open" data-key="${esc(key)}"${batch?.running ? ' disabled' : ''}>改成回别的消息</button><button class="avx-lk" data-av="not-me" data-key="${esc(key)}"${batch?.running ? ' disabled' : ''}>不是问我的，忽略</button></span></div>${pick}`;
  }
  function maybeLine(it) {
    const ma = it.maybeAnswered;
    const by = ma ? (ma.by === 'me' || !ma.by ? '你' : ma.by) : '';
    return ma ? `<div class="avx-note"><span>你可能已经回过：${esc(by)} ${ma.at ? when(ma.at) : ''} 说「${esc(String(ma.snippet || '').slice(0, 60))}」，但没有引用这条提问，所以没有自动结案。</span><button class="avx-btn s" data-av="answered" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}">确实已回答，结案</button></div>` : '';
  }
  // 就地纠偏三段：填写（错因 + 正确说法 + 保存前预览）→ 保存并重答中 → 结果（新旧并排 / 卡已存但重答没成功 / 卡已存、重写排队中）。
  const fixPreview = fx => `将存为本分身纠错卡（${FIX_LOCAL}）：${fx.reason ? `错因「${reasonName(fx.reason)}」` : '先选错在哪'}${String(fx.text || '').trim() ? `，以后这类问题按「${String(fx.text).trim().slice(0, 80)}」答` : '，再写正确说法'}。`;
  function fixPanel(it, key, fx, text) {
    const k = esc(key), card = fx.card, no = card ? esc(cardNo(card)) : '';
    const close = `<button class="avx-x big" data-av="fix-close" data-key="${k}" aria-label="收起" ${fx.saving ? 'disabled' : ''}>×</button>`;
    if (fx.mode === 'compare') {
      const r = fx.result || {}, b = (Array.isArray(r.basis) ? r.basis : r.basis ? [r.basis] : []).filter(Boolean);
      const chips = [`<span class="avx-ch hit">你的纠错卡 #${no}</span>`, ...b.filter(x => !(card && String(x).includes(card.id))).map(x => `<span class="avx-ch ${/纠错卡/.test(x) ? 'hit' : 'b'}" title="${esc(x)}">${esc(String(x).slice(0, 24))}</span>`)].join('');
      const adopt = it.external ? `<span class="avx-m">本地记录已纠正（纠错卡 #${no}），不自动替群分身发群。</span>` : `<button class="avx-btn p" data-av="fix-adopt" data-key="${k}">采用新稿</button><button class="avx-btn" data-av="fix-keep" data-key="${k}">保留原稿</button><span class="avx-m">采用后填回草稿框，仍由你点发送。</span>`;
      return `<div class="avx-fix"><div class="avx-line"><h3>按纠错卡重写好了</h3><span class="avx-ch g">纠错卡 #${no} 已保存</span>${r.confidence ? `<span class="avx-ch">把握 ${Number(r.confidence) || 0}</span>` : ''}${close}</div>
        <div class="avx-cmp"><div><label class="avx-lb">原来的稿</label><div class="avx-q dim" data-cmp="old">${esc(fx.oldText || '（原来没有草稿）')}</div></div><div><label class="avx-lb">按你的纠正重写</label><div class="avx-q new" data-cmp="new">${esc(r.draft || '')}</div></div></div>
        <div class="avx-line"><span class="avx-m">新依据</span>${chips}</div>${r.why ? `<p class="avx-m">${markCards(esc(r.why))}</p>` : ''}<div class="avx-line act">${adopt}</div></div>`;
    }
    if (fx.mode === 'failed') return `<div class="avx-fix"><div class="avx-line"><h3>纠错卡已保存在本机，重答暂未成功</h3><span class="avx-ch g">纠错卡 #${no} 已保存</span>${close}</div>
      <p class="avx-m">你的纠正没有丢：下次分身遇到这类问题会按它答。修好下面的问题后可以只重答这一条。</p><div data-fixredo="${k}">${failureBox({ ...fx.failure, retryAfterMs: 0 }, 'fix:' + key, true)}</div>
      <div class="avx-line act">${it.external || (fx.failure?.actions || []).some(x => x.kind === 'retry_tick') ? '' : `<button class="avx-btn" data-av="fix-redo" data-key="${k}">只重答这一条</button>`}<span class="avx-m">${it.external ? '本地记录已纠正，不自动替群分身发群。' : '重答不会重新跑整轮巡检。'}</span></div></div>`;
    if (fx.mode === 'saved') return `<div class="avx-fix"><div class="avx-line"><h3>纠错卡 #${no} 已保存</h3>${close}</div><p class="avx-m">${it.external ? '本地记录已纠正，不自动替群分身发群。' : '分身正在按新纠错卡重写这条，写好会回到草稿框；写不出也会说明原因。'}</p></div>`;
    const ph = FIX_PH[fx.reason] || '写出你认为正确的说法或标准口径，比如：在纪要页右上角选导出，格式选 Word';
    return `<div class="avx-fix"><div class="avx-line"><h3>答错了，这样改</h3><span class="avx-m">只纠这个分身，存成纠错卡后以后同类问题优先按它答</span>${close}</div>
      ${String(text || '').trim() ? `<label class="avx-lb">它原来这样答</label><div class="avx-q dim clamp">${esc(text)}</div>` : ''}
      <label class="avx-lb">错在哪</label><div class="avx-chips">${FIX_REASONS.map(([r, n]) => `<button class="avx-pk ${fx.reason === r ? 'on' : ''}" data-av="fix-reason" data-key="${k}" data-k="${r}" ${fx.saving ? 'disabled' : ''}>${n}</button>`).join('')}</div>
      <label class="avx-lb" for="avx-fix-text">正确说法</label><textarea id="avx-fix-text" class="avx-ta" rows="3" maxlength="1000" data-fix-text="${k}" placeholder="${esc(ph)}" ${fx.saving ? 'disabled' : ''}>${esc(fx.text || '')}</textarea>
      <p class="avx-fix-pv" id="avx-fix-pv">${esc(fixPreview(fx))}</p>
      ${fx.saving ? `<div class="avx-bar" role="progressbar" aria-label="正在保存并重答"><i></i></div><p class="avx-m">正在保存纠错卡并按它重答 · 已用 <span data-since="${fx.saving}">${span(Date.now() - fx.saving) || '0 秒'}</span>，一般十几秒到半分钟。</p>` : ''}
      ${fx.err ? `<p class="avx-m r">${esc(fx.err)}</p>` : ''}
      <div class="avx-line act"><button class="avx-btn p" data-av="fix-save" data-key="${k}" ${fx.saving || !fx.reason || !String(fx.text || '').trim() ? 'disabled' : ''}>${fx.saving ? '正在保存…' : '保存并重答'}</button><button class="avx-btn" data-av="fix-close" data-key="${k}" ${fx.saving ? 'disabled' : ''}>取消</button></div></div>`;
  }
  function logs(a) {
    const rows = a.log.filter(LOG_FILTER[logFilter]), { rows: view, at, pages } = paginate(rows, logPage, 9), s = a.stats, picked = a.log[logPick];
    const dups = findDuplicateNames(rows.map(r => [r.account, r.who]));
    return `<div class="avx-mt"><div><b>${s.read.toLocaleString()}</b><span>今日归它的消息</span></div><div><b>${s.model}</b><span>交给模型判断</span></div><div><b>${s.ready + s.remind}</b><span>转给你</span></div><div><b>${s.sent}</b><span>你已发送</span></div></div>
      <div class="avx-line"><div class="avx-seg">${[['all', '全部'], ['you', '转给你'], ['sent', '已发送'], ['skip', '跳过']].map(([k, n]) => `<button class="${logFilter === k ? 'on' : ''}" data-av="log-filter" data-k="${k}">${n}</button>`).join('')}</div><span class="avx-m">${picked ? `<b${dupTitleAttr(picked.who, picked.account, picked.whoDuplicate || dups.has(picked.who))}>${esc(picked.who)}：</b>${esc(picked.why || picked.result)}` : '点一行看分身为什么这样处理'}</span></div>
      <div class="avx-card fill flat"><table class="avx-t"><colgroup><col style="width:92px"><col style="width:130px"><col style="width:84px"><col><col style="width:88px"><col style="width:52px"><col style="width:120px"></colgroup><tr><th>时间</th><th>在哪</th><th>谁</th><th>消息</th><th>处理</th><th>把握</th><th>结果</th></tr>
      ${view.length ? view.map(r => { const i = a.log.indexOf(r), n = LOG[r.act] || [r.act, ''], wt = cellTitle(r.who, r.account, r.whoDuplicate || dups.has(r.who)); return `<tr class="ck ${i === logPick ? 'on' : ''}" data-av="log-pick" data-i="${i}"><td>${when(r.at)}</td><td title="${esc(r.where)}">${esc(r.where)}</td><td title="${esc(wt)}">${esc(r.who)}</td><td title="${esc(r.text)}">${esc(r.text)}</td><td><span class="avx-ch ${n[1]}">${n[0]}</span></td><td>${r.confidence || '—'}</td><td>${(r.act === 'sent' || r.act === 'auto-sent') && r.canRecall ? `${r.act === 'auto-sent' ? '已自动发送' : '已发送'} <button class="avx-btn s" data-av="recall" data-a="${esc(a.id)}" data-i="${esc(r.itemId)}">撤回</button>` : esc(r.result)}</td></tr>`; }).join('') : '<tr><td colspan="7">还没有记录</td></tr>'}</table></div>
      <div class="avx-line"><span class="avx-m">第 ${at + 1} / ${pages} 页，共 ${rows.length} 条</span><button class="avx-btn s" data-av="log-page" data-d="-1" ${at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="log-page" data-d="1" ${at < pages - 1 ? '' : 'disabled'}>下一页</button></div>`;
  }
  const actionSelect = (value, attrs) => `<select class="avx-in" ${attrs}>${Object.entries(ACT).map(([k, n]) => `<option value="${k}" ${value === k ? 'selected' : ''}>${n}</option>`).join('')}</select>`;
  function chips(a, field, title, options) {
    const dups = findDuplicateNames([...(a[field] || []), ...(options || [])].filter(x => x && x.type !== 'group').map(x => [x.id, x.name]));
    return `<label class="avx-lb">${title}</label><div class="avx-chips">${a[field].slice(0, 6).map(x => `<span class="avx-pk on"${dupTitleAttr(x.name, x.id, x.type !== 'group' && (x.nameDuplicate || dups.has(x.name)))}>${esc(x.name)}<button class="avx-x" data-av="chip-del" data-f="${field}" data-id="${esc(x.id)}" aria-label="移除">×</button></span>`).join('')}${a[field].length > 6 ? `<span class="avx-m">等 ${a[field].length} 个</span>` : ''}<select class="avx-in sm" data-chg="chip-add" data-f="${field}"><option value="">添加…</option>${options.filter(o => !a[field].some(x => x.id === o.id)).map(o => `<option value="${esc(o.id)}"${dupTitleAttr(o.name, o.id, o.type !== 'group' && (o.nameDuplicate || dups.has(o.name)))}>${esc(o.name)}</option>`).join('')}</select></div>`;
  }
  // 群也能按群号搜（与分身页其他选群入口一致）；人只按名字和工号。
  const pickRows = st => { const q = st.q.trim().toLowerCase(); return q ? st.rows.filter(x => String(x.name || '').toLowerCase().includes(q) || String(x.id || '').toLowerCase().includes(q)) : st.rows; };
  // 群太多时靠搜索找：输入框只改列表那一块，不整页重画（中文输入法拼字时整页重画会打断输入）。
  function pickerBody(key) {
    const st = pickers[key]; if (!st) return '';
    const q = st.q.trim().toLowerCase(), rows = pickRows(st);
    const dups = findDuplicateNames(st.rows.filter(x => x && x.type === 'user').map(x => [x.id, x.name]));
    const pg = paginate(rows, st.page, key === 'scope-skip' ? 8 : PICK_SIZE); st.page = pg.at;
    const on = id => st.chosen.some(t => t.id === id);
    const pills = pg.rows.map(x => `<button class="avx-pk ${on(x.id) ? 'on' : ''}" data-av="${st.op}" data-id="${esc(x.id)}" data-n="${esc(x.name)}" data-ty="${x.type}" title="${esc(cellTitle(x.name, x.id, x.type === 'user' && (x.nameDuplicate || dups.has(x.name))))}">${on(x.id) ? '✓ ' : ''}${esc(x.name)}${x.type === 'user' ? '<small>私聊</small>' : ''}${x.atMe ? `<small>@我 ${x.atMe}</small>` : ''}</button>`).join('');
    const empty = !st.rows.length ? `<span class="avx-m">${esc(noGroupsText())}</span>${!targetsLoading && (targetsFailed || targets?.reason) ? ' <button class="avx-btn s" data-av="targets-retry">重试</button>' : ''}` : `<span class="avx-m" data-pick-miss>${esc(pickMissText(st.q.trim(), st.rows.some(x => x.type === 'user')))}</span>${targetsLoading ? ' <span class="avx-m" data-pick-loading>正在重新读取…</span>' : ` <button class="avx-btn s" data-av="targets-retry" data-force="1">${targetsNote.startsWith('重新读取没成功') ? '重试' : '重新读取'}</button>${targetsNote ? ` <span class="avx-m" data-pick-note>${esc(targetsNote)}</span>` : ''}`}`;
    const pager = pg.pages > 1 ? `<div class="avx-line mt"><span class="avx-m">${q ? `找到 ${rows.length} 个，` : ''}第 ${pg.at + 1} / ${pg.pages} 页</span><button class="avx-btn s" data-av="pick-page" data-key="${key}" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="pick-page" data-key="${key}" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button></div>` : '';
    // 群多时一键批量：只作用于当前搜索出来的这些（跨页），不动搜索之外已选的。
    const hit = rows.filter(x => on(x.id)).length;
    const bulk = rows.length > 1 ? `<div class="avx-line mt"><span class="avx-m">${q ? `搜到的 ${rows.length} 个里` : `共 ${rows.length} 个，`}已选 ${hit} 个</span>${[['all', q ? '全选搜到的' : '全选'], ['none', q ? '取消搜到的' : '取消全选'], ['invert', '反选']].map(([m, n]) => `<button class="avx-btn s" data-av="pick-bulk" data-key="${key}" data-m="${m}">${n}</button>`).join('')}</div>` : '';
    return `${bulk}<div class="avx-chips">${pills || empty}</div>${pager}`;
  }
  // 搜不到时说清原因和下一步：名单是本机已同步过的群（最近会话 + 长期档案），不用先在群里发消息，但这个群得先同步到本机。
  function pickMissText(q, withPeople = false) {
    return `没找到名字或群号带「${q}」的。这里列的是本机已同步过的${withPeople ? '群和人' : '群'}，不需要你在群里发过消息；该群可能还没同步到本机：群里有新消息后助理会自动同步（通常几分钟），再点「重新读取」；也可以换个关键词。`;
  }
  function picker(key, rows, chosen, op, placeholder = '搜索群名或人名') {
    const st = pickers[key] || (pickers[key] = { q: '', page: 0 });
    Object.assign(st, { rows, chosen, op });
    return `<input class="avx-in" data-pick-q="${key}" placeholder="${esc(placeholder)}" value="${esc(st.q)}"><div class="mt" data-pick-body="${key}">${pickerBody(key)}</div>`;
  }
  function onPickQuery(t) {
    const key = t.dataset.pickQ, st = pickers[key]; if (!st) return;
    st.q = t.value; st.page = 0;
    const body = root?.querySelector(`[data-pick-body="${key}"]`); if (body) body.innerHTML = pickerBody(key);
  }
  // 替本人先选的起点：主进程按「最近 @过你、消息多」排好的候选群（core/avatar/fleet-rules.js suggestTargets），去掉不看的取前 3 个。
  const suggestedFor = (skip = []) => (targets?.suggested || []).filter(x => !skip.some(y => y.id === x.id)).slice(0, 3);
  // 「全部」类范围：写清现在实际盯了哪些（最近的群和私聊都在内），给一键改成只盯几个。
  function wideNote(a, groups, people) {
    const skip = a.skip || [], inG = groups.filter(x => !x.synced && !skip.some(y => y.id === x.id)).length, inP = people.filter(x => !skip.some(y => y.id === x.id)).length;
    const what = a.kind === 'groups' ? `全部群（最近的 ${inG} 个群都在内）` : a.kind === 'dm' ? `全部私聊（最近的 ${inP} 个私聊都在内）` : `全部会话（最近的 ${inG} 个群、${inP} 个私聊都在内）`;
    const sug = suggestedFor(skip);
    return `<h3>现在盯的是</h3><p>${esc(what)}，新建的群和新联系人也会自动进来${skip.length ? `；不看：${esc(namesBrief(skip))}` : ''}。</p>
      <p class="avx-m">只想盯那几个重要的群？改成「只盯选中的群或人」，${sug.length ? `先替你选上最近 @过你、消息最多的 ${sug.length} 个群（${esc(sug.map(x => x.name).join('、'))}），再按需增删` : '再在这里点选要盯的群'}。指定的群每 ${esc(span(data?.health?.hotIntervalMs) || '30 秒')}读一次，响应更快。</p>
      <button class="avx-btn p s" data-av="kind" data-k="pick">改成只盯几个群</button>
      <p class="avx-m mt">一条消息只归一个分身：指定的人优先于指定的群，指定的优先于全部。</p>`;
  }
  function scope(a) {
    // 指定目标多了翻页，不靠卡片裁切把后面的目标藏掉。
    const tpage = paginate(a.targets, scopePage, 4);
    const groups = targets?.groups || [], people = targets?.people || [], all = [...groups, ...people];
    const tDups = findDuplicateNames([...(a.targets || []), ...people].filter(t => t && t.type === 'user').map(t => [t.id, t.name]));
    const kindsForUi = a.kind === 'dm_pick' ? [...KINDS, ['dm_pick', '私聊+指定群']] : KINDS;
    const isPickLike = a.kind === 'pick' || a.kind === 'dm_pick';
    return `<div class="avx-c2"><div class="avx-stack"><div class="avx-card"><h3>在哪里生效</h3><div class="avx-seg">${kindsForUi.map(([k, n]) => `<button class="${a.kind === k ? 'on' : ''}" data-av="kind" data-k="${k}">${n}</button>`).join('')}</div>
      ${isPickLike ? `<table class="avx-t mt"><colgroup><col><col style="width:172px"><col style="width:104px"></colgroup><tr><th>目标</th><th>归属</th><th>动作</th></tr>${a.targets.length ? tpage.rows.map(t => `<tr><td title="${esc(cellTitle(t.name, t.id, t.type === 'user' && (t.nameDuplicate || tDups.has(t.name))))}">${esc(t.name)}</td><td title="${esc(a.owners[t.id]?.text)}">${esc(a.owners[t.id]?.text)}</td><td class="vis">${actionSelect(t.action, `data-chg="target-action" data-id="${esc(t.id)}"`)}</td></tr>`).join('') : '<tr><td colspan="3">在右侧勾选群或人</td></tr>'}</table>${tpage.pages > 1 ? `<div class="avx-line mt"><span class="avx-m">第 ${tpage.at + 1} / ${tpage.pages} 页，共 ${a.targets.length} 个</span><button class="avx-btn s" data-av="scope-page" data-d="-1" ${tpage.at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="scope-page" data-d="1" ${tpage.at < tpage.pages - 1 ? '' : 'disabled'}>下一页</button></div>` : ''}` : `<div class="avx-line mt"><span class="avx-m">这个范围里的动作</span><div class="w120">${actionSelect(a.action, 'data-chg="action"')}</div></div>`}</div>
      <div class="avx-card"><h3>听谁的</h3><label class="avx-line"><input type="checkbox" data-chg="at" ${a.atOnly ? 'checked' : ''}> 群里只响应 @我</label>${chips(a, 'only', '只听这些人（不选就是所有人）', people)}${chips(a, 'skip', '不看这些群或人', a.kind === 'pick' ? all.filter(x => !a.targets.some(t => t.id === x.id)) : all)}</div>
      <div class="avx-card grow tint scroll"><h3>这样设置后</h3><p>${esc(scopeSummary(a))}</p><p class="avx-m">默认不会自动发言。人事、密码、审批类消息只提醒，不交给模型。</p></div></div>
      <div class="avx-card" data-sc="pk">${isPickLike ? `<h3>选要盯的群或人<small>已选 ${a.targets.length} 个，点一下增删</small></h3>${targetsBar()}${picker('scope', a.kind === 'dm_pick' ? groups : all, a.targets, 'scope-target')}` : wideNote(a, groups, people) + `<label class="avx-lb">不看的群（新进的群默认会看）</label>${picker('scope-skip', groups, a.skip || [], 'scope-skip', '搜索群名或群号')}`}</div></div>`;
  }
  function context(a) {
    const people = targets?.people || [];
    return `<div class="avx-c3"><div class="avx-stack"><div class="avx-card grow col"><h3>人设<small>它以什么身份、怎么说话</small></h3><textarea class="avx-ta grow" data-save="persona" placeholder="留空时使用默认说法">${esc(a.persona)}</textarea><div class="avx-line mt"><button class="avx-btn s" data-av="persona">从我的发言重新生成</button>${personaNotes[a.id] ? `<span class="avx-m" id="avx-persona-note">${esc(personaNotes[a.id])}</span>` : ''}</div></div>
      <div class="avx-card"><h3>权威答疑人<small>他们的原话优先</small></h3>${(() => { const aDups = findDuplicateNames([...(a.authorities || []), ...people].map(x => [x.id, x.name])); return a.authorities.map(x => `<div class="avx-li"><span${dupTitleAttr(x.name, x.id, x.nameDuplicate || aDups.has(x.name))}>${esc(x.name)}</span><button class="avx-x" data-av="chip-del" data-f="authorities" data-id="${esc(x.id)}" aria-label="移除">×</button></div>`).join('') || '<p class="avx-m">没有设置。群答疑模板会自动找出常答疑的人。</p>'; })()}<select class="avx-in sm mt" data-chg="chip-add" data-f="authorities"><option value="">添加人…</option>${people.filter(p => !a.authorities.some(x => x.id === p.id)).map(p => `<option value="${esc(p.id)}"${dupTitleAttr(p.name, p.id, p.nameDuplicate)}>${esc(p.name)}</option>`).join('')}</select></div></div>
      <div class="avx-stack"><div class="avx-card grow scroll" data-sc="kn"><h3>知识来源</h3>${a.memoryLines ? `<div class="avx-li"><span>群历史问答</span><small>自动 · ${a.memoryLines} 条</small></div>` : ''}${a.sources.map((s, i) => `<div class="avx-li"><span title="${esc(s.path)}">${esc(s.name)}</span><small>${s.type === 'dir' ? '文件夹' : '文件'}</small><button class="avx-x" data-av="source-del" data-i="${i}" aria-label="移除">×</button></div>`).join('')}${!a.memoryLines && !a.sources.length ? '<p class="avx-m">还没有资料。</p>' : ''}<div class="avx-line mt"><button class="avx-btn s" data-av="source" data-t="file">添加文件</button><button class="avx-btn s" data-av="source" data-t="dir">添加文件夹</button></div></div>
      <div class="avx-card"><h3>范例<small>你改过的稿自动进来</small></h3><p class="avx-m">已有 <b>${a.examples}</b> 条，分身写新草稿时会参考。</p></div></div>
      <div class="avx-stack"><div class="avx-card grow col"><h3>补充要求<small>随时告诉它怎么做</small></h3><textarea class="avx-ta grow" data-save="notes" placeholder="比如：涉及排期的问题都转给我">${esc(a.notes)}</textarea></div>
      <div class="avx-card"><h3>当前会话</h3><p class="avx-m">${a.session.alive ? `运行中，已处理 ${a.session.questions} 条，到 80 条自动换新。` : '闲置时自动休眠，有新消息时启动。'}记忆都在文件里，换新不丢。</p>${workCwdLine()}${pickMissLine(a)}</div></div></div>`;
  }
  // 启动目录（R64）：公司 CodeAgent 按启动目录管控外部模型，换过目录时写清在哪、为什么，给恢复默认。
  // Issue #33：一直显示，给「更改」——本人可以给分身选默认工作路径（任何文件夹，选过就记住，所有分身共用）。
  function workCwdLine() {
    const w = data?.workCwd;
    const change = '<button class="avx-btn s" data-av="work-cwd-pick">更改</button>';
    if (!w?.path) return `<p class="avx-m">启动目录：分身自己的工作目录（默认）。 ${change}</p>`;
    const why = w.missing ? '找不到这个文件夹了，先在分身自己的工作目录里启动；换一个或恢复默认'
      : w.source === 'auto' ? '所选模型要在公司代码仓库里用，自动沿用你在主页用过的仓库'
        : w.repo === false ? '你选的文件夹；它不是公司代码仓库，选外部模型时可能被公司管控拦下，届时按提示换成代码仓库或内部模型' : '你选的公司代码仓库';
    return `<p class="avx-m" title="${esc(w.path)}">启动目录：${esc(w.path)}（${why}）。分身只读自己的文件，不改这个目录。 ${change} <button class="avx-btn s" data-av="work-cwd-reset">恢复默认</button></p>`;
  }
  // 分身会话启动时没选上所选模型（R53 第 4 件）：就地说清选的是谁、现在用的是谁，给「打开后台手动选」（同会话下拉失败时的按钮）。
  function pickMissLine(a) {
    const miss = a.session?.pickMiss;
    if (!miss) return '';
    return `<div class="avx-bn r slim" data-avx-pick-miss>选的 ${esc(miss.want)} 没选上，现在用的是 ${esc(miss.using || 'CodeAgent 当前的模型')}。${backstage.backstageLinkHtml({ sessionId: a.session.id || '', from: 'avatar', label: '打开后台手动选' })}</div>`;
  }
  // 设置 →「功能使用的 Agent → 分身」选了具体模型时，它比这里的模型卡优先（所有分身共用）：写明生效的是哪一处，一键打开那一项。
  // 也认 Claude Code 外壳线路（kind=claude + 来源：公司模型 / 自有接口 / 自有 API，自有的可不写模型）；没检测到可用 CodeAgent 时的自动默认单独说。
  function featureOverride() {
    const choice = data?.backends?.featureChoice, picked = choice?.selected;
    if (!picked) return null;
    if (picked.model && /^codeagent/.test(picked.kind)) return { ...picked, auto: !!choice.auto };
    return picked.kind === 'claude' && picked.source ? { ...picked, auto: !!choice.auto } : null;
  }
  function overrideText(o) {
    if (o.kind !== 'claude') return `当前生效的是「设置 → 模型与账号 → 日常功能 → 分身」选的 ${esc(o.model)}${o.codeagentModelProviderLabel ? ' · ' + esc(o.codeagentModelProviderLabel) : ''}（所有分身共用），这里的模型选择暂不生效。`;
    let source = o.source;
    try { source = require('../core/harness-route').LABELS[o.source] || o.source; } catch { /* 用来源 id */ }
    const line = `Claude Code · ${esc(source)}${o.model ? ' · ' + esc(o.model) : ''}`;
    return o.auto ? `没检测到可用 CodeAgent，自动用 ${line}（所有分身共用），这里的账号和模型选择暂不生效。`
      : `当前生效的是「设置 → 模型与账号 → 日常功能 → 分身」：${line}（所有分身共用），这里的账号和模型选择暂不生效。`;
  }
  // 部门 API key（网关）行选中时（所有分身共用，R45）：账号卡亮它，模型卡列网关模型。
  const gatewayOn = () => data?.backends?.rows?.find(r => r.gateway && r.selected) || null;
  // 存过「分身用部门 key」（不管此刻是否生效）：点回 CodeAgent 账号时连失效的残留一起清掉。
  function backend(a) {
    const rows = data.backends.rows, gw = gatewayOn(), chosen = gw || rows.find(r => r.id === a.backend.account && !r.gateway) || rows[0], models = chosen?.models || [];
    const model = gw ? gw.model : a.backend.model;
    // 带供应商的选项（和会话下拉同一份）；同名模型在不同分组各一项。老的不带供应商的选择亮同名第一项。
    const options = !gw && chosen?.options?.length ? chosen.options : models.map(id => ({ id, label: id }));
    const hit = options.find(o => o.id === model && (o.provider || '') === (gw ? '' : a.backend.provider || '')) || options.find(o => o.id === model);
    const override = gw ? null : featureOverride();
    const overrideNote = override ? `<div class="avx-bn slim" data-avx-override>${overrideText(override)}<button class="avx-btn s" data-feature-agent="avatar">去改那一项</button></div>` : '';
    const sub = r => (r.id === 'auto' ? '挑当前最空闲的账号' : !r.usable ? esc(r.reason || '不可用') : r.gateway ? `${r.models.length} 个模型 · 所有分身共用；切回 CodeAgent 账号即撤销` : `${(r.options?.length ? r.options : r.models || []).length} 个模型`);
    return `<div class="avx-c3"><div class="avx-card scroll" data-sc="ac"><h3>账号<small>和启动中心同一份</small></h3>${rows.map(r => `<button class="avx-ac ${r.id === (chosen?.id) ? 'on' : ''}" data-av="account" data-id="${esc(r.id)}" ${r.usable ? '' : 'disabled'}><b><i class="avx-dot ${r.usable ? 'g' : ''}"></i>${esc(r.label)}</b><small>${sub(r)}</small></button>`).join('')}</div>
      <div class="avx-card scroll" data-sc="md"><h3>模型</h3>${overrideNote}<button class="avx-ac ${model ? '' : 'on'}" data-av="model" data-id=""><b>${gw ? '网关默认模型' : '账号默认模型'}</b><small>${esc(chosen?.defaultModel || '由账号决定')}</small></button>${options.map(o => `<button class="avx-ac ${o === hit ? 'on' : ''}" data-av="model" data-id="${esc(o.id)}"${o.provider ? ` data-provider="${esc(o.provider)}" data-provider-label="${esc(o.providerLabel || o.provider)}" data-menu-label="${esc(o.menuLabel || o.id)}"` : ''}${o.unavailable ? ` disabled title="${esc(o.reason || '不可用')}"` : ''}><b>${esc(o.label || o.id)}</b></button>`).join('')}${options.some(o => o.unavailable && o.reason) ? `<p class="avx-m" data-avx-default-only>${esc(options.find(o => o.unavailable && o.reason).reason)}</p>` : ''}<label class="avx-lb">思考档位</label><div class="avx-seg">${EFFORT.map(([k, n]) => `<button class="${(a.backend.effort || '') === k ? 'on' : ''}" data-av="effort" data-k="${k}">${n}</button>`).join('')}</div><p class="avx-m">${gw ? '部门 API key 由 Claude Code 经本机转发作答，所有分身共用这一项；点左边任一 CodeAgent 账号就换回。' : ''}换账号或模型后，下一条消息会用新的会话处理。</p></div>
      <div class="avx-stack"><div class="avx-card"><h3>发言前缀</h3><div class="avx-pfx"><span>🤖</span><input class="avx-in" maxlength="20" data-save="prefix" value="${esc(a.prefix)}"></div><p class="avx-m">🤖 不能去掉：同事能看出是 AI，其他分身也靠它避免对聊。群答疑和空白分身发送时带前缀。</p><label class="avx-lb">群里看到的样子</label><div class="avx-bub" id="avx-preview">🤖【${esc(a.prefix)}】张三 关于『导出纪要』：在纪要页右上角选导出，格式选 Word。</div></div>
      <div class="avx-card grow"><h3>名字与身份</h3><label class="avx-lb">分身名字</label><input class="avx-in" maxlength="30" data-save="name" value="${esc(a.name)}"><label class="avx-line mt"><input type="checkbox" data-chg="hide" ${a.hideModel ? 'checked' : ''}> 不透露底层用的是哪个模型</label></div></div></div>`;
  }
  // ---- 试答（第 2 批）：只读近期问题、调模型生成一条模拟答复，不写待确认、不改游标、不进发送队列 ----
  async function loadTryout(id, force = false) {
    const t = tryOf(id);
    if (t.loading || (t.loaded && !force)) return;
    t.loading = true; t.error = ''; if (isOpen()) render();
    try {
      const r = await call('tryout-samples', { avatarId: id });
      t.samples = Array.isArray(r.samples) ? r.samples : [];
      const fresh = Array.isArray(r.history) ? r.history : [];
      // 刚试答完、后端历史还没带上的那条不丢。
      t.history = [...t.history.filter(h => !fresh.some(x => x.id === h.id)), ...fresh].sort((x, y) => (y.at || 0) - (x.at || 0)).slice(0, 30);
      t.loaded = true;
    } catch (e) {
      t.error = /No handler registered/i.test(e?.message || '') ? '这个版本的 Hub 还不支持试答，升级到新版本后就能用。' : (e?.message || '没读到近期问题');
    } finally { t.loading = false; if (isOpen() && !typing()) render(); }
  }
  async function runTryout(id, q) {
    const t = tryOf(id);
    if (t.running) return;
    const question = String(q.question || '').trim();
    if (!question) { t.hint = '先在下面写一句想问的话，再点试答。'; render(); return; }
    if (q.kind === 'dm' && !t.consent[q.sampleId]) { t.hint = TRY_CONSENT_HINT; render(); return; }
    const seq = ++t.seq;
    Object.assign(t, { hint: '', failure: null, pick: null, verdict: '', note: '', rateMsg: '', rateErr: '', lastQ: { ...q, question }, running: { question, kind: q.kind, convName: q.convName || '', since: Date.now() } });
    render();
    let r = null;
    try {
      r = await ipcRenderer.invoke('avatar:tryout-run', { avatarId: id, question, sampleId: q.sampleId || undefined, kind: q.kind, convName: q.convName || undefined, explicitPrivateConsent: q.kind === 'dm' && !!t.consent[q.sampleId] });
    } catch (e) {
      r = { ok: false, error: /No handler registered/i.test(e?.message || '') ? '这个版本的 Hub 还不支持试答，升级到新版本后就能用。' : (e?.message || '试答没成功，请重试') };
    }
    if (seq !== t.seq) return; // 期间又点了别的试答：旧结果丢掉
    t.running = null;
    if (!r || r.ok === false || !r.result) {
      // 模型没就绪、私聊没同意等：直接用第 1 批的结构化报错渲染人话 + 就地修复按钮，不伪造答案。
      t.failure = r?.failure || { severity: 'error', headline: r?.error || '试答没成功，请重试', retryable: true, actions: [] };
    } else {
      const res = { ...r.result, question: r.result.question || question };
      t.history = [res, ...t.history.filter(h => h.id !== res.id)].slice(0, 30);
      t.pick = res.id; t.verdict = res.verdict || '';
      if (q.kind === 'own') t.ask = '';
    }
    if (isOpen()) render();
  }
  async function rateTryout(id) {
    const t = tryOf(id), entry = t.history.find(h => h.id === t.pick);
    if (!entry || !t.verdict || t.rating) return;
    const note = t.note.trim(), before = Number(avatar(id)?.examples) || 0;
    t.rating = true; t.rateMsg = ''; t.rateErr = ''; render();
    try {
      const r = await call('tryout-rate', { avatarId: id, tryoutId: entry.id, verdict: t.verdict, ...(note ? { note } : {}) });
      const next = { ...entry, ...(r.entry || {}), verdict: r.entry?.verdict || t.verdict, note: r.entry?.note ?? note };
      t.history = t.history.map(h => (h.id === next.id ? next : h));
      const n = Number(r.examples), av = avatar(id);
      if (av && Number.isFinite(n)) av.examples = n;
      // 只有范例数真的变多才说「已存入」；短备注、敏感词被过滤等没新增时如实说明。
      const now = Number.isFinite(n) ? n : before;
      t.rateMsg = now > before ? `已存入分身本地范例（现有 ${now} 条）` : `已记录这次评价（参考范例仍为 ${now} 条，补充一句具体改法后会记进范例）`;
      t.note = '';
    } catch (e) { t.rateErr = e.message || '评价没存上，请重试'; } finally { t.rating = false; if (isOpen()) render(); }
  }
  async function tryAct(op, b) {
    const a = cur(); if (!a) return;
    const t = tryOf(a.id);
    if (op === 'try-reload') { await loadTryout(a.id, true); return; }
    if (op === 'try-run') { const s = t.samples.find(x => x.id === b.dataset.id); if (s) await runTryout(a.id, { question: s.question, sampleId: s.id, kind: s.kind, convName: s.convName }); return; }
    if (op === 'try-ask') { const el = root.querySelector('[data-try-ask]'); if (el) t.ask = el.value; await runTryout(a.id, { question: t.ask, kind: 'own' }); return; }
    if (op === 'try-again') { if (t.lastQ) await runTryout(a.id, t.lastQ); return; }
    if (op === 'try-pick') { const h = t.history.find(x => x.id === b.dataset.id); if (h && !t.running) Object.assign(t, { pick: h.id, failure: null, hint: '', verdict: h.verdict || '', note: '', rateMsg: '', rateErr: '' }); render(); return; }
    // 停止试答（#2766）：界面立即解锁并丢弃迟到结果，再让主进程关掉在途会话。
    if (op === 'try-stop') { if (!t.running) return; t.seq++; Object.assign(t, { running: null, failure: null, hint: '已停止这次试答。' }); render(); const seq = t.seq; let r = null; try { r = await ipcRenderer.invoke('avatar:tryout-cancel', { avatarId: a.id }); } catch { /* 旧版本没有取消入口：迟到结果已被丢弃 */ }
      if (r?.ok === false && r.error && seq === t.seq) { t.hint = r.error; render(); } return; }
    if (op === 'try-verdict') { t.verdict = b.dataset.k; t.rateMsg = ''; t.rateErr = ''; render(); return; }
    if (op === 'try-rate') { await rateTryout(a.id); }
  }
  function tryTab(a) {
    const t = tryOf(a.id), off = t.running ? 'disabled' : '';
    const triedQ = new Set(t.history.map(h => String(h.question || '').trim()));
    const sample = s => {
      const [tag, cls] = TRY_TAG[s.kind] || TRY_TAG.example, dm = s.kind === 'dm', ok = !!t.consent[s.id];
      return `<div class="avx-it ts${t.running?.question === s.question ? ' on' : ''}"><b><span class="avx-ch ${cls}">${tag}</span>${s.convName ? `<small title="${esc(s.convName)}">${esc(s.convName)}</small>` : ''}${triedQ.has(String(s.question || '').trim()) ? '<span class="avx-ch g">已试答</span>' : ''}<em>${s.at ? when(s.at) : ''}</em></b><p title="${esc(s.question)}">${esc(s.question)}</p>
        <div class="avx-line">${dm ? `<label class="avx-ck"><input type="checkbox" data-chg="try-consent" data-id="${esc(s.id)}" ${ok ? 'checked' : ''}> 同意送模型试答</label>` : ''}<button class="avx-btn s${dm && !ok ? '' : ' p'}" data-av="try-run" data-id="${esc(s.id)}" ${off}>试答</button></div></div>`;
    };
    const listBody = t.loading && !t.samples.length ? '<p class="avx-m avx-pad">正在读取近期问题…</p>'
      : t.error ? `<div class="avx-pad"><p class="avx-m">${esc(t.error)}</p><button class="avx-btn s" data-av="try-reload">重试</button></div>`
      : t.samples.length ? t.samples.map(sample).join('') : '<p class="avx-m avx-pad">还没有可用的问题，在下面自己问一句。</p>';
    const vName = k => (VERDICTS.find(v => v[0] === k) || [])[1] || '已评';
    const his = t.history.length ? `<h3 class="mt">最近试答<small>${t.history.length} 条，点开看结果</small></h3><div class="avx-try-his" data-sc="th">${t.history.map(h => `<button class="avx-it ${h.id === t.pick ? 'on' : ''}" data-av="try-pick" data-id="${esc(h.id)}" ${off}><b>${h.verdict ? `<span class="avx-ch ${h.verdict === 'like' ? 'g' : 'w'}">${esc(vName(h.verdict))}</span>` : ''}<span>${esc(h.question)}</span><em>${when(h.at)}</em></b></button>`).join('')}</div>` : '';
    const left = `<div class="avx-card col"><h3>选一道题试答<small>近期问题，不够时补示例题</small></h3><div class="avx-try-list" data-sc="ts">${listBody}</div>${his}
      <label class="avx-lb" for="avx-try-ask">自己问一句</label><div class="avx-try-ask"><input id="avx-try-ask" class="avx-in" maxlength="300" data-try-ask placeholder="比如：会议纪要怎么导出成 Word？" value="${esc(t.ask)}"><button class="avx-btn p" data-av="try-ask" ${off}>试答</button></div></div>`;
    const shown = t.history.find(h => h.id === t.pick), q = t.running || t.lastQ;
    const qline = x => `<div class="avx-line"><h3>试答</h3>${x.kind && TRY_TAG[x.kind] ? `<span class="avx-ch ${TRY_TAG[x.kind][1]}">${TRY_TAG[x.kind][0]}</span>` : x.kind === 'own' ? '<span class="avx-ch">自己问的</span>' : ''}${x.convName ? `<span class="avx-m">${esc(x.convName)}</span>` : ''}</div><div class="avx-q">${esc(x.question)}</div>`;
    let body, foot = '';
    if (t.running) body = `${qline(t.running)}<div class="avx-bar" role="progressbar" aria-label="正在试答"><i></i></div><p class="avx-m">分身正在找依据、写答复 · 已用 <span data-since="${t.running.since}">${span(Date.now() - t.running.since) || '0 秒'}</span>，一般十几秒到半分钟。</p><div class="avx-line act"><button class="avx-btn" data-av="try-stop">停止试答</button></div>`;
    else if (t.failure) body = `${q ? qline(q) : ''}<div data-tryout="1">${failureBox({ ...t.failure, retryAfterMs: 0 }, 'try:' + a.id, true)}</div><div class="avx-line act"><button class="avx-btn" data-av="try-again">再试一次</button></div>`;
    else if (shown) {
      const low = tryoutLow(shown), conf = Number(shown.confidence) || 0, basis = (shown.basis || []).filter(Boolean);
      const answer = String(shown.answer || '').trim();
      body = `<div class="avx-line"><h3>试答结果</h3>${shown.action && TRY_ACT[shown.action] ? `<span class="avx-ch b">真实运行时${TRY_ACT[shown.action]}</span>` : ''}${low ? '<span class="avx-ch w">依据不足，转你处理</span>' : `<span class="avx-ch ${conf >= 70 ? 'g' : conf >= 40 ? '' : 'w'}">把握 ${conf}</span>`}<span class="avx-m avx-push">耗时 ${span(Number(shown.durationMs) || 0) || '不到 1 秒'}${shown.modelLabel ? ` · ${esc(shown.modelLabel)}` : ''}${shown.at ? ` · ${when(shown.at)}` : ''}</span></div>
        <div class="avx-q">${esc(shown.question)}</div>
        ${answer ? `<label class="avx-lb">分身会这样答（只是试答，不会发出）</label><div class="avx-try-ans">${esc(answer)}</div>` : `<div class="avx-note"><span>${low ? '没有找到可靠依据：真实运行时这类问题会转给你处理，分身不会硬答。' : shown.action === 'skip' ? '分身判断这条不需要回复。' : '这次没有写出答复。'}</span></div>`}
        ${shown.route ? `<p class="avx-m">路线：${esc(shown.route)}</p>` : ''}
        <div class="avx-line mt"><span class="avx-m">命中依据</span>${basis.length ? basis.map(x => `<span class="avx-ch b" title="${esc(x)}">${esc(String(x).slice(0, 24))}</span>`).join('') : '<span class="avx-m">没有命中</span>'}</div>
        ${basis.length || shown.why ? `<details class="avx-raw" data-raw="tw:${esc(shown.id)}"${rawOpen['tw:' + shown.id] ? ' open' : ''}><summary>展开依据详情与理由</summary><pre>${esc([...basis.map((x, i) => `${i + 1}. ${x}`), shown.why ? `理由：${shown.why}` : ''].filter(Boolean).join('\n'))}</pre></details>` : ''}`;
      const done = shown.verdict ? `已评价：${esc(vName(shown.verdict))}${shown.note ? `，备注「${esc(shown.note)}」` : ''}。可以改评。` : '';
      foot = `<div class="avx-try-rate"><span>这个回答</span><div class="avx-seg">${VERDICTS.map(([k, n]) => `<button class="${t.verdict === k ? 'on' : ''}" data-av="try-verdict" data-k="${k}">${n}</button>`).join('')}</div><input class="avx-in" maxlength="200" data-try-note placeholder="可选：哪里不像、应该怎么答" value="${esc(t.note)}"><button class="avx-btn p" data-av="try-rate" ${!t.verdict || t.rating ? 'disabled' : ''}>${t.rating ? '正在提交…' : '提交评价'}</button></div>
        ${t.rateErr ? `<p class="avx-m r">${esc(t.rateErr)}</p>` : t.rateMsg ? `<p class="avx-m ok" id="avx-rate-msg">${esc(t.rateMsg)}</p>` : done ? `<p class="avx-m">${done}</p>` : '<p class="avx-m">点「像我」或写一句纠偏，会存进分身本地范例，之后真实起草时参考。</p>'}`;
    } else body = `<div class="avx-try-empty"><h3>看看分身会怎么答</h3><p>从左边挑一道近期问题，或自己问一句。</p><p class="avx-m">结果会显示答复、把握和命中的依据，你可以评价「像我」「不像」「有问题」。</p></div>`;
    const right = `<div class="avx-card col"><div class="avx-try-main" data-sc="tr">${t.hint ? `<div class="avx-note w"><span>${esc(t.hint)}</span></div>` : ''}${body}</div>${foot}<p class="avx-try-edge">试答会调用所选模型推理，但绝不发到群、不改游标、不进发送队列。</p></div>`;
    return `<div class="avx-try">${left}${right}</div>`;
  }
  // ---- 就地纠偏（第 3 批）：保存纠错卡 + 同题重答；回包只写回发起的那条事项（按「分身|事项」隔离） ----
  async function saveFix(key) {
    const fx = fixes[key], it = rowOf(key);
    if (!fx || fx.saving || !it) return;
    const correctAnswer = String(fx.text || '').trim();
    if (!fx.reason || !correctAnswer) { fx.err = '先选错在哪，再写正确说法'; render(); return; }
    // 原稿以发起时草稿框里的字为准（含本人没发的改动）；主进程回了 oldDraftSnapshot 就用它。
    const oldText = edits[key] ?? it.draft ?? '';
    Object.assign(fx, { saving: Date.now(), err: '', snap: { ...it } }); render();
    let r = null;
    try {
      r = await call('correct-item', { avatarId: it.avatarId, itemId: it.id, reason: fx.reason, correctAnswer, scope: 'this_avatar', redraft: true, ...(it.external ? { external: true } : {}) });
    } catch (e) {
      fx.saving = 0;
      fx.err = /No handler registered/i.test(e?.message || '') ? '这个版本的 Hub 还不支持纠错卡，升级到新版本后就能用。' : (e?.message || '纠错卡没存上，请重试');
      render(); return;
    }
    if (fixes[key] !== fx) return; // 期间收起了：回包丢掉，但卡已存在后端
    if (r.status) accept(r.status); else accept(r);
    if (it.avatarId && learned[it.avatarId]) learned[it.avatarId].loaded = false;
    const after = [...extList(), ...(data?.items || [])].find(r => keyOf(r) === key);
    Object.assign(fx, { saving: 0, card: r.card || { id: '' }, oldText: after?.oldDraftSnapshot ?? it.oldDraftSnapshot ?? oldText });
    if (r.redraftResult) { fx.mode = 'compare'; fx.result = r.redraftResult; }
    else if (r.redraftFailure) { fx.mode = 'failed'; fx.failure = r.redraftFailure; }
    else fx.mode = 'saved';
    if (it.external) flash(`本地记录已纠正（纠错卡 #${cardNo(fx.card)}），不自动替群分身发群`);
    else if (!after) { delete fixes[key]; flash(`纠错卡 #${cardNo(fx.card)} 已保存（${FIX_LOCAL}）`); }
    render();
  }
  // 重答失败后的「重试」：只重写这一条（avatar:redraft），绝不走正式巡检 avatar:recheck，也不再新建一张纠错卡。
  async function redoFix(key) {
    const it = rowOf(key);
    if (!it || it.external) return;
    if (await run('正在重写', 'redraft', { avatarId: it.avatarId, itemId: it.id })) { if (fixes[key]) fixes[key].mode = 'saved'; delete edits[key]; flash('已交给分身按新纠错卡重写这一条'); render(); }
  }
  async function reassign(key, action, cand) {
    const it = rowOf(key);
    if (!it) return;
    const payload = { avatarId: it.avatarId, itemId: it.id, action, ...(cand ? { targetMsgKey: cand.msgKey || cand.key, targetText: cand.text || cand.snippet || '', targetSender: cand.sender || '' } : {}) };
    const r = await runAny('正在处理', ['reassign-target'], payload).catch(() => null);
    if (!r) { if (/No handler registered/i.test(error)) { error = ''; flash('这个版本的 Hub 还不支持改配回复对象，可以先「丢弃」这条'); render(); } return; }
    delete retargetOpen[key]; delete fixes[key];
    if (action === 'not_for_me') { delete edits[key]; flash('已标记「不是问我的」，这条已从待确认拿掉，不会发任何消息'); }
    else { delete edits[key]; flash(`已改成回 ${cand?.sender || '同事'} 的那条，分身正在重新起草`); }
    render();
  }
  // ---- 「它学到的」页签：纠错卡列表（撤销 / 恢复）+ 它还参考了什么 ----
  async function loadLearned(id, force = false) {
    const l = learnOf(id);
    if (l.loading || (l.loaded && !force)) return;
    l.loading = true; l.error = ''; if (isOpen()) render();
    try {
      const r = await call('corrections-list', { avatarId: id });
      Object.assign(l, { cards: Array.isArray(r.cards) ? r.cards : [], examplesCount: Number.isFinite(Number(r.examplesCount)) ? Number(r.examplesCount) : null, persona: String(r.persona || ''), memoryLines: Number.isFinite(Number(r.memoryLines)) ? Number(r.memoryLines) : null, loaded: true });
    } catch (e) {
      l.error = /No handler registered/i.test(e?.message || '') ? '这个版本的 Hub 还不支持纠错卡，升级到新版本后就能用。' : (e?.message || '没读到纠错卡');
    } finally { l.loading = false; if (isOpen() && !typing()) render(); }
  }
  async function toggleCard(id, cardId) {
    const l = learnOf(id), c = l.cards.find(x => x.id === cardId);
    if (!c || l.busy) return;
    l.busy = cardId; render();
    try {
      const r = await call('correction-toggle', { avatarId: id, cardId, active: !c.active });
      if (Array.isArray(r.cards)) l.cards = r.cards; else if (r.card) l.cards = l.cards.map(x => (x.id === cardId ? r.card : x));
      const now = l.cards.find(x => x.id === cardId);
      flash(now?.active ? `已恢复纠错卡 #${cardNo(c)}，下一条消息起重新参考` : `已撤销纠错卡 #${cardNo(c)}，下一条消息起不再参考；记录保留可恢复`);
    } catch (e) { error = e.message; } finally { l.busy = ''; render(); }
  }
  const LEARN_SIZE = 9;
  function learnTab(a) {
    const l = learnOf(a.id);
    if (l.loading && !l.loaded) return '<div class="avx-try-empty"><p class="avx-m">正在读取纠错卡…</p></div>';
    if (l.error && !l.loaded) return `<div class="avx-try-empty"><p class="avx-m">${esc(l.error)}</p><button class="avx-btn s" data-av="learn-reload">重试</button></div>`;
    const cards = [...l.cards].sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0)), { rows, at, pages } = paginate(cards, l.page, LEARN_SIZE), on = cards.filter(c => c.active).length;
    const pick = cards.find(c => c.id === l.pick) || rows[0];
    const table = cards.length ? `<div class="avx-card fill flat"><table class="avx-t"><colgroup><col style="width:74px"><col style="width:84px"><col style="width:26%"><col><col style="width:84px"><col style="width:64px"></colgroup><tr><th>卡号</th><th>错因</th><th>原题</th><th>正确说法</th><th>状态</th><th></th></tr>
      ${rows.map(c => `<tr class="ck ${c.id === pick?.id ? 'on' : ''}${c.active ? '' : ' off'}" data-av="learn-pick" data-id="${esc(c.id)}"><td>#${esc(cardNo(c))} <small>v${Number(c.version) || 1}</small></td><td>${esc(reasonName(c.reason))}</td><td title="${esc(c.question)}">${esc(c.question)}</td><td title="${esc(c.correctAnswer)}">${esc(c.correctAnswer)}</td><td><span class="avx-ch ${c.active ? 'g' : ''}">${c.active ? '生效中' : '已撤销'}</span></td><td><button class="avx-btn s${c.active ? ' d' : ''}" data-av="learn-toggle" data-id="${esc(c.id)}" ${l.busy ? 'disabled' : ''}>${l.busy === c.id ? '…' : c.active ? '撤销' : '恢复'}</button></td></tr>`).join('')}</table></div>
      <div class="avx-line"><span class="avx-m">第 ${at + 1} / ${pages} 页，共 ${cards.length} 张</span><button class="avx-btn s" data-av="learn-page" data-d="-1" ${at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="learn-page" data-d="1" ${at < pages - 1 ? '' : 'disabled'}>下一页</button></div>`
      : '<div class="avx-card fill avx-try-empty"><h3>还没有纠错卡</h3><p>在「待确认」里点草稿下面的「答错了，这样改」，写一句正确说法，它就记住了。</p><p class="avx-m">以后同类问题，纠错卡排在范例和群历史问答前面，优先按它答。</p></div>';
    const detailCard = pick ? `<div class="avx-card grow scroll" data-sc="lc"><div class="avx-line"><h3>纠错卡 #${esc(cardNo(pick))}</h3><span class="avx-m">v${Number(pick.version) || 1}${pick.createdAt ? ` · ${when(pick.createdAt)} 记下` : ''}${!pick.active && pick.revokedAt ? ` · ${when(pick.revokedAt)} 撤销` : ''}</span></div>
      <label class="avx-lb">原题${pick.convName ? ` · ${esc(pick.convName)}` : ''}</label><div class="avx-q">${esc(pick.question || '—')}</div>${pick.oldAnswer ? `<label class="avx-lb">原来答错的稿</label><div class="avx-q dim clamp">${esc(pick.oldAnswer)}</div>` : ''}
      <label class="avx-lb">正确说法 · 错因「${esc(reasonName(pick.reason))}」</label><div class="avx-q new">${esc(pick.correctAnswer || '')}</div></div>` : '';
    const num = n => (n === null ? '—' : String(n));
    const persona = String(l.persona || a.persona || '').trim();
    const summary = `<div class="avx-card"><h3>它还参考了<small>纠错卡优先于这些</small></h3><div class="avx-li"><span>你改过的范例</span><small>${num(l.examplesCount ?? (Number.isFinite(Number(a.examples)) ? Number(a.examples) : null))} 条</small></div><div class="avx-li"><span>群历史问答</span><small>${num(l.memoryLines ?? (Number.isFinite(Number(a.memoryLines)) ? Number(a.memoryLines) : null))} 条</small></div>
      <label class="avx-lb">人设摘要</label><p class="avx-clamp" title="${esc(persona)}">${persona ? esc(persona) : '<span class="avx-m">还没有人设，使用默认说法</span>'}</p></div>`;
    return `<div class="avx-learn"><div class="avx-stack"><div class="avx-line"><h3>纠错卡</h3><span class="avx-m">${cards.length ? `${cards.length} 张，生效中 ${on} 张；点一行看全文` : ''}</span>${l.loading ? '<span class="avx-m">正在刷新…</span>' : ''}</div>${table}</div>
      <div class="avx-stack">${detailCard || '<div class="avx-card grow tint"><h3>纠错卡怎么用</h3><p class="avx-m">每张卡带卡号和版本号；分身起草时引用它，会在依据里写「你的纠错卡 #卡号」。撤销后立刻不再参考，记录保留，可以再恢复。</p></div>'}${summary}<p class="avx-learn-foot">纠错卡只存公司本机该分身目录，默认不外发。</p></div></div>`;
  }
  // ---- 报错条上的修复动作 ----
  async function repairProvider(account, btn) {
    if (btn) btn.disabled = true;
    const r = await ipcRenderer.invoke('company-assistant:set-model-choice', { account: account || 'personal', useManual: true });
    if (!r?.ok) { if (btn) btn.disabled = false; throw new Error(r?.error || '供应商没有切换'); }
    if (cur()?.backend?.model && !(await save({ backend: { ...cur().backend, model: '' } }))) return;
    flash('已改用手动会话成功使用的供应商，下次任务起生效');
  }
  // 分身会话的启动目录（R64）：选公司代码仓库 / 恢复默认。选错了主进程说明原因，就地显示。
  async function pickWorkCwd(reset = false) {
    let r;
    // 选的目录不行（找不到等）：就地说清，原来的启动目录不动（Issue #33）。
    try { r = await call('work-cwd', reset ? { reset: true } : {}); } catch (e) { flash(e?.message || '启动目录没改成，请再选一次'); render(); return; }
    if (r?.canceled) return;
    // 试答页签里的同一条报错也撤掉，免得选好目录后红框还挂着（R64 审查 P1）。
    if (!reset) for (const t of Object.values(tryouts)) if (['trusted_repo_required', 'external_model_blocked'].includes(t?.failure?.code)) t.failure = null;
    accept(r); flash(reset ? '已恢复默认：分身在自己的工作目录里启动。' : `分身改在「${r?.workCwd?.path || ''}」里启动，下一轮生效、被拦下的消息已重新排队${r?.workCwd?.repo === false ? '（不是公司代码仓库：选外部模型时可能被管控拦下）' : ''}。`); render();
  }
  // 决策 6-A：分身缺模型/缺登录时留在分身页就地处理，不再 close() 踢去助理设置或 Token 页；
  // 严守红线：免确认自动回复（autoTab/autoDialog）默认关与风险确认弹层不动。
  let loginFocusHandler = null;
  function clearLoginFocus() {
    if (loginFocusHandler) { window.removeEventListener('focus', loginFocusHandler); loginFocusHandler = null; }
  }
  function openModelPickerInPlace(anchor, event) {
    // 阻止同一点击继续冒泡到 document 触发 feature-agent-settings 的外部点击关闭（Codex P1-2）。
    event?.stopPropagation?.();
    if (typeof window.__featureAgents?.open === 'function') {
      void window.__featureAgents.open(['avatar'], anchor);
      return;
    }
    if (typeof window.__companyApiOpen === 'function') {
      void window.__companyApiOpen('claude', undefined, { mode: 'gateway' });
      return;
    }
    flash('请在页头「⚙ Agent」选择分身使用的模型与供应商');
    render();
  }
  async function loginCodeAgentInPlace(btn) {
    const prev = btn?.textContent || '';
    if (btn) { btn.disabled = true; btn.textContent = '正在打开登录…'; }
    try {
      const r = await ipcRenderer.invoke('codeagent-pool:personal-login');
      if (r && r.ok === false) {
        if (/未安装|没找到|missing|not found/i.test(String(r.error || ''))) {
          require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer }).showGuide();
          flash('未检测到 CodeAgent，已就地打开安装引导');
        } else {
          flash('没能打开 CodeAgent 登录：' + (r.error || '请稍后重试'));
        }
        render();
        return;
      }
      flash('已打开 CodeAgent 登录；登录完成后回到本页自动刷新');
      clearLoginFocus();
      loginFocusHandler = () => {
        clearLoginFocus();
        if (isOpen()) void runAny('', RECHECK).catch(() => {});
      };
      window.addEventListener('focus', loginFocusHandler);
      render();
    } catch (error) {
      flash('没能打开 CodeAgent 登录：' + (error?.message || error));
      render();
    } finally {
      if (btn?.isConnected) { btn.disabled = false; btn.textContent = prev || '去登录'; }
    }
  }
  async function fixAction(kind, b, event) {
    // 试答区的报错：「重试」只重跑这次试答（原问题、样本、同意态都沿用），绝不走正式巡检 avatar:recheck。
    if (kind === 'retry_tick' && b.closest?.('[data-tryout]')) { await tryAct('try-again', b); return; }
    // 纠错后重答失败的报错：「重试」只重写这一条，也不走正式巡检。
    const redo = b.closest?.('[data-fixredo]');
    if (kind === 'retry_tick' && redo) { await redoFix(redo.dataset?.fixredo || ''); return; }
    if (kind === 'provider_repair') { await repairProvider(b.dataset.account, b); return; }
    if (kind === 'open_account_card') {
      if (!legacyMode) { openModelPickerInPlace(b, event); return; }
      if (b.dataset.avatar && data?.avatars?.some(x => x.id === b.dataset.avatar)) sel = b.dataset.avatar;
      if (!cur() && data?.avatars?.[0]) sel = data.avatars[0].id;
      if (!cur()) { flash('先建一个分身，账号卡在分身的「后端与前缀」页签里'); render(); return; }
      tab = 'back'; focus = { hl: b.dataset.hl || 'gateway', until: Date.now() + 6000 }; render(); return;
    }
    if (kind === 'open_model_settings') { openModelPickerInPlace(b, event); return; }
    if (kind === 'welink_login') { openWelinkLogin(); return; }
    if (kind === 'retry_tick') { let p = {}; try { p = JSON.parse(b.dataset.payload || '{}') || {}; } catch {} await retryTick(p); return; }
    if (kind === 'open_account_page') { await loginCodeAgentInPlace(b); return; }
    if (kind === 'pick_trusted_cwd') { await pickWorkCwd(); return; }
    flash('这个修复动作这一版还不支持，请到设置里处理'); render();
  }
  // 「去账号卡换」：切到「后端与前缀」后把对应那一项（部门 API key 行 / 当前 CodeAgent 账号 / 当前模型）滚到眼前并描边，几秒后淡掉。
  function applyFocus() {
    if (!focus || !root) return;
    if (Date.now() > focus.until) { focus = null; return; }
    const pick = focus.hl === 'model' ? '[data-sc="md"] .avx-ac.on' : focus.hl === 'codeagent' ? '[data-sc="ac"] .avx-ac.on:not([data-id="api-gateway"]), [data-sc="ac"] [data-id="auto"]' : '[data-sc="ac"] [data-id="api-gateway"]';
    const el = root.querySelector(pick);
    if (!el) return;
    el.classList.add('avx-focus');
    try { el.scrollIntoView({ block: 'nearest' }); } catch { /* 旧环境没有 scrollIntoView 选项 */ }
  }
  // ---- WeLink 登录统一入口：打开右上角登录状态面板并立即开始扫码登录 ----
  function openWelinkLogin({ clean = false } = {}) {
    if (window.__w3LoginPill?.openWelinkLogin) {
      void window.__w3LoginPill.openWelinkLogin({ clean });
      return;
    }
    void ipcRenderer.invoke('company-assistant:login', clean ? { clean: true } : {}).then(() => runAny('', RECHECK)).catch(e => { error = e.message; render(); });
  }
  // ---- 免确认自动回复（默认关） ----
  const AUTO_SCOPE = [['dm', '只私聊（推荐）', '群消息仍然起草、等你确认'], ['convs', '只这些会话', '只对下面选中的群或人自动回复'], ['all', '这个分身的全部范围', '影响最大，群里会以你的身份直接发言']];
  const AUTO_KEEP = ['回上级、或群里有上级在场', '草稿在应承事情（今天给、我来、没问题…）', '涉及人事、薪酬、凭据等敏感内容', '对方是自动回复或另一个分身', '分身把握不足 60 分', '每个分身每天最多自动发 30 条，超出的留给你'];
  function autoTab(a) {
    const s = a.autoSend || { on: false, scope: 'dm', convs: [] }, rows = a.autoLog || [], pg = paginate(rows, autoPage, 6);
    const all = [...(targets?.groups || []), ...(targets?.people || [])];
    const scopeRows = AUTO_SCOPE.map(([k, n, d]) => `<label class="avx-line"><input type="radio" name="avx-auto-scope" data-chg="auto-scope" value="${k}" ${s.scope === k ? 'checked' : ''} ${busy ? 'disabled' : ''}><b>${n}</b><span class="avx-m">${d}</span></label>`).join('');
    const convDups = findDuplicateNames([...(s.convs || []), ...all].filter(x => x && x.type !== 'group').map(x => [x.id, x.name]));
    const convs = s.scope === 'convs' ? `<div class="avx-chips mt">${s.convs.slice(0, 8).map(x => `<span class="avx-pk on"${dupTitleAttr(x.name, x.id, x.type !== 'group' && (x.nameDuplicate || convDups.has(x.name)))}>${esc(x.name)}<button class="avx-x" data-av="auto-conv-del" data-id="${esc(x.id)}" aria-label="移除">×</button></span>`).join('')}${s.convs.length > 8 ? `<span class="avx-m">等 ${s.convs.length} 个</span>` : ''}<select class="avx-in sm" data-chg="auto-conv-add"><option value="">添加会话…</option>${all.filter(o => !s.convs.some(x => x.id === o.id)).map(o => `<option value="${esc(o.id)}"${dupTitleAttr(o.name, o.id, o.type !== 'group' && (o.nameDuplicate || convDups.has(o.name)))}>${esc(o.name)}${o.type === 'group' ? '（群）' : ''}</option>`).join('')}</select></div>${s.convs.length ? '' : '<p class="avx-m">还没选会话：选好之前不会自动发任何消息。</p>'}` : '';
    const state = s.on
      ? `<p><span class="avx-ch r">已开启</span> 从 ${esc(when(s.since))} 起，符合条件的草稿会直接以你的身份发出，开头带「🤖【${esc(a.prefix)}】」。今天已自动发 ${Number(a.stats?.auto) || 0} 条。</p><button class="avx-btn d" data-av="auto-off">关闭自动回复</button>`
      : `<p><span class="avx-ch">已关闭（默认）</span> 分身只起草，每条都等你点「发送」。</p><button class="avx-btn p" data-av="auto-open">开启自动回复…</button>`;
    const aLogDups = findDuplicateNames(rows.filter(r => !r.group).map(r => [r.account, r.who]));
    const log = rows.length ? `<table class="avx-t"><colgroup><col style="width:92px"><col style="width:120px"><col><col><col style="width:76px"></colgroup><tr><th>时间</th><th>发给</th><th>对方说</th><th>分身发出</th><th></th></tr>${pg.rows.map(r => { const label = r.group ? r.where : (r.who || '私聊'); const tip = r.group ? r.where : cellTitle(label, r.account, r.whoDuplicate || aLogDups.has(r.who)); return `<tr><td>${when(r.at)}</td><td title="${esc(tip)}">${esc(label)}</td><td title="${esc(r.incoming)}">${esc(r.incoming)}</td><td title="${esc(r.text)}">${esc(r.text)}</td><td>${r.recalled ? '已撤回' : r.canRecall ? `<button class="avx-btn s" data-av="recall" data-a="${esc(a.id)}" data-i="${esc(r.itemId)}">撤回</button>` : ''}</td></tr>`; }).join('')}</table>
      <div class="avx-line"><span class="avx-m">第 ${pg.at + 1} / ${pg.pages} 页，共 ${rows.length} 条（只存本机）</span><button class="avx-btn s" data-av="auto-page" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button><button class="avx-btn s" data-av="auto-page" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button></div>` : '<p class="avx-m">还没有自动发出的消息。开启后每条都记在这里（只存本机），也会出现在「运行记录」里。</p>';
    return `<div class="avx-c2"><div class="avx-stack"><div class="avx-card" data-auto-card><h3>免确认自动回复<small>默认关闭</small></h3>${state}</div>
      <div class="avx-card"><h3>对哪些会话生效</h3>${scopeRows}${convs}</div>
      <div class="avx-card"><h3>这些情况始终留给你确认</h3><ul class="avx-m">${AUTO_KEEP.map(x => `<li>${x}</li>`).join('')}</ul></div></div>
      <div class="avx-card fill"><h3>自动发出的记录</h3>${log}</div></div>`;
  }
  function autoDialog() {
    const b = autoBox;
    return `<div class="avx-ov"><div class="avx-md sm" data-auto-dialog><div class="avx-mh"><h2>开启免确认自动回复？</h2></div><div class="avx-mb">
      <p>开启后，「${esc(b.name)}」写好的回复会<b>不经你确认、以你的身份直接发出</b>。请先了解：</p>
      <ul><li>消息会以你的 WeLink 账号直接发出，对方看到的就是你发的（开头带「🤖【${esc(b.prefix)}】」标记）。</li>
      <li>分身可能答错、误解对方意思，或说出不该说的内容；发出后只能尽快撤回。</li>
      <li>群聊里影响范围更大，一句错话所有人都看得到。</li>
      <li>建议只对私聊或几个特定会话开启（默认「只私聊」）；回上级、应承事情、敏感内容仍会留给你确认。</li>
      <li>可以随时关闭：分身页头和「自动回复」页签都有「关闭自动回复」，一点即停。</li></ul>
      <label class="avx-line mt"><input type="checkbox" data-chg="auto-ack" ${b.ack ? 'checked' : ''}> 我已了解上述风险，自行承担自动发出的内容</label>${b.error ? `<div class="avx-bn r slim" data-auto-error>没有开启：${esc(b.error)}</div>` : ''}</div>
      <div class="avx-mf"><button class="avx-btn" data-av="auto-no">取消</button><button class="avx-btn dd" data-av="auto-yes" ${b.ack && !busy ? '' : 'disabled'}>${busy ? '正在开启…' : '确认开启'}</button></div></div></div>`;
  }
  async function autoSet(payload, done) {
    const r = await run(payload.on === true ? '正在开启自动回复' : payload.on === false ? '正在关闭自动回复' : '正在保存', 'auto-send', { avatarId: sel, ...payload });
    if (r && done) flash(done);
    return r;
  }
  function confirmDialog() { return `<div class="avx-ov" data-keep="confirm"><div class="avx-md sm"><div class="avx-mh"><h2>${esc(confirmBox.title)}</h2></div><div class="avx-mb">${esc(confirmBox.body)}</div><div class="avx-mf"><button class="avx-btn" data-av="confirm-no">取消</button><button class="avx-btn dd" data-av="confirm-yes">${esc(confirmBox.yes)}</button></div></div></div>`; }
  function wizard() {
    if (wiz.step === 'run') {
      const p = data?.prep, steps = p?.steps || ['准备中'], at = p?.at ?? 0;
      return `<div class="avx-ov"><div class="avx-md sm"><div class="avx-mh"><h2>正在创建「${esc(wiz.name)}」</h2></div><div class="avx-mb">${steps.map((s, i) => `<div class="avx-st ${i < at ? 'ok' : i === at ? 'now' : ''}"><i>${i < at ? '✓' : i + 1}</i>${esc(s)}</div>`).join('')}</div><div class="avx-mf"><p>第一次需要读取历史消息，通常几秒钟。</p></div></div></div>`;
    }
    const title = `<div class="avx-mh"><h2>新建分身</h2><span class="avx-ch">第 ${wiz.step} 步，共 2 步</span><button class="avx-x big" data-av="wiz-close" aria-label="关闭">×</button></div>`;
    if (wiz.step === 1) return `<div class="avx-ov"><div class="avx-md">${title}<div class="avx-mb"><p class="avx-m">选一个最接近的用途，之后什么都能改。</p><div class="avx-tpls wide">${TEMPLATES.map(tplCard).join('')}</div></div></div></div>`;
    seedWizard();
    const watch = wiz.tpl === 'watch', dual = watch || wiz.tpl === 'draft', need = wiz.tpl === 'qa' || wiz.tpl === 'blank' || (dual && wiz.kind === 'pick'), groups = targets?.groups || [], people = targets?.people || [], ready = !need || wiz.targets.length > 0, rows = data?.backends?.rows || [];
    const bar = targets?.stale || targetsFailed ? targetsBar() : '';
    const chosen = wiz.targets.length ? `<label class="avx-lb">已选 ${wiz.targets.length} 个</label><div class="avx-chips">${wiz.targets.slice(0, 8).map(x => `<span class="avx-pk on">${esc(x.name)}<button class="avx-x" data-av="wiz-target" data-id="${esc(x.id)}" data-n="${esc(x.name)}" data-ty="${x.type}" aria-label="移除">×</button></span>`).join('')}${wiz.targets.length > 8 ? `<span class="avx-m">还有 ${wiz.targets.length - 8} 个，在下面名单里增删</span>` : ''}</div>` : '';
    // 两种模式：只看选中的（白名单，新进的群默认不看）/ 全部、排除几个（黑名单，新进的群默认会看）。两份名单各存各的，切换不互相串。
    const seg = watch ? `<div class="avx-seg">${[['pick', '只盯选中的（推荐）'], ['all', '全部会话']].map(([k, n]) => `<button class="${wiz.kind === k ? 'on' : ''}" data-av="wiz-kind" data-k="${k}">${n}</button>`).join('')}</div>`
      : dual ? `<div class="avx-seg">${[['all', '全部，排除几个'], ['pick', '只看选中的群']].map(([k, n]) => `<button class="${wiz.kind === k ? 'on' : ''}" data-av="wiz-kind" data-k="${k}">${n}</button>`).join('')}</div>` : '';
    const seedNote = dual && !watch && wiz.kind === 'pick' ? `<p class="avx-m">只看你选中的群和人${wiz.seedCount ? `（先替你选上了最近 @过你、消息最多的 ${wiz.seedCount} 个群）` : ''}：选中的群里仍只处理 @我 的消息；之后新进的群默认不看。</p>` : watch && wiz.seeded && wiz.seedCount ? `<p class="avx-m">先替你选上了最近 @过你、消息最多的 ${wiz.seedCount} 个群，点一下增删，可以多选。</p>` : watch ? '<p class="avx-m">点一下选中，可以多选；群多就搜名字。</p>' : '';
    const scopeHtml = need ? `<h3>${watch ? '盯哪几个群或人？' : '它管哪些群或人？'}</h3>${seg}${seedNote}${bar}${chosen}<label class="avx-lb">${wiz.tpl === 'qa' ? '已同步的群' : '已同步的群和人'}</label>${picker('wiz', wiz.tpl === 'qa' ? groups : [...groups, ...people], wiz.targets, 'wiz-target', wiz.tpl === 'qa' ? '搜索群名或群号' : '搜索群名、群号或人名')}`
      : `<h3>它会管这些</h3>${seg}<div class="avx-q mt">${watch ? '全部会话。新建的群和新联系人自动包含。' : '所有私聊，以及群里 @我 的消息。之后新进的群也自动包含。'}</div>${bar}<label class="avx-lb">不想让它看的群（可选${wiz.skip.length ? `，已排除 ${wiz.skip.length} 个` : ''}）</label>${picker('wiz-skip', groups, wiz.skip, 'wiz-skip', '搜索群名或群号')}`;
    return `<div class="avx-ov"><div class="avx-md">${title}<div class="avx-mb"><div class="avx-w2"><div>${scopeHtml}<p class="avx-m mt">${wiz.tpl === 'watch' ? '只提醒，不会替你发任何消息。' : '写好草稿后由你点发送，不会自动发言。'}</p></div>
      <div class="avx-card tint"><h3>已经替你配好</h3><div class="avx-li"><span>名字</span><small>${esc(wiz.name)}</small></div><div class="avx-li"><span>人设</span><small>${wiz.persona ? '你写的' : '从近期发言生成'}</small></div><div class="avx-li"><span>知识</span><small>${wiz.tpl === 'qa' ? '所选群的历史问答' : '最近的对话'}</small></div><div class="avx-li"><span>后端</span><small>${esc(gatewayOn()?.label || rows.find(r => r.id === wiz.account)?.label || '自动选择')}</small></div><button class="avx-btn s mt" data-av="wiz-adv">${wiz.adv ? '收起高级设置' : '高级设置'}</button>
      ${wiz.adv ? `<label class="avx-lb">名字</label><input class="avx-in" maxlength="30" data-wiz="name" value="${esc(wiz.name)}"><label class="avx-lb">前缀（🤖 保留，留空用默认）</label><input class="avx-in" maxlength="20" data-wiz="prefix" value="${esc(wiz.prefix)}"><label class="avx-lb">人设（留空自动生成）</label><textarea class="avx-ta" rows="2" data-wiz="persona">${esc(wiz.persona)}</textarea><label class="avx-lb">账号</label><select class="avx-in" data-chg="wiz-account">${rows.filter(r => r.usable && !r.gateway).map(r => `<option value="${esc(r.id)}" ${wiz.account === r.id ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}</select>` : ''}</div></div></div>
      <div class="avx-mf"><p>${!identityConfirmed ? '正在确认当前 WeLink 登录账号…' : ready ? '创建后马上开始工作，随时可以改或暂停。' : '至少选一个群或人。'}</p><button class="avx-btn" data-av="wiz-back">上一步</button><button class="avx-btn p" data-av="wiz-go" ${ready && identityConfirmed && (!wiz.owner || !confirmedOwner || wiz.owner === confirmedOwner) ? '' : 'disabled'}>创建分身</button></div></div></div>`;
  }

  // ---- 操作 ----
  const toggleIn = (list, entry) => (list.some(x => x.id === entry.id) ? list.filter(x => x.id !== entry.id) : [...list, entry]);
  // 「帮我盯消息」第一次看到名单时替本人先选几个群（只做一次；本人改过就不再动）。
  function seedWizard() {
    if (!wiz || !['watch', 'draft'].includes(wiz.tpl) || wiz.kind !== 'pick' || wiz.seeded || !(targets?.groups || []).length) return;
    if (targets?.owner && confirmedOwner && String(targets.owner) !== confirmedOwner) return;
    if (wiz.owner && confirmedOwner && wiz.owner !== confirmedOwner) return;
    wiz.seeded = true;
    if (wiz.targets.length) return;
    wiz.targets = suggestedFor(wiz.skip).map(x => ({ id: x.id, name: x.name, type: x.type }));
    wiz.seedCount = wiz.targets.length;
  }
  const scopeEntry = (av, x) => ({ id: x.id, name: x.name, type: x.type, action: x.leader ? 'draft' : av.action === 'watch' ? 'remind' : av.action });
  // 全选 / 取消全选 / 反选：作用于当前搜索出来的名单（含没翻到的页）。
  async function pickBulk(key, mode) {
    const st = pickers[key]; if (!st) return;
    const rows = pickRows(st);
    if (key === 'scope-skip') { const av = cur(); if (av) await save({ skip: bulkPick(av.skip || [], rows, mode) }); return; }
    if (key === 'scope') {
      const av = cur(); if (!av) return;
      const next = bulkPick(av.targets, rows, mode).map(x => av.targets.find(y => y.id === x.id) || scopeEntry(av, rows.find(y => y.id === x.id) || x));
      const ids = new Set(next.map(x => x.id)), skip = (av.skip || []).filter(y => !ids.has(y.id));
      await save({ targets: next, ...(skip.length < (av.skip || []).length ? { skip } : {}) }); return;
    }
    if (!wiz) return;
    const field = key === 'wiz-skip' ? 'skip' : 'targets';
    wiz[field] = bulkPick(wiz[field], rows, mode);
    if (field === 'targets') wiz.seeded = true;
    render();
  }
  function startWizard(tpl) {
    const t = TEMPLATES.find(x => x[0] === tpl);
    wiz = { owner: confirmedOwner, step: t ? 2 : 1, tpl: tpl || '', kind: tpl === 'watch' ? 'pick' : tpl === 'draft' ? 'all' : '', name: t && tpl !== 'blank' ? t[1] : '我的分身', targets: [], skip: [], adv: false, prefix: '', persona: '', account: 'auto', seeded: false, seedCount: 0 };
    delete pickers.wiz; delete pickers['wiz-skip'];
    void loadTargets(); render();
  }
  async function act(b, event) {
    const op = b.dataset.av, a = b.dataset.a, i = b.dataset.i, payload = { avatarId: a, itemId: i };
    if (op === 'new-ui') { setLegacyUi(false); return; }
    if (op === 'provider-settings') { openModelPickerInPlace(b, event); return; }
    if (op === 'repair-provider') { await repairProvider(b.dataset.account, b); return; }
    if (op === 'self-open') {
      if (!legacyMode && data?.avatars?.length && !s3View.state.initOpen) {
        selfView = false;
        s3View.state.subtab = 'portrait';
        s3View.state.portraitMode = 'self';
        s3View.state.menuOpen = false;
        wiz = null;
        render();
        void portrait.load();
        return;
      }
      selfView = true; wiz = null; render(); void portrait.load(); return;
    }
    if (op === 'self-back') {
      selfView = false;
      if (!legacyMode && s3View.state.subtab === 'portrait') s3View.state.subtab = 'overview';
      render();
      return;
    }
    if (op.startsWith('sd-')) { await portrait.act(op, b.dataset); return; }
    if (op === 'sel') {
      selfView = false; sel = b.dataset.id; tab = 'inbox'; logPage = 0; logPick = -1; scopePage = 0; inboxFit = 0; render(); return;
    }
    if (op === 'tab') {
      selfView = false; tab = b.dataset.k; logPage = 0; logPick = -1; scopePage = 0; autoPage = 0; inboxFit = 0; if (['scope', 'ctx', 'auto'].includes(tab)) void loadTargets(); if (tab === 'try' && cur()) void loadTryout(sel); if (tab === 'learn' && cur()) void loadLearned(sel, true); render(); return;
    }
    if (op === 'try-go') {
      selfView = false; sel = b.dataset.id; tab = 'try'; logPage = 0; logPick = -1; scopePage = 0; void loadTryout(sel); render(); return;
    }
    if (op.startsWith('try-')) { await tryAct(op, b); return; }
    if (op === 'item') { itemSel[b.dataset.k] = b.dataset.id; render(); return; }
    if (op === 'inbox-page') { const k = b.dataset.k || (sel === 'all' ? 'all' : sel); inboxPg[k] = Math.max(0, (inboxPg[k] || 0) + Number(b.dataset.d || 0)); delete itemSel[k]; render(); return; }
    if (op === 'batch') { startBatch(b.dataset.op === 'send' ? 'send' : 'drop'); return; }
    if (op === 'batch-stop') { if (batch?.running) { batch.stop = true; render(); } return; }
    if (op === 'batch-retry') {
      if (!batch || batch.running) return;
      const live = new Set((data?.items || []).map(keyOf));
      const list = batch.fails.filter(f => retryable(f) && live.has(f.key)).map(({ key, avatarId, itemId, who, text }) => {
        const t = edits[key] !== undefined ? String(edits[key]).trim() : text;
        return { key, avatarId, itemId, who, ...(t !== undefined ? { text: t } : {}) };
      });
      if (!list.length) { batch = null; inboxFit = 0; flash('没有需要重试的了，已被处理'); render(); return; }
      await runBatch(batch.op, list);
      return;
    }
    if (op === 'batch-close') { batch = null; inboxFit = 0; render(); return; }
    if (batch?.running && ['send', 'done', 'drop', 'remind-only', 'redraft', 'answered', 'fix-open'].includes(op)) { flash('批量处理进行中，完成后再单独操作这条'); render(); return; }
    if (op.startsWith('fix-') || op.startsWith('retarget-') || op === 'not-me' || op.startsWith('learn-')) { await fixAct(op, b); return; }
    if (op === 'targets-retry') { void loadTargets(false, { force: b.dataset.force === '1' }); return; }
    if (op === 'new') { startWizard(); return; }
    if (op === 'tpl') { if (wiz) { const keep = wiz; startWizard(b.dataset.t); wiz.account = keep.account; } else startWizard(b.dataset.t); return; }
    if (op === 'wiz-close') { wiz = null; if (!['scope', 'ctx'].includes(tab)) stopTargets(); render(); return; }
    if (op === 'wiz-back') { wiz.step = 1; render(); return; }
    if (op === 'wiz-adv') { wiz.adv = !wiz.adv; render(); return; }
    if (op === 'work-cwd-reset') { await pickWorkCwd(true); return; }
    if (op === 'work-cwd-pick') { await pickWorkCwd(); return; }
    if (op === 'wiz-kind') { wiz.kind = b.dataset.k === 'all' ? 'all' : 'pick'; render(); return; }
    if (op === 'pick-page') { const st = pickers[b.dataset.key]; if (st) st.page = Math.max(0, st.page + Number(b.dataset.d)); render(); return; }
    if (op === 'pick-bulk') { await pickBulk(b.dataset.key, b.dataset.m); return; }
    if (op === 'wiz-target' || op === 'wiz-skip') {
      const entry = { id: b.dataset.id, name: b.dataset.n, type: b.dataset.ty }, field = op === 'wiz-target' ? 'targets' : 'skip';
      wiz[field] = toggleIn(wiz[field], entry);
      if (op === 'wiz-target' && wiz.tpl === 'qa' && wiz.targets.length === 1) wiz.name = `${wiz.targets[0].name}答疑`.slice(0, 30);
      render(); return;
    }
    if (op === 'wiz-go') {
      const w = wiz;
      if (!w) return;
      if (!identityConfirmed) {
        flash('正在确认当前 WeLink 登录账号，请稍候再试');
        render(); return;
      }
      if (confirmedOwner && w.owner && w.owner !== confirmedOwner) {
        wiz = null;
        error = 'WeLink 登录账号已切换，请重新选择当前账号的会话后再创建';
        render(); return;
      }
      const expectedOwner = w.owner || confirmedOwner;
      w.step = 'run'; error = ''; render();
      try {
        // 只看选中的：不带排除名单（排除优先于选中，带上会把同时出现在两边的群悄悄漏掉）；全部模式：不带选中名单。
        const dual = w.tpl === 'watch' || w.tpl === 'draft', wide = dual && w.kind === 'all';
        const r = await call('create', { ...(expectedOwner ? { expectedOwner } : {}), tpl: w.tpl, name: w.name, targets: wide ? [] : w.targets, skip: dual && !wide ? [] : w.skip, ...(dual ? { kind: wide ? 'all' : 'pick' } : {}), ...(w.prefix.trim() ? { prefix: w.prefix } : {}), ...(w.persona.trim() ? { persona: w.persona } : {}), backend: { account: w.account, model: '' } });
        accept(r); sel = r.createdId; tab = 'inbox'; wiz = null; flash('分身已开始工作。想先看看效果，可以挑几道题试答，不会发到群里。', { op: 'tab', k: 'try', label: '先试答几道题看看效果' });
      } catch (e) { w.step = 2; error = e.message; }
      render(); return;
    }
    if (op === 'feedback') { await openFeedback(); return; }
    if (op === 'pause-all') { await run('正在处理', 'pause-all', { paused: !data.paused }); return; }
    if (op === 'relogin') { await runAny('正在检查', RECHECK); return; }
    if (op === 'retry-tick') { await retryTick(); return; }
    if (op === 'install-cli') { await installWelinkCli(); return; }
    if (op === 'scan') { openWelinkLogin(); return; }
    if (op === 'fix') { await fixAction(b.dataset.kind, b, event); return; }
    if (op === 'scope-page') { scopePage = Math.max(0, scopePage + Number(b.dataset.d)); render(); return; }
    // 「你可能已经回过」：本人确认后才结案。统一走 avatar:done 并带 action 标记；旧主进程忽略该字段，效果同样是从待确认里拿掉。
    if (op === 'answered') { if (await runAny('正在处理', ['done'], { ...payload, action: 'confirm-answered' })) { delete edits[`${a}|${i}`]; flash('已按你的确认结案'); } return; }
    if (op === 'toggle') { await save({ enabled: !cur().enabled }); return; }
    if (op === 'auto-open') { const a = cur(); if (a) { autoBox = { ack: false, name: a.name, prefix: a.prefix }; render(); } return; }
    if (op === 'auto-no') { autoBox = null; render(); return; }
    // 开启失败时原因写在弹层里（页面顶部的报错条会被遮罩挡住），按钮回到「确认开启」可重试。
    if (op === 'auto-yes') { if (!autoBox?.ack) return; autoBox.error = ''; const scopeNow = cur()?.autoSend?.scope || 'dm'; const r = await autoSet({ on: true, ack: true, scope: scopeNow }, '自动回复已开启，可随时关闭'); if (r) autoBox = null; else if (autoBox) { autoBox.error = error || '没有开启成功，请重试'; error = ''; } render(); return; }
    if (op === 'auto-off') { await autoSet({ on: false }, '自动回复已关闭，之后每条都等你确认'); return; }
    if (op === 'auto-conv-del') { const a = cur(); if (a) await autoSet({ convs: (a.autoSend?.convs || []).filter(x => x.id !== b.dataset.id) }); return; }
    if (op === 'auto-page') { autoPage = Math.max(0, autoPage + Number(b.dataset.d || 0)); render(); return; }
    if (op === 'remove') { confirmBox = { title: `删除「${cur().name}」？`, body: '它的配置、记忆和待确认事项都会删除，已发出的消息不受影响。', yes: '删除', run: async id => { await run('正在删除', 'remove', { avatarId: id }); }, id: sel }; render(); return; }
    if (op === 'confirm-no') { confirmBox = null; render(); return; }
    if (op === 'confirm-yes') { const c = confirmBox; confirmBox = null; render(); await c.run(c.id); return; }
    if (op === 'open-session') { const r = await call('session', { avatarId: sel }); if (!r.sessionId) { flash('分身会话还没启动，有新消息时会自动启动'); render(); return; } close(); await selectSession(r.sessionId); return; }
    if (op === 'att-zoom') {
      const it = rowOf(b.dataset.key);
      const att = (it?.attachments || []).find(x => x.id === b.dataset.att);
      if (att?.previewDataUrl) { imgPreview = { src: att.previewDataUrl, name: att.name, sizeText: att.sizeText }; render(); }
      return;
    }
    if (op === 'att-zoom-close') {
      if (event?.target?.closest?.('.avx-modal') && !event.target.closest('[data-av="att-zoom-close"].avx-x')) return;
      imgPreview = null; render(); return;
    }
    if (op === 'att-add') {
      const r = await run('正在添加附件', 'pick-attachment', payload);
      if (r && !r.canceled && Array.isArray(r.warnings) && r.warnings.length) { flash(r.warnings[0]); render(); }
      return;
    }
    if (op === 'att-del') { await run('正在移除附件', 'remove-attachment', { ...payload, attachmentId: b.dataset.att }); return; }
    if (op === 'att-kind') { await run('正在切换方式', 'toggle-attachment-kind', { ...payload, attachmentId: b.dataset.att, kind: b.dataset.kind }); return; }
    if (op === 'att-open') { try { await call('open-attachment', { ...payload, attachmentId: b.dataset.att }); } catch (e) { error = e.message; render(); } return; }
    if (op === 'send') {
      const key = b.dataset.key, curItem = data.items.find(x => keyOf(x) === key), text = (edits[key] ?? curItem?.draft ?? '').trim();
      const hasAtts = Array.isArray(curItem?.attachments) && curItem.attachments.length > 0;
      if (!text && !hasAtts) { error = '草稿是空的'; render(); return; }
      const r = await run('正在发送', 'send', { ...payload, text, ackRisk: !!ack[key] });
      // 回上级应承的二次确认是正常流程：中性提示写在草稿下面，按钮原地变「确认发送」，不用红色报错条。
      if (r?.needAck) { ack[key] = true; ackNote[key] = r.error || ''; error = ''; render(); return; }
      if (r?.partial) { error = r.error || '部分附件发送失败，可点「仅重试未发附件」继续'; render(); return; }
      if (r?.ok) { delete edits[key]; delete ack[key]; delete ackNote[key]; const attNote = r.attachmentsSent ? `（含 ${r.attachmentsSent} 个附件）` : ''; flash(r.edited ? `已发送${attNote}，你的改稿已存为范例` : `已发送${attNote}`, r.canRecall ? { op: 'recall', a, i, label: '撤回' } : null); render(); }
      return;
    }
    if (op === 'recall') {
      const r = await run('正在撤回', 'recall', payload);
      if (r?.partialRecall) { error = r.warning || '部分消息未撤回，可重试或到 WeLink 手动撤回'; render(); return; }
      if (r) { notice = null; flash('已撤回'); render(); }
      return;
    }
    if (['done', 'drop', 'remind-only', 'redraft'].includes(op)) { const r = await run('正在处理', op, payload); if (r) { delete edits[`${a}|${i}`]; delete ack[`${a}|${i}`]; if (op === 'redraft') flash(r.queued ? '分身正在处理别的消息，这条排在后面；写好会回到「待确认」，写不出也会说明原因' : '已交给分身起草，写好会回到「待确认」，写不出也会说明原因'); render(); } return; }
    if (op === 'log-filter') { logFilter = b.dataset.k; logPage = 0; logPick = -1; render(); return; }
    if (op === 'log-page') { logPage = Math.max(0, logPage + Number(b.dataset.d)); render(); return; }
    if (op === 'log-pick') { logPick = Number(b.dataset.i); render(); return; }
    const av = cur(); if (!av) return;
    if (op === 'kind') {
      const av = cur(), k = b.dataset.k;
      // 改成只盯几个、但还一个没选：先替本人选上建议的几个群，免得改完什么都不盯。
      if (av && k === 'pick' && av.kind !== 'pick' && !(av.targets || []).length) {
        if (!targets) await loadTargets();
        const act0 = av.action === 'watch' ? 'remind' : av.action, seed = suggestedFor(av.skip || []).map(x => ({ id: x.id, name: x.name, type: x.type, action: act0 }));
        await save({ kind: k, ...(seed.length ? { targets: seed } : {}) });
        flash(seed.length ? `已改成只盯选中的群：先替你选上 ${seed.map(x => x.name).join('、')}，在右侧增删。` : '已改成只盯选中的群：在右侧点选要盯的群或人。');
        return;
      }
      await save({ kind: k }); return;
    }
    if (op === 'scope-skip') {
      const av = cur(); if (!av) return;
      await save({ skip: toggleIn(av.skip || [], { id: b.dataset.id, name: b.dataset.n, type: b.dataset.ty }) }); return;
    }
    if (op === 'scope-target') {
      const av = cur(); if (!av) return;
      const x = [...(targets?.groups || []), ...(targets?.people || [])].find(y => y.id === b.dataset.id), kept = av.targets.filter(y => y.id !== b.dataset.id);
      const added = kept.length === av.targets.length && x;
      // 选中的同时从「不看」里拿掉：排除优先于选中，不拿掉就选了也不生效。
      await save({ targets: added ? [...kept, scopeEntry(av, x)] : kept, ...(added && (av.skip || []).some(y => y.id === x.id) ? { skip: av.skip.filter(y => y.id !== x.id) } : {}) }); return;
    }
    if (op === 'chip-del') { const f = b.dataset.f; await save({ [f]: av[f].filter(x => x.id !== b.dataset.id) }); return; }
    if (op === 'persona') {
      // 记下发起时的分身：生成途中切到别的分身，回包也只写回原来那个（不串分身）。
      const id = sel, r = await run('正在生成', 'persona', { avatarId: id });
      // 后端给了 personaNote 或生成完人设仍是空的：按钮旁留一句灰色说明，不再静默留空。
      if (r) { if (r.personaNote || !String(avatar(id)?.persona || '').trim()) personaNotes[id] = String(r.personaNote || '近期发言较少，暂未能自动归纳，可直接手写'); else { delete personaNotes[id]; if (sel === id) flash('已根据你的发言重新生成'); } }
      render(); return;
    }
    if (op === 'source') { const r = await call('pick-source', { type: b.dataset.t }); if (r.source) { await save({ sources: [...av.sources, r.source] }); flash('已添加，下一条消息开始使用'); render(); } return; }
    if (op === 'source-del') { await save({ sources: av.sources.filter((_, n) => n !== Number(b.dataset.i)) }); return; }
    // 部门 API key（网关）：写「功能使用的 Agent → 分身」那一项（所有分身共用）；点回 CodeAgent 账号时撤掉它。
    if (op === 'account' && b.dataset.id === 'api-gateway') { await setGateway({ kind: 'api-gateway', model: '' }, '已改用部门 API key，下一条消息起生效'); return; }
    if (op === 'account') { const back = accountSwitchChoice(data?.backends?.rows, data?.backends?.featureChoice); if (back && !(await setGateway(back))) return; await save({ backend: { ...av.backend, account: b.dataset.id, model: '' } }); return; }
    if (op === 'model' && gatewayOn()) { await setGateway({ kind: 'api-gateway', model: b.dataset.id }, '已换模型，下一条消息起生效'); return; }
    if (op === 'model') { await save({ backend: { ...av.backend, model: b.dataset.id, provider: b.dataset.provider || '', providerLabel: b.dataset.providerLabel || '', menuLabel: b.dataset.menuLabel || '' } }); return; }
    if (op === 'effort') { await save({ backend: { ...av.backend, effort: b.dataset.k } }); }
  }
  async function fixAct(op, b) {
    const key = b.dataset.key || '', fx = fixes[key];
    if (op === 'fix-open') { fixes[key] = { reason: '', text: '', saving: 0, err: '', mode: 'edit' }; delete retargetOpen[key]; render(); return; }
    if (op === 'fix-close') { if (!fx?.saving) delete fixes[key]; render(); return; }
    if (op === 'fix-reason' && fx) { fx.reason = b.dataset.k; fx.err = ''; render(); return; }
    if (op === 'fix-save') { await saveFix(key); return; }
    if (op === 'fix-redo') { await redoFix(key); return; }
    if (op === 'fix-adopt' && fx) { edits[key] = String(fx.result?.draft || ''); delete ack[key]; delete fixes[key]; flash('新稿已填回草稿框，确认后点「发送」'); render(); return; }
    if (op === 'fix-keep' && fx) { edits[key] = String(fx.oldText || ''); delete ack[key]; delete fixes[key]; flash(`已保留原稿；纠错卡 #${cardNo(fx.card)} 仍会用在以后的同类问题`); render(); return; }
    if (op === 'not-me') { await reassign(key, 'not_for_me'); return; }
    if (op === 'retarget-open') {
      const it = rowOf(key);
      if (!it || !candOf(it).length) { flash('同群近期没有别的提问可改选；如果整条都不用回，点「不是问我的，忽略」'); render(); return; }
      retargetOpen[key] = true; render(); return;
    }
    if (op === 'retarget-close') { delete retargetOpen[key]; render(); return; }
    if (op === 'retarget-pick') { const it = rowOf(key), c = it && candOf(it)[Number(b.dataset.n)]; if (c) await reassign(key, 'retarget', c); return; }
    const av = cur(); if (!av) return;
    const l = learnOf(av.id);
    if (op === 'learn-reload') { await loadLearned(av.id, true); return; }
    if (op === 'learn-page') { l.page = Math.max(0, l.page + Number(b.dataset.d)); l.pick = ''; render(); return; }
    if (op === 'learn-pick') { l.pick = b.dataset.id; render(); return; }
    if (op === 'learn-toggle') { await toggleCard(av.id, b.dataset.id); }
  }
  // 「反馈意见」：有选中的分身或问答时，先向主进程要一段脱敏后的现场（版本、分身配置、当前问答摘要、最近报错），预填进通用反馈弹窗，
  const FEEDBACK_BASE = '【分身反馈】\n我在用的模板：\n遇到的问题或建议：';
  function feedbackTarget() {
    const scopeKey = sel === 'all' ? 'all' : sel, it = itemSel[scopeKey] ? rowOf(itemSel[scopeKey]) : null;
    if (it && (sel === 'all' || it.avatarId === sel)) return { avatarId: it.avatarId, itemId: it.id, ...(it.external ? { external: true } : {}) };
    return sel !== 'all' && cur() ? { avatarId: sel } : null;
  }
  async function openFeedback() {
    const open = window.__hubFeedback?.open;
    if (!open) { showMessage('这个版本没有一键反馈入口'); return; }
    const target = feedbackTarget();
    let ctx = '';
    if (target?.avatarId) {
      let timer = null;
      try {
        const r = await Promise.race([ipcRenderer.invoke('avatar:feedback-context', target), new Promise(res => { timer = setTimeout(() => res(null), 4000); })]);
        if (r && r.ok !== false) ctx = String(r.text || r.context || r.description || '').trim();
      } catch { /* 旧主进程没有这个通道：用原模板 */ } finally { clearTimeout(timer); }
    }
    void open({ description: ctx ? `【分身反馈】\n遇到的问题或建议：\n\n—— 以下是自动附上的现场（已隐去姓名、工号、手机号和密钥，可删改）——\n${ctx.slice(0, 4000)}` : FEEDBACK_BASE });
  }
  function onInput(event) {
    const t = event.target;
    if (t.dataset.fixText !== undefined && fixes[t.dataset.fixText]) { const fx = fixes[t.dataset.fixText]; fx.text = t.value; const pv = document.getElementById('avx-fix-pv'); if (pv) pv.textContent = fixPreview(fx); const sv = root?.querySelector('[data-av="fix-save"]'); if (sv) sv.disabled = !!fx.saving || !fx.reason || !t.value.trim(); }
    // 批量发送进行中草稿只读（复审 P1）：防止改了却按批量开始时的旧稿发出、又被成功分支清掉。
    if (t.dataset.edit && !batch?.running) {
      edits[t.dataset.edit] = t.value; delete ack[t.dataset.edit];
      const it = data.items.find(x => keyOf(x) === t.dataset.edit), risk = document.getElementById('avx-risk');
      if (risk && it) risk.textContent = (it.flags || []).some(f => f === 'leader' || f === 'leader-present') && COMMIT_HINT.test(t.value) ? '这句话可能在向上级应承一件事，请确认后再发。' : '';
    }
    if (t.dataset.sdEdit !== undefined) portrait.input(t.value);
    if (t.dataset.wiz) wiz[t.dataset.wiz] = t.value;
    if (t.dataset.pickQ && !event.isComposing) onPickQuery(t);
    if ('tryAsk' in t.dataset && cur()) tryOf(sel).ask = t.value;
    if ('tryNote' in t.dataset && cur()) tryOf(sel).note = t.value;
    if (t.dataset.save === 'prefix') { const p = document.getElementById('avx-preview'); if (p) p.textContent = `🤖【${t.value.trim()}】张三 关于『导出纪要』：在纪要页右上角选导出，格式选 Word。`; }
  }
  async function onChange(event) {
    const t = event.target, c = t.dataset.chg, av = cur();
    if (t.dataset.ipick !== undefined) { if (t.checked) picked.add(t.dataset.ipick); else picked.delete(t.dataset.ipick); render(); return; }
    if (t.dataset.ipickAll !== undefined) { for (const k of pageRowsOf(t.dataset.ipickAll)) { if (t.checked) picked.add(k); else picked.delete(k); } render(); return; }
    if (c === 'sd-apply') { await portrait.change(c, t); return; }
    if (t.dataset.save && av) { if (t.dataset.save === 'persona' && t.value.trim()) delete personaNotes[av.id]; if (t.value !== av[t.dataset.save]) { t.blur(); await save({ [t.dataset.save]: t.value }); flash('已保存'); render(); } return; }
    if (!c) return;
    if (c === 'wiz-account') { wiz.account = t.value; render(); return; }
    if (c === 'auto-ack') { if (autoBox) { autoBox.ack = t.checked; render(); } return; }
    if (c === 'try-consent' && av) { const x = tryOf(av.id); x.consent[t.dataset.id] = t.checked; if (t.checked && x.hint === TRY_CONSENT_HINT) x.hint = ''; render(); return; }
    if (!av) return;
    const nameOf = id => [...(targets?.groups || []), ...(targets?.people || [])].find(x => x.id === id);
    if (c === 'target') {
      const x = nameOf(t.dataset.id), kept = av.targets.filter(y => y.id !== t.dataset.id);
      await save({ targets: t.checked && x ? [...kept, { id: x.id, name: x.name, type: x.type, action: x.leader ? 'draft' : av.action === 'watch' ? 'remind' : av.action }] : kept }); return;
    }
    if (c === 'target-action') { await save({ targets: av.targets.map(y => (y.id === t.dataset.id ? { ...y, action: t.value } : y)) }); return; }
    if (c === 'action') { await save({ action: t.value }); return; }
    if (c === 'at') { await save({ atOnly: t.checked }); return; }
    if (c === 'hide') { await save({ hideModel: t.checked }); return; }
    if (c === 'auto-scope') { await autoSet({ scope: t.value }, '已保存自动回复范围'); return; }
    if (c === 'auto-conv-add' && t.value) { const x = nameOf(t.value); if (x) await autoSet({ convs: [...(av.autoSend?.convs || []), { id: x.id, name: x.name, type: x.type }] }); return; }
    if (c === 'chip-add' && t.value) { const x = nameOf(t.value), f = t.dataset.f; if (x) await save({ [f]: [...av[f], { id: x.id, name: x.name, type: x.type }] }); }
  }

  // 「已用 N 秒」每秒走一格：只改这几个数字，不整页重画（不打断正在编辑的草稿）。
  function tickClock() {
    if (!isOpen()) return;
    root?.querySelectorAll('[data-since]').forEach(e => { const at = Number(e.dataset.since); if (at) e.textContent = span(Math.max(0, Date.now() - at)) || '0 秒'; });
  }
  function open() {
    build(); closeOtherPanels(); page.hidden = false; document.body.classList.add('avatar-page-open');
    window.setShellNavActive?.('avatar'); place();
    identityConfirmed = false;
    checking = true; autoRechecked = false; mountCliInstallProgress(); render(); void load({ first: true }); void loadTargets();
    clearInterval(clockTimer); clockTimer = setInterval(tickClock, 1000); clockTimer.unref?.();
  }
  function close() { stopTargets(); clearInterval(clockTimer); clockTimer = null; unmountCliInstallProgress(); if (!page || page.hidden) return; page.hidden = true; document.body.classList.remove('avatar-page-open'); }
  const hasUnresolvedTargets = () => Array.isArray(targets?.people) && targets.people.some(p => p && p.id && (!p.name || p.name === p.id || looksLikeAccount(p.name)));
  // 正在装 welink-cli 时不跟着通知重查重画（装的过程会连发状态变化，重画会打断进度显示）；装完自己会重查一次。
  const onChanged = () => {
    if (!isOpen() || busy || batch?.running || cliInstall?.busy) return;
    void load({ soft: true });
    if (!targetsLoading && hasUnresolvedTargets()) void loadTargets();
  };
  // 助理那边登录状态或姓名缓存更新了：跟着软刷新；登录状态不对时自动重新检查一次；蒸馏页因未登录停住时也顺手刷新。
  const onAssistantChanged = () => {
    if (!isOpen() || cliInstall?.busy || batch?.running) return;
    void loadWelinkAuth();
    const viewingSelf = selfView || (!legacyMode && s3View?.state?.subtab === 'portrait' && s3View?.state?.portraitMode !== 'group');
    if (viewingSelf && portrait.st.status?.reason && /登录/.test(portrait.st.status.reason)) void portrait.load();
    if (!busy && data && !data.missing && (!data.available || welinkNeedsLogin())) { void runAny('', RECHECK).catch(() => {}); return; }
    if (!busy && data?.available) {
      void load({ soft: true });
      if (!targetsLoading && hasUnresolvedTargets()) void loadTargets();
    }
  };
  // 跳转后台（renderer/backstage-jump.js）：右上角「后台」看这个分身的答题会话；返回时回到分身页，原来选中的分身和页签不变。
  backstage.registerBackstageSource('avatar', {
    label: '分身',
    // 自检用：当前选中分身的报错（第 1 批的失败归类 failure 优先，其次 state.error）。
    // 优先用第 1 批已归类好的 failure（全局 activeFailure 或这个分身的）；没有才把 state.error 交给通用分类。
    diagnose: () => {
      const a = sel !== 'all' ? cur() : null, f = a?.state?.failure || data?.activeFailure || null, agent = data?.preflight?.agent;
      const none = agent && agent.ok === false && agent.source === 'none';
      return { failure: f, error: f ? (f.raw || f.headline || '') : (a?.state?.error || ''), area: 'codeagent', capability: none ? { codeagent: false, api: false } : {} };
    },
    emptyText: '这个分身还没有后台会话：有新消息要它处理时会自动起会话，到时就能跳过去看。',
    reopen: () => open(),
    // 会话未起或已退出：复用分身既有拉起逻辑就地起一个再进真实终端。
    recreate: async () => {
      if (!sel || sel === 'all') throw new Error('请先选中一个分身，再打开它的后台终端');
      const r = await call('open-session', { avatarId: sel });
      return r?.sessionId || '';
    },
  });
  ipcRenderer.on?.('avatar:changed', onChanged);
  ipcRenderer.on?.('company-assistant:changed', onAssistantChanged);
  // 同页「⚙ Agent」或设置里改了功能 Agent / API 源：后端卡与自检状态跟着就地刷新。
  ipcRenderer.on?.('feature-agents:changed', onChanged);
  ipcRenderer.on?.('company-api:changed', onChanged);
  return { open, close, isOpen, destroy() {
    close(); portrait.destroy();
    clearLoginFocus(); window.removeEventListener('resize', onResize); ipcRenderer.removeListener?.('avatar:changed', onChanged); ipcRenderer.removeListener?.('company-assistant:changed', onAssistantChanged); ipcRenderer.removeListener?.('feature-agents:changed', onChanged); ipcRenderer.removeListener?.('company-api:changed', onChanged); page?.remove(); page = null;
  } };
}

// 点回 CodeAgent 账号卡时「功能使用的 Agent → 分身」要存成什么（R49-2 窄复审 P2-1）：网关行此刻选中（手动选的或自动默认）
// 或存着部门 key 选择时，存明确的 CodeAgent；只撤掉选择（null）的话，没有可用 CodeAgent 时自动默认会马上把部门 key 盖回来。
// 返回 null 表示不用改。
// 正走部门 key 或 Claude Code 外壳线路（选过的或自动默认）时点回 CodeAgent 账号卡：存明确的 CodeAgent，不被自动默认盖回。
function accountSwitchChoice(rows, featureChoice = null) {
  const onHarness = !!featureChoice?.ifacePick || featureChoice?.selected?.kind === 'claude' || featureChoice?.choice?.kind === 'claude';
  return onHarness || (Array.isArray(rows) ? rows : []).some(r => r && r.gateway && (r.selected || r.configured)) ? { kind: 'codeagent', model: '' } : null;
}

// 批量选：mode = all（把 rows 都选上）/ none（把 rows 都取消）/ invert（rows 里选中的取消、没选的选上）。rows 之外已选的保持不动。
function bulkPick(chosen, rows, mode) {
  const list = Array.isArray(chosen) ? chosen : [], scope = (Array.isArray(rows) ? rows : []).filter(x => x && x.id);
  const inScope = new Set(scope.map(x => x.id)), had = new Set(list.map(x => x.id)), prior = new Map(list.map(x => [x.id, x]));
  const keep = list.filter(x => !inScope.has(x.id));
  const pickedIn = mode === 'none' ? [] : scope.filter(x => (mode === 'invert' ? !had.has(x.id) : true));
  return [...keep, ...pickedIn.map(x => prior.get(x.id) || { id: x.id, name: x.name || x.id, type: x.type })];
}

module.exports = { bulkPick, accountSwitchChoice, createAvatarPage, paginate, inboxSize, waited, scopeText, modeText, scopeSummary, humanScanError, tryoutLow, externalRows, markCards, cardNo };
