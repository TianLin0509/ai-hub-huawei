'use strict';
// Hub 自己装的 CLI 放在哪、装了哪一版（2026-11-07，CLI 一键安装）。
//
// 目录：<数据目录>/tools/<组件>/<版本>/，记录在 <数据目录>/tools/installed.json。
// 检测顺序里 Hub 装的永远排在最后：用户自己装过（PATH、npm 全局、官方安装器的默认目录）就用用户的，
// Hub 装的只在这台电脑上找不到别的时才顶上。这里只读文件、不起进程，检测和建会话时随时可以调。
const fs = require('fs');
const path = require('path');
const os = require('os');

const IDS = ['claude', 'codex', 'dsh', 'node', 'git', 'pi', 'opencode', 'hermes', 'kimi', 'qwen', 'zcode'];
const DSH_RUNTIME_FILES = ['@deepseek-ai/dsh/lib/bin.js', '@deepseek-harness-tui/dsh-tui/package.json'];

function defaultToolsRoot(env = process.env) {
  // 测试用 AI_HUB_CLI_TOOLS_DIR 指到临时目录；否则跟随 Hub 数据目录（隔离测试的 CLAUDE_HUB_DATA_DIR 也认）。
  if (env.AI_HUB_CLI_TOOLS_DIR) return path.resolve(env.AI_HUB_CLI_TOOLS_DIR);
  const dataDir = (env.CLAUDE_HUB_DATA_DIR && String(env.CLAUDE_HUB_DATA_DIR).trim()) || require('../data-dir').getHubDataDir();
  return path.join(dataDir, 'tools');
}

// 设了「Hub 工作文件根目录」（如 D 盘）时，新装的 CLI 放 <根>/tools（2026-12-01，给 C 盘减负）。
// 每次用前现查根目录还在不在：启动后盘被拔掉、网络盘断开，就当没设，新装的回到数据目录，不装到一半出错。
// AI_HUB_CLI_TOOLS_DIR（测试）指定时只用它。
function workToolsRoot(env = process.env) {
  if (env.AI_HUB_CLI_TOOLS_DIR) return null;
  try {
    const wf = require('../work-file-root');
    const root = wf.current();
    // 网络共享（\\server\share）不放 CLI：断网时同步查文件会卡住主进程，目录链接也不能指向网络路径（审查 P2）。
    if (!root || /^[\\/]{2}/.test(root) || !fs.statSync(root).isDirectory()) return null;
    return wf.directory('tools', null);
  } catch { return null; }
}

// 新装往哪装。DSH 的 node_modules 最深 170 多个字符，整体要留在 Windows 260 字符以内（见 installer.js）：
// 根目录路径比原位置还长、且超过 60 个字符时，新装的仍放原位置，免得选了很深的目录后 DSH 装不上。
const MAX_TOOLS_ROOT_CHARS = 60;
function fitsToolsRoot(preferred, env = process.env) {
  return preferred.length <= Math.max(defaultToolsRoot(env).length, MAX_TOOLS_ROOT_CHARS);
}
function toolsRoot(env = process.env) {
  const preferred = workToolsRoot(env), fallback = defaultToolsRoot(env);
  if (preferred && fitsToolsRoot(preferred, env)) return preferred;
  return fallback;
}

// 找已装的按这个顺序：当前根目录 → 数据目录（设根目录前装的）→ 以前用过的根目录。
// 每处各有自己的 installed.json（记相对路径），哪处的盘不在就跳过，先找到能用的那份为准。
function toolsRoots(env = process.env) {
  if (env.AI_HUB_CLI_TOOLS_DIR) return [path.resolve(env.AI_HUB_CLI_TOOLS_DIR)];
  let history = [];
  try { history = require('../work-file-root').previousDirectories('tools', null); } catch { history = []; }
  const seen = new Set();
  return [workToolsRoot(env), defaultToolsRoot(env), ...history.filter(p => !/^[\\/]{2}/.test(p))].filter(Boolean).map(p => path.resolve(p))
    .filter(p => { const k = p.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
function installedFile(root) { return path.join(root, 'installed.json'); }

function inside(root, rel) {
  const full = path.resolve(root, ...String(rel).split('/'));
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}

// installed.json 按 (大小, 修改时间) 记住：检测会被频繁调用，不必每次都解析。设了工作文件根目录后会查好几处，每处各记一份。
const memo = new Map();
const memoKey = root => (process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root));
// 返回副本：调用方改了再写回，写失败时缓存不能跟着被改脏（Antigravity 审查 P1-2）。
const copyOf = value => ({ schema: 1, tools: { ...value.tools } });
function readInstalled(root) {
  let st;
  try { st = fs.statSync(installedFile(root)); } catch { return { schema: 1, tools: {} }; }
  const hit = memo.get(memoKey(root));
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return copyOf(hit.value);
  let value = { schema: 1, tools: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(installedFile(root), 'utf8').replace(/^﻿/, ''));
    if (raw && raw.schema === 1 && raw.tools && typeof raw.tools === 'object') {
      for (const id of IDS) {
        const t = raw.tools[id];
        if (t && typeof t.version === 'string' && typeof t.dir === 'string' && inside(root, t.dir)) value.tools[id] = t;
      }
    }
  } catch (_) { /* 记录坏了就当没装过；重新安装会覆盖它 */ }
  memo.set(memoKey(root), { size: st.size, mtimeMs: st.mtimeMs, value });
  return copyOf(value);
}

function writeInstalled(root, value, { flush = false } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const file = installedFile(root);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ schema: 1, tools: value.tools || {} }, null, 2), { encoding:'utf8', flush });
  try { fs.renameSync(temp, file); } finally { try { fs.rmSync(temp, { force: true }); } catch (_) {} }
  memo.delete(memoKey(root));
}

const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };

// 一个 Hub 装的组件：目录、主程序、要加进 PATH 的目录。目录或主程序不在了就当没装。
// 几处都装着同一组件时取最近装的那份（盘掉线期间装到数据目录、盘回来后不被根目录里的旧版盖住）；
// 时间一样或没记时间时按查找顺序，当前根目录优先。
function managed(id, env = process.env) {
  let best = null;
  // 仅供定位，不加入搬迁、安装、卸载或工作文件的候选位置。
  const roots = toolsRoots(env);
  const fallback = !env.AI_HUB_CLI_TOOLS_DIR && require('../work-file-root').readOnlyToolsRoot();
  if (fallback && !roots.includes(fallback)) roots.unshift(fallback);
  for (const root of roots) {
    const hit = managedIn(root, id);
    if (hit && (!best || stamp(hit.installedAt) > stamp(best.installedAt))) best = hit;
  }
  return best;
}
function stamp(value) { const t = typeof value === 'number' ? value : Date.parse(value || ''); return Number.isFinite(t) ? t : 0; }
function managedIn(root, id) {
  const t = readInstalled(root).tools[id];
  if (!t) return null;
  const dir = inside(root, t.dir);
  if (!dir) return null;
  try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
  const bin = t.bin ? inside(dir, t.bin) || null : null;
  if (t.bin && (!bin || !isFile(bin))) return null;
  if (id === 'dsh' && !DSH_RUNTIME_FILES.every(file => fs.existsSync(path.join(dir, 'node_modules', file)))) return null;
  const pathDirs = (Array.isArray(t.pathDirs) && t.pathDirs.length ? t.pathDirs : bin ? [path.relative(dir, path.dirname(bin)) || '.'] : [])
    .map(rel => rel === '.' || rel === '' ? dir : inside(dir, rel)).filter(Boolean);
  return { id, version: t.version, dir, bin, pathDirs, installedAt: t.installedAt || null };
}
function managedBin(id, env) { const m = managed(id, env); return m && m.bin; }
function managedDshRoot(env) { const m = managed('dsh', env); return m ? m.dir : null; }

// findCommand（core/community-setup.js）在用户自己的目录之后再看这些。
function managedSearchDirs(command, env = process.env) {
  const id = { claude: 'claude', node: 'node' }[command];
  const m = id ? managed(id, env) : null;
  return m ? m.pathDirs : [];
}

function pathKey(env) { return Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH'; }
function pathDirs(env) { return String(env[pathKey(env)] || '').split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean); }
function samePath(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }
function prependPath(env, dirs) {
  const have = pathDirs(env);
  const add = dirs.filter(d => !have.some(h => samePath(h, d)));
  if (add.length) { const key = pathKey(env); env[key] = [...add, env[key] || ''].filter(Boolean).join(path.delimiter); }
  return add;
}

// 用户自己装的 Claude Code：PATH 里的 claude.exe / claude.cmd、npm 全局、官方安装器的 ~/.local/bin。
// 2026-11-20 起先问定位中心：除了 Hub 自己装的那份，排第一的就是用户的（PATH、注册表最新 PATH、npm 全局、官方安装器……）。
function userClaude(env) {
  try {
    const own = require('../harness-locator').quickAll('claude', { env, platform: 'win32' }).find(c => c.source !== 'hub-managed' && /\.(?:exe|cmd)$/i.test(c.path));
    return own ? { dir: path.dirname(own.path), onPath: own.source === 'path' } : null;
  } catch (_) { /* 定位中心不可用时用下面原来的查找 */ }
  const dirs = pathDirs(env);
  for (const dir of dirs) for (const name of ['claude.exe', 'claude.cmd']) if (isFile(path.join(dir, name))) return { dir, onPath: true };
  const extra = [env.APPDATA ? path.join(env.APPDATA, 'npm') : null, path.join(env.USERPROFILE || os.homedir(), '.local', 'bin')].filter(Boolean);
  for (const dir of extra) for (const name of ['claude.exe', 'claude.cmd']) if (isFile(path.join(dir, name))) return { dir, onPath: false };
  return null;
}

// 新会话的 PATH（core/session-manager.js 建会话环境时调）：终端里直接输入 claude / codex，
// 只有本机没有用户自己的安装时才把 Hub 装的目录放到最前面；用户的装在不在 PATH 上都不动它的顺序。
function applySessionPath(sessionEnv, { platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const added = [];
  const claude = managed('claude', sessionEnv);
  if (claude && !userClaude(sessionEnv)) added.push(...prependPath(sessionEnv, claude.pathDirs));
  const codex = managed('codex', sessionEnv);
  if (codex) {
    const found = require('../../main/codex-windows-command').locateWindowsCodex(sessionEnv);
    if (found && found.source === 'hub-tools') added.push(...prependPath(sessionEnv, codex.pathDirs));
  }
  // opencode（2026-11-26）：Hub 装的那份放进 PATH（PATH 上已有 opencode.exe 就不动），终端里能直接 opencode -s <会话> 接着聊。
  const opencode = managed('opencode', sessionEnv);
  if (opencode && !pathDirs(sessionEnv).some(d => isFile(path.join(d, 'opencode.exe')))) added.push(...prependPath(sessionEnv, opencode.pathDirs));
  // Git Bash（2026-11-07）：Claude Code 自己只看 PATH 上 git.exe 推出来的位置和默认安装目录，scoop 的 shim、只在 PATH 上放了
  // bash.exe、注册表或其他硬盘上的、VS 自带的它都找不到。Hub 找到的一律经 CLAUDE_CODE_GIT_BASH_PATH 告诉它（指向的就是
  // 真实存在的 bash.exe，标准位置也设，无副作用）；Hub 装的 git 顺便放进 PATH，终端里也能直接用 git。
  if (!sessionEnv.CLAUDE_CODE_GIT_BASH_PATH) {
    try {
      const hit = require('../git-bash').locateGitBash(sessionEnv);
      if (hit && hit.source !== 'env') sessionEnv.CLAUDE_CODE_GIT_BASH_PATH = hit.bash;
      const git = hit && hit.source === 'hub' ? managed('git', sessionEnv) : null;
      if (git && !pathDirs(sessionEnv).some(d => isFile(path.join(d, 'git.exe')))) added.push(...prependPath(sessionEnv, git.pathDirs));
    } catch (_) { /* 找 Git 出错不影响建会话 */ }
  }
  return added;
}

module.exports = { IDS, DSH_RUNTIME_FILES, toolsRoot, toolsRoots, defaultToolsRoot, readInstalled, writeInstalled, managed, managedBin, managedDshRoot,
  managedSearchDirs, applySessionPath, prependPath, userClaude, fitsToolsRoot };
