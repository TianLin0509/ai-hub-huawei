'use strict';
// 内源 #3180（CodeAgent 1.2616.02 首次签名初始化报「未能保留签名运行库，运行库 pair-present，重试 pair-present」）
// 替身复现、边界校验与脱敏反馈回归测试（根因在无用户真机目录前只称「可能修好」，不称「已修」）：
//   1. Case 1A（组件在本次探测期间新解在安装根 temp\codeagent，或被本次启动的 CLI 进程加载）：
//      仅在「目录里就一对 + 本次新写入或本次进程加载过 + 日志版本匹配 + 加载后 kernelVersion 与自检签名通过」时采用；
//      任一条件不满足即拒绝，加载/自检失败立即清掉 native-runtime 与 stamp 缓存，绝不固化旧版残留。
//   2. Case 1B（安装根 temp\codeagent 有升级前残留旧运行库，造成旧版误报 pair-present）：
//      区分 stale-install-pair / renamed-files 与当前版本自己的 pair-present。
//   3. Case 3（当前版本 temp\codeagent 有多套摘要不一致的运行库）与 Case 4（安装根或 temp 含目录联接）：
//      保持安全边界不放宽，诊断判为 multiple-pairs / junction-blocked，提示写清原因和用户可做的操作。
//   4. 一键反馈 signerFailureSummary：自动带上 nativeMiss 脱敏明细（仅限白名单位置类别和脱敏库文件名，不带目录名、路径、工号）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');
const SHA_400 = '713af1296';

function buildPe64WithExports(exportNames = [], marker = 'pe64') {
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
  const markerBytes = Buffer.from(marker + '\0', 'latin1');
  const markerRel = cursor;
  cursor += markerBytes.length;
  const sectionRawSize = Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200);
  const buf = Buffer.alloc(sectionRawPtr + sectionRawSize, 0);

  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.write('PE\0\0', peOffset, 'latin1');
  buf.writeUInt16LE(0x8664, peOffset + 4);
  buf.writeUInt16LE(1, peOffset + 6);
  buf.writeUInt16LE(optHeaderSize, peOffset + 20);
  buf.writeUInt16LE(0x2022, peOffset + 22);

  const opt = peOffset + 24;
  buf.writeUInt16LE(0x20b, opt);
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
  markerBytes.copy(buf, sectionRawPtr + markerRel);
  return buf;
}

const VALID_DLL_A = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request'], 'dll-vA');
const VALID_DLL_B = buildPe64WithExports(['snapengine_signer_create', 'snapengine_signer_sign_request'], 'dll-vB');
const NON_SIGNER_DLL = buildPe64WithExports(['unrelated_helper_init'], 'dll-other');
const VALID_FFI = buildPe64WithExports(['napi_register_module_v1'], 'ffi-v1');

function putPair(dir, dllName = 'libsnap_engine.dll', ffiName = 'koffi.node', dllBuf = VALID_DLL_A) {
  fs.mkdirSync(dir, { recursive: true });
  if (dllName) fs.writeFileSync(path.join(dir, dllName), dllBuf);
  if (ffiName) fs.writeFileSync(path.join(dir, ffiName), VALID_FFI);
}

function createBaseInstall(root, name, version = '1.2616.02') {
  const dir = path.join(root, name);
  const home = path.join(dir, 'versions', version);
  fs.mkdirSync(path.join(home, 'bin', 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version, path: `versions/${version}` }));
  fs.writeFileSync(path.join(home, 'bin', 'codeagentcli.exe'), 'MZ-launcher');
  fs.writeFileSync(path.join(home, 'bin', 'app', 'manifest.json'), '{}');
  return { dir, home, cli: path.join(home, 'bin', 'codeagentcli.exe'), version };
}

async function runScenarioOnCode(codeRoot, scenarioDir, {
  setupBeforeProbe,
  onCliRun = null,
  queryResponse = null,
  stampLine = null,
  createRc = 0,
  signRc = 0,
  expectedKernelPrefix = '',
} = {}) {
  const { loadSigner } = await import(pathToFileURL(path.join(codeRoot, 'core/company-proxy/upstream-profile.mjs')).href);
  const { probeNativeStamp } = await import(pathToFileURL(path.join(codeRoot, 'core/company-proxy/native-stamp.mjs')).href);
  const { signerFailureSummary } = require(path.join(codeRoot, 'core/signer-failure-summary.js'));

  const dataDir = path.join(scenarioDir, 'hub-data');
  const workDir = path.join(dataDir, 'company-model-proxy');
  const diagDir = path.join(dataDir, 'diagnostics');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(diagDir, { recursive: true });

  const inst = setupBeforeProbe(scenarioDir);

  const Module = require('node:module');
  const origLoad = Module._load;
  let lastCreateConfig = null;
  let signCalls = 0;
  Module._load = function patched(req, parent, isMain) {
    if (typeof req === 'string' && req.toLowerCase().endsWith('koffi.node')) {
      return {
        load() {
          return {
            func(decl) {
              if (decl.includes('_create')) {
                return raw => {
                  lastCreateConfig = JSON.parse(raw);
                  if (expectedKernelPrefix && !String(lastCreateConfig.kernel_version || '').startsWith(expectedKernelPrefix)) {
                    return 9;
                  }
                  return createRc;
                };
              }
              return (_r, out) => {
                signCalls += 1;
                if (signRc !== 0) return signRc;
                out.write('a'.repeat(64), 'latin1');
                out[64] = 0;
                return 0;
              };
            },
            unload() {},
          };
        },
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  const spawnImpl = (command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {};
    if (options?.env?.HUB_STAMP_QUERY_PID) {
      setImmediate(() => {
        const payload = typeof queryResponse === 'function' ? queryResponse(inst) : queryResponse;
        if (payload) {
          child.stdout.write(JSON.stringify(payload));
          child.emit('close', 0);
        } else {
          child.emit('close', 1);
        }
      });
      return child;
    }
    if (/taskkill/i.test(command)) {
      setImmediate(() => child.emit('close', 0));
      return child;
    }
    setImmediate(() => {
      if (typeof onCliRun === 'function') onCliRun(inst, options.env);
      const sharedLogDir = path.join(inst.dir, 'temp', 'codeagent', 'aimarket-sdk-tmp');
      fs.mkdirSync(sharedLogDir, { recursive: true });
      const logLine = stampLine || `[2026-12-25] SnapEngineSigner created: ${inst.version}-win32-x64-17400012345\n`;
      fs.appendFileSync(path.join(sharedLogDir, 'codeagent_signer.log'), logLine);
      child.stdout.write('CLI_MODE=private-desktop\r\nCLI_PID=4321\r\n');
      setTimeout(() => {
        child.stdout.write('CLI_EXIT=0\r\n');
        setImmediate(() => child.emit('close', 0));
      }, 25);
    });
    return child;
  };

  const profile = {
    signerMode: 'native',
    reuseSignerCaches: true,
    allowVersionFallback: true,
    codeagentDir: inst.dir,
    codeagentVersion: inst.version,
    signerCacheDir: '',
    signerCacheEnv: 'HWTRAN_AUTH_DIR',
    appId: 'cli',
    telemetryUrl: '',
    personalCredential: '',
  };

  try {
    const res = await loadSigner(profile, {
      workDir,
      timeoutMs: 60000,
      retryDelayMs: 5,
      stampProbe: opts => probeNativeStamp({ ...opts, spawnImpl, pollMs: 10, timeoutMs: 2000 }),
    });
    res.signer?.cleanup?.();
    return {
      ok: true,
      version: res.signer.codeagentVersion(),
      retainedFrom: res.firstInit?.probe?.retainedFrom || null,
      lastCreateConfig,
      signCalls,
      workDir,
    };
  } catch (err) {
    const logLine = `${new Date().toISOString()} upstream not ready: ${err.code} first-init=${JSON.stringify(err.firstInit)}\n`;
    fs.writeFileSync(path.join(diagDir, 'company-model-proxy.log'), logLine, 'utf8');
    return {
      ok: false,
      code: err.code,
      message: err.message,
      summary: signerFailureSummary({ dataDir }),
      nativeMiss: err.firstInit?.probe?.nativeMiss || null,
      nativeRetry: err.firstInit?.probe?.nativeRetry || null,
      workDir,
    };
  } finally {
    Module._load = origLoad;
  }
}

function hasCommit400() {
  try {
    execFileSync('git', ['cat-file', '-e', `${SHA_400}^{commit}`], { cwd: REPO_ROOT, windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function checkoutCommit400(destDir) {
  const files = [
    'core/signer-failure-summary.js',
    'core/company-proxy/codeagent-cli-path.cjs',
    'core/company-proxy/codeagent-model-pin.cjs',
    'core/company-proxy/inherited-proxy-env.mjs',
    'core/company-proxy/native-protocol.json',
    'core/company-proxy/native-signer.mjs',
    'core/company-proxy/native-stamp.mjs',
    'core/company-proxy/signer-init.mjs',
    'core/company-proxy/upstream-profile.mjs',
    'core/company-proxy/version-format.mjs',
  ];
  for (const rel of files) {
    const content = execFileSync('git', ['show', `${SHA_400}:${rel}`], {
      cwd: REPO_ROOT,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    const out = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, content);
  }
}

test('5.6.400 历史代码对照复现：Case 1A / 1B / 3 / 4 在 5.6.400 上均复现 #3180 逐字提示与 pair-present 假象', async t => {
  if (!hasCommit400()) {
    t.skip('非完整 git 历史环境（如公开版导出树），跳过 713af1296 历史快照检出对照');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-3180-v400-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code400 = path.join(root, 'v400');
  checkoutCommit400(code400);

  const cases = [
    {
      name: '1A-install-temp-fresh',
      setupBeforeProbe: d => createBaseInstall(d, 'CA-1A'),
      onCliRun: inst => putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-b07ce00-1a1b5904f40')),
    },
    {
      name: '1B-stale-install-temp',
      setupBeforeProbe: d => {
        const inst = createBaseInstall(d, 'CA-1B');
        putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-old'));
        return inst;
      },
    },
    {
      name: '3-multiple-conflicting-pairs',
      setupBeforeProbe: d => {
        const inst = createBaseInstall(d, 'CA-3');
        putPair(path.join(inst.home, 'temp', 'codeagent', 'signer-x64-win32-first'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_A);
        putPair(path.join(inst.home, 'temp', 'codeagent', 'signer-x64-win32-second'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_B);
        return inst;
      },
    },
    {
      name: '4-install-root-junction',
      setupBeforeProbe: d => {
        const realInst = createBaseInstall(d, 'CA-4-real');
        putPair(path.join(realInst.home, 'temp', 'codeagent', 'signer-x64-win32-1261602'));
        const junctionDir = path.join(d, 'CA-4-link');
        fs.symlinkSync(realInst.dir, junctionDir, 'junction');
        return {
          dir: junctionDir,
          home: path.join(junctionDir, 'versions', realInst.version),
          cli: path.join(junctionDir, 'versions', realInst.version, 'bin', 'codeagentcli.exe'),
          version: realInst.version,
        };
      },
    },
  ];

  for (const c of cases) {
    const res = await runScenarioOnCode(code400, path.join(root, c.name), c);
    assert.equal(res.ok, false, `5.6.400 must fail on ${c.name}`);
    assert.match(res.message, /签名信息已取得，但未能保留 CodeAgent 的签名运行库/);
    assert.equal(res.summary, '找不到签名运行库，运行库 pair-present，重试 pair-present', `5.6.400 summary on ${c.name}`);
  }
});

test('Case 1A 正向：仅在「唯一一对 + 本次新写入（或本次进程已加载）+ 版本签名一致 + 加载自检通过」时采用', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-3180-1a-ok-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) 本次探测期间新解出唯一一对（旁边有 aimarket-sdk-tmp 和 dpapi-* 非签名目录不干扰）
  const fresh = await runScenarioOnCode(REPO_ROOT, path.join(root, 'fresh-write'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-fresh');
      const dpapiDir = path.join(inst.dir, 'temp', 'codeagent', 'dpapi-x64-win32-b07ce00-1');
      fs.mkdirSync(dpapiDir, { recursive: true });
      fs.writeFileSync(path.join(dpapiDir, 'dpapi.node'), VALID_FFI);
      return inst;
    },
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-b07ce00-1a1b5904f40'));
    },
    expectedKernelPrefix: '1.2616.02-win32-x64-17400012345',
  });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.version, '1.2616.02');
  assert.equal(fresh.retainedFrom, 'install-temp');
  assert.equal(fresh.lastCreateConfig?.kernel_version, '1.2616.02-win32-x64-17400012345');
  assert.ok(fresh.signCalls >= 1, 'install-temp 保留后执行了本地自检签名');
  assert.equal(fs.existsSync(path.join(fresh.workDir, 'native-runtime', '1.2616.02', 'libsnap_engine.dll')), true);

  // 2) 目录在探测前已存在，但被本次启动的 CLI 进程树实际加载过（seen 命中）且唯一一对
  let preloadedDll = '';
  const loaded = await runScenarioOnCode(REPO_ROOT, path.join(root, 'loaded-by-probe'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-loaded');
      const pairDir = path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-existing');
      putPair(pairDir, 'snap_signer_v2.dll', 'koffi.node', VALID_DLL_B);
      preloadedDll = path.join(pairDir, 'snap_signer_v2.dll');
      return inst;
    },
    queryResponse: () => ({ seen: [preloadedDll] }),
    expectedKernelPrefix: '1.2616.02-win32-x64-17400012345',
  });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  assert.equal(loaded.retainedFrom, 'install-temp');
});

test('Case 1A 负向边界：旧版残留未触碰、目录存在两套、嵌入旧版本号、或加载自检不通过时一律拒绝且不留脏缓存', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-3180-1a-neg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) 探测前已存在的旧残留（既未新写入，也未被本次 CLI 加载）→ 拒绝，且判为 stale-install-pair（不再误报 pair-present）
  const stale = await runScenarioOnCode(REPO_ROOT, path.join(root, 'stale-untouched'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-stale');
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-old12615'));
      return inst;
    },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'SIGNER_NATIVE_FILES_MISSING');
  assert.equal(stale.nativeMiss?.verdict, 'stale-install-pair');
  assert.match(stale.message, /安装根目录的 temp\\codeagent 里看到了旧版残留或多套签名运行库/);
  assert.match(stale.message, /删空 CodeAgent 安装目录下的 temp\\codeagent 文件夹/);
  assert.equal(
    stale.summary,
    '找不到签名运行库，运行库 stale-install-pair，重试 stale-install-pair，位置 install-temp(koffi.node+libsnap_engine.dll)',
  );

  // 2) 安装根 temp\codeagent 同时有旧残留 + 本次新写入的第二套（共 2 套）→ 违反「目录里就一对」，拒绝！
  const twoPairs = await runScenarioOnCode(REPO_ROOT, path.join(root, 'two-install-pairs'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-two');
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-old'));
      return inst;
    },
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-new'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_B);
    },
  });
  assert.equal(twoPairs.ok, false);
  assert.equal(twoPairs.code, 'SIGNER_NATIVE_FILES_MISSING');
  assert.equal(twoPairs.nativeMiss?.verdict, 'stale-install-pair');

  // 2b) 即使 queryLoadedRuntime 返回了标准文件名 {dll, ffi}，多版本布局下安装根 temp\codeagent 存在两套时同样遵守「目录里就一对」拒绝
  let twoLoadedPair = null;
  const twoPairsLoaded = await runScenarioOnCode(REPO_ROOT, path.join(root, 'two-install-pairs-loaded'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-two-loaded');
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-old'));
      const newDir = path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-new');
      putPair(newDir, 'libsnap_engine.dll', 'koffi.node', VALID_DLL_B);
      twoLoadedPair = { dll: path.join(newDir, 'libsnap_engine.dll'), ffi: path.join(newDir, 'koffi.node') };
      return inst;
    },
    queryResponse: () => twoLoadedPair,
  });
  assert.equal(twoPairsLoaded.ok, false);
  assert.equal(twoPairsLoaded.code, 'SIGNER_NATIVE_FILES_MISSING');
  assert.equal(twoPairsLoaded.nativeMiss?.verdict, 'stale-install-pair');

  // 3) 目录名明确带旧版本号（1.2615.02 != 1.2616.02）→ 拒绝
  const wrongEmbeddedVer = await runScenarioOnCode(REPO_ROOT, path.join(root, 'wrong-ver-name'), {
    setupBeforeProbe: d => createBaseInstall(d, 'CA-wrongver'),
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-1.2615.02-win32-x64'));
    },
  });
  assert.equal(wrongEmbeddedVer.ok, false);
  assert.equal(wrongEmbeddedVer.code, 'SIGNER_NATIVE_FILES_MISSING');

  // 4) 本次新写入唯一一对，但加载后 DLL 拒绝该版本的 kernel_version（或自检签名失败）→ 拒绝并彻底清理已复制的缓存！
  const createRejected = await runScenarioOnCode(REPO_ROOT, path.join(root, 'create-rejected'), {
    setupBeforeProbe: d => createBaseInstall(d, 'CA-bad-create'),
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-bad'));
    },
    createRc: 7,
  });
  assert.equal(createRejected.ok, false);
  assert.equal(createRejected.code, 'SIGNER_NATIVE_CREATE_FAILED');
  assert.equal(fs.existsSync(path.join(createRejected.workDir, 'native-runtime', '1.2616.02')), false, '拒绝后清空 native-runtime');
  assert.equal(fs.existsSync(path.join(createRejected.workDir, 'signer-cache', 'codeagent-version-stamp')), false, '拒绝后清空 stamp 缓存');
  assert.equal(fs.existsSync(path.join(createRejected.workDir, 'archived-suites', '1.2616.02')), false, '绝不归档未通过校验的组件');

  const signRejected = await runScenarioOnCode(REPO_ROOT, path.join(root, 'sign-rejected'), {
    setupBeforeProbe: d => createBaseInstall(d, 'CA-bad-sign'),
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-badsign'));
    },
    signRc: 2,
  });
  assert.equal(signRejected.ok, false);
  assert.equal(signRejected.code, 'SIGNER_NATIVE_CREATE_FAILED');
  assert.equal(fs.existsSync(path.join(signRejected.workDir, 'native-runtime', '1.2616.02')), false);
  assert.equal(fs.existsSync(path.join(signRejected.workDir, 'signer-cache', 'codeagent-version-stamp')), false);

  // 5) 写版本戳失败（SIGNER_INIT_CACHE_WRITE）→ 同样执行 discardUnverifiedInstallTempCache，不留未校验的 native-runtime
  const stampWriteFailed = await runScenarioOnCode(REPO_ROOT, path.join(root, 'stamp-write-failed'), {
    setupBeforeProbe: d => {
      // 用普通文件占住 workDir/signer-cache 路径，使 writeStampCache 的 mkdir 必败抛 SIGNER_INIT_CACHE_WRITE
      const blocker = path.join(d, 'hub-data', 'company-model-proxy', 'signer-cache');
      fs.mkdirSync(path.dirname(blocker), { recursive: true });
      fs.writeFileSync(blocker, 'file-blocking-dir');
      return createBaseInstall(d, 'CA-cache-write-fail');
    },
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-cachefail'));
    },
  });
  assert.equal(stampWriteFailed.ok, false);
  assert.equal(stampWriteFailed.code, 'SIGNER_INIT_CACHE_WRITE');
  assert.equal(fs.existsSync(path.join(stampWriteFailed.workDir, 'native-runtime', '1.2616.02')), false, '写版本戳失败后清空 native-runtime');
  assert.equal(fs.existsSync(path.join(stampWriteFailed.workDir, 'archived-suites', '1.2616.02')), false, '写版本戳失败绝不归档');
});

test('Case 1B / Case 3 / Case 4：诊断精确区分原因，安全边界不放宽，用户提示与一键反馈脱敏明细均准确', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-3180-diag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Case 1B 变体：安装根有旧 pair，同时当前版本 versions\1.2616.02\temp\codeagent\signer-new 里是认不出的非签名文件 → 判 renamed-files（不被旧 pair 掩盖成 pair-present）
  const case1bRenamed = await runScenarioOnCode(REPO_ROOT, path.join(root, '1b-renamed'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-1B-renamed');
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-old'));
      putPair(path.join(inst.home, 'temp', 'codeagent', 'signer-x64-win32-new'), 'snap_unknown.dll', 'helper.node', NON_SIGNER_DLL);
      return inst;
    },
  });
  assert.equal(case1bRenamed.ok, false);
  assert.equal(case1bRenamed.nativeMiss?.verdict, 'renamed-files');
  assert.equal(case1bRenamed.nativeMiss?.signerDirs?.[0]?.where, 'version-temp', '优先展示当前版本自己的运行库目录');
  assert.match(case1bRenamed.summary, /运行库 renamed-files，重试 renamed-files，位置 version-temp\(helper\.node\+snap_unknown\.dll\)/);

  // Case 3：当前版本 temp\codeagent 有 2 套摘要不同的运行库 → 不放宽，判 multiple-pairs，提示用户关 CodeAgent 清该目录重试
  const case3 = await runScenarioOnCode(REPO_ROOT, path.join(root, 'case3-multi'), {
    setupBeforeProbe: d => {
      const inst = createBaseInstall(d, 'CA-3');
      putPair(path.join(inst.home, 'temp', 'codeagent', 'signer-x64-win32-first'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_A);
      putPair(path.join(inst.home, 'temp', 'codeagent', 'signer-x64-win32-second'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_B);
      return inst;
    },
  });
  assert.equal(case3.ok, false);
  assert.equal(case3.nativeMiss?.verdict, 'multiple-pairs');
  assert.match(case3.message, /同时存在多套内容不一致的签名运行库，HUB-H 无法确认哪一套有效，已拒绝混用/);
  assert.match(case3.message, /删空该版本目录下的 temp\\codeagent 文件夹/);
  assert.match(case3.summary, /运行库 multiple-pairs，重试 multiple-pairs/);

  // Case 4：安装根目录本身是目录联接（Junction）→ 不放宽，判 junction-blocked，提示安装在普通真实目录
  const case4 = await runScenarioOnCode(REPO_ROOT, path.join(root, 'case4-junction'), {
    setupBeforeProbe: d => {
      const realInst = createBaseInstall(d, 'CA-4-real');
      putPair(path.join(realInst.home, 'temp', 'codeagent', 'signer-x64-win32-1261602'));
      const junctionDir = path.join(d, 'CA-4-link');
      fs.symlinkSync(realInst.dir, junctionDir, 'junction');
      return {
        dir: junctionDir,
        home: path.join(junctionDir, 'versions', realInst.version),
        cli: path.join(junctionDir, 'versions', realInst.version, 'bin', 'codeagentcli.exe'),
        version: realInst.version,
      };
    },
  });
  assert.equal(case4.ok, false);
  assert.equal(case4.nativeMiss?.verdict, 'junction-blocked');
  assert.equal(case4.nativeMiss?.junctionWhere, 'install-root');
  assert.match(case4.message, /经过了目录联接（Junction）或符号链接，HUB-H 按安全边界不会跨链接读取签名组件/);
  assert.match(case4.message, /直接安装在普通本地目录/);
  assert.match(case4.summary, /运行库 junction-blocked，重试 junction-blocked，联接 install-root/);

  // 平铺旧布局（1.2615）兼容回归：安装根 temp\codeagent 有 2 套以上历史残留时，仍判 pair-present（不误判为 multiple-pairs，不指引不存在的 versions\ 目录）
  const { describeNativeRuntimeMiss } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/native-signer.mjs')).href);
  const { signerInitFailureMessage } = await import(pathToFileURL(path.join(REPO_ROOT, 'core/company-proxy/upstream-profile.mjs')).href);
  const flatDir = path.join(root, 'CA-flat-12615');
  fs.mkdirSync(path.join(flatDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(flatDir, 'bin', 'codeagentcli.exe'), 'MZ-flat');
  putPair(path.join(flatDir, 'temp', 'codeagent', 'signer-x64-win32-old1'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_A);
  putPair(path.join(flatDir, 'temp', 'codeagent', 'signer-x64-win32-old2'), 'libsnap_engine.dll', 'koffi.node', VALID_DLL_B);
  const flatMiss = await describeNativeRuntimeMiss({ codeagentDir: flatDir });
  assert.equal(flatMiss.verdict, 'pair-present', '平铺旧布局有多套残留时仍保持 pair-present');
  const flatMsg = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', {
    version: '1.2615.02.05',
    report: { nativeMiss: flatMiss, nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: flatMiss.verdict } },
  });
  assert.doesNotMatch(flatMsg, /versions\\/, '平铺旧布局提示绝不引用不存在的 versions 目录');
  assert.match(flatMsg, /签名信息已取得，但未能保留 CodeAgent 的签名运行库/);
});

test('一键反馈 nativeMiss 脱敏门禁：带位置类别与库文件名，绝不带出目录名、路径、用户名、工号，且不触发 publicLeakCheck', () => {
  const { signerFailureSummary } = require('../core/signer-failure-summary');
  const { createHubFeedbackService } = require('../main/hub-feedback-service');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-3180-fb-'));
  try {
    fs.mkdirSync(path.join(dir, 'logs'));
    fs.mkdirSync(path.join(dir, 'diagnostics'));
    const now = Date.parse('2026-12-25T10:00:00Z');
    const probe = {
      error: 'SIGNER_NATIVE_FILES_MISSING',
      nativeMiss: {
        verdict: 'stale-install-pair',
        signerDirs: [
          {
            where: 'install-temp',
            name: 'signer-x64-win32-z00123456-secret',
            files: ['snap_core.dll', 'z00123456.dll', 'C:\\Users\\alice\\evil.dll'],
          },
          {
            where: 'C:\\Users\\alice\\custom',
            name: 'private-folder',
            files: ['private-config.json'],
          },
        ],
        loaded: [
          { where: 'install', dir: 'z00123456-dir', name: 'ffi-bridge.node' },
          { where: 'D:\\secret', dir: 'secret', name: 'lwx654321.node' },
        ],
      },
      nativeRetry: {
        ok: false,
        error: 'SIGNER_NATIVE_FILES_MISSING',
        missVerdict: 'stale-install-pair',
      },
    };
    const logLine = `${new Date(now - 60_000).toISOString()} upstream not ready: SIGNER_NATIVE_FILES_MISSING first-init=${JSON.stringify({ ran: true, probe })}\n`;
    fs.writeFileSync(path.join(dir, 'diagnostics', 'company-model-proxy.log'), logLine, 'utf8');

    const summary = signerFailureSummary({ dataDir: dir, now });
    assert.ok(summary.length <= 120, `summary too long (${summary.length}): ${summary}`);
    assert.ok(summary.includes('运行库 stale-install-pair'), summary);
    assert.ok(summary.includes('install-temp(snap_core.dll+其他库+其他文件)'), summary);

    const service = createHubFeedbackService({
      info: () => ({ productName: 'AI HUB-H', version: '5.6.402', codeagentVersion: '1.2616.02' }),
      logsDir: path.join(dir, 'logs'),
      now: () => now,
    });
    const issue = service.previewIssue({ title: '公司模型初始化失败', description: '升级后报未能保留签名运行库' });
    assert.deepEqual(issue.risks, [], `publicLeakCheck risks: ${JSON.stringify(issue.risks)}\n${issue.body}`);
    for (const forbidden of ['z00123456', 'lwx654321', 'alice', 'evil.dll', 'private-folder', 'private-config', 'signer-x64', 'D:\\secret']) {
      assert.ok(!summary.includes(forbidden) && !issue.body.includes(forbidden), `leaked ${forbidden}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 真实原生库映射实测：进程内真实 dlopen 加载 .node 与伴随 .dll 后，父目录改名移出 runtimeDir 成功', { skip: process.platform !== 'win32' }, t => {
  const nm = path.join(REPO_ROOT, 'node_modules');
  const candidates = [
    [path.join(nm, '@img', 'sharp-win32-x64', 'lib'), path.join(nm, '@img', 'sharp-libvips-win32-x64', 'lib')],
    [path.join(nm, 'node-pty', 'build', 'Release')],
    [path.join(nm, 'better-sqlite3', 'build', 'Release')],
  ];
  const dirs = candidates.find(group => fs.existsSync(group[0]) && fs.readdirSync(group[0]).some(f => f.endsWith('.node')));
  if (!dirs) {
    t.skip('当前 node_modules 无可加载的 win32 原生 .node 模块');
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-win-dlopen-rename-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 在独立无窗子进程中真实调用 process.dlopen（底层 LoadLibraryExW），执行与 discardUnverifiedInstallTempCache 完全一致的异步 rename + rm
  const childScript = `
    const fs = require('node:fs');
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    (async () => {
      const root = process.argv[1];
      const srcDirs = JSON.parse(process.argv[2]);
      const runtimeDir = path.join(root, 'native-runtime', '1.2616.02');
      fs.mkdirSync(runtimeDir, { recursive: true });
      const copied = [];
      for (const d of srcDirs) {
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
          const full = path.join(d, f);
          if (fs.statSync(full).isFile() && /\\.(dll|node)$/i.test(f)) {
            const dest = f.endsWith('.node') ? 'koffi.node' : f;
            fs.copyFileSync(full, path.join(runtimeDir, dest));
            copied.push(dest);
          }
        }
      }
      process.env.PATH = runtimeDir + path.delimiter + (process.env.PATH || '');
      const mod = { exports: {} };
      process.dlopen(mod, path.join(runtimeDir, 'koffi.node'));

      // 确认二进制确实已被 Windows 映射锁定（直接 unlink 必报 EPERM）
      let directUnlinkCode = 'unlinked';
      try { fs.unlinkSync(path.join(runtimeDir, 'koffi.node')); } catch (e) { directUnlinkCode = e.code || 'ERR'; }

      // 执行与 upstream-profile.mjs discardUnverifiedInstallTempCache 逐行一致的改名移出 + 删除兜底
      const rejectedDir = runtimeDir + '.rejected-' + Date.now() + '-' + require('node:crypto').randomBytes(4).toString('hex');
      let renameOk = false, renameErr = null;
      let targetToRemove = runtimeDir;
      try {
        await fsp.rename(runtimeDir, rejectedDir);
        renameOk = true;
        targetToRemove = rejectedDir;
      } catch (e) {
        renameErr = e.code + ': ' + e.message;
      }
      await fsp.rm(targetToRemove, { recursive: true, force: true }).catch(() => {});

      process.stdout.write(JSON.stringify({
        copied,
        exportCount: Object.keys(mod.exports).length,
        directUnlinkCode,
        renameOk,
        renameErr,
        rejectedDir,
        runtimeDirExistsAfterCleanup: fs.existsSync(runtimeDir),
        rejectedDirExistsWhileMapped: fs.existsSync(rejectedDir),
      }));
    })().catch(err => { console.error(err); process.exit(1); });
  `;

  const workDir = path.join(root, 'hub-data', 'company-model-proxy');
  const out = execFileSync(process.execPath, ['-e', childScript, workDir, JSON.stringify(dirs)], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15_000,
  });
  const parsed = JSON.parse(out.trim());
  assert.ok(parsed.exportCount > 0, `原生模块已真实加载进进程: ${out}`);
  assert.equal(parsed.directUnlinkCode, 'EPERM', `确认文件已被 Windows 内核映射锁定: ${out}`);
  assert.equal(parsed.renameOk, true, `进程仍映射 DLL/.node 时父目录改名移出成功: ${out}`);
  assert.equal(parsed.runtimeDirExistsAfterCleanup, false, `原 runtimeDir 已不存在，下次启动必重新探测: ${out}`);
  // 子进程退出前因 DLL 映射未删掉的 .rejected-* 目录在子进程退出后仍留在磁盘（旧代码不会再清，每次启动多留一份）
  assert.equal(fs.existsSync(parsed.rejectedDir), true, '子进程退出后遗留 .rejected-* 目录在磁盘上');
});

test('下次探测开始前清理旧 .rejected-* 残留目录：只清 native-runtime 当前层匹配格式真目录，不跟随链接、删不掉跳过不报错', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-prune-rejected-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scenarioDir = path.join(root, 'next-probe');
  const nativeRuntimeRoot = path.join(scenarioDir, 'hub-data', 'company-model-proxy', 'native-runtime');
  fs.mkdirSync(nativeRuntimeRoot, { recursive: true });

  // 1) 上次进程退出遗留的标准格式 .rejected-* 真目录（应在下次探测开始前被清掉；旧代码 8918b1105 在此必败）
  const staleRejected = path.join(nativeRuntimeRoot, '1.2616.02.rejected-1798196852072-a1b2c3d4');
  putPair(staleRejected);

  // 2) 同名格式的目录联接（Junction 指向外部目录）→ 绝不跟随、外部文件必须完好保留
  const outsideTarget = path.join(root, 'outside-protected');
  fs.mkdirSync(outsideTarget, { recursive: true });
  fs.writeFileSync(path.join(outsideTarget, 'must-survive.txt'), 'keep');
  const junctionRejected = path.join(nativeRuntimeRoot, '1.2616.02.rejected-1798196852073-deadbeef');
  fs.symlinkSync(outsideTarget, junctionRejected, 'junction');

  // 3) 正常其他版本目录与非匹配前缀目录 → 绝不误删
  const activeOldVer = path.join(nativeRuntimeRoot, '1.2616.01');
  putPair(activeOldVer);
  const wrongPrefixDir = path.join(nativeRuntimeRoot, 'custom.rejected-1798196852074-a1b2c3d4');
  fs.mkdirSync(wrongPrefixDir, { recursive: true });
  fs.writeFileSync(path.join(wrongPrefixDir, 'keep.txt'), 'keep');

  // 4) 仍被其他进程独占锁住删不掉的 .rejected-* 目录 → 跳过不报错、不阻塞本次探测成功
  const lockedRejected = path.join(nativeRuntimeRoot, '1.2616.02.rejected-1798196852075-cafebabe');
  putPair(lockedRejected);
  const lockedFd = fs.openSync(path.join(lockedRejected, 'koffi.node'), 'r+');
  t.after(() => { try { fs.closeSync(lockedFd); } catch {} });

  const nextRun = await runScenarioOnCode(REPO_ROOT, scenarioDir, {
    setupBeforeProbe: d => createBaseInstall(d, 'CA-next'),
    onCliRun: inst => {
      putPair(path.join(inst.dir, 'temp', 'codeagent', 'signer-x64-win32-b07ce00-fresh'));
    },
  });

  assert.equal(nextRun.ok, true, `存在锁住的旧 .rejected-* 时仍不报错正常完成探测: ${JSON.stringify(nextRun)}`);
  assert.equal(fs.existsSync(staleRejected), false, '上次遗留的旧 .rejected-* 真目录已被清理');
  assert.equal(fs.existsSync(path.join(outsideTarget, 'must-survive.txt')), true, '目录联接未跟随，外部文件完好');
  assert.equal(fs.existsSync(path.join(activeOldVer, 'libsnap_engine.dll')), true, '正常版本运行库目录未受影响');
  assert.equal(fs.existsSync(path.join(wrongPrefixDir, 'keep.txt')), true, '非版本号前缀目录未误删');
});
