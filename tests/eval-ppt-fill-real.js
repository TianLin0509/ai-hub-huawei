'use strict';
// 按模板填 · 真实公司模型验收（手动跑，不进单测；2026-12-12）。
// 同一套真实 Hub 代码（CompanyAssistant + HubTools + 做页任务），PPT 做页按「接口 + 工具」直接调本机公司模型代理（core/feature-runtime），
// 模板是代码现场生成的合成模板（占位文字，不含任何真实 PPT）；三个场景：项目表（减行 + 封面）、超行续页、两栏列表。
// 生成的新文件可选用本机 PowerPoint 后台只读打开、导出被填页的图片（只关自己打开的那一份，见 helpers/pptx-export-png.ps1）。
// 用法：node tests/eval-ppt-fill-real.js [--out DIR] [--hub-data DIR] [--model ID] [--scenarios table,overflow,columns] [--export-png] [--mock]
// 输出：每个场景一行 FILL_ROW（编号、状态、页数、核对结果、耗时），最后一行 FILL_SUMMARY；明细写在 --out 目录。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const has = n => process.argv.includes('--' + n);
const MOCK = has('mock');
const MODEL = arg('model', '');
const OUT = path.resolve(arg('out', path.join(os.tmpdir(), 'ppt-fill-real')));
const HUB_DATA = arg('hub-data', process.env.HUBH_DATA_DIR || path.join(os.homedir(), '.ai-hub-community'));
const TIMEOUT = Number(arg('timeout-s', '330')) * 1000;
fs.mkdirSync(OUT, { recursive: true });

const REPO = path.resolve(__dirname, '..');
const { CompanyAssistant } = require(path.join(REPO, 'core/company-assistant/service'));
const { buildFixture } = require('./helpers/ppt-fill-fixture');
const { openZip, readEntry } = require(path.join(REPO, 'core/company-assistant/ppt-slide-preview'));

const SCENARIOS = {
  table: { pages: [1, 2], material: [
    '本季度项目进展汇报，汇报部门：系统组。',
    '项目一：数据平台迁移，负责人王工，已完成灰度上线，覆盖 60% 业务。',
    '项目二：自动化测试改造，负责人李工，用例自动化率从 35% 提升到 72%，下月全量。',
  ].join('\n') },
  overflow: { pages: [2], material: Array.from({ length: 9 }, (_, i) => `项目${'一二三四五六七八九'[i]}：示例子系统${i + 1}优化，负责人${'赵钱孙李周吴郑王冯'[i]}工，当前进展：第${i + 1}阶段验收中`).join('\n') },
  columns: { pages: [3], material: ['今年的五项重点工作：', '1. 建立统一的数据看板', '2. 关键流程自动化', '3. 新人培养与带教机制', '4. 质量问题闭环跟踪', '5. 季度复盘与经验沉淀'].join('\n') },
};

function build(root) {
  const deps = {
    dataDir: path.join(root, 'hub'), now: () => Date.now(), noTimer: true, noPrewarm: true, noArchive: true,
    bus: { latest: () => [], publish: () => true }, welinkRun: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    getAllSessions: () => [], listKnownSessions: () => [], getSession: () => null, readFinals: () => [],
    isAgentTurnActive: () => false, readTerminalScreen: () => null, closeSession: async () => {}, renameSession: () => {}, resumeSession: async () => {},
    createSession: async (kind, opts) => ({ id: opts.id, cwd: opts.cwd || root }), sendPrompt: async () => ({ ok: false }), sessionKeys: () => {}, interruptSession: async () => {},
    featureRuntime: runtime(),
  };
  const a = new CompanyAssistant(deps);
  a.cli = () => 'toy-cli';
  a.auth.status = () => ({ state: 'online', login: { ok: true, uid: 'owner' } });
  a.write('settings.json', { ...a.read('settings.json', {}), enabled: true, ppt: { legacyPython: true, db: path.join(root, 'no-doctor', 'index.db'), roots: [], workDir: path.join(root, 'work') } });
  return a;
}
// 接口 + 工具：真实 feature-runtime，方式固定为工具循环（手动档，不自动降级，失败就记失败）
function runtime() {
  const real = require(path.join(REPO, 'core/feature-runtime'));
  if (!MOCK) real.configure({ ensureProxy: async () => {}, dataDir: HUB_DATA });
  const rt = { ...real, resolveRuntime: feature => ({ feature, mode: 'toolloop', chain: [], manual: true, source: 'company', model: MODEL }) };
  if (MOCK) rt.runToolLoop = mockLoop;
  return rt;
}
async function mockLoop(o) {
  const q = o.messages[0].content, t = o.tools.find(x => x.name === 'ppt_fill');
  const jobId = (q.match(/jobId=([0-9a-f-]{36})/) || [])[1];
  const plan = {};
  for (const m of q.matchAll(/第 (\d+) 页（另有图片/g)) plan[m[1]] = {};
  for (const m of q.matchAll(/^(S\d+)｜/gm)) Object.values(plan).forEach(p => { p[m[1]] = ['示例填写']; });
  const r = await t.run({ jobId, plan });
  return { ok: true, text: '填好了：' + (r.path ? path.basename(r.path) : ''), steps: [], actions: [] };
}

function slideXml(file) {
  const z = openZip(file), rd = n => readEntry(z, n, 1e9)?.toString('utf8') || '';
  const pres = rd('ppt/presentation.xml'), rels = rd('ppt/_rels/presentation.xml.rels');
  return [...pres.matchAll(/<p:sldId [^>]*r:id="([^"]+)"/g)].map(m => rd('ppt/' + rels.match(new RegExp(`Id="${m[1]}"[^>]*Target="([^"]+)"`))[1]));
}
const texts = xml => [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]);

// 场景自己的验收项（只看结构，不评文字好坏；文字好坏看导出的图）
function judge(id, job, out) {
  const r = job.fillReport || {}, checks = {};
  checks.done = job.state === 'done';
  checks.othersSame = r.otherPages === r.otherPagesSame;
  checks.sourceUnchanged = r.sourceUnchanged === true;
  if (!out) return checks;
  const xs = slideXml(out);
  checks.yahei = r.filledPages?.every(p => !/<a:r>/.test(xs[p - 1]) || /typeface="微软雅黑"/.test(xs[p - 1]));
  checks.noExample = !(r.leftExample || []).length;
  if (id === 'table') {
    const rows = [...xs[1].matchAll(/<a:tr /g)].length;
    checks.tableRows = rows === 3; // 表头 + 2 个项目
    checks.coverXX = /XX/.test(texts(xs[0]).join(''));
  }
  if (id === 'overflow') { checks.continued = r.continued >= 2; checks.slides = r.slidesAfter === 6; }
  if (id === 'columns') {
    const sps = [...xs[2].matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g)].map(m => m[1]);
    const left = texts(sps.find(s => /name="左栏"/.test(s)) || ''), right = texts(sps.find(s => /name="右栏"/.test(s)) || '').filter(Boolean);
    checks.leftFirst = left.length >= 3;
    checks.noDup = !left.some(t => right.includes(t));
    checks.allFive = left.length + right.length === 5;
  }
  return checks;
}

function exportPng(file, pages, dir) {
  const ps = path.join(__dirname, 'helpers', 'pptx-export-png.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps, '-Pptx', file, '-OutDir', dir, '-Pages', pages.join(',')],
    { windowsHide: true, encoding: 'utf8', timeout: 180000 });
  const line = String(r.stdout || '').trim().split(/\r?\n/).pop() || '';
  try { return JSON.parse(line); } catch { return { ok: false, error: (r.stderr || line || 'no output').slice(-300) }; }
}

async function runOne(id) {
  const sc = SCENARIOS[id];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `fill-${id}-`));
  const dir = path.join(OUT, id); fs.mkdirSync(dir, { recursive: true });
  const tpl = path.join(dir, `合成模板-${id}.pptx`);
  fs.writeFileSync(tpl, buildFixture());
  const a = build(root);
  const t0 = Date.now();
  let job, chat, error = '';
  try {
    job = a.ppt.make.startFill({ filePath: tpl, pages: sc.pages, material: sc.material }).job;
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      await a.collectJob().catch(() => {});
      chat = a.chat().find(x => x.id === job.chatId);
      if (chat && ['done', 'error'].includes(chat.state)) break;
      if (Date.now() - t0 > TIMEOUT + 30000) { error = 'harness-timeout'; break; }
    }
    job = a.ppt.make.status(job.id);
  } catch (e) { error = e.message; }
  const seconds = Math.round((Date.now() - t0) / 1000);
  const out = job?.path && fs.existsSync(job.path) ? job.path : '';
  const checks = job ? judge(id, job, out) : {};
  let png = null;
  if (out && has('export-png')) png = exportPng(out, job.fillReport.filledPages, path.join(dir, 'png'));
  const row = { id, state: job?.state || 'none', error: (error || job?.error || '').slice(0, 160), seconds, submits: job?.submits || 0,
    slides: job?.fillReport ? `${job.fillReport.slidesBefore}->${job.fillReport.slidesAfter}` : '', checks,
    pass: Object.values(checks).every(Boolean) && job?.state === 'done', steps: chat?.toolLoop?.steps ?? null, failure: chat?.toolLoop?.failure?.kind || '',
    usage: chat?.toolLoop?.usage || null, png: png ? { ok: png.ok, slides: png.slides, files: (png.files || []).map(f => path.basename(f)), error: png.error } : null };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...row, lines: job?.fillLines || [], answer: String(chat?.a || '').slice(0, 2000), output: out, plan: job?.fillPlan || null }, null, 1));
  if (out) fs.copyFileSync(out, path.join(dir, path.basename(out)));
  console.log('FILL_ROW ' + JSON.stringify(row));
  try { a.close?.(); } catch { /* 收尾失败不影响结果 */ }
  return row;
}

(async () => {
  const ids = arg('scenarios', Object.keys(SCENARIOS).join(',')).split(',').filter(x => SCENARIOS[x]);
  const rows = [];
  for (const id of ids) rows.push(await runOne(id));
  const summary = { model: MODEL || '(默认)', mock: MOCK, pass: rows.filter(r => r.pass).length, total: rows.length, rows: rows.map(r => ({ id: r.id, pass: r.pass, state: r.state, s: r.seconds, n: r.submits, slides: r.slides, fail: Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k), png: r.png?.ok ?? null })) };
  fs.writeFileSync(path.join(OUT, 'fill-result.json'), JSON.stringify(summary, null, 1));
  console.log('FILL_SUMMARY ' + JSON.stringify(summary));
  process.exit(0);
})();
