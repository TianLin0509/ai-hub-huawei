'use strict';
// 「帮我挑模板」挑准率评测（2026-12-12）：用产品里同一份提示（ppt-templates.js pickPrompt）和同一个解析器（parsePick）。
// 两步走，模型可换（公司模型、或订阅里的替身模型），不在脚本里放任何密钥：
//   1) node tests/eval-ppt-templates-pick.js prompts --src <模板库源目录> --cases <用例.json> --out <prompts.jsonl>
//      每条用例出两份提示：lib = 只有模板库（和挑模板探针同口径）；full = 内置框架 + 模板库（产品里真实的目录）。
//   2) 让模型逐条作答，写成 answers.jsonl：每行 {"key":"<用例>|<目录>","text":"<模型原样回复>"}
//   3) node tests/eval-ppt-templates-pick.js score --prompts <prompts.jsonl> --answers <answers.jsonl> --cases <用例.json>
//      报「第 1 名正中几条、前 3 命中几条、库里没有的如实说了几条」，按目录分开统计。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const T = require('../core/company-assistant/ppt-templates');
const { listSkeletons } = require('../core/company-assistant/ppt-make');

const arg = (name, fallback = '') => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const readJsonl = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));

function catalogs(src) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-eval-'));
  for (const d of ['index.json', 'specs']) fs.cpSync(path.join(src, d), path.join(tmp, d), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'installed.json'), '{"version":"eval"}');
  const lib = T.readLibrary(tmp).items;
  fs.rmSync(tmp, { recursive: true, force: true });
  return { lib, full: [...listSkeletons(), ...lib] };
}

function prompts() {
  const cases = JSON.parse(fs.readFileSync(arg('--cases'), 'utf8')).cases;
  const cats = catalogs(arg('--src'));
  const rows = [];
  for (const [name, list] of Object.entries(cats)) {
    for (const c of cases) rows.push({ key: `${c.id}|${name}`, catalog: name, n: list.length, ids: list.map(s => s.id), system: T.PICK_SYSTEM, user: T.pickPrompt(list, c.ask) });
  }
  fs.writeFileSync(arg('--out'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  console.log(`写了 ${rows.length} 条提示（${Object.entries(cats).map(([k, v]) => `${k} 目录 ${v.length} 个`).join('，')}）`);
}

function score() {
  const cases = new Map(JSON.parse(fs.readFileSync(arg('--cases'), 'utf8')).cases.map(c => [c.id, c]));
  const ps = new Map(readJsonl(arg('--prompts')).map(p => [p.key, p]));
  const out = {}, rows = [];
  for (const a of readJsonl(arg('--answers'))) {
    const p = ps.get(a.key); if (!p) continue;
    const [id, catalog] = a.key.split('|'), c = cases.get(id);
    const s = out[catalog] || (out[catalog] = { n: 0, top1: 0, top3: 0, none_n: 0, none_said: 0, parse_fail: 0 });
    let r;
    try { r = T.parsePick(a.text, p.ids); } catch (e) { s.parse_fail++; rows.push({ key: a.key, error: e.message }); continue; }
    const picks = r.picks.map(x => x.id);
    if (c.none) { s.none_n++; if (r.exact === false) s.none_said++; rows.push({ key: a.key, picks, exact: r.exact, note: r.note }); continue; }
    s.n++;
    const top1 = c.best.includes(picks[0]), top3 = picks.some(x => c.ok.includes(x));
    if (top1) s.top1++; if (top3) s.top3++;
    rows.push({ key: a.key, picks, best: c.best, top1, top3, why: r.picks.map(x => x.why) });
  }
  console.log(JSON.stringify({ summary: out, rows }, null, 1));
}

if (process.argv[2] === 'prompts') prompts();
else if (process.argv[2] === 'score') score();
else { console.error('用法见文件头'); process.exit(2); }
