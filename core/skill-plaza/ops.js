'use strict';
// 技能广场 · 员工助手来源的四个重活：扫描、预览、导入、移除。都要递归读写文件，
// 正式运行时在 Worker 线程里跑（core/skill-plaza/worker.js），主进程不同步阻塞；参数和返回值都可序列化。
// 第二个参数 { fs, hooks } 只给单测在本线程注入故障用。
const fs = require('node:fs');
const path = require('node:path');
const rules = require('./rules');
const source = require('./weclaw-source');
const installer = require('./installer');
const compat = require('./compat-rewrite');

const publicItem = item => { const { _internal, sensitive, ...rest } = item; return rest; };

// 本机环境（员工助手自带命令行、welink-cli 在不在）：只查文件，不起进程。员工助手装在自选目录时用服务已探测到的位置。
const envOf = ctx => ctx.compatEnv || compat.probeEnv(ctx.installFile ? { findInstall: () => ctx.installFile } : {});

/** ctx：{ homeDir, dataDir, roots, targets:[{id,label,dir,present}] } */
function scanItems(ctx) {
  const scan = source.scanWeclaw(ctx.homeDir, { roots: ctx.roots });
  let env = null;
  const ledger = installer.readLedger(ctx.dataDir); // 列表只读，台账坏了也照常显示
  for (const item of scan.items) {
    const name = rules.targetName(item.name);
    item.installedIn = (ctx.targets || []).filter(t => installer.readOrigin(path.join(t.dir, name))?.id === item.id).map(t => t.id);
    if (item.use === 'fix') {
      const rw = installer.adapt(item, env ||= envOf(ctx));
      item.compat = compat.summary(rw);
      if (compat.usable(rw, env)) item.use = item._internal.tier = 'ok'; // 自动改写后能直接用：和普通技能一样装
    }
    if (item.use !== 'delegate' && (ledger[item.id] || item.installedIn.length)) {
      // 先按真实安装位置展示。目录被手动移走时，仍能按登记的工具清理失效记录；删除前另查目录和归属。
      if (!item.installedIn.length && ledger[item.id])
        item.removableIn = (ctx.targets || []).filter(t => ledger[item.id].targets.some(row => row.target === t.id)).map(t => t.id);
      item.resumeUse = item.use;
      item.use = 'installed';
      if (item.compat) item.compat = installedCompat(ctx, item, name, ledger[item.id]);
    }
  }
  return { roots: scan.roots, items: scan.items, // 官方市场技能（cloud:skill:*，#3053）也记在同一本台账里，但它们就该以「本机已装」显示，不能被这里排除。
    ledgerDirs: Object.entries(ledger).filter(([k]) => !k.startsWith('cloud:')).flatMap(([, e]) => e.targets.map(t => path.basename(t.dir))) };
}
function findItem(ctx, id) {
  if (typeof id !== 'string' || !id.startsWith(source.ID_PREFIX) || id.length > 200) throw new Error('找不到这个技能，请刷新后重试');
  const item = scanItems(ctx).items.find(i => i.id === id);
  if (!item) throw new Error('找不到这个技能，请刷新后重试');
  // 全量扫描一超限就停；只有这个技能被预览、导入时才继续数总量（限时 1.5 秒），提示里写实际多少个、多大。
  if (item._internal.listing.tooLarge) item._internal.listing = source.listFiles(item._internal.skillRoot, { countAll: true });
  return item;
}

const mb = bytes => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
/** 超限提示：写清实际多少个文件、多大，上限是多少，下一步怎么做（Issue #133）。 */
function overLimitMessage(p) {
  const count = `${p.fileCount}${p.countCapped ? '+' : ''}`;
  return `技能有 ${count} 个文件、${mb(p.totalBytes)}（已跳过 node_modules、.git 等可重建目录，含导入时生成的说明文件），`
    + `超过上限 ${source.LIMIT_FILES} 个文件或 ${source.LIMIT_BYTES / 1024 / 1024} MB，没有导入。`
    + '可以先在员工助手的技能目录里删掉数据、样例、输出这类大文件夹再导入，或者直接把技能目录复制到 Claude、Codex 或 CodeAgent 的技能目录。';
}

function scan(ctx) {
  const r = scanItems(ctx);
  return { roots: r.roots, items: r.items.map(publicItem), ledgerDirs: r.ledgerDirs };
}

function preview(ctx) {
  const item = findItem(ctx, ctx.id);
  const p = installer.plan(item, { env: envOf(ctx) });
  return { item: publicItem(item), mapping: p.mapping, migrationNotes: p.migrationNotes, targetName: p.name,
    fileCount: p.fileCount, totalBytes: p.totalBytes, tooLarge: p.overLimit,
    limitFiles: source.LIMIT_FILES, limitBytes: source.LIMIT_BYTES, skippedDirs: p.skippedDirs,
    ...(p.overLimit ? { overLimitMessage: overLimitMessage(p) } : {}) };
}

// 已装的那份实际改写成什么样：看它自己的来源记录，不拿「现在重新导入会怎样」冒充。几处不一致取最差的，核实不了就照实说。
function installedCompat(ctx, item, name, entry) {
  const rank = { ready: 0, 'needs-weclaw': 1, partial: 2 };
  const note = text => ({ rulesVersion: '', verdict: 'partial', detail: [text] });
  const dirs = new Set([...(entry?.targets || []).map(t => t.dir),
    ...(ctx.targets || []).filter(t => item.installedIn.includes(t.id)).map(t => path.join(t.dir, name))].map(d => path.resolve(d)));
  let worst = null;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue; // 手动删掉的那一处不算
    const origin = installer.readOrigin(dir), c = origin?.compat;
    const s = !origin ? note('装着的这份没读到来源记录，是否适配过 HUB-H 没法确认，可点「重新扫描」再看')
      : Array.isArray(c?.detail) && c.detail.length ? { rulesVersion: c.rulesVersion, verdict: c.verdict, detail: c.detail }
        : note('装着的这份是旧版导入的，还没适配 HUB-H：先移除再重新导入，就会自动适配');
    if (!worst || !(rank[s.verdict] <= rank[worst.verdict])) worst = s;
  }
  return worst || note('没找到装着的那份，是否适配过 HUB-H 没法确认，可点「重新扫描」再看');
}

/** ctx.chosen：已确认本机有的目标；ctx.skipped：调用方先判出的跳过项。 */
function importSkill(ctx, { fs: io, hooks } = {}) {
  const item = findItem(ctx, ctx.id);
  const tier = item._internal.tier;
  if (tier === 'delegate') throw new Error('这个技能离不开员工助手，请用「交员工助手执行」');
  if (tier === 'fix' && ctx.acknowledgeRewrite !== true) throw new Error('这个技能要先把员工助手专属写法转换一下才能装，请在技能页点「导入」，会自动转换');
  const p = installer.plan(item, { env: envOf(ctx), ...(io ? { fs: io } : {}) });
  // 上限按最终产物（含导入时生成的说明文件）核算
  if (p.overLimit) throw new Error(overLimitMessage(p));
  const opt = io ? { fs: io } : {};
  // 台账先读（损坏就在写任何东西之前停下），落位后写台账，台账写成才删旧版备份
  const ledger = installer.readLedger(ctx.dataDir, { strict: true, ...opt });
  const tx = installer.install(item, p, ctx.chosen, { ledgerEntry: ctx.onlyNew ? null : ledger[item.id] || null, ...opt, ...(hooks || {}) });
  if (tx.installed.length) {
    const prev = ledger[item.id]?.targets || [];
    ledger[item.id] = { at: Date.now(), source: 'weclaw',
      targets: [...prev.filter(e => !tx.installed.some(n => n.target === e.target)), ...tx.installed] };
    try { installer.writeLedger(ctx.dataDir, ledger, opt); }
    catch (error) { throw tx.rollback(error.message); }
  }
  const leftovers = tx.commit();
  const adapted = compat.summary(p.compat);
  return { name: item.name, ...(adapted ? { compat: adapted } : {}), installed: tx.installed, skipped: [...(ctx.skipped || []), ...tx.skipped],
    ...(p.skippedDirs.length ? { skippedDirs: p.skippedDirs } : {}), ...(leftovers.length ? { leftovers } : {}) };
}

function remove(ctx, { fs: io } = {}) {
  const id = ctx.id;
  const opt = io ? { fs: io } : {};
  const ledger = installer.readLedger(ctx.dataDir, { strict: true, ...opt });
  const entry = ledger[id];
  const dirs = Object.fromEntries((ctx.targets || []).map(t => [t.id, t.dir]));
  if (!entry) {
    // 台账里没有，但目录还带着技能广场标记（台账损坏后重建过等）：不删，告诉用户在哪、怎么处理。
    const name = rules.targetName(id.slice(source.ID_PREFIX.length));
    const orphans = (ctx.targets || []).filter(t => !ctx.onlyTargets || ctx.onlyTargets.includes(t.id)).map(t => path.join(t.dir, name)).filter(d => installer.readOrigin(d, io || fs)?.id === id);
    if (!orphans.length) throw new Error('导入台账里没有这个技能的记录，本机也没找到它导入的目录');
    return { removed: [], kept: orphans.map(dir => ({ target: (ctx.targets.find(t => path.dirname(dir) === t.dir) || {}).id, dir })),
      reasons: [`导入台账里没有这个技能的记录（台账可能重建过），为安全起见没有删除；不需要的话请手动删除：${orphans.join('、')}`] };
  }
  const removed = [], kept = [], reasons = [];
  const { chosen, remaining } = installer.removalScope(entry, ctx.onlyTargets);
  for (const t of chosen) {
    const r = installer.removeDir(t, dirs, id, { ...opt, dataDir: ctx.dataDir, poolCopies: ctx.poolCopies });
    if (r.ok) { if (!r.gone) removed.push({ target: t.target, dir: t.dir }); }
    else { kept.push(t); reasons.push(r.reason); }
  }
  if (remaining.length || kept.length) ledger[id] = { ...entry, targets: remaining.concat(kept) }; else delete ledger[id];
  installer.writeLedger(ctx.dataDir, ledger, opt);
  return { removed, ...require('./pool-copies').summary(ctx.poolCopies), ...(kept.length ? { kept: kept.map(k => ({ target: k.target, dir: k.dir })), reasons } : {}) };
}

const OPS = { scan, preview, import: importSkill, remove };
module.exports = { OPS, publicItem };
