'use strict';
// 2026-12-02：绿区排行榜「我的位置」与改名闭环单测（只依赖公开版保留模块，公开版/成员版双端运行）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ob = require('../core/community/openx-board');
const C = require('../core/community/client');
const { createCloudDocsUplink, URGENT_MIN_GAP_MS } = require('../core/community/clouddocs-uplink');
const { createBoardPublisher } = require('../main/community-board-publisher');
const { createCommunityService } = require('../main/community-service');
const { viewModel, pageHtml } = require('../renderer/community-page');
const square = require('../renderer/community-square');
const mock = require('./fixtures/community-board-mock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-green-me-'));
// 2026-12-02 周三 北京时间 12:00
const T0 = Date.UTC(2026, 11, 2, 4, 0, 0);
const IID_TOP = '11111111111111111111111111111111';
const IID_OUT = '22222222222222222222222222222222';
const IID_NEW = '33333333333333333333333333333333';
const SALT_A = '0123456789abcdef';
const SALT_B = 'fedcba9876543210';
const DOC_CFG = {
  docId: '11111111-2222-3333-4444-555555555555',
  sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  host: 'clouddocs.example.test',
  code: 'TestCode9',
  appId: 'app-id-test-0001',
};

function samplePayload(iid, extra = {}) {
  return {
    v: 1, iid, ed: 'public', ver: '5.6.184', nick: '绿区星尘', pet: 'shiba',
    lv: 18, ach: 14, wxp: 420, wtok: 820000, streak: 9, days7: 5, act: 1, zone: 'green',
    ...extra,
  };
}

// 构造含指定设备名次的 rankTokens（模拟黄区收件机输出）
function makeRankTokens(salt, placementsByBoard) {
  const b = {};
  for (const k of ['level', 'wxp', 'wtok', 'streak', 'ach']) {
    const placements = placementsByBoard[k] || {};
    const maxRank = Math.max(0, ...Object.values(placements));
    if (!maxRank) { b[k] = ''; continue; }
    const buf = Buffer.alloc(maxRank * ob.RANK_TOKEN_BYTES);
    // 用确定性非零占位填其余名次
    for (let i = 0; i < maxRank; i += 1) {
      buf[i * 6] = 0xaa;
      buf[i * 6 + 1] = (i >> 8) & 0xff;
      buf[i * 6 + 2] = i & 0xff;
      buf[i * 6 + 5] = 0x55;
    }
    for (const [iid, rank] of Object.entries(placements)) {
      const tok = ob.rankTokenOf(iid, k, salt);
      tok.copy(buf, (rank - 1) * ob.RANK_TOKEN_BYTES);
    }
    b[k] = buf.toString('base64url');
  }
  return { s: salt, b };
}

test('openx-board：分榜轮换令牌隔离、cleanRankTokens 清洗，48KB 发布超限先弃 rankTokens 保前 20，Pages 保留全量', () => {
  const tLv1 = ob.rankTokenOf(IID_TOP, 'level', SALT_A);
  const tWxp1 = ob.rankTokenOf(IID_TOP, 'wxp', SALT_A);
  const tLv2 = ob.rankTokenOf(IID_TOP, 'level', SALT_B);
  assert.equal(tLv1.length, 6);
  assert.notDeepEqual(tLv1, tWxp1, '同设备跨榜令牌彼此独立，无法从等级榜关联其余 4 榜');
  assert.notDeepEqual(tLv1, tLv2, '盐值轮换后令牌完全变化，无法跨日/改名追踪');
  assert.equal(ob.rankTokenOf('', 'level', SALT_A), null);
  assert.equal(ob.rankTokenFromHash('bad', 'level', SALT_A), null);

  // 清洗：过滤长度不是 6 的倍数或含非法字符的条目
  assert.equal(ob.cleanRankTokens({ s: 'bad', b: {} }), null);
  const rt = makeRankTokens(SALT_A, { level: { [IID_TOP]: 2 }, wxp: { [IID_TOP]: 5 } });
  const cleaned = ob.cleanRankTokens({ s: SALT_A, b: { ...rt.b, ach: '!!!bad!!!', streak: 'AAAA' } });
  assert.equal(cleaned.s, SALT_A);
  assert.equal(cleaned.b.level, rt.b.level);
  assert.equal(cleaned.b.ach, '');
  assert.equal(cleaned.b.streak, '');

  // 造 2000 人 rankTokens（5 榜 × 8 字节 × 2000 ≈ 80 KB）：超 48 KB 发布描述上限，但在 512 KB Pages 内
  const bigB = {};
  for (const k of ['level', 'wxp', 'wtok', 'streak', 'ach']) {
    const buf = Buffer.alloc(2000 * 6, 0x33);
    ob.rankTokenOf(IID_OUT, k, SALT_A).copy(buf, 1998 * 6);
    bigB[k] = buf.toString('base64url');
  }
  const bigBoard = { ...mock.board(), at: T0, total: 2000, rankTokens: { s: SALT_A, b: bigB } };
  const desc = ob.serializeBoard(bigBoard);
  assert.ok(Buffer.byteLength(desc, 'utf8') <= ob.MAX_BOARD_DESC_BYTES);
  const fromDesc = ob.parseBoardDescription(desc);
  assert.equal(fromDesc.ok, true);
  assert.equal(fromDesc.board.boards.level.length, 20, '发布描述超限时绝不为了 rankTokens 裁剪前 20 榜单');
  assert.equal(fromDesc.board.rankTokens, undefined);

  const pagesJson = ob.serializeBoardJson(bigBoard);
  assert.ok(Buffer.byteLength(pagesJson, 'utf8') <= ob.PAGES_MAX_BYTES);
  const fromPages = JSON.parse(pagesJson);
  assert.equal(fromPages.boards.level.length, 20);
  assert.deepEqual(ob.lookupRanksFromBoard(fromPages, IID_OUT, { now: () => T0 }), {
    level: 1999, wxp: 1999, wtok: 1999, streak: 1999, ach: 1999,
  });
});

test('hydrateBoardMe：绿区前 20 高亮、20 名外补行、不篡改缓存、始终剥离 rankTokens；复审 P2-1 跨周不混配旧名次与新分值', () => {
  const base = mock.board();
  const cleanBoards = Object.fromEntries(Object.entries(base.boards).map(([k, list]) => [k, list.map(e => ({ ...e, me: false }))]));
  const rawBoard = {
    ...base,
    at: T0,
    me: null,
    boards: cleanBoards,
    total: 120,
    rankTokens: makeRankTokens(SALT_A, {
      level: { [IID_TOP]: 2, [IID_OUT]: 37 },
      wxp: { [IID_TOP]: 11, [IID_OUT]: 52 },
      wtok: { [IID_TOP]: 4 },
      streak: { [IID_TOP]: 3, [IID_OUT]: 29 },
      ach: { [IID_TOP]: 7, [IID_OUT]: 41 },
    }),
  };

  // 1) 前 20 命中
  const topView = ob.hydrateBoardMe(rawBoard, samplePayload(IID_TOP, { nick: '绿区飞猫', lv: 25, wxp: 900 }), { now: () => T0 });
  assert.equal(topView.rankTokens, undefined);
  assert.equal(rawBoard.boards.level[1].me, false, '绝不修改缓存里的原榜单对象');
  assert.equal(topView.boards.level[1].me, true);
  assert.equal(topView.boards.level[0].me, false);
  assert.equal(topView.me.nick, '绿区飞猫');
  assert.deepEqual(topView.me.ranks, { level: 2, wxp: 11, wtok: 4, streak: 3, ach: 7 });
  const topVm = viewModel({ ...topView, boardReadOnly: true, isolated: true, uplinked: true }, 'level');
  assert.equal(topVm.beat, 118);
  assert.equal(topVm.meRow, null);
  const topHtml = pageHtml(topVm);
  assert.match(topHtml, /第 2 名/);
  assert.match(topHtml, /等级超过了<\/span> <b>118<\/b>/);
  assert.match(topHtml, /data-cmy="rename"/);
  assert.ok(!topHtml.includes('只读模式'));

  // 2) 20 名外命中
  const outView = ob.hydrateBoardMe(rawBoard, samplePayload(IID_OUT, { nick: '绿区小柴', lv: 12, wxp: 310, wtok: 0 }), { now: () => T0 });
  assert.equal(outView.me.ranks.level, 37);
  assert.equal(outView.me.ranks.wtok, null);
  const outVm = viewModel({ ...outView, boardReadOnly: true, isolated: true, uplinked: true }, 'level');
  assert.ok(outVm.meRow && outVm.meRow.rank === 37 && outVm.meRow.nick === '绿区小柴');
  const outHtml = pageHtml(outVm);
  assert.match(outHtml, /cmy-gap/);
  assert.match(outHtml, /第 37 名/);
  assert.match(outHtml, /未上榜/);

  // 3) 广场自动拿到绿区昵称与等级
  const sq = square.people({ ...outView, state: 'ok' }, null);
  assert.equal(sq[0].me, true);
  assert.equal(sq[0].nick, '绿区小柴');
  assert.equal(sq[0].lv, 12);

  // 4) 复审 Codex P2-1：黑板是上周快照、客户端已跨到下周一 → 清空上周 wxp/wtok 名次与本周分值，等级/连胜/成就保留
  const nextMonday = Date.UTC(2026, 11, 7, 2, 0, 0); // 2026-12-07 周一 北京 10:00
  const crossWeek = ob.hydrateBoardMe(rawBoard, samplePayload(IID_TOP, { nick: '绿区飞猫', lv: 25, wxp: 15, wtok: 5000 }), { now: () => nextMonday });
  assert.equal(crossWeek.me.ranks.level, 2);
  assert.equal(crossWeek.me.ranks.streak, 3);
  assert.equal(crossWeek.me.ranks.ach, 7);
  assert.equal(crossWeek.me.ranks.wxp, null, '跨周后不用上周本周活力名次配本周新分值');
  assert.equal(crossWeek.me.ranks.wtok, null, '跨周后不用上周本周 Token 名次配本周新分值');
  assert.equal(crossWeek.me.values.wxp, 0);
  assert.equal(crossWeek.me.values.wtok, 0);
  assert.equal(crossWeek.boards.wxp.some(e => e.me), false);
});

test('复审 Codex P2-2：readPagesBoard 按 UTF-8 字节数而非 UTF-16 字符数校验 512 KB 上限', async () => {
  // 200,000 个中文字符：UTF-16 length = 200,000 (< 524,288)，但 UTF-8 字节数 = 600,000 (> 524,288)
  const bigUtf8 = '{"v":1,"pad":"' + '中'.repeat(200000) + '"}';
  assert.ok(bigUtf8.length < ob.PAGES_MAX_BYTES);
  assert.ok(Buffer.byteLength(bigUtf8, 'utf8') > ob.PAGES_MAX_BYTES);
  const OX = require('../core/app-update/openx-config');
  const res = await ob.readPagesBoard({
    config: { fileSite: OX.fileSite, boardPagesUrl: OX.boardPagesUrl },
    now: () => T0,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => bigUtf8 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Pages 黑板过大');
});

test('client + 页面：绿区未入榜时区分「已配置待首次上报 / 已上报待汇总 / 真只读」，已入榜时完整显示我的位置', async () => {
  const dir = tmp();
  const cacheFile = path.join(dir, 'community', 'board-cache.json');
  const base = mock.board();
  const cleanBoards = Object.fromEntries(Object.entries(base.boards).map(([k, list]) => [k, list.map(e => ({ ...e, me: false }))]));
  let serverRankTokens = null;
  let cdSent = false;

  const client = C.createCommunityClient({
    now: () => T0,
    cacheFile,
    receiverAddress: {
      resolve: async () => ({ urls: ['http://10.9.9.9:18767'], boardReleaseId: 12887, openxReachable: true, pulseCloudDoc: DOC_CFG }),
    },
    buildPayload: () => samplePayload(IID_NEW, { nick: '新绿区员', lv: 9 }),
    fetchImpl: async () => { throw Object.assign(new Error('timeout'), { cause: { code: 'ETIMEDOUT' } }); },
    readBlackboard: async () => ({ ok: true, board: { ...base, at: T0, me: null, boards: cleanBoards, ...(serverRankTokens ? { rankTokens: serverRankTokens } : {}) } }),
    cloudDocUplink: {
      maybeSend: async () => { cdSent = true; return { sent: true }; },
      abort: () => {},
      hasSent: () => cdSent,
      status: () => ({ ok: cdSent, reason: '' }),
    },
  });

  // 阶段 1：已下发云文档但尚未首次上报
  const b1 = await client.getBoard({ force: true });
  assert.equal(b1.me, null);
  assert.equal(b1.uplinkReady, true);
  assert.equal(b1.mePending.nick, '新绿区员');
  assert.equal(b1.rankTokens, undefined);
  const html1 = pageHtml(viewModel(b1, 'level'));
  assert.match(html1, /data-cmy="rename"/);
  assert.match(html1, /首次上报并汇总后显示名次/);
  assert.ok(!html1.includes('只读模式'));

  // 阶段 2：完成一次云文档上报但整点黑板尚未刷新
  await client.pulse();
  const b2 = await client.getBoard({ cachedOnly: true });
  assert.equal(b2.uplinked, true);
  const html2 = pageHtml(viewModel(b2, 'level'));
  assert.match(html2, /匿名数据已上报，等待每小时榜单汇总后显示名次/);

  // 阶段 3：黄区收件机下一小时发布含该设备的 rankTokens
  serverRankTokens = makeRankTokens(SALT_A, {
    level: { [IID_NEW]: 28 }, wxp: { [IID_NEW]: 19 }, wtok: { [IID_NEW]: 31 }, streak: { [IID_NEW]: 14 }, ach: { [IID_NEW]: 22 },
  });
  const b3 = await client.getBoard({ force: true });
  assert.equal(b3.rankTokens, undefined);
  assert.equal(b3.me.nick, '新绿区员');
  assert.deepEqual(b3.me.ranks, { level: 28, wxp: 19, wtok: 31, streak: 14, ach: 22 });
  const html3 = pageHtml(viewModel(b3, 'level'));
  assert.match(html3, /第 28 名/);
  assert.match(html3, /cmy-gap/);
  assert.ok(!html3.includes('等待每小时榜单汇总'));
});

test('复审 Codex P1-1/P1-2/P1-3：改名最小间隔 35 分钟、撞在途旧心跳自动补发最新名、切回直连或刹车绝不误写云文档', async () => {
  assert.ok(URGENT_MIN_GAP_MS >= 35 * 60 * 1000, '默认加急间隔必须大于收件机 30 分钟去重窗');
  let t = T0;
  const writes = [];
  let releaseFirst = null;
  const up = createCloudDocsUplink({
    allowedHost: DOC_CFG.host,
    now: () => t,
    firstDelayMs: 1000,
    periodMs: 2 * 60 * 60 * 1000,
    urgentMinGapMs: URGENT_MIN_GAP_MS,
    sendPulse: (p) => {
      if (writes.length === 0) {
        return new Promise(resolve => {
          writes.push({ nick: p.nick, at: t });
          releaseFirst = () => resolve({ ok: true, cellKey: 'r1_c1' });
        });
      }
      writes.push({ nick: p.nick, at: t });
      return Promise.resolve({ ok: true, cellKey: 'r1_c1' });
    },
    logger: { info() {}, warn() {} },
  });

  // 复审 P1-2：定时旧心跳在途时连续改名两次 → 在途完成后自动补发最新昵称（合并丢弃中间旧名）
  t += 1000;
  const pScheduled = up.maybeSend(samplePayload(IID_NEW, { nick: '旧名' }), DOC_CFG);
  const pUrgent1 = up.maybeSend(samplePayload(IID_NEW, { nick: '中间名' }), DOC_CFG, { urgent: true });
  const pUrgent2 = up.maybeSend(samplePayload(IID_NEW, { nick: '最新名' }), DOC_CFG, { urgent: true });
  releaseFirst();
  assert.equal((await pScheduled).sent, true);
  assert.equal((await pUrgent1).sent, true);
  assert.equal((await pUrgent2).sent, true);
  assert.deepEqual(writes.map(w => w.nick), ['旧名', '最新名'], '绝不丢最新名，也不多余发中间名');

  // 34 分钟内再改名被 35 分钟节流拦下；满 35 分钟放行
  t += 34 * 60 * 1000;
  assert.equal((await up.maybeSend(samplePayload(IID_NEW, { nick: '又改' }), DOC_CFG, { urgent: true })).reason, 'not-due');
  t += 1 * 60 * 1000;
  assert.equal((await up.maybeSend(samplePayload(IID_NEW, { nick: '又改' }), DOC_CFG, { urgent: true })).sent, true);

  // 复审 P1-3：nudgeUplink 等待 addressInfo 期间恢复直连，发送前重验隔离态并中止云文档写入
  let resolveAddr = null;
  let directOk = false;
  let cdCalls = 0, cdAborts = 0;
  const client = C.createCommunityClient({
    now: () => t,
    receiverAddress: {
      resolve: () => {
        if (resolveAddr === 'WAIT') {
          return new Promise(r => { resolveAddr = () => r({ urls: ['http://10.9.9.9:18767'], boardReleaseId: 12887, openxReachable: true, pulseCloudDoc: DOC_CFG }); });
        }
        return Promise.resolve({ urls: ['http://10.9.9.9:18767'], boardReleaseId: 12887, openxReachable: true, pulseCloudDoc: DOC_CFG });
      },
    },
    buildPayload: () => samplePayload(IID_NEW, { nick: '切换测试' }),
    fetchImpl: async () => {
      if (!directOk) throw Object.assign(new Error('timeout'), { cause: { code: 'ETIMEDOUT' } });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, board: mock.board(), boards: mock.board().boards }) };
    },
    readBlackboard: async () => ({ ok: true, board: { ...mock.board(), at: t, me: null } }),
    cloudDocUplink: {
      maybeSend: async () => { cdCalls += 1; return { sent: true }; },
      abort: () => { cdAborts += 1; },
      hasSent: () => false,
      status: () => ({ ok: false, reason: '' }),
    },
  });
  // 未实证隔离前（即使有旧只读缓存）不触发 nudge
  assert.equal((await client.nudgeUplink()).reason, 'not-isolated');
  // 实证绿区隔离
  await client.getBoard({ force: true });
  // 开始 nudge，并在等待 addressInfo 期间恢复黄区直连
  resolveAddr = 'WAIT';
  const nudgeP = client.nudgeUplink();
  directOk = true;
  await client.pulse();
  assert.ok(cdAborts >= 1, '恢复直连应主动中止在途/排队云文档上行');
  resolveAddr();
  const nudgeRes = await nudgeP;
  assert.equal(nudgeRes.sent, false);
  assert.equal(cdCalls, 0, '等待期间已恢复直连，绝不能再误写云文档');

  // 正常绿区隔离态下 set-nickname 触发加急覆写
  const dir = tmp();
  let curNick = '初名';
  const svcCalls = [];
  const svc = createCommunityService({
    dataDir: dir,
    edition: 'public',
    version: '5.6.184',
    now: () => t,
    isEnabled: () => true,
    setEnabledFlag: async () => {},
    receiverAddress: {
      resolve: async () => ({ urls: ['http://10.9.9.9:18767'], boardReleaseId: 12887, openxReachable: true, pulseCloudDoc: DOC_CFG }),
    },
    profileController: {
      profile: {
        get state() { return { xp: 100, days: {}, unlocked: {}, nickname: curNick }; },
        setNickname(n) { curNick = n; },
      },
      petRole: () => '07-shiba',
      dayTokens: () => ({}),
      lastUsedAt: () => t,
    },
    fetchImpl: async () => { throw Object.assign(new Error('timeout'), { cause: { code: 'ETIMEDOUT' } }); },
    clientOptions: {
      readBlackboard: async () => ({ ok: true, board: { ...mock.board(), at: t, me: null } }),
      cloudDocUplink: {
        maybeSend: async (p, _cfg, opts) => { svcCalls.push({ nick: p.nick, urgent: !!(opts && opts.urgent) }); return { sent: true }; },
        abort: () => {},
        hasSent: () => svcCalls.length > 0,
        status: () => ({ ok: true, reason: '' }),
      },
    },
  });
  await svc.client.getBoard({ force: true });
  const r = svc.handlers['set-nickname']({ name: '改后昵称' });
  assert.equal(r.ok, true);
  assert.equal(r.nick, '改后昵称');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(svcCalls.length, 1);
  assert.deepEqual(svcCalls[0], { nick: '改后昵称', urgent: true });
});

test('发布器：传 includeRanks: true 给 store.board，rankTokens 变化触发重新发布到 Pages', async () => {
  const boardCalls = [];
  const pagesWrites = [];
  let rt = makeRankTokens(SALT_A, { level: { [IID_TOP]: 1 } });
  const pub = createBoardPublisher({
    now: () => T0,
    host: {
      isHost: () => true,
      store: {
        readSettings: () => ({ paused: false }),
        board: (iid, opts) => {
          boardCalls.push({ iid, opts });
          return { ...mock.board(), at: T0, ...(opts && opts.includeRanks ? { rankTokens: rt } : {}) };
        },
      },
    },
    receiverAddress: { resolve: async () => ({ boardReleaseId: 12887 }) },
    findEdgeFn: () => 'msedge.exe',
    logger: { info() {}, warn() {} },
    runInEdge: async () => ({ ok: true, value: { ok: true } }),
    pagesWriter: { write: async json => { pagesWrites.push(JSON.parse(json)); return { ok: true, commit: 'c1' }; } },
  });

  await pub.publishOnce();
  assert.equal(boardCalls[0].opts.includeRanks, true);
  assert.equal(ob.lookupRanksFromBoard(pagesWrites[0], IID_TOP, { now: () => T0 }).level, 1);

  // 仅新增一位 20 名外用户进 rankTokens（盐值随之变化）：签名变化，必须触发新一轮发布
  rt = makeRankTokens(SALT_B, { level: { [IID_TOP]: 1, [IID_OUT]: 45 } });
  const r2 = await pub.publishOnce();
  assert.equal(r2.ok, true);
  assert.equal(pagesWrites.length, 2);
  assert.equal(ob.lookupRanksFromBoard(pagesWrites[1], IID_OUT, { now: () => T0 }).level, 45);
});

test('复审 Codex r2 P1-2/P1-3/P2-1：跨 abort 不丢新代队列、连续加急不绕过 35 分钟节流、晚到旧黑板绝不覆盖新直连', async () => {
  // 1) 跨 abort 不清掉新代次排队，且加急撞上加急不再连续绕过 35 分钟节流
  let t = T0;
  const sent = [];
  const resolvers = [];
  const up = createCloudDocsUplink({
    allowedHost: DOC_CFG.host,
    now: () => t,
    firstDelayMs: 1000,
    periodMs: 2 * 60 * 60 * 1000,
    urgentMinGapMs: URGENT_MIN_GAP_MS,
    sendPulse: (p, _cfg, { signal }) => new Promise(resolve => {
      sent.push(p.nick);
      const finish = res => resolve(res);
      resolvers.push(finish);
      signal.addEventListener('abort', () => finish({ ok: false, aborted: true }), { once: true });
    }),
    logger: { info() {}, warn() {} },
  });
  t += 1000;
  // 旧代次定时发送在途 + 排队改名 → abort()
  const oldSched = up.maybeSend(samplePayload(IID_NEW, { nick: '代1旧名' }), DOC_CFG);
  const oldQueued = up.maybeSend(samplePayload(IID_NEW, { nick: '代1改名' }), DOC_CFG, { urgent: true });
  up.abort();
  // 新代次立刻发起定时发送 + 排队新改名（此时旧代次的 .then 回调尚未或刚要执行）
  const newSched = up.maybeSend(samplePayload(IID_NEW, { nick: '代2旧名' }), DOC_CFG);
  const newQueued = up.maybeSend(samplePayload(IID_NEW, { nick: '代2新名' }), DOC_CFG, { urgent: true });
  assert.equal((await oldSched).reason, 'aborted');
  assert.equal((await oldQueued).reason, 'aborted');
  // 放行代 2 的定时发送，代 2 排队的新改名必须补发，不被代 1 旧回调误清
  resolvers[1]({ ok: true, cellKey: 'r1_c1' });
  assert.equal((await newSched).sent, true);
  // 此时代 2 补发的加急发送已在途；若在途期间用户再次改名，不得再次绕过 35 分钟节流
  await new Promise(r => setImmediate(r));
  const chainUrgent = up.maybeSend(samplePayload(IID_NEW, { nick: '连点绕过名' }), DOC_CFG, { urgent: true });
  resolvers[2]({ ok: true, cellKey: 'r1_c1' });
  assert.equal((await newQueued).sent, true);
  const chainRes = await chainUrgent;
  assert.equal(chainRes.sent, false);
  assert.equal(chainRes.reason, 'not-due', '加急撞加急必须受 35 分钟节流约束');
  assert.deepEqual(sent, ['代1旧名', '代2旧名', '代2新名']);

  // 2) 复审 Codex r2 P1-3：旧黑板请求晚于新直连返回 → 被按请求代次丢弃，绝不覆盖直连缓存也不再放行云文档写入
  let directOk = false;
  let releaseSlowBb = null;
  let bbAborted = false;
  let cdCalls = 0;
  const directBoard = { ...mock.board(), online: 99, at: T0 + 5000 };
  const slowBlackboard = { ...mock.board(), online: 11, at: T0, me: null };
  const client = C.createCommunityClient({
    now: () => T0 + 5000,
    receiverAddress: {
      resolve: async () => ({ urls: ['http://10.9.9.9:18767'], boardReleaseId: 12887, openxReachable: true, pulseCloudDoc: DOC_CFG }),
    },
    buildPayload: () => samplePayload(IID_NEW, { nick: '直连恢复' }),
    fetchImpl: async () => {
      if (!directOk) throw Object.assign(new Error('timeout'), { cause: { code: 'ETIMEDOUT' } });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, board: directBoard, ...directBoard }) };
    },
    readBlackboard: ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { bbAborted = true; }, { once: true });
      // 模拟一个不遵守 signal 仍延迟返回 ok 的旧黑板读回
      releaseSlowBb = () => resolve({ ok: true, board: slowBlackboard });
    }),
    cloudDocUplink: {
      maybeSend: async () => { cdCalls += 1; return { sent: true }; },
      abort: () => {},
      hasSent: () => false,
      status: () => ({ ok: false, reason: '' }),
    },
  });

  // 先在隔离态发起 getBoard()，停在慢黑板读回
  const slowGet = client.getBoard({ force: true });
  while (!releaseSlowBb) await new Promise(r => setTimeout(r, 5));
  // 期间恢复黄区直连并成功拿到新榜单（online=99）
  directOk = true;
  const fresh = await client.getBoard({ force: true });
  assert.equal(fresh.online, 99);
  assert.equal(fresh.boardReadOnly, undefined);
  assert.equal(bbAborted, true, '恢复直连应中止在途黑板请求');
  // 此时旧黑板晚到返回 ok → 必须丢弃，不覆盖缓存也不恢复 isolatedAt
  releaseSlowBb();
  const slowRes = await slowGet;
  assert.equal(slowRes.online, 99);
  assert.equal(slowRes.boardReadOnly, undefined);
  const after = await client.getBoard({ cachedOnly: true });
  assert.equal(after.online, 99);
  assert.equal(after.boardReadOnly, undefined);
  assert.equal((await client.nudgeUplink()).reason, 'not-isolated');
  assert.equal(cdCalls, 0);
});

test('i18n 英文词典覆盖新增的绿区我的位置提示语', () => {
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en', 'community.json'), 'utf8'));
  assert.ok(en['匿名数据已上报，等待每小时榜单汇总后显示名次']);
  assert.ok(en['已接入定时匿名汇总，首次上报并汇总后显示名次']);
});
