'use strict';
// 只读清点。调用方用主进程注册表确定根目录和组件，不能接受界面指定的源路径。
const fs = require('node:fs/promises');
const path = require('node:path');
const registry = require('./registry');
const { READY_MARK, ownedName, NAMES } = require('./installer');

const privateName = /^(?:\.?credentials\.json|auth\.json|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.claude|\.codex|\.gemini|\.cac|\.ai-hub-community|\.claude-session-hub)$/i;
function contained(rel) {
  return typeof rel === 'string' && rel.split(/[\\/]/).every(p => p && !/[:\0]|[. ]$/.test(p));
}
function versionDir(id, rel) {
  if (!registry.IDS.includes(id) || !contained(rel)) throw Error('工具登记的目录无效');
  const [tool, version, ...rest] = rel.split(/[\\/]/);
  if (tool !== id || rest.length || !version || !ownedName(version) || version.startsWith('.') || version.endsWith('.old')) {
    throw Error('无法确认是 Hub 安装的版本，保留原目录');
  }
  return path.join(id, version);
}
async function checkParents(dir) {
  const resolved = path.resolve(dir);
  const root = path.parse(resolved).root;
  let cursor = root;
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const st = await fs.lstat(cursor);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error('工具目录经过链接，保留原目录');
  }
}
// 只允许 Git 单一版本内闭合的硬链接组。目标一律展开为普通文件，容量按展开后计算。
async function* walk(dir, signal, allowGitLinks = false, rel = '', groups = new Map()) {
  signal?.throwIfAborted();
  const handle = await fs.opendir(path.join(dir, rel));
  for await (const entry of handle) {
    signal?.throwIfAborted();
    if (privateName.test(entry.name)) throw Error('工具目录中含个人配置，整项保留');
    const name = path.join(rel, entry.name);
    const st = await fs.lstat(path.join(dir, name));
    if (st.isSymbolicLink() || !(st.isDirectory() || st.isFile()) || (st.isFile() && st.nlink !== 1 && !allowGitLinks)) {
      throw Error('工具中含链接或特殊文件，整项保留');
    }
    let linkKey;
    if (st.isFile() && st.nlink !== 1) {
      const exact = await fs.lstat(path.join(dir,name),{bigint:true});
      if (!exact.isFile() || !exact.ino || exact.nlink !== BigInt(st.nlink)) throw Error('硬链接信息变化');
      linkKey = String(exact.dev) + ':' + String(exact.ino);
      const group = groups.get(linkKey) || { total:st.nlink, count:0 };
      if (group.total !== st.nlink) throw Error('硬链接数量变化');
      group.count++;
      groups.set(linkKey,group);
    }
    yield { name, directory: st.isDirectory(), size: st.isFile() ? st.size : 0, mtimeMs: st.mtimeMs, ino: st.ino, linkKey, nlink:st.nlink };
    if (st.isDirectory()) yield* walk(dir, signal, allowGitLinks, name, groups);
  }
  if (!rel && [...groups.values()].some(g => g.count !== g.total)) throw Error('硬链接指向工具版本目录以外，已保留');
}
async function measure(root, id, version, rel, digest, bin, signal) {
  signal?.throwIfAborted();
  const relative = versionDir(id, rel);
  const dir = path.join(root, relative);
  await checkParents(dir);
  const mark = path.join(dir, READY_MARK);
  const st = await fs.lstat(mark);
  if (!st.isFile() || st.nlink !== 1 || st.size > 16384) throw Error('安装标记不完整');
  const ready = JSON.parse(await fs.readFile(mark, 'utf8'));
  if (ready.id !== id || ready.version !== version || !/^[0-9a-f]{64}$/i.test(ready.sha256)
      || (digest !== undefined && ready.sha256 !== digest)) throw Error('工具登记和安装标记不一致');
  let bytes = 0, files = 0, maxLength = 0, found = !bin;
  const required = new Set(id === 'dsh' ? registry.DSH_RUNTIME_FILES.map(f => path.join('node_modules', f)) : []);
  for await (const row of walk(dir, signal, id === 'git')) {
    maxLength = Math.max(maxLength, row.name.length);
    if (row.directory) continue;
    files++;
    bytes += row.size;
    if (bin && row.name === path.normalize(bin)) found = true;
    required.delete(row.name);
  }
  if (!found || required.size || files < 2) throw Error('工具文件不完整，请先修复安装');
  return { version, relative, dir, bytes, files, maxLength, sha256: ready.sha256 };
}
async function inventory(root, id, { signal } = {}) {
  if (!registry.IDS.includes(id) || !path.isAbsolute(root)) throw Error('工具来源无效');
  await checkParents(root);
  const reg = await fs.lstat(path.join(root, 'installed.json'));
  if (!reg.isFile() || reg.nlink !== 1) throw Error('安装登记文件不是普通文件');
  const record = registry.readInstalled(root).tools[id];
  if (!record || !/^[0-9a-f]{64}$/i.test(record.sha256) || (record.bin && !contained(record.bin)) ||
      (record.pathDirs && (!Array.isArray(record.pathDirs) || record.pathDirs.some(d => d !== '.' && d !== '' && !contained(d))))) {
    throw Error('缺少可核实的安装记录，保留原目录');
  }
  const versions = [await measure(root, id, record.version, record.dir, record.sha256, record.bin, signal)];
  if (record.previous) {
    const rel = record.previousDir || id + '/' + record.previous;
    const old = await measure(root, id, record.previous, rel, undefined, null, signal);
    if (old.dir.toLowerCase() === versions[0].dir.toLowerCase()) throw Error('版本登记重复');
    versions.push(old);
  }
  return { id, name: NAMES[id], root, record, versions,
    bytes: versions.reduce((n, v) => n + v.bytes, 0), files: versions.reduce((n, v) => n + v.files, 0) };
}
module.exports = { inventory, walk, checkParents };
