'use strict';
// 卡片成员的工具守卫（2026-12-05）：组队、群聊的 CodeAgent 成员走卡片时，工具在本成员专用的 serve 进程里执行
//（core/member-card-serve.js），终端方式那条 PreToolUse hook（core/workspace-guard.js）在 serve 下不执行（真机 12-05 核实）。
// 硬规则写在 serve 的叠加设置 permissions.deny 里；其余走 serve 的权限请求：成员会话用「每步确认」（permission_mode=default），
// serve 每次要执行非只读命令、改文件都先问；卡片在 Hub 进程内把请求交给成员守卫（main/team/member-guard.js checkCard）。
//   放行 → 回「仅这次」（不回「本会话都允许」，免得之后的危险命令被一并放过）；
//   拦下 → 回「拒绝」并附原因；守卫已叫醒负责人；卡片上留一行说明。
// 安全网（toolRanUngated）：受守卫的工具没经过权限请求就执行了（serve 自带放行名单、版本行为变化），
// 按守卫重判一次；该拦的说明守卫在这台 serve 上不可靠，由卡片请 Hub 把这个成员改回终端（终端有 hook 守卫）。
// 判定出错（守卫抛错、本地 hook 超时或起不来）一律拒，并由卡片把这名成员改回终端（P1-1）：卡片没有 hook 兜底，不能「出错放行」。
// 补丁类工具（patch / apply_patch）：从补丁头里取出每个要改的文件逐一判定；一个也取不出时一律拒（P1-2）。

// serve 的权限名 → 成员守卫认的工具名（core/member-guard-rules.js WRITE_TOOLS / SHELL_TOOLS）。
const TOOL_NAMES = Object.freeze({
  bash: 'Bash', shell: 'Bash', powershell: 'PowerShell', edit: 'Edit', write: 'Write', multiedit: 'MultiEdit',
  notebookedit: 'NotebookEdit', patch: 'Edit', apply_patch: 'Edit', applypatch: 'Edit',
  // serve 报的权限名是小写（webfetch）：统一成 hook 认的写法，外发判定与终端同口径（复审 R-B4）。
  webfetch: 'WebFetch', web_fetch: 'WebFetch',
});
const GUARDED = new Set(['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function toolName(permission) {
  const raw = String(permission || '').trim();
  return TOOL_NAMES[raw.toLowerCase().replace(/[\s-]+/g, '')] || TOOL_NAMES[raw.toLowerCase()] || raw;
}

// serve 的权限元数据 / 工具入参 → 守卫的 toolInput（只取判定要用的几项，限长）。
function toolInput(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const out = {};
  const command = m.command ?? m.cmd;
  if (typeof command === 'string' && command) out.command = command.slice(0, 8000);
  const file = m.file_path ?? m.filepath ?? m.filePath ?? m.path ?? m.notebook_path;
  if (typeof file === 'string' && file) out.file_path = file.slice(0, 1000);
  // 搜索类工具的匹配式、筛选式也带上（只读成员读密钥文件的判定要逐项看，AG 审查 5b 与复审）。
  for (const key of ['pattern', 'glob', 'include']) if (typeof m[key] === 'string' && m[key]) out[key] = m[key].slice(0, 1000);
  return out;
}

function isGuarded(name) { return GUARDED.has(toolName(name)); }

// 补丁类工具：serve 的权限名或入参里带补丁正文。返回 { isPatch, files, tooMany }（files 去重，不截断）。
// 认的写法：apply_patch 的「*** Add/Update/Delete File: 路径」「*** Move to: 路径」；统一 diff 的「--- 路径」紧跟「+++ 路径」这一对文件头
//（单独一行 --- 或 +++ 多半是改动正文，不认），「diff --git a/x b/y」，以及 git 的 rename/copy from/to。
// 路径先去首尾引号（git 对含空格、中文的路径加引号并转义），再剥 diff 的 a/、b/ 前缀：顺序反了，「"a/../x"」会被当成「a/../x」在工作目录里抵消，
// 而 patch -p1 / git apply 实际改的是工作目录外的 ../x（复审 1B）。超过 PATCH_MAX 个文件的补丁不逐个判，调用方直接拒（复审 1A）。
const PATCH_PERMS = new Set(['patch', 'apply_patch', 'applypatch']);
const PATCH_MAX = 200;
function unquotePath(p) {
  const v = String(p || '').trim();
  const q = v.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (!q) return v;
  // git 的 C 风格转义：\t \n \" \\ 与八进制字节（中文按 UTF-8 字节转义）。
  const bytes = [];
  const body = q[1];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { for (const b of Buffer.from(ch, 'utf8')) bytes.push(b); continue; }
    const next = body[i + 1];
    if (/[0-7]/.test(next || '')) { const oct = body.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0]; bytes.push(parseInt(oct, 8) & 0xff); i += oct.length; continue; }
    const map = { t: 9, n: 10, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    bytes.push(map[next] ?? next.charCodeAt(0)); i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}
function diffPath(p) { return unquotePath(String(p || '').replace(/\t.*$/, '')).replace(/^[ab][\\/]/, ''); }
// diff --git 行：两个路径都可能带引号；不带引号时按「 b/」切开。
// 有歧义（出现多处「 b/」、--no-prefix 没有 a/ b/）时把每一种切法的两边都列上，宁可多判（AG P1-3③）。
function gitHeaderPaths(rest) {
  const r0 = String(rest || '').trim();
  if (r0.startsWith('"')) {
    const parts = [];
    let r = r0;
    while (r) {
      if (r[0] === '"') { const m = r.match(/^"((?:[^"\\]|\\.)*)"\s*/); if (!m) break; parts.push(m[0].trim()); r = r.slice(m[0].length); }
      else { parts.push(r); break; }
    }
    return parts.map(diffPath);
  }
  const cuts = [];
  for (let at = r0.indexOf(' b/'); at >= 0; at = r0.indexOf(' b/', at + 1)) cuts.push(at);
  if (cuts.length === 1) return [r0.slice(0, cuts[0]), r0.slice(cuts[0] + 1)].map(diffPath);
  const out = new Set();
  if (!cuts.length) { // --no-prefix：按空白切，每一种切法都算
    const sp = [...r0.matchAll(/ /g)].map(m => m.index);
    for (const at of sp) { out.add(r0.slice(0, at)); out.add(r0.slice(at + 1)); }
    if (!sp.length) out.add(r0);
  } else for (const at of cuts) { out.add(r0.slice(0, at)); out.add(r0.slice(at + 1)); }
  return [...out].map(diffPath);
}
function patchTargets(permission, meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const patchPerm = PATCH_PERMS.has(String(permission || '').trim().toLowerCase().replace(/[\s-]+/g, '_')) || PATCH_PERMS.has(String(permission || '').trim().toLowerCase().replace(/[\s_-]+/g, ''));
  // 所有补丁字段都解析（AG P1-3①：只取第一个非空字段时，另一个字段里的文件不过守卫）；input 这个泛名只在补丁类权限里才当补丁正文。
  const text = [m.patch, m.patchText, m.patch_text, m.diff, ...(patchPerm ? [m.input] : [])].filter(v => typeof v === 'string' && v).join('\n');
  const isPatch = patchPerm || !!text;
  if (!isPatch) return { isPatch: false, files: [], tooMany: false };
  const files = [];
  const add = v => { v = String(v || '').trim(); if (v && v !== '/dev/null' && !files.includes(v)) files.push(v); };
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    // 文件头前后的空白先去掉（补丁解析器多半容忍缩进，m69 审查 P2-5）；--- / +++ 成对判断用去掉空白后的下一行。
    const line = lines[i].trim();
    let hit = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/) || line.match(/^\*\*\* Move to:\s*(.+)$/);
    if (hit) { add(unquotePath(hit[1])); continue; }
    hit = line.match(/^--- (.+)$/);
    const plus = (lines[i + 1] || '').trim().match(/^\+\+\+ (.+)$/);
    if (hit && plus) { add(diffPath(hit[1])); add(diffPath(plus[1])); i += 1; continue; }
    hit = line.match(/^diff --git (.+)$/);
    if (hit) { for (const f of gitHeaderPaths(hit[1])) add(f); continue; }
    hit = line.match(/^(?:rename|copy) (?:from|to) (.+)$/);
    if (hit) add(unquotePath(hit[1]));
  }
  // 入参里另有单个路径字段时也算上（有的工具把目标文件单独给出）。
  const single = m.file_path ?? m.filepath ?? m.filePath ?? m.path;
  if (typeof single === 'string' && single) add(single);
  // serve 权限请求的 patterns（要改的文件列表）也算进去（core/codeagent-serve-client.js onPermission 并进 rawInput）。
  for (const v of [].concat(m.patterns || [], m.files || [])) if (typeof v === 'string' && v && !/[*?]/.test(v)) add(unquotePath(v));
  return { isPatch: true, files, tooMany: files.length > PATCH_MAX };
}

// 终端方式那条 hook 脚本的本地判定（scripts/hub-workspace-guard.ps1）在卡片下照样跑：
//   「只允许改工作目录内的文件」（会话勾了 workspaceGuard 时给 roots）与 PowerPoint 防关（文字提到 PowerPoint 时）。
// 同一份脚本、同一套规则，免得两处各写一份走样；只在需要时起 PowerShell（无窗口）。卡片没有 hook 兜底，出错一律拒（P1-1）。
const PPT_TEXT = /powerpoint|powerpnt/i;
// 命令行一律交给终端方式同一份脚本（scripts/hub-workspace-guard.ps1）精判，不在这里另写一套预筛（复审二 P1-3）：
// 终端方式的成员 hook 本来就不预筛、每条命令都判（core/workspace-guard.js settingsOverlay：member 时不给 prefilter），
// 卡片成员与它同口径——脚本自己解开 cd 子目录、带空格与 Git Bash 路径、-File: 写法、UTF-16 脚本、同目录 import 与 python -m。
// 代价是每条命令起一次无窗口 PowerShell（与终端成员相同）。写文件类工具仍只在提到 PowerPoint 或勾了目录限制时才判。
function needsLocalHook({ toolName: name, raw, roots }) {
  const tool = toolName(name);
  if (!GUARDED.has(tool)) return false;
  if (tool === 'Bash' || tool === 'PowerShell') return true;
  if (Array.isArray(roots) && roots.length) return true;
  return PPT_TEXT.test(JSON.stringify(raw || {}));
}
// cwd：成员会话的工作目录。脚本按它解开相对路径（不给就按 Hub 主进程目录解，会误拦或错判，AG 审查 1）。
function runLocalHook({ toolName: name, raw, roots = [], cwd = '', scriptPath, timeoutMs = 20000, execFile = require('node:child_process').execFile }) {
  return new Promise(resolve => {
    if (!scriptPath || !needsLocalHook({ toolName: name, raw, roots })) { resolve({ decision: 'allow' }); return; }
    const r = raw && typeof raw === 'object' ? raw : {};
    const input = { ...r };
    if (!input.file_path && (r.filepath || r.filePath || r.path)) input.file_path = r.filepath || r.filePath || r.path;
    const payload = JSON.stringify({ tool_name: toolName(name), tool_input: input, ...(cwd ? { cwd: String(cwd) } : {}) });
    const rootsB64 = Buffer.from(JSON.stringify(Array.isArray(roots) ? roots : []), 'utf8').toString('base64');
    let child;
    try {
      child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, rootsB64, 'ppt'],
        { windowsHide: true, timeout: timeoutMs, encoding: 'buffer', maxBuffer: 1024 * 1024, ...(cwd ? { cwd: String(cwd) } : {}) }, (error, _stdout, stderr) => {
          if (error && error.code === 2) resolve({ decision: 'deny', reason: Buffer.from(stderr || '').toString('utf8').trim().slice(0, 2000) || '已被本地守卫拦下' });
          else if (error) resolve({ decision: 'deny', reason: '本地守卫没跑完（超时或出错），这一步先不放行；这名成员会改用终端方式继续。', guardError: true });
          else resolve({ decision: 'allow' });
        });
      child.stdin.end(Buffer.from(payload, 'utf8'));
    } catch { resolve({ decision: 'deny', reason: '本地守卫起不来，这一步先不放行；这名成员会改用终端方式继续。', guardError: true }); }
  });
}

// 上传限制（core/net-guard.js 受限的电脑）在卡片成员上的同步拦截：serve 不跑 PreToolUse hook，终端方式那条 upload-guard
// （scripts/session-hub-hook.js uploadVerdict）在卡片下补在这里，规则同一份（E7 起群聊卡片成员默认能跑命令，复审 P0-1）。
// restricted 不给时现读 net-guard；返回 null 表示放行。
const UPLOAD_TOOLS = new Set(['bash', 'powershell', 'shell', 'webfetch', 'fetch', 'execute', 'runcommand', 'run_shell_command']);
function uploadDeny({ toolName: name, toolInput: input, raw, restricted } = {}) {
  let on = restricted;
  if (on === undefined) { try { on = require('./net-guard').getGate().restricted === true; } catch { on = false; } }
  if (!on) return null;
  const lower = String(name || '').toLowerCase().replace(/[\s_-]+/g, ''); // web_fetch 与 webfetch 同口径（复审五 P2-2）
  if (!UPLOAD_TOOLS.has(lower)) return null;
  const tool = lower === 'webfetch' || lower === 'fetch' ? 'WebFetch' : toolName(name);
  const merged = { ...(raw && typeof raw === 'object' ? raw : {}), ...(input && typeof input === 'object' ? input : {}) };
  const verdict = require('../scripts/session-hub-hook').uploadVerdict({ tool_name: tool, tool_input: merged });
  if (!verdict) return null;
  return { decision: 'deny', reason: "Refused by AI Hub: this computer may not upload data to the Hub's own servers with shell commands. Put the result in your answer instead; do not retry another way." };
}

// 群聊只读成员（2026-12-05 两轮代码审查后定稿）：只放行读文件与搜索（Read / Glob / Grep），以及把回答写进本群聊的回答目录；
// 命令行一律不放行（查看类命令也不放：同名脚本、写入选项都可能借道写文件），其余工具一律拒。
// 回答目录按规范化的绝对路径判断（相对路径、..、Git Bash 写法都先解开）；解不开的一律拒。
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'read', 'glob', 'grep']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// 真实路径：从目标往上找到第一个已存在的目录取 realpath（解开 junction / 符号链接），再拼回还不存在的部分。
// 只有「这一段确实不存在」（ENOENT 且连链接本身都没有）才往上退；悬空链接、权限或解析出错一律返回 null（调用方按拒绝处理，第三轮审查）。
function realPathOf(p, fsModule = require('node:fs')) {
  const path = require('node:path');
  let cur = path.win32.resolve(p);
  // UNC（\\host\…）只做字面匹配，不查文件系统：主机不可达时同步 realpath 会卡住主进程约 21 秒（m85 复审 P1）。
  if (/^\\\\/.test(cur)) return cur;
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try { return path.win32.join(fsModule.realpathSync.native(cur), ...rest.reverse()); }
    catch (error) {
      if (!error || error.code !== 'ENOENT') return null;
      let entryExists = false;
      try { fsModule.lstatSync(cur); entryExists = true; } catch { entryExists = false; }
      if (entryExists) return null; // 有这一项却解不出真实路径：悬空的链接
      const parent = path.win32.dirname(cur); if (parent === cur) return null; rest.push(path.win32.basename(cur)); cur = parent;
    }
  }
  return null;
}
function insideAnswerRoots(file, cwd, answerRoots) {
  const rules = require('./member-guard-rules');
  const path = require('node:path');
  const resolved = rules.resolvePath(file, cwd, {});
  if (!resolved) return false;
  const lexical = rules.norm(path.win32.resolve(resolved));
  const real = realPathOf(lexical);
  if (!real) return false;
  return answerRoots.some(root => {
    const rootLexical = rules.norm(path.win32.resolve(rules.norm(root)));
    const rootReal = realPathOf(rootLexical);
    // 字面路径和真实路径都要落在回答目录里：目录里有 junction / 符号链接指到外面时，真实路径会跳出去。
    return rootReal && rules.within(lexical, rootLexical) && rules.within(rules.norm(real), rules.norm(rootReal));
  });
}

function meetingReadOnly({ toolName: name, toolInput: input = {}, cwd = '', answerRoots = [] }) {
  const raw = String(name || '');
  const tool = toolName(raw);
  if (READ_TOOLS.has(raw) || READ_TOOLS.has(tool)) {
    // 读、搜也不放行部门 API key 网关的密钥文件（与专用 serve 的 deny 同口径，core/member-card-serve.js）。
    // 路径、匹配式、筛选式逐项看，不按「第一个非空」短路（复审 2：同时给 path 与 pattern 时只看了 path）。
    // 短名写法（API-GA~1、GATEWA~1.JSO）也算；具体路径再解开真实路径（junction 指向网关目录时字面看不出，AG P1-4）。
    const GW = /(?:^|[\\/])(?:api-gateway|api-ga~\d+)(?:[\\/]|$)|(?:^|[\\/])gatewa~\d+\.jso$/i;
    const texts = [input.file_path, input.path, input.pattern, input.glob, input.include].filter(v => typeof v === 'string' && v);
    let hit = texts.some(v => GW.test(v));
    if (!hit) for (const v of [input.file_path, input.path]) {
      if (typeof v !== 'string' || !v || /[*?]/.test(v)) continue;
      const rules = require('./member-guard-rules');
      const resolved = rules.resolvePath(v, cwd, {});
      const real = resolved ? realPathOf(require('node:path').win32.resolve(resolved)) : null;
      if (real && GW.test(real)) { hit = true; break; }
    }
    return hit ? '只读成员不能读取 API 密钥文件' : null;
  }
  const file = input.file_path || input.notebook_path || input.path || '';
  // serve 写回答目录（在工作目录之外）前会先问「工作目录外的目录」：只对回答目录放行。
  if (raw === 'external_directory') return file && insideAnswerRoots(file, cwd, answerRoots) ? null : '只读成员不能访问工作目录以外的位置（回答目录除外）';
  if (WRITE_TOOLS.has(tool)) {
    if (file && insideAnswerRoots(file, cwd, answerRoots)) return null;
    return `只读成员只能把回答写进本群聊的回答文件，不能写 ${file || '文件'}`;
  }
  if (tool === 'Bash' || tool === 'PowerShell') return '只读成员不能运行命令行（只能读文件、搜索，把结论写进回答）';
  return `只读成员不能使用 ${raw || '这个工具'}`;
}

module.exports = { PATCH_MAX, unquotePath, patchTargets, TOOL_NAMES, GUARDED, toolName, toolInput, isGuarded, needsLocalHook, runLocalHook, uploadDeny, meetingReadOnly, realPathOf };
