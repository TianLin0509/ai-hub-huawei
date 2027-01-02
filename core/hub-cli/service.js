'use strict';
// 任意 CodeAgent 会话都能列会话、建会话（点名号池账号和该号自带模型）、给别的会话发话（对方忙就排队）、读进展、等回复。
// 发话一律走 session:send-prompt 的提交闭环（deps.sendPrompt）。本模块只加：调用方身份与发送方标记、防繁殖护栏、
// 忙时排队、「等回复」、操作键幂等。会话目录与特殊会话名单和公司助理的会话工具共用 core/hub-session-directory.js。
// 2026-12-06 能力补齐：session new 可选后端（--kind，与组队成员同一集合）、模型、推理档，建好自动挂到负责人名下；
// session cancel 撤回排队中的消息或留言；session close / close-log 关名下会话并留审计（core/hub-cli/close.js）。
// HUB-H 没有前台助理：--to front 明确报错。不开放：换号、改设置、按键、停止。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const directory = require('../hub-session-directory');
const { isAiKind } = require('../ai-kinds');
const { isBackgroundPurpose } = require('../session-background-purpose');
const Kinds = require('./kinds');
const { createCloser } = require('./close');

// maxDepth：负责人树最多几级（顶层 = 1），按树实时算；config hubCli.maxDepth 只能调小。
const DEFAULTS = Object.freeze({ maxDepth: 3, createsPerHour: 8 });
const MAX_TREE_LEVELS = 3;
const HOUR = 3600 * 1000;
const QUEUE_TTL_MS = 24 * HOUR;
const WATCH_TTL_MS = 24 * HOUR;
const WATCH_GRACE_MS = 60 * 1000;
const OP_TTL_MS = 24 * HOUR;
const TICK_MS = 5000;
const MAX_TRIES = 3;
const REPLY_HEAD = 800;
const TEXT_MAX = 20000;
const PERSONAL = 'personal';
const NOTES_PER_TARGET = 30, NOTE_CHARS_PER_TARGET = 20000, NOTE_TTL_MS = 24 * HOUR, NOTE_BUDGET = 49500;
const REASON_MIN = 6, REASON_MAX = 200;
const NOTED_NOTE = '已留言入箱（不单独叫醒），随对方下一次被 hub 叫醒的消息一并附上（附一行摘要和原文路径）；24 小时内没被叫醒就过期';
const NOTES_TAIL = '以上为顺带知会，本轮以主消息为准；只挑与当前任务相关的读原文，无需回复。';
const NO_FRONT = 'HUB-H 没有前台助理，--to front 发不出去；要找用户请在你自己的回复里写明，要派活请发给具体会话（hub sessions 查编号）';

const short8 = id => String(id || '').slice(0, 8);
const oneLine = (t, n = 60) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

function senderTag(caller) {
  return `【来自会话 ${oneLine(caller?.title || '未命名会话', 40)}（${short8(caller?.id)}）】`;
}
const crossTag = cross => cross ? `【跨项目唤醒 · 来自项目 ${oneLine(cross.project || '未知项目', 60)} · 原因：${oneLine(cross.reason, REASON_MAX)}】` : '';
function tagMessage(caller, message, cross = null) {
  return `${senderTag(caller)}这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。需要回复时用 hub session send --to ${short8(caller?.id)} --wake|--note --message "…"（找不到 hub 命令时用 "$CLAUDE_HUB_CLI"）；纯收到/知会无需回复。${crossTag(cross)}\n\n${message}`;
}
// --note / --wake 二选一；都不写按 --wake（兼容 HUB-H 老用法）。
function sendMode(args = {}) {
  const raw = args.mode === undefined || args.mode === null || args.mode === '' ? null : String(args.mode).toLowerCase();
  if (raw && raw !== 'note' && raw !== 'wake') throw Error('--mode 只能是 note 或 wake');
  const note = args.note === true || raw === 'note', wake = args.wake === true || raw === 'wake';
  if (note && wake) throw Error('--note 和 --wake 只能二选一：--note 只留言、不叫醒（随对方下一次被叫醒时附上）；--wake 需要对方立即处理');
  return note ? 'note' : wake ? 'wake' : null;
}
// ---- 项目根识别：纯本地读文件、零子进程。git worktree 的 .git 是文件，按 gitdir 指回主仓，同仓多 worktree 视为同一项目 ----
const normPath = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const pathUnder = (child, parent) => !!child && !!parent && (child === parent || child.startsWith(parent + '/'));
function projectRootOf(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  let dir;
  try { dir = path.resolve(raw); } catch { return ''; }
  for (let i = 0; i < 64; i++) {
    const g = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(g); } catch {}
    if (st?.isDirectory()) return normPath(dir);
    if (st?.isFile()) {
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(g, 'utf8'));
        if (m) { const gd = normPath(path.resolve(dir, m[1])), k = gd.lastIndexOf('/.git/worktrees/'); if (k > 0) return gd.slice(0, k); }
      } catch {}
      return normPath(dir);
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return normPath(raw);
}
const sameOrNested = (a, b) => pathUnder(a, b) || pathUnder(b, a);
const projectName = root => String(root || '').split('/').filter(Boolean).pop() || '未知项目';
// 送达失败：没进去、明确失败（排队中、未确认、卡在确认上都算已交给会话）。
function notDelivered(receipt) { return !receipt || receipt.notSent || (receipt.ok === false && !receipt.unconfirmed && receipt.sendStatus !== 'stuck'); }

function createHubCliService({ dataDir, deps = {}, getConfig = () => ({}), now = Date.now, tickMs = TICK_MS, logger = console,
  setTimer = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; }, clearTimer = t => clearInterval(t) } = {}) {
  const file = path.join(dataDir, 'hub-cli', 'state.json');
  let state = null, timer = null, ticking = false;
  const sending = new Set(); // 正在投递的发件编号（只在内存）
  const pendingOps = new Map(); // 操作键 → 进行中的 Promise：同一键并发重试只执行一次

  function load() {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { state = {}; }
    state.lineage ||= {}; state.creates ||= {}; state.outbox ||= []; state.watches ||= []; state.ops ||= {}; state.notes ||= [];
    return state;
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (error) { logger.warn?.('[hub-cli] 状态落盘失败', error.message); }
  }
  function limits() {
    const cfg = (() => { try { return getConfig()?.hubCli || {}; } catch { return {}; } })();
    const n = (v, d, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi ? v : d;
    return { maxDepth: n(cfg.maxDepth, DEFAULTS.maxDepth, 1, MAX_TREE_LEVELS), createsPerHour: n(cfg.createsPerHour, DEFAULTS.createsPerHour, 1, 60), closeBatchMax: n(cfg.closeBatchMax, 5, 1, 20) };
  }

  // ---- 身份 ----
  function caller(sid, driverAction = false) {
    const s = deps.getSession?.(sid);
    if (!s) throw Error('调用者不是本 Hub 打开的会话（缺 CLAUDE_HUB_SESSION_ID）');
    // 队友来访会话（团队 tab v2）：来信是队友的资料，不能借它再去问别人、操作或读取本机其他会话。
    if (s.purpose === 'teammate-visitor') throw Error('队友来访会话不能使用 hub 命令');
    // CodeAgent 会话都能用；其他 AI 会话（Claude Code、Codex、DSH）在它是已登记的组队负责人（createParent 显式建出）或组队成员（含 hub 命令建、自动挂到负责人名下的）时能用。
    const driverAllowed = driverAction && require('../coding-driver').active(s);
    if (!driverAllowed && !directory.isCodeAgentKind(s.kind) && !(isAiKind(directory.baseKind(s.kind)) && (deps.teamOfMember?.(sid) || deps.teamOfLead?.(sid)?.registered))) throw Error('hub 命令只对 CodeAgent 会话和组队成员开放' +
      (require('../coding-model-policy').enabled() ? '。普通公司模型会话可用 hub team、hub peer、hub board。' : ''));
    if (directory.SPECIAL.has(s.purpose) || s.meetingId) throw Error('助理、论坛、群聊成员这类会话不能使用 hub 命令');
    // 无人值守的后台会话（接外部消息代答的数字分身、后台 AI 任务等）不能调用：外部消息里的引导语会借它读走、操控别的会话（审查 m11 阻断 1）。
    if (unattended(s)) throw Error('无人值守的后台会话（数字分身、后台任务等）不能使用 hub 命令');
    return { id: directory.idOf(s) || sid, title: s.title || s.name || '未命名会话', cwd: s.cwd || '' };
  }
  // hub w3 / onebox / mail / pet（包2 第二版）：没挂 Hub 小工具的会话按需调用。准入对齐原 MCP 的白名单
  // （w3-reader / onebox-mcp eligibleSession、outlook eligibleNormal）：只放行开着的普通 AI 会话；
  function toolCaller(sid) {
    const s = deps.getSession?.(sid);
    if (!s) throw Error('调用者不是本 Hub 打开的会话（缺 CLAUDE_HUB_SESSION_ID；卡片会话在命令末尾加 --hub-session <会话号>）');
    if (s.purpose === 'teammate-visitor') throw Error('队友来访会话不能使用 hub 命令');
    if (s.visitorAccess) throw Error('队友来访会话不能使用 hub 命令');
    if (!isAiKind(directory.baseKind(s.kind))) throw Error('只有 AI 会话能用这些命令');
    if (directory.SPECIAL.has(s.purpose) || s.meetingId) throw Error('助理、论坛、群聊成员这类会话不能使用 hub 命令');
    if (unattended(s)) throw Error('无人值守的后台会话（数字分身、后台任务等）不能使用 hub 命令');
    if (s.codeagentRemote) throw Error('远程 CodeAgent 会话不能使用 Hub 小工具（它们读的是本机的 w3、OneBox 和邮件）');
    if (s.purpose) throw Error('专用会话（同事委托任务、场景会话等）不能使用 Hub 小工具，请在普通会话里用');
    if (['closed', 'dormant', 'suspending'].includes(s.status)) throw Error('会话已关闭或休眠，恢复后再用');
    return { id: directory.idOf(s) || sid };
  }
  // 休眠态的侧栏登记不带 autonomous，按用途和「不在侧栏显示」一起认。
  const unattended = s => s.autonomous === true || isBackgroundPurpose(s.purpose) || s.hiddenFromSidebar === true;
  // 只收 AI 会话：PowerShell 等终端会把消息当命令敲进去；无人值守的后台会话不列、不读、不收。
  const manageable = s => directory.manageableBase(s) && !unattended(s) && isAiKind(directory.baseKind(s.kind));
  function rows(closed = 200) {
    return directory.listRows({ getAllSessions: deps.getAllSessions, listKnownSessions: deps.listKnownSessions,
      isAgentTurnActive: deps.isAgentTurnActive, manageable, closed });
  }
  function resolveTarget(ref, me) {
    const key = String(ref || '').trim();
    if (!key) throw Error('--to / --id 要写会话编号、编号前 8 位或唯一标题');
    const all = rows();
    let hits = all.filter(r => r.id === key);
    if (!hits.length && /^[\w-]{4,}$/.test(key)) hits = all.filter(r => r.id.startsWith(key));
    if (!hits.length) hits = all.filter(r => r.title === key);
    if (hits.length > 1) throw Error(`「${key}」对应多个会话，请写完整编号：${hits.slice(0, 5).map(r => `${short8(r.id)} ${r.title}`).join('；')}`);
    if (!hits.length) throw Error(`找不到会话「${key}」，或它是助理、论坛、群聊成员这类不收消息的会话。先用 hub sessions 查编号`);
    if (me && hits[0].id === me) throw Error('不能发给自己');
    return hits[0];
  }

  // ---- 防繁殖 ----
  const teamSvc = () => { try { return deps.team?.() || null; } catch { return null; } };
  // 树上的级数（顶层 = 1）：在负责人树上按树实时算（挂接、移动、移到顶层后立即生效）；
  // 离开树的：被移走、移到顶层按树上现位置算；交卷或被请离的按原位置算（不因离队清零）；
  // hub 刚建、从没挂进树的会话按谱系父的级数 + 1；独立会话是第 1 级。没接组队服务时按谱系出生链算。
  function depthOf(sid, seen = new Set()) {
    if (!sid || seen.has(sid) || seen.size > 16) return 1;
    seen.add(sid);
    const t = teamSvc();
    if (typeof t?.treeDepthOf === 'function' && deps.teamOfMember?.(sid)) {
      try { return Math.max(1, Number(t.treeDepthOf(sid)) || 1); } catch {}
    }
    try { const left = t?.leftDepthOf?.(sid); if (Number.isFinite(left)) return Math.max(1, left); } catch {}
    if (typeof t?.treeDepthOf === 'function' && deps.teamOfLead?.(sid)) {
      try { return Math.max(1, Number(t.treeDepthOf(sid)) || 1); } catch {}
    }
    const rec = load().lineage[sid];
    if (rec?.parent && rec.parent !== sid) return depthOf(rec.parent, seen) + 1;
    return deps.teamOfMember?.(sid) ? 2 : 1;
  }
  function recentCreates(sid) { const t = now(); return (load().creates[sid] || []).filter(x => t - x < HOUR); }
  function reserve(sid) {
    const { maxDepth, createsPerHour } = limits();
    const depth = depthOf(sid);
    if (depth >= maxDepth) throw Error(`防繁殖：你这个会话在负责人树的第 ${depth} 级（顶层是第 1 级），最多 ${maxDepth} 级，不能再建会话；需要人手请向你的上级（hub team send --to lead）或用户说明，由上层来建`);
    const recent = recentCreates(sid);
    if (recent.length >= createsPerHour) {
      const wait = Math.ceil((HOUR - (now() - Math.min(...recent))) / 60000);
      throw Error(`防繁殖护栏：每个会话每小时最多建 ${createsPerHour} 个，约 ${wait} 分钟后再建`);
    }
    const at = now();
    load().creates[sid] = [...recent, at];
    save();
    return { depth, at };
  }
  // 只退这一次的名额（同一毫秒两次预留时不多退）。
  function release(sid, at) {
    const s = load(), list = s.creates[sid] || [], i = list.indexOf(at);
    if (i >= 0) list.splice(i, 1);
    save();
  }

  // ---- 幂等：操作键按调用方与动作隔离，别的会话碰巧用了同一个键不会拿到它的结果 ----
  async function once(rawKey, fn, sid = '', action = '') {
    const key = rawKey ? `${sid}:${action}:${rawKey}` : '';
    const s = load();
    if (key && s.ops[key]) return { ...s.ops[key].result, repeated: true };
    if (key && pendingOps.has(key)) return pendingOps.get(key);
    const run = (async () => {
      const result = await fn();
      if (key) { load().ops[key] = { at: now(), result }; save(); }
      return result;
    })();
    if (key) pendingOps.set(key, run);
    try { return await run; } finally { if (key) pendingOps.delete(key); }
  }

  // ---- 查询 ----
  function sessions({ query = '', status = '', all = false } = {}, me) {
    const q = String(query || '').trim().toLowerCase();
    const list = rows(all ? 200 : 20).filter(r => r.id !== me)
      .filter(r => !q || r.title.toLowerCase().includes(q) || r.cwd.toLowerCase().includes(q) || r.id.startsWith(q))
      .filter(r => !status || (status === 'waiting' ? ['reply', 'stuck'].includes(r.state) : r.state === status))
      .map(r => {
        const s = deps.getSession?.(r.id) || deps.getSessionMetadata?.(r.id) || {};
        const team = deps.teamOfLead?.(r.id) ? '负责人' : deps.teamOfMember?.(r.id) ? `成员 ${deps.teamOfMember(r.id).member.memberId}` : '';
        return { id: r.id, short: short8(r.id), title: r.title, kind: r.kind, model: s.currentModel?.id || s.fixedModel || s.model || '',
          state: r.state, label: r.label, cwd: r.cwd, ...(team ? { team } : {}), ...(load().lineage[r.id] ? { createdBy: short8(load().lineage[r.id].parent) } : {}),
          lastActiveAt: r.lastActiveAt ? new Date(r.lastActiveAt).toISOString() : null };
      });
    return { sessions: list, note: 'state：running 运行中 / stuck 卡在确认 / reply 答完等回复 / idle 空闲 / closed 没打开（发话时自动恢复）。' };
  }
  function accounts() {
    const list = deps.listAccounts?.() || { rows: [] };
    return { recommendedId: list.recommendedId || '', rows: (list.rows || []).map(r => ({ id: r.id, label: r.label, usable: !!r.usable,
      models: r.models || [], defaultModel: r.defaultModel || '', ...(r.unavailableReason ? { unavailableReason: r.unavailableReason } : {}) })),
      backends: (() => { try { return (deps.listBackends?.() || []).map(b => ({ kind: b.kind, label: b.label, ready: !!b.ready, route: b.routeLabel || b.route || '',
        models: b.models || [], defaultModel: b.defaultModel || '', ...(b.unavailableReason ? { unavailableReason: b.unavailableReason } : {}) })); } catch { return []; } })(),
      note: '新建 CodeAgent 会话 --account 写 rows 里的 id（个人账号写 personal），--model 只能从该账号的 models 里选；不写用推荐账号与账号默认模型。'
        + 'backends 是其他后端：--kind 写它的 kind（只收 ready=true 的），--model 从它的 models 选。' };
  }
  function pickAccount(args) {
    const list = deps.listAccounts?.() || { rows: [] };
    const id = String(args.account || list.recommendedId || '').trim();
    if (!id) throw Error('没有可用的 CodeAgent 账号：先在「Token」页登录个人账号或往号池加号');
    const row = (list.rows || []).find(r => r.id === id);
    if (!row) throw Error(`账号「${id}」不在号池里；用 hub accounts 查可用账号`);
    if (!row.usable) throw Error(`账号「${id}」现在不可用：${row.unavailableReason || '状态异常'}`);
    const model = String(args.model || '').trim();
    if (model && !(row.models || []).includes(model)) throw Error(`账号「${id}」没有模型「${model}」；可选：${(row.models || []).join('、') || '（清单未读到，不写 --model 用账号默认模型）'}`);
    return { row, model };
  }

  // ---- 建会话 ----
  async function sessionNew(sid, args) {
    const me = caller(sid);
    const task = String(args.task || '').trim();
    if (!task || task.length > TEXT_MAX) throw Error(`任务为空或超过 ${TEXT_MAX} 字`);
    // 组队成员建会话（审查 m68 P1-4 / AG P1-1）：只读成员不能建；其余成员建出的会话和成员一样受守卫——
    // 启动时就挂成员守卫（memberGuard）、按成员启动（hubTeamMember），挂进名册时继承调用方的 access。
    const asMember = deps.teamOfMember?.(sid)?.member || null;
    if (asMember?.access === 'read') throw Error('只读成员不能建会话；需要人手请向负责人提（hub team send --to lead）');
    const memberAccess = asMember ? (asMember.access === 'read' ? 'read' : 'write') : null;
    return once(args.operationKey, async () => {
      const cwd = String(args.cwd || '').trim() || me.cwd || undefined;
      if (cwd && !(deps.isDirectory || (p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }))(cwd)) throw Error('工作目录不存在：' + cwd);
      // 后端集合与组队成员一致（CodeAgent + 公司策略放行且就绪的 Claude Code / Codex / DSH）；模型与推理档按线路当场校验。
      let backends = [];
      try { backends = deps.listBackends?.() || []; } catch (error) { logger.warn?.('[hub-cli] 读取后端失败', error.message); }
      const v = Kinds.validateNew({ kind: args.kind, model: args.model, effort: args.effort, backends, allowedKinds: deps.allowedKinds?.() });
      const codeagent = v.kind === 'codeagent';
      if (!codeagent && args.account) throw Error(`--account 只对 CodeAgent 有效；${Kinds.LABELS[v.kind]} 走「${v.backend.routeLabel || v.backend.route}」，不选账号`);
      const { row, model } = codeagent ? pickAccount(args) : { row: null, model: v.model };
      const { depth, at } = reserve(sid);
      const title = oneLine(args.title, 60) || oneLine(task, 30) || '经 hub 新建的会话';
      const opts = { cwd, title, workspaceLabel: title, openInBackground: true, modelCreationContext: `hub 命令 / 来自 ${me.title}`,
        ...(!codeagent ? {} : row.id === PERSONAL ? { codeagentAccount: 'personal' } : { codeagentAccount: 'pool', codeagentPoolPick: row.id }),
        ...(model ? { model, ...(codeagent ? { codeagentModelPick: true } : { strictModel: true }) } : {}),
        ...(v.effort ? { effort: v.effort } : {}),
        ...(memberAccess ? { memberGuard: true, hubTeamMember: true } : {}) };
      let created;
      try { created = await deps.createSession(v.kind, opts); }
      catch (error) { release(sid, at); throw error; }
      if (!created?.id) { release(sid, at); throw Error('Hub 没返回新会话'); }
      const s = load();
      s.lineage[created.id] = { parent: sid, depth: depth + 1, at: now(), task: task.slice(0, 4000) };
      save();
      // 自动挂到负责人名下（调用方是负责人 → 它名下；是成员 → 它的负责人名下；都不是 → 以调用方为负责人）。静默，不发组队说明。
      let adopted = null;
      try { adopted = deps.adoptHubChild?.({ parentSid: sid, sessionId: created.id, kind: v.kind, title, ...(memberAccess ? { access: memberAccess } : {}) }) || null; }
      catch (error) { adopted = { ok: false, reason: error.message }; logger.warn?.('[hub-cli] 挂到负责人名下失败', error.message); }
      const receipt = await deps.sendPrompt(created.id, tagMessage(me, task), crypto.randomUUID()).catch(error => ({ ok: false, error: error.message }));
      if (args.watch) addWatch(sid, created.id, { fresh: true });
      const actualModel = created.fixedModel || created.currentModel?.id || model || (codeagent ? row.defaultModel : v.backend?.defaultModel) || '';
      const account = codeagent ? row.id : '';
      const actual = { kind: v.kind, model: actualModel || null, effort: v.effort || created.effort || null, account: account || null,
        route: codeagent ? null : v.backend?.routeLabel || v.backend?.route || null, cwd: created.cwd || cwd || null };
      const base = { ok: true, state: 'created', sessionId: created.id, short: short8(created.id), title, kind: v.kind, account, model: actualModel, effort: actual.effort,
        cwd: actual.cwd, depth: depth + 1, operationKey: args.operationKey || null, actual,
        ...(adopted?.ok ? { team: { leadSid: adopted.leadSid, memberId: adopted.memberId || null } } : { teamNote: `没挂到负责人名下（${adopted?.reason || '组队服务未接上'}），它是普通侧栏会话` }) };
      if (notDelivered(receipt)) return { ...base, taskDelivered: false, note: `会话已建好，但任务没送达（${receipt?.message || receipt?.error || '原因不明'}）；用 hub session send --to ${short8(created.id)} --wake 补发` };
      return { ...base, taskDelivered: true, watched: !!args.watch, note: (args.watch ? '已建好并交代任务；它下一次回复后 Hub 会把摘要发回给你。' : '已建好并交代任务。')
        + (adopted?.ok ? `已挂到负责人名下（${adopted.memberId || '已在队'}），不占同时干活名额；用完 hub session close --id ${short8(created.id)} 关掉。` : '') };
    }, sid, 'session-new');
  }

  // ---- 发话 ----
  function busy(row) { return row.state === 'running' || row.state === 'stuck' || !!deps.isAgentTurnActive?.(row.id); }
  async function deliverNow(row, text, submissionId = '', { attach = true } = {}) {
    if (!row.open || !deps.getSession?.(row.id)) {
      if (!deps.resumeSession) throw Error('这个会话没打开，也没法自动恢复');
      await deps.resumeSession(row.id);
      if (!deps.getSession?.(row.id)) throw Error('这个会话没能恢复');
    }
    // 叫醒时顺带附上别的会话给它的留言（--note）：一行摘要 + 原文路径；送进去才算附送。
    // 队友回复（团队 tab v2）不附：那是外来资料，正文保持原样；逐字确认的 deliverExact 也不经这里。
    const { text: full, ids } = attach ? attachNotes(row.id, text) : { text, ids: [] };
    const receipt = await deps.sendPrompt(row.id, full, submissionId || crypto.randomUUID());
    if (notDelivered(receipt)) throw Error(receipt?.message || receipt?.error || '没有发进这个会话');
    if (ids.length) consumeNotes(ids);
    return receipt;
  }

  // ---- 留言（--note）：原文落盘 <数据目录>/hub-cli/notes，state.json 只存摘要与路径 ----
  const notesDir = path.join(dataDir, 'hub-cli', 'notes');
  function trimNotes() {
    const s = load(), t = now();
    const [keep, gone] = [s.notes.filter(n => t - n.at < NOTE_TTL_MS), s.notes.filter(n => t - n.at >= NOTE_TTL_MS)];
    s.notes = keep;
    for (const n of gone) { try { fs.rmSync(n.rawPath, { force: true }); } catch {} }
    return gone.length > 0;
  }
  function attachNotes(to, text) {
    trimNotes();
    const list = load().notes.filter(n => n.to === to).sort((a, b) => a.at - b.at);
    if (!list.length) return { text, ids: [] };
    const picked = [];
    let block = '';
    for (const n of list) {
      const line = `${picked.length + 1}. 来自「${oneLine(n.fromTitle, 30)}」（${short8(n.from)}）· ${new Date(n.at).toISOString().slice(11, 16)}：${n.summary}（原文：${n.rawPath.replace(/\\/g, '/')}）`;
      const next = block + line + '\n';
      if (text.length + next.length + 120 > NOTE_BUDGET) break;
      picked.push(n); block = next;
    }
    if (!picked.length) return { text, ids: [] };
    return { text: `${text}\n\n——顺带知会：别的会话给你的留言 ${picked.length} 条（只附摘要，原文在文件里）——\n${block}${NOTES_TAIL}`, ids: picked.map(n => n.id) };
  }
  function consumeNotes(ids) {
    const s = load(), set = new Set(ids);
    s.notes = s.notes.filter(n => !set.has(n.id));
    save();
  }
  function addNote({ sid, me, target, message, summary }) {
    trimNotes();
    const mine = load().notes.filter(n => n.to === target.id);
    if (mine.length >= NOTES_PER_TARGET) throw Error(`「${target.title}」待附留言已有 ${mine.length} 条（上限 ${NOTES_PER_TARGET}），请合并后再留，或确需对方处理时改用 --wake`);
    if (mine.reduce((n, x) => n + (x.rawChars || 0), 0) + message.length > NOTE_CHARS_PER_TARGET) throw Error(`「${target.title}」待附留言合计将超过 ${NOTE_CHARS_PER_TARGET} 字；长内容写成文件、留言里只给路径，或改用 --wake`);
    const id = 'hub-note-' + crypto.randomUUID();
    const rawPath = path.join(notesDir, id + '.md');
    try { fs.mkdirSync(notesDir, { recursive: true }); fs.writeFileSync(rawPath, `${senderTag(me)}\n\n${message}`, { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { throw Error(`留言原文落盘失败，未入箱：${error.message}`); }
    const item = { id, from: sid, fromTitle: me.title, to: target.id, toTitle: target.title, at: now(), summary: oneLine(summary || message, 60), rawPath, rawChars: message.length };
    load().notes.push(item); save();
    return item;
  }

  // 多级树里中层同时在两队：先看本队（自己带的成员），再看上级队（上级本人、上级队兄弟）。
  function sameTeamRoute(sid, target) {
    if (typeof deps.teamInvoke !== 'function') return null;
    const inTeam = t => (t?.members || []).find(x => x.sid === target.id && x.status !== 'dismissed');
    const own = deps.teamOfLead?.(sid) || null;
    const mine = inTeam(own);
    if (mine) return { to: mine.memberId, leadSid: own.leadSid };
    const up = deps.teamOfMember?.(sid)?.team || null;
    if (!up) return null;
    if (target.id === up.leadSid) return { to: 'lead', leadSid: up.leadSid };
    const peer = inTeam(up);
    return peer ? { to: peer.memberId, leadSid: up.leadSid, ...(own ? { scope: 'up' } : {}) } : null;
  }
  // 目标是外队的现任在队成员（本身不是负责人）：不越级直发，指给它的现任负责人。
  function foreignMemberLead(target) {
    try {
      if (deps.teamOfLead?.(target.id)) return null;
      const found = deps.teamOfMember?.(target.id);
      if (!found?.team?.leadSid || !found.member || found.member.status === 'dismissed') return null;
      return found.team.leadSid;
    } catch { return null; }
  }
  function leadCard(leadSid) {
    const s = deps.getSession?.(leadSid) || deps.getSessionMetadata?.(leadSid);
    const row = rows().find(r => r.id === leadSid);
    return { id: leadSid, title: oneLine(s?.title || s?.name || '未命名负责人', 40), status: row?.label || row?.state || (s ? '已打开' : '会话不在') };
  }
  // 谱系：本会话及其经 hub/组队登记的全部上层（含组队负责人链）。
  function ancestry(sid) {
    const chain = new Set(), lineage = load().lineage;
    // 树上的现任上级优先（移动、移到顶层后立即生效）；从没进过树的才沿 hub 谱系找。
    const t = teamSvc();
    const upOf = cur => {
      const live = deps.teamOfMember?.(cur)?.team?.leadSid;
      if (live) return live;
      if (t?.movedOut?.(cur)) return null;
      return lineage[cur]?.parent || null;
    };
    for (let cur = sid, i = 0; cur && !chain.has(cur) && i < 32; i++) { chain.add(cur); cur = upOf(cur); }
    return chain;
  }
  const cwdOf = (id, fallback) => String(fallback?.cwd || (deps.getSession?.(id) || deps.getSessionMetadata?.(id) || {}).cwd || '');
  // 返回 null 表示豁免（同项目、项目未知、有谱系）；否则返回双方项目名。
  function crossProjectOf(sid, me, target) {
    const a = projectRootOf(cwdOf(sid, me)), b = projectRootOf(cwdOf(target.id, target));
    if (!a || !b || sameOrNested(a, b)) return null;
    const up = ancestry(sid);
    if ([...ancestry(target.id)].some(x => up.has(x))) return null;
    const dup = projectName(a) === projectName(b);
    return { fromProject: dup ? a : projectName(a), toProject: dup ? b : projectName(b) };
  }
  const coded = (message, code, extra = {}) => Object.assign(Error(message), { code, ...extra });

  async function sessionSend(sid, args) {
    const me = caller(sid);
    const message = String(args.message || '').trim();
    if (!message || message.length > TEXT_MAX) throw Error(`消息为空或超过 ${TEXT_MAX} 字`);
    const mode = sendMode(args);
    if (/^front$/i.test(String(args.to || '').trim())) throw coded(NO_FRONT, 'no-front');
    const target = resolveTarget(args.to, sid);
    return once(args.operationKey, async () => {
      const messageId = 'hub-send-' + crypto.randomUUID();
      const route = sameTeamRoute(sid, target);
      if (route) {
        const leadCaller = route.leadSid === sid;
        const noteArgs = mode !== 'note' ? (route.to === 'lead' ? { wake: true } : {}) : route.to === 'lead' ? { wake: false } : leadCaller ? { note: true } : {};
        const r = await deps.teamInvoke(sid, 'send', { to: route.to, message, ...noteArgs, ...(route.scope ? { scope: route.scope } : {}) });
        load().outbox.push({ id: messageId, from: sid, to: target.id, toTitle: target.title, at: now(), state: 'routed-team', teamMessageId: r?.messageId || null });
        save();
        if (args.watch) addWatch(sid, target.id);
        return { ok: true, state: 'routed-team', status: 'routed-team', routedVia: 'team', messageId, to: target.id, title: target.title, teamTo: route.to,
          teamMessageId: r?.messageId || null, teamStatus: r?.status || null, ...(mode === 'note' && route.to !== 'lead' && !leadCaller ? { noteIgnored: true } : {}),
          note: `你们同在一个团队，已自动转走组队通道（等同 hub team send --to ${route.to}）${r?.note ? '：' + r.note : ''}` };
      }
      // ② 外队的在队成员：拦下，不入队、不叫醒，指给它的现任负责人。
      const foreignLead = foreignMemberLead(target);
      if (foreignLead) {
        const lead = leadCard(foreignLead);
        throw coded(`目标「${target.title}」是外队成员，不能越级直发；请改发给其现任负责人「${lead.title}」（${short8(lead.id)}，当前状态：${lead.status}），由负责人统筹转达`, 'foreign-member', { lead });
      }
      // ③ 留言：只入箱，随对方下一次被叫醒时附上。
      if (mode === 'note') {
        const item = addNote({ sid, me, target, message });
        return { ok: true, state: 'noted', status: 'noted', mode: 'note', messageId: item.id, to: target.id, title: target.title,
          expiresAt: new Date(item.at + NOTE_TTL_MS).toISOString(), note: NOTED_NOTE };
      }
      // ④ 跨项目叫醒：双方项目根明确不同、又无谱系或组队关系时必须写 --reason，收件方首行标明跨项目与原因。
      const cross = crossProjectOf(sid, me, target);
      let reason = null;
      if (cross) {
        reason = String(args.reason || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u061c\u2060]/g, ' ').replace(/\s+/g, ' ').trim();
        if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
          throw coded(`目标「${target.title}」属于不同项目（你在 ${cross.fromProject}，对方在 ${cross.toProject}）。如只是知会背景请改用 --note（0 叫醒、仅附单行摘要）；确需立刻叫醒请加 --reason "简明说明关联原因（${REASON_MIN}–${REASON_MAX} 字）" 重试`
            + (reason ? `（当前 --reason 共 ${reason.length} 字）` : ''), 'cross-project-reason-required', { fromProject: cross.fromProject, toProject: cross.toProject });
        }
      }
      const text = tagMessage(me, message, cross ? { project: cross.fromProject, reason } : null);
      const extra = { mode: 'wake', ...(cross ? { crossProject: true, reason } : {}), ...(mode ? {} : { modeDefaulted: 'wake' }) };
      // 先记下对方当前最后一条回答；送进去或排上队之后才开始盯，送不进就不留 24 小时的空盯（审查建议 2）。
      const baseline = args.watch ? deps.lastFinal?.(target.id)?.id || null : null;
      if (target.open && busy(target)) {
        enqueue({ id: messageId, from: sid, fromTitle: me.title, to: target.id, toTitle: target.title, text });
        if (args.watch) addWatch(sid, target.id, { baseline });
        return { ok: true, state: 'queued', status: 'queued', messageId, to: target.id, title: target.title, ...extra,
          note: `对方正忙：已排队，它这一轮结束后送达，不打断它（24 小时内有效）；不想等了可用 hub session cancel --id ${messageId} 撤回。` };
      }
      await deliverNow(target, text);
      load().outbox.push({ id: messageId, from: sid, to: target.id, toTitle: target.title, at: now(), sentAt: now(), state: 'sent' });
      save();
      if (args.watch) addWatch(sid, target.id, { baseline });
      return { ok: true, state: 'sent', status: 'sent', messageId, to: target.id, title: target.title, ...extra, ...(args.watch ? { watched: true } : {}) };
    }, sid, 'session-send');
  }
  function enqueue(item) {
    const s = load();
    s.outbox.push({ id: crypto.randomUUID(), at: now(), tries: 0, state: 'queued', ...item });
    save(); arm();
  }

  // 回执状态分三类：原文逐字确认（confirmed）才算送达；content-mismatch 只说明去掉空白后相同、原文可能被改，单独报 mismatch；
  // 其余（在途、未确认、提交结果不明被记成 failed）都是「结果未知」。
  // attempted：调用方已经用这个编号提交过一次且结果未知——之后只按同一编号核对，绝不重写（审核第三轮①）。
  // attempted：这条已经用同一编号提交过、结果未知——只核对本进程里的回执，绝不重写（重启后的处理由调用方定为「结果未知」终态）。
  // beforeWrite：调用方在「真正写入之前」才做的事（团队 tab v2 在这里上防成环锁并把「已提交过」落盘）；只核对、没写时不调用。
  async function deliverExact({ sessionId, text, submissionId, attempted = false, beforeWrite = null }) {
    const sid = String(sessionId || '');
    let meta;
    try { meta = deps.getSession?.(sid) || deps.getSessionMetadata?.(sid) || null; }
    catch (error) { return { ok: false, state: 'retry', error: error.message }; }
    if (!meta) return { ok: false, state: 'gone', error: '找不到会话 ' + short8(sid) };
    const verdict = st => st === 'confirmed' ? { ok: true, state: 'sent' }
      : st === 'content-mismatch' ? { ok: false, state: 'mismatch', error: '写进会话的正文与原文不一致' } : null;
    const before = submissionId ? deps.submissionStatus?.(sid, submissionId) || null : null;
    if (before === 'content-mismatch') return verdict(before);
    if (verdict(before)) return verdict(before);
    if (attempted || ['pending', 'unconfirmed', 'delivered', 'queued'].includes(before)) return { ok: false, state: 'unconfirmed' };
    const open = !!deps.getSession?.(sid);
    if (open && deps.isAgentTurnActive?.(sid)) return { ok: false, state: 'busy' };
    if (!open) {
      // 恢复失败时还没提交：明确没发出，可以重试。
      try {
        if (!deps.resumeSession) throw Error('这个会话没打开，也没法自动恢复');
        await deps.resumeSession(sid);
        if (!deps.getSession?.(sid)) throw Error('这个会话没能恢复');
      } catch (error) { return { ok: false, state: 'retry', error: error.message }; }
    }
    // 调用方写入前的记账（团队 tab v2：「已提交过」落盘）必须明确成功才写；返回 false 或抛错就本轮不写，按明确没发出处理。
    if (beforeWrite) {
      let ready;
      try { ready = beforeWrite(); } catch { ready = false; }
      if (ready === false) return { ok: false, state: 'retry', notSent: true, error: '写入前保存状态失败，本轮不写' };
    }
    let receipt;
    try { receipt = await deps.sendPrompt(sid, text, submissionId || crypto.randomUUID()); }
    catch (error) { return { ok: false, state: 'unconfirmed', wrote: true, error: error.message }; } // 提交途中出错：结果未知
    if (receipt?.notSent === true) return { ok: false, state: 'retry', notSent: true, error: receipt.message || receipt.error || '没有发进这个会话' };
    const st = receipt?.receipt?.status || (submissionId ? deps.submissionStatus?.(sid, submissionId) : null);
    if (verdict(st)) return { ...verdict(st), wrote: true };
    // 没有逐字确认（只排上队、没有逐条回执、未确认）一律算未确认，之后靠回执或持久记录里的回送编号核对。
    return { ok: false, state: 'unconfirmed', wrote: true, error: receipt?.message || receipt?.error || '' };
  }

  // ---- 撤回：只撤自己发的、还在排队的消息或还没附送的留言 ----
  async function sessionCancel(sid, args = {}) {
    caller(sid);
    const rawId = typeof args.id === 'string' ? args.id.trim() : '', key = typeof args.key === 'string' ? args.key.trim() : '';
    if (!rawId && !key) throw Error('用法：hub session cancel --id <消息编号> | --key <操作键> [--to <收件人>]');
    const s = load();
    let id = rawId;
    if (!id) {
      const op = s.ops[`${sid}:session-send:${key}`];
      if (!op?.result?.messageId) throw Error(`找不到你用 --key ${key} 发出的消息或留言（只能撤回 24 小时内、你自己发出且还在排队的）`);
      if (typeof args.to === 'string' && args.to.trim()) {
        const to = args.to.trim();
        let toId = to; try { toId = resolveTarget(to, null).id; } catch {}
        if (op.result.to !== toId && !String(op.result.to).startsWith(to)) throw Error(`--key ${key} 那条消息不是发给「${to}」的`);
      }
      id = op.result.messageId;
    }
    const item = s.outbox.find(x => x.id === id);
    if (item) {
      if (item.from !== sid) throw Error('只有原发件会话能撤回这条消息');
      if (item.state === 'cancelled') return { ok: true, messageId: item.id, state: 'cancelled', alreadyCancelled: true };
      if (sending.has(item.id)) throw Error(`消息正在送出，无法撤回；请用 hub session read --id ${short8(item.to)} 核对对方是否收到`);
      if (item.state === 'queued') {
        item.state = 'cancelled'; item.cancelledAt = now(); delete item.text;
        s.watches = s.watches.filter(w => !(w.caller === sid && w.target === item.to));
        save();
        return { ok: true, messageId: item.id, to: item.to, toTitle: item.toTitle, state: 'cancelled', note: '已撤回，对方不会再收到这条消息' };
      }
      if (item.state === 'routed-team') {
        if (!item.teamMessageId || typeof deps.teamInvoke !== 'function') throw Error('这条消息已转组队通道，但缺组队消息编号，无法撤回；用 hub team status 查看');
        const r = await deps.teamInvoke(sid, 'cancel', { messageId: item.teamMessageId });
        item.state = 'cancelled'; item.cancelledAt = now();
        s.watches = s.watches.filter(w => !(w.caller === sid && w.target === item.to));
        save();
        return { ok: true, messageId: item.id, to: item.to, toTitle: item.toTitle, state: 'cancelled', routedVia: 'team', teamMessageId: item.teamMessageId,
          ...(r?.seq ? { teamSeq: r.seq } : {}), ...(r?.cancelledCopies ? { cancelledCopies: r.cancelledCopies } : {}), ...(r?.alreadyCancelled ? { alreadyCancelled: true } : {}),
          note: '已从组队队列撤回，对方不会再收到这条消息' };
      }
      const word = { sent: '已送达', failed: '已判定未送出', expired: '已过期未送出' }[item.state] || item.state;
      throw Error(`消息当前状态为「${word}」，只能撤回还在排队的消息`);
    }
    const note = s.notes.find(x => x.id === id);
    if (note) {
      if (note.from !== sid) throw Error('只有原发件会话能撤回这条留言');
      s.notes = s.notes.filter(x => x !== note);
      try { fs.rmSync(note.rawPath, { force: true }); } catch {}
      save();
      return { ok: true, messageId: note.id, mode: 'note', to: note.to, toTitle: note.toTitle, state: 'cancelled', note: '留言已撤回，不会再随下次叫醒附送' };
    }
    throw Error(`找不到消息 ${id}（只能撤回 24 小时内、你自己发出且还在排队的消息或留言；已随叫醒附送的留言撤不回）`);
  }

  // ---- 读进展 ----
  function sessionRead(args, me) {
    const target = resolveTarget(args.id, null);
    if (target.id === me) throw Error('读自己的进展不需要 hub 命令');
    // 组队成员只能读本队负责人和本队成员（审查 m68 P2-3 / AG P2-2）；负责人和不在队里的会话不受限。
    // 已离队（dismissed）的前队友不算本队成员（AG 窄复审 P2-1：离队后转投别队，原队成员不能再读）；休眠的成员仍在队里，照常可读。
    const mine = deps.teamOfLead?.(me) ? null : deps.teamOfMember?.(me);
    if (mine?.team && target.id !== mine.team.leadSid && !(mine.team.members || []).some(m => m.sid === target.id && m.status !== 'dismissed'))
      throw Error('你是组队成员，只能读本队负责人和本队成员的会话；需要别的会话的情况请向负责人提');
    const n = Math.max(1, Math.min(5, Number(args.tail) || 1));
    const finals = (deps.readFinals?.(target.id) || []).slice(-n).map(f => {
      const text = String(f?.text || '');
      return { at: f?.timestamp || f?.ts || null, text: text.length > 4000 ? '…' + text.slice(-4000) : text };
    });
    const card = (deps.getCards?.() || []).find(c => c.sessionId === target.id);
    return { id: target.id, title: target.title, state: target.state, label: target.label, cwd: target.cwd,
      card: card ? { path: card.cardPath, goal: card.goal || null, done: card.done ?? null, total: card.total ?? null, plain: card.plain || null, stale: !!card.stale } : null,
      replies: finals, note: card ? '' : '这个会话没有在维护进展卡，只给最近回复。' };
  }

  // ---- 等回复 ----
  function addWatch(callerSid, targetId, { fresh = false, baseline } = {}) {
    const s = load();
    s.watches = s.watches.filter(w => !(w.caller === callerSid && w.target === targetId));
    s.watches.push({ caller: callerSid, target: targetId, baseline: fresh ? null : baseline !== undefined ? baseline : deps.lastFinal?.(targetId)?.id || null, at: now() });
    save(); arm();
  }
  // 盯的会话首次被看到离线的时刻，只在内存里（Hub 重启后重新计时）。
  const missingSince = new Map();
  function pollWatches() {
    const s = load();
    let changed = false;
    // 等回复也要有终态（P24）：盯的会话被关 / 被删、或 24 小时没回复，都发一条回报说清，不静默丢掉。
    const stop = (w, title, why) => {
      s.outbox.push({ id: crypto.randomUUID(), at: now(), tries: 0, state: 'queued', from: 'hub', to: w.caller,
        text: `【hub 回报】你盯着的会话「${oneLine(title, 40)}」（${short8(w.target)}）${why}，已停止等它的回复。需要时用 hub session read --id ${short8(w.target)} 看进展，或重新 hub session send … --watch。` });
      s.watches.splice(s.watches.indexOf(w), 1); changed = true;
    };
    for (const w of [...s.watches]) {
      const liveRow = deps.getSession?.(w.target) || null, meta = liveRow || deps.getSessionMetadata?.(w.target) || null;
      const title = (meta || {}).title || short8(w.target);
      if (now() - w.at > WATCH_TTL_MS) { stop(w, title, '24 小时内没有新回复'); continue; }
      if (deps.isAgentTurnActive?.(w.target)) continue;
      const last = deps.lastFinal?.(w.target);
      const key = w.caller + '>' + w.target;
      if (!last?.id || last.id === w.baseline) {
        // 本进程里连续观察到离线满 1 分钟才判定（审查 P1-1）：Hub 重启、会话原地重启 / 换线路的几秒空档不算；
        const pending = s.outbox.some(x => x.to === w.target && (x.state === 'queued' || x.state === 'routed-team'));
        if (liveRow || pending) { missingSince.delete(key); continue; }
        if (!missingSince.has(key)) missingSince.set(key, now());
        if (now() - missingSince.get(key) >= WATCH_GRACE_MS) {
          missingSince.delete(key);
          stop(w, title, meta ? '已关闭（没在运行）连续 1 分钟以上，没等到它的新回复' : '已经不在了（可能被删除），不会再有回复');
        }
        continue;
      }
      missingSince.delete(key);
      const text = String(last.text || '');
      s.outbox.push({ id: crypto.randomUUID(), at: now(), tries: 0, state: 'queued', from: 'hub', to: w.caller,
        text: `【hub 回报】你盯着的会话「${oneLine(title, 40)}」（${short8(w.target)}）回复了${text.length > REPLY_HEAD ? '（前 ' + REPLY_HEAD + ' 字，全文用 hub session read --id ' + short8(w.target) + '）' : ''}：\n\n${text.slice(0, REPLY_HEAD)}` });
      s.watches.splice(s.watches.indexOf(w), 1);
      changed = true;
    }
    if (changed) save();
  }

  // ---- 巡检：排队消息空闲即送、过期与失败告知发送方 ----
  function notifySender(item, why) {
    if (!item.from || item.from === 'hub') return;
    load().outbox.push({ id: crypto.randomUUID(), at: now(), tries: 0, state: 'queued', from: 'hub', to: item.from,
      text: `【hub 回报】你发给「${oneLine(item.toTitle || short8(item.to), 40)}」（${short8(item.to)}）的消息没有送达：${why}。需要的话重新 hub session send。` });
  }
  // 后台作业仅能由本机正常会话发起。投递必须走原会话的提交回执，不能按标题猜收件人。
  const jobs = require('./managed-jobs').createManagedJobs({
    dataDir, now, arm, logger, deliver: deliverExact,
    note: (id, text, job) => addNote({ sid: 'hub', me: { id: 'hub', title: '后台作业' }, target: { id }, message: text,
      summary: '本机作业执行成功 · ' + job.title.slice(0, 38) + ' · ' + short8(job.id) }),
    target(id) {
      const live = deps.getSession?.(id);
      const meta = live || deps.getSessionMetadata?.(id);
      if (!meta) return 'stopped';
      if (live?.status === 'suspending') return 'wait';
      if (!manageable(meta) || meta.visitorAccess || meta.codeagentRemote || meta.purpose === 'teammate-visitor'
          || ['user-close', 'user-suspend', 'user-delete', 'user-bulk-idle', 'bulk-idle', 'memory-release'].includes(meta.suspendReason)) return 'stopped';
      if (live && (live.status === 'running' || live.needsUserInput || live.attentionState === 'needs-input'
          || deps.isAgentTurnActive?.(id))) return 'wait';
      return 'ready';
    },
  });
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      if (jobs.active()) await jobs.poll();
      if (!messagesActive()) { if (!jobs.active()) disarm(); return; }
      pollWatches();
      const s = load();
      for (const item of s.outbox.filter(x => x.state === 'queued')) {
        if (sending.has(item.id)) continue;
        if (now() - item.at > (item.ttlMs || QUEUE_TTL_MS)) { item.state = 'expired'; notifySender(item, '排队超过 24 小时对方一直在忙'); continue; }
        let row;
        try { row = resolveTarget(item.to, null); } catch (error) { item.state = 'failed'; item.error = error.message; notifySender(item, '对方会话已不在或不收消息'); continue; }
        if (row.open && busy(row)) continue;
        sending.add(item.id);
        // 附留言只给会话之间的叫醒；Hub 自己发的（回报、队友回复）原样送。
        try { await deliverNow(row, item.text, '', { attach: !!item.from && item.from !== 'hub' }); item.state = 'sent'; item.sentAt = now(); }
        catch (error) {
          item.tries += 1; item.error = error.message;
          if (item.tries >= MAX_TRIES) { item.state = 'failed'; notifySender(item, error.message); }
        } finally { sending.delete(item.id); }
      }
      trim();
      save();
      if (!active()) disarm();
    } catch (error) { logger.warn?.('[hub-cli] 巡检失败', error.message); }
    finally { ticking = false; }
  }
  function trim() {
    trimNotes();
    const s = load(), t = now();
    s.outbox = s.outbox.filter(x => x.state === 'queued' || t - (x.sentAt || x.at) < (x.state === 'routed-team' ? QUEUE_TTL_MS : HOUR)).slice(-500);
    for (const [k, v] of Object.entries(s.ops)) if (t - v.at > OP_TTL_MS) delete s.ops[k];
    for (const [k, v] of Object.entries(s.creates)) { const left = v.filter(x => t - x < HOUR); if (left.length) s.creates[k] = left; else delete s.creates[k]; }
  }
  function active() { return jobs.active() || messagesActive(); }
  function messagesActive() { const s = load(); return s.outbox.some(x => x.state === 'queued') || s.watches.length > 0; }
  function arm() { if (!timer && tickMs > 0) timer = setTimer(() => { void tick(); }, tickMs); }
  function disarm() { if (timer) { clearTimer(timer); timer = null; } }

  // 关会话（core/hub-cli/close.js）：目标解析与列会话同一份名单；忙闲判断与发话同一口径。
  const closer = createCloser({ dataDir, now, deps: {
    getSession: id => deps.getSession?.(id), getSessionMetadata: id => deps.getSessionMetadata?.(id),
    teamOfLead: id => deps.teamOfLead?.(id) || null, teamOfMember: id => deps.teamOfMember?.(id) || null,
    movedOut: id => { try { return !!teamSvc()?.movedOut?.(id); } catch { return false; } },
    everInTree: id => { try { return !!teamSvc()?.everInTree?.(id); } catch { return false; } },
    teamInvoke: (...a) => deps.teamInvoke(...a), closeSession: deps.closeSession,
    supportsRecoverable: deps.supportsRecoverable, isInternal: s => directory.SPECIAL.has(s?.purpose) || !!s?.meetingId || unattended(s || {}),
    busy: id => { const r = rows().find(x => x.id === id); return r ? busy(r) : !!deps.isAgentTurnActive?.(id); } },
    resolveTarget: ref => resolveTarget(ref, null), lineage: () => load().lineage, outbox: () => load().outbox, limits, gitDirty: deps.gitDirty });

  // ---- hub tree（多级负责人树）----
  // 挂接 / 移到顶层 / 新建负责人统筹所选 / 看整棵树。实现都在组队服务（main/team/service.js），这里只管身份和权限：
  // 只能动自己子树里的会话（自己的下级和下级的下级）；成环、超过 3 级由组队服务按树拒绝。
  const TreeState = require('../team-tree-state');
  const treeLabel = s => TreeState.LABELS[s] || s;
  function treeService() {
    const t = teamSvc();
    if (typeof t?.attachSessions !== 'function') throw Error('这个 Hub 没有接入负责人树（组队服务未启用）');
    return t;
  }
  function resolveIds(raw) {
    const out = [], bad = [];
    for (const ref of String(raw || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 20)) {
      try { out.push(resolveTarget(ref, null).id); } catch (error) { bad.push({ sid: ref, reason: error.message }); }
    }
    return { ids: [...new Set(out)], bad };
  }
  const outOfScope = '不在你的子树里（只能动你自己的下级和下级的下级）';
  // 执行那一刻的权限：按调用方此刻的子树判断，组队服务在真正挂接每个会话前调用。
  const allowNow = sid => (id, opts = {}) => {
    try {
      if (treeService().treeOf().subtree(sid).has(id)) return true;
      return { ok: false, code: 'scope', reason: opts.forParent ? `上级 ${short8(id)} ${outOfScope}` : outOfScope };
    } catch { return false; }
  };
  function scopeSplit(sid, ids, selfReason) {
    const mine = treeService().treeOf().subtree(sid), allowed = [], denied = [];
    for (const id of ids) {
      if (id === sid) denied.push({ sid: id, reason: selfReason, code: 'self' });
      else if (mine.has(id)) allowed.push(id);
      else denied.push({ sid: id, reason: outOfScope, code: 'scope' });
    }
    return { mine, allowed, denied };
  }
  function treeAttach(sid, args) {
    const t = treeService();
    const pRes = resolveIds(args.parent), parent = pRes.ids[0];
    if (!parent) throw Error(args.parent && pRes.bad[0]?.reason ? pRes.bad[0].reason : '用法：hub tree attach --parent <上级编号> --sessions a,b');
    const { ids, bad } = resolveIds(args.sessions);
    if (!ids.length && !bad.length) throw Error('用法：hub tree attach --parent <上级编号> --sessions a,b');
    const { mine, allowed, denied } = scopeSplit(sid, ids, '不能挪动你自己');
    if (!mine.has(parent)) throw Error(`上级 ${short8(parent)} ${outOfScope}`);
    if (!allowed.length) return { ok: false, parentSid: parent, attached: [], moved: [], rejected: bad.concat(denied), warnings: [], woken: [], noted: [], wokenCount: 0, notedCount: 0 };
    const check = allowNow(sid);
    const r = t.attachSessions({ parentSid: parent, sids: allowed, by: 'cli', allow: id => (id === sid ? { ok: false, code: 'self', reason: '不能挪动你自己' } : check(id)) });
    return { ...r, rejected: bad.concat(denied, r.rejected || []) };
  }
  function treeDetach(sid, args) {
    const t = treeService();
    const dRes = resolveIds(args.id), id = dRes.ids[0];
    if (!id) throw Error(args.id && dRes.bad[0]?.reason ? dRes.bad[0].reason : '用法：hub tree detach --id <会话编号>');
    if (id === sid) throw Error('不能把自己移到顶层；请你的上级或用户在侧栏来移');
    if (!t.treeOf().subtree(sid).has(id)) throw Error(`会话 ${short8(id)} ${outOfScope}`);
    return t.detachSession({ sid: id });
  }
  async function treeNewParent(sid, args) {
    // 只读成员不能新建负责人（新负责人可写、能再招人），与 session new 同口径。
    if (deps.teamOfMember?.(sid)?.member?.access === 'read') throw Error('只读成员不能新建负责人；需要人手请向负责人提（hub team send --to lead）');
    const t = treeService();
    const goal = String(args.goal || '').trim();
    if (!String(args.title || '').trim() || !goal) throw Error('用法：hub tree new-parent --title 标题 --goal-file 目标.md（或 --goal "…"）--sessions a,b [--parent 上级]');
    const { ids, bad } = resolveIds(args.sessions);
    const { mine, allowed, denied } = scopeSplit(sid, ids, '不能把你自己交给新负责人');
    if (!allowed.length) throw Error(`没有可统筹的会话：${bad.concat(denied).map(x => `${short8(x.sid)} ${x.reason}`).join('；') || '请写 --sessions'}`);
    // 新负责人挂在哪：写了 --parent 用它；没写时默认挂在调用方下面（成为你的中层）。
    const pRes = args.parent ? resolveIds(args.parent) : null;
    const parentSid = pRes ? pRes.ids[0] : sid;
    if (args.parent && !parentSid) throw Error(pRes.bad[0]?.reason || `找不到上级「${args.parent}」`);
    if (!mine.has(parentSid)) throw Error(`上级 ${short8(parentSid)} ${outOfScope}`);
    // 新建会话算调用方每小时名额（与 session new 同一口径）；层数在组队服务里按树预检。
    const { createsPerHour } = limits(), recent = recentCreates(sid);
    if (recent.length >= createsPerHour) throw Error(`防繁殖：每个会话每小时最多建 ${createsPerHour} 个，约 ${Math.ceil((HOUR - (now() - Math.min(...recent))) / 60000)} 分钟后再建`);
    const at = now();
    load().creates[sid] = [...recent, at]; save();
    try {
      const r = await t.createParent({ title: args.title, goal, sids: allowed, kind: 'codeagent', parentSid, by: 'cli', allow: allowNow(sid), ...(args.cwd ? { cwd: args.cwd } : {}) });
      if (!r?.ok || !r.sessionId) release(sid, at);
      else { load().lineage[r.sessionId] = { parent: sid, depth: depthOf(r.sessionId), at: now(), via: 'tree' }; save(); }
      return { ...r, rejected: bad.concat(denied, r?.rejected || []) };
    } catch (error) { release(sid, at); throw error; }
  }
  function treeShow(sid, args) {
    const t = treeService();
    const root = args.id ? resolveIds(args.id).ids[0] : null;
    if (args.id && !root) throw Error(`找不到会话「${args.id}」`);
    const nodes = t.teamTree(root ? { rootSid: root } : {});
    const ago = at => { if (!at) return '无动静'; const m = Math.max(0, Math.floor((now() - at) / 60000)); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`; };
    const badge = n => { const b = TreeState.badgeText(n.rollup); return b ? `［${b}］` : ''; };
    const base = nodes.length ? Math.min(...nodes.map(n => n.depth)) : 1;
    const lines = nodes.map(n => `${'  '.repeat(Math.max(0, n.depth - base))}${n.isLead ? '▸' : '·'} [${treeLabel(n.state5)}] ${n.title}（${short8(n.sid)}${n.memberId ? ' ' + n.memberId : ''}）${badge(n)} · ${n.oneLine} · ${ago(n.lastActivityAt)}`);
    return { ok: true, count: nodes.length, text: lines.join('\n') || '（没有负责人树：还没有会话挂在任何负责人下面）', nodes };
  }
  // 接管简报的进展部分（与 hub session read 同源，只读）：进展卡白话块与「当前位置」两段、最近 3 条回复。
  // 白话块标题现在写「给用户看」，旧卡写「给某某看」的也认（只认「给…看」这一种二级标题）。
  const FOR_YOU_RE = /^#{2,3}\s*给\S{1,4}看\s*$/;
  const STATUS_RE = /^#{2,3}\s*当前(位置|步骤|状态)\s*$/;
  function cardSection(text, re) {
    const lines = String(text || '').split(/\r?\n/);
    const i = lines.findIndex(l => re.test(l.trim()));
    if (i < 0) return '';
    const out = [];
    for (const l of lines.slice(i + 1)) { if (/^#{1,3}\s/.test(l.trim())) break; out.push(l); }
    return out.join('\n').trim();
  }
  function briefOf(sid) {
    const card = (deps.getCards?.() || []).find(c => c.sessionId === sid);
    let forYou = '', status = '', cardUpdatedAt = null;
    if (card?.cardPath) {
      try {
        const text = fs.readFileSync(card.cardPath, 'utf8');
        forYou = cardSection(text, FOR_YOU_RE);
        status = cardSection(text, STATUS_RE);
        cardUpdatedAt = fs.statSync(card.cardPath).mtimeMs;
      } catch {}
    }
    const finals = (deps.readFinals?.(sid) || []).filter(f => String(f?.text || '').trim()).slice(-3);
    const toMs = v => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) && n > 0 ? n : null; };
    const times = finals.map(f => toMs(f?.timestamp ?? f?.ts ?? f?.at)).filter(Boolean);
    return {
      forYou, status, ...(cardUpdatedAt ? { cardUpdatedAt } : {}), ...(card?.plain?.status ? { cardStatus: card.plain.status } : {}),
      replies: finals.map(f => String(f.text)), ...(times.length ? { lastReplyAt: Math.max(...times) } : {}),
      task: load().lineage[sid]?.task || '',
    };
  }
  try { teamSvc()?.setBriefer?.(briefOf); } catch (error) { logger.warn?.('[hub-cli] tree briefer', error.message); }

  let codingPeer;
  async function invoke(sid, action, args = {}, skillCard) {
    switch (action) {
      case 'peer': {
        if (!require('../coding-model-policy').enabled()) throw Error('未知动作');
        caller(sid, true);
        if (deps.teamOfMember?.(sid)) throw Error('小队成员请向负责人申请独立复核。');
        if (args.sub === 'run') forwardGuard(sid);
        if (!codingPeer) codingPeer = require('./coding-peer').createPeer({ dataDir, now, getSession: id => deps.getSession(id) });
        return codingPeer.invoke(sid, args);
      }
      case 'board': {
        if (!require('../coding-model-policy').enabled()) throw Error('未知动作');
        caller(sid, true);
        const live = deps.getSession(sid);
        if (live.visitorAccess || live.codeagentRemote || live.purpose || ['closed', 'dormant', 'suspending'].includes(live.status))
          throw Error('请在本机已打开的普通团队会话中查看黑板');
        const team = teamSvc();
        if (!team?.readBoard) throw Error('团队黑板服务未启动');
        return team.readBoard(sid, args, deps.getCards);
      }
      // 负责人树：hub tree show / attach / detach / new-parent（只动自己子树）。
      case 'wake-me':
      case 'job': {
        const me = caller(sid);
        const live = deps.getSession(sid);
        if (live.visitorAccess || live.codeagentRemote || ['closed', 'dormant', 'suspending'].includes(live.status))
          throw Error('后台任务仅限本机正在使用的会话');
        if (action === 'job' && args.sub === 'run' || action === 'wake-me' && !args.sub) forwardGuard(sid);
        if (action === 'job' && args.sub === 'run') {
          const member = deps.teamOfMember?.(sid)?.member;
          if (member?.access === 'read' || live.readOnly || live.memberReadOnly || live.codexSandbox === 'read-only' || live.permissionMode === 'plan')
            throw Error('只读会话不能启动后台作业');
          if (live.workspaceGuard || live.codexSandbox === 'workspace-write')
            throw Error('此会话受工作目录限制，请在会话内执行');
          if (live.permissionMode && live.permissionMode !== 'bypassPermissions')
            throw Error('当前权限需要逐项确认，请在会话内执行');
          if (member) {
            if (/[&|<>^%\r\n]/.test(args.cmd)) throw Error('组队作业只支持单条命令，请直接执行工作区内的脚本');
            if (process.platform === 'win32' && /^[\\/]{2}/.test(args.cwd || me.cwd)) throw Error('作业目录必须在本机');
            if (!me.cwd) throw Error('无法确认成员的工作目录');
            const cwd = fs.realpathSync(args.cwd || me.cwd);
            const relative = path.relative(fs.realpathSync(me.cwd), cwd);
            if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
              throw Error('后台作业不能超出成员工作目录');
            const verdict = await deps.checkJobCommand?.({ sessionId: sid, toolName: 'Bash', toolInput: { command: args.cmd }, cwd });
            if (verdict?.decision !== 'allow' || verdict.error) throw Error(verdict?.reason || '无法核实组队成员权限，未启动作业');
            args = { ...args, cwd };
          }
        }
        return jobs.invoke(sid, action, args, me.cwd);
      }
      case 'tree-show': caller(sid); return treeShow(sid, args);
      case 'tree-attach': caller(sid); forwardGuard(sid); return treeAttach(sid, args);
      case 'tree-detach': caller(sid); forwardGuard(sid); return treeDetach(sid, args);
      case 'tree-new-parent': caller(sid); forwardGuard(sid); return treeNewParent(sid, args);
      case 'sessions': caller(sid); return sessions(args, sid);
      case 'accounts': caller(sid); return accounts();
      case 'models': caller(sid); return accounts();
      case 'session-new': forwardGuard(sid); return sessionNew(sid, args);
      case 'session-send': {
        forwardGuard(sid);
        // 回执带 Hub 实际收到的字数（未裁剪），发送端（scripts/hub.js）拿它和原文核对有没有被截断。
        const r = await sessionSend(sid, args);
        return r && typeof r === 'object' ? { ...r, receivedChars: String(args.message || '').length } : r;
      }
      case 'session-read': caller(sid); return sessionRead(args, sid);
      // 团队 tab v2：队友通讯录与跨机发问（core/teammates/service.js）。
      case 'mates': caller(sid); return mates().directory();
      case 'mate-ask': case 'mate-tell': {
        const me = caller(sid);
        const rawText = String(args.text || '');
        const text = rawText.trim();
        if (!text || text.length > TEXT_MAX) throw Error(`内容为空或超过 ${TEXT_MAX} 字`);
        const r = await once(args.operationKey, () => mates().send({ fromSessionId: sid, fromTitle: me.title, to: args.to, avatar: args.avatar || '', text, type: action === 'mate-tell' ? 'tell' : 'ask' }), sid, action);
        return r && typeof r === 'object' ? { ...r, receivedChars: rawText.length } : r;
      }
      case 'mate-status': caller(sid); return mates().status({ fromSessionId: sid, mid: args.mid || '' });
      case 'session-cancel': return sessionCancel(sid, args);
      // 防成环锁：关会话是「替别人动手」——队友回复触发的回合里，外来内容不能借它关掉本机会话，所以进锁。
      // 撤回只撤自己发出、还在排队的消息（只会让事情变少，正好用来止住误发），close-log 只读自己的审计日志，都不进锁。
      case 'session-close': caller(sid); forwardGuard(sid); return closer.close(sid, args);
      case 'session-close-log': caller(sid); return closer.log({ ...args, by: sid });
      case 'skill-find':
      case 'skill-install': {
        // 第四个参数只由本进程的原生卡片传入。模型参数和命令行都不能提供审批回调。
        const { installRestricted, cardCanAsk } = require('../skill-plaza/guide');
        const restricted = () => {
          const s = deps.getSession(sid), member = deps.teamOfMember?.(sid)?.member;
          return installRestricted(s, member)
            && !(typeof skillCard?.confirmInstall === 'function' && cardCanAsk(s, member));
        };
        const check = () => {
          skillCard?.check();
          toolCaller(sid);
          const s = deps.getSession(sid);
          if (action === 'skill-install') {
            forwardGuard(sid);
            if (restricted()) throw Error('组队成员、只读或工作目录受限制的会话不能安装全局技能，请在技能页安装');
          }
          return directory.baseKind(s.kind);
        };
        const kind = check();
        const plaza = deps.skillPlaza?.();
        if (!plaza) throw Error('技能市场尚未准备好，请稍后再试');
        return require('../skill-plaza/agent').invoke(plaza, {
          sid, kind, action, args, check, restricted, confirmInstall: skillCard?.confirmInstall,
        });
      }
      case 'hub-tool': {
        const me = toolCaller(sid);
        if (typeof deps.hubTool !== 'function') throw Error('这台 Hub 没有 Hub 小工具');
        return deps.hubTool(me.id, args.tool, args.arguments || {});
      }
      default: throw Error('未知动作；可用：job / wake-me / hub-tool / sessions / accounts / models / session-new / session-send / session-read / session-cancel / session-close / session-close-log / tree-show / tree-attach / tree-detach / tree-new-parent / mates / mate-ask / mate-tell / mate-status');
    }
  }
  // 防成环（审核第二轮⑦）：由队友回复触发、还没结束的那一回合，不能把内容转给本机别的会话（否则换个会话就能绕过「不能再问队友」）。
  function forwardGuard(sid) {
    let locked = false;
    try { locked = !!deps.teammates?.()?.isLocked?.(sid); } catch { locked = false; }
    if (locked) throw Error('这一回合是由队友的回复或状态通知触发的，不能把内容转给别的会话；需要用户本人发话后再操作');
  }
  function mates() {
    const svc = deps.teammates?.();
    if (!svc) throw Error('团队功能没有启动（仅公司版可用）');
    return svc;
  }
  // 团队 tab v2：把队友回复送进发问会话。对方正忙就排队（这一轮结束再送，不打断），没打开的先恢复；排队有效期 7 天。
  // noQueue：调用方自己持久重试（团队 tab v2 的送达队列），这里只做「现在能写进去就写」，忙返回 busy、会话不在返回 gone。
  // noQueue + submissionId（稳定提交编号）：只有回执确认这一条真进了会话才回 sent；未确认、卡在确认回 unconfirmed，
  // 调用方保留待送、过一会儿用同一编号再来核对，已确认就不再写第二遍（审核第二轮⑤）。会话按完整编号查持久元数据，查不到才算 gone（审核第二轮新阻断）。
  async function deliver({ sessionId, text, noQueue = false, submissionId = '', attempted = false, beforeWrite = null }) {
    if (noQueue) return deliverExact({ sessionId, text, submissionId, attempted, beforeWrite });
    let row;
    try { row = resolveTarget(sessionId, null); } catch (error) { return { ok: false, state: 'gone', error: error.message }; }
    if (row.open && busy(row)) {
      const s = load();
      s.outbox.push({ id: crypto.randomUUID(), at: now(), tries: 0, state: 'queued', from: 'hub', to: row.id, toTitle: row.title, text, ttlMs: 7 * 24 * HOUR });
      save(); arm();
      return { ok: true, state: 'queued' };
    }
    try { await deliverNow(row, text, '', { attach: false }); return { ok: true, state: 'sent' }; }
    catch (error) {
      const s = load();
      s.outbox.push({ id: crypto.randomUUID(), at: now(), tries: 1, state: 'queued', from: 'hub', to: row.id, toTitle: row.title, text, ttlMs: 7 * 24 * HOUR, error: error.message });
      save(); arm();
      return { ok: true, state: 'queued' };
    }
  }
  // 与会话消息共用留言记录。重新打开原会话时在状态行展示，不发模型请求。
  function showJobNotes(id) {
    if (!id || !deps.showJobNote) return;
    const notes = load().notes.filter(n => n.from === 'hub' && n.to === id && now() - n.at < NOTE_TTL_MS);
    if (!notes.length) return;
    for (const n of notes) deps.showJobNote(id, n.summary);
    consumeNotes(notes.map(n => n.id));
  }
  function start() { jobs.start(); if (active()) arm(); }
  function stop() { disarm(); codingPeer?.stop(); codingPeer = null; }

  function stopSession(sid) {
    codingPeer?.stopSession(sid);
    return jobs.stopSession(sid);
  }
  return { invoke, deliver, start, stop, tick, showJobNotes, stopSession, _state: () => load() };
}

module.exports = { createHubCliService, tagMessage, senderTag, sendMode, projectRootOf, DEFAULTS, NO_FRONT };
