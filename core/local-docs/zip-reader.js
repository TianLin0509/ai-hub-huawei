'use strict';
// 本地资料夹 · 轻量 ZIP 读取器（core/local-docs/zip-reader.js，2026-12-09）。
// docx / xlsx / pptx 都是 ZIP 包：这里只读「中央目录」拿到条目表，按需解压单个条目，
// 只用 node:zlib 的 inflateRawSync，零第三方依赖。
// 防 Zip Bomb：声明大小超过上限直接拒绝；实际解压也用 maxOutputLength 卡死上限（声明可以造假）。
const zlib = require('node:zlib');

const MAX_ENTRY_BYTES = 32 * 1024 * 1024;   // 单条目解压后上限 32 MB
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;   // 整包累计解压上限 64 MB（防多条目、重复读取叠加放大）
const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

class ZipError extends Error {
  constructor(message, code = 'bad-zip') { super(message); this.code = code; }
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

// 返回 { entries: Map<name, entry>, read(name) }；读不出中央目录就抛 ZipError。
function openZip(buf, { maxEntryBytes = MAX_ENTRY_BYTES, maxTotalBytes = MAX_TOTAL_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('不是有效的 ZIP 文件');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new ZipError('不是有效的 ZIP 文件（找不到目录结尾）');
  const count = buf.readUInt16LE(eocd + 10);
  const cenSize = buf.readUInt32LE(eocd + 12);
  const cenOffset = buf.readUInt32LE(eocd + 16);
  if (cenOffset === 0xffffffff || count === 0xffff) throw new ZipError('不支持 ZIP64 超大包', 'zip64');
  if (cenOffset + cenSize > buf.length) throw new ZipError('ZIP 目录越界');
  const entries = new Map();
  let p = cenOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) throw new ZipError('ZIP 目录损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
    entries.set(name, { name, flags, method, compSize, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  let used = 0;   // 本包已解压的累计字节
  const tooBig = name => new ZipError(`条目 ${name} 解压后超过上限（单条 ${Math.round(maxEntryBytes / 1048576)} MB / 整包 ${Math.round(maxTotalBytes / 1048576)} MB）`, 'zip-bomb');
  function readEntry(name) {
    const e = entries.get(name);
    if (!e) return null;
    if (e.flags & 0x1) throw new ZipError('文档已加密', 'encrypted');
    const limit = Math.min(maxEntryBytes, maxTotalBytes - used);
    if (limit <= 0 || e.size > limit || e.compSize === 0xffffffff) throw tooBig(name);
    const lp = e.localOffset;
    if (lp + 30 > buf.length || buf.readUInt32LE(lp) !== LOC_SIG) throw new ZipError('ZIP 条目头损坏');
    const start = lp + 30 + buf.readUInt16LE(lp + 26) + buf.readUInt16LE(lp + 28);
    const end = start + e.compSize;
    if (end > buf.length) throw new ZipError('ZIP 条目越界');
    const raw = buf.subarray(start, end);
    let out;
    if (e.method === 0) {
      if (raw.length > limit) throw tooBig(name);
      out = Buffer.from(raw);
    } else if (e.method === 8) {
      try {
        out = zlib.inflateRawSync(raw, { maxOutputLength: limit });
      } catch (error) {
        if (error && (error.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|buffer/i.test(error.message || ''))) throw tooBig(name);
        throw new ZipError(`条目 ${name} 解压失败`);
      }
    } else throw new ZipError(`不支持的压缩方式 ${e.method}`, 'unsupported');
    used += out.length;
    return out;
  }

  return {
    entries,
    names: () => [...entries.keys()],
    has: name => entries.has(name),
    read: readEntry,
    readText: name => { const b = readEntry(name); return b ? b.toString('utf8') : null; },
  };
}

module.exports = { openZip, ZipError, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES };
