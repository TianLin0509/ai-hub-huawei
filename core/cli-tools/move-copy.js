'use strict';
// 只操作目标盘上本次创建的临时目录，不写 installed.json，不删除原版。
// 调用方从主进程取得源根和组件、持有安装锁，切换前还要复核占用。
const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { inventory, checkParents, walk } = require('./move-inventory');
const { checkDestination, requireSpace } = require('./move-volumes');

function contains(parent, name) {
  const rel = path.relative(parent, name);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

async function checksum(file, signal, tick, length) {
  const hash = createHash('sha256');
  if (length === 0) return hash.digest('hex');
  for await (const chunk of createReadStream(file, { signal, end: length == null ? undefined : length - 1 })) {
    hash.update(chunk);
    tick(chunk.length);
  }
  return hash.digest('hex');
}

// 逐项比较目录、长度和摘要；不依赖两块盘的目录枚举次序。
async function compareTrees(item, stage, signal, tick, onSourceEntry) {
  for (const version of item.versions) {
    const dest = path.join(stage, version.relative);
    await checkParents(version.dir);
    await checkParents(dest);
    const expected = new Map();
    for await (const row of walk(version.dir, signal, item.id === 'git')) {
      const hash = row.directory ? null : await checksum(path.join(version.dir, row.name), signal, tick);
      expected.set(row.name, { ...row, hash });
      onSourceEntry?.(version, row);
    }
    for await (const row of walk(dest, signal)) {
      const ref = expected.get(row.name);
      if (!ref || row.directory !== ref.directory || row.size !== ref.size ||
          (!row.directory && ref.hash !== await checksum(path.join(dest, row.name), signal, tick))) {
        throw Error('工具副本和原文件不一致，仍使用原工具');
      }
      expected.delete(row.name);
    }
    if (expected.size) throw Error('工具副本缺少文件，仍使用原工具');
  }
}

function stageId(dir, st) {
  return { name:path.basename(dir), device:String(st.dev), file:String(st.ino), created:String(st.birthtimeNs) };
}

// 进程意外退出后只认本次保存过身份的目录。写到一半的文件必须与原件等长前缀相同。
async function clearInterrupted(item,target,saved,signal) {
  if (!saved) return;
  if (!/^\.move-[a-z0-9]{6}$/i.test(saved.name)) throw Error('无法确认临时目录');
  await checkParents(target);
  const dir = path.join(target,saved.name);
  let st;
  try { st = await fs.lstat(dir,{bigint:true}); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!st.isDirectory() || st.isSymbolicLink() || !st.ino || !isDeepStrictEqual(saved,stageId(dir,st))) {
    throw Error('临时目录已被替换，未清理');
  }
  const found = [];
  for await (const row of walk(dir,signal)) {
    const rel = row.name;
    const belongs = rel === item.id || item.versions.some(v =>
      rel === v.relative || rel.startsWith(v.relative + path.sep));
    if (!belongs) throw Error('临时目录有未知内容，未清理');
    const source = path.join(item.root,rel);
    const file = path.join(dir,rel);
    const orig = await fs.lstat(source);
    if (orig.isSymbolicLink() || (row.directory ? !orig.isDirectory() :
        !orig.isFile() || (orig.nlink !== 1 && item.id !== 'git') || orig.size < row.size ||
        await checksum(file,signal,()=>{}) !== await checksum(source,signal,()=>{},row.size))) {
      throw Error('临时文件与原件不符，未清理');
    }
    found.push({file,row});
  }
  signal?.throwIfAborted();
  if (!isDeepStrictEqual(saved,stageId(dir,await fs.lstat(dir,{bigint:true})))) throw Error('临时目录已被替换');
  for (const {file,row} of found.reverse()) {
    const now = await fs.lstat(file);
    if (now.isSymbolicLink() || row.ino !== now.ino || (!row.directory && now.mtimeMs !== row.mtimeMs)) throw Error('临时文件已变化');
    if (row.directory) await fs.rmdir(file);
    else await fs.unlink(file);
  }
  await fs.rmdir(dir);
}

async function stageTool(plan, target, { signal, onProgress = () => {}, checkVolume = checkDestination,
  previousStage, rememberStage } = {}) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(target) || contains(plan.root, target) || contains(target, plan.root)) {
    throw Error('新旧工具目录不能相同或互相包含');
  }
  const volume = await checkVolume(target);
  const item = await inventory(plan.root, plan.id, { signal });
  if (!isDeepStrictEqual(plan, item)) throw Error('工具已变化，请重新查看要搬的内容');
  if (previousStage) await clearInterrupted(item,target,previousStage,signal);
  requireSpace(previousStage ? await checkVolume(target) : volume,item.bytes);
  await fs.mkdir(target, { recursive: true });
  await checkParents(target);
  const dir = await fs.mkdtemp(path.join(target, '.move-'));
  const identity = await fs.lstat(dir, { bigint: true });
  async function discard() {
    await checkParents(target);
    const current = await fs.lstat(dir, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw Error('临时目录发生变化，已保留现场');
    }
    await fs.rm(dir, { recursive: true, maxRetries: 3 });
  }
  try {
    await rememberStage?.(stageId(dir,identity));
    let copied = 0, checked = 0, last = 0;
    // 小文件多时限频；每个阶段的起点、终点始终可见。
    function progress(phase, bytes, total) {
      const now = Date.now();
      if (!bytes || bytes === total || now - last >= 100) {
        last = bytes ? now : 0;
        onProgress({ phase, bytes, total });
      }
      signal?.throwIfAborted();
    }
    progress('copy', 0, item.bytes);
    for (const version of item.versions) {
      signal?.throwIfAborted();
      const dest = path.join(dir, version.relative);
      await fs.mkdir(dest, { recursive: true });
      await checkParents(version.dir);
      for await (const row of walk(version.dir, signal, item.id === 'git')) {
        const file = path.join(dest, row.name);
        if (row.directory) await fs.mkdir(file);
        else {
          const src = createReadStream(path.join(version.dir, row.name));
          await pipeline(src, async function* (chunks) {
            for await (const chunk of chunks) {
              yield chunk;
              progress('copy', copied += chunk.length, item.bytes);
            }
          }, createWriteStream(file, { flags: 'wx', flush: true }), { signal });
        }
      }
    }
    if (copied !== item.bytes) throw Error('复制时工具大小变化，仍使用原工具');
    progress('verify', 0, item.bytes * 2);
    await compareTrees(item, dir, signal, bytes => progress('verify', checked += bytes, item.bytes * 2));
    signal?.throwIfAborted();
    if (checked !== item.bytes * 2 || !isDeepStrictEqual(item, await inventory(item.root, item.id, { signal }))) {
      throw Error('核对时工具已变化，仍使用原工具');
    }
    signal?.throwIfAborted();
    return { dir, item, discard };
  } catch (error) {
    try { await discard(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], '原工具未改动，临时副本未能清理'); }
    throw error;
  }
}

module.exports = { stageTool, compareTrees };
