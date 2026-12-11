'use strict';
// 「只允许改工作目录内的文件」（R34，2026-11-24，WeLink 反馈：选了工作目录，AI 还是把别处的核心代码改了）。
//
// 工作目录本身只是会话的启动目录（cwd），三种后端都不会因为它就不去改别处的文件：
//   Claude Code / CodeAgent：Hub 默认用 bypassPermissions 启动，改哪里都不问；Windows 上没有命令行沙箱。
//   Codex：Hub 用 danger-full-access；workspace-write 沙箱在 Windows 上不可用（公司真机报
//          「read cap sid file」，所有命令都跑不了），所以 Codex 拦不住，只能提示。
// 能拦的部分：Claude Code / CodeAgent 的 PreToolUse hook 在任何权限档下都会先执行，退出码 2 即拒绝这次工具调用。
// Hub 把这条 hook 写进本次启动专用的 --settings 叠加文件（Hub 数据目录里），不改用户自己的 settings.json。
// 只管改文件的工具（Edit / Write / MultiEdit / NotebookEdit）；AI 用命令行、脚本写别处仍拦不住，界面如实说明。
// 公司 CodeAgent 1.2615.02.05 核实（Q-1124-60，2026-11-24 只读查帮助与内网手册）：PreToolUse 在用（Hub 的 ask-gate /
// upload-guard 就挂在这里），手册《Hooks使用指导》3.5：exit 2 阻止本次工具调用、stderr 交给模型；没有 --sandbox 启动参数。
// CodeAgent 另有 Windows 沙箱（settings 的 sandbox 对象，默认关，开了连命令行写工作区外也拦），和 Codex 同源；
// Codex 同款沙箱在公司真机 unelevated + workspace-write 报错，CodeAgent 这一路要真机实测后才考虑接入，这里不开。

const fs = require('fs');
const os = require('os');
const path = require('path');

const MATCHER = 'Edit|Write|MultiEdit|NotebookEdit';
// 组队成员危险动作硬拦（main/team/member-guard.js，2026-11-28 移植）：和本守卫共用同一个 hook 入口、同一个脚本，
// 成员会话再加上命令类工具；脚本先做本地的工作目录判断，再问 Hub 成员守卫。两项都开时只起一个 PowerShell。
const MEMBER_MATCHER = 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit';
// PowerPoint 守卫（2026-12-04，同事再次反馈用 PPT 功能做 PPT 时自己开着的 PPT 被关掉）：11-24 只在提示词里加了底线，
// 模型仍可能写出退出 PowerPoint 的脚本。PowerPoint 每个用户只有一个实例，脚本 New-Object 拿到的往往就是用户正在编辑的那个，
// 退出它、按进程名结束 POWERPNT、关掉全部 / 第一份 / 当前文稿都会连带关掉用户的文稿。只给 PPT 页的助理会话（做页、找页）
// 挂同一个 hook 脚本的 ppt 模式，本地判定、不问 Hub；组队成员的 member 模式同样带这项检查。
// 桌面助理、手机、会议分路等其他公司助理会话不挂：hook 每条命令都要起一个 PowerShell（Windows 上 hook 只能是命令行进程）。
// PPT 会话 = 公司助理用途 + 工作目录是 PPT 工作区（core/company-assistant/service.js 的 pptWorkspace，目录名 ppt-workspace）；
// 恢复、原地重拉时 cwd 与用途都已落盘，不必另加字段。
const PPT_WORKSPACE_DIR = 'ppt-workspace';
function pptGuard(opts, cwd = opts && opts.cwd) {
  return !!opts && opts.purpose === 'company-assistant' && !!cwd && path.basename(path.resolve(String(cwd))).toLowerCase() === PPT_WORKSPACE_DIR;
}
const SCRIPT = 'hub-workspace-guard.ps1';

// 哪些后端能真拦（改文件工具这一层），哪些只是提示。
const GUARDED_KINDS = Object.freeze(['claude', 'codeagent']);
function baseKind(kind) { return String(kind || '').replace(/-resume$/, ''); }
function supports(kind) { return GUARDED_KINDS.includes(baseKind(kind)); }

// 界面上「工作目录」旁的一行说明；勾选与否、后端能不能拦，说法不同。
// available=false：后端本身能拦，但这次的启动方式挂不上（CodeAgent Lite：工具在共享 serve 进程里执行）。
const HINT_ONLY = '只是提示 AI，拦不住它改别处的文件；重要代码请先提交或备份。';
const GUARD_ON = '已限制只能改工作区内的文件；AI 用命令行或脚本仍可能改到别处，重要代码请先提交或备份。';
const GUARD_OFF = '不勾时只是提示 AI，拦不住它改别处的文件；重要代码请先提交或备份。';
function note(kind, enabled, { available = true } = {}) {
  if (baseKind(kind) === 'powershell') return '';
  if (!supports(kind) || !available) return HINT_ONLY;
  return enabled ? GUARD_ON : GUARD_OFF;
}

// 放行的目录：工作目录、本次已加的额外目录（--add-dir），以及 CLI 自己记计划、记忆和临时文件的地方。
// 真实路径：路径还不存在（例如本群 task-docs 还没建）时，从最近一级存在的上级取真实路径再拼回（复审四 P2-1：数据目录是联接时）。
function realUpward(p) {
  const rest = [];
  let cur = p;
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); }
    catch { const parent = path.dirname(cur); if (parent === cur) return null; rest.push(path.basename(cur)); cur = parent; }
  }
  return null;
}
function allowedRoots({ cwd, addDirs = [], configDir = '', env = process.env, meetingId = '' } = {}) {
  const roots = [];
  const seen = new Set();
  const add = dir => {
    if (!dir || typeof dir !== 'string' || !path.isAbsolute(dir)) return;
    const resolved = path.resolve(dir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolved);
    // 再加真实路径：工作目录经 junction / 符号链接打开，或 TEMP 是 8.3 短名时，AI 写的真实长路径也算在内；
    // 拦截脚本那边会顺着链接解出写入的真实位置再比。
    try {
      const real = realUpward(resolved);
      if (real && !seen.has(real.toLowerCase())) { seen.add(real.toLowerCase()); roots.push(real); }
    } catch {}
  };
  add(cwd);
  for (const dir of addDirs || []) add(String(dir || ''));
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const cliDir = configDir || env.CLAUDE_CONFIG_DIR || (home ? path.join(home, '.claude') : '');
  if (cliDir) { add(path.join(cliDir, 'plans')); add(path.join(cliDir, 'projects')); add(path.join(cliDir, 'todos')); }
  add(env.TEMP || env.TMP || os.tmpdir());
  // 群聊成员勾了「只允许改工作目录内的文件」时，本群聊的任务目录（回答、阶段、交付文件）也要能写（复审三 P2-1）。
  if (meetingId && /^[A-Za-z0-9_-]{1,255}$/.test(String(meetingId))) {
    try { add(path.join(require('./data-dir').getHubDataDir(), 'task-docs', String(meetingId))); } catch { /* 拿不到数据目录就不加 */ }
  }
  return roots;
}

function encodeRoots(roots) { return Buffer.from(JSON.stringify(roots), 'utf8').toString('base64'); }

// settings.hooks 片段。命令首词必须是裸命令名（见 core/hook-runner.js）；PowerShell 每台 Windows 都有。
// member 为真：第二个参数写 member，脚本再问 Hub 成员守卫；只开成员守卫时第一个参数是空数组。
// ppt 为真（且不是成员）：第二个参数写 ppt，脚本只在本地做 PowerPoint 检查；member 模式本身已含这项检查。
// pptAll（普通会话挂的全会话检查，2026-12-05 复审 P0-1）：第二个参数写 pptall，「看不全就拦」不生效，只拦看得见的危险写法。
function claudeHooks({ roots, scriptPath, member = false, ppt = false, pptAll = false, prefilter = null }) {
  const list = Array.isArray(roots) ? roots : [];
  if ((!list.length && !member && !ppt) || !scriptPath) return null;
  const mode = member ? ' member' : ppt ? (pptAll ? ' pptall' : ' ppt') : '';
  const file = scriptPath.replace(/\\/g, '/');
  // 两种外壳都可能执行 full，路径照原样放双引号里。
  const full = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${file}" ${encodeRoots(list)}${mode}`;
  // 只挂全会话 PowerPoint 检查时（不是 PPT 页会话、成员，也没勾工作目录限制），先在 CLI 自己起的外壳里做一道预筛（复审 P2-3 收窄）：
  //   - 载荷里有 PowerPoint 相关、结束进程、编码执行、cmd /c 这类字样 → 转给 PowerShell 判定；
  //   - 否则看命令点到的脚本文件（.py/.ps1/.js/.bat…）：读文件头 256 KB，有 PowerPoint/POWERPNT/Presentations/win32com/comtypes/
  //     ComObject 等字样才判定；文件找不到（cd 之后的相对路径、带空格的路径）也转去判定，宁可多起一次也不漏；
  //   - Write/Edit 这类写文件工具只看写入内容本身。其余命令不起 PowerShell（原来每条 python/node 命令要多花约 0.45 秒）。
  // 只有 bash 外壳预筛（负责人 #897 拍板）：PowerShell 外壳不预筛、每条都判——预筛写法万一被另一种外壳执行会语法出错、
  // 以退出码 2 锁死全部工具；没装 Git 的机器每次工具调用多约 0.45 秒，换绝不锁死。
  // 零子进程（2026-12-11 提速）：Git Bash 每起一个外部程序（grep、head、cygpath、dirname、$(…)、<(…)）约 20–40 ms，原写法跑脚本类命令
  // 公司真机实测 1.4–2.1 秒/次；下面全程只用 bash 内建，判定语义不变：
  //   - LC_ALL=C：按字节匹配，不受文件编码影响（nocasematch 仍对 ASCII 生效）；
  //   - 点到的脚本：按 SCRIPT_FILE 字符类之外的字符把载荷切成段（= grep -o 的分段），每段取「最长的、后面不接单词字符」的 .py/.js… 前缀，
  //     与 grep -oiE SCRIPT_FILE 逐条一致（一段至多一个匹配：若剩余部分还有，前缀就更长）；
  //   - cygpath -u + dirname → 反斜杠转 /、并掉重复斜杠（保留开头的 //）、取最后一个 / 之前，没有斜杠时为 .（Git Bash 认 D:/x 形式）；
  //   - head -c 262144 | grep → read -N 262144（对普通文件是缓冲读，read -n/-d 是逐字节系统调用，256 KB 要 0.4 秒）。
  //   - read 在 EOF 返回 1：一律加 || :，sn 取值加 :-，用户经 BASH_ENV 开了 set -e / set -u 也不会提前退出（审查 P2-2）；
  //     bash 变量装不下 NUL 字节、read 会丢掉它：只在含 NUL 的文件上比原来多命中（更保守），原来命中的照样命中。
  const command = prefilter === 'bash'
    ? `LC_ALL=C; IFS= read -r -d '' p || :; q=\${p#*'"tool_input"'}; shopt -s nocasematch; re='${PREFILTER}'; run=0; [[ $q =~ $re ]] && run=1; tw='"tool_name" *: *"(${WRITE_TOOLS})"'; `
      + `if [ $run = 0 ] && ! [[ $p =~ $tw ]]; then fm='${FILE_MARKS}'; ds=(); mre='(^|[^a-z0-9_])-m([[:space:]]|[a-z_])'; [[ $q =~ $mre ]] && ds+=(.); `
      + `hm(){ local c; IFS= read -r -N 262144 c < "$1" || :; [[ $c =~ $fm ]]; } 2>/dev/null; sf='${SCRIPT_TOKEN_BASH}'; b='\\'; s=/; `
      + `set -f; IFS=$'${SCRIPT_SEP_BASH}'; tk=($q); unset IFS; set +f; `
      + `for t in "\${tk[@]}"; do [[ $t =~ $sf ]] || continue; f=\${BASH_REMATCH[1]}; if [ -f "$f" ]; then `
      + `d=\${f//"$b"/$s}; u=; [[ $d == //* ]] && u=/; while [[ $d == *//* ]]; do d=\${d//$s$s/$s}; done; d=$u$d; [[ $d == */* ]] && d=\${d%/*} || d=.; [[ $d == ./* ]] && d=\${d#./}; [ -n "$d" ] || d=.; e=0; for k in "\${ds[@]}"; do [[ $k == "$d" ]] && e=1; done; [ $e = 1 ] || ds+=("$d"); `
      + `hm "$f" && { run=1; break; }; else run=1; break; fi; done; `
      // 复审 r4 P1 / r5 P3：被执行的脚本还会 import 同目录（含两层子包）的模块；python -m pkg、-mpkg、-m pkg.sub 跑的是包：这些 .py/.js
      // 也看文件头，最多 40 个，超了直接转判定。目录与文件都去重（2026-12-11 负责人 #7）：-m 加的 . 与脚本所在的 . 只扫一遍，上限按不同文件计。边界：上级目录或 sys.path 里的模块不看；python -c 的内联代码本身就在载荷里，按字样判。
      + `if [ $run = 0 ] && [ \${#ds[@]} -gt 0 ]; then n=0; declare -A sn; for d in "\${ds[@]}"; do for g in "$d"/*.py "$d"/*.js "$d"/*/*.py "$d"/*/*/*.py; do [ -f "$g" ] || continue; k=\${g#./}; [ -z "\${sn[$k]:-}" ] || continue; sn[$k]=1; n=$((n+1)); if [ $n -gt 40 ]; then run=1; break 2; fi; hm "$g" && { run=1; break 2; }; done; done; fi; fi; `
      + `[ $run = 1 ] || exit 0; printf '%s' "$p" | ${full}`
    // 不预筛时两种外壳都可能执行：PowerShell 外壳里末尾不写 exit $LASTEXITCODE，脚本的退出码 2 会变成 1、拦不住（2026-12-05 实测）；
    // bash 里 $LASTEXITCODE 为空，exit 返回上一条命令的退出码，同样是 2。
    : `${full}; exit $LASTEXITCODE`;
  return { PreToolUse: [{ matcher: member || ppt ? MEMBER_MATCHER : MATCHER, hooks: [{ type: 'command', command, timeout: 20 }] }] };
}
// 预筛字样（大小写不敏感，只看载荷里 tool_input 之后的部分，工具名 PowerShell、会话路径不算）：bash 的 =~ 与 PowerShell 的
// -match 都按这一条正则；不含单引号。只认 PowerPoint 相关、结束进程、编码执行与包装（cmd /c、Start-Process、mshta、iex），
// 不再认 python / node / powershell / quit 这类普通字样（复审 P2-3）。
const PREFILTER = 'powerpnt|powerpoint|pnt|point[.]app|presentations|activexobject|win32com|comtypes|comobject|getactiveobject|windowtitle|taskkill|stop-process|spps|pskill|wmic|(^|[^a-z])kill([^a-z]|$)|terminate|closemainwindow|encodedcommand|-e +[a-z0-9+/]{16,}|-(enc|ec)([^a-z]|$)|frombase64|b64decode|decodebytes|atob|(^|[^a-z])iex([^a-z]|$)|invoke-expression|cmd([.]exe)?( +/[a-z](:[a-z0-9]+)?)* +/[ck]|start-process|saps|mshta|[.](vbe|jse)([^a-z0-9]|$)';
// 命令里点到的脚本文件（预筛读它的文件头）；文件头里出现 FILE_MARKS 的字样才转给 PowerShell 判定。
const SCRIPT_FILE = '[^ "|&;<>()=*?,]+[.](py|pyw|ps1|psm1|vbs|js|cjs|mjs|bat|cmd|wsf|hta)\\b';
// bash 预筛专用的等价写法（不起 grep）：SCRIPT_SEP_BASH 是 SCRIPT_FILE 字符类排除的字符（外加换行，grep 按行匹配），放进 $'…' 当 IFS 切段；
// SCRIPT_TOKEN_BASH 在一段里取最长的脚本名前缀，后面要么段尾、要么接非单词字符（= \b；bash 的 ERE 不认 \b）。
const SCRIPT_SEP_BASH = ' \\n"|&;<>()=*?,';
const SCRIPT_TOKEN_BASH = '^(.+[.](py|pyw|ps1|psm1|vbs|js|cjs|mjs|bat|cmd|wsf|hta))([^a-z0-9_].*)?$';
const FILE_MARKS ='powerpoint|powerpnt|pnt|point[.]app|presentations|win32com|comtypes|comobject|activexobject|taskkill|stop-process|wmic|encodedcommand|frombase64|b64decode';
const WRITE_TOOLS = 'Write|Edit|MultiEdit|NotebookEdit';

function scriptPath() {
  const scriptsDir = path.join(__dirname, '..', 'scripts').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return path.join(scriptsDir, SCRIPT);
}

// 用户个人策略里也可能带 hooks（core/agent-user-context.js claudeSharedConfig）：按事件拼接，不互相覆盖。
function mergeHooks(base, extra) {
  const out = {};
  for (const source of [base, extra]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [event, groups] of Object.entries(source)) {
      if (!Array.isArray(groups)) continue;
      out[event] = [...(out[event] || []), ...groups];
    }
  }
  return out;
}

// ---- 队友来访会话「只读」档（规格修订 5）：判定、目录校验、hook 与出口闸门都在 core/teammates/visitor-guard.js ----
const visitorGuard = () => require('./teammates/visitor-guard');
function visitorReadonly(opts) { return visitorGuard().visitorReadonly(opts); }

// 会话选项 → 叠加进 --settings 的内容；没开或后端不支持时返回 null。
// 工作目录限制（opts.workspaceGuard）和组队成员守卫合成一条 hook：一个判定入口。
function settingsOverlay(kind, opts, { cwd, addDirs, configDir, env, sessionId } = {}) {
  if (visitorReadonly(opts)) {
    if (!visitorGuard().readonlyKindOk(kind)) throw new Error('只读来访会话只支持 CodeAgent，这个分身的种类挂不上只读守卫，不起会话');
    return { hooks: visitorGuard().hooks({ cwd: cwd || opts.cwd, env, configDir }) };
  }
  if (!opts || !supports(kind)) return null;
  const workspace = opts.workspaceGuard === true;
  const member = isMember(opts, sessionId);
  // PowerPoint 检查挂在所有能挂 hook 的会话上（2026-12-05 复审裁定）：普通会话里同样不许结束 POWERPNT、退出用户的实例。
  // AI_HUB_PPT_HOOK=0 可退回只挂 PPT 页会话。
  // 非 PPT 页会话只在预筛命中时才起 PowerShell（普通命令几乎零开销）。外壳拿不准（mixed：同一份设置两种外壳都会用到）时
  // 不预筛、每条都判（终审：不能静默不挂；--settings 叠加文件本会话独占，powershell -File 两种外壳都能跑）。
  const pptSession = pptGuard(opts, cwd || opts.cwd);
  const globalPpt = !pptSession && String((env && env.AI_HUB_PPT_HOOK) ?? process.env.AI_HUB_PPT_HOOK ?? '') !== '0';
  const shell = globalPpt && !workspace && !member ? shellOf(env) : null;
  const ppt = pptSession || globalPpt;
  if (!workspace && !member && !ppt) return null;
  const hooks = claudeHooks({ roots: workspace ? allowedRoots({ cwd, addDirs, configDir, env, meetingId: opts.meetingId }) : [], scriptPath: scriptPath(), member, ppt, pptAll: !pptSession && globalPpt,
    prefilter: !pptSession && !workspace && !member && shell === 'bash' ? 'bash' : null });
  return hooks ? { hooks } : null;
}

// 组队成员判定（main.js 接组队名册）：新建时 opts.memberGuard，恢复、原地重拉时按名册。没接上时只认 opts。
function shellOf(env) {
  // 会话 env 没写就看 Hub 自己的环境（AG 复核 P0-2）：外壳拿不准一律不预筛，走两种外壳都能跑的 powershell -File。
  const forced = String((env && env.CLAUDE_HUB_HOOK_SHELL) || process.env.CLAUDE_HUB_HOOK_SHELL || '').trim().toLowerCase();
  if (forced === 'mixed') return 'mixed';
  try { return require('./hook-runner').hookShell({ ...process.env, ...(env || {}) }); } catch { return null; }
}

let memberPredicate = null;
function setMemberPredicate(fn) { memberPredicate = typeof fn === 'function' ? fn : null; }
function isMember(opts, sessionId) {
  // 组队建成员时 opts 带 hubTeamMember（成员不带组队指路的标记）也算：两边改动谁先合入，新成员首次启动都挂得上守卫。
  // 群聊卡片成员（memberReadOnly）改回终端后同样挂成员守卫 hook，由 Hub 按只读白名单判定（main/team/member-guard.js）。
  if (opts && (opts.memberGuard === true || opts.hubTeamMember === true || opts.memberReadOnly === true)) return true;
  // 群聊 / 会议成员（E7 起一律可写）：终端方式也挂成员守卫 hook，由 Hub 按群聊红线判（main/team/member-guard.js check → checkCard 群聊分支）；
  // 顺带不进共享 serve（core/codeagent-run-mode.js），定因 20261211。
  if (opts && opts.meetingId) return true;
  const id = sessionId || (opts && opts.id);
  if (!memberPredicate || !id) return false;
  try { return !!memberPredicate(String(id)); } catch { return false; }
}

module.exports = { visitorReadonly, PREFILTER, SCRIPT_FILE, FILE_MARKS, PPT_WORKSPACE_DIR, pptGuard, HINT_ONLY, GUARD_ON, GUARD_OFF, MATCHER, MEMBER_MATCHER, setMemberPredicate, isMember, GUARDED_KINDS, supports, note, allowedRoots, encodeRoots, claudeHooks, mergeHooks, scriptPath, settingsOverlay };
