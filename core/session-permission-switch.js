'use strict';
// 会话进行中切换权限档（输入框下方「权限」选择框，2026-12-07）。主进程（核对、下发）和输入框（画菜单）共用这一张判断。
// 原则：哪个后端能真切就真切；切不了的灰掉并写一句人话原因；绝不「显示切了、实际没切」。
//   live-claude  Claude 结构化 / 卡片（stream-json）：引擎的 set_permission_mode 控制帧，引擎回执后才算切成，当场生效；
//   live-serve   CodeAgent 卡片（serve）：权限档随每条消息的 permission_mode 发给 serve，下一条消息起生效；
//   live-acp     ACP 卡片一族（opencode 等，core/acp-cli-families.js）的卡片：Hub 改代答方式 + CLI 确认会话模式，当场生效；
//   restart      终端（PTY）会话：CLI 只认启动参数，按新档「休眠 → 按原会话恢复」冷重启（几秒，聊天记录接着用）；
//   unsupported  其余（Codex 原生、DSH / Hermes 卡片等）：说明原因，请新建会话。
// 受守卫约束的会话（组队成员、群聊成员、队友来访、PPT 页、助理等专用会话、自动运行、旁观）一律不提供切换：
// 它们的权限档由守卫和后台流程决定（成员和后台会话改成要确认会卡住没人点；来访只读必须保持只读），界面和主进程两头都拦。
const modes = require('./permission-modes');

const PPT_FEATURES = new Set(['ppt', 'pptMake', 'pptImgtext']);
// 助理等专用会话：沿用 core/codeagent-run-mode.js 的 EXCLUDED_PURPOSES，再加来访与扩展投研。
// community-crew-task：只读同事委托（plan + 工作目录守卫，绝不回落 bypass）；hub-orchestrator：Hub 总控后台会话。
const GUARDED_PURPOSES = new Set([...require('./codeagent-run-mode').EXCLUDED_PURPOSES, 'teammate-visitor', 'xresearch-research',
  'community-crew-task', 'hub-orchestrator']);

// 返回不能切换的原因；空串表示不受守卫约束。isMember：主进程传组队成员的判断（会话 id 也算），界面传 team-ui 的判断。
function guardReason(session, { isMember = null } = {}) {
  if (!session) return '会话不存在或已经关闭。';
  if (session.purpose === 'teammate-visitor' || session.visitorAccess) return '队友来访会话的权限由来访设置决定，不能在这里改。';
  // 群聊成员先认：E7 起它们也算 isMember（挂成员守卫），说明文字仍按群聊写。
  if (session.meetingId && !(session.hubTeamMember === true || session.memberGuard === true || session.teamId || session.teamRole)) {
    return '群聊成员的权限由群聊统一管理，不能在这里改。';
  }
  if (session.hubTeamMember === true || session.memberGuard === true || session.teamId || session.teamRole
      || (typeof isMember === 'function' && isMember(session))) {
    return '组队成员的权限由组队守卫管着，不能在这里改；要调整请找负责人。';
  }
  if (session.meetingId) return '群聊成员的权限由群聊统一管理，不能在这里改。';
  if (PPT_FEATURES.has(session.featureAgent) || session.pptGuard) return 'PPT 页的会话由 PPT 守卫管着，不能在这里改。';
  if (session.purpose && GUARDED_PURPOSES.has(session.purpose)) return '这个专用会话的权限由它所属的功能决定，不能在这里改。';
  if (session.autonomous === true) return '自动运行的会话没人确认，权限固定，不能在这里改。';
  if (session.nativeSharedControl?.role === 'viewer') return '你在旁观这个会话，不能改它的权限。';
  if (session.readOnly) return '只读会话不能改权限。';
  return '';
}

function baseKind(session) { return modes.baseKind(session?.kind); }

// E7（2026-12-11）：群聊不再有只读的讨论群。旧讨论群成员的会话记录里可能还留着 memberReadOnly（休眠、没唤醒过的），
// 一律不当只读显示、不按只读挡权限条；界面副本里的残留标记收到整份会话资料时撤掉（复审 P1-2）。
function readOnlyMember() { return false; }
// 界面里的会话副本：只带部分字段的更新（没有 kind）不动它；整份资料到了就撤掉残留的只读标记。返回是否改了。
function syncReadOnlyFlag(local, incoming) {
  if (!local || !incoming || !incoming.kind) return false;
  if (!('memberReadOnly' in local)) return false;
  delete local.memberReadOnly;
  return true;
}

// 会话此刻实际生效的档：结构化 Claude 以引擎回报为准，其余以会话记录（启动档或上次切换后的档）为准；没记过 = 完全放开（主进程缺省）。
function currentMode(session) {
  // 只读来访：命令行强制 plan（与 visitor-guard.visitorReadonly 同口径），旧记录里没写也照实显示。
  if (session?.purpose === 'teammate-visitor' && session?.visitorAccess !== 'full') return 'plan';
  const engine = session?.runtimeBackend === 'claude-stream-json' ? session?.nativeRuntime?.permissionMode : null;
  return engine || session?.permissionMode || modes.DEFAULT_MODE;
}

const CODEAGENT_TERMINAL_REASON = 'CodeAgent 终端会话续接后仍按开会话时的权限执行，要换权限请新建会话（卡片方式可以当场切换）。';

// Claude 引擎只在「启动时就带着完全放行，或带着允许放开的参数」的进程里接受当场切到完全放行；
// 否则回「Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions」
// （2026-12-10 用户一键反馈，Claude Code 2.1.319）。这类进程切到完全放行改走按新档冷重启（休眠 → 按原会话恢复）。
function launchAllowsBypass(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  // 同一参数给了多次以最后一次为准；认 --permission-mode=值 的写法（审查 C3 P2-2）。
  let mode = '';
  list.forEach((arg, i) => {
    if (arg === '--permission-mode') mode = list[i + 1] || '';
    else if (arg.startsWith('--permission-mode=')) mode = arg.slice('--permission-mode='.length);
  });
  return mode === 'bypassPermissions' || list.includes('--dangerously-skip-permissions') || list.includes('--allow-dangerously-skip-permissions');
}
function engineRefusedBypass(error) { return /dangerously-skip-permissions/i.test(String(error?.message || error || '')); }
// 运行态没记（旧运行态、还没连上）按不能当场放开处理：重启一定切得成。
function bypassNeedsRestart(session) { return session?.nativeRuntime?.bypassAvailable !== true; }

// 这个会话走哪条切换路径。nativeClaude / serve：主进程传「引擎连接在不在」，界面不传（按会话字段推断）。mode：要切到的档。
function routeFor(session, { nativeClaude, serve, acpCard, mode } = {}) {
  const kind = baseKind(session);
  if (!modes.supportsSwitch(kind)) return { route: 'unsupported', reason: '这个工具没有可切换的权限档。' };
  if (session.runtimeBackend === 'claude-stream-json') {
    if (nativeClaude === false) return { route: 'unsupported', reason: 'Claude 引擎连接还没就绪，稍后再试。' };
    if (mode === 'bypassPermissions' && bypassNeedsRestart(session)) return { route: 'restart' };
    return { route: 'live-claude' };
  }
  if (kind === 'codeagent' && session.codeagentRemote) return { route: 'unsupported', reason: '远程 CodeAgent 会话暂不支持中途换权限档，请新建会话。' };
  if (kind === 'codeagent' && (session.codeagentRunMode === 'serve' || session.acpProfileId === 'codeagent-serve')) {
    if (serve === false) return { route: 'unsupported', reason: 'CodeAgent 卡片连接还没就绪，稍后再试。' };
    return { route: 'live-serve' };
  }
  // CodeAgent 终端：CLI 续接旧会话时沿用开会话时的权限（底栏显示新档、实际仍按旧档执行，绿区 r4 实测 b3），
  // 按新档重启续接不能真正生效：不提供中途换档，改为「用新权限新建会话」（同一工作目录、同一账号）。
  if (kind === 'codeagent' && !session.runtimeBackend) return { route: 'new-session', reason: CODEAGENT_TERMINAL_REASON };
  // ACP 卡片一族（opencode 等）：卡片侧当场切；终端侧（有 cliRuntime 的 provider CLI 终端）按新档冷重启，CLI 按新档的配置启动。
  // 旧版千问（Token Plan 老路的终端会话类 / 原生卡片）没有按档启动参数：不开放换档（审查 P1-4）。新 Qwen 会话的编号前缀是 qwen:。
  if (kind === 'qwen' && !String(session.acpProfileId || '').startsWith('qwen:')) return { route: 'unsupported', reason: '这是旧版千问会话，中途换不了权限档；请新建一个 Qwen Code 会话。' };
  if (kind === 'glm' && !String(session.acpProfileId || '').startsWith('zcode:')) return { route: 'unsupported', reason: '这个 ZCode 会话中途换不了权限档；请新建一个 ZCode 会话。' };
  // ZCode 终端（启动中心终端方式、群聊成员、卡片切过去的终端）启动时进不了「只读」：不按这一档重启（重启会被拒、会话停下），回卡片再切。
  if (kind === 'glm' && mode && modes.terminalBlockedReason(kind, mode) && !(session.runtimeBackend === 'acp' && !session.cliRuntime)) {
    return { route: 'unsupported', reason: modes.terminalBlockedReason(kind, mode) };
  }
  if (session.runtimeBackend === 'acp' && require('./acp-cli-families').isAcpCliKind(kind)) {
    if (session.cliRuntime) return { route: 'restart' };
    if (acpCard === false) return { route: 'unsupported', reason: '卡片连接还没就绪，稍后再试。' };
    if (session.nativeRuntime?.connection === 'connecting') return { route: 'unsupported', reason: '卡片还在启动，连上后再切权限。' };
    return { route: 'live-acp' };
  }
  // （core/dsh-card-host.js hostPermissionKey），对话历史目录建会话时定下、换档不变：按新档冷重启（休眠 → 按原会话恢复到新档的宿主）。
  if (kind === 'deepseek-acp' && session.runtimeBackend === 'acp') {
    if (session.nativeRuntime?.connection === 'connecting') return { route: 'unsupported', reason: '卡片还在启动，连上后再切权限。' };
    return { route: 'restart' };
  }
  if (session.runtimeBackend === 'codex-app-server') return { route: 'unsupported', reason: 'Codex 原生会话的审批与沙箱在建会话时定死，中途换不了；请新建一个会话。' };
  if (session.runtimeBackend) return { route: 'unsupported', reason: '卡片方式的这个工具中途换不了权限档；请新建一个会话，或改用终端方式。' };
  return { route: 'restart' };
}

// 下拉菜单数据：五档全列，不支持的灰掉带原因；受守卫约束的整体灰掉。
function menuFor(session, { isMember = null } = {}) {
  const guard = guardReason(session, { isMember });
  const route = guard ? { route: 'guarded', reason: guard } : routeFor(session);
  const kind = baseKind(session);
  const current = currentMode(session);
  const supported = modes.modesFor(kind);
  const options = modes.ORDER.map(id => {
    const blocked = kind === 'glm' && routeFor(session, { mode: id }).route === 'unsupported' ? modes.terminalBlockedReason(kind, id) : '';
    const ok = supported.includes(id) && !blocked;
    return { id, label: modes.MODES[id].label + (id === 'bypassPermissions' ? '（bypass）' : ''),
      desc: ok ? modes.describe(kind, id) : blocked || modes.unsupportedReason(kind, id), supported: ok, current: id === current };
  });
  const note = route.route === 'live-claude' ? '选了当场生效（AI 正在回答时要等这轮结束再切）。'
      + (bypassNeedsRestart(session) ? '切到「完全放行」要按新档重启这个会话，几秒钟，聊天记录接着用。' : '')
    : route.route === 'live-acp' ? '选了当场生效（AI 正在回答时要等这轮结束再切）。'
    : route.route === 'live-serve' ? '选了从下一条消息起生效。'
      : route.route === 'restart' ? (kind === 'deepseek-acp' && session.runtimeBackend === 'acp'
        ? 'DSH 卡片的权限跟着后台进程走：选了会按新档重启这个会话，几秒钟，聊天记录接着用。'
        : '终端里的 AI 只认启动参数：选了会按新档重启这个会话，几秒钟，聊天记录接着用。')
        : route.route === 'new-session' ? route.reason + '点下面的档位，可用新权限新建一个会话（同一工作目录、同一账号，原会话保留）。'
          : route.reason || '';
  // enabled：能在这个会话里换档；newSession：不能换档、但可以用所选档新建一个同设置的会话。
  return { current, currentLabel: modes.MODES[current]?.label || current, route: route.route,
    enabled: !['guarded', 'unsupported', 'new-session'].includes(route.route), newSession: route.route === 'new-session',
    reason: route.reason || '', note, options };
}

// 「正在回答」：只认真正在跑的证据——hook 记下的当前回合、当前生效的运行态在连接中 / 在跑 / 等确认、或有后台任务。
// 连接没起（懒启动 unstarted）、断开（交接到终端的结构化 Claude 固定是 disconnected、DSH / opencode 断连）都不算忙：
const IDLE_RUNTIME_STATES = new Set(['idle', 'completed', 'interrupted', 'failed']);
function turnBusy(session, { turnActive = false } = {}) {
  if (turnActive) return true;
  if (!session) return false;
  // 卡片会话（结构化 Claude、ACP 卡片）看 nativeRuntime；终端会话看 cliRuntime（复审 r2 P2-2：ACP 卡片原来读的是恒空的 cliRuntime）。
  const card = session.runtimeBackend === 'claude-stream-json' || (session.runtimeBackend === 'acp' && !session.cliRuntime);
  const runtime = card ? session.nativeRuntime : session.cliRuntime;
  if (!runtime) return false;
  if (runtime.connection === 'connecting') return true;
  if (runtime.state && !IDLE_RUNTIME_STATES.has(runtime.state)) return true;
  return !!(runtime.backgroundTasks?.length || runtime.backgroundActivities?.length);
}

// 主进程核对：白名单 + 守卫 + 路径。返回 { ok, mode, route } 或 { ok:false, message }。
function checkRequest(session, mode, { isMember = null, nativeClaude, serve, acpCard } = {}) {
  const guard = guardReason(session, { isMember });
  if (guard) return { ok: false, error: 'guarded', message: guard };
  const kind = baseKind(session);
  const value = modes.normalize(kind, mode);
  if (!value) return { ok: false, error: 'unsupported-mode', message: modes.unsupportedReason(kind, mode) || '这个工具没有这一档。' };
  const route = routeFor(session, { nativeClaude, serve, acpCard, mode: value });
  if (route.route === 'unsupported' || route.route === 'new-session') return { ok: false, error: 'unsupported', message: route.reason };
  if (value === currentMode(session)) return { ok: true, unchanged: true, mode: value, route: route.route };
  return { ok: true, mode: value, route: route.route };
}

// 「用新权限新建会话」的建会话参数：同一工作目录、同一账号、同一思考强度（core/codeagent-lite-limits.js terminalSessionOpts），
// 原会话开着「只允许改工作目录内的文件」就带上，权限档用所选的（只认白名单）。
function newSessionOpts(session, mode) {
  const value = modes.normalize(baseKind(session), mode);
  if (!value) return null;
  const base = require('./codeagent-lite-limits').terminalSessionOpts(session, { guardOn: session?.workspaceGuard === true });
  return { ...base, permissionMode: value, ...(session?.title ? { title: titleWithMode(session.title, value) } : {}) };
}

// 新会话标题加档位后缀（「… · 完全放开」），侧栏里和原会话分得清；原标题已带某一档的后缀就换掉，不叠加。
// 2026-12-10 档位改名（与启动中心一致）前建的会话，标题里还是旧档名，也按后缀认出来换掉，免得叠成「… · 完全放开 · 只读」。
const LEGACY_MODE_LABELS = ['完全放开', '自动改文件', '每步确认', '只讨论不改'];
function titleWithMode(title, mode) {
  const labels = [...Object.values(modes.MODES).map(m => m.label), ...LEGACY_MODE_LABELS];
  let base = String(title || '').trim();
  for (const label of labels) {
    const suffix = ' · ' + label;
    if (base.endsWith(suffix)) { base = base.slice(0, -suffix.length).trimEnd(); break; }
  }
  const label = modes.MODES[mode]?.label;
  return label ? `${base} · ${label}` : base;
}

module.exports = { launchAllowsBypass, engineRefusedBypass, bypassNeedsRestart, CODEAGENT_TERMINAL_REASON, readOnlyMember, syncReadOnlyFlag, newSessionOpts, titleWithMode, guardReason, currentMode, routeFor, menuFor, checkRequest, turnBusy, PPT_FEATURES, GUARDED_PURPOSES };
