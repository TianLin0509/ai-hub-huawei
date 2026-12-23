'use strict';
// CodeAgent 卡片模式（原 CodeAgent-Lite，共享 serve）与终端模式的功能差异（Issue #157，2026-12-06）：
// 同事问「Lite 没有组队，哪些功能 Lite 没有」。清单按代码核对（v5.6.245 起卡片模式已能组队、能走远程，不再列）：
//   MCP          serve 不带 Hub 给会话的 --mcp-config（core/session-manager.js），只读用户自己 ~/.cac.json 里的全局 MCP（core/codeagent-serve.js）；
//                /mcp、/permissions 等只在「后台」终端里有（core/codeagent-lite-commands.js）
//   工作目录守卫  工具在共享 serve 进程里执行，挂不上（core/workspace-guard.js）
//   分支         serve 客户端没有 fork（core/codeagent-serve-client.js），/branch、/exit 被拒（core/codeagent-lite-commands.js）
// 思考强度不列：本机卡片模式默认能选（codeagentCardEffort，core/codeagent-serve-session.js 把档位传给后台进程）；
// 只有「远程」不能选，而远程是运行方式里单独的一项，不属于这份本机卡片模式清单。
// 启动中心运行方式说明的 ⓘ 与侧栏会话右键菜单「改用终端模式新建」共用这一份。
// Card-mode (shared serve) vs terminal-mode differences, shared by the launch-center tip and the session menu.

const LITE_SUMMARY = '卡片模式：多个会话共用一个后台进程，省内存、启动快，点「后台」可打开终端；对话、工具调用和组队与终端模式相同。';
const LITE_LIMITS = Object.freeze([
  '不带 Hub 给会话挂的 MCP（只用你自己全局配置的 MCP）；/mcp、/permissions 等只能在「后台」终端里用',
  '「只允许改工作目录内的文件」不生效',
  '不能分支（fork、/branch）；/exit 不可用；/new、/clear、/resume 请用 Hub 的会话菜单',
]);
// 侧栏会话右键菜单里的一项（2026-12-06 起会话标题栏没有「⋯」了）；悬停说明先讲用途，再接差异清单。
// #3050：以前是「改用终端模式新建」，新开一个空对话，用户以为会接上。现在原地改成终端，接着原对话继续，卡片会话让出对话号。
const MENU_LABEL = '改用终端模式继续';
const MENU_TIP = '需要卡片模式不支持的功能时，把这个会话原地改成终端模式，接着原来的对话继续（记录保留，不新建会话）。';
const MENU_FAIL = '没能改用终端模式：{0}。会话保持卡片模式。';
const MENU_BUSY = '正在改用终端模式…';
const UNSUPPORTED_HEAD = '卡片模式不支持：';

// 悬停清单：每一段都过一次界面语言词典（英文界面显示英文；中文原样）。
function liteDiffText() {
  let tr = text => text;
  try { tr = require('./i18n').translate; } catch { /* 没有词典就用中文 */ }
  return tr(LITE_SUMMARY) + '\n' + tr(UNSUPPORTED_HEAD) + '\n' + LITE_LIMITS.map(line => '· ' + tr(line)).join('\n');
}

// 只有本机、手动新建、没在群聊里的 CodeAgent 卡片模式会话给这一项：远程会话（同样走卡片）、功能会话、群聊成员、组队卡片成员不算
//（组队成员另起一个不带成员守卫的普通终端会话就绕开了守卫，AG 审查 4）。
function isLocalCardSession(s) {
  return !!s && /^codeagent(?:-resume)?$/.test(s.kind || '') && s.codeagentRunMode === 'serve'
    && !s.codeagentRemote && !s.codeagentLiteFeature && !s.featureAgent && !s.meetingId && !s.codeagentMemberCard && !s.hubTeamMember;
}

// 「改用终端模式新建」的建会话参数：同一工作目录、同一账号、同一思考强度；
// 用户在启动中心记住了「只允许改工作目录内的文件」（guardOn）时，新的终端会话默认带上守卫。
function terminalSessionOpts(session, { guardOn = false } = {}) {
  const s = session || {};
  const account = s.codeagentPoolAccount ? { codeagentAccount: 'pool', codeagentPoolAccount: s.codeagentPoolAccount } : { codeagentAccount: 'personal' };
  return {
    ...(s.cwd ? { cwd: s.cwd } : {}),
    ...account,
    ...(s.effort ? { effort: s.effort } : {}),
    ...(guardOn ? { workspaceGuard: true } : {}),
    codeagentRunMode: 'pty',
  };
}

module.exports = { LITE_SUMMARY, LITE_LIMITS, MENU_LABEL, MENU_TIP, MENU_BUSY, MENU_FAIL, UNSUPPORTED_HEAD, liteDiffText, isLocalCardSession, terminalSessionOpts };
