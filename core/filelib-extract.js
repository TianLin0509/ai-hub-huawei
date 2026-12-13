'use strict';
// 文件库：从会话的工具调用里认出「Agent 创建或修改了哪个文件」（2026-12-11）。
// 只看工具调用的入参（文件路径、补丁头），不读文件内容，也不单独再扫一遍 transcript：
// 会话搜索建索引解析 toolCalls 的同一趟里顺手调用这里。
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

// 写文件类工具名：Claude 的 Write/Edit/MultiEdit/NotebookEdit，Kimi 的 WriteFile/StrReplaceFile，
// MCP 的 write_file/edit_file/create_file，Codex 的 apply_patch/FileChange 等。
const WRITE_NAME = /(write|edit|replace|patch|create|update|modify|filechange|notebook|save|move|rename|append|insert)/i;
// 名字里带这些的是读、查、列清单类工具（TodoWrite 是待办清单，不是文件）。
const NOT_FILE_NAME = /(todo|read(?!me)|view|glob|grep|fetch|list|search(?!_?replace)|memory)/i;
const CREATE_NAME = /(^|[^a-z])(write|create|new)(file|_file|[^a-z]|$)|^write$|writefile|createfile|create_file|write_file|new_file/i;
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_path', 'targetPath', 'target_file',
  'destination', 'new_path', 'newPath', 'filename', 'file', 'abs_path', 'absolute_path'];
const MAX_PATH_CHARS = 1000;
const PATCH_MARK = '*** Begin Patch';

function isWriteTool(name) {
  const value = String(name || '');
  if (!value || !WRITE_NAME.test(value)) return false;
  return !NOT_FILE_NAME.test(value);
}

function opForName(name) {
  return CREATE_NAME.test(String(name || '')) ? 'create' : 'modify';
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || (text[0] !== '{' && text[0] !== '[')) return value;
  try { return JSON.parse(text); } catch { return value; }
}

// apply_patch 文本里的文件头。补丁可能是原文（custom_tool_call），也可能还套在一层 JSON 字符串里。
function patchOps(text) {
  const out = [];
  let source = String(text || '');
  if (!source.includes('*** ')) return out;
  if (!/\n/.test(source) && /\\n/.test(source)) source = source.replace(/\\r\\n|\\n/g, '\n');
  const re = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm;
  let match;
  while ((match = re.exec(source))) {
    const kind = match[1];
    if (kind === 'Delete File') continue;
    out.push({ rawPath: match[2].replace(/^["']|["']$/g, ''), op: kind === 'Add File' || kind === 'Move to' ? 'create' : 'modify' });
  }
  return out;
}

// 写文件工具的正文字段：里面写的是文件内容（可能恰好是生成补丁的脚本、测试夹具），不是这次调用改了哪些文件。
// 在正文里找补丁会把「${p}prepare.py」这类模板当成新建文件，还会漏掉真正写入的那个文件。
// 只对「带明确目标路径的写入/编辑调用」跳过正文；名字就是补丁工具的（apply_patch 等）照旧在所有字段里找补丁。
const BODY_KEYS = new Set(['content', 'contents', 'new_string', 'old_string', 'new_str', 'old_str', 'new_source', 'file_text', 'edits']);
// 补丁工具只看工具标识（名字或标题的第一个词）：ACP 工具卡的标题带文件名，如「Write dispatch.js」，
// 整串匹配会把文件名里的 patch 当成补丁工具，又去正文里找补丁（复审 P2-5）。「Apply Patch …」这类多词标题另外认（复审 P2-6）。
const isPatchTool = name => {
  const text = String(name || '').trim();
  return /^apply\s+patch\b/i.test(text) || /(?:^|[_\-.:])(?:apply[_-]?)?patch(?:$|[_\-.:])/i.test(text.split(/\s+/)[0] || '');
};
function skipBodiesFor(name, input, call) {
  if (isPatchTool(name) || !input || typeof input !== 'object' || Array.isArray(input)) return false;
  return PATH_KEYS.some(key => typeof input[key] === 'string' && input[key].trim())
    || (Array.isArray(call?.locations) && call.locations.some(location => location && typeof location.path === 'string'));
}

// 在入参里（最多两层、含数组）找补丁原文；skipBodies 时跳过写文件工具的正文字段。
function findPatchText(value, depth = 0, skipBodies = false) {
  if (typeof value === 'string') return value.includes(PATCH_MARK) || /^\*\*\* (Add|Update) File:/m.test(value) ? value : '';
  if (!value || typeof value !== 'object' || depth > 2) return '';
  const items = Array.isArray(value) ? value
    : skipBodies ? Object.entries(value).filter(([key]) => !BODY_KEYS.has(key)).map(([, item]) => item) : Object.values(value);
  for (const item of items) {
    const found = findPatchText(item, depth + 1, skipBodies);
    if (found) return found;
  }
  return '';
}

function changeOp(change) {
  if (!change || typeof change !== 'object') return 'modify';
  const kind = String(change.type || change.kind || change.action || '').toLowerCase();
  if (kind === 'delete' || kind === 'deleted' || kind === 'remove' || 'delete' in change) return null;
  if (kind === 'add' || kind === 'create' || kind === 'added' || 'add' in change) return 'create';
  return 'modify';
}

// ── 脚本生成的文件（2026-12-12）─────────────────────────────────────────
// Agent 常用 Bash/PowerShell/Python 脚本生成 PPT、表格、图片，不经过 Write/Edit。从命令文本和
// 命令输出里抽「绝对路径 + 办公/图片/PDF/表格/网页/视频类扩展名」，代码类扩展名不收（太吵）。
// 保守：只认盘符路径（D:\x、D:/x）和 Git Bash 的 /d/x，宁漏勿错；删除命令那一段里的路径不收。
const SCRIPT_EXTS = 'pptx ppt pptm potx dps docx doc docm rtf odt wps xlsx xls xlsm xlsb csv tsv et ods pdf png jpg jpeg gif bmp webp svg tif tiff heic avif html htm mhtml mp4 mov webm avi mkv mp3 wav m4a'.split(' ');
const SCRIPT_EXT_SET = new Set(SCRIPT_EXTS);
const EXT_ALT = SCRIPT_EXTS.slice().sort((a, b) => b.length - a.length).join('|');
const ROOT_RE = String.raw`(?:[A-Za-z]:[\\/]|/[A-Za-z]/)`;
// 引号里的路径可以带空格和括号；裸路径遇到空白、引号、括号、逗号等就断开。
const QUOTED_PATH_RE = new RegExp(String.raw`(["'\x60])(${ROOT_RE}[^"'\x60\r\n<>|*?]{0,400}?\.(?:${EXT_ALT}))\1`, 'gi');
const BARE_PATH_RE = new RegExp(String.raw`(?<![\w./\\:-])(${ROOT_RE}[^\s"'\x60<>|*?,;()\[\]{}=]{0,400}?\.(?:${EXT_ALT}))(?![\w-]|\.\w)`, 'gi');
// 只看 JSON 原文就能判断「这一行可能带这类路径」（反斜杠在 JSON 里写成两个）：给 transcript 行粗筛用。
const RAW_HINT_RE = new RegExp(String.raw`(?:[A-Za-z]:(?:\\\\|/)|/[A-Za-z]/)[^"]{0,400}?\.(?:${EXT_ALT})(?![A-Za-z0-9])`, 'i');
const HAS_ROOT = /[A-Za-z]:[\\/]|\/[A-Za-z]\//;
const SHELL_NAME = /^(bash|powershell|pwsh|shell|shell_command|exec_command|local_shell|local_shell_call|run_shell_command|run_terminal_cmd|execute_command|run_command|terminal|cmd)$/i;
// 删除类命令：这一段里的路径不收（rm、del、Remove-Item、os.remove(...)、unlink、rmtree；输出里的 removed/deleted 行）。
const DELETE_SEGMENT = /(^|[\s(&|{])(rm|rmdir|rd|del|erase|unlink|ri|Remove-Item)(\s|$)|\b(os\.remove|os\.unlink|unlinkSync|rmSync|rmtree|send2trash|unlink)\s*\(|删除|\bremoved?\s|\bdeleted?\s/i;
const SCRIPT_TEXT_LIMIT = 64 * 1024;

// 系统临时目录（TEMP/TMP 与 os.tmpdir()）、AppData\Local\Temp、pytest 临时目录。
const TEMP_MARK = /[\\/](appdata[\\/]local[\\/]temp|pytest-of-[^\\/]+)[\\/]/i;
let tempRoots = null;
function isTempPath(filePath) {
  const value = String(filePath || '');
  if (TEMP_MARK.test(value)) return true;
  if (!tempRoots) {
    tempRoots = [...new Set([require('node:os').tmpdir(), process.env.TEMP, process.env.TMP]
      .filter(root => typeof root === 'string' && root.length > 3)
      .map(root => pathKey(root).replace(/[\\/]+$/, '') + (process.platform === 'win32' ? '\\' : '/')))];
  }
  const key = pathKey(value);
  return tempRoots.some(root => key.startsWith(root));
}

// 脚本提到、但不该进当前用户文件库的位置：别的用户目录、回收站、系统与程序目录、系统临时目录。
const SCRIPT_EXCLUDED = /^[a-z]:[\\/](?:windows|programdata|program files(?: \(x86\))?)(?:[\\/]|$)|[\\/]\$recycle\.bin[\\/]|^\/(?:tmp|var\/tmp)\//i;
const SHARED_USER_DIRS = new Set(['public', 'default', 'default user', 'all users']);
const USERS_DIR = /^[a-z]:[\\/]users[\\/]([^\\/]+)(?:[\\/]|$)/i;
let homeOwner = null;
// 当前用户是谁：家目录在 C:\Users\<名>\… 下就取 <名>（家目录被重定向到用户目录深处时也认得出），否则取家目录末级名。
function currentHomeOwner() {
  if (homeOwner == null) {
    const home = require('node:os').homedir();
    const m = USERS_DIR.exec(home);
    homeOwner = (m ? m[1] : path.basename(home)).toLowerCase();
  }
  return homeOwner;
}
function isExcludedScriptPath(filePath) {
  const value = String(filePath || '');
  if (/^[\\/]{2}/.test(value)) return true;
  if (isTempPath(value) || SCRIPT_EXCLUDED.test(value)) return true;
  const m = USERS_DIR.exec(value);
  if (m) {
    const user = m[1].toLowerCase();
    if (SHARED_USER_DIRS.has(user) || user !== currentHomeOwner()) return true;
  }
  return false;
}

function isShellTool(name, acpKind) {
  if (String(acpKind || '').toLowerCase() === 'execute') return true;
  return SHELL_NAME.test(String(name || '').trim());
}

function commandText(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.filter(value => typeof value === 'string').join(' ');
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'cmd', 'script', 'commandLine']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value)) return value.filter(item => typeof item === 'string').join(' ');
  }
  if (input.action && typeof input.action === 'object') return commandText(input.action);
  return '';
}

function resultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map(part => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : '')).join('\n');
  if (result && typeof result === 'object') return [result.stdout, result.output, result.text].filter(value => typeof value === 'string').join('\n');
  return '';
}

/** 一段文字（命令或命令输出）里的办公/图片类绝对路径。删除命令所在的那一段（按行、; && || 切分）跳过。 */
function scriptPathsFromText(text) {
  const source = String(text || '').slice(0, SCRIPT_TEXT_LIMIT);
  if (!source || !HAS_ROOT.test(source)) return [];
  const out = [];
  const seen = new Set();
  for (const segment of source.split(/\r?\n|;|&&|\|\|/)) {
    if (!segment || !HAS_ROOT.test(segment) || DELETE_SEGMENT.test(segment)) continue;
    const found = [];
    const quotedSpans = [];
    for (const m of segment.matchAll(QUOTED_PATH_RE)) { found.push([m.index, m[2]]); quotedSpans.push([m.index, m.index + m[0].length]); }
    for (const m of segment.matchAll(BARE_PATH_RE)) {
      if (quotedSpans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      found.push([m.index, m[1]]);
    }
    for (const [, value] of found.sort((a, b) => a[0] - b[0])) {
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
  }
  return out;
}

/** transcript 行的 JSON 原文里是否可能带这类路径（只做粗筛，命中后再细抽）。 */
function rawMayHaveScriptPath(rawText) {
  return RAW_HINT_RE.test(String(rawText || ''));
}

function scriptOpsFromCall(call, input) {
  const out = [];
  for (const rawPath of scriptPathsFromText(commandText(input))) out.push({ rawPath, op: 'script' });
  const result = resultText(call.result ?? call.output);
  if (result) for (const rawPath of scriptPathsFromText(result)) out.push({ rawPath, op: 'script' });
  return out;
}

/**
 * 一次工具调用 → [{ rawPath, op, cwd? }]。rawPath 可能是相对路径，由 finalizeFileOps 按会话目录解析。
 * call: { name, input, locations?, title?, kind? }（ACP 的工具卡带 kind 与 locations）。
 */
function fileOpsFromCall(call) {
  if (!call || typeof call !== 'object') return [];
  // 名字是空白时退回标题（复审 P2-6 附带）。
  const name = String(call.name || '').trim() || String(call.title || '');
  const input = parseMaybeJson(call.input);
  const out = [];
  const cwd = input && typeof input === 'object' && !Array.isArray(input)
    ? (typeof input.workdir === 'string' && input.workdir) || (typeof input.cwd === 'string' && input.cwd) || null
    : null;
  const patch = findPatchText(input, 0, skipBodiesFor(name, input, call));
  if (patch) {
    for (const item of patchOps(patch)) out.push({ ...item, cwd });
    if (out.length) return out;
  }
  const acpKind = String(call.kind || '').toLowerCase();
  if (isShellTool(name, acpKind)) return scriptOpsFromCall(call, input);
  const writes = acpKind ? ['edit', 'move'].includes(acpKind) : isWriteTool(name);
  if (!writes) return out;
  const op = acpKind === 'move' ? 'create' : opForName(name);
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of PATH_KEYS) {
      if (typeof input[key] === 'string' && input[key].trim()) out.push({ rawPath: input[key], op, cwd });
    }
    if (Array.isArray(input.changes)) {
      for (const item of input.changes) {
        if (item && typeof item.path === 'string') {
          const itemOp = changeOp(item);
          if (itemOp) out.push({ rawPath: item.path, op: itemOp, cwd });
        }
      }
    } else if (input.changes && typeof input.changes === 'object') {
      for (const [filePath, change] of Object.entries(input.changes)) {
        const itemOp = changeOp(change);
        if (itemOp) out.push({ rawPath: filePath, op: itemOp, cwd });
      }
    }
  }
  for (const location of Array.isArray(call.locations) ? call.locations : []) {
    if (location && typeof location.path === 'string') out.push({ rawPath: location.path, op, cwd });
  }
  return out;
}

function resolveFilePath(value, cwd) {
  if (typeof value !== 'string') return null;
  const fileUrl = /^file:\/\//i.test(value.trim());
  let candidate = value.trim().replace(/^file:\/\//i, '');
  if (!candidate || candidate.length > MAX_PATH_CHARS || /[\r\n\t*?"<>|]/.test(candidate.replace(/^[A-Za-z]:/, ''))) return null;
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(candidate)) return null;
  // 只有 file:// 网址才做百分号解码：普通本地路径里的 %20、%2B 是文件名本身的字符。
  if (fileUrl) { try { candidate = decodeURIComponent(candidate); } catch {} }
  // 没展开的 shell 模板（${p}、$(pwd)）不是真实文件名（解码之后再判断，免得误伤 file:// 里的编码）。
  // %NAME% 不拦：真实文件名里也可能出现，误删真文件比多一条记录更糟。
  if (/\$\{|\$\(/.test(candidate)) return null;
  candidate = candidate.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
  // Git Bash 风格 /c/Users/... → C:\Users\...
  if (process.platform === 'win32' && /^\/[a-zA-Z]\//.test(candidate)) candidate = `${candidate[1].toUpperCase()}:${candidate.slice(2)}`;
  try {
    if (path.isAbsolute(candidate) && (process.platform !== 'win32' || /^([A-Za-z]:[\\/]|\\\\)/.test(candidate))) return path.normalize(candidate);
    if (cwd && path.isAbsolute(String(cwd))) return path.resolve(String(cwd), candidate);
  } catch {}
  return null;
}

function pathKey(filePath) {
  const normalized = path.normalize(String(filePath || ''));
  return process.platform === 'win32' ? normalized.replace(/\//g, '\\').toLowerCase() : normalized;
}

function shortHash(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * 候选 → 入库用的文件操作。同一次调用里同一文件只记一次；同一文件同一时刻多次操作按序号区分。
 * raw: [{ rawPath, op, cwd?, ts, tool, callId }]
 */
function finalizeFileOps(raw, cwd) {
  const out = [];
  const seenCall = new Set();
  const seq = new Map();
  for (const item of raw || []) {
    if (!item) continue;
    const resolved = resolveFilePath(item.rawPath, item.cwd || cwd);
    if (!resolved) continue;
    const key = pathKey(resolved);
    if (item.callId) {
      const callKey = `${item.callId}\u0001${key}`;
      if (seenCall.has(callKey)) continue;
      seenCall.add(callKey);
    }
    const ts = Number(item.ts) || 0;
    const op = item.op === 'create' || item.op === 'script' ? item.op : 'modify';
    // 脚本提到的只认办公/图片类扩展名（防御：调用方传进来的也再核一遍）。
    if (op === 'script' && !SCRIPT_EXT_SET.has(path.extname(resolved).slice(1).toLowerCase())) continue;
    // 脚本在临时目录里生成的（测试夹具、截图中转）基本都已被删：不收，免得文件库里一片「已不在原位置」。
    if (op === 'script' && isExcludedScriptPath(resolved)) continue;
    const base = `${key}\u0001${ts}\u0001${op}`;
    const n = (seq.get(base) || 0) + 1;
    seq.set(base, n);
    out.push({ path: resolved, pathKey: key, op, ts, tool: String(item.tool || '').slice(0, 60), opKey: shortHash(`${base}\u0001${n}`) });
  }
  return dedupeScriptOps(out);
}

// 脚本提到的文件：同一来源里每个文件只留最近一次（反复 ls、打开不算多个版本）；
// 同一来源里已经被 Write/Edit 记过的文件，不再另记「脚本生成」。
function dedupeScriptOps(ops) {
  if (!ops.some(op => op.op === 'script')) return ops;
  const written = new Set(ops.filter(op => op.op !== 'script').map(op => op.pathKey));
  const latest = new Map();
  for (const op of ops) {
    if (op.op !== 'script' || written.has(op.pathKey)) continue;
    const prev = latest.get(op.pathKey);
    if (!prev || op.ts >= prev.ts) latest.set(op.pathKey, op);
  }
  // 只收建库时还在的：脚本提到的产物大多是一次性的（实测 506 个 PPT 里只剩 102 个），
  // 不在的放进来只会让列表满屏「已不在原位置」。Write/Edit 写的文件不受此限。
  const keep = new Set([...latest.values()].filter(op => scriptPathProbe(op.path)));
  return ops.filter(op => op.op !== 'script' || keep.has(op));
}

function defaultScriptPathProbe(filePath) {
  if (/^[\\/]{2}/.test(String(filePath || ''))) return false;
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}
let scriptPathProbe = defaultScriptPathProbe;
// 单测用：替换「脚本产物是否还在」的判断；传空恢复默认。
function setScriptPathProbe(fn) { scriptPathProbe = typeof fn === 'function' ? fn : defaultScriptPathProbe; }

function toMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

// Claude / Gemini / 通用：按回合的 toolCalls。
function rawFileOpsFromTurns(turns) {
  const raw = [];
  for (const turn of turns || []) {
    if (!turn || !Array.isArray(turn.toolCalls)) continue;
    const turnTs = toMs(turn.tsEnd || turn.ts);
    turn.toolCalls.forEach((call, index) => {
      const ops = fileOpsFromCall(call);
      if (!ops.length) return;
      const ts = toMs(call.startedAt || call.completedAt || call.ts) || turnTs;
      const callId = String(call.id || call.callId || `${turn.id || 'turn'}:${index}`);
      for (const op of ops) raw.push({ ...op, ts, tool: call.name || '', callId });
    });
  }
  return raw;
}

// Codex rollout 的单条记录（搜索流式解析时逐条调用）。
function rawFileOpsFromCodexRecord(record) {
  if (!record || typeof record !== 'object' || !record.payload) return [];
  const payload = record.payload;
  const ts = toMs(record.timestamp);
  const type = String(payload.type || '').replace(/[_-]/g, '').toLowerCase();
  let call = null;
  let callId = payload.call_id || payload.callId || null;
  if (record.type === 'response_item' && (type === 'customtoolcall' || type === 'functioncall' || type === 'localshellcall')) {
    call = { name: payload.name || payload.type, input: payload.input ?? payload.arguments ?? payload.action ?? {} };
  } else if (record.type === 'event_msg') {
    if (type === 'patchapplybegin' && payload.changes && typeof payload.changes === 'object') {
      call = { name: 'FileChange', kind: 'edit', input: { changes: payload.changes } };
    } else if ((type === 'itemstarted' || type === 'itemcompleted') && payload.item) {
      const item = payload.item;
      const itemType = String(item.type || '').replace(/[_-]/g, '').toLowerCase();
      if (itemType !== 'filechange') return [];
      callId = callId || item.id || null;
      call = { name: 'FileChange', kind: 'edit', input: { changes: item.changes || {} } };
    }
  }
  if (!call) return [];
  return fileOpsFromCall(call).map(op => ({ ...op, ts, tool: call.name, callId: callId ? String(callId) : null }));
}

// Kimi wire.jsonl 的 tool.call 事件。
function rawFileOpsFromKimiEvent(event, time, lineIndex) {
  if (!event || typeof event !== 'object') return [];
  const source = event.call && typeof event.call === 'object' ? { ...event.call, ...event } : event;
  const name = source.name || source.toolName || source.tool || (source.function && source.function.name) || '';
  const input = source.arguments ?? source.input ?? source.args ?? (source.function && source.function.arguments) ?? {};
  const ops = fileOpsFromCall({ name, input });
  const callId = source.id || source.toolCallId || source.call_id || `kimi-${lineIndex}`;
  return ops.map(op => ({ ...op, ts: toMs(time), tool: name, callId: String(callId) }));
}

// ACP 历史库里的工具卡（kind = edit/move/delete，locations 带路径）。
function rawFileOpsFromAcpItem(item) {
  if (!item || typeof item !== 'object') return [];
  const kind = String(item.kind || '').toLowerCase();
  if (kind === 'execute') {
    const ts = toMs(item.hubCompletedAt || item.hubRunningAt || item.hubStartedAt);
    const input = item.rawInput && typeof item.rawInput === 'object' ? item.rawInput : {};
    const result = item.rawOutput ?? (Array.isArray(item.content)
      ? item.content.map(c => (c && c.content && typeof c.content.text === 'string' ? c.content.text : c && typeof c.text === 'string' ? c.text : '')).join('\n')
      : null);
    return fileOpsFromCall({ name: 'execute', kind, input, result })
      .map(row => ({ ...row, ts, tool: 'execute', callId: String(item.toolCallId || item.id || '') || null }));
  }
  if (!['edit', 'move'].includes(kind)) return [];
  const ts = toMs(item.hubCompletedAt || item.hubRunningAt || item.hubStartedAt);
  const name = String(item.title || item.name || '');
  const input = item.rawInput && typeof item.rawInput === 'object' ? item.rawInput : {};
  const op = kind === 'move' ? 'create' : opForName(name.split(/\s+/)[0] || name);
  const ops = fileOpsFromCall({ name, kind, input, locations: item.locations }).map(row => ({ ...row, op: row.op === 'create' ? 'create' : op }));
  return ops.map(row => ({ ...row, ts, tool: name.split(/\s+/)[0] || 'edit', callId: String(item.toolCallId || item.id || '') || null }));
}

const KIND_BY_EXT = new Map();
const addKinds = (kind, list) => { for (const ext of list.split(' ')) KIND_BY_EXT.set(ext, kind); };
addKinds('sheet', 'xlsx xls xlsm xlsb csv tsv et ods numbers');
addKinds('doc', 'docx doc docm md markdown txt pdf rtf wps odt pages tex rst');
addKinds('slide', 'pptx ppt pptm potx dps key odp');
addKinds('code', 'js mjs cjs ts tsx jsx py pyw java c cc cpp cxx h hpp cs go rs rb php sh bash zsh ps1 psm1 bat cmd kt kts swift scala m mm lua r sql json jsonl json5 yaml yml toml ini cfg conf xml vue svelte css scss sass less gradle cmake mk ets proto ipynb dart pl ex exs erl hs clj groovy');
addKinds('web', 'html htm mhtml xhtml');
addKinds('image', 'png jpg jpeg gif bmp webp svg ico tif tiff heic avif');
const FILE_KINDS = Object.freeze(['sheet', 'doc', 'slide', 'code', 'web', 'image', 'other']);

function fileKindForPath(filePath) {
  const ext = path.extname(String(filePath || '')).slice(1).toLowerCase();
  return { ext, kind: KIND_BY_EXT.get(ext) || 'other' };
}

// 「Claude Opus」「Codex GPT-5」这类一眼能认的署名：来源名 + 模型家族，认不出家族就只写来源名。
function agentLabelFor(providerText, model) {
  const base = String(providerText || '').trim();
  const id = String(model || '').toLowerCase();
  let family = '';
  const claude = id.match(/(opus|sonnet|haiku|fable)/);
  const gpt = id.match(/gpt-?(\d+(?:\.\d+)?)/);
  if (claude) family = claude[1][0].toUpperCase() + claude[1].slice(1);
  else if (gpt) family = `GPT-${gpt[1]}`;
  else if (/^(deepseek|qwen|kimi|gemini|glm)/.test(id)) family = '';
  return [base, family].filter(Boolean).join(' ') || 'AI';
}

module.exports = {
  FILE_KINDS,
  agentLabelFor,
  fileKindForPath,
  fileOpsFromCall,
  finalizeFileOps,
  isExcludedScriptPath,
  isTempPath,
  isWriteTool,
  setScriptPathProbe,
  pathKey,
  patchOps,
  rawFileOpsFromAcpItem,
  rawFileOpsFromCodexRecord,
  rawFileOpsFromKimiEvent,
  rawFileOpsFromTurns,
  rawMayHaveScriptPath,
  resolveFilePath,
  scriptPathsFromText,
};
