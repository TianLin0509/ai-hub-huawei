'use strict';
// MR 2 回归测试：停止来访、重置话题、取消/重试排队提问、网卡与防火墙自助控制、独立 pick-dir、提醒总线契约。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createTeammatesService } = require('../core/teammates/service');
const { createTeammatesMain } = require('../main/teammates-service');
const { createCrewService } = require('../core/community-crew/service');
const { NoticeBus } = require('../core/company-assistant/notice-bus');

function mkDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'hub-data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

async function makePair(optsA = {}, optsB = {}) {
  const aEnv = mkDir('tm-ctl-a-');
  const bEnv = mkDir('tm-ctl-b-');
  const servers = [];
  async function startSide(env, nick, extra = {}) {
    let svc = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks);
        try {
          const r = await svc.handle({ pathname: new URL(req.url, 'http://127.0.0.1').pathname, headers: req.headers, body, remoteIp: '127.0.0.1' });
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
    const { bridge: bridgeExtra, ...restExtra } = extra;
    const bridge = {
      ready: async () => ({ listening: true, port }),
      listening: () => true,
      myIp: () => '127.0.0.1',
      myPort: () => port,
      ipCandidates: () => ['10.2.3.4', '10.2.3.5'],
      ipOverride: () => '',
      crews: () => [],
      ...(bridgeExtra || {}),
    };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.251', profile: () => ({ nick }), bridge: () => bridge, ...restExtra });
    svc.start();
    return { svc, env, port, bridge };
  }
  const A = await startSide(aEnv, '队友甲', optsA);
  const B = await startSide(bEnv, '队友乙', optsB);
  const cleanup = async () => {
    try { A.svc.stop(); } catch {}
    try { B.svc.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    aEnv.cleanup(); bEnv.cleanup();
  };
  try {
    const inv = await A.svc.handlers['invite-create']();
    await B.svc.handlers.join({ text: inv.line });
    await Promise.all([A.svc.helloAll(), B.svc.helloAll()]);
  } catch (e) { await cleanup(); throw e; }
  return { A, B, cleanup };
}

test('运维控制：stop-visitor / reset-thread / cancel-ask / retry-ask / set-ip / open-firewall / pick-dir / NoticeBus', async () => {
  const stoppedB = [];
  let holdVisitor = false, releaseVisitor = null, visitorSeq = 0, fwCalled = 0, ipOver = '';
  const pair = await makePair({
    bridge: {
      ipCandidates: () => ['10.2.3.4', '10.2.3.5'],
      ipOverride: () => ipOver,
      setIp: ip => { ipOver = ip; return { ok: true, ip: ip || '10.2.3.4', ipOverride: ip }; },
      openFirewall: async () => { fwCalled += 1; return { ok: true }; },
    },
  }, {
    stopSessionNow: sid => stoppedB.push(sid),
    closeSession: async () => true,
    runVisitor: async req => {
      const sid = req.sessionId || ('vis-' + (++visitorSeq));
      req.onSession?.(sid);
      req.onSent?.('b0');
      if (holdVisitor) await new Promise(resolve => { releaseVisitor = resolve; });
      return { sessionId: sid, text: '答复：端口 18768' };
    },
  });
  try {
    const bId = pair.A.svc.snapshot().mates[0].id;
    const aIdOnB = pair.B.svc.snapshot().mates[0].id;

    // 1) 建立一次正常会话绑定，随后 reset-thread 清理绑定
    await pair.A.svc.send({ fromSessionId: 's-a1', to: bId, text: '首次发问' });
    for (let i = 0; i < 60; i++) {
      await pair.B.svc.tick();
      if (pair.B.svc.snapshot().mates[0].hasThread && pair.A.svc._state().records.some(r => r.replyText)) break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(pair.B.svc.snapshot().mates[0].hasThread, true);
    assert.equal(pair.B.svc.handlers['reset-thread']({ mateId: aIdOnB }).cleared, 1);
    assert.equal(pair.B.svc.snapshot().mates[0].hasThread, false);

    // 2) stop-visitor：拒绝任意非来访会话，停止真实来访会话且迟到 resolve 不覆盖本机原因
    assert.throws(() => pair.B.svc.handlers['stop-visitor']({ sessionId: 'user-private-session' }), /没有找到对应的来访会话/);
    holdVisitor = true;
    const asked2 = await pair.A.svc.send({ fromSessionId: 's-a2', to: bId, text: '长任务请等我停' });
    let activeSid = '';
    for (let i = 0; i < 40; i++) {
      const r = pair.B.svc._state().records.find(x => x.dir === 'in' && x.state === 'answering' && x.sessionId);
      if (r) { activeSid = r.sessionId; break; }
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(activeSid && activeSid !== 'vis-1');
    assert.throws(() => pair.B.svc.handlers['reset-thread']({ mateId: aIdOnB }), /正在作答/);
    pair.B.svc.handlers['stop-visitor']({ sessionId: activeSid });
    assert.ok(stoppedB.includes(activeSid));
    const localRec = pair.B.svc._state().records.find(r => r.dir === 'in' && r.sessionId === activeSid);
    assert.equal(localRec.reason, '已手动停止来访作答');
    releaseVisitor?.();
    holdVisitor = false;
    for (let i = 0; i < 60; i++) {
      await pair.B.svc.tick();
      const rec2 = pair.A.svc._state().records.find(r => r.mid === asked2.mid);
      if (rec2 && rec2.state === 'failed') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const rec2 = pair.A.svc._state().records.find(r => r.mid === asked2.mid);
    assert.equal(rec2.reason, '对方手动停止了这次来访作答');
    assert.equal(localRec.reason, '已手动停止来访作答');

    // 3) cancel-ask & retry-ask
    const sA = pair.A.svc._state();
    const fakeMid = '0123456789abcdef01234567';
    sA.records.push({ mid: fakeMid, dir: 'out', type: 'ask', mateId: bId, mateName: '队友乙', avatarId: '', avatarName: '', text: '排队后取消再重试', fromSessionId: 's-a3', fromTitle: '我的会话', at: Date.now(), state: 'queued', reason: '' });
    sA.outbox.push({ oid: 'oid-cancel-1', mid: fakeMid, to: bId, body: { type: 'mate-ask', mid: fakeMid, text: '排队后取消再重试' }, at: Date.now(), exp: Date.now() + 3600e3, tries: 1, nextAt: Date.now() + 600000, recordMid: fakeMid });
    pair.A.svc.handlers['cancel-ask']({ mid: fakeMid });
    assert.equal(pair.A.svc._state().records.find(r => r.mid === fakeMid).reason, '已取消发送');
    assert.equal(pair.A.svc._state().outbox.some(x => x.recordMid === fakeMid), false);
    const retried = await pair.A.svc.handlers['retry-ask']({ mid: fakeMid });
    assert.equal(retried.ok, true);
    assert.notEqual(retried.mid, fakeMid);

    assert.deepEqual(pair.A.svc.snapshot().me.ipCandidates, ['10.2.3.4', '10.2.3.5']);
    pair.A.svc.handlers['set-ip']({ ip: '10.2.3.5' });
    assert.equal(pair.A.svc.snapshot().me.ipOverride, '10.2.3.5');
    await pair.A.svc.handlers['open-firewall']();
    assert.equal(fwCalled, 1);

    const crewEnv = mkDir('tm-ctl-crew-');
    try {
      let crewFw = 0;
      const crew = createCrewService({
        dataDir: crewEnv.dataDir, legacyPassive: true,
        ipCandidates: () => ['10.9.8.7', '10.9.8.8'],
        httpServerFactory: () => ({ start: async () => ({ listening: true, port: 18768 }), stop: async () => {}, status: () => ({ listening: true, port: 18768 }) }),
        portFirewall: async port => { crewFw = port; return { ok: true, port }; },
      });
      assert.equal(crew.mateBridge.setIp('10.9.8.8').ip, '10.9.8.8');
      assert.throws(() => crew.mateBridge.setIp('8.8.8.8'), /内网 IP/);
      assert.equal((await crew.mateBridge.openFirewall()).ok, true);
      assert.equal(crewFw, 18768);
      assert.equal(crew.handlers['open-firewall']().state, 'legacy-off');
      crew.stop();
    } finally { crewEnv.cleanup(); }

    // 5) teammates:pick-dir & NoticeBus 契约
    const mainEnv = mkDir('tm-ctl-main-');
    try {
      const reg = new Map();
      const mainSvc = createTeammatesMain({ dataDir: mainEnv.dataDir, crew: () => null, pickDir: async () => ({ ok: true, path: 'D:\\picked' }) });
      mainSvc.registerIpc({ handle: (ch, fn) => reg.set(ch, fn) });
      assert.deepEqual(await reg.get('teammates:pick-dir')(), { ok: true, path: 'D:\\picked' });
      mainSvc.stop();
    } finally { mainEnv.cleanup(); }

    const bus = new NoticeBus();
    const got = [];
    bus.on('notice', x => got.push(x));
    assert.equal(bus.publish({ id: 'teammates:mate-added:m1:1', kind: 'crew', notify: true, cta: '查看', sessionId: 'teammates:m1', title: '新增队友', text: '测试' }), true);
    assert.equal(got.length, 1);
  } finally { await pair.cleanup(); }
});
