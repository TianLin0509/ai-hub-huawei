'use strict';

// 仅在已切换、仍持有安装互斥时调用。原件范围只取自本机当前的有效登记。
// 源目录里的其他版本、用户自行添加的同级文件和其他工具都不在清理范围内。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const registry = require('./registry');
const { strictRead } = require('./move-register');
const { inventory, checkParents } = require('./move-inventory');
const { compareTrees } = require('./move-copy');
const { probeTool } = require('./move-probe');
const { retryBusy } = require('./installer');

function stamp(dir) {
  const s = fs.lstatSync(dir, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || !s.ino) throw Error('无法确认目录身份');
  return { device: String(s.dev), file: String(s.ino), created: String(s.birthtimeNs) };
}

function checkPaths(item, target, options, reverting = false) {
  const { id, root, record } = item;
  const { env, roots, identity } = options;
  const relative = path.relative(root, target);
  const reverse = path.relative(target, root);
  const outside = rel => path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep);
  if (!outside(relative) || !outside(reverse) || !roots().includes(root) ||
      registry.toolsRoot(env) !== target || !equal(stamp(path.join(target, id)), identity) ||
      (!reverting && registry.managed(id, env)?.dir !== path.join(target, item.versions[0].relative)) ||
      !equal(strictRead(target).tools[id], record)) throw Error('新位置未生效或已变更');
  const old = strictRead(root);
  if (!equal(old.tools[id], record)) throw Error('旧位置的登记已更改');
  return old;
}

// 清理前最后一次切换为同步小事务，只改名一到两个版本目录和一份登记。
// 一旦开始删除，不再响应取消；不完整的清理不能再切回半套工具。
function detach(item, target, options, ids) {
  options.assertAlone?.();
  const old = checkPaths(item, target, options);
  const held = fs.mkdtempSync(path.join(item.root, '.hub-move-'));
  const moved = [];
  try {
    for (const { dir } of item.versions) {
      if (!equal(stamp(dir), ids.get(dir))) throw Error('原目录已变化');
      const dest = path.join(held, path.basename(dir));
      fs.renameSync(dir, dest);
      moved.push({ dir, dest });
    }
    delete old.tools[item.id];
    registry.writeInstalled(item.root, old, {flush:true});
    return held;
  } catch (error) {
    for (const { dir, dest } of moved.reverse()) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw Error('旧位置出现新文件，已停止清理');
      fs.renameSync(dest, dir);
    }
    fs.rmdirSync(held);
    throw error;
  }
}

async function retireOriginal(original, target, options) {
  const { signal, node, probe = probeTool, ensureIdle, checkVolume, onProgress } = options;
  const item = await inventory(original.root, original.id, { signal });
  if (!equal(original, item)) throw Error('旧工具有变化');
  await checkParents(target);
  checkPaths(item, target, options);
  const ids = new Map(item.versions.map(v => [v.dir, stamp(v.dir)]));
  const newDir = path.join(target, item.versions[0].relative);
  let bytes = 0;
  const entries = [];
  try {
    await probe(item, newDir, { node, signal });
    await compareTrees(item, target, signal, n => {
      bytes += n;
      onProgress?.({ phase: 'recheck', bytes, total: item.bytes * 2 });
    }, (version, row) => entries.push({ version, row }));
  } catch (cause) {
    // 新位置失效时，只撤本项登记。两处的实物都留给后续复核。
    await checkParents(item.root);
    await checkParents(target);
    checkPaths(item, target, options, true);
    const dest = strictRead(target);
    delete dest.tools[item.id];
    registry.writeInstalled(target, dest, {flush:true});
    throw Object.assign(Error('新位置复核未通过，已撤销切换并保留原件', { cause }), { reverted: true });
  }
  require('./move-volumes').requireSpace(await checkVolume(target));
  if (await ensureIdle(item) !== true) throw Error('旧工具仍被占用');
  await checkParents(path.join(item.root, item.id));
  await checkParents(target);
  signal?.throwIfAborted();
  const held = detach(item, target, options, ids);
  options.detached?.(held);
  // 仅删除已逐文件比对的项目。新增内容会令 rmdir 失败并留下来，绝不递归删除。
  onProgress?.({ phase: 'cleaning' });
  try {
    const removed = new Map();
    async function removeEntry({ version, row }) {
      const file = path.join(held, path.basename(version.dir), row.name);
      const st = await fs.promises.lstat(file);
      const count = row.linkKey ? (removed.get(row.linkKey) || 0) : 0;
      if (row.linkKey) {
        const exact = await fs.promises.lstat(file,{bigint:true});
        if (String(exact.dev)+':'+String(exact.ino) !== row.linkKey) throw Error('硬链接已变化');
      }
      if (st.isSymbolicLink() || (row.directory ? !st.isDirectory() :
          !st.isFile() || st.nlink !== row.nlink-count || st.size !== row.size || st.mtimeMs !== row.mtimeMs || st.ino !== row.ino)) {
        throw Error('旧文件发生变化');
      }
      if (row.directory) await fs.promises.rmdir(file);
      else await fs.promises.unlink(file);
      if (row.linkKey) removed.set(row.linkKey,count+1);
    }
    // 每次重试都重新核对文件身份，不在等待期间沿用先前的判断。
    for (const entry of entries.reverse()) await retryBusy(() => removeEntry(entry), {totalMs:3000});
    for (const v of item.versions) {
      await retryBusy(() => fs.promises.rmdir(path.join(held, path.basename(v.dir))), {totalMs:3000});
    }
    await retryBusy(() => fs.promises.rmdir(held), {totalMs:3000});
    try { await retryBusy(() => fs.promises.rmdir(path.join(item.root, item.id)), {totalMs:3000}); }
    catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error; }
  } catch (cause) {
    throw Error('新位置已生效，旧目录未完全清理', { cause });
  }
}
module.exports = { retireOriginal };
