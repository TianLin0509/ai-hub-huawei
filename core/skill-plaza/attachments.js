'use strict';

// 只接受主进程已扫描到的技能。每次操作重新核对根目录和文件，不执行技能里的脚本。
const fs = require('node:fs/promises');
const path = require('node:path');
const rules = require('./rules');
const { ORIGIN_FILE, MARK } = require('./installer');
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 200;
const SKIP = new Set(['node_modules', '__pycache__', 'venv', ORIGIN_FILE, '_skillhub_meta.json', 'skill.md.bak', 'desktop.ini', 'thumbs.db']);
const images = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.gif', 'gif'], ['.webp', 'webp']]);
const safe = name => name && !name.startsWith('.') && !/\.weclaw-orig$/i.test(name) && !SKIP.has(name.toLowerCase())
  && !/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$|\.asar$/i.test(name);
const changed = '技能文件已移动或无法读取，请刷新文件列表。';

async function check(file, dir) {
  const stat = await fs.lstat(file);
  if ((dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    || path.relative(file, await fs.realpath(file))) throw Error(changed);
  return stat;
}

async function matchesOrigin(dir, from, id) {
  try {
    const file = path.join(dir, ORIGIN_FILE);
    if ((await check(file, false)).size > MAX_BYTES) return false;
    const origin = JSON.parse(await fs.readFile(file, 'utf8'));
    return origin.from === from && origin.id === id;
  } catch { return false; }
}

// 账号目录可通过联接共享整个 skills。只解析已知的父目录，不把技能自身或内部链接当作可信根。
const localDir = dir => typeof dir === 'string' && path.isAbsolute(dir) && !/^[\\/]{2}/.test(dir);
async function canonicalBase(dir) {
  if (!localDir(dir)) return null;
  const real = await fs.realpath(dir).catch(() => null);
  return localDir(real) ? real : null;
}

// 切号会话在独立目录中只联接资源。核对归属和技能目标，不读取 auth.json 或账号配置。
async function checkRuntime(service, profile, base) {
  if (!localDir(service.dataDir)) throw Error(changed);
  const runtimes = path.join(service.dataDir, 'codex-account-runtime');
  const rel = path.relative(runtimes, profile);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rel)) throw Error(changed);
  const file = path.join(profile, require('../codex-account-runtime').MARKER);
  if ((await check(file, false)).size > MAX_BYTES) throw Error(changed);
  const m = JSON.parse(await fs.readFile(file, 'utf8'));
  if (m.version !== 1 || m.sessionId !== rel || !Number.isSafeInteger(m.generation) || m.generation < 1 ||
    !localDir(m.home) || path.relative(profile, m.home) || !m.resources || typeof m.resources !== 'object' ||
    Array.isArray(m.resources)) throw Error(changed);
  // 切号时还没有技能目录的账号可能在运行后才创建普通 skills 目录。
  const expected = m.resources.skills ?? path.join(profile, 'skills');
  if (!localDir(expected) || path.relative(base, expected)) throw Error(changed);
}

function skillParent(base, parent, agent) {
  const group = path.relative(base, parent);
  if (!group) return true;
  // 和能力盘点保持一致，二级目录不能在这里被 realpath 展开。
  return agent === 'codeagent' ? safe(group) : agent === 'codex' && group === '.system';
}

async function installedRoot(service, id) {
  const item = await service.find(id);
  if (item.use !== 'installed') throw Error(changed);
  const targets = service.targets();
  const bases = targets.map(t => t.dir).filter(localDir);
  if (item.source === 'local' && service.homeDir) bases.push(path.join(service.homeDir, '.codex', 'skills'));
  let dir;
  if (item.source === 'local' || item.source === 'community') {
    if (!localDir(item.path)) throw Error(changed);
    const parent = path.dirname(item.path);
    const source = item.source === 'local' && item.attachmentSource;
    const profile = source?.scope?.startsWith('profile:') ? source.scope.slice(8) : null;
    let known = bases.find(base => !path.relative(base, parent));
    if (profile && ['codex','deepseek','codeagent'].includes(source.agent)) {
      if (!localDir(profile) || !localDir(source.realPath)) throw Error(changed);
      known = path.join(profile, 'skills');
      if (!skillParent(known, parent, source.agent)) throw Error(changed);
      bases.push(known);
    } else if (!known && source?.agent === 'codeagent') {
      known = targets.find(t => t.id === 'codeagent' && localDir(t.dir) && skillParent(t.dir, parent, 'codeagent'))?.dir;
    } else if (!known && source?.agent === 'codex' && service.homeDir) {
      const codex = path.join(service.homeDir, '.codex', 'skills');
      if (skillParent(codex, parent, 'codex')) known = codex;
    }
    dir = path.resolve(item.path);
    if (known) {
      const base = await canonicalBase(known);
      if (!base) throw Error(changed);
      if (profile) await checkRuntime(service, profile, base);
      const group = path.relative(known, parent);
      if (group) await check(path.join(base, group), true);
      dir = path.join(base, group, path.basename(dir));
    } else if (item.source === 'community') {
      const resolved = await Promise.all(bases.map(canonicalBase));
      if (!resolved.some(base => base && !path.relative(base, parent))) throw Error(changed);
    }
    if (item.source === 'community' && !await matchesOrigin(dir, require('../community-plaza/installer').PLAZA_MARK, id)) throw Error(changed);
  } else if (item.source === 'weclaw') {
    for (const t of targets) {
      if (!item.installedIn?.includes(t.id)) continue;
      const base = await canonicalBase(t.dir);
      if (!base) continue;
      const candidate = path.join(base, rules.targetName(item.name));
      if (await matchesOrigin(candidate, MARK, id)) { dir = candidate; break; }
    }
  }
  if (!localDir(dir)) throw Error(changed);
  let root = path.resolve(dir);
  // 支持官方安装器把同名技能链接到另一家已知技能根目录。内部文件与子目录不跟随链接。
  if (item.source === 'local' && (await fs.lstat(root)).isSymbolicLink()) {
    const actual = await fs.realpath(root);
    const resolved = await Promise.all(bases.map(canonicalBase));
    if (!localDir(actual) || !resolved.some(base => base && !path.relative(path.join(base, path.basename(root)), actual))) throw Error(changed);
    root = actual;
  }
  await check(root, true);
  await check(path.join(root, 'SKILL.md'), false);
  const scanned = item.attachmentSource?.realPath;
  if (scanned && (!localDir(scanned) || path.relative(scanned, path.join(root, 'SKILL.md')))) throw Error(changed);
  return root;
}

async function list(root) {
  const queue = [''], files = [];
  let visited = 0, skipped = false;
  for (const parent of queue) {
    const here = path.join(root, parent);
    await check(here, true);
    for await (const entry of await fs.opendir(here)) {
      if (++visited > 1000 || files.length >= MAX_FILES) return { files, partial: true };
      if (!safe(entry.name) || (!parent && /^skill\.md$/i.test(entry.name))) continue;
      const name = parent ? parent + '/' + entry.name : entry.name;
      if (entry.isDirectory()) queue.push(name);
      else if (entry.isFile()) files.push(name);
      else skipped = true;
    }
  }
  return { files, partial: skipped };
}

async function preview(root, name) {
  if (typeof name !== 'string' || name.length > 4096 || /^skill\.md$/i.test(name) || !name.split('/').every(safe)) throw Error(changed);
  const file = path.join(root, name);
  const stat = await check(file, false);
  const hint = '请打开文件夹查看。';
  if (stat.size > MAX_BYTES) return { hint: '文件超过 1 MB，' + hint };
  const fd = await fs.open(file, 'r');
  try {
    const actual = await fd.stat();
    if (!actual.isFile() || stat.dev !== actual.dev || stat.ino !== actual.ino || actual.size !== stat.size) throw Error(changed);
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await fd.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw Error(changed);
    const image = images.get(path.extname(name).toLowerCase());
    if (image) return { image: 'data:image/' + image + ';base64,' + data.toString('base64') };
    if (!data.includes(0) && require('node:buffer').isUtf8(data)) return { text: data.toString('utf8') };
    return { hint: '此格式不支持预览，' + hint };
  } finally { await fd.close(); }
}

async function attachments(service, { id, action, name }, openFolder = dir => require('electron').shell.openPath(dir)) {
  try {
    const root = await installedRoot(service, id);
    if (action === 'folder') {
      if (await openFolder(root)) return { error: '打开文件夹失败，请检查访问权限后重试。' };
      return { opened: true };
    }
    if (action === 'read') return await preview(root, name);
    if (action === 'list') {
      const result = await list(root);
      result.files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
      return result;
    }
  } catch { /* 不向界面回传本机路径或底层错误 */ }
  throw Error(changed);
}

module.exports = { attachments };
