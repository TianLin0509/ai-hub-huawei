'use strict';
// 侧栏「目录」视图按工作目录自动归组（2026-12-18，12-17 定方案 A）。
// 会话归到哪一组（按顺序，先命中先算）：
//   1. 拖进手建目录的跟手建目录走——调用方只把「未分类」的会话交给这里；
//   2. 工作目录在项目库里的，归到该项目；git worktree 算主仓（按 .git 文件里的 gitdir 找回主仓库）；
//   3. 工作目录在工作根（如 D:\AIWork）下某个任务文件夹里的，按这个文件夹成组，组名去掉日期前缀；
//   4. 直接开在工作根本身的不成组，留在列表顶部；
//   5. 其他位置取最后一级文件夹名。团队成员跟负责人走——调用方只交顶层会话。
// 只读文件（stat / 读 .git 文件），不起子进程；结果按目录缓存，列表每次重画不重复读盘。
const fsDefault = require('fs');
const path = require('path');
const { projectForCwd, projectPathKey } = require('../core/session-search-projects');

const DATE_PREFIX = /^(?:19|20)\d{6}[-_ ]+/;

function pathKey(p) { return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase(); }
function within(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === '' || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
}
function firstSegment(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel && !/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel) ? rel.split(/[\\/]/)[0] : '';
}
function stripDate(name) { return String(name).replace(DATE_PREFIX, '') || String(name); }

// cwd 所在 git 仓库的主仓根目录（worktree 也找回主仓）；不在仓库里返回 ''。
function repoRootOf(cwd, fs = fsDefault) {
  // 网络路径（两个斜杠开头的 UNC 路径）不探 .git：断网时同步读会卡住整个侧栏（审查 P2），按路径文本归组
  if (/^[\\/]{2}/.test(String(cwd))) return '';
  let dir = path.resolve(cwd);
  for (let i = 0; i < 40; i++) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(dotGit); } catch { /* 这一级没有 .git */ }
    if (st?.isDirectory?.()) return dir;
    if (st?.isFile?.()) {
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (m) {
          const gitdir = path.resolve(dir, m[1].trim());
          const at = gitdir.replace(/\\/g, '/').toLowerCase().lastIndexOf('/.git/worktrees/');
          if (at >= 0) return path.resolve(gitdir.slice(0, at));
          // 子模块等其他 gitdir：当作独立仓库，用这一级目录
        }
      } catch { /* .git 文件读不出来：按普通目录算 */ }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }
  return '';
}

function createAutoGrouper({ fs = fsDefault, homeDir = require('os').homedir() } = {}) {
  let roots = [], projects = [];
  const repoCache = new Map(), groupCache = new Map();
  let revision = 0;
  function setRoots(list) {
    // 更具体的工作根先匹配（一个根套在另一个根里时，不让上级根抢走）
    const next = [...new Set((list || []).filter(r => typeof r === 'string' && r.trim()).map(r => path.resolve(r)))].sort((a, b) => b.length - a.length);
    if (JSON.stringify(next) === JSON.stringify(roots)) return false;
    roots = next; groupCache.clear(); repoCache.clear(); revision++; return true;
  }
  function setProjects(list) {
    const next = (list || []).filter(p => p && typeof p.name === 'string' && projectPathKey(p.path));
    if (JSON.stringify(next.map(p => [p.name, p.path, p.searchRoots])) === JSON.stringify(projects.map(p => [p.name, p.path, p.searchRoots]))) return false;
    projects = next; groupCache.clear(); repoCache.clear(); revision++; return true;
  }
  function repoOf(cwd) {
    const k = pathKey(cwd);
    if (!repoCache.has(k)) repoCache.set(k, repoRootOf(cwd, fs));
    return repoCache.get(k);
  }
  // 返回 { key, name, root, sub } 或 null（不成组，留在列表顶部）。
  function groupOf(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim() || !path.isAbsolute(cwd)) return null;
    const k = pathKey(cwd);
    if (groupCache.has(k)) return groupCache.get(k);
    const result = compute(path.resolve(cwd));
    groupCache.set(k, result);
    return result;
  }
  function compute(cwd) {
    const repo = repoOf(cwd);
    const base = repo || cwd;
    // 子分组：会话目录在组根下面更深一级时，取那一级文件夹名（sim-proj 下的 sched / mcs）
    // worktree 不在主仓目录里：按主仓的位置算子分组，和主仓里开的会话同一个小标题
    const subOf = root => firstSegment(root, repo && !within(repo, cwd) ? repo : cwd) || '';
    // 2. 项目库
    const owner = projectForCwd(projects, cwd) || (repo ? projectForCwd(projects, repo) : null);
    if (owner) return { key: 'p:' + projectPathKey(owner.path), name: owner.name, root: owner.path, sub: subOf(owner.path) };
    // 3/4. 工作根
    for (const root of roots) {
      if (pathKey(cwd) === pathKey(root)) return null;
      if (!within(root, base)) continue;
      const seg = firstSegment(root, base);
      if (!seg) return null;
      const groupRoot = path.join(root, seg);
      return { key: 'w:' + pathKey(groupRoot), name: stripDate(seg), root: groupRoot, sub: subOf(groupRoot) };
    }
    // 5. 其他位置：最后一级文件夹名（盘根、用户主目录不成组）
    const name = path.basename(base);
    if (!name || (homeDir && pathKey(base) === pathKey(homeDir))) return null;
    return { key: 'd:' + pathKey(base), name, root: base, sub: repo ? subOf(base) : '' };
  }
  return { setRoots, setProjects, groupOf, signature: () => revision, roots: () => roots.slice() };
}

module.exports = { createAutoGrouper, repoRootOf, stripDate };
