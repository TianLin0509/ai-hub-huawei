// Hub-owned binding for the installed CodeAgent native signer. No adapter archive,
// native binary, endpoint or credential is distributed with this module.
import { lstat, readFile, readdir, mkdir, copyFile, rename, rm } from 'node:fs/promises';
import { join, dirname, basename, resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isSignerVersion, baseVersion } from './version-format.mjs';
import { isWholePeBinary, hasSnapSignerExports } from './pe-exports.mjs';

const require = createRequire(import.meta.url);
// 命令行和签名运行库在安装目录里的位置（新旧两种安装布局，Issue #850）。
const cliPath = require('./codeagent-cli-path.cjs');
const DLL = 'libsnap_engine.dll', FFI = 'koffi.node';
const fail = code => Object.assign(new Error(code), { code });
async function plainFile(file, maxBytes = 128 * 1024 * 1024) {
  try { const s = await lstat(file); return s.isFile() && !s.isSymbolicLink() && s.size > 0 && s.size <= maxBytes ? s : null; }
  catch { return null; }
}
async function pair(dir) {
  try {
    const s = await lstat(dir);
    if (!s.isDirectory() || s.isSymbolicLink()) return null;
    const dll = join(dir, DLL), ffi = join(dir, FFI), info = await plainFile(dll);
    return info && await plainFile(ffi) ? { dll, ffi, mtimeMs: info.mtimeMs } : null;
  } catch { return null; }
}

async function verifyControlledDir(dir, codeagentDir, tempDir) {
  const homes = codeagentDir ? [...new Set([codeagentDir, cliPath.resolveCodeAgentCli(codeagentDir).home].filter(Boolean))] : [];
  const roots = [...homes.map(home => ({ base: join(home, 'temp', 'codeagent'), stop: codeagentDir })),
    ...[tempDir, tempDir && join(tempDir, 'codeagent')].filter(Boolean).map(base => ({ base, stop: base }))];
  const inside = base => { const rel = relative(resolve(base), dir); return rel.startsWith('..') || isAbsolute(rel) ? null : rel; };
  const loose = [...homes.map(home => ({ base: home, stop: codeagentDir })), ...(tempDir ? [{ base: tempDir, stop: tempDir }] : [])]
    .filter(r => { const rel = inside(r.base); return rel !== null && !(r.base === codeagentDir && /^versions(?:[\\/]|$)/i.test(rel)); });
  const root = roots.find(r => /^signer-x64-win32-[A-Za-z0-9._-]+$/.test(relative(resolve(r.base), dir))) || loose[0];
  if (!root) return false;
  const stop = resolve(root.stop);
  for (let cursor = dir; ; cursor = dirname(cursor)) {
    try { const s = await lstat(cursor); if (!s.isDirectory() || s.isSymbolicLink()) return false; } catch { return false; }
    if (cursor.toLowerCase() === stop.toLowerCase()) break;
    if (dirname(cursor) === cursor) return false;
  }
  return true;
}

function isControlledTempDir(dir, codeagentDir, tempDir) {
  const inside = base => {
    if (!base) return false;
    const rel = relative(resolve(base), resolve(dir));
    return !rel.startsWith('..') && !isAbsolute(rel);
  };
  if (tempDir && inside(tempDir)) return true;
  const homes = codeagentDir ? [...new Set([codeagentDir, cliPath.resolveCodeAgentCli(codeagentDir).home].filter(Boolean))] : [];
  return homes.some(home => inside(join(home, 'temp')));
}

function isInsideBase(dir, base) {
  if (!dir || !base) return false;
  const rel = relative(resolve(base), resolve(dir));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

async function isOnlySignerDirInInstallTemp(codeagentDir, targetDir, expectedVersion = '') {
  const base = join(codeagentDir, 'temp', 'codeagent');
  const targetKey = resolve(targetDir).toLowerCase();
  // 目标必须在 <安装根>\temp\codeagent\<子目录> 下；若子目录名内嵌版本号则不得与当前版本冲突。
  if (dirname(resolve(targetDir)).toLowerCase() !== resolve(base).toLowerCase()) return false;
  const embeddedVer = basename(targetDir).match(/\b(\d+\.\d+\.\d+(?:\.[0-9A-Za-z]+){0,3})\b/)?.[1] || '';
  if (embeddedVer && expectedVersion && baseVersion(embeddedVer) !== baseVersion(expectedVersion)) return false;
  let entries = [];
  try { entries = await readdir(base, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      if (/signer|snap/i.test(entry.name)) return false;
      continue;
    }
    if (!entry.isDirectory()) continue;
    const sub = join(base, entry.name);
    if (resolve(sub).toLowerCase() === targetKey) continue;
    if (await pair(sub) || await adaptivePairInDir(sub)) return false;
    if (/signer|snap/i.test(entry.name)) {
      let subEntries = [];
      try { subEntries = await readdir(sub, { withFileTypes: true }); } catch { return false; }
      if (subEntries.some(e => e.isFile() || e.isSymbolicLink())) return false;
    }
  }
  return true;
}

async function loadedPair(files, codeagentDir, tempDir, { fallbackFfi = '', expectedVersion = '' } = {}) {
  if (!files) return null;
  const sharedInstallTemp = dir => !!(codeagentDir && cliPath.isNewLayout(codeagentDir) && isInsideBase(dir, join(codeagentDir, 'temp')));
  if ([files.dll, files.ffi].every(p => typeof p === 'string' && isAbsolute(p))) {
    const dir = dirname(resolve(files.dll));
    if (basename(files.dll).toLowerCase() === DLL && basename(files.ffi).toLowerCase() === FFI &&
        dirname(resolve(files.ffi)).toLowerCase() === dir.toLowerCase()) {
      if (!(await verifyControlledDir(dir, codeagentDir, tempDir))) return null;
      if (sharedInstallTemp(dir) && !(await isOnlySignerDirInInstallTemp(codeagentDir, dir, expectedVersion))) return null;
      const hit = await pair(dir);
      return hit && sharedInstallTemp(dir) ? { ...hit, retainedFrom: 'install-temp' } : hit;
    }
    return null;
  }
  // 自适应路径：CLI 进程加载了改名的签名 DLL，或只加载了签名 DLL（Bun 原生 FFI，未加载 koffi.node，仅限受控 temp 子目录桥接归档 FFI）。
  // 新版多版本布局下，共享安装根 temp\codeagent 统一交由 installRootFreshSinglePair 校验「目录里就一对 + 版本与签名一致」。
  const seen = Array.isArray(files.seen) ? files.seen.filter(p => typeof p === 'string' && isAbsolute(p)) : [];
  const checkedDirs = new Set();
  for (const mod of seen) {
    if (!/\.dll$/i.test(mod)) continue;
    const dir = dirname(resolve(mod));
    const key = dir.toLowerCase();
    if (checkedDirs.has(key)) continue;
    checkedDirs.add(key);
    if (sharedInstallTemp(dir)) continue;
    if (!(await verifyControlledDir(dir, codeagentDir, tempDir))) continue;
    const allowBridge = isControlledTempDir(dir, codeagentDir, tempDir) ? fallbackFfi : '';
    const hit = await adaptivePairInDir(dir, { fallbackFfi: allowBridge });
    if (hit) return hit;
  }
  return null;
}

export async function findNativeRuntime({ codeagentDir, runtimeDir, tempDir } = {}) {
  const binDir = codeagentDir ? cliPath.codeagentCliBin(codeagentDir) : '';
  const appDir = binDir && codeagentDir && cliPath.isNewLayout(codeagentDir) ? join(binDir, 'app') : '';
  for (const dir of [runtimeDir, binDir, appDir].filter(Boolean)) {
    const hit = await pair(dir); if (hit) return hit;
  }
  if (!tempDir) return null;
  try {
    const candidates = [];
    for (const base of [tempDir, join(tempDir, 'codeagent')]) {
      let entries = [];
      try { entries = await readdir(base, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !/^signer-x64-win32-[A-Za-z0-9._-]+$/.test(entry.name)) continue;
        const hit = await pair(join(base, entry.name)); if (hit) candidates.push(hit);
      }
    }
    return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)[0] || null;
  } catch { return null; }
}

// 找不到签名运行库时说清「找到了什么」（内源 #3061，2026-12-23；#3180，2026-12-25）：只读、只看名字，不复制、不加载、不改名。
// 看的地方和上面查找的一样：安装目录（及当前版本目录）的 bin、temp\codeagent，探测用的 TEMP 及其 codeagent 子目录。
// verdict：
//   'no-signer-dir'   哪里都没有 signer-* 目录 → 多半是新版 CodeAgent 换了位置（或这次退出太快、还没解出来）
//   'renamed-files'   有 signer-* 目录，但里面没有 libsnap_engine.dll + koffi.node 这一对 → 新版换了文件名
//   'unreadable'      有目录读不了（EACCES / EPERM：安全软件隔离、没有读取权限）→ 回退 CodeAgent 没用
//   'pair-present'    当前版本自己的目录里有完整的一对（查找时机不对，比如 CLI 退出太快）→ 重试通常能好
//   'stale-install-pair' 安装根 temp\codeagent 有旧残留或多套运行库，而当前版本目录里没有 → 区分 1B 假象，不误报 pair-present
//   'multiple-pairs'  当前版本目录里有多套内容不一致的签名运行库，拒绝猜测
//   'junction-blocked' 安装目录或运行库路径经过符号链接或目录联接，按安全边界拒绝
export async function describeNativeRuntimeMiss({ codeagentDir, tempDir, readdirFn = readdir, lstatFn = lstat } = {}) {
  let versionHome = '';
  if (codeagentDir) {
    try {
      const resolved = cliPath.resolveCodeAgentCli(codeagentDir);
      if (resolved.home && resolve(resolved.home).toLowerCase() !== resolve(codeagentDir).toLowerCase()) {
        versionHome = resolved.home;
      }
    } catch { versionHome = ''; }
  }
  const isVersioned = !!versionHome;
  let junctionWhere = '';
  const checkLink = async (where, target) => {
    if (!target || junctionWhere) return;
    try {
      const s = await lstatFn(target);
      if (s && typeof s.isSymbolicLink === 'function' && s.isSymbolicLink()) junctionWhere = where;
    } catch { /* 目录不存在忽略 */ }
  };
  if (codeagentDir) {
    await checkLink('install-root', codeagentDir);
    await checkLink('versions', join(codeagentDir, 'versions'));
    if (versionHome) {
      await checkLink('versions', versionHome);
      await checkLink('version-temp', join(versionHome, 'temp'));
      await checkLink('version-temp', join(versionHome, 'temp', 'codeagent'));
    }
    await checkLink('install-temp', join(codeagentDir, 'temp'));
    await checkLink('install-temp', join(codeagentDir, 'temp', 'codeagent'));
  }
  if (tempDir) {
    await checkLink('probe-temp', tempDir);
    await checkLink('probe-temp', join(tempDir, 'codeagent'));
  }
  const bases = isVersioned
    ? [
        ['version-temp', join(versionHome, 'temp', 'codeagent')],
        ['version-temp-root', join(versionHome, 'temp')],
        ...(tempDir ? [['probe-temp', tempDir], ['probe-temp', join(tempDir, 'codeagent')]] : []),
        ['install-temp', join(codeagentDir, 'temp', 'codeagent')],
        ['install-temp-root', join(codeagentDir, 'temp')],
      ]
    : [
        ...(codeagentDir ? [['install-temp', join(codeagentDir, 'temp', 'codeagent')], ['install-temp-root', join(codeagentDir, 'temp')]] : []),
        ...(tempDir ? [['probe-temp', tempDir], ['probe-temp', join(tempDir, 'codeagent')]] : []),
      ];
  const signerDirs = [], unreadable = [];
  const denied = e => e && (e.code === 'EACCES' || e.code === 'EPERM');
  for (const [where, base] of bases) {
    let entries = [];
    // 读不了（安全软件隔离、没有读取权限）和「没有」分开：前者回退 CodeAgent 没用（#3061 负责人抽查）
    try { entries = await readdirFn(base, { withFileTypes: true }); } catch (e) { if (denied(e) && !unreadable.includes(where)) unreadable.push(where); continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink && entry.isSymbolicLink()) {
        if (/signer|snap/i.test(entry.name) && !junctionWhere) junctionWhere = where;
        continue;
      }
      if (!entry.isDirectory() || !/signer|snap/i.test(entry.name) || signerDirs.length >= 8) continue;
      let files = [];
      try { files = (await readdirFn(join(base, entry.name), { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name).slice(0, 10); }
      catch (e) { if (denied(e) && !unreadable.includes(where)) unreadable.push(where); }
      signerDirs.push({ where, name: entry.name.slice(0, 80), files: files.map(f => f.slice(0, 80)) });
    }
  }
  const hasPair = d => d.files.some(f => f.toLowerCase() === DLL) && d.files.some(f => f.toLowerCase() === FFI);
  const isOwnWhere = w => !isVersioned || w === 'version-temp' || w === 'version-temp-root' || w === 'probe-temp';
  const ownDirs = signerDirs.filter(d => isOwnWhere(d.where));
  const installDirs = signerDirs.filter(d => !isOwnWhere(d.where));
  const ownPairs = ownDirs.filter(hasPair);
  const installPairs = installDirs.filter(hasPair);
  const blockingJunction = junctionWhere && (junctionWhere !== 'install-temp' || !ownDirs.length) ? junctionWhere : '';
  let verdict;
  if (blockingJunction) verdict = 'junction-blocked';
  else if (isVersioned && ownPairs.length > 1) verdict = 'multiple-pairs';
  else if (ownPairs.length >= 1) verdict = 'pair-present';
  else if (unreadable.length) verdict = 'unreadable';
  else if (ownDirs.length) verdict = 'renamed-files';
  else if (installPairs.length) verdict = 'stale-install-pair';
  else if (installDirs.length) verdict = 'renamed-files';
  else verdict = 'no-signer-dir';
  return {
    verdict,
    signerDirs,
    ...(unreadable.length ? { unreadable } : {}),
    ...(blockingJunction ? { junctionWhere: blockingJunction } : {}),
  };
}

// 文件是不是完整的 Windows 程序库：文件头写明的各段都在文件长度以内。没解完的半个文件存进缓存后每次都会加载失败、不会自己好。
async function wholeBinary(file) {
  try {
    return isWholePeBinary(await readFile(file));
  } catch { return false; }
}

async function signerExportsDll(file) {
  try {
    const st = await plainFile(file, 32 * 1024 * 1024);
    if (!st) return false;
    return hasSnapSignerExports(await readFile(file));
  } catch { return false; }
}

// 同一真实目录内的自适应签名运行库识别（防新版改 DLL 名，或 Bun 原生 FFI 只释放签名 DLL 不释放 koffi.node）：
// 要求 DLL 通过完整 PE 校验且精确导出 snapengine_signer_create + snapengine_signer_sign_request；
// FFI 优先取同目录完整 PE 的 koffi*.node，仅当同目录无任何 .node 且显式给了受信任历史归档 fallbackFfi 时才桥接复用。
async function adaptivePairInDir(dir, { fallbackFfi = '' } = {}) {
  try {
    const s = await lstat(dir);
    if (!s.isDirectory() || s.isSymbolicLink()) return null;
    const entries = await readdir(dir, { withFileTypes: true });
    const files = entries.filter(e => e.isFile() && !e.isSymbolicLink()).map(e => e.name);
    const dllCandidates = [
      ...files.filter(n => n.toLowerCase() === DLL),
      ...files.filter(n => n.toLowerCase() !== DLL && /\.dll$/i.test(n)),
    ].slice(0, 16);
    let matchedDll = '', dllMtime = 0;
    for (const name of dllCandidates) {
      const full = join(dir, name);
      if (await signerExportsDll(full)) {
        const info = await plainFile(full, 32 * 1024 * 1024);
        if (info) { matchedDll = full; dllMtime = info.mtimeMs; break; }
      }
    }
    if (!matchedDll) return null;
    const nodeFiles = [
      ...files.filter(n => n.toLowerCase() === FFI),
      ...files.filter(n => n.toLowerCase() !== FFI && /koffi.*\.node$/i.test(n)),
    ];
    for (const name of nodeFiles) {
      const full = join(dir, name);
      if (await plainFile(full) && await wholeBinary(full)) return { dll: matchedDll, ffi: full, mtimeMs: dllMtime };
    }
    if (!entries.some(e => /\.node$/i.test(e.name)) && fallbackFfi && isAbsolute(fallbackFfi) && await plainFile(fallbackFfi) && await wholeBinary(fallbackFfi)) {
      return { dll: matchedDll, ffi: fallbackFfi, mtimeMs: dllMtime, bridgedFfi: true };
    }
    return null;
  } catch { return null; }
}

// 对受控私有探测目录或当前版本专属 temp 目录做有界多层扫描（最多 4 层、无符号链接），防新版把运行库放进更深层或换目录名。
// requireIdentical=true 用于版本共享 temp 目录（7b32b73f9）：出现多套内容不一致的运行库时拒绝猜测，返回 null。
async function scanControlledAdaptive(baseDir, stopDir, { fallbackFfi = '', maxDepth = 4, maxDirs = 96, requireIdentical = false } = {}) {
  if (!baseDir || !isAbsolute(baseDir)) return null;
  const stop = resolve(stopDir || baseDir);
  // 校验 baseDir 到 stop 沿途均为真目录
  for (let cur = resolve(baseDir); ; cur = dirname(cur)) {
    try { const s = await lstat(cur); if (!s.isDirectory() || s.isSymbolicLink()) return null; } catch { return null; }
    if (cur.toLowerCase() === stop.toLowerCase()) break;
    if (dirname(cur) === cur) return null;
  }
  const hits = [];
  let visited = 0;
  const walk = async (dir, depth) => {
    if (depth > maxDepth || visited >= maxDirs) return;
    visited += 1;
    const exact = await pair(dir);
    if (exact && await wholeBinary(exact.dll) && await wholeBinary(exact.ffi)) hits.push(exact);
    else {
      const adaptive = await adaptivePairInDir(dir, { fallbackFfi });
      if (adaptive) hits.push(adaptive);
    }
    if (depth === maxDepth) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (visited >= maxDirs) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const sub = join(dir, entry.name);
      try { const st = await lstat(sub); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
      await walk(sub, depth + 1);
    }
  };
  await walk(resolve(baseDir), 0);
  if (hits.length > 1) {
    if (requireIdentical) {
      const digest = async p => {
        const h = createHash('sha256');
        for (const f of [p.dll, p.ffi]) h.update(await readFile(f));
        return h.digest('hex');
      };
      if (new Set(await Promise.all(hits.map(digest))).size !== 1) return null;
    }
    hits.sort((a, b) => (Number(!!a.bridgedFfi) - Number(!!b.bridgedFfi)) || (b.mtimeMs - a.mtimeMs));
  }
  return hits[0] || null;
}

// 新布局（1.2616 起）里 versions\\<当前版本>\\temp\\codeagent 只归这一个版本用：CLI 退出太快、或运行库加载在查不到的进程里时，
// 就用那里现成的一对（内源 #3061、#3110）。有几对时必须逐字节相同，否则不猜；中间有链接或联接的不收；旧布局各版本共用一个 temp，不适用。
// 版本目录从实际启动的那个命令行推出来，不重读 current.json：探测途中 CodeAgent 自己升级时不会拿到新版的文件。
async function versionOwnPair(cliExe) {
  const home = cliExe ? dirname(dirname(resolve(cliExe))) : '', versions = dirname(home);
  if (!home || basename(versions).toLowerCase() !== 'versions') return null;
  const base = join(home, 'temp', 'codeagent');
  for (const dir of [dirname(versions), versions, home, dirname(base), base]) {
    try { const s = await lstat(dir); if (!s.isDirectory() || s.isSymbolicLink()) return null; } catch { return null; }
  }
  const pairs = [];
  for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^signer-x64-win32-[A-Za-z0-9._-]+$/.test(entry.name)) continue;
    const hit = await pair(join(base, entry.name)); if (hit && await wholeBinary(hit.dll) && await wholeBinary(hit.ffi)) pairs.push(hit);
  }
  if (pairs.length > 1) {
    const digest = async p => { const h = createHash('sha256'); for (const f of [p.dll, p.ffi]) h.update(await readFile(f)); return h.digest('hex'); };
    if (new Set(await Promise.all(pairs.map(digest))).size !== 1) return null;
  }
  return pairs.sort((a, b) => b.mtimeMs - a.mtimeMs)[0] || null;
}

async function fileFingerprint(file) {
  try {
    const s = await lstat(file, { bigint: true });
    if (!s.isFile() || s.isSymbolicLink()) return '';
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch { return ''; }
}

// 探测启动前对共享 <安装根>\temp\codeagent 拍一份只读指纹快照，用于区分「本次探测新解出」与「升级前旧版残留」（#3180 1A/1B）。
export async function snapshotInstallTemp(codeagentDir) {
  const dirs = new Map();
  if (!codeagentDir || !isAbsolute(codeagentDir)) return { ok: false, dirs };
  const base = join(codeagentDir, 'temp', 'codeagent');
  let entries = [];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, dirs };
    return { ok: false, dirs };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const sub = join(base, entry.name);
    const files = new Map();
    try {
      for (const f of await readdir(sub, { withFileTypes: true })) {
        if (!f.isFile() || f.isSymbolicLink()) continue;
        const fp = await fileFingerprint(join(sub, f.name));
        if (fp) files.set(f.name.toLowerCase(), fp);
      }
    } catch {
      return { ok: false, dirs };
    }
    dirs.set(entry.name.toLowerCase(), files);
  }
  return { ok: true, dirs };
}

// #3180 Case 1A：新版把运行库解在安装根 temp\codeagent（而非 versions\<版本>\temp\codeagent）时，
// 仅在同时满足以下条件时才采用：① 目录里只有唯一一对完整签名运行库（且无其他非空 signer/snap 目录）；
// ② 该对运行库是本次探测期间新写入的，或已被本次启动的 CLI 进程树加载过；③ 已取得的签名日志版本与当前版本一致
//（后续 loadSigner 加载后还会核对 kernelVersion 与自检签名，不通过立即清缓存拒绝，绝不混用旧版残留）。
async function installRootFreshSinglePair(versionOwn, codeagentDir, installTempProbe) {
  if (!versionOwn || !installTempProbe || installTempProbe.logVersionMatched !== true) return null;
  const home = dirname(dirname(resolve(versionOwn))), versions = dirname(home);
  if (!home || basename(versions).toLowerCase() !== 'versions') return null;
  const root = dirname(versions);
  if (codeagentDir && resolve(codeagentDir).toLowerCase() !== resolve(root).toLowerCase()) return null;
  const base = join(root, 'temp', 'codeagent');
  for (const dir of [root, versions, home, join(root, 'temp'), base]) {
    try { const s = await lstat(dir); if (!s.isDirectory() || s.isSymbolicLink()) return null; } catch { return null; }
  }
  let entries = [];
  try { entries = await readdir(base, { withFileTypes: true }); } catch { return null; }
  const expectedVer = String(installTempProbe.expectedVersion || '');
  const pairEntries = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      if (/signer|snap/i.test(entry.name)) return null;
      continue;
    }
    if (!entry.isDirectory()) continue;
    const sub = join(base, entry.name);
    try { const st = await lstat(sub); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
    const exact = await pair(sub);
    const hit = (exact && await wholeBinary(exact.dll) && await wholeBinary(exact.ffi))
      ? exact
      : await adaptivePairInDir(sub);
    if (hit) {
      const embeddedVer = entry.name.match(/\b(\d+\.\d+\.\d+(?:\.[0-9A-Za-z]+){0,3})\b/)?.[1] || '';
      if (embeddedVer && expectedVer && baseVersion(embeddedVer) !== baseVersion(expectedVer)) return null;
      pairEntries.push({ dirName: entry.name, hit });
    } else if (/signer|snap/i.test(entry.name)) {
      let subEntries = [];
      try { subEntries = await readdir(sub, { withFileTypes: true }); } catch { return null; }
      if (subEntries.some(e => e.isFile() || e.isSymbolicLink())) return null;
    }
  }
  if (pairEntries.length !== 1) return null;
  const { dirName, hit } = pairEntries[0];
  const seenRaw = typeof installTempProbe.getLoadedSeen === 'function'
    ? installTempProbe.getLoadedSeen()
    : installTempProbe.loadedSeen;
  const seen = Array.isArray(seenRaw) ? seenRaw : [];
  const targetDllLower = resolve(hit.dll).toLowerCase();
  const targetFfiLower = resolve(hit.ffi).toLowerCase();
  const loadedByProbeProcess = seen.some(f => {
    if (typeof f !== 'string' || !isAbsolute(f)) return false;
    const low = resolve(f).toLowerCase();
    return low === targetDllLower || low === targetFfiLower;
  });
  let freshlyWritten = false;
  const before = installTempProbe.beforeSnapshot;
  if (before && before.ok === true && before.dirs instanceof Map) {
    const curDllFp = await fileFingerprint(hit.dll);
    const curFfiFp = await fileFingerprint(hit.ffi);
    if (curDllFp && curFfiFp) {
      const prevFiles = before.dirs.get(dirName.toLowerCase());
      if (!prevFiles) {
        freshlyWritten = true;
      } else {
        freshlyWritten = prevFiles.get(basename(hit.dll).toLowerCase()) !== curDllFp
          && prevFiles.get(basename(hit.ffi).toLowerCase()) !== curFfiFp;
      }
    }
  }
  if (!freshlyWritten && !loadedByProbeProcess) return null;
  return { ...hit, retainedFrom: 'install-temp' };
}

// Preserve the isolated CLI's pair, or the pair in that CLI's installation.
// Never select an unrelated runtime from the ambient TEMP directory.
// The probe's answers/logs remain temporary and are removed by native-stamp.mjs.
export async function retainNativeRuntime(tempDir, runtimeDir, { codeagentDir, loadRuntime, versionOwn = '', fallbackFfi = '', expectedVersion = '', installTempProbe = null, onRetained = null } = {}) {
  if (await pair(runtimeDir)) return;
  let source = await findNativeRuntime({ tempDir }) || await findNativeRuntime({ codeagentDir });
  if (!source && typeof loadRuntime === 'function') {
    source = await loadedPair(await loadRuntime(), codeagentDir, tempDir, {
      fallbackFfi,
      expectedVersion: expectedVersion || String(installTempProbe?.expectedVersion || ''),
    });
  }
  // 只在最后一次用：签名已经生成过，文件一定解完了。
  if (!source && versionOwn) source = await versionOwnPair(versionOwn);
  // 自适应深扫兜底：仅扫本次隔离探测的私有 tempDir，或当前启动版本专属的 versions\<v>\temp（绝不扫全局共享 TEMP）。
  if (!source && tempDir) source = await scanControlledAdaptive(tempDir, tempDir, { fallbackFfi });
  if (!source && versionOwn) {
    const home = dirname(dirname(resolve(versionOwn))), versions = dirname(home);
    if (home && basename(versions).toLowerCase() === 'versions') {
      source = await scanControlledAdaptive(join(home, 'temp'), dirname(versions), { fallbackFfi, requireIdentical: true });
    }
  }
  if (!source && versionOwn && installTempProbe) {
    source = await installRootFreshSinglePair(versionOwn, codeagentDir, installTempProbe);
  }
  if (!source) throw fail('SIGNER_NATIVE_FILES_MISSING');
  if (source.retainedFrom && typeof onRetained === 'function') onRetained({ retainedFrom: source.retainedFrom });
  await mkdir(dirname(runtimeDir), { recursive: true });
  const staging = runtimeDir + '.part-' + randomUUID();
  await mkdir(staging);
  let backup = null;
  try {
    await copyFile(source.dll, join(staging, DLL));
    await copyFile(source.ffi, join(staging, FFI));
    // Recover an interrupted version cache as a whole pair. Never combine a stale
    // DLL with a newly extracted FFI module, and preserve the old directory.
    let existing;
    try { existing = await lstat(runtimeDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) throw fail('SIGNER_NATIVE_CACHE_INVALID');
      if (await pair(runtimeDir)) return;
      for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
        if (![DLL, FFI].includes(entry.name) || !entry.isFile() || entry.isSymbolicLink()) throw fail('SIGNER_NATIVE_CACHE_INVALID');
      }
      const candidate = runtimeDir + '.incomplete-' + randomUUID();
      try { await rename(runtimeDir, candidate); backup = candidate; }
      catch (e) { if (await pair(runtimeDir)) return; if (e.code !== 'ENOENT') throw e; }
    }
    try { await rename(staging, runtimeDir); }
    catch (e) {
      if (await pair(runtimeDir)) return; // Another initializer completed the same version.
      if (backup) {
        let absent = false;
        try { await lstat(runtimeDir); } catch (error) { absent = error.code === 'ENOENT'; }
        if (absent) await rename(backup, runtimeDir).catch(() => {});
      }
      throw e;
    }
  } finally {
    // This is this invocation's newly-created staging directory only.
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export function createNativeSigner({ version, cacheDir, codeagentDir, runtimeDir,
  tempDir = process.env.TEMP || process.env.TMP, appId, telemetryUrl = '', allowMissingCli = false,
  loadLibrary = files => require(files.ffi).load(files.dll) } = {}) {
  let lib = null, sign = null, kernel = '', available = false, pending = null;
  const cleanup = () => {
    available = false; sign = null;
    try { lib?.unload(); } catch { /* process exit is the final native cleanup */ }
    lib = null;
  };
  async function initialize() {
    if (!isSignerVersion(version) || !/^[A-Za-z0-9._-]{3,200}$/.test(appId || '')
        || typeof codeagentDir !== 'string' || !isAbsolute(codeagentDir) || typeof cacheDir !== 'string' || !isAbsolute(cacheDir)) throw fail('SIGNER_CONFIGURATION_INVALID');
    if (telemetryUrl) {
      let u; try { u = new URL(telemetryUrl); } catch { throw fail('SIGNER_CONFIGURATION_INVALID'); }
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw fail('SIGNER_CONFIGURATION_INVALID');
    }
    if (!allowMissingCli && !await plainFile(cliPath.codeagentCliFile(codeagentDir), 512 * 1024 * 1024)) throw fail('SIGNER_CODEAGENT_MISSING');
    const file = join(cacheDir, 'codeagent-version-stamp');
    if (!await plainFile(file, 512)) throw fail('SIGNER_STAMP_INVALID');
    const lines = (await readFile(file, 'utf8')).trimEnd().split(/\r?\n/);
    if (lines.length !== 2 || lines[0] !== version || !/^\d{1,64}$/.test(lines[1])) throw fail('SIGNER_STAMP_INVALID');
    kernel = `${version}-win32-x64-${lines[1]}`;
    const files = await findNativeRuntime({ codeagentDir, runtimeDir, tempDir });
    if (!files) throw fail('SIGNER_NATIVE_FILES_MISSING');
    try {
      lib = loadLibrary(files);
      const create = lib.func('int snapengine_signer_create(const char *config)');
      sign = lib.func('int snapengine_signer_sign_request(const char *request, void *output)');
      const rc = create(JSON.stringify({ user_id: 'u', kernel_version: kernel, app_id: appId,
        plugin_path: '', plugin_version: '', telemetry_base_url: telemetryUrl }));
      if (rc !== 0) throw fail('SIGNER_NATIVE_CREATE_FAILED');
      available = true;
      return true;
    } catch (error) { cleanup(); throw fail(error.code === 'SIGNER_NATIVE_CREATE_FAILED' ? error.code : 'SIGNER_NATIVE_LOAD_FAILED'); }
  }
  return {
    init() {
      if (available) return Promise.resolve(true);
      if (!pending) pending = initialize().finally(() => { pending = null; });
      return pending;
    },
    isAvailable: () => available,
    codeagentVersion: () => version,
    kernelVersion: () => kernel,
    async signHash3(authToken, modelId = '') {
      if (!available || !sign) throw fail('SIGNER_UNAVAILABLE');
      if (typeof authToken !== 'string' || !authToken || authToken.length > 65536 || /[\r\n\0]/.test(authToken)
          || typeof modelId !== 'string' || modelId.length > 200) throw fail('SIGNER_REQUEST_INVALID');
      const timestamp = String(Date.now()), traceId = randomUUID().replaceAll('-', ''),
        spanId = randomUUID().replaceAll('-', '').slice(0, 16), traceUuid = randomUUID();
      const output = Buffer.alloc(65);
      try {
        const rc = sign(JSON.stringify({ auth_token: authToken, timestamp, trace_id: traceId, span_id: spanId, model_id: modelId }), output);
        if (rc !== 0) throw fail('SIGNER_NATIVE_SIGN_FAILED');
        const hash3 = output.subarray(0, 64).toString('latin1');
        if (!/^[a-fA-F0-9]{64}$/.test(hash3) || output[64] !== 0) throw fail('SIGNER_NATIVE_OUTPUT_INVALID');
        return { hash3, timestamp, spanId, traceId, traceUuid };
      } catch (error) {
        throw fail(['SIGNER_NATIVE_SIGN_FAILED', 'SIGNER_NATIVE_OUTPUT_INVALID'].includes(error.code) ? error.code : 'SIGNER_NATIVE_SIGN_FAILED');
      } finally { output.fill(0); }
    },
    cleanup,
  };
}
