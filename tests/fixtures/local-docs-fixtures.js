'use strict';
// 本地资料夹测试素材生成器（tests/fixtures/local-docs-fixtures.js）：用代码现场造合法的 docx / xlsx / pptx / pdf / md / GBK csv。
// 单测和界面 E2E 共用；只用 node:zlib，不带任何第三方库。
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// ---------- 最小 ZIP 写入器（deflate + 中央目录） ----------
function makeZip(files, { lieSize = null } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = zlib.crc32(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const size = lieSize && lieSize[name] != null ? lieSize[name] : data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(size, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    centrals.push(cen, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cenBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cenBuf, end]);
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------- Word ----------
// blocks: [{ h: '标题' } | { p: '段落' } | { table: [[a, b], ...] }]
function makeDocx(blocks) {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const body = blocks.map(b => {
    if (b.h) return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${esc(b.h)}</w:t></w:r></w:p>`;
    if (b.table) return `<w:tbl><w:tblPr/>${b.table.map(row => `<w:tr>${row.map(c => `<w:tc><w:p><w:r><w:t>${esc(c)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
    // 一段拆成两个 run，验证 run 拼接
    const half = Math.ceil(b.p.length / 2);
    return `<w:p><w:r><w:t xml:space="preserve">${esc(b.p.slice(0, half))}</w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:rPr><w:b/></w:rPr><w:t>${esc(b.p.slice(half))}</w:t></w:r></w:p>`;
  }).join('');
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`,
  });
}

// ---------- Excel ----------
// sheets: [{ name, rows: [[...], ...] }]；字符串进 sharedStrings，数字直写
function makeXlsx(sheets) {
  const shared = [];
  const sid = s => { let i = shared.indexOf(s); if (i < 0) { i = shared.length; shared.push(s); } return i; };
  const col = n => String.fromCharCode(65 + n);
  const files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
  };
  const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  sheets.forEach((sh, i) => {
    const rows = sh.rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => (typeof v === 'number'
      ? `<c r="${col(c)}${r + 1}"><v>${v}</v></c>`
      : `<c r="${col(c)}${r + 1}" t="s"><v>${sid(String(v))}</v></c>`)).join('')}</row>`).join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  });
  files['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  files['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`;
  files['xl/sharedStrings.xml'] = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map(s => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`;
  return makeZip(files);
}

// ---------- PowerPoint ----------
function makePptx(slides) {
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${P}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  slides.forEach((lines, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8"?><p:sld ${P}><p:cSld><p:spTree>${lines.map(t => `<p:sp><p:txBody><a:p><a:r><a:t>${esc(t)}</a:t></a:r></a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`;
  });
  return makeZip(files);
}

// ---------- PDF ----------
// pages: [{ ascii: '...' } | { cjk: '中文' }]；内容流都用 FlateDecode；中文页走 Type0 字体 + ToUnicode CMap，字体字典压在对象流里
function makePdf(pages) {
  const objs = new Map();   // num -> Buffer（完整 "n 0 obj ... endobj"）
  const compressed = new Map();   // 放进对象流的对象：num -> 字典文本
  let next = 3;
  const alloc = () => next++;
  const streamObj = (num, dict, data) => {
    const z = zlib.deflateSync(Buffer.from(data, 'latin1'));
    objs.set(num, Buffer.concat([Buffer.from(`${num} 0 obj\n<< ${dict} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream\nendobj\n', 'latin1')]));
  };
  const plainObj = (num, body) => objs.set(num, Buffer.from(`${num} 0 obj\n${body}\nendobj\n`, 'latin1'));
  const kids = [];
  for (const pg of pages) {
    const pageNum = alloc();
    kids.push(pageNum);
    const contentNum = alloc();
    const fontNum = alloc();
    if (pg.cjk) {
      const chars = [...new Set([...pg.cjk])];
      const code = ch => (chars.indexOf(ch) + 1).toString(16).padStart(4, '0').toUpperCase();
      const cmapNum = alloc();
      const cidNum = alloc();
      const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /HubTest def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${chars.length} beginbfchar\n${chars.map(ch => `<${code(ch)}> <${ch.codePointAt(0).toString(16).padStart(4, '0').toUpperCase()}>`).join('\n')}\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
      streamObj(cmapNum, '', cmap);
      compressed.set(fontNum, `<< /Type /Font /Subtype /Type0 /BaseFont /HubTest /Encoding /Identity-H /DescendantFonts [${cidNum} 0 R] /ToUnicode ${cmapNum} 0 R >>`);
      compressed.set(cidNum, '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /HubTest /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>');
      const lines = pg.cjk.split('\n');
      const ops = lines.map((ln, i) => `${i ? '0 -20 Td ' : ''}<${[...ln].map(code).join('')}> Tj`).join('\n');
      streamObj(contentNum, '', `BT /F1 14 Tf 72 720 Td\n${ops}\nET`);
    } else {
      plainObj(fontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
      const lines = String(pg.ascii || '').split('\n');
      const ops = lines.map((ln, i) => `${i ? 'T* ' : ''}(${ln.replace(/([()\\])/g, '\\$1')}) Tj`).join('\n');
      streamObj(contentNum, '', `BT /F1 12 Tf 14 TL 72 720 Td\n${ops}\nET`);
    }
    plainObj(pageNum, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>`);
  }
  plainObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  plainObj(2, `<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  if (compressed.size) {
    const stmNum = alloc();
    let head = '';
    let body = '';
    for (const [num, text] of compressed) { head += `${num} ${body.length} `; body += text + '\n'; }
    streamObj(stmNum, `/Type /ObjStm /N ${compressed.size} /First ${head.length}`, head + body);
  }
  const parts = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = parts[0].length;
  const offsets = [];
  for (const num of [...objs.keys()].sort((a, b) => a - b)) {
    offsets[num] = pos;
    parts.push(objs.get(num));
    pos += objs.get(num).length;
  }
  const size = next;
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i++) xref += offsets[i] != null ? `${String(offsets[i]).padStart(10, '0')} 00000 n \n` : '0000000000 00000 f \n';
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

// 「扫描件」PDF：一页只有图片、没有文字
function makeScannedPdf() {
  const content = zlib.deflateSync(Buffer.from('q 612 0 0 792 0 0 cm /Im1 Do Q', 'latin1'));
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
  ];
  const head = Buffer.from('%PDF-1.4\n' + objs.join(''), 'latin1');
  const c4 = Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
  const img = Buffer.from('5 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\n\x80\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');
  return Buffer.concat([head, c4, img]);
}

// ---------- 红队素材 ----------
// 按对象清单拼 PDF：[{ num, dict, stream? }]，有 stream 的自动 FlateDecode
function assemblePdf(list, rootNum = 1) {
  const parts = [Buffer.from('%PDF-1.5\n', 'latin1')];
  for (const o of list) {
    if (o.stream != null) {
      const z = zlib.deflateSync(Buffer.from(o.stream, 'latin1'));
      parts.push(Buffer.from(`${o.num} 0 obj\n<< ${o.dict || ''} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream\nendobj\n', 'latin1'));
    } else parts.push(Buffer.from(`${o.num} 0 obj\n${o.dict}\nendobj\n`, 'latin1'));
  }
  parts.push(Buffer.from(`trailer\n<< /Root ${rootNum} 0 R >>\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

// ToUnicode CMap 炸弹：ranges 条 bfrange，每条覆盖 bytes 字节的整个码空间；fonts 个字体各带一份
function makeCmapBombPdf({ ranges = 10, bytes = 3, arrayForm = false, fonts = 1 } = {}) {
  const lo = '0'.repeat(bytes * 2);
  const hi = 'F'.repeat(bytes * 2);
  const dst = arrayForm ? `[${'<0041> '.repeat(500)}]` : '<0041>';
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<${lo}> <${hi}>\nendcodespacerange\n${ranges} beginbfrange\n${Array.from({ length: ranges }, () => `<${lo}> <${hi}> ${dst}`).join('\n')}\nendbfrange\nendcmap\nend\nend`;
  const list = [{ num: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>' }, { num: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' }];
  const fontRefs = [];
  let ops = 'BT\n';
  for (let i = 0; i < fonts; i++) {
    const fontNum = 10 + i * 2;
    list.push({ num: fontNum, dict: `<< /Type /Font /Subtype /Type0 /BaseFont /Bomb${i} /Encoding /Identity-H /ToUnicode ${fontNum + 1} 0 R >>` });
    list.push({ num: fontNum + 1, dict: '', stream: cmap });
    fontRefs.push(`/F${i} ${fontNum} 0 R`);
    ops += `/F${i} 12 Tf <${'0'.repeat(bytes * 2 - 1)}1> Tj\n`;
  }
  list.push({ num: 4, dict: '', stream: ops + 'ET' });
  list.push({ num: 3, dict: `<< /Type /Page /Parent 2 0 R /Resources << /Font << ${fontRefs.join(' ')} >> >> /Contents 4 0 R >>` });
  return assemblePdf(list);
}

// 字典嵌套极深的 PDF（防递归栈溢出）
function makeDeepNestPdf(depth = 100000) {
  return assemblePdf([
    { num: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, dict: `<< /Type /Page /Parent 2 0 R /Junk ${'['.repeat(depth)}${']'.repeat(depth)} >>` },
  ]);
}

// 同一页 / 同一张表被重复引用 refs 次的 pptx / xlsx（单份 XML 约 bigBytes 字节空白文本）
function makeDupRefPptx({ refs = 300, bigBytes = 10 * 1024 * 1024 } = {}) {
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  return makeZip({
    'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst>${Array.from({ length: refs }, (_, i) => `<p:sldId id="${256 + i}" r:id="rId1"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': `<p:sld ${P}><a:p><a:t>开头 ${' '.repeat(bigBytes)}结尾</a:t></a:p></p:sld>`,
  });
}
function makeDupRefXlsx({ refs = 300, rows = 20000 } = {}) {
  const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const sheetRows = Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>重复引用第${i + 1}行数据内容</t></is></c></row>`).join('');
  return makeZip({
    'xl/workbook.xml': `<workbook ${R}><sheets>${Array.from({ length: refs }, (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId1"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

const GBK_CSV =Buffer.from('d0a1c7f8c3fbb3c62c52535250c3c5cfde2cb1b8d7a20ac9cfbaa3d5c5bdad2c2d3130352cbfe7d5bed0adcdaccad4b5e30a', 'hex');   // 小区名称,RSRP门限,备注\n上海张江,-105,跨站协同试点

// 写一套标准测试资料夹：返回各文件路径
function writeSampleFolder(dir) {
  fs.mkdirSync(path.join(dir, '协议'), { recursive: true });
  const files = {
    docx: path.join(dir, '跨站协同方案.docx'),
    xlsx: path.join(dir, '参数表.xlsx'),
    pptx: path.join(dir, '汇报讲稿.pptx'),
    pdf: path.join(dir, '协议', 'TS38321-摘录.pdf'),
    md: path.join(dir, '笔记.md'),
    csv: path.join(dir, '小区门限.csv'),
  };
  fs.writeFileSync(files.docx, makeDocx([
    { h: '一、背景' },
    { p: '本方案面向密集城区，解决小区边缘用户吞吐低的问题。' },
    { h: '二、无线跨站协同调度' },
    { p: '跨站协同通过相邻基站联合调度，降低边缘干扰，HARQ 重传次数明显下降。' },
    { table: [['参数', '取值'], ['HARQ 最大重传次数', '4'], ['协同簇规模', '3 站']] },
  ]));
  fs.writeFileSync(files.xlsx, makeXlsx([
    { name: '参数总表', rows: [['参数名', '默认值', '说明'], ['RSRP门限', -110, '切换触发门限'], ['HARQ进程数', 16, '下行最大进程'], ['A3偏置', 3, 'dB'], ['跨站协同开关', 1, '跨站协同调度总开关']] },
    { name: '小区清单', rows: [['小区', '频段'], ['张江一号', 'n78'], ['金桥二号', 'n41']] },
  ]));
  fs.writeFileSync(files.pptx, makePptx([
    ['季度汇报', '无线算法团队'],
    ['第二页：跨站协同收益', '边缘吞吐提升 18%'],
  ]));
  fs.writeFileSync(files.pdf, makePdf([
    { ascii: '3GPP TS 38.321 MAC protocol\nHARQ retransmission and DRX timers' },
    { cjk: '混合自动重传请求\n跨站协同调度说明' },
  ]));
  fs.writeFileSync(files.md, '# 周会笔记\n\n上周讨论了调度器改造。\n\n## 跨站协同\n\n- 试点在张江\n- HARQ 参数沿用默认\n');
  fs.writeFileSync(files.csv, GBK_CSV);
  return files;
}

module.exports = { makeZip, makeDocx, makeXlsx, makePptx, makePdf, makeScannedPdf, writeSampleFolder, GBK_CSV,
  assemblePdf, makeCmapBombPdf, makeDeepNestPdf, makeDupRefPptx, makeDupRefXlsx };
