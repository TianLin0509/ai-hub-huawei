'use strict';
// 团队页 v3（2026-12-08）：团队页按「对话」展示往来。
// 每个对话带编号，对方按「队友:分身#对话」分别复用来访会话；同一对话追问接着同一个会话，新对话新开会话；
// 升级前的老对话（没有编号）用 conv='none' 追问，仍落在原来的分组、对方接着共用的会话；按对话记已读。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createTeammatesService } = require('../core/teammates/service');

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

test('团队页多对话：按对话编号分别复用对方来访会话，快照按对话归组，逐轮内容与按对话已读', async () => {
  const aEnv = mkDir('tm-conv-a-'), bEnv = mkDir('tm-conv-b-');
  const servers = [];
  const visits = []; // 接待方每次起会话收到的 sessionId（空 = 新开）
  let nextSid = 0;
  async function startSide(env, nick, extra = {}) {
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body: Buffer.concat(chunks), remoteIp: '127.0.0.1' });
          res.statusCode = r.status || 200;
          if (Buffer.isBuffer(r.body)) res.end(r.body);
          else if (r.body !== undefined) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); }
          else res.end();
        } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    servers.push(srv);
    const bridge = { ready: async () => ({ listening: true, port }), listening: () => true, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.272', profile: () => ({ nick }), bridge: () => bridge, ...extra });
    svc.start();
    return svc;
  }
  const A = await startSide(aEnv, '队友甲');
  const B = await startSide(bEnv, '队友乙', {
    runVisitor: async req => {
      visits.push(req.sessionId || '');
      const sid = req.sessionId || `vis-${++nextSid}`;
      req.onSession?.(sid); req.onSent?.('b0');
      return { sessionId: sid, text: `答：${sid}` };
    },
  });
  async function ask(payload) {
    const r = await A.handlers['direct-ask'](payload);
    assert.equal(r.ok, true);
    for (let i = 0; i < 80; i++) {
      await B.tick();
      const rec = A._state().records.find(x => x.mid === r.mid);
      if (rec && rec.state === 'replied') break;
      await new Promise(res => setTimeout(res, 25));
    }
    return r;
  }
  try {
    const inv = await A.handlers['invite-create']();
    await B.handlers.join({ text: inv.line });
    await Promise.all([A.helloAll(), B.helloAll()]);
    const bId = A.snapshot().mates[0].id;
    const avatarId = A.snapshot().mates[0].avatars[0].id;
    assert.equal(A.snapshot().mates[0].multiThread, true, '新版对方声明支持多对话');

    // 升级前留下的老记录：没有对话编号（模拟），按分身归成一个老对话
    const old = await ask({ mateId: bId, avatarId, text: '老问题', conv: 'none' });
    assert.equal(old.conv, '');
    // 新对话一：两轮
    const c1 = await ask({ mateId: bId, avatarId, text: '对话一 第一问' });
    assert.match(c1.conv, /^[0-9a-f]{16}$/);
    await ask({ mateId: bId, avatarId, text: '对话一 追问', conv: c1.conv });
    // 新对话二
    const c2 = await ask({ mateId: bId, avatarId, text: '对话二 第一问' });
    assert.notEqual(c2.conv, c1.conv);
    // 老对话追问
    await ask({ mateId: bId, avatarId, text: '老问题 追问', conv: 'none' });

    // 接待方：老对话一个会话、对话一一个会话（追问复用）、对话二一个会话
    assert.deepEqual(visits, ['', '', 'vis-2', '', 'vis-1']);
    const keys = Object.keys(B._state().threads).sort();
    assert.equal(keys.length, 3);
    assert.ok(keys.some(k => k.endsWith('#' + c1.conv)) && keys.some(k => k.endsWith('#' + c2.conv)) && keys.some(k => !k.includes('#')));
    assert.equal(B.snapshot().mates[0].boundAvatarIds.length, 1, '同一分身的多个对话只算一个分身');

    // 发问方：快照按对话归组
    const convs = A.snapshot().convs[bId];
    assert.equal(convs.length, 3);
    const byId = Object.fromEntries(convs.map(c => [c.id, c]));
    assert.equal(byId['c-' + c1.conv].count, 2);
    assert.equal(byId['c-' + c1.conv].title, '对话一 第一问');
    assert.equal(byId['c-' + c2.conv].count, 1);
    assert.equal(byId.old.count, 2);
    assert.ok(convs.every(c => c.dir === 'out' && !c.busy && c.state === 'replied'));
    // 逐轮内容
    const t = await A.handlers['conv-turns']({ mateId: bId, conv: 'c-' + c1.conv });
    assert.deepEqual(t.turns.map(x => [x.q, x.a]), [['对话一 第一问', '答：vis-2'], ['对话一 追问', '答：vis-2']]);
    assert.ok(t.turns.every(x => x.took >= 0 && x.aAt > 0));
    // 接待方看到的来问按来访会话归组
    const inConvs = B.snapshot().convs[B.snapshot().mates[0].id];
    assert.equal(inConvs.length, 3);
    assert.ok(inConvs.every(c => c.dir === 'in' && c.sessionId && /^in-[0-9a-f]{16}$/.test(c.id)));
    // 来问的对话编号在接下时就定好：记录上的编号与起会话无关，同一复用键的多次来问同一个编号
    const inRecs = B._state().records.filter(r => r.dir === 'in');
    assert.ok(inRecs.every(r => /^[0-9a-f]{16}$/.test(r.inConv)));
    assert.equal(new Set(inRecs.map(r => r.inConv)).size, 3);

    // 按对话已读：读了对话一，其余仍未读；整位队友已读后全清
    // 未读按「有新内容的对话个数」计：左栏目录与导航红点同一个口径
    assert.equal(A.snapshot().mates[0].unread, 3);
    assert.equal(A.snapshot().unread, 3);
    await A.handlers['mark-read']({ mateId: bId, conv: 'c-' + c1.conv });
    assert.equal(A.snapshot().convs[bId].find(c => c.id === 'c-' + c1.conv).unread, 0);
    assert.equal(A.snapshot().mates[0].unread, 2);
    await A.handlers['mark-read']({ mateId: bId });
    assert.equal(A.snapshot().mates[0].unread, 0);

    // 告知（无需回复）送达后不算「在等回复」
    const told = await A.handlers['direct-ask']({ mateId: bId, avatarId, text: '明天停电', type: 'tell', conv: c2.conv });
    assert.equal(told.ok, true);
    for (let i = 0; i < 80 && A._state().records.find(x => x.mid === told.mid).state === 'queued'; i++) await new Promise(res => setTimeout(res, 25));
    const c2After = A.snapshot().convs[bId].find(c => c.id === 'c-' + c2.conv);
    assert.equal(c2After.count, 2);
    assert.equal(c2After.state, 'delivered');
    assert.equal(c2After.busy, false);
    // 重置话题：按分身清掉该分身下所有对话的复用
    const r = await B.handlers['reset-thread']({ mateId: B.snapshot().mates[0].id, avatarId });
    assert.equal(r.cleared, 3);
    assert.equal(Object.keys(B._state().threads).length, 0);
    assert.equal(Object.keys(B._state().threadConv).length, 0, '重置话题后下次来问进新对话');
  } finally {
    try { A.stop(); } catch {}
    try { B.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    aEnv.cleanup(); bEnv.cleanup();
  }
});
