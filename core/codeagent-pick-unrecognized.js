'use strict';
// 启动时没能在 CodeAgent 菜单里选好模型，分两种（2026-12-24，内源 #2913：CodeAgent 1.2616.02 上恢复会话，首条消息发不出去）：
//   1. 菜单读到了，结论明确：没有这个模型、同名多条线路要用户挑、用户自己接手了 → 照原来的规则处理；
//   2. Hub 没认出 CodeAgent 的画面（新版改了菜单、输入框或命令回显）→ 这是 Hub 的问题，不是模型不可用，不拦用户的消息：
//      确认菜单已经不在屏幕上（认得出普通输入框，或终端底部回到敲 /model 之前的样子），就用 CodeAgent 当前的模型发出，并说清选的是哪个、当前选中的是哪个。
// 菜单或选择框还开着时绝不放行，免得正文打进菜单。

// 不认任何文案，只比画面。会自己变的只有用时、百分比、时钟和转圈符号；别的数字（菜单编号、模型版本）必须一样。
const plain = lines => (Array.isArray(lines) ? lines : []).map(line => String(line).replace(/[\u2800-\u28ff✻✶✳✢·*]/g, '')
  .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, '#').replace(/\d+(?:\.\d+)?(?=\s*(?:%|秒|分钟|分|小时|ms\b|s\b|m\b))/g, '#').replace(/\s+/g, ' ').trim()).filter(Boolean);
const bottomOf = (lines, rows = 5) => plain(lines).slice(-rows);
function sameScreenBottom(before, after, rows = 5) {
  const was = bottomOf(before, rows).join('\n');
  return !!was && was === bottomOf(after, rows).join('\n');
}
// 敲 /model 前后相比多出来几行。顶部滚动公告、右侧统计栏、MCP 计数、/model 自己的回显和「1分钟前」这类时间都会正常变化，不算
// （1.2615 真实录屏 tests/fixtures/codeagent-model-picker-search-cleared.txt：左边历史和右边统计栏在同一行，所以按栏拆开比）。
const NOISE = /^\/model$|^⎿|^(?:刚刚|just now)$|^#\s*(?:秒|分钟|小时|s|m|h)?\s*(?:前|ago)$|\bmcp\b|\bhooks?\b|New version|Update detected|版本更新|^(?:▾\s*)?(?:Stats|Context|Credit|Runtime|Tokens?|SESSION|VERSION)\b/i;
const cellsOf = lines => plain(require('./group-chat-cli-ready-detector').withoutAnnouncement(lines).map(line => String(line).replace(/[│┃]|\s{3,}/g, '\u0001')))
  .map(line => line.split('\u0001').map(cell => cell.replace(/^[❯›>»\s]+(?=\/model$)/, '').trim()).filter(cell => /[\p{L}/⎿]/u.test(cell) && !NOISE.test(cell)));
function addedRows(before, after) {
  const left = new Map();
  for (const cell of cellsOf(before).flat()) left.set(cell, (left.get(cell) || 0) + 1);
  const extra = [];
  for (const row of cellsOf(after)) {
    const added = row.filter(cell => { if (!left.get(cell)) return true; left.set(cell, left.get(cell) - 1); return false; });
    if (added.length) extra.push(added);
  }
  return extra;
}
const extraRows = (before, after) => addedRows(before, after).length;
// 输入框认不出时，证明菜单已关、输入行是空的，要同时满足（审查 2026-12-24）：
//   1. 敲 /model 之后画面变过：证明终端真的收到了输入，不是停在加载画面或不认识的弹窗上；
//   2. 底部和敲之前一样，底部没有残留的 /model；
//   3. 没有多出任何一行（菜单画在输入框上方、画得慢、Esc 后换成子菜单都会多出行）。
function menuGone(before, opened, after) {
  const still = lines => plain(require('./group-chat-cli-ready-detector').withoutAnnouncement(lines)).join('\n'); // 公告自己在滚，不算画面变过
  return still(before) !== still(opened) && sameScreenBottom(before, after)
    && !bottomOf(after).some(line => /\/model\b/i.test(line)) && extraRows(before, after) === 0;
}
// 认得出普通输入框：默认菜单已关。只有上方多出 3 行以上、其中有选中光标或编号选项，才怀疑是没认出来的菜单。
// 新会话从欢迎页切到对话页会多出顶栏、侧栏、快捷键提示（1.2615 录屏 codeagent-commands-opentui.json），里面没有选项，不算。
const OPTION = /^(?:[❯›»▶►→]\s*\S|\d{1,2}[.)]\s*\S)/;
function menuAboveInput(before, after) {
  const rows = addedRows(before, after);
  return rows.length >= 3 && rows.some(row => row.some(cell => OPTION.test(cell)));
}
// 上次没认出来的菜单现在还在不在：输入框认不出时，多出任何一行都当还在。
const menuStillOpen = (before, lines, inputKnown) => inputKnown ? menuAboveInput(before, lines) : extraRows(before, lines) > 0;

// CLI 已经画出自己的界面：最后一个命令行提示符之后出现过边框或分隔线。只有启动命令回显、PowerShell 横幅都不算
// （第二家审查 2026-12-24：刚启动就点「现在就发」，会把正文贴进还没起来的 CLI）。
const SHELL_PROMPT = /^\s*(?:\([^)]*\)\s*)?(?:PS\s+)?[A-Za-z]:\\[^>]*>/;
function cliScreenDrawn(lines) {
  const screen = (Array.isArray(lines) ? lines : []).map(String);
  return screen.slice(screen.findLastIndex(line => SHELL_PROMPT.test(line)) + 1).some(line => /[─━═]{6,}/.test(line));
}
// CLI 什么都没画：只有 PowerShell 横幅，或只有启动命令回显（参数多时会折成很多行）。
const SHELL_BANNER = /^\s*(?:Windows PowerShell|PowerShell \d|版权所有|Copyright \(C\)|尝试新的跨平台 PowerShell|安装最新的 PowerShell|Try the new cross-platform PowerShell|Install the latest PowerShell)/i;
function shellEchoOnly(lines) {
  const screen = (Array.isArray(lines) ? lines : []).map(String), at = screen.findLastIndex(line => SHELL_PROMPT.test(line));
  if (cliScreenDrawn(screen)) return false;
  if (at < 0) { const shown = screen.filter(line => line.trim()); return shown.length > 0 && shown.every(line => SHELL_BANNER.test(line)); }
  return screen.slice(at + 1).filter(line => line.trim()).length <= (/codeagent/i.test(screen.slice(at, at + 3).join('')) ? 12 : 3);
}
// 界面画出来、没有要人决定的框，并且连续 stableMs 没变（用时、转圈不算）。每次读屏都要喂进来。
function createDrawnWatch({ now = Date.now, stableMs = 2000 } = {}) {
  let previous = null, since = 0;
  return lines => {
    if (!cliScreenDrawn(lines) || blockingDialog(lines)) { previous = null; return false; }
    const text = plain(require('./group-chat-cli-ready-detector').withoutAnnouncement(lines)).join('\n');
    if (text !== previous) { previous = text; since = now(); }
    return now() - since >= stableMs;
  };
}

// 屏幕下方开着要人决定的框（信任目录、权限、登录、任何选择框）：不能替用户往里打字或按 Esc（信任框上 Esc 等于退出）。
const ASKING = /trust (?:this|the) |Accessing workspace|是否信任|\[y\/n\]|\(y\/n\)/i;
// 这些话回答里也常见（「是否继续？」），只看最底下几行：恢复会话时上次的回答在输入框上方，不能当成确认框。
const ASKING_AT_BOTTOM = /Do you want to|是否允许|是否同意|是否继续|\bApprove\b|Proceed with/i;
function blockingDialog(lines) {
  const screen = (Array.isArray(lines) ? lines : []).map(String), bottom = screen.filter(line => line.trim()).slice(-15), text = bottom.join('\n');
  if (ASKING.test(text) || ASKING_AT_BOTTOM.test(bottom.slice(-3).join('\n')) || (require('./group-chat-cli-ready-detector').BLOCKERS.codeagent || []).some(re => re.test(text))) return true;
  const trust = require('./claude-trust-dialog');
  return !!trust.detectBypassWarningInLines(screen) || !!trust.detectTrustDialogInLines(screen)
    || !!require('./choice-menu-screen').detectChoiceMenu(screen);
}

// 只有「/model 发出去了、菜单没认出来」和用户点了「现在就发」才算。菜单认出来了但选不上（没有这个模型、重名、
// 截断分不清、回显选错）都有明确原因，仍按原来的规则停下。
function menuNotRecognized(result) {
  if (!result || result.ok || result.loginRequired || result.tookOver || !(result.menuUnrecognized || result.skipped)) return false;
  return !result.menuMayBeOpen && !!(result.inputReady || result.inputUsable && result.screenRestored);
}

// 用户把「模型不可用时」设成停下来问、会话本来就在等他确认、账号的权威清单里已经没有他选的或将要用的模型：仍然停下来问。
function mayUseCurrentModel({ result, startup, fixedModel = '', currentModel = '', confirmationRequired = false, policy = '', known = null }) {
  if (!startup || confirmationRequired || policy === 'stop-and-ask' || !menuNotRecognized(result)) return false;
  const gone = id => !!id && known?.authoritative && !(known.models || []).some(model => String(model).toLowerCase() === String(id).toLowerCase());
  // 底栏写的是显示名，和清单里的 id 写法可能不同，对不上不能当成下线；底栏读不到，或读到的就是账号默认模型时，按默认模型查。
  const usingDefault = !result.cliModel || require('./model-name-match').sameModel(result.cliModel, currentModel);
  return !gone(fixedModel) && !(usingDefault && gone(currentModel));
}

// want：用户选的；screenModel：终端底栏读到的当前选中项；defaultModel：账号配置里记着的默认模型（只是推断，要说明）。
// 底栏只说明 CodeAgent 选中了谁，不等于由谁作答（Auto 类会在后端分流），所以不说「实际用的是」；实际作答的模型由卡片另外显示。
function currentModelNotice({ want, screenModel = '', defaultModel = '', skipped = false }) {
  const using = screenModel ? `当前选中的是 ${screenModel}`
    : defaultModel ? `当前选中的可能是账号默认的 ${defaultModel}（推断，没能从终端画面核实）` : '当前选中的是哪个没能读到，可以打开后台看终端底栏';
  const why = skipped ? '你点了「现在就发」，没有等模型切换' : 'Hub 没认出 CodeAgent 的模型菜单，没有切换成功';
  return `你选的是 ${want}，${using}：${why}，接下来的消息会用它发出。要换模型，请点「打开后台」用 /model 选一次。`;
}

// 用户重新选好模型后（在 Hub 里，或在终端里 /model 选成功），codeagentPickFallback 会被清掉：这条常驻提示随即收起。
const noticeKeyOf = sid => `codeagent-pick-unrecognized:${sid}`;
function createFallbackNoticeWatch({ getSession, dismiss }) {
  const shown = new Set();
  return {
    shown: sid => { shown.add(String(sid)); },
    sessionUpdated: sid => {
      const id = String(sid || '');
      if (!shown.has(id) || getSession(id)?.codeagentPickFallback) return;
      shown.delete(id);
      dismiss(id, noticeKeyOf(id));
    },
  };
}

module.exports = { noticeKeyOf, createFallbackNoticeWatch, sameScreenBottom, menuGone, extraRows, menuAboveInput, menuStillOpen, cliScreenDrawn, shellEchoOnly, createDrawnWatch, blockingDialog, menuNotRecognized, mayUseCurrentModel, currentModelNotice };
