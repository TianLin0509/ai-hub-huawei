'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function buildPe64WithExports(exportNames = []) {
  const peOffset = 0x80;
  const optHeaderSize = 240;
  const sectionTableOffset = peOffset + 24 + optHeaderSize;
  const sectionRawPtr = 0x200;
  const sectionRva = 0x1000;

  const count = exportNames.length;
  const funcsRel = 40;
  const namesRel = funcsRel + count * 4;
  const ordsRel = namesRel + count * 4;
  let cursor = ordsRel + count * 2;
  const dllNameRel = cursor;
  const dllNameBytes = Buffer.from('snap_signer.dll\0', 'latin1');
  cursor += dllNameBytes.length;

  const symOffsets = [];
  const symBuffers = [];
  for (const sym of exportNames) {
    symOffsets.push(cursor);
    const b = Buffer.from(sym + '\0', 'latin1');
    symBuffers.push(b);
    cursor += b.length;
  }
  const sectionRawSize = Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200);
  const buf = Buffer.alloc(sectionRawPtr + sectionRawSize, 0);

  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.write('PE\0\0', peOffset, 'latin1');
  buf.writeUInt16LE(0x8664, peOffset + 4); // AMD64
  buf.writeUInt16LE(1, peOffset + 6);
  buf.writeUInt16LE(optHeaderSize, peOffset + 20);
  buf.writeUInt16LE(0x2022, peOffset + 22);

  const opt = peOffset + 24;
  buf.writeUInt16LE(0x20b, opt); // PE32+
  buf.writeUInt32LE(0x2000, opt + 56);
  buf.writeUInt32LE(sectionRawPtr, opt + 60);
  buf.writeUInt32LE(16, opt + 108);
  if (count > 0) {
    buf.writeUInt32LE(sectionRva, opt + 112);
    buf.writeUInt32LE(cursor, opt + 116);
  }

  buf.write('.edata\0\0', sectionTableOffset, 'latin1');
  buf.writeUInt32LE(cursor, sectionTableOffset + 8);
  buf.writeUInt32LE(sectionRva, sectionTableOffset + 12);
  buf.writeUInt32LE(sectionRawSize, sectionTableOffset + 16);
  buf.writeUInt32LE(sectionRawPtr, sectionTableOffset + 20);

  if (count > 0) {
    const edata = sectionRawPtr;
    buf.writeUInt32LE(sectionRva + dllNameRel, edata + 12);
    buf.writeUInt32LE(1, edata + 16);
    buf.writeUInt32LE(count, edata + 20);
    buf.writeUInt32LE(count, edata + 24);
    buf.writeUInt32LE(sectionRva + funcsRel, edata + 28);
    buf.writeUInt32LE(sectionRva + namesRel, edata + 32);
    buf.writeUInt32LE(sectionRva + ordsRel, edata + 36);
    dllNameBytes.copy(buf, edata + dllNameRel);
    for (let i = 0; i < count; i += 1) {
      buf.writeUInt32LE(sectionRva + 0x100 + i * 4, edata + funcsRel + i * 4);
      buf.writeUInt32LE(sectionRva + symOffsets[i], edata + namesRel + i * 4);
      buf.writeUInt16LE(i, edata + ordsRel + i * 2);
      symBuffers[i].copy(buf, edata + symOffsets[i]);
    }
  }
  return buf;
}

test('PE64 export inspector identifies authentic x64 signer DLLs and rejects 32-bit, truncated, or unrelated binaries', async () => {
  const { isWholePeBinary, isPe64Amd64, readPeExportNames, hasSnapSignerExports } = await import('../core/company-proxy/pe-exports.mjs');
  const validSigner = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request', 'extra_helper']);
  assert.equal(isWholePeBinary(validSigner), true);
  assert.equal(isPe64Amd64(validSigner), true);
  assert.deepEqual(readPeExportNames(validSigner), ['snapengine_signer_create', 'snapengine_signer_sign_request', 'extra_helper']);
  assert.equal(hasSnapSignerExports(validSigner), true);

  const pe32Machine = Buffer.from(validSigner);
  pe32Machine.writeUInt16LE(0x014c, 0x80 + 4);
  assert.equal(isPe64Amd64(pe32Machine), false);
  assert.equal(hasSnapSignerExports(pe32Machine), false);

  const unrelated = buildPe64WithExports(['other_symbol_only']);
  assert.equal(isWholePeBinary(unrelated), true);
  assert.equal(hasSnapSignerExports(unrelated), false);

  const truncated = validSigner.subarray(0, validSigner.length - 64);
  assert.equal(isWholePeBinary(truncated), false);
  assert.equal(hasSnapSignerExports(truncated), false);
});

test('adaptive native runtime extraction handles renamed DLLs, nested subdirectories, and Bun single-DLL mode with fallbackFfi', async t => {
  const { retainNativeRuntime } = await import('../core/company-proxy/native-signer.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-adaptive-rt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const validDll = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request']);
  const validFfi = buildPe64WithExports(['napi_register_module_v1']);
  const unrelatedDll = buildPe64WithExports(['not_a_signer']);

  const probeTempA = path.join(root, 'probeA');
  const deepDirA = path.join(probeTempA, 'codeagent', 'aimarket-sdk-tmp', 'runtime-v2');
  fs.mkdirSync(deepDirA, { recursive: true });
  fs.writeFileSync(path.join(deepDirA, 'snap_signer_v2.dll'), validDll);
  fs.writeFileSync(path.join(deepDirA, 'koffi.node'), validFfi);
  const savedA = path.join(root, 'savedA');
  await retainNativeRuntime(probeTempA, savedA);
  assert.deepEqual(fs.readdirSync(savedA).sort(), ['koffi.node', 'libsnap_engine.dll']);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(savedA, 'libsnap_engine.dll')), validDll), 0);

  const probeTempB = path.join(root, 'probeB');
  const deepDirB = path.join(probeTempB, 'bun-ffi-cache');
  fs.mkdirSync(deepDirB, { recursive: true });
  fs.writeFileSync(path.join(deepDirB, 'snapengine_core.dll'), validDll);
  const archivedFfi = path.join(root, 'archived-koffi.node');
  fs.writeFileSync(archivedFfi, validFfi);
  const savedB = path.join(root, 'savedB');
  await retainNativeRuntime(probeTempB, savedB, { fallbackFfi: archivedFfi });
  assert.deepEqual(fs.readdirSync(savedB).sort(), ['koffi.node', 'libsnap_engine.dll']);

  const probeTempC = path.join(root, 'probeC');
  fs.mkdirSync(probeTempC, { recursive: true });
  fs.writeFileSync(path.join(probeTempC, 'other.dll'), unrelatedDll);
  await assert.rejects(retainNativeRuntime(probeTempC, path.join(root, 'savedC'), { fallbackFfi: archivedFfi }), {
    code: 'SIGNER_NATIVE_FILES_MISSING',
  });
});

test('codeagent-cli-path adapts to non-versions current.json subpaths and nested release layouts', t => {
  const cliPath = require('../core/company-proxy/codeagent-cli-path.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ca-layout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dir1 = path.join(root, 'install1');
  fs.mkdirSync(path.join(dir1, 'releases', '1.2618.01', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir1, 'current.json'), JSON.stringify({ version: '1.2618.01', path: 'releases/1.2618.01' }));
  fs.writeFileSync(path.join(dir1, 'releases', '1.2618.01', 'bin', 'codeagentcli.exe'), 'MZ-exe');
  fs.writeFileSync(path.join(dir1, 'releases', '1.2618.01', 'bin', 'app', 'manifest.json'), '{}');
  const hit1 = cliPath.resolveCodeAgentCli(dir1);
  assert.equal(hit1.version, '1.2618.01');
  assert.equal(hit1.source, 'current');
  assert.equal(cliPath.installRootOf(hit1.file), dir1);

  const dir2 = path.join(root, 'install2');
  fs.mkdirSync(path.join(dir2, 'packages', '1.2619.00', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'codeagentcli.bat'), '@echo off\r\n');
  fs.writeFileSync(path.join(dir2, 'current.json'), '{broken');
  fs.writeFileSync(path.join(dir2, 'packages', '1.2619.00', 'bin', 'codeagentcli.exe'), 'MZ-exe');
  fs.writeFileSync(path.join(dir2, 'packages', '1.2619.00', 'bin', 'app', 'manifest.json'), '{}');
  const hit2 = cliPath.resolveCodeAgentCli(dir2);
  assert.equal(hit2.version, '1.2619.00');
  assert.equal(hit2.source, 'scan');
});

test('versioned signer suite is ON by default (can opt out via allowVersionFallback: false), falls back ONLY on structural binary failures (never on timeout or cache-write error), retries transient load/missing once, and never mixes old version with new CLI if archived suite fails', async t => {
  const { resolveUpstreamProfile, loadSigner, STRUCTURAL_FALLBACK_CODES } = await import('../core/company-proxy/upstream-profile.mjs');
  const { formatSignerReadyLine, formatFallbackNotice } = await import('../core/company-proxy/server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-suite-fb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(STRUCTURAL_FALLBACK_CODES.has('SIGNER_INIT_CACHE_WRITE'), false, 'local cache write error must not trigger version fallback');

  const dataDir = path.join(root, 'hub-data');
  const workDir = path.join(dataDir, 'company-model-proxy');
  const installDir = path.join(root, 'CodeAgentCLI');
  const credDir = path.join(root, '.cac');
  const validDll = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request']);
  const validFfi = buildPe64WithExports(['napi_register_module_v1']);

  fs.mkdirSync(path.join(workDir, 'signer-cache'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'signer-cache', 'codeagent-version-stamp'), '1.2616.01\n173500111\n');
  fs.mkdirSync(path.join(workDir, 'native-runtime', '1.2616.01'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.01', 'libsnap_engine.dll'), validDll);
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.01', 'koffi.node'), validFfi);
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir }));
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, '.credentials.json'), '{}');

  fs.mkdirSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'codeagentcli.exe'), 'MZ-new');
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app', 'manifest.json'), '{}');

  let failKoffiLoads = 0;
  let failAllKoffiLoads = false;
  const origLoad = require('node:module')._load;
  t.after(() => { require('node:module')._load = origLoad; });
  require('node:module')._load = function patchedLoad(request, parent, isMain) {
    if (typeof request === 'string' && request.toLowerCase().endsWith('koffi.node')) {
      if (failAllKoffiLoads) {
        const err = new Error('simulated corrupted archived FFI');
        err.code = 'SIGNER_NATIVE_LOAD_FAILED';
        throw err;
      }
      if (failKoffiLoads > 0) {
        failKoffiLoads -= 1;
        const err = new Error('simulated transient antivirus lock');
        err.code = 'SIGNER_NATIVE_LOAD_FAILED';
        throw err;
      }
      return {
        load() {
          return {
            func(decl) {
              if (decl.includes('_create')) return () => 0;
              return (_req, out) => { out.write('b'.repeat(64), 'latin1'); out[64] = 0; return 0; };
            },
            unload() {},
          };
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const env = { USERPROFILE: root, CODEAGENT3_CONFIG_DIR: credDir, PATH: '' };

  // 0. Default ON when allowVersionFallback is omitted in upstream.json; explicit allowVersionFallback: false disables it
  const profileDefaultOn = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  assert.equal(profileDefaultOn.allowVersionFallback, true);

  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir, allowVersionFallback: false }));
  // Path A1 (resolveUpstreamProfile CLI version unavailable with allowVersionFallback: false -> MUST NOT select archived fallbackSuite)
  await assert.rejects(
    resolveUpstreamProfile({
      dataDir,
      env,
      dirFinder: async () => installDir,
      versionReader: async () => '',
      retryDelayMs: 5,
    }),
    { code: 'PROFILE_INCOMPLETE' }
  );
  // Path A2 (resolveUpstreamProfile + loadSigner when versionedCliMissing is true and allowVersionFallback: false -> MUST NOT select archived fallbackSuite on either branch!)
  const partialInstallOptOut = path.join(root, 'codeagent-partial-optout');
  fs.mkdirSync(path.join(partialInstallOptOut, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(partialInstallOptOut, 'codeagent.exe'), 'MZ-launcher');
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: partialInstallOptOut, allowVersionFallback: false }));
  await assert.rejects(
    resolveUpstreamProfile({
      dataDir,
      env,
      dirFinder: async () => '',
      versionReader: async () => '',
      retryDelayMs: 5,
    }),
    { code: 'PROFILE_INCOMPLETE' }
  );
  const profileCliMissingOptOut = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => partialInstallOptOut,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  assert.equal(profileCliMissingOptOut.allowVersionFallback, false);
  assert.equal(profileCliMissingOptOut.fallbackSuite, undefined);
  await assert.rejects(
    loadSigner(profileCliMissingOptOut, { workDir, timeoutMs: 5000, retryDelayMs: 5 }),
    { code: 'CODEAGENT_CLI_MISSING' }
  );

  // Path B (loadSigner SIGNER_NATIVE_FILES_MISSING & SIGNER_NATIVE_LOAD_FAILED with allowVersionFallback: false -> MUST NOT fall back!)
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir, allowVersionFallback: false }));
  const profileOptOut = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  assert.equal(profileOptOut.allowVersionFallback, false);
  await assert.rejects(
    loadSigner(profileOptOut, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async () => ({
        ok: false,
        report: { ran: true, cliStarted: true, cliExitCode: 1, stoppedBy: 'exit', error: 'SIGNER_NATIVE_FILES_MISSING' },
      }),
    }),
    { code: 'SIGNER_NATIVE_FILES_MISSING' }
  );

  // Restore default upstream.json (omitting allowVersionFallback so all remaining tests run under default-ON!)
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir }));

  // 1. Transient timeout (e.g. antivirus scanning new binary) MUST NOT fall back or pin old version!
  const profileTransient = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  await assert.rejects(
    loadSigner(profileTransient, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async () => ({
        ok: false,
        report: { ran: true, cliStarted: true, stoppedBy: 'timeout', error: 'CLI_TIMEOUT' },
      }),
    }),
    { code: 'SIGNER_INIT_TIMEOUT' }
  );

  // 2. Confirmed structural SIGNER_NATIVE_FILES_MISSING falls back atomically to 1.2616.01 and emits distinct `signer ready (` log
  const profileStruct = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  const loaded = await loadSigner(profileStruct, {
    workDir,
    timeoutMs: 5000,
    retryDelayMs: 5,
    stampProbe: async () => ({
      ok: false,
      report: { ran: true, cliStarted: true, cliExitCode: 1, stoppedBy: 'exit', error: 'SIGNER_NATIVE_FILES_MISSING' },
    }),
  });
  assert.equal(loaded.signer.codeagentVersion(), '1.2616.01');
  assert.equal(profileStruct.codeagentVersion, '1.2616.01');
  assert.equal(loaded.firstInit.fallback?.active, true);
  assert.equal(loaded.firstInit.fallback?.installedVersion, '1.2616.02');
  assert.equal(loaded.firstInit.fallback?.reason, 'SIGNER_NATIVE_FILES_MISSING');
  const logLine = formatSignerReadyLine({
    codeagentVersion: profileStruct.codeagentVersion,
    adapterSha256: loaded.adapterSha256,
    firstInit: loaded.firstInit,
    sources: profileStruct.sources,
  });
  assert.match(logLine, /^signer ready \(CodeAgent 1\.2616\.01; fallback=true used=1\.2616\.01 installed=1\.2616\.02 reason=SIGNER_NATIVE_FILES_MISSING;/);
  const plainNotice = formatFallbackNotice(loaded.firstInit.fallback);
  assert.match(plainNotice, /旧版 CodeAgent 1\.2616\.01 签名运行（已装新版 1\.2616\.02，没找到新版的签名组件文件）/);
  assert.doesNotMatch(plainNotice, /SIGNER_NATIVE_FILES_MISSING/, 'plain-language fallback notice must not expose raw code');
  loaded.signer.cleanup();

  // 3. Transient mid-upgrade missing version recovers on delayed retry WITHOUT falling back;
  //    if permanently unreadable AND archived suite ALSO fails to load, restores profile state and throws PROFILE_INCOMPLETE (never probes new CLI with old version!)
  let versionCalls = 0;
  const profileMidUpgrade = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => {
      versionCalls += 1;
      return versionCalls === 1 ? '' : '1.2616.02';
    },
    retryDelayMs: 5,
  });
  assert.equal(profileMidUpgrade.codeagentVersion, '1.2616.02');
  assert.equal(profileMidUpgrade.fallbackSuite, undefined);

  const profileBrokenCli = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '',
    retryDelayMs: 5,
  });
  assert.equal(profileBrokenCli.fallbackSuite?.version, '1.2616.01');
  assert.equal(profileBrokenCli.fallbackReason, 'CODEAGENT_CLI_UNAVAILABLE');
  failAllKoffiLoads = true;
  let probeCalledOnBrokenFallback = false;
  await assert.rejects(
    loadSigner(profileBrokenCli, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async () => {
        probeCalledOnBrokenFallback = true;
        return { ok: false, report: { error: 'SHOULD_NOT_RUN' } };
      },
    }),
    { code: 'PROFILE_INCOMPLETE' }
  );
  failAllKoffiLoads = false;
  assert.equal(probeCalledOnBrokenFallback, false, 'must never fall through to probe installed CLI with old version');
  assert.equal(profileBrokenCli.codeagentVersion, '');

  // 4. Transient SIGNER_NATIVE_LOAD_FAILED (e.g. AV lock) retries once and keeps NEW version 1.2616.02 without falling back!
  const profileRecovered = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.02',
    retryDelayMs: 5,
  });
  assert.equal(profileRecovered.codeagentVersion, '1.2616.02', 'next start always re-attempts installed new version');
  failKoffiLoads = 1; // first load fails, delayed retry succeeds!
  const loadedNew = await loadSigner(profileRecovered, {
    workDir,
    timeoutMs: 5000,
    retryDelayMs: 5,
    stampProbe: async (opts) => {
      fs.mkdirSync(opts.nativeRuntimeDir, { recursive: true });
      fs.writeFileSync(path.join(opts.nativeRuntimeDir, 'libsnap_engine.dll'), validDll);
      fs.writeFileSync(path.join(opts.nativeRuntimeDir, 'koffi.node'), validFfi);
      return { ok: true, stamp: '173500222', report: { ran: true, cliStarted: true, stoppedBy: 'stamp' } };
    },
  });
  assert.equal(loadedNew.signer.codeagentVersion(), '1.2616.02');
  assert.equal(loadedNew.firstInit.fallback, undefined);
  const normalLine = formatSignerReadyLine({
    codeagentVersion: profileRecovered.codeagentVersion,
    adapterSha256: loadedNew.adapterSha256,
    firstInit: loadedNew.firstInit,
    sources: profileRecovered.sources,
  });
  assert.doesNotMatch(normalLine, /fallback=/);
  assert.match(normalLine, /^signer ready \(CodeAgent 1\.2616\.02; adapter hub-native;/);
  loadedNew.signer.cleanup();

  // 5. SIGNER_INIT_CACHE_WRITE (local disk/permission error after stamp was already obtained) MUST NOT fall back even when allowVersionFallback=true
  fs.mkdirSync(path.join(installDir, 'versions', '1.2616.03', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.03', path: 'versions/1.2616.03' }));
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.03', 'bin', 'codeagentcli.exe'), 'MZ-new3');
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.03', 'bin', 'app', 'manifest.json'), '{}');
  const blockedCachePath = path.join(workDir, 'signer-cache');
  fs.rmSync(blockedCachePath, { recursive: true, force: true });
  fs.writeFileSync(blockedCachePath, 'file-blocking-directory-creation');
  const profileCacheWriteErr = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.03',
    retryDelayMs: 5,
  });
  await assert.rejects(
    loadSigner(profileCacheWriteErr, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async (opts) => {
        fs.mkdirSync(opts.nativeRuntimeDir, { recursive: true });
        fs.writeFileSync(path.join(opts.nativeRuntimeDir, 'libsnap_engine.dll'), validDll);
        fs.writeFileSync(path.join(opts.nativeRuntimeDir, 'koffi.node'), validFfi);
        return { ok: true, stamp: '173500333', report: { ran: true, cliStarted: true, stoppedBy: 'stamp' } };
      },
    }),
    { code: 'SIGNER_INIT_CACHE_WRITE' }
  );

  // 6. Runtime retention disk write error (SIGNER_INIT_CACHE_WRITE from retain failure) and runtime wait timeout (stoppedBy === 'timeout') MUST NOT fall back!
  fs.rmSync(blockedCachePath, { recursive: true, force: true });
  const profileRetainWriteErr = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.03',
    retryDelayMs: 5,
  });
  await assert.rejects(
    loadSigner(profileRetainWriteErr, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async () => ({
        ok: false,
        report: { ran: true, cliStarted: true, stoppedBy: 'exit', error: 'SIGNER_INIT_CACHE_WRITE' },
      }),
    }),
    { code: 'SIGNER_INIT_CACHE_WRITE' }
  );

  const profileFilesTimeout = await resolveUpstreamProfile({
    dataDir,
    env,
    dirFinder: async () => installDir,
    versionReader: async () => '1.2616.03',
    retryDelayMs: 5,
  });
  await assert.rejects(
    loadSigner(profileFilesTimeout, {
      workDir,
      timeoutMs: 5000,
      retryDelayMs: 5,
      stampProbe: async () => ({
        ok: false,
        report: { ran: true, cliStarted: true, stoppedBy: 'timeout', error: 'SIGNER_NATIVE_FILES_MISSING' },
      }),
    }),
    { code: 'SIGNER_NATIVE_FILES_MISSING' }
  );
});

test('probeNativeStamp strips only the rejected CLI flag on unknown option error while preserving isolation flags and nested log scan', async t => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { probeNativeStamp } = await import('../core/company-proxy/native-stamp.mjs');
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stamp-adapt-'));
  t.after(() => fs.rmSync(workRoot, { recursive: true, force: true }));

  const cliArgsSeen = [];
  const launches = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => child.emit('close', null);
    if (/taskkill/i.test(command)) {
      const pid = Number(args[1]);
      queueMicrotask(() => {
        const owner = launches.find(x => x.cliPid === pid);
        if (owner) owner.child.emit('close', 0);
        child.emit('close', 0);
      });
      return child;
    }
    const idx = launches.length;
    const cliPid = 810 + idx;
    launches.push({ child, cliPid });
    cliArgsSeen.push(options.env.HUB_STAMP_ARGS);
    queueMicrotask(() => {
      child.stdout.write(`CLI_MODE=private-desktop\r\nCLI_PID=${cliPid}\r\n`);
      if (idx === 0) {
        fs.writeFileSync(options.env.HUB_STAMP_ERR, 'error: unknown option \'--setting-sources\'\n');
        queueMicrotask(() => {
          child.stdout.write('CLI_EXIT=1\r\n');
          child.emit('close', 0);
        });
      } else {
        const nestedLogDir = path.join(options.env.TEMP, 'sdk-logs', 'v2');
        fs.mkdirSync(nestedLogDir, { recursive: true });
        fs.writeFileSync(
          path.join(nestedLogDir, 'snap_signer_trace.log'),
          '[info] SnapEngineSigner created: 1.2620.00-win32-x64-1740009998887 ready\n'
        );
      }
    });
    return child;
  };

  const result = await probeNativeStamp({
    cliExe: 'C:\\FakeCA\\codeagentcli.exe',
    expectedVersion: '1.2620.00',
    workRoot,
    env: {},
    spawnImpl,
    pollMs: 5,
    timeoutMs: 300,
    model: 'GLM-5.2-WX',
  });
  assert.equal(result.ok, true);
  assert.equal(result.stamp, '1740009998887');
  assert.equal(result.report.minimalArgsFallback, true);
  assert.deepEqual(result.report.omittedFlags, ['--setting-sources']);
  assert.equal(result.report.cliRuns, 2);
  assert.match(cliArgsSeen[0], /--setting-sources/);
  assert.doesNotMatch(cliArgsSeen[1], /--setting-sources/);
  assert.match(cliArgsSeen[1], /--no-session-persistence/);
  assert.match(cliArgsSeen[1], /--tools ""/);
});

test('proxy server process logs fallback details in signer ready line and automatically upgrades in background when installed version recovers without restart', async t => {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-srv-fb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const workDir = path.join(dataDir, 'company-model-proxy');
  const installDir = path.join(root, 'CodeAgentCLI');
  const validDll = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request']);
  const validFfi = buildPe64WithExports(['napi_register_module_v1']);

  fs.mkdirSync(path.join(workDir, 'signer-cache'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'signer-cache', 'codeagent-version-stamp'), '1.2616.01\n173500111\n');
  fs.mkdirSync(path.join(workDir, 'native-runtime', '1.2616.01'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.01', 'libsnap_engine.dll'), validDll);
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.01', 'koffi.node'), validFfi);
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir }));

  // Start with incomplete new-version layout (launcher + current.json, missing codeagentcli.exe -> CODEAGENT_CLI_MISSING)
  fs.mkdirSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'codeagentcli.bat'), '@echo off\r\n');
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));

  const preloadFile = path.join(root, 'mock-koffi-preload.cjs');
  fs.writeFileSync(preloadFile, `'use strict';
const Module = require('node:module');
const orig = Module._load;
Module._load = function(request, parent, isMain) {
  if (typeof request === 'string' && request.toLowerCase().endsWith('koffi.node')) {
    return {
      load() {
        return {
          func(decl) {
            if (decl.includes('_create')) return () => 0;
            return (_req, out) => { out.write('c'.repeat(64), 'latin1'); out[64] = 0; return 0; };
          },
          unload() {},
        };
      },
    };
  }
  return orig.call(this, request, parent, isMain);
};
`);

  const key = 'k'.repeat(40);
  const serverScript = path.join(__dirname, '..', 'core', 'company-proxy', 'server.mjs');
  const child = spawn(process.execPath, ['--require', preloadFile, serverScript, '--data-dir', dataDir, '--port', '0'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      USERPROFILE: root,
      CODEAGENT3_CONFIG_DIR: path.join(root, '.cac-empty'),
      AI_HUB_COMPANY_PROXY_KEY: key,
      AI_HUB_CODEAGENT_INSTALL_DIR: installDir,
      AI_HUB_CODEAGENT_VERSION: '1.2616.02',
      AI_HUB_FALLBACK_REPROBE_MS: '150',
      PATH: '',
    },
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { logs += chunk.toString('utf8'); });
  t.after(() => { try { child.kill(); } catch { /* ignore */ } });

  const stateFile = path.join(workDir, 'proxy-state.json');
  const waitUntil = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (child.exitCode !== null) throw new Error(`proxy exited early (${child.exitCode}): ${logs}`);
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 60));
    }
    throw new Error(`timed out waiting in proxy fallback test; logs:\n${logs}`);
  };

  const state = await waitUntil(() => {
    try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return s.port ? s : null; } catch { return null; }
  });
  const base = `http://127.0.0.1:${state.port}`;
  const auth = { headers: { authorization: `Bearer ${key}` } };

  const initialStatus = await waitUntil(async () => {
    try { const s = await (await fetch(base + '/admin/status', auth)).json(); return s.ready ? s : null; } catch { return null; }
  });
  assert.equal(initialStatus.fallback?.active, true);
  assert.equal(initialStatus.fallback?.usedVersion, '1.2616.01');
  assert.equal(initialStatus.fallback?.reason, 'CODEAGENT_CLI_MISSING');
  assert.match(initialStatus.message || '', /旧版 CodeAgent 1\.2616\.01/);
  assert.match(logs, /signer ready \(CodeAgent 1\.2616\.01; fallback=true used=1\.2616\.01 installed=1\.2616\.02 reason=CODEAGENT_CLI_MISSING;/);
  const initialPid = initialStatus.pid;

  // Now complete the 1.2616.02 files while the proxy keeps running (no restart!)
  fs.mkdirSync(path.join(workDir, 'native-runtime', '1.2616.02'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.02', 'libsnap_engine.dll'), validDll);
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.02', 'koffi.node'), validFfi);
  fs.writeFileSync(path.join(workDir, 'signer-cache', 'codeagent-version-stamp'), '1.2616.02\n173500222\n');
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app', 'manifest.json'), '{}');
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'codeagentcli.exe'), 'MZ-exe');

  const upgradedStatus = await waitUntil(async () => {
    const s = await (await fetch(base + '/admin/status', auth)).json();
    return s.ready && !s.fallback ? s : null;
  }, 15000);
  assert.equal(upgradedStatus.pid, initialPid, 'upgraded in-place without restarting proxy process');
  assert.equal(upgradedStatus.fallback, null);
  assert.equal(upgradedStatus.message, null);
  assert.ok(Number.isInteger(upgradedStatus.workerPid) && upgradedStatus.workerPid > 0, 'hot-swapped signer runs in isolated worker PID');
  const firstWorkerPid = upgradedStatus.workerPid;
  assert.match(logs, /signer ready \(CodeAgent 1\.2616\.02; adapter hub-native;/);
  assert.match(logs, /signer recovered from fallback \(1\.2616\.01 -> 1\.2616\.02; trigger=timer\)/);

  // 1st unexpected worker death (e.g. crash or antivirus termination) -> MUST auto-restart worker ONCE without Hub restart!
  process.kill(firstWorkerPid);
  const restartedStatus = await waitUntil(async () => {
    const s = await (await fetch(base + '/admin/status', auth)).json();
    return s.ready && !s.fallback && s.workerPid && s.workerPid !== firstWorkerPid ? s : null;
  }, 15000);
  const secondWorkerPid = restartedStatus.workerPid;
  assert.notEqual(secondWorkerPid, firstWorkerPid, 'worker auto-restarted once on a fresh PID');
  assert.equal(restartedStatus.fallback, null, 'still running new version after 1st auto-restart');
  assert.match(logs, /signer worker restarted automatically \(attempt 1\/1; version=1\.2616\.02;/);

  // 2nd unexpected worker death -> MUST NOT loop or get stuck on SIGNER_UNAVAILABLE; auto-reverts to archived 1.2616.01 and reports in status!
  process.kill(secondWorkerPid);
  const revertedStatus = await waitUntil(async () => {
    const s = await (await fetch(base + '/admin/status', auth)).json();
    return s.ready && s.fallback?.active && s.workerPid === null ? s : null;
  }, 15000);
  assert.equal(revertedStatus.fallback?.usedVersion, '1.2616.01');
  assert.equal(revertedStatus.fallback?.installedVersion, '1.2616.02');
  assert.equal(revertedStatus.fallback?.workerReverted, true);
  assert.match(revertedStatus.message || '', /新版的签名组件运行中断，已自动退回上一版/);
  assert.doesNotMatch(revertedStatus.message || '', /SIGNER_INIT_FAILED/);
  assert.match(logs, /reverted to archived CodeAgent 1\.2616\.01/);

  // Manual retry-upstream unpins workerCrashPinnedFallback and recovers to a new worker again, so we can also test force-kill orphan prevention!
  const manualRes = await (await fetch(base + '/admin/retry-upstream', { method: 'POST', ...auth })).json();
  assert.equal(manualRes.ok, true);
  const manualUpgraded = await waitUntil(async () => {
    const s = await (await fetch(base + '/admin/status', auth)).json();
    return s.ready && !s.fallback && Number.isInteger(s.workerPid) && s.workerPid > 0 ? s : null;
  }, 15000);
  const orphanTestWorkerPid = manualUpgraded.workerPid;
  // Force-kill server.mjs directly (TerminateProcess on Windows / SIGKILL on POSIX) -> worker MUST exit automatically with 0 orphans!
  child.kill('SIGKILL');
  const forceExitEnd = Date.now() + 5000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < forceExitEnd) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(child.exitCode !== null || child.signalCode !== null, true, 'proxy process force-killed');
  const workerGoneEnd = Date.now() + 5000;
  let workerStillAlive = true;
  while (Date.now() < workerGoneEnd) {
    try {
      process.kill(orphanTestWorkerPid, 0);
      await new Promise(r => setTimeout(r, 80));
    } catch (e) {
      if (e && e.code === 'ESRCH') {
        workerStillAlive = false;
        break;
      }
    }
  }
  assert.equal(workerStillAlive, false, 'signer worker exited automatically after proxy force-kill (zero orphan processes)');
});

test('normal proxy startup without fallback spawns zero extra signer worker processes', async t => {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-srv-normal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'hub-data');
  const workDir = path.join(dataDir, 'company-model-proxy');
  const installDir = path.join(root, 'CodeAgentCLI');
  const validDll = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request']);
  const validFfi = buildPe64WithExports(['napi_register_module_v1']);

  fs.mkdirSync(path.join(workDir, 'signer-cache'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'signer-cache', 'codeagent-version-stamp'), '1.2616.02\n173500222\n');
  fs.mkdirSync(path.join(workDir, 'native-runtime', '1.2616.02'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.02', 'libsnap_engine.dll'), validDll);
  fs.writeFileSync(path.join(workDir, 'native-runtime', '1.2616.02', 'koffi.node'), validFfi);
  fs.writeFileSync(path.join(workDir, 'upstream.json'), JSON.stringify({ zone: 'yellow', zoneChosenBy: 'settings', codeagentDir: installDir }));

  fs.mkdirSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'codeagentcli.exe'), 'MZ-exe');
  fs.writeFileSync(path.join(installDir, 'versions', '1.2616.02', 'bin', 'app', 'manifest.json'), '{}');

  const preloadFile = path.join(root, 'mock-koffi-normal.cjs');
  fs.writeFileSync(preloadFile, `'use strict';
const Module = require('node:module');
const orig = Module._load;
Module._load = function(request, parent, isMain) {
  if (typeof request === 'string' && request.toLowerCase().endsWith('koffi.node')) {
    return {
      load() {
        return {
          func(decl) {
            if (decl.includes('_create')) return () => 0;
            return (_req, out) => { out.write('d'.repeat(64), 'latin1'); out[64] = 0; return 0; };
          },
          unload() {},
        };
      },
    };
  }
  return orig.call(this, request, parent, isMain);
};
`);

  const key = 'n'.repeat(40);
  const serverScript = path.join(__dirname, '..', 'core', 'company-proxy', 'server.mjs');
  const child = spawn(process.execPath, ['--require', preloadFile, serverScript, '--data-dir', dataDir, '--port', '0'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      USERPROFILE: root,
      CODEAGENT3_CONFIG_DIR: path.join(root, '.cac-empty'),
      AI_HUB_COMPANY_PROXY_KEY: key,
      AI_HUB_CODEAGENT_INSTALL_DIR: installDir,
      AI_HUB_CODEAGENT_VERSION: '1.2616.02',
      PATH: '',
    },
  });
  t.after(() => { try { child.kill(); } catch { /* ignore */ } });

  const stateFile = path.join(workDir, 'proxy-state.json');
  const waitUntil = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (child.exitCode !== null) throw new Error(`proxy exited early (${child.exitCode})`);
      const val = await fn();
      if (val) return val;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('timed out waiting for normal proxy startup');
  };

  const state = await waitUntil(() => {
    try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return s.port ? s : null; } catch { return null; }
  });
  const base = `http://127.0.0.1:${state.port}`;
  const auth = { headers: { authorization: `Bearer ${key}` } };
  const normalStatus = await waitUntil(async () => {
    try { const s = await (await fetch(base + '/admin/status', auth)).json(); return s.ready ? s : null; } catch { return null; }
  });
  assert.equal(normalStatus.fallback, null);
  assert.equal(normalStatus.workerPid, null, 'normal non-fallback user has 0 extra worker processes');

  await fetch(base + '/admin/shutdown', { method: 'POST', ...auth }).catch(() => {});
  const exitEnd = Date.now() + 5000;
  while (child.exitCode === null && Date.now() < exitEnd) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.notEqual(child.exitCode, null);
});
