'use strict';
// 历史下载量补记（2026-12-01）：当前版本之前紧挨着的 10 个版本里没记上的各补一次；只补数据目录建立之后发布的版本（新装不补）；
// 每台只做一轮；已记过的不重记；成员版与没有程序包的发布不选；Edge 没记上就停、剩下的下次接着补；队列快满不挤；致谢次数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backfillHistory, previousReleases, thanksCount } = require('../main/openx-history-backfill');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-history-'));
const T0 = Date.UTC(2026, 10, 20);
const HOUR = 3600 * 1000;

function pagesOf(n, { member = [], noPkg = [], suffix = {} } = {}) {
  const records = [], details = new Map();
  let id = 1000;
  for (let i = 1; i <= n; i++) {
    const v = '5.6.' + (160 + i);
    id += 1; records.push({ id, version: 'v' + v + (suffix[v] || ''), releaseTime: new Date(T0 + i * HOUR).toISOString() });
    details.set(String(id), noPkg.includes(v) ? [{ id: id * 10 + 9, originalFileName: 'notes.txt' }]
      : [{ id: id * 10 + 1, originalFileName: `AIHubHuawei-Setup-${v}.exe` }, { id: id * 10 + 2, originalFileName: `AIHubHuawei-${v}-update.gz` }]);
  }
  for (const v of member) { id += 1; records.push({ id, version: 'member-v' + v, releaseTime: new Date(T0).toISOString() }); details.set(String(id), [{ id: id * 10 + 2, originalFileName: `AIHubHuawei-${v}-update.gz` }]); }
  return { records, details };
}

function fakeRecorder({ recorded = [], failEdgeAt = null, pendingCount = 0 } = {}) {
  const calls = [], done = new Set(recorded);
  return {
    calls,
    isEnabled: () => true,
    diagnostics: () => ({ pendingCount }),
    statusFor: v => (done.has(v) ? { status: 'recorded' } : null),
    record: async t => { calls.push(t); if (t.version === failEdgeAt) return { status: 'failed', ranEdge: true }; done.add(t.version); return { status: 'recorded' }; },
  };
}
const source = pages => ({ loadPages: async () => pages, projectName: () => 'p' });

test('选当前版本之前紧挨着的 10 个公开版本：跳过成员版、没有程序包的、带说明的版本名照认，优先更新包', () => {
  const pages = pagesOf(16, { member: ['5.6.174'], noPkg: ['5.6.172'], suffix: { '5.6.163': ' 完整安装包' } });
  const picks = previousReleases(pages, '5.6.175', 10);
  assert.deepEqual(picks.map(x => x.version), ['5.6.174', '5.6.173', '5.6.171', '5.6.170', '5.6.169', '5.6.168', '5.6.167', '5.6.166', '5.6.165', '5.6.164']);
  assert.match(picks[0].file, /-update\.gz$/);
  assert.equal(picks[0].releaseVersion, 'v5.6.174');
  assert.equal(previousReleases(pagesOf(3), '5.6.164', 10).length, 3, '往前不足 10 个就有几个补几个');
});

test('老用户：补满 10 个没记过的版本，已记过的不重记；补完只做一次；致谢次数', async () => {
  const dir = tmp();
  const rec = fakeRecorder({ recorded: ['5.6.173'] });
  const pages = pagesOf(15);   // 5.6.161 … 5.6.175
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(r.status, 'finished');
  assert.equal(rec.calls.length, 9, '10 个里 173 已记过');
  assert.ok(!rec.calls.some(c => c.version === '5.6.173'));
  for (const c of rec.calls) { assert.equal(c.kind, 'history-backfill'); assert.ok(c.releaseId && c.packageId); assert.equal(c.releasedAt, undefined); }
  assert.equal(thanksCount(dir), 9);
  const again = await backfillHistory({ version: '5.6.176', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(again.status, 'skipped');
  assert.equal(rec.calls.length, 9, '下次启动、再升级都不再补');
});

test('只补数据目录建立之后发布的版本：新装用户一个都不补', async () => {
  const pages = pagesOf(15);
  const dirA = tmp(), recA = fakeRecorder();
  await backfillHistory({ version: '5.6.175', recorder: recA, openxSource: source(pages), dataDir: dirA, logger: {}, born: T0 + 12.5 * HOUR });
  assert.deepEqual(recA.calls.map(c => c.version), ['5.6.174', '5.6.173'], '装了之后才发的两个版本');
  const dirB = tmp(), recB = fakeRecorder();
  const r = await backfillHistory({ version: '5.6.175', recorder: recB, openxSource: source(pages), dataDir: dirB, logger: {}, born: Date.now() });
  assert.equal(r.status, 'skipped'); assert.equal(recB.calls.length, 0);
});

test('Edge 里没记上就停，剩下的下次启动接着补；队列快满也先停', async () => {
  const dir = tmp();
  const pages = pagesOf(15);
  const rec1 = fakeRecorder({ failEdgeAt: '5.6.172' });
  const r1 = await backfillHistory({ version: '5.6.175', recorder: rec1, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(r1.status, 'partial');
  assert.deepEqual(rec1.calls.map(c => c.version), ['5.6.174', '5.6.173', '5.6.172']);
  const full = fakeRecorder({ recorded: ['5.6.174', '5.6.173', '5.6.172'], pendingCount: 11 });
  const r2 = await backfillHistory({ version: '5.6.175', recorder: full, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(r2.status, 'partial'); assert.equal(full.calls.length, 0, '队列快满不挤');
  const rec3 = fakeRecorder({ recorded: ['5.6.174', '5.6.173', '5.6.172'] });
  const r3 = await backfillHistory({ version: '5.6.176', recorder: rec3, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(r3.status, 'finished');
  assert.deepEqual(rec3.calls.map(c => c.version), ['5.6.171', '5.6.170', '5.6.169', '5.6.168', '5.6.167', '5.6.166', '5.6.165'], '按第一次定下的清单接着补，不因升级换清单');
});

test('Hub 退出中（记账器回 skipped）：不吃掉清单，下次接着补', async () => {
  const dir = tmp();
  const pages = pagesOf(15);
  let n = 0;
  const rec = { calls: [], isEnabled: () => true, diagnostics: () => ({ pendingCount: 0 }), statusFor: () => null,
    record: async t => { rec.calls.push(t); n += 1; return n >= 2 ? { status: 'skipped', reason: '已关闭' } : { status: 'recorded' }; } };
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {}, born: T0 - HOUR });
  assert.equal(r.status, 'partial');
  assert.equal(r.left, 9, '只有第一个算补过，其余留着');
});

test('版本索引读不到：这次不补也不打标记，下次启动再试', async () => {
  const dir = tmp();
  const rec = fakeRecorder();
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: { loadPages: async () => { throw new Error('断网'); } }, dataDir: dir, logger: {}, born: T0 });
  assert.equal(r.status, 'skipped');
  assert.equal(fs.existsSync(path.join(dir, 'openx-history-backfill.json')), false);
});
