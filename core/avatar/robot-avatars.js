'use strict';
const { createHash } = require('node:crypto');
const F = require('./fleet-rules');
const R = require('./rules');
const G = require('../company-assistant/welink-bot-group');
const Context = require('./robot-context');

const isBot = av => av?.identity === 'bot';
const group = G.normalizeGroupId;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const targetOf = (av, gid) => (av.targets || []).find(t => t.type === 'group' && group(t.id) === group(gid));
const sameBinding = (av, info) => info.bound && av.botBinding && av.botBinding === info.bindingKey;
const enabled = (av, fleet) => isBot(av) && av.enabled && !fleet.paused;
const wrongAccount = '当前登录账号与机器人不匹配，请确认绑定账号';
const stale = '分身或权限已变更，请按当前设置重新起草';
const offline = '机器人未连接，不能发送。请在助理页检查 WeLink 连接';
const inactive = '机器人分身已暂停，恢复后才能处理';
const configured = fleet => [...(fleet?.avatars || []), ...(fleet?.robotAvatars || [])].filter(isBot);

function allowed(av, owner, sender) {
  if (!sender || /^dig[_-]/i.test(sender)) return false;
  if (av.skip?.some(p => p.type !== 'group' && G.matchAccount(sender, [p.id]))) return false;
  return G.matchAccount(sender, [owner]) || av.botAudience === 'all' ||
    (av.botAudience === 'selected' && G.matchAccount(sender, (av.botMembers || []).filter(m => m.type === 'user').map(m => m.id)));
}

// 防止重新绑定（包括重新绑定到同名助手）继承旧授权。仅返回不含凭据的本机绑定标识。
function bindingKey(st) {
  return st.bindingId || (st.createdAt ? digest([st.createdAt, st.name]) : '');
}

function validRoute(owner, st, entry, route, gid) {
  const current = entry && Object.hasOwn(st.routes || {}, entry) && st.routes[entry];
  if (!current || !route || !gid || !route.tsid || route.kind !== 'group' || current.kind !== 'group'
    || group(current.groupId) !== group(gid) || group(route.groupId) !== group(gid)
    || current.tsid !== route.tsid || (current.wsid || '') !== (route.wsid || '')
    || (current.assistantAccount || '') !== (route.assistantAccount || '')) return false;
  const creator = G.extractCreatorAccountFromAssistant(current.assistantAccount);
  if (st.boundOwner && !G.matchAccount(owner, [st.boundOwner])) return false;
  return creator ? G.matchAccount(owner, [creator]) : !!st.boundOwner;
}

function versionOf(av) {
  // 限定群、成员、资料及原本的规则。改显示名或自动发送阈值不影响已经人工审过的文字。
  const members = list => (list || []).map(m => [m.type, m.id]).sort();
  return digest([av.botBinding, av.targets.map(t => [t.id, t.action]).sort(), av.botAudience, members(av.botMembers),
    members(av.skip), av.persona, av.notes, av.roleBg, av.customRules, F.permissionsOf(av).readDocs,
    (av.sources || []).map(s => s.path).sort(), av.windowCount, av.action]);
}

function cardsRevoked(prev, av) {
  const enabledCards = cfg => F.qaCardsOf(cfg.qaCards, { robot: true }).filter(c => c.on).map(c => JSON.stringify([c.q, c.a]));
  const current = new Set(enabledCards(av));
  return enabledCards(prev).some(c => !current.has(c));
}

class RobotAvatars {
  constructor(fleet) {
    this.f = fleet;
    this.active = new Map();
    this.ready = new Set();
    this.inbound = [];
    this.missed = [];
  }
  owner() {
    const auth = this.f.assistant()?.auth?.status?.();
    return auth?.state === 'online' && auth.login?.ok && !auth.login.unverified && auth.login.uid ? String(auth.login.uid) : '';
  }
  info(owner) {
    const bot = this.f.assistant()?.bot, st = bot?.state?.() || {};
    const binding = bindingKey(st), bound = !!(bot?.hasCred?.() && binding);
    const wrong = !!owner && !G.matchesBotGroupOwner(owner, st);
    const verified = !!(owner && owner === this.owner() && !wrong);
    const connected = !!(bound && verified && bot.phase === 'ready');
    const groups = new Map();
    if (bound && verified) {
      for (const [key, r] of Object.entries(st.routes || {})) {
        if (r?.groupId && validRoute(owner, st, key, r, r.groupId)) {
          const id = group(r.groupId);
          groups.set(id, { id, name: id, type: 'group' });
        }
      }
    }
    const state = bound && verified ? 'bound'
      : wrong ? 'owner_mismatch'
      : !verified ? 'login_required'
      : 'unbound';
    return { bound: bound && verified, connected, state, canInlineBind: state === 'unbound',
      name: verified ? st.name || '' : '',
      bindingKey: bound && verified ? binding : '', groups: [...groups.values()],
      reason: !verified ? wrong ? wrongAccount : '请先确认 WeLink 登录' : !bound ? '尚未绑定 WeLink 机器人，请先扫码绑定'
        : connected ? '' : st.lastError || '开启分身后将连接 WeLink 机器人' };
  }
  issue(av, info) {
    if (!info.bound) return info.reason;
    if (av.botBinding && !sameBinding(av, info)) return '绑定已变化，请暂停后重新确认机器人';
    if (!av.targets?.length) return '请先选择机器人值守的群';
    if (!av.botBinding) return '启用时请确认机器人身份';
    if (av.enabled && !info.connected) return info.reason;
    return '';
  }
  configure(owner, fleet, av, input, prev = null) {
    if (owner !== this.owner()) {
      // 断线时也允许本人停用，不把其它设置混入这次操作。
      if (prev && input.enabled === false && Object.keys(input).every(k => ['enabled', 'identity', 'expectedOwner'].includes(k))) return { ...prev, enabled: false };
      throw new Error('请先确认当前 WeLink 登录身份');
    }
    if (av.sources?.some(s => !Context.validSource(s))) throw new Error('请只选择机器人可共享的本地 .md、.txt、.csv 或 .json 文件');
    const ids = av.targets.map(t => group(t.id));
    if (ids.some(gid => !gid || /\s/.test(gid)) || new Set(ids).size !== ids.length) throw new Error('群 ID 无效或重复，请重新选择');
    for (const other of configured(fleet)) {
      if (other.id !== av.id && ids.some(gid => targetOf(other, gid))) throw new Error('同一群只能指定一个机器人分身，已分配给「' + other.name + '」');
    }
    const info = this.info(owner);
    if (!prev && (!info.bound || !ids.length)) av.enabled = false;
    if (av.enabled) {
      if (!ids.length) throw new Error('启用前至少选择一个群');
      if (av.botAudience === 'selected' && !av.botMembers.length) throw new Error('请指定允许向机器人提问的成员');
      if (!info.bound) throw new Error(info.reason);
      if (!prev?.enabled || !sameBinding(av, info)) {
        if (input.enabled !== true || input.confirmRobotBind !== true || !input.expectedBindingKey || input.expectedBindingKey !== info.bindingKey) {
          throw new Error('请确认当前机器人身份后再启用');
        }
        if (input.expectedGroupIds && (!Array.isArray(input.expectedGroupIds) ||
            JSON.stringify(input.expectedGroupIds.map(group).sort()) !== JSON.stringify([...ids].sort()))) {
          throw new Error('所选群有变化，请重新确认');
        }
        const bot = this.f.assistant().bot;
        if (!bot.state().boundOwner) bot.save({ boundOwner: owner, legacyOwner: '' });
        av.botBinding = info.bindingKey;
        av.botName = info.name;
      }
    }
    // 新增问答不影响旧稿。删改已授权资料后，即使重新切回旧设置，也不复用之前的授权。
    const changed = !prev?.botVersion || versionOf(prev) !== versionOf(av) || cardsRevoked(prev, av);
    av.botVersion = changed ? digest([prev?.botVersion, versionOf(av), av.qaCards]) : prev.botVersion;
    const prevPerms = F.permissionsOf(prev), perms = F.permissionsOf(av);
    if (prev?.botBinding) this.rememberMentions(owner, fleet, prev, av);
    const changedScope = !prev || prev.botBinding !== av.botBinding || prev.botAudience !== av.botAudience ||
      JSON.stringify([prev.targets.map(t => [t.id, t.action]), prev.botMembers, prev.skip, prev.sources]) !==
      JSON.stringify([av.targets.map(t => [t.id, t.action]), av.botMembers, av.skip, av.sources]) ||
      ['readDocs', 'autoText', 'leaderDraft', 'commitHold'].some(k => prevPerms[k] !== perms[k]);
    if (changedScope) {
      // 增加群、改变成员或资料权限后，不能自动扩大原本的授权。
      av.autoSend = { on: false, scope: 'convs', convs: [], since: 0, ackAt: 0 };
      av.targets = av.targets.map(t => ({ ...t, autoReply: false }));
    }
    return av;
  }
  validateAuto(av, next, owner) {
    if (!next.on) return;
    if (!av.enabled || !sameBinding(av, this.info(owner))) throw new Error('请先关联机器人并开启分身');
    if (next.scope !== 'convs' || !next.convs.length || next.convs.some(c => c.type !== 'group'
      || !av.targets.some(t => t.id === c.id && t.type === 'group' && t.action === 'draft'))) {
      throw new Error('机器人自动回复仅限明确选择且允许起草的群');
    }
  }
  claims(gid) {
    const owner = this.f.owner();
    return !!(owner && gid && configured(this.f.legacy.read(owner, 'fleet.json', null)).some(av => targetOf(av, gid)));
  }
  // 撤掉群或删除分身时只保留识别点名所需的信息。没有消息正文、群名或可接收消息的路由，也不授予收发权。
  rememberMentions(owner, fleet, prev, next = null) {
    if (!prev?.botBinding) return;
    const removed = prev.targets.filter(t => next?.botBinding !== prev.botBinding || !targetOf(next, t.id));
    if (!removed.length) return;
    const saved = this.f.state(owner, prev.id);
    const former = fleet.formerRobotMentions ||= {};
    for (const t of removed) {
      const gid = group(t.id);
      const record = former[digest([gid])] ||= { names: [], accounts: [] };
      if (prev.botName && !record.names.includes(prev.botName)) record.names.push(prev.botName);
      const account = saved.robotAccounts?.[gid];
      if (account && !record.accounts.includes(digest([account]))) record.accounts.push(digest([account]));
    }
  }
  // 个人号也可能收到了同一条群消息。只认机器人自己的账号、精确的名字或网关已接收的消息编号。
  personalFilter(fleet) {
    const bots = configured(fleet).filter(av => av.botBinding);
    const former = fleet.formerRobotMentions;
    if (!bots.length && !former) return null;
    const st = this.f.assistant()?.bot?.state?.() || {};
    const owner = this.f.owner(), bound = bindingKey(st);
    const byGroup = new Map(bots.flatMap(av => av.targets.map(t => [group(t.id), { av, target: t }])));
    const accounts = new Map();
    for (const r of Object.values(st.routes || {})) {
      if (r?.kind === 'group' && r.assistantAccount) accounts.set(group(r.groupId), r.assistantAccount);
    }
    return m => {
      if (!m.group) return false;
      const gid = group(m.conv);
      const match = byGroup.get(gid);
      const old = former?.[digest([gid])];
      if (old) {
        const known = a => !!a && old.accounts.includes(digest([a]));
        if (known(m.account)) return true;
        const list = m.mentionEvidence?.atAccountList;
        if (!m.atMe && (old.names.some(name => G.hasInlineBotMention(m.text, name)) ||
            (Array.isArray(list) && list.some(id => known(id) || (/^dig_/i.test(id) &&
              G.matchAccount(owner, [G.extractCreatorAccountFromAssistant(id)])))))) return true;
      }
      if (!match) return false;
      // 消息归属和原机器人身份在解绑后仍有效，避免个人号接管同群的提问。
      const { av } = match;
      if (!match.saved && owner) match.saved = this.f.state(owner, av.id);
      const account = accounts.get(gid) || match.saved?.robotAccounts?.[gid], at = m.mentionEvidence?.atAccountList;
      if (account && m.account === account) return true;
      // 点名了本人且机器人不会处理时，保留个人号的正常收件。只点名机器人的消息仍然不能由个人号代答。
      if (m.atMe && (!enabled(av, fleet) || match.target.action === 'watch' || !allowed(av, owner, m.account))) return false;
      if (match.saved?.robotAssigned?.length && [m.key, ...(m.messageKeys || [])].some(k =>
        k && match.saved.robotAssigned.includes(digest([gid, String(k)])))) return true;
      if (account && at?.includes(account)) return true;
      if (G.hasInlineBotMention(m.text, av.botName || (av.botBinding === bound ? st.name : '')) ||
          (st.name && G.hasInlineBotMention(m.text, st.name))) return true;
      return Array.isArray(at) && at.some(id => /^dig_/i.test(id) && G.matchAccount(owner, [G.extractCreatorAccountFromAssistant(id)]));
    };
  }
  wantsConnection() {
    if (this.f.closed) return false;
    const owner = this.owner();
    if (!owner) return false;
    const saved = this.f.legacy.read(owner, 'fleet.json', null);
    const avs = configured(saved).filter(av => enabled(av, saved));
    if (!avs.length) return false;
    const info = this.info(owner);
    return avs.some(av => sameBinding(av, info) && av.targets.length);
  }
  sync() {
    const f = this.f, owner = this.owner(), saved = owner && f.legacy.read(owner, 'fleet.json', null);
    const avatars = configured(saved);
    if (this.lastOwner !== owner) {
      this.lastOwner = owner;
      this.ready.clear();
    }
    this.syncIdentity(owner);
    for (const [id, job] of this.active) {
      const av = avatars.find(a => a.id === id);
      if (f.closed || job.owner !== owner || !enabled(av, saved) || av.botVersion !== job.version || !sameBinding(av, this.info(owner))) job.ctrl.abort();
    }
    // 崩溃或重启前的工作保留为提醒，不能在用户不知情时补发。
    for (const av of avatars) {
      const key = owner + '|' + av.id;
      if (this.ready.has(key)) continue;
      this.ready.add(key);
      const st = f.state(owner, av.id);
      let changed = false;
      for (const it of Object.values(st.items)) {
        if (['new', 'drafting'].includes(it.state)) {
          Object.assign(it, { state: 'remind', why: '上次生成已中断，可重新起草' });
          changed = true;
        }
      }
      if (changed) f.saveState(owner, av.id, st);
    }
    f.assistant()?.syncBotConnection?.();
    // 续期期间不收正文。登录恢复后只显示一次本地提醒，不能拿提醒生成或自动发送。
    if (f.closed || (!owner && !this.verifyingOwner())) this.missed.length = 0;
    if (owner) for (const missed of this.missed.splice(0)) {
      if (missed.owner !== owner || missed.binding !== bindingKey(f.assistant().bot.state()) ||
          f.now() - missed.at > 120000) continue;
      this.receive(missed.msg, true);
    }
  }
  verifyingOwner() {
    const a = this.f.assistant(), auth = a?.auth?.status?.();
    if (!(['checking', 'renewing'].includes(auth?.state) || (auth?.state === 'online' && auth.login?.unverified))) return '';
    const uid = a.bot?.state?.()?.boundOwner;
    return uid && (!auth.login?.uid || G.matchAccount(auth.login.uid, [uid])) ? uid : '';
  }
  syncIdentity(owner) {
    const f = this.f, a = f.assistant(), auth = a?.auth?.status?.();
    if (owner || f.closed || !f.started || !['unknown', 'renewing', 'checking', 'online'].includes(auth?.state)
        || !a.bot?.hasCred?.() || !f.hasPersistedAvatars({ activeRobot: true })) {
      clearTimeout(this.retry); this.retry = null;
      return;
    }
    if (this.retry) return;
    const run = async () => {
      this.retry = null;
      if (f.closed || this.owner() || !f.hasPersistedAvatars({ activeRobot: true })) return;
      if (!a.auth.pending) await f.checkIdentity();
      this.syncIdentity(this.owner());
    };
    this.retry = setTimeout(() => { void run().catch(() => {}); }, !auth.lastCheckAt && !a.auth.pending && !this.checkedOnce ? 0 : 60000);
    this.checkedOnce = true;
    this.retry.unref?.();
  }
  validate(owner, av, fleet, item, { redraft = false } = {}) {
    if (this.f.closed || !enabled(av, fleet)) throw new Error(inactive);
    if (this.owner() !== owner || this.f.owner() !== owner) throw new Error(wrongAccount);
    const info = this.info(owner);
    if (!sameBinding(av, info) || item.bot?.binding !== av.botBinding) throw new Error('机器人身份已变化，不能沿用原草稿');
    if (!info.connected) throw new Error(offline);
    const target = targetOf(av, item.conv);
    if (item.identity !== 'bot' || !item.group || !item.atMe || !item.bot.messageId || !target || target.action === 'watch'
      || !allowed(av, owner, item.account) || (!redraft && item.bot.version !== av.botVersion)) throw new Error(stale);
    if (!validRoute(owner, this.f.assistant().bot.state(), item.bot.entry, item.bot.route, item.conv)) {
      throw new Error('原群会话已变化，无法安全回复，请让提问人重新 @机器人');
    }
    return target;
  }

  // 和个人号同口径，只从本机已有的同群最近 20 条记录提取发言账号，正文不送给机器人。
  groupParticipants(owner, conv, sender) {
    const f = this.f, snap = f.snapshot();
    const local = f.messages(conv) || [];
    const same = snap?.login?.uid === owner;
    const rows = same && Array.isArray(snap.messages?.[conv]) ? snap.messages[conv] : [];
    const list = [...new Map([...rows.slice(-20), ...local.slice(-20)].map((m, i) => [m.key || i, m])).values()]
      .sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-20);
    const updated = Math.max(same && rows.length ? snap.at || 0 : 0, list.at(-1)?.at || 0);
    return { senders: [...new Set([sender, ...list.map(m => m.account).filter(Boolean)])],
      recent: !!updated && f.now() - updated <= 5 * 60000 };
  }
  receive(msg, missed = false) {
    const f = this.f, owner = this.owner();
    if (!owner && !f.closed && msg.kind === 'group' && msg.gatewayAtBot && msg.mentionedBot &&
        msg.groupId && msg.messageId && !msg.isCommand && msg.text && !G.parseSlashCommand(msg.text).isCommand) {
      const uid = this.verifyingOwner();
      if (!uid) return;
      const { sender, groupId, messageId, entry, route } = msg;
      const st = f.assistant().bot.state();
      if (!validRoute(uid, st, entry, route, groupId)) return;
      this.missed.push({ owner: uid, binding: bindingKey(st), at: f.now(), msg: {
        kind: 'group', mentionedBot: true, sender, groupId, messageId, entry, route, text: '登录核对期间收到群提问，请到 WeLink 查看。',
      } });
      if (this.missed.length > 20) this.missed.shift();
      return;
    }
    if (!owner || f.closed || owner !== f.owner() || msg.kind !== 'group' || !msg.mentionedBot || !msg.groupId
      || !msg.messageId || !msg.text || msg.isCommand || G.parseSlashCommand(msg.text).isCommand || F.isOwnOutput(msg.text)) return;
    const fleet = f.fleet(owner);
    const candidates = configured(fleet).filter(a => targetOf(a, msg.groupId));
    if (candidates.length !== 1) return;
    const av = candidates[0], t = targetOf(av, msg.groupId);
    if (!av.botBinding || !sameBinding(av, this.info(owner)) ||
        !validRoute(owner, f.assistant().bot.state(), msg.entry, msg.route, msg.groupId)) return;
    const key = digest([av.botBinding, group(t.id), msg.messageId]);
    const id = 'robot-' + key, now = f.now(), st = f.state(owner, av.id);
    if (st.items[id] || st.robotSeen?.includes(key)) return;
    // 先记录指向机器人的消息编号，不保存未授权提问的正文。即使日后改配也不能由个人号代答。
    const gid = group(t.id), assigned = digest([gid, String(msg.messageId)]);
    if (st.robotAssigned?.includes(assigned)) return;
    st.robotAssigned = [assigned, ...(st.robotAssigned || [])].slice(0, 1200);
    if (msg.route.assistantAccount) st.robotAccounts = { ...st.robotAccounts, [gid]: msg.route.assistantAccount };
    f.saveState(owner, av.id, st);
    if (!enabled(av, fleet) || !allowed(av, owner, msg.sender) || t.action === 'watch') return;
    this.inbound = this.inbound.filter(at => now - at < 60000);
    if (this.inbound.length >= 20 || Object.values(st.items).filter(it => ['new', 'drafting'].includes(it.state)).length >= 20) return;
    const sensitive = F.unsafeRobotText(msg.text) ? '涉及路径、密钥或脚本内容' : '';
    const item = { id, identity: 'bot', conv: t.id, convName: t.name, group: true, who: msg.sender, account: msg.sender,
      text: sensitive ? '［涉及敏感信息，请到 WeLink 查看］' : msg.text.slice(0, 1200), action: t.action, atMe: true,
      firstKey: key, lastKey: key, messageKeys: [key], count: 1, at: now, since: now, sensitive,
      senders: this.groupParticipants(owner, t.id, msg.sender).senders,
      onlyNonText: missed || !!msg.hasMedia, hasNonText: !!msg.hasMedia, draft: '', state: 'new',
      bot: { binding: av.botBinding, version: av.botVersion, confirmedMention: msg.gatewayAtBot === true, messageId: msg.messageId, entry: msg.entry, route: msg.route } };
    if (!missed) { try { this.validate(owner, av, fleet, item); } catch { return; } }
    this.inbound.push(now);
    Object.assign(item, F.gate(item, f.legacy.roster(owner)));
    f.count(st, 'read');
    if (missed || item.level < 3 || msg.text.length > 1200 || st.stats.read > 150) {
      item.state = 'remind';
      item.why = missed ? '当时正在核对登录，未读取问题正文' : item.reason || (msg.text.length > 1200 ? '问题较长，请到群里查看完整内容'
        : st.stats.read > 150 ? '今天的机器人提问较多，请自行查看' : '这条按群设置只提醒');
      f.count(st, 'remind'); f.note(st, item, 'remind', '留给你处理', item.why);
    }
    const archived = Object.values(st.items).filter(i => !['new', 'drafting', 'ready', 'remind'].includes(i.state)).sort((a, b) => b.at - a.at);
    for (const old of archived.slice(300)) delete st.items[old.id];
    st.robotSeen = [key, ...(st.robotSeen || [])].slice(0, 1200);
    st.items[id] = item;
    f.saveState(owner, av.id, st);
    f.changed();
    if (item.state === 'new') return this.drain(owner, av.id);
  }

  redraft(owner, av, fleet, item) {
    if (!['ready', 'remind'].includes(item.state) || item.sensitive || item.onlyNonText || item.bot?.uncertain) throw new Error('该消息不能重新起草');
    this.validate(owner, av, fleet, item, { redraft: true });
    item.bot.version = av.botVersion;
    Object.assign(item, { asked: true, draft: '', action: 'draft', state: 'new', level: 3 });
    this.f.mutate(owner, av.id, st => { st.items[item.id] = item; });
    const queued = this.active.has(av.id);
    void this.drain(owner, av.id);
    return { ...this.f.status(), queued };
  }

  async drain(owner, id) {
    if (this.active.has(id)) return;
    const f = this.f, epoch = f.accountEpoch;
    const job = { owner, ctrl: new AbortController(), version: '' };
    this.active.set(id, job);
    try {
      while (!f.closed && f.current(owner, epoch) && f.exists(owner, id)) {
        const { av, fleet } = f.find(owner, id), st = f.state(owner, id);
        const item = Object.values(st.items).find(i => i.state === 'new');
        if (!item) break;
        job.version = av.botVersion;
        job.ctrl = new AbortController();
        const asked = item.asked;
        let result;
        try {
          this.validate(owner, av, fleet, item);
          item.state = 'drafting'; f.count(st, 'model');
          f.saveState(owner, id, st);
          f.jobs.set(id, [{ avatarId: id, itemId: item.id, group: true, conv: item.conv, convName: item.convName,
            question: item.text.slice(0, 160), stage: 'draft', since: f.now() }]);
          f.changed();
          const check = () => {
            if (job.ctrl.signal.aborted || !f.current(owner, epoch)) throw new Error(stale);
            const fresh = f.find(owner, id);
            this.validate(owner, fresh.av, fresh.fleet, item);
          };
          const answer = await Context.answer(f, av, item, st, job.ctrl.signal, check);
          result = F.applyResult(item, answer.result, av);
          result.route = answer.route;
        } catch (e) {
          result = { state: 'remind', why: job.ctrl.signal.aborted ? stale : '未生成草稿。' + String(e.message || '请重试').slice(0, 180), draft: '' };
        }
        if (!f.current(owner, epoch) || !f.exists(owner, id)) break;
        let ready = false;
        f.mutate(owner, id, current => {
          const it = current.items[item.id];
          if (!it || !['new', 'drafting'].includes(it.state)) return;
          Object.assign(it, result);
          ready = it.state === 'ready';
          if (ready || it.state === 'remind') f.count(current, it.state);
          f.note(current, it, it.state, ready ? '机器人已起草' : '未发送', it.why);
        });
        if (ready && !asked && F.autoSendOf(av).on) {
          try { this.send(owner, id, item.id, result.draft, { auto: true }); }
          catch (error) {
            if (f.current(owner, epoch) && f.exists(owner, id)) {
              f.mutate(owner, id, current => {
                const it = current.items[item.id];
                if (it?.state === 'ready') it.autoHeld = String(error.message || '自动回复已拦截').slice(0, 120);
              });
            }
          }
        }
        f.changed();
      }
    } catch {
      // 文件异常时直接停下，不进入个人号重试队列。
      f.lastError = '机器人分身处理失败，请检查本机存储和登录状态';
    } finally {
      this.active.delete(id); f.jobs.delete(id); f.changed();
    }
  }

  send(owner, id, itemId, text, { ackRisk = false, auto = false } = {}) {
    const f = this.f, { av, fleet } = f.find(owner, id), { st, item } = f.item(owner, id, itemId);
    this.validate(owner, av, fleet, item);
    if (item.state !== 'ready' || item.bot.uncertain || item.attachments?.length || item.sensitive || item.onlyNonText) throw new Error('只有待确认的机器人文字草稿可以发送');
    const body = String(text || '').trim();
    if (!body || body.length > 1500 || F.unsafeRobotText(body)) throw new Error('请用不超过 1500 字且不含本机路径、密钥或脚本的文本回复');
    const participants = this.groupParticipants(owner, item.conv, item.account), roster = f.legacy.roster(owner);
    const flags = R.decide({ ...item, senders: [...(item.senders || []), ...participants.senders] }, roster).flags;
    const now = f.now();
    if (auto) {
      if (!item.bot.confirmedMention) throw new Error('没有收到 WeLink 的点名标记，请手动确认');
      if (F.permissionsOf(av).leaderDraft && !participants.recent && Object.values(roster?.people || {}).some(p => p?.protected)) {
        throw new Error('无法确认最近群内是否有上级发言，请手动确认');
      }
      if (body !== item.draft.trim()) throw new Error('改过的草稿请手动确认');
      const hold = F.autoSendBlock(av, item, { sentToday: st.stats.day === f.today() ? st.stats.auto || 0 : 0,
        flags, now, lastGroupAutoSentAt: f.lastGroupAutoSent(owner, item.conv) });
      if (hold) throw new Error(hold);
    } else if (!ackRisk && R.commitRisk(body) && flags.some(b => b === 'leader' || b === 'leader-present')) {
      return { ok: false, needAck: true, error: '这句话在向上级应承事情，请再次确认发送' };
    }
    // 网关没有送达确认。先持久化占位，避免写帧后进程中断、再次点击导致重发。
    const bot = f.assistant().bot;
    item.bot.uncertain = true;
    item.state = 'remind';
    item.why = '发送结果未确认，请到原群核对，不会自动重发';
    f.saveState(owner, id, st);
    const ok = bot.reply(item.bot.route, body, { quoteMessageId: item.bot.messageId, markdown: true });
    if (!ok) {
      item.bot.uncertain = false; item.state = 'ready'; item.why = '未写入机器人连接，请检查后重试';
      f.saveState(owner, id, st); f.changed();
      throw new Error(item.why);
    }
    item.bot.uncertain = false;
    const edited = item.draft !== body;
    Object.assign(item, { state: 'sent', sentAt: now, sentText: body, autoSent: auto, why: '已提交机器人，送达请以原群为准' });
    f.count(st, 'sent');
    if (auto) {
      f.count(st, 'auto');
      f.groupAutoSentAt.set(item.conv, now);
      st.autoLog = [{ at: now, itemId, where: item.convName, conv: item.conv, who: item.who, account: item.account,
        incoming: item.text.slice(0, 200), text: body.slice(0, 400), group: true, canRecall: false }, ...(st.autoLog || [])].slice(0, 100);
    }
    f.note(st, item, auto ? 'auto-sent' : 'sent', '已提交机器人', item.why);
    Object.assign(st.log[0], { canRecall: false, sentText: body.slice(0, 400) });
    f.saveState(owner, id, st);
    f.changed();
    return { ...(auto ? {} : f.status()), ok: true, auto, edited, canRecall: false, submitted: true, identity: 'bot' };
  }
}
module.exports = { RobotAvatars, isBot, validRoute, allowed, versionOf };
