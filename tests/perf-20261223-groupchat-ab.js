'use strict';
// Group chat open timing, A/B on one tree and one machine in one sitting.
// node tests/perf-20261223-groupchat-ab.js [rounds=5]
// Each pair runs in its own child (tests/perf-20261223-groupchat-open.js, fresh isolated Hub):
// the baseline variant swaps in the product files kept under tests/fixtures/gcperf-ab-base,
// the candidate variant uses the files of this tree. Variants alternate (order flips every
// round), sizes rotate. A failed pair is recorded and the series continues. Timing only;
// the reading checks run in a separate job. The candidate files are restored at the end.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE = path.join(__dirname, 'fixtures', 'gcperf-ab-base');
// Product files changed by the candidate (renderer/groupchat-member-refresh.js is new; the
// baseline meeting-room.js does not load it, so it stays in place for both variants).
const FILES = ['main/ipc/cli-status-handlers.js', 'renderer/card-follow-scroll.js', 'renderer/groupchat-journal.js',
  'renderer/meeting-room.js', 'renderer/squad-ui.js'];
const rounds = Number(process.argv[2] || 5);
// GC_AB_TIERS="8,12" limits the sizes (default 4,8,12).
const SIZES = process.env.GC_AB_TIERS ? process.env.GC_AB_TIERS.split(',').map(Number) : [4, 8, 12];
// Machine CPU load (0-100) sampled before each pair, so a reader can judge how loaded the box was.
function cpuLoad() {
  try {
    const out = require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average'], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
    const n = Number(String(out).trim()); return Number.isFinite(n) ? n : null;
  } catch { return null; }
}
const outDir = process.env.GREEN_NODE_REPORT ? path.dirname(process.env.GREEN_NODE_REPORT) : path.join(os.tmpdir(), 'gcperf-ab');
fs.mkdirSync(outDir, { recursive: true });

const candidate = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(path.join(ROOT, f))]));
const baseline = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(path.join(BASE, f))]));
const put = set => { for (const f of FILES) fs.writeFileSync(path.join(ROOT, f), set[f]); };
let restored = false;
const restore = () => { if (!restored) { put(candidate); restored = true; } };
process.on('exit', restore);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { restore(); process.exit(130); });

const rows = [];
const summaryFile = path.join(outDir, 'gcperf-ab-summary.json');
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
function summarize() {
  const out = {};
  for (const variant of ['base', 'new']) for (const n of [4, 8, 12]) {
    const r = rows.filter(x => x.variant === variant && x.n === n && !x.error);
    const pick = k => r.map(x => x[k]).filter(Number.isFinite);
    const stat = k => { const v = pick(k); return v.length ? { median: Math.round(median(v)), max: Math.round(Math.max(...v)), runs: v.length, all: v.map(Math.round) } : null; };
    out[`${variant}-${n}`] = { first: stat('first'), back: stat('back'), backTyped: stat('backTyped'), firstTyped: stat('firstTyped'),
      landed: `${r.filter(x => x.landing?.ok).length}/${r.filter(x => x.landing).length}`,
      errors: rows.filter(x => x.variant === variant && x.n === n && x.error).length };
  }
  return out;
}
function save() { fs.writeFileSync(summaryFile, JSON.stringify({ rounds, rows, summary: summarize() }, null, 1)); }

function runPair(variant, n, round) {
  put(variant === 'base' ? baseline : candidate);
  const load = cpuLoad();
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, 'perf-20261223-groupchat-open.js'), 'ab-' + variant], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 6 * 60 * 1000,
    env: { ...process.env, GC_PERF_TIERS: String(n), GC_PERF_ROUNDS: '1', GC_PERF_PROBE: '1', GC_PERF_OUT: outDir },
  });
  const row = { variant, n, round, wallMs: Date.now() - started, exit: r.status, cpuBefore: load };
  try {
    const file = String(r.stdout || '').split(/\r?\n/)[0].split(' ')[0];
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const p = d.pairs && d.pairs[0];
    if (!p || !p.first || !p.back) throw Error(d.error || 'no pair');
    Object.assign(row, { file: path.basename(file), first: p.first.ms, back: p.back.ms,
      firstTyped: p.first.typed - p.first.start, backTyped: p.back.typed - p.back.start,
      firstPaints: p.first.trace?.length, backPaints: p.back.trace?.length, landing: p.landing || null,
      backLong: (p.back.long || []).map(([at, d]) => [Math.round(at - p.back.start), Math.round(d)]) });
    // A pair whose timings were recorded but whose Hub exited uncleanly at teardown keeps its numbers.
    if (d.error) { if (/teardown/.test(d.error)) row.teardownError = d.error; else row.error = d.error; }
  } catch (e) {
    row.error = (e.message + ' ' + String(r.stderr || '').slice(-300)).slice(0, 400);
  }
  rows.push(row); save();
  console.log(`cpu ${load ?? '-'}% ${variant} ${n} r${round} first ${Math.round(row.first ?? -1)} back ${Math.round(row.back ?? -1)} backTyped ${Math.round(row.backTyped ?? -1)} landed ${row.landing ? row.landing.ok : '-'}${row.error ? ' ERROR ' + row.error.slice(0, 120) : ''}`);
}

try {
  const order = SIZES.map((_, k) => [...SIZES.slice(k), ...SIZES.slice(0, k)]);
  for (let i = 0; i < rounds; i++) for (const n of order[i % order.length]) {
    for (const variant of (i % 2 ? ['new', 'base'] : ['base', 'new'])) runPair(variant, n, i);
  }
} finally {
  restore(); save();
}
const s = summarize();
console.log('size variant  first(median/max)  back(median/max)  backTyped(median)  landed');
for (const n of [4, 8, 12]) for (const v of ['base', 'new']) {
  const x = s[`${v}-${n}`];
  console.log(`${n} ${v}  ${x.first?.median}/${x.first?.max}  ${x.back?.median}/${x.back?.max}  ${x.backTyped?.median}  ${x.landed}${x.errors ? ' errors ' + x.errors : ''}`);
}
console.log(summaryFile);
