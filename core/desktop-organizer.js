'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const storageRoots = require('./storage-roots');
const { copyThenRemove } = require('./cross-volume-move');
const run = promisify(execFile);
const launcher = name => /\.(lnk|url|bat|cmd)$/i.test(name);
// 一键收纳按类型分文件夹（2026-10-14 用户：不要逐项打勾，自动归纳、一键收纳）。
const CATEGORIES = [
  ['文档', /\.(docx?|txt|md|rtf|odt|wps)$/i],
  ['表格', /\.(xlsx?|xlsm|csv|et)$/i],
  ['演示', /\.(pptx?|dps|key)$/i],
  ['PDF', /\.pdf$/i],
  ['图片', /\.(png|jpe?g|gif|bmp|webp|svg|heic|ico|tiff?)$/i],
  ['音视频', /\.(mp4|mov|avi|mkv|wmv|flv|mp3|wav|m4a|flac|aac)$/i],
  ['压缩包', /\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i],
  ['安装包', /\.(exe|msi)$/i],
  ['代码', /\.(py|js|ts|json|ps1|sh|c|cpp|h|java|m|ipynb|html?|css|ya?ml|xml|log)$/i],
];
function categoryOf(name, isDirectory) {
  if (launcher(name)) return '快捷方式';
  if (isDirectory) return '文件夹';
  return (CATEGORIES.find(([, pattern]) => pattern.test(name)) || ['其他'])[0];
}
const MODES = { 'keep-launchers': item => item.kind !== '启动入口', all: () => true };
const localStamp = (date = new Date()) => { const p = n => String(n).padStart(2, '0'); return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`; };
const inside = (root, value) => { const rel = path.relative(root, value); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
async function exists(file) { try { await fs.lstat(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
// PowerShell failures come back as "Command failed: powershell.exe ... -EncodedCommand <base64>" plus a
// CLIXML progress/error stream. Users must never see that: keep only a short human reason.
function shortDesktopReason(raw) {
  const text = String(raw || '');
  const clixml = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map(m => m[1].replace(/_x000D__x000A_/g, ' ')).join(' ');
  const plain = (clixml || text)
    .replace(/Command failed:[^\n]*/g, '')
    .replace(/#<\s*CLIXML[\s\S]*/g, '')
    .replace(/-EncodedCommand\s+\S+/g, '')
    .replace(/\s+/g, ' ').trim();
  if (/access|denied|拒绝/i.test(plain)) return '没有权限读取桌面文件夹';
  if (/not find|cannot find|no desktop|找不到|不存在/i.test(plain)) return '桌面文件夹不存在或已被移走';
  if (/timed? ?out|超时/i.test(plain)) return '读取桌面超时';
  return plain && plain.length <= 80 && !/[A-Za-z0-9+/=]{60,}/.test(plain) ? plain : '系统没有返回可读的原因';
}
function desktopReadError(raw) {
  const error = new Error('暂时读不到桌面文件：' + shortDesktopReason(raw));
  error.detail = String(raw || '').slice(0, 4000);
  return error;
}
async function windowsDesktopEntries() {
  // Keep both configured root identities (personal vs public) even when one is missing or unreadable,
  // so partial scans cannot misclassify public items or break undo path validation for past batches.
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $opt=[Environment+SpecialFolderOption]::DoNotVerify; $personal=[Environment]::GetFolderPath('Desktop',$opt); $public=[Environment]::GetFolderPath('CommonDesktopDirectory',$opt); $defs=@(); if ($personal) { $defs+=[pscustomobject]@{kind='personal';root=$personal} } else { $defs+=[pscustomobject]@{kind='personal';root=''} }; if ($public -and (-not $personal -or $public.ToLowerInvariant() -ne $personal.ToLowerInvariant())) { $defs+=[pscustomobject]@{kind='public';root=$public} }; $known=@($defs | Where-Object { $_.root } | ForEach-Object { $_.root }); $okRoots=@(); $failed=@(); $items=@(); foreach ($d in $defs) { if (-not $d.root -or -not (Test-Path -LiteralPath $d.root)) { $failed+=[pscustomobject]@{kind=$d.kind;root=$d.root;missing=$true;error='no desktop folder found'}; continue }; try { $rows=@(Get-ChildItem -LiteralPath $d.root -Force -ErrorAction Stop); $okRoots+=$d.root; foreach ($r in $rows) { $items+=[pscustomobject]@{kind=$d.kind;root=$d.root;name=$r.Name;hidden=[bool]($r.Attributes -band ([IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::System));link=[bool]($r.Attributes -band [IO.FileAttributes]::ReparsePoint)} } } catch { $failed+=[pscustomobject]@{kind=$d.kind;root=$d.root;missing=$false;error=$_.Exception.Message} } }; [pscustomobject]@{ok=$true;personalRoot=$personal;publicRoot=$public;knownRoots=@($known);roots=@($okRoots);failedRoots=@($failed);items=@($items)} | ConvertTo-Json -Depth 4 -Compress`;
  let stdout;
  try {
    ({ stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000 }));
  } catch (e) { throw desktopReadError(e && (e.stderr || e.message)); }
  let data;
  try { data = JSON.parse(String(stdout || '').trim() || '{}'); } catch { throw desktopReadError(stdout); }
  if (!data || data.ok === false) throw desktopReadError(data && data.error);
  const okRoots = [].concat(data.roots || []).filter(Boolean);
  const knownRoots = [].concat(data.knownRoots || [data.personalRoot, data.publicRoot]).filter(Boolean);
  const failedRoots = [].concat(data.failedRoots || []).filter(Boolean);
  return {
    personalRoot: String(data.personalRoot || ''),
    publicRoot: String(data.publicRoot || ''),
    knownRoots: [...new Map(knownRoots.map(r => [String(r).toLowerCase(), String(r)])).values()],
    roots: okRoots,
    failedRoots,
    items: [].concat(data.items || []),
  };
}
// 归档与历史产物都落在产物根（AI_HUB_ARTIFACTS_ROOT，默认 ~/AI-Artifacts）下；它可能与桌面不在同一盘。
function createDesktopOrganizer({ home = os.homedir(), testRoot, artifactsRoot, windowsEntries = windowsDesktopEntries } = {}) {
  const artifacts = testRoot ? path.join(testRoot, 'AI-Artifacts') : path.resolve(artifactsRoot || storageRoots.artifactsRoot({ home }));
  const archive = testRoot ? path.join(testRoot, 'Desktop-Archive') : path.join(artifacts, 'Desktop-Archive');
  const roots = testRoot ? [path.join(testRoot, 'Desktop'), path.join(testRoot, 'PublicDesktop')] : null;
  let plan = null, desktopRoots = roots, knownDesktopRoots = roots;
  function mergeKnownRoots(list) {
    const map = new Map();
    for (const r of [...(knownDesktopRoots || []), ...(list || [])]) {
      if (r) map.set(String(r).toLowerCase(), String(r));
    }
    knownDesktopRoots = [...map.values()];
  }
  async function entries() {
    if (!roots) {
      const data = await windowsEntries();
      desktopRoots = [].concat(data.roots || []).filter(Boolean);
      const known = [].concat(data.knownRoots || [], [data.personalRoot, data.publicRoot], desktopRoots).filter(Boolean);
      mergeKnownRoots(known);
      return {
        items: [].concat(data.items || []),
        roots: desktopRoots,
        knownRoots: knownDesktopRoots,
        failedRoots: [].concat(data.failedRoots || []).filter(Boolean),
        personalRoot: String(data.personalRoot || ''),
        publicRoot: String(data.publicRoot || ''),
      };
    }
    const rows = [];
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      const kind = i === 0 ? 'personal' : 'public';
      await fs.mkdir(root, { recursive: true });
      for (const name of await fs.readdir(root)) rows.push({ kind, root, name, hidden: name.startsWith('.') || name === 'desktop.ini' });
    }
    return { items: rows, roots, knownRoots: roots, failedRoots: [], personalRoot: roots[0], publicRoot: roots[1] || '' };
  }
  async function scan() {
    const data = await entries();
    const blockingFailure = data.failedRoots.find(f => f.kind === 'personal' || !f.missing);
    if (blockingFailure) throw desktopReadError(blockingFailure.error || 'no desktop folder found');
    if (!data.roots.length) throw desktopReadError('no desktop folder found');
    const rows = data.items;
    const id = randomUUID();
    // 归档里一眼看得懂的批次名：本地时间 + 短编号（仍以年份开头，撤销按此找记录）。
    const batch = `${localStamp()}_${id.slice(0, 8)}`;
    const items = [], retained = [];
    for (const row of rows) {
      const source = path.join(row.root, row.name), stat = await fs.lstat(source);
      if (row.hidden || row.link || stat.isSymbolicLink() || row.name.startsWith('.')) { retained.push(row.name); continue; }
      const isLauncher = launcher(row.name);
      const category = categoryOf(row.name, stat.isDirectory());
      // 公共桌面（所有用户共用）的项目单独放一层，按显式根身份区分，避免单根扫描时误归入个人桌面。
      const publicDesktop = row.kind
        ? row.kind === 'public'
        : Boolean(data.publicRoot && row.root.toLowerCase() === data.publicRoot.toLowerCase() && row.root.toLowerCase() !== data.personalRoot.toLowerCase());
      const target = row.name === 'claude-artifacts' && stat.isDirectory()
        ? path.join(artifacts, '历史桌面产物', batch, row.name)
        : path.join(archive, batch, category, ...(publicDesktop ? ['公共桌面'] : []), row.name);
      items.push({ key: randomUUID(), name: row.name, source, target, category, kind: isLauncher ? '启动入口' : stat.isDirectory() ? '文件夹' : '文件', selected: !isLauncher,
        fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':') });
    }
    plan = { ok: true, id, batch, archive, artifacts, items, retained, failedRoots: data.failedRoots, partial: data.failedRoots.some(f => f.kind === 'personal' || !f.missing) };
    return plan;
  }
  async function lock(action) {
    await fs.mkdir(archive, { recursive: true });
    const lockDir = path.join(archive, '.organizer-lock');
    try { await fs.mkdir(lockDir); } catch (e) { if (e.code === 'EEXIST') throw new Error('桌面整理被其他操作占用；如上次意外退出，请检查归档记录后再处理锁目录'); throw e; }
    try { return await action(); } finally { await fs.rmdir(lockDir); }
  }
  async function save(receipt, file) {
    const temp = file + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temp, JSON.stringify(receipt, null, 2), { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temp, file);
  }
  async function move(source, target) {
    if (await exists(target)) throw new Error('目标已存在，已保留原文件');
    for (let parent = path.dirname(target); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (await exists(parent)) { const stat = await fs.lstat(parent); if (stat.isSymbolicLink()) throw new Error('目标目录含链接，已保留原文件'); }
    }
    const stat = await fs.lstat(source);
    if (stat.isSymbolicLink()) throw new Error('目录链接已保留');
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Files use an exclusive hard link; folder destinations have a unique batch UUID.
    // Desktop (C:) and the artifacts root (may be D:) can sit on different volumes:
    // hard links and rename then fail with EXDEV, so fall back to an exclusive copy + delete.
    if (stat.isFile()) {
      try { await fs.link(source, target); }
      catch (e) { if (e.code !== 'EXDEV') throw e; await copyThenRemove(source, target); return; }
      try { await fs.unlink(source); } catch (e) { await fs.unlink(target); throw e; }
    } else if (stat.isDirectory()) {
      try { await fs.rename(source, target); }
      catch (e) { if (e.code !== 'EXDEV') throw e; await copyThenRemove(source, target); }
    } else throw new Error('此项目不是普通文件或文件夹');
  }
  async function execute({ id, keys, mode } = {}) {
    if (!plan || id !== plan.id) throw new Error('预览已过期，请重新扫描');
    if (plan.partial) throw new Error('部分桌面目录读取失败，为避免遗漏暂不支持一键收纳，请重试');
    // 一键收纳：按模式选（保留快捷方式 / 全部收走），不需要逐项勾选。
    if (mode !== undefined) {
      if (!MODES[mode]) throw new Error('未知的收纳方式');
      keys = plan.items.filter(MODES[mode]).map(item => item.key);
      if (!keys.length) throw new Error('桌面上没有需要收纳的项目');
    }
    if (!Array.isArray(keys) || !keys.length) throw new Error('请选择需要收走的项目');
    const chosen = new Set(keys), snapshot = plan;
    if (keys.some(key => !snapshot.items.some(item => item.key === key))) throw new Error('清单不匹配，请重新扫描');
    return lock(async () => {
      plan = null;
      const receipt = { version: 1, batch: snapshot.batch, createdAt: new Date().toISOString(), rows: snapshot.items.filter(item => chosen.has(item.key)).map(item => ({ ...item, status: 'pending' })) };
      const file = path.join(archive, snapshot.batch + '.json');
      await save(receipt, file);
      for (const row of receipt.rows) {
        try {
          const stat = await fs.lstat(row.source);
          if ([stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':') !== row.fingerprint) throw new Error('预览后项目有变化，请重新扫描');
          await move(row.source, row.target); row.status = 'moved';
        } catch (e) { row.status = 'skipped'; row.error = e.message; }
        await save(receipt, file);
      }
      return { ok: true, receipt: file, moved: receipt.rows.filter(row => row.status === 'moved').length, rows: receipt.rows };
    });
  }
  async function undo() {
    return lock(async () => {
      // 按记录里的创建时间找最近一次（批次名只精确到秒，同一秒内的两次不能靠文件名排序）。
      const files = (await fs.readdir(archive)).filter(name => /^\d{4}-.*\.json$/.test(name));
      const receipts = [];
      for (const name of files) receipts.push({ name, data: JSON.parse(await fs.readFile(path.join(archive, name), 'utf8')) });
      receipts.sort((a, b) => String(b.data.createdAt || '').localeCompare(String(a.data.createdAt || '')) || b.name.localeCompare(a.name));
      let receipt, file;
      for (const { name, data: candidate } of receipts) {
        if (candidate.rows.some(row => row.status === 'moved' || row.status === 'pending')) { receipt = candidate; file = path.join(archive, name); break; }
      }
      if (!receipt) throw new Error('没有可以撤销的整理记录');
      if (!roots) {
        try { await entries(); } catch (e) { if (!knownDesktopRoots || !knownDesktopRoots.length) throw e; }
      }
      const allowed = knownDesktopRoots || [];
      if (!allowed.length) throw desktopReadError('no desktop folder found');
      let restored = 0;
      for (const row of receipt.rows) {
        if (!['moved', 'pending'].includes(row.status)) continue;
        if (!allowed.some(root => path.dirname(row.source).toLowerCase() === root.toLowerCase()) || !(inside(archive, row.target) || inside(artifacts, row.target))) throw new Error('整理记录中的路径不合法');
        try {
          if (row.status === 'pending' && !(await exists(row.target))) { row.status = 'skipped'; continue; }
          await move(row.target, row.source); row.status = 'restored'; restored++; delete row.error;
        } catch (e) { row.error = e.message; }
        await save(receipt, file);
      }
      await save(receipt, file);
      return { ok: true, receipt: file, restored, rows: receipt.rows };
    });
  }
  return { scan, execute, undo, archive, artifacts };
}
module.exports = { createDesktopOrganizer, inside, categoryOf, shortDesktopReason };
