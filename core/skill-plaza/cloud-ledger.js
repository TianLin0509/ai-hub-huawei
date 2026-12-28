'use strict';
// 官方市场（cloud）技能的安装记录与移除（#3053，2026-12-23）。
// Hub 装官方技能是调官方命令 agentcenter skill add … -f 写进各家技能目录，过去不留记录，分不清「Hub 装的」和「用户自己放的同名技能」。
// 现在：装之前这里已有同名目录的，不认领；Hub 真正写进去的，记进 <数据目录>/skill-plaza/imports.json（键 cloud:skill:<id>），
// 带当时的内容指纹。移除只删记录里、位置对得上、路径上没有链接、内容指纹也对得上的那几处；
// 对不上（被改过、换成了自己的同名技能）或没有记录（旧版本装的）的一律不删，并说明原因。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const installer = require('./installer');
const scenes = require('./scenes');

const KEY = id => `cloud:skill:${id}`;
const BACKUP = '.weclaw-orig'; // 兼容改写留的备份（compat-rewrite.js），不算技能内容
// 运行时会自己长出来的目录（跑脚本生成的 __pycache__、装依赖的 node_modules 等），和 compat-rewrite.js 的 SKIP_DIR 一致，不算内容
const SKIP_DIR = /^(?:node_modules|\.git|__pycache__|\.venv|venv)$/i;

/** 目录内容指纹：相对路径 + 文件内容，跳过兼容改写备份；遇到链接或特殊文件返回 null（不认）。 */
function fingerprint(dir, io = fs) {
  const h = crypto.createHash('sha256');
  const walk = (abs, rel) => {
    const entries = io.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name.endsWith(BACKUP)) continue;
      const a = path.join(abs, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isSymbolicLink()) return false;
      if (e.isDirectory()) { if (SKIP_DIR.test(e.name)) continue; if (walk(a, r) === false) return false; continue; }
      if (!e.isFile()) return false;
      h.update(r + '\0'); h.update(io.readFileSync(a)); h.update('\0');
    }
    return true;
  };
  try {
    const st = io.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return walk(dir, '') === false ? null : h.digest('hex');
  } catch { return null; }
}

/** 装之前各目标里有没有同名目录（有的不认领）。targets：resolveSkillTargets 的结果。 */
function snapshotBefore(id, targets, io = fs) {
  const out = new Set();
  for (const t of targets || []) { try { if (t?.dir && io.existsSync(path.join(t.dir, id))) out.add(t.id); } catch { /* 读不了当作已有，不认领 */ out.add(t.id); } }
  return out;
}

/**
 * 记下这次 Hub 真正写进去的位置。installed：[{target}]；before：snapshotBefore 的结果。
 * 已在记录里的目标（上次就是 Hub 装的）重装后照旧认领并刷新指纹；装前就有、又不在记录里的，不认领。
 * 返回 { recorded:[target], notOwned:[target] }。
 */
function recordInstall(dataDir, id, installed, targets, before, { io = fs, now = new Date(), source = 'cloud' } = {}) {
  if (!scenes.validAgcId(id)) return { recorded: [], notOwned: [] };
  const ledger = installer.readLedger(dataDir, { strict: true, fs: io });
  const prev = ledger[KEY(id)];
  const prevTargets = new Map((prev?.targets || []).map(t => [t.target, t]));
  const next = new Map(prevTargets);
  const recorded = [], notOwned = [];
  for (const { target } of installed || []) {
    const base = targets.find(t => t.id === target)?.dir;
    if (!base) continue;
    const dir = path.join(base, id);
    if (before.has(target) && !prevTargets.has(target)) { notOwned.push(target); continue; }
    const sha = fingerprint(dir, io);
    if (!sha) { notOwned.push(target); continue; }
    next.set(target, { target, dir, sha, ...(source === 'inner' ? { source } : {}) });
    recorded.push(target);
  }
  if (!recorded.length && !prev) return { recorded, notOwned };
  // 复用同一份按目标和目录指纹校验的移除记录。相同目录可能分别来自官方市场或内源仓库。
  ledger[KEY(id)] = { at: now.toISOString(), source, targets: [...next.values()] };
  installer.writeLedger(dataDir, ledger, { fs: io });
  return { recorded, notOwned };
}

/** 只给界面传工具编号，路径和内容校验值留在主进程。旧调用方仍可只取编号。 */
function ownedTargets(dataDir, io = fs) {
  const ledger = installer.readLedger(dataDir, { fs: io });
  return new Map(Object.entries(ledger).filter(([k, entry]) => k.startsWith('cloud:skill:') && entry.targets?.length)
    .map(([k, entry]) => [k, entry.targets.map(t => t.target)]));
}
function ownedIds(dataDir, io = fs) { return [...ownedTargets(dataDir, io).keys()]; }

/**
 * 移除：只删记录里的、位置在当前已知技能目录下、名字合规、路径无链接、内容指纹对得上的。
 * 返回 { removed:[target], kept:[{target, reason}] }；没有记录时抛出白话说明。
 */
function removeInstalled(dataDir, key, targets, { io = fs, onlyTargets, poolCopies } = {}) {
  const id = String(key || '').slice('cloud:skill:'.length);
  if (!String(key || '').startsWith('cloud:skill:') || !scenes.validAgcId(id)) throw new Error('请选择一个官方市场技能');
  const ledger = installer.readLedger(dataDir, { strict: true, fs: io });
  const entry = ledger[key];
  if (!entry || !(entry.targets || []).length) {
    throw new Error('这个技能不是由当前版本的 Hub 记录安装的（可能是旧版本装的，或是你自己放的同名技能），为免误删，Hub 不删它；需要的话请到「资源 → 工具」里手动删除');
  }
  const removed = [], kept = [];
  const { chosen, remaining: left } = installer.removalScope(entry, onlyTargets);
  for (const t of chosen) {
    const base = targets.find(x => x.id === t.target)?.dir;
    const dir = path.resolve(String(t.dir || ''));
    const label = targets.find(x => x.id === t.target)?.label || t.target;
    const keep = reason => { kept.push({ target: t.target, reason: `${label}：${reason}` }); left.push(t); };
    if (!base || dir.toLowerCase() !== path.resolve(base, id).toLowerCase()) { keep('记录的位置和当前技能目录对不上，没有删'); continue; }
    const chain = installer.targetChainProblem(io, base, dir);
    if (chain) { keep(`${chain}，没有删`); continue; }
    // 只有「确实不存在」才算已删；没权限等读不了的情况保留记录并说明（审查 P1：EACCES 曾被当成已删）。
    let st = null;
    try { st = io.lstatSync(dir); }
    catch (error) {
      if (error.code === 'ENOENT') { removed.push(t.target); continue; }
      keep(`读不了这个目录（${error.code || error.message}），没有删`); continue;
    }
    if (st.isSymbolicLink()) { keep('这个位置现在是链接，没有删'); continue; }
    const sha = fingerprint(dir, io);
    if (!sha || sha !== t.sha) { keep('内容和 Hub 安装时不一样（可能被改过，或换成了你自己的同名技能），没有删'); continue; }
    try { require('./pool-copies').removeOwned(io, dir, t.target, dataDir, poolCopies); removed.push(t.target); }
    catch (error) { keep(`删除失败：${error.code || error.message}`); }
  }
  if (left.length) ledger[key] = { ...entry, targets: left }; else delete ledger[key];
  installer.writeLedger(dataDir, ledger, { fs: io });
  return { removed, kept, ...require('./pool-copies').summary(poolCopies) };
}

/**
 * 挪一个目录：同盘 rename；跨盘复制后删原处。
 * 跨盘时复制已成功、删原处中途失败（文件被占用等）：原处可能已缺文件，用刚复制好的那份把缺的补回原处（已在的不覆盖），
 * 再抛错；错误上带 copied=true、refilled（补回成功与否）和 to（完整的一份在哪），调用方据此告诉用户（负责人 12-23 抽查）。
 */
function moveDir(io, from, to) {
  io.mkdirSync(path.dirname(to), { recursive: true });
  try { io.renameSync(from, to); return; }
  catch (error) { if (error.code !== 'EXDEV') throw error; }
  io.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
  try { io.rmSync(from, { recursive: true, force: true }); }
  catch (error) {
    let refilled = false;
    try { io.cpSync(to, from, { recursive: true, force: false, errorOnExist: false }); refilled = fingerprint(from, io) !== null && fingerprint(from, io) === fingerprint(to, io); } catch { /* 补不回：报备份位置 */ }
    throw Object.assign(new Error(error.message), { code: error.code, copied: true, refilled, to });
  }
}
/** 把备份挪回原处（原处已被占就不动，留在备份里）。返回 null 或说明。 */
function restoreOne(io, b) {
  try {
    let busy = false; try { io.lstatSync(b.from); busy = true; } catch (error) { if (error.code !== 'ENOENT') busy = true; }
    if (busy) return `原位置已有内容，你的那份留在 ${b.to}`;
    moveDir(io, b.to, b.from);
    return null;
  } catch (error) {
    // 跨盘挪回：原处已是完整的一份、只是备份没删干净
    if (error.copied) return `已放回原处，但备份目录没删干净（${error.code || error.message}），多出的一份在 ${b.to}`;
    return `没能放回原处（${error.code || error.message}），你的那份在 ${b.to}`;
  }
}

/**
 * 装之前把用户自己的同名技能挪进备份（负责人 12-23 定：不弹窗拦，先备份再装，装完告诉他备份在哪；备份失败就不装）。
 * 只处理官方命令会用 -f 覆盖的目标（Claude Code、CodeAgent）；台账里记着是 Hub 装的、且内容指纹仍和记录一致的不算用户的，照常重装；
 * 记录里有但内容被改过的（用户改了 Hub 装的技能），照样先备份（负责人 12-23 抽查：以前有记录就跳过，改过的会被 -f 直接覆盖）。
 * 返回 [{ target, label, from, to }]；任何一处失败：已挪走的全部挪回，挪不回的把备份位置写进报错，然后抛错（不装）。
 */
function backupUserCopies(dataDir, id, targets, { io = fs, now = new Date(), overwriteTargets = ['claude', 'codeagent'] } = {}) {
  if (!scenes.validAgcId(id)) return [];
  const ledger = installer.readLedger(dataDir, { strict: true, fs: io });
  const ours = new Map((ledger[KEY(id)]?.targets || []).map(t => [t.target, t.sha]));
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const done = [];
  try {
    for (const t of targets || []) {
      if (!t?.dir || !overwriteTargets.includes(t.id)) continue;
      const label = t.label || t.id;
      const from = path.join(t.dir, id);
      if (ours.has(t.id) && ours.get(t.id) && fingerprint(from, io) === ours.get(t.id)) continue;
      let st = null;
      try { st = io.lstatSync(from); }
      catch (error) { if (error.code === 'ENOENT') continue; throw new Error(`${label} 里已有同名技能，但读不了（${error.code || error.message}）`); }
      if (st.isSymbolicLink()) throw new Error(`${label} 里的同名位置是链接`);
      const to = path.join(dataDir, 'skill-plaza', 'backups', `${stamp}-${id}`, t.id, id);
      try { moveDir(io, from, to); }
      catch (error) {
        if (error.copied && error.refilled) throw new Error(`${label} 里你自己的同名技能备份失败（${error.code || error.message}），原处已补回完整，另有一份副本在 ${to}`);
        if (error.copied) throw new Error(`${label} 里你自己的同名技能备份失败（${error.code || error.message}），原处可能缺文件，完整的一份在 ${to}`);
        throw new Error(`${label} 里你自己的同名技能备份失败（${error.code || error.message}）`);
      }
      done.push({ target: t.id, label, from, to });
    }
  } catch (error) {
    const left = done.reverse().map(b => restoreOne(io, b)).filter(Boolean);
    throw new Error(`${error.message}，为免覆盖没有安装` + (left.length ? '；' + left.join('；') : ''));
  }
  return done;
}

/** 安装后：没装上的目标把用户那份挪回原处（比如官方市场要先登录、写入失败）。返回带 restored / note 的列表。 */
function restoreUnused(backups, installed, { io = fs } = {}) {
  const ok = new Set((installed || []).map(x => x.target));
  return (backups || []).map(b => {
    if (ok.has(b.target)) return b;
    const note = restoreOne(io, b);
    return note ? { ...b, note } : { ...b, restored: true };
  });
}

module.exports = { KEY, fingerprint, snapshotBefore, recordInstall, ownedIds, ownedTargets, removeInstalled, backupUserCopies, restoreUnused };
