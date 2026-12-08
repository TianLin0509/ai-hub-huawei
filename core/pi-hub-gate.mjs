// Hub 权限关卡（2026-12-08）：pi 本身没有权限确认机制，Hub 用 -e 加载这个扩展，在每次调工具前（pi 的 tool_call 事件，能拦下）按 Hub 的权限档放行、
//
// 权限档只认 Hub 启动时写进的 AI_HUB_PI_PERMISSION（Hub 每次启动都显式写，用户环境里的同名变量会被覆盖）：
//   bypassPermissions  全部直接执行（和以前的 pi 一样）
//   acceptEdits        工作目录里的读写直接做；运行命令、工作目录外的文件、.env 类文件、其他工具先问
//   default            工作目录里的读直接做；改文件、运行命令、工作目录外的文件、.env 类文件、其他工具先问
//   plan               只讨论不改：白名单只放只读工具（read / grep / find / ls，越界或 .env 类先问），其余工具一律拒绝
//   card               卡片：工作目录里的读直接做，其余一律交给 Hub（经 extension_ui_request → ACP session/request_permission），由 Hub 按档代答
// 没写或写了不认得的值，按 default（先问）。
//
// 路径（2026-12-09 审查 P1-1 返工）：一律先按 pi 自己读写文件时的规则解析（pi 1.5.2 dist/utils/paths.js normalizePath / resolvePath：
// Unicode 空白、去前导 @、Windows 下 /c/… /mnt/c/… /cygdrive/c/…、~ 展开、file:// 解码），再按已存在的上级目录取真实路径（跟随链接），
// 「在不在工作目录里」「是不是 .env 类」都用解析后的真实路径判断；解析不了的当越界，要确认。
//
// 防越权：
//   - 放行后把这次的工具参数深度冻结：后加载的扩展（用户级、项目级扩展都在 Hub 的 -e 之后加载）再改参数会抛错，pi 按「tool_call 出错即拦下」处理。
//   - 没有界面可问（print 模式等）时一律拒绝；询问被取消、超时也算拒绝。
//   - grep 默认带 --hidden：自动放行的搜索结果里来自 .env 类文件的行先去掉（tool_result 钩子），要看就让用户点允许。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODES = new Set(['bypassPermissions', 'acceptEdits', 'default', 'plan', 'card']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const EDIT_TOOLS = new Set(['edit', 'write']);
const EXEC_TOOLS = new Set(['bash', 'powershell']);
const ALLOW = '允许一次', REJECT = '拒绝';
export const GATE_PREFIX = 'AI_HUB_PI_GATE ';
const PLAN_REASON = '只讨论不改：Hub 拦下了改文件、运行命令或其他会动东西的工具（换权限档后再做）';
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;   // 和 pi 1.5.2 dist/utils/paths.js 同一张表

export function toolKind(name) {
  const n = String(name || '');
  return READ_TOOLS.has(n) ? 'read' : EDIT_TOOLS.has(n) ? 'edit' : EXEC_TOOLS.has(n) ? 'execute' : 'other';
}
// 这次调用涉及的原始路径参数：读写类工具的 path；grep / find / ls 不给 path 时就是工作目录。
export function toolPaths(name, input = {}) {
  const raw = [input.path, input.file_path, input.filePath].filter(p => typeof p === 'string' && p.trim());
  if (!raw.length && READ_TOOLS.has(String(name)) && name !== 'read') return ['.'];
  return raw;
}
// 和 pi 1.5.2 的 normalizePath + resolvePath 一致（stripAtPrefix、normalizeUnicodeSpaces 打开，和它的读写工具一样）；解析失败返回 null。
export function resolvePiPath(target, cwd, { platform = process.platform, home = os.homedir() } = {}) {
  try {
    let p = String(target).replace(UNICODE_SPACES, ' ');
    if (p.startsWith('@')) p = p.slice(1);
    if (platform === 'win32' && p.startsWith('/') && !p.startsWith('//') && !p.includes('\\')) {
      const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
      if (m) p = `${m[1].toUpperCase()}:\\${(m[2] || '').replaceAll('/', '\\')}`;
    }
    if (p === '~') p = home;
    else if (p.startsWith('~/') || (platform === 'win32' && p.startsWith('~\\'))) p = path.join(home, p.slice(2));
    if (/^file:\/\//.test(p)) p = fileURLToPath(p);
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
  } catch { return null; }
}
// 按已存在的上级目录取真实路径（防链接逃逸）。
function real(abs) {
  let dir = abs;
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(dir), ...rest.reverse()); }
    catch { const up = path.dirname(dir); if (up === dir) return path.join(dir, ...rest.reverse()); rest.push(path.basename(dir)); dir = up; }
  }
}
// .env 类存钥匙的文件：去掉 Windows 数据流后缀（.env::$DATA）和尾随的点、空格再看文件名；.env.example / .sample / .template 这类样例不算。
export function isSecretEnvName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/:.*$/, '').replace(/[. ]+$/, '');
  const m = /^\.env(?:\.(.+))?$/i.exec(base);
  return !!m && !/^(example|sample|template)$/i.test(m[1] || '');
}
// 一次调用的路径体检：resolved（按 pi 规则解析后的真实路径）、inside（全在工作目录里）、secret（有 .env 类文件，按原写法、解析后路径、真实路径都看）、unresolved。
export function inspectPaths(name, input, cwd) {
  const raw = toolPaths(name, input);
  const root = real(path.resolve(cwd));
  const out = { resolved: [], inside: raw.length > 0, secret: false, unresolved: false };
  for (const p of raw) {
    const abs = resolvePiPath(p, cwd);
    if (!abs) { out.unresolved = true; out.inside = false; continue; }
    const r = real(abs);
    out.resolved.push(r);
    if ([p, abs, r].some(isSecretEnvName)) out.secret = true;
    const rel = path.relative(root, r);
    if (!(rel === '' || (!!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)))) out.inside = false;
  }
  // grep / find 用 glob 点名 .env 类文件：当作读 .env。
  if (typeof input?.glob === 'string' && /(^|[\\/*{,])\.env/i.test(input.glob) && !/\.env\.(example|sample|template)\b/i.test(input.glob)) out.secret = true;
  if (typeof input?.pattern === 'string' && name === 'find' && isSecretEnvName(input.pattern.replace(/^\*\*?\//, ''))) out.secret = true;
  return out;
}
// Hub 的权限档 → 这一次怎么办：'allow' / 'ask' / 'deny'。
export function decide(mode, name, input, cwd) {
  const m = MODES.has(mode) ? mode : 'default';
  if (m === 'bypassPermissions') return 'allow';
  const kind = toolKind(name);
  const { inside, secret } = inspectPaths(name, input || {}, cwd);
  const safe = inside && !secret;
  if (kind === 'read') return safe ? 'allow' : 'ask';
  if (m === 'plan') return 'deny';   // 白名单：只读工具以外（改文件、bash、powershell、扩展和 MCP 工具、不认得的工具）一律拒
  if (m === 'acceptEdits' && kind === 'edit' && safe) return 'allow';
  return 'ask';
}
function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}
const short = (value, n = 160) => { const s = typeof value === 'string' ? value : JSON.stringify(value ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
function describe(name, input, info) {
  if (EXEC_TOOLS.has(name)) return (name === 'powershell' ? '运行 PowerShell：' : '运行命令：') + short(input?.command);
  if (EDIT_TOOLS.has(name)) return (info.secret ? '改敏感文件：' : name === 'write' ? '写文件：' : '改文件：') + short(input?.path || input?.file_path);
  if (READ_TOOLS.has(name)) return (info.secret ? '读取敏感文件：' : '读取（工作目录外）：') + short(input?.path || input?.glob || '.');
  return '调用工具 ' + name + '：' + short(input);
}
// grep 自动放行时的结果：去掉来自 .env 类文件的行（pi grep 的行格式「相对路径:行号: 内容」或上下文「相对路径-行号- 内容」）。
export function scrubGrepText(text) {
  let dropped = 0;
  const lines = String(text || '').split('\n').filter(line => {
    const m = /^(.+?)(?::\d+: |-\d+- )/.exec(line);
    const hit = m && isSecretEnvName(m[1]);
    if (hit) dropped++;
    return !hit;
  });
  return { text: lines.join('\n') + (dropped ? `\n[Hub 权限：已隐去 ${dropped} 行来自 .env 类文件的结果；要看请让 AI 单独读该文件，会先问你]` : ''), dropped };
}

export default function hubGate(pi) {
  const mode = MODES.has(process.env.AI_HUB_PI_PERMISSION) ? process.env.AI_HUB_PI_PERMISSION : 'default';
  if (mode === 'bypassPermissions') return;
  const token = String(process.env.AI_HUB_PI_GATE_TOKEN || '');
  const autoGrep = new Set();   // 没问用户、自动放行的 grep：结果要去掉 .env 类文件的行
  pi.on('tool_call', async (event, ctx) => {
    const name = String(event?.toolName || '');
    const cwd = ctx?.cwd || process.cwd();
    const input = event.input || {};
    const verdict = decide(mode, name, input, cwd);
    if (verdict === 'deny') return { block: true, reason: PLAN_REASON };
    if (verdict === 'ask') {
      if (!ctx?.hasUI || !ctx.ui?.select) return { block: true, reason: 'Hub 权限：没有可确认的界面，已拒绝' };
      const info = inspectPaths(name, input, cwd);
      let choice;
      if (mode === 'card') {
        // paths 给解析后的真实路径（Hub 的自动改文件按它判断在不在工作目录）；解析不了或是 .env 类文件时不给路径，让 Hub 交卡片确认（acceptEditsNeedsPaths）。
        const paths = info.unresolved || info.secret ? [] : info.resolved;
        const title = GATE_PREFIX + JSON.stringify({ t: token, toolCallId: event.toolCallId, tool: name, kind: toolKind(name), title: describe(name, input, info), input, paths, secret: info.secret });
        choice = await ctx.ui.select(title, ['allow', 'reject']);
        if (choice === 'plan_deny') return { block: true, reason: PLAN_REASON };   // 卡片在「只讨论不改」档拦下：原因和终端一致
        choice = choice === 'allow' ? ALLOW : REJECT;
      } else {
        choice = await ctx.ui.select(`Hub 权限确认 · ${describe(name, input, info)}`, [ALLOW, REJECT]);
      }
      if (choice !== ALLOW) return { block: true, reason: 'Hub 权限：用户拒绝了这一步' };
    } else if (name === 'grep') autoGrep.add(event.toolCallId);
    deepFreeze(event.input);
  });
  pi.on('tool_result', async event => {
    if (event?.toolName !== 'grep' || !autoGrep.delete(event.toolCallId)) return;
    const content = (event.content || []).map(block => block?.type === 'text' ? { ...block, text: scrubGrepText(block.text).text } : block);
    return { content };   // 不带 structuredContent：结构化结果里可能也有 .env 的行，一并丢掉
  });
}
