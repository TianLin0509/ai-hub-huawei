'use strict';
// One command: ship a commit of this repo to the remote test PC, run tests/e2e-isolated-hub.js there against an
// isolated copy of the installed Hub, and bring back the compact result plus the full JSON report (text only).
//
//   node scripts/e2e-isolated-remote.js --ref <commit> [--label smoke-main] [--variant public|member]
//        [--driver tests/e2e-company-sess-stress-real.js] [--driver-args "--case flow --kind codeagent"] [--repeat 5]
//        [--timeout-min 60] [--out-dir artifacts/e2e-isolated] [--no-fetch] [--with-claude]
//   --with-claude: copy the Claude Code the remote PC's Hub installed into the stage and hand it to the driver
//   --with-dsh: same for the DSH component (and the Hub-managed node it runs on, when present); both can be combined
//   node scripts/e2e-isolated-remote.js --ref <commit> --probe-route        (company proxy line / installed CLIs only)
//
// Transport is the local remote-run tooling, given by environment variables (nothing machine-specific is stored here):
//   E2E_GREEN_RUN     path of green_run.py (ships a git snapshot incrementally and runs one command, waits, returns summary)
//   E2E_REMOTE_ENTRY  path of remote_entry.py (used once to read the report file back as text)
//   E2E_PYTHON        python executable (default: python)
// Results stay as text: the remote side prints one compact JSON line; the full report (2-35 KB) is read back once.
const fs = require('fs'), path = require('path');
const { spawnSync } = require('child_process');

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes(name);
const REPO = path.resolve(arg('--repo', path.join(__dirname, '..')));
const REF = arg('--ref');
const LABEL = (arg('--label', flag('--probe-route') ? 'probe-route' : 'run')).replace(/[^\w.-]/g, '_');
const PY = process.env.E2E_PYTHON || 'python';
const GREEN_RUN = process.env.E2E_GREEN_RUN, REMOTE_ENTRY = process.env.E2E_REMOTE_ENTRY;
const OUT_DIR = path.resolve(arg('--out-dir', path.join(REPO, 'artifacts', 'e2e-isolated')));
const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');

function die(msg) { console.error(msg); process.exit(2); }
if (!REF) die('--ref <commit> is required');
if (!GREEN_RUN || !fs.existsSync(GREEN_RUN)) die('set E2E_GREEN_RUN to the green_run.py path');
const sha = spawnSync('git', ['-C', REPO, 'rev-parse', '--verify', REF + '^{commit}'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(sha)) die('unknown commit: ' + REF);

const pass = [];
for (const k of ['--variant', '--driver', '--driver-args', '--repeat', '--port', '--install', '--keep-shots', '--run-timeout-min']) {
  const v = arg(k); if (v == null) continue;
  // no quotes may reach the remote command line: values with spaces travel base64-encoded
  if (k === '--driver-args') pass.push('--driver-args-b64', Buffer.from(v, 'utf8').toString('base64'));
  else if (/\s|"/.test(v)) die(`${k} must not contain spaces or quotes`);
  else pass.push(k, v);
}
if (flag('--probe-route')) pass.push('--probe-route');
if (flag('--with-claude')) pass.push('--with-claude');
if (flag('--with-dsh')) pass.push('--with-dsh');
// The remote side runs a plain Node from the shipped tree; no npm install is needed (the driver borrows ws from the
// copied program), so a lockfile change can never block a run.
const REMOTE_NODE = arg('--remote-node', '%USERPROFILE%\\green-work\\node-v24.14.0-win-x64\\node.exe');
if (/\s|"/.test(REMOTE_NODE)) die('--remote-node must not contain spaces or quotes');
const remoteCmd = `${REMOTE_NODE} tests/e2e-isolated-hub.js --out {run}\\e2e-isolated-report.json ${pass.join(' ')}`.trim();
const runArgs = [GREEN_RUN, '--repo', REPO, '--tree-key', arg('--tree-key', 'aihubh-member'), '--ref', sha,
  '--cmd', remoteCmd, '--cores', '4', '--timeout-min', arg('--timeout-min', '60'), '--label', 'e2e-isolated ' + LABEL, '--max-summary', '6000',
  // 绿区排队常超过 green_run 默认的 120 分钟：允许按需放宽
  ...(arg('--queue-timeout-min') ? ['--queue-timeout-min', String(Number(arg('--queue-timeout-min')) || 120)] : [])];
console.error(`[e2e-isolated] ${sha.slice(0, 9)} -> remote: ${remoteCmd}`);
const t0 = Date.now();
const r = spawnSync(PY, runArgs, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
const lines = String(r.stdout || '').trim().split(/\r?\n/);
let ship = null; try { ship = JSON.parse(lines[lines.length - 1]); } catch { /* reported below */ }
if (!ship) die('green_run gave no JSON: ' + String(r.stdout || r.stderr || '').slice(-800));

// the compact line printed by tests/e2e-isolated-hub.js is the last JSON object in the remote output tail
const text = JSON.stringify(ship);
const tail = String((ship.summary && (ship.summary.tail || '')) || '');
let compact = null;
for (const line of tail.split(/\r?\n/).reverse()) { const t = line.trim(); if (t.startsWith('{"tool":"e2e-isolated-hub"')) { try { compact = JSON.parse(t); break; } catch { /* keep looking */ } } }

let full = null;
if (compact && compact.out && !flag('--no-fetch') && REMOTE_ENTRY) {
  const q = compact.out.replace(/'/g, "''");
  const f = spawnSync(PY, [REMOTE_ENTRY, 'run', `Get-Content -Raw -Encoding UTF8 -LiteralPath '${q}'`, '--ps', '--to', arg('--to', 'green')],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  const last = String(f.stdout || '').trim().split(/\r?\n/).pop();
  try { const res = JSON.parse(last); full = JSON.parse(String(res.result && res.result.output || '').trim()); } catch { full = null; }
}
fs.mkdirSync(OUT_DIR, { recursive: true });
const base = path.join(OUT_DIR, `${day}-${LABEL}-${sha.slice(0, 9)}`);
fs.writeFileSync(base + '-ship.json', text);
if (full) fs.writeFileSync(base + '-report.json', JSON.stringify(full, null, 1));
const result = { sha, label: LABEL, ok: !!(compact && compact.ok), compact, fullReport: full ? base + '-report.json' : null,
  ship: base + '-ship.json', minutes: Math.round((Date.now() - t0) / 6000) / 10 };
process.stdout.write(JSON.stringify(result) + '\n');
process.exitCode = result.ok ? 0 : 1;
