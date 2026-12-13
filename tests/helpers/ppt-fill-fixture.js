'use strict';
// 「按模板填」单测用的合成模板：代码现场生成，全是占位文字，不含任何真实 PPT。
// 4 页：封面（标题 + LOGO 占位）、项目表（4 列表头 + 3 行示例 + 一张图片）、两栏要点（并排两个 3 段文本框）、普通正文页。
// 第 2–4 页都有同一段页脚文字，用来验证「整份稿 3 页以上出现的文字不交给模型」。
const { zip } = require('../../core/company-assistant/ppt-make-engine');

const XH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const EMU = 12700;
// 1×1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let shapeId = 10;
const off = (x, y, w, h) => `<a:xfrm><a:off x="${x * EMU}" y="${y * EMU}"/><a:ext cx="${w * EMU}" cy="${h * EMU}"/></a:xfrm>`;
const run = (t, sz, extra = '') => `<a:r><a:rPr lang="zh-CN" altLang="en-US" sz="${sz * 100}"${extra}><a:latin typeface="宋体"/><a:ea typeface="宋体"/></a:rPr><a:t>${t}</a:t></a:r>`;
const para = (t, sz, extra) => `<a:p>${run(t, sz, extra)}</a:p>`;
function title(text) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${shapeId++}" name="标题"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${para(text, 28, ' b="1"')}</p:txBody></p:sp>`;
}
function box(name, x, y, w, h, paras, sz = 16) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${shapeId++}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${off(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paras.map(t => para(t, sz)).join('')}</p:txBody></p:sp>`;
}
function pic(x, y, w, h) {
  return `<p:pic><p:nvPicPr><p:cNvPr id="${shapeId++}" name="示例图片"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${off(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}
function table(x, y, colW, rows, rowH = 30, sz = 12) {
  const grid = colW.map(w => `<a:gridCol w="${w * EMU}"/>`).join('');
  const trs = rows.map((r, i) => `<a:tr h="${rowH * EMU}">${r.map(c => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${para(c, sz, i === 0 ? ' b="1"' : '')}</a:txBody><a:tcPr/></a:tc>`).join('')}</a:tr>`).join('');
  const w = colW.reduce((s, v) => s + v, 0);
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${shapeId++}" name="表格"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${x * EMU}" y="${y * EMU}"/><a:ext cx="${w * EMU}" cy="${rows.length * rowH * EMU}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${grid}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}
const FOOTER = () => box('页脚', 40, 510, 300, 20, ['示例模板页脚文字'], 10);
const slideXml = shapes => `${XH}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shapes.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;

// twoTables：第 2 页再放一张 2 行小表（验证一页两表都溢出）；sections：文稿带「节」
function buildFixture({ tableRows = 3, twoTables = false, sections = false } = {}) {
  shapeId = 10;
  const sample = [['序号', '项目名称', '负责人', '当前进展']];
  for (let i = 1; i <= tableRows; i++) sample.push([String(i), `示例项目${i}`, '张三', `示例进展说明第${i}条`]);
  const slides = [
    { shapes: [title('示例汇报标题'), box('LOGO', 800, 20, 120, 40, ['LOGO'], 14), box('副标题', 120, 300, 720, 40, ['汇报人：XX　日期：XX'], 18)] },
    { shapes: [title('项目进展一览'), table(40, 100, [60, 260, 120, 400], sample), ...(twoTables ? [table(40, 330, [200, 200], [['指标', '数值'], ['示例指标甲', '10'], ['示例指标乙', '20']], 24)] : []), pic(820, 20, 100, 60), FOOTER()], image: true },
    { shapes: [title('重点工作'), box('左栏', 40, 110, 420, 200, ['示例要点一的说明文字', '示例要点二的说明文字', '示例要点三的说明文字']), box('右栏', 500, 110, 420, 200, ['示例要点四的说明文字', '示例要点五的说明文字', '示例要点六的说明文字']), FOOTER()] },
    { shapes: [title('其他说明'), box('正文', 40, 110, 880, 300, ['这里是一段示例正文，用来说明普通文本页的填写']), FOOTER()] },
  ];
  const files = [];
  let ct = '', ids = '', prels = '';
  slides.forEach((s, i) => {
    const k = i + 1;
    files.push({ name: `ppt/slides/slide${k}.xml`, data: slideXml(s.shapes) });
    files.push({ name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${s.image ? `<Relationship Id="rIdImg" Type="${REL}/image" Target="../media/image1.png"/>` : ''}</Relationships>` });
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
    ids += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
    prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
  });
  const tree = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
  const titlePh = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="标题占位符"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${off(40, 30, 760, 50)}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>`;
  files.unshift(
    { name: '[Content_Types].xml', data: `${XH}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${ct}</Types>` },
    { name: '_rels/.rels', data: `${XH}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>` },
    { name: 'ppt/presentation.xml', data: `${XH}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="${960 * EMU}" cy="${540 * EMU}"/><p:notesSz cx="6858000" cy="9144000"/>${sections ? `<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p14:section name="甲" id="{00000000-0000-0000-0000-000000000001}"><p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst></p14:section><p14:section name="乙" id="{00000000-0000-0000-0000-000000000002}"><p14:sldIdLst><p14:sldId id="258"/><p14:sldId id="259"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst>` : ""}</p:presentation>` },
    { name: 'ppt/_rels/presentation.xml.rels', data: `${XH}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="theme/theme1.xml"/>${prels}</Relationships>` },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: `${XH}<p:sldMaster ${NS}><p:cSld>${tree}${titlePh}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>` },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: `${XH}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="../theme/theme1.xml"/></Relationships>` },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: `${XH}<p:sldLayout ${NS} type="titleOnly" preserve="1"><p:cSld name="仅标题">${tree}${titlePh}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: `${XH}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>` },
    { name: 'ppt/theme/theme1.xml', data: `${XH}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="示例"><a:themeElements><a:clrScheme name="示例"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="示例"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface="宋体"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface="宋体"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>` },
    { name: 'ppt/media/image1.png', data: PNG },
  );
  return zip(files);
}

// 手写 zip：可以把指定条目写成「条目级大文件扩展字段」（中央目录与本地头的大小写 0xFFFFFFFF，真实值放扩展字段 0x0001）、
// 把条目名里的斜杠写成反斜杠、整包结尾写成大文件扩展目录（ZIP64 EOCD）。用来验证写出时不会把这类条目写坏或写空。
const zlib = require('node:zlib');
const CRC_T = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(b) { let c = -1; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function zipCustom(files, { zip64 = () => false, backslash = () => false, zip64Eocd = false } = {}) {
  const parts = [], cen = []; let off = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const comp = zlib.deflateRawSync(data), crc = crc32(data);
    const name = Buffer.from(backslash(f.name) ? f.name.replace(/\//g, '\\') : f.name, 'utf8');
    const big = zip64(f.name);
    const ex = Buffer.alloc(big ? 20 : 0);
    if (big) { ex.writeUInt16LE(1, 0); ex.writeUInt16LE(16, 2); ex.writeBigUInt64LE(BigInt(data.length), 4); ex.writeBigUInt64LE(BigInt(comp.length), 12); }
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(big ? 45 : 20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(big ? 0xffffffff : comp.length, 18); h.writeUInt32LE(big ? 0xffffffff : data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(ex.length, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(45, 4); c.writeUInt16LE(big ? 45 : 20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(big ? 0xffffffff : comp.length, 20); c.writeUInt32LE(big ? 0xffffffff : data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt16LE(ex.length, 30); c.writeUInt32LE(off, 42);
    parts.push(h, name, ex, comp); cen.push(c, name, ex);
    off += 30 + name.length + ex.length + comp.length;
  }
  const cd = Buffer.concat(cen), tail = [];
  if (zip64Eocd) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(files.length), 24); z.writeBigUInt64LE(BigInt(files.length), 32); z.writeBigUInt64LE(BigInt(cd.length), 40); z.writeBigUInt64LE(BigInt(off), 48);
    const loc = Buffer.alloc(20); loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(off + cd.length), 8); loc.writeUInt32LE(1, 16);
    tail.push(z, loc);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64Eocd ? 0xffff : files.length, 8); end.writeUInt16LE(zip64Eocd ? 0xffff : files.length, 10);
  end.writeUInt32LE(zip64Eocd ? 0xffffffff : cd.length, 12); end.writeUInt32LE(zip64Eocd ? 0xffffffff : off, 16);
  return Buffer.concat([...parts, cd, ...tail, end]);
}

module.exports = { buildFixture, zipCustom, crc32 };
