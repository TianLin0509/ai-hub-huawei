'use strict';
// Claude Code、DSH 的卡片运行方式（2026-11-22 第二个试点）：
//   pty  —— 现有方式，一直开着真实终端，出厂默认；
// 只开放给公司版经本机反代的两条线路（CodeAgent 账号、API 网关）；其他线路继续用真实终端。
// 组队、助理和其他自动会话一律走 PTY。组队成员必须各用一个进程：卡片共用进程只能带一份组队身份，回执会记到别人头上。
// 群聊（2026-12-06）：普通群聊的 DSH 成员可以走卡片（回答从 ACP 直取，不再靠成员写回答文件）。
// 只认建群成员时带的 groupChatMember:true（meeting.groupChat 为真才带）；圆桌、交付、赛马、小队等其他会议类型共用 meetingId，仍走终端。
// 共用进程不串身份：ACP 启动环境会清掉 CLAUDE_HUB_SESSION_ID / TOKEN / PORT 等会话身份（acp-profiles，只有组队成员补回，组队不进卡片），
const { createHash } = require('node:crypto');
const { EXCLUDED_PURPOSES } = require('./codeagent-run-mode');

const PTY = 'pty';
const CARD = 'card';
const KINDS = ['claude', 'deepseek-acp'];
const baseKind = kind => String(kind || '').replace(/-resume$/, '');
const normalizeCardMode = value => (value === CARD ? CARD : PTY);
const supportsCardKind = kind => KINDS.includes(baseKind(kind));
// 群聊成员可以走卡片的种类：只有 DSH。
const GROUP_CHAT_CARD_KINDS = new Set(['deepseek-acp']);

// 发版开关（2026-12-06）：群聊成员走卡片 / 结构化，对 DSH、Claude 两家各一个开关（config.json runtime.groupChatCardMembers =
// { dsh, claude }）。显式写 true 为开、显式写 false 为关；没写（或写了别的值）按下面各家的出厂默认。
// 关时两家的群聊成员与改动前一样走终端：DSH 不走卡片、Claude 不走结构化，重启也按改动前的路径。CodeAgent 不受影响。
// 读这个开关一律经 normalizeGroupChatSwitches（主进程 hub-config、设置下发 config-handlers、界面 workspace-controller），不各自判断。
const GROUP_CHAT_SWITCH_FAMILY = { 'deepseek-acp': 'dsh', claude: 'claude' };

const GROUP_CHAT_CLAUDE_DEFAULT = true;

// 两家的出厂默认分两行写、中间隔开：发版时可以只翻其中一家，单独合入或撤下互不冲突。
// （Claude、DSH 各自过了真机验证再翻成开。）

// DSH 群聊成员走卡片的出厂默认（没写开关时）：开（发版翻默认，负责人 #665）。
const GROUP_CHAT_DSH_DEFAULT = true;

const switchValue = (value, fallback) => (value === true ? true : value === false ? false : fallback);
function normalizeGroupChatSwitches(value) {
  const source = value && typeof value === 'object' ? value : {};
  return { dsh: switchValue(source.dsh, GROUP_CHAT_DSH_DEFAULT), claude: switchValue(source.claude, GROUP_CHAT_CLAUDE_DEFAULT) };
}
/** 这家（Hub 会话种类）的群聊成员是否放开走卡片 / 结构化。不在开关名单里的种类（CodeAgent 等）不受开关影响，返回 true。
 *  成员运行方式关停开关（runtime.memberRunMode 写 pty 等，core/codeagent-run-mode.js memberRunModeOff）优先级最高：
 *  关停时 DSH、Claude 群成员也走终端，显式写了 groupChatCardMembers=true 也不放行；已有的卡片 / 结构化成员与「显式 false」同路
 *  （按终端恢复、记录不改，关停撤掉后回原路）。 */
function groupChatMembersEnabled(kind, config = {}) {
  const family = GROUP_CHAT_SWITCH_FAMILY[baseKind(kind)];
  if (!family) return true;
  if (require('./codeagent-run-mode').memberRunModeOff(config?.memberRunMode)) return false;
  return normalizeGroupChatSwitches(config?.groupChatCardMembers)[family];
}

// 普通群聊成员：建群时带 groupChatMember:true；恢复、重启按记录（建时已是卡片的成员带着 cardRunMode:'card' 与 cardScope 回来）。
const isGroupChatMember = opts => opts.groupChatMember === true;
function groupChatCardAllowed(kind, opts = {}, config = {}) {
  if (!GROUP_CHAT_CARD_KINDS.has(baseKind(kind))) return false;
  // 已有卡片成员的恢复：只有开关开时建的会话才会存下卡片记录（其他会议类型从来建不成卡片）。
  // 只认真正的恢复信号（-resume 种类或已绑定的原生会话 acpSid）；createSession 会给新建会话也填上 id，不能拿它当依据。
  // 开关关时这条照常成立：卡片记录（cardRunMode / cardScope）保留、只是不用卡片驱动（usesCardDriver 按终端），
  // 终端沿用卡片的家目录，原对话历史还在；开关翻回开时回到卡片、接上原历史。
  const resuming = String(kind).endsWith('-resume') || !!opts.acpSid;
  if (resuming && normalizeCardMode(opts.cardRunMode) === CARD && /^[a-f0-9]{24}$/.test(String(opts.cardScope || ''))) return true;
  if (!groupChatMembersEnabled(kind, config)) return false;
  return isGroupChatMember(opts);
}
// 群聊 DSH 成员此刻被发版开关挡着（开关关）：有卡片记录也只按终端启动。
function groupChatCardGated(kind, opts = {}, config = {}) {
  return !!opts.meetingId && GROUP_CHAT_CARD_KINDS.has(baseKind(kind)) && !groupChatMembersEnabled(kind, config);
}

// 群聊新成员的默认运行方式：和普通会话一样读启动偏好（设置里的 cardRunModes）；成员详细配置显式选过的值优先，
// 带已有会话 ID 的恢复、重启沿用原运行方式。返回要注入的 cardRunMode，不注入时返回 null。
// 开关打开、配置里又没显式写过这家的卡片 / 终端偏好时：跟随结构化开关（v5.6.270 起启动中心改用结构化开关，旧的卡片偏好不再露出，
// 新用户的 cardRunModes 恒为缺省的终端）。显式写过的按写的走。
function groupChatCardDefault(kind, opts = {}, config = {}) {
  if (!opts.meetingId || !isGroupChatMember(opts) || opts.id || opts.cardRunMode != null || !GROUP_CHAT_CARD_KINDS.has(String(kind || ''))) return null;
  if (!groupChatMembersEnabled(kind, config)) return null;
  // 没有显式标记信息的配置对象（直接传入的测试配置等）：cardRunModes 里有值就当显式。
  const explicit = config.cardRunModesSet ? config.cardRunModesSet[kind] === true : config.cardRunModes?.[kind] != null;
  if (explicit) return normalizeCardMode(config.cardRunModes?.[kind]);
  return require('./channel/registry').structuredEnabledFor(kind, config.structuredPrimaryByKind) ? CARD : PTY;
}

function routeAllowed(kind, config = {}, opts = {}) {
  if (!config.companyCli || opts.cliApiProfileId) return false;
  const base = baseKind(kind);
  // 点名了 API 源的会话（R2）同样经本机反代，可用卡片方式。
  if (require('./api-source-route').sessionSource(kind, opts, true) && (base === 'claude' || base === 'deepseek-acp')) return true;
  // 固定在公司模型线路的会话同样经本机反代（2026-12-09 审查 P2-1）：全局改成自有接口 / 本机配置后，旧卡片会话仍按卡片走。
  if (require('./api-source-route').companyPinned(kind, opts, true) && (base === 'claude' || base === 'deepseek-acp')) return true;
  // 群聊 DSH 成员：自有接口也可用卡片（卡片宿主按 dshOwnRoute 直连，目录按接口地址与 Key 指纹分开，core/acp-profiles.js）。
  // 新成员是否走卡片仍由群聊开关定（groupChatCardAllowed）；开关关时已有卡片记录的成员保留记录、按终端跑（groupChatCardGated）。
  // 普通（非群聊）DSH 会话不受影响。
  if (base === 'deepseek-acp' && opts.meetingId && config.dshBackend === 'api') return true;
  if (base === 'claude') return config.claudeBackend === 'proxy';
  if (base === 'deepseek-acp') return config.dshBackend === 'proxy';
  return false;
}

// 这个会话是否属于卡片试点（不论此刻在卡片还是在终端）。
function isCardSession(kind, opts = {}, config = {}) {
  if (!supportsCardKind(kind) || normalizeCardMode(opts.cardRunMode) !== CARD) return false;
  if (opts.resumePicker || opts.useContinue || opts.teamId || opts.teamRole || opts.hubTeamMember) return false;
  if (opts.meetingId && !groupChatCardAllowed(kind, opts, config)) return false;
  if (EXCLUDED_PURPOSES.has(opts.purpose)) return false;
  if (String(kind).endsWith('-resume') && !opts.resumeCCSessionId && !opts.acpSid) return false;
  return routeAllowed(kind, config, opts);
}

const usesCardDriver = (kind, opts = {}, config = {}) => isCardSession(kind, opts, config) && opts.cardTerminal !== true
  && !groupChatCardGated(kind, opts, config);

// DSH 的共享进程和真实终端要读同一份会话记录，所以按「线路 + 模型 + 固定的号」分目录，一个会话终身不变。
function dshCardScope(config = {}, opts = {}) {
  // 点名了 API 源（R2）的会话不改全局 dshBackend：按「反代 + 网关」算，绝不拼全局的自有接口地址与 Key。
  const apiSource = require('./api-source-route').sessionSource('deepseek-acp', opts, !!config.companyCli);
  const backend = apiSource ? 'proxy' : config.dshBackend || '';
  const upstream = apiSource ? 'gateway' : config.dshUpstream || '';
  // 网关会话没选型号时，目录一直按推荐型号的名字算（以前配置里就写着它）：换算法会找不到老会话的聊天记录。
  const preferred = backend === 'proxy' && upstream === 'gateway' ? require('./api-gateway').PREFERRED_MODEL : '';
  const parts = [backend, upstream, opts.model || config.dshApiModel || preferred, opts.companyProxyAccount || ''];
  // 点名了非默认 API 源：不同源的会话不能共用一个 DSH 进程；默认网关（default）与没点名的老会话目录不变。
  const gatewayId = String(opts.companyGatewayId || '');
  if (/^[a-z0-9_]{1,24}$/.test(gatewayId) && gatewayId !== 'default') parts.push('gateway:' + gatewayId);
  // 权限模式是共享进程的启动参数（DSH_PERMISSION_MODE），不同档不能共用一个进程；完全放开不进 parts，老会话的目录不变。
  const permission = require('./permission-modes').normalize('deepseek-acp', opts.permissionMode);
  if (permission && permission !== 'bypassPermissions') parts.push('permission:' + permission);
  // 自有接口地址、命名 API 账号：换了来源不能命中旧的共享进程。只在非空时加，老的反代会话目录不变。
  // 自有 Key 只取短指纹，不落明文。
  const base = !apiSource && config.dshBackend === 'api' ? String(config.dshApiBaseUrl || '').trim() : '';
  if (base) parts.push('base:' + base);
  if (opts.cliApiProfileId) parts.push('profile:' + String(opts.cliApiProfileId) + (opts.cliApiRevision ? ':' + String(opts.cliApiRevision).slice(0, 12) : ''));
  if (base && config.dshApiKey) parts.push('key:' + createHash('sha256').update(String(config.dshApiKey)).digest('hex').slice(0, 8));
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function claudeCardLaunch(env, locator = require('./harness-locator')) {
  const launch = locator.launchSpec('claude', { env });
  if (!launch?.command || launch.shell || launch.pending) throw new Error('没有找到能直接启动的 Claude Code，请在启动中心改回「终端」方式或修复安装');
  return { executable: launch.command, commandArgs: launch.args || [] };
}

function withCardModeInJson(raw, kind, mode) {
  const runtime = raw && typeof raw.runtime === 'object' && !Array.isArray(raw.runtime) ? raw.runtime : {};
  const current = runtime.cardRunModes && typeof runtime.cardRunModes === 'object' ? runtime.cardRunModes : {};
  return { ...raw, runtime: { ...runtime, cardRunModes: { ...current, [baseKind(kind)]: normalizeCardMode(mode) } } };
}

function cardModesSet(value) {
  const source = value && typeof value === 'object' ? value : {};
  return Object.fromEntries(KINDS.map(kind => [kind, source[kind] === CARD || source[kind] === PTY]));
}
function cardModesFrom(value) {
  const source = value && typeof value === 'object' ? value : {};
  return Object.fromEntries(KINDS.map(kind => [kind, normalizeCardMode(source[kind])]));
}

module.exports = { PTY, CARD, KINDS, GROUP_CHAT_CARD_KINDS, groupChatCardDefault, groupChatCardAllowed, groupChatCardGated, groupChatMembersEnabled, normalizeGroupChatSwitches, baseKind, normalizeCardMode, supportsCardKind, routeAllowed, isCardSession, usesCardDriver,
  dshCardScope, claudeCardLaunch, withCardModeInJson, cardModesFrom, cardModesSet };
