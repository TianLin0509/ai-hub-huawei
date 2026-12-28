'use strict';
// 技能广场 · 员工助手来源：扫三个根目录、读技能、分析依赖与敏感标记。只读，不跟随符号链接/联接。
const fs = require('node:fs');
const path = require('node:path');
const rules = require('./rules');

// 上限 5000 个文件 / 200 MB（Issue #133，原 2000 / 50 MB 挡住了带样板与素材的大技能）。
const LIMIT_FILES = 5000;
const LIMIT_BYTES = 200 * 1024 * 1024;
// 单个技能预览、导入时超限后继续数总量（给提示用），数到这么多或超过限时就停；全量扫描一超限就停。
const COUNT_CAP_FILES = 50000;
const COUNT_BUDGET_MS = 1500;
const TEXT_MAX = 2 * 1024 * 1024;
// 可重建的依赖、缓存与版本库目录不复制（装好后按技能说明重装依赖即可）。
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox']);
// venv / .venv 只在真是 Python 虚拟环境（目录里有 pyvenv.cfg）时才跳过：技能里名叫 venv 的真实数据目录照常复制。
const VENV_DIRS = new Set(['venv', '.venv']);
function shouldSkipDir(abs, name) {
  if (!SKIP_DIRS.has(name)) return false;
  if (!VENV_DIRS.has(name)) return true;
  // lstat 不跟随链接：pyvenv.cfg 是指向别处的链接时不算虚拟环境。
  try { return fs.lstatSync(path.join(abs, 'pyvenv.cfg')).isFile(); } catch { return false; }
}
const SKIP_FILES = new Set(['_skillhub_meta.json', '.register.json', '.cloud-sync.json']);
const TEXT_EXT = new Set(['.md', '.py', '.js', '.mjs', '.cjs', '.ps1', '.json', '.txt', '.sh', '.ts', '.yaml', '.yml', '.bat', '.cmd']);
const ID_PREFIX = 'weclaw:';

function weclawRoots(homeDir, installFile = '') {
  // 员工助手 7.11 起还按「场景」各放一份技能（.config/weclaw/scenario/<编号>/skills）；排在三个主目录之后，
  // 同名按顺序取第一个，主目录有的不会重复；主目录被清空或改版后，场景里的技能仍能看到。
  const scenarioDir = path.join(homeDir, '.config', 'weclaw', 'scenario');
  const scenarios = listDir(scenarioDir).filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
    .map(e => e.name).sort().slice(0, 50).map(name => path.join(scenarioDir, name, 'skills'));
  // 公司真机核对（Q-1209-02）：员工助手 7.7.x 自带的 31 个官方办公技能（PPT/WeLink/请假/报销/内网检索等）
  // 放在安装目录下的 opencode-config/official_configs/{skills,ohos_skills}，排在用户目录之后去重兜底。
  const installRoots = [];
  if (typeof installFile === 'string' && installFile.trim()) {
    const base = path.dirname(installFile.trim());
    for (const rel of [
      ['resources', 'opencode-config', 'official_configs', 'skills'],
      ['resources', 'opencode-config', 'official_configs', 'ohos_skills'],
      ['opencode-config', 'official_configs', 'skills'],
      ['opencode-config', 'official_configs', 'ohos_skills'],
    ]) {
      const dir = path.join(base, ...rel);
      try { if (fs.existsSync(dir) && !isLink(dir)) installRoots.push(dir); } catch { /* 忽略不可读目录 */ }
    }
  }
  return [
    path.join(homeDir, '.config', 'weclaw', 'opencode', 'skills'),
    path.join(homeDir, '.skillhub', 'workspace', 'skills'),
    path.join(homeDir, '.config', 'weclaw', 'package', 'default', 'skills'),
    ...scenarios,
    ...installRoots,
  ];
}

const isLink = file => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };
function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}
/** 防路径穿越：child 必须落在 root 之内。 */
function inside(root, child) {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 员工助手云端同步的技能常多套一层目录（04_工时填报/itimes-timesheet/SKILL.md）：取最浅的 SKILL.md，最多下探 3 层。 */
function findSkillRoot(dir) {
  if (fs.existsSync(path.join(dir, 'SKILL.md')) && !isLink(path.join(dir, 'SKILL.md'))) return dir;
  let level = [dir];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const d of level) for (const e of listDir(d)) {
      if (!e.isDirectory() || e.isSymbolicLink() || shouldSkipDir(path.join(d, e.name), e.name) || e.name.startsWith('.')) continue;
      const sub = path.join(d, e.name), md = path.join(sub, 'SKILL.md');
      if (fs.existsSync(md) && !isLink(md)) return sub;
      next.push(sub);
    }
    level = next.sort();
  }
  return '';
}

// 扫描时的真实位置（解析掉 Windows 短文件名，如 ABCDEF~1）：安装时据此判断「真实位置变了没有」
function realPath(p) { try { return fs.realpathSync.native(p); } catch { return ''; } }

function readMeta(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, '_skillhub_meta.json'), 'utf8').replace(/^﻿/, '');
    const meta = JSON.parse(raw);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
    delete meta.s3ZipKey; // 云存储对象路径不带走
    return meta;
  } catch { return {}; }
}

/**
 * 列出要复制的文件（相对路径），跳过可重建目录（记下跳过了哪些）；遇到符号链接/联接只记下不跟随；
 * 默认（全量扫描）一超限就停；countAll（单个技能预览、导入）超限后继续数总量，
 * 到 COUNT_CAP_FILES 个文件或 COUNT_BUDGET_MS 就停（countCapped），提示里能写出实际有多少。
 * 返回 { files:[{rel,size}], links:[rel], skippedDirs:[rel], tooLarge, fileCount, totalBytes, countCapped }
 */
function listFiles(root, { countAll = false, budgetMs = COUNT_BUDGET_MS, now = Date.now } = {}) {
  const files = [], links = [], skippedDirs = [];
  let totalBytes = 0, fileCount = 0, tooLarge = false, countCapped = false, stopped = false;
  const deadline = now() + budgetMs;
  const walk = (dir, rel) => {
    for (const e of listDir(dir).sort((a, b) => a.name.localeCompare(b.name))) {
      if (stopped) return;
      const abs = path.join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (!inside(root, abs)) continue;
      if (e.isSymbolicLink()) { links.push(r); continue; }
      if (e.isDirectory()) { if (shouldSkipDir(abs, e.name)) skippedDirs.push(r); else walk(abs, r); continue; }
      if (!e.isFile() || SKIP_FILES.has(e.name)) continue;
      let size = 0; try { size = fs.lstatSync(abs).size; } catch { continue; }
      fileCount++; totalBytes += size;
      if (!tooLarge || !rel) files.push({ rel: r, size }); // 根目录文件始终记（SKILL.md 等会被替换，算总数要扣掉）
      if (fileCount > LIMIT_FILES || totalBytes > LIMIT_BYTES) tooLarge = true;
      if (tooLarge && !countAll) stopped = true;
      else if (tooLarge && (fileCount >= COUNT_CAP_FILES || now() > deadline)) { countCapped = true; stopped = true; }
    }
  };
  walk(root, '');
  return { files, links, skippedDirs, tooLarge, fileCount, totalBytes, countCapped };
}

/**
 * 依赖检测用的文本表：每个文件都按文件名参与检测（正文为空串）；小于 2 MB 的文本文件再读正文。
 * 返回 { texts, unscanned }：unscanned 是本该看正文却没看到的文本文件（太大、读失败、技能整体超限）。
 */
function readTexts(root, files, { skipBodies = false, skillMd = '' } = {}) {
  const texts = {}, unscanned = [];
  for (const f of files) {
    texts[f.rel] = '';
    const isText = TEXT_EXT.has(path.extname(f.rel).toLowerCase()) && !f.rel.endsWith('-lock.json');
    if (!isText) continue;
    if (f.rel === 'SKILL.md' && skillMd) { texts[f.rel] = skillMd; continue; }
    if (skipBodies || f.size > TEXT_MAX) { unscanned.push(f.rel); continue; }
    try { texts[f.rel] = fs.readFileSync(path.join(root, ...f.rel.split('/')), 'utf8'); } catch { unscanned.push(f.rel); }
  }
  if (skillMd && !('SKILL.md' in texts)) texts['SKILL.md'] = skillMd;
  return { texts, unscanned };
}

/** 读一个员工助手技能目录（entryDir 是根目录下的一项）。返回 null 表示不是技能或应跳过。 */
function readSkill(rootIndex, root, entryName, seenIds = null) {
  const entryDir = path.join(root, entryName);
  if (!inside(root, entryDir) || isLink(entryDir)) return null;
  const skillRoot = findSkillRoot(entryDir);
  if (!skillRoot) return null; // core 这类没有 SKILL.md 的目录
  const meta = { ...readMeta(entryDir), ...readMeta(skillRoot) };
  if (meta.enabled === false || meta.visibility === 'internal') return { skipped: true, entryName };
  let text = '';
  try { text = fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8'); } catch { return null; }
  const { fm, order, body } = rules.parseFrontmatter(text);
  const sourceName = fm.name || meta.name || path.basename(skillRoot);
  const normalized = rules.slug(sourceName, meta.skillId, path.basename(skillRoot), entryName);
  // 前面的根目录已有同名技能（7.11 按场景各放一份）：不再逐个文件读正文，免得场景多时扫描超时。
  if (seenIds && seenIds.has(ID_PREFIX + normalized)) return { duplicate: true, entryName };
  const listing = listFiles(skillRoot);
  const { texts, unscanned } = readTexts(skillRoot, listing.files, { skipBodies: listing.tooLarge, skillMd: text });
  const deps = rules.detectDeps(texts);
  // 正文没扫到的文本文件不能当成「没依赖」：降为需改写，迁移说明里写原因。
  if (unscanned.length) deps.push({ key: 'unscanned', label: '未检查的文件', tier: 'fix', files: unscanned.slice(0, 5),
    why: `有 ${unscanned.length} 个文本文件${listing.tooLarge ? '（技能整体超限）' : '超过 2 MB 或读不出'}，没有检查正文，无法确认是否依赖员工助手，导入后请人工核对` });
  const sensitive = rules.detectSensitive(texts);
  const description = String(fm.description || meta.description_zh || meta.description || '').trim();
  const displayName = String(meta.display_name || meta.displayName || fm.name || entryName);
  const use = rules.useTier({ names: [normalized, sourceName, entryName, path.basename(skillRoot)], deps });
  // 官方包有时给清单名追加数字（目录名不变）。只补检索别名，保存、回读与移除继续按原始编号。
  const dirName = path.basename(skillRoot).toLowerCase();
  const alias = /^[a-z0-9][a-z0-9._-]{1,79}$/.test(dirName)
    && normalized.replace(/-\d{1,4}$/, '') === dirName && normalized !== dirName ? dirName : '';
  return {
    id: ID_PREFIX + normalized, source: 'weclaw', name: normalized, displayName, description, ...(alias ? { directoryAlias: alias } : {}),
    category: rules.classifyCategory(`${sourceName} ${displayName} ${entryName}`, description),
    use, companyOnly: Object.keys(sensitive).length > 0, sensitive,
    deps: deps.map(({ key, label, why, files }) => ({ key, label, why, files })),
    installedIn: [], version: meta.version ? String(meta.version) : undefined, path: skillRoot,
    // 以下只在主进程用，不送页面
    _internal: { root, rootIndex, entryDir, skillRoot, skillRootReal: realPath(skillRoot), fm, order, body, bodyLine: text.split('\n').length - body.split('\n').length, meta, sourceName, listing, tier: use },
  };
}

/** 扫三个根目录，同名按根目录顺序取第一个。 */
function scanWeclaw(homeDir, { roots = weclawRoots(homeDir) } = {}) {
  const items = new Map(), skipped = [];
  roots.forEach((root, index) => {
    if (isLink(root)) return;
    for (const e of listDir(root)) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue; // 符号链接/联接 isDirectory() 为假，直接不看
      const item = readSkill(index, root, e.name, items);
      if (!item || item.duplicate) continue;
      if (item.skipped) { skipped.push(item.entryName); continue; }
      if (!items.has(item.id)) items.set(item.id, item);
    }
  });
  return { items: [...items.values()], skipped, roots: roots.filter(r => fs.existsSync(r)) };
}

module.exports = { LIMIT_FILES, LIMIT_BYTES, SKIP_DIRS, SKIP_FILES, shouldSkipDir, ID_PREFIX, weclawRoots, findSkillRoot, readMeta, listFiles, readSkill, scanWeclaw, inside, isLink };
