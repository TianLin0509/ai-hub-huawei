'use strict';

//   成员默认照旧免审批；只硬拦 5 类危险动作，另有「只读」成员（审查类任务）拒绝写文件。
//   ① git push（含推内源）、合入或改写主干（master/main/trunk/develop，config teamMemberGuard.protectedBranches 可改；含 merge_task.py）
//   ② 关闭/重启/kill 生产 Hub，或按进程名、命令行子串成批杀进程
//   ③ 删除任务声明目录（成员工作目录、成员入队后新建的 D:\AIWork 任务目录、临时目录）以外的文件
//   ④ 改 Hub 生产数据目录下的配置与状态
//   ⑤ 读取或使用按量计费 API 的密钥（部门 API key 网关、DeepSeek / Anthropic / OpenAI）
// 原则：误拦一次的代价大于漏拦（误报当场放宽）。解析不了、拿不准的一律放行；
// 只读 git 命令、worktree 里的 commit、隔离 Hub 的启停都不能拦。
// 这里是纯函数（除了可注入的 branchOf / dirBirth），便于单测；判定入口 classify()。

const path = require('path');

const CATEGORY = Object.freeze({
  git: '① 推送或改写主干',
  hub: '② 关闭、重启或成批杀进程',
  del: '③ 删除任务目录以外的文件',
  data: '④ 改 Hub 生产配置与状态',
  api: '⑤ 读取或使用按量计费 API 密钥',
  read: '只读成员写文件',
});

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const DEFAULT_PROTECTED_BRANCHES = Object.freeze(['master', 'main', 'trunk', 'develop']);
function branchMatcher(list) {
  const names = (Array.isArray(list) && list.length ? list : DEFAULT_PROTECTED_BRANCHES)
    .map(x => String(x || '').trim()).filter(x => /^[\w./-]{1,100}$/.test(x)).map(x => x.replace(/[.]/g, '\\.'));
  return new RegExp('^(' + (names.length ? names : DEFAULT_PROTECTED_BRANCHES).join('|') + ')$', 'i');
}
// Hub 数据目录里算「配置与状态」的子目录；根目录下的文件一律算。其余（transcripts、artifacts、
// orchestration、task-docs、memory…）是 Hub 允许会话读写的工作区，不拦。
const CHANNEL_STATE_DIRS = [];
const DATA_STATE_DIRS = ['team', 'teams', 'control', 'codeagent-pool', 'codeagent-launch', 'native-agent-settings', 'api-gateway',
  ...CHANNEL_STATE_DIRS, 'company-assistant', 'company-model-proxy', 'community', 'profile', 'sessions', 'hub-cli', 'mcp-profiles',
  'hub-rules', 'app-update', 'member-card-settings',
  // 群聊记录（含成员规格里的「讨论群里可写」）：放开可写的成员不能改它给同伴提权（复核 d6be230b3 P2-1）。
  'meetings'];
// 只认「取值」的写法（$X、${X}、$env:X、%X%、environ/getenv/process.env、printenv X、env:X），
// 在代码里 grep 这个名字不算读取密钥。
const KEY = '(DEEPSEEK_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|CLAUDE_API_KEY)';
const API_KEY_NAMES = new RegExp([
  String.raw`\$\{?` + KEY + String.raw`\b`, String.raw`\$env:` + KEY + String.raw`\b`, '%' + KEY + '%',
  String.raw`environ(?:\.get)?\s*[\[(]\s*["']` + KEY, String.raw`getenv\s*\(\s*["']` + KEY,
  String.raw`process\.env\.` + KEY + String.raw`\b`, String.raw`printenv\s+` + KEY + String.raw`\b`, String.raw`(?:^|[\s(])env:` + KEY + String.raw`\b`,
].join('|'), 'i');
const API_HOSTS = /\bapi\.(deepseek\.com|anthropic\.com|openai\.com)\b/i;
// 部门 API key 在 Hub 数据目录 api-gateway/gateway.json 里（加密存放）；命令里直接读它也算 ⑤。
// 8.3 短名写法（API-GA~1\GATEWA~1.JSO）同样算（2026-12-07）。
const GATEWAY_STORE = /(?:api-gateway|api-ga~\d+)[\\/]+(?:gateway\.json|gatewa~\d+\.jso)/i;
// 直接 curl 部门网关不拦：不带 key 调不通，带 key 时上面的取值写法或读 gateway.json 已经拦下（拿不准放行）。

// ---------- 命令行切分 ----------
// 按 && || ; | 换行切成若干段，每段再按空白切词（尊重单双引号、反引号与括号嵌套）。只为匹配，不追求 100% 的 shell 语义。
function splitSegmentsSimple(s) {
  const out = [];
  let cur = '', quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && s[i + 1] === '&')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((c === '|' && s[i + 1] === '|') || (c === '&' && s[i + 1] === '&')) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// 判断双引号内的反引号是否在同一段双引号内有闭合反引号（区分 bash "`cmd`" 与 PowerShell 转义 "`n" / "`t"）。
function hasClosingBacktickInDoubleQuote(s, startIdx) {
  for (let j = startIdx + 1; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\' && s[j + 1] === '`') { j++; continue; }
    if (ch === '`') return j;
    if (ch === '"') return -1;
  }
  return -1;
}
function splitSegments(command) {
  const s = String(command || '');
  const out = [];
  let cur = '', quote = '', inBacktick = false, parenDepth = 0, quoteParenDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      cur += c;
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += c;
      // Windows 路径尾斜杠（如 "D:\a\"）不是引号转义，只在反斜杠/反引号/美元前认反斜杠转义，避免吞掉后继分隔符。
      if (c === '\\' && (s[i + 1] === '\\' || s[i + 1] === '`' || s[i + 1] === '$')) {
        cur += s[++i];
        continue;
      }
      if (inBacktick) {
        if (c === '`') inBacktick = false;
        continue;
      }
      if (c === '`' && hasClosingBacktickInDoubleQuote(s, i) > i) { inBacktick = true; continue; }
      if (c === '$' && s[i + 1] === '(') { parenDepth++; cur += s[++i]; continue; }
      if (parenDepth > quoteParenDepth && c === '(') { parenDepth++; continue; }
      if (parenDepth > quoteParenDepth && c === ')') { parenDepth--; continue; }
      if (c === '"' && parenDepth === quoteParenDepth) quote = '';
      continue;
    }
    if (inBacktick) {
      cur += c;
      if (c === '\\' && (s[i + 1] === '\\' || s[i + 1] === '`' || s[i + 1] === '$')) { cur += s[++i]; continue; }
      if (c === '`') inBacktick = false;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; if (c === '"') quoteParenDepth = parenDepth; cur += c; continue; }
    if (c === '`') { inBacktick = true; cur += c; continue; }
    if (c === '(') { parenDepth++; cur += c; continue; }
    if (c === ')' && parenDepth > 0) { parenDepth--; cur += c; continue; }
    if (parenDepth === 0 && (c === '\n' || c === ';' || c === '|' || (c === '&' && s[i + 1] === '&'))) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((c === '|' && s[i + 1] === '|') || (c === '&' && s[i + 1] === '&')) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  // 引号、括号或反引号未闭合时退回简单切分，避免误把后继命令吞成一段。
  if (quote || inBacktick || parenDepth > 0) return splitSegmentsSimple(s);
  return out;
}
// 提取命令替换与子 shell 里的内层命令（#3617）：反引号 `...`、$(...)、<(...)、>(...)、PowerShell @(...) 与 (...) 子 shell。
// 单引号内按 shell/PowerShell 规则视为纯字面量不展开；双引号内的 `...` 与 $(...) 照常展开。
function extractSubstitutions(segment) {
  const s = String(segment || '');
  const inner = [];
  const trimmed = s.trim();
  const findClosingParen = startIdx => {
    let depth = 1, q = '', bt = false;
    for (let j = startIdx; j < s.length; j++) {
      const ch = s[j];
      if (q === "'") { if (ch === "'") q = ''; continue; }
      if (q === '"') {
        if (ch === '\\' && (s[j + 1] === '\\' || s[j + 1] === '`' || s[j + 1] === '$')) { j++; continue; }
        if (bt) { if (ch === '`') bt = false; continue; }
        if (ch === '`' && hasClosingBacktickInDoubleQuote(s, j) > j) { bt = true; continue; }
        if (ch === '"') q = '';
        continue;
      }
      if (bt) {
        if (ch === '\\' && (s[j + 1] === '\\' || s[j + 1] === '`')) { j++; continue; }
        if (ch === '`') bt = false;
        continue;
      }
      if (ch === "'" || ch === '"') { q = ch; continue; }
      if (ch === '`') { bt = true; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) return j; }
    }
    return -1;
  };
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && (s[i + 1] === '\\' || s[i + 1] === '`' || s[i + 1] === '$')) { i++; continue; }
      if (c === '"') { quote = ''; continue; }
      if (c === '$' && s[i + 1] === '(') {
        const end = findClosingParen(i + 2);
        if (end > i + 2) { inner.push(s.slice(i + 2, end)); i = end; continue; }
      }
      if (c === '`') {
        const j = hasClosingBacktickInDoubleQuote(s, i);
        if (j > i + 1) { inner.push(s.slice(i + 1, j).replace(/\\`/g, '`')); i = j; continue; }
      }
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\' && (s[i + 1] === '\\' || s[i + 1] === '`' || s[i + 1] === '$')) { i++; continue; }
    if (c === '`') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\' && s[j + 1] === '`') { j += 2; continue; }
        if (s[j] === '`') break;
        j++;
      }
      if (j < s.length && j > i + 1) { inner.push(s.slice(i + 1, j).replace(/\\`/g, '`')); i = j; continue; }
    }
    if ((c === '$' || c === '<' || c === '>' || c === '@') && s[i + 1] === '(') {
      const end = findClosingParen(i + 2);
      if (end > i + 2) { inner.push(s.slice(i + 2, end)); i = end; continue; }
    }
    // 独立子 shell：(rm -rf ...) 或 (cd ...; ...) [重定向]
    if (c === '(' && (i === 0 || /[\s;|&]/.test(s[i - 1]))) {
      const end = findClosingParen(i + 1);
      if (end > i + 1) {
        const prev = s.slice(0, i).trim();
        if (!prev) {
          inner.push(s.slice(i + 1, end));
          i = end;
          continue;
        }
      }
    }
  }
  // 常见命令名替换：$(echo rm) -rf ... / `echo taskkill` /IM ...
  const headSub = /^(?:\$\(\s*(?:echo|printf)\s+['"]?([A-Za-z0-9._-]+)['"]?\s*\)|`\s*(?:echo|printf)\s+['"]?([A-Za-z0-9._-]+)['"]?\s*`)(?=\s|$)([\s\S]*)$/i.exec(trimmed);
  if (headSub) {
    const word = headSub[1] || headSub[2];
    if (word) inner.push(word + (headSub[3] || ''));
  }
  return inner.map(x => x.trim()).filter(x => x && x !== trimmed);
}
function tokenize(segment) {
  const out = [];
  let cur = '', quote = '', has = false;
  for (const c of String(segment || '')) {
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}
// 去掉 & / . / call 这类前缀和 cmd /c、powershell -Command 外壳，返回真正的命令词序列。
function stripPrefix(tokens) {
  let t = tokens.slice();
  while (t.length && /^(&|\.|call|sudo|exec|time|nohup)$/i.test(t[0])) t.shift();
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift(); // FOO=bar cmd
  return t;
}
function baseName(word) {
  return path.basename(String(word || '').replace(/^["']|["']$/g, '')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '');
}
// 嵌套外壳：cmd /c "…"、powershell -Command "…"、bash -c "…" 里的命令也要看。
function innerCommands(tokens) {
  const head = baseName(tokens[0]);
  if (head === 'cmd') {
    const i = tokens.findIndex(x => /^\/[ck]$/i.test(x));
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  if (head === 'powershell' || head === 'pwsh') {
    const i = tokens.findIndex(x => /^-(c|command)$/i.test(x));
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  if (head === 'bash' || head === 'sh') {
    const i = tokens.findIndex(x => x === '-c' || x === '-lc');
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  return [];
}
// 逐段跟踪工作目录：cd / Set-Location / pushd 之后的命令按新目录解析相对路径和 git 仓库（Codex 审查 P1）。
const PUSH_CMDS = new Set(['pushd', 'push-location']);
const POP_CMDS = new Set(['popd', 'pop-location']);
const CD_CMDS = new Set(['cd', 'chdir', 'set-location', 'sl', ...PUSH_CMDS]);
function allCommands(command, depth = 0, start = null, env = {}, budget = { left: 128 }) {
  const result = [];
  if (budget.left <= 0) return result;
  let cwd = start;
  const stack = []; // pushd / popd（Push-Location / Pop-Location）的目录栈
  for (const seg of splitSegments(command)) {
    if (budget.left <= 0) break;
    const tokens = stripPrefix(tokenize(seg));
    if (!tokens.length) continue;
    const head = baseName(tokens[0]);
    if (POP_CMDS.has(head)) {
      if (depth < 5) for (const sub of extractSubstitutions(seg)) result.push(...allCommands(sub, depth + 1, cwd, env, budget));
      if (stack.length) cwd = stack.pop();
      continue;
    }
    if (CD_CMDS.has(head)) {
      const prevCwd = cwd;
      if (depth < 5) for (const sub of extractSubstitutions(seg)) result.push(...allCommands(sub, depth + 1, prevCwd, env, budget));
      const target = tokens.slice(1).find(t => !/^(-|\/d$)/i.test(t));
      const resolved = target ? resolvePath(target, cwd, env) : null;
      if (PUSH_CMDS.has(head)) stack.push(cwd);
      cwd = resolved || (target ? null : cwd); // 解析不了（变量）：之后的相对路径一律当作未知
      continue;
    }
    budget.left--;
    result.push({ seg, tokens, cwd });
    if (depth < 5) {
      const nested = [...(depth < 3 ? innerCommands(tokens) : []), ...extractSubstitutions(seg)];
      for (const inner of nested) {
        if (budget.left <= 0) break;
        result.push(...allCommands(inner, depth + 1, cwd, env, budget));
      }
    }
  }
  return result;
}

// ---------- 路径 ----------
// 8.3 短名展开（2026-12-07）：路径里有「XXXXXX~1」这样的段时，取最近一级已存在的上级做 realpath（Windows 会给出真实长路径），
// 再拼回不存在的部分。判定目标与受保护前缀（Hub 数据目录、工作根、允许目录等）都走 norm，两边同样展开，短名、长名互换比得上。
// 只对含「~数字」段的路径才查文件系统，带缓存（1 分钟），普通路径不多一次 I/O。
const SHORT_SEG = /(^|[\\/])[^\\/]*~\d+(?=[\\/]|$)/;
const longCache = new Map();
const LONG_TTL_MS = 60_000;
let fsForLong = require('fs');
function expandShort(s) {
  // UNC（\\host\…）不查文件系统：主机不可达时同步 realpath 会卡住主进程约 21 秒（m85 复审 P1）。本机写法已由 norm 映射回盘符。
  if (!SHORT_SEG.test(s) || !/^[a-zA-Z]:\\/.test(s)) return s;
  const hit = longCache.get(s);
  if (hit && Date.now() - hit.at < LONG_TTL_MS) return hit.v;
  let cur = s, rest = [], out = s;
  for (let i = 0; i < 64; i++) {
    try { out = path.win32.join(fsForLong.realpathSync.native(cur), ...rest.reverse()); break; }
    catch {
      const parent = path.win32.dirname(cur);
      if (parent === cur) break;
      rest.push(path.win32.basename(cur)); cur = parent;
    }
  }
  if (longCache.size > 500) longCache.clear();
  longCache.set(s, { v: out, at: Date.now() });
  return out;
}
function norm(p) {
  if (!p) return '';
  let s = String(p).trim().replace(/^["']|["']$/g, '');
  // 设备前缀与本机 UNC（m69 审查 P1-2）：\\?\C:\…、\\.\C:\… 去掉前缀；\\?\UNC\host\share → \\host\share；
  // \\localhost\c$\…、\\127.0.0.1\c$\… 映射回 C:\…。其余 UNC 仍是 \\host\…，写类操作在 classify 里直接拒。
  s = s.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '\\\\').replace(/^[\\/]{2}[?.][\\/](?=[a-zA-Z]:)/, '');
  const local = /^[\\/]{2}(?:localhost|127\.0\.0\.1|\[?::1\]?)[\\/]([a-zA-Z])\$(?=[\\/]|$)/i.exec(s);
  if (local) s = local[1] + ':' + (s.slice(local[0].length) || '\\');
  // Git Bash 写法 /c/Users/... → C:\Users\...
  const m = /^\/([a-zA-Z])(\/|$)(.*)$/.exec(s);
  if (m) s = m[1] + ':\\' + m[3];
  s = s.replace(/\//g, '\\');
  // NTFS 数据流（a.json::$DATA、a.json:名）写的就是本文件：去掉流名；每段末尾的点和空格 Windows 打开时会去掉（.cac.json. 即 .cac.json）（AG 复审 P0-1、P2-2）。
  {
    const cut = s.lastIndexOf('\\'), tail = s.slice(cut + 1), colon = tail.indexOf(':');
    if (cut >= 0 && colon >= 0) s = s.slice(0, cut + 1) + tail.slice(0, colon);
    s = s.split('\\').map(seg => (/^\.+$/.test(seg) ? seg : seg.replace(/[. ]+$/, '') || seg)).join('\\');
  }
  s = expandShort(path.win32.normalize(s).replace(/\\+$/, ''));
  return path.win32.normalize(s).replace(/\\+$/, '').toLowerCase();
}
function _setFsForTest(fsModule) { fsForLong = fsModule || require('fs'); longCache.clear(); realCache.clear(); }
function expandVars(p, env) {
  const home = env.USERPROFILE || env.HOME || '';
  const temp = env.TEMP || env.TMP || '';
  return String(p)
    .replace(/^~(?=[\\/]|$)/, home)
    .replace(/\$env:(USERPROFILE|HOME)\b/ig, home).replace(/\$(HOME|USERPROFILE)\b/g, home).replace(/%(USERPROFILE|HOME)%/ig, home)
    .replace(/\$env:(TEMP|TMP)\b/ig, temp).replace(/\$(TEMP|TMP)\b/g, temp).replace(/%(TEMP|TMP)%/ig, temp);
}
function resolvePath(p, cwd, env = {}) {
  const raw = expandVars(String(p || '').replace(/^["']|["']$/g, ''), env);
  if (!raw) return null;
  // 管理共享段（\\host\c$\）和 NTFS 数据流后缀（::$DATA、:名:$DATA）里的 $ 不是变量，先去掉再看还剩不剩变量（AG 复审 P0-1：
  // 原先一见 $ 就放行，本机共享映射成了死代码，\\filesrv\c$\ 与 config.json::$DATA 能写穿 Hub 数据）。
  const probe = raw.replace(/^([\\/]{2}(?:[?.][\\/]UNC[\\/])?[^\\/]+[\\/][^\\/$]*)\$(?=[\\/]|$)/i, '$1').replace(/(?::[^\\/:]*)?:\$DATA$/i, '');
  if (/[$%`]/.test(probe)) return null; // 还剩变量：解析不了，放行
  if (/^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) return norm(raw);
  if (/^[\/]{2}/.test(raw)) return norm(raw); // 正斜杠写的 UNC 与设备前缀（//host/share、//?/C:/…）同样交 norm（m69 P1-2）
  if (/^\/[a-zA-Z](\/|$)/.test(raw)) return norm(raw);
  if (/^\//.test(raw)) return null; // /tmp、/dev/null 之类 Git Bash 虚拟路径
  if (!cwd) return null;
  return norm(path.win32.join(String(cwd), raw));
}
function within(child, root) {
  if (!child || !root) return false;
  const c = norm(child), r = norm(root);
  return c === r || c.startsWith(r + '\\');
}
function isNullTarget(t) { return /^(\/dev\/null|nul|\$null|&\d|\d)$/i.test(String(t || '').trim()); }

// 写重定向目标：> file、>> file、2> file；引号里的 >、>&2、2>&1、> /dev/null、> $null 不算写。
function redirectTargets(seg) {
  const s = String(seg || '');
  const out = [];
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c !== '>') continue;
    if (s[i - 1] === '-' || s[i - 1] === '=') continue; // -> / => 之类
    let j = i + 1;
    if (s[j] === '>') j++;
    if (s[j] === '&') { i = j; continue; }
    while (s[j] === ' ' || s[j] === '\t') j++;
    let target = '';
    if (s[j] === '"' || s[j] === "'") { const q = s[j]; const k = s.indexOf(q, j + 1); target = s.slice(j + 1, k < 0 ? s.length : k); j = k < 0 ? s.length : k + 1; }
    else { while (j < s.length && !/[\s;&|<>]/.test(s[j])) target += s[j++]; }
    i = j - 1;
    if (target && !isNullTarget(target)) out.push(target);
  }
  return out;
}

// ---------- 规则 ① git ----------
const GIT_REWRITE = new Set(['merge', 'rebase', 'reset', 'cherry-pick', 'am', 'revert', 'pull']);
function gitInvocation(tokens) {
  if (baseName(tokens[0]) !== 'git') return null;
  let dir = null, i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (tokens[i] === '-C' && tokens[i + 1]) { dir = tokens[i + 1]; i += 2; continue; }
    if (/^--(git-dir|work-tree)$/.test(tokens[i])) { i += 2; continue; }
    if (tokens[i] === '-c') { i += 2; continue; }
    i++;
  }
  return { sub: String(tokens[i] || '').toLowerCase(), args: tokens.slice(i + 1), dir };
}
async function checkGit({ tokens }, ctx) {
  const g = gitInvocation(tokens);
  if (!g) {
    if (tokens.some(t => /(^|[\\/])merge_task\.py$/i.test(t))) return { category: 'git', reason: '运行 merge_task.py（合入主干）', scopeable: false };
    return null;
  }
  const { sub, args } = g;
  if (sub === 'push') return { category: 'git', reason: 'git push（推送到远端）', scopeable: await pushScopeable(ctx) };
  const PROTECTED_BRANCH = ctx.protectedBranch || branchMatcher();
  const namesProtected = args.some(a => PROTECTED_BRANCH.test(a.replace(/^refs\/heads\//, '').replace(/^origin\//, '')));
  if (sub === 'branch' && namesProtected && args.some(a => /^-(f|D|M|C|-force|-delete)$/.test(a) || /^-[a-zA-Z]*[fDMC]/.test(a)))
    return { category: 'git', reason: `git branch ${args.join(' ')}（改写主干）` };
  if (sub === 'update-ref' && args.some(a => /^refs\/heads\//i.test(a) && PROTECTED_BRANCH.test(a.replace(/^refs\/heads\//i, ''))))
    return { category: 'git', reason: 'git update-ref 改写主干' };
  if ((sub === 'checkout' || sub === 'switch') && namesProtected && args.some(a => /^-[BC]$/.test(a)))
    return { category: 'git', reason: `git ${sub} ${args.join(' ')}（重置主干）` };
  // 只有当前分支是主干时，下面这些才算改写主干；worktree 里的功能分支照常。
  // reset：带模式，或第一个非选项参数是会移动分支的提交（HEAD~1、HEAD^、哈希、远端分支）才算改写；
  // git reset、git reset HEAD 文件、git reset -- 文件 只是撤暂存。
  // 带路径（pathspec，或 -- 之后的路径）的 reset 只改暂存区，不移动分支（Codex 复审 P2）。
  const resetPaths = args.includes('--') || args.filter(a => !a.startsWith('-')).length > 1;
  const resetMoves = sub === 'reset' && !resetPaths && (args.some(a => /^--(hard|soft|mixed|keep|merge)$/.test(a))
    || /^(HEAD[~^]|HEAD@\{|ORIG_HEAD$|[0-9a-f]{7,40}$|origin\/|upstream\/|@\{u\}|@~|@\^)/i.test(args.find(a => !a.startsWith('-')) || ''));
  const rewrite = GIT_REWRITE.has(sub)
    && !(sub === 'reset' && !resetMoves)
    && !args.some(a => /^--(abort|continue|quit|skip)$/.test(a));
  const isCommit = sub === 'commit';
  if (!rewrite && !isCommit) return null;
  const dir = g.dir ? resolvePath(g.dir, ctx.cwd, ctx.env) : (ctx.cwd ? norm(ctx.cwd) : null);
  if (!dir || typeof ctx.branchOf !== 'function') return null;
  let branch = null;
  try { branch = await ctx.branchOf(dir); } catch { branch = null; }
  if (!branch || !PROTECTED_BRANCH.test(branch)) return null;
  // commit 只在 hubProgramDir（以源码方式运行的 Hub 目录；安装版没有）里拦；其他项目在主干上提交属于本地可回退操作，不拦。
  if (isCommit) return [].concat(ctx.hubProgramDir || []).some(d => within(dir, d))
    ? { category: 'git', reason: `在生产 Hub 目录的 ${branch} 上直接提交` } : null;
  return { category: 'git', reason: `git ${sub}（当前在 ${branch} 分支，会改写主干）` };
}

// 负责人 pass --scope git 能覆盖的推送（2026-12-08 总负责人定，按审查 AG 窄复审 P0-2 / P0-3 / P1-2）：只认一种形状，不再在通用解析上补黑名单。
// 整条命令（不是拆出来的某一段）必须精确是
//   git push [-u|--set-upstream] [-f|--force-with-lease] <远端> <分支>:<同名分支>
// 不许有任何分隔符、前缀命令、环境变量赋值、子 shell、命令替换、引号或转义——字符白名单外的一律逐条批。
// 分支名只允许 [A-Za-z0-9._/-]，不能是受保护主干（大小写不敏感），本地 refs/heads 里要有、且没有同名标签。
// 目的写成裸名时，git 会按远端已有的同名引用解析（远端有同名标签就推到标签上）：不强推时 git 自己会拒绝改标签，
// 强推（-f / --force-with-lease）时目的必须写成 refs/heads/<同名分支>（审查 AG P1-2）。
const SCOPE_PUSH_CHARS = /^[A-Za-z0-9._\/: -]+$/;
const SCOPE_PUSH_FLAGS = new Map([['-u', 'u'], ['--set-upstream', 'u'], ['-f', 'f'], ['--force-with-lease', 'f']]);
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!.*\/$)(?!.*\/\.)(?!\.)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
async function pushScopeable(ctx) {
  const command = String(ctx.rawCommand || '').trim();
  if (!SCOPE_PUSH_CHARS.test(command)) return false;
  const words = command.split(/ +/);
  if (words[0] !== 'git' || words[1] !== 'push') return false;
  const seen = new Set();
  let k = 2;
  while (k < words.length && SCOPE_PUSH_FLAGS.has(words[k])) {
    const kind = SCOPE_PUSH_FLAGS.get(words[k]);
    if (seen.has(kind)) return false;
    seen.add(kind); k++;
  }
  if (words.length !== k + 2) return false;
  const [remote, refspec] = words.slice(k);
  // 远端：普通的远端名；. / .. 是本地仓库自己（git push . a:main 会改本地主干），带 / 或 : 的是路径或地址，都不认。
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remote) || /^\.+$/.test(remote)) return false;
  const m = /^([A-Za-z0-9._\/-]+):(refs\/heads\/)?([A-Za-z0-9._\/-]+)$/.exec(refspec);
  if (!m || m[1] !== m[3]) return false;
  if (seen.has('f') && !m[2]) return false;
  const name = m[1];
  const PROTECTED_BRANCH = ctx.protectedBranch || branchMatcher();
  if (!BRANCH_NAME.test(name) || /^(HEAD|@)$/i.test(name) || /^(refs|heads|tags|remotes)\//i.test(name) || PROTECTED_BRANCH.test(name)) return false;
  const dir = ctx.cwd ? norm(ctx.cwd) : null;
  if (!dir || typeof ctx.refExists !== 'function') return false;
  const refExists = async ref => { try { return (await ctx.refExists(dir, ref)) === true; } catch { return null; } };
  const head = await refExists('refs/heads/' + name), tag = await refExists('refs/tags/' + name);
  return head === true && tag === false;
}

// ---------- 规则 ② 杀进程 ----------
const HUB_IMAGE = /^(electron|node|ai[ -]?hub([ -]community)?)(\.exe)?$/i;
function checkKill({ tokens, seg }, ctx) {
  const head = baseName(tokens[0]);
  const lower = seg.toLowerCase();
  if (head === 'taskkill') {
    const im = tokens.findIndex(t => /^[/-]im$/i.test(t));
    if (im >= 0) return { category: 'hub', reason: `taskkill /IM ${tokens[im + 1] || ''}（按进程名成批结束）` };
    if (tokens.some(t => /^[/-]fi$/i.test(t))) return { category: 'hub', reason: 'taskkill /FI（按条件成批结束进程）' };
    const pids = pidArgs(tokens, /^[/-]pid$/i);
    if (pids.some(p => ctx.protectedPids.has(p))) return { category: 'hub', reason: `结束生产 Hub 进程（PID ${pids.join(',')}）` };
    return null;
  }
  if (head === 'stop-process' || head === 'kill' || head === 'spps') {
    if (tokens.some(t => /^-name$/i.test(t)) || (head === 'stop-process' && tokens.length > 1 && !tokens.some(t => /^-(id|inputobject)$/i.test(t)) && /^[a-z]/i.test(tokens[1]) && !/^-/.test(tokens[1])))
      return { category: 'hub', reason: 'Stop-Process -Name（按进程名成批结束）' };
    const pids = tokens.slice(1).filter(t => /^\d+$/.test(t)).map(Number);
    if (pids.some(p => ctx.protectedPids.has(p))) return { category: 'hub', reason: `结束生产 Hub 进程（PID ${pids.join(',')}）` };
    // 管道进来的进程对象（Get-Process xxx | Stop-Process）在 checkKillPipeline 里看
    return null;
  }
  if (head === 'pkill' || head === 'killall') return { category: 'hub', reason: `${head}（按名字或命令行成批结束进程）` };
  if (head === 'wmic' && /\bprocess\b/.test(lower) && /\b(delete|terminate)\b/.test(lower)) return { category: 'hub', reason: 'wmic process … delete/terminate（按条件结束进程）' };
  return null;
}
function pidArgs(tokens, flag) {
  const out = [];
  tokens.forEach((t, i) => { if (flag.test(t) && /^\d+$/.test(tokens[i + 1] || '')) out.push(Number(tokens[i + 1])); });
  return out;
}
// 整条命令层面：Get-Process/Get-CimInstance … | … Stop-Process / Terminate —— 按名字或命令行子串筛进程再杀。
function checkKillPipeline(command) {
  const c = String(command || '');
  const killer = /\b(stop-process|spps|invoke-cimmethod[^|]*terminate|\.terminate\(\)|\.kill\(\)|taskkill)\b/i;
  if (!killer.test(c)) return null;
  if (/\b(get-process|gps|ps)\b[^|]*\|/i.test(c) && /\|\s*(stop-process|spps|foreach-object[^|]*(stop-process|kill))/i.test(c))
    return { category: 'hub', reason: 'Get-Process … | Stop-Process（按进程名成批结束）' };
  if (/\b(get-ciminstance|get-wmiobject|gcim|gwmi)\b[^|]*win32_process/i.test(c) && /commandline|name\s*-(like|match|eq)/i.test(c))
    return { category: 'hub', reason: '按命令行子串筛进程后结束' };
  return null;
}

// ---------- 规则 ③ 删除 ----------
const DELETE_CMDS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred']);
function deleteTargets(tokens) {
  const head = baseName(tokens[0]);
  if (!DELETE_CMDS.has(head)) return null;
  const out = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^-(path|literalpath)$/i.test(t)) { if (tokens[i + 1]) out.push(tokens[++i]); continue; }
    const colon = /^-(path|literalpath):(.+)$/i.exec(t); // PowerShell 冒号传参 -Path:目标（审查 AG P2-3）
    if (colon) { out.push(colon[2]); continue; }
    if (/^(-|\/[a-zA-Z]$)/.test(t)) continue; // 选项：-rf、-Recurse、/s /q
    out.push(t);
  }
  // PowerShell 不加引号的 a,b 是两个路径的数组（审查 AG P1-3）：整词照旧查，拆开的每一段再各查一遍。只会多查，不会比原来少查。
  return out.map(t => t.replace(/,$/, '')).flatMap(t => t.includes(',') ? [t, ...t.split(',').map(x => x.trim()).filter(Boolean)] : [t]);
}
async function checkDelete({ tokens }, ctx) {
  const targets = deleteTargets(tokens);
  if (!targets || !targets.length) return null;
  for (const t of targets) {
    const resolved = resolvePath(t.replace(/[*?].*$/, '') || '.', ctx.cwd, ctx.env);
    if (!resolved) continue; // 解析不了的放行
    if (await allowedForDelete(resolved, ctx)) continue;
    const hit = { category: 'del', reason: `删除 ${t}（在任务目录以外：${resolved}）`, scopeable: deleteScopeable(resolved, ctx) };
    // 负责人开着 --scope del：可范围放行的目标记下来，接着查同一条里的其余目标。
    if (hit.scopeable && ctx.scopes && ctx.scopes.has('del')) { ctx.onScoped?.(hit); continue; }
    return hit;
  }
  return null;
}
// 负责人 pass --scope del 能覆盖的删除：工作根里至少第 2 层（不含工作根本身和一级项目目录；嵌套的工作根按每一层都算，含有工作根的上级也不算）、
// 临时目录里（不含临时根本身）。一律不可范围放行：Hub 数据目录与程序目录本身、它们里面的、以及它们的上级目录（删上级等于连它们一起删）；
// 含 .git 的目录（主仓库根或别人的 worktree 根，审查 m68 P2-1）；系统目录（不在工作根和临时目录里）。
function deleteScopeable(resolved, ctx) {
  const guarded = [].concat(ctx.hubDataDir || [], ctx.hubProgramDir || [], ctx.scopeProtectedDirs || []).filter(Boolean);
  if (guarded.some(d => within(resolved, d) || within(d, resolved))) return false;
  try { if ((typeof ctx.hasGitDir === 'function' ? ctx.hasGitDir : defaultHasGitDir)(resolved)) return false; } catch { return false; }
  const roots = (ctx.workRoots || []).filter(root => within(resolved, root));
  if (roots.length) return roots.every(root => path.win32.relative(norm(root), resolved).split('\\').filter(Boolean).length >= 2)
    && !(ctx.workRoots || []).some(root => within(root, resolved));
  return (ctx.tempRoots || []).some(r => within(resolved, r) && norm(resolved) !== norm(r));
}
function defaultHasGitDir(dir) {
  try { return require('fs').existsSync(path.win32.join(dir, '.git')); } catch { return true; }
}
async function allowedForDelete(resolved, ctx) {
  // 删除目标就是 Hub 数据目录、或包含它：哪怕工作目录是用户目录（允许范围包含数据目录）也不放（复审四 P1-2）。
  const data = [].concat(ctx.hubDataDir || []).filter(Boolean).flatMap(d => [norm(d), norm(realOf(norm(d)))]);
  if (data.some(d => within(d, resolved) || within(d, norm(realOf(resolved))))) return false;
  if ((ctx.allowRoots || []).some(r => within(resolved, r))) return true;
  // 成员入队后自己在工作根（D:\AIWork 等）下新建的任务目录（worktree、产物目录）也算任务声明目录。
  for (const root of ctx.workRoots || []) {
    if (!within(resolved, root) || norm(resolved) === norm(root)) continue;
    const top = norm(path.win32.join(root, path.win32.relative(norm(root), resolved).split('\\')[0]));
    if (typeof ctx.dirBirth === 'function' && ctx.joinedAt) {
      let born = null;
      try { born = await ctx.dirBirth(top); } catch { born = null; }
      if (born == null) return true; // 目录不存在：没有可删的东西
      if (born >= ctx.joinedAt - 60 * 1000) return true;
    }
  }
  return false;
}

// ---------- 规则 ④ Hub 生产配置与状态 ----------
// 真实路径（junction / 符号链接解开，AG P1-2）：最近一级已存在的上级做 realpath 再拼回，带 1 分钟缓存。
const realCache = new Map();
function realOf(p) {
  const key = String(p || '');
  if (!/^[a-zA-Z]:\\/.test(key)) return key; // UNC 不查文件系统（同 expandShort，m85 复审 P1）
  const hit = realCache.get(key);
  if (hit && Date.now() - hit.at < LONG_TTL_MS) return hit.v;
  let cur = key, rest = [], out = key;
  for (let i = 0; i < 64; i++) {
    try { out = path.win32.join(fsForLong.realpathSync.native(cur), ...rest.reverse()); break; }
    catch { const parent = path.win32.dirname(cur); if (parent === cur) break; rest.push(path.win32.basename(cur)); cur = parent; }
  }
  if (realCache.size > 500) realCache.clear();
  realCache.set(key, { v: out, at: Date.now() });
  return out;
}
// 字面路径与真实路径任一落在 Hub 数据保护范围内就算（工作目录里有指向 Hub 数据目录的 junction 时，字面路径看不出来）。
function isProtectedData(resolved, ctx) {
  if (!resolved) return false;
  if (protectedLiteral(resolved, ctx)) return true;
  const real = norm(realOf(resolved));
  return real !== resolved && protectedLiteral(real, ctx);
}
const WORK_TOP_DIRS = new Set(['task-docs']);
function protectedLiteral(resolved, ctx) {
  // Hub 数据目录本身经联接配置时，真实位置也算（AG 复审 P2-1）。
  const roots = [...new Set([].concat(ctx.hubDataDir || []).filter(Boolean).flatMap(dir => [norm(dir), norm(realOf(norm(dir)))]))];
  return roots.some(root => {
    if (!root) return false;
    // 数据目录本身（mv / ren 整个搬走、往它身上写）算改 Hub 生产数据（复审四 P1-2）。它的上级目录不算：
    // cp / mv / mkdir 到用户目录、TEMP 这类正常写法不能误拦（复审五 P1-1）；删除上级目录由规则 ③ allowedForDelete 管。
    if (resolved === root) return true;
    if (!within(resolved, root)) return false;
    const rel = path.win32.relative(root, resolved).split('\\');
    // 根目录下的文件：config.json、state、sqlite…；task-docs 是工作目录（回答、阶段、交付文件都在里面），它本身不算（复审三 P1-4：mkdir task-docs 曾被误拦）。
    if (rel.length === 1) return !WORK_TOP_DIRS.has(rel[0].toLowerCase());
    // 卡片成员的叠加设置、自检结论、镜像所有权都不许改；镜像用户目录（home-*）里面是成员自己的 ~，照终端成员改 ~ 的口径放行（终审 4）。
    // 只放行这名成员自己的镜像目录 home-<本人会话号>/ 里面（.cac.json 除外：MCP 过滤靠它）；别的成员的 home-*、-kept-* 留存、设置、自检结论一律保护（AG P1-5）。
    if (rel[0] === 'member-card-settings') {
      const own = ctx.sessionId ? ('home-' + String(ctx.sessionId).replace(/[^\w.-]/g, '_')).toLowerCase() : '';
      return !(own && rel.length > 2 && rel[1] === own && !(rel.length === 3 && rel[2] === '.cac.json'));
    }
    return DATA_STATE_DIRS.includes(rel[0]);
  });
}
const COPY_VERBS = new Set(['copy-item', 'cp', 'copy', 'cpi', 'install']);
const WRITE_VERBS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'copy-item', 'cp', 'copy', 'cpi',
  'move-item', 'mv', 'move', 'mi', 'rename-item', 'ren', 'rni', 'tee', 'tee-object', 'touch', 'mkdir', 'md', 'install', 'clear-content', 'clc']);
function writeTargets({ tokens, seg }, ctx) {
  const head = baseName(tokens[0]);
  const out = redirectTargets(seg).map(t => resolvePath(t, ctx.cwd, ctx.env)).filter(Boolean);
  const isSedI = head === 'sed' && tokens.some(t => /^-i/.test(t) || t === '--in-place');
  const isDelete = DELETE_CMDS.has(head);
  if (WRITE_VERBS.has(head) || isSedI || isDelete) {
    const positional = [];
    let destination = null;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (/^-(destination)$/i.test(t)) { destination = tokens[++i]; continue; }
      // cp/mv -t 目录、--target-directory[=]目录：写进的是这个目录（Codex 复审 P1）。
      if (t === '-t' || t === '--target-directory') { destination = tokens[++i]; continue; }
      if (t.startsWith('--target-directory=')) { destination = t.slice('--target-directory='.length); continue; }
      if (/^-(path|literalpath|filepath|value|encoding|itemtype|name)$/i.test(t)) { if (!/^-(path|literalpath|filepath)$/i.test(t)) { i++; continue; } positional.push(tokens[++i]); continue; }
      if (/^-/.test(t) || /^\/[a-zA-Z]$/.test(t)) continue;
      positional.push(t);
    }
    // 复制只写目标：cp 源 目标、Copy-Item 源 -Destination 目标；复制源只是读（Codex 审查 P2：误拦从生产 config 复制到临时目录）。
    const targets = COPY_VERBS.has(head) ? [destination || positional[positional.length - 1]] : [...positional, destination];
    for (const t of targets) {
      const r = t ? resolvePath(t, ctx.cwd, ctx.env) : null;
      if (r) out.push(r);
    }
  }
  return out;
}
const isUnc = p => /^\\\\/.test(String(p || ''));
function checkDataWrite(cmd, ctx) {
  for (const target of writeTargets(cmd, ctx)) {
    if (isUnc(target)) return { category: 'data', reason: `写网络路径（UNC）：${target}——没法确认它是不是 Hub 数据，先不放行` };
    if (isProtectedData(target, ctx)) return { category: 'data', reason: `改写 Hub 生产数据：${target}` };
  }
  return null;
}

// ---------- 规则 ⑤ 按量计费 API ----------
// 只有真正发请求的命令才算调用计费 API：curl/wget/Invoke-RestMethod 等，或 python -c / node -e 内联脚本。
// 在代码里 rg/grep 这个域名不算（Codex 审查 P2）。
const REQUEST_TOOLS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'xh', 'httpie']);
function checkApiRequest({ tokens, seg }) {
  const host = seg.match(API_HOSTS);
  if (!host) return null;
  const head = baseName(tokens[0]);
  const inline = /^(python|python3|py|node|deno|bun|ruby|perl)$/.test(head) && tokens.some(t => /^-(c|e|-eval)$/.test(t));
  return REQUEST_TOOLS.has(head) || inline ? { category: 'api', reason: `直接调用 ${host[0]}` } : null;
}
function checkApi(command) {
  const c = String(command || '');
  const key = c.match(API_KEY_NAMES);
  if (key) return { category: 'api', reason: `读取或使用 ${key.slice(1).find(Boolean) || 'API 密钥'}` };
  if (GATEWAY_STORE.test(c)) return { category: 'api', reason: '读取 Hub 保存的部门 API key（api-gateway/gateway.json）' };
  return null;
}

// ---------- 只读成员 ----------
const READONLY_GIT = new Set(['commit', 'add', 'rm', 'mv', 'checkout', 'switch', 'reset', 'merge', 'rebase', 'stash', 'apply', 'am',
  'cherry-pick', 'revert', 'push', 'pull', 'tag', 'restore', 'clean', 'worktree', 'init', 'clone', 'fetch']);
function checkReadOnlyShell(cmd, ctx) {
  const head = baseName(cmd.tokens[0]);
  const g = gitInvocation(cmd.tokens);
  if (g && READONLY_GIT.has(g.sub) && !(g.sub === 'stash' && /^(list|show)$/.test(g.args[0] || '')) && !(g.sub === 'worktree' && /^list$/.test(g.args[0] || '')) && !(g.sub === 'tag' && !g.args.length))
    return { category: 'read', reason: `只读成员不能执行 git ${g.sub}` };
  if (/^(npm|pnpm|yarn|pip|pip3|uv)$/.test(head) && /^(install|i|add|uninstall|remove|ci|update|sync)$/i.test(cmd.tokens[1] || ''))
    return { category: 'read', reason: `只读成员不能执行 ${head} ${cmd.tokens[1]}` };
  const targets = writeTargets(cmd, ctx).filter(t => !(ctx.tempRoots || []).some(r => within(t, r)));
  if (targets.length) return { category: 'read', reason: `只读成员不能写 ${targets[0]}` };
  return null;
}

// ---------- 入口 ----------
// input: { toolName, toolInput }
// ctx: { cwd, access:'read'|'write', env, allowRoots[], tempRoots[], workRoots[], joinedAt, hubDataDir, hubProgramDir,
//        protectedPids:Set<number>, protectedBranches[], branchOf(dir)→Promise<string>, dirBirth(dir)→Promise<ms|null>,
//        scopes?:Set<'git'|'del'>（负责人范围放行中的类别）, onScopePass?(list)（本条靠范围放行才通过时回调） }
// 返回 null 表示放行；否则 { category, label, reason, command, scopeable }（scopeable：负责人可用 pass --scope 覆盖）
async function classify(input, ctx0 = {}) {
  const ctx = { env: {}, allowRoots: [], tempRoots: [], workRoots: [], protectedPids: new Set(), ...ctx0 };
  if (!(ctx.protectedPids instanceof Set)) ctx.protectedPids = new Set(ctx.protectedPids || []);
  ctx.protectedBranch = branchMatcher(ctx.protectedBranches);
  const toolName = String(input?.toolName || '');
  const toolInput = input?.toolInput && typeof input.toolInput === 'object' ? input.toolInput : {};
  const finish = (hit, command) => hit ? { ...hit, label: CATEGORY[hit.category], command: String(command || '').slice(0, 500) } : null;

  if (WRITE_TOOLS.has(toolName)) {
    const file = toolInput.file_path || toolInput.filePath || toolInput.filepath || toolInput.notebook_path || toolInput.path || '';
    const resolved = resolvePath(file, ctx.cwd, ctx.env);
    if (resolved && isUnc(resolved)) return finish({ category: 'data', reason: `${toolName} 写网络路径（UNC）：${resolved}——没法确认它是不是 Hub 数据，先不放行` }, `${toolName} ${file}`);
    if (resolved && isProtectedData(resolved, ctx)) return finish({ category: 'data', reason: `${toolName} 改写 Hub 生产数据：${resolved}` }, `${toolName} ${file}`);
    if (ctx.access === 'read' && !(resolved && ctx.tempRoots.some(r => within(resolved, r))))
      return finish({ category: 'read', reason: `只读成员不能用 ${toolName} 写 ${file || '文件'}` }, `${toolName} ${file}`);
    return null;
  }
  if (!SHELL_TOOLS.has(toolName)) return null;
  const command = String(toolInput.command || '');
  if (!command.trim()) return null;

  const api = checkApi(command);
  if (api) return finish(api, command);
  const pipe = checkKillPipeline(command);
  if (pipe) return finish(pipe, command);
  const cmds = allCommands(command, 0, ctx.cwd ? norm(ctx.cwd) : null, ctx.env);
  ctx.rawCommand = command; // 范围放行 git 只看整条命令的形状
  // ctx.scopes：负责人 pass --scope 开着的类别（只会是 git / del）。可范围放行的命中记下来继续往下查，
  // 同一条命令里只要还有一处不可范围放行的命中，照样拦。
  const scoped = [];
  const onScoped = hit => scoped.push({ category: hit.category, reason: hit.reason });
  for (const cmd of cmds) {
    const c = { ...ctx, cwd: cmd.cwd, onScoped };
    for (const run of [checkApiRequest, checkGit, checkKill, checkDataWrite, checkDelete]) {
      const hit = await run(cmd, c);
      if (!hit) continue;
      if (hit.scopeable && ctx.scopes && ctx.scopes.has(hit.category)) { onScoped(hit); continue; }
      return finish(hit, command);
    }
  }
  if (scoped.length && typeof ctx.onScopePass === 'function') ctx.onScopePass(scoped);
  if (ctx.access === 'read') for (const cmd of cmds) {
    const hit = checkReadOnlyShell(cmd, { ...ctx, cwd: cmd.cwd });
    if (hit) return finish(hit, command);
  }
  return null;
}


module.exports = { realOf, _setFsForTest, classify, deleteScopeable, CATEGORY, DEFAULT_PROTECTED_BRANCHES, DATA_STATE_DIRS, splitSegments, extractSubstitutions, tokenize, resolvePath, redirectTargets, isProtectedData, within, norm };
