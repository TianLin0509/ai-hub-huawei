'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Exercise the actual wrapper process with a tiny install and a driver that only writes reports.
// Use a private temp directory for its lock, stage and driver roots.
function run(t, outcomes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const install = path.join(dir, 'install'), out = path.join(dir, 'result.json');
  const tests = path.join(dir, 'tree', 'tests');
  fs.mkdirSync(path.join(tests, 'helpers'), { recursive: true });
  for (const f of ['e2e-isolated-hub.js', 'helpers/pid-tree.js']) {
    fs.copyFileSync(path.join(__dirname, f), path.join(tests, f));
  }
  // No browser is started. Avoid probing unrelated listeners on the test machine.
  fs.writeFileSync(path.join(tests, 'helpers', 'port-guard.js'), 'exports.pickPort = port => ({ port });');
  if (outcomes) {
    fs.mkdirSync(path.join(install, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(path.join(install, 'stub.exe'), '');
  }
  fs.writeFileSync(path.join(tests, 'driver.js'), String.raw`
    const fs = require('fs'), path = require('path');
    const file = process.argv[process.argv.indexOf('--root-file') + 1];
    const i = Number(path.basename(file).match(/driver-root-(\d+)/)[1]);
    const outcome = process.argv.at(-1)[i];
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'hubsess-'));
    fs.mkdirSync(path.join(root, 'out')); fs.writeFileSync(file, root);
    const rep = { passed: outcome === 'P' || outcome === 'S' || outcome === 'E', checks: [] };
    if (outcome === 'S') Object.assign(rep, { samples: [], summary: { flow: { ok: 1, n: 2 } } });
    fs.writeFileSync(path.join(root, 'out', 'report.json'), JSON.stringify(rep));
    if (outcome === 'E') process.exitCode = 1;
  `);
  const args = [];
  if (process.platform !== 'win32') {
    const shim = path.join(dir, 'copy.cjs');
    fs.writeFileSync(shim, "const cp = require('child_process'), orig = cp.spawnSync;\n" +
      "cp.spawnSync = (cmd, args, opts) => cmd === 'robocopy' ? " +
      "(require('fs').cpSync(args[0], args[1], {recursive:true}), {status:1}) : orig(cmd, args, opts);");
    args.push('--require', shim);
  }
  const env = { TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const r = spawnSync(process.execPath, [...args, path.join(tests, 'e2e-isolated-hub.js'),
    '--variant', 'member', '--install', install, '--exe-name', 'stub.exe', '--driver', 'tests/driver.js',
    '--driver-args', outcomes, '--repeat', String(outcomes.length), '--out', out],
    { cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.ifError(r.error);
  assert.ok(r.stdout.trim(), r.stderr);
  return { status: r.status, compact: JSON.parse(r.stdout.trim()), report: JSON.parse(fs.readFileSync(out, 'utf8')) };
}

for (const [name, outcomes, passed, status] of [
  ['all runs pass', 'PP', '2/2', 0],
  ['driver reports failure despite exit 0', 'F', '0/1', 1],
  ['middle run fails and final run still executes', 'PFP', '2/3', 1],
  ['failed sample overrides driver verdict', 'S', '0/1', 1],
  ['driver exits abnormally after writing success', 'E', '0/1', 1],
  ['wrapper cannot find the installation', '', null, 1],
]) {
  test('isolated hub exit code: ' + name, t => {
    const r = run(t, outcomes);
    assert.equal(r.status, status);
    assert.equal(r.compact.passed, passed);
    for (const result of [r.report, r.compact]) {
      assert.equal(result.ok, status === 0);
      assert.equal(result.wrapperOk, !!outcomes);
      assert.deepEqual(result.runs.map(x => x.passed), [...outcomes].map(c => c === 'P'));
      if (!outcomes) assert.match(result.error, /installed Hub not found/);
    }
    if (outcomes) assert.equal(r.report.summary.passed + '/' + r.report.summary.runs, passed);
  });
}
