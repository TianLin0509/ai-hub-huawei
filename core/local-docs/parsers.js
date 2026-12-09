'use strict';
// 本地资料夹 · 多格式正文提取与切块（core/local-docs/parsers.js，2026-12-09）。
// Word / Excel / PPT 走 zip-reader 读 XML；PDF 走 pdf-text；Markdown / TXT / CSV 按 UTF-8 → GB18030 解码。
// 每块约 600–1000 字，带出处（locator）：段落号 + 标题 / 工作表 + 行号 / 第 N 页 / 章节 + 行号。
// 解析在主进程里跑：XML 一律用 indexOf 单趟线性扫描（不用遇到未闭合标签会退化成二次方的懒惰正则），
// 同一个 XML 被重复引用只读一次，正文攒够 20 万字立即停。
const fs = require('node:fs');
const path = require('node:path');
const { openZip } = require('./zip-reader');
const { extractPdfText } = require('./pdf-text');
const { LIMITS, extOf } = require('./policy');

const TARGET = 800;
const MAX_CHUNK = 1000;
const LEAD = 120;   // 相邻块重叠：前一块末尾带进下一块的检索内容

const ENTITY = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
function unescapeXml(s) {
  return String(s || '').replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{1,8});/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return ''; }
    }
    return ENTITY[e] ?? m;
  });
}
const clean = s => String(s || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[ \t　]+/g, ' ').trim();

// ---------- 线性 XML 扫描 ----------
const TAG_END = new Set([0x20, 0x09, 0x0a, 0x0d, 0x3e, 0x2f]);
// 从 from 起找下一个 <name 开始标签（name 后只能是空白、> 或 /）；找不到、或标签没有 '>' 返回 null
function nextTag(xml, name, from) {
  const open = '<' + name;
  let i = from;
  for (;;) {
    i = xml.indexOf(open, i);
    if (i < 0) return null;
    if (TAG_END.has(xml.charCodeAt(i + open.length))) break;
    i += open.length;
  }
  const gt = xml.indexOf('>', i);
  if (gt < 0) return null;
  const self = xml.charCodeAt(gt - 1) === 0x2f;
  return { start: i, attrs: xml.slice(i + open.length, self ? gt - 1 : gt), end: gt + 1, self };
}
// 逐个取 <name …>内容</name>（自闭合给空内容）；遇到没有闭合的就停（后面都是不完整的），整体只扫一遍
function blocks(xml, name) {
  const out = [];
  const close = '</' + name + '>';
  let pos = 0;
  for (;;) {
    const t = nextTag(xml, name, pos);
    if (!t) break;
    if (t.self) { out.push({ attrs: t.attrs, inner: '', start: t.start }); pos = t.end; continue; }
    const c = xml.indexOf(close, t.end);
    if (c < 0) break;
    out.push({ attrs: t.attrs, inner: xml.slice(t.end, c), start: t.start });
    pos = c + close.length;
  }
  return out;
}
const textOf = (xml, name) => unescapeXml(blocks(xml, name).map(b => b.inner).join(''));
const attr = (attrs, key) => { const m = new RegExp(`(?:^|\\s)${key}="([^"]*)"`).exec(attrs); return m ? m[1] : undefined; };
// 去掉某种块（如 Excel 注音 <rPh>）
function stripBlocks(xml, name) {
  const close = '</' + name + '>';
  let out = '';
  let pos = 0;
  for (;;) {
    const t = nextTag(xml, name, pos);
    if (!t) break;
    out += xml.slice(pos, t.start);
    if (t.self) { pos = t.end; continue; }
    const c = xml.indexOf(close, t.end);
    if (c < 0) return out;
    pos = c + close.length;
  }
  return out + xml.slice(pos);
}

// ---------- 切块：把「单元」（段落、表格行、幻灯片、页、行）拼成块 ----------
// units: [{ text, group }]；group 变了强制换块（换页、换表、换章节）；locate(first, last) 生成出处；prefix(first) 给块首补上下文
function pack(units, locate, prefix = null) {
  const chunks = [];
  let cur = [];
  let len = 0;
  const flush = () => {
    if (!cur.length) return;
    const head = prefix ? prefix(cur[0]) : '';
    const text = (head ? head + '\n' : '') + cur.map(u => u.text).join('\n');
    chunks.push({ locator: locate(cur[0], cur[cur.length - 1]), text });
    cur = []; len = 0;
  };
  for (const u of units) {
    if (!u.text) continue;
    if (cur.length && (u.group !== cur[0].group || len + u.text.length > MAX_CHUNK || len >= TARGET)) flush();
    if (u.text.length > MAX_CHUNK) {
      // 超长单元（长段落、整页 PDF）：按句读切成几段，出处相同
      for (const piece of splitLong(u.text)) { cur = [{ ...u, text: piece }]; len = piece.length; flush(); }
      continue;
    }
    cur.push(u);
    len += u.text.length + 1;
  }
  flush();
  return chunks;
}

function splitLong(text) {
  const out = [];
  let rest = text;
  while (rest.length > MAX_CHUNK) {
    let cut = -1;
    const win = rest.slice(TARGET - 200, MAX_CHUNK);
    const m = [...win.matchAll(/[。！？；.!?;\n]/g)].pop();
    if (m) cut = TARGET - 200 + m.index + 1;
    if (cut <= 0) cut = TARGET;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest);
  return out;
}

const range = (a, b, unit = '') => (a === b ? `${unit}${a}` : `${unit}${a}–${unit}${b}`);
// 正文字数计数：攒够 20 万字后各解析循环立刻停，不等到最后才截断
function budget() { let n = 0; return { add: t => { n += t.length; }, full: () => n >= LIMITS.maxChars }; }

// ---------- Word ----------
function headingStyles(zip) {
  const ids = new Set();
  const xml = zip.has('word/styles.xml') ? zip.readText('word/styles.xml') : '';
  for (const b of blocks(xml, 'w:style')) {
    const id = attr(b.attrs, 'w:styleId');
    if (!id) continue;
    const name = /<w:name w:val="([^"]{1,80})"/.exec(b.inner);
    if ((name && /^(heading|标题)\s*\d|^title$/i.test(name[1])) || /<w:outlineLvl w:val="\d"/.test(b.inner)) ids.add(id);
  }
  return ids;
}
// 段落 / 单元格里的文字：<w:t> 正文、<w:tab/> 制表、<w:br/> 换行；删除修订 <w:delText> 不算
function runText(xml) {
  let out = '';
  let i = 0;
  for (;;) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    const gt = xml.indexOf('>', lt);
    if (gt < 0) break;
    const name = (/^[\w:]+/.exec(xml.slice(lt + 1, Math.min(gt, lt + 24))) || [''])[0];
    const self = xml.charCodeAt(gt - 1) === 0x2f;
    i = gt + 1;
    if (name === 'w:t' && !self) {
      const c = xml.indexOf('</w:t>', i);
      if (c < 0) break;
      out += xml.slice(i, c);
      i = c + 6;
    } else if (name === 'w:delText' && !self) {
      const c = xml.indexOf('</w:delText>', i);
      if (c < 0) break;
      i = c + 12;
    } else if (name === 'w:tab') out += '\t';
    else if (name === 'w:br' || name === 'w:cr') out += '\n';
  }
  return unescapeXml(out);
}

function parseDocx(buf) {
  const zip = openZip(buf);
  const xml = zip.readText('word/document.xml');
  if (!xml) throw new Error('不是有效的 Word 文档（缺少正文）');
  const heads = headingStyles(zip);
  const b0 = xml.indexOf('<w:body>');
  const b1 = xml.lastIndexOf('</w:body>');
  const body = b0 >= 0 && b1 > b0 ? xml.slice(b0 + 8, b1) : xml;
  const units = [];
  const left = budget();
  let p = 0;
  let heading = '';
  let pos = 0;
  let nextP = null;   // 记住下一个段落 / 表格的位置，只有被越过才往后找：整篇只扫一遍
  let nextT = null;
  while (!left.full()) {
    if (nextP !== false && (!nextP || nextP.start < pos)) nextP = nextTag(body, 'w:p', pos) || false;
    if (nextT !== false && (!nextT || nextT.start < pos)) nextT = nextTag(body, 'w:tbl', pos) || false;
    if (!nextP && !nextT) break;
    if (nextT && (!nextP || nextT.start < nextP.start)) {
      const c = body.indexOf('</w:tbl>', nextT.end);
      if (c < 0) { nextT = false; continue; }
      for (const row of blocks(body.slice(nextT.end, c), 'w:tr')) {
        const cells = blocks(row.inner, 'w:tc').map(cell => clean(runText(cell.inner))).filter(Boolean);
        if (!cells.length) continue;
        p += 1;
        const text = cells.join(' | ');
        left.add(text);
        units.push({ text, p, heading, group: heading });
        if (left.full()) break;
      }
      pos = c + 8;
      continue;
    }
    let para = '';
    if (nextP.self) pos = nextP.end;
    else {
      const c = body.indexOf('</w:p>', nextP.end);
      if (c < 0) { nextP = false; continue; }
      para = body.slice(nextP.start, c);
      pos = c + 6;
    }
    const text = clean(runText(para));
    if (!text) continue;
    p += 1;
    const style = /<w:pStyle w:val="([^"]{1,80})"/.exec(para);
    const isHead = (style && heads.has(style[1])) || /<w:outlineLvl w:val="\d"/.test(para) || (style && /^(heading|标题)\s*\d$/i.test(style[1]));
    if (isHead) heading = text.slice(0, 60);
    left.add(text);
    units.push({ text, p, heading, group: heading });
  }
  return pack(units, (a, b) => `段落 ${range(a.p, b.p, 'P')}${a.heading ? ' / ' + a.heading : ''}`);
}

// ---------- Excel ----------
function relsMap(zip, file) {
  const map = new Map();
  const xml = zip.has(file) ? zip.readText(file) : '';
  let pos = 0;
  for (let t; (t = nextTag(xml, 'Relationship', pos)); pos = t.end) {
    const id = attr(t.attrs, 'Id');
    const target = attr(t.attrs, 'Target');
    if (id && target) map.set(id, target);
  }
  return map;
}
const joinZip = (base, target) => (target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(base, target)));

function parseXlsx(buf) {
  const zip = openZip(buf);
  const wb = zip.readText('xl/workbook.xml');
  if (!wb) throw new Error('不是有效的 Excel 文件（缺少工作簿）');
  const ss = zip.has('xl/sharedStrings.xml') ? zip.readText('xl/sharedStrings.xml') : '';
  const shared = blocks(ss, 'si').map(si => textOf(stripBlocks(si.inner, 'rPh'), 't'));
  const rels = relsMap(zip, 'xl/_rels/workbook.xml.rels');
  const units = [];
  const left = budget();
  const seen = new Set();   // 同一张表的 XML 被多个 <sheet> 引用只读一次（防重复引用放大）
  let sheetNo = 0;
  let pos = 0;
  for (let s; !left.full() && (s = nextTag(wb, 'sheet', pos)); pos = s.end) {
    sheetNo += 1;
    const name = unescapeXml(attr(s.attrs, 'name') ?? `Sheet${sheetNo}`);
    const rid = attr(s.attrs, 'r:id');
    const target = rid && rels.get(rid) ? joinZip('xl', rels.get(rid)) : `xl/worksheets/sheet${sheetNo}.xml`;
    if (seen.has(target) || !zip.has(target)) continue;
    seen.add(target);
    const xml = zip.readText(target);
    let header = '';
    for (const row of blocks(xml, 'row')) {
      const r = Number(attr(row.attrs, 'r')) || 0;
      const cells = [];
      let cp = 0;
      for (let c; (c = nextTag(row.inner, 'c', cp));) {
        if (c.self) { cp = c.end; continue; }
        const close = row.inner.indexOf('</c>', c.end);
        if (close < 0) break;
        const inner = row.inner.slice(c.end, close);
        cp = close + 4;
        const t = attr(c.attrs, 't') || '';
        let v = '';
        if (t === 'inlineStr') v = textOf(inner, 't');
        else {
          const vb = blocks(inner, 'v')[0];
          if (!vb) continue;
          v = t === 's' ? (shared[Number(vb.inner)] ?? '') : unescapeXml(vb.inner);
        }
        v = clean(v);
        if (v) cells.push(v);
      }
      if (!cells.length) continue;
      const text = cells.join(' | ');
      if (!header) header = text;
      left.add(text);
      units.push({ text, r, sheet: name, group: name, header });
      if (left.full()) break;
    }
  }
  // 块不从表头开始时，把表头带进块首，方便「参数名 + 数值」一起命中、读的人也看得懂列含义
  return pack(units, (a, b) => `工作表: ${a.sheet} · 第 ${range(a.r, b.r)} 行`, a => (a.text !== a.header ? '表头: ' + a.header : ''));
}

// ---------- PowerPoint ----------
function parsePptx(buf) {
  const zip = openZip(buf);
  const slides = [];
  const seen = new Set();   // 同一页 XML 被重复引用只读一次（防重复引用放大）
  const add = f => { if (!seen.has(f)) { seen.add(f); slides.push(f); } };
  const pres = zip.has('ppt/presentation.xml') ? zip.readText('ppt/presentation.xml') : '';
  const rels = relsMap(zip, 'ppt/_rels/presentation.xml.rels');
  let pos = 0;
  for (let t; (t = nextTag(pres, 'p:sldId', pos)); pos = t.end) {
    const target = rels.get(attr(t.attrs, 'r:id'));
    if (target) add(joinZip('ppt', target));
  }
  if (!slides.length) {
    zip.names().filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1])).forEach(add);
  }
  if (!slides.length) throw new Error('不是有效的 PPT 文件（没有幻灯片）');
  const units = [];
  const left = budget();
  for (let i = 0; i < slides.length && !left.full(); i++) {
    const file = slides[i];
    if (!zip.has(file)) continue;
    const xml = zip.readText(file);
    const paras = blocks(xml, 'a:p').map(p => clean(textOf(p.inner, 'a:t'))).filter(Boolean);
    // 备注页也是讲稿的一部分
    const noteRel = relsMap(zip, file.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels'));
    for (const target of noteRel.values()) {
      if (!/notesSlide/.test(target)) continue;
      const nf = joinZip('ppt/slides', target);
      if (seen.has(nf) || !zip.has(nf)) continue;
      seen.add(nf);
      const notes = blocks(zip.readText(nf), 'a:t').map(t => clean(unescapeXml(t.inner))).filter(t => t && !/^\d+$/.test(t));
      if (notes.length) paras.push('备注：' + notes.join(' '));
    }
    if (!paras.length) continue;
    const text = paras.join('\n');
    left.add(text);
    units.push({ text, slide: i + 1, group: i + 1 });
  }
  return pack(units, a => `第 ${a.slide} 页幻灯片`);
}

// ---------- PDF ----------
function parsePdf(buf) {
  const r = extractPdfText(buf, { maxChars: LIMITS.maxChars });
  if (r.encrypted) return { chunks: [], meta: { encrypted: true, note: 'PDF 已加密，无法读取文字' } };
  if (r.scannedPdf) return { chunks: [], meta: { scannedPdf: true, note: '扫描版 PDF（没有文字层），已跳过' } };
  const units = r.pages.filter(p => p.text).map(p => ({ text: p.text, page: p.page, group: p.page }));
  return { chunks: pack(units, a => `第 ${a.page} 页`), meta: { pageCount: r.pageCount, truncated: r.truncated } };
}

// ---------- 文本类 ----------
function decodeText(buf) {
  let b = buf;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { return new TextDecoder('gb18030').decode(b); }
}

function parseText(buf, ext) {
  const text = decodeText(buf).slice(0, LIMITS.maxChars);
  const lines = text.split(/\r?\n/);
  const isMd = ext === '.md' || ext === '.mdx';
  const units = [];
  let heading = '';
  let fence = false;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    if (isMd && /^\s*(```|~~~)/.test(line)) fence = !fence;
    if (isMd && !fence && line.length <= 300) {   // 标题只认短行，超长行不跑正则
      const h = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (h) heading = h[2].slice(0, 60);
    }
    if (!line.trim()) return;
    units.push({ text: ext === '.tsv' ? line.replace(/\t/g, ' | ') : line, n: i + 1, heading, group: heading });
  });
  return pack(units, (a, b) => `${a.heading ? '#' + a.heading + ' · ' : ''}第 ${range(a.n, b.n)} 行`);
}

// ---------- 入口 ----------
// 返回 { chunks: [{ locator, text, lead }], meta }；格式不支持或文件坏了抛错（由索引器记为「未能读取」）
function parseBuffer(buf, ext) {
  let out;
  if (ext === '.docx') out = { chunks: parseDocx(buf), meta: {} };
  else if (ext === '.xlsx') out = { chunks: parseXlsx(buf), meta: {} };
  else if (ext === '.pptx') out = { chunks: parsePptx(buf), meta: {} };
  else if (ext === '.pdf') out = parsePdf(buf);
  else out = { chunks: parseText(buf, ext), meta: {} };
  // 单文件正文上限 20 万字
  let total = 0;
  const kept = [];
  for (const c of out.chunks) {
    if (total >= LIMITS.maxChars) { out.meta.truncated = true; break; }
    const text = c.text.slice(0, LIMITS.maxChars - total);
    total += text.length;
    kept.push({ locator: c.locator, text, lead: kept.length ? kept[kept.length - 1].text.slice(-LEAD) : '' });
  }
  out.chunks = kept;
  return out;
}

function parseFile(file) {
  const ext = extOf(file);
  return parseBuffer(fs.readFileSync(file), ext);   // 解析完 Buffer 不再被引用，随 GC 释放
}

module.exports = { parseFile, parseBuffer, decodeText, unescapeXml, pack, nextTag, blocks, runText };
