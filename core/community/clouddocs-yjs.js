'use strict';
// 云文档在线表格的极简 Yjs v1 / Hocuspocus 编解码与单元格槽位映射（2026-12-01）：
// 零第三方依赖，只做社区心跳需要的子集：
//   1. 解析表格快照（gzip 解压后的 Yjs v1 二进制），导出 stateVector、按 YATA 规则排序的行列标识、
//      cellData 活跃单元格及每格历史链尾（含已删除项，防清空格重建被 CRDT 吃掉）；
//   2. 为每台设备按匿名编号派生固定 clientId，沿用文档 stateVector 的 clock，彻底避免状态膨胀；
//   3. 生成单个单元格的创建 / 覆写 / 删除增量更新（含 DeleteSet），不改动任何其他单元格与样式；
//   4. 把匿名心跳编码成单行纯 ASCII 文本 hub-p1:<毫秒时间戳>:<base64url(信封)>（免疫表格公式注入、非明文展示）；
//   5. 按设备匿名编号的哈希稳定选定固定单元格，跳过第 0 行表头，绝不覆盖人工或非空单元格，探查耗尽返回无位。
const crypto = require('node:crypto');
const { encodePulseMessage, decodePulseMessage } = require('./pulse-envelope');

const CLOUDDOC_CELL_PREFIX = 'hub-p1:';
const MAX_CELL_TEXT_BYTES = 3072;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_STRUCTS = 500000;
const MAX_ANY_DEPTH = 20;
const MAX_PARENT_DEPTH = 200;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PROBE = 32;

// --- lib0 基础编解码 ---
function writeVarUint(out, n) {
  let v = Math.floor(Number(n));
  if (!Number.isSafeInteger(v) || v < 0) throw new RangeError('varUint out of range');
  while (v > 0x7f) {
    out.push(0x80 | (v & 0x7f));
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
}

function writeVarBytes(out, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  writeVarUint(out, b.length);
  for (let i = 0; i < b.length; i += 1) out.push(b[i]);
}

function writeVarString(out, str) {
  writeVarBytes(out, Buffer.from(String(str), 'utf8'));
}

function readVarUint(buf, st) {
  let n = 0, mult = 1, count = 0;
  while (st.o < buf.length) {
    if (count >= 8) throw new RangeError('varUint too long');
    const b = buf[st.o++];
    n += (b & 0x7f) * mult;
    if (b < 0x80) return n;
    mult *= 128;
    count += 1;
  }
  throw new RangeError('unexpected EOF in varUint');
}

function readVarInt(buf, st) {
  if (st.o >= buf.length) throw new RangeError('unexpected EOF in varInt');
  let b = buf[st.o++];
  const neg = (b & 0x40) !== 0;
  let num = b & 0x3f;
  let mult = 64;
  let count = 1;
  while (b & 0x80) {
    if (st.o >= buf.length || count >= 8) throw new RangeError('invalid varInt');
    b = buf[st.o++];
    num += (b & 0x7f) * mult;
    mult *= 128;
    count += 1;
  }
  return neg ? -num : num;
}

function readVarBytes(buf, st) {
  const len = readVarUint(buf, st);
  if (len < 0 || st.o + len > buf.length) throw new RangeError('unexpected EOF in varBytes');
  const slice = buf.subarray(st.o, st.o + len);
  st.o += len;
  return slice;
}

function readVarString(buf, st) {
  return readVarBytes(buf, st).toString('utf8');
}

function readAny(buf, st, depth = 0) {
  if (depth > MAX_ANY_DEPTH) throw new RangeError('Any nesting too deep');
  if (st.o >= buf.length) throw new RangeError('unexpected EOF in Any');
  const tag = buf[st.o++];
  if (tag === 127) return undefined;
  if (tag === 126) return null;
  if (tag === 125) return readVarInt(buf, st);
  if (tag === 124) {
    if (st.o + 4 > buf.length) throw new RangeError('EOF float32');
    const v = buf.readFloatBE(st.o); st.o += 4; return v;
  }
  if (tag === 123) {
    if (st.o + 8 > buf.length) throw new RangeError('EOF float64');
    const v = buf.readDoubleBE(st.o); st.o += 8; return v;
  }
  if (tag === 122) {
    if (st.o + 8 > buf.length) throw new RangeError('EOF bigint64');
    const v = buf.readBigInt64BE(st.o); st.o += 8; return Number(v);
  }
  if (tag === 121) return false;
  if (tag === 120) return true;
  if (tag === 119) return readVarString(buf, st);
  if (tag === 118) {
    const len = readVarUint(buf, st);
    const obj = Object.create(null);
    for (let i = 0; i < len; i += 1) {
      const k = readVarString(buf, st);
      obj[k] = readAny(buf, st, depth + 1);
    }
    return obj;
  }
  if (tag === 117) {
    const len = readVarUint(buf, st);
    const arr = new Array(len);
    for (let i = 0; i < len; i += 1) arr[i] = readAny(buf, st, depth + 1);
    return arr;
  }
  if (tag === 116) return readVarBytes(buf, st);
  throw new RangeError('unsupported lib0 Any tag ' + tag);
}

// --- Yjs v1 快照解析与 YATA 顺序重建 ---
function findItemInClientList(list, clock) {
  if (!list || !list.length) return null;
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const it = list[mid];
    if (clock < it.clock) hi = mid - 1;
    else if (clock >= it.clock + it.len) lo = mid + 1;
    else return it;
  }
  return null;
}

// 按 Yjs YATA 规则（origin + rightOrigin + client 冲突序）重建同一容器/同一键的精确链表顺序。
function integrateYataOrder(arr) {
  if (!arr || arr.length <= 1) return arr ? arr.slice() : [];
  const byClientLocal = new Map();
  for (let i = 0; i < arr.length; i += 1) {
    const it = arr[i];
    let list = byClientLocal.get(it.client);
    if (!list) { list = []; byClientLocal.set(it.client, list); }
    list.push(it);
  }
  for (const list of byClientLocal.values()) if (list.length > 1) list.sort((a, b) => a.clock - b.clock);
  const findLocal = ref => (ref ? findItemInClientList(byClientLocal.get(ref.client), ref.clock) : null);

  // 预解析每个项的本地 left / right 目标，做依赖拓扑插入。
  const meta = arr.map(it => ({
    it,
    left: findLocal(it.origin),
    right: findLocal(it.rightOrigin),
  }));
  const metaByItem = new Map(meta.map(m => [m.it, m]));
  const remaining = new Set(meta);
  const placed = new Set();
  const ordered = [];

  const insertOne = m => {
    const leftIdx = m.left ? ordered.indexOf(m.left) : -1;
    const rightIdx = m.right ? ordered.indexOf(m.right) : ordered.length;
    const bound = rightIdx >= 0 ? rightIdx : ordered.length;
    let insertPos = leftIdx + 1;
    const conflicting = new Set();
    const beforeOrigin = new Set();
    for (let idx = leftIdx + 1; idx < bound; idx += 1) {
      const o = ordered[idx];
      const om = metaByItem.get(o);
      beforeOrigin.add(o);
      conflicting.add(o);
      if (om.left === m.left) {
        if (o.client < m.it.client) {
          insertPos = idx + 1;
          conflicting.clear();
        } else if (om.right === m.right) {
          break;
        }
      } else if (om.left && beforeOrigin.has(om.left)) {
        if (!conflicting.has(om.left)) {
          insertPos = idx + 1;
          conflicting.clear();
        }
      } else {
        break;
      }
    }
    ordered.splice(insertPos, 0, m.it);
    placed.add(m.it);
    remaining.delete(m);
  };

  while (remaining.size > 0) {
    const ready = [];
    for (const m of remaining) {
      if ((!m.left || placed.has(m.left)) && (!m.right || placed.has(m.right))) ready.push(m);
    }
    if (!ready.length) {
      // 极端情况（如部分前驱被 GC 或仅剩环）：挑 (client, clock) 最小者破局。
      let pick = null;
      for (const m of remaining) {
        if (!pick || m.it.client < pick.it.client || (m.it.client === pick.it.client && m.it.clock < pick.it.clock)) pick = m;
      }
      ready.push(pick);
    } else {
      ready.sort((a, b) => (a.it.client - b.it.client) || (a.it.clock - b.it.clock));
    }
    for (let i = 0; i < ready.length; i += 1) insertOne(ready[i]);
  }
  return ordered;
}

function parseSheetState(inputBuf) {
  const buf = Buffer.isBuffer(inputBuf) ? inputBuf : Buffer.from(inputBuf || []);
  if (!buf.length || buf.length > MAX_STATE_BYTES) throw new RangeError('invalid sheet state size');
  const st = { o: 0 };
  const numClients = readVarUint(buf, st);
  const items = [];
  const byClient = new Map();
  const stateVector = new Map();
  let totalStructs = 0;

  for (let c = 0; c < numClients; c += 1) {
    const numStructs = readVarUint(buf, st);
    const client = readVarUint(buf, st);
    let clock = readVarUint(buf, st);
    let clientList = byClient.get(client);
    if (!clientList) { clientList = []; byClient.set(client, clientList); }
    for (let i = 0; i < numStructs; i += 1) {
      totalStructs += 1;
      if (totalStructs > MAX_STRUCTS) throw new RangeError('too many Yjs structs');
      if (st.o >= buf.length) throw new RangeError('unexpected EOF in struct');
      const info = buf[st.o++];
      const tag = info & 0x1f;
      if (tag === 0 || tag === 10) {
        clock += readVarUint(buf, st);
        continue;
      }
      const cantCopy = (info & 0xc0) === 0;
      const origin = (info & 0x80) ? { client: readVarUint(buf, st), clock: readVarUint(buf, st) } : null;
      const rightOrigin = (info & 0x40) ? { client: readVarUint(buf, st), clock: readVarUint(buf, st) } : null;
      let parentName = null, parentId = null, parentSub = null;
      if (cantCopy) {
        const flag = readVarUint(buf, st);
        if (flag === 1) parentName = readVarString(buf, st);
        else parentId = { client: readVarUint(buf, st), clock: readVarUint(buf, st) };
        if (info & 0x20) parentSub = readVarString(buf, st);
      }
      let len = 1, content = null, typeRef = -1;
      if (tag === 1) {
        len = readVarUint(buf, st);
      } else if (tag === 2) {
        len = readVarUint(buf, st);
        content = [];
        for (let k = 0; k < len; k += 1) content.push(readVarString(buf, st));
      } else if (tag === 3) {
        content = readVarBytes(buf, st);
      } else if (tag === 4) {
        const s = readVarString(buf, st);
        content = s;
        len = s.length;
      } else if (tag === 5) {
        content = readVarString(buf, st);
      } else if (tag === 6) {
        content = [readVarString(buf, st), readVarString(buf, st)];
      } else if (tag === 7) {
        typeRef = readVarUint(buf, st);
        // Yjs ContentType：只有 YXmlElement(3) 与 YXmlHook(5) 带 name 字符串（XmlFragment=4、XmlText=6 不带）。
        if (typeRef === 3 || typeRef === 5) readVarString(buf, st);
      } else if (tag === 8) {
        len = readVarUint(buf, st);
        content = [];
        for (let k = 0; k < len; k += 1) content.push(readAny(buf, st));
      } else if (tag === 9) {
        readVarString(buf, st);
        readAny(buf, st);
      } else {
        throw new RangeError('unsupported Yjs content tag ' + tag);
      }
      const it = { client, clock, len, tag, typeRef, origin, rightOrigin, parentName, parentId, parentSub, content, _res: null };
      items.push(it);
      clientList.push(it);
      clock += len;
    }
    const prevClk = stateVector.get(client) || 0;
    if (clock > prevClk) stateVector.set(client, clock);
  }
  for (const list of byClient.values()) {
    if (list.length > 1) list.sort((a, b) => a.clock - b.clock);
  }

  const deleted = new Map();
  if (st.o < buf.length) {
    const dsClients = readVarUint(buf, st);
    for (let c = 0; c < dsClients; c += 1) {
      const client = readVarUint(buf, st);
      const count = readVarUint(buf, st);
      const ranges = [];
      for (let i = 0; i < count; i += 1) ranges.push([readVarUint(buf, st), readVarUint(buf, st)]);
      deleted.set(client, ranges);
    }
  }

  const isDeleted = (client, clock) => {
    const ranges = deleted.get(client);
    if (!ranges) return false;
    for (let i = 0; i < ranges.length; i += 1) {
      const r = ranges[i];
      if (clock >= r[0] && clock < r[0] + r[1]) return true;
    }
    return false;
  };

  const resolveParent = (it, depth = 0, seen = null) => {
    if (it._res) return it._res;
    if (depth > MAX_PARENT_DEPTH) return {};
    if (it.parentName != null || it.parentId != null) {
      it._res = { parentName: it.parentName, parentId: it.parentId, parentSub: it.parentSub };
      return it._res;
    }
    const vis = seen || new Set();
    if (vis.has(it)) return {};
    vis.add(it);
    const ref = it.origin
      ? findItemInClientList(byClient.get(it.origin.client), it.origin.clock)
      : (it.rightOrigin ? findItemInClientList(byClient.get(it.rightOrigin.client), it.rightOrigin.clock) : null);
    it._res = ref ? resolveParent(ref, depth + 1, vis) : {};
    return it._res;
  };
  for (let i = 0; i < items.length; i += 1) resolveParent(items[i]);

  // 收集 sheetData 各命名子容器（按解析后的 _res，支持容器被 origin 继承替换）与所有父子索引。
  const sheetSubItems = new Map();
  const allChildrenByParent = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const p = it._res;
    if (p && p.parentName === 'sheetData' && p.parentSub) {
      let arr = sheetSubItems.get(p.parentSub);
      if (!arr) { arr = []; sheetSubItems.set(p.parentSub, arr); }
      arr.push(it);
    }
    if (p && p.parentId) {
      const pk = `${p.parentId.client}:${p.parentId.clock}`;
      let list = allChildrenByParent.get(pk);
      if (!list) { list = []; allChildrenByParent.set(pk, list); }
      list.push(it);
    }
  }

  const sheetContainers = Object.create(null);
  for (const [sub, arr] of sheetSubItems.entries()) {
    const ordered = integrateYataOrder(arr);
    // Y.Map 生效项是该 key 链上最右的未删除项。
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const it = ordered[i];
      if (!isDeleted(it.client, it.clock) && it.tag !== 1) {
        sheetContainers[sub] = { client: it.client, clock: it.clock };
        break;
      }
    }
  }

  // 按完整 YATA 顺序提取行列标识（包含在表头前插入新行、删除旧行等所有合法编辑）。
  function extractOrderedAxisIds(cid) {
    if (!cid) return [];
    const arr = allChildrenByParent.get(`${cid.client}:${cid.clock}`) || [];
    if (!arr.length) return [];
    const ordered = integrateYataOrder(arr);
    const ids = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const it = ordered[i];
      if (isDeleted(it.client, it.clock) || it.tag === 1) continue;
      if (it.tag === 7) {
        const sub = (allChildrenByParent.get(`${it.client}:${it.clock}`) || []).filter(s => s._res && s._res.parentSub === 'id');
        const subOrdered = integrateYataOrder(sub);
        let chosen = null;
        for (let j = subOrdered.length - 1; j >= 0; j -= 1) {
          const s = subOrdered[j];
          if (!isDeleted(s.client, s.clock) && s.tag === 8 && Array.isArray(s.content) && s.content.length) {
            chosen = s;
            break;
          }
        }
        if (chosen && typeof chosen.content[0] === 'string' && chosen.content[0]) ids.push(chosen.content[0]);
      } else if (it.tag === 8 && Array.isArray(it.content)) {
        for (let k = 0; k < it.content.length; k += 1) {
          if (isDeleted(it.client, it.clock + k)) continue;
          const v = it.content[k];
          if (typeof v === 'string' && v) ids.push(v);
          else if (v && typeof v === 'object' && typeof v.id === 'string' && v.id) ids.push(v.id);
        }
      }
    }
    return ids;
  }

  // 解析 cellData：为每个 cellKey 既产出当前活跃值 cells[key]，也保留历史链最右项 cellTails[key]（含已删除项）。
  const cells = Object.create(null);
  const cellTails = Object.create(null);
  if (sheetContainers.cellData) {
    const arr = allChildrenByParent.get(`${sheetContainers.cellData.client}:${sheetContainers.cellData.clock}`) || [];
    const byKey = new Map();
    for (let i = 0; i < arr.length; i += 1) {
      const it = arr[i];
      const key = it._res && it._res.parentSub;
      if (!key) continue;
      let list = byKey.get(key);
      if (!list) { list = []; byKey.set(key, list); }
      list.push(it);
    }
    for (const [key, list] of byKey.entries()) {
      const ordered = integrateYataOrder(list);
      const last = ordered[ordered.length - 1];
      if (last) cellTails[key] = { client: last.client, clock: last.clock + last.len - 1 };

      const liveItems = [];
      let winner = null;
      for (let i = 0; i < ordered.length; i += 1) {
        const it = ordered[i];
        if (isDeleted(it.client, it.clock) || it.tag === 1) continue;
        liveItems.push({ client: it.client, clock: it.clock });
        winner = it; // Y.Map 同 key 链最右未删除项即当前生效值
      }
      if (winner) {
        const val = winner.tag === 8 && Array.isArray(winner.content) && winner.content.length
          ? winner.content[0]
          : (winner.content != null ? winner.content : { _nonAnyTag: winner.tag });
        cells[key] = {
          client: winner.client,
          clock: winner.clock,
          value: val,
          existingItems: liveItems,
        };
      }
    }
  }

  return {
    cellDataId: sheetContainers.cellData || null,
    rowIds: extractOrderedAxisIds(sheetContainers.rowData),
    colIds: extractOrderedAxisIds(sheetContainers.columnData),
    cells,
    cellTails,
    stateVector,
  };
}

// --- 设备固定 clientId 派生与单元格更新编码 ---
function deriveClientId(iid) {
  if (typeof iid !== 'string' || !iid) return crypto.randomInt(100000, 0x7fffffff);
  const h = crypto.createHash('sha256').update('hub-clouddoc-client:' + iid).digest();
  // 映射到 [100000, 2^31 - 1]，稳定不变，同一设备反复覆写时删除记录合并为单段、绝不膨胀文档。
  return 100000 + (h.readUInt32BE(0) % (0x7fffffff - 100000));
}

function writeDeleteSet(out, rawList) {
  const byClient = new Map();
  for (const item of rawList || []) {
    if (!item || !Number.isSafeInteger(item.client) || !Number.isSafeInteger(item.clock)) continue;
    let clocks = byClient.get(item.client);
    if (!clocks) { clocks = []; byClient.set(item.client, clocks); }
    clocks.push(item.clock);
  }
  const clients = [...byClient.keys()].sort((a, b) => a - b);
  writeVarUint(out, clients.length);
  for (const client of clients) {
    const clocks = [...new Set(byClient.get(client))].sort((a, b) => a - b);
    const ranges = [];
    for (const ck of clocks) {
      const last = ranges[ranges.length - 1];
      if (last && last[0] + last[1] === ck) last[1] += 1;
      else ranges.push([ck, 1]);
    }
    writeVarUint(out, client);
    writeVarUint(out, ranges.length);
    for (const [start, len] of ranges) {
      writeVarUint(out, start);
      writeVarUint(out, len);
    }
  }
}

// 构造单格创建/覆写增量更新：
//   · 若提供 tail（该格历史链最右项，含已删除项）或 existing，一律以它为 origin，彻底避免清空格重建被 CRDT 吃掉；
//   · 若提供 iid 或 clientId 与 stateVector，优先沿用固定 clientId 及其当前 clock，防止多轮覆写导致文档状态膨胀。
function buildCellUpdate({ cellDataId, cellKey, text, existing = null, tail = null, iid = '', clientId = 0, clock = undefined, stateVector = null } = {}) {
  if (!cellDataId || !Number.isSafeInteger(cellDataId.client) || !Number.isSafeInteger(cellDataId.clock)) {
    throw new Error('missing cellDataId');
  }
  if (typeof cellKey !== 'string' || !cellKey) throw new Error('missing cellKey');

  const toDelete = existing
    ? (Array.isArray(existing.existingItems) && existing.existingItems.length ? existing.existingItems : [{ client: existing.client, clock: existing.clock }])
    : [];

  let cid = Number.isSafeInteger(clientId) && clientId > 0 ? clientId : (iid ? deriveClientId(iid) : 0);
  if (!cid) {
    // 无 iid 也无显式 clientId（单测场景）：避开整个文档已用 clientId。
    cid = crypto.randomInt(100000, 0x7fffffff);
    const used = new Set(toDelete.map(x => x && x.client).filter(Number.isSafeInteger));
    if (Number.isSafeInteger(cellDataId.client)) used.add(cellDataId.client);
    if (stateVector instanceof Map) for (const k of stateVector.keys()) used.add(k);
    while (used.has(cid)) cid = crypto.randomInt(100000, 0x7fffffff);
  }
  const nextClock = Number.isSafeInteger(clock) && clock >= 0
    ? clock
    : (stateVector instanceof Map ? (stateVector.get(cid) || 0) : 0);

  const originRef = (tail && Number.isSafeInteger(tail.client) && Number.isSafeInteger(tail.clock))
    ? tail
    : ((existing && Number.isSafeInteger(existing.client) && Number.isSafeInteger(existing.clock)) ? existing : null);

  const out = [];
  writeVarUint(out, 1); // 1 client
  writeVarUint(out, 1); // 1 struct
  writeVarUint(out, cid);
  writeVarUint(out, nextClock);
  if (originRef) {
    out.push(0x88); // hasOrigin + tag=8 (ContentAny)
    writeVarUint(out, originRef.client);
    writeVarUint(out, originRef.clock);
  } else {
    out.push(0x28); // hasParentSub + tag=8 (ContentAny)
    writeVarUint(out, 0); // parent by ID
    writeVarUint(out, cellDataId.client);
    writeVarUint(out, cellDataId.clock);
    writeVarString(out, cellKey);
  }
  writeVarUint(out, 1); // array len = 1
  out.push(118);        // Any: Object
  writeVarUint(out, 1); // 1 field
  writeVarString(out, 'v');
  out.push(119);        // Any: String
  writeVarString(out, String(text));

  writeDeleteSet(out, toDelete);
  return { clientId: cid, clock: nextClock, update: Buffer.from(out) };
}

function buildDeleteCellUpdate(existing) {
  const list = Array.isArray(existing)
    ? existing
    : (existing && Array.isArray(existing.existingItems) && existing.existingItems.length ? existing.existingItems : (existing ? [existing] : []));
  const out = [];
  writeVarUint(out, 0); // 0 structs
  writeDeleteSet(out, list);
  return Buffer.from(out);
}

// --- Hocuspocus 二进制消息帧 ---
function encodeAuthFrame(targetId, token) {
  const out = [];
  writeVarString(out, targetId);
  writeVarUint(out, 2); // MessageType.Auth
  writeVarUint(out, 0); // Auth.Token
  writeVarString(out, token);
  return Buffer.from(out);
}

function encodeSyncStep1Frame(targetId) {
  const out = [];
  writeVarString(out, targetId);
  writeVarUint(out, 0); // MessageType.Sync
  writeVarUint(out, 0); // SyncStep1
  writeVarBytes(out, Buffer.from([0])); // empty state vector
  return Buffer.from(out);
}

function encodeSyncUpdateFrame(targetId, updateBuf) {
  const out = [];
  writeVarString(out, targetId);
  writeVarUint(out, 0); // MessageType.Sync
  writeVarUint(out, 2); // Update
  writeVarBytes(out, updateBuf);
  return Buffer.from(out);
}

function encodeStatelessFrame(targetId, payloadStr) {
  const out = [];
  writeVarString(out, targetId);
  writeVarUint(out, 5); // MessageType.Stateless
  writeVarString(out, payloadStr);
  return Buffer.from(out);
}

function decodeHocuspocusFrame(inputBuf) {
  const buf = Buffer.isBuffer(inputBuf) ? inputBuf : Buffer.from(inputBuf || []);
  const st = { o: 0 };
  const targetId = readVarString(buf, st);
  const type = readVarUint(buf, st);
  if (type === 2) {
    const sub = readVarUint(buf, st);
    const detail = st.o < buf.length ? readVarString(buf, st) : '';
    return { targetId, type, sub, detail };
  }
  if (type === 0) {
    const syncType = readVarUint(buf, st);
    const payload = readVarBytes(buf, st);
    return { targetId, type, syncType, payload };
  }
  if (type === 5) {
    const payload = st.o < buf.length ? readVarString(buf, st) : '';
    return { targetId, type, payload };
  }
  if (type === 8) {
    // Hocuspocus SyncStatus：varUint(1) 表示服务端已应用写入，varUint(0) 表示被拒绝（如只读态）。
    const rawStatus = st.o < buf.length ? readVarUint(buf, st) : 0;
    return { targetId, type, applied: rawStatus === 1, rawStatus };
  }
  return { targetId, type, rawLen: buf.length };
}

// --- 单元格心跳安全编解码（hub-p1:<ms>:<base64url>）---
function encodeCloudDocCell(pulse, at = Date.now()) {
  const ts = Math.floor(Number(at));
  if (!Number.isSafeInteger(ts) || ts <= 0) return '';
  const msg = encodePulseMessage(pulse);
  if (!msg) return '';
  const encoded = `${CLOUDDOC_CELL_PREFIX}${ts}:${Buffer.from(msg, 'utf8').toString('base64url')}`;
  return Buffer.byteLength(encoded, 'utf8') <= MAX_CELL_TEXT_BYTES ? encoded : '';
}

function decodeCloudDocCell(value) {
  const text = typeof value === 'string' ? value.trim() : (value && typeof value === 'object' && typeof value.v === 'string' ? value.v.trim() : '');
  if (!text || !text.startsWith(CLOUDDOC_CELL_PREFIX) || Buffer.byteLength(text, 'utf8') > MAX_CELL_TEXT_BYTES) return null;
  const rest = text.slice(CLOUDDOC_CELL_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const tsStr = rest.slice(0, sep);
  const b64 = rest.slice(sep + 1);
  if (!/^\d{10,16}$/.test(tsStr) || !/^[A-Za-z0-9_-]{16,}$/.test(b64)) return null;
  const at = Number(tsStr);
  if (!Number.isSafeInteger(at) || at <= 0) return null;
  let raw;
  try { raw = Buffer.from(b64, 'base64url').toString('utf8'); } catch { return null; }
  const pulse = decodePulseMessage(raw);
  if (!pulse) return null;
  return { pulse, at };
}

// --- 确定性槽位映射 + 线性探查防撞 ---
// 判断单元格是否为空：不仅看字符串，数字/公式/富文本等非空值一律视为已占用，绝不误覆写。
function inspectCell(entry) {
  if (!entry || entry.value === undefined || entry.value === null) return { empty: true, text: '' };
  const v = entry.value;
  if (typeof v === 'string') {
    const s = v.trim();
    return { empty: s.length === 0, text: s };
  }
  if (typeof v === 'object') {
    if (typeof v.v === 'string') {
      const s = v.v.trim();
      if (s.length > 0) return { empty: false, text: s };
      // 字符串 v 为空时，如该单元格还带公式/富文本/其他非空字段仍算非空
      const otherKeys = Object.keys(v).filter(k => k !== 'v' && v[k] !== null && v[k] !== undefined && v[k] !== '');
      return { empty: otherKeys.length === 0, text: '' };
    }
    if (v.v !== undefined && v.v !== null) return { empty: false, text: '' };
    const keys = Object.keys(v).filter(k => v[k] !== null && v[k] !== undefined && v[k] !== '');
    return { empty: keys.length === 0, text: '' };
  }
  return { empty: false, text: '' };
}

function pickCellSlot(iid, rowIds, colIds, { cells = null, nowMs = Date.now(), skipRows = 1, maxAgeMs = DEFAULT_MAX_AGE_MS, maxProbe = DEFAULT_MAX_PROBE } = {}) {
  const rows = Array.isArray(rowIds) ? rowIds.slice(Math.max(0, Math.floor(skipRows))) : [];
  const cols = Array.isArray(colIds) ? colIds : [];
  const total = rows.length * cols.length;
  if (!total || typeof iid !== 'string' || !iid) return '';
  const digest = crypto.createHash('sha256').update('hub-clouddoc-slot:' + iid).digest();
  const baseIdx = Number(digest.readBigUInt64BE(0) % BigInt(total));
  const keyAt = idx => {
    const slot = ((idx % total) + total) % total;
    const r = Math.floor(slot / cols.length);
    const c = slot % cols.length;
    return `${rows[r]}_${cols[c]}`;
  };
  if (!cells || typeof cells !== 'object') return keyAt(baseIdx);

  const probes = Math.min(total, Math.max(1, Math.floor(maxProbe)));
  let firstFree = '';
  let firstExpired = '';
  for (let k = 0; k < probes; k += 1) {
    const key = keyAt(baseIdx + k);
    const info = inspectCell(cells[key]);
    if (info.empty) {
      if (!firstFree) firstFree = key;
      continue;
    }
    const dec = info.text ? decodeCloudDocCell(info.text) : null;
    if (dec && dec.pulse.iid === iid) return key; // 本设备原地覆写自己，不留旧格
    if (dec && Number.isFinite(nowMs) && nowMs - dec.at > maxAgeMs) {
      if (!firstExpired) firstExpired = key;
    }
  }
  // 探查窗口全被活跃他机或人工内容占满：返回空串（无位），绝不强行覆盖已有内容。
  return firstFree || firstExpired || '';
}

module.exports = {
  CLOUDDOC_CELL_PREFIX,
  MAX_CELL_TEXT_BYTES,
  MAX_STATE_BYTES,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_PROBE,
  writeVarUint,
  writeVarBytes,
  writeVarString,
  readVarUint,
  readVarInt,
  readVarBytes,
  readVarString,
  integrateYataOrder,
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
};
