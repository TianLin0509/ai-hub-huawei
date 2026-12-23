'use strict';

// 主进程在 withToolMove 内调用。路径只从当前工具登记和当前工作文件根推导。
// 中断时源登记和文件保持原状。仅复用曾经核对过且身份、内容均未变化的副本。
const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const { inventory, checkParents } = require('./move-inventory');
const { stageTool, compareTrees } = require('./move-copy');
const { strictRead, registerCopy } = require('./move-register');
const { checkDestination, requireSpace } = require('./move-volumes');
const registry = require('./registry');
const { retryBusy } = require('./installer');

async function identity(dir) {
  await checkParents(dir);
  const st = await fs.lstat(dir, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink() || !st.ino) throw Error('无法确认工具目录身份');
  return { device: String(st.dev), file: String(st.ino), created: String(st.birthtimeNs) };
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

async function publishTool(plan, target, options = {}) {
  const { env = process.env, signal, ensureIdle, remember, resume, checkVolume = checkDestination } = options;
  signal?.throwIfAborted();
  if (!path.isAbsolute(target) || path.resolve(target) !== path.resolve(registry.toolsRoot(env)) ||
      typeof remember !== 'function' || typeof ensureIdle !== 'function') throw Error('搬迁条件已变化，请重新核对');
  await checkVolume(target);
  const item = await inventory(plan.root, plan.id, { signal });
  if (!equal(plan, item)) throw Error('原工具已变化，请重新查看');
  const final = path.join(target, item.id);
  const token = async dir => ({ source: item.root, target, id: item.id, record: item.record, identity: await identity(dir) });
  // 目标登记与计划进度分两次落盘，可能在两次写入之间被中断。
  if (options.recoverRegistration === true && resume && equal(strictRead(target, true).tools[item.id], item.record)) {
    if (!equal(resume, await token(final))) throw Error('新位置的目录已被替换，保留两处工具');
    await compareTrees(item, target, signal, () => {});
    signal?.throwIfAborted();
    const installed = registry.managed(item.id, env);
    if (installed?.dir !== path.join(target, item.versions[0].relative) ||
        !equal(resume, await token(final)) || !equal(strictRead(target).tools[item.id], item.record)) {
      throw Error('新位置的登记已变化，请重新核对');
    }
    return installed;
  }
  if (options.cleanupOnly) throw Error('无法确认本次切换的登记，旧文件保持原样');
  const assertFree = () => {
    if (Object.hasOwn(strictRead(target, true).tools, item.id)) throw Error('目标已有工具登记，未覆盖');
  };
  assertFree();
  if (await ensureIdle(item) !== true) throw Error('工具正在使用，已跳过');
  let checkpoint;
  if (await exists(final)) {
    if (!resume || !equal(resume, await token(final))) throw Error('目标已有同名目录，未覆盖');
    checkpoint = resume;
    // 原目录仍需可用，不根据上次复制进度推断这次可以直接登记。
    await compareTrees(item, target, signal, () => {});
  } else {
    const stage = await stageTool(item, target, options);
    try {
      const prepared = path.join(stage.dir, item.id);
      checkpoint = await token(prepared);
      // 先保存目录身份，再整项改名。同一卷内移动，当前版和上一版一起变为可见。
      await remember(structuredClone(checkpoint));
      signal?.throwIfAborted();
      await checkVolume(target);
      await retryBusy(async () => {
        assertFree();
        if (await exists(final) || !equal(checkpoint, await token(prepared))) throw Error('搬迁目录发生变化，未覆盖');
        signal?.throwIfAborted();
        await fs.rename(prepared, final);
      }, { signal });
    } finally {
      await stage.discard();
    }
  }
  if (!equal(checkpoint, await token(final))) throw Error('新位置目录发生变化，未切换');
  return registerCopy(item, target, { ...options, ensureIdle: async current => {
    requireSpace(await checkVolume(target));
    if (!equal(checkpoint, await token(final))) throw Error('试启动后目录已变化，未切换');
    return ensureIdle(current);
  } });
}

module.exports = { publishTool };
