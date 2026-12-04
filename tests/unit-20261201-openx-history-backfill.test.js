'use strict';
// 历史下载量分批补偿与跨版补齐基础单测（2026-12-01 建立，2026-12-04 升级 v2）：
// 覆盖：公开版本筛选与成员版/无包过滤；未记历史版本分批补齐；已记过不重记；Edge 失败停手与队列保护；
// Hub 退出中（skipped）不丢进度；版本索引读不到不落标记；致谢次数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { backfillHistory, previousReleases, thanksCount, QUEUE_ROOM } = require('../main/openx-history-backfill');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-history-'));
const T0 = Date.UTC(2026, 10, 20);
const HOUR = 3600 * 1000;

function pagesOf(n, { member = [], noPkg = [], suffix = {}, start = 160 } = {}) {
  const records = [], details = new Map();
  let id = 1000;
  for (let i = 1; i <= n; i++) {
    const v = '5.6.' + (start + i);
    id += 1;
    records.push({ id, version: 'v' + v + (suffix[v] || ''), releaseTime: new Date(T0 + i * HOUR).toISOString() });
    details.set(String(id), noPkg.includes(v) ? [{ id: id * 10 + 9, originalFileName: 'notes.txt' }]
      : [{ id: id * 10 + 1, originalFileName: `AIHubHuawei-Setup-${v}.exe` }, { id: id * 10 + 2, originalFileName: `AIHubHuawei-${v}-update.gz` }]);
  }
  for (const v of member) {
    id += 1;
    records.push({ id, version: 'member-v' + v, releaseTime: new Date(T0).toISOString() });
    details.set(String(id), [{ id: id * 10 + 2, originalFileName: `AIHubHuawei-${v}-update.gz` }]);
  }
  return { records, details };
}

function fakeRecorder({ recorded = [], failEdgeAt = null, pendingCount = 0 } = {}) {
  const calls = [], done = new Set(recorded);
  return {
    calls,
    isEnabled: () => true,
    diagnostics: () => ({ pendingCount }),
    statusFor: v => (done.has(v) ? { status: 'recorded' } : null),
    record: async t => {
      calls.push(t);
      if (t.version === failEdgeAt) return { status: 'failed', ranEdge: true };
      done.add(t.version);
      return { status: 'recorded' };
    },
  };
}
const source = pages => ({ loadPages: async () => pages, projectName: () => 'p' });

test('选当前版本之前紧挨着的公开版本：跳过成员版、没有程序包的、带说明的版本名照认，优先更新包', () => {
  const pages = pagesOf(16, { member: ['5.6.174'], noPkg: ['5.6.172'], suffix: { '5.6.163': ' 完整安装包' } });
  const picks = previousReleases(pages, '5.6.175', 10);
  assert.deepEqual(picks.map(x => x.version), ['5.6.174', '5.6.173', '5.6.171', '5.6.170', '5.6.169', '5.6.168', '5.6.167', '5.6.166', '5.6.165', '5.6.164']);
  assert.match(picks[0].file, /-update\.gz$/);
  assert.equal(picks[0].releaseVersion, 'v5.6.174');
  assert.equal(previousReleases(pagesOf(3), '5.6.164', 10).length, 3, '往前不足 10 个就有几个补几个');
});

test('v2 历史补偿：单批补齐未记过的历史公开版本，已记过的不重记；补完后同版不再重跑；致谢次数准确', async () => {
  const dir = tmp();
  const rec = fakeRecorder({ recorded: ['5.6.173'] });
  const pages = pagesOf(15);   // 5.6.161 … 5.6.175（当前 175 之前共 14 个，173 已记过 → 应补 13 个）
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {} });
  assert.equal(r.status, 'finished');
  assert.equal(rec.calls.length, 13, '14 个历史公开版里 173 已记过');
  assert.ok(!rec.calls.some(c => c.version === '5.6.173'));
  for (const c of rec.calls) {
    assert.equal(c.kind, 'history-backfill');
    assert.ok(c.releaseId && c.packageId);
    assert.equal(c.releasedAt, undefined);
  }
  assert.equal(thanksCount(dir), 13);
  const again = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {} });
  assert.equal(again.status, 'skipped');
  assert.equal(rec.calls.length, 13, '补完后同版本重启不再重复跑');
});

test('历史版本多于单批上限时分批补齐，且相邻历史批次遵守冷却间隔', async () => {
  const dir = tmp();
  const pages = pagesOf(30); // 5.6.161 … 5.6.190
  const rec = fakeRecorder();
  let t = T0;
  const r1 = await backfillHistory({ version: '5.6.190', recorder: rec, openxSource: source(pages), dataDir: dir, batchSize: 10, now: () => t, logger: {} });
  assert.equal(r1.status, 'partial');
  assert.equal(r1.recorded, 10);
  assert.equal(r1.left, 19);
  // 冷却期内重启：不再补历史
  t += 60 * 60 * 1000;
  const rCool = await backfillHistory({ version: '5.6.190', recorder: rec, openxSource: source(pages), dataDir: dir, batchSize: 10, now: () => t, logger: {} });
  assert.equal(rCool.status, 'skipped');
  assert.equal(rec.calls.length, 10);
  // 过冷却期后：补下一批 10 个
  t += 4 * 60 * 60 * 1000;
  const r2 = await backfillHistory({ version: '5.6.190', recorder: rec, openxSource: source(pages), dataDir: dir, batchSize: 10, now: () => t, logger: {} });
  assert.equal(r2.status, 'partial');
  assert.equal(r2.recorded, 10);
  assert.equal(r2.left, 9);
  // 最后一批补齐剩余 9 个
  t += 5 * 60 * 60 * 1000;
  const r3 = await backfillHistory({ version: '5.6.190', recorder: rec, openxSource: source(pages), dataDir: dir, batchSize: 10, now: () => t, logger: {} });
  assert.equal(r3.status, 'finished');
  assert.equal(r3.recorded, 9);
  assert.equal(r3.left, 0);
});

test('Edge 里没记上就停，剩下的下次启动接着补；队列快满也先停', async () => {
  const dir = tmp();
  const pages = pagesOf(15);
  let t = T0;
  const rec1 = fakeRecorder({ failEdgeAt: '5.6.172' });
  const r1 = await backfillHistory({ version: '5.6.175', recorder: rec1, openxSource: source(pages), dataDir: dir, now: () => t, logger: {} });
  assert.equal(r1.status, 'partial');
  assert.deepEqual(rec1.calls.map(c => c.version), ['5.6.174', '5.6.173', '5.6.172']);
  const full = fakeRecorder({ recorded: ['5.6.174', '5.6.173', '5.6.172'], pendingCount: QUEUE_ROOM });
  t += 5 * HOUR;
  const r2 = await backfillHistory({ version: '5.6.175', recorder: full, openxSource: source(pages), dataDir: dir, now: () => t, logger: {} });
  assert.equal(r2.status, 'partial');
  assert.equal(full.calls.length, 0, '队列快满不挤');
  const rec3 = fakeRecorder({ recorded: ['5.6.174', '5.6.173', '5.6.172'] });
  const r3 = await backfillHistory({ version: '5.6.175', recorder: rec3, openxSource: source(pages), dataDir: dir, now: () => t, logger: {} });
  assert.equal(r3.status, 'finished');
  assert.equal(rec3.calls.length, 11);
  assert.equal(rec3.calls[0].version, '5.6.171');
});

test('Hub 退出中（记账器回 skipped）：不吃掉清单，下次接着补', async () => {
  const dir = tmp();
  const pages = pagesOf(15); // 175 之前共 14 个
  let n = 0;
  const rec = {
    calls: [],
    isEnabled: () => true,
    diagnostics: () => ({ pendingCount: 0 }),
    statusFor: () => null,
    record: async t => { rec.calls.push(t); n += 1; return n >= 2 ? { status: 'skipped', reason: '已关闭' } : { status: 'recorded' }; },
  };
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: source(pages), dataDir: dir, logger: {} });
  assert.equal(r.status, 'partial');
  assert.equal(r.recorded, 1);
  assert.equal(r.left, 13, '只有第一个算补过，其余 13 个留着');
});

test('版本索引读不到：这次不补也不落状态文件，下次启动再试', async () => {
  const dir = tmp();
  const rec = fakeRecorder();
  const r = await backfillHistory({ version: '5.6.175', recorder: rec, openxSource: { loadPages: async () => { throw new Error('断网'); } }, dataDir: dir, logger: {} });
  assert.equal(r.status, 'skipped');
  assert.equal(fs.existsSync(path.join(dir, 'openx-history-backfill.json')), false);
});
