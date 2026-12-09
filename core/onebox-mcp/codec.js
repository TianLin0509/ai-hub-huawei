'use strict';
// WPS 在线文档二进制 TLV 帧编解码与结构化解析器（core/onebox-mcp/codec.js）：
//   - 纯 Node 内置 TypedArray / DataView 实现，零第三方依赖；
//   - 帧结构：nameBuffer（uint16 count + {uint16 id, uint8 nameLen + latin1 name, uint16 type}）+ dataBuffer（根对象字段序列 + type 15 结束）；
//   - 修复上游三处隐患：混合数组常量赋值、Node Buffer slab 偏移切片、以及带递归深度与边界校验的安全解码（防原型污染与畸形长度 OOM）；
//   - 同时提供表格（xls/xlsx）网格与懒加载块解析、文档（doc/docx）正文与统计提取、幻灯片（ppt/pptx）逐页文本大纲提取，以及标准 exec/query 帧构造。

const MAX_DECODE_DEPTH = 64;
const MAX_ARRAY_LEN = 200000;
const MAX_STRING_LEN = 4 * 1024 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class ObjRef {
  constructor(id) { this.id = id; }
}

class Float64 {
  constructor(value) { this.value = value; }
}

class BinWriterBuffer {
  constructor(initialSize = 16384) {
    this._bytes = new Uint8Array(initialSize);
    this._view = new DataView(this._bytes.buffer);
    this._cursor = 0;
  }
  ensure(n) {
    if (this._cursor + n <= this._bytes.length) return;
    let nextLen = this._bytes.length;
    while (this._cursor + n > nextLen) nextLen *= 2;
    const grown = new Uint8Array(nextLen);
    grown.set(this._bytes.subarray(0, this._cursor), 0);
    this._bytes = grown;
    this._view = new DataView(grown.buffer);
  }
  setInt8(v) { this.ensure(1); this._view.setInt8(this._cursor, v); this._cursor += 1; }
  setUint8(v) { this.ensure(1); this._view.setUint8(this._cursor, v); this._cursor += 1; }
  setInt16(v) { this.ensure(2); this._view.setInt16(this._cursor, v, true); this._cursor += 2; }
  setUint16(v) { this.ensure(2); this._view.setUint16(this._cursor, v, true); this._cursor += 2; }
  setInt32(v) { this.ensure(4); this._view.setInt32(this._cursor, v, true); this._cursor += 4; }
  setUint32(v) { this.ensure(4); this._view.setUint32(this._cursor, v, true); this._cursor += 4; }
  setFloat32(v) { this.ensure(4); this._view.setFloat32(this._cursor, v, true); this._cursor += 4; }
  setFloat64(v) { this.ensure(8); this._view.setFloat64(this._cursor, v, true); this._cursor += 8; }
  setBytes(u8) {
    this.ensure(u8.byteLength);
    this._bytes.set(u8, this._cursor);
    this._cursor += u8.byteLength;
  }
  seek(pos) { this._cursor = pos; }
  cursor() { return this._cursor; }
  slice() { return this._bytes.subarray(0, this._cursor); }
}

function toUint8View(val) {
  if (val instanceof Uint8Array) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  throw new Error('无效二进制缓冲区');
}

class BinWriter {
  constructor({ allFloat64 = false } = {}) {
    this.allFloat64 = !!allFloat64;
    this.dataBuffer = null;
    this.nameBuffer = null;
    this.names = new Map();
    this.namesCount = 0;
  }

  write(obj) {
    this.dataBuffer = new BinWriterBuffer();
    this.nameBuffer = new BinWriterBuffer(4096);
    this.nameBuffer.seek(2);
    this.names = new Map();
    this.namesCount = 0;
    this.writeObject(obj);

    const nameLen = this.nameBuffer.cursor();
    const dataLen = this.dataBuffer.cursor();
    this.nameBuffer.seek(0);
    this.nameBuffer.setUint16(this.namesCount);
    this.nameBuffer.seek(nameLen);

    const out = new Uint8Array(nameLen + dataLen);
    out.set(this.nameBuffer.slice(), 0);
    out.set(this.dataBuffer.slice(), nameLen);
    return out.buffer;
  }

  getNumberType(v) {
    if (this.allFloat64) return 8;
    if (typeof v !== 'number' || !Number.isFinite(v) || v % 1 !== 0) return 8;
    if (v >= -128 && v <= 127) return 1;
    if (v >= -32768 && v <= 32767) return 3;
    if (v >= -2147483648 && v <= 2147483647) return 5;
    return 8;
  }

  getType(v) {
    if (v === null || v === undefined) return 0;
    if (v instanceof ObjRef) return v.id <= 4294967295 ? 10 : 11;
    if (v instanceof Float64) return 8;
    if (typeof v === 'number') return this.getNumberType(v);
    if (typeof v === 'string') return 12;
    if (typeof v === 'boolean') return 9;
    if (Array.isArray(v)) return 16;
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return 17;
    if (typeof v === 'object') return 14;
    return 0;
  }

  writeName(name, type) {
    const key = `${name}\0${type}`;
    const existing = this.names.get(key);
    if (existing !== undefined) return existing;
    this.namesCount += 1;
    const id = this.namesCount;
    this.names.set(key, id);
    this.nameBuffer.setUint16(id);
    this.writeString(name, true);
    this.nameBuffer.setUint16(type);
    return id;
  }

  writeString(str, isName) {
    const s = String(str);
    const len = s.length;
    if (isName) {
      if (len > 255) throw new Error('TLV 字段名超过 255 字节');
      this.nameBuffer.setUint8(len);
      for (let i = 0; i < len; i += 1) this.nameBuffer.setUint8(s.charCodeAt(i) & 0xff);
    } else {
      this.dataBuffer.setUint32(len);
      for (let i = 0; i < len; i += 1) this.dataBuffer.setUint16(s.charCodeAt(i));
    }
  }

  writeObject(obj) {
    if (obj && typeof obj === 'object') {
      for (const key of Object.keys(obj)) {
        if (key === '__localField' || UNSAFE_KEYS.has(key)) continue;
        const val = obj[key];
        const type = this.getType(val);
        if (type === 0) continue;
        const nameId = this.writeName(key, type);
        this.dataBuffer.setUint16(nameId);
        switch (type) {
          case 1: this.dataBuffer.setInt8(val); break;
          case 3: this.dataBuffer.setInt16(val); break;
          case 5: this.dataBuffer.setInt32(val); break;
          case 8: this.dataBuffer.setFloat64(val instanceof Float64 ? val.value : val); break;
          case 9: this.dataBuffer.setUint8(val ? 1 : 0); break;
          case 10: this.dataBuffer.setUint32(val.id); break;
          case 11: this.dataBuffer.setFloat64(val.id); break;
          case 12: this.writeString(val, false); break;
          case 14: this.writeObject(val); break;
          case 16: this.writeArray(key, val); break;
          case 17: this.writeBinary(val); break;
          default: break;
        }
      }
    }
    const endId = this.writeName('object', 15);
    this.dataBuffer.setUint16(endId);
  }

  writeArray(name, arr) {
    let len = arr.length;
    if (len === 0) { this.dataBuffer.setUint32(0); return; }
    let elemType = this.getType(arr[0]);
    if (elemType === 0) { this.dataBuffer.setUint32(0); return; }
    for (let i = 1; i < len; i += 1) {
      const t = this.getType(arr[i]);
      if (t !== elemType) {
        if ((elemType >= 1 && elemType <= 8 && t >= 1 && t <= 8) || (elemType >= 10 && elemType <= 11 && t >= 10 && t <= 11)) {
          if (t > elemType) elemType = t;
        } else {
          elemType = 0;
          len = 0;
          break;
        }
      }
    }
    this.dataBuffer.setUint32(len);
    if (len <= 0) return;
    this.dataBuffer.setUint16(elemType);
    switch (elemType) {
      case 1: for (let i = 0; i < len; i += 1) this.dataBuffer.setInt8(arr[i]); break;
      case 3: for (let i = 0; i < len; i += 1) this.dataBuffer.setInt16(arr[i]); break;
      case 5: for (let i = 0; i < len; i += 1) this.dataBuffer.setInt32(arr[i]); break;
      case 8: for (let i = 0; i < len; i += 1) this.dataBuffer.setFloat64(arr[i] instanceof Float64 ? arr[i].value : arr[i]); break;
      case 9: for (let i = 0; i < len; i += 1) this.dataBuffer.setUint8(arr[i] ? 1 : 0); break;
      case 10: for (let i = 0; i < len; i += 1) this.dataBuffer.setUint32(arr[i].id); break;
      case 11: for (let i = 0; i < len; i += 1) this.dataBuffer.setFloat64(arr[i].id); break;
      case 12: for (let i = 0; i < len; i += 1) this.writeString(arr[i], false); break;
      case 14: {
        const itemId = this.writeName('ArrayItem', 14);
        for (let i = 0; i < len; i += 1) {
          this.dataBuffer.setUint16(itemId);
          this.writeObject(arr[i]);
        }
        break;
      }
      case 16: {
        const itemName = name + 'Item';
        const itemId = this.writeName(itemName, 16);
        for (let i = 0; i < len; i += 1) {
          this.dataBuffer.setUint16(itemId);
          if (Array.isArray(arr[i])) this.writeArray(itemName, arr[i]);
          else this.dataBuffer.setUint32(0);
        }
        break;
      }
      default: break;
    }
  }

  writeBinary(buf) {
    const view = toUint8View(buf);
    this.dataBuffer.setUint32(view.byteLength);
    this.dataBuffer.setBytes(view);
  }
}

class BinReaderBuffer {
  constructor(input) {
    const u8 = toUint8View(input);
    this._bytes = u8;
    this._view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this._cursor = 0;
  }
  need(n) {
    if (n < 0 || this._cursor + n > this._bytes.byteLength) {
      throw new Error(`TLV 帧越界：需要 ${n} 字节，剩余 ${this._bytes.byteLength - this._cursor}`);
    }
  }
  getInt8() { this.need(1); const v = this._view.getInt8(this._cursor); this._cursor += 1; return v; }
  getUint8() { this.need(1); const v = this._view.getUint8(this._cursor); this._cursor += 1; return v; }
  getInt16() { this.need(2); const v = this._view.getInt16(this._cursor, true); this._cursor += 2; return v; }
  getUint16() { this.need(2); const v = this._view.getUint16(this._cursor, true); this._cursor += 2; return v; }
  getInt32() { this.need(4); const v = this._view.getInt32(this._cursor, true); this._cursor += 4; return v; }
  getUint32() { this.need(4); const v = this._view.getUint32(this._cursor, true); this._cursor += 4; return v; }
  getFloat32() { this.need(4); const v = this._view.getFloat32(this._cursor, true); this._cursor += 4; return v; }
  getFloat64() { this.need(8); const v = this._view.getFloat64(this._cursor, true); this._cursor += 8; return v; }
  getInt8Array(n) {
    this.need(n);
    const out = new Int8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = this._view.getInt8(this._cursor + i);
    this._cursor += n;
    return out;
  }
  getUint8Array(n) {
    this.need(n);
    const slice = this._bytes.slice(this._cursor, this._cursor + n);
    this._cursor += n;
    return slice;
  }
  getUint16Array(n) {
    this.need(n * 2);
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i += 1) {
      out[i] = this._view.getUint16(this._cursor, true);
      this._cursor += 2;
    }
    return out;
  }
  cursor() { return this._cursor; }
  length() { return this._bytes.byteLength; }
}

class BinReader {
  constructor() {
    this._buf = null;
    this._names = new Map();
    this.objRet = null;
  }

  read(input) {
    this._buf = new BinReaderBuffer(input);
    this._names = new Map();
    this.objRet = {};
    this.readNameList();
    this.objRet.__objRefers = [];
    this.objRet.__namedObjRefers = [];
    this.readObject(this.objRet, 0);
    return this.objRet;
  }

  readNameList() {
    const count = this._buf.getUint16();
    for (let i = 0; i < count; i += 1) {
      const id = this._buf.getUint16();
      const nameStr = this.readString(1, 1);
      const type = this._buf.getUint16();
      this._names.set(id, { nameStr, type });
    }
  }

  readName() {
    const id = this._buf.getUint16();
    return this._names.get(id) || null;
  }

  assignSafe(container, key, value) {
    if (Array.isArray(container)) container.push(value);
    else if (!UNSAFE_KEYS.has(key)) container[key] = value;
  }

  readElement(container, depth) {
    if (depth > MAX_DECODE_DEPTH) throw new Error('TLV 嵌套层级超限');
    const name = this.readName();
    if (!name) return null;
    const { type, nameStr } = name;
    switch (type) {
      case 14: {
        const obj = {};
        this.readObject(obj, depth + 1);
        this.assignSafe(container, nameStr, obj);
        break;
      }
      case 18: {
        const namedObj = this.readNamedObject(depth + 1);
        if (Array.isArray(container)) {
          this.objRet.__namedObjRefers.push({ parent: container, field: container.length });
          container.push(namedObj);
        } else if (!UNSAFE_KEYS.has(nameStr)) {
          container[nameStr] = namedObj;
          this.objRet.__namedObjRefers.push({ parent: container, field: nameStr });
        }
        break;
      }
      case 16: {
        const arr = [];
        this.readArray(arr, depth + 1);
        Object.defineProperty(arr, 'parent', {
          value: Array.isArray(container) ? container.parent : container,
          enumerable: false, writable: true, configurable: true,
        });
        this.assignSafe(container, nameStr, arr);
        break;
      }
      case 15:
        break;
      default:
        this.readValue(container, name);
        break;
    }
    return type;
  }

  readValue(container, name) {
    const k = name.nameStr;
    let val;
    switch (name.type) {
      case 1: val = this._buf.getInt8(); break;
      case 2: val = this._buf.getUint8(); break;
      case 3: val = this._buf.getInt16(); break;
      case 4: val = this._buf.getUint16(); break;
      case 5: val = this._buf.getInt32(); break;
      case 6: val = this._buf.getUint32(); break;
      case 7: val = this._buf.getFloat32(); break;
      case 8: val = this._buf.getFloat64(); break;
      case 9: val = this._buf.getUint8() > 0; break;
      case 12: val = this.readString(4, 2); break;
      case 13: { const ref = this.readName(); val = ref ? ref.nameStr : ''; break; }
      case 17: val = this.readArrayBuffer(); break;
      case 10: {
        val = this._buf.getUint32();
        if (!UNSAFE_KEYS.has(k)) this.objRet.__objRefers.push({ parent: container, isArr: false, field: k, oid: val });
        break;
      }
      case 11: {
        val = this._buf.getFloat64();
        if (!UNSAFE_KEYS.has(k)) this.objRet.__objRefers.push({ parent: container, isArr: false, field: k, oid: val });
        break;
      }
      default: return;
    }
    this.assignSafe(container, k, val);
  }

  readString(lenSize, charSize) {
    const len = lenSize === 1 ? this._buf.getUint8() : this._buf.getUint32();
    if (len === 0) return '';
    if (len > MAX_STRING_LEN) throw new Error('TLV 字符串长度超限');
    if (charSize === 2) {
      const codes = this._buf.getUint16Array(len);
      // 分块调用 fromCharCode，避免大字符串展开爆调用栈
      let out = '';
      for (let i = 0; i < codes.length; i += 8192) {
        out += String.fromCharCode(...codes.subarray(i, Math.min(codes.length, i + 8192)));
      }
      return out;
    }
    const codes = this._buf.getUint8Array(len);
    let out = '';
    for (let i = 0; i < codes.length; i += 8192) {
      out += String.fromCharCode(...codes.subarray(i, Math.min(codes.length, i + 8192)));
    }
    return out;
  }

  readArrayBuffer() {
    const len = this._buf.getUint32();
    const bytes = this._buf.getUint8Array(len);
    return bytes.buffer;
  }

  readNamedObject(depth) {
    const structName = this.readName();
    const data = {};
    this.readObject(data, depth + 1);
    return { structName, data };
  }

  readObject(container, depth) {
    while (this._buf.cursor() < this._buf.length()) {
      const type = this.readElement(container, depth);
      if (type === 15 || type === null) break;
    }
  }

  readArray(container, depth) {
    const len = this._buf.getUint32();
    if (len === 0) return;
    if (len > MAX_ARRAY_LEN) throw new Error('TLV 数组长度超限');
    const type = this._buf.getUint16();
    if (type === 14 || type === 18 || type === 16) {
      for (let i = 0; i < len; i += 1) this.readElement(container, depth);
      return;
    }
    this.readValueArray(container, type, len);
  }

  readValueArray(container, type, len) {
    switch (type) {
      case 1: for (let i = 0; i < len; i += 1) container.push(this._buf.getInt8()); break;
      case 2: for (let i = 0; i < len; i += 1) container.push(this._buf.getUint8()); break;
      case 3: for (let i = 0; i < len; i += 1) container.push(this._buf.getInt16()); break;
      case 4: for (let i = 0; i < len; i += 1) container.push(this._buf.getUint16()); break;
      case 5: for (let i = 0; i < len; i += 1) container.push(this._buf.getInt32()); break;
      case 6: for (let i = 0; i < len; i += 1) container.push(this._buf.getUint32()); break;
      case 7: for (let i = 0; i < len; i += 1) container.push(this._buf.getFloat32()); break;
      case 8: for (let i = 0; i < len; i += 1) container.push(this._buf.getFloat64()); break;
      case 9: {
        const arr = this._buf.getUint8Array(len);
        for (let i = 0; i < arr.length; i += 1) container.push(arr[i] > 0);
        break;
      }
      case 12: for (let i = 0; i < len; i += 1) container.push(this.readString(4, 2)); break;
      case 13: for (let i = 0; i < len; i += 1) { const r = this.readName(); container.push(r ? r.nameStr : ''); } break;
      case 10:
        for (let i = 0; i < len; i += 1) {
          const oid = this._buf.getUint32();
          container.push(oid);
          this.objRet.__objRefers.push({ parent: container, isArr: true, index: i, oid });
        }
        break;
      case 11:
        for (let i = 0; i < len; i += 1) {
          const oid = this._buf.getFloat64();
          container.push(oid);
          this.objRet.__objRefers.push({ parent: container, isArr: true, index: i, oid });
        }
        break;
      default:
        break;
    }
  }
}

function encodeFrame(obj, options) {
  return new BinWriter(options).write(obj);
}

function decodeFrame(buf) {
  return new BinReader().read(buf);
}

// ---------- WPS 在线表格 / 文档 / 幻灯片语义编解码 ----------

function cellText(cell) {
  const data = cell && cell.value && cell.value.data;
  if (!data) {
    if (cell && typeof cell.str === 'string') return cell.str;
    if (cell && typeof cell.val === 'number') return String(cell.val);
    return '';
  }
  if (data.str !== undefined && data.str !== null && data.str !== '') return String(data.str);
  if (typeof data.val === 'number') return String(data.val);
  if (typeof data.bool === 'boolean') return data.bool ? 'TRUE' : 'FALSE';
  return '';
}

function fillBlocks(res) {
  const out = [];
  for (const f of (res && res.blockPointsFill) || []) {
    for (const a of (f.areas || [])) {
      for (const b of (a.cells && a.cells.blocks) || []) out.push(b);
    }
  }
  return out;
}

function blockCellAt(blocks, row, col) {
  let rowCovered = false;
  let colCovered = false;
  for (const b of blocks || []) {
    const topRow = b.topRow ?? 0;
    const leftCol = b.leftCol ?? 0;
    const rows = b.blockRows || [];
    let width = 0;
    for (const br of rows) if ((br.cells || []).length > width) width = br.cells.length;
    if (col >= leftCol && col < leftCol + width) colCovered = true;
    for (const br of rows) {
      if (topRow + br.blockRowIndex !== row) continue;
      rowCovered = true;
      const idx = col - leftCol;
      if (idx >= 0 && idx < (br.cells || []).length) {
        return { covered: true, value: cellText(br.cells[idx]) };
      }
      if (col >= leftCol && col < leftCol + width) {
        return { covered: true, value: '' };
      }
    }
  }
  return { covered: rowCovered && colCovered, value: '' };
}

function forEachBlockCell(blocks, fn) {
  for (const b of blocks || []) {
    const topRow = b.topRow ?? 0;
    const leftCol = b.leftCol ?? 0;
    for (const br of (b.blockRows || [])) {
      const absRow = topRow + br.blockRowIndex;
      const cells = br.cells || [];
      for (let i = 0; i < cells.length; i += 1) fn(absRow, leftCol + i, cells[i]);
    }
  }
}

function findSheetGrid(decoded, sheetOid) {
  const newObjs = decoded?.versions?.[0]?.newObjs;
  if (!Array.isArray(newObjs)) return null;
  const byId = new Map();
  for (const o of newObjs) byId.set(Number(o.id), o);
  for (const o of newObjs) {
    if (o.clsname !== 'et.KObjSheet' || !o.data || o.data.gridCells === undefined || o.data.gridCells === null) continue;
    if (sheetOid !== undefined && sheetOid !== null && Number(o.id) !== Number(sheetOid)) continue;
    const grid = byId.get(Number(o.data.gridCells));
    if (grid && grid.data) return grid;
  }
  return null;
}

function decodeWorkbookInit(initBuf, requestedSheetName = '') {
  const decoded = decodeFrame(initBuf);
  const v0 = decoded?.versions?.[0];
  if (!v0 || !Array.isArray(v0.newObjs)) {
    return { bookOid: null, sheetOid: null, sheetName: null, sheetNames: [], dataVer: 0, taskVer: 0, sheetIdx: -1, isDoc: true, decoded };
  }
  const newObjs = v0.newObjs;
  const byId = new Map();
  for (const o of newObjs) byId.set(Number(o.id), o);
  const book = newObjs.find(o => o.main);
  if (!book || !book.data || book.data.sheets === undefined || book.data.sheets === null) {
    return { bookOid: null, sheetOid: null, sheetName: null, sheetNames: [], dataVer: v0.dataVer || 0, taskVer: v0.taskVer || 0, sheetIdx: -1, isDoc: true, decoded };
  }
  const sheetsNode = byId.get(Number(book.data.sheets));
  const sheetOids = Array.isArray(sheetsNode?.data) ? sheetsNode.data : [];
  const sheetNames = [];
  for (let i = 0; i < sheetOids.length; i += 1) {
    const o = byId.get(Number(sheetOids[i]));
    const inner = o?.data?.innerData !== undefined ? byId.get(Number(o.data.innerData)) : null;
    sheetNames.push(inner?.data?.name || null);
  }
  let sheetIdx = -1;
  let sheetOid = null;
  let sheetName = requestedSheetName || null;
  if (requestedSheetName) {
    for (let i = 0; i < sheetOids.length; i += 1) {
      if (sheetNames[i] === requestedSheetName) {
        sheetIdx = i;
        sheetOid = Number(sheetOids[i]);
        break;
      }
    }
  } else {
    // 优先取带活动网格的 sheet，否则取第一个具名 sheet
    for (let i = 0; i < sheetOids.length; i += 1) {
      if (sheetNames[i] && findSheetGrid(decoded, Number(sheetOids[i]))) {
        sheetIdx = i;
        sheetOid = Number(sheetOids[i]);
        sheetName = sheetNames[i];
        break;
      }
    }
    if (sheetIdx < 0) {
      for (let i = 0; i < sheetOids.length; i += 1) {
        if (sheetNames[i]) {
          sheetIdx = i;
          sheetOid = Number(sheetOids[i]);
          sheetName = sheetNames[i];
          break;
        }
      }
    }
  }
  return {
    bookOid: Number(book.id),
    sheetOid,
    sheetName,
    sheetNames: sheetNames.filter(Boolean),
    dataVer: v0.dataVer || 0,
    taskVer: v0.taskVer || 0,
    fmlaResVer: decoded.fmlaResVer || 0,
    recalcResVer: decoded.recalcResVer || 0,
    sheetIdx,
    isDoc: false,
    decoded,
  };
}

function extractDocContent(decoded) {
  const parts = [];
  if (Array.isArray(decoded?.textStream)) {
    for (const ts of decoded.textStream) {
      if (Array.isArray(ts?.textRange)) {
        for (const tr of ts.textRange) {
          if (typeof tr?.text === 'string' && tr.text) parts.push(tr.text);
        }
      } else if (typeof ts?.text === 'string' && ts.text) {
        parts.push(ts.text);
      }
    }
  }
  const text = parts.join('');
  const clean = text.replace(/\r\n?/g, '\n');
  const paragraphs = clean.split('\n').map(s => s.trim()).filter(Boolean);
  const cjkChars = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinWords = (clean.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  const nonWsChars = clean.replace(/\s+/g, '').length;
  let serverWordStat = null;
  if (Array.isArray(decoded?.queryResult)) {
    const ws = decoded.queryResult.find(q => q?.name === 'wordStat' && q?.result);
    if (ws) serverWordStat = ws.result;
  }
  return {
    text: clean,
    stats: {
      charCount: clean.length,
      nonWhitespaceChars: nonWsChars,
      wordCount: cjkChars + latinWords,
      paragraphCount: paragraphs.length,
      ...(decoded?.typoInfo?.pageCount ? { pageCount: decoded.typoInfo.pageCount } : {}),
      ...(serverWordStat ? { serverWordStat } : {}),
    },
    docInfo: decoded?.docInfo || null,
  };
}

// 递归收集对象中的文本节点（用于 PPT 各页大纲提取，带深度与数量上限防循环）。
function collectTextsFromNode(node, out, depth = 0) {
  if (!node || depth > 12 || out.length > 2000) return;
  if (typeof node === 'string') return;
  if (Array.isArray(node)) {
    for (const item of node) collectTextsFromNode(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  if (typeof node.text === 'string' && node.text.trim()) out.push(node.text.trim());
  else if (typeof node.str === 'string' && node.str.trim()) out.push(node.str.trim());
  for (const key of Object.keys(node)) {
    if (key.startsWith('__') || key === 'text' || key === 'str' || key === 'fontTable' || key === 'name') continue;
    const v = node[key];
    if (v && typeof v === 'object') collectTextsFromNode(v, out, depth + 1);
  }
}

function extractPptOutline(decoded) {
  const slides = [];
  if (Array.isArray(decoded?.slides)) {
    decoded.slides.forEach((sl, idx) => {
      const lines = [];
      collectTextsFromNode(sl, lines);
      const title = typeof sl?.title === 'string' && sl.title.trim() ? sl.title.trim() : (lines[0] || '');
      slides.push({ index: idx + 1, title, lines: [...new Set(lines)] });
    });
  } else if (Array.isArray(decoded?.versions?.[0]?.newObjs)) {
    const objs = decoded.versions[0].newObjs;
    const slideObjs = objs.filter(o => /slide/i.test(String(o?.clsname || '')) || Array.isArray(o?.data?.shapes));
    slideObjs.forEach((so, idx) => {
      const lines = [];
      collectTextsFromNode(so.data || so, lines);
      slides.push({ index: idx + 1, title: lines[0] || '', lines: [...new Set(lines)] });
    });
  } else if (Array.isArray(decoded?.textStream)) {
    decoded.textStream.forEach((ts, idx) => {
      const lines = [];
      collectTextsFromNode(ts, lines);
      if (lines.length) slides.push({ index: idx + 1, title: lines[0] || '', lines: [...new Set(lines)] });
    });
  }
  const fonts = Array.isArray(decoded?.fontTable) ? decoded.fontTable.map(f => f?.name).filter(Boolean) : [];
  const outlineText = slides.length
    ? slides.map(s => `第 ${s.index} 页${s.title ? `：${s.title}` : ''}\n${s.lines.map(l => `  - ${l}`).join('\n')}`).join('\n\n')
    : '';
  return {
    slideCount: slides.length,
    slides,
    outline: outlineText,
    fonts,
    curDataVer: decoded?.curDataVer ?? null,
    keys: Object.keys(decoded || {}).filter(k => !k.startsWith('__')),
  };
}

function buildWorkbookExecFrame({ sheetOid, sheetIdx, sheetName, seq, commands, dataVer = 0, taskVer = 0, reachVer = 0, fmlaResVer = 0 }) {
  const rows = [];
  const cols = [];
  for (const c of commands) {
    const p = c.param || {};
    if (Array.isArray(p.rgs) && p.rgs[0]) {
      rows.push(p.rgs[0].rowFrom || 0, p.rgs[0].rowTo || 0);
      cols.push(p.rgs[0].colFrom || 0, p.rgs[0].colTo || 0);
    } else {
      rows.push(p.rowFrom || 0, p.rowTo || 0);
      cols.push(p.colFrom || 0, p.colTo || 0);
    }
  }
  const minRow = rows.length ? Math.min(...rows) : 0;
  const maxRow = rows.length ? Math.max(...rows) : 0;
  const minCol = cols.length ? Math.min(...cols) : 0;
  const maxCol = cols.length ? Math.max(...cols) : 0;
  const dv = dataVer || 0;
  const args = {
    commands,
    seq,
    dataVer: dv,
    taskVer: taskVer || dv,
    reachVer: reachVer || dv,
    fmlaResVer: fmlaResVer || dv,
    sparklineRefAreaVer: -1,
    recalcResVer: 0,
    newBlocks: [],
    blockPointsVersion: 1,
    monitorRangesWhenInit: {
      items: [{ key: 'selection', value: [{ rowFrom: minRow, rowTo: maxRow, colFrom: minCol, colTo: maxCol }] }],
      objSheet: sheetOid || 0,
    },
    visibleBlocks: { blocks: [{ row: 0, col: 0 }], objSheet: sheetOid || 0 },
    serializeDelta: true,
  };
  return encodeFrame({ cmd: 'workbook.exec', sequence: seq, args: encodeFrame(args) });
}

function buildWorkbookQueryFrame(seq, queryArgs) {
  return encodeFrame({ cmd: 'workbook.query', sequence: seq, args: encodeFrame({ ...queryArgs, seq }) });
}

function buildLazyBlocksQuery({ sheetOid, activeOid, dataVer = 0, row = 0, col = 0, withLoad = false }) {
  const dv = dataVer || 0;
  return {
    dataVer: dv,
    taskVer: dv,
    reachVer: dv,
    fmlaResVer: dv,
    sparklineRefAreaVer: -1,
    recalcResVer: 0,
    newBlocks: withLoad ? [] : [{ objSheet: sheetOid, row, col }],
    monitorRangesWhenInit: {
      items: [{ key: 'selection', value: [{ rowFrom: row, rowTo: row, colFrom: col, colTo: col }] }],
      objSheet: sheetOid,
    },
    visibleBlocks: withLoad ? { blocks: [], objSheet: activeOid } : { blocks: [{ row, col }], objSheet: sheetOid },
    querySheets: [sheetOid],
    blockPointsVersion: 1,
    serializeDelta: true,
    extendQueryCmds: [{ name: 'query.empty', param: { callBackId: 1, extArgs: [{ type: 'forkQueryInfo', data: {} }] } }],
  };
}

// 防公式注入：默认对以 =/+/-/@ 开头的非纯数值文本自动加前导单引号转义为纯文本，
// 显式传 allowFormula=true 时保留公式；纯有限数值字面量（如 -5、-3.2e4、+12.5）不转义，避免破坏表格数值求和。
const FORMULA_PREFIX_RE = /^[=+\-@]/;
const SAFE_NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
function escapeFormulaText(value, { allowFormula = false } = {}) {
  const s = value === null || value === undefined ? '' : String(value);
  if (allowFormula || !FORMULA_PREFIX_RE.test(s)) return s;
  if (s.length <= 32 && SAFE_NUMERIC_LITERAL_RE.test(s) && Number.isFinite(Number(s))) return s;
  return "'" + s;
}

function buildSetFormulaCommand({ row, col, value, sheetOid, sheetIdx, sheetName, callBackId = 1, allowFormula = false }) {
  return {
    name: 'range.setFormula',
    param: {
      rowFrom: row,
      rowTo: row,
      colFrom: col,
      colTo: col,
      objSheet: sheetOid,
      formula: escapeFormulaText(value, { allowFormula }),
      sheetIdx,
      sheetName,
      refStyle: 'A1',
      protectionParam: { validRefKind: 'onlyRefVisible' },
      callBackId,
    },
  };
}

function buildSheetAddCommand(name) {
  return {
    name: 'sheets.add',
    param: { name: String(name), sheetIdx: -1, objSheet: 0, sheetName: '', refStyle: 'A1' },
  };
}

module.exports = {
  BinWriter,
  BinReader,
  ObjRef,
  Float64,
  encodeFrame,
  decodeFrame,
  binWriter: encodeFrame,
  binReader: decodeFrame,
  cellText,
  fillBlocks,
  blockCellAt,
  forEachBlockCell,
  findSheetGrid,
  decodeWorkbookInit,
  extractDocContent,
  extractPptOutline,
  buildWorkbookExecFrame,
  buildWorkbookQueryFrame,
  buildLazyBlocksQuery,
  escapeFormulaText,
  buildSetFormulaCommand,
  buildSheetAddCommand,
};
