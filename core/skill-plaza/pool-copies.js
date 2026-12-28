'use strict';
// 号池按需复制个人技能。移除时只处理用户明确选中的 CodeAgent，且只挪走已登记、完整相同的副本。
// 其他工具、社区旧入口、自动同步不触发。主目录仍须由各来源按原规则核实所有权。
const path = require('node:path');
const crypto = require('node:crypto');
const pool = require('../codeagent-pool');

function guard(io, dir) {
  if (!path.isAbsolute(dir) || require('./installer').targetChainProblem(io, dir, '')) throw new Error('位置未经核实');
}

// 比较整个目录，含隐藏文件、运行时文件、空目录和兼容改写备份。读不了、太大、链接都不能算相同。
function wholeTree(io, root) {
  guard(io, root);
  const hash = crypto.createHash('sha256');
  let count = 0, bytes = 0, skill = false;
  function visit(file, name) {
    const st = io.lstatSync(file);
    if (++count > 1024 || st.isSymbolicLink()) throw new Error('不能核实所有内容');
    if (st.isDirectory()) {
      hash.update('D' + name + '\0');
      for (const child of io.readdirSync(file).sort()) visit(path.join(file, child), name ? name + '/' + child : child);
    } else {
      if (!st.isFile() || st.nlink !== 1 || (bytes += st.size) > 64 * 1024 * 1024) throw new Error('不是普通技能文件');
      const data = io.readFileSync(file);
      if (data.length !== st.size) throw new Error('文件正在变动');
      hash.update('F' + name + '\0' + st.size + '\0').update(data);
      if (name === 'SKILL.md' && st.size) skill = true;
    }
  }
  visit(root, '');
  if (!skill) throw new Error('缺少入口文件');
  return hash.digest('hex');
}

function present(io, file) {
  try { io.lstatSync(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function prepare(io, dataDir, dir, stats) {
  const root = pool.poolRoot(dataDir), registry = path.join(root, 'pool.json');
  if (!present(io, registry)) return;
  guard(io, registry);
  // 不碰被设置为个人目录的号池或备份区，避免在同步源和目标间循环。
  const name = path.basename(dir);
  const within = (base, child) => {
    const rel = path.relative(base, child);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };
  if (within(root, dir) || within(path.join(dataDir, 'skill-plaza'), dir) || within(dir, dataDir)) throw new Error('个人位置与号池重叠');
  const accounts = pool.readRegistry(dataDir, { strict: true }).accounts;
  const copies = [];
  for (const id of new Set(accounts.map(a => a.id))) {
    const copy = path.join(pool.accountDir(dataDir, id), 'skills', name);
    try {
      if (!present(io, copy)) continue;
      guard(io, copy);
      copies.push(copy);
    } catch { stats.incomplete++; }
  }
  if (!copies.length) return;
  const original = wholeTree(io, dir);
  return () => {
    const backups = path.join(dataDir, 'skill-plaza', 'backups');
    for (const copy of copies) {
      try {
        if (wholeTree(io, copy) !== original) { stats.kept++; continue; }
        guard(io, backups);
        io.mkdirSync(backups, { recursive: true });
        guard(io, backups);
        const to = io.mkdtempSync(path.join(backups, 'codeagent-'));
        guard(io, to);
        guard(io, copy);
        io.renameSync(copy, path.join(to, name));
        stats.archived++;
      } catch { stats.incomplete++; } // 目录正被使用等情况：副本留在原处，不重试删除。
    }
  };
}

// 先核实主目录，主目录移除失败绝不挪号池。号池不可读只影响该步骤，不掩盖主目录结果。
function removeOwned(io, dir, target, dataDir, stats) {
  let archive;
  if (stats && target === 'codeagent') {
    try { archive = prepare(io, dataDir, dir, stats); }
    catch { stats.incomplete++; }
  }
  io.rmSync(dir, { recursive: true, force: true });
  if (archive) archive();
}

function summary(stats) {
  return stats && (stats.archived || stats.kept || stats.incomplete) ? { poolCopies: stats } : {};
}
module.exports = { removeOwned, summary };
