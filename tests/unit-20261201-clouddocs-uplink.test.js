'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const EventEmitter = require('node:events');
const { createCloudDocsUplink, BACKOFF_MIN_MS, BACKOFF_MAX_MS } = require('../core/community/clouddocs-uplink');
const { createCloudDocsTransport, parseJwtExpMs } = require('../main/community-clouddocs-transport');
const { createCommunityClient } = require('../core/community/client');
const { parseReceiverJson, readCache, createReceiverAddress } = require('../core/feedback-receiver-address');
const { writeVarUint, writeVarString, writeVarBytes, decodeHocuspocusFrame, parseSheetState } = require('../core/community/clouddocs-yjs');

const HOST = 'clouddocs.example.test';
const DOC_CFG = {
  docId: '11111111-2222-3333-4444-555555555555',
  sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  host: HOST,
  code: 'TestCode9',
  appId: 'app-id-test-0001',
};
const IID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const PULSE = {
  v: 1, iid: IID, ed: 'public', ver: '5.6.178', nick: '测绿', pet: 'cat',
  lv: 3, ach: 1, wxp: 50, wtok: 2000, streak: 1, days7: 2, act: 1, zone: 'green',
};

function makeJwt(expSec) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
  return `${h}.${p}.sig`;
}

function makeMinimalSheetBuf() {
  const out = [];
  const structs = [];
  const client = 700;
  let clock = 0;
  const addRoot = (sub, ytype) => {
    const c0 = clock++;
    const b = [0x27]; writeVarUint(b, 1); writeVarString(b, 'sheetData'); writeVarString(b, sub); writeVarUint(b, ytype);
    structs.push(b);
    return { client, clock: c0 };
  };
  const rId = addRoot('rowData', 0);
  const cId = addRoot('columnData', 0);
  addRoot('cellData', 1);
  const addAxis = (axisId, list) => {
    let prev = null;
    for (const s of list) {
      const mc = clock++;
      const mb = prev ? [0x87] : [0x07];
      if (prev) { writeVarUint(mb, prev.client); writeVarUint(mb, prev.clock); }
      else { writeVarUint(mb, 0); writeVarUint(mb, axisId.client); writeVarUint(mb, axisId.clock); }
      writeVarUint(mb, 1);
      structs.push(mb);
      prev = { client, clock: mc };
      clock++;
      const ib = [0x28]; writeVarUint(ib, 0); writeVarUint(ib, client); writeVarUint(ib, mc); writeVarString(ib, 'id'); writeVarUint(ib, 1); ib.push(119); writeVarString(ib, s);
      structs.push(ib);
    }
  };
  addAxis(rId, ['hdr', 'row1', 'row2']);
  addAxis(cId, ['colA', 'colB']);
  writeVarUint(out, 1); writeVarUint(out, structs.length); writeVarUint(out, client); writeVarUint(out, 0);
  for (const s of structs) for (const x of s) out.push(x);
  writeVarUint(out, 0);
  return Buffer.from(out);
}

function makeServerFrame(targetId, type, ...rest) {
  const out = [];
  writeVarString(out, targetId);
  writeVarUint(out, type);
  if (type === 2) { writeVarUint(out, rest[0]); if (rest[1]) writeVarString(out, rest[1]); }
  else if (type === 0) { writeVarUint(out, rest[0]); writeVarBytes(out, rest[1]); }
  else if (type === 8) { writeVarUint(out, rest[0] === undefined ? 1 : rest[0]); }
  return Buffer.from(out);
}

describe('clouddocs-uplink 与 transport', () => {
  it('sign-out closes an in-flight WebSocket and prevents authentication or further writes', { timeout: 2000 }, async () => {
    const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
    const state = zlib.gzipSync(makeMinimalSheetBuf()).toString('base64');
    for (const stopDuring of ['handshake', 'first update']) {
      let transport, paused = false, socket;
      const sent = [];
      const logout = () => { paused = true; transport.clearCache(); };
      class FakeWs extends EventEmitter {
        constructor() {
          super();
          socket = this;
          setImmediate(() => {
            if (stopDuring === 'handshake') logout();
            this.emit('open');
          });
        }
        send(buf) {
          const f = decodeHocuspocusFrame(buf);
          sent.push(f);
          if (f.type === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
          if (f.type === 0 && f.syncType === 0) setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([0, 0]))));
          if (f.type === 0 && f.syncType === 2) logout();
        }
        close() { this.closed = true; }
      }
      transport = createCloudDocsTransport({ allowedHost: HOST, w3Paused: () => paused, findEdgeFn: () => 'fixture-edge',
        runInEdge: async () => ({ ok: true, value: { ready: true, ok: true, userId: 'fixture', token: makeJwt(Math.floor(Date.now() / 1000) + 7200) } }),
        httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state } }) }),
        WebSocketCtor: FakeWs, modelChangeWaitMs: 5, verifyWrite: false,
        timers: { setTimeout: (fn, ms) => ({ timer: setTimeout(fn, ms) }), clearTimeout: handle => clearTimeout(handle.timer) },
      });
      assert.equal((await transport.writePulse(PULSE, DOC_CFG)).aborted, true);
      assert.ok(socket.closed);
      if (stopDuring === 'handshake') assert.deepEqual(sent, []);
      else assert.equal(sent.filter(f => f.type === 0 && f.syncType === 2).length, 1);
    }
  });

  it('w3 sign-out invalidates cached document login and blocks further automatic access', async () => {
    let paused = false, calls = 0;
    const auth = { ready: true, ok: true, userId: 'fixture-user', token: makeJwt(Math.floor(Date.now() / 1000) + 7200) };
    const transport = createCloudDocsTransport({ allowedHost: HOST, w3Paused: () => paused, findEdgeFn: () => 'fixture-edge',
      runInEdge: async () => { calls += 1; return { ok: true, value: auth }; },
      httpsGet: () => assert.fail('signed-out transport used a cached document login'),
    });
    assert.equal((await transport.acquireAuth(DOC_CFG)).ok, true);
    paused = true;
    assert.equal((await transport.acquireAuth(DOC_CFG)).paused, true);
    assert.equal((await transport.readSheet(DOC_CFG)).ok, false);
    transport.clearCache();
    assert.equal(transport._cacheSize(), 0);
    paused = false;
    assert.equal((await transport.acquireAuth(DOC_CFG)).ok, true);
    assert.equal(calls, 2);
  });

  it('clouddocs-uplink 遵守随机首发、周期节流、失败指数退避、状态文件不含敏感字段与 abort', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cd-up-'));
    try {
      const stateFile = path.join(tmp, 'community', 'clouddocs-uplink.json');
      let t = 1764600000000;
      const calls = [];
      let nextRes = { ok: true, cellKey: 'row1_colA' };
      const up = createCloudDocsUplink({
        stateFile,
        allowedHost: HOST,
        now: () => t,
        firstDelayMs: 60000,
        periodMs: 3600000,
        sendPulse: async (p, cfg, { signal }) => {
          calls.push({ iid: p.iid, docId: cfg.docId, aborted: signal.aborted });
          return nextRes;
        },
        logger: { info() {}, warn() {} },
      });

      // 未到首发时刻
      assert.equal((await up.maybeSend(PULSE, DOC_CFG)).reason, 'not-due');
      assert.equal(up.hasSent(), false);

      // 到首发时刻发送成功
      t += 60000;
      const r1 = await up.maybeSend(PULSE, DOC_CFG);
      assert.equal(r1.sent, true);
      assert.equal(up.hasSent(), true);
      assert.equal(calls.length, 1);

      // 状态文件只含时间戳，绝不含 docId/code
      const disk = fs.readFileSync(stateFile, 'utf8');
      assert.ok(!disk.includes(DOC_CFG.docId));
      assert.ok(!disk.includes(DOC_CFG.code));

      // 周期未到不重发
      t += 100000;
      assert.equal((await up.maybeSend(PULSE, DOC_CFG)).reason, 'not-due');

      // 到周期失败 → 进入 15 分钟指数退避
      t += 3600000;
      nextRes = { ok: false, reason: 'ws-timeout' };
      const r2 = await up.maybeSend(PULSE, DOC_CFG);
      assert.equal(r2.sent, false);
      assert.equal(r2.reason, 'failed');
      assert.equal(r2.retryInMs, BACKOFF_MIN_MS);

      // 退避期内跳过
      t += 60000;
      assert.equal((await up.maybeSend(PULSE, DOC_CFG)).reason, 'backoff');

      // 再失败退避翻倍
      t += BACKOFF_MIN_MS;
      const r3 = await up.maybeSend(PULSE, DOC_CFG);
      assert.equal(r3.retryInMs, Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2));

      // 在途 abort
      t += BACKOFF_MIN_MS * 2;
      let releaseSlow;
      const upSlow = createCloudDocsUplink({
        allowedHost: HOST,
        now: () => t,
        firstDelayMs: 1,
        periodMs: 1000,
        sendPulse: (_p, _c, { signal }) => new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }));
          releaseSlow = () => resolve({ ok: true });
        }),
        logger: { info() {}, warn() {} },
      });
      t += 10;
      const pSlow = upSlow.maybeSend(PULSE, DOC_CFG);
      upSlow.abort();
      assert.equal((await pSlow).reason, 'aborted');
      releaseSlow?.();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('transport：24h JWT 内存缓存、401 失效自动重签、冷启动水合 + MODEL_CHANGE + ACK 确认', async () => {
    let t = 1764600000000;
    let edgeCalls = 0;
    const sheetBuf = makeMinimalSheetBuf();
    const stateB64 = zlib.gzipSync(sheetBuf).toString('base64');
    let httpCalls = 0;
    let failFirstHttp401 = true;

    const sentFrames = [];
    class FakeWs extends EventEmitter {
      constructor(url, opts) {
        super();
        this.url = url;
        this.opts = opts;
        this.closed = false;
        setImmediate(() => this.emit('open'));
      }
      send(buf) {
        const f = decodeHocuspocusFrame(buf);
        sentFrames.push(f);
        const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
        if (f.type === 2 && f.sub === 0) {
          setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
        } else if (f.type === 0 && f.syncType === 0) {
          // 模拟服务端冷启动空文档（2字节）
          setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([0, 0]))));
        } else if (f.type === 0 && f.syncType === 2) {
          // 服务端逐条回正向 SyncStatus ACK (mt=8, applied=1)
          setImmediate(() => this.emit('message', makeServerFrame(tid, 8, 1)));
        }
      }
      close() { this.closed = true; }
    }

    const transport = createCloudDocsTransport({
      allowedHost: HOST,
      now: () => t,
      findEdgeFn: () => 'msedge.exe',
      runInEdge: async () => {
        edgeCalls += 1;
        const expSec = Math.floor((t + 86400 * 1000) / 1000);
        return { ok: true, value: { ready: true, ok: true, userId: 'u-001', token: makeJwt(expSec) } };
      },
      httpsGet: async () => {
        httpCalls += 1;
        if (failFirstHttp401 && httpCalls === 1) return { status: 401, body: '' };
        return { status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) };
      },
      WebSocketCtor: FakeWs,
      modelChangeWaitMs: 5,
      wsPostAckMs: 5,
      wsAckWaitMs: 500,
      verifyWrite: false,
      logger: { info() {}, warn() {} },
    });

    assert.ok(parseJwtExpMs(makeJwt(2000000000), 0) === 2000000000 * 1000);

    // 第一次写入：首请求 401 自动失效并重签，随后读取并 WS 写入成功
    const w1 = await transport.writePulse(PULSE, DOC_CFG);
    assert.equal(w1.ok, true);
    assert.equal(w1.hydrated, true);
    assert.equal(w1.acks, 2);
    assert.equal(edgeCalls, 2); // 第 1 次拿令牌 + 401 失效重签 1 次

    // 验证发出了 Auth + SyncStep1 + Stateless MODEL_CHANGE + 2 条 SyncUpdate（快照水合 + 单元格更新）
    assert.ok(sentFrames.some(f => f.type === 5 && f.payload.includes('MODEL_CHANGE') && f.payload.includes('"editable":true')));
    const updates = sentFrames.filter(f => f.type === 0 && f.syncType === 2);
    assert.equal(updates.length, 2);
    // 验证第 2 条增量更新本身能被解析出目标键与合法 hub-p1 值
    assert.ok(w1.cellKey && !w1.cellKey.startsWith('hdr_'));

    // 第二次读取：命中 24h 内存缓存，不再启动 Edge
    const r2 = await transport.readSheet(DOC_CFG);
    assert.equal(r2.ok, true);
    assert.equal(edgeCalls, 2);
    assert.deepEqual(r2.state.rowIds, ['hdr', 'row1', 'row2']);
    assert.equal(parseSheetState(sheetBuf).colIds.length, 2);
  });

  it('transport：并发 readSheet 走 single-flight 只启 1 次 Edge，且 WS Auth 被拒自动失效重试一次', async () => {
    const t = 1764600000000;
    let edgeCalls = 0;
    const stateB64 = zlib.gzipSync(makeMinimalSheetBuf()).toString('base64');
    let wsAttempts = 0;
    class RetryAuthWs extends EventEmitter {
      constructor() { super(); wsAttempts += 1; this.attempt = wsAttempts; setImmediate(() => this.emit('open')); }
      send(buf) {
        const f = decodeHocuspocusFrame(buf);
        const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
        if (f.type === 2) {
          if (this.attempt === 1) setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 1, 'expired')));
          else setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
        } else if (f.type === 0 && f.syncType === 0) {
          setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([1, 2, 3, 4]))));
        } else if (f.type === 0 && f.syncType === 2) {
          setImmediate(() => this.emit('message', makeServerFrame(tid, 8, 1)));
        }
      }
      close() {}
    }
    const transport = createCloudDocsTransport({
      allowedHost: HOST,
      now: () => t,
      findEdgeFn: () => 'msedge.exe',
      runInEdge: async () => {
        edgeCalls += 1;
        await new Promise(r => setTimeout(r, 20));
        return { ok: true, value: { ready: true, ok: true, userId: 'u-sf', token: makeJwt(Math.floor((t + 86400e3) / 1000)) } };
      },
      httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) }),
      WebSocketCtor: RetryAuthWs,
      modelChangeWaitMs: 5,
      wsPostAckMs: 5,
      wsAckWaitMs: 500,
      verifyWrite: false,
      logger: { info() {}, warn() {} },
    });

    const [a, b, c] = await Promise.all([transport.readSheet(DOC_CFG), transport.readSheet(DOC_CFG), transport.readSheet(DOC_CFG)]);
    assert.equal(a.ok && b.ok && c.ok, true);
    assert.equal(edgeCalls, 1);

    // 写入首趟 WS Auth 拒绝(sub=1) → 自动 invalidate 重签第 2 次 Edge → 第 2 趟 WS 写入成功
    const w = await transport.writePulse(PULSE, DOC_CFG);
    assert.equal(w.ok, true);
    assert.equal(w.hydrated, false);
    assert.equal(w.acks, 1);
    assert.equal(wsAttempts, 2);
    assert.equal(edgeCalls, 2);
  });

  it('transport：服务端未返回 ACK 时绝不假报成功', async () => {
    const t = 1764600000000;
    const stateB64 = zlib.gzipSync(makeMinimalSheetBuf()).toString('base64');
    class NoAckWs extends EventEmitter {
      constructor() { super(); setImmediate(() => this.emit('open')); }
      send(buf) {
        const f = decodeHocuspocusFrame(buf);
        const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
        if (f.type === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
        else if (f.type === 0 && f.syncType === 0) setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([1, 2, 3, 4]))));
      }
      close() {}
    }
    const transport = createCloudDocsTransport({
      allowedHost: HOST,
      now: () => t,
      findEdgeFn: () => 'msedge.exe',
      runInEdge: async () => ({ ok: true, value: { ready: true, ok: true, userId: 'u-1', token: makeJwt(Math.floor((t + 86400e3) / 1000)) } }),
      httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) }),
      WebSocketCtor: NoAckWs,
      modelChangeWaitMs: 5,
      wsAckWaitMs: 60,
      wsTimeoutMs: 2000,
      logger: { info() {}, warn() {} },
    });
    const r = await transport.writePulse(PULSE, DOC_CFG);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'ws-no-ack');
  });

  it('transport 审查加固：mt=8 状态 0（只读拒写）判失败、写后读回校验防静默丢写、no-edge 恢复后不卡僵尸表', async () => {
    let t = 1764600000000;
    const stateB64 = zlib.gzipSync(makeMinimalSheetBuf()).toString('base64');

    // 1) mt=8 status=0（只读拒写）必须判 ws-write-rejected
    class RejectWs extends EventEmitter {
      constructor() { super(); setImmediate(() => this.emit('open')); }
      send(buf) {
        const f = decodeHocuspocusFrame(buf);
        const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
        if (f.type === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
        else if (f.type === 0 && f.syncType === 0) setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([1, 2, 3]))));
        else if (f.type === 0 && f.syncType === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 8, 0)));
      }
      close() {}
    }
    const trReject = createCloudDocsTransport({
      allowedHost: HOST, now: () => t, findEdgeFn: () => 'msedge.exe',
      runInEdge: async () => ({ ok: true, value: { ready: true, ok: true, userId: 'u-1', token: makeJwt(Math.floor((t + 86400e3) / 1000)) } }),
      httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) }),
      WebSocketCtor: RejectWs, modelChangeWaitMs: 5, wsAckWaitMs: 200, logger: { info() {}, warn() {} },
    });
    const rRej = await trReject.writePulse(PULSE, DOC_CFG);
    assert.equal(rRej.ok, false);
    assert.equal(rRej.reason, 'ws-write-rejected');

    // 2) WS 返回 applied=1 但读回快照依然是空的（并发输掉或服务端未持久化）→ write-verify-mismatch
    class SilentDropWs extends EventEmitter {
      constructor() { super(); setImmediate(() => this.emit('open')); }
      send(buf) {
        const f = decodeHocuspocusFrame(buf);
        const tid = `${DOC_CFG.docId}_${DOC_CFG.sheetId}`;
        if (f.type === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 2, 2, 'readonly')));
        else if (f.type === 0 && f.syncType === 0) setImmediate(() => this.emit('message', makeServerFrame(tid, 0, 1, Buffer.from([1, 2, 3]))));
        else if (f.type === 0 && f.syncType === 2) setImmediate(() => this.emit('message', makeServerFrame(tid, 8, 1)));
      }
      close() {}
    }
    const trDrop = createCloudDocsTransport({
      allowedHost: HOST, now: () => t, findEdgeFn: () => 'msedge.exe',
      runInEdge: async () => ({ ok: true, value: { ready: true, ok: true, userId: 'u-1', token: makeJwt(Math.floor((t + 86400e3) / 1000)) } }),
      httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) }),
      WebSocketCtor: SilentDropWs, modelChangeWaitMs: 5, wsPostAckMs: 5, verifySettleMs: 5, verifyWrite: true, logger: { info() {}, warn() {} },
    });
    const rDrop = await trDrop.writePulse(PULSE, DOC_CFG);
    assert.equal(rDrop.ok, false);
    assert.equal(rDrop.reason, 'write-verify-mismatch');

    // 3) 首次 no-edge 失败，冷却结束后 Edge 恢复应能正常拿令牌（authInFlight 不留僵尸）
    let hasEdge = false;
    const trEdge = createCloudDocsTransport({
      allowedHost: HOST, now: () => t, findEdgeFn: () => (hasEdge ? 'msedge.exe' : ''),
      runInEdge: async () => ({ ok: true, value: { ready: true, ok: true, userId: 'u-rec', token: makeJwt(Math.floor((t + 86400e3) / 1000)) } }),
      httpsGet: async () => ({ status: 200, body: JSON.stringify({ statusCode: 200, data: { state: stateB64 } }) }),
      failCooldownMs: 1000, logger: { info() {}, warn() {} },
    });
    assert.equal((await trEdge.readSheet(DOC_CFG)).reason, 'no-edge');
    hasEdge = true;
    t += 2000;
    assert.equal((await trEdge.readSheet(DOC_CFG)).ok, true);
  });

  it('client 接线：下发 pulseCloudDoc 时优先走云文档上行、停发 webhook，刹车与停用同步中止', async () => {
    let cdCalls = 0, cdAborts = 0, whCalls = 0, whAborts = 0, cdSent = false;
    const client = createCommunityClient({
      receiverAddress: {
        resolve: async () => ({
          urls: ['http://10.0.0.1:18767'],
          boardReleaseId: 1,
          openxReachable: true,
          pulseWebhooks: ['https://open.example.test/api/werobot/v1/webhook/send?token=abc'],
          pulseCloudDoc: DOC_CFG,
        }),
      },
      buildPayload: () => PULSE,
      fetchImpl: async () => { throw Object.assign(new Error('net'), { cause: { code: 'ETIMEDOUT' } }); },
      readBlackboard: async () => ({ ok: true, board: { at: Date.now(), online: 3, boards: { level: [], wxp: [], wtok: [], streak: [], ach: [] } } }),
      cloudDocUplink: {
        maybeSend: async () => { cdCalls += 1; cdSent = true; return { sent: true }; },
        abort: () => { cdAborts += 1; },
        hasSent: () => cdSent,
      },
      webhookUplink: {
        maybeSend: async () => { whCalls += 1; return { sent: true }; },
        abort: () => { whAborts += 1; },
        hasSent: () => false,
      },
      logger: { info() {}, warn() {} },
    });

    const res = await client.pulse();
    assert.equal(res.state, 'ok');
    assert.equal(res.uplink.sent, true);
    assert.equal(cdCalls, 1);
    assert.equal(whCalls, 0);

    const b = await client.getBoard({ cachedOnly: true });
    assert.equal(b.uplinked, true);

    client.stop();
    assert.equal(cdAborts, 1);
    assert.equal(whAborts, 1);

    // 云文档从未成功且无 Edge 时自动回退尝试 webhookUplink
    let fallbackWh = 0;
    const clientFb = createCommunityClient({
      receiverAddress: {
        resolve: async () => ({
          urls: ['http://10.0.0.1:18767'],
          boardReleaseId: 1,
          openxReachable: true,
          pulseWebhooks: ['https://open.example.test/api/werobot/v1/webhook/send?token=abc'],
          pulseCloudDoc: DOC_CFG,
        }),
      },
      buildPayload: () => PULSE,
      fetchImpl: async () => { throw Object.assign(new Error('net'), { cause: { code: 'ETIMEDOUT' } }); },
      readBlackboard: async () => ({ ok: true, board: { at: Date.now(), online: 3, boards: { level: [], wxp: [], wtok: [], streak: [], ach: [] } } }),
      cloudDocUplink: {
        maybeSend: async () => ({ sent: false, reason: 'failed', detail: 'no-edge' }),
        status: () => ({ fails: 1, reason: 'no-edge', lastOkAt: 0 }),
        abort: () => {},
        hasSent: () => false,
      },
      webhookUplink: {
        maybeSend: async () => { fallbackWh += 1; return { sent: true }; },
        abort: () => {},
        hasSent: () => fallbackWh > 0,
      },
      logger: { info() {}, warn() {} },
    });
    const resFb = await clientFb.pulse();
    assert.equal(resFb.uplink.sent, true);
    assert.equal(fallbackWh, 1);
  });

  it('feedback-receiver-address 清洗并持久化缓存 pulseCloudDoc', () => {
    const parsed = parseReceiverJson({
      urls: ['http://10.1.2.3:18767'],
      pulseCloudDoc: { docId: DOC_CFG.docId, sheetId: DOC_CFG.sheetId, code: DOC_CFG.code },
    });
    assert.ok(parsed);
    assert.equal(parsed.pulseCloudDoc.docId, DOC_CFG.docId);
    assert.equal(parsed.pulseCloudDoc.sheetId, DOC_CFG.sheetId);
    assert.equal(parsed.pulseCloudDoc.code, DOC_CFG.code);

    // 恶意 host 过滤掉不返回 pulseCloudDoc，且不影响原有 urls
    const bad = parseReceiverJson({
      urls: ['http://10.1.2.3:18767'],
      pulseCloudDoc: { docId: DOC_CFG.docId, sheetId: DOC_CFG.sheetId, host: 'attacker.example.com' },
    });
    assert.equal(bad.pulseCloudDoc, undefined);
    assert.deepEqual(bad.urls, ['http://10.1.2.3:18767']);

    // 验证空目录读缓存不含 pulseCloudDoc（保持老契约深相等）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fra-'));
    try {
      assert.equal(readCache(tmp).pulseCloudDoc, undefined);
      const ra = createReceiverAddress({ dataDir: tmp });
      assert.equal(ra.readCache().pulseCloudDoc, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
