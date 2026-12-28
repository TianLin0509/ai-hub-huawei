'use strict';
// 数字分身 · 新版默认界面（对话主页风 S3）：
// 左栏：我的数字分身（鲸鱼娘立绘 + 自动回复总开关）+ 值守会话名册（清爽矢量图标 + 长群名中间省略，点击按会话过滤动态）+ 底部「+ 管理回复范围」
// 右栏：顶部 7 个清晰子页签（对话动态 / 回复范围 / 权限护栏 / 风格定制 / 上下文 / 沙盒试答 / 我的画像）+ 模型状态与 ⋯ 菜单（支持一键切回旧版）
// 严守：零外网依赖、零硬编码颜色（样式全引 --hw-*）、1440×900 一屏不溢出、老用户数据 100% 原地兼容。

const F = require('../core/avatar/fleet-rules');
const R = require('../core/avatar/rules');

const WHALE_SRC = 'assets/avatar/twin-whale.png';
const TWIN_3D_SRC = 'assets/avatar/twin-3d.png';

const SUBTABS = [
  ['overview', '对话动态'],
  ['scope', '回复范围'],
  ['perm', '权限护栏'],
  ['custom', '风格定制'],
  ['ctx', '上下文'],
  ['try', '沙盒试答'],
  ['portrait', '我的画像'],
];

const STATUS_PRESETS = [
  ['预设：正常值守', '正常值守，常规咨询直接自动答复'],
  ['预设：会议忙碌', '当前正在参加评审会议，急事请直接打语音'],
  ['预设：休假代答', '今日休假，常规问题由分身代答，紧急事务请联系组内接口同事'],
];

const CHK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const UP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
const MORE_SVG = '<svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="9" r="1.5"/><circle cx="9" cy="9" r="1.5"/><circle cx="14.5" cy="9" r="1.5"/></svg>';
const ALL_CHAT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.9-.9L4 21l1.4-4.2A8.5 8.5 0 1 1 21 12Z"/><path d="M8.5 10.5h7M8.5 14h4.5"/></svg>';
const GROUP_CHAT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9.5" cy="8.5" r="3"/><path d="M3.5 18.5a6 6 0 0 1 12 0"/><circle cx="16.5" cy="9.5" r="2.3"/><path d="M16.2 14.2a4.6 4.6 0 0 1 4.3 4.3"/></svg>';
const DM_CHAT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19a7 7 0 0 1 14 0"/></svg>';

const LEGACY_REMIND_HINT_RE = /（(?:这里的动作设的是「提醒」[^）]*|当前设为「仅提醒」[^）]*)）/g;
const WAS_CONFIG_REMIND_RE = /这里的动作设的是「提醒」|当前设为「仅提醒」/;

function cleanRemindWhy(raw) {
  return String(raw || '').replace(LEGACY_REMIND_HINT_RE, '').trim();
}

function stableTintIndex(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return h % 6;
}

function charDisplayWidth(ch) {
  const cp = ch.codePointAt(0) || 0;
  return cp > 0x7f ? 2 : 1;
}

// 左侧栏长群名中间省略：保留前缀与末尾区分字符（如系列群尾号），避免截断后撞脸。
function middleEllipsis(raw, maxUnits = 16) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const chars = [...s];
  const widths = chars.map(charDisplayWidth);
  const total = widths.reduce((a, b) => a + b, 0);
  if (total <= maxUnits) return s;
  const headBudget = Math.floor((maxUnits - 2) * 0.48);
  const tailBudget = Math.max(4, maxUnits - 2 - headBudget);
  let headEnd = 0, hw = 0;
  while (headEnd < chars.length && hw + widths[headEnd] <= headBudget) {
    hw += widths[headEnd];
    headEnd += 1;
  }
  if (headEnd === 0 && chars.length) headEnd = 1;
  let tailStart = chars.length, tw = 0;
  while (tailStart > headEnd && tw + widths[tailStart - 1] <= tailBudget) {
    tailStart -= 1;
    tw += widths[tailStart];
  }
  if (tailStart <= headEnd) return s;
  const head = chars.slice(0, headEnd).join('').replace(/\s+$/, '');
  const tail = chars.slice(tailStart).join('').replace(/^\s+/, '');
  return `${head}…${tail}`;
}

const STATUS_LIKE_RE = /开会|会议|评审|外出|出差|休假|请假|不在|忙碌|语音|电话|勿扰|下班|午休|回来了|正常值守/;
const RULE_LIKE_RE = /如果|遇到|有人问|当同事|统一回|统一答|不要答|一律|规则|口径|转草稿|别答应/;

function classifyQuickInstruction(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (STATUS_LIKE_RE.test(s) && !RULE_LIKE_RE.test(s) && s.length <= 120) {
    return { kind: 'status', text: s };
  }
  return { kind: 'rule', title: '对话交代规则', desc: s };
}

function createAvatarS3View(deps) {
  const {
    esc, when, paginate,
    getData, getOwner, isIdentityConfirmed, getTargets, setTargets, getSel, setSel, getCur,
    getBusy, getError, setError, getNotice, flash,
    call, run, runAny, save, autoSet, loadTargets,
    openModelPickerInPlace, openWelinkLogin, installWelinkCli,
    welinkCliMissing, welinkNeedsLogin, getCliInstall, getChecking,
    renderSelfPortrait, loadSelfPortrait,
    openFeedback,
    setLegacyUi, openLegacyWizard,
    getTryOf, loadTryout, runTryout, tryAct,
    getLearnOf, loadLearned, toggleCard,
    getEdits, setEdit, getAck, getAckNote,
    getFixes, renderFixPanel, confirm,
    pickWorkCwd, render, failureBox, extList, keyOf,
  } = deps;

  const st = {
    owner: '',
    subtab: 'overview',
    portraitMode: 'self',
    chatFilter: 'all',
    menuOpen: false,
    initOpen: false,
    initEditingId: '',
    initOriginalKind: '',
    initScopeEdited: false,
    initSeededOwner: '',
    initUserTouched: false,
    initTargets: [],
    initAutoReply: true,
    initConfirmAllDm: false,
    initExpandConfirmSig: '',
    initLiveStatus: '',
    initQ: '',
    composerMode: 'teach', // 'teach' | 'try'
    quickAsk: '',
    quickNotes: [], // 本次会话在动态流里的即时交代回执气泡
    editingDrafts: {},
    scopeFilter: 'all',
    scopeQ: '',
    scopeLeftPg: 0,
    scopeRightPg: 0,
    ruleAdderOpen: false,
    newRuleTitle: '',
    newRuleDesc: '',
    customRightPg: 0,
    qaAdderOpen: false,
    newQaQ: '',
    newQaA: '',
    ctxRightPg: 0,
    auditPg: 0,
    draftInputs: {}, // 未失焦保存的表单草稿：key -> string
  };

  function ensureSelectedAvatar() {
    const d = getData();
    if (!d?.avatars?.length) return null;
    let cur = getCur();
    if (!cur) {
      setSel(d.avatars[0].id);
      cur = getCur() || d.avatars[0];
    }
    return cur;
  }

  function currentOwner() {
    const d = getData();
    return String(d?.owner || d?.login?.uid || getOwner?.() || '').trim();
  }

  function resetForOwner(nextOwner = '') {
    st.owner = String(nextOwner || '').trim();
    st.portraitMode = 'self';
    st.chatFilter = 'all';
    st.menuOpen = false;
    st.initOpen = false;
    st.initEditingId = '';
    st.initOriginalKind = '';
    st.initScopeEdited = false;
    st.initSeededOwner = '';
    st.initUserTouched = false;
    st.initTargets = [];
    st.initAutoReply = true;
    st.initConfirmAllDm = false;
    st.initExpandConfirmSig = '';
    st.initLiveStatus = '';
    st.initQ = '';
    st.quickAsk = '';
    st.quickNotes = [];
    st.editingDrafts = {};
    st.draftInputs = {};
    st.scopeFilter = 'all';
    st.scopeQ = '';
    st.scopeLeftPg = 0;
    st.scopeRightPg = 0;
    st.ruleAdderOpen = false;
    st.newRuleTitle = '';
    st.newRuleDesc = '';
    st.qaAdderOpen = false;
    st.newQaQ = '';
    st.newQaA = '';
  }

  function syncOwner(explicitOwner = '') {
    const next = String(explicitOwner || currentOwner()).trim();
    if (!next) return;
    if (st.owner && st.owner !== next) {
      resetForOwner(next);
      return;
    }
    if (!st.owner) st.owner = next;
  }

  function targetsMatchOwner(tg) {
    if (!tg) return false;
    const curO = currentOwner() || st.owner;
    const tgO = String(tg.owner || '').trim();
    if (curO && tgO && curO !== tgO) return false;
    return true;
  }

  function allKnownChats() {
    const tg = getTargets();
    if (!targetsMatchOwner(tg)) return [];
    const groups = (tg?.groups || []).map(g => ({ ...g, type: 'group' }));
    const people = (tg?.people || []).map(p => ({ ...p, type: 'user' }));
    const map = new Map();
    for (const c of [...groups, ...people]) {
      if (c && c.id && !map.has(c.id)) map.set(c.id, c);
    }
    return [...map.values()];
  }

  function seedInitIfNeeded() {
    syncOwner();
    if (st.initUserTouched || st.initEditingId) return;
    const d = getData(), tg = getTargets();
    // 推荐预选（推荐群 + 前两名联系人）仅用于新建分身；编辑已有分身时绝不自动塞入额外群聊或私聊（高危 2）。
    if (d?.avatars?.length) return;
    if (!targetsMatchOwner(tg)) return;
    const sig = `${st.owner}|${d?.avatars?.length || 0}|${(tg?.groups || []).length}|${(tg?.people || []).length}`;
    if (st.initSeededOwner === sig) return;
    if (!(tg?.groups?.length || tg?.people?.length)) return;
    st.initSeededOwner = sig;
    if (st.initTargets.length) return;
    const sugG = (tg?.suggested || []).slice(0, 3).map(g => ({ id: g.id, name: g.name, type: 'group' }));
    const sugP = (tg?.people || []).filter(p => !p.leader).slice(0, 2).map(p => ({ id: p.id, name: p.name, type: 'user' }));
    const seen = new Set();
    st.initTargets = [...sugG, ...sugP].filter(x => {
      if (!x.id || seen.has(x.id)) return false;
      seen.add(x.id);
      return true;
    });
  }

  function isAvatarAutoActive(av, d) {
    return !!(av?.autoSend?.on && av?.enabled && !d?.paused && (av?.permissions?.autoText !== false));
  }

  function targetModeOf(av, t) {
    if (!t) return 'draft';
    if (t.action === 'remind' || t.action === 'watch') return 'remind';
    const autoOn = !!(av?.autoSend?.on && (av?.permissions?.autoText !== false));
    if (!autoOn) return 'draft';
    return F.isTargetAuto(av, t) ? 'auto' : 'draft';
  }

  function convConfigOf(av, d, convId, isGroup, leader = false) {
    const autoActive = isAvatarAutoActive(av, d);
    const useTargets = av?.kind === 'pick' || av?.kind === 'dm_pick';
    const t = useTargets ? (av?.targets || []).find(x => x.id === convId) : null;
    if (t) {
      const rawMode = targetModeOf(av, t);
      const mode = rawMode === 'remind' ? 'remind' : (leader ? 'draft' : rawMode);
      const isRemindCfg = t.action === 'remind' || t.action === 'watch';
      return { configured: true, mode, inTargets: true, canSetConvDraft: isRemindCfg, canUpgradeAvatarDraft: false };
    }
    const coveredByWide = av?.kind === 'all'
      || (av?.kind === 'groups' && isGroup)
      || ((av?.kind === 'dm' || av?.kind === 'dm_pick') && !isGroup);
    if (coveredByWide) {
      const ov = !useTargets ? (av?.convOverrides || []).find(x => x.id === convId) : null;
      if (ov) {
        const rawMode = targetModeOf(av, ov);
        const mode = rawMode === 'remind' ? 'remind' : (leader ? 'draft' : rawMode);
        const isRemindCfg = ov.action === 'remind' || ov.action === 'watch';
        return { configured: true, mode, inTargets: false, canSetConvDraft: isRemindCfg, canUpgradeAvatarDraft: false };
      }
      if (av.action === 'remind' || av.action === 'watch') {
        return { configured: true, mode: 'remind', inTargets: false, canSetConvDraft: true, canUpgradeAvatarDraft: false };
      }
      const autoCovered = !leader && autoActive && (
        av.autoSend?.scope === 'all'
        || (av.autoSend?.scope === 'dm' && !isGroup)
        || (av.kind === 'dm_pick' && !isGroup && av.autoSend?.scope === 'convs')
      );
      return { configured: true, mode: autoCovered ? 'auto' : 'draft', inTargets: false, canSetConvDraft: false, canUpgradeAvatarDraft: false };
    }
    return { configured: false, mode: 'draft', inTargets: false, canSetConvDraft: false, canUpgradeAvatarDraft: false };
  }

  function watchedRosterOf(av, d) {
    const map = new Map();
    const known = new Map(allKnownChats().map(c => [c.id, c]));
    const pendingForAv = [...extList(), ...(d?.items || [])].filter(x => !x.avatarId || x.avatarId === av.id);
    const itemsByConv = new Map();
    for (const it of pendingForAv) {
      if (!it.conv) continue;
      if (!itemsByConv.has(it.conv)) itemsByConv.set(it.conv, []);
      itemsByConv.get(it.conv).push(it);
    }
    const useTargets = av?.kind === 'pick' || av?.kind === 'dm_pick';
    if (useTargets) {
      for (const t of av?.targets || []) {
        const meta = known.get(t.id);
        const cfg = convConfigOf(av, d, t.id, t.type !== 'user', !!meta?.leader);
        map.set(t.id, {
          id: t.id,
          name: t.name || meta?.name || t.id,
          type: t.type === 'user' ? 'user' : 'group',
          leader: !!meta?.leader,
          atOnly: typeof t.atOnly === 'boolean' ? t.atOnly : !!av.atOnly,
          mode: cfg.mode,
          inTargets: true,
        });
      }
    }
    for (const it of pendingForAv) {
      if (!it.conv || map.has(it.conv)) continue;
      const meta = known.get(it.conv);
      const convItems = itemsByConv.get(it.conv) || [];
      const leader = !!meta?.leader || convItems.some(x => (x.flags || []).some(f => f === 'leader' || f === 'leader-present'));
      const cfg = convConfigOf(av, d, it.conv, !!it.group, leader);
      const onlyReminds = convItems.length > 0 && convItems.every(x => !x.external && x.state === 'remind');
      map.set(it.conv, {
        id: it.conv,
        name: it.convName || it.who || it.conv,
        type: it.group ? 'group' : 'user',
        leader,
        atOnly: !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (onlyReminds ? 'remind' : 'draft'),
        inTargets: cfg.inTargets,
      });
    }
    for (const lg of (av?.autoLog || []).slice(0, 12)) {
      if (!lg.conv || map.has(lg.conv)) continue;
      const meta = known.get(lg.conv);
      const cfg = convConfigOf(av, d, lg.conv, !!lg.group, !!meta?.leader);
      map.set(lg.conv, {
        id: lg.conv,
        name: lg.group ? (lg.where || meta?.name || lg.conv) : (lg.who || meta?.name || lg.conv),
        type: lg.group ? 'group' : 'user',
        leader: !!meta?.leader,
        atOnly: !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (meta?.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
        inTargets: cfg.inTargets,
      });
    }
    for (const lg of (av?.log || []).filter(r => r.act === 'sent' || r.act === 'recalled' || r.act === 'auto-sent').slice(0, 12)) {
      if (!lg.conv || map.has(lg.conv)) continue;
      const meta = known.get(lg.conv);
      const cfg = convConfigOf(av, d, lg.conv, !!lg.group, !!meta?.leader);
      map.set(lg.conv, {
        id: lg.conv,
        name: lg.group ? (lg.where || meta?.name || lg.conv) : (lg.who || meta?.name || lg.conv),
        type: lg.group ? 'group' : 'user',
        leader: !!meta?.leader,
        atOnly: !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (meta?.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
        inTargets: cfg.inTargets,
      });
    }
    if (st.chatFilter !== 'all' && !map.has(st.chatFilter) && known.has(st.chatFilter)) {
      const meta = known.get(st.chatFilter);
      const cfg = convConfigOf(av, d, meta.id, meta.type !== 'user', !!meta.leader);
      map.set(st.chatFilter, {
        id: meta.id,
        name: meta.name || meta.id,
        type: meta.type === 'user' ? 'user' : 'group',
        leader: !!meta.leader,
        atOnly: !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (meta.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
        inTargets: cfg.inTargets,
      });
    }
    return [...map.values()];
  }

  function statusStripHtml() {
    const d = getData(), pf = d?.preflight;
    const w = pf?.welink, g = pf?.agent;
    const wlOk = w ? w.state === 'online' : !!d?.login?.ok;
    const wlChecking = getChecking() || w?.state === 'checking';
    const wlText = wlChecking ? '正在检查 WeLink' : welinkCliMissing() ? 'WeLink 缺组件' : wlOk ? 'WeLink 已连接' : 'WeLink 要登录';
    const modelLabel = g?.ok ? String(g.label || '内部模型已就绪').replace(/（配置已确认.*$/, '').slice(0, 30) : '模型未就绪 · 点击配置';
    return `<div class="avx-hstat s3-hstat">
      <span class="s3-pill ${wlOk ? 'ok' : 'warn'}"><i class="s3-dot"></i>${esc(wlText)}</span>
      ${!wlOk && !wlChecking && !welinkCliMissing() ? '<button type="button" class="s3-link-btn" data-av="scan">去登录</button>' : ''}
      ${d?.available ? `<button type="button" class="s3-pill ${g?.ok ? '' : 'err'}" data-s3="pick-model" title="${esc(g?.label || '点击切换分身使用的模型')}"><i class="s3-dot ${g?.ok ? 'ok' : 'err'}"></i>${esc(modelLabel)}</button>` : ''}
    </div>`;
  }

  function renderBanners() {
    const d = getData(), err = getError(), notice = getNotice();
    const out = [];
    if (err) out.push(`<div class="s3-bn err"><span>${esc(err)}</span><button type="button" class="s3-link-btn" data-s3="clear-err">知道了</button></div>`);
    if (notice) {
      const actBtn = notice.action ? `<button type="button" class="s3-btn sm" data-av="${esc(notice.action.op)}" data-a="${esc(notice.action.a || '')}" data-i="${esc(notice.action.i || '')}" data-k="${esc(notice.action.k || '')}">${esc(notice.action.label)}</button>` : '';
      out.push(`<div class="s3-bn info"><span>${esc(notice.text)}</span>${actBtn}</div>`);
    }
    if (d?.available) {
      if (d.paused) out.push('<div class="s3-bn warn"><span><b>数字分身已全部暂停</b> · 暂停期间不读取新消息、不自动回复。</span><button type="button" class="s3-btn sm pri" data-av="pause-all">立即恢复</button></div>');
      else if (d.activeFailure) out.push(failureBox(d.activeFailure, 's3-page', true));
      else if (welinkNeedsLogin()) out.push(`<div class="s3-bn warn"><span><b>WeLink 登录状态待续期</b> · ${esc(d.preflight?.welink?.detail || d.login?.reason || '扫码后立即恢复自动值守')}</span><button type="button" class="s3-btn sm pri" data-av="scan">去登录</button><button type="button" class="s3-btn sm" data-av="relogin">重新检查</button></div>`);
    }
    return out.join('');
  }

  function renderUnavailOrLogin() {
    const d = getData();
    if (!d || (getChecking() && !d.avatars?.length)) {
      return `<div class="s3-init-stage"><div class="s3-init-sheet compact">
        <div class="s3-init-hero"><img class="s3-ic3d" src="${TWIN_3D_SRC}" alt=""><div><h1>正在连接数字分身</h1><p>正在检查本机 WeLink 在线状态与内部模型连接…</p></div></div>
      </div></div>`;
    }
    if (d.missing) {
      return `<div class="s3-init-stage"><div class="s3-init-sheet compact">
        <div class="s3-init-hero"><img class="s3-ic3d" src="${TWIN_3D_SRC}" alt=""><div><h1>当前环境暂不可用</h1><p>${esc(d.reason || '数字分身依赖企业办公消息环境')}</p></div></div>
      </div></div>`;
    }
    if (welinkCliMissing()) {
      const cli = getCliInstall();
      return `<div class="s3-init-stage"><div class="s3-init-sheet compact">
        <div class="s3-init-hero"><img class="s3-ic3d" src="${TWIN_3D_SRC}" alt=""><div><h1>准备 WeLink 消息组件</h1><p>${esc(cli?.error ? '安装未完成：' + cli.error : '首次启用数字分身需要安装本机 WeLink 命令行读取组件，一键安装完成后扫码即可开启自动回复。')}</p></div></div>
        ${statusStripHtml()}
        <div data-av-dlp></div>
        <div class="s3-init-foot">
          <button type="button" class="s3-link-muted" data-s3="switch-legacy">切回旧版界面</button>
          <div class="s3-row-acts">
            <button type="button" class="s3-btn" data-av="relogin" ${cli?.busy ? 'disabled' : ''}>重新检查</button>
            <button type="button" class="s3-btn pri lg" data-av="install-cli" ${cli?.busy ? 'disabled' : ''}>${cli?.busy ? '正在安装…' : cli?.error ? '重试一键安装' : '一键安装 welink-cli'}</button>
          </div>
        </div>
      </div></div>`;
    }
    const needLogin = welinkNeedsLogin();
    return `<div class="s3-init-stage"><div class="s3-init-sheet compact">
      <div class="s3-init-hero"><img class="s3-ic3d" src="${TWIN_3D_SRC}" alt=""><div><h1>${needLogin ? 'WeLink 要登录' : '数字分身准备中'}</h1><p>${esc(needLogin ? '点击「去登录」在右上角统一登录面板扫码连接 WeLink，连接后即可一键开启自动回复。' : (d.reason || '正在等待办公助理服务就绪'))}</p></div></div>
      ${statusStripHtml()}
      <div class="s3-init-foot">
        <button type="button" class="s3-link-muted" data-s3="switch-legacy">切回旧版界面</button>
        <div class="s3-row-acts">
          <button type="button" class="s3-btn" data-av="relogin">重新检查</button>
          ${needLogin ? '<button type="button" class="s3-btn pri lg" data-av="scan">去登录</button>' : ''}
        </div>
      </div>
    </div></div>`;
  }

  // 按原分身的实际发送权限（F.autoSendBlock 同口径）求交集：既保留显式关闭项，又不因逐人 autoReply:true 突破原 scope='dm' 等外层限制（高危 1）。
  function isEffectiveTargetAuto(av, t) {
    if (!av || !t || t.action !== 'draft' || t.autoReply === false) return false;
    const a = F.autoSendOf(av);
    if (a.scope === 'dm') return t.type === 'user';
    if (a.scope === 'all') return true;
    if (av.kind === 'dm_pick' && t.type === 'user' && !(av.skip || []).some(s => s.id === t.id)) return true;
    return a.convs.some(c => c.id === t.id);
  }

  function keepOldTargetAuto(curAv, oldT) {
    if (!st.initAutoReply || !oldT || oldT.action === 'remind' || oldT.autoReply === false) return false;
    const curAutoOn = !!(curAv?.autoSend?.on && curAv?.permissions?.autoText !== false);
    if (curAutoOn) return isEffectiveTargetAuto(curAv, oldT);
    if (oldT.autoReply === true) return true;
    return oldT.action === 'draft';
  }

  function buildInitMappedTargets() {
    const curAv = getData()?.avatars?.length ? ensureSelectedAvatar() : null;
    const mappedTargets = st.initTargets.map(t => {
      const oldT = curAv ? (curAv.targets || []).find(o => o.id === t.id) : null;
      if (oldT) {
        const keepAuto = keepOldTargetAuto(curAv, oldT);
        return { ...oldT, name: t.name || oldT.name, type: t.type || oldT.type, autoReply: keepAuto };
      }
      return { id: t.id, name: t.name, type: t.type, action: 'draft', autoReply: st.initAutoReply };
    });
    return { curAv, mappedTargets };
  }

  function effectiveInitKind(curAv) {
    if (curAv && curAv.id === st.initEditingId && !st.initScopeEdited && st.initOriginalKind) {
      return st.initOriginalKind;
    }
    return st.initConfirmAllDm ? 'dm_pick' : 'pick';
  }

  function needsExpandConfirm(curAv, mappedTargets) {
    const nextKind = effectiveInitKind(curAv);
    const existingAuto = curAv ? F.autoSendOf(curAv) : null;
    const existingPerms = curAv ? F.permissionsOf(curAv) : null;
    const hadActiveAuto = !!(curAv && curAv.enabled !== false && curAv.action === 'draft' && existingAuto?.on === true && existingPerms?.autoText === true);
    // 原分身仅限私聊自动回复（scope='dm'），用户本次主动新勾选群聊并开启自动回复时，必须显式确认扩围（与后端 fleet.js 同口径）。
    const addsGroupFromDm = !!(curAv && existingAuto?.on === true && existingAuto.scope === 'dm' && st.initAutoReply
      && mappedTargets.some(t => t.type === 'group' && t.action === 'draft' && t.autoReply !== false));
    let needWide = addsGroupFromDm;
    let needDm = false;
    if (nextKind === 'all' || nextKind === 'groups') {
      if (st.initAutoReply) {
        const sameWideAuto = hadActiveAuto && curAv.kind === nextKind && existingAuto.scope === 'all';
        if (!sameWideAuto) needWide = true;
      }
    } else if (nextKind === 'dm_pick' || nextKind === 'dm') {
      if (!st.initAutoReply) {
        if (!(curAv && curAv.kind === nextKind)) needDm = true;
      } else {
        const holdDmDropped = curAv?.kind === 'dm_pick' && (curAv.targets || []).some(
          oldT => oldT.type === 'user' && (oldT.autoReply === false || oldT.action === 'remind')
            && !mappedTargets.some(newT => newT.id === oldT.id && (newT.autoReply === false || newT.action === 'remind'))
        );
        const sameDmAuto = hadActiveAuto && !holdDmDropped && curAv.kind === nextKind && (
          nextKind === 'dm_pick' || (curAv.kind === 'dm' && (existingAuto.scope === 'dm' || existingAuto.scope === 'all'))
        );
        if (!sameDmAuto) needDm = true;
      }
    }
    if (needWide && needDm) return 'both';
    if (needWide) return 'wide';
    if (needDm) return 'dm';
    return '';
  }

  function expandConfirmSignature(curAv, mappedTargets) {
    const owner = st.owner || currentOwner();
    const avId = curAv?.id || '';
    const nextKind = effectiveInitKind(curAv);
    const targetSig = mappedTargets
      .map(t => `${t.id}:${t.type}:${t.action}:${t.autoReply !== false && t.action === 'draft' ? 1 : 0}`)
      .sort()
      .join(',');
    const droppedHolds = (curAv?.targets || [])
      .filter(oldT => (oldT.autoReply === false || oldT.action === 'remind')
        && !mappedTargets.some(newT => newT.id === oldT.id && (newT.autoReply === false || newT.action === 'remind')))
      .map(t => t.id)
      .sort()
      .join(',');
    return JSON.stringify([owner, avId, nextKind, !!st.initAutoReply, !!st.initConfirmAllDm, targetSig, droppedHolds]);
  }

  function isExpandConfirmed(curAv, mappedTargets) {
    if (!st.initExpandConfirmSig) return false;
    return st.initExpandConfirmSig === expandConfirmSignature(curAv, mappedTargets);
  }

  function renderInitPickList() {
    const q = st.initQ.trim().toLowerCase();
    const cands = allKnownChats().filter(c => !c.leader && (!q || String(c.name || '').toLowerCase().includes(q) || String(c.id || '').toLowerCase().includes(q)));
    const chosenIds = new Set(st.initTargets.map(t => t.id));
    if (!cands.length) {
      const anyLoaded = allKnownChats().length > 0;
      return `<div class="s3-init-empty">${anyLoaded ? '没有匹配的群聊或联系人，换个关键词试试。' : '当前暂无可选会话（WeLink 会话列表正在后台同步，同步后可随时勾选；也可在下方明确勾选确认「将自动回复：全部私聊」后先行开启）。'}</div>`;
    }
    return `<div class="s3-init-picks">${cands.slice(0, 8).map(c => {
      const on = chosenIds.has(c.id);
      return `<button type="button" class="s3-init-pick" data-s3="init-toggle-chat" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-type="${c.type}">
        <span class="s3-chk ${on ? 'on' : ''}">${CHK_SVG}</span>
        <b class="s3-el">${esc(c.name || c.id)}</b>
        <small>${c.type === 'group' ? (c.atMe ? `@我 ${c.atMe}` : '群聊') : '私聊'}</small>
      </button>`;
    }).join('')}</div>`;
  }

  function renderInitSummary() {
    const { curAv, mappedTargets } = buildInitMappedTargets();
    const nextKind = effectiveInitKind(curAv);
    const needExpand = needsExpandConfirm(curAv, mappedTargets);
    const confirmedNow = isExpandConfirmed(curAv, mappedTargets);
    const fmtNames = list => {
      const names = list.slice(0, 4).map(t => t.name || t.id).join('、');
      return list.length > 4 ? `${names} 等 ${list.length} 个` : names;
    };
    if ((nextKind === 'all' || nextKind === 'groups') && curAv && !st.initScopeEdited) {
      const kindLabel = nextKind === 'groups' ? '全部群聊' : '全部会话';
      return `<div class="s3-init-sum ${needExpand ? 'warn' : ''}" data-s3-init-summary>
        <div><b>保持原范围（${kindLabel}）：</b>${st.initAutoReply ? '自动回复' : '仅拟草稿（不自动外发）'}</div>
        ${needExpand ? `<button type="button" class="s3-init-cfm" data-s3="init-reconfirm-dm">
          <span class="s3-chk ${confirmedNow ? 'on' : ''}">${CHK_SVG}</span>
          <span>本次调整会扩大自动回复范围（${kindLabel}），我已知晓并确认</span>
        </button>` : '<small>未改动范围；如需缩小到指定会话，直接在上方勾选群或同事即可</small>'}
      </div>`;
    }
    if (mappedTargets.length > 0 && !st.initConfirmAllDm) {
      if (st.initAutoReply) {
        const autoRows = mappedTargets.filter(t => t.autoReply !== false && t.action !== 'remind');
        const holdRows = mappedTargets.filter(t => t.autoReply === false || t.action === 'remind');
        const pCnt = autoRows.filter(t => t.type === 'user').length;
        const gCnt = autoRows.filter(t => t.type !== 'user').length;
        return `<div class="s3-init-sum ${needExpand ? 'warn' : ''}" data-s3-init-summary>
          <div><b>将自动回复：</b><span class="s3-num">${pCnt}</span> 个人、<span class="s3-num">${gCnt}</span> 个群${autoRows.length ? `（${esc(fmtNames(autoRows))}）` : '（当前所选会话均保持仅拟草稿/提醒）'}${holdRows.length ? `；另 <span class="s3-num">${holdRows.length}</span> 个仅拟草稿（${esc(fmtNames(holdRows))}）` : ''}</div>
          ${needExpand ? `<button type="button" class="s3-init-cfm" data-s3="init-reconfirm-dm">
            <span class="s3-chk ${confirmedNow ? 'on' : ''}">${CHK_SVG}</span>
            <span>本次调整会从仅私聊扩大到群聊自动回复，我已知晓并确认</span>
          </button>` : '<small>未勾选会话绝不自动外发；识别为上级、带附件或含排期承诺的消息自动转为草稿等你拍板</small>'}
        </div>`;
      }
      const pCnt = mappedTargets.filter(t => t.type === 'user').length;
      const gCnt = mappedTargets.filter(t => t.type !== 'user').length;
      return `<div class="s3-init-sum draft" data-s3-init-summary>
        <div><b>将仅拟草稿（不自动外发）：</b><span class="s3-num">${pCnt}</span> 个人、<span class="s3-num">${gCnt}</span> 个群（${esc(fmtNames(mappedTargets))}）</div>
      </div>`;
    }
    if (mappedTargets.length > 0 && st.initConfirmAllDm) {
      const autoGroups = mappedTargets.filter(t => t.type !== 'user' && (!st.initAutoReply || (t.autoReply !== false && t.action !== 'remind')));
      const holdRows = st.initAutoReply ? mappedTargets.filter(t => t.autoReply === false || t.action === 'remind') : [];
      return `<div class="s3-init-sum warn" data-s3-init-summary>
        <div><b>${st.initAutoReply ? '将自动回复：全部私聊' : '将仅拟草稿：全部私聊'}</b> + <span class="s3-num">${autoGroups.length}</span> 个群${autoGroups.length ? `（${esc(fmtNames(autoGroups))}）` : ''}${holdRows.length ? `；另 <span class="s3-num">${holdRows.length}</span> 个保持仅拟草稿（${esc(fmtNames(holdRows))}）` : ''}</div>
        ${needExpand ? `<button type="button" class="s3-init-cfm" data-s3="init-reconfirm-dm">
          <span class="s3-chk ${confirmedNow ? 'on' : ''}">${CHK_SVG}</span>
          <span>本次调整会扩大全部私聊范围，我已知晓并确认：<b>${st.initAutoReply ? '将自动回复：全部私聊' : '将仅拟草稿：全部私聊'}</b></span>
        </button>` : ''}
        <button type="button" class="s3-init-cfm" data-s3="init-toggle-confirm-dm">
          <span class="s3-chk on">${CHK_SVG}</span>
          <span>已开启「涵盖全部非上级同事私聊」（点击可改为仅对已勾选会话生效）</span>
        </button>
      </div>`;
    }
    const anySelectable = allKnownChats().some(c => !c.leader);
    const needReconfirmEmpty = st.initConfirmAllDm && !!needExpand;
    return `<div class="s3-init-sum warn" data-s3-init-summary>
      <div>${st.initConfirmAllDm
        ? `<b>${st.initAutoReply ? '将自动回复：全部私聊' : '将仅拟草稿：全部私聊'}</b>（所有非上级同事私聊、<span class="s3-num">0</span> 个群；上级与排期承诺自动转草稿）`
        : `<b>当前未选定会话（<span class="s3-num">0</span> 个人、<span class="s3-num">0</span> 个群）：</b>${anySelectable ? '请先在上方点击圆圈勾选要值守的群或同事，或明确勾选下方确认对全部私聊开启' : '当前暂无可选会话，请稍候同步后勾选，或明确勾选下方确认对全部私聊开启'}`
      }</div>
      ${needReconfirmEmpty ? `<button type="button" class="s3-init-cfm" data-s3="init-reconfirm-dm">
        <span class="s3-chk ${confirmedNow ? 'on' : ''}">${CHK_SVG}</span>
        <span>本次调整会扩大全部私聊范围，我已知晓并确认：<b>${st.initAutoReply ? '将自动回复：全部私聊' : '将仅拟草稿：全部私聊'}</b>（所有非上级同事私聊、0 个群）</span>
      </button>` : `<button type="button" class="s3-init-cfm" data-s3="init-toggle-confirm-dm">
        <span class="s3-chk ${st.initConfirmAllDm ? 'on' : ''}">${CHK_SVG}</span>
        <span>我已知晓并确认：<b>${st.initAutoReply ? '将自动回复：全部私聊' : '将仅拟草稿：全部私聊'}</b>（所有非上级同事私聊、0 个群）</span>
      </button>`}
    </div>`;
  }

  function renderInitSheet() {
    seedInitIfNeeded();
    const d = getData(), g = d?.preflight?.agent, busy = getBusy();
    const hasAvatars = !!d?.avatars?.length;
    const { curAv, mappedTargets } = buildInitMappedTargets();
    const nextKind = effectiveInitKind(curAv);
    const pickedCnt = st.initTargets.length;
    const needExpand = needsExpandConfirm(curAv, mappedTargets);
    const confirmedNow = isExpandConfirmed(curAv, mappedTargets);
    const idOk = isIdentityConfirmed ? isIdentityConfirmed() !== false : true;
    const hasValidScope = pickedCnt > 0 || st.initConfirmAllDm || (curAv && !st.initScopeEdited && (nextKind === 'all' || nextKind === 'groups' || nextKind === 'dm' || nextKind === 'dm_pick'));
    const canGo = idOk && hasValidScope && (!needExpand || confirmedNow);
    const modelShort = g?.ok ? String(g.label || '内部模型').replace(/（配置已确认.*$/, '').slice(0, 26) : '模型待配置';
    const goLabel = busy
      ? esc(busy) + '…'
      : !idOk
        ? '正在确认 WeLink 登录账号…'
        : !canGo
          ? (needExpand && !confirmedNow ? '请先勾选确认扩大范围' : '请先勾选会话或确认全部私聊')
          : (pickedCnt === 0 && st.initConfirmAllDm)
            ? (st.initAutoReply ? '确认开启（全部私聊自动回复）' : '确认创建（全部私聊仅拟草稿）')
            : (st.initAutoReply ? '一键开启自动回复' : '一键创建草稿分身');
    return `${renderBanners()}<div class="s3-init-stage">
      <div class="s3-init-sheet">
        <div class="s3-init-hero">
          <img class="s3-ic3d" src="${TWIN_3D_SRC}" alt="">
          <div class="s3-grow">
            <h1>一键开启数字分身</h1>
            <p>默认开启自动回复，严格仅对下方你勾选确认的会话生效；遇到上级、附件或排期承诺时自动转为草稿留给你拍板。</p>
          </div>
          ${hasAvatars ? '<button type="button" class="s3-btn sm" data-s3="close-init">返回工作台</button>' : ''}
        </div>

        <div class="s3-init-ready avx-hstat">
          <span><i class="s3-dot ok"></i><b>WeLink 已连接</b></span>
          <button type="button" class="s3-link-inline" data-s3="pick-model"><i class="s3-dot ${g?.ok ? 'ok' : 'err'}"></i><b>${esc(modelShort)}</b> ${g?.ok ? '切换' : '去配置'}</button>
          <span><i class="s3-dot ok"></i><b>本人说话风格</b> 自动从近期发言同步</span>
        </div>

        <div class="s3-sec-cap">
          <span>默认回复范围（点击圆圈即可增删）</span>
          <div class="s3-row-acts">
            <input type="text" class="s3-inp sm" style="width:176px" data-s3-in="initQ" value="${esc(st.initQ)}" placeholder="搜索群或同事…">
            <small>已选 <b class="s3-num">${pickedCnt}</b> 个会话</small>
          </div>
        </div>
        <div data-s3-init-list>${renderInitPickList()}</div>

        <input type="text" class="s3-inp" data-s3-in="initLiveStatus" value="${esc(st.initLiveStatus)}" placeholder="选填当前动态告知：例如下午评审开会，急事请打语音…">

        ${renderInitSummary()}

        <div class="s3-init-foot">
          <div class="s3-row-acts">
            <div class="s3-seg sm" role="group" aria-label="默认回复模式">
              <button type="button" class="${st.initAutoReply ? 'on' : ''}" data-s3="init-mode" data-val="auto">默认自动回复（推荐）</button>
              <button type="button" class="${!st.initAutoReply ? 'on' : ''}" data-s3="init-mode" data-val="draft">仅拟草稿</button>
            </div>
            <button type="button" class="s3-link-muted" data-s3="open-legacy-wiz">旧版模板向导</button>
          </div>
          <button type="button" class="s3-btn pri lg" data-s3="oneclick-go" ${busy || !canGo ? 'disabled' : ''}>${goLabel}</button>
        </div>
      </div>
    </div>`;
  }

  function renderPendingCard(av, it, d) {
    const k = keyOf(it), edits = getEdits(), ack = getAck(), ackNote = getAckNote(), fixes = getFixes();
    const fx = fixes[k];
    const isRemind = it.state === 'remind' && !it.external;
    const draftVal = edits[k] ?? it.draft ?? '';
    const isEditing = !!st.editingDrafts[k];
    const busy = getBusy();
    const flags = it.flags || [];
    const knownMeta = allKnownChats().find(c => c.id === it.conv);
    const isLeader = !!knownMeta?.leader || flags.includes('leader') || flags.includes('leader-present');
    const convCfg = isRemind ? convConfigOf(av, d, it.conv, !!it.group, isLeader) : null;
    const wasConfigRemind = isRemind && (it.action === 'remind' || WAS_CONFIG_REMIND_RE.test(String(it.why || '')));
    const remindBadge = !isRemind ? ''
      : wasConfigRemind && convCfg?.configured && convCfg.mode === 'draft' ? '当时设为仅提醒（现已改为仅拟草稿）'
      : wasConfigRemind && convCfg?.configured && convCfg.mode === 'auto' ? '当时设为仅提醒（现已改为自动回复）'
      : flags.includes('leader') ? '上级保护 · 仅提醒（未起草）'
      : flags.includes('leader-present') ? '含上级群聊 · 仅提醒（未起草）'
      : wasConfigRemind ? '仅提醒 · 未起草'
      : '需你过目 · 未起草';
    const remindBody = isRemind ? (cleanRemindWhy(it.why) || '分身判断这条需要你本人过目决定。') : '';
    const quickDraftBtn = isRemind && convCfg?.canSetConvDraft
      ? `<button type="button" class="s3-btn sm" data-s3="chat-mode" data-id="${esc(it.conv)}" data-name="${esc(it.convName || it.who || it.conv)}" data-type="${it.group ? 'group' : 'user'}" data-val="draft" ${busy ? 'disabled' : ''}>该会话改为仅拟草稿</button>`
      : '';
    const whyBadge = it.external
      ? (it.kind === 'promise' ? '群分身承诺待回收' : `群分身转交 · 把握 ${it.confidence || 0}%`)
      : isRemind ? remindBadge
      : flags.includes('leader') ? '上级保护 · 草稿待你确认'
      : flags.includes('leader-present') ? '含上级群聊 · 草稿待你确认'
      : flags.includes('commit') ? '排期承诺护栏拦截 · 草稿待你确认'
      : it.autoHeld ? `护栏留待确认 · ${it.autoHeld}`
      : `草稿就绪${it.confidence ? ` · 把握 ${it.confidence}%` : ''}`;
    const whereLabel = it.group ? `${it.convName || '群聊'} · ${it.who || '同事'}` : `${it.who || it.convName || '私聊'} · 私聊`;
    const atts = Array.isArray(it.attachments) ? it.attachments : [];

    return `<div class="s3-turn" data-item-key="${esc(k)}">
      <div class="s3-bub-u-wrap">
        <div class="s3-bub-meta">${esc(whereLabel)} · <span class="s3-num">${esc(when(it.at))}</span></div>
        <div class="s3-bub-u">${esc(it.text)}</div>
      </div>
      <div class="s3-bub-ai">
        <img class="s3-ai-av" src="${WHALE_SRC}" alt="">
        <div class="s3-card-ai pending">
          <div class="s3-card-hd">
            <span class="s3-wait-tag"><i class="s3-dot warn"></i>${esc(whyBadge)}</span>
            <span class="s3-faint s3-num">${esc(when(it.at))}</span>
          </div>
          ${fx ? renderFixPanel(it, k, fx, draftVal) : isRemind ? `
            <div class="s3-card-txt">${esc(remindBody)}</div>
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-av="redraft" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>让分身起草回复</button>
              ${quickDraftBtn}
              <button type="button" class="s3-btn sm" data-av="done" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>知道了</button>
              <button type="button" class="s3-link-muted" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>忽略</button>
            </div>
          ` : it.external ? `
            <div class="s3-card-txt">${esc(draftVal || '群分身尚未给出确定口径，等你补充标准说法。')}</div>
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-av="fix-open" data-key="${esc(k)}">补充正确口径</button>
            </div>
          ` : `
            ${isEditing
              ? `<textarea id="avx-draft" class="s3-draft-ta" rows="3" data-edit="${esc(k)}">${esc(draftVal)}</textarea>`
              : `<div class="s3-card-txt">${av.autoSend?.on || F.TEMPLATES[av.tpl]?.prefixed ? `<span class="s3-pfx-tag">【${esc(av.prefix)}】</span>` : ''}${esc(draftVal)}</div>`
            }
            ${atts.length ? `<div class="s3-att-strip">${atts.map(att => `<span class="s3-att-chip">${esc(att.name)} ${att.sent ? '✓' : `<button type="button" class="s3-x" data-av="att-del" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-att="${esc(att.id)}">×</button>`}</span>`).join('')}</div>` : ''}
            ${ack[k] ? `<div class="s3-ack-warn">${esc(ackNote[k] || '这句话在向上级应承事项，请再点一次「确认发出」。')}</div>` : ''}
            ${it.basis ? `<div class="s3-card-foot">依据：${esc(it.basis)}</div>` : ''}
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-av="send" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-key="${esc(k)}" ${busy ? 'disabled' : ''}>${ack[k] ? '再次确认发出' : '确认发出'}</button>
              <button type="button" class="s3-btn sm" data-s3="toggle-edit-draft" data-key="${esc(k)}">${isEditing ? '收起编辑' : '改稿'}</button>
              <button type="button" class="s3-link-muted" data-av="att-add" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-key="${esc(k)}">附件${atts.length ? `(${atts.length})` : ''}</button>
              <button type="button" class="s3-link-muted" data-av="fix-open" data-key="${esc(k)}">纠偏记忆</button>
              <button type="button" class="s3-link-muted" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>忽略</button>
            </div>
          `}
        </div>
      </div>
    </div>`;
  }

  function renderAutoSentCard(av, row) {
    const whereLabel = row.group ? `${row.where || '群聊'} · ${row.who || '同事'}` : `${row.who || '同事'} · 私聊`;
    return `<div class="s3-turn">
      ${row.incoming ? `<div class="s3-bub-u-wrap">
        <div class="s3-bub-meta">${esc(whereLabel)} · <span class="s3-num">${esc(when(row.at))}</span></div>
        <div class="s3-bub-u">${esc(row.incoming)}</div>
      </div>` : ''}
      <div class="s3-bub-ai">
        <img class="s3-ai-av" src="${WHALE_SRC}" alt="">
        <div class="s3-card-ai">
          <div class="s3-card-hd">
            <div class="s3-row-acts">
              <b>你的数字分身</b>
              <span class="${row.recalled ? 's3-faint' : 's3-ok-tag'}">${row.recalled ? '已撤回' : (row.manual ? '已确认发出' : '已自动回复')} · <span class="s3-num">${esc(when(row.at))}</span></span>
            </div>
            ${!row.recalled && row.canRecall && row.itemId ? `<button type="button" class="s3-link-warn" data-av="recall" data-a="${esc(av.id)}" data-i="${esc(row.itemId)}">撤回</button>` : ''}
          </div>
          <div class="s3-card-txt">${esc(row.text || row.result || '')}</div>
        </div>
      </div>
    </div>`;
  }

  function renderOverviewStream(av, d, roster) {
    const selId = st.chatFilter;
    const selChat = selId !== 'all' ? roster.find(c => c.id === selId) : null;
    if (selId !== 'all' && !selChat) st.chatFilter = 'all';

    const pendingAll = [...extList(), ...(d.items || []).filter(i => i.avatarId === av.id)];
    const pending = st.chatFilter === 'all' ? pendingAll : pendingAll.filter(i => i.conv === st.chatFilter);

    const autoRows = (av.autoLog || []).filter(r => st.chatFilter === 'all' || r.conv === st.chatFilter);
    const manualSent = (av.log || [])
      .filter(r => (r.act === 'sent' || r.act === 'recalled') && (st.chatFilter === 'all' || r.conv === st.chatFilter || r.where === selChat?.name))
      .filter(r => !autoRows.some(a => a.itemId && a.itemId === r.itemId))
      .slice(0, 6)
      .map(r => ({ at: r.at, group: !!r.group, where: r.where, who: r.who, incoming: r.text, text: r.sentText || r.result || '已发送回复', canRecall: r.canRecall, recalled: r.act === 'recalled' || r.result === '已撤回', itemId: r.itemId, manual: true }));
    const sentStream = [...autoRows.slice(0, 8), ...manualSent].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 8);

    const inProg = (d.inProgress || []).filter(p => p.avatarId === av.id && (st.chatFilter === 'all' || p.conv === st.chatFilter));
    const tryState = getTryOf(av.id);

    const blocks = [];
    const readyPending = pending.filter(i => !i.external && i.state === 'ready');
    const remindPending = pending.filter(i => !i.external && i.state === 'remind');
    const draftTotal = readyPending.length + pending.filter(i => i.external).length;

    if (draftTotal >= 2 || remindPending.length >= 2) {
      const stripText = draftTotal >= 2 && remindPending.length >= 2
        ? `当前有 ${draftTotal} 条待审草稿、${remindPending.length} 条历史提醒`
        : draftTotal >= 2
          ? `当前有 ${draftTotal} 条草稿待你拍板（上级与承诺类会单独二次核验）`
          : draftTotal
            ? `当前有 ${remindPending.length} 条历史提醒待查看（另有 ${draftTotal} 条待审草稿，清理时不受影响）`
            : `当前有 ${remindPending.length} 条历史提醒待查看`;
      blocks.push(`<div class="s3-batch-strip">
        <span class="s3-num">${stripText}</span>
        <div class="s3-row-acts">
          ${readyPending.length >= 2 ? '<button type="button" class="s3-btn sm pri" data-s3="send-all-ready">批量发出就绪草稿</button>' : ''}
          ${remindPending.length >= 2 ? `<button type="button" class="s3-btn sm s3-num" data-s3="clear-old-reminds">清理旧提醒（${remindPending.length} 条）</button>` : ''}
          ${draftTotal >= 2 ? '<button type="button" class="s3-btn sm" data-s3="drop-all-filtered">全部忽略</button>' : ''}
        </div>
      </div>`);
    }

    for (const p of inProg) {
      blocks.push(`<div class="s3-bub-ai">
        <img class="s3-ai-av" src="${WHALE_SRC}" alt="">
        <div class="s3-card-ai"><span class="s3-ok-tag"><i class="s3-dot ok pulse"></i>正在为「${esc(p.convName || '新消息')}」检索上下文并生成答复…</span></div>
      </div>`);
    }

    for (const qn of st.quickNotes) {
      blocks.push(`<div class="s3-turn">
        <div class="s3-bub-u-wrap"><div class="s3-bub-meta">你交代给分身 · <span class="s3-num">${esc(when(qn.at))}</span></div><div class="s3-bub-u">${esc(qn.ask)}</div></div>
        <div class="s3-bub-ai">
          <img class="s3-ai-av" src="${WHALE_SRC}" alt="">
          <div class="s3-card-ai">
            <div class="s3-card-hd"><b>你的数字分身</b><span class="s3-ok-tag">${esc(qn.tag)}</span></div>
            <div class="s3-card-txt">${esc(qn.reply)}</div>
            ${qn.basis ? `<div class="s3-card-foot">${esc(qn.basis)}</div>` : ''}
          </div>
        </div>
      </div>`);
    }

    if (tryState?.running && st.composerMode === 'try') {
      blocks.push(`<div class="s3-bub-ai"><img class="s3-ai-av" src="${WHALE_SRC}" alt=""><div class="s3-card-ai"><span class="s3-ok-tag"><i class="s3-dot ok pulse"></i>正在沙盒模拟试答「${esc(tryState.running.question)}」（零外发）…</span> <button type="button" class="s3-link-muted" data-av="try-stop">停止</button></div></div>`);
    }

    for (const it of pending) blocks.push(renderPendingCard(av, it, d));
    for (const row of sentStream) blocks.push(renderAutoSentCard(av, row));

    if (!blocks.length) {
      const scopeDesc = av.kind === 'all' ? '全部会话（排除名单外）' : av.kind === 'dm_pick' ? `全部私聊 + ${(av.targets || []).filter(t => t.type === 'group').length} 个指定群` : av.kind === 'dm' ? '全部私聊' : `${(av.targets || []).length} 个指定会话`;
      blocks.push(`<div class="s3-bub-ai">
        <img class="s3-ai-av" src="${WHALE_SRC}" alt="">
        <div class="s3-card-ai">
          <div class="s3-card-hd"><b>你的数字分身</b><span class="${av.autoSend?.on && !d.paused && av.enabled ? 's3-ok-tag' : 's3-faint'}">${av.autoSend?.on && !d.paused && av.enabled ? '自动值守中' : '待命拟稿模式'}</span></div>
          <div class="s3-card-txt">${selChat
            ? `当前正在查看「${esc(selChat.name)}」（${selChat.leader ? '上级保护，固定转草稿留待你确认' : selChat.mode === 'auto' ? '常规咨询直接自动回复，2 分钟内可撤回' : selChat.mode === 'remind' ? '仅对重要消息提醒' : '先拟好草稿留待你确认'}）。目前暂无待办消息。`
            : `已就绪，当前值守范围：${esc(scopeDesc)}${av.liveStatus ? `；动态告知：「${esc(av.liveStatus)}」` : ''}。常规咨询将按你的口吻${av.autoSend?.on ? '自动秒回' : '起草答复'}，遇到上级、附件或排期承诺会自动留在这里等你拍板。`
          }</div>
          <div class="s3-card-acts">
            <button type="button" class="s3-btn sm pri" data-s3="subtab" data-val="try">去沙盒试答一道真题</button>
            <button type="button" class="s3-btn sm" data-s3="subtab" data-val="scope">调整回复范围</button>
            <button type="button" class="s3-link-muted" data-s3="subtab" data-val="ctx">补充状态与知识库</button>
          </div>
        </div>
      </div>`);
    }

    const compFootLeft = selChat && selChat.inTargets && !selChat.leader
      ? `<div class="s3-row-acts">
          <span class="s3-faint">当前会话：<b>${esc(selChat.name)}</b></span>
          <div class="s3-seg xs">
            ${[['auto', '自动回'], ['draft', '拟草稿'], ['remind', '仅提醒']].map(([m, label]) =>
              `<button type="button" class="${selChat.mode === m ? 'on' : ''}" data-s3="chat-mode" data-id="${esc(selChat.id)}" data-val="${m}">${label}</button>`
            ).join('')}
          </div>
        </div>`
      : `<span class="s3-faint">${selChat ? `当前会话：${esc(selChat.name)} · ${selChat.leader ? '上级保护（固定转草稿）' : '自动同步'}` : `值守中 · 今日已代答 ${Number(av.stats?.auto) || 0} 条 / 上限 ${av.permissions?.dailyCap || 30} 条${av.liveStatus ? ' · ' + esc(av.liveStatus) : ''}`}</span>`;

    return `<div class="s3-stream" data-sc="s3-stream">${blocks.join('')}</div>
      <div class="s3-comp-wrap">
        <div class="s3-comp">
          <input type="text" data-s3-in="quickAsk" value="${esc(st.quickAsk)}" placeholder="${st.composerMode === 'try' ? '输入同事可能问你的问题，立即在对话流里模拟试答（零外发）…' : '像在主页一样跟你的数字分身交代今日状态或应答规则（回车即生效）…'}">
          <div class="s3-comp-bar">
            ${compFootLeft}
            <div class="s3-row-acts">
              <div class="s3-seg xs" title="切换底部输入框用途">
                <button type="button" class="${st.composerMode === 'teach' ? 'on' : ''}" data-s3="comp-mode" data-val="teach">交代状态/规则</button>
                <button type="button" class="${st.composerMode === 'try' ? 'on' : ''}" data-s3="comp-mode" data-val="try">直接试答</button>
              </div>
              <button type="button" class="s3-send-circle" data-s3="quick-submit" aria-label="发送">${UP_SVG}</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  function renderScopeRightList(av) {
    const isExcludeMode = av.kind === 'all' || av.kind === 'groups';
    const isDmPick = av.kind === 'dm_pick' || av.kind === 'dm';
    const q = st.scopeQ.trim().toLowerCase();
    const all = allKnownChats().filter(c => {
      if (st.scopeFilter === 'group' && c.type !== 'group') return false;
      if (st.scopeFilter === 'user' && c.type !== 'user') return false;
      if (q && !String(c.name || '').toLowerCase().includes(q) && !String(c.id || '').toLowerCase().includes(q)) return false;
      return true;
    });
    const pg = paginate(all, st.scopeRightPg, 5);
    st.scopeRightPg = pg.at;
    const targetIds = new Set((av.targets || []).map(t => t.id));
    const skipIds = new Set((av.skip || []).map(t => t.id));

    if (!all.length) {
      return `<div class="s3-empty-inline">${allKnownChats().length ? '未搜到匹配的群聊或同事，可换关键词或点右上「刷新」。' : '正在从 WeLink 同步最近会话列表…'}</div>`;
    }

    const rowsHtml = pg.rows.map(c => {
      const dmCoveredByMode = !isExcludeMode && isDmPick && c.type === 'user';
      const checked = isExcludeMode ? skipIds.has(c.id) : dmCoveredByMode ? !skipIds.has(c.id) : targetIds.has(c.id);
      const op = (isExcludeMode || dmCoveredByMode) ? 'toggle-skip' : 'toggle-target';
      const rightTxt = isExcludeMode ? (checked ? '已排除' : '正常值守') : dmCoveredByMode ? (checked ? '私聊涵盖' : '已排除') : (checked ? '已纳入' : '未选');
      return `<div class="s3-rw compact">
        <button type="button" class="s3-chk ${checked ? 'on' : ''}" data-s3="${op}" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-type="${c.type}" aria-label="${esc(c.name || c.id)}">${CHK_SVG}</button>
        <div class="s3-rw-tx" style="cursor:pointer" data-s3="${op}" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-type="${c.type}">
          <b class="s3-el">${esc(c.name || c.id)}</b>
          <span>${c.leader ? '上级保护 · 固定转草稿确认' : c.type === 'group' ? (c.atMe ? `群聊 · 近期 @我 ${c.atMe} 次` : '群聊') : '私聊联系人'}</span>
        </div>
        <div class="s3-row-acts">
          ${c.type === 'user' ? `<button type="button" class="s3-link-muted" data-s3="toggle-leader" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-leader="${c.leader ? '1' : '0'}">${c.leader ? '取消上级' : '标为上级'}</button>` : ''}
          <button type="button" class="${checked ? 's3-link-btn' : 's3-link-muted'}" data-s3="${op}" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-type="${c.type}">${rightTxt}</button>
        </div>
      </div>`;
    }).join('');

    const pager = pg.pages > 1 ? `<div class="s3-mini-pager">
      <span class="s3-faint">第 <span class="s3-num">${pg.at + 1}/${pg.pages}</span> 页（共 ${all.length} 个）</span>
      <div class="s3-row-acts">
        <button type="button" class="s3-link-muted" data-s3="scope-r-pg" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button>
        <button type="button" class="s3-link-muted" data-s3="scope-r-pg" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button>
      </div>
    </div>` : '';

    return rowsHtml + pager;
  }

  function renderPaneScope(av) {
    const scopeMode = av.kind === 'all' ? 'all' : av.kind === 'groups' ? 'groups' : (av.kind === 'dm_pick' || av.kind === 'dm') ? 'dm_pick' : 'pick';
    const sched = av.schedule || 'all';
    const isWide = scopeMode === 'all' || scopeMode === 'groups';
    const leftSource = isWide ? (av.skip || []) : (av.targets || []);
    const pgL = paginate(leftSource, st.scopeLeftPg, scopeMode === 'dm_pick' ? 4 : 5);
    st.scopeLeftPg = pgL.at;
    const modePills = [['pick', '仅指定会话（推荐）'], ['dm_pick', '全部私聊 + 指定群'], ['all', '全部会话（排除名单外）'], ...(av.kind === 'groups' ? [['groups', '全部群聊']] : [])];
    const remindWarn = av.kind !== 'pick' && av.action !== 'draft'
      ? '<div class="s3-bn warn" style="margin:0 0 10px"><span>当前分身默认动作仍为「仅提醒」，不会生成草稿或自动回复。</span><button type="button" class="s3-btn sm pri" data-s3="upgrade-action-draft">改为起草/自动回复</button></div>'
      : '';

    const leftBody = isWide
      ? `${(av.skip || []).length ? pgL.rows.map(s => `<div class="s3-rw">
          <button type="button" class="s3-chk on" data-s3="toggle-skip" data-id="${esc(s.id)}" data-name="${esc(s.name)}" data-type="${s.type}" title="取消排除">${CHK_SVG}</button>
          <div class="s3-rw-tx"><b>${esc(s.name)}</b><span>${s.type === 'group' ? '群聊 · 已排除不看' : '联系人 · 已排除不看'}</span></div>
          <button type="button" class="s3-link-muted" data-s3="toggle-skip" data-id="${esc(s.id)}" data-name="${esc(s.name)}" data-type="${s.type}">恢复值守</button>
        </div>`).join('') : `<div class="s3-rw"><div class="s3-rw-tx"><b>当前对${scopeMode === 'groups' ? '全部群聊' : '全部会话'}生效（尚未排除任何对象）</b><span>可在右侧点选不想让数字分身介入的群或人；上级与敏感消息仍自动受护栏保护</span></div></div>`}`
      : `${scopeMode === 'dm_pick' ? `<div class="s3-rw"><span class="s3-chk on">${CHK_SVG}</span><div class="s3-rw-tx"><b>全部同事私聊</b><span>常规咨询自动代答；识别到上级或排期承诺自动转草稿</span></div><span class="s3-acc-txt">默认涵盖</span></div>` : ''}
        ${pgL.rows.length ? pgL.rows.map(t => {
          const mode = targetModeOf(av, t);
          const atOnly = typeof t.atOnly === 'boolean' ? t.atOnly : !!av.atOnly;
          return `<div class="s3-rw">
            <button type="button" class="s3-chk on" data-s3="toggle-target" data-id="${esc(t.id)}" data-name="${esc(t.name)}" data-type="${t.type}" title="移出回复范围">${CHK_SVG}</button>
            <div class="s3-rw-tx">
              <b class="s3-el">${esc(t.name)}</b>
              <span>${t.type === 'group' ? (atOnly ? '群聊 · 仅 @我 时响应' : '群聊 · 命中问题自动响应') : '私聊联系人'}</span>
            </div>
            ${t.type === 'group' ? `<button type="button" class="s3-link-muted" data-s3="toggle-target-at" data-id="${esc(t.id)}">${atOnly ? '仅 @我' : '全群提问'}</button>` : ''}
            <div class="s3-seg xs">
              ${[['auto', '自动回'], ['draft', '拟草稿'], ['remind', '仅提醒']].map(([ak, an]) =>
                `<button type="button" class="${mode === ak ? 'on' : ''}" data-s3="chat-mode" data-id="${esc(t.id)}" data-val="${ak}">${an}</button>`
              ).join('')}
            </div>
          </div>`;
        }).join('') : `<div class="s3-rw"><div class="s3-rw-tx"><b>尚未指定会话</b><span>请从右侧 WeLink 名单点击圆圈勾选需要代答的群聊或同事</span></div></div>`}`;

    const leftPager = pgL.pages > 1 ? `<div class="s3-mini-pager">
      <span class="s3-faint">第 <span class="s3-num">${pgL.at + 1}/${pgL.pages}</span> 页（共 ${leftSource.length} 个）</span>
      <div class="s3-row-acts">
        <button type="button" class="s3-link-muted" data-s3="scope-l-pg" data-d="-1" ${pgL.at ? '' : 'disabled'}>上一页</button>
        <button type="button" class="s3-link-muted" data-s3="scope-l-pg" data-d="1" ${pgL.at < pgL.pages - 1 ? '' : 'disabled'}>下一页</button>
      </div>
    </div>` : '';

    return `<div class="s3-pane">
      ${remindWarn}
      <div class="s3-pane-top">
        <div class="s3-seg">
          ${modePills.map(([k, n]) =>
            `<button type="button" class="${scopeMode === k ? 'on' : ''}" data-s3="scope-mode" data-val="${k}">${n}</button>`
          ).join('')}
        </div>
        <div class="s3-seg sm">
          ${[['all', '全天值守'], ['work', '工作时段'], ['busy', '仅会议忙碌时']].map(([k, n]) =>
            `<button type="button" class="${sched === k ? 'on' : ''}" data-s3="set-sched" data-val="${k}">${n}</button>`
          ).join('')}
        </div>
      </div>

      <div class="s3-cc2">
        <section>
          <div class="s3-sec-cap">
            <span>${isWide ? `排除不看的会话（${(av.skip || []).length}）` : `已纳入范围的会话（${(av.targets || []).length}${scopeMode === 'dm_pick' ? ' + 全部私聊' : ''}）`}</span>
            <small>${isWide ? '名单外默认按规则值守' : '支持逐个单独设定回复方式'}</small>
          </div>
          ${leftBody}
          ${leftPager}
        </section>

        <aside>
          <div class="s3-sec-cap">
            <span>${isWide ? '点选要排除的群或人' : 'WeLink 名单点选'}</span>
            <div class="s3-row-acts">
              ${[['all', '全部'], ['group', '群聊'], ['user', '私聊']].map(([fk, fn]) =>
                `<button type="button" class="${st.scopeFilter === fk ? 's3-link-btn' : 's3-link-muted'}" data-s3="scope-flt" data-val="${fk}">${fn}</button>`
              ).join('')}
              <button type="button" class="s3-link-muted" data-av="targets-retry" data-force="1">刷新</button>
            </div>
          </div>
          <input type="text" class="s3-inp" style="margin-bottom:6px" data-s3-in="scopeQ" value="${esc(st.scopeQ)}" placeholder="搜索群聊名称或同事姓名…">
          <div data-s3-pick-list>${renderScopeRightList(av)}</div>
        </aside>
      </div>
    </div>`;
  }

  function renderPanePerm(av, d) {
    const p = av.permissions || F.permissionsOf(av);
    const cwdPath = d?.workCwd?.path || '默认本机分身隔离目录';
    const swRow = (k, title, desc, warnOff = '') => {
      const isOn = p[k] !== false;
      return `<div class="s3-rw">
        <div class="s3-rw-tx"><b>${title}</b><span class="${!isOn && warnOff ? 's3-warn-txt' : ''}">${!isOn && warnOff ? warnOff : desc}</span></div>
        <button type="button" class="s3-sw" role="switch" aria-checked="${isOn}" data-s3="perm-sw" data-key="${k}" aria-label="${title}"></button>
      </div>`;
    };

    return `<div class="s3-pane"><div class="s3-cceq">
      <section>
        <div class="s3-sec-cap"><span>发送与人工兜底边界</span><small>命中护栏自动转草稿</small></div>
        ${swRow('autoText', '允许直接发出纯文本回复', '在已选回复范围内，达到把握阈值的常规咨询直接代答发出')}
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>图片与文件附件需本人确认</b><span>涉及截图或文档外发时一律留待预览确认，绝不自动直发</span></div>
          <span class="s3-lock-tag">安全必选</span>
        </div>
        ${swRow('leaderDraft', '上级私聊及含上级群聊自动转草稿', '识别职级高于本人或手动标为上级的对象留待本人审阅（未识别出职级且未手动标记时按普通同事处理）', '后果提示：已关闭上级保护，分身将可能对上级私聊及含上级群聊直接自动发言，答错只能手动撤回！')}
        ${swRow('commitHold', '涉及排期承诺与审批表态自动拦截', '识别“没问题我来 / 下周给”等应承语句自动转草稿，防止替本人误承诺', '后果提示：已关闭应承拦截，草稿中含“没问题我来 / 今天给”等排期与承诺语句也将直接外发！')}
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>自动直发最低把握阈值</b><span>模型自评把握低于 ${p.minConf}% 时不勉强作答，自动转为草稿</span></div>
          <div class="s3-seg xs">
            ${[60, 70, 85].map(v => `<button type="button" class="${p.minConf === v ? 'on' : ''}" data-s3="perm-num" data-key="minConf" data-val="${v}">${v}%</button>`).join('')}
          </div>
        </div>
      </section>

      <section>
        <div class="s3-sec-cap"><span>本地目录授权与防刷限额</span><small>全程只读不改文件</small></div>
        ${swRow('readDocs', '只读检索已绑定的本地知识目录', '仅允许读取「上下文」页签中显式添加的文件与文件夹')}
        ${swRow('readSkills', '调用只读辅助技能（历史问答 / 日历闲忙）', '允许检索群历史沉淀问答与日程忙碌状态；禁止任何写操作')}
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>口令、密钥与保密薪资硬拦截</b><span>草稿或提问中一旦检出凭证、令牌、薪资或涉密字样立即阻断外发</span></div>
          <span class="s3-lock-tag">安全底线</span>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>忽略其他数字分身与自动回执</b><span>自动识别分身前缀与自动回执，彻底杜绝群内两个分身循环互聊</span></div>
          <span class="s3-lock-tag">安全底线</span>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx">
            <b>单日自动回复上限 · 同群 60 秒冷却</b>
            <span class="s3-el" title="${esc(cwdPath)}">运行沙箱：${esc(cwdPath)} <button type="button" class="s3-link-inline" data-av="work-cwd-pick">更改</button>${d?.workCwd?.path ? ' <button type="button" class="s3-link-muted" data-av="work-cwd-reset">默认</button>' : ''}</span>
          </div>
          <div class="s3-seg xs">
            ${[30, 50, 100].map(n => `<button type="button" class="${p.dailyCap === n ? 'on' : ''}" data-s3="perm-num" data-key="dailyCap" data-val="${n}">${n} 条</button>`).join('')}
          </div>
        </div>
      </section>
    </div></div>`;
  }

  function renderPaneCustom(av) {
    const learn = getLearnOf(av.id);
    if (!learn.loaded && !learn.loading) void loadLearned(av.id, true);
    const pfxVal = st.draftInputs[`pfx:${av.id}`] ?? av.prefix ?? '我的数字分身';
    const personaVal = st.draftInputs[`persona:${av.id}`] ?? av.persona ?? '';
    const rules = av.customRules || [];
    const cards = learn.cards || [];
    const combined = [
      ...rules.map(r => ({ kind: 'rule', id: r.id, title: r.title || '自定义规则', desc: r.desc, on: r.on !== false })),
      ...cards.map(c => ({ kind: 'corr', id: c.id, title: `纠错记忆 #${String(c.id).replace(/^cor-/, '')} · ${c.question.slice(0, 22)}`, desc: `标准口径：${c.correctAnswer}`, on: !!c.active })),
    ];
    const pg = paginate(combined, st.customRightPg, st.ruleAdderOpen ? 3 : 4);
    st.customRightPg = pg.at;

    return `<div class="s3-pane"><div class="s3-cceq">
      <section>
        <div class="s3-sec-cap">
          <span>身份标识与本人说话风格</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-link-muted" data-av="self-open">我的说话画像</button>
            <button type="button" class="s3-link-btn" data-av="persona">从近期发言提取风格</button>
          </div>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>消息前缀标识</b><span>自动代答冠以「🤖【${esc(pfxVal)}】」，清晰透明且防分身互聊</span></div>
          <div class="s3-pfx-box"><span>【</span><input type="text" class="s3-inp sm center" maxlength="20" data-s3-in="prefix" value="${esc(pfxVal)}"><span>】</span></div>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>对外隐藏底层模型名称</b><span>被问及实现时仅自称本人的数字分身，绝不透露背后具体模型</span></div>
          <button type="button" class="s3-sw" role="switch" aria-checked="${av.hideModel !== false}" data-s3="sw-hidemodel" aria-label="对外隐藏底层模型名称"></button>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>说话口吻基调</b><span>可叠加本人近期发言习惯与改稿范例（已积累 ${av.examples || 0} 条范例）</span></div>
          <div class="s3-seg xs">
            ${F.TONES.map(t => `<button type="button" class="${(av.tone || '本人原声') === t ? 'on' : ''}" data-s3="set-tone" data-val="${t}">${t}</button>`).join('')}
          </div>
        </div>
        <div class="s3-field-blk">
          <div class="s3-field-hd"><span>人设与补充表达习惯（失焦或点保存即生效）</span><button type="button" class="s3-link-btn" data-s3="save-persona">保存</button></div>
          <textarea class="s3-inp ta" rows="2" data-s3-in="persona" placeholder="例如：说话直接先给结论；不确定细节明确说稍后本人核实，绝不替我答应新排期…">${esc(personaVal)}</textarea>
        </div>
      </section>

      <section>
        <div class="s3-sec-cap">
          <span>自定义应答规则与纠错记忆（${combined.length}）</span>
          <button type="button" class="s3-link-btn" data-s3="toggle-rule-add">${st.ruleAdderOpen ? '收起' : '+ 新增规则'}</button>
        </div>
        ${st.ruleAdderOpen ? `<div class="s3-inline-adder">
          <input type="text" class="s3-inp sm" data-s3-in="newRuleTitle" value="${esc(st.newRuleTitle)}" placeholder="规则名称（如：发版时间统一口径）">
          <input type="text" class="s3-inp sm" style="margin-top:6px" data-s3-in="newRuleDesc" value="${esc(st.newRuleDesc)}" placeholder="具体应答方式（如：问发版时间统一答每周二、四晚发车）">
          <div class="s3-row-acts" style="margin-top:8px;justify-content:flex-end">
            <button type="button" class="s3-btn sm" data-s3="toggle-rule-add">取消</button>
            <button type="button" class="s3-btn sm pri" data-s3="add-rule-save">添加规则</button>
          </div>
        </div>` : ''}
        ${pg.rows.length ? pg.rows.map(item => `<div class="s3-rw">
          <div class="s3-rw-tx">
            <b class="s3-el">${esc(item.title)}</b>
            <span class="s3-el" title="${esc(item.desc)}">${esc(item.desc)}</span>
          </div>
          <div class="s3-row-acts">
            <button type="button" class="s3-sw" role="switch" aria-checked="${item.on}" data-s3="${item.kind === 'rule' ? 'toggle-rule' : 'toggle-corr'}" data-id="${esc(item.id)}"></button>
            ${item.kind === 'rule' ? `<button type="button" class="s3-x" data-s3="del-rule" data-id="${esc(item.id)}" title="删除规则">×</button>` : ''}
          </div>
        </div>`).join('') : `<div class="s3-rw"><div class="s3-rw-tx"><b>暂无自定义规则或纠错卡</b><span>可点右上「+ 新增规则」，或在对话动态底部输入框直接用自然语言交代</span></div></div>`}
        ${pg.pages > 1 ? `<div class="s3-mini-pager">
          <span class="s3-faint">第 <span class="s3-num">${pg.at + 1}/${pg.pages}</span> 页</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-link-muted" data-s3="custom-r-pg" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button>
            <button type="button" class="s3-link-muted" data-s3="custom-r-pg" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button>
          </div>
        </div>` : ''}
      </section>
    </div></div>`;
  }

  function renderPaneCtx(av) {
    const liveVal = st.draftInputs[`live:${av.id}`] ?? av.liveStatus ?? '';
    const roleVal = st.draftInputs[`role:${av.id}`] ?? av.roleBg ?? '';
    const formats = ['MD', 'TXT', 'CSV', 'JSON', 'LOG'];
    const formatHelp = `内置检索支持 ${formats.join('、')}。Word 文档请另存为 TXT 后添加。`;
    const docs = (av.sources || []).map((s, idx) => {
      const readable = formats.includes(/\.([^.\\/]+)$/.exec(s.path || '')?.[1].toUpperCase());
      const label = s.type === 'dir' ? '知识文件夹' : readable ? '本地文档' : '内置检索不支持此格式，请另存为 TXT';
      return { kind: 'doc', idx, id: `doc-${idx}`, title: s.name || s.path, sub: `${label} · ${s.path}` };
    });
    const qas = (av.qaCards || []).map(q => ({ kind: 'qa', id: q.id, title: `问答卡 · ${q.q}`, sub: q.a, on: q.on !== false }));
    const combined = [...docs, ...qas];
    const pg = paginate(combined, st.ctxRightPg, st.qaAdderOpen ? 3 : 4);
    st.ctxRightPg = pg.at;

    return `<div class="s3-pane"><div class="s3-cceq">
      <section>
        <div class="s3-sec-cap"><span>实时状态与职责上下文</span><small>分身答复时自动参考</small></div>
        <div class="s3-field-blk top-line">
          <div class="s3-field-hd">
            <span>当前动态告知（忙碌或外出时自然向对方说明）</span>
            <div class="s3-row-acts">
              ${liveVal ? '<button type="button" class="s3-link-muted" data-s3="preset-status" data-val="">清空</button>' : ''}
              <button type="button" class="s3-link-btn" data-s3="save-ctx-fields">保存</button>
            </div>
          </div>
          <input type="text" class="s3-inp" data-s3-in="liveStatus" value="${esc(liveVal)}" placeholder="例如：今天 14:00–16:30 参加架构评审，急事请打语音…">
          <div class="s3-preset-row">
            ${STATUS_PRESETS.map(([label, val]) => `<button type="button" class="s3-link-muted" data-s3="preset-status" data-val="${esc(val)}">${esc(label)}</button>`).join('')}
          </div>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>自动同步日历会议忙碌状态</b><span>检测到日程处于开会时段，回复时自动附带会议忙碌说明</span></div>
          <button type="button" class="s3-sw" role="switch" aria-checked="${!!av.syncCalendar}" data-s3="sw-cal" aria-label="自动同步日历会议忙碌状态"></button>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>单次携带当前会话历史窗口</b><span>读取最近 ${av.windowCount || 20} 条对话上下文以准确理解指代关系</span></div>
          <div class="s3-seg xs">
            ${F.WINDOW_COUNTS.map(n => `<button type="button" class="${(av.windowCount || 20) === n ? 'on' : ''}" data-s3="set-win" data-val="${n}">近 ${n} 条</button>`).join('')}
          </div>
        </div>
        <div class="s3-field-blk">
          <div class="s3-field-hd"><span>本人职责与业务背景</span><button type="button" class="s3-link-btn" data-s3="save-ctx-fields">保存</button></div>
          <input type="text" class="s3-inp" data-s3-in="roleBg" value="${esc(roleVal)}" placeholder="例如：负责核心模块开发与版本交付，日常对接联调排期与使用答疑…">
        </div>
      </section>

      <section>
        <div class="s3-sec-cap">
          <span>本地知识库与标准问答（${combined.length}${av.memoryLines ? ` · 群历史 ${av.memoryLines} 条` : ''}）</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-link-muted" data-s3="mine-qa">提取群历史问答</button>
            <button type="button" class="s3-link-muted" data-s3="toggle-qa-add">${st.qaAdderOpen ? '收起' : '+ 问答卡'}</button>
            <button type="button" class="s3-link-btn" data-av="source" data-t="file" title="${esc(formatHelp)}">+ 文件</button>
            <button type="button" class="s3-link-btn" data-av="source" data-t="dir" title="${esc(formatHelp)}">+ 文件夹</button>
          </div>
        </div>
        ${st.qaAdderOpen ? `<div class="s3-inline-adder">
          <input type="text" class="s3-inp sm" data-s3-in="newQaQ" value="${esc(st.newQaQ)}" placeholder="常见提问（如：去哪里检查客户端更新？）">
          <input type="text" class="s3-inp sm" style="margin-top:6px" data-s3-in="newQaA" value="${esc(st.newQaA)}" placeholder="标准答复（如：在设置 → 更新与帮助 → 版本更新中一键检查更新）">
          <div class="s3-row-acts" style="margin-top:8px;justify-content:flex-end">
            <button type="button" class="s3-btn sm" data-s3="toggle-qa-add">取消</button>
            <button type="button" class="s3-btn sm pri" data-s3="add-qa-save">保存问答卡</button>
          </div>
        </div>` : ''}
        ${av.memoryLines ? `<div class="s3-rw compact"><div class="s3-rw-tx"><b>群历史自动沉淀问答库</b><span>已从所选群聊自动提取 ${av.memoryLines} 条真实问答对供检索引用</span></div><span class="s3-ok-tag">已生效</span></div>` : ''}
        ${pg.rows.length ? pg.rows.map(item => `<div class="s3-rw">
          <div class="s3-rw-tx">
            <b class="s3-el">${esc(item.title)}</b>
            <span class="s3-el" title="${esc(item.sub)}">${esc(item.sub)}</span>
          </div>
          ${item.kind === 'doc'
            ? `<button type="button" class="s3-link-muted" data-av="source-del" data-i="${item.idx}">移除</button>`
            : `<div class="s3-row-acts">
                <button type="button" class="s3-sw" role="switch" aria-checked="${item.on}" data-s3="toggle-qa" data-id="${esc(item.id)}"></button>
                <button type="button" class="s3-x" data-s3="del-qa" data-id="${esc(item.id)}" title="删除问答卡">×</button>
              </div>`
          }
        </div>`).join('') : (!av.memoryLines ? `<div class="s3-rw"><div class="s3-rw-tx"><b>尚未绑定本地资料或标准问答卡</b><span>${esc(formatHelp)}也可提取群历史问答。</span></div></div>` : '')}
        ${pg.pages > 1 ? `<div class="s3-mini-pager">
          <span class="s3-faint">第 <span class="s3-num">${pg.at + 1}/${pg.pages}</span> 页</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-link-muted" data-s3="ctx-r-pg" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button>
            <button type="button" class="s3-link-muted" data-s3="ctx-r-pg" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button>
          </div>
        </div>` : ''}
      </section>
    </div></div>`;
  }

  function simulateAutoVerdict(av, shown) {
    if (!shown) return { auto: false, tag: '' };
    if (shown.action === 'skip') return { auto: false, tag: '判断无需回复 → 自动静默跳过' };
    if (shown.action !== 'draft' || !String(shown.answer || '').trim()) {
      return { auto: false, tag: `转人工提醒 · ${shown.why || '依据不足不硬答'}` };
    }
    if (!av.autoSend?.on) return { auto: false, tag: '当前未开自动直发 → 生成草稿待你确认' };
    const perms = av.permissions || F.permissionsOf(av);
    if (!perms.autoText) return { auto: false, tag: '权限护栏已关纯文本直发 → 转草稿' };
    if (perms.commitHold && R.commitRisk(shown.answer)) return { auto: false, tag: '命中排期/应承护栏 → 自动转草稿待确认' };
    if (R.sensitiveHit(shown.answer) || R.sensitiveHit(shown.question)) return { auto: false, tag: '命中敏感内容护栏 → 自动转草稿' };
    if ((Number(shown.confidence) || 0) < perms.minConf) return { auto: false, tag: `把握度低于 ${perms.minConf}% 阈值 → 自动转草稿` };
    return { auto: true, tag: '满足直发条件 → 将直接自动回复' };
  }

  function renderPaneTry(av) {
    const t = getTryOf(av.id);
    if (!t.loaded && !t.loading) void loadTryout(av.id);
    const samples = (t.samples || []).filter(s => s.kind !== 'dm').slice(0, 3);
    const shown = t.history.find(h => h.id === t.pick) || t.history[0] || null;
    const verdict = simulateAutoVerdict(av, shown);

    const auditAll = [
      ...(av.autoLog || []).map(r => ({ at: r.at, who: r.group ? `${r.where} · ${r.who}` : r.who, msg: r.text, recalled: !!r.recalled, canRecall: !!r.canRecall, itemId: r.itemId, tag: r.recalled ? '已撤回' : '自动回复' })),
      ...(av.log || []).filter(r => !(av.autoLog || []).some(a => a.itemId && a.itemId === r.itemId)).map(r => ({ at: r.at, who: `${r.where || ''} ${r.who || ''}`.trim(), msg: r.sentText || r.why || r.result || r.text, recalled: r.act === 'recalled' || r.result === '已撤回', canRecall: !!r.canRecall, itemId: r.itemId, tag: r.result || r.act })),
    ].sort((a, b) => (b.at || 0) - (a.at || 0));
    const pgA = paginate(auditAll, st.auditPg, 4);
    st.auditPg = pgA.at;

    return `<div class="s3-pane"><div class="s3-cc2">
      <section>
        <div class="s3-sec-cap"><span>沙盒模拟试答</span><small>真实走完范围、权限与知识库判定，全程零外发</small></div>
        <div class="s3-try-box">
          <div class="s3-preset-row" style="margin-bottom:10px">
            <span class="s3-faint">真题速测：</span>
            ${samples.length
              ? samples.map(s => `<button type="button" class="s3-link-muted" data-s3="try-sample" data-id="${esc(s.id)}" data-q="${esc(s.question)}">${esc(s.question.slice(0, 18))}${s.question.length > 18 ? '…' : ''}</button>`).join('')
              : [['去哪里检查更新？', '请问客户端去哪里检查更新？'], ['评审共享文档在哪？', '下午评审的共享文档放在哪个目录下？'], ['下周能定联调排期吗？', '请问下周三前能把跨组联调排期定下来吗？']].map(([shortQ, fullQ]) =>
                `<button type="button" class="s3-link-muted" data-s3="try-fill" data-val="${esc(fullQ)}">${esc(shortQ)}</button>`
              ).join('')
            }
          </div>
          <div class="s3-try-input-row">
            <input type="text" class="s3-inp" data-try-ask value="${esc(t.ask || '')}" placeholder="输入任意同事可能问你的问题（回车立即试答）…" ${t.running ? 'disabled' : ''}>
            ${t.running
              ? '<button type="button" class="s3-btn" data-av="try-stop">停止试答</button>'
              : '<button type="button" class="s3-btn pri" data-av="try-ask">立即试答</button>'
            }
          </div>
          ${t.hint ? `<div class="s3-faint" style="margin-top:8px">${esc(t.hint)}</div>` : ''}
        </div>

        ${t.running ? `<div class="s3-try-res">
          <span class="s3-ok-tag"><i class="s3-dot ok pulse"></i>正在检索知识库并推理「${esc(t.running.question)}」…</span>
        </div>` : t.failure ? `<div class="s3-try-res" data-tryout="1">
          ${failureBox({ ...t.failure, retryAfterMs: 0 }, 's3-try:' + av.id, true)}
          <div style="margin-top:8px"><button type="button" class="s3-btn sm" data-av="try-again">重试本题</button></div>
        </div>` : shown ? `<div class="s3-try-res">
          <div class="s3-try-hd">
            <span class="${verdict.auto ? 's3-ok-tag' : 's3-wait-tag'}"><i class="s3-dot ${verdict.auto ? 'ok' : 'warn'}"></i>${esc(verdict.tag)}</span>
            <span class="s3-num">把握度 <b>${Number(shown.confidence) || 0}%</b></span>
          </div>
          <div class="s3-faint" style="margin-bottom:6px">问：${esc(shown.question)}</div>
          <p class="s3-try-ans">${shown.answer ? `【${esc(av.prefix)}】${esc(shown.answer)}` : esc(shown.why || '本题未生成直发正文，将转人工处理。')}</p>
          <div class="s3-faint">命中依据：${esc((shown.basis || []).join('；') || shown.route || '当前人设与默认规则')}</div>
          <div class="s3-try-rate-bar">
            <span class="s3-faint">回答质量评价：</span>
            <div class="s3-seg xs">
              ${[['like', '像我'], ['unlike', '不像'], ['issue', '有问题']].map(([vk, vn]) =>
                `<button type="button" class="${(t.verdict || shown.verdict) === vk ? 'on' : ''}" data-av="try-verdict" data-k="${vk}">${vn}</button>`
              ).join('')}
            </div>
            ${(t.verdict === 'unlike' || t.verdict === 'issue') ? `<input type="text" class="s3-inp sm" style="flex:1;min-width:150px" maxlength="200" data-try-note value="${esc(t.note || '')}" placeholder="写一句正确答法，一并存入范例…">` : ''}
            ${t.verdict && (t.verdict !== shown.verdict || t.note) ? `<button type="button" class="s3-btn sm pri" data-av="try-rate" ${t.rating ? 'disabled' : ''}>存入范例</button>` : ''}
            ${t.rateMsg ? `<span class="s3-ok-tag">${esc(t.rateMsg)}</span>` : ''}
          </div>
        </div>` : `<div class="s3-try-res"><div class="s3-faint">在上方点一道真题或输入问题，即可零风险验证当前范围、权限护栏与知识库的真实应答效果。</div></div>`}
      </section>

      <aside>
        <div class="s3-sec-cap"><span>今日审计流水（${auditAll.length}）</span><small>仅存本机</small></div>
        ${pgA.rows.length ? `<div class="s3-tl">${pgA.rows.map(s => `<div class="s3-tl-it ${s.recalled ? 'recalled' : ''}">
          <div class="s3-tl-hd">
            <b class="s3-el">${esc(s.who || '会话记录')}</b>
            <div class="s3-row-acts">
              <small class="s3-num">${esc(when(s.at))}</small>
              ${!s.recalled && s.canRecall && s.itemId ? `<button type="button" class="s3-link-warn" data-av="recall" data-a="${esc(av.id)}" data-i="${esc(s.itemId)}">撤回</button>` : `<small class="s3-faint">${esc(s.tag)}</small>`}
            </div>
          </div>
          <div class="s3-tl-msg">${esc(s.msg)}</div>
        </div>`).join('')}</div>` : '<div class="s3-empty-inline">今日暂无已发送或拦截流水记录。</div>'}
        ${pgA.pages > 1 ? `<div class="s3-mini-pager">
          <span class="s3-faint">第 <span class="s3-num">${pgA.at + 1}/${pgA.pages}</span> 页</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-link-muted" data-s3="audit-pg" data-d="-1" ${pgA.at ? '' : 'disabled'}>上一页</button>
            <button type="button" class="s3-link-muted" data-s3="audit-pg" data-d="1" ${pgA.at < pgA.pages - 1 ? '' : 'disabled'}>下一页</button>
          </div>
        </div>` : ''}
      </aside>
    </div></div>`;
  }

  function renderPanePortrait() {
    let gdSwitch = '';
    let activeMode = 'self';
    let body = '';
    if (!body) body = typeof renderSelfPortrait === 'function' ? renderSelfPortrait() : '';
    return `<div class="s3-portrait-pane">${gdSwitch}<div class="s3-portrait-body">${body}</div></div>`;
  }

  function renderHtml() {
    syncOwner();
    const d = getData();
    if (!d || !d.available) return renderUnavailOrLogin();
    if (!d.avatars?.length || st.initOpen) return renderInitSheet();

    const av = ensureSelectedAvatar();
    const roster = watchedRosterOf(av, d);
    const pendingAll = [...extList(), ...(d.items || []).filter(i => i.avatarId === av.id)];
    const pendingByConv = new Map();
    for (const it of pendingAll) if (it.conv) pendingByConv.set(it.conv, (pendingByConv.get(it.conv) || 0) + 1);
    const readyAllCount = pendingAll.filter(i => i.external || i.state === 'ready').length;
    const remindAllCount = pendingAll.filter(i => !i.external && i.state === 'remind').length;

    const autoActive = isAvatarAutoActive(av, d);
    const subText = d.paused || !av.enabled
      ? '已暂停运行'
      : autoActive
        ? `自动答 · 今日 ${Number(av.stats?.auto) || 0} 条`
        : readyAllCount === 0 && remindAllCount > 0
          ? `仅提醒 · 待看 ${remindAllCount} 条`
          : remindAllCount > 0
            ? `仅拟草稿 · 待审 ${readyAllCount} / 提醒 ${remindAllCount}`
            : `仅拟草稿 · 待审 ${readyAllCount} 条`;

    const tabRenderers = {
      overview: () => renderOverviewStream(av, d, roster),
      scope: () => renderPaneScope(av),
      perm: () => renderPanePerm(av, d),
      custom: () => renderPaneCustom(av),
      ctx: () => renderPaneCtx(av),
      try: () => renderPaneTry(av),
      portrait: () => renderPanePortrait(),
    };
    const tabBody = (tabRenderers[st.subtab] || tabRenderers.overview)();

    return `<div class="s3-lay">
      <aside class="s3-side" aria-label="数字分身会话名册">
        <div class="s3-me">
          <img class="s3-me-av" src="${WHALE_SRC}" alt="">
          <div class="s3-me-info">
            ${d.avatars.length > 1
              ? `<select class="s3-av-sel" data-s3-chg="switch-av" aria-label="切换数字分身">${d.avatars.map(x => `<option value="${esc(x.id)}" ${x.id === av.id ? 'selected' : ''}>${esc(x.name)}${x.pending ? `（${x.pending} 待审）` : ''}</option>`).join('')}</select>`
              : `<b class="s3-el">${esc(av.name || '我的数字分身')}</b>`
            }
            <span class="${autoActive ? 's3-ok-tag' : 's3-faint'}" ${autoActive ? 'data-auto-on' : ''}>${esc(subText)}</span>
          </div>
          <button type="button" class="s3-sw" role="switch" aria-checked="${autoActive}" data-s3="toggle-auto" title="${autoActive ? '点击暂停自动直发（改为仅拟草稿）' : '点击开启自动回复'}" aria-label="自动回复总开关"></button>
        </div>

        <div class="s3-chat-list" data-sc="s3-chats">
          <button type="button" class="s3-chat-it ${st.chatFilter === 'all' && st.subtab === 'overview' ? 'on' : ''}" data-s3="pick-chat" data-id="all">
            <span class="s3-ava all" data-icon="all">${ALL_CHAT_SVG}</span>
            <div class="s3-chat-tx">
              <b class="s3-el">全部对话动态</b>
              <span class="s3-el">值守 ${roster.length} 个会话 · 今日代答 ${Number(av.stats?.auto) || 0}</span>
            </div>
            ${pendingAll.length ? `<span class="s3-badge-wait s3-num">${pendingAll.length}</span>` : ''}
          </button>

          ${roster.map(c => {
            const pCnt = pendingByConv.get(c.id) || 0;
            const isGroup = c.type === 'group';
            const iconSvg = isGroup ? GROUP_CHAT_SVG : DM_CHAT_SVG;
            const tintIdx = stableTintIndex(c.id);
            const displayName = middleEllipsis(c.name, 16);
            const pausedNow = !!(d.paused || !av.enabled);
            const sub = pausedNow ? '已暂停 · 恢复后值守'
              : c.mode === 'remind' ? (c.leader ? '上级保护 · 仅提醒' : '仅重要提醒')
              : c.leader ? '上级保护 · 仅拟草稿'
              : c.mode === 'auto' && autoActive ? (isGroup && c.atOnly ? '仅 @我 · 自动回' : '自动回复')
              : '仅拟草稿';
            return `<button type="button" class="s3-chat-it ${st.chatFilter === c.id && st.subtab === 'overview' ? 'on' : ''}" data-s3="pick-chat" data-id="${esc(c.id)}">
              <span class="s3-ava t${tintIdx}" data-icon="${isGroup ? 'group' : 'user'}">${iconSvg}</span>
              <div class="s3-chat-tx">
                <b class="s3-el" title="${esc(c.name)}">${esc(displayName)}</b>
                <span class="s3-el">${esc(sub)}</span>
              </div>
              ${pCnt ? `<span class="s3-badge-wait s3-num">${pCnt}</span>` : `<span class="${c.mode === 'auto' && !c.leader && autoActive ? 's3-acc-txt' : 's3-faint'}" style="font-size:12px">${pausedNow ? '暂停' : c.mode === 'auto' && !c.leader && autoActive ? '自动' : c.mode === 'remind' ? '提醒' : '拟稿'}</span>`}
            </button>`;
          }).join('')}
        </div>

        <div class="s3-side-foot">
          <button type="button" class="s3-btn full" data-s3="subtab" data-val="scope">+ 管理回复范围</button>
        </div>
      </aside>

      <section class="s3-main">
        <header class="s3-tabs">
          <nav class="s3-utabs" data-keep="s3-utabs" aria-label="数字分身功能页签">
            ${SUBTABS.map(([k, n]) => `<button type="button" class="${st.subtab === k ? 'on' : ''}" data-s3="subtab" data-val="${k}">${n}${k === 'overview' && pendingAll.length ? `<em class="s3-num">${pendingAll.length}</em>` : ''}</button>`).join('')}
          </nav>
          <div class="s3-top-r">
            ${statusStripHtml()}
            <button type="button" class="s3-more-btn" data-s3="toggle-menu" aria-label="更多操作" aria-expanded="${st.menuOpen}">${MORE_SVG}</button>
            ${st.menuOpen ? `<div class="s3-menu" role="menu">
              <button type="button" data-s3="open-init"><span>重新一键配置当前分身</span><span>✦</span></button>
              <button type="button" data-av="open-session"><span>查看后台推理会话</span><span>→</span></button>
              <button type="button" data-av="pause-all"><span>${d.paused ? '恢复全部运行' : '暂停全部分身'}</span><span>${d.paused ? '▶' : '⏸'}</span></button>
              <button type="button" data-av="feedback"><span>反馈意见</span><span>→</span></button>
              ${d.avatars.length > 1 ? '<button type="button" class="danger" data-av="remove"><span>删除当前分身</span><span>×</span></button>' : ''}
              <hr>
              <button type="button" data-s3="switch-legacy"><span>切回旧版分身界面</span><span>↺</span></button>
            </div>` : ''}
          </div>
        </header>
        ${renderBanners()}
        <div class="s3-stage">${tabBody}</div>
      </section>
    </div>`;
  }

  async function saveTargetMode(av, convId, mode, fallbackMeta = null) {
    const known = allKnownChats().find(c => c.id === convId);
    const isWide = av.kind === 'all' || av.kind === 'groups' || av.kind === 'dm';
    // 全范围分身（all / groups / dm）单会话调整只写入 convOverrides，绝不改写全局 action 或放开其他群的自动外发权限（高危-1）。
    if (isWide) {
      const existingOv = (av.convOverrides || []).find(t => t.id === convId);
      const ovEntry = existingOv
        ? { ...existingOv, action: mode === 'remind' ? 'remind' : 'draft', autoReply: mode === 'auto' }
        : { id: convId, name: fallbackMeta?.name || known?.name || convId, type: fallbackMeta?.type || known?.type || 'group', action: mode === 'remind' ? 'remind' : 'draft', autoReply: mode === 'auto' };
      const nextOverrides = existingOv
        ? (av.convOverrides || []).map(t => (t.id === convId ? ovEntry : t))
        : [...(av.convOverrides || []), ovEntry];
      const ok = await save({ convOverrides: nextOverrides });
      if (ok) {
        flash(mode === 'draft'
          ? '该会话已改为「仅拟草稿」（不自动发消息）'
          : `已设为「${mode === 'auto' ? '自动回复' : '仅提醒'}」`);
      }
      return;
    }
    const existing = (av.targets || []).find(t => t.id === convId);
    const entry = existing
      ? { ...existing, action: mode === 'remind' ? 'remind' : 'draft', autoReply: mode === 'auto' }
      : { id: convId, name: fallbackMeta?.name || known?.name || convId, type: fallbackMeta?.type || known?.type || 'group', action: mode === 'remind' ? 'remind' : 'draft', autoReply: mode === 'auto' };
    // 先把其他旧目标当前的「真实生效」autoReply 布尔值显式固化下来：总开关没开或受外层 scope 限制时其他旧目标绝不被顺带放开（H1-1 / 高危-1）。
    const wasMasterOn = !!(av.autoSend?.on && (av.permissions?.autoText !== false));
    const normalizedOthers = (av.targets || []).map(t => (t.id === convId ? entry : { ...t, autoReply: !!(wasMasterOn && isEffectiveTargetAuto(av, t)) }));
    const nextTargets = existing ? normalizedOthers : [...normalizedOthers, entry];
    // 若当前为 dm_pick / dm 且总开关原先未生效（autoSend.on 关闭或 autoText 关闭），首次只对单个群或单个同事点「自动回」时一律收窄为 pick，严防顺带把全部私聊一起打开。
    const downgradeDmPick = mode === 'auto' && !wasMasterOn && (av.kind === 'dm_pick' || av.kind === 'dm');
    const ok = await save({ ...(downgradeDmPick ? { kind: 'pick' } : {}), targets: nextTargets, syncAutoConvs: true });
    if (!ok) return;
    if (mode === 'auto' && !wasMasterOn) {
      const onlyExplicitAutos = nextTargets.filter(t => t.autoReply === true && t.action === 'draft').map(t => ({ id: t.id, name: t.name, type: t.type }));
      if (av.permissions?.autoText === false) {
        await save({ permissions: { ...(av.permissions || {}), autoText: true } });
      }
      await autoSet(
        { on: true, ack: true, scope: 'convs', convs: onlyExplicitAutos },
        downgradeDmPick
          ? '已收窄为仅对该会话开启自动回复（其他私聊也不再生成草稿或自动外发）'
          : '已为该会话开启自动回复（其他会话保持原方式不变）'
      );
    } else {
      flash(mode === 'draft'
        ? '该会话已改为「仅拟草稿」（不自动发消息）'
        : `已设为「${mode === 'auto' ? '自动回复' : '仅提醒'}」`);
    }
  }

  async function submitQuickComposer(av) {
    const raw = String(st.quickAsk || '').trim();
    if (!raw) { flash('请先输入要交代给分身的状态、规则或试答问题'); render(); return; }
    if (st.composerMode === 'try') {
      const prevTopId = getTryOf(av.id)?.history?.[0]?.id || '';
      st.quickAsk = '';
      await runTryout(av.id, { question: raw, kind: 'own' });
      const trySt = getTryOf(av.id);
      const latest = trySt?.history?.[0];
      if (!trySt?.failure && latest && latest.id !== prevTopId) {
        const vd = simulateAutoVerdict(av, latest);
        st.quickNotes = [{
          at: Date.now(),
          ask: `【试答验证】${raw}`,
          tag: `${vd.tag} · 把握 ${Number(latest.confidence) || 0}%`,
          reply: latest.answer ? `【${av.prefix}】${latest.answer}` : (latest.why || '本题将转交本人处理'),
          basis: `命中依据：${(latest.basis || []).join('；') || latest.route || '人设与当前规则'}（沙盒试答，未向任何群或同事发送）`,
        }, ...st.quickNotes].slice(0, 6);
      } else {
        st.quickNotes = [{
          at: Date.now(),
          ask: `【试答验证】${raw}`,
          tag: '试答未完成',
          reply: trySt?.failure?.headline || trySt?.hint || trySt?.error || '模型暂时未能返回试答结果，可切到「沙盒试答」页签查看原因并重试。',
          basis: '沙盒试答（全程零外发）',
        }, ...st.quickNotes].slice(0, 6);
      }
      render();
      return;
    }
    const parsed = classifyQuickInstruction(raw);
    if (!parsed) return;
    if (parsed.kind === 'status') {
      const ok = await save({ liveStatus: parsed.text });
      if (ok) {
        st.quickAsk = '';
        delete st.draftInputs[`live:${av.id}`];
        st.quickNotes = [{ at: Date.now(), ask: raw, tag: '已同步到动态告知', reply: `好的，已更新你的当前动态告知：「${parsed.text}」。接下来同事找你或询问进度时我会自然说明。`, basis: '可在「上下文」页签随时清空或切换预设' }, ...st.quickNotes].slice(0, 6);
        render();
      }
    } else {
      const nextRules = [{ id: `cr-${Date.now()}`, title: parsed.title, desc: parsed.desc, on: true }, ...(av.customRules || [])];
      const ok = await save({ customRules: nextRules });
      if (ok) {
        st.quickAsk = '';
        st.quickNotes = [{ at: Date.now(), ask: raw, tag: '已记入自定义应答规则', reply: `明白，已把这条规则加入工作守则：「${parsed.desc}」，下一条消息起立即按此执行。`, basis: '可在「风格定制」页签随时开关或删除' }, ...st.quickNotes].slice(0, 6);
        render();
      }
    }
  }

  async function onClick(b, event, rootEl) {
    const op = b.dataset.s3;
    if (!op) {
      if (st.menuOpen && !event?.target?.closest?.('[data-s3="toggle-menu"]') && (!event?.target?.closest?.('.s3-menu') || event?.target?.closest?.('.s3-menu [data-av]'))) {
        st.menuOpen = false; render();
      }
      return false;
    }
    if (op === 'toggle-menu') { st.menuOpen = !st.menuOpen; render(); return true; }
    st.menuOpen = false;

    if (op === 'clear-err') { setError(''); render(); return true; }
    if (op === 'switch-legacy') { setLegacyUi(true); return true; }
    if (op === 'open-legacy-wiz') { setLegacyUi(true); openLegacyWizard(); return true; }
    if (op === 'pick-model') { openModelPickerInPlace(b, event); return true; }
    if (op === 'open-init') {
      syncOwner();
      const curAv = ensureSelectedAvatar();
      st.initExpandConfirmSig = '';
      if (curAv) {
        st.initEditingId = curAv.id;
        st.initOriginalKind = curAv.kind || 'pick';
        st.initScopeEdited = false;
        st.initTargets = (curAv.targets || []).map(t => ({ ...t }));
        st.initLiveStatus = curAv.liveStatus || '';
        st.initAutoReply = !!(curAv.autoSend?.on && curAv.permissions?.autoText !== false);
        st.initConfirmAllDm = curAv.kind === 'dm_pick' || curAv.kind === 'dm';
        st.initSeededOwner = `${st.owner}|${getData()?.avatars?.length || 0}|${(getTargets()?.groups || []).length}|${(getTargets()?.people || []).length}`;
        st.initUserTouched = true;
      } else {
        st.initEditingId = '';
        st.initOriginalKind = '';
        st.initScopeEdited = false;
      }
      st.initOpen = true;
      void loadTargets();
      render();
      return true;
    }
    if (op === 'close-init') { st.initOpen = false; st.initExpandConfirmSig = ''; render(); return true; }
    if (op === 'init-mode') {
      const nextAuto = b.dataset.val === 'auto';
      if (st.initAutoReply !== nextAuto) {
        st.initAutoReply = nextAuto;
        st.initExpandConfirmSig = '';
      }
      render();
      return true;
    }
    if (op === 'init-reconfirm-dm') {
      st.initUserTouched = true;
      const { curAv, mappedTargets } = buildInitMappedTargets();
      const sig = expandConfirmSignature(curAv, mappedTargets);
      st.initExpandConfirmSig = st.initExpandConfirmSig === sig ? '' : sig;
      render();
      return true;
    }
    if (op === 'init-toggle-confirm-dm') {
      st.initUserTouched = true;
      st.initScopeEdited = true;
      st.initConfirmAllDm = !st.initConfirmAllDm;
      if (st.initConfirmAllDm) {
        const { curAv, mappedTargets } = buildInitMappedTargets();
        st.initExpandConfirmSig = expandConfirmSignature(curAv, mappedTargets);
      } else {
        st.initExpandConfirmSig = '';
      }
      render();
      return true;
    }
    if (op === 'init-toggle-chat') {
      st.initUserTouched = true;
      st.initScopeEdited = true;
      st.initExpandConfirmSig = '';
      const wasEmpty = st.initTargets.length === 0;
      const entry = { id: b.dataset.id, name: b.dataset.name, type: b.dataset.type };
      const exists = st.initTargets.some(x => x.id === entry.id);
      st.initTargets = exists ? st.initTargets.filter(x => x.id !== entry.id) : [...st.initTargets, entry];
      if (wasEmpty && st.initTargets.length > 0) {
        st.initConfirmAllDm = false;
      }
      render();
      return true;
    }
    if (op === 'oneclick-go') {
      syncOwner();
      if (isIdentityConfirmed && isIdentityConfirmed() === false) {
        flash('正在确认当前 WeLink 登录账号，请稍候再试');
        render();
        return true;
      }
      const { curAv, mappedTargets } = buildInitMappedTargets();
      const nextKind = effectiveInitKind(curAv);
      const hasValidScope = mappedTargets.length > 0 || st.initConfirmAllDm || (curAv && !st.initScopeEdited && (nextKind === 'all' || nextKind === 'groups' || nextKind === 'dm' || nextKind === 'dm_pick'));
      if (!hasValidScope) {
        flash('请先至少勾选 1 个要值守的会话，或明确勾选确认「将自动回复：全部私聊」');
        render();
        return true;
      }
      const needExpand = needsExpandConfirm(curAv, mappedTargets);
      const confirmedNow = isExpandConfirmed(curAv, mappedTargets);
      if (needExpand && !confirmedNow) {
        flash('本次调整会扩大回复范围，请先勾选下方确认框后再开启');
        render();
        return true;
      }
      const expectedOwner = st.owner || currentOwner();
      const r = await run('正在一键开启', 'one-click-setup', {
        ...(curAv ? { avatarId: curAv.id } : {}),
        ...(expectedOwner ? { expectedOwner } : {}),
        kind: nextKind,
        confirmAllDm: (needExpand === 'dm' || needExpand === 'both') && confirmedNow,
        ...((needExpand === 'wide' || needExpand === 'both') && confirmedNow ? { confirmWide: true, confirmScopeExpand: true } : {}),
        targets: mappedTargets,
        autoReply: st.initAutoReply,
        ack: true,
        liveStatus: st.initLiveStatus.trim(),
      });
      if (r?.createdId) {
        setSel(r.createdId);
        st.initOpen = false;
        st.initEditingId = '';
        st.initOriginalKind = '';
        st.initScopeEdited = false;
        st.initExpandConfirmSig = '';
        st.subtab = 'overview';
        st.chatFilter = 'all';
        flash(st.initAutoReply ? '数字分身已开启自动回复（2 分钟内可随时一键撤回）' : '数字分身已开启（当前为仅拟草稿模式）');
        render();
      }
      return true;
    }

    const d = getData(), av = ensureSelectedAvatar();
    if (!av) return true;

    if (op === 'subtab') {
      st.subtab = b.dataset.val || 'overview';
      if (st.subtab === 'scope' || st.subtab === 'ctx') void loadTargets();
      if (st.subtab === 'try') void loadTryout(av.id);
      if (st.subtab === 'custom') void loadLearned(av.id, true);
      if (st.subtab === 'portrait') {
        let loadedGd = false;
        if (!loadedGd && typeof loadSelfPortrait === 'function') loadSelfPortrait();
      }
      render();
      return true;
    }
    if (op === 'portrait-mode') {
      const nextMode = b.dataset.val === 'group' ? 'group' : 'self';
      st.portraitMode = nextMode;
      let loadedGd = false;
      if (!loadedGd) {
        st.portraitMode = 'self';
        if (typeof loadSelfPortrait === 'function') loadSelfPortrait();
      }
      render();
      return true;
    }
    if (op === 'pick-chat') {
      st.chatFilter = b.dataset.id || 'all';
      st.subtab = 'overview';
      render();
      return true;
    }
    if (op === 'toggle-auto') {
      const wasActive = isAvatarAutoActive(av, d);
      if (wasActive) {
        await autoSet({ on: false }, '已暂停自动直发，新消息将只拟草稿等你确认');
        return true;
      }
      if (d?.paused) await run('正在恢复', 'pause-all', { paused: false });
      const patchNeeded = {};
      if (!av.enabled) patchNeeded.enabled = true;
      if (av.permissions?.autoText === false) patchNeeded.permissions = { ...(av.permissions || {}), autoText: true };
      if (av.kind !== 'pick' && av.action !== 'draft') patchNeeded.action = 'draft';
      // 如果只是暂停或关了 autoText 而 autoSend.on 本身已为 true，绝不改写原有 targets 与 scope（H1-2 / M4）。
      if (av.autoSend?.on) {
        if (Object.keys(patchNeeded).length && !(await save(patchNeeded))) return true;
        flash('自动回复已恢复开启（上级、附件与排期承诺仍自动转草稿）');
        render();
        return true;
      }
      const hadLegacyDmScope = av.autoSend?.scope === 'dm' && !(av.targets || []).some(t => typeof t.autoReply === 'boolean');
      const hasPriorPartial = hadLegacyDmScope || (av.autoSend?.convs?.length > 0) || (av.targets || []).some(t => t.autoReply === true);
      if ((av.kind === 'pick' || av.kind === 'dm_pick') && !hasPriorPartial && (av.targets || []).length) {
        patchNeeded.targets = av.targets.map(t => (t.action === 'draft' ? { ...t, autoReply: true } : t));
      }
      if (Object.keys(patchNeeded).length) {
        const saved = await save(patchNeeded);
        if (!saved) return true;
      }
      const latestAv = ensureSelectedAvatar() || av;
      const scope = hadLegacyDmScope
        ? 'dm'
        : latestAv.kind === 'all'
          ? (latestAv.autoSend?.scope === 'dm' ? 'dm' : latestAv.autoSend?.convs?.length && latestAv.autoSend?.scope === 'convs' ? 'convs' : 'all')
          : latestAv.kind === 'groups'
            ? 'all'
            : latestAv.kind === 'dm'
              ? 'dm'
              : 'convs';
      const convs = scope === 'convs'
        ? (latestAv.targets || []).filter(t => t.autoReply === true || (latestAv.autoSend?.convs || []).some(c => c.id === t.id)).map(t => ({ id: t.id, name: t.name, type: t.type }))
        : undefined;
      await autoSet({ on: true, ack: true, scope, ...(convs !== undefined ? { convs } : {}) }, '自动回复已开启（上级、附件与排期承诺仍自动转草稿）');
      return true;
    }
    if (op === 'toggle-edit-draft') {
      const k = b.dataset.key;
      st.editingDrafts[k] = !st.editingDrafts[k];
      render();
      return true;
    }
    if (op === 'send-all-ready') {
      const pending = (d.items || []).filter(i => i.avatarId === av.id && i.state === 'ready' && (!Array.isArray(i.attachments) || !i.attachments.length) && (st.chatFilter === 'all' || i.conv === st.chatFilter));
      if (!pending.length) { flash('当前没有可直接批量发出的纯文本草稿'); render(); return true; }
      const doSendAll = async () => {
        const edits = getEdits();
        const r = await run('正在批量发出', 'finish-many', {
          action: 'send',
          items: pending.map(i => ({ avatarId: i.avatarId, itemId: i.id, ...(edits[keyOf(i)] !== undefined ? { text: String(edits[keyOf(i)]).trim() } : {}) })),
        });
        if (r) flash(`已发出 ${r.succeeded || 0} 条${r.failed ? `，${r.failed} 条需你单独确认` : ''}`);
      };
      if (typeof confirm === 'function') {
        confirm({
          title: `批量发出 ${pending.length} 条就绪草稿？`,
          body: '每条将按当前草稿发往原提问会话；回上级的应承类语句与带附件草稿不会在批量中发出，仍留给你单独确认。',
          yes: `确认发出 ${pending.length} 条`,
          run: doSendAll,
        });
      } else {
        await doSendAll();
      }
      return true;
    }
    if (op === 'drop-all-filtered') {
      const pending = (d.items || []).filter(i => i.avatarId === av.id && (st.chatFilter === 'all' || i.conv === st.chatFilter));
      if (!pending.length) return true;
      const doDropAll = async () => {
        let succeeded = 0;
        for (let off = 0; off < pending.length; off += 200) {
          const chunk = pending.slice(off, off + 200);
          const r = await run('正在批量忽略', 'finish-many', {
            action: 'drop',
            items: chunk.map(i => ({ avatarId: i.avatarId, itemId: i.id })),
          });
          if (!r) return;
          succeeded += Number(r.succeeded) || 0;
        }
        flash(`已忽略 ${succeeded} 条待办`);
      };
      if (typeof confirm === 'function') {
        confirm({
          title: `全部忽略当前列表中的 ${pending.length} 条待办？`,
          body: '忽略后将从待确认列表中移除，不会发送任何消息。',
          yes: `确认忽略 ${pending.length} 条`,
          run: doDropAll,
        });
      } else {
        await doDropAll();
      }
      return true;
    }
    if (op === 'clear-old-reminds') {
      const reminds = (d.items || []).filter(i => i.avatarId === av.id && !i.external && i.state === 'remind' && (st.chatFilter === 'all' || i.conv === st.chatFilter));
      if (!reminds.length) return true;
      const itemIds = reminds.map(i => i.id);
      const convScope = st.chatFilter !== 'all' ? st.chatFilter : '';
      const draftKeepCount = (d.items || []).filter(i => i.avatarId === av.id && (i.external || i.state === 'ready') && (st.chatFilter === 'all' || i.conv === st.chatFilter)).length;
      const doClearReminds = async () => {
        const r = await run('正在清理旧提醒', 'clear-reminds', {
          avatarId: av.id,
          itemIds,
          ...(convScope ? { conv: convScope } : {}),
        });
        if (r) {
          flash(`已将 ${r.cleared ?? 0} 条旧提醒标为「知道了」`);
          return;
        }
        // 兼容未注册 avatar:clear-reminds 的旧主进程：先按最新数据与快照 ID 求交集并复核仍为 state === 'remind'，再按 200 条分片走 finish-many(done)，绝不误伤待审草稿或弹窗期间新到的提醒。
        if (/No handler registered/i.test(String(getError() || ''))) {
          setError('');
          const snapSet = new Set(itemIds);
          const liveReminds = (getData()?.items || []).filter(i => i.avatarId === av.id && !i.external && i.state === 'remind' && snapSet.has(i.id) && (!convScope || i.conv === convScope));
          let cleared = 0;
          for (let off = 0; off < liveReminds.length; off += 200) {
            const chunk = liveReminds.slice(off, off + 200);
            const cr = await run('正在清理旧提醒', 'finish-many', {
              action: 'done',
              items: chunk.map(i => ({ avatarId: i.avatarId, itemId: i.id })),
            });
            if (!cr) return;
            cleared += Number(cr.succeeded) || 0;
          }
          flash(`已将 ${cleared} 条旧提醒标为「知道了」`);
        }
      };
      if (typeof confirm === 'function') {
        confirm({
          title: `清理 ${reminds.length} 条旧提醒？`,
          body: `将把当前视图中 ${reminds.length} 条「仅提醒」条目批量标为「知道了」并移出列表，不会发送任何消息，也绝不动任何已写好的待审草稿${draftKeepCount ? `（当前 ${draftKeepCount} 条待审草稿将原样保留）` : ''}。`,
          yes: `确认清理 ${reminds.length} 条`,
          run: doClearReminds,
        });
      } else {
        await doClearReminds();
      }
      return true;
    }
    if (op === 'comp-mode') { st.composerMode = b.dataset.val === 'try' ? 'try' : 'teach'; render(); return true; }
    if (op === 'quick-submit') { await submitQuickComposer(av); return true; }
    if (op === 'chat-mode') {
      await saveTargetMode(av, b.dataset.id, b.dataset.val, { name: b.dataset.name, type: b.dataset.type });
      return true;
    }

    // 回复范围
    if (op === 'upgrade-action-draft') {
      if (await save({ action: 'draft' })) flash('已升级为起草与自动代答模式');
      return true;
    }
    if (op === 'scope-mode') {
      const k = b.dataset.val;
      let nextTargets = av.targets || [];
      if (k === 'pick' && !nextTargets.length) {
        const tg = getTargets() || {};
        const skipIds = new Set((av.skip || []).map(s => s.id));
        nextTargets = (tg.suggested || []).filter(g => !skipIds.has(g.id)).slice(0, 3).map(g => ({ id: g.id, name: g.name, type: 'group', action: 'draft', autoReply: true }));
      }
      const ok = await save({ kind: k, targets: nextTargets, ...(k !== 'pick' && av.action !== 'draft' ? { action: 'draft' } : {}), syncAutoConvs: true });
      if (ok) flash(`已切换为「${k === 'all' ? '全部会话（排除名单外）' : k === 'groups' ? '全部群聊' : k === 'dm_pick' ? '全部私聊 + 指定群' : '仅指定会话'}」`);
      return true;
    }
    if (op === 'set-sched') { if (await save({ schedule: b.dataset.val })) flash('值守时段已更新'); return true; }
    if (op === 'scope-flt') { st.scopeFilter = b.dataset.val; st.scopeRightPg = 0; render(); return true; }
    if (op === 'scope-l-pg') { st.scopeLeftPg = Math.max(0, st.scopeLeftPg + Number(b.dataset.d || 0)); render(); return true; }
    if (op === 'scope-r-pg') { st.scopeRightPg = Math.max(0, st.scopeRightPg + Number(b.dataset.d || 0)); render(); return true; }
    if (op === 'toggle-target') {
      const id = b.dataset.id, tp = b.dataset.type || 'group';
      const exists = (av.targets || []).some(t => t.id === id);
      const nextTargets = exists
        ? av.targets.filter(t => t.id !== id)
        : [...(av.targets || []), { id, name: b.dataset.name || id, type: tp, action: 'draft', autoReply: true }];
      const nextSkip = exists ? av.skip : (av.skip || []).filter(s => s.id !== id);
      const upgradedKind = !exists && av.kind === 'dm' ? 'dm_pick' : (!exists && av.kind === 'groups' && tp === 'user' ? 'pick' : undefined);
      await save({ ...(upgradedKind ? { kind: upgradedKind } : {}), targets: nextTargets, skip: nextSkip, syncAutoConvs: true });
      return true;
    }
    if (op === 'toggle-target-at') {
      const id = b.dataset.id;
      const nextTargets = (av.targets || []).map(t => (t.id === id ? { ...t, atOnly: !(typeof t.atOnly === 'boolean' ? t.atOnly : !!av.atOnly) } : t));
      await save({ targets: nextTargets });
      return true;
    }
    if (op === 'toggle-skip') {
      const id = b.dataset.id;
      const exists = (av.skip || []).some(s => s.id === id);
      const nextSkip = exists ? av.skip.filter(s => s.id !== id) : [...(av.skip || []), { id, name: b.dataset.name || id, type: b.dataset.type || 'group' }];
      const cleanedTargets = !exists && (av.targets || []).some(t => t.id === id)
        ? av.targets.filter(t => t.id !== id)
        : undefined;
      await save({ skip: nextSkip, ...(cleanedTargets ? { targets: cleanedTargets, syncAutoConvs: true } : {}) });
      return true;
    }
    if (op === 'toggle-leader') {
      const nextLeader = b.dataset.leader !== '1';
      const r = await run('正在更新名单保护', 'set-leader', { account: b.dataset.id, name: b.dataset.name || b.dataset.id, leader: nextLeader });
      if (r) {
        if (r.targets && typeof setTargets === 'function') setTargets(r.targets);
        else void loadTargets();
        flash(nextLeader ? `已将「${b.dataset.name || b.dataset.id}」标为上级（所有回复固定转草稿确认）` : `已取消「${b.dataset.name || b.dataset.id}」的上级保护标记`);
        render();
      }
      return true;
    }

    // 权限护栏
    if (op === 'perm-sw') {
      const key = b.dataset.key, curP = av.permissions || F.permissionsOf(av);
      const nextVal = !(curP[key] !== false);
      if (await save({ permissions: { [key]: nextVal } })) {
        if (!nextVal && key === 'leaderDraft') { flash('后果提示：已关闭上级转草稿护栏，分身将可能对上级私聊及含上级群聊直接自动发言！'); render(); }
        else if (!nextVal && key === 'commitHold') { flash('后果提示：已关闭应承拦截护栏，含“没问题我来 / 今天给”等排期承诺的回复也将直接外发！'); render(); }
        else if (!nextVal && key === 'autoText') { flash('已关闭纯文本自动直发，后续消息将全部留作草稿待你确认'); render(); }
      }
      return true;
    }
    if (op === 'perm-num') {
      const key = b.dataset.key;
      await save({ permissions: { [key]: Number(b.dataset.val) } }, '护栏阈值已更新');
      return true;
    }

    // 风格定制
    if (op === 'sw-hidemodel') { await save({ hideModel: !(av.hideModel !== false) }); return true; }
    if (op === 'set-tone') { if (await save({ tone: b.dataset.val })) flash(`口吻基调已设为「${b.dataset.val}」`); return true; }
    if (op === 'save-persona') {
      const pfx = (st.draftInputs[`pfx:${av.id}`] ?? av.prefix ?? '').trim();
      const per = st.draftInputs[`persona:${av.id}`] ?? av.persona ?? '';
      if (await save({ ...(pfx ? { prefix: pfx } : {}), persona: per })) {
        delete st.draftInputs[`pfx:${av.id}`];
        delete st.draftInputs[`persona:${av.id}`];
        flash('风格与人设已保存');
      }
      return true;
    }
    if (op === 'toggle-rule-add') { st.ruleAdderOpen = !st.ruleAdderOpen; render(); return true; }
    if (op === 'add-rule-save') {
      const title = st.newRuleTitle.trim() || '自定义规则', desc = st.newRuleDesc.trim();
      if (!desc) { flash('请填写具体应答要求'); render(); return true; }
      if (await save({ customRules: [{ id: `cr-${Date.now()}`, title, desc, on: true }, ...(av.customRules || [])] })) {
        st.newRuleTitle = ''; st.newRuleDesc = ''; st.ruleAdderOpen = false;
        flash('已新增应答规则');
        render();
      }
      return true;
    }
    if (op === 'toggle-rule') {
      const next = (av.customRules || []).map(r => (r.id === b.dataset.id ? { ...r, on: !(r.on !== false) } : r));
      await save({ customRules: next });
      return true;
    }
    if (op === 'del-rule') {
      await save({ customRules: (av.customRules || []).filter(r => r.id !== b.dataset.id) });
      return true;
    }
    if (op === 'toggle-corr') { await toggleCard(av.id, b.dataset.id); return true; }
    if (op === 'custom-r-pg') { st.customRightPg = Math.max(0, st.customRightPg + Number(b.dataset.d || 0)); render(); return true; }

    // 上下文
    if (op === 'preset-status') {
      if (await save({ liveStatus: b.dataset.val || '' })) {
        delete st.draftInputs[`live:${av.id}`];
        flash(b.dataset.val ? '动态告知已更新' : '已清空动态告知');
      }
      return true;
    }
    if (op === 'save-ctx-fields') {
      const hasLiveDraft = `live:${av.id}` in st.draftInputs;
      const hasRoleDraft = `role:${av.id}` in st.draftInputs;
      const live = st.draftInputs[`live:${av.id}`] ?? av.liveStatus ?? '';
      const role = st.draftInputs[`role:${av.id}`] ?? av.roleBg ?? '';
      const patch = {};
      if (hasLiveDraft && live.trim() !== (av.liveStatus || '').trim()) patch.liveStatus = live.trim();
      if (hasRoleDraft && role.trim() !== (av.roleBg || '').trim()) patch.roleBg = role.trim();
      if (!Object.keys(patch).length || await save(patch)) {
        delete st.draftInputs[`live:${av.id}`];
        delete st.draftInputs[`role:${av.id}`];
        flash('上下文设置已保存');
      }
      return true;
    }
    if (op === 'sw-cal') { await save({ syncCalendar: !av.syncCalendar }); return true; }
    if (op === 'set-win') { if (await save({ windowCount: Number(b.dataset.val) })) flash(`已设为携带最近 ${b.dataset.val} 条上下文`); return true; }
    if (op === 'mine-qa') {
      const r = await run('正在提取群历史问答', 'rebuild-memory', { avatarId: av.id });
      if (r) flash(r.minedLines ? `已从群历史中提取 ${r.minedLines} 条真实问答` : '当前群历史中暂未检出可沉淀的问答对，可先绑定本地文档或手动添加问答卡');
      return true;
    }
    if (op === 'toggle-qa-add') { st.qaAdderOpen = !st.qaAdderOpen; render(); return true; }
    if (op === 'add-qa-save') {
      const q = st.newQaQ.trim(), a = st.newQaA.trim();
      if (!q || !a) { flash('请完整填写提问与标准答复'); render(); return true; }
      if (R.sensitiveHit(q) || R.sensitiveHit(a)) {
        flash('问答卡包含敏感词（如口令、薪资、审批或涉密字样），为防误外发未保存，请调整措辞');
        render();
        return true;
      }
      const nextList = [{ id: `qa-${Date.now()}`, q, a, src: '手动添加', on: true }, ...(av.qaCards || [])];
      if (F.qaCardsOf([nextList[0]]).length === 0) {
        flash('问答卡答案中包含本机路径或密钥样式文本，为防泄露未保存，请调整措辞');
        render();
        return true;
      }
      if (await save({ qaCards: nextList })) {
        st.newQaQ = ''; st.newQaA = ''; st.qaAdderOpen = false;
        flash('标准问答卡已保存');
        render();
      }
      return true;
    }
    if (op === 'toggle-qa') {
      const next = (av.qaCards || []).map(q => (q.id === b.dataset.id ? { ...q, on: !(q.on !== false) } : q));
      await save({ qaCards: next });
      return true;
    }
    if (op === 'del-qa') {
      await save({ qaCards: (av.qaCards || []).filter(q => q.id !== b.dataset.id) });
      return true;
    }
    if (op === 'ctx-r-pg') { st.ctxRightPg = Math.max(0, st.ctxRightPg + Number(b.dataset.d || 0)); render(); return true; }

    // 沙盒试答
    if (op === 'try-fill') {
      const t = getTryOf(av.id);
      t.ask = b.dataset.val || '';
      await runTryout(av.id, { question: t.ask, kind: 'own' });
      return true;
    }
    if (op === 'try-sample') {
      const t = getTryOf(av.id);
      t.ask = b.dataset.q || '';
      await runTryout(av.id, { question: t.ask, sampleId: b.dataset.id, kind: 'group' });
      return true;
    }
    if (op === 'audit-pg') { st.auditPg = Math.max(0, st.auditPg + Number(b.dataset.d || 0)); render(); return true; }

    return true;
  }

  function onInput(target, event, rootEl) {
    const key = target?.dataset?.s3In;
    if (!key) return false;
    const av = ensureSelectedAvatar();
    if (key === 'initQ') {
      st.initQ = target.value;
      if (!event?.isComposing) {
        const box = rootEl?.querySelector('[data-s3-init-list]');
        if (box) box.innerHTML = renderInitPickList();
      }
      return true;
    }
    if (key === 'initLiveStatus') { st.initLiveStatus = target.value; return true; }
    if (key === 'quickAsk') { st.quickAsk = target.value; return true; }
    if (key === 'scopeQ') {
      st.scopeQ = target.value;
      st.scopeRightPg = 0;
      if (!event?.isComposing && av) {
        const box = rootEl?.querySelector('[data-s3-pick-list]');
        if (box) box.innerHTML = renderScopeRightList(av);
      }
      return true;
    }
    if (key === 'newRuleTitle') { st.newRuleTitle = target.value; return true; }
    if (key === 'newRuleDesc') { st.newRuleDesc = target.value; return true; }
    if (key === 'newQaQ') { st.newQaQ = target.value; return true; }
    if (key === 'newQaA') { st.newQaA = target.value; return true; }
    if (av) {
      if (key === 'prefix') st.draftInputs[`pfx:${av.id}`] = target.value;
      if (key === 'persona') st.draftInputs[`persona:${av.id}`] = target.value;
      if (key === 'liveStatus') st.draftInputs[`live:${av.id}`] = target.value;
      if (key === 'roleBg') st.draftInputs[`role:${av.id}`] = target.value;
    }
    return true;
  }

  function onCompositionEnd(target, rootEl) {
    const key = target?.dataset?.s3In;
    if (key === 'initQ') {
      st.initQ = target.value;
      const box = rootEl?.querySelector('[data-s3-init-list]');
      if (box) box.innerHTML = renderInitPickList();
    } else if (key === 'scopeQ') {
      const av = ensureSelectedAvatar();
      st.scopeQ = target.value;
      st.scopeRightPg = 0;
      const box = rootEl?.querySelector('[data-s3-pick-list]');
      if (box && av) box.innerHTML = renderScopeRightList(av);
    }
  }

  async function onChange(target) {
    const chg = target?.dataset?.s3Chg;
    if (chg === 'switch-av' && target.value) {
      setSel(target.value);
      st.chatFilter = 'all';
      render();
      return true;
    }
    const key = target?.dataset?.s3In;
    const av = ensureSelectedAvatar();
    if (!key || !av) return false;
    if (key === 'prefix') {
      const next = target.value.trim();
      if (next && next !== av.prefix) {
        if (await save({ prefix: next })) { delete st.draftInputs[`pfx:${av.id}`]; flash('前缀标识已更新'); }
      } else {
        delete st.draftInputs[`pfx:${av.id}`];
      }
      return true;
    }
    if (key === 'persona') {
      const next = target.value;
      if (next !== (av.persona || '')) {
        if (await save({ persona: next })) { delete st.draftInputs[`persona:${av.id}`]; flash('人设表达习惯已保存'); }
      } else {
        delete st.draftInputs[`persona:${av.id}`];
      }
      return true;
    }
    if (key === 'liveStatus') {
      const next = target.value.trim();
      if (next !== (av.liveStatus || '')) {
        if (await save({ liveStatus: next })) { delete st.draftInputs[`live:${av.id}`]; flash('当前动态告知已保存'); }
      } else {
        delete st.draftInputs[`live:${av.id}`];
      }
      return true;
    }
    if (key === 'roleBg') {
      const next = target.value.trim();
      if (next !== (av.roleBg || '')) {
        if (await save({ roleBg: next })) { delete st.draftInputs[`role:${av.id}`]; flash('职责背景已保存'); }
      } else {
        delete st.draftInputs[`role:${av.id}`];
      }
      return true;
    }
    return false;
  }

  async function onKeyDown(event) {
    if (event.key !== 'Enter' || event.isComposing) return false;
    const key = event.target?.dataset?.s3In;
    if (!key) return false;
    const av = ensureSelectedAvatar();
    if (!av) return false;
    if (key === 'quickAsk') {
      event.preventDefault();
      await submitQuickComposer(av);
      return true;
    }
    if (key === 'prefix' || key === 'liveStatus' || key === 'roleBg') {
      event.preventDefault();
      await onChange(event.target);
      return true;
    }
    if ((key === 'newRuleTitle' || key === 'newRuleDesc') && st.newRuleDesc.trim()) {
      event.preventDefault();
      const title = st.newRuleTitle.trim() || '自定义规则', desc = st.newRuleDesc.trim();
      if (await save({ customRules: [{ id: `cr-${Date.now()}`, title, desc, on: true }, ...(av.customRules || [])] })) {
        st.newRuleTitle = ''; st.newRuleDesc = ''; st.ruleAdderOpen = false;
        flash('已新增应答规则');
        render();
      }
      return true;
    }
    if ((key === 'newQaQ' || key === 'newQaA') && st.newQaQ.trim() && st.newQaA.trim()) {
      event.preventDefault();
      const q = st.newQaQ.trim(), a = st.newQaA.trim();
      if (R.sensitiveHit(q) || R.sensitiveHit(a)) {
        flash('问答卡包含敏感词（如口令、薪资、审批或涉密字样），为防误外发未保存，请调整措辞');
        render();
        return true;
      }
      const nextList = [{ id: `qa-${Date.now()}`, q, a, src: '手动添加', on: true }, ...(av.qaCards || [])];
      if (F.qaCardsOf([nextList[0]]).length === 0) {
        flash('问答卡答案中包含本机路径或密钥样式文本，为防泄露未保存，请调整措辞');
        render();
        return true;
      }
      if (await save({ qaCards: nextList })) {
        st.newQaQ = ''; st.newQaA = ''; st.qaAdderOpen = false;
        flash('标准问答卡已保存');
        render();
      }
      return true;
    }
    return false;
  }

  return { renderHtml, onClick, onInput, onCompositionEnd, onChange, onKeyDown, resetForOwner, syncOwner, state: st };
}

module.exports = { createAvatarS3View, classifyQuickInstruction, middleEllipsis, cleanRemindWhy, stableTintIndex };
