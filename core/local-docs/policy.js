'use strict';
// 本地资料夹 · 容量与安全规则（core/local-docs/policy.js，2026-12-09）。
// 只放纯函数与常量，不碰 SQLite、不碰解析器：门面、IPC、MCP 服务都能放心引用。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIMITS = Object.freeze({
  maxFolders: 5,          // 最多 5 个常用工作资料夹
  maxDepth: 6,            // 单目录扫描深度
  maxFileBytes: 25 * 1024 * 1024,   // 单文件 25 MB
  maxFiles: 2000,         // 总索引文件数
  maxChars: 200000,       // 单文件提取正文
  searchDefault: 8,
  searchMax: 20,
  readMaxChars: 12000,
});

// 支持的格式：扩展名 → 显示名
const EXT_LABEL = Object.freeze({
  '.docx': 'Word', '.xlsx': 'Excel', '.pptx': 'PPT', '.pdf': 'PDF',
  '.md': 'MD', '.mdx': 'MD', '.txt': 'TXT', '.csv': 'CSV', '.tsv': 'CSV', '.rst': 'TXT',
});
const SUPPORTED_EXTS = Object.freeze(Object.keys(EXT_LABEL));
// 扫描时整棵跳过的目录（依赖、构建产物、版本库、缓存）
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', '.next', '.cache', '$recycle.bin', 'system volume information']);

// 资料夹本身落在这些目录里直接拒收（依赖、构建、版本库）
const REJECT_PARTS = new Set(['node_modules', '.git', '.svn', '.venv', 'venv', '__pycache__', 'dist', 'build']);

const norm = p => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
const isInside = (child, parent) => child === parent || child.startsWith(parent + path.sep) || child.startsWith(parent + '/');
// 真实路径（展开软链接、Junction、Windows 8.3 短名）；路径不存在时退回 path.resolve
function safeRealpath(p) {
  try { return fs.realpathSync.native(path.resolve(String(p || ''))); } catch { return path.resolve(String(p || '')); }
}
// 同一路径的两种写法都比：字面写法 + 真实路径，任一命中即算（防 8.3 短名、链接失配）
const forms = p => [...new Set([norm(p), norm(safeRealpath(p))])];
// 用户主目录下不收的敏感目录
const HOME_SENSITIVE = ['.ssh', '.gnupg', '.aws', '.kube', 'AppData'];

// 返回拒收原因（人话），可以收返回空串。规则与分身启动目录（core/avatar/fleet.js tooBroadWorkCwd）对齐，并且：
// 用户主目录本身及它的上级（如 C:\Users）都拒；主目录下 .ssh、AppData 等敏感目录拒；所有比较都先归一化成真实路径。
function tooBroadFolder(dir, { hubDataDir = '' } = {}) {
  if (!dir || typeof dir !== 'string') return '路径为空';
  const ds = forms(dir);
  if ([path.resolve(dir), safeRealpath(dir)].some(x => norm(path.parse(x).root) === norm(x))) return '是整个磁盘，范围太大';
  const homes = forms(os.homedir());
  if (ds.some(d => homes.some(h => isInside(h, d)))) return '是用户主目录或它的上级目录，范围太大';
  if (ds.some(d => homes.some(h => HOME_SENSITIVE.some(x => isInside(d, norm(path.join(h, x))))))) return '是系统账户的敏感目录（如 .ssh、AppData）';
  const sys = [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
    .filter(Boolean).flatMap(forms);
  if (ds.some(d => sys.some(x => isInside(d, x)))) return '是系统目录';
  if (hubDataDir) {
    const hubs = forms(hubDataDir);
    if (ds.some(d => hubs.some(h => isInside(d, h) || isInside(h, d)))) return '是 Hub 自己的数据目录';
  }
  for (const d of ds) {
    const bad = d.split(/[\\/]+/).find(x => REJECT_PARTS.has(x));
    if (bad) return `位于 ${bad} 这类依赖、构建或版本库目录里`;
  }
  return '';
}

// 把一个用户给的路径变成可存的资料夹条目；不合规抛错（错误文案直接给界面显示）
function checkNewFolder(dir, { hubDataDir = '', existing = [] } = {}) {
  let real;
  try { real = fs.realpathSync.native(path.resolve(String(dir || ''))); }
  catch { throw new Error('找不到这个文件夹，可能已被移动或删除'); }
  let st;
  try { st = fs.statSync(real); } catch { throw new Error('读不到这个文件夹'); }
  if (!st.isDirectory()) throw new Error('这是一个文件，请选择文件夹');
  const why = tooBroadFolder(real, { hubDataDir });
  if (why) throw new Error(`不能添加：这个位置${why}。请选一个具体的工作资料夹`);
  const r = norm(real);
  for (const f of existing) {
    const e = norm(f.path);
    if (e === r) throw new Error('这个文件夹已经添加过了');
    if (isInside(r, e)) throw new Error(`它已包含在已添加的「${f.name}」里`);
    if (isInside(e, r)) throw new Error(`它包含已添加的「${f.name}」，请先移除那一个再添加`);
  }
  if (existing.length >= LIMITS.maxFolders) throw new Error(`最多添加 ${LIMITS.maxFolders} 个资料夹，请先移除不用的`);
  return real;
}

// 已登记资料夹的真实根目录：登记时存的就是真实路径，之后若被换成链接 / Junction、或路径中途出现链接、
// 或真实位置落进了不允许的范围，一律抛错停用（扫描与读取都先过这一关）
function folderRoot(folder, { hubDataDir = '' } = {}) {
  let st;
  try { st = fs.lstatSync(folder.path); } catch { throw new Error('资料夹不存在（可能已被移动或删除）'); }
  if (st.isSymbolicLink()) throw new Error('资料夹已被替换成链接，已停止读取');
  if (!st.isDirectory()) throw new Error('资料夹已不是文件夹');
  let real;
  try { real = fs.realpathSync.native(folder.path); } catch { throw new Error('读不到资料夹的真实位置'); }
  if (norm(real) !== norm(folder.path)) throw new Error('资料夹的真实位置变了（路径中出现链接），已停止读取');
  const why = tooBroadFolder(real, { hubDataDir });
  if (why) throw new Error(`资料夹${why}，已停止读取`);
  return real;
}

// 读取路径的真实位置并确认仍在某个启用中的资料夹里（防软链接、Junction、../ 越界）。返回 { real, folder } 或抛错。
function resolveInsideFolders(target, folders, { hubDataDir = '' } = {}) {
  let real;
  try { real = fs.realpathSync.native(path.resolve(String(target || ''))); }
  catch { throw new Error('文件不存在或已被移动'); }
  const r = norm(real);
  for (const f of folders) {
    if (!f || f.enabled === false) continue;
    let root;
    try { root = norm(folderRoot(f, { hubDataDir })); } catch { continue; }
    if (isInside(r, root)) return { real, folder: f };
  }
  throw new Error('目标不在已启用的本地资料夹里，拒绝读取');
}

function extOf(file) { return path.extname(String(file || '')).toLowerCase(); }
function isSupported(file) { return Object.prototype.hasOwnProperty.call(EXT_LABEL, extOf(file)); }

module.exports = { LIMITS, EXT_LABEL, SUPPORTED_EXTS, SKIP_DIRS, tooBroadFolder, checkNewFolder, folderRoot, resolveInsideFolders, safeRealpath, extOf, isSupported, isInside, norm };
