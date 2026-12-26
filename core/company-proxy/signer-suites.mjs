// Versioned archive of verified CodeAgent signer suites ({ version, stamp, dll, ffi }).
//
// Why this exists:
//   Previously `signer-cache/codeagent-version-stamp` stored only one version. Whenever
//   CodeAgent upgraded to a release whose runtime layout changed or whose CLI failed during
//   first-init, Hub overwrote or discarded the old stamp and failed with 503.
//
//   Evidence & default boundary:
//   - Adjacent release coexistence (e.g. 1.2615.02.05 and 1.2616.01 answering HTTP 200
//     concurrently during rolling upgrades) was verified on 2026-12-25.
//   - Upstream behavior when an older client version is intentionally retired by the service
//     is unverified (未验证). Cross-version fallback is enabled by default ONLY for confirmed
//     structural binary/extraction failures (never on timeout, cache-write error, login, or
//     model rejection), re-attempts the newly installed version first on every restart and
//     during idle background reprobes, and can be disabled via `"allowVersionFallback": false`
//     in `upstream.json`.
//
//   This module:
//   1. Salvages any pre-existing single-version stamp + `native-runtime/<oldVer>` pair BEFORE
//      a new version's first-init overwrites `signer-cache`;
//   2. Archives each working `{ version, stamp, libsnap_engine.dll, koffi.node }` under
//      `<workDir>/signer-suites/<version>/` (retaining the newest MAX_SUITES versions);
//      only the signer DLL without `koffi.node`, and lists verified suites newest-first when
//      `allowVersionFallback !== false`.
import { lstat, mkdir, readdir, readFile, writeFile, copyFile, rename, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isSignerVersion } from './version-format.mjs';
import { isWholePeBinary } from './pe-exports.mjs';

const { compareVersionsDesc } = createRequire(import.meta.url)('./codeagent-cli-path.cjs');

export const SUITES_DIR = 'signer-suites';
export const STAMP_FILE = 'codeagent-version-stamp';
export const DLL_NAME = 'libsnap_engine.dll';
export const FFI_NAME = 'koffi.node';
export const MAX_SUITES = 3;

const MAX_BINARY_BYTES = 128 * 1024 * 1024;

async function plainRegularFile(file, maxBytes = MAX_BINARY_BYTES) {
  try {
    const s = await lstat(file);
    return s.isFile() && !s.isSymbolicLink() && s.size > 0 && s.size <= maxBytes ? s : null;
  } catch {
    return null;
  }
}

async function plainDir(dir) {
  try {
    const s = await lstat(dir);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function readValidStamp(cacheDir) {
  try {
    if (!cacheDir || !isAbsolute(cacheDir) || !(await plainDir(cacheDir))) return null;
    const file = join(cacheDir, STAMP_FILE);
    if (!(await plainRegularFile(file, 512))) return null;
    const lines = (await readFile(file, 'utf8')).trimEnd().split(/\r?\n/);
    if (lines.length !== 2 || !isSignerVersion(lines[0]) || !/^\d{1,64}$/.test(lines[1])) return null;
    return { version: lines[0], stamp: lines[1] };
  } catch {
    return null;
  }
}

async function usableBinaryFile(file, { requirePe = false } = {}) {
  if (!(await plainRegularFile(file))) return false;
  if (!requirePe) return true;
  try {
    return isWholePeBinary(await readFile(file));
  } catch {
    return false;
  }
}

async function inspectSuiteDir(dir, expectedVersion, { requirePe = false } = {}) {
  if (!(await plainDir(dir))) return null;
  const stampInfo = await readValidStamp(dir);
  if (!stampInfo || (expectedVersion && stampInfo.version !== expectedVersion)) return null;
  const dll = join(dir, DLL_NAME);
  const ffi = join(dir, FFI_NAME);
  if (!(await usableBinaryFile(dll, { requirePe })) || !(await usableBinaryFile(ffi, { requirePe }))) return null;
  return {
    version: stampInfo.version,
    stamp: stampInfo.stamp,
    suiteDir: dir,
    cacheDir: dir,
    runtimeDir: dir,
    dll,
    ffi,
  };
}

/**
 * Atomically archives `{ version, stamp, dll, ffi }` into `<workDir>/signer-suites/<version>/`
 * and prunes older archives beyond `maxSuites`. Never throws on non-fatal archival glitches.
 */
export async function archiveSignerSuite({ workDir, version, stamp, stampCacheDir = '', dll = '', ffi = '', runtimeDir = '', requirePe = false, maxSuites = MAX_SUITES } = {}) {
  try {
    if (!workDir || !isAbsolute(workDir) || !isSignerVersion(version)) return false;
    let resolvedStamp = typeof stamp === 'string' && /^\d{1,64}$/.test(stamp) ? stamp : '';
    if (!resolvedStamp && stampCacheDir) {
      const parsed = await readValidStamp(stampCacheDir);
      if (parsed && parsed.version === version) resolvedStamp = parsed.stamp;
    }
    if (!resolvedStamp) return false;
    const srcDll = dll || (runtimeDir ? join(runtimeDir, DLL_NAME) : '');
    const srcFfi = ffi || (runtimeDir ? join(runtimeDir, FFI_NAME) : '');
    if (!srcDll || !srcFfi) return false;
    if (!(await usableBinaryFile(srcDll, { requirePe })) || !(await usableBinaryFile(srcFfi, { requirePe }))) return false;

    const root = join(workDir, SUITES_DIR);
    await mkdir(root, { recursive: true });
    if (!(await plainDir(root))) return false;

    const target = join(root, version);
    const existing = await inspectSuiteDir(target, version, { requirePe });
    if (existing && existing.stamp === resolvedStamp) return true;

    const staging = `${target}.part-${randomUUID()}`;
    await mkdir(staging, { recursive: true });
    try {
      await writeFile(join(staging, STAMP_FILE), `${version}\n${resolvedStamp}\n`, { encoding: 'utf8', mode: 0o600 });
      await copyFile(srcDll, join(staging, DLL_NAME));
      await copyFile(srcFfi, join(staging, FFI_NAME));
      await rm(target, { recursive: true, force: true }).catch(() => {});
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }

    await pruneSuites(root, maxSuites);
    return true;
  } catch {
    return false;
  }
}

async function pruneSuites(suitesRoot, maxSuites) {
  try {
    const entries = await readdir(suitesRoot, { withFileTypes: true });
    const valid = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !isSignerVersion(entry.name)) continue;
      if (await inspectSuiteDir(join(suitesRoot, entry.name), entry.name)) valid.push(entry.name);
    }
    valid.sort(compareVersionsDesc);
    for (const stale of valid.slice(Math.max(1, maxSuites))) {
      await rm(join(suitesRoot, stale), { recursive: true, force: true }).catch(() => {});
    }
  } catch { /* best-effort cleanup */ }
}

/**
 * Before a new CodeAgent version triggers first-init (which overwrites `signer-cache/codeagent-version-stamp`),
 * salvage any matching `{ signer-cache stamp (oldVer) + native-runtime/<oldVer> }` into `signer-suites/<oldVer>`.
 */
export async function salvageExistingSignerSuite({ workDir, candidateCacheDirs = [], requirePe = false } = {}) {
  try {
    if (!workDir || !isAbsolute(workDir)) return null;
    if ((await listArchivedSuites(workDir)).length > 0) return null;
    const dirs = [...new Set([join(workDir, 'signer-cache'), ...candidateCacheDirs].filter(Boolean))];
    for (const cacheDir of dirs) {
      const stampInfo = await readValidStamp(cacheDir);
      if (!stampInfo) continue;
      const runtimeDir = join(workDir, 'native-runtime', stampInfo.version);
      const ok = await archiveSignerSuite({
        workDir,
        version: stampInfo.version,
        stamp: stampInfo.stamp,
        runtimeDir,
        requirePe,
      });
      if (ok) return stampInfo.version;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Lists all complete archived signer suites in `<workDir>/signer-suites/*`, sorted newest version first.
 */
export async function listArchivedSuites(workDir, { excludeVersion = '', requirePe = false } = {}) {
  try {
    if (!workDir || !isAbsolute(workDir)) return [];
    const root = join(workDir, SUITES_DIR);
    if (!(await plainDir(root))) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const names = entries
      .filter(e => e.isDirectory() && !e.isSymbolicLink() && isSignerVersion(e.name) && e.name !== excludeVersion)
      .map(e => e.name)
      .sort(compareVersionsDesc);
    const out = [];
    for (const name of names) {
      const hit = await inspectSuiteDir(join(root, name), name, { requirePe });
      if (hit) out.push(hit);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Finds a verified `koffi.node` from archived suites or `<workDir>/native-runtime/*` so that
 * if a future Bun-bundled CodeAgent extracts only the signer DLL (using `bun:ffi` internally),
 *
 */
export async function findReusableKoffi(workDir, { requirePe = true } = {}) {
  try {
    if (!workDir || !isAbsolute(workDir)) return '';
    for (const sub of [SUITES_DIR, 'native-runtime']) {
      const root = join(workDir, sub);
      if (!(await plainDir(root))) continue;
      const entries = await readdir(root, { withFileTypes: true });
      const names = entries
        .filter(e => e.isDirectory() && !e.isSymbolicLink() && isSignerVersion(e.name))
        .map(e => e.name)
        .sort(compareVersionsDesc);
      for (const name of names) {
        const ffi = join(root, name, FFI_NAME);
        if (await usableBinaryFile(ffi, { requirePe })) return ffi;
      }
    }
    return '';
  } catch {
    return '';
  }
}
