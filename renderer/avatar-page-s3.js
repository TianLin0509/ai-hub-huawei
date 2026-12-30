'use strict';
// 数字分身 · 新版默认界面（对话主页风 S3）：
// 左栏：当前分身切换（个人号分身 / 机器人分身）+ 自动回复开关 + 值守会话名册 + 底部「+ 管理回复范围 / + 新建分身」
// 右栏：个人号 7 个子页签；机器人分身 6 个子页签（对话动态 / 回复范围 / 权限护栏 / 角色与规则 / 群共享资料 / 沙盒试答，隔离私人画像）
// 严守：零外网依赖、零硬编码颜色（样式全引 --hw-*）、1440×900 一屏不溢出、老用户个人号数据 100% 原地兼容且身份锁死。

const F = require('../core/avatar/fleet-rules');
const R = require('../core/avatar/rules');
const Bot = require('./avatar-robot');

const WHALE_SRC = 'assets/avatar/twin-whale.png';
const TWIN_3D_SRC = 'assets/avatar/twin-3d.png';

const PERSONAL_SUBTABS = [
  ['overview', '对话动态'],
  ['scope', '回复范围'],
  ['perm', '权限护栏'],
  ['custom', '风格定制'],
  ['ctx', '上下文'],
  ['try', '沙盒试答'],
  ['portrait', '我的画像'],
];

const BOT_SUBTABS = [
  ['overview', '对话动态'],
  ['scope', '回复范围'],
  ['perm', '权限护栏'],
  ['custom', '角色与规则'],
  ['ctx', '群共享资料'],
  ['try', '沙盒试答'],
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
    getBotBind = () => ({ active: false, loading: false, opening: false, reg: null, error: '' }),
    getBotBindGate = null,
    startBotBind = () => {}, openBotBindInWeLink = () => {}, cancelBotBind = () => {}, resetBotBind = () => {},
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
    initMode: 'create', // 'create' | 'edit'
    initIdentity: 'personal', // 'personal' | 'bot'（仅 initMode === 'create' 时允许切换）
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
    // 机器人新建/快速编辑独立受控表单状态（严格不预选任何群、默认不自动发）
    botInitName: '',
    botInitRoleBg: '',
    botInitPersona: '',
    botInitTargets: [],
    botInitAudience: 'owner',
    botInitMembers: [],
    botInitMemberInput: '',
    botInitConfirmBind: false,
    botMemberInput: '',
    botPendingSelected: '',
    composerMode: 'teach', // 'teach' | 'try'
    quickAsk: '',
    quickNotes: [],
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
    if (Bot.isBotAvatar(cur) && st.subtab === 'portrait') {
      st.subtab = 'overview';
    }
    return cur;
  }

  function currentOwner() {
    const d = getData();
    return String(d?.owner || d?.login?.uid || getOwner?.() || '').trim();
  }

  function resetBotInitForm(av = null, d = getData()) {
    const r = Bot.robotStatusOf(d);
    if (av && Bot.isBotAvatar(av)) {
      st.botInitName = av.name || '';
      st.botInitRoleBg = av.roleBg || '';
      st.botInitPersona = av.persona || '';
      st.botInitTargets = Bot.sanitizeBotTargets(av.targets);
      st.botInitAudience = Bot.botAudienceOf(av);
      st.botInitMembers = Bot.botMembersOf(av);
      st.botInitMemberInput = '';
      st.botInitConfirmBind = false;
    } else {
      st.botInitName = r.name ? `${r.name}群分身` : '';
      st.botInitRoleBg = '';
      st.botInitPersona = '';
      st.botInitTargets = [];
      st.botInitAudience = 'owner';
      st.botInitMembers = [];
      st.botInitMemberInput = '';
      st.botInitConfirmBind = false;
    }
  }

  function resetForOwner(nextOwner = '') {
    st.owner = String(nextOwner || '').trim();
    st.portraitMode = 'self';
    st.chatFilter = 'all';
    st.menuOpen = false;
    st.initOpen = false;
    st.initMode = 'create';
    st.initIdentity = 'personal';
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
    resetBotInitForm(null, null);
    st.botMemberInput = '';
    st.botPendingSelected = '';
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

  function allKnownPeople() {
    const tg = getTargets();
    if (!targetsMatchOwner(tg)) return [];
    return (tg?.people || []).filter(p => p && p.id).map(p => ({ ...p, type: 'user' }));
  }

  function seedInitIfNeeded() {
    syncOwner();
    // 机器人分身严格禁止自动预选任何群或联系人
    if (st.initIdentity === 'bot') return;
    if (st.initUserTouched || st.initEditingId) return;
    const d = getData(), tg = getTargets();
    if (d?.avatars?.length && st.initMode !== 'create') return;
    if (!targetsMatchOwner(tg)) return;
    const sig = `${st.owner}|${st.initMode}|${d?.avatars?.length || 0}|${(tg?.groups || []).length}|${(tg?.people || []).length}`;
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
    if (Bot.isBotAvatar(av)) {
      return !!(av?.autoSend?.on && av?.enabled && !d?.paused && (av?.permissions?.autoText !== false) && !Bot.botNeedsStopBeforeConfirm(av, d));
    }
    return !!(av?.autoSend?.on && av?.enabled && !d?.paused && (av?.permissions?.autoText !== false));
  }

  function targetModeOf(av, t) {
    if (!t) return 'draft';
    if (t.action === 'remind' || t.action === 'watch') return 'remind';
    const autoOn = !!(av?.autoSend?.on && (av?.permissions?.autoText !== false));
    if (!autoOn) return 'draft';
    if (Bot.isBotAvatar(av)) {
      return t.autoReply === true || (av?.autoSend?.convs || []).some(c => c.id === t.id) ? 'auto' : 'draft';
    }
    return F.isTargetAuto(av, t) ? 'auto' : 'draft';
  }

  function convConfigOf(av, d, convId, isGroup, leader = false) {
    const autoActive = isAvatarAutoActive(av, d);
    if (Bot.isBotAvatar(av)) {
      if (!isGroup) return { configured: false, mode: 'draft', inTargets: false, canSetConvDraft: false, canUpgradeAvatarDraft: false };
      const t = Bot.sanitizeBotTargets(av?.targets, { allowAuto: true }).find(x => x.id === convId);
      if (!t) return { configured: false, mode: 'draft', inTargets: false, canSetConvDraft: false, canUpgradeAvatarDraft: false };
      const rawMode = targetModeOf(av, t);
      const mode = rawMode === 'remind' ? 'remind' : (leader ? 'draft' : rawMode);
      const isRemindCfg = t.action === 'remind' || t.action === 'watch';
      return { configured: true, mode, inTargets: true, canSetConvDraft: isRemindCfg, canUpgradeAvatarDraft: false };
    }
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

  function pendingItemsForAvatar(av, d) {
    const isBot = Bot.isBotAvatar(av);
    const ownItems = (d?.items || []).filter(i => i.avatarId === av.id && (!isBot || i.group !== false));
    // 机器人分身严格隔离外部群转交列表
    if (isBot) return ownItems;
    return [...extList(), ...ownItems];
  }

  function watchedRosterOf(av, d) {
    const isBot = Bot.isBotAvatar(av);
    const map = new Map();
    const knownChats = isBot
      ? Bot.botCandidateGroups(d, targetsMatchOwner(getTargets()) ? getTargets() : null, av.targets)
      : allKnownChats();
    const known = new Map(knownChats.map(c => [c.id, c]));
    const pendingForAv = pendingItemsForAvatar(av, d);
    const itemsByConv = new Map();
    for (const it of pendingForAv) {
      if (!it.conv) continue;
      if (!itemsByConv.has(it.conv)) itemsByConv.set(it.conv, []);
      itemsByConv.get(it.conv).push(it);
    }
    const useTargets = isBot || av?.kind === 'pick' || av?.kind === 'dm_pick';
    if (useTargets) {
      const targetRows = isBot ? Bot.sanitizeBotTargets(av?.targets, { allowAuto: true }) : (av?.targets || []);
      for (const t of targetRows) {
        if (isBot && t.type === 'user') continue;
        const meta = known.get(t.id);
        const cfg = convConfigOf(av, d, t.id, t.type !== 'user', !!meta?.leader);
        map.set(t.id, {
          id: t.id,
          name: t.name || meta?.name || t.id,
          type: isBot ? 'group' : (t.type === 'user' ? 'user' : 'group'),
          leader: !!meta?.leader,
          atOnly: isBot ? true : (typeof t.atOnly === 'boolean' ? t.atOnly : !!av.atOnly),
          mode: cfg.mode,
          inTargets: true,
        });
      }
    }
    for (const it of pendingForAv) {
      if (!it.conv || map.has(it.conv)) continue;
      if (isBot && !it.group) continue;
      const meta = known.get(it.conv);
      const convItems = itemsByConv.get(it.conv) || [];
      const leader = !!meta?.leader || convItems.some(x => (x.flags || []).some(f => f === 'leader' || f === 'leader-present'));
      const cfg = convConfigOf(av, d, it.conv, !!it.group, leader);
      const onlyReminds = convItems.length > 0 && convItems.every(x => !x.external && x.state === 'remind');
      map.set(it.conv, {
        id: it.conv,
        name: it.convName || it.who || it.conv,
        type: isBot ? 'group' : (it.group ? 'group' : 'user'),
        leader,
        atOnly: isBot ? true : !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (onlyReminds ? 'remind' : 'draft'),
        inTargets: cfg.inTargets,
      });
    }
    for (const lg of (av?.autoLog || []).slice(0, 12)) {
      if (!lg.conv || map.has(lg.conv)) continue;
      if (isBot && !lg.group) continue;
      const meta = known.get(lg.conv);
      const cfg = convConfigOf(av, d, lg.conv, !!lg.group, !!meta?.leader);
      map.set(lg.conv, {
        id: lg.conv,
        name: lg.group ? (lg.where || meta?.name || lg.conv) : (lg.who || meta?.name || lg.conv),
        type: isBot ? 'group' : (lg.group ? 'group' : 'user'),
        leader: !!meta?.leader,
        atOnly: isBot ? true : !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (meta?.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
        inTargets: cfg.inTargets,
      });
    }
    for (const lg of (av?.log || []).filter(r => r.act === 'sent' || r.act === 'recalled' || r.act === 'auto-sent').slice(0, 12)) {
      if (!lg.conv || map.has(lg.conv)) continue;
      if (isBot && !lg.group) continue;
      const meta = known.get(lg.conv);
      const cfg = convConfigOf(av, d, lg.conv, !!lg.group, !!meta?.leader);
      map.set(lg.conv, {
        id: lg.conv,
        name: lg.group ? (lg.where || meta?.name || lg.conv) : (lg.who || meta?.name || lg.conv),
        type: isBot ? 'group' : (lg.group ? 'group' : 'user'),
        leader: !!meta?.leader,
        atOnly: isBot ? true : !!av.atOnly,
        mode: cfg.configured ? cfg.mode : (meta?.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
        inTargets: cfg.inTargets,
      });
    }
    if (st.chatFilter !== 'all' && !map.has(st.chatFilter) && known.has(st.chatFilter)) {
      const meta = known.get(st.chatFilter);
      if (!isBot || meta.type === 'group') {
        const cfg = convConfigOf(av, d, meta.id, meta.type !== 'user', !!meta.leader);
        map.set(st.chatFilter, {
          id: meta.id,
          name: meta.name || meta.id,
          type: isBot ? 'group' : (meta.type === 'user' ? 'user' : 'group'),
          leader: !!meta.leader,
          atOnly: isBot ? true : !!av.atOnly,
          mode: cfg.configured ? cfg.mode : (meta.leader ? 'draft' : (av.autoSend?.on ? 'auto' : 'draft')),
          inTargets: cfg.inTargets,
        });
      }
    }
    return [...map.values()];
  }

  function statusStripHtml(av = null) {
    const d = getData(), pf = d?.preflight;
    const isBot = Bot.isBotAvatar(av);
    if (isBot) {
      const r = Bot.robotStatusOf(d);
      const botLabel = !r.bound
        ? '机器人未绑定'
        : r.connected
          ? `机器人已连接 · ${r.name || '助手'}`
          : `机器人未连接 · ${r.name || '助手'}`;
      const pillCls = !r.bound ? 'warn' : r.connected ? 'ok' : 'warn';
      return `<div class="avx-hstat s3-hstat">
        <span class="s3-pill ${pillCls}" title="${esc(r.reason || botLabel)}"><i class="s3-dot ${r.bound && r.connected ? 'ok' : 'warn'}"></i>${esc(botLabel)}</span>
        <span class="s3-pill ok" data-bot-model-locked="1" title="机器人只回答问题，不能访问你的私人会话或调用工具"><i class="s3-dot ok"></i>仅问答</span>
      </div>`;
    }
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

  const BOT_REG_STATUS_TEXT = {
    waiting: '请用手机 WeLink 扫一扫绑定机器人',
    scanned: '已扫码，请在手机 WeLink 上点确认',
    confirmed: '已确认绑定，正在刷新分身状态…',
    expired: '二维码已过期，请重新获取',
    cancelled: '已在 WeLink 取消绑定，可重新获取二维码',
    failed: '未能生成二维码，请重试',
  };

  function resolveBotBindGate(d = getData()) {
    if (typeof getBotBindGate === 'function') return getBotBindGate();
    const r = Bot.robotStatusOf(d);
    if (r.bound) return { can: false, kind: 'bound', reason: '' };
    if (r.state === 'owner_mismatch') return { can: false, kind: 'owner_mismatch', reason: r.reason || '当前登录账号与机器人不匹配，请确认绑定账号' };
    if (r.state === 'login_required' || welinkNeedsLogin()) return { can: false, kind: 'login_required', reason: r.reason || '请先确认 WeLink 登录' };
    return { can: r.canInlineBind, kind: r.canInlineBind ? 'unbound' : 'blocked', reason: r.reason || '' };
  }

  function renderS3InlineBotBindPanel() {
    if (!resolveBotBindGate().can) return '';
    const bb = (typeof getBotBind === 'function' ? getBotBind() : null) || {};
    if (bb.loading) {
      return `<div class="s3-bot-qr-box" data-s3-bot-bind-panel="loading">
        <div class="s3-bot-qr-info">
          <b>正在获取 WeLink 机器人绑定二维码…</b>
          <span class="s3-faint">只绑定机器人，不开启手机对话；获取后可扫码或直接在电脑版 WeLink 确认。</span>
        </div>
        <button type="button" class="s3-link-muted" data-s3="bot-inline-cancel">取消</button>
      </div>`;
    }
    const reg = bb.reg;
    if (bb.active && reg && ['waiting', 'scanned'].includes(reg.status)) {
      const statusText = BOT_REG_STATUS_TEXT[reg.status] || '请用手机 WeLink 扫一扫绑定机器人';
      const safeQr = Bot.safeQrDataUrl(reg.qr);
      const qrHtml = safeQr
        ? `<img class="s3-bot-qr" src="${esc(safeQr)}" alt="WeLink 机器人绑定二维码" width="128" height="128">`
        : '<div class="s3-bot-qr-fallback">二维码图暂不可用，请点右侧按钮在电脑版 WeLink 打开</div>';
      return `<div class="s3-bot-qr-box" data-s3-bot-bind-panel="${esc(reg.status)}">
        ${qrHtml}
        <div class="s3-bot-qr-info">
          <b>${esc(statusText)}</b>
          <span class="s3-faint">只绑定机器人，不开启手机对话；绑定后自动刷新本页，二维码约 5 分钟有效。</span>
          <div class="s3-row-acts">
            ${reg.pcUrl ? `<button type="button" class="s3-btn sm pri" data-s3="bot-inline-open" ${bb.opening ? 'disabled' : ''}>${bb.opening ? '正在打开…' : '在电脑版 WeLink 打开'}</button>` : ''}
            <button type="button" class="s3-btn sm" data-s3="bot-inline-bind">换一个码</button>
            <button type="button" class="s3-link-muted" data-s3="bot-inline-cancel">取消</button>
          </div>
        </div>
      </div>`;
    }
    if (bb.active && bb.error) {
      return `<div class="s3-bot-qr-box" data-s3-bot-bind-panel="error">
        <div class="s3-bot-qr-info">
          <span class="s3-bot-bind-err">${esc(bb.error)}</span>
          <div class="s3-row-acts">
            <button type="button" class="s3-btn sm pri" data-s3="bot-inline-bind">重新获取二维码</button>
            <button type="button" class="s3-link-muted" data-s3="bot-inline-cancel">取消</button>
          </div>
        </div>
      </div>`;
    }
    return '';
  }

  function renderBotStatusBanner(av, d, { hideInlineBind = false } = {}) {
    if (!av || !Bot.isBotAvatar(av) || d?.paused) return '';
    const r = Bot.robotStatusOf(d);
    const botName = Bot.botDisplayName(d, av);
    const needsStopFirst = Bot.botNeedsStopBeforeConfirm(av, d);
    const bb = (typeof getBotBind === 'function' ? getBotBind() : null) || {};
    const bindGate = resolveBotBindGate(d);
    const allowInlineBind = !r.bound && bindGate.can && !hideInlineBind;
    const showLoginActs = !r.bound && bindGate.kind === 'login_required' && !welinkNeedsLogin();
    if (needsStopFirst) {
      return `<div class="s3-bn warn" data-bot-banner="rebind">
        <span><b>关联机器人待重新确认</b> · ${esc(av.botIssue || `绑定机器人已变更为「${botName}」或尚未确认身份，须先停用分身后再重新确认开启`)}</span>
        <button type="button" class="s3-btn sm pri" data-s3="bot-stop">先停用分身</button>
      </div>`;
    }
    if (!av.enabled) {
      const enCheck = Bot.canBotEnable(av, d);
      const why = av.botIssue || (!r.bound
        ? (r.reason || '尚未绑定 WeLink 机器人，请先扫码绑定后再确认开启；当前停用配置已保存。')
        : !Bot.sanitizeBotTargets(av.targets).length
          ? '当前尚未选定工作群聊，请先勾选群聊后再确认开启。'
          : `已就绪，确认机器人名称「${botName}」后即可启用（即使当前断开，启用后也会自动连接）。`);
      const inlinePanel = allowInlineBind ? renderS3InlineBotBindPanel() : '';
      return `<div class="s3-bn warn" data-bot-banner="disabled">
        <span><b>机器人分身已停用</b> · ${esc(why)}</span>
        <div class="s3-row-acts">
          ${allowInlineBind && !bb.active ? '<button type="button" class="s3-btn sm pri" data-s3="bot-inline-bind">直接扫码绑定 WeLink 机器人</button>' : ''}
          ${showLoginActs ? '<button type="button" class="s3-btn sm pri" data-av="scan">去登录</button><button type="button" class="s3-btn sm" data-av="relogin">重新检查</button>' : ''}
          ${!Bot.sanitizeBotTargets(av.targets).length ? '<button type="button" class="s3-btn sm" data-s3="subtab" data-val="scope">去选群聊</button>' : ''}
          ${enCheck.ok ? `<button type="button" class="s3-btn sm pri" data-s3="bot-enable-open">确认「${esc(botName)}」并启用</button>` : ''}
        </div>
      </div>${inlinePanel ? `<div class="s3-bn-bind-wrap">${inlinePanel}</div>` : ''}`;
    }
    const issue = Bot.botIssueOf(av, d);
    if (issue) {
      const inlinePanel = allowInlineBind ? renderS3InlineBotBindPanel() : '';
      return `<div class="s3-bn warn" data-bot-banner="issue">
        <span><b>机器人运行提示</b> · ${esc(issue)}</span>
        <div class="s3-row-acts">
          ${allowInlineBind && !bb.active ? '<button type="button" class="s3-btn sm pri" data-s3="bot-inline-bind">直接扫码绑定 WeLink 机器人</button>' : ''}
          ${showLoginActs ? '<button type="button" class="s3-btn sm pri" data-av="scan">去登录</button><button type="button" class="s3-btn sm" data-av="relogin">重新检查</button>' : ''}
          <button type="button" class="s3-btn sm" data-s3="bot-stop">停用分身</button>
        </div>
      </div>${inlinePanel ? `<div class="s3-bn-bind-wrap">${inlinePanel}</div>` : ''}`;
    }
    return '';
  }

  function renderBanners(av = null, { hideBotInlineBind = false } = {}) {
    const d = getData(), err = getError(), notice = getNotice();
    const isBot = Bot.isBotAvatar(av);
    const out = [];
    if (err) out.push(`<div class="s3-bn err"><span>${esc(err)}</span><button type="button" class="s3-link-btn" data-s3="clear-err">知道了</button></div>`);
    if (notice) {
      const actBtn = notice.action && !(isBot && notice.action.op === 'recall')
        ? `<button type="button" class="s3-btn sm" data-av="${esc(notice.action.op)}" data-a="${esc(notice.action.a || '')}" data-i="${esc(notice.action.i || '')}" data-k="${esc(notice.action.k || '')}">${esc(notice.action.label)}</button>`
        : '';
      out.push(`<div class="s3-bn info"><span>${esc(notice.text)}</span>${actBtn}</div>`);
    }
    if (d?.available) {
      if (d.paused) out.push('<div class="s3-bn warn"><span><b>数字分身已全部暂停</b> · 暂停期间不读取新消息、不自动回复。</span><button type="button" class="s3-btn sm pri" data-av="pause-all">立即恢复</button></div>');
      else if (isBot) {
        if (welinkNeedsLogin()) out.push(`<div class="s3-bn warn" data-welink-login-banner="1"><span><b>WeLink 登录状态待续期</b> · ${esc(d.preflight?.welink?.detail || d.login?.reason || '扫码后立即恢复自动值守')}</span><button type="button" class="s3-btn sm pri" data-av="scan">去登录</button><button type="button" class="s3-btn sm" data-av="relogin">重新检查</button></div>`);
        const botBn = renderBotStatusBanner(av, d, { hideInlineBind: hideBotInlineBind });
        if (botBn) out.push(botBn);
      } else if (d.activeFailure) out.push(failureBox(d.activeFailure, 's3-page', true));
      else if (welinkNeedsLogin()) out.push(`<div class="s3-bn warn" data-welink-login-banner="1"><span><b>WeLink 登录状态待续期</b> · ${esc(d.preflight?.welink?.detail || d.login?.reason || '扫码后立即恢复自动值守')}</span><button type="button" class="s3-btn sm pri" data-av="scan">去登录</button><button type="button" class="s3-btn sm" data-av="relogin">重新检查</button></div>`);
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

  // 按原分身的实际发送权限（F.autoSendBlock 同口径）求交集：既保留显式关闭项，又不因逐人 autoReply:true 突破原 scope='dm' 等外层限制。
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

  function editingPersonalAvatar() {
    if (st.initMode !== 'edit' || !st.initEditingId) return null;
    const found = (getData()?.avatars || []).find(a => a.id === st.initEditingId);
    return found && !Bot.isBotAvatar(found) ? found : null;
  }

  function editingBotAvatar() {
    if (st.initMode !== 'edit' || !st.initEditingId) return null;
    const found = (getData()?.avatars || []).find(a => a.id === st.initEditingId);
    return found && Bot.isBotAvatar(found) ? found : null;
  }

  function buildInitMappedTargets() {
    const curAv = editingPersonalAvatar();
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

  function renderIdentitySwitchBar(isCreate) {
    if (!isCreate) {
      const isBot = Boolean(editingBotAvatar());
      return `<div class="s3-id-lock" data-s3-identity-locked="${isBot ? 'bot' : 'personal'}">
        <span>当前分身类型：<b>${isBot ? '机器人分身（群聊专用）' : '个人号分身'}</b></span>
        <small>创建后身份类型锁定，不可跨身份更改</small>
      </div>`;
    }
    return `<div class="s3-id-bar" role="group" aria-label="新建分身类型">
      <span>选择分身类型</span>
      <div class="s3-seg" data-s3-identity-switch>
        <button type="button" class="${st.initIdentity !== 'bot' ? 'on' : ''}" data-s3="init-identity" data-val="personal">个人号分身</button>
        <button type="button" class="${st.initIdentity === 'bot' ? 'on' : ''}" data-s3="init-identity" data-val="bot">机器人分身（群聊）</button>
      </div>
    </div>`;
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

  function renderBotInitGroupList() {
    const d = getData();
    const tg = targetsMatchOwner(getTargets()) ? getTargets() : null;
    const allGroups = Bot.botCandidateGroups(d, tg, st.botInitTargets);
    const q = st.initQ.trim().toLowerCase();
    const cands = allGroups.filter(g => !q || String(g.name || '').toLowerCase().includes(q) || String(g.id || '').toLowerCase().includes(q));
    const chosenIds = new Set(st.botInitTargets.map(t => t.id));
    if (!cands.length) {
      return `<div class="s3-init-empty">${allGroups.length ? '没有匹配的群聊，换个关键词试试。' : '暂未读取到已同步的群聊（仍可先保存停用配置，待群同步或拉机器人入群后再勾选开启）。'}</div>`;
    }
    return `<div class="s3-init-picks">${cands.slice(0, 8).map(g => {
      const on = chosenIds.has(g.id);
      return `<button type="button" class="s3-init-pick" data-s3="bot-init-toggle-group" data-id="${esc(g.id)}" data-name="${esc(g.name || g.id)}">
        <span class="s3-chk ${on ? 'on' : ''}">${CHK_SVG}</span>
        <b class="s3-el" title="${esc(g.name || g.id)}">${esc(g.name || g.id)}</b>
        <small>${g.seenByBot ? '群聊 · 网关已见' : '群聊'}</small>
      </button>`;
    }).join('')}</div>`;
  }

  function botInitApproval() {
    return Bot.botApproval(getData(), { targets: st.botInitTargets, botMembers: st.botInitMembers, botAudience: st.botInitAudience });
  }

  function renderBotInitSheet() {
    const d = getData(), busy = getBusy();
    if (st.botInitConfirmBind !== botInitApproval()) st.botInitConfirmBind = false;
    const hasAvatars = !!d?.avatars?.length;
    const editBot = editingBotAvatar();
    const isCreate = !editBot;
    const r = Bot.robotStatusOf(d);
    const botName = r.name || editBot?.robotName || '已绑定机器人';
    const pickedCnt = st.botInitTargets.length;
    const idOk = isIdentityConfirmed ? isIdentityConfirmed() !== false : true;
    const people = allKnownPeople();
    const memberIds = new Set(st.botInitMembers.map(m => m.id));
    const canEnableNow = idOk && r.bound && pickedCnt > 0 && st.botInitConfirmBind;

    const bb = (typeof getBotBind === 'function' ? getBotBind() : null) || {};
    const bindGate = resolveBotBindGate(d);
    const inlineBindPanel = !r.bound && bindGate.can ? renderS3InlineBotBindPanel() : '';
    const unboundDetail = Bot.stripUnboundBotPrefix(r.reason);
    const unboundDesc = unboundDetail && unboundDetail !== '请先扫码绑定'
      ? unboundDetail
      : (bb.active ? '请先在下方扫码绑定' : '请先在下方扫码绑定（只绑定机器人，不开启手机对话）');
    const bindStrip = r.bound
      ? `<div class="s3-bot-bind ok">
          <div class="s3-row-acts">
            <span class="s3-dot ${r.connected ? 'ok' : 'warn'}"></span>
            <span>关联机器人 · <b>${esc(botName)}</b>（${r.connected ? '已连接' : '启用后自动连接'}）</span>
          </div>
          ${isCreate ? `<button type="button" class="s3-init-cfm" data-s3="bot-init-confirm-bind">
            <span class="s3-chk ${st.botInitConfirmBind ? 'on' : ''}">${CHK_SVG}</span>
            <span>确认由「<b>${esc(botName)}</b>」在所选群回复</span>
          </button>` : ''}
        </div>`
      : bindGate.kind === 'login_required'
        ? `<div class="s3-bot-bind warn" data-s3-bot-bind-strip="login-required">
            <div class="s3-bot-bind-hd">
              <span><b>WeLink 登录待确认</b> · ${esc(bindGate.reason || '请先完成 WeLink 登录后再绑定或管理机器人')}</span>
              <div class="s3-row-acts">
                <button type="button" class="s3-btn sm pri" data-av="scan">去登录</button>
                <button type="button" class="s3-btn sm" data-av="relogin">重新检查</button>
              </div>
            </div>
          </div>`
        : bindGate.kind === 'owner_mismatch'
          ? `<div class="s3-bot-bind warn" data-s3-bot-bind-strip="owner-mismatch">
              <div class="s3-bot-bind-hd">
                <span><b>当前绑定机器人账号不匹配</b> · ${esc(bindGate.reason || '本机已绑定其他账号的 WeLink 机器人，请确认登录账号后再操作')}</span>
              </div>
            </div>`
          : `<div class="s3-bot-bind warn" data-s3-bot-bind-strip="unbound">
              <div class="s3-bot-bind-hd">
                <span><b>尚未绑定 WeLink 机器人</b> · ${esc(unboundDesc)}</span>
                ${bindGate.can && !bb.active ? '<button type="button" class="s3-btn sm pri" data-s3="bot-inline-bind">直接扫码绑定 WeLink 机器人</button>' : ''}
              </div>
              ${inlineBindPanel}
            </div>`;

    const memberPicker = st.botInitAudience === 'selected'
      ? `<div class="s3-bot-members" data-s3-bot-init-members>
          <div class="s3-row-acts">
            ${st.botInitMembers.map(m => `<span class="s3-att-chip">${esc(m.name)}${m.id !== m.name ? ` (${esc(m.id)})` : ''} <button type="button" class="s3-x" data-s3="bot-init-del-member" data-id="${esc(m.id)}" aria-label="移除成员">×</button></span>`).join('') || '<span class="s3-faint">尚未指定额外群成员（默认你本人始终可 @触发）</span>'}
          </div>
          <div class="s3-row-acts" style="margin-top:6px">
            ${people.length ? `<select class="s3-inp sm" style="width:170px" data-s3-chg="bot-init-pick-member"><option value="">从通讯录选择同事…</option>${people.filter(p => !memberIds.has(p.id)).map(p => `<option value="${esc(p.id)}" data-name="${esc(p.name || p.id)}">${esc(p.name || p.id)}</option>`).join('')}</select>` : ''}
            <input type="text" class="s3-inp sm" style="flex:1;min-width:160px" data-s3-in="botInitMemberInput" value="${esc(st.botInitMemberInput)}" placeholder="输入工号/账号或「姓名 工号」后点添加…">
            <button type="button" class="s3-btn sm" data-s3="bot-init-add-member">添加成员</button>
          </div>
        </div>`
      : '';

    const enableBtnTitle = !idOk
      ? '正在确认登录账号…'
      : !r.bound
        ? (bindGate.kind === 'login_required'
          ? '请先确认 WeLink 登录，或点左侧保存停用配置'
          : bindGate.kind === 'owner_mismatch'
            ? '当前绑定机器人账号不匹配，请先核对登录账号'
            : '请先在上方扫码绑定 WeLink 机器人，或点左侧保存停用配置')
        : !pickedCnt
          ? '启用前请至少勾选 1 个群聊'
          : !st.botInitConfirmBind
            ? `请先勾选确认机器人「${botName}」`
            : `确认「${botName}」并创建启用`;

    return `${renderBanners(editBot, { hideBotInlineBind: true })}<div class="s3-init-stage">
      <div class="s3-init-sheet bot-sheet" data-s3-bot-init>
        ${renderIdentitySwitchBar(isCreate)}
        <div class="s3-init-hero">
          <span class="s3-bot-hero-ic">${Bot.BOT_SVG}</span>
          <div class="s3-grow">
            <h1>${isCreate ? '创建群聊机器人分身' : `编辑机器人分身 · ${esc(editBot.name)}`}</h1>
            <p>${esc(Bot.BOT_GROUP_HINT)}。默认先起草交你审批后再由原机器人回原群，不读取本人私聊、画像或日程。</p>
          </div>
          ${hasAvatars ? '<button type="button" class="s3-btn sm" data-s3="close-init">返回工作台</button>' : ''}
        </div>

        ${bindStrip}

        <div class="s3-bot-grid2">
          <div>
            <label class="s3-mini-lb">分身名称（仅在 HUB-H 内区分职责）</label>
            <input type="text" class="s3-inp sm" maxlength="30" data-s3-in="botInitName" value="${esc(st.botInitName)}" placeholder="${esc(r.name ? `${r.name}群答疑` : '例如：试点答疑群机器人')}">
          </div>
          <div>
            <label class="s3-mini-lb">本群角色与职责边界</label>
            <input type="text" class="s3-inp sm" maxlength="400" data-s3-in="botInitRoleBg" value="${esc(st.botInitRoleBg)}" placeholder="例如：负责版本FAQ答疑，无明确资料依据时转负责人">
          </div>
        </div>

        <div class="s3-sec-cap">
          <span>选择工作群</span>
          <div class="s3-row-acts">
            <input type="text" class="s3-inp sm" style="width:168px" data-s3-in="initQ" value="${esc(st.initQ)}" placeholder="搜索群聊名称…">
            <small class="s3-num">已选 ${pickedCnt} 个群</small>
          </div>
        </div>
        <div data-s3-init-list>${renderBotInitGroupList()}</div>

        <div class="s3-bot-aud-box">
          <div class="s3-row-acts" style="justify-content:space-between">
            <span class="s3-mini-lb" style="margin:0">允许谁在群里提问</span>
            <div class="s3-seg sm" role="group" aria-label="机器人触发成员范围">
              ${Bot.BOT_AUDIENCES.map(([k, label]) => `<button type="button" class="${st.botInitAudience === k ? 'on' : ''}" data-s3="bot-init-audience" data-val="${k}">${esc(label)}</button>`).join('')}
            </div>
          </div>
          ${memberPicker}
        </div>

        <div class="s3-init-foot">
          <div class="s3-row-acts">
            <span class="s3-faint">默认先审稿，可单独开启自动回复</span>
            <button type="button" class="s3-link-muted" data-s3="open-legacy-wiz">旧版向导</button>
          </div>
          <div class="s3-row-acts">
            ${isCreate ? `
              <button type="button" class="s3-btn" data-s3="bot-create-disabled" ${busy || !idOk ? 'disabled' : ''}>保存停用配置</button>
              <button type="button" class="s3-btn pri lg" data-s3="bot-create-enable" ${busy || !canEnableNow ? 'disabled' : ''} title="${esc(enableBtnTitle)}">${busy ? esc(busy) + '…' : esc(enableBtnTitle)}</button>
            ` : `
              <button type="button" class="s3-btn pri lg" data-s3="bot-edit-save" ${busy || !idOk ? 'disabled' : ''}>${busy ? esc(busy) + '…' : '保存机器人配置'}</button>
            `}
          </div>
        </div>
      </div>
    </div>`;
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
    if (!getData()?.avatars?.length && st.initMode !== 'create') {
      st.initMode = 'create';
      st.initEditingId = '';
    }
    const editBot = editingBotAvatar();
    const isCreate = st.initMode === 'create' || !st.initEditingId;
    if (editBot || (isCreate && st.initIdentity === 'bot')) {
      return renderBotInitSheet();
    }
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
    return `${renderBanners(curAv)}<div class="s3-init-stage">
      <div class="s3-init-sheet">
        ${renderIdentitySwitchBar(isCreate)}
        <div class="s3-init-hero">
          <img class="s3-ic3d" src="${TWIN_3D_SRC}" alt="">
          <div class="s3-grow">
            <h1>${isCreate ? '一键开启数字分身' : `重新配置 · ${esc(curAv?.name || '我的数字分身')}`}</h1>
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
    const isBot = Bot.isBotAvatar(av) || Bot.isBotItem(it, d?.avatars);
    const botName = isBot ? Bot.botDisplayName(d, av) : '';
    const botSendCheck = isBot ? Bot.checkBotSendAllowed(av, d, it) : { ok: true };
    const k = keyOf(it), edits = getEdits(), ack = getAck(), ackNote = getAckNote(), fixes = getFixes();
    const fx = isBot ? null : fixes[k];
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
    const remindBody = isRemind ? (cleanRemindWhy(it.why) || (isBot ? '机器人分身判断该群提问缺少明确资料依据，转交你过目。' : '分身判断这条需要你本人过目决定。')) : '';
    const quickDraftBtn = isRemind && convCfg?.canSetConvDraft
      ? `<button type="button" class="s3-btn sm" data-s3="chat-mode" data-id="${esc(it.conv)}" data-name="${esc(it.convName || it.who || it.conv)}" data-type="${isBot ? 'group' : (it.group ? 'group' : 'user')}" data-val="draft" ${busy ? 'disabled' : ''}>该会话改为仅拟草稿</button>`
      : '';
    const whyBadge = it.external
      ? (it.kind === 'promise' ? '群分身承诺待回收' : `群分身转交 · 把握 ${it.confidence || 0}%`)
      : isRemind ? (isBot ? `机器人提醒 · ${remindBadge}` : remindBadge)
      : isBot ? `机器人待审（由 ${botName} 回原群）${it.confidence ? ` · 把握 ${it.confidence}%` : ''}`
      : flags.includes('leader') ? '上级保护 · 草稿待你确认'
      : flags.includes('leader-present') ? '含上级群聊 · 草稿待你确认'
      : flags.includes('commit') ? '排期承诺护栏拦截 · 草稿待你确认'
      : it.autoHeld ? `护栏留待确认 · ${it.autoHeld}`
      : `草稿就绪${it.confidence ? ` · 把握 ${it.confidence}%` : ''}`;
    const whereLabel = it.group ? `${it.convName || '群聊'} · ${it.who || '同事'}` : `${it.who || it.convName || '私聊'} · 私聊`;
    const atts = isBot ? [] : (Array.isArray(it.attachments) ? it.attachments : []);
    const avatarIcon = isBot
      ? `<span class="s3-ai-bot" title="机器人分身 · ${esc(botName)}">${Bot.BOT_SVG}</span>`
      : `<img class="s3-ai-av" src="${WHALE_SRC}" alt="">`;

    return `<div class="s3-turn" data-item-key="${esc(k)}" ${isBot ? 'data-bot-item="1"' : ''}>
      <div class="s3-bub-u-wrap">
        <div class="s3-bub-meta">${esc(whereLabel)} · <span class="s3-num">${esc(when(it.at))}</span></div>
        <div class="s3-bub-u">${esc(it.text)}</div>
      </div>
      <div class="s3-bub-ai">
        ${avatarIcon}
        <div class="s3-card-ai pending">
          <div class="s3-card-hd">
            <span class="s3-wait-tag"><i class="s3-dot warn"></i>${esc(whyBadge)}</span>
            <span class="s3-faint s3-num">${esc(when(it.at))}</span>
          </div>
          ${fx ? renderFixPanel(it, k, fx, draftVal) : isRemind ? `
            <div class="s3-card-txt">${esc(remindBody)}</div>
            <div class="s3-card-acts">
              ${!(isBot && (it.botUncertain || it.sensitive || it.onlyNonText)) ? `<button type="button" class="s3-btn sm pri" data-av="redraft" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>${isBot ? '让机器人起草回复' : '让分身起草回复'}</button>` : ''}
              ${quickDraftBtn}
              ${isBot ? `<button type="button" class="s3-btn sm" data-s3="bot-item-to-qa" data-q="${esc(it.text)}">+ 补充问答卡</button>` : ''}
              <button type="button" class="s3-btn sm" data-av="done" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>知道了</button>
              <button type="button" class="s3-link-muted" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>忽略</button>
            </div>
          ` : it.external ? `
            <div class="s3-card-txt">${esc(draftVal || '群分身尚未给出确定口径，等你补充标准说法。')}</div>
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-av="fix-open" data-key="${esc(k)}">补充正确口径</button>
            </div>
          ` : isBot ? `
            ${isEditing
              ? `<textarea id="avx-draft" class="s3-draft-ta" rows="3" data-edit="${esc(k)}">${esc(draftVal)}</textarea>`
              : `<div class="s3-card-txt">${Bot.replyPreview(draftVal, esc)}</div>`
            }
            ${ack[k] ? `<div class="s3-ack-warn">${esc(ackNote[k] || '该草稿包含承诺表态语句，请核对后再次点击批准回群。')}</div>` : ''}
            ${!botSendCheck.ok ? `<div class="s3-ack-warn" data-bot-send-blocked="1">暂不可发送：${esc(botSendCheck.reason)}</div>` : ''}
            <div class="s3-card-foot">${it.basis ? `依据：${esc(it.basis)} · ` : ''}审批后将由机器人「${esc(botName)}」回原群（不使用个人号）</div>
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-av="send" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" data-key="${esc(k)}" ${busy || !botSendCheck.ok ? 'disabled' : ''}>${ack[k] ? '再次确认并交机器人回群' : `批准由「${esc(botName)}」回群`}</button>
              <button type="button" class="s3-btn sm" data-s3="toggle-edit-draft" data-key="${esc(k)}">${isEditing ? '收起编辑' : '改稿'}</button>
              <button type="button" class="s3-link-muted" data-s3="bot-item-to-qa" data-q="${esc(it.text)}" data-a="${esc(draftVal)}">+ 存为问答卡</button>
              <button type="button" class="s3-link-muted" data-av="drop" data-a="${esc(it.avatarId)}" data-i="${esc(it.id)}" ${busy ? 'disabled' : ''}>忽略</button>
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

  function renderAutoSentCard(av, row, d) {
    const isBot = Bot.isBotAvatar(av);
    const botName = isBot ? Bot.botDisplayName(d, av) : '';
    const whereLabel = row.group ? `${row.where || '群聊'} · ${row.who || '同事'}` : `${row.who || '同事'} · 私聊`;
    const avatarIcon = isBot
      ? `<span class="s3-ai-bot">${Bot.BOT_SVG}</span>`
      : `<img class="s3-ai-av" src="${WHALE_SRC}" alt="">`;
    const statusLabel = isBot
      ? (row.manual ? '已提交机器人回群' : '已自动交机器人回群')
      : (row.recalled ? '已撤回' : (row.manual ? '已确认发出' : '已自动回复'));
    return `<div class="s3-turn">
      ${row.incoming ? `<div class="s3-bub-u-wrap">
        <div class="s3-bub-meta">${esc(whereLabel)} · <span class="s3-num">${esc(when(row.at))}</span></div>
        <div class="s3-bub-u">${esc(row.incoming)}</div>
      </div>` : ''}
      <div class="s3-bub-ai">
        ${avatarIcon}
        <div class="s3-card-ai">
          <div class="s3-card-hd">
            <div class="s3-row-acts">
              <b>${isBot ? `机器人分身 · ${esc(botName)}` : '你的数字分身'}</b>
              <span class="${!isBot && row.recalled ? 's3-faint' : 's3-ok-tag'}">${esc(statusLabel)} · <span class="s3-num">${esc(when(row.at))}</span></span>
            </div>
            ${!isBot && !row.recalled && row.canRecall && row.itemId ? `<button type="button" class="s3-link-warn" data-av="recall" data-a="${esc(av.id)}" data-i="${esc(row.itemId)}">撤回</button>` : ''}
          </div>
          <div class="s3-card-txt">${isBot ? Bot.replyPreview(row.text || row.result || '', esc) : esc(row.text || row.result || '')}</div>
        </div>
      </div>
    </div>`;
  }

  function renderOverviewStream(av, d, roster) {
    const isBot = Bot.isBotAvatar(av);
    const botName = isBot ? Bot.botDisplayName(d, av) : '';
    const selId = st.chatFilter;
    const selChat = selId !== 'all' ? roster.find(c => c.id === selId) : null;
    if (selId !== 'all' && !selChat) st.chatFilter = 'all';

    const pendingAll = pendingItemsForAvatar(av, d);
    const pending = st.chatFilter === 'all' ? pendingAll : pendingAll.filter(i => i.conv === st.chatFilter);

    const autoRows = (av.autoLog || []).filter(r => (!isBot || r.group) && (st.chatFilter === 'all' || r.conv === st.chatFilter));
    const manualSent = (av.log || [])
      .filter(r => (!isBot || r.group) && (r.act === 'sent' || r.act === 'recalled') && (st.chatFilter === 'all' || r.conv === st.chatFilter || r.where === selChat?.name))
      .filter(r => !autoRows.some(a => a.itemId && a.itemId === r.itemId))
      .slice(0, 6)
      .map(r => ({ at: r.at, group: !!r.group, where: r.where, who: r.who, incoming: r.text, text: r.sentText || r.result || (isBot ? '已交机器人回群' : '已发送回复'), canRecall: !isBot && r.canRecall, recalled: !isBot && (r.act === 'recalled' || r.result === '已撤回'), itemId: r.itemId, manual: true }));
    const sentStream = [...autoRows.slice(0, 8), ...manualSent].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 8);

    const inProg = (d.inProgress || []).filter(p => p.avatarId === av.id && (st.chatFilter === 'all' || p.conv === st.chatFilter));
    const tryState = getTryOf(av.id);

    const blocks = [];
    const readyPending = pending.filter(i => !i.external && i.state === 'ready');
    const remindPending = pending.filter(i => !i.external && i.state === 'remind');
    const draftTotal = readyPending.length + pending.filter(i => i.external).length;

    if (draftTotal >= 2 || remindPending.length >= 2) {
      const stripText = isBot
        ? (draftTotal >= 2 && remindPending.length >= 2
          ? `当前有 ${draftTotal} 条机器人草稿待逐条审批、${remindPending.length} 条提醒`
          : draftTotal >= 2
            ? `当前有 ${draftTotal} 条机器人草稿待逐条审批（不支持批量发送，可批量忽略）`
            : `当前有 ${remindPending.length} 条机器人提醒待查看`)
        : (draftTotal >= 2 && remindPending.length >= 2
          ? `当前有 ${draftTotal} 条待审草稿、${remindPending.length} 条历史提醒`
          : draftTotal >= 2
            ? `当前有 ${draftTotal} 条草稿待你拍板（上级与承诺类会单独二次核验）`
            : draftTotal
              ? `当前有 ${remindPending.length} 条历史提醒待查看（另有 ${draftTotal} 条待审草稿，清理时不受影响）`
              : `当前有 ${remindPending.length} 条历史提醒待查看`);
      blocks.push(`<div class="s3-batch-strip">
        <span class="s3-num">${stripText}</span>
        <div class="s3-row-acts">
          ${!isBot && readyPending.length >= 2 ? '<button type="button" class="s3-btn sm pri" data-s3="send-all-ready">批量发出就绪草稿</button>' : ''}
          ${remindPending.length >= 2 ? `<button type="button" class="s3-btn sm s3-num" data-s3="clear-old-reminds">清理旧提醒（${remindPending.length} 条）</button>` : ''}
          ${draftTotal >= 2 ? '<button type="button" class="s3-btn sm" data-s3="drop-all-filtered">全部忽略</button>' : ''}
        </div>
      </div>`);
    }

    const aiIcon = isBot
      ? `<span class="s3-ai-bot">${Bot.BOT_SVG}</span>`
      : `<img class="s3-ai-av" src="${WHALE_SRC}" alt="">`;

    for (const p of inProg) {
      blocks.push(`<div class="s3-bub-ai">
        ${aiIcon}
        <div class="s3-card-ai"><span class="s3-ok-tag"><i class="s3-dot ok pulse"></i>正在为「${esc(p.convName || '新消息')}」检索上下文并生成答复…</span></div>
      </div>`);
    }

    for (const qn of st.quickNotes.filter(q => (q.avId || av.id) === av.id)) {
      blocks.push(`<div class="s3-turn">
        <div class="s3-bub-u-wrap"><div class="s3-bub-meta">你交代给${isBot ? '机器人分身' : '分身'} · <span class="s3-num">${esc(when(qn.at))}</span></div><div class="s3-bub-u">${esc(qn.ask)}</div></div>
        <div class="s3-bub-ai">
          ${aiIcon}
          <div class="s3-card-ai">
            <div class="s3-card-hd"><b>${isBot ? `机器人分身 · ${esc(botName)}` : '你的数字分身'}</b><span class="s3-ok-tag">${esc(qn.tag)}</span></div>
            <div class="s3-card-txt">${esc(qn.reply)}</div>
            ${qn.basis ? `<div class="s3-card-foot">${esc(qn.basis)}</div>` : ''}
          </div>
        </div>
      </div>`);
    }

    if (tryState?.running && st.composerMode === 'try') {
      blocks.push(`<div class="s3-bub-ai">${aiIcon}<div class="s3-card-ai"><span class="s3-ok-tag"><i class="s3-dot ok pulse"></i>正在沙盒模拟试答「${esc(tryState.running.question)}」（零外发）…</span> <button type="button" class="s3-link-muted" data-av="try-stop">停止</button></div></div>`);
    }

    for (const it of pending) blocks.push(renderPendingCard(av, it, d));
    for (const row of sentStream) blocks.push(renderAutoSentCard(av, row, d));

    if (!blocks.length) {
      if (isBot) {
        const gCnt = Bot.sanitizeBotTargets(av.targets).length;
        const audDesc = Bot.botAudienceText(av);
        const autoActive = isAvatarAutoActive(av, d);
        const stateTag = !av.enabled || d.paused ? '已停用' : autoActive ? '机器人自动回群中' : '机器人待审拟稿模式';
        blocks.push(`<div class="s3-bub-ai">
          ${aiIcon}
          <div class="s3-card-ai" data-bot-empty-state="1">
            <div class="s3-card-hd"><b>机器人分身 · ${esc(botName)}</b><span class="${av.enabled && !d.paused ? 's3-ok-tag' : 's3-faint'}">${esc(stateTag)}</span></div>
            <div class="s3-card-txt">${selChat
              ? `当前查看群聊「${esc(selChat.name)}」（仅响应 ${esc(audDesc)}；${selChat.mode === 'auto' && autoActive ? '达把握阈值直接由机器人回群' : selChat.mode === 'remind' ? '仅提醒本人' : '先起草交你审批后再由原机器人回原群'}）。目前暂无待办提问。`
              : `${esc(Bot.BOT_GROUP_HINT)}。当前已选 ${gCnt} 个群，触发权限：${esc(audDesc)}；资料仅使用本分身绑定的群共享文本文件与问答卡，绝不读取本人私聊、画像或日程。`
            }</div>
            <div class="s3-card-acts">
              <button type="button" class="s3-btn sm pri" data-s3="subtab" data-val="try">去沙盒试答示例题</button>
              <button type="button" class="s3-btn sm" data-s3="subtab" data-val="scope">配置群与可提问成员</button>
              <button type="button" class="s3-link-muted" data-s3="subtab" data-val="ctx">绑定群共享文本与问答卡</button>
            </div>
          </div>
        </div>`);
      } else {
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
      : isBot
        ? `<span class="s3-faint">${selChat ? `当前群聊：${esc(selChat.name)} · 从群成员列表 @机器人` : `机器人分身 · ${esc(Bot.botAudienceText(av))} · 今日自动回复 ${Number(av.stats?.auto) || 0} / 上限 ${av.permissions?.dailyCap || 30} 条`}</span>`
        : `<span class="s3-faint">${selChat ? `当前会话：${esc(selChat.name)} · ${selChat.leader ? '上级保护（固定转草稿）' : '自动同步'}` : `值守中 · 今日已代答 ${Number(av.stats?.auto) || 0} 条 / 上限 ${av.permissions?.dailyCap || 30} 条${av.liveStatus ? ' · ' + esc(av.liveStatus) : ''}`}</span>`;

    const compPlaceholder = st.composerMode === 'try'
      ? (isBot ? '输入群成员可能 @助手 提问的问题，立即在对话流模拟试答（零外发）…' : '输入同事可能问你的问题，立即在对话流里模拟试答（零外发）…')
      : (isBot ? '输入回复规则，回车后对这个分身负责的所有群生效…' : '像在主页一样跟你的数字分身交代今日状态或应答规则（回车即生效）…');

    return `<div class="s3-stream" data-sc="s3-stream">${blocks.join('')}</div>
      <div class="s3-comp-wrap">
        <div class="s3-comp">
          <input type="text" data-s3-in="quickAsk" value="${esc(st.quickAsk)}" placeholder="${esc(compPlaceholder)}">
          <div class="s3-comp-bar">
            ${compFootLeft}
            <div class="s3-row-acts">
              <div class="s3-seg xs" title="切换底部输入框用途">
                <button type="button" class="${st.composerMode === 'teach' ? 'on' : ''}" data-s3="comp-mode" data-val="teach">${isBot ? '交代群规则' : '交代状态/规则'}</button>
                <button type="button" class="${st.composerMode === 'try' ? 'on' : ''}" data-s3="comp-mode" data-val="try">直接试答</button>
              </div>
              <button type="button" class="s3-send-circle" data-s3="quick-submit" aria-label="发送">${UP_SVG}</button>
            </div>
          </div>
        </div>
      </div>`;
  }

  function renderBotScopeRightList(av) {
    const d = getData();
    const tg = targetsMatchOwner(getTargets()) ? getTargets() : null;
    const allGroups = Bot.botCandidateGroups(d, tg, av.targets);
    const q = st.scopeQ.trim().toLowerCase();
    const filtered = allGroups.filter(g => !q || String(g.name || '').toLowerCase().includes(q) || String(g.id || '').toLowerCase().includes(q));
    const pg = paginate(filtered, st.scopeRightPg, 5);
    st.scopeRightPg = pg.at;
    const targetIds = new Set(Bot.sanitizeBotTargets(av.targets).map(t => t.id));

    if (!filtered.length) {
      return `<div class="s3-empty-inline">${allGroups.length ? '未搜到匹配的群聊，可换关键词或点右上「刷新」。' : '暂未读取到群聊列表，在群内有消息或拉入机器人后点右上「刷新」。'}</div>`;
    }

    const rowsHtml = pg.rows.map(g => {
      const checked = targetIds.has(g.id);
      return `<div class="s3-rw compact">
        <button type="button" class="s3-chk ${checked ? 'on' : ''}" data-s3="toggle-target" data-id="${esc(g.id)}" data-name="${esc(g.name || g.id)}" data-type="group" aria-label="${esc(g.name || g.id)}">${CHK_SVG}</button>
        <div class="s3-rw-tx" style="cursor:pointer" data-s3="toggle-target" data-id="${esc(g.id)}" data-name="${esc(g.name || g.id)}" data-type="group">
          <b class="s3-el" title="${esc(g.name || g.id)}">${esc(g.name || g.id)}</b>
          <span>${g.seenByBot ? '机器人收到过该群消息' : '群聊 · 邀请机器人入群后 @它'}</span>
        </div>
        <button type="button" class="${checked ? 's3-link-btn' : 's3-link-muted'}" data-s3="toggle-target" data-id="${esc(g.id)}" data-name="${esc(g.name || g.id)}" data-type="group">${checked ? '已纳入' : '未选'}</button>
      </div>`;
    }).join('');

    const pager = pg.pages > 1 ? `<div class="s3-mini-pager">
      <span class="s3-faint">第 <span class="s3-num">${pg.at + 1}/${pg.pages}</span> 页（共 ${filtered.length} 个群）</span>
      <div class="s3-row-acts">
        <button type="button" class="s3-link-muted" data-s3="scope-r-pg" data-d="-1" ${pg.at ? '' : 'disabled'}>上一页</button>
        <button type="button" class="s3-link-muted" data-s3="scope-r-pg" data-d="1" ${pg.at < pg.pages - 1 ? '' : 'disabled'}>下一页</button>
      </div>
    </div>` : '';

    return rowsHtml + pager;
  }

  function renderBotPaneScope(av) {
    const sched = av.schedule === 'work' ? 'work' : 'all';
    const botTargets = Bot.sanitizeBotTargets(av.targets, { allowAuto: true });
    const audience = st.botPendingSelected === av.id ? 'selected' : Bot.botAudienceOf(av);
    const members = Bot.botMembersOf(av);
    const people = allKnownPeople();
    const memberIds = new Set(members.map(m => m.id));
    const pgL = paginate(botTargets, st.scopeLeftPg, 4);
    st.scopeLeftPg = pgL.at;

    const audiencePanel = `<div class="s3-bot-scope-aud" data-bot-scope-audience>
      <div class="s3-sec-cap">
        <span>可提问成员（从群成员列表 @机器人 提问）</span>
        <div class="s3-seg sm" role="group" aria-label="机器人可提问成员范围">
          ${Bot.BOT_AUDIENCES.map(([k, label]) => `<button type="button" class="${audience === k ? 'on' : ''}" data-s3="bot-set-audience" data-val="${k}">${esc(label)}</button>`).join('')}
        </div>
      </div>
      ${audience === 'selected' ? `<div class="s3-bot-members">
        <div class="s3-row-acts">
          ${members.length
            ? members.map(m => `<span class="s3-att-chip" data-bot-member="${esc(m.id)}">${esc(m.name)}${m.id !== m.name ? ` (${esc(m.id)})` : ''} <button type="button" class="s3-x" data-s3="bot-del-member" data-id="${esc(m.id)}" aria-label="移除成员">×</button></span>`).join('')
            : '<span class="s3-faint">当前尚未添加额外指定成员（本人始终可触发）</span>'}
        </div>
        <div class="s3-row-acts" style="margin-top:6px">
          ${people.length ? `<select class="s3-inp sm" style="width:176px" data-s3-chg="bot-pick-member"><option value="">从通讯录添加同事…</option>${people.filter(p => !memberIds.has(p.id)).map(p => `<option value="${esc(p.id)}" data-name="${esc(p.name || p.id)}">${esc(p.name || p.id)}</option>`).join('')}</select>` : ''}
          <input type="text" class="s3-inp sm" style="flex:1;min-width:170px" data-s3-in="botMemberInput" value="${esc(st.botMemberInput)}" placeholder="输入工号/账号或「姓名 工号」后点添加…">
          <button type="button" class="s3-btn sm" data-s3="bot-add-member">添加成员</button>
        </div>
      </div>` : `<div class="s3-faint" style="margin-bottom:8px">${esc((Bot.BOT_AUDIENCES.find(x => x[0] === audience) || [])[2] || '')}（变更群或可提问人后如需自动回群请重新开启自动回复）</div>`}
    </div>`;

    const leftBody = pgL.rows.length
      ? pgL.rows.map(t => {
        const mode = targetModeOf(av, t);
        return `<div class="s3-rw">
          <button type="button" class="s3-chk on" data-s3="toggle-target" data-id="${esc(t.id)}" data-name="${esc(t.name)}" data-type="group" title="移出选定群聊">${CHK_SVG}</button>
          <div class="s3-rw-tx">
            <b class="s3-el" title="${esc(t.name)}">${esc(t.name)}</b>
            <span>群聊 · 从群成员列表 @机器人 时响应</span>
          </div>
          <div class="s3-seg xs">
            ${[['auto', '自动回'], ['draft', '拟草稿'], ['remind', '仅提醒']].map(([ak, an]) =>
              `<button type="button" class="${mode === ak ? 'on' : ''}" data-s3="chat-mode" data-id="${esc(t.id)}" data-name="${esc(t.name)}" data-type="group" data-val="${ak}">${an}</button>`
            ).join('')}
          </div>
        </div>`;
      }).join('')
      : `<div class="s3-rw"><div class="s3-rw-tx"><b>尚未选定群聊</b><span>${esc(Bot.BOT_GROUP_HINT)}；停用状态下允许暂不选群。</span></div></div>`;

    const leftPager = pgL.pages > 1 ? `<div class="s3-mini-pager">
      <span class="s3-faint">第 <span class="s3-num">${pgL.at + 1}/${pgL.pages}</span> 页（共 ${botTargets.length} 个群）</span>
      <div class="s3-row-acts">
        <button type="button" class="s3-link-muted" data-s3="scope-l-pg" data-d="-1" ${pgL.at ? '' : 'disabled'}>上一页</button>
        <button type="button" class="s3-link-muted" data-s3="scope-l-pg" data-d="1" ${pgL.at < pgL.pages - 1 ? '' : 'disabled'}>下一页</button>
      </div>
    </div>` : '';

    return `<div class="s3-pane">
      <div class="s3-pane-top">
        <div class="s3-row-acts">
          <span class="s3-lock-tag">仅指定群聊（严禁私聊与全量扩围）</span>
          <span class="s3-faint">${esc(Bot.BOT_GROUP_HINT)}</span>
        </div>
        <div class="s3-seg sm">
          ${[['all', '全天值守'], ['work', '工作时段']].map(([k, n]) =>
            `<button type="button" class="${sched === k ? 'on' : ''}" data-s3="set-sched" data-val="${k}">${n}</button>`
          ).join('')}
        </div>
      </div>

      ${audiencePanel}

      <div class="s3-cc2">
        <section>
          <div class="s3-sec-cap">
            <span>已选定的工作群聊（${botTargets.length}）</span>
            <small>支持按群设拟草稿 / 自动回 / 仅提醒</small>
          </div>
          ${leftBody}
          ${leftPager}
        </section>

        <aside>
          <div class="s3-sec-cap">
            <span>群聊名单点选（网关群 + 本机同步群）</span>
            <button type="button" class="s3-link-muted" data-av="targets-retry" data-force="1">刷新</button>
          </div>
          <input type="text" class="s3-inp" style="margin-bottom:6px" data-s3-in="scopeQ" value="${esc(st.scopeQ)}" placeholder="搜索群聊名称或群号…">
          <div data-s3-pick-list>${renderBotScopeRightList(av)}</div>
        </aside>
      </div>
    </div>`;
  }

  function renderScopeRightList(av) {
    if (Bot.isBotAvatar(av)) return renderBotScopeRightList(av);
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
    if (Bot.isBotAvatar(av)) return renderBotPaneScope(av);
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
    const isBot = Bot.isBotAvatar(av);
    const p = av.permissions || F.permissionsOf(av);
    const cwdPath = d?.workCwd?.path || '默认本机分身隔离目录';
    const swRow = (k, title, desc, warnOff = '') => {
      const isOn = p[k] !== false;
      return `<div class="s3-rw">
        <div class="s3-rw-tx"><b>${title}</b><span class="${!isOn && warnOff ? 's3-warn-txt' : ''}">${!isOn && warnOff ? warnOff : desc}</span></div>
        <button type="button" class="s3-sw" role="switch" aria-checked="${isOn}" data-s3="perm-sw" data-key="${k}" aria-label="${title}"></button>
      </div>`;
    };

    if (isBot) {
      return `<div class="s3-pane"><div class="s3-cceq">
        <section>
          <div class="s3-sec-cap"><span>回复与审批</span><small>变更权限后，需重新开启自动回复</small></div>
          ${swRow('autoText', '允许机器人自动回复文字', '仅对你确认过的群生效。关闭后每条回复都需你批准。')}
          ${swRow('leaderDraft', '上级参与时先审批', '近期发言中有上级，或无法确认时，先交给你。', '已关闭上级发言保护')}
          ${swRow('commitHold', '涉及承诺或审批时先确认', '例如“下周交付”“同意上线”，先留作草稿。', '已关闭承诺和审批保护')}
          <div class="s3-rw">
            <div class="s3-rw-tx"><b>自动回复的最低把握度</b><span>低于 ${p.minConf}% 时交给你审批</span></div>
            <div class="s3-seg xs">
              ${[60, 70, 85].map(v => `<button type="button" class="${p.minConf === v ? 'on' : ''}" data-s3="perm-num" data-key="minConf" data-val="${v}">${v}%</button>`).join('')}
            </div>
          </div>
        </section>

        <section>
          <div class="s3-sec-cap"><span>资料与回复限制</span><small>只在原群回答</small></div>
          ${swRow('readDocs', '允许读取群共享文件', '只从你在「群共享资料」中选择的文件提取相关段落。')}
          <div class="s3-rw">
            <div class="s3-rw-tx"><b>个人资料与操作</b><span>不读私聊、个人画像和日程，不发附件，无法撤回。</span></div>
            <span class="s3-lock-tag">始终限制</span>
          </div>
          <div class="s3-rw">
            <div class="s3-rw-tx"><b>敏感信息</b><span>检测到口令、密钥或保密内容时阻止发送。</span></div>
            <span class="s3-lock-tag">始终限制</span>
          </div>
          <div class="s3-rw">
            <div class="s3-rw-tx"><b>在群里 @机器人</b><span>只答获准成员的问题。无法核实点名时，最多生成草稿。</span></div>
          </div>
          <div class="s3-rw">
            <div class="s3-rw-tx">
              <b>每天最多自动回复</b>
              <span>同一个群两次自动回复至少相隔 60 秒</span>
            </div>
            <div class="s3-seg xs">
              ${[30, 50, 100].map(n => `<button type="button" class="${p.dailyCap === n ? 'on' : ''}" data-s3="perm-num" data-key="dailyCap" data-val="${n}">${n} 条</button>`).join('')}
            </div>
          </div>
        </section>
      </div></div>`;
    }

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
    const isBot = Bot.isBotAvatar(av);
    const d = getData();
    const learn = isBot ? { loaded: true, loading: false, cards: [] } : getLearnOf(av.id);
    if (!isBot && !learn.loaded && !learn.loading) void loadLearned(av.id, true);
    const nameVal = st.draftInputs[`name:${av.id}`] ?? av.name ?? (isBot ? '群机器人分身' : '我的数字分身');
    const pfxVal = st.draftInputs[`pfx:${av.id}`] ?? av.prefix ?? (isBot ? Bot.botDisplayName(d, av) : '我的数字分身');
    const personaVal = st.draftInputs[`persona:${av.id}`] ?? av.persona ?? '';
    const rules = av.customRules || [];
    const cards = isBot ? [] : (learn.cards || []);
    const combined = [
      ...rules.map(r => ({ kind: 'rule', id: r.id, title: r.title || '自定义规则', desc: r.desc, on: r.on !== false })),
      ...cards.map(c => ({ kind: 'corr', id: c.id, title: `纠错记忆 #${String(c.id).replace(/^cor-/, '')} · ${c.question.slice(0, 22)}`, desc: `标准口径：${c.correctAnswer}`, on: !!c.active })),
    ];
    const pg = paginate(combined, st.customRightPg, st.ruleAdderOpen ? 3 : 4);
    st.customRightPg = pg.at;

    const tones = isBot ? Bot.BOT_TONES : F.TONES;
    const curTone = isBot
      ? (Bot.BOT_TONES.includes(av.tone) ? av.tone : '干练专业')
      : (av.tone || '本人原声');

    return `<div class="s3-pane"><div class="s3-cceq">
      <section>
        <div class="s3-sec-cap">
          <span>${isBot ? '机器人身份与群角色设定' : '身份标识与本人说话风格'}</span>
          ${isBot
            ? `<small>WeLink 对外显示：${esc(Bot.botDisplayName(d, av))}</small>`
            : `<div class="s3-row-acts">
                <button type="button" class="s3-link-muted" data-av="self-open">我的说话画像</button>
                <button type="button" class="s3-link-btn" data-av="persona">从近期发言提取风格</button>
              </div>`
          }
        </div>
        ${isBot ? `<div class="s3-rw">
          <div class="s3-rw-tx"><b>分身内部名称</b><span>仅在公司 HUB-H 列表内区分不同群职责，WeLink 群内显示实际绑定的机器人名</span></div>
          <input type="text" class="s3-inp sm" style="width:180px" maxlength="30" data-s3-in="botName" value="${esc(nameVal)}">
        </div>` : ''}
        <div class="s3-rw">
          <div class="s3-rw-tx">${isBot ? '<b>群内角色简称</b><span>用于生成答复，群里仍显示绑定的机器人名</span>' : `<b>消息前缀标识</b><span>自动代答冠以「🤖【${esc(pfxVal)}】」，清晰透明且防分身互聊</span>`}</div>
          <div class="s3-pfx-box"><span>【</span><input type="text" class="s3-inp sm center" maxlength="20" data-s3-in="prefix" value="${esc(pfxVal)}"><span>】</span></div>
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>对外隐藏底层模型名称</b><span>${isBot ? '被问及实现时仅说明为本群答疑助手，不透露底层模型信息' : '被问及实现时仅自称本人的数字分身，绝不透露背后具体模型'}</span></div>
          ${isBot ? '<span class="s3-faint">始终隐藏</span>' : `<button type="button" class="s3-sw" role="switch" aria-checked="${av.hideModel !== false}" data-s3="sw-hidemodel" aria-label="对外隐藏底层模型名称"></button>`}
        </div>
        <div class="s3-rw">
          <div class="s3-rw-tx"><b>回复口吻基调</b><span>${isBot ? '面向群内公共答疑的中立客观语气，不模仿或导入本人私人说话风格' : `可叠加本人近期发言习惯与改稿范例（已积累 ${av.examples || 0} 条范例）`}</span></div>
          <div class="s3-seg xs">
            ${tones.map(t => `<button type="button" class="${curTone === t ? 'on' : ''}" data-s3="set-tone" data-val="${t}">${t}</button>`).join('')}
          </div>
        </div>
        <div class="s3-field-blk">
          <div class="s3-field-hd"><span>${isBot ? '机器人群角色与回答边界（失焦或点保存即生效）' : '人设与补充表达习惯（失焦或点保存即生效）'}</span><button type="button" class="s3-link-btn" data-s3="save-persona">保存</button></div>
          <textarea class="s3-inp ta" rows="2" data-s3-in="persona" placeholder="${isBot ? '例如：仅回答本群测试环境与发版流程问题；资料未记载的事项请直接提示联系群主确认…' : '例如：说话直接先给结论；不确定细节明确说稍后本人核实，绝不替我答应新排期…'}">${esc(personaVal)}</textarea>
        </div>
      </section>

      <section>
        <div class="s3-sec-cap">
          <span>${isBot ? `本群自定义应答规则（${rules.length}）` : `自定义应答规则与纠错记忆（${combined.length}）`}</span>
          <div class="s3-row-acts">
            ${isBot ? '<button type="button" class="s3-link-muted" data-s3="subtab" data-val="ctx">用问答卡维护标准答案 →</button>' : ''}
            <button type="button" class="s3-link-btn" data-s3="toggle-rule-add">${st.ruleAdderOpen ? '收起' : '+ 新增规则'}</button>
          </div>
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
        </div>`).join('') : `<div class="s3-rw"><div class="s3-rw-tx"><b>${isBot ? '暂无自定义应答规则' : '暂无自定义规则或纠错卡'}</b><span>${isBot ? '可点右上「+ 新增规则」；固定问答口径请到「群共享资料」页添加标准问答卡' : '可点右上「+ 新增规则」，或在对话动态底部输入框直接用自然语言交代'}</span></div></div>`}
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
    const isBot = Bot.isBotAvatar(av);
    const liveVal = st.draftInputs[`live:${av.id}`] ?? av.liveStatus ?? '';
    const roleVal = st.draftInputs[`role:${av.id}`] ?? av.roleBg ?? '';

    if (isBot) {
      const docs = (av.sources || []).map((s, idx) => {
        const check = Bot.validateBotSource(s);
        const label = check.ok ? `群共享 ${check.ext} 文本` : check.reason;
        return { kind: 'doc', idx, id: `doc-${idx}`, title: s.name || s.path, sub: `${label} · ${s.path}` };
      });
      const qas = (av.qaCards || []).map(q => ({ kind: 'qa', id: q.id, title: `问答卡 · ${q.q}`, sub: q.a, on: q.on !== false }));
      const combined = [...docs, ...qas];
      const pg = paginate(combined, st.ctxRightPg, st.qaAdderOpen ? 3 : 4);
      st.ctxRightPg = pg.at;

      return `<div class="s3-pane"><div class="s3-cceq">
        <section>
          <div class="s3-sec-cap"><span>回答时可以参考什么</span><small>不读私聊和个人日程</small></div>
          <div class="s3-field-blk top-line">
            <div class="s3-field-hd">
              <span>业务背景和职责范围（离开输入框时保存）</span>
              <button type="button" class="s3-link-btn" data-s3="save-ctx-fields">保存</button>
            </div>
            <textarea class="s3-inp ta" rows="3" data-s3-in="roleBg" placeholder="例如：本群用于研发与测试团队同步版本提测规范、常见构建报错排查与答疑，不处理个人请假或私人审批…">${esc(roleVal)}</textarea>
          </div>
          <div class="s3-rw">
            <div class="s3-rw-tx">
              <b>本群最近的问答</b>
              <span>只参考本群已发出的机器人回答和对应问题</span>
            </div>
            <div class="s3-seg xs">
              ${F.WINDOW_COUNTS.map(n => `<button type="button" class="${(av.windowCount || 20) === n ? 'on' : ''}" data-s3="set-win" data-val="${n}">近 ${n} 条</button>`).join('')}
            </div>
          </div>
          <div class="s3-rw">
            <div class="s3-rw-tx"><b>共享范围</b><span>职责、规则和资料供这个分身负责的所有群使用。各群问答记录相互独立。</span></div>
          </div>
        </section>

        <section>
          <div class="s3-sec-cap">
            <span>共享文件与问答卡${combined.length ? '（' + combined.length + '）' : ''}</span>
            <div class="s3-row-acts">
              <button type="button" class="s3-link-muted" data-s3="toggle-qa-add">${st.qaAdderOpen ? '收起' : '+ 问答卡'}</button>
              <button type="button" class="s3-link-btn" data-av="source" data-t="file" title="${esc(Bot.BOT_SOURCE_HELP)}">+ 文本文件</button>
            </div>
          </div>
          ${st.qaAdderOpen ? `<div class="s3-inline-adder" data-bot-qa-adder="1">
            <input type="text" class="s3-inp sm" data-s3-in="newQaQ" value="${esc(st.newQaQ)}" placeholder="群成员常问的问题…">
            <input type="text" class="s3-inp sm" style="margin-top:6px" data-s3-in="newQaA" value="${esc(st.newQaA)}" placeholder="经核准的群公开标准答复…">
            <div class="s3-row-acts" style="margin-top:8px;justify-content:flex-end">
              <button type="button" class="s3-btn sm" data-s3="toggle-qa-add">取消</button>
              <button type="button" class="s3-btn sm pri" data-s3="add-qa-save">保存问答卡</button>
            </div>
          </div>` : ''}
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
          </div>`).join('') : `<div class="s3-rw"><div class="s3-rw-tx"><b>添加标准问答，或从文件中查找依据</b><span>${esc(Bot.BOT_SOURCE_HELP)}</span></div></div>`}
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
    const isBot = Bot.isBotAvatar(av);
    if (shown.action === 'skip') return { auto: false, tag: '判断无需回复 → 自动静默跳过' };
    if (shown.action !== 'draft' || !String(shown.answer || '').trim()) {
      return { auto: false, tag: `转人工提醒 · ${shown.why || '依据不足不硬答'}` };
    }
    if (!av.autoSend?.on) {
      return { auto: false, tag: isBot ? '默认不自动直发 → 生成机器人草稿待你逐条审批' : '当前未开自动直发 → 生成草稿待你确认' };
    }
    const perms = av.permissions || F.permissionsOf(av);
    if (!perms.autoText) return { auto: false, tag: '权限护栏已关纯文本直发 → 转草稿' };
    if (perms.commitHold && R.commitRisk(shown.answer)) return { auto: false, tag: '命中排期/应承护栏 → 自动转草稿待确认' };
    if (isBot
      ? (F.unsafeRobotText(shown.answer) || F.unsafeRobotText(shown.question))
      : (R.sensitiveHit(shown.answer) || R.sensitiveHit(shown.question))) {
      return { auto: false, tag: isBot ? '命中安全底线护栏 → 自动转草稿' : '命中敏感内容护栏 → 自动转草稿' };
    }
    if ((Number(shown.confidence) || 0) < perms.minConf) return { auto: false, tag: `把握度低于 ${perms.minConf}% 阈值 → 自动转草稿` };
    return { auto: true, tag: isBot ? '满足直发条件 → 将由绑定机器人自动回原群' : '满足直发条件 → 将直接自动回复' };
  }

  function renderPaneTry(av) {
    const isBot = Bot.isBotAvatar(av);
    const t = getTryOf(av.id);
    // 机器人分身试答仅使用示例题或手填，不拉取真实聊天会话样本
    if (!isBot && !t.loaded && !t.loading) void loadTryout(av.id);
    const samples = isBot ? [] : (t.samples || []).filter(s => s.kind !== 'dm').slice(0, 3);
    const shown = t.history.find(h => h.id === t.pick) || t.history[0] || null;
    const verdict = simulateAutoVerdict(av, shown);

    const auditAll = [
      ...(av.autoLog || []).filter(r => !isBot || r.group).map(r => ({ at: r.at, who: r.group ? `${r.where} · ${r.who}` : r.who, msg: r.text, recalled: !isBot && !!r.recalled, canRecall: !isBot && !!r.canRecall, itemId: r.itemId, tag: isBot ? '自动交机器人' : (r.recalled ? '已撤回' : '自动回复') })),
      ...(av.log || []).filter(r => (!isBot || r.group) && !(av.autoLog || []).some(a => a.itemId && a.itemId === r.itemId)).map(r => ({ at: r.at, who: `${r.where || ''} ${r.who || ''}`.trim(), msg: r.sentText || r.why || r.result || r.text, recalled: !isBot && (r.act === 'recalled' || r.result === '已撤回'), canRecall: !isBot && !!r.canRecall, itemId: r.itemId, tag: isBot && r.act === 'sent' ? '已交机器人回群' : (r.result || r.act) })),
    ].sort((a, b) => (b.at || 0) - (a.at || 0));
    const pgA = paginate(auditAll, st.auditPg, 4);
    st.auditPg = pgA.at;

    const exampleButtons = isBot
      ? Bot.BOT_TRY_EXAMPLES.map(([shortQ, fullQ]) => `<button type="button" class="s3-link-muted" data-s3="try-fill" data-val="${esc(fullQ)}">${esc(shortQ)}</button>`).join('')
      : (samples.length
        ? samples.map(s => `<button type="button" class="s3-link-muted" data-s3="try-sample" data-id="${esc(s.id)}" data-q="${esc(s.question)}">${esc(s.question.slice(0, 18))}${s.question.length > 18 ? '…' : ''}</button>`).join('')
        : [['去哪里检查更新？', '请问客户端去哪里检查更新？'], ['评审共享文档在哪？', '下午评审的共享文档放在哪个目录下？'], ['下周能定联调排期吗？', '请问下周三前能把跨组联调排期定下来吗？']].map(([shortQ, fullQ]) =>
          `<button type="button" class="s3-link-muted" data-s3="try-fill" data-val="${esc(fullQ)}">${esc(shortQ)}</button>`
        ).join(''));

    return `<div class="s3-pane"><div class="s3-cc2">
      <section>
        <div class="s3-sec-cap"><span>沙盒模拟试答</span><small>${isBot ? '仅使用示例题或手填提问，受限无工具问答模型，全程零外发' : '真实走完范围、权限与知识库判定，全程零外发'}</small></div>
        <div class="s3-try-box">
          <div class="s3-preset-row" style="margin-bottom:10px">
            <span class="s3-faint">${isBot ? '示例速测：' : '真题速测：'}</span>
            ${exampleButtons}
          </div>
          <div class="s3-try-input-row">
            <input type="text" class="s3-inp" data-try-ask value="${esc(t.ask || '')}" placeholder="${isBot ? '输入群成员可能 @助手 提问的问题（回车立即试答）…' : '输入任意同事可能问你的问题（回车立即试答）…'}" ${t.running ? 'disabled' : ''}>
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
          <p class="s3-try-ans">${shown.answer ? (isBot ? esc(shown.answer) : `【${esc(av.prefix)}】${esc(shown.answer)}`) : esc(shown.why || '本题未生成直发正文，将转人工处理。')}</p>
          <div class="s3-faint">命中依据：${esc((shown.basis || []).join('；') || shown.route || (isBot ? '群共享文本资料与问答卡' : '当前人设与默认规则'))}</div>
          ${isBot ? `<div class="s3-try-rate-bar">
            <span class="s3-faint">需要固化或修正这类问题的标准答案？</span>
            <button type="button" class="s3-btn sm" data-s3="bot-item-to-qa" data-q="${esc(shown.question)}" data-a="${esc(shown.answer || '')}">+ 存为标准问答卡</button>
          </div>` : `<div class="s3-try-rate-bar">
            <span class="s3-faint">回答质量评价：</span>
            <div class="s3-seg xs">
              ${[['like', '像我'], ['unlike', '不像'], ['issue', '有问题']].map(([vk, vn]) =>
                `<button type="button" class="${(t.verdict || shown.verdict) === vk ? 'on' : ''}" data-av="try-verdict" data-k="${vk}">${vn}</button>`
              ).join('')}
            </div>
            ${(t.verdict === 'unlike' || t.verdict === 'issue') ? `<input type="text" class="s3-inp sm" style="flex:1;min-width:150px" maxlength="200" data-try-note value="${esc(t.note || '')}" placeholder="写一句正确答法，一并存入范例…">` : ''}
            ${t.verdict && (t.verdict !== shown.verdict || t.note) ? `<button type="button" class="s3-btn sm pri" data-av="try-rate" ${t.rating ? 'disabled' : ''}>存入范例</button>` : ''}
            ${t.rateMsg ? `<span class="s3-ok-tag">${esc(t.rateMsg)}</span>` : ''}
          </div>`}
        </div>` : `<div class="s3-try-res"><div class="s3-faint">${isBot ? '点上方示例题或手动输入群内问题，零风险验证机器人分身对群共享文本与问答卡的应答效果。' : '在上方点一道真题或输入问题，即可零风险验证当前范围、权限护栏与知识库的真实应答效果。'}</div></div>`}
      </section>

      <aside>
        <div class="s3-sec-cap"><span>今日审计流水（${auditAll.length}）</span><small>仅存本机</small></div>
        ${pgA.rows.length ? `<div class="s3-tl">${pgA.rows.map(s => `<div class="s3-tl-it ${s.recalled ? 'recalled' : ''}">
          <div class="s3-tl-hd">
            <b class="s3-el">${esc(s.who || '会话记录')}</b>
            <div class="s3-row-acts">
              <small class="s3-num">${esc(when(s.at))}</small>
              ${!isBot && !s.recalled && s.canRecall && s.itemId ? `<button type="button" class="s3-link-warn" data-av="recall" data-a="${esc(av.id)}" data-i="${esc(s.itemId)}">撤回</button>` : `<small class="s3-faint">${esc(s.tag)}</small>`}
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
    const isBot = Bot.isBotAvatar(av);
    const subtabs = isBot ? BOT_SUBTABS : PERSONAL_SUBTABS;
    const roster = watchedRosterOf(av, d);
    const pendingAll = pendingItemsForAvatar(av, d);
    const pendingByConv = new Map();
    for (const it of pendingAll) if (it.conv) pendingByConv.set(it.conv, (pendingByConv.get(it.conv) || 0) + 1);
    const readyAllCount = pendingAll.filter(i => i.external || i.state === 'ready').length;
    const remindAllCount = pendingAll.filter(i => !i.external && i.state === 'remind').length;

    const autoActive = isAvatarAutoActive(av, d);
    const subText = d.paused || !av.enabled
      ? (isBot && !av.enabled ? '已停用 · 待开启' : '已暂停运行')
      : Bot.botNeedsStopBeforeConfirm(av, d)
        ? '待停用后重认绑定'
        : autoActive
          ? (isBot ? `机器人自动回 · 今日 ${Number(av.stats?.auto) || 0} 条` : `自动答 · 今日 ${Number(av.stats?.auto) || 0} 条`)
          : readyAllCount === 0 && remindAllCount > 0
            ? `仅提醒 · 待看 ${remindAllCount} 条`
            : remindAllCount > 0
              ? `仅拟草稿 · 待审 ${readyAllCount} / 提醒 ${remindAllCount}`
              : (isBot && !readyAllCount) ? '逐条确认后回复' : `仅拟草稿 · 待审 ${readyAllCount} 条`;

    const tabRenderers = {
      overview: () => renderOverviewStream(av, d, roster),
      scope: () => renderPaneScope(av),
      perm: () => renderPanePerm(av, d),
      custom: () => renderPaneCustom(av),
      ctx: () => renderPaneCtx(av),
      try: () => renderPaneTry(av),
      ...(isBot ? {} : { portrait: () => renderPanePortrait() }),
    };
    const tabBody = (tabRenderers[st.subtab] || tabRenderers.overview)();
    const avatarBadge = isBot
      ? `<span class="s3-me-bot" title="机器人分身">${Bot.BOT_SVG}</span>`
      : `<img class="s3-me-av" src="${WHALE_SRC}" alt="">`;

    return `<div class="s3-lay" data-s3-identity="${isBot ? 'bot' : 'personal'}">
      <aside class="s3-side" aria-label="数字分身会话名册">
        <div class="s3-me">
          ${avatarBadge}
          <div class="s3-me-info">
            ${d.avatars.length > 1
              ? `<select class="s3-av-sel" data-s3-chg="switch-av" aria-label="切换数字分身">${d.avatars.map(x => `<option value="${esc(x.id)}" ${x.id === av.id ? 'selected' : ''}>${Bot.isBotAvatar(x) ? '[机器人] ' : '[个人号] '}${esc(x.name)}${x.pending ? `（${x.pending} 待审）` : ''}</option>`).join('')}</select>`
              : `<div class="s3-me-title"><b class="s3-el" title="${esc(av.name || '')}">${esc(av.name || (isBot ? '群机器人分身' : '我的数字分身'))}</b>${isBot ? '<span class="s3-id-pill">机器人</span>' : ''}</div>`
            }
            <span class="${autoActive ? 's3-ok-tag' : 's3-faint'}" ${autoActive ? 'data-auto-on' : ''}>${esc(subText)}</span>
          </div>
          <button type="button" class="s3-sw" role="switch" aria-checked="${autoActive}" data-s3="toggle-auto" title="${autoActive ? '点击关闭自动直发（改为先拟草稿等你确认）' : (isBot ? '点击开启机器人自动回群' : '点击开启自动回复')}" aria-label="自动回复总开关"></button>
        </div>

        <div class="s3-chat-list" data-sc="s3-chats">
          <button type="button" class="s3-chat-it ${st.chatFilter === 'all' && st.subtab === 'overview' ? 'on' : ''}" data-s3="pick-chat" data-id="all">
            <span class="s3-ava all" data-icon="all">${ALL_CHAT_SVG}</span>
            <div class="s3-chat-tx">
              <b class="s3-el">${isBot ? '全部选定群动态' : '全部对话动态'}</b>
              <span class="s3-el">${isBot ? `已选 ${roster.length} 个群${av.stats?.auto ? ` · 自动回 ${Number(av.stats.auto)} 条` : ''}` : `值守 ${roster.length} 个会话 · 今日代答 ${Number(av.stats?.auto) || 0}`}</span>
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
            const sub = pausedNow ? (isBot && !av.enabled ? '已停用 · 启用后生效' : '已暂停 · 恢复后值守')
              : c.mode === 'remind' ? (c.leader ? '上级保护 · 仅提醒' : '仅重要提醒')
              : c.leader ? '上级保护 · 仅拟草稿'
              : c.mode === 'auto' && autoActive ? (isBot ? '@机器人 · 自动回群' : (isGroup && c.atOnly ? '仅 @我 · 自动回' : '自动回复'))
              : (isBot ? '@机器人 · 待审拟稿' : '仅拟草稿');
            return `<button type="button" class="s3-chat-it ${st.chatFilter === c.id && st.subtab === 'overview' ? 'on' : ''}" data-s3="pick-chat" data-id="${esc(c.id)}">
              <span class="s3-ava t${tintIdx}" data-icon="${isGroup ? 'group' : 'user'}">${iconSvg}</span>
              <div class="s3-chat-tx">
                <b class="s3-el" title="${esc(c.name)}">${esc(displayName)}</b>
                <span class="s3-el">${esc(sub)}</span>
              </div>
              ${pCnt ? `<span class="s3-badge-wait s3-num">${pCnt}</span>` : `<span class="${c.mode === 'auto' && !c.leader && autoActive ? 's3-acc-txt' : 's3-faint'}" style="font-size:12px">${pausedNow ? (isBot && !av.enabled ? '停用' : '暂停') : c.mode === 'auto' && !c.leader && autoActive ? '自动' : c.mode === 'remind' ? '提醒' : '拟稿'}</span>`}
            </button>`;
          }).join('')}
        </div>

        <div class="s3-side-foot s3-side-foot-split">
          <button type="button" class="s3-btn s3-grow" data-s3="subtab" data-val="scope">${isBot ? '+ 管理选定群' : '+ 管理回复范围'}</button>
          <button type="button" class="s3-btn" data-s3="open-create" title="新建个人号分身或群聊机器人分身">+ 新建</button>
        </div>
      </aside>

      <section class="s3-main">
        <header class="s3-tabs">
          <nav class="s3-utabs" data-keep="s3-utabs" aria-label="数字分身功能页签">
            ${subtabs.map(([k, n]) => `<button type="button" class="${st.subtab === k ? 'on' : ''}" data-s3="subtab" data-val="${k}">${n}${k === 'overview' && pendingAll.length ? `<em class="s3-num">${pendingAll.length}</em>` : ''}</button>`).join('')}
          </nav>
          <div class="s3-top-r">
            ${statusStripHtml(av)}
            <button type="button" class="s3-more-btn" data-s3="toggle-menu" aria-label="更多操作" aria-expanded="${st.menuOpen}">${MORE_SVG}</button>
            ${st.menuOpen ? `<div class="s3-menu" role="menu">
              <button type="button" data-s3="open-create"><span>新建分身（个人号 / 机器人）</span><span>＋</span></button>
              <button type="button" data-s3="open-init"><span>${isBot ? '快速编辑当前机器人分身' : '重新一键配置当前分身'}</span><span>✦</span></button>
              ${isBot
                ? (av.enabled
                  ? '<button type="button" data-s3="bot-stop"><span>停用当前机器人分身</span><span>⏸</span></button>'
                  : '<button type="button" data-s3="bot-enable-open"><span>确认机器人并启用</span><span>▶</span></button>')
                : '<button type="button" data-av="open-session"><span>查看后台推理会话</span><span>→</span></button>'
              }
              <button type="button" data-av="pause-all"><span>${d.paused ? '恢复全部运行' : '暂停全部分身'}</span><span>${d.paused ? '▶' : '⏸'}</span></button>
              <button type="button" data-av="feedback"><span>反馈意见</span><span>→</span></button>
              ${(d.avatars.length > 1 || isBot) ? '<button type="button" class="danger" data-av="remove"><span>删除当前分身</span><span>×</span></button>' : ''}
              <hr>
              <button type="button" data-s3="switch-legacy"><span>切回旧版分身界面</span><span>↺</span></button>
            </div>` : ''}
          </div>
        </header>
        ${renderBanners(av)}
        <div class="s3-stage">${tabBody}</div>
      </section>
    </div>`;
  }

  // 切换页签或切换分身前将未失焦的真实表单改动自动保存，杜绝丢输入
  async function flushPendingDraftInputs(av) {
    if (!av) return;
    const isBot = Bot.isBotAvatar(av);
    const patch = {};
    const keysToClear = [];
    if (isBot && `name:${av.id}` in st.draftInputs) {
      const next = String(st.draftInputs[`name:${av.id}`] || '').trim();
      if (next && next !== av.name) patch.name = next;
      keysToClear.push(`name:${av.id}`);
    }
    if (`pfx:${av.id}` in st.draftInputs) {
      const next = String(st.draftInputs[`pfx:${av.id}`] || '').trim();
      if (next && next !== av.prefix) patch.prefix = next;
      keysToClear.push(`pfx:${av.id}`);
    }
    if (`persona:${av.id}` in st.draftInputs) {
      const next = String(st.draftInputs[`persona:${av.id}`] ?? '');
      if (next !== (av.persona || '')) patch.persona = next;
      keysToClear.push(`persona:${av.id}`);
    }
    if (!isBot && `live:${av.id}` in st.draftInputs) {
      const next = String(st.draftInputs[`live:${av.id}`] || '').trim();
      if (next !== (av.liveStatus || '')) patch.liveStatus = next;
      keysToClear.push(`live:${av.id}`);
    }
    if (`role:${av.id}` in st.draftInputs) {
      const next = String(st.draftInputs[`role:${av.id}`] || '').trim();
      if (next !== (av.roleBg || '')) patch.roleBg = next;
      keysToClear.push(`role:${av.id}`);
    }
    if (!keysToClear.length) return;
    for (const k of keysToClear) delete st.draftInputs[k];
    if (Object.keys(patch).length) {
      await save(patch);
    }
  }

  function promptBotEnableConfirm(av) {
    const d = getData();
    if (!av || !Bot.isBotAvatar(av)) return;
    if (Bot.botNeedsStopBeforeConfirm(av, d)) {
      flash('当前分身须先点击「先停用分身」，停用后再确认机器人名称重新启用');
      render();
      return;
    }
    const check = Bot.canBotEnable(av, d);
    if (!check.ok) {
      flash(check.reason);
      render();
      return;
    }
    const gCnt = Bot.sanitizeBotTargets(av.targets).length;
    const doEnable = async () => {
      if (!check.approval || check.approval !== Bot.botApproval(getData(), ensureSelectedAvatar())) {
        flash('机器人或授权范围已变化，请重新确认'); render(); return;
      }
      await save(Bot.buildBotEnablePatch(check), `已确认关联机器人「${check.botName}」并启用分身`, { avatarId: check.avatarId, allowConfirmBind: true });
    };
    if (typeof confirm === 'function') {
      confirm({
        title: `确认关联机器人「${check.botName}」并启用？`,
        body: `启用后将关联已绑定的 WeLink 机器人「${check.botName}」在已选的 ${gCnt} 个群内响应获准成员从名单 @它；即使当前处于断开状态，开启后也会自动重连。不会读取本人私聊、画像或忙碌日程。`,
        yes: `确认「${check.botName}」并启用`,
        run: doEnable,
      });
    } else {
      void doEnable();
    }
  }

  function promptBotAutoConfirm(av, targetAutoGroups, {
    nextTargetsForSave = null,
    needReopenAutoText = false,
    newlyAddedGroup = null,
    doneMsg = '已开启机器人自动回群（仅对已确认的草稿群内获准成员 @机器人 生效）',
  } = {}) {
    const d = getData();
    if (!av || !Bot.isBotAvatar(av)) return;
    // 硬红线：严禁在开启机器人自动回群时暗中调 pause-all 恢复全部个人号分身
    if (d?.paused) {
      flash('数字分身当前处于全部暂停状态，请先手工恢复运行后再开启机器人自动回群');
      render();
      return;
    }
    if (!av.enabled) {
      flash('当前机器人分身处于停用状态，请先确认机器人名称并启用分身');
      render();
      return;
    }
    if (Bot.botNeedsStopBeforeConfirm(av, d)) {
      flash('当前机器人绑定待重新确认，请先停用分身并重新确认机器人名称');
      render();
      return;
    }
    const r = Bot.robotStatusOf(d);
    if (!r.bound) {
      flash('尚未绑定机器人账号，无法开启自动回群');
      render();
      return;
    }
    const cleanGroups = Bot.sanitizeBotTargets(targetAutoGroups, { allowAuto: true }).filter(t => t.action === 'draft');
    if (!cleanGroups.length) {
      flash('请先在「回复范围」选定至少 1 个设为起草的群聊，再开启机器人自动回群');
      render();
      return;
    }
    if (typeof confirm !== 'function') {
      flash('确认组件未就绪，未开启机器人自动回群');
      render();
      return;
    }
    const botName = Bot.botDisplayName(d, av);
    const groupNames = cleanGroups.map(g => g.name || g.id).join('、');
    const audText = Bot.botAudienceDetailText(av);
    const approval = Bot.botApproval(d, av);
    const lines = [
      `关联机器人：「${botName}」`,
      newlyAddedGroup
        ? `本次新增开启自动回群：「${newlyAddedGroup.name || newlyAddedGroup.id}」（开启后自动回群生效群聊共 ${cleanGroups.length} 个：${groupNames}）`
        : `自动回群生效群聊（共 ${cleanGroups.length} 个）：${groupNames}`,
      `允许触发的提问范围：${audText}`,
      ...(needReopenAutoText
        ? ['你关闭过「允许机器人自动回复文字」。确认后会一并开启这项权限。']
        : []),
      `风险提示：开启后，上述群聊内满足把握阈值的回复无需你逐条审批，将直接由机器人「${botName}」发出，且发出后不能撤回（含上级、排期承诺与敏感内容仍转草稿）。`,
    ];

    confirm({
      title: `确认开启机器人「${botName}」自动回群？`,
      lines,
      body: lines.join('\n'),
      yes: '我已知晓风险，确认开启自动回群',
      run: async () => {
        const liveData = getData();
        const liveAv = ensureSelectedAvatar();
        if (!approval || !Bot.isBotAvatar(liveAv) || Bot.botApproval(liveData, liveAv) !== approval) {
          flash('机器人或授权范围已变化，请重新确认'); render(); return;
        }
        if (liveData?.paused) {
          flash('数字分身处于全部暂停状态，请先手工恢复运行');
          render();
          return;
        }
        if (!liveAv.enabled || Bot.botNeedsStopBeforeConfirm(liveAv, liveData) || !Bot.robotStatusOf(liveData).bound) {
          flash('机器人分身状态已变更，请确认启用状态后再试');
          render();
          return;
        }
        const patchNeeded = {};
        if (needReopenAutoText && liveAv.permissions?.autoText === false) {
          patchNeeded.permissions = { ...(liveAv.permissions || {}), autoText: true };
        }
        if (Array.isArray(nextTargetsForSave)) {
          patchNeeded.targets = nextTargetsForSave;
        }
        if (Object.keys(patchNeeded).length) {
          const saved = await save(patchNeeded, '', { avatarId: av.id, allowAutoTargets: true });
          if (!saved) return;
        }
        if (ensureSelectedAvatar()?.id !== av.id || Bot.robotStatusOf(getData()).bindingKey !== r.bindingKey) {
          flash('机器人已变化，请重新确认'); render(); return;
        }
        const convs = cleanGroups.map(g => ({ id: g.id, name: g.name, type: 'group' }));
        await autoSet({ avatarId: av.id, expectedBindingKey: r.bindingKey, on: true, ack: true, scope: 'convs', convs }, doneMsg);
      },
    });
  }

  async function saveTargetMode(av, convId, mode, fallbackMeta = null) {
    if (Bot.isBotAvatar(av)) {
      const d = getData();
      const groups = Bot.sanitizeBotTargets(av.targets, { allowAuto: true });
      const existing = groups.find(t => t.id === convId);
      // 硬红线：绝不将未纳入选定范围的群聊自动扩围进机器人 targets
      if (!existing) {
        flash('该群不在当前机器人分身的选定群范围内，请先在「回复范围」明确勾选该群');
        render();
        return;
      }
      const wasMasterOn = !!(av.autoSend?.on && (av.permissions?.autoText !== false));
      if (mode === 'auto') {
        if (!d?.paused && isAvatarAutoActive(av, d) && targetModeOf(av, existing) === 'auto') {
          return;
        }
        const alreadyAutoOthers = wasMasterOn
          ? groups.filter(t => t.id !== convId && t.action === 'draft' && targetModeOf(av, t) === 'auto')
          : [];
        const upgraded = { ...existing, action: 'draft', autoReply: true, atOnly: true };
        const targetAutoGroups = [...alreadyAutoOthers, upgraded];
        const autoIdSet = new Set(targetAutoGroups.map(t => t.id));
        const nextTargetsForSave = groups.map(t => (t.id === convId ? upgraded : { ...t, autoReply: autoIdSet.has(t.id) }));
        // 单群升级自动：弹窗明确展示机器人名、具体群与提问范围，点取消不改任何数据
        promptBotAutoConfirm(av, targetAutoGroups, {
          nextTargetsForSave,
          needReopenAutoText: av.permissions?.autoText === false,
          newlyAddedGroup: alreadyAutoOthers.length > 0 ? upgraded : null,
          doneMsg: `已为群聊「${existing.name}」开启机器人自动回群`,
        });
        return;
      }

      const entry = { ...existing, action: mode === 'remind' ? 'remind' : 'draft', autoReply: false, atOnly: true };
      const remainAutoOthers = wasMasterOn
        ? groups.filter(t => t.id !== convId && t.action === 'draft' && targetModeOf(av, t) === 'auto')
        : [];
      const remainIdSet = new Set(remainAutoOthers.map(t => t.id));
      const nextTargets = groups.map(t => (t.id === convId ? entry : { ...t, autoReply: remainIdSet.has(t.id) }));
      const ok = await save({ targets: nextTargets }, '', { allowAutoTargets: remainAutoOthers.length > 0 });
      if (!ok) return;
      if (wasMasterOn) {
        const latestAv = ensureSelectedAvatar() || av;
        const remainConvs = remainAutoOthers.map(t => ({ id: t.id, name: t.name, type: 'group' }));
        if (!remainConvs.length) {
          if (latestAv.autoSend?.on) await autoSet({ on: false });
          flash(mode === 'draft' ? '该群已改为「仅拟草稿」，机器人自动回群已关闭' : '该群已设为「仅提醒」，机器人自动回群已关闭');
        } else if (latestAv.autoSend?.on) {
          await autoSet({ on: true, ack: true, scope: 'convs', convs: remainConvs });
          flash(mode === 'draft' ? '该群已改为「仅拟草稿」（需审批后再交机器人回群）' : '该群已设为「仅提醒」');
        } else {
          flash(mode === 'draft' ? '该群已改为「仅拟草稿」（群配置变更后自动回群已关闭，如需继续请重新开启确认）' : '该群已设为「仅提醒」（群配置变更后自动回群已关闭）');
        }
      } else {
        flash(mode === 'draft' ? '该群已改为「仅拟草稿」（不自动发消息）' : '该群已设为「仅提醒」');
      }
      return;
    }

    const known = allKnownChats().find(c => c.id === convId);
    const isWide = av.kind === 'all' || av.kind === 'groups' || av.kind === 'dm';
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
    const wasMasterOn = !!(av.autoSend?.on && (av.permissions?.autoText !== false));
    const normalizedOthers = (av.targets || []).map(t => (t.id === convId ? entry : { ...t, autoReply: !!(wasMasterOn && isEffectiveTargetAuto(av, t)) }));
    const nextTargets = existing ? normalizedOthers : [...normalizedOthers, entry];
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
    const isBot = Bot.isBotAvatar(av);
    const raw = String(st.quickAsk || '').trim();
    if (!raw) { flash(isBot ? '请先输入群应答规则或试答问题' : '请先输入要交代给分身的状态、规则或试答问题'); render(); return; }
    if (st.composerMode === 'try') {
      const prevTopId = getTryOf(av.id)?.history?.[0]?.id || '';
      st.quickAsk = '';
      await runTryout(av.id, { question: raw, kind: 'own' });
      const trySt = getTryOf(av.id);
      const latest = trySt?.history?.[0];
      if (!trySt?.failure && latest && latest.id !== prevTopId) {
        const vd = simulateAutoVerdict(av, latest);
        st.quickNotes = [{
          avId: av.id,
          at: Date.now(),
          ask: `【试答验证】${raw}`,
          tag: `${vd.tag} · 把握 ${Number(latest.confidence) || 0}%`,
          reply: latest.answer ? (isBot ? latest.answer : `【${av.prefix}】${latest.answer}`) : (latest.why || '本题将转交人工处理'),
          basis: `命中依据：${(latest.basis || []).join('；') || latest.route || (isBot ? '群共享文本与问答卡' : '人设与当前规则')}（沙盒试答，未向任何群发送）`,
        }, ...st.quickNotes].slice(0, 6);
      } else {
        st.quickNotes = [{
          avId: av.id,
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
    // 机器人分身不支持个人忙碌日程告知，一律记入本群自定义应答规则
    if (isBot) {
      const nextRules = [{ id: `cr-${Date.now()}`, title: '群应答规则', desc: raw.slice(0, 400), on: true }, ...(av.customRules || [])];
      const ok = await save({ customRules: nextRules });
      if (ok) {
        st.quickAsk = '';
        st.quickNotes = [{ avId: av.id, at: Date.now(), ask: raw, tag: '已保存分身回复规则', reply: `这个分身负责的所有群都会使用这条规则。`, basis: '可在「角色与规则」页签随时开关或删除' }, ...st.quickNotes].slice(0, 6);
        render();
      }
      return;
    }
    const parsed = classifyQuickInstruction(raw);
    if (!parsed) return;
    if (parsed.kind === 'status') {
      const ok = await save({ liveStatus: parsed.text });
      if (ok) {
        st.quickAsk = '';
        delete st.draftInputs[`live:${av.id}`];
        st.quickNotes = [{ avId: av.id, at: Date.now(), ask: raw, tag: '已同步到动态告知', reply: `好的，已更新你的当前动态告知：「${parsed.text}」。接下来同事找你或询问进度时我会自然说明。`, basis: '可在「上下文」页签随时清空或切换预设' }, ...st.quickNotes].slice(0, 6);
        render();
      }
    } else {
      const nextRules = [{ id: `cr-${Date.now()}`, title: parsed.title, desc: parsed.desc, on: true }, ...(av.customRules || [])];
      const ok = await save({ customRules: nextRules });
      if (ok) {
        st.quickAsk = '';
        st.quickNotes = [{ avId: av.id, at: Date.now(), ask: raw, tag: '已记入自定义应答规则', reply: `明白，已把这条规则加入工作守则：「${parsed.desc}」，下一条消息起立即按此执行。`, basis: '可在「风格定制」页签随时开关或删除' }, ...st.quickNotes].slice(0, 6);
        render();
      }
    }
  }

  async function submitBotCreate(wantEnable) {
    syncOwner();
    if (isIdentityConfirmed && isIdentityConfirmed() === false) {
      flash('正在确认当前 WeLink 登录账号，请稍候再试');
      render();
      return;
    }
    const d = getData();
    const r = Bot.robotStatusOf(d);
    if (wantEnable) {
      if (!r.bound) {
        flash('尚未绑定 WeLink 机器人，请先在上方直接扫码绑定，或点「保存停用配置」');
        render();
        return;
      }
      if (!st.botInitTargets.length) {
        flash('启用机器人分身前请至少勾选 1 个群聊，或点「保存停用配置」');
        render();
        return;
      }
      if (st.botInitAudience === 'selected' && !st.botInitMembers.length) {
        flash('已选择「指定群成员」，启用前请至少添加 1 名成员（或切回「仅本人」）');
        render();
        return;
      }
      if (!st.botInitConfirmBind || st.botInitConfirmBind !== botInitApproval()) {
        st.botInitConfirmBind = false;
        flash(`请先勾选确认关联机器人「${r.name || '已绑定助手'}」后再开启`);
        render();
        return;
      }
    }
    const expectedOwner = st.owner || currentOwner();
    const payload = Bot.buildBotCreatePayload({
      name: st.botInitName,
      roleBg: st.botInitRoleBg,
      persona: st.botInitPersona,
      targets: st.botInitTargets,
      botAudience: st.botInitAudience,
      botMembers: st.botInitMembers,
      confirmRobotBind: wantEnable && !!st.botInitConfirmBind,
      wantEnable,
      autoReply: false,
    }, d, expectedOwner);

    const res = await run(wantEnable ? '正在创建并启用机器人分身' : '正在保存机器人停用配置', 'create', payload);
    if (res?.createdId) {
      resetBotBind?.();
      setSel(res.createdId);
      st.initOpen = false;
      st.initMode = 'create';
      st.initEditingId = '';
      st.subtab = 'overview';
      st.chatFilter = 'all';
      flash(payload.enabled
        ? `机器人分身「${payload.name}」已启用（默认生成草稿交你审批后再由机器人回原群）`
        : `机器人分身「${payload.name}」已保存为停用配置，可在绑定并选群后随时确认启用`);
      render();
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
    if (op === 'bot-inline-bind') { void startBotBind?.(); return true; }
    if (op === 'bot-inline-open') { void openBotBindInWeLink?.(); return true; }
    if (op === 'bot-inline-cancel') { cancelBotBind?.(); return true; }
    if (op === 'switch-legacy') { setLegacyUi(true); return true; }
    if (op === 'open-legacy-wiz') {
      const wantBot = !!editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot');
      setLegacyUi(true);
      openLegacyWizard(undefined, wantBot ? 'bot' : 'personal');
      return true;
    }

    // 新建分身（支持选择个人号 / 机器人）
    if (op === 'open-create') {
      resetBotBind?.();
      syncOwner();
      const curAv = ensureSelectedAvatar();
      await flushPendingDraftInputs(curAv);
      st.initMode = 'create';
      st.initEditingId = '';
      st.initIdentity = b.dataset.identity === 'bot' ? 'bot' : 'personal';
      st.initOriginalKind = '';
      st.initScopeEdited = false;
      st.initExpandConfirmSig = '';
      st.initTargets = [];
      st.initLiveStatus = '';
      st.initAutoReply = true;
      st.initConfirmAllDm = false;
      st.initUserTouched = false;
      st.initSeededOwner = '';
      st.initQ = '';
      resetBotInitForm(null, getData());
      st.initOpen = true;
      void loadTargets();
      render();
      return true;
    }

    if (op === 'init-identity') {
      // 严守红线：仅在新建态允许切换分身身份，存量编辑态绝不允许改身份
      if (st.initMode === 'edit' && st.initEditingId) return true;
      const nextId = b.dataset.val === 'bot' ? 'bot' : 'personal';
      if (st.initIdentity !== nextId) {
        st.initIdentity = nextId;
        st.initQ = '';
        if (nextId === 'bot') {
          resetBotInitForm(null, getData());
        } else {
          resetBotBind?.();
          st.initUserTouched = false;
          st.initSeededOwner = '';
        }
      }
      render();
      return true;
    }

    if (op === 'bot-init-confirm-bind') {
      st.botInitConfirmBind = st.botInitConfirmBind ? false : botInitApproval();
      render();
      return true;
    }
    if (op === 'bot-init-toggle-group') {
      const id = b.dataset.id, name = b.dataset.name || id;
      if (!id) return true;
      const exists = st.botInitTargets.some(t => t.id === id);
      st.botInitTargets = exists
        ? st.botInitTargets.filter(t => t.id !== id)
        : [...st.botInitTargets, { id, name, type: 'group', action: 'draft', autoReply: false, atOnly: true }];
      render();
      return true;
    }
    if (op === 'bot-init-audience') {
      const val = b.dataset.val;
      if (['owner', 'selected', 'all'].includes(val)) st.botInitAudience = val;
      render();
      return true;
    }
    if (op === 'bot-init-add-member') {
      const entry = Bot.parseManualBotMember(st.botInitMemberInput, allKnownPeople());
      if (!entry) { flash('姓名不唯一或未找到，请从通讯录选择或填写工号'); render(); return true; }
      if (!st.botInitMembers.some(m => m.id === entry.id)) {
        st.botInitMembers = [...st.botInitMembers, entry];
      }
      st.botInitMemberInput = '';
      render();
      return true;
    }
    if (op === 'bot-init-del-member') {
      st.botInitMembers = st.botInitMembers.filter(m => m.id !== b.dataset.id);
      render();
      return true;
    }
    if (op === 'bot-create-disabled') {
      await submitBotCreate(false);
      return true;
    }
    if (op === 'bot-create-enable') {
      await submitBotCreate(true);
      return true;
    }
    if (op === 'bot-edit-save') {
      const editBot = editingBotAvatar();
      if (!editBot || ensureSelectedAvatar()?.id !== editBot.id) {
        st.initOpen = false; st.initEditingId = '';
        flash('当前分身已切换，请重新打开编辑'); render(); return true;
      }
      if (editBot.enabled && !st.botInitTargets.length) {
        flash('启用中的机器人分身至少需保留 1 个群聊；若要清空群聊，请先停用该机器人分身');
        render();
        return true;
      }
      if (editBot.enabled && st.botInitAudience === 'selected' && !st.botInitMembers.length) {
        flash('已选择「指定群成员」，启用中请至少添加 1 名成员（或切回「仅本人」）');
        render();
        return true;
      }
      const hadAuto = !!editBot.autoSend?.on;
      const patch = {
        ...(st.botInitName.trim() ? { name: st.botInitName.trim() } : {}),
        roleBg: st.botInitRoleBg.trim(),
        targets: Bot.sanitizeBotTargets(st.botInitTargets),
        botAudience: st.botInitAudience,
        botMembers: st.botInitMembers,
      };
      if (await save(patch, '', { avatarId: editBot.id })) {
        resetBotBind?.();
        st.initOpen = false;
        st.initEditingId = '';
        flash(hadAuto ? '机器人分身配置已更新（群或可提问成员变更后，如需自动回群请重新开启自动回复）' : '机器人分身配置已保存');
        render();
      }
      return true;
    }

    if (op === 'pick-model') {
      const curAv = getData()?.avatars?.length ? ensureSelectedAvatar() : null;
      const inBotCreate = (!getData()?.avatars?.length || st.initOpen) && (editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot'));
      if (inBotCreate || (!st.initOpen && Bot.isBotAvatar(curAv))) {
        flash('机器人分身固定使用分身模块的受限无工具问答模型，不可指定私人会话模型');
        render();
        return true;
      }
      openModelPickerInPlace(b, event);
      return true;
    }
    if (op === 'open-init') {
      resetBotBind?.();
      syncOwner();
      const curAv = ensureSelectedAvatar();
      await flushPendingDraftInputs(curAv);
      st.initExpandConfirmSig = '';
      st.initQ = '';
      if (curAv) {
        st.initMode = 'edit';
        st.initEditingId = curAv.id;
        if (Bot.isBotAvatar(curAv)) {
          st.initIdentity = 'bot';
          resetBotInitForm(curAv, getData());
        } else {
          st.initIdentity = 'personal';
          st.initOriginalKind = curAv.kind || 'pick';
          st.initScopeEdited = false;
          st.initTargets = (curAv.targets || []).map(t => ({ ...t }));
          st.initLiveStatus = curAv.liveStatus || '';
          st.initAutoReply = !!(curAv.autoSend?.on && curAv.permissions?.autoText !== false);
          st.initConfirmAllDm = curAv.kind === 'dm_pick' || curAv.kind === 'dm';
          st.initSeededOwner = `${st.owner}|edit|${getData()?.avatars?.length || 0}|${(getTargets()?.groups || []).length}|${(getTargets()?.people || []).length}`;
          st.initUserTouched = true;
        }
      } else {
        st.initMode = 'create';
        st.initEditingId = '';
        st.initOriginalKind = '';
        st.initScopeEdited = false;
      }
      st.initOpen = true;
      void loadTargets();
      render();
      return true;
    }
    if (op === 'close-init') { st.initOpen = false; st.initExpandConfirmSig = ''; resetBotBind?.(); render(); return true; }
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
      // 硬防护：机器人身份严禁走 one-click-setup
      if (editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot')) {
        flash('机器人分身不支持走个人号一键配置方式');
        render();
        return true;
      }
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
      if (st.initMode === 'create' && getData()?.avatars?.length && !curAv) {
        // 已有其他分身时新建第 2+ 个个人号分身：走 avatar:create 避免覆盖已有分身
        const created = await run('正在创建个人号分身', 'create', {
          ...(expectedOwner ? { expectedOwner } : {}),
          identity: 'personal',
          tpl: 'draft',
          name: '我的数字分身',
          kind: nextKind,
          targets: mappedTargets,
          liveStatus: st.initLiveStatus.trim(),
        });
        if (created?.createdId) {
          setSel(created.createdId);
          let autoEnabled = false;
          if (st.initAutoReply) {
            const scope = nextKind === 'dm_pick' || nextKind === 'dm' ? 'convs' : 'convs';
            const convs = mappedTargets.filter(t => t.action === 'draft' && t.autoReply !== false).map(t => ({ id: t.id, name: t.name, type: t.type }));
            if (nextKind === 'dm_pick') {
              await run('正在保存范围', 'update', { avatarId: created.createdId, ...(expectedOwner ? { expectedOwner } : {}), patch: { kind: 'dm_pick', targets: mappedTargets, liveStatus: st.initLiveStatus.trim() } });
            }
            autoEnabled = !!await autoSet({ avatarId: created.createdId, on: true, ack: true, scope, convs });
          }
          st.initOpen = false;
          st.initEditingId = '';
          st.subtab = 'overview';
          st.chatFilter = 'all';
          flash(autoEnabled ? '新个人号分身已创建并开启自动回复' : st.initAutoReply ? '分身已创建，自动回复未开启，请检查设置' : '新个人号分身已创建（仅拟草稿模式）');
          render();
        }
        return true;
      }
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
    const isBot = Bot.isBotAvatar(av);

    if (isBot && Bot.BOT_FORBIDDEN_S3_OPS.has(op)) {
      flash('机器人分身已禁用该私人功能或批量发送操作');
      render();
      return true;
    }

    if (op === 'bot-enable-open') {
      promptBotEnableConfirm(av);
      return true;
    }
    if (op === 'bot-stop') {
      if (av.autoSend?.on) await autoSet({ on: false });
      await save({ enabled: false }, '机器人分身已停用（可随时重新确认机器人名称后启用）');
      return true;
    }
    if (op === 'bot-item-to-qa') {
      await flushPendingDraftInputs(av);
      st.subtab = 'ctx';
      st.qaAdderOpen = true;
      st.newQaQ = String(b.dataset.q || '').trim().slice(0, 200);
      st.newQaA = String(b.dataset.a || '').trim().slice(0, 500);
      render();
      return true;
    }
    if (op === 'bot-set-audience') {
      const val = b.dataset.val;
      if (!['owner', 'selected', 'all'].includes(val)) return true;
      if (val === 'selected' && av.enabled && !Bot.botMembersOf(av).length) {
        st.botPendingSelected = av.id;
        flash('请先从通讯录选择或输入至少 1 名成员，添加后即保存为「指定群成员」');
        render();
        return true;
      }
      st.botPendingSelected = '';
      const hadAuto = !!av.autoSend?.on;
      if (await save({ botAudience: val })) {
        flash(hadAuto
          ? `可提问成员已设为「${(Bot.BOT_AUDIENCES.find(x => x[0] === val) || [])[1]}」（范围变更后如需自动回群请重新开启自动回复）`
          : `可提问成员已设为「${(Bot.BOT_AUDIENCES.find(x => x[0] === val) || [])[1]}」`);
      }
      return true;
    }
    if (op === 'bot-add-member') {
      const entry = Bot.parseManualBotMember(st.botMemberInput, allKnownPeople());
      if (!entry) { flash('姓名不唯一或未找到，请从通讯录选择或填写工号'); render(); return true; }
      const curList = Bot.botMembersOf(av);
      if (curList.some(m => m.id === entry.id)) {
        st.botMemberInput = '';
        flash(`「${entry.name}」已在指定成员名单中`);
        render();
        return true;
      }
      const hadAuto = !!av.autoSend?.on;
      if (await save({ botAudience: 'selected', botMembers: [...curList, entry] })) {
        st.botPendingSelected = '';
        st.botMemberInput = '';
        flash(hadAuto ? `已添加指定提问成员「${entry.name}」（成员变更后如需自动回群请重新开启自动回复）` : `已添加指定提问成员「${entry.name}」`);
      }
      return true;
    }
    if (op === 'bot-del-member') {
      const curList = Bot.botMembersOf(av);
      if (av.enabled && Bot.botAudienceOf(av) === 'selected' && curList.length <= 1) {
        flash('启用中的「指定群成员」模式至少需保留 1 人；若只需本人触发请直接切回「仅本人」');
        render();
        return true;
      }
      const nextList = curList.filter(m => m.id !== b.dataset.id);
      const hadAuto = !!av.autoSend?.on;
      if (await save({ botMembers: nextList })) {
        flash(hadAuto ? '已移除该成员（成员变更后如需自动回群请重新开启自动回复）' : '已移除该指定提问成员');
      }
      return true;
    }

    if (op === 'subtab') {
      const wanted = b.dataset.val || 'overview';
      if (isBot && wanted === 'portrait') {
        flash('机器人分身不读取也不使用本人说话画像');
        render();
        return true;
      }
      await flushPendingDraftInputs(av);
      if (wanted === 'portrait') resetBotBind?.();
      st.subtab = wanted;
      if (st.subtab === 'scope' || st.subtab === 'ctx') void loadTargets();
      if (st.subtab === 'try' && !isBot) void loadTryout(av.id);
      if (st.subtab === 'custom' && !isBot) void loadLearned(av.id, true);
      if (st.subtab === 'portrait' && !isBot) {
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
      if (isBot) {
        if (wasActive || av.autoSend?.on) {
          await autoSet({ on: false }, '已关闭机器人自动回群，新提问将先起草待你审批');
          return true;
        }
        const groups = Bot.sanitizeBotTargets(av.targets, { allowAuto: true });
        const targetAutoGroups = Bot.resolveBotMasterAutoGroups(av);
        const autoIds = new Set(targetAutoGroups.map(t => t.id));
        const needUpdateTargets = targetAutoGroups.some(t => t.autoReply !== true)
          || groups.some(t => t.action === 'draft' && Boolean(t.autoReply) !== autoIds.has(t.id));
        const nextTargetsForSave = needUpdateTargets
          ? groups.map(t => (t.action === 'draft' ? { ...t, autoReply: autoIds.has(t.id) } : { ...t, autoReply: false }))
          : null;
        promptBotAutoConfirm(av, targetAutoGroups, {
          nextTargetsForSave,
          needReopenAutoText: av.permissions?.autoText === false,
          doneMsg: '已开启机器人自动回群（仅对已确认草稿群内获准成员 @机器人 生效）',
        });
        return true;
      }

      if (wasActive) {
        await autoSet({ on: false }, '已暂停自动直发，新消息将只拟草稿等你确认');
        return true;
      }
      if (d?.paused) {
        // 只有个人号时沿用旧版总开关行为。混用两种身份时必须显式恢复，不能连带打开机器人。
        if ((d.avatars || []).some(Bot.isBotAvatar)) {
          flash('全部分身已暂停。如需恢复，请先点击页面上方的「立即恢复」');
          render(); return true;
        }
        if (!(await run('正在恢复', 'pause-all', { paused: false }))) return true;
      }
      const patchNeeded = {};
      if (!av.enabled) patchNeeded.enabled = true;
      if (av.permissions?.autoText === false) patchNeeded.permissions = { ...(av.permissions || {}), autoText: true };
      if (av.kind !== 'pick' && av.action !== 'draft') patchNeeded.action = 'draft';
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
      const pending = (d.items || []).filter(i => i.avatarId === av.id && !Bot.isBotItem(i, d.avatars) && i.state === 'ready' && (!Array.isArray(i.attachments) || !i.attachments.length) && (st.chatFilter === 'all' || i.conv === st.chatFilter));
      if (!pending.length) { flash('当前没有可直接批量发出的纯文本草稿'); render(); return true; }
      const doSendAll = async () => {
        const edits = getEdits();
        const r = await run('正在批量发出', 'finish-many', {
          ...(currentOwner() ? { expectedOwner: currentOwner() } : {}),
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
            ...(currentOwner() ? { expectedOwner: currentOwner() } : {}),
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
          ...(currentOwner() ? { expectedOwner: currentOwner() } : {}),
          avatarId: av.id,
          itemIds,
          ...(convScope ? { conv: convScope } : {}),
        });
        if (r) {
          flash(`已将 ${r.cleared ?? 0} 条旧提醒标为「知道了」`);
          return;
        }
        if (/No handler registered/i.test(String(getError() || ''))) {
          setError('');
          const snapSet = new Set(itemIds);
          const liveReminds = (getData()?.items || []).filter(i => i.avatarId === av.id && !i.external && i.state === 'remind' && snapSet.has(i.id) && (!convScope || i.conv === convScope));
          let cleared = 0;
          for (let off = 0; off < liveReminds.length; off += 200) {
            const chunk = liveReminds.slice(off, off + 200);
            const cr = await run('正在清理旧提醒', 'finish-many', {
              ...(currentOwner() ? { expectedOwner: currentOwner() } : {}),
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
      if (isBot) {
        flash('机器人分身严格只允许「仅指定群聊」，不支持切换到私聊或全部会话');
        render();
        return true;
      }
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
    if (op === 'set-sched') {
      if (isBot && b.dataset.val === 'busy') {
        flash('机器人分身不支持忙碌日程同步');
        render();
        return true;
      }
      if (await save({ schedule: b.dataset.val })) flash('值守时段已更新');
      return true;
    }
    if (op === 'scope-flt') { st.scopeFilter = b.dataset.val; st.scopeRightPg = 0; render(); return true; }
    if (op === 'scope-l-pg') { st.scopeLeftPg = Math.max(0, st.scopeLeftPg + Number(b.dataset.d || 0)); render(); return true; }
    if (op === 'scope-r-pg') { st.scopeRightPg = Math.max(0, st.scopeRightPg + Number(b.dataset.d || 0)); render(); return true; }
    if (op === 'toggle-target') {
      const id = b.dataset.id, tp = isBot ? 'group' : (b.dataset.type || 'group');
      if (isBot && b.dataset.type === 'user') return true;
      if (isBot) {
        const curGroups = Bot.sanitizeBotTargets(av.targets, { allowAuto: true });
        const exists = curGroups.some(t => t.id === id);
        if (exists && av.enabled && curGroups.length <= 1) {
          flash('启用中的机器人分身至少需保留 1 个群聊；若需清空全部群聊请先停用该分身');
          render();
          return true;
        }
        const hadAuto = !!av.autoSend?.on;
        const nextTargets = exists
          ? curGroups.filter(t => t.id !== id)
          : [...curGroups, { id, name: b.dataset.name || id, type: 'group', action: 'draft', autoReply: false, atOnly: true }];
        if (await save({ targets: nextTargets })) {
          if (hadAuto) flash('群范围已变更，如需继续自动回群请重新开启自动回复开关');
        }
        return true;
      }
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
      if (isBot) return true;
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
      const r = await run('正在更新名单保护', 'set-leader', {
        ...(currentOwner() ? { expectedOwner: currentOwner() } : {}),
        account: b.dataset.id,
        name: b.dataset.name || b.dataset.id,
        leader: nextLeader,
      });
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
      if (isBot && key === 'readSkills') return true;
      const nextVal = !(curP[key] !== false);
      const hadAuto = !!av.autoSend?.on;
      // 若机器人 autoSend.on 仍为 true 且用户试图重新打开 autoText，必须先走明确风险确认，严禁静默恢复自动外发
      if (isBot && key === 'autoText' && nextVal && hadAuto) {
        const groups = Bot.sanitizeBotTargets(av.targets, { allowAuto: true });
        const targetAutoGroups = Bot.resolveBotMasterAutoGroups(av);
        const autoIds = new Set(targetAutoGroups.map(t => t.id));
        promptBotAutoConfirm(av, targetAutoGroups, {
          nextTargetsForSave: groups.map(t => (t.action === 'draft' ? { ...t, autoReply: autoIds.has(t.id) } : { ...t, autoReply: false })),
          needReopenAutoText: true,
          doneMsg: '已确认恢复「允许机器人自动回复文字」并开启自动回群',
        });
        return true;
      }
      if (await save({ permissions: { [key]: nextVal } })) {
        if (isBot && hadAuto && !nextVal && key === 'autoText') {
          await autoSet({ on: false });
          flash('已关闭纯文本自动直发与机器人自动回群，后续消息将留作草稿待你审批');
          render();
        } else if (isBot && hadAuto && ((!nextVal && key === 'readDocs') || (nextVal && (key === 'leaderDraft' || key === 'commitHold')))) {
          flash('权限护栏已收紧，如需自动回群请确认并重新开启自动回复');
          render();
        } else if (isBot && nextVal && key === 'autoText') {
          flash('已开启「允许机器人自动回复文字」权限（如需生效请在右上角开启自动回复并确认群范围）');
          render();
        } else if (!nextVal && key === 'leaderDraft') {
          flash(isBot ? '提示：已关闭含上级群聊转草稿保护' : '后果提示：已关闭上级转草稿护栏，分身将可能对上级私聊及含上级群聊直接自动发言！');
          render();
        } else if (!nextVal && key === 'commitHold') {
          flash(isBot ? '提示：已关闭承诺表态拦截护栏' : '后果提示：已关闭应承拦截护栏，含“没问题我来 / 今天给”等排期承诺的回复也将直接外发！');
          render();
        } else if (!nextVal && key === 'autoText') {
          flash('已关闭纯文本自动直发，后续消息将全部留作草稿待你确认');
          render();
        }
      }
      return true;
    }
    if (op === 'perm-num') {
      const key = b.dataset.key;
      await save({ permissions: { [key]: Number(b.dataset.val) } }, '护栏阈值已更新');
      return true;
    }

    // 风格 / 角色定制
    if (op === 'sw-hidemodel') { await save({ hideModel: !(av.hideModel !== false) }); return true; }
    if (op === 'set-tone') {
      if (isBot && !Bot.BOT_TONES.includes(b.dataset.val)) return true;
      if (await save({ tone: b.dataset.val })) flash(`口吻基调已设为「${b.dataset.val}」`);
      return true;
    }
    if (op === 'save-persona') {
      const nm = isBot ? String(st.draftInputs[`name:${av.id}`] ?? av.name ?? '').trim() : '';
      const pfx = (st.draftInputs[`pfx:${av.id}`] ?? av.prefix ?? '').trim();
      const per = st.draftInputs[`persona:${av.id}`] ?? av.persona ?? '';
      const patch = {
        ...(isBot && nm && nm !== av.name ? { name: nm } : {}),
        ...(pfx ? { prefix: pfx } : {}),
        persona: per,
      };
      if (await save(patch)) {
        delete st.draftInputs[`name:${av.id}`];
        delete st.draftInputs[`pfx:${av.id}`];
        delete st.draftInputs[`persona:${av.id}`];
        flash(isBot ? '机器人名称与群角色设定已保存' : '风格与人设已保存');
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

    // 上下文与群共享资料
    if (op === 'preset-status') {
      if (await save({ liveStatus: b.dataset.val || '' })) {
        delete st.draftInputs[`live:${av.id}`];
        flash(b.dataset.val ? '动态告知已更新' : '已清空动态告知');
      }
      return true;
    }
    if (op === 'save-ctx-fields') {
      const hasLiveDraft = !isBot && (`live:${av.id}` in st.draftInputs);
      const hasRoleDraft = `role:${av.id}` in st.draftInputs;
      const live = st.draftInputs[`live:${av.id}`] ?? av.liveStatus ?? '';
      const role = st.draftInputs[`role:${av.id}`] ?? av.roleBg ?? '';
      const patch = {};
      if (hasLiveDraft && live.trim() !== (av.liveStatus || '').trim()) patch.liveStatus = live.trim();
      if (hasRoleDraft && role.trim() !== (av.roleBg || '').trim()) patch.roleBg = role.trim();
      if (!Object.keys(patch).length || await save(patch)) {
        delete st.draftInputs[`live:${av.id}`];
        delete st.draftInputs[`role:${av.id}`];
        flash(isBot ? '分身职责已保存' : '上下文设置已保存');
      }
      return true;
    }
    if (op === 'sw-cal') { await save({ syncCalendar: !av.syncCalendar }); return true; }
    if (op === 'set-win') {
      if (await save({ windowCount: Number(b.dataset.val) })) {
        flash(isBot ? `已设为携带最近 ${b.dataset.val} 条本群获准已发的机器人问答` : `已设为携带最近 ${b.dataset.val} 条上下文`);
      }
      return true;
    }
    if (op === 'mine-qa') {
      const r = await run('正在提取群历史问答', 'rebuild-memory', { avatarId: av.id });
      if (r) flash(r.minedLines ? `已从群历史中提取 ${r.minedLines} 条真实问答` : '当前群历史中暂未检出可沉淀的问答对，可先绑定本地文档或手动添加问答卡');
      return true;
    }
    if (op === 'toggle-qa-add') { st.qaAdderOpen = !st.qaAdderOpen; render(); return true; }
    if (op === 'add-qa-save') {
      const q = st.newQaQ.trim(), a = st.newQaA.trim();
      if (!q || !a) { flash('请完整填写提问与标准答复'); render(); return true; }
      if (!isBot && (R.sensitiveHit(q) || R.sensitiveHit(a))) {
        flash('问答卡包含敏感词（如口令、薪资、审批或涉密字样），为防误外发未保存，请调整措辞');
        render();
        return true;
      }
      const nextList = [{ id: `qa-${Date.now()}`, q, a, src: '手动添加', on: true }, ...(av.qaCards || [])];
      if (F.qaCardsOf([nextList[0]], { robot: isBot }).length === 0) {
        flash(isBot
          ? '问答卡包含本机路径、密钥凭据或脚本/外链图片内容，为防泄露未保存，请调整措辞'
          : '问答卡答案中包含本机路径或密钥样式文本，为防泄露未保存，请调整措辞');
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
      await runTryout(av.id, { question: t.ask, kind: isBot ? 'example' : 'own' });
      return true;
    }
    if (op === 'try-sample') {
      if (isBot) return true;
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
        const isBotForm = Boolean(editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot'));
        if (box) box.innerHTML = isBotForm ? renderBotInitGroupList() : renderInitPickList();
      }
      return true;
    }
    if (key === 'initLiveStatus') { st.initLiveStatus = target.value; return true; }
    if (key === 'botInitName') { st.botInitName = target.value; return true; }
    if (key === 'botInitRoleBg') { st.botInitRoleBg = target.value; return true; }
    if (key === 'botInitPersona') { st.botInitPersona = target.value; return true; }
    if (key === 'botInitMemberInput') { st.botInitMemberInput = target.value; return true; }
    if (key === 'botMemberInput') { st.botMemberInput = target.value; return true; }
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
      if (key === 'botName') st.draftInputs[`name:${av.id}`] = target.value;
      if (key === 'prefix') st.draftInputs[`pfx:${av.id}`] = target.value;
      if (key === 'persona') st.draftInputs[`persona:${av.id}`] = target.value;
      if (key === 'liveStatus' && !Bot.isBotAvatar(av)) st.draftInputs[`live:${av.id}`] = target.value;
      if (key === 'roleBg') st.draftInputs[`role:${av.id}`] = target.value;
    }
    return true;
  }

  function onCompositionEnd(target, rootEl) {
    const key = target?.dataset?.s3In;
    if (key === 'initQ') {
      st.initQ = target.value;
      const box = rootEl?.querySelector('[data-s3-init-list]');
      const isBotForm = Boolean(editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot'));
      if (box) box.innerHTML = isBotForm ? renderBotInitGroupList() : renderInitPickList();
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
      const prevAv = ensureSelectedAvatar();
      await flushPendingDraftInputs(prevAv);
      resetBotBind?.();
      st.botPendingSelected = '';
      setSel(target.value);
      st.chatFilter = 'all';
      const nextAv = ensureSelectedAvatar();
      if (Bot.isBotAvatar(nextAv) && st.subtab === 'portrait') {
        st.subtab = 'overview';
      }
      render();
      return true;
    }
    if (chg === 'bot-init-pick-member' && target.value) {
      const found = allKnownPeople().find(p => p.id === target.value);
      const entry = found
        ? { id: String(found.id).trim(), name: String(found.name || found.id).trim(), type: 'user' }
        : { id: String(target.value).trim(), name: String(target.value).trim(), type: 'user' };
      if (!st.botInitMembers.some(m => m.id === entry.id)) {
        st.botInitMembers = [...st.botInitMembers, entry];
      }
      target.value = '';
      render();
      return true;
    }
    if (chg === 'bot-pick-member' && target.value) {
      const av = ensureSelectedAvatar();
      if (!av || !Bot.isBotAvatar(av)) return true;
      const found = allKnownPeople().find(p => p.id === target.value);
      const entry = found
        ? { id: String(found.id).trim(), name: String(found.name || found.id).trim(), type: 'user' }
        : { id: String(target.value).trim(), name: String(target.value).trim(), type: 'user' };
      const curList = Bot.botMembersOf(av);
      if (!curList.some(m => m.id === entry.id)) {
        const hadAuto = !!av.autoSend?.on;
        if (await save({ botAudience: 'selected', botMembers: [...curList, entry] }, hadAuto ? `已添加指定提问成员「${entry.name}」（成员变更后如需自动回群请重新开启自动回复）` : `已添加指定提问成员「${entry.name}」`)) {
          st.botPendingSelected = '';
        }
      }
      return true;
    }
    const key = target?.dataset?.s3In;
    const av = ensureSelectedAvatar();
    if (!key || !av) return false;
    if (key === 'botName' && Bot.isBotAvatar(av)) {
      const next = target.value.trim();
      if (next && next !== av.name) {
        if (await save({ name: next })) { delete st.draftInputs[`name:${av.id}`]; flash('机器人分身名称已保存'); }
      } else {
        delete st.draftInputs[`name:${av.id}`];
      }
      return true;
    }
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
        if (await save({ persona: next })) { delete st.draftInputs[`persona:${av.id}`]; flash(Bot.isBotAvatar(av) ? '群角色设定已保存' : '人设表达习惯已保存'); }
      } else {
        delete st.draftInputs[`persona:${av.id}`];
      }
      return true;
    }
    if (key === 'liveStatus' && !Bot.isBotAvatar(av)) {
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
        if (await save({ roleBg: next })) { delete st.draftInputs[`role:${av.id}`]; flash(Bot.isBotAvatar(av) ? '分身职责已保存' : '职责背景已保存'); }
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
    if (key === 'botInitMemberInput') {
      event.preventDefault();
      const entry = Bot.parseManualBotMember(st.botInitMemberInput, allKnownPeople());
      if (!entry) { flash('姓名不唯一或未找到，请从通讯录选择或填写工号'); render(); return true; }
      if (entry && !st.botInitMembers.some(m => m.id === entry.id)) {
        st.botInitMembers = [...st.botInitMembers, entry];
      }
      st.botInitMemberInput = '';
      render();
      return true;
    }
    const av = ensureSelectedAvatar();
    if (!av) return false;
    if (key === 'botMemberInput' && Bot.isBotAvatar(av)) {
      event.preventDefault();
      const entry = Bot.parseManualBotMember(st.botMemberInput, allKnownPeople());
      if (!entry) { flash('姓名不唯一或未找到，请从通讯录选择或填写工号'); render(); return true; }
      const curList = Bot.botMembersOf(av);
      if (!curList.some(m => m.id === entry.id)) {
        const hadAuto = !!av.autoSend?.on;
        if (await save({ botAudience: 'selected', botMembers: [...curList, entry] }, hadAuto ? `已添加指定提问成员「${entry.name}」（成员变更后如需自动回群请重新开启自动回复）` : `已添加指定提问成员「${entry.name}」`)) {
          st.botPendingSelected = '';
        }
      }
      st.botMemberInput = '';
      render();
      return true;
    }
    if (key === 'quickAsk') {
      event.preventDefault();
      await submitQuickComposer(av);
      return true;
    }
    if (key === 'botName' || key === 'prefix' || key === 'liveStatus') {
      event.preventDefault();
      await onChange(event.target);
      return true;
    }
    if (key === 'roleBg' && event.target.tagName !== 'TEXTAREA') {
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
      const isBot = Bot.isBotAvatar(av);
      const q = st.newQaQ.trim(), a = st.newQaA.trim();
      if (!isBot && (R.sensitiveHit(q) || R.sensitiveHit(a))) {
        flash('问答卡包含敏感词（如口令、薪资、审批或涉密字样），为防误外发未保存，请调整措辞');
        render();
        return true;
      }
      const nextList = [{ id: `qa-${Date.now()}`, q, a, src: '手动添加', on: true }, ...(av.qaCards || [])];
      if (F.qaCardsOf([nextList[0]], { robot: isBot }).length === 0) {
        flash(isBot
          ? '问答卡包含本机路径、密钥凭据或脚本/外链图片内容，为防泄露未保存，请调整措辞'
          : '问答卡答案中包含本机路径或密钥样式文本，为防泄露未保存，请调整措辞');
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

  function isShowingBotContext() {
    const d = getData();
    if (!d?.available) return false;
    if (!d.avatars?.length) return st.initIdentity === 'bot';
    if (st.initOpen) return Boolean(editingBotAvatar() || (st.initMode === 'create' && st.initIdentity === 'bot'));
    const curAv = ensureSelectedAvatar();
    return Boolean(curAv && Bot.isBotAvatar(curAv));
  }

  return { renderHtml, onClick, onInput, onCompositionEnd, onChange, onKeyDown, resetForOwner, syncOwner, isShowingBotContext, state: st };
}

module.exports = { createAvatarS3View, classifyQuickInstruction, middleEllipsis, cleanRemindWhy, stableTintIndex };
