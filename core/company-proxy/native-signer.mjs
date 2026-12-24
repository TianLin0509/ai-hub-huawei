// Hub-owned binding for the installed CodeAgent native signer. No adapter archive,
// native binary, endpoint or credential is distributed with this module.
import { lstat, readFile, readdir, mkdir, copyFile, rename, rm } from 'node:fs/promises';
import { join, dirname, basename, resolve, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isSignerVersion } from './version-format.mjs';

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

async function loadedPair(files, codeagentDir, tempDir) {
  if (!files || ![files.dll, files.ffi].every(p => typeof p === 'string' && isAbsolute(p))) return null;
  const dir = dirname(resolve(files.dll));
  if (basename(files.dll).toLowerCase() !== DLL || basename(files.ffi).toLowerCase() !== FFI ||
      dirname(resolve(files.ffi)).toLowerCase() !== dir.toLowerCase()) return null;
  // Accept only the current installation's known cache layout or this probe's
  // isolated TEMP. Paths are observed in the live CLI, never selected by mtime.
  // 真机（2026-11-09 绿区）：CLI 把运行库解到 <TEMP>\codeagent\signer-x64-win32-*，比 TEMP 根目录多一层。
  // 新布局（Issue #850 绿区真机）：命令行的安装目录是 versions\<版本>，运行库解到那一层的 temp\codeagent；只认当前命令行所在的版本目录。
  const homes = codeagentDir ? [...new Set([codeagentDir, cliPath.resolveCodeAgentCli(codeagentDir).home].filter(Boolean))] : [];
  // 逐级 lstat 一直校验到安装目录顶层（含 versions 这一层），中间任何一层是链接或联接都不收（复审 P1-1）。
  const roots = [...homes.map(home => ({ base: join(home, 'temp', 'codeagent'), stop: codeagentDir })),
    ...[tempDir, tempDir && join(tempDir, 'codeagent')].filter(Boolean).map(base => ({ base, stop: base }))];
  // 新版换了目录（内源 #3061、#3110，CodeAgent 1.2616.02）：这一对是从自己起的 CLI 里看到已加载的，所以放宽到「当前安装目录或本次
  // 探测 TEMP 里的任意一层」；别的版本目录、安装目录以外的照旧不收，逐级查链接也照旧。
  const inside = base => { const rel = relative(resolve(base), dir); return rel.startsWith('..') || isAbsolute(rel) ? null : rel; };
  const loose = [...homes.map(home => ({ base: home, stop: codeagentDir })), ...(tempDir ? [{ base: tempDir, stop: tempDir }] : [])]
    .filter(r => { const rel = inside(r.base); return rel !== null && !(r.base === codeagentDir && /^versions(?:[\\/]|$)/i.test(rel)); });
  const root = roots.find(r => /^signer-x64-win32-[A-Za-z0-9._-]+$/.test(relative(resolve(r.base), dir))) || loose[0];
  if (!root) return null;
  const stop = resolve(root.stop);
  for (let cursor = dir; ; cursor = dirname(cursor)) {
    try { const s = await lstat(cursor); if (!s.isDirectory() || s.isSymbolicLink()) return null; } catch { return null; }
    if (cursor.toLowerCase() === stop.toLowerCase()) break;
    if (dirname(cursor) === cursor) return null;
  }
  return pair(dir);
}

export async function findNativeRuntime({ codeagentDir, runtimeDir, tempDir } = {}) {
  for (const dir of [runtimeDir, codeagentDir && cliPath.codeagentCliBin(codeagentDir)].filter(Boolean)) {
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

// 找不到签名运行库时说清「找到了什么」（内源 #3061，2026-12-23）：只读、只看名字，不复制、不加载、不改名。
// 看的地方和上面查找的一样：安装目录（及当前版本目录）的 bin、temp\codeagent，探测用的 TEMP 及其 codeagent 子目录。
// verdict：
//   'no-signer-dir'   哪里都没有 signer-* 目录 → 多半是新版 CodeAgent 换了位置（或这次退出太快、还没解出来）
//   'renamed-files'   有 signer-* 目录，但里面没有 libsnap_engine.dll + koffi.node 这一对 → 新版换了文件名
//   'unreadable'      有目录读不了（EACCES / EPERM：安全软件隔离、没有读取权限）→ 回退 CodeAgent 没用
//   'pair-present'    有完整的一对（查找时机不对，比如 CLI 退出太快）→ 重试通常能好
export async function describeNativeRuntimeMiss({ codeagentDir, tempDir, readdirFn = readdir } = {}) {
  const homes = codeagentDir ? [...new Set([codeagentDir, (() => { try { return cliPath.resolveCodeAgentCli(codeagentDir).home; } catch { return ''; } })()].filter(Boolean))] : [];
  const bases = [
    ...homes.flatMap((home, i) => [[i ? 'version-temp' : 'install-temp', join(home, 'temp', 'codeagent')], [i ? 'version-temp-root' : 'install-temp-root', join(home, 'temp')]]),
    ...(tempDir ? [['probe-temp', tempDir], ['probe-temp', join(tempDir, 'codeagent')]] : []),
  ];
  const signerDirs = [], unreadable = [];
  const denied = e => e && (e.code === 'EACCES' || e.code === 'EPERM');
  for (const [where, base] of bases) {
    let entries = [];
    // 读不了（安全软件隔离、没有读取权限）和「没有」分开：前者回退 CodeAgent 没用（#3061 负责人抽查）
    try { entries = await readdirFn(base, { withFileTypes: true }); } catch (e) { if (denied(e) && !unreadable.includes(where)) unreadable.push(where); continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/signer|snap/i.test(entry.name) || signerDirs.length >= 8) continue;
      let files = [];
      try { files = (await readdirFn(join(base, entry.name), { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name).slice(0, 10); }
      catch (e) { if (denied(e) && !unreadable.includes(where)) unreadable.push(where); }
      signerDirs.push({ where, name: entry.name.slice(0, 80), files: files.map(f => f.slice(0, 80)) });
    }
  }
  const hasPair = d => d.files.some(f => f.toLowerCase() === DLL) && d.files.some(f => f.toLowerCase() === FFI);
  const verdict = signerDirs.some(hasPair) ? 'pair-present' : unreadable.length ? 'unreadable' : !signerDirs.length ? 'no-signer-dir' : 'renamed-files';
  return { verdict, signerDirs, ...(unreadable.length ? { unreadable } : {}) };
}

// 文件是不是完整的 Windows 程序库：文件头写明的各段都在文件长度以内。没解完的半个文件存进缓存后每次都会加载失败、不会自己好。
async function wholeBinary(file) {
  try {
    const b = await readFile(file), pe = b.readUInt32LE(0x3c);
    if (b.toString('latin1', 0, 2) !== 'MZ' || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') return false;
    const count = b.readUInt16LE(pe + 6), table = pe + 24 + b.readUInt16LE(pe + 20);
    let end = 0;
    for (let i = 0; i < count; i += 1) end = Math.max(end, b.readUInt32LE(table + i * 40 + 16) + b.readUInt32LE(table + i * 40 + 20));
    return count > 0 && end <= b.length;
  } catch { return false; }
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

// Preserve the isolated CLI's pair, or the pair in that CLI's installation.
// Never select an unrelated runtime from the ambient TEMP directory.
// The probe's answers/logs remain temporary and are removed by native-stamp.mjs.
export async function retainNativeRuntime(tempDir, runtimeDir, { codeagentDir, loadRuntime, versionOwn = '' } = {}) {
  if (await pair(runtimeDir)) return;
  let source = await findNativeRuntime({ tempDir }) || await findNativeRuntime({ codeagentDir });
  if (!source && typeof loadRuntime === 'function') source = await loadedPair(await loadRuntime(), codeagentDir, tempDir);
  // 只在最后一次用：签名已经生成过，文件一定解完了。
  if (!source && versionOwn) source = await versionOwnPair(versionOwn);
  if (!source) throw fail('SIGNER_NATIVE_FILES_MISSING');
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
  tempDir = process.env.TEMP || process.env.TMP, appId, telemetryUrl = '',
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
    if (!await plainFile(cliPath.codeagentCliFile(codeagentDir), 512 * 1024 * 1024)) throw fail('SIGNER_CODEAGENT_MISSING');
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
