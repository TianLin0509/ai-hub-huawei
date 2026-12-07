'use strict';
// 只读排查：读一句话组队真机跑完留下的报告与自检结论（~/.hub-e2e-tmp/hubteam-oneline-*），只打印摘要。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const base = process.argv[2] || path.join(os.homedir(), '.hub-e2e-tmp');
const dirs = fs.existsSync(base) ? fs.readdirSync(base).filter(n => /^hubteam-oneline-/.test(n)).map(n => path.join(base, n)) : [];
dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
const out = { base, dirs: dirs.slice(0, 3) };
const root = dirs[0];
if (root) {
  const sc = path.join(root, 'data', 'member-card-settings', 'selfcheck.json');
  try { out.selfcheck = JSON.parse(fs.readFileSync(sc, 'utf8')); } catch (e) { out.selfcheckErr = String(e.message).slice(0, 200); }
  try {
    const r = JSON.parse(fs.readFileSync(path.join(root, 'out', 'report.json'), 'utf8'));
    out.report = { leadReady: r.leadReady, cardLog: r.cardLog, checks: (r.checks || []).map(c => [c.name || c[0], c.ok ?? c[1]]).slice(0, 40), memberModes: r.memberModes };
  } catch (e) { out.reportErr = String(e.message).slice(0, 200); }
  try { out.settings = fs.readdirSync(path.join(root, 'data', 'member-card-settings')); } catch {}
}
console.log(JSON.stringify(out, null, 1).slice(0, 30000));
