'use strict';
// 独立数据目录的 Electron 界面验收，子进程串行跑。只汇总步骤、计数和失败位置。
const fs = require('node:fs'), path = require('node:path'), {spawnSync} = require('node:child_process');
const steps = [
  ['--test','--test-concurrency=1','tests/unit-no-raw-dialogs.test.js','tests/unit-decision-close.test.js','tests/unit-decision-failure.test.js','tests/unit-boot-storage-failure.test.js','tests/unit-rt-visible-recovery.test.js'],
  ['tests/e2e-hub-decision-cdp.js'],
  ['tests/e2e-roundtable-native-cdp.js'],
];
if (fs.existsSync(path.join(__dirname, 'e2e-hub-c-nav.js'))) {
  steps[0].push('tests/unit-hub-c-default-zoom.test.js');
  steps.push(['tests/e2e-hub-c-roundtable.js'],['tests/e2e-hub-c-nav.js']);
}
let passed=0;
for (const step of steps) {
  const r = spawnSync(process.execPath, step, {
    cwd:path.join(__dirname,'..'), encoding:'utf8', windowsHide:true, maxBuffer:8*1024*1024,
  });
  const lines = (r.stdout || '').split(/\r?\n/);
  const info = lines.filter(l=>/^(PASS |READY |START zoom |ℹ (pass|fail)|# (pass|fail)|✖ |\{"ok")/.test(l));
  console.log(step[0], r.status, info.map(l=>l.slice(0,175)).join(' ').slice(0,550));
  if (r.status === 0 && !r.error) ++passed;
  else console.error((r.error?.message || r.stderr || r.stdout || r.signal || 'no exit code').slice(-430));
}
console.log('Electron checks', passed, '/', steps.length);
if(passed !== steps.length) process.exitCode=1;
