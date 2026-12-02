'use strict';
// Keep the explicit test selection outside cmd.exe's 8191-character command line.
// 测试文件自动发现（scripts/unit-test-files.js）；命令行额外给的文件也一起跑。
// 2026-11-24：发版预检里整套单测 4 并发跑，机器忙时每趟都有 1 条不同的计时类测试超时，连挡 4 趟班次。
// 首轮失败的测试文件，等首轮结束后逐个单独重跑一次；重跑仍失败才算失败（真回归每次都会挂）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const files = require('./unit-test-files').listUnitTests();
const root = path.resolve(__dirname, '..');
const extra = process.argv.slice(2);
const reporter = './scripts/unit-failed-files-reporter.js';   // 相对 cwd；Windows 绝对路径会被当成 URL 协议
const failedOut = path.join(os.tmpdir(), `unit-failed-files-${process.pid}.json`);
// 会议、待办时间按电脑时区显示（Issue #29）；单测默认固定在东八区，换到 UTC 的 CI 上结果也一样。专测别的时区的文件自己改 process.env.TZ。
const TEST_ENV = { ...process.env, TZ: process.env.TZ || 'Asia/Shanghai' };
const run = (args, concurrency) => spawnSync(process.execPath, [
  '--require', './core/fs-rename-retry-register.js', '--test', `--test-concurrency=${concurrency}`,
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${reporter}`, `--test-reporter-destination=${failedOut}`,
  ...args,
], { cwd: root, stdio: 'inherit', windowsHide: true, env: TEST_ENV });
const readFailed = () => { try { return JSON.parse(fs.readFileSync(failedOut, 'utf8')); } catch { return null; } };

// 2026-12-03：测试文件数到 790 个时，整串文件名约 3.2 万字符，超过 Windows 单条命令行上限（32767），子进程直接 ENAMETOOLONG 起不来。
// 超过约 2.4 万字符就分批跑（每批仍 4 并发），各批失败文件合并后再走下面的逐个重跑。
const MAX_ARGS_CHARS = 24000;
const batches = [];
for (const f of [...extra.filter(a => !a.startsWith('--')), ...files]) {
  const last = batches[batches.length - 1];
  if (!last || last.len + f.length + 1 > MAX_ARGS_CHARS) batches.push({ list: [f], len: f.length });
  else { last.list.push(f); last.len += f.length + 1; }
}
const extraOpts = extra.filter(a => a.startsWith('--'));
let code = 0;
let failed = [];
for (const [i, b] of batches.entries()) {
  if (batches.length > 1) console.log(`\n[run-unit-tests] 第 ${i + 1}/${batches.length} 批：${b.list.length} 个测试文件`);
  try { fs.unlinkSync(failedOut); } catch {}
  const result = run([...extraOpts, ...b.list], 4);
  if (result.error) console.error(result.error.message);
  const c = Number.isInteger(result.status) ? result.status : 1;
  if (c !== 0) {
    code = c;
    const f = readFailed();
    if (Array.isArray(f) && failed) failed.push(...f);
    else failed = null;   // 某批没留下失败清单（如进程没起来）：不走逐个重跑，按失败算
  }
}
if (code !== 0 && Array.isArray(failed) && failed.length > 0 && failed.length <= 5) {
  const opts = extra.filter(a => a.startsWith('--'));
  console.log(`\n[run-unit-tests] 首轮 ${failed.length} 个测试文件有失败，逐个单独重跑一次：`);
  const still = [];
  for (const f of failed) {
    const r = run([...opts, f], 1);
    const ok = r.status === 0;
    console.log(`[run-unit-tests] ${ok ? '重跑通过' : '重跑仍失败'}：${path.relative(root, f)}`);
    if (!ok) still.push(f);
  }
  code = still.length ? 1 : 0;
  if (!still.length) console.log('[run-unit-tests] 首轮失败项单独重跑全部通过，按负载导致的偶发失败处理。');
}
try { fs.unlinkSync(failedOut); } catch {}
process.exitCode = code;
