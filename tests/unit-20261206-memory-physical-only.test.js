'use strict';
// 2026-12-06 定：Hub 里提示的内存剩余 = 总内存 × (1 − 占用率)，和任务管理器、Hub 左下角的「内存 X%」对得上；
// 不再按 Windows 提交量 / 页面文件余量判紧、提示或自动休眠。
// 起因：64 GB 电脑物理内存还剩约 38%（24.4 GB），Hub 却提示「系统可分配内存只剩 5.1 GB，建议休眠几个闲置会话」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readPhysicalMemory } = require('../core/physical-memory');
const hint = require('../core/memory-pressure-hint');
const bar = require('../renderer/memory-pressure-bar');
const { createMemoryPressureWatch } = require('../main/memory-pressure-watch');

const GB = 1024 ** 3;
const quiet = { log() {}, warn() {} };
const os = (totalGB, freeGB) => ({ totalmem: () => totalGB * GB, freemem: () => freeGB * GB });
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('现场数值（总 63.7 GB、物理可用 24.4 GB、提交 89.1/92.7）：不判紧，剩余就是 24.4 GB，占用 61%', async () => {
  const m = readPhysicalMemory(os(63.7, 24.4));
  assert.equal(m.freeBytes, 24.4 * GB);
  assert.equal(m.usagePct, 61, '1 − 24.4/63.7 = 61.7%，截断取整同任务管理器');
  const sent = [];
  const w = createMemoryPressureWatch({ getSessionManager: () => ({ describeSessionsForMemory: () => [] }), osApi: os(63.7, 24.4), send: s => sent.push(s), logger: quiet });
  const s = await w.check({});
  assert.equal(s.tight, false, '提交量快满也不提示');
  assert.equal(s.freeBytes, 24.4 * GB);
  assert.equal('commitTight' in s, false);
  assert.equal(w.preflight({ kind: 'codeagent', floorBytes: 3.5 * GB }).freeBytes, 24.4 * GB, '新建会话预估用同一个剩余量');
});

test('判紧只看占用率与剩余量：占用 ≥85% 或剩 <4 GB 才判紧；回到 <80% 且 ≥5 GB 才解除', () => {
  const judge = (totalGB, freeGB, wasTight = false) => { const m = readPhysicalMemory(os(totalGB, freeGB)); return hint.summarize({ ...m, rows: [], wasTight }).tight; };
  assert.equal(judge(64, 10), false, '占用 84%、剩 10 GB');
  assert.equal(judge(64, 9.5), true, '占用 85%');
  assert.equal(judge(16, 3.9), true, '占用 75% 但剩 3.9 GB < 4');
  assert.equal(judge(16, 4.5, true), true, '紧过后剩 4.5 GB 仍未回到 5 GB');
  assert.equal(judge(64, 13, true), false, '紧过后占用 79%、剩 13 GB 解除');
});

test('提示文案：剩余量和左下角占用率换算一致（同一个函数，截断取整）；不再出现提交量文案', () => {
  const m = readPhysicalMemory(os(63.7, 6.0));
  const s = hint.summarize({ ...m, rows: [] });
  assert.equal(s.tight, true);
  const head = bar.hintModel(s).head;
  assert.equal(head, `内存 ${m.usagePct}%，剩 6.0 GB`);
  assert.equal(m.usagePct, 90, '1 − 6/63.7 = 90.6% → 90，和左下角一致');
  assert.doesNotMatch(read('renderer/memory-pressure-bar.js'), /可分配内存|commitTight/);
});

test('接线：左下角、内存提示、新建预估、自动休眠、释放内存面板都用 core/physical-memory.js；提交量与页面文件代码已删', () => {
  assert.match(read('main/ipc/app-utility-handlers.js'), /readPhysicalMemory\(osApi\)/);
  assert.match(read('main/memory-pressure-watch.js'), /readPhysicalMemory\(osApi\)/);
  assert.match(read('main/session-auto-suspend.js'), /physical-memory'\)\.readPhysicalMemory\(\)\.freeBytes/);
  assert.match(read('main/session-auto-suspend.js'), /physical-memory'\)\.readPhysicalMemory\(\)\.usage/);
  assert.match(read('main/ipc/memory-release-handlers.js'), /readPhysicalMemory\(osApi\)/);
  const main = read('main.js');
  assert.doesNotMatch(main, /readCommit|effectiveFreeBytes|hardware-tier'\)\.readMemory/);
  const tier = read('core/hardware-tier.js');
  assert.doesNotMatch(tier, /PAGEFILE_SCRIPT|probePagefile|commitHeadroom|getSystemMemoryInfo|Win32_PageFile/, '每次启动不再起 PowerShell 探页面文件');
  assert.doesNotMatch(read('core/memory-pressure-hint.js'), /commit/i);
});

test('左下角百分比与物理读数：截断取整、读不到时给 null', () => {
  assert.deepEqual(readPhysicalMemory(os(0, 0)), { totalBytes: null, freeBytes: 0, usage: null, usagePct: null });
  assert.equal(readPhysicalMemory({ totalmem: () => 16 * GB, freemem: () => { throw new Error('x'); } }).usagePct, null);
  assert.equal(readPhysicalMemory(os(16, 16)).usagePct, 0);
  assert.equal(readPhysicalMemory(os(16, 0)).usagePct, 100);
});

// ---------- 复核 #1061：其余给用户看的内存数字也走同一截断口径；读不到按「跳过」，不当成剩 0 ----------
const { buildMemoryReleasePlan } = require('../core/memory-release-planner');

test('释放内存面板「内存已用 X%」：截断取整，和左下角一致；读不到空闲内存显示「—」', () => {
  const plan = buildMemoryReleasePlan({ snapshot: { processes: [], byPid: new Map() }, reclaimReport: {}, manifests: new Map(), selfPid: 1, now: 0,
    memory: { totalBytes: 63.7 * GB, freeBytes: 24.4 * GB } });
  assert.equal(plan.memory.usedPct, readPhysicalMemory(os(63.7, 24.4)).usagePct, '61.7% → 61，与左下角同');
  const unknown = buildMemoryReleasePlan({ snapshot: { processes: [], byPid: new Map() }, reclaimReport: {}, manifests: new Map(), selfPid: 1, now: 0,
    memory: { totalBytes: 63.7 * GB, freeBytes: null } });
  assert.deepEqual([unknown.memory.usedPct, unknown.memory.usedBytes, unknown.memory.freeBytes], [null, null, null], '不当成剩 0（原来会显示已用 100%）');
});

test('读不到空闲内存：内存提示不判紧、新建预估不提示、自动休眠不自救', async () => {
  const broken = { totalmem: () => 64 * GB, freemem: () => { throw new Error('读不到'); } };
  const sent = [];
  const w = createMemoryPressureWatch({ getSessionManager: () => ({ describeSessionsForMemory: () => [] }), osApi: broken, send: s => sent.push(s), logger: quiet });
  const s = await w.check({});
  assert.equal(s.tight, false, '原来按剩 0 判紧');
  assert.equal(s.freeBytes, null);
  assert.equal(w.preflight({ kind: 'codeagent', floorBytes: 3.5 * GB }).warn, false);
  assert.equal(hint.summarize({ usage: 0, freeBytes: null, rows: [] }).tight, false);
  assert.equal(bar.hintModel({ tight: true, usage: 0.9, freeBytes: null, idleCount: 0, busyCount: 0, liveCount: 0, lowOverheadOn: true }).head, '内存 90%', '不写「剩 0.0 GB」');
  const suspendSrc = read('main/session-auto-suspend.js');
  assert.match(suspendSrc, /return f == null \? NaN : Number\(f\);/, '自救读到 NaN：rescueActive 遇非数字返回 false');
  assert.equal(require('../core/hardware-tier').rescueActive({ freeBytes: NaN, floorBytes: 3.5 * GB, wasActive: false }), false);
});

test('执行结果 A%→B%、自动休眠提示、反馈快照、组队内存提醒：都用 readPhysicalMemory 的截断口径', () => {
  const handlers = read('main/ipc/memory-release-handlers.js');
  assert.match(handlers, /usagePctBefore: before\.usagePct,\s*\n\s*usagePctAfter: after\.usagePct,/);
  assert.match(handlers, /freedBytes: freeBefore != null && freeAfter != null \? Math\.max\(0, freeAfter - freeBefore\) : null,/);
  assert.doesNotMatch(handlers, /osApi\.freemem\(\)/);
  const panel = read('renderer/memory-release-panel.js');
  assert.match(panel, /\$\{pct\(r\.usagePctBefore, r\.freeBefore\) \?\? '—'\}% → \$\{pct\(r\.usagePctAfter, r\.freeAfter\) \?\? '—'\}%/);
  assert.match(panel, /Math\.floor\(\(1 - bytes \/ r\.totalBytes\) \* 100\)/);
  assert.doesNotMatch(panel, /Math\.round\(\(1 - bytes/);
  const main = read('main.js');
  assert.match(main, /内存占用 \$\{Math\.floor\(usage \* 100\)\}%，已自动休眠/);
  assert.match(main, /const mem = require\('\.\/core\/physical-memory'\)\.readPhysicalMemory\(\), mb = /);
  assert.doesNotMatch(main, /系统剩余 \$\{mb\(os\.freemem\(\)\)\}/);
  assert.match(read('main/team/service.js'), /readPhysicalMemory\(\); return \{ free: m\.freeBytes, total: m\.totalBytes \}/);
});

test('组队内存提醒：读不到空闲内存时跳过，不提示「只剩 0 GB」', () => {
  const src = read('main/team/service.js');
  // resourceNotice 原有守卫：free 不是有限数（null）就 return
  assert.match(src, /if \(!Number\.isFinite\(free\) \|\| free < 0 \|\| !\(total > 0\)\) return;/);
  assert.equal(Number.isFinite(null), false);
});

test('推送判重按截断后的百分比：显示的数字变了才推（84.9%→85.0% 推、85.2%→85.8% 不推）', () => {
  const base = { tight: true, idleCount: 0, busyCount: 0, liveCount: 0, lowOverheadOn: false, freeBytes: 9 * GB };
  assert.notEqual(hint.signature({ ...base, usage: 0.849 }), hint.signature({ ...base, usage: 0.850 }));
  assert.equal(hint.signature({ ...base, usage: 0.852 }), hint.signature({ ...base, usage: 0.858 }), '都显示 85%（原来四舍五入会在 85.5% 处多推一次）');
});
