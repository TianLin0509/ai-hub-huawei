'use strict';
// MR 3（可选）回归测试：团队页直接提问（不占主页会话）、收到回复就地展开并触发 direct-reply 通知。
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

test('direct-ask: 不开主页会话直接向队友提问，回复直接落到 threadsOf 并触发 direct-reply 通知', async () => {
  const aEnv = mkDir('tm-ask-a-'), bEnv = mkDir('tm-ask-b-');
  const servers = [], noticesA = [];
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
    const bridge = { ready: async () => ({ listening: true, port }), listening: () => true, myIp: () => '127.0.0.1', myPort: () => port, crews: () => [] };
    svc = createTeammatesService({ dataDir: env.dataDir, appVersion: '5.6.251', profile: () => ({ nick }), bridge: () => bridge, ...extra });
    svc.start();
    return svc;
  }
  const A = await startSide(aEnv, '队友甲', { onNotice: n => noticesA.push(n) });
  const B = await startSide(bEnv, '队友乙', {
    runVisitor: async req => { req.onSession?.('vis-direct-1'); req.onSent?.('b0'); return { sessionId: 'vis-direct-1', text: '直接答复：端口 18768' }; },
  });
  try {
    const inv = await A.handlers['invite-create']();
    await B.handlers.join({ text: inv.line });
    await Promise.all([A.helloAll(), B.helloAll()]);
    const bId = A.snapshot().mates[0].id;
    const asked = await A.handlers['direct-ask']({ mateId: bId, text: '端口是多少？' });
    assert.equal(asked.ok, true);
    for (let i = 0; i < 60; i++) {
      await B.tick();
      const rec = A._state().records.find(r => r.mid === asked.mid);
      if (rec && rec.state === 'replied') break;
      await new Promise(r => setTimeout(r, 30));
    }
    const row = A.snapshot().threads[bId].find(r => r.latestMid === asked.mid);
    assert.equal(row.direct, true);
    assert.equal(row.canOpen, false);
    assert.equal(row.state, 'replied');
    assert.equal(row.replyText, '直接答复：端口 18768');
    assert.ok(noticesA.some(n => n.kind === 'direct-reply'));
  } finally {
    try { A.stop(); } catch {}
    try { B.stop(); } catch {}
    await Promise.all(servers.map(s => new Promise(r => { s.closeAllConnections?.(); s.close(r); })));
    aEnv.cleanup(); bEnv.cleanup();
  }
});
