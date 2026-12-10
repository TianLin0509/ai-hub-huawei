'use strict';
// 启动中心回归批跑（2026-12-09 测试线 m2）：把引用启动中心的 e2e（grep "new-session-menu" tests/e2e-*.js）逐个跑一遍，
// 每个独立进程、隐藏窗口、限时，汇总成一份小 JSON（每项只留退出码、耗时和最后几行报错），便于在绿区对比 F1 分支与改动前的 main。
// 用法：node tests/e2e-launch-regression-batch.js --out <汇总.json> [--timeout-min 6] [--only a.js,b.js] [--skip a.js]
//   各 e2e 的产物写到 <汇总目录>/artifacts/<文件名>/（经 HUB_E2E_ARTIFACT_DIR）。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const argOf = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ''; };
const outFile = path.resolve(argOf('--out') || 'artifacts/20261209-launch-regression.json');
const timeoutMs = Number(argOf('--timeout-min') || 6) * 60000;
const only = new Set((argOf('--only') || '').split(',').filter(Boolean));
const skip = new Set((argOf('--skip') || '').split(',').filter(Boolean));
const testsDir = __dirname;

function targets() {
  return fs.readdirSync(testsDir)
    .filter(f => /^e2e-.*\.js$/.test(f) && f !== path.basename(__filename))
    .filter(f => fs.readFileSync(path.join(testsDir, f), 'utf8').includes('new-session-menu'))
    .filter(f => (!only.size || only.has(f)) && !skip.has(f))
    .sort();
}

function runOne(file) {
  return new Promise(resolve => {
    const art = path.join(path.dirname(outFile), 'artifacts', file.replace(/\.js$/, ''));
    fs.mkdirSync(art, { recursive: true });
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(testsDir, file)], {
      cwd: path.dirname(testsDir), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HUB_E2E_ARTIFACT_DIR: art },
    });
    let text = '';
    const keep = chunk => { text = (text + chunk).slice(-20000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // 结束整棵进程树（e2e 自己起的隔离 Hub 也在里面），只动本次起的子进程。
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(art, 'console-tail.txt'), text);
      const lines = text.split(/\r?\n/).filter(l => l.trim());
      const errLines = lines.filter(l => /Error|错误|失败|Timeout|超时|✗|not ok|assert/i.test(l)).slice(-4);
      resolve({ file, code, timedOut, ms: Date.now() - started, ok: code === 0 && !timedOut,
        tail: (errLines.length ? errLines : lines.slice(-3)).join(' | ').slice(0, 360) });
    });
  });
}

(async () => {
  const list = targets();
  const results = [];
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  for (const file of list) {
    const r = await runOne(file);
    results.push(r);
    console.log(`${r.ok ? 'PASS' : r.timedOut ? 'TIMEOUT' : 'FAIL'} ${file} ${Math.round(r.ms / 1000)}s`);
    fs.writeFileSync(outFile, JSON.stringify({ partial: true, results }, null, 1));
  }
  const summary = { total: results.length, pass: results.filter(r => r.ok).length, fail: results.filter(r => !r.ok).length, results };
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 1));
  // --matrix <路径>：另写一份绿区派单（green_agent summary）认的矩阵格式（*summary*.json），失败项带报错尾巴。
  const matrix = argOf('--matrix');
  if (matrix) fs.writeFileSync(path.resolve(matrix), JSON.stringify({ status: summary.fail ? 'fail' : 'pass', n_pass: summary.pass, n_fail: summary.fail,
    elapsed_s: Math.round(results.reduce((a, r) => a + r.ms, 0) / 1000),
    files: results.map(r => ({ file: r.file, status: r.ok ? 'pass' : (r.timedOut ? 'timeout' : 'fail'), elapsed_s: Math.round(r.ms / 1000), tail: r.ok ? '' : r.tail })) }));
  // 最后一行给远端派单取摘要：失败项带 160 字报错尾巴，通过项只留文件名。
  console.log(JSON.stringify({ total: summary.total, pass: summary.pass, fail: summary.fail,
    passed: results.filter(r => r.ok).map(r => r.file.replace(/^e2e-|\.js$/g, '')),
    failed: results.filter(r => !r.ok).map(r => ({ f: r.file.replace(/^e2e-|\.js$/g, ''), t: r.timedOut ? 'TIMEOUT' : r.code, e: r.tail.slice(0, 160) })) }));
})();
