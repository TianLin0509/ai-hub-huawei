'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  writeVarUint,
  writeVarString,
  parseSheetState,
  deriveClientId,
  buildCellUpdate,
  buildDeleteCellUpdate,
  encodeAuthFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encodeStatelessFrame,
  decodeHocuspocusFrame,
  encodeCloudDocCell,
  decodeCloudDocCell,
  pickCellSlot,
} = require('../core/community/clouddocs-yjs');
const { cleanPulseCloudDoc } = require('../core/community/pulse-envelope');

const SAMPLE_IID_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SAMPLE_IID_B = '09f8e7d6c5b4a39281706f5e4d3c2b1a';
const SAMPLE_PULSE = (iid = SAMPLE_IID_A, nick = '测试机') => ({
  v: 1, iid, ed: 'public', ver: '5.6.178', nick, pet: 'cat',
  lv: 5, ach: 3, wxp: 120, wtok: 4000, streak: 2, days7: 3, act: 1, zone: 'green',
});

// 构造一份与云文档表格同结构的最小 Yjs v1 快照：
// sheetData(Y.Map) -> rowData(Y.Array of Y.Map{id}), columnData(Y.Array of Y.Map{id}), cellData(Y.Map{key: {v}})
function buildSyntheticSheet({ rows = ['r0', 'r1', 'r2'], cols = ['c0', 'c1'], cells = {} } = {}) {
  const out = [];
  const structs = [];
  const client = 1000;
  let clock = 0;
  const pushYMapRoot = sub => {
    const c0 = clock++;
    const b = [];
    b.push(0x27); // cantCopy + parentSub + tag=7 (YType)
    writeVarUint(b, 1); // named root
    writeVarString(b, 'sheetData');
    writeVarString(b, sub);
    writeVarUint(b, 1); // YMap
    structs.push(b);
    return { client, clock: c0 };
  };
  const pushYArrayRoot = sub => {
    const c0 = clock++;
    const b = [];
    b.push(0x27);
    writeVarUint(b, 1);
    writeVarString(b, 'sheetData');
    writeVarString(b, sub);
    writeVarUint(b, 0); // YArray
    structs.push(b);
    return { client, clock: c0 };
  };
  const rowDataId = pushYArrayRoot('rowData');
  const colDataId = pushYArrayRoot('columnData');
  const cellDataId = pushYMapRoot('cellData');

  const pushAxis = (axisId, idList) => {
    let prev = null;
    for (const idStr of idList) {
      const mapClock = clock++;
      const mb = [];
      if (prev) {
        mb.push(0x87); // hasOrigin + tag=7
        writeVarUint(mb, prev.client);
        writeVarUint(mb, prev.clock);
      } else {
        mb.push(0x07); // cantCopy, no parentSub, tag=7
        writeVarUint(mb, 0);
        writeVarUint(mb, axisId.client);
        writeVarUint(mb, axisId.clock);
      }
      writeVarUint(mb, 1); // YMap
      structs.push(mb);
      prev = { client, clock: mapClock };

      // 子字段 id = idStr
      clock++;
      const ib = [];
      ib.push(0x28);
      writeVarUint(ib, 0);
      writeVarUint(ib, client);
      writeVarUint(ib, mapClock);
      writeVarString(ib, 'id');
      writeVarUint(ib, 1);
      ib.push(119);
      writeVarString(ib, idStr);
      structs.push(ib);
    }
  };
  pushAxis(rowDataId, rows);
  pushAxis(colDataId, cols);

  for (const [key, text] of Object.entries(cells)) {
    clock++;
    const cb = [];
    cb.push(0x28);
    writeVarUint(cb, 0);
    writeVarUint(cb, cellDataId.client);
    writeVarUint(cb, cellDataId.clock);
    writeVarString(cb, key);
    writeVarUint(cb, 1);
    cb.push(118);
    writeVarUint(cb, 1);
    writeVarString(cb, 'v');
    cb.push(119);
    writeVarString(cb, text);
    structs.push(cb);
  }

  writeVarUint(out, 1); // 1 client
  writeVarUint(out, structs.length);
  writeVarUint(out, client);
  writeVarUint(out, 0);
  for (const s of structs) for (const byte of s) out.push(byte);
  writeVarUint(out, 0); // empty DeleteSet
  return Buffer.from(out);
}

// 简单拼接两个 Yjs v1 update（无冲突 client）来验证合并后的解析效果
function mergeSimpleUpdates(bufA, bufB) {
  // 各自拆出 clients 和 deleteSet 重新封装
  const split = buf => {
    const st = { o: 0 };
    const rvu = () => {
      let n = 0, m = 1;
      while (st.o < buf.length) { const x = buf[st.o++]; n += (x & 0x7f) * m; if (x < 0x80) return n; m *= 128; }
      throw new Error('eof');
    };
    const rvb = () => { const l = rvu(); st.o += l; };
    const rAny = () => {
      const t = buf[st.o++];
      if (t === 119) rvb();
      else if (t === 118) { const l = rvu(); for (let i = 0; i < l; i++) { rvb(); rAny(); } }
      else if (t === 117) { const l = rvu(); for (let i = 0; i < l; i++) rAny(); }
    };
    const numClients = rvu();
    const structStart = st.o;
    for (let c = 0; c < numClients; c++) {
      const ns = rvu(); rvu(); rvu();
      for (let i = 0; i < ns; i++) {
        const info = buf[st.o++], tag = info & 0x1f;
        if (info & 0x80) { rvu(); rvu(); }
        if (info & 0x40) { rvu(); rvu(); }
        if ((info & 0xc0) === 0) { if (rvu() === 1) rvb(); else { rvu(); rvu(); } if (info & 0x20) rvb(); }
        if (tag === 7) rvu();
        else if (tag === 8) { const l = rvu(); for (let k = 0; k < l; k++) rAny(); }
      }
    }
    const structBytes = buf.subarray(structStart, st.o);
    const dsCount = st.o < buf.length ? rvu() : 0;
    const dsBytes = buf.subarray(st.o);
    return { numClients, structBytes, dsCount, dsBytes };
  };
  const a = split(bufA), b = split(bufB);
  const out = [];
  writeVarUint(out, a.numClients + b.numClients);
  for (const x of a.structBytes) out.push(x);
  for (const x of b.structBytes) out.push(x);
  writeVarUint(out, a.dsCount + b.dsCount);
  for (const x of a.dsBytes) out.push(x);
  for (const x of b.dsBytes) out.push(x);
  return Buffer.from(out);
}

describe('clouddocs-yjs', () => {
  it('解析合成表格快照并支持创建、覆写（带 DeleteSet）与删除单元格', () => {
    const base = buildSyntheticSheet({ rows: ['r0', 'r1', 'r2'], cols: ['c0', 'c1'], cells: { r0_c0: '表头' } });
    const p0 = parseSheetState(base);
    assert.deepEqual(p0.rowIds, ['r0', 'r1', 'r2']);
    assert.deepEqual(p0.colIds, ['c0', 'c1']);
    assert.equal(p0.cells.r0_c0.value.v, '表头');
    assert.ok(p0.cellDataId);

    // 创建新格 r1_c1
    const u1 = buildCellUpdate({ cellDataId: p0.cellDataId, cellKey: 'r1_c1', text: 'v1' });
    const merged1 = mergeSimpleUpdates(base, u1.update);
    const p1 = parseSheetState(merged1);
    assert.equal(p1.cells.r0_c0.value.v, '表头');
    assert.equal(p1.cells.r1_c1.value.v, 'v1');

    // 覆写 r1_c1 -> v2（旧项进入 DeleteSet）
    const u2 = buildCellUpdate({ cellDataId: p1.cellDataId, cellKey: 'r1_c1', text: 'v2', existing: p1.cells.r1_c1 });
    const merged2 = mergeSimpleUpdates(merged1, u2.update);
    const p2 = parseSheetState(merged2);
    assert.equal(p2.cells.r1_c1.value.v, 'v2');
    assert.equal(p2.cells.r1_c1.existingItems.length, 1);

    // 删除 r1_c1
    const del = buildDeleteCellUpdate(p2.cells.r1_c1);
    const merged3 = mergeSimpleUpdates(merged2, del);
    const p3 = parseSheetState(merged3);
    assert.equal(p3.cells.r1_c1, undefined);
    assert.equal(p3.cells.r0_c0.value.v, '表头');
  });

  it('截断或畸形二进制快照抛错而不死循环', () => {
    assert.throws(() => parseSheetState(Buffer.alloc(0)));
    assert.throws(() => parseSheetState(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])));
    assert.throws(() => parseSheetState(Buffer.from([1, 5, 10])));
  });

  it('Hocuspocus 二进制帧往返编解码正确', () => {
    const fAuth = decodeHocuspocusFrame(encodeAuthFrame('doc_sheet', 'tok-123'));
    assert.deepEqual(fAuth, { targetId: 'doc_sheet', type: 2, sub: 0, detail: 'tok-123' });

    const fSync1 = decodeHocuspocusFrame(encodeSyncStep1Frame('doc_sheet'));
    assert.equal(fSync1.type, 0);
    assert.equal(fSync1.syncType, 0);
    assert.deepEqual([...fSync1.payload], [0]);

    const fUpd = decodeHocuspocusFrame(encodeSyncUpdateFrame('doc_sheet', Buffer.from([1, 2, 3])));
    assert.equal(fUpd.type, 0);
    assert.equal(fUpd.syncType, 2);
    assert.deepEqual([...fUpd.payload], [1, 2, 3]);

    const fStateless = decodeHocuspocusFrame(encodeStatelessFrame('doc_sheet', '{"editable":true}'));
    assert.deepEqual(fStateless, { targetId: 'doc_sheet', type: 5, payload: '{"editable":true}' });

    // Hocuspocus SyncStatus (mt=8)：1 为应用成功，0 为拒写（只读）
    const mkStatus = val => { const a = []; writeVarString(a, 'doc_sheet'); writeVarUint(a, 8); writeVarUint(a, val); return Buffer.from(a); };
    assert.deepEqual(decodeHocuspocusFrame(mkStatus(1)), { targetId: 'doc_sheet', type: 8, applied: true, rawStatus: 1 });
    assert.deepEqual(decodeHocuspocusFrame(mkStatus(0)), { targetId: 'doc_sheet', type: 8, applied: false, rawStatus: 0 });
  });

  it('单元格心跳编解码：安全 ASCII 前缀防公式注入、昵称非明文、拦截篡改', () => {
    const now = 1764600000000;
    const pulse = SAMPLE_PULSE(SAMPLE_IID_A, '=CMD|calc');
    const encoded = encodeCloudDocCell(pulse, now);
    assert.ok(encoded.startsWith('hub-p1:' + now + ':'));
    assert.ok(/^[A-Za-z0-9:_-]+$/.test(encoded));
    assert.ok(!encoded.includes('CMD'));

    const dec = decodeCloudDocCell(encoded);
    assert.ok(dec);
    assert.equal(dec.at, now);
    assert.equal(dec.pulse.iid, SAMPLE_IID_A);
    assert.equal(dec.pulse.zone, 'green');
    assert.equal(dec.pulse.nick, '=CMD|calc');

    // 对象形态 { v } 也支持解码
    const decObj = decodeCloudDocCell({ v: encoded });
    assert.equal(decObj.pulse.iid, SAMPLE_IID_A);

    // 异常输入一律返回 null
    for (const bad of ['', 'hello', '=1+1', 'hub-p1:abc:def', 'hub-p1:1764600000000:not_valid_pulse', 'hub-p1:0:AAAA']) {
      assert.equal(decodeCloudDocCell(bad), null, bad);
    }
  });

  it('槽位映射：跳过第 0 行、确定性分布、同设备原地覆写、碰撞时避让活跃他机与人工文字', () => {
    const rowIds = ['rowHeader', 'r1', 'r2'];
    const colIds = ['c0', 'c1'];
    const now = 1764600000000;

    const slotA = pickCellSlot(SAMPLE_IID_A, rowIds, colIds);
    assert.ok(!slotA.startsWith('rowHeader_'));
    assert.equal(pickCellSlot(SAMPLE_IID_A, rowIds, colIds), slotA);

    // 主槽位被另一台活跃设备 B 占用时，A 避让到其他槽位
    const cellsWithB = { [slotA]: { value: { v: encodeCloudDocCell(SAMPLE_PULSE(SAMPLE_IID_B), now - 60000) } } };
    const slotA2 = pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: cellsWithB, nowMs: now });
    assert.notEqual(slotA2, slotA);
    assert.ok(!slotA2.startsWith('rowHeader_'));

    // 当 A 已经写在避让槽位 slotA2 后，下次再次选槽优先原地覆写 slotA2，不漂移
    const cellsWithBoth = {
      ...cellsWithB,
      [slotA2]: { value: { v: encodeCloudDocCell(SAMPLE_PULSE(SAMPLE_IID_A), now - 30000) } },
    };
    assert.equal(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: cellsWithBoth, nowMs: now }), slotA2);

    // 主槽位是人工备注、数值、公式都避让不覆盖
    const cellsManual = { [slotA]: { value: { v: '手工表头说明' } } };
    assert.notEqual(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: cellsManual, nowMs: now }), slotA);
    const cellsNumeric = { [slotA]: { value: { v: 42 } } };
    assert.notEqual(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: cellsNumeric, nowMs: now }), slotA);
    const cellsFormula = { [slotA]: { value: { v: '', f: '=SUM(A1:A2)' } } };
    assert.notEqual(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: cellsFormula, nowMs: now }), slotA);

    // 探查窗口全被活跃他机占满：返回空串（无位），绝不强行覆盖
    const activeVal = encodeCloudDocCell(SAMPLE_PULSE('ffffffffffffffffffffffffffffffff'), now - 1000);
    const allCells = {};
    for (const r of ['r1', 'r2']) for (const c of colIds) allCells[`${r}_${c}`] = { value: { v: activeVal } };
    assert.equal(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: allCells, nowMs: now }), '');

    // 主槽位他机心跳已超过 7 天且其他槽位全满时，复用过期槽位
    const expiredVal = encodeCloudDocCell(SAMPLE_PULSE(SAMPLE_IID_B), now - 8 * 86400 * 1000);
    allCells[slotA] = { value: { v: expiredVal } };
    assert.equal(pickCellSlot(SAMPLE_IID_A, rowIds, colIds, { cells: allCells, nowMs: now }), slotA);
  });

  it('审查加固：固定 clientId+stateVector 防膨胀、清空格保留 cellTails、rightOrigin 重排表头', () => {
    const base = buildSyntheticSheet({ rows: ['r0', 'r1', 'r2'], cols: ['c0'], cells: { r1_c0: 'old' } });
    const p0 = parseSheetState(base);
    assert.ok(p0.stateVector instanceof Map);
    assert.ok(p0.stateVector.get(1000) > 0);
    const fixedId = deriveClientId(SAMPLE_IID_A);
    assert.equal(fixedId, deriveClientId(SAMPLE_IID_A));
    assert.ok(fixedId >= 100000 && fixedId < 0x7fffffff);

    // 清空 r1_c0 后，cells 中已无 r1_c0，但 cellTails 仍记录链尾供 origin 衔接
    const cleared = mergeSimpleUpdates(base, buildDeleteCellUpdate(p0.cells.r1_c0));
    const pCleared = parseSheetState(cleared);
    assert.equal(pCleared.cells.r1_c0, undefined);
    assert.ok(pCleared.cellTails.r1_c0);
    const recreated = buildCellUpdate({
      cellDataId: pCleared.cellDataId,
      cellKey: 'r1_c0',
      text: 'reborn',
      existing: pCleared.cells.r1_c0 || null,
      tail: pCleared.cellTails.r1_c0,
      iid: SAMPLE_IID_A,
      stateVector: pCleared.stateVector,
    });
    assert.equal(recreated.clientId, fixedId);
    assert.equal(recreated.clock, 0);
    const pReborn = parseSheetState(mergeSimpleUpdates(cleared, recreated.update));
    assert.equal(pReborn.cells.r1_c0.value.v, 'reborn');
    assert.equal(pReborn.stateVector.get(fixedId), 1);

    // 在 r0 前用 rightOrigin 插入新表头行 rNew：rowIds[0] 应变为 rNew
    const row0ItemClock = 3; // synthetic sheet: 0=rowData,1=colData,2=cellData,3=r0 YMap
    const ins = [];
    writeVarUint(ins, 1); writeVarUint(ins, 2); writeVarUint(ins, 2000); writeVarUint(ins, 0);
    // item 0: hasRightOrigin(0x40) + tag=7 (YMap), rightOrigin=(1000,3)
    ins.push(0x47); writeVarUint(ins, 1000); writeVarUint(ins, row0ItemClock); writeVarUint(ins, 1);
    // item 1: id='rNew'
    ins.push(0x28); writeVarUint(ins, 0); writeVarUint(ins, 2000); writeVarUint(ins, 0); writeVarString(ins, 'id'); writeVarUint(ins, 1); ins.push(119); writeVarString(ins, 'rNew');
    writeVarUint(ins, 0);
    const pInserted = parseSheetState(mergeSimpleUpdates(base, Buffer.from(ins)));
    assert.deepEqual(pInserted.rowIds, ['rNew', 'r0', 'r1', 'r2']);
  });

  it('cleanPulseCloudDoc 严格校验主机白名单、ID 与提取码格式', () => {
    const ok = cleanPulseCloudDoc({
      docId: '11111111-2222-3333-4444-555555555555',
      sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      code: 'Ab12Cd34',
    }, { allowedHost: 'clouddocs.example.test' });
    assert.deepEqual(ok, {
      docId: '11111111-2222-3333-4444-555555555555',
      sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      host: 'clouddocs.example.test',
      code: 'Ab12Cd34',
    });

    // 拒绝外域 SSRF、非法 ID、含空格提取码
    assert.equal(cleanPulseCloudDoc({
      docId: '11111111-2222-3333-4444-555555555555',
      sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      host: 'evil.example.org',
    }, { allowedHost: 'clouddocs.example.test' }), null);
    assert.equal(cleanPulseCloudDoc({ docId: '../etc/passwd', sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, { allowedHost: 'clouddocs.example.test' }), null);
    assert.equal(cleanPulseCloudDoc({
      docId: '11111111-2222-3333-4444-555555555555',
      sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      code: 'bad code!',
    }, { allowedHost: 'clouddocs.example.test' }), null);
  });
});
