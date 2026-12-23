'use strict';

// 预览不创建目标目录，不做试写。只用本机已登记的工具，不接受渲染进程指定源目录。
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const registry = require('./registry');
const { NAMES } = require('./installer');
const { inventory } = require('./move-inventory');
const { strictRead } = require('./move-register');
const { checkDestination, requireSpace, reserveBytes } = require('./move-volumes');
const { inspectToolUse } = require('./move-usage');
const work = require('../work-file-root');
const { defaultRootRejectReason } = require('../storage-roots');

function contains(parent, file) {
  const rel = path.relative(parent, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function resolveChoice(input, options, env) {
  const root = work.normalizeChoice(input);
  const reason = defaultRootRejectReason(root, { ...options, label: '工作文件根目录' });
  if (!root || reason) throw Error(reason || '请先选择工具要搬到的文件夹');
  const target = path.resolve(root, 'tools');
  if (!registry.fitsToolsRoot(target, env)) throw Error('文件夹路径过长，请选择离盘符更近的位置');
  if (env.AI_HUB_CLI_TOOLS_DIR && path.resolve(env.AI_HUB_CLI_TOOLS_DIR) !== target) {
    throw Error('工具目录已由环境变量指定，无法迁移');
  }
  return target;
}

function estimate(items) {
  let bytes = 0, files = 0;
  for (const item of items) { bytes += item.bytes; files += item.files; }
  // 粗估包含复制、两边回读和版本试跑。小文件按逐个打开、核对的开销另计。
  return { bytes, seconds: Math.ceil(bytes / (40 * 1024 * 1024) + files * 0.004 + items.length * 5) };
}

function createMovePreview({ plan, manager, env = process.env, rootOptions = {},
  checkVolume = checkDestination, usage = items => inspectToolUse(items, manager) }) {
  let latest;
  let scan;

  async function preview(input) {
    scan?.abort();
    latest = null;
    scan = new AbortController();
    const { signal } = scan;
    const target = resolveChoice(input, rootOptions, env);
    const { freeBytes } = await checkVolume(target);
    signal.throwIfAborted();
    const registered = strictRead(target, true).tools;
    const items = [], skipped = [];
    for (const id of registry.IDS) {
      signal.throwIfAborted();
      const active = registry.managed(id, env);
      if (!active || contains(target, active.dir)) continue;
      try {
        const root = registry.toolsRoots(env).find(dir => contains(path.join(dir,id),active.dir));
        if (!root || contains(root, target) || contains(target, root)) throw Error('新旧目录不能相互包含');
        if (Object.hasOwn(registered, id)) throw Error('目标已有同名登记，已保留两处工具');
        const item = await inventory(root, id, { signal });
        if (item.versions[0].dir !== active.dir) throw Error('工具位置已变化，请重新检查');
        try {
          await fs.lstat(path.join(target,id));
          if (!plan.canResume(item,target)) throw Error('目标已有同名文件或目录，未覆盖');
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        items.push(item);
      } catch (e) {
        signal.throwIfAborted();
        skipped.push({ id, name: NAMES[id], reason: e.code ? '无法读取工具目录，请检查文件权限' : e.message });
      }
    }
    const inUse = await usage(items);
    signal.throwIfAborted();
    const rows = items.map(({id,name,bytes}) => {
      const info = inUse.find(v => v.id === id);
      if (typeof info?.busy !== 'boolean') throw Error('暂时无法确认工具占用，请重新检查');
      return { id,name,bytes,busy: info.busy, sessions: info.sessions, programs: info.programs };
    });
    const idle = items.filter((_,i) => !rows[i].busy);
    const token = randomUUID();
    latest = { token, target, idle, items };
    return { token, target, freeBytes, reserveBytes, skipped, tools: rows, now: estimate(idle), all: estimate(items) };
  }

  // 保存时不相信界面回传的列表、容量和路径。真正复制时还会重新核对每个工具。
  async function confirm({ token, retryBusy = false }, root) {
    const data = latest;
    if (!data || data.token !== token || data.target !== resolveChoice(root,rootOptions,env) ||
        typeof retryBusy !== 'boolean') throw Error('搬迁位置或选择已变化，请重新检查');
    const items = retryBusy ? data.items : data.idle;
    if (!items.length) throw Error('当前没有可以搬迁的工具');
    const { freeBytes } = await checkVolume(data.target);
    if (data !== latest) throw Error('搬迁预览已更新，请重新检查');
    requireSpace({freeBytes},estimate(items).bytes);
    return () => {
      if (data !== latest) throw Error('搬迁预览已过期，请重新检查');
      const result = plan.schedule(items, data.target, retryBusy);
      latest = null;
      return result;
    };
  }
  function cancel() {
    scan?.abort();
    latest = null;
  }
  return { preview, confirm, cancel };
}

module.exports = { createMovePreview };
