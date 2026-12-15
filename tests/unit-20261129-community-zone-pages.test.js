'use strict';
// 2026-11-29：社区统计按区域（黄区 / 绿区 / 蓝区 / 其他）显示在线与今日人数；黑板同时写到内源 Pages，客户端先匿名读 Pages。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizePulse } = require('../core/community/schema');
const ob = require('../core/community/openx-board');
const { createPagesBoardWriter } = require('../main/community-board-pages');
const { createBoardPublisher } = require('../main/community-board-publisher');
const { viewModel, pageHtml } = require('../renderer/community-page');
const mock = require('./fixtures/community-board-mock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-zone-'));
const iid = n => n.toString(16).padStart(32, '0');
const T = Date.parse('2026-11-30T03:00:00Z');
const OX = require('../core/app-update/openx-config');
const CONFIG = { api: OX.api, fileSite: OX.fileSite, boardReleaseId: 12887, boardPagesUrl: OX.boardPagesUrl };

test('白名单：区域只收 yellow / green / blue，其他值一律不带', () => {
  const base = { iid: iid(1), ver: '5.6.162', lv: 3 };
  assert.equal(sanitizePulse({ ...base, zone: 'green' }).zone, 'green');
  assert.equal(sanitizePulse({ ...base, zone: 'blue' }).zone, 'blue');
  for (const z of ['red', 'GREEN', '', { a: 1 }, 1]) assert.equal('zone' in sanitizePulse({ ...base, zone: z }), false);
});

test('黑板快照：分区人数随快照下发，Pages 文件与发布描述是同一份内容', () => {
  const board = { ...mock.board(), at: T, zones: { yellow: { online: 3, today: 5 }, green: { online: '2', today: -1 }, bad: { online: 9 } } };
  const snap = ob.sanitizeBoardSnapshot(board);
  assert.deepEqual(snap.zones, { yellow: { online: 3, today: 5 }, green: { online: 2, today: 0 }, blue: { online: 0, today: 0 }, other: { online: 0, today: 0 } });
  assert.equal('zones' in ob.sanitizeBoardSnapshot(mock.board()), false, '旧收件机没有分区就不写');
  const json = ob.serializeBoardJson(board);
  const fromDesc = ob.parseBoardDescription(ob.serializeBoard(board));
  assert.deepEqual(JSON.parse(json).zones, fromDesc.board.zones);
});

function pagesFetch(body, { status = 200, calls = [] } = {}) {
  return async (url, init) => { calls.push({ url, init }); if (url.includes('community-board.json')) return { ok: status === 200, status, text: async () => body }; throw new Error('不该走到内源接口'); };
}

test('客户端：先匿名读 Pages 黑板；读到就不再请求要登录的内源接口', async () => {
  const calls = [];
  const body = ob.serializeBoardJson({ ...mock.board(), at: T - 30 * 60 * 1000, online: 7, zones: { green: { online: 4, today: 6 } } });
  const r = await ob.readBlackboard({ config: CONFIG, fetchImpl: pagesFetch(body, { calls }), now: () => T });
  assert.equal(r.ok, true); assert.equal(r.via, 'pages');
  assert.equal(r.board.online, 7); assert.equal(r.board.zones.green.online, 4);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.cache, 'no-store');
});

test('客户端：Pages 太旧、404、格式不对或地址不在内源站点时，用户刷新改走原来的内源发布（后台不改走）', async () => {
  const fresh = ob.serializeBoardJson({ ...mock.board(), at: T });
  const stale = ob.serializeBoardJson({ ...mock.board(), at: T - ob.PAGES_MAX_AGE_MS - 1 });
  assert.equal((await ob.readPagesBoard({ config: CONFIG, fetchImpl: pagesFetch(stale), now: () => T })).error, 'Pages 黑板太旧');
  assert.equal((await ob.readPagesBoard({ config: CONFIG, fetchImpl: pagesFetch(fresh, { status: 404 }), now: () => T })).ok, false);
  assert.equal((await ob.readPagesBoard({ config: CONFIG, fetchImpl: pagesFetch('<html>'), now: () => T })).ok, false);
  assert.equal((await ob.readPagesBoard({ config: { ...CONFIG, boardPagesUrl: 'https://evil.example.com/b.json' }, fetchImpl: pagesFetch(fresh), now: () => T })).error, '未配置 Pages 黑板');
  // 太旧 → 落到 by_id
  const seen = [];
  const desc = ob.serializeBoard({ ...mock.board(), at: T, online: 9 });
  const bg = await ob.readBlackboard({ config: CONFIG, now: () => T, fetchImpl: async url => { seen.push(url); return { ok: true, status: 200, text: async () => stale }; } });
  assert.equal(bg.ok, false); assert.equal(seen.length, 1, '后台只读 Pages'); seen.length = 0;
  const r = await ob.readBlackboard({ config: CONFIG, interactive: true, now: () => T, fetchImpl: async url => {
    seen.push(url);
    if (url.includes('community-board.json')) return { ok: true, status: 200, text: async () => stale };
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: '0', data: { version: 'community-board', description: desc } }) };
  } });
  assert.equal(r.ok, true); assert.equal(r.board.online, 9);
  assert.equal(seen.length, 2); assert.match(seen[1], /by_id\?id=12887/);
});

test('Pages 写入：用 codehub-cli 提交 community-board.json；文件不存在时改为新建；没装 CLI 如实返回', async () => {
  const runs = [];
  const bodies = [];
  const openx = { pagesRepo: { id: 2052251, branch: 'hub-pages', file: 'community-board.json' } };
  const w = createPagesBoardWriter({ openx, cliFinder: () => 'C:/cli/bin.js', tmpDir: tmp(), logger: { warn() {}, info() {} },
    run: async args => { runs.push(args); bodies.push(JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')));
      return runs.length === 1 ? { code: 1, stdout: '', stderr: 'A file with this name doesn\'t exist' } : { code: 0, stdout: JSON.stringify({ body: { id: 'abcdef1234567890' } }), stderr: '' }; } });
  const r = await w.write('{"v":1}\n');
  assert.deepEqual(r, { ok: true, commit: 'abcdef123456' });
  assert.deepEqual(bodies.map(b => b.actions[0].action), ['update', 'create']);
  assert.equal(bodies[0].branch, 'hub-pages'); assert.equal(bodies[0].actions[0].file_path, 'community-board.json');
  assert.equal(runs[0][3], '/api/v4/projects/2052251/repository/commits');
  const none = createPagesBoardWriter({ openx, cliFinder: () => '', logger: { warn() {} } });
  assert.equal((await none.write('x')).reason, '本机没有 codehub-cli');
  // 其他失败不重试新建，保留原因
  let n = 0;
  const bad = createPagesBoardWriter({ openx, cliFinder: () => 'c', tmpDir: tmp(), logger: { warn() {} }, run: async () => { n += 1; return { code: 1, stdout: '', stderr: '401 Unauthorized' }; } });
  assert.match((await bad.write('x')).reason, /401/); assert.equal(n, 1);
});

test('发布器：同一份黑板先写 Pages，再写内源发布；Pages 失败不影响写发布', async () => {
  const writes = [];
  let edge = 0;
  const pub = createBoardPublisher({ now: () => T,
    host: { isHost: () => true, store: { readSettings: () => ({ paused: false }), board: () => ({ ...mock.board(), at: T, online: 5, zones: { yellow: { online: 3, today: 4 }, green: { online: 2, today: 2 } } }) } },
    receiverAddress: { resolve: async () => ({ boardReleaseId: 12887 }) }, findEdgeFn: () => 'msedge.exe', logger: { info() {}, warn() {} },
    runInEdge: async () => { edge += 1; return { ok: true, value: { ok: true } }; },
    pagesWriter: { write: async json => { writes.push(JSON.parse(json)); return { ok: false, reason: '本机没有 codehub-cli' }; } } });
  const r = await pub.publishOnce();
  assert.equal(r.ok, true); assert.equal(edge, 1);
  assert.equal(writes.length, 1); assert.equal(writes[0].zones.green.online, 2); assert.equal(writes[0].v, 1);
  assert.equal(pub.status().pages.reason, '本机没有 codehub-cli');
});

test('社区页：当前在线、今日下面按区域列人数；没有分区数据时保持原来的说明', () => {
  const html = pageHtml(viewModel({ ...mock.hostBoard(), online: 6, today: 9, zones: { yellow: { online: 4, today: 6 }, green: { online: 2, today: 2 }, blue: { online: 0, today: 0 }, other: { online: 0, today: 1 } } }));
  assert.match(html, /黄区 <b>4<\/b>.*绿区 <b>2<\/b>/s);
  assert.doesNotMatch(html, /蓝区/, '蓝区 0 人不显示');
  assert.match(html, /其他 <b>1<\/b>/, '今日里其他有 1 人');
  const old = pageHtml(viewModel({ ...mock.hostBoard() }));
  assert.match(old, /平滑估计/);
  assert.doesNotMatch(old, /data-zone=/);
});

test('审查返工：区域识别读 CodeAgent 缓存（名称优先、字母兜底），读不到返回空', () => {
  const { detectZoneSync } = require('../core/community/zone');
  const home = tmp();
  assert.equal(detectZoneSync({ env: {}, home }), '');
  fs.writeFileSync(path.join(home, '.cac.json'), JSON.stringify({ enterpriseUserDetailCache: { region: 'g' } }));
  assert.equal(detectZoneSync({ env: {}, home }), 'green');
  fs.mkdirSync(path.join(home, '.cac'));
  fs.writeFileSync(path.join(home, '.cac', '.cac.json'), '\uFEFF' + JSON.stringify({ enterpriseNetworkZoneCache: 'yellow' }));
  assert.equal(detectZoneSync({ env: {}, home }), 'yellow');
  fs.writeFileSync(path.join(home, '.cac', '.cac.json'), JSON.stringify({ enterpriseNetworkZoneCache: 'purple' }));
  assert.equal(detectZoneSync({ env: {}, home }), 'green');
});

test('审查返工：发布器暂停时中止 Pages 写入；上次 Pages 没写成功时不按「榜单无变化」跳过', async () => {
  let t = T, signals = [], okNext = false;
  const pub = createBoardPublisher({ now: () => t,
    host: { isHost: () => true, store: { readSettings: () => ({ paused: false }), board: () => ({ ...mock.board(), at: t, online: 5 }) } },
    receiverAddress: { resolve: async () => ({ boardReleaseId: 12887 }) }, findEdgeFn: () => 'msedge.exe', logger: { info() {}, warn() {} },
    runInEdge: async () => ({ ok: true, value: { ok: true } }),
    pagesWriter: { write: async (json, opts) => { signals.push(opts && opts.signal); return okNext ? { ok: true, commit: 'c1' } : { ok: false, reason: 'x' }; } } });
  await pub.publishOnce();
  assert.ok(signals[0] && typeof signals[0].aborted === 'boolean', '写 Pages 时带上中止信号');
  t += 10 * 60 * 1000; okNext = true;
  await pub.publishOnce();
  assert.equal(signals.length, 2, '上次 Pages 失败，这次照样重写');
  t += 10 * 60 * 1000;
  assert.equal((await pub.publishOnce()).skipped, true, '两边都成功后，榜单没变就跳过');
  // 中止：信号已中止时写入器直接返回
  const w = createPagesBoardWriter({ openx: { pagesRepo: { id: 1, branch: 'b', file: 'f' } }, cliFinder: () => 'c', run: async () => { throw new Error('不该运行'); } });
  const ac = new AbortController(); ac.abort();
  assert.equal((await w.write('x', { signal: ac.signal })).reason, '已取消');
});
