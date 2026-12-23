'use strict';
// 内源 #3061（2026-12-23）：CodeAgent 更新后公司模型反代报「未能保留签名运行库」，回退 1.2616.01 正常。
// 新版 CodeAgent 换了签名运行库的位置或文件名时，HUB-H 要说清看到了什么、给「先用上一版 CodeAgent」的办法，不再只报反代失败；
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const signer = () => import('../core/company-proxy/native-signer.mjs');
const profile = () => import('../core/company-proxy/upstream-profile.mjs');

function install(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-signer-miss-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'CodeAgentCLI');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'codeagentcli.exe'), 'x');
  const probeTemp = path.join(root, 'probe-temp');
  fs.mkdirSync(probeTemp, { recursive: true });
  const put = (rel, files) => { const d = path.join(dir, rel); fs.mkdirSync(d, { recursive: true }); for (const f of files) fs.writeFileSync(path.join(d, f), 'x'); };
  return { dir, probeTemp, put };
}

test('新版换了文件名：判为 renamed-files，列出目录名和文件名', async t => {
  const { describeNativeRuntimeMiss } = await signer();
  const f = install(t);
  f.put('temp/codeagent/signer-x64-win32-d00f000-1a3', ['snap_core.dll', 'ffi-bridge.node']);
  const r = await describeNativeRuntimeMiss({ codeagentDir: f.dir, tempDir: f.probeTemp });
  assert.equal(r.verdict, 'renamed-files');
  assert.deepEqual(r.signerDirs.map(d => [d.where, d.name, d.files.sort()]), [['install-temp', 'signer-x64-win32-d00f000-1a3', ['ffi-bridge.node', 'snap_core.dll']]]);
});

test('哪里都没有签名运行库目录：判为 no-signer-dir', async t => {
  const { describeNativeRuntimeMiss } = await signer();
  const f = install(t);
  f.put('temp/codeagent/dpapi-x64-win32-b07ce00-1', ['dpapi.node']);
  const r = await describeNativeRuntimeMiss({ codeagentDir: f.dir, tempDir: f.probeTemp });
  assert.equal(r.verdict, 'no-signer-dir');
  assert.deepEqual(r.signerDirs, []);
});

test('完整的一对其实在（只是时机不对）：判为 pair-present', async t => {
  const { describeNativeRuntimeMiss } = await signer();
  const f = install(t);
  f.put('temp/codeagent/signer-x64-win32-c12d000-1a2', ['libsnap_engine.dll', 'koffi.node']);
  assert.equal((await describeNativeRuntimeMiss({ codeagentDir: f.dir, tempDir: f.probeTemp })).verdict, 'pair-present');
});

test('提示：换了位置或文件名时说清原因，给「先回退到上一版 CodeAgent」，不再只让重启模型通道', async t => {
  const { signerInitFailureMessage } = await profile();
  const renamed = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', { version: '1.2617.01',
    report: { nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'renamed-files' }, nativeMiss: { verdict: 'renamed-files', signerDirs: [{ where: 'install-temp', name: 'signer-x64-win32-d00f000-1a3', files: ['snap_core.dll', 'ffi-bridge.node'] }] } } });
  assert.match(renamed, /HUB-H 没能使用 CodeAgent 1\.2617\.01 的签名运行库/);
  assert.match(renamed, /signer-x64-win32-d00f000-1a3（snap_core\.dll、ffi-bridge\.node）/);
  assert.match(renamed, /如果刚升级过 CodeAgent，可以先回退到升级前的版本；没升级过，请点「一键反馈」/);
  assert.match(renamed, /可能是新版 CodeAgent/);
  assert.doesNotMatch(renamed, /会恢复|通常是/, '根因没定：不做保证');
  assert.match(renamed, /只重启模型通道多半解决不了/);
  const none = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', { version: '1.2617.01', report: { nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'no-signer-dir' }, nativeMiss: { verdict: 'no-signer-dir', signerDirs: [] } } });
  assert.match(none, /都没找到签名运行库目录/);
  assert.match(none, /回退到升级前的版本/);
});

test('提示：完整的一对在、没有诊断信息、或只看到一次时，沿用原来的提示（重启模型通道）', async t => {
  const { signerInitFailureMessage } = await profile();
  for (const report of [{ nativeMiss: { verdict: 'pair-present', signerDirs: [] } }, {},
    // 只看到一次（没重试、或重试时运行库在）：可能是 CLI 退出太快的瞬时失败，不叫用户回退
    { nativeMiss: { verdict: 'no-signer-dir', signerDirs: [] } },
    { nativeMiss: { verdict: 'no-signer-dir', signerDirs: [] }, nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'pair-present' } },
    // 两次都没目录、但有一次是等到超时（运行库可能还没解出来）：不叫用户回退
    { stoppedBy: 'timeout', nativeMiss: { verdict: 'no-signer-dir', signerDirs: [] }, nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'no-signer-dir', stoppedBy: 'exit' } }]) {
    const m = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', { version: '1.2616.01', report });
    assert.match(m, /签名信息已取得，但未能保留 CodeAgent 的签名运行库/);
    assert.doesNotMatch(m, /回退到升级前的版本/);
  }
});

test('提示：目录读不了（没有权限、安全软件隔离）单独说，不叫用户回退 CodeAgent', async t => {
  const { signerInitFailureMessage } = await profile();
  const m = signerInitFailureMessage('SIGNER_NATIVE_FILES_MISSING', { version: '1.2617.01',
    report: { nativeRetry: { ok: false, error: 'SIGNER_NATIVE_FILES_MISSING', missVerdict: 'unreadable' }, nativeMiss: { verdict: 'unreadable', unreadable: ['install-temp'], signerDirs: [] } } });
  assert.match(m, /读不了（没有读取权限，或被安全软件拦截、隔离）/);
  assert.match(m, /检查安全软件/);
  assert.doesNotMatch(m, /回退/);
});

for (const code of ['EACCES', 'EPERM']) {
  test(`读不了的目录不算「没有」：读目录报 ${code} 判为 unreadable（Windows 上也真跑）`, async t => {
    const { describeNativeRuntimeMiss } = await signer();
    const f = install(t);
    f.put('temp/codeagent/dpapi-x64-win32-b07ce00-1', ['dpapi.node']);
    const real = require('node:fs/promises').readdir;
    const denied = async (dir, ...rest) => {
      if (path.resolve(dir) === path.resolve(f.dir, 'temp', 'codeagent')) throw Object.assign(new Error(code), { code });
      return real(dir, ...rest);
    };
    const r = await describeNativeRuntimeMiss({ codeagentDir: f.dir, tempDir: f.probeTemp, readdirFn: denied });
    assert.equal(r.verdict, 'unreadable');
    assert.deepEqual(r.unreadable, ['install-temp']);
    // 别的错误（目录不存在）照旧算「没有」
    const missing = await describeNativeRuntimeMiss({ codeagentDir: path.join(f.dir, 'nope'), tempDir: f.probeTemp, readdirFn: real });
    assert.equal(missing.verdict, 'no-signer-dir');
  });
}
