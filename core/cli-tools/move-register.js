'use strict';

// 只登记副本，不移除源登记和源文件。搬迁不能把登记读取失败当成“没有安装过”。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: equal } = require('node:util');
const registry = require('./registry');
const { inventory, checkParents } = require('./move-inventory');
const { probeTool } = require('./move-probe');

function strictRead(root, allowMissing = false) {
  const file = path.join(root, 'installed.json');
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st && allowMissing) return { schema: 1, tools: {} };
  if (!st?.isFile() || st.nlink !== 1) throw Error('无法确认工具登记文件，已保留原工具');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (cause) { throw Error('工具登记读取失败，已保留原工具', { cause }); }
  if (data?.schema !== 1 || !data.tools || typeof data.tools !== 'object' || Array.isArray(data.tools) ||
      Object.keys(data).some(k => k !== 'schema' && k !== 'tools')) {
    throw Error('工具登记格式无法识别，已保留原工具');
  }
  return data;
}

function checkRecords(item, target, env) {
  if (!registry.IDS.includes(item.id) || path.resolve(target) !== path.resolve(registry.toolsRoot(env))) {
    throw Error('当前工具目录已变更，未切换');
  }
  if (!equal(strictRead(item.root).tools[item.id], item.record)) throw Error('原工具登记已变化，请重新核对');
  const dest = strictRead(target, true);
  if (Object.hasOwn(dest.tools, item.id)) throw Error('目标位置已有该工具的登记，未覆盖');
  return dest;
}

// 调用方持有 withToolMove，目标已经通过固定盘、目录冲突和逐文件核对。
// 先在最终路径试启动，试跑、占用复核、取消检查结束后才同步切换，供新会话使用。
async function registerCopy(item, target, { ensureIdle, signal, node, env = process.env, probe = probeTool } = {}) {
  signal?.throwIfAborted();
  await checkParents(target);
  checkRecords(item, target, env);
  const current = await inventory(item.root, item.id, { signal });
  if (!equal(current, item)) throw Error('原工具文件已变化，请重新核对');
  const dir = path.join(target, current.versions[0].relative);
  await probe(current, dir, { signal, node });
  signal?.throwIfAborted();
  if (typeof ensureIdle !== 'function' || await ensureIdle(item) !== true) throw Error('工具仍在使用或无法确认占用，未切换');
  signal?.throwIfAborted();
  const dest = checkRecords(current, target, env);
  const next = { ...dest.tools, [item.id]: current.record };
  registry.writeInstalled(target, { tools: next }, {flush:true});
  try {
    const resolved = registry.managed(item.id, env);
    if (!equal(strictRead(target).tools, next) || !resolved ||
        resolved.version !== current.record.version || path.resolve(resolved.dir) !== path.resolve(dir)) {
      throw Error('新位置的工具没有生效');
    }
    return resolved;
  } catch (cause) {
    // 不拿旧快照覆盖新添的组件，也不撤销已经被其他操作更新的同一项。
    try {
      const now = strictRead(target);
      if (!equal(now.tools[item.id], current.record)) throw Error('目标登记再次变化');
      delete now.tools[item.id];
      registry.writeInstalled(target, now, {flush:true});
    } catch (rollback) {
      throw new AggregateError([cause, rollback], '新位置登记回退失败，请保留两处工具并检查登记');
    }
    throw Error('新位置校验失败，已撤销本次登记，保留原工具', { cause });
  }
}

module.exports = { strictRead, registerCopy };
