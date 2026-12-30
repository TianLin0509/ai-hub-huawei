'use strict';
// 数字分身 · 机器人分身前端契约、边界隔离与表单状态纯函数层（对齐前后端定稿契约）：
// 1. 仅在新建时可选 identity: 'personal' | 'bot'，存量旧数据一律 personal 且身份锁死不可改，机器人禁止走 one-click-setup；
// 2. status.robot = { bound, connected, name, reason, bindingKey, groups }；groups 与 targets.groups、已选群合并去重（不作白名单），群 id 带 # 尾缀原样照存；
// 3. 未绑定、未选群可保存停用配置（enabled:false）；已绑定且断开也可启用（后台自动重连），仅在断开或有 botIssue 时禁发送；
// 4. 新建即启用、停用后恢复、更换绑定后重新关联（已绑定未确认的旧分身须先停后开），均须用户确认机器人名称并传 enabled:true, confirmRobotBind:true, expectedBindingKey；普通改配置绝不隐式带此二字段；
// 5. 资料仅支持 .md/.txt/.csv/.json 文本文件（单个 ≤2MB，禁目录）；试答仅用示例或手填；禁纠正/改配/转交/会话跳转/附件/撤回/忙碌日程/私人模型/批量发送（用问答卡代替纠正，允许批量丢弃与清理提醒）。

const BOT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="4"/><path d="M12 3v4M9 3h6M9 12.5h.01M15 12.5h.01M9.5 16h5M2 11.5v3M22 11.5v3"/></svg>';

const BOT_GROUP_HINT = '将机器人拉入所选群，群成员从名单里 @它才会收到';

const BOT_TONES = Object.freeze(['干练专业', '温和礼貌']);

const BOT_AUDIENCES = Object.freeze([
  ['owner', '仅本人', '只答你在群里 @机器人 的问题'],
  ['selected', '指定群成员', '你和指定的成员可以在群里 @机器人 提问'],
  ['all', '本群所有成员', '所选群的所有成员都可以 @机器人 提问'],
]);

const BOT_SOURCE_EXTS = Object.freeze(['MD', 'TXT', 'CSV', 'JSON']);
const BOT_SOURCE_MAX_BYTES = 2 * 1024 * 1024;
const BOT_SOURCE_HELP = '可多选 .md、.txt、.csv、.json 文件，每个不超过 2 MB。请在「权限护栏」中允许读取群共享文件。';

const BOT_TRY_EXAMPLES = Object.freeze([
  ['共享规范文档在哪看？', '请问本群的共享规范与操作说明文档在哪里查看？'],
  ['版本联调怎么提单？', '请问这周版本联调问题应该按什么模板补充信息？'],
  ['能定下周排期吗？', '请问能替负责人直接答应下周三前完成跨组排期吗？'],
]);

const DEFAULT_BOT_PERSONA = '作为本群共享答疑助手，仅依据本群当前问题、最近获准已发的机器人问答上下文与显式绑定的群共享文本资料客观答复；资料无明确依据时不猜测、不替负责人承诺排期，直接提示转交负责人确认。';

// 机器人分身下严禁触发的私人数据、纠正改配、撤回、CLI 附件、会话跳转与私人模型操作码
const BOT_FORBIDDEN_AV_OPS = new Set([
  'persona',
  'self-open',
  'work-cwd-pick',
  'work-cwd-reset',
  'open-session',
  'att-add',
  'att-del',
  'att-kind',
  'att-open',
  'att-zoom',
  'fix-open',
  'fix-save',
  'fix-redo',
  'fix-adopt',
  'fix-keep',
  'retarget-open',
  'retarget-pick',
  'not-me',
  'learn-reload',
  'learn-toggle',
  'recall',
  'account',
  'model',
  'effort',
]);

const BOT_FORBIDDEN_S3_OPS = new Set([
  'sw-cal',
  'mine-qa',
  'preset-status',
  'portrait-mode',
  'toggle-leader',
  'toggle-target-at',
  'init-toggle-confirm-dm',
  'pick-model',
  'send-all-ready',
  'toggle-corr',
]);

function cleanLine(v, max = 120) {
  return String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

// 群/人 ID 清理：仅去首尾空白与控制符，完整保留 # 尾缀（如 chat#1 或 12345#）等合法字符
function cleanId(v, max = 120) {
  return String(v ?? '').replace(/[\r\n\t]/g, '').trim().slice(0, max);
}

// 与后端 welink-bot-group.normalizeGroupId 对齐的去 # 尾缀基础群号（仅用于合并去重，存储时原样保留 # 尾缀）
function normalizeGroupBaseId(raw) {
  const s = cleanId(raw, 120);
  if (!s) return '';
  const idx = s.indexOf('#');
  return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

function identityOf(av) {
  return av?.identity === 'bot' ? 'bot' : 'personal';
}

function isBotAvatar(av) {
  return identityOf(av) === 'bot';
}

function normalizeBotGroups(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || item.type === 'user') continue;
    const id = cleanId(item.id, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: cleanLine(item.name || id, 80) || id,
      type: 'group',
    });
  }
  return out;
}

function robotStatusOf(data) {
  const r = data?.robot;
  const bound = Boolean(r?.bound);
  const reason = cleanLine(r?.reason, 240);
  const rawState = String(r?.state || '').trim();
  const state = ['bound', 'unbound', 'login_required', 'owner_mismatch'].includes(rawState)
    ? rawState
    : bound
      ? 'bound'
      : /账号与机器人不匹配|绑定账号/.test(reason)
        ? 'owner_mismatch'
        : /确认\s*WeLink\s*登录|WeLink\s*登录/.test(reason)
          ? 'login_required'
          : 'unbound';
  const canInlineBind = typeof r?.canInlineBind === 'boolean'
    ? r.canInlineBind && state === 'unbound'
    : state === 'unbound';
  return {
    present: Boolean(r && typeof r === 'object'),
    bound,
    connected: Boolean(r?.connected),
    state,
    canInlineBind,
    name: cleanLine(r?.name, 60),
    reason,
    bindingKey: cleanId(r?.bindingKey, 160),
    groups: normalizeBotGroups(r?.groups),
  };
}

function safeQrDataUrl(raw) {
  const s = String(raw || '').trim();
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(s) ? s : '';
}

function stripUnboundBotPrefix(reason) {
  return cleanLine(reason, 240).replace(/^尚未绑定\s*WeLink\s*机器人[，,：:·\s]*/i, '').trim();
}

function botDisplayName(data, av = null) {
  const r = robotStatusOf(data);
  return r.name || cleanLine(av?.robotName, 60) || 'WeLink 机器人';
}

function botAudienceOf(av) {
  const raw = String(av?.botAudience || '').trim();
  return ['owner', 'selected', 'all'].includes(raw) ? raw : 'owner';
}

function normalizeBotMembers(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || item.type === 'group') continue;
    const id = cleanId(item.id, 100);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: cleanLine(item.name || id, 60) || id,
      type: 'user',
    });
  }
  return out.slice(0, 100);
}

function botMembersOf(av) {
  return normalizeBotMembers(av?.botMembers);
}

function botAudienceText(av) {
  const aud = botAudienceOf(av);
  if (aud === 'all') return '本群所有成员 @助手';
  if (aud === 'selected') {
    const cnt = botMembersOf(av).length;
    return cnt ? `本人 + 指定 ${cnt} 人 @助手` : '指定成员 @助手（待选成员）';
  }
  return '仅本人 @助手';
}

function botAudienceDetailText(av) {
  const aud = botAudienceOf(av);
  if (aud === 'all') return '本群所有成员从名单 @它';
  if (aud === 'selected') {
    const list = botMembersOf(av);
    if (!list.length) return '你本人从名单 @它（当前尚未添加其他指定成员）';
    const names = list.slice(0, 6).map(m => m.name || m.id).join('、');
    return `你本人及指定成员（${names}${list.length > 6 ? ` 等 ${list.length} 人` : ''}）从名单 @它`;
  }
  return '仅你本人从名单 @它';
}

// 计算总开关开启时应纳入自动回群的已选草稿群：若已有显式部分选择（autoReply:true 或历史 convs 交集）严格只恢复该子集，绝不自动扩大到显式设为拟稿（autoReply:false）或仅提醒的群
function resolveBotMasterAutoGroups(av) {
  const groups = sanitizeBotTargets(av?.targets, { allowAuto: true });
  const draftGroups = groups.filter(t => t.action === 'draft');
  if (!draftGroups.length) return [];
  const savedConvIds = new Set((av?.autoSend?.convs || []).filter(c => c && c.id && c.type !== 'user').map(c => c.id));
  const explicitTrue = draftGroups.filter(t => t.autoReply === true);
  if (explicitTrue.length > 0) return explicitTrue;
  const fromConvs = draftGroups.filter(t => savedConvIds.has(t.id) && t.autoReply !== false);
  if (fromConvs.length > 0) return fromConvs;
  return draftGroups;
}

function parseManualBotMember(raw, knownPeople = []) {
  const text = cleanLine(raw, 120);
  if (!text) return null;
  const lower = text.toLowerCase();
  const people = (Array.isArray(knownPeople) ? knownPeople : []).filter(p => p?.id && p.type !== 'group');
  const byId = people.find(p => String(p.id).toLowerCase() === lower);
  const names = new Map(people.filter(p => String(p.name || '').toLowerCase() === lower).map(p => [p.id, p]));
  if (!byId && names.size > 1) return null;
  const exact = byId || names.values().next().value;
  if (exact) {
    return { id: cleanId(exact.id, 100), name: cleanLine(exact.name || exact.id, 60), type: 'user' };
  }
  const mParen = /^(.+?)[（(]([A-Za-z0-9_.#-]{2,80})[)）]$/.exec(text);
  if (mParen) {
    const name = cleanLine(mParen[1], 60);
    const id = cleanId(mParen[2], 100);
    return id ? { id, name: name || id, type: 'user' } : null;
  }
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && /^[A-Za-z0-9_.#-]{2,80}$/.test(parts[parts.length - 1])) {
    const id = cleanId(parts[parts.length - 1], 100);
    const name = cleanLine(parts.slice(0, -1).join(' '), 60);
    return id ? { id, name: name || id, type: 'user' } : null;
  }
  if (!/^[a-z\d][a-z\d_.#-]{1,79}$/i.test(text) || !/\d/.test(text)) return null;
  return { id: cleanId(text, 100), name: cleanLine(text, 60), type: 'user' };
}

function sanitizeBotTargets(list, { defaultAction = 'draft', allowAuto = true } = {}) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || item.type === 'user') continue;
    const id = cleanId(item.id, 120);
    const baseId = normalizeGroupBaseId(id);
    if (!id || !baseId || seen.has(baseId)) continue;
    seen.add(baseId);
    const act = item.action === 'remind' || item.action === 'watch'
      ? 'remind'
      : (defaultAction === 'remind' ? 'remind' : 'draft');
    const autoReply = Boolean(allowAuto && act === 'draft' && item.autoReply === true);
    out.push({
      id,
      name: cleanLine(item.name || id, 80) || id,
      type: 'group',
      action: act,
      autoReply,
      atOnly: true,
    });
  }
  return out;
}

// 机器人可选群名单：status.robot.groups（网关曾见群）、targets.groups（本机同步群）与已选群按基础群号合并去重（保留已选或同步群的完整 # 尾缀 ID 与人类可读群名），绝不当白名单，绝不含私聊
function botCandidateGroups(data, targets, currentTargets = []) {
  const r = robotStatusOf(data);
  const seenByGateway = new Set(r.groups.map(g => normalizeGroupBaseId(g.id)).filter(Boolean));
  const targetGroups = Array.isArray(targets?.groups) ? targets.groups : [];
  const chosen = sanitizeBotTargets(currentTargets);
  const chosenByBase = new Map(chosen.map(c => [normalizeGroupBaseId(c.id), c]));
  const map = new Map();

  for (const g of [...targetGroups, ...r.groups, ...chosen]) {
    if (!g || g.type === 'user') continue;
    const rawId = cleanId(g.id, 120);
    const baseId = normalizeGroupBaseId(rawId);
    if (!rawId || !baseId) continue;
    const prev = map.get(baseId);
    const picked = chosenByBase.get(baseId);
    const id = picked?.id || prev?.id || rawId;
    const gName = cleanLine(g.name, 80);
    const hasHumanPrev = prev?.name && prev.name !== prev.id && prev.name !== baseId;
    const isRawName = !gName || gName === rawId || gName === baseId;
    const name = (!isRawName ? gName : (hasHumanPrev ? prev.name : (gName || prev?.name || id))) || id;
    map.set(baseId, {
      id,
      name,
      type: 'group',
      seenByBot: seenByGateway.has(baseId),
      atMe: prev?.atMe || g.atMe || 0,
    });
  }
  return [...map.values()];
}

function validateBotSource(src) {
  if (!src || !cleanLine(src.path, 500)) {
    return { ok: false, reason: '未选择有效的文本文件' };
  }
  if (src.type === 'dir') {
    return { ok: false, reason: '机器人分身不支持添加文件夹，请选择 .md、.txt、.csv、.json 文本文件' };
  }
  const rawName = String(src.name || src.path || '').trim();
  const ext = /\.([^.\\/]+)$/.exec(rawName)?.[1]?.toUpperCase() || '';
  if (!BOT_SOURCE_EXTS.includes(ext)) {
    return { ok: false, reason: '机器人分身仅支持 .md、.txt、.csv、.json 文本文件（不支持当前格式）' };
  }
  const size = Number(src.size);
  if (Number.isFinite(size) && size > BOT_SOURCE_MAX_BYTES) {
    return { ok: false, reason: '单个资料文件上限为 2 MB，请拆分或精简后再添加' };
  }
  return { ok: true, ext };
}

// 检测是否属于「已绑定未确认的旧分身」或「更换绑定后需先停后开重新确认」
function botNeedsStopBeforeConfirm(av, data) {
  if (!isBotAvatar(av) || !av.enabled) return false;
  const r = robotStatusOf(data);
  if (av.confirmNeeded === true || av.needConfirmBind === true || av.robotConfirmed === false) return true;
  const savedKey = cleanId(av.bindingKey || av.botBinding || av.confirmedBindingKey || av.expectedBindingKey, 160);
  if (savedKey && r.bindingKey && savedKey !== r.bindingKey) return true;
  const issue = String(av.botIssue || '');
  if (/未确认|重新确认|确认机器人身份|绑定已变化|更换.*绑定|更换.*机器人|先停/.test(issue)) return true;
  return false;
}

function botIssueOf(av, data) {
  if (av && !isBotAvatar(av)) return '';
  const explicit = cleanLine(av?.botIssue, 240);
  if (explicit) return explicit;
  const r = robotStatusOf(data);
  if (!r.bound) return r.reason || '尚未绑定 WeLink 机器人，请先在本页扫码绑定后再开启（当前可保存停用配置）';
  const groups = sanitizeBotTargets(av?.targets);
  if (av && !groups.length) return '尚未选定工作群聊，勾选群聊后即可开启机器人分身';
  if (!r.connected) return r.reason || '机器人当前未连接（开启分身会自动尝试重连；未连上期间暂停审批发送）';
  return '';
}

// 启用条件：已绑定 + 已选至少 1 个群 + 若选指定群成员则至少有 1 人（断开连接也可启用，后台会自动连上）
function canBotEnable(av, data, explicitTargets = null) {
  const r = robotStatusOf(data);
  if (!r.bound) return { ok: false, reason: r.reason || '尚未绑定 WeLink 机器人，请先在本页扫码绑定' };
  const groups = sanitizeBotTargets(explicitTargets ?? av?.targets);
  if (!groups.length) return { ok: false, reason: '启用机器人分身前请至少勾选 1 个群聊（未选群时仅可保存停用配置）' };
  if (av && botAudienceOf(av) === 'selected' && !botMembersOf(av).length) {
    return { ok: false, reason: '当前选择了「指定群成员」，启用前请至少添加 1 名成员（或切回「仅本人」）' };
  }
  return { ok: true, botName: botDisplayName(data, av), bindingKey: r.bindingKey,
    approval: botApproval(data, av), avatarId: av?.id, groupIds: groups.map(g => g.id) };
}

// 确认必须对应用户看到的账号、机器人、分身和授权范围。不要在确认后重新取最新绑定号代替它。
function botApproval(data, av) {
  const r = robotStatusOf(data);
  if (!r.bound || !r.bindingKey || !av) return '';
  const groups = sanitizeBotTargets(av.targets).map(t => [t.id, t.action]).sort();
  return JSON.stringify([data?.owner || data?.login?.uid, r.bindingKey, av.id || '', groups,
    av.botAudience || 'owner', (av.botMembers || []).map(m => m.id).sort()]);
}

function buildBotEnablePatch(check) {
  return {
    enabled: true,
    confirmRobotBind: true,
    expectedBindingKey: check.bindingKey,
    expectedGroupIds: check.groupIds,
  };
}

function isBotItem(item, avatars = []) {
  if (!item || item.external) return false;
  if (item.identity === 'bot') return true;
  const av = (Array.isArray(avatars) ? avatars : []).find(a => a && a.id === item.avatarId);
  return isBotAvatar(av);
}

// 审批发送条件：已启用 + 已绑定 + 已连接 + 无 botIssue + 目标在选定群内且无附件
function checkBotSendAllowed(av, data, item = null) {
  if (!isBotAvatar(av)) return { ok: true, isBot: false };
  if (item && item.group === false) {
    return { ok: false, isBot: true, reason: '机器人分身只处理群聊，已阻断私聊发送' };
  }
  if (item && Array.isArray(item.attachments) && item.attachments.length > 0) {
    return { ok: false, isBot: true, reason: '机器人分身不支持附件发送' };
  }
  if (!av?.enabled) {
    return { ok: false, isBot: true, reason: '当前机器人分身已停用，请先确认机器人身份并启用后再回群' };
  }
  if (botNeedsStopBeforeConfirm(av, data)) {
    return { ok: false, isBot: true, reason: cleanLine(av?.botIssue, 240) || '绑定机器人身份待确认，请先停用并重新确认机器人名称后再开启' };
  }
  const explicit = cleanLine(av?.botIssue, 240);
  if (explicit) {
    return { ok: false, isBot: true, reason: explicit };
  }
  const r = robotStatusOf(data);
  if (!r.bound) {
    return { ok: false, isBot: true, reason: r.reason || '尚未绑定 WeLink 机器人，无法回群' };
  }
  if (!r.connected) {
    return { ok: false, isBot: true, reason: r.reason || '机器人当前未连接，连接恢复前无法发送回复' };
  }
  const groups = sanitizeBotTargets(av?.targets);
  if (!groups.length || (item?.conv && !groups.some(g => g.id === item.conv))) {
    return { ok: false, isBot: true, reason: '该群不在当前机器人分身的选定群范围内，已阻止回群' };
  }
  return { ok: true, isBot: true, botName: botDisplayName(data, av) };
}

function splitBatchByIdentity(rows, avatars = []) {
  const list = Array.isArray(rows) ? rows : [];
  const botRows = [];
  const personalRows = [];
  for (const r of list) {
    if (isBotItem(r, avatars)) botRows.push(r);
    else personalRows.push(r);
  }
  return {
    botRows,
    personalRows,
    hasBot: botRows.length > 0,
    mixed: botRows.length > 0 && personalRows.length > 0,
  };
}

function buildBotCreatePayload(form = {}, data = null, expectedOwner = '') {
  const r = robotStatusOf(data);
  const audience = ['owner', 'selected', 'all'].includes(form.botAudience) ? form.botAudience : 'owner';
  const members = normalizeBotMembers(form.botMembers);
  const rawTargets = sanitizeBotTargets(form.targets, {
    defaultAction: form.action === 'remind' ? 'remind' : 'draft',
    allowAuto: false,
  });
  const confirmBind = Boolean(r.bound && form.confirmRobotBind);
  const enableNow = Boolean(r.bound && confirmBind && rawTargets.length > 0 && form.wantEnable !== false);
  // 机器人分身创建默认不自动发；若用户在启用时显式选了自动回群，创建完再按标准 auto-send(scope:'convs') 开启
  const targets = rawTargets.map(t => ({
    ...t,
    autoReply: Boolean(enableNow && form.autoReply === true && t.action === 'draft'),
  }));
  const defaultName = r.name ? `${r.name}群分身` : '群机器人分身';
  const name = cleanLine(form.name, 30) || defaultName.slice(0, 30);
  const prefix = cleanLine(form.prefix, 20) || cleanLine(r.name || '群助手', 20);
  const roleBg = cleanLine(form.roleBg, 400);
  const persona = String(form.persona ?? '').trim().slice(0, 3000) || DEFAULT_BOT_PERSONA;
  const tone = BOT_TONES.includes(form.tone) ? form.tone : '干练专业';
  const minConf = [60, 70, 85].includes(Number(form.minConf)) ? Number(form.minConf) : 70;
  const dailyCap = [30, 50, 100].includes(Number(form.dailyCap)) ? Number(form.dailyCap) : 30;

  return {
    ...(expectedOwner ? { expectedOwner } : {}),
    identity: 'bot',
    tpl: 'blank',
    name,
    enabled: enableNow,
    // 严格遵守契约：仅在新建即启用且用户已确认机器人名称时传 confirmRobotBind 与 expectedBindingKey；保存停用配置时不传
    ...(enableNow ? { confirmRobotBind: true, expectedBindingKey: r.bindingKey } : {}),
    kind: 'pick',
    action: form.action === 'remind' ? 'remind' : 'draft',
    atOnly: true,
    targets,
    only: [],
    skip: [],
    authorities: [],
    botAudience: audience,
    botMembers: members,
    roleBg,
    persona,
    tone,
    liveStatus: '',
    syncCalendar: false,
    windowCount: [10, 20, 50].includes(Number(form.windowCount)) ? Number(form.windowCount) : 20,
    schedule: ['all', 'work'].includes(form.schedule) ? form.schedule : 'all',
    prefix,
    hideModel: form.hideModel !== false,
    permissions: {
      autoText: Boolean(enableNow && form.autoReply === true),
      attachReview: true,
      leaderDraft: true,
      commitHold: true,
      readDocs: true,
      readSkills: false,
      hideSensitive: true,
      antiBot: true,
      minConf,
      dailyCap,
    },
  };
}

// 普通改配置一律剥离 identity / confirmRobotBind / expectedBindingKey；仅显式确认启用入口（allowConfirmBind:true）保留确认字段；仅经确认弹窗开启自动回群时（allowAutoTargets:true）允许在 autoSend 开启前写入选定群的 autoReply:true
function sanitizeBotPatch(av, patch = {}, { allowConfirmBind = false, allowAutoTargets = false } = {}) {
  const next = { ...patch };
  delete next.identity;
  if (!allowConfirmBind) {
    delete next.confirmRobotBind;
    delete next.expectedBindingKey;
  }
  if (!isBotAvatar(av)) return next;

  delete next.backend;
  if ('kind' in next) next.kind = 'pick';
  if ('atOnly' in next) next.atOnly = true;
  if ('syncCalendar' in next) next.syncCalendar = false;
  if ('liveStatus' in next) next.liveStatus = '';
  if ('only' in next) next.only = [];
  if ('skip' in next) next.skip = [];
  if ('convOverrides' in next) delete next.convOverrides;
  if ('tone' in next && !BOT_TONES.includes(next.tone)) next.tone = '干练专业';
  if ('schedule' in next && next.schedule === 'busy') next.schedule = 'all';
  if ('botAudience' in next) {
    next.botAudience = ['owner', 'selected', 'all'].includes(next.botAudience) ? next.botAudience : 'owner';
  }
  if ('botMembers' in next) {
    next.botMembers = normalizeBotMembers(next.botMembers);
  }
  if ('targets' in next) {
    const allowAuto = Boolean(allowAutoTargets || av?.autoSend?.on);
    next.targets = sanitizeBotTargets(next.targets, {
      defaultAction: (next.action || av?.action) === 'remind' ? 'remind' : 'draft',
      allowAuto,
    });
  }
  if ('sources' in next && Array.isArray(next.sources)) {
    next.sources = next.sources.filter(s => validateBotSource(s).ok);
  }
  if ('permissions' in next && next.permissions && typeof next.permissions === 'object') {
    next.permissions = {
      ...next.permissions,
      readSkills: false,
      attachReview: true,
      hideSensitive: true,
      antiBot: true,
    };
  }
  return next;
}

// 机器人自动回复标准负载：开启仅 scope:'convs' + 显式选中草稿群 convs(含 type:'group') + on:true + ack:true；关闭直接 on:false
function buildBotAutoSendPayload(av, on, expectedOwner = '', { preferAllDraftTargets = false } = {}) {
  const base = expectedOwner ? { expectedOwner } : {};
  if (!on) return { ...base, on: false };
  const groups = sanitizeBotTargets(av?.targets, { allowAuto: true });
  let draftGroups = groups.filter(t => t.action === 'draft' && t.autoReply === true);
  if (!draftGroups.length && preferAllDraftTargets) {
    draftGroups = groups.filter(t => t.action === 'draft');
  }
  const convs = draftGroups.map(t => ({ id: t.id, name: t.name, type: 'group' }));
  return {
    ...base,
    on: true,
    ack: true,
    scope: 'convs',
    convs,
  };
}

// 只做文本预览。先转义，保留链接地址和未识别的标记，编辑、审批和网关继续使用原文。
function replyPreview(text, esc) {
  const safe = esc(text);
  if (safe.includes('```')) return safe;
  return safe.replace(/^(?:#{1,6})[ \t]+([^\n]+)|`([^`\n]+)`|\*\*([^*\n]+)\*\*/gm,
    (_match, heading, code, bold) => code ? '<code>' + code + '</code>' : '<strong>' + (heading || bold) + '</strong>');
}

module.exports = {
  replyPreview,
  BOT_SVG,
  BOT_GROUP_HINT,
  BOT_TONES,
  BOT_AUDIENCES,
  BOT_SOURCE_EXTS,
  BOT_SOURCE_MAX_BYTES,
  BOT_SOURCE_HELP,
  BOT_TRY_EXAMPLES,
  DEFAULT_BOT_PERSONA,
  BOT_FORBIDDEN_AV_OPS,
  BOT_FORBIDDEN_S3_OPS,
  identityOf,
  isBotAvatar,
  robotStatusOf,
  safeQrDataUrl,
  stripUnboundBotPrefix,
  botDisplayName,
  botAudienceOf,
  botMembersOf,
  botAudienceText,
  botAudienceDetailText,
  resolveBotMasterAutoGroups,
  parseManualBotMember,
  sanitizeBotTargets,
  botCandidateGroups,
  validateBotSource,
  botNeedsStopBeforeConfirm,
  botIssueOf,
  canBotEnable,
  botApproval,
  buildBotEnablePatch,
  isBotItem,
  checkBotSendAllowed,
  splitBatchByIdentity,
  buildBotCreatePayload,
  sanitizeBotPatch,
  buildBotAutoSendPayload,
};
