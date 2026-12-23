'use strict';

// Work products only. Configuration, credentials, caches and installed tools stay
// in the data directory. Activate at startup so running jobs keep their paths.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
let active = '', history = [], startupError = '', readOnlyTools = '';
const MIN_FREE_BYTES = 256 * 1024 * 1024;
function configure(root = '', oldRoots = []) {
  startupError = '';
  readOnlyTools = '';
  active = root ? path.resolve(root) : '';
  history = oldRoots.filter(r => typeof r === 'string' && path.isAbsolute(r));
}
function configureAtStartup(root = '', oldRoots = [], options = {}) {
  configure('', oldRoots);
  const checked = validate(root, { ...options, requireExisting: true });
  if (checked.ok) active = checked.value;
  else {
    startupError = checked.message;
    if (checked.readableRoot && !/^[\\/]{2}/.test(checked.readableRoot)) {
      readOnlyTools = path.join(checked.readableRoot, 'tools');
    }
  }
}
function directory(name, original) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('Invalid work directory name');
  return active ? path.join(active, name) : original;
}
function previousDirectories(name, original) {
  return [...new Set([original, ...history.map(r => path.join(r, name))].filter(Boolean))];
}
const LABEL = '工作文件根目录';
const DRIVE_ROOT_FOLDER = 'AIHub';
function normalizeChoice(value) {
  const raw = String(value || '').trim();
  return require('./storage-roots').isDriveRoot(raw) ? path.join(path.resolve(raw), DRIVE_ROOT_FOLDER) : raw;
}
function validate(value, { fsModule = fs, protectedDirs = [], home, requireExisting = false } = {}) {
  let root = String(value || '').trim();
  if (!root) return { ok: true, value: '' };
  const storageRoots = require('./storage-roots');
  // Issue #958：在「选择…」里直接点 D 盘最常见。保存时替用户落到 D:\AIHub，并在设置页说明换成了哪里；
  // 启动时（requireExisting）不替用户换目录，照旧按不可用回到原位置。
  let note = '';
  if (!requireExisting && storageRoots.isDriveRoot(root)) {
    const picked = path.resolve(root);
    root = normalizeChoice(root);
    note = `${picked} 是整个盘的根目录，${LABEL}已改用其下的 ${root}。`;
  }
  const reason = storageRoots.defaultRootRejectReason(root, { protectedDirs, home, label: LABEL });
  if (reason) return { ok: false, message: reason };
  let probe, owned = false, made, passed = false, readable;
  try {
    // Startup must not recreate a missing root (for example an unplugged drive).
    // recursive 模式返回本次新建的第一层（原本就在时为 undefined），检查没过就只删这些空目录。
    if (!requireExisting) made = fsModule.mkdirSync(root, { recursive: true });
    if (!fsModule.statSync(root).isDirectory()) throw new Error('这个路径是文件，不是文件夹');
    if (requireExisting) readable = { readableRoot: path.resolve(root) };
    const disk = fsModule.statfsSync(root, { bigint: true });
    const free = BigInt(disk.bavail) * BigInt(disk.bsize);
    if (free < BigInt(MIN_FREE_BYTES)) return { ok: false, ...readable, message: '目标磁盘可用空间不足 256 MB，请换一个位置或清理空间。' };
    probe = path.join(root, '.hub-write-check-' + randomUUID());
    fsModule.writeFileSync(probe, '', { flag: 'wx' });
    owned = true;
    fsModule.unlinkSync(probe); owned = false;
    passed = true;
    return { ok: true, value: path.resolve(root), freeBytes: Number(free), ...(note ? { note } : {}) };
  } catch (e) {
    if (requireExisting && e.code === 'ENOENT') {
      return { ok: false, message: '目标目录不存在或所在磁盘未连接：' + e.code };
    }
    return { ok: false, ...readable, message: '目标目录无法写入或无法检查磁盘空间：' + (e.code || e.message) };
  } finally {
    if (owned) try { fsModule.unlinkSync(probe); } catch {}
    if (!passed && typeof made === 'string') removeMadeDirs(fsModule, path.resolve(root), path.resolve(made));
  }
}
// 只删本次新建、仍为空的目录（非递归 rmdir，里面有东西就停），从最深一层删到新建的第一层。
function removeMadeDirs(fsModule, dir, top) {
  for (let cur = dir; ; cur = path.dirname(cur)) {
    try { fsModule.rmdirSync(cur); } catch { return; }
    if (cur === top || path.dirname(cur) === cur) return;
  }
}
function current() { return active; }
// 搜索子进程等 Hub 自己 fork 的子进程要认得同一个根目录（审查 P1：子进程里没配置，产物识别与敏感过滤失效）。
// 只经显式传给子进程的环境变量带过去，不放进全局环境，免得会话里跑的测试被用户自己的根目录影响。
const STATE_ENV = 'AI_HUB_WORK_FILE_ROOT_STATE';
function stateForChild() { return JSON.stringify({ active, history }); }
function adoptFromEnv(env = process.env) {
  try {
    const s = JSON.parse(env[STATE_ENV] || '');
    if (s && typeof s.active === 'string') { configure(s.active && path.isAbsolute(s.active) ? s.active : '', Array.isArray(s.history) ? s.history : []); return true; }
  } catch {}
  return false;
}
function configuredRootError() { return startupError; }
module.exports = { configure, configureAtStartup, directory, previousDirectories, normalizeChoice, validate, current, configuredRootError, MIN_FREE_BYTES,
  readOnlyToolsRoot: () => readOnlyTools, STATE_ENV, stateForChild, adoptFromEnv };
