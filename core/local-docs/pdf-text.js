'use strict';
// 本地资料夹 · 纯 Node PDF 文本提取（core/local-docs/pdf-text.js，2026-12-09）。
// 只用 node:zlib：扫出全部对象（含 PDF 1.5 的对象流 ObjStm）→ 沿 Catalog/Pages 树按页取内容流 →
// 解 FlateDecode → 解析文字操作符（Tj / TJ / ' / "）→ 用字体的 ToUnicode CMap 把字码还原成 Unicode。
// 没有文字层的扫描件返回 scannedPdf: true；加密件返回 encrypted: true；全程有时间、解压总量、字数三道上限，绝不死循环。
const zlib = require('node:zlib');

const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const DEFAULTS = { maxChars: 200000, timeBudgetMs: 8000, maxInflateTotal: 64 * 1024 * 1024, maxPages: 3000 };
const MAX_CMAP_ENTRIES = 65536;   // 一个 ToUnicode CMap 最多展开的字码数（防 bfrange 展开撑爆内存）
const MAX_DEPTH = 64;             // 字典 / 数组嵌套深度上限（防栈溢出）
const MAX_OBJ_BODY = 64 * 1024;   // 单个对象字典文本上限（防没有 endobj 时反复切大串）

class PdfError extends Error {
  constructor(message, code = 'bad-pdf') { super(message); this.code = code; }
}

const isWs = c => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = c => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

// ---------- 通用 PDF 对象解析（字典、数组、名字、数字、字符串、引用） ----------
function parseValue(s, pos, depth = 0) {
  pos = skipWs(s, pos);
  const c = s.charCodeAt(pos);
  if (depth > MAX_DEPTH && (c === 0x3c || c === 0x5b)) return { value: null, pos: pos + 1 };   // 嵌套过深：安全截断
  if (c === 0x3c && s.charCodeAt(pos + 1) === 0x3c) { // << dict >>
    const dict = {};
    pos += 2;
    for (let guard = 0; guard < 100000; guard++) {
      pos = skipWs(s, pos);
      if (pos >= s.length) break;
      if (s.charCodeAt(pos) === 0x3e && s.charCodeAt(pos + 1) === 0x3e) { pos += 2; break; }
      if (s.charCodeAt(pos) !== 0x2f) { pos += 1; continue; }
      const key = readName(s, pos);
      const v = parseValue(s, key.pos, depth + 1);
      dict[key.value] = v.value;
      pos = v.pos;
    }
    return { value: dict, pos };
  }
  if (c === 0x5b) { // [ array ]
    const arr = [];
    pos += 1;
    for (let guard = 0; guard < 1000000; guard++) {
      pos = skipWs(s, pos);
      if (pos >= s.length) break;
      if (s.charCodeAt(pos) === 0x5d) { pos += 1; break; }
      const v = parseValue(s, pos, depth + 1);
      if (v.pos <= pos) { pos += 1; continue; }
      arr.push(v.value);
      pos = v.pos;
    }
    return { value: arr, pos };
  }
  if (c === 0x2f) { const n = readName(s, pos); return { value: { name: n.value }, pos: n.pos }; }
  if (c === 0x28) { const r = readLiteral(s, pos); return { value: { str: r.value }, pos: r.pos }; }
  if (c === 0x3c) { const r = readHex(s, pos); return { value: { str: r.value }, pos: r.pos }; }
  const num = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(s.slice(pos, pos + 32));
  if (num) {
    const after = pos + num[0].length;
    if (/^\d+$/.test(num[0])) {
      const ref = /^\s+(\d+)\s+R(?![A-Za-z])/.exec(s.slice(after, after + 24));
      if (ref) return { value: { ref: Number(num[0]) }, pos: after + ref[0].length };
    }
    return { value: Number(num[0]), pos: after };
  }
  const word = /^[A-Za-z]+/.exec(s.slice(pos, pos + 16));
  if (word) {
    const w = word[0];
    return { value: w === 'true' ? true : w === 'false' ? false : null, pos: pos + w.length };
  }
  return { value: null, pos: pos + 1 };
}

function skipWs(s, pos) {
  while (pos < s.length) {
    const c = s.charCodeAt(pos);
    if (isWs(c)) { pos++; continue; }
    if (c === 0x25) { while (pos < s.length && s.charCodeAt(pos) !== 0x0a && s.charCodeAt(pos) !== 0x0d) pos++; continue; }
    break;
  }
  return pos;
}

function readName(s, pos) {
  let end = pos + 1;
  while (end < s.length) { const c = s.charCodeAt(end); if (isWs(c) || isDelim(c)) break; end++; }
  const value = s.slice(pos + 1, end).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return { value, pos: end };
}

// 字面量串：( ... ) 支持嵌套括号、反斜杠转义与八进制；返回 latin1 字节串
function readLiteral(s, pos) {
  let out = '';
  let depth = 0;
  let i = pos + 1;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      const n = s[i + 1];
      if (n === undefined) break;
      if (n >= '0' && n <= '7') {
        const m = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))[0];
        out += String.fromCharCode(parseInt(m, 8) & 0xff);
        i += m.length;
        continue;
      }
      i += 1;
      if (n === 'n') out += '\n';
      else if (n === 'r') out += '\r';
      else if (n === 't') out += '\t';
      else if (n === 'b') out += '\b';
      else if (n === 'f') out += '\f';
      else if (n === '\r') { if (s[i + 1] === '\n') i += 1; }
      else if (n === '\n') { /* 续行 */ }
      else out += n;
      continue;
    }
    if (ch === '(') { depth++; out += ch; continue; }
    if (ch === ')') { if (depth === 0) { i += 1; break; } depth--; out += ch; continue; }
    out += ch;
  }
  return { value: out, pos: i };
}

function readHex(s, pos) {
  const end = s.indexOf('>', pos + 1);
  const stop = end < 0 ? s.length : end;
  let hex = s.slice(pos + 1, stop).replace(/[^0-9a-fA-F]/g, '');
  if (hex.length % 2) hex += '0';
  let out = '';
  for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return { value: out, pos: stop + 1 };
}

// ---------- 文档级：扫对象、解流、建页树 ----------
function createDoc(buf, opts) {
  const s = buf.toString('latin1');
  const deadline = Date.now() + opts.timeBudgetMs;
  let inflated = 0;
  const objects = new Map();   // num -> { body: string, stream: [start,end] | null, fromObjStm?: string }
  const cache = new Map();

  const checkTime = () => { if (Date.now() > deadline) throw new PdfError('解析 PDF 超时', 'timeout'); };

  // 关键字下一次出现的位置记下来：扫描只往前走，大量没有 endobj 的对象也只扫一遍
  const memo = new Map();
  const nextIdx = (word, from) => {
    const hit = memo.get(word);
    if (hit && hit.from <= from && (hit.at < 0 || hit.at >= from)) return hit.at;
    const at = s.indexOf(word, from);
    memo.set(word, { from, at });
    return at;
  };
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    checkTime();
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endobj = nextIdx('endobj', bodyStart);
    const streamKw = nextIdx('stream', bodyStart);
    const dictAt = nextIdx('<<', bodyStart);
    if (streamKw >= 0 && streamKw - bodyStart <= MAX_OBJ_BODY && (endobj < 0 || streamKw < endobj) && dictAt >= 0 && dictAt < streamKw) {
      const dictStr = s.slice(bodyStart, streamKw);
      let dataStart = streamKw + 6;
      if (s[dataStart] === '\r') dataStart++;
      if (s[dataStart] === '\n') dataStart++;
      let dataEnd = -1;
      const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictStr);
      if (len) {
        const e = dataStart + Number(len[1]);
        if (e <= s.length && /^\s*endstream/.test(s.slice(e, e + 32))) dataEnd = e;
      }
      if (dataEnd < 0) {
        const es = s.indexOf('endstream', dataStart);
        dataEnd = es < 0 ? s.length : es;
        while (dataEnd > dataStart && (s[dataEnd - 1] === '\n' || s[dataEnd - 1] === '\r')) dataEnd--;
      }
      objects.set(num, { body: dictStr, stream: [dataStart, dataEnd] });
      const after = nextIdx('endobj', dataEnd);
      re.lastIndex = after < 0 ? dataEnd : after + 6;
    } else {
      objects.set(num, { body: s.slice(bodyStart, Math.min(endobj < 0 ? s.length : endobj, bodyStart + MAX_OBJ_BODY)), stream: null });
      if (endobj >= 0) re.lastIndex = endobj + 6;
    }
  }

  function get(num) {
    if (cache.has(num)) return cache.get(num);
    const o = objects.get(num);
    if (!o) return null;
    let value = null;
    try { value = parseValue(o.body, 0).value; } catch { value = null; }
    const rec = { value, stream: o.stream };
    cache.set(num, rec);
    return rec;
  }
  const resolve = (v, depth = 0) => {
    let cur = v;
    while (cur && typeof cur === 'object' && 'ref' in cur && depth++ < 16) { const r = get(cur.ref); cur = r ? r.value : null; }
    return cur;
  };
  const nameOf = v => { const r = resolve(v); return r && typeof r === 'object' && 'name' in r ? r.name : ''; };

  function decodeStream(rec) {
    if (!rec || !rec.stream) return Buffer.alloc(0);
    checkTime();
    const dict = rec.value && typeof rec.value === 'object' ? rec.value : {};
    let data = Buffer.from(s.slice(rec.stream[0], rec.stream[1]), 'latin1');
    const filterVal = resolve(dict.Filter);
    const filters = Array.isArray(filterVal) ? filterVal.map(nameOf) : filterVal ? [nameOf(filterVal)] : [];
    for (const f of filters) {
      if (f === 'FlateDecode' || f === 'Fl') {
        const budget = Math.min(MAX_STREAM_BYTES, Math.max(0, opts.maxInflateTotal - inflated));
        if (budget <= 0) throw new PdfError('PDF 解压总量超过上限', 'too-large');
        try {
          data = zlib.inflateSync(data, { maxOutputLength: budget, finishFlush: zlib.constants.Z_SYNC_FLUSH });
        } catch (error) {
          if (error && error.code === 'ERR_BUFFER_TOO_LARGE') throw new PdfError('PDF 内容流解压后超过上限', 'too-large');
          return Buffer.alloc(0);
        }
        inflated += data.length;
      } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
        data = Buffer.from(readHex(data.toString('latin1').replace(/>.*$/s, '') + '>', -1).value, 'latin1');
      } else {
        return Buffer.alloc(0);   // 图片等其他编码与文字无关，跳过
      }
    }
    return data;
  }

  // 对象流（PDF 1.5+）：页面、字体字典常常压在这里面
  for (const [num, o] of [...objects]) {
    if (!o.stream || !/\/Type\s*\/ObjStm/.test(o.body)) continue;
    checkTime();
    const rec = get(num);
    const dict = rec.value || {};
    const n = Number(resolve(dict.N)) || 0;
    const first = Number(resolve(dict.First)) || 0;
    const text = decodeStream(rec).toString('latin1');
    const head = text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i + 1 < head.length && i / 2 < n; i += 2) {
      const objNum = head[i];
      const start = first + head[i + 1];
      const end = i + 3 < head.length ? first + head[i + 3] : text.length;
      if (!objects.has(objNum)) objects.set(objNum, { body: text.slice(start, end), stream: null });
    }
  }

  const encrypted = /\/Encrypt\s+\d+\s+\d+\s+R/.test(s) || /\/Encrypt\s*<</.test(s);

  function pages() {
    const out = [];
    const seen = new Set();
    const walk = (node, inherited, depth) => {
      if (depth > 64 || out.length >= opts.maxPages) return;
      checkTime();
      const key = node && node.ref;
      if (key != null) { if (seen.has(key)) return; seen.add(key); }
      const d = resolve(node);
      if (!d || typeof d !== 'object') return;
      const res = d.Resources ? d.Resources : inherited;
      const type = nameOf(d.Type);
      if (type === 'Pages' || Array.isArray(resolve(d.Kids))) {
        for (const kid of resolve(d.Kids) || []) walk(kid, res, depth + 1);
      } else {
        out.push({ dict: d, resources: res });
      }
    };
    let root = null;
    const trailers = [...s.matchAll(/trailer\s*<</g)];
    for (const t of trailers.reverse()) {
      const v = parseValue(s, t.index + 7).value;
      if (v && v.Root) { root = v.Root; break; }
    }
    if (!root) {
      for (const [num, o] of objects) {
        if (/\/Type\s*\/XRef/.test(o.body) || /\/Type\s*\/Catalog/.test(o.body)) {
          const v = get(num).value;
          if (v && v.Root) { root = v.Root; break; }
          if (v && nameOf(v.Type) === 'Catalog') { root = { ref: num }; break; }
        }
      }
    }
    const catalog = resolve(root);
    if (catalog && catalog.Pages) walk(catalog.Pages, null, 0);
    if (!out.length) {
      // 兜底：页树坏了，按对象号顺序找 /Type /Page
      for (const [num, o] of [...objects].sort((a, b) => a[0] - b[0])) {
        if (/\/Type\s*\/Page(?![s\w])/.test(o.body)) { const v = get(num).value; if (v) out.push({ dict: v, resources: v.Resources || null }); }
        if (out.length >= opts.maxPages) break;
      }
    }
    return out;
  }

  return { get, resolve, nameOf, decodeStream, pages, encrypted, checkTime };
}

// ---------- 字体：ToUnicode CMap ----------
// 取 begin…end 之间的各段（indexOf 线性扫描，未闭合就停）
function sections(text, begin, end) {
  const out = [];
  let pos = 0;
  for (;;) {
    const b = text.indexOf(begin, pos);
    if (b < 0) break;
    const e = text.indexOf(end, b + begin.length);
    if (e < 0) break;
    out.push(text.slice(b + begin.length, e));
    pos = e + end.length;
  }
  return out;
}
// 十六进制目标串 → UTF-16 码元数组
function units16(h) {
  const hex = h.length % 2 ? h + '0' : h;
  const out = [];
  if (hex.length === 2) { out.push(parseInt(hex, 16)); return out; }
  for (let i = 0; i + 3 < hex.length; i += 4) out.push(parseInt(hex.slice(i, i + 4), 16));
  return out;
}
// 返回 { map: Map<code*4+len, string>, ranges, lens }；最多展开 65536 个字码，每 4096 个检查一次超时
function parseCMap(text, tick = () => {}) {
  const map = new Map();
  const ranges = [];
  const hexToInt = h => parseInt(h, 16);
  const put = (len, code, str) => { map.set(code * 4 + len, str); if ((map.size & 0xfff) === 0) tick(); };
  const full = () => map.size >= MAX_CMAP_ENTRIES;
  for (const block of sections(text, 'begincodespacerange', 'endcodespacerange')) {
    for (const p of block.matchAll(/<([0-9a-fA-F]{1,8})>\s*<([0-9a-fA-F]{1,8})>/g)) {
      if (ranges.length < 64) ranges.push({ len: Math.ceil(p[1].length / 2), lo: hexToInt(p[1]), hi: hexToInt(p[2]) });
    }
  }
  const guess = len => { if (!ranges.length) ranges.push({ len, lo: 0, hi: 0xffffffff, guessed: true }); };
  for (const block of sections(text, 'beginbfchar', 'endbfchar')) {
    for (const p of block.matchAll(/<([0-9a-fA-F]{1,8})>\s*<([0-9a-fA-F]{0,64})>/g)) {
      if (full()) break;
      const len = Math.ceil(p[1].length / 2);
      put(len, hexToInt(p[1]), String.fromCharCode(...units16(p[2])));
      guess(len);
    }
  }
  for (const block of sections(text, 'beginbfrange', 'endbfrange')) {
    const re = /<([0-9a-fA-F]{1,8})>\s*<([0-9a-fA-F]{1,8})>\s*(?:<([0-9a-fA-F]{0,64})>|\[([^\]]{0,65536})\])/g;
    let p;
    while (!full() && (p = re.exec(block))) {
      tick();
      const len = Math.ceil(p[1].length / 2);
      const lo = hexToInt(p[1]);
      const hi = Math.min(hexToInt(p[2]), lo + 65535, lo + (MAX_CMAP_ENTRIES - map.size) - 1);
      if (p[3] !== undefined) {
        // 目标串最后一个码元逐个加 1：前缀只算一次，不逐项分配 Buffer
        const u = units16(p[3]);
        if (!u.length) continue;
        const one = p[3].length <= 2;
        const prefix = String.fromCharCode(...u.slice(0, -1));
        const last = u[u.length - 1];
        for (let code = lo; code <= hi; code++) {
          put(len, code, prefix + String.fromCharCode(one ? (last + code - lo) & 0xff : (last + code - lo) & 0xffff));
        }
      } else {
        let k = 0;
        for (const x of p[4].matchAll(/<([0-9a-fA-F]{0,64})>/g)) {
          if (lo + k > hi || full()) break;
          put(len, lo + k, String.fromCharCode(...units16(x[1])));
          k += 1;
        }
      }
      guess(len);
    }
  }
  const lens = ranges.length ? [...new Set(ranges.map(r => r.len))].sort((a, b) => a - b) : [];
  return { map, ranges, lens };
}

function makeFont(doc, fontRef) {
  const d = doc.resolve(fontRef);
  const subtype = d ? doc.nameOf(d.Subtype) : '';
  let cmap = null;
  if (d && d.ToUnicode) {
    try {
      const rec = d.ToUnicode.ref != null ? doc.get(d.ToUnicode.ref) : null;
      const text = rec ? doc.decodeStream(rec).toString('latin1') : '';
      if (text) cmap = parseCMap(text, doc.checkTime);
    } catch (error) { if (error && error.code === 'timeout') throw error; cmap = null; }
  }
  const twoByte = subtype === 'Type0';
  return {
    cid: twoByte,
    decode(bytes) {
      if (cmap && cmap.map.size) {
        let out = '';
        const lens = cmap.lens.length ? cmap.lens : [twoByte ? 2 : 1];
        for (let i = 0; i < bytes.length;) {
          let hit = false;
          for (const len of lens) {
            if (i + len > bytes.length) continue;
            let code = 0;
            for (let k = 0; k < len; k++) code = code * 256 + bytes.charCodeAt(i + k);
            const inRange = cmap.ranges.some(r => r.len === len && code >= r.lo && code <= r.hi);
            const ch = cmap.map.get(code * 4 + len);
            if (ch !== undefined || (inRange && len === lens[lens.length - 1])) {
              if (ch) out += ch;
              i += len; hit = true; break;
            }
          }
          if (!hit) i += lens[0];
        }
        return out;
      }
      if (twoByte) return '';   // CID 字体又没有 ToUnicode：字码无法还原，宁缺勿造乱码
      return decodeLooseString(bytes);
    },
  };
}

// 没有字体映射时：UTF-16BE BOM 按 Unicode 解，其余按单字节拉丁字符
function decodeLooseString(bytes) {
  if (bytes.charCodeAt(0) === 0xfe && bytes.charCodeAt(1) === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1));
    return out;
  }
  return bytes.replace(/[\x00-\x08\x0b\x0e-\x1f]/g, '');
}

// ---------- 内容流：文字操作符 ----------
function runContent(doc, data, resources, ctx, depth = 0) {
  if (depth > 3) return;
  const s = data.toString('latin1');
  const res = doc.resolve(resources) || {};
  const fontsDict = doc.resolve(res.Font) || {};
  const xobjects = doc.resolve(res.XObject) || {};
  const fontCache = ctx.fontCache;
  let font = null;
  const stack = [];
  let lastY = null;
  const emit = text => { if (text) ctx.push(text); };
  const newline = () => ctx.push('\n');
  const show = bytes => emit(font ? font.decode(bytes) : decodeLooseString(bytes));
  let pos = 0;
  let ops = 0;
  while (pos < s.length) {
    if ((++ops & 0x3ff) === 0) doc.checkTime();
    if (ctx.full()) return;
    pos = skipWs(s, pos);
    if (pos >= s.length) break;
    const c = s.charCodeAt(pos);
    if (c === 0x28) { const r = readLiteral(s, pos); stack.push({ str: r.value }); pos = r.pos; continue; }
    if (c === 0x3c && s.charCodeAt(pos + 1) !== 0x3c) { const r = readHex(s, pos); stack.push({ str: r.value }); pos = r.pos; continue; }
    if (c === 0x5b || c === 0x2f || (c === 0x3c && s.charCodeAt(pos + 1) === 0x3c)) {
      const v = parseValue(s, pos); stack.push(v.value); pos = Math.max(v.pos, pos + 1); continue;
    }
    const num = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(s.slice(pos, pos + 32));
    if (num) { stack.push(Number(num[0])); pos += num[0].length; continue; }
    let end = pos;
    while (end < s.length) { const ch = s.charCodeAt(end); if (isWs(ch) || isDelim(ch)) break; end++; }
    if (end === pos) { pos++; continue; }
    const op = s.slice(pos, end);
    pos = end;
    switch (op) {
      case 'BT': lastY = null; break;
      case 'Tf': {
        const name = stack[stack.length - 2];
        const key = name && name.name;
        if (key) {
          const fref = fontsDict[key];
          const cacheKey = fref && fref.ref != null ? `r${fref.ref}` : `n${key}:${depth}`;
          if (!fontCache.has(cacheKey)) fontCache.set(cacheKey, makeFont(doc, fref));
          font = fontCache.get(cacheKey);
        }
        break;
      }
      case 'Tj': { const v = stack[stack.length - 1]; if (v && v.str != null) show(v.str); break; }
      case "'": case '"': { newline(); const v = stack[stack.length - 1]; if (v && v.str != null) show(v.str); break; }
      case 'TJ': {
        const arr = stack[stack.length - 1];
        if (Array.isArray(arr)) {
          for (const it of arr) {
            if (it && it.str != null) show(it.str);
            else if (typeof it === 'number' && it < -180) emit(' ');
          }
        }
        break;
      }
      case 'Td': case 'TD': { const ty = stack[stack.length - 1]; if (typeof ty === 'number' && Math.abs(ty) > 0.5) newline(); else if (typeof stack[stack.length - 2] === 'number' && stack[stack.length - 2] > 1) emit(' '); break; }
      case 'T*': newline(); break;
      case 'Tm': { const y = stack[stack.length - 1]; if (typeof y === 'number') { if (lastY !== null && Math.abs(y - lastY) > 0.5) newline(); lastY = y; } break; }
      case 'ET': emit(' '); break;
      case 'Do': {
        const nm = stack[stack.length - 1];
        const ref = nm && nm.name ? xobjects[nm.name] : null;
        if (ref && ref.ref != null && !ctx.formSeen.has(ref.ref)) {
          ctx.formSeen.add(ref.ref);
          const rec = doc.get(ref.ref);
          if (rec && rec.value && doc.nameOf(rec.value.Subtype) === 'Form') {
            runContent(doc, doc.decodeStream(rec), rec.value.Resources || resources, ctx, depth + 1);
          }
        }
        break;
      }
      case 'ID': {
        // 内联图片：二进制数据一直到 EI，整段跳过
        let k = pos;
        for (;;) {
          k = s.indexOf('EI', k);
          if (k < 0) { pos = s.length; break; }
          if (isWs(s.charCodeAt(k - 1)) && (k + 2 >= s.length || isWs(s.charCodeAt(k + 2)))) { pos = k + 2; break; }
          k += 2;
        }
        break;
      }
      default: break;
    }
    stack.length = 0;
  }
}

function tidy(text) {
  return String(text || '')
    .replace(/[ \t\f\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/([　-鿿＀-￯]) (?=[　-鿿＀-￯])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 主入口：返回 { pages: [{ page, text }], pageCount, scannedPdf, encrypted, truncated }
function extractPdfText(buf, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.toString('latin1', 0, 1024).indexOf('%PDF') < 0) throw new PdfError('不是有效的 PDF 文件');
  const doc = createDoc(buf, opts);
  if (doc.encrypted) return { pages: [], pageCount: 0, scannedPdf: false, encrypted: true, truncated: false };
  const list = doc.pages();
  const out = [];
  let total = 0;
  let truncated = false;
  const fontCache = new Map();
  for (let i = 0; i < list.length; i++) {
    doc.checkTime();
    const { dict, resources } = list[i];
    const parts = [];
    let pageChars = 0;
    const ctx = {
      fontCache,
      formSeen: new Set(),
      push: t => { parts.push(t); pageChars += t.length; },
      full: () => total + pageChars >= opts.maxChars,
    };
    const contents = doc.resolve(dict.Contents);
    const refs = Array.isArray(contents) ? contents : dict.Contents ? [dict.Contents] : [];
    const streams = [];
    for (const r of refs) {
      const rec = r && r.ref != null ? doc.get(r.ref) : null;
      if (rec) streams.push(doc.decodeStream(rec));
    }
    if (streams.length) runContent(doc, Buffer.concat(streams.flatMap(b => [b, Buffer.from('\n')])), resources, ctx);
    let text = tidy(parts.join(''));
    if (total + text.length > opts.maxChars) { text = text.slice(0, Math.max(0, opts.maxChars - total)); truncated = true; }
    total += text.length;
    out.push({ page: i + 1, text });
    if (total >= opts.maxChars) { truncated = true; break; }
  }
  const meaningful = out.reduce((n, p) => n + p.text.replace(/\s/g, '').length, 0);
  return { pages: out, pageCount: list.length, scannedPdf: list.length > 0 && meaningful < Math.max(8, list.length * 2), encrypted: false, truncated };
}

module.exports = { extractPdfText, PdfError, parseCMap };
