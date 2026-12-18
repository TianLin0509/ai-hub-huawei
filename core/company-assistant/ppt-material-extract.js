'use strict';
// 普通 PPT 智能拆素材引擎（v3.0）：
// 不要求任何特殊「素材包标记」，直接扫描任意 .pptx 中的原生组合图形、流程图、箭头、卡片、装饰栏头与表格，
// 先输出带高保真预览场景的候选列表供用户勾选，确认后再打包为标准原生 .pptx 素材包并入库，
// 天然兼容「插入到当前 PPT」与「复制为原生可编辑形状」。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openZip, readEntry, parseXml, buildSlideScene } = require('./ppt-slide-preview');
const { zip, imgSize, OFFICE_OOXML_PARTS } = require('./ppt-make-engine');

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|bmp|webp)$/i;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function validateLocalFile(filePath, extRe, label = '文件') {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error(`请选择有效的${label}`);
  if (!path.isAbsolute(filePath) || /^[/\\]{2}/.test(filePath)) throw new Error(`仅支持本机绝对路径的${label}，不支持网络共享路径`);
  const resolved = path.resolve(filePath);
  if (extRe && !extRe.test(resolved)) throw new Error(`不支持的${label}格式`);
  if (!fs.existsSync(resolved)) throw new Error(`找不到该${label}，可能已被移动或删除`);
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`仅支持读取本机普通${label}，不支持符号链接`);
  const real = fs.realpathSync(resolved);
  if (/^[/\\]{2}/.test(real)) throw new Error('不支持网络路径上的文件');
  return { real, size: lst.size };
}

function validateLocalDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) throw new Error('请选择有效的本机文件夹');
  if (!path.isAbsolute(dirPath) || /^[/\\]{2}/.test(dirPath)) throw new Error('仅支持本机文件夹，不支持网络共享路径');
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) throw new Error('找不到该文件夹，可能已被移动或删除');
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error('请选择本机普通文件夹，不支持符号链接');
  const real = fs.realpathSync(resolved);
  if (/^[/\\]{2}/.test(real)) throw new Error('不支持网络共享文件夹');
  return real;
}

function readImageDim(buf) {
  const base = imgSize(buf);
  if (base) return base;
  if (!Buffer.isBuffer(buf) || buf.length < 26) return null;
  // GIF87a / GIF89a
  if (buf.subarray(0, 3).toString('ascii') === 'GIF' && (buf[3] === 0x38)) {
    const w = buf.readUInt16LE(6), h = buf.readUInt16LE(8);
    if (w > 0 && h > 0) return { w, h, ext: 'gif' };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    const w = Math.abs(buf.readInt32LE(18)), h = Math.abs(buf.readInt32LE(22));
    if (w > 0 && h > 0) return { w, h, ext: 'bmp' };
  }
  return null;
}

function insideDirectory(rootReal, fileReal) {
  const rel = path.relative(rootReal, fileReal);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function safeMediaExt(ext) {
  const clean = String(ext || '').toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(clean) && clean !== 'xml' && clean !== 'rels' ? clean : 'bin';
}

// 按文件头魔数识别图片扩展名，避免源 PPT 里无后缀或 .bin 的图片被标成 application/octet-stream 导致 PowerPoint 拒开
function detectImageExtFromBuffer(buf, fallbackExt = '') {
  const fb = safeMediaExt(fallbackExt);
  if (!Buffer.isBuffer(buf) || buf.length < 4) return fb;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) return 'bmp';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf[0] === 0xd7 && buf[1] === 0xcd && buf[2] === 0xc6 && buf[3] === 0x9a) return 'wmf';
  if (buf.length >= 6 && (buf[0] === 0x01 || buf[0] === 0x02) && buf[1] === 0x00 && buf[2] === 0x09 && buf[3] === 0x00) return 'wmf';
  if (buf.length >= 44 && buf.subarray(40, 44).toString('ascii') === ' EMF') return 'emf';
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart();
  if (/^<svg\b/i.test(head) || (/^<\?xml\b/i.test(head) && /<svg\b/i.test(head))) return 'svg';
  return fb;
}

function stripDanglingHyperlinks(xml) {
  return String(xml || '').replace(/<a:hlink(?:Click|Hover|MouseOver)\b[^>]*?(?:\/>|>[\s\S]*?<\/a:hlink(?:Click|Hover|MouseOver)>)/g, '');
}

function extractExtraXmlns(slideXml) {
  const m = String(slideXml || '').match(/<p:sld\b([^>]*)>/);
  if (!m) return '';
  const extra = [];
  const seen = new Set(['a', 'r', 'p']);
  for (const d of m[1].matchAll(/\bxmlns:([A-Za-z0-9_-]+)="([^"]+)"/g)) {
    if (!seen.has(d[1])) {
      seen.add(d[1]);
      extra.push(`xmlns:${d[1]}="${d[2]}"`);
    }
  }
  return extra.length ? ' ' + extra.join(' ') : '';
}

// 把无法独立搬运的非表格 graphicFrame（如 MathType/公式 OLE 对象、外联图表或被掏空的空壳框）安全降级为内置预览图 <p:pic> 或整框移除；
// 绝不留下「空 <a:graphicData uri=".../ole"> + 空 <mc:Choice>/<mc:Fallback>」的非法空壳（PowerPoint 打开时会报 0x80070570 文件损坏）。
function sanitizeNonTableGraphicFrames(xml, validRelIds) {
  return String(xml || '').replace(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g, gf => {
    if (/<a:tbl\b/.test(gf)) return gf;
    const picM = gf.match(/<p:pic\b[\s\S]*?<\/p:pic>/);
    if (picM) {
      let pic = picM[0];
      const blipM = pic.match(/<a:blip\b[^>]*\br:(?:embed|link)="([^"]+)"/);
      if (blipM && validRelIds.has(blipM[1])) {
        if (!/<a:xfrm\b/.test(pic)) {
          const xfrmM = gf.match(/<p:xfrm\b([^>]*)>([\s\S]*?)<\/p:xfrm>/);
          if (xfrmM) {
            const aXfrm = `<a:xfrm${xfrmM[1]}>${xfrmM[2]}</a:xfrm>`;
            if (/<p:spPr\b[^>]*\/>/.test(pic)) pic = pic.replace(/<p:spPr\b[^>]*\/>/, `<p:spPr>${aXfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>`);
            else if (/<p:spPr\b[^>]*>/.test(pic)) pic = pic.replace(/<p:spPr\b([^>]*)>/, `<p:spPr$1>${aXfrm}`);
          }
        }
        return pic;
      }
    }
    return '';
  });
}

function sanitizeExtractedShapeXml(xml, validRelIds = new Set()) {
  let out = stripDanglingHyperlinks(xml);
  // 1) 先处理非表格 graphicFrame（公式 OLE / 外联图表 / 历史空壳）：有合法预览图则降级为原生图片，否则整框剥离
  out = sanitizeNonTableGraphicFrames(out, validRelIds);
  // 2) 剥离依赖外部 tag/音视频/残留 OLE 部件的孤立引用，防止 PowerPoint 打开素材包时报错
  out = out.replace(/<p:custDataLst\b[\s\S]*?<\/p:custDataLst>/g, '');
  out = out.replace(/<p:tags\b[^>]*\/>/g, '');
  out = out.replace(/<a:(?:audioCd|wavAudioFile|audioFile|videoFile|quickTimeFile)\b[^>]*?(?:\/>|>[\s\S]*?<\/a:(?:audioCd|wavAudioFile|audioFile|videoFile|quickTimeFile)>)/g, '');
  out = out.replace(/<p:oleObj\b[^>]*?(?:\/>|>[\s\S]*?<\/p:oleObj>)/g, '');
  const hasDangling = frag => {
    for (const m of frag.matchAll(/\br:[A-Za-z]+="([^"]+)"/g)) {
      if (!validRelIds.has(m[1])) return true;
    }
    return false;
  };
  // 3) 若非自闭合的 <a:ext> / <p:ext> 扩展块内含有未拷贝的 r:* 关系引用，整块剥离以保 XML 与关系表 100% 匹配（绝不误伤 <a:xfrm><a:ext cx=... cy=.../></a:xfrm>）
  out = out.replace(/<(a|p):ext(?:\s+[^<>]*?)?(?<!\/)>[\s\S]*?<\/\1:ext>/g, m => (hasDangling(m) ? '' : m));
  // 4) 剥离残留的带任一悬空 r:* 引用的自闭合子标签（如未映射的 svgBlip 或含悬空 r:link 的 blip）
  out = out.replace(/<[A-Za-z0-9_:-]+\b[^>]*\br:[A-Za-z]+="[^"]+"[^>]*\/>/g, m => (hasDangling(m) ? '' : m));
  // 5) 清理空的 <mc:Choice> / <mc:Fallback> / <mc:AlternateContent>，防止 PowerPoint schema 校验报损坏
  out = out.replace(/<mc:(?:Choice|Fallback)\b[^>]*?(?:\/>|>\s*<\/mc:(?:Choice|Fallback)>)/g, '');
  out = out.replace(/<mc:AlternateContent\b[^>]*>([\s\S]*?)<\/mc:AlternateContent>/g, (full, inner) => {
    const trimmed = inner.trim();
    if (!trimmed) return '';
    if (!/<mc:Choice\b/.test(trimmed)) {
      const fb = trimmed.match(/^<mc:Fallback\b[^>]*>([\s\S]*?)<\/mc:Fallback>$/);
      return fb ? fb[1].trim() : '';
    }
    return full;
  });
  return out;
}

function formatPackStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function computeImageFingerprint(buf) {
  return 'img:' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function normalizeShapeXmlForHash(xml) {
  return String(xml || '')
    .replace(/\br:(embed|link)="[^"]*"/g, 'r:$1=""')
    .replace(/\bid="\d+"/g, 'id=""')
    .replace(/>\s+</g, '><')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeShapeFingerprint(elXml, mediaBufs = []) {
  const normXml = normalizeShapeXmlForHash(elXml);
  const mediaHashes = (mediaBufs || [])
    .filter(b => Buffer.isBuffer(b) && b.length > 0)
    .map(b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16))
    .sort();
  return 'shp:' + crypto.createHash('sha256').update(normXml + '\0' + mediaHashes.join(',')).digest('hex').slice(0, 16);
}

function computeElementFingerprint(tag, sanitizedXml, mediaBufs = []) {
  if (tag === 'p:pic' && mediaBufs.length === 1 && !/<a:srcRect\b/.test(sanitizedXml)) {
    return computeImageFingerprint(mediaBufs[0]);
  }
  return computeShapeFingerprint(sanitizedXml, mediaBufs);
}

function collectElementMedia(elXml, relsMap, zipObj) {
  const rids = [...new Set([...String(elXml || '').matchAll(/\br:(?:embed|link)="([^"]+)"/g)].map(m => m[1]))];
  const entries = [];
  const validSourceRids = new Set();
  for (const oldRid of rids) {
    const rel = relsMap.get(oldRid);
    if (!rel || rel.targetMode === 'External') continue;
    const mbuf = readEntry(zipObj, rel.resolved);
    if (!mbuf) continue;
    validSourceRids.add(oldRid);
    entries.push({ oldRid, resolved: rel.resolved, buf: mbuf });
  }
  return { entries, validSourceRids };
}

function computeSlideFingerprint(zipObj, slidePart) {
  const buf = readEntry(zipObj, slidePart);
  if (!buf) return '';
  const slideXml = buf.toString('utf8');
  const elements = topLevelTreeElements(slideXml);
  if (!elements.length) return '';
  const relsMap = readRelsMap(zipObj, slidePart);
  if (elements.length === 1) {
    const el = elements[0];
    const { entries, validSourceRids } = collectElementMedia(el.xml, relsMap, zipObj);
    const sanitized = sanitizeExtractedShapeXml(el.xml, validSourceRids);
    return computeElementFingerprint(el.tag, sanitized, entries.map(e => e.buf));
  }
  const allBufs = [];
  const parts = elements.map(el => {
    const { entries, validSourceRids } = collectElementMedia(el.xml, relsMap, zipObj);
    for (const e of entries) allBufs.push(e.buf);
    return sanitizeExtractedShapeXml(el.xml, validSourceRids);
  });
  return computeShapeFingerprint(parts.join(''), allBufs);
}

function validatePptxPath(filePath) {
  return validateLocalFile(filePath, /\.pptx$/i, '.pptx 文件').real;
}

const EMU_PER_PT = 12700;
const MARKER = 'PPT Doctor Material v1';
const XH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const EMPTY_TREE = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';

const NOTES_MASTER_XML = `${XH}<p:notesMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="1143000" y="685800"/><a:ext cx="4572000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:notesStyle><a:lvl1pPr marL="0" algn="l"><a:defRPr sz="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>`;

function buildNotesSlideXml(metaJson) {
  return `${XH}<p:notes ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="3" sz="quarter"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escXml(MARKER)}</a:t></a:r></a:p><a:p><a:r><a:t>${escXml(metaJson)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
}

function buildNotesSlideRels(k) {
  return `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/notesMaster" Target="../notesMasters/notesMaster1.xml"/><Relationship Id="rId2" Type="${REL}/slide" Target="../slides/slide${k}.xml"/></Relationships>`;
}

const DEFAULT_THEME = `${XH}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="提取素材"><a:themeElements><a:clrScheme name="提取素材"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="1F4E79"/></a:accent1><a:accent2><a:srgbClr val="C00000"/></a:accent2><a:accent3><a:srgbClr val="2E75B6"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="提取素材"><a:majorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:majorFont><a:minorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

const escXml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const localName = n => String(n || '').replace(/^.*:/, '');
const cleanText = (s, max = 36) => String(s ?? '').replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// 读取某个 XML 片段里顶层子元素（精确匹配同名嵌套标签，保留原始 XML 原文）
function closeTagIndex(xml, tagName, from) {
  const re = new RegExp(`<(\\/?)${tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[^>]*?(\\/?)>`, 'g');
  re.lastIndex = from;
  let depth = 1, m;
  while ((m = re.exec(xml))) {
    if (m[1]) { if (--depth === 0) return re.lastIndex; }
    else if (!m[2]) depth++;
  }
  return xml.length;
}

function topLevelTreeElements(slideXml) {
  const start = slideXml.indexOf('<p:spTree');
  const end = slideXml.indexOf('</p:spTree>');
  if (start < 0 || end < 0) return [];
  let at = slideXml.indexOf('>', start) + 1;
  const out = [];
  const openRe = /<([A-Za-z_][\w:.-]*)\b[^>]*?(\/?)>/g;
  while (at < end) {
    openRe.lastIndex = at;
    const m = openRe.exec(slideXml);
    if (!m || m.index >= end) break;
    const tag = m[1];
    const stop = m[2] ? openRe.lastIndex : closeTagIndex(slideXml, tag, openRe.lastIndex);
    at = stop;
    if (tag === 'p:nvGrpSpPr' || tag === 'p:grpSpPr') continue;
    if (['p:sp', 'p:grpSp', 'p:pic', 'p:cxnSp', 'p:graphicFrame'].includes(tag)) {
      out.push({ tag, xml: slideXml.slice(m.index, stop) });
    }
  }
  return out;
}

function readRelsMap(zipObj, part) {
  const relsPart = part.replace(/([^/]+)$/, '_rels/$1.rels');
  const buf = readEntry(zipObj, relsPart);
  const map = new Map();
  if (!buf) return map;
  const text = buf.toString('utf8');
  for (const m of text.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = (m[0].match(/\bId="([^"]+)"/) || [])[1];
    const target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1];
    const type = (m[0].match(/\bType="([^"]+)"/) || [])[1] || '';
    const targetMode = (m[0].match(/\bTargetMode="([^"]+)"/) || [])[1] || '';
    if (id && target) {
      const resolved = targetMode === 'External'
        ? target
        : (target.startsWith('/') ? path.posix.normalize(target.slice(1)) : path.posix.normalize(path.posix.join(path.posix.dirname(part), target)));
      map.set(id, { id, target, resolved, type, targetMode });
    }
  }
  return map;
}

function getSlideParts(zipObj) {
  const presBuf = readEntry(zipObj, 'ppt/presentation.xml');
  if (!presBuf) throw new Error('无效的 .pptx 文件（缺少 presentation.xml）');
  const presText = presBuf.toString('utf8');
  const szM = presText.match(/<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
  const slideW = szM ? Number(szM[1]) / EMU_PER_PT : 960;
  const slideH = szM ? Number(szM[2]) / EMU_PER_PT : 540;
  const presRels = readRelsMap(zipObj, 'ppt/presentation.xml');
  const slides = [];
  for (const m of presText.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)) {
    const rel = presRels.get(m[1]);
    if (rel?.resolved) slides.push(rel.resolved);
  }
  const themeRel = [...presRels.values()].find(r => /\/theme$/i.test(r.type));
  return { slideW, slideH, slides, themePart: themeRel?.resolved || 'ppt/theme/theme1.xml' };
}

function xfrmBox(elXml) {
  // 对 p:grpSp 取自身的 grpSpPr > a:xfrm；其他元素取第一个 a:xfrm
  const scope = elXml.startsWith('<p:grpSp')
    ? (elXml.match(/<p:grpSpPr\b[\s\S]*?<\/p:grpSpPr>/) || [elXml])[0]
    : elXml;
  const offM = scope.match(/<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/);
  const extM = scope.match(/<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
  if (!offM || !extM) return null;
  return {
    x: Number(offM[1]) / EMU_PER_PT,
    y: Number(offM[2]) / EMU_PER_PT,
    w: Number(extM[1]) / EMU_PER_PT,
    h: Number(extM[2]) / EMU_PER_PT,
  };
}

function extractTextFromXml(elXml) {
  const texts = [];
  for (const m of elXml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
    const t = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
    if (t) texts.push(t);
  }
  return texts.join(' ');
}

function hasVisualStyling(spXml) {
  const spPr = (spXml.match(/<p:spPr\b[\s\S]*?<\/p:spPr>/) || [''])[0];
  const spPrNoLn = spPr.replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, '');
  const explicitNoFill = /<a:noFill\b/.test(spPrNoLn);
  const hasDirectFill = /<a:(?:solidFill|gradFill|blipFill|pattFill)\b/.test(spPrNoLn);
  const styleFill = !explicitNoFill && !hasDirectFill && /<p:style\b[\s\S]*?<a:fillRef\b[^>]*idx="[1-9]/.test(spXml);
  let hasFill = hasDirectFill || styleFill;
  const lnBlock = (spPr.match(/<a:ln\b[\s\S]*?<\/a:ln>/) || [''])[0];
  const hasVisibleLine = Boolean(lnBlock && !/<a:noFill\b/.test(lnBlock) && /<a:(?:solidFill|gradFill)\b/.test(lnBlock));
  // 纯白/近白底且无边框的矩形框本质上是白底文本框，不算图形素材
  if (hasDirectFill && !hasVisibleLine && !/<a:(?:gradFill|blipFill|pattFill)\b/.test(spPrNoLn)) {
    const solid = (spPrNoLn.match(/<a:solidFill\b[\s\S]*?<\/a:solidFill>/) || [''])[0];
    if (/<a:srgbClr\b[^>]*val="(?:FFFFFF|FEFEFE|FDFDFD|FCFCFC|FAFAFA|F8F8F8)"/i.test(solid)
      || /<a:schemeClr\b[^>]*val="(?:lt1|bg1)"/i.test(solid)) {
      hasFill = false;
    }
  }
  return { hasFill, hasVisibleLine };
}

function classifyElement(tag, elXml, box, slideW, slideH) {
  if (!box || box.w < 14 || box.h < 14) return null;
  // 排除所有母版占位符（标题/正文/页码/页脚/日期等）
  if (/<p:ph\b/i.test(elXml)) return null;
  const areaRatio = (box.w * box.h) / Math.max(1, slideW * slideH);
  // 排除整页背景底图/底框
  if (tag !== 'p:grpSp' && box.w >= slideW * 0.86 && box.h >= slideH * 0.84) return null;
  if (tag === 'p:pic' && areaRatio > 0.72) return null;

  const text = extractTextFromXml(elXml);
  const paraCount = (elXml.match(/<a:p\b/g) || []).length;
  const nameM = elXml.match(/<p:cNvPr\b[^>]*name="([^"]*)"/);
  const rawName = cleanText(nameM ? nameM[1] : '', 32);

  if (tag === 'p:grpSp') {
    // 排除仅把几个纯文本框打成一组的假组合，保留真正包含图片/连线/表格/矢量图形或带底色卡片的组合图示
    const hasGraphicChild = /<p:(?:pic|cxnSp|graphicFrame)\b/.test(elXml) || /<a:custGeom\b/.test(elXml);
    const hasSpecialShape = [...elXml.matchAll(/<a:prstGeom\b[^>]*prst="([^"]+)"/g)].some(m => !['rect', 'line'].includes(m[1]));
    const childSps = [...elXml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].map(m => m[0]);
    const hasStyledCard = childSps.some(sp => {
      if (/txBox="1"/.test(sp)) return false;
      const st = hasVisualStyling(sp);
      return st.hasFill || st.hasVisibleLine;
    });
    if (!hasGraphicChild && !hasSpecialShape && !hasStyledCard) return null;
    return { category: '组合图示', score: 100, text, rawName };
  }
  if (tag === 'p:graphicFrame') {
    if (!/<a:tbl\b/.test(elXml)) return null;
    return { category: '数据表格', score: 85, text, rawName };
  }
  if (tag === 'p:cxnSp') {
    if (box.w < 24 && box.h < 24) return null;
    return { category: '箭头与流程', score: 65, text, rawName };
  }
  if (tag === 'p:pic') {
    return { category: '图标与图形', score: 75, text, rawName };
  }

  // 普通 <p:sp>：彻底过滤 PowerPoint 插入的文本框（txBox="1"）与长段正文框
  if (/txBox="1"/.test(elXml)) return null;
  const prstM = elXml.match(/<a:prstGeom\b[^>]*prst="([^"]+)"/);
  const prst = prstM ? prstM[1] : '';
  const hasCustGeom = /<a:custGeom\b/.test(elXml);
  const { hasFill, hasVisibleLine } = hasVisualStyling(elXml);

  // 箭头 / 流程几何
  if (/arrow|chevron|pentagon|homePlate|callout/i.test(prst)) {
    return { category: '箭头与流程', score: 88, text, rawName };
  }
  // 自定义矢量路径或特殊几何形状（星形、六边形、圆、云、波浪、圆角胶囊等）
  if (hasCustGeom || (prst && !['rect', 'line'].includes(prst))) {
    if (!hasFill && !hasVisibleLine) return null;
    if (/roundRect|snip|plaque|ribbon|banner|tab/i.test(prst)) {
      if (text.length > 60 || paraCount >= 4) return null;
      return { category: '卡片与栏头', score: 80, text, rawName };
    }
    if (text.length > 48 && paraCount >= 3) return null;
    return { category: '图标与图形', score: 80, text, rawName };
  }
  // 普通矩形：必须带非白填充（或空心纯边框容器），且不能是多段正文框
  if (!hasFill && !hasVisibleLine) return null;
  if (text.length > 0 && !hasFill) return null;
  if (text.length > 36 || paraCount >= 3) return null;
  const cat = (box.w >= slideW * 0.45 && box.h <= 68) ? '卡片与栏头' : '卡片与容器';
  return { category: cat, score: 70, text, rawName };
}

function cropSceneForBox(fullScene, box) {
  if (!fullScene || !Array.isArray(fullScene.items)) return { w: box.w, h: box.h, items: [] };
  const pad = 6;
  const x0 = box.x - pad, y0 = box.y - pad, x1 = box.x + box.w + pad, y1 = box.y + box.h + pad;
  const matched = fullScene.items.filter(it => {
    if (it.fromMaster) return false;
    const iw = Number(it.w) || 0, ih = Number(it.h) || 0;
    const cx = (Number(it.x) || 0) + iw / 2;
    const cy = (Number(it.y) || 0) + ih / 2;
    return cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1;
  });
  return {
    w: fullScene.w,
    h: fullScene.h,
    items: matched.length ? matched : [{ t: 'box', x: box.x, y: box.y, w: box.w, h: box.h, fill: '#DCE6F2', line: '#2E75B6' }],
  };
}

function friendlyName(info, pageNo, idx) {
  const shortText = cleanText(info.text, 18);
  if (shortText && shortText.length >= 2 && !/^\d+$/.test(shortText)) return shortText;
  if (info.rawName && !/^(?:Rectangle|Oval|Picture|Group|TextBox|Freeform|Shape|图形|矩形|文本框|组合|图片)\s*\d*$/i.test(info.rawName)) {
    return cleanText(info.rawName, 20);
  }
  return `第${pageNo}页 · ${info.category} ${idx}`;
}

// 扫描任意普通 .pptx，返回候选可复用素材清单（含每个元素的精确预览场景与去重指纹）
function scanPptxMaterials(filePath, { maxPages = 40, maxItems = 80, existingFingerprints = null } = {}) {
  const file = validatePptxPath(filePath);
  const zipObj = openZip(file);
  const { slideW, slideH, slides } = getSlideParts(zipObj);
  if (!slides.length) throw new Error('这份 PPT 里没有幻灯片页面');
  const limitPages = Math.min(slides.length, maxPages);
  const items = [];
  const baseName = path.basename(file, path.extname(file));
  const existing = existingFingerprints instanceof Set ? existingFingerprints : null;

  for (let i = 0; i < limitPages && items.length < maxItems; i++) {
    const pageNo = i + 1;
    const slidePart = slides[i];
    const slideBuf = readEntry(zipObj, slidePart);
    if (!slideBuf) continue;
    const slideXml = slideBuf.toString('utf8');
    const elements = topLevelTreeElements(slideXml);
    if (!elements.length) continue;
    const slideRels = readRelsMap(zipObj, slidePart);

    let fullScene = null;
    let pageCounter = 0;
    for (let j = 0; j < elements.length && items.length < maxItems; j++) {
      const el = elements[j];
      const box = xfrmBox(el.xml);
      const info = classifyElement(el.tag, el.xml, box, slideW, slideH);
      if (!info) continue;
      if (!fullScene) {
        try { fullScene = buildSlideScene(file, pageNo, { mediaDir: '' }); } catch { fullScene = { w: slideW, h: slideH, items: [] }; }
      }
      pageCounter++;
      const name = friendlyName(info, pageNo, pageCounter);
      const scene = cropSceneForBox(fullScene, box);
      const { entries, validSourceRids } = collectElementMedia(el.xml, slideRels, zipObj);
      const sanitized = sanitizeExtractedShapeXml(el.xml, validSourceRids);
      const fp = computeElementFingerprint(el.tag, sanitized, entries.map(e => e.buf));
      items.push({
        id: `p${pageNo}-e${j}`,
        page: pageNo,
        elementIndex: j,
        tag: el.tag,
        name,
        category: info.category,
        score: info.score,
        w: Math.round(box.w),
        h: Math.round(box.h),
        scene,
        fp,
        ...(existing && existing.has(fp) ? { alreadyImported: true } : {}),
      });
    }
  }

  return {
    ok: true,
    filePath: file,
    fileName: path.basename(file),
    packName: baseName.slice(0, 24),
    totalPages: slides.length,
    scannedPages: limitPages,
    items,
  };
}

// 把用户勾选的普通 PPT 形状打包成标准原生 .pptx 素材包（一页一素材 + 完整媒体与主题 + 标准备注标记 + 内容指纹去重）
function buildMaterialPackFromPptx({ filePath, selections, outDir, packName = '', existingFingerprints = null } = {}) {
  const file = validatePptxPath(filePath);
  if (!Array.isArray(selections) || !selections.length) throw new Error('请至少勾选 1 个要加入素材库的图形');
  const zipObj = openZip(file);
  const { slideW, slideH, slides, themePart } = getSlideParts(zipObj);
  const themeBuf = readEntry(zipObj, themePart);
  const themeXml = themeBuf ? themeBuf.toString('utf8') : DEFAULT_THEME;

  // 缓存源幻灯片的顶层元素与 rels
  const slideCache = new Map();
  const getSlideData = pageNo => {
    if (slideCache.has(pageNo)) return slideCache.get(pageNo);
    const part = slides[pageNo - 1];
    if (!part) return null;
    const buf = readEntry(zipObj, part);
    if (!buf) return null;
    const rawSlide = buf.toString('utf8');
    const data = { part, extraNs: extractExtraXmlns(rawSlide), elements: topLevelTreeElements(rawSlide), rels: readRelsMap(zipObj, part) };
    slideCache.set(pageNo, data);
    return data;
  };

  const seenFp = new Set(existingFingerprints instanceof Set ? existingFingerprints : []);
  const files = [];
  const exts = new Set();
  let mediaN = 0, ct = '', prs = '', prels = '', added = 0, skipped = 0;

  for (const sel of selections) {
    const pageNo = Number(sel.page);
    const elIdx = Number(sel.elementIndex);
    const sdata = getSlideData(pageNo);
    const el = sdata?.elements?.[elIdx];
    if (!el) continue;

    const { entries: mediaEntries, validSourceRids } = collectElementMedia(el.xml, sdata.rels, zipObj);
    const preSanitized = sanitizeExtractedShapeXml(el.xml, validSourceRids);
    const fp = computeElementFingerprint(el.tag, preSanitized, mediaEntries.map(e => e.buf));
    if (seenFp.has(fp)) {
      skipped++;
      continue;
    }
    seenFp.add(fp);

    added++;
    const k = added;
    let elXml = el.xml;
    let sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/>`;
    const validRelIds = new Set();

    // 拷贝该元素引用的媒体图片并重映射 r:embed / r:link（同时按字节魔数校正真实图片后缀，避免 .bin 触发 PowerPoint 报错）
    const remap = new Map();
    for (const entry of mediaEntries) {
      mediaN++;
      const ext = detectImageExtFromBuffer(entry.buf, path.posix.extname(entry.resolved).slice(1) || 'png');
      exts.add(ext);
      const fn = `image${mediaN}.${ext}`;
      const newRid = `rIdM${mediaN}`;
      remap.set(entry.oldRid, newRid);
      validRelIds.add(newRid);
      files.push({ name: `ppt/media/${fn}`, data: entry.buf });
      sRels += `<Relationship Id="${newRid}" Type="${REL}/image" Target="../media/${fn}"/>`;
    }
    if (remap.size) {
      elXml = elXml.replace(/\br:(embed|link)="([^"]+)"/g, (m, kind, id) => (remap.has(id) ? `r:${kind}="${remap.get(id)}"` : m));
    }
    elXml = sanitizeExtractedShapeXml(elXml, validRelIds);

    const slideXml = `${XH}<p:sld ${NS}${sdata.extraNs || ''}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${elXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    const metaJson = JSON.stringify({
      id: `ext-${k}-${crypto.randomBytes(3).toString('hex')}`,
      name: cleanText(sel.name || `素材 ${k}`, 60) || `素材 ${k}`,
      category: cleanText(sel.category || '自定义素材', 40) || '自定义素材',
      fp,
    });
    const notesXml = buildNotesSlideXml(metaJson);
    const notesRels = buildNotesSlideRels(k);

    files.push(
      { name: `ppt/slides/slide${k}.xml`, data: slideXml },
      { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
      { name: `ppt/notesSlides/notesSlide${k}.xml`, data: notesXml },
      { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: notesRels },
    );
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
    prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
    prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
  }

  if (!added && skipped > 0) return { ok: true, packFile: '', added: 0, skipped };
  if (!added) throw new Error('选中的图形未能读取，请重新扫描后再试');
  const outFile = finalizeMaterialPack({ files, exts, ct, prs, prels, slideW, slideH, themeXml, outDir, safeBase: packName || path.basename(file, path.extname(file)) || '提取素材' });
  return { ok: true, packFile: outFile, added, skipped };
}

function buildImagePicXml({ relId, id = 2, name = '图片素材', wPx, hPx, slideW = 960, slideH = 540 }) {
  const maxW = slideW * 0.78, maxH = slideH * 0.78;
  const sw = Math.max(1, wPx), sh = Math.max(1, hPx);
  let ratio = Math.min(maxW / sw, maxH / sh, 1);
  if (Math.max(sw * ratio, sh * ratio) < 48) ratio = Math.min(maxW / sw, maxH / sh, 48 / Math.max(sw, sh));
  const wPt = Math.max(12, Math.round(sw * ratio));
  const hPt = Math.max(12, Math.round(sh * ratio));
  const xPt = Math.round((slideW - wPt) / 2);
  const yPt = Math.round((slideH - hPt) / 2);
  const x = Math.round(xPt * EMU_PER_PT), y = Math.round(yPt * EMU_PER_PT);
  const cx = Math.round(wPt * EMU_PER_PT), cy = Math.round(hPt * EMU_PER_PT);
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${escXml(name)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

function finalizeMaterialPack({ files, exts, ct, prs, prels, slideW = 960, slideH = 540, themeXml = DEFAULT_THEME, outDir, safeBase, outPath = '' }) {
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', emf: 'image/x-emf', wmf: 'image/x-wmf', svg: 'image/svg+xml' };
  const safeExts = [...exts].filter(x => /^[a-z0-9]{1,10}$/.test(x) && x !== 'xml' && x !== 'rels');
  const cx = Math.round(slideW * EMU_PER_PT), cy = Math.round(slideH * EMU_PER_PT);
  files.unshift(
    { name: '[Content_Types].xml', data: `${XH}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${safeExts.map(x => `<Default Extension="${x}" ContentType="${mime[x] || 'application/octet-stream'}"/>`).join('')}<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${OFFICE_OOXML_PARTS.contentTypeOverrides}${ct}</Types>` },
    { name: '_rels/.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/>${OFFICE_OOXML_PARTS.rootRelsExtra}</Relationships>` },
    { name: 'docProps/core.xml', data: OFFICE_OOXML_PARTS.docCore },
    { name: 'docProps/app.xml', data: OFFICE_OOXML_PARTS.docApp },
    { name: 'ppt/presentation.xml', data: `${XH}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rIdNM1"/></p:notesMasterIdLst><p:sldIdLst>${prs}</p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>` },
    { name: 'ppt/_rels/presentation.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="theme/theme1.xml"/><Relationship Id="rIdNM1" Type="${REL}/notesMaster" Target="notesMasters/notesMaster1.xml"/>${OFFICE_OOXML_PARTS.presRelsExtra}${prels}</Relationships>` },
    { name: 'ppt/presProps.xml', data: OFFICE_OOXML_PARTS.presProps },
    { name: 'ppt/viewProps.xml', data: OFFICE_OOXML_PARTS.viewProps },
    { name: 'ppt/tableStyles.xml', data: OFFICE_OOXML_PARTS.tableStyles },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: `${XH}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${EMPTY_TREE}</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>${OFFICE_OOXML_PARTS.txStyles}</p:sldMaster>` },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/theme" Target="../theme/theme1.xml"/></Relationships>` },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: `${XH}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="空白">${EMPTY_TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>` },
    { name: 'ppt/notesMasters/notesMaster1.xml', data: NOTES_MASTER_XML },
    // PowerPoint requires a distinct theme part for the notes master, even with identical styling.
    { name: 'ppt/notesMasters/_rels/notesMaster1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/theme" Target="../theme/theme2.xml"/></Relationships>` },
    { name: 'ppt/theme/theme1.xml', data: themeXml },
    { name: 'ppt/theme/theme2.xml', data: themeXml },
  );
  const outFile = outPath || (() => {
    fs.mkdirSync(outDir, { recursive: true });
    const cleanBase = cleanText(safeBase, 24).replace(/[\\/:*?"<>|]/g, '_') || '导入素材';
    const stamp = formatPackStamp();
    let candidate = path.join(outDir, `${cleanBase}-${stamp}.pptx`);
    for (let n = 2; fs.existsSync(candidate); n++) {
      candidate = path.join(outDir, `${cleanBase}-${stamp}-${n}.pptx`);
    }
    return candidate;
  })();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, zip(files));
    fs.renameSync(tmp, outFile);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 已改名 */ }
  }
  return outFile;
}

// 把一批本机图片封装为标准原生 .pptx 素材包（一页一图，天然支持预览、收藏、插入当前 PPT 与复制，自动内容指纹去重）
function buildMaterialPackFromImages({ files: inputFiles, outDir, packName = '', category = '本机图片素材', existingFingerprints = null } = {}) {
  const list = Array.isArray(inputFiles) ? inputFiles.filter(Boolean) : [];
  if (!list.length) throw new Error('请至少选择 1 张本机图片');
  const seenFp = new Set(existingFingerprints instanceof Set ? existingFingerprints : []);
  const files = [], exts = new Set();
  let mediaN = 0, ct = '', prs = '', prels = '', added = 0, skipped = 0, firstImportedPath = '';
  const slideW = 960, slideH = 540;

  for (const rawPath of list.slice(0, 120)) {
    const { real, size } = validateLocalFile(rawPath, IMAGE_EXT_RE, '图片文件');
    if (size <= 0 || size > MAX_IMAGE_BYTES) continue;
    const buf = fs.readFileSync(real);
    const dim = readImageDim(buf);
    if (!dim) continue;
    const fp = computeImageFingerprint(buf);
    if (seenFp.has(fp)) {
      skipped++;
      continue;
    }
    seenFp.add(fp);
    if (!firstImportedPath) firstImportedPath = real;
    added++;
    mediaN++;
    const k = added;
    const ext = dim.ext === 'jpeg' ? 'jpg' : dim.ext;
    exts.add(ext);
    const fn = `image${mediaN}.${ext}`;
    const rid = `rIdM${mediaN}`;
    const name = cleanText(path.basename(real, path.extname(real)), 48) || `图片素材 ${k}`;
    files.push({ name: `ppt/media/${fn}`, data: buf });
    const elXml = buildImagePicXml({ relId: rid, id: 2, name, wPx: dim.w, hPx: dim.h, slideW, slideH });
    const sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/><Relationship Id="${rid}" Type="${REL}/image" Target="../media/${fn}"/>`;
    const slideXml = `${XH}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${elXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    const metaJson = JSON.stringify({
      id: `img-${k}-${crypto.randomBytes(3).toString('hex')}`,
      name,
      category: cleanText(category || '本机图片素材', 40) || '本机图片素材',
      fp,
    });
    const notesXml = buildNotesSlideXml(metaJson);
    const notesRels = buildNotesSlideRels(k);
    files.push(
      { name: `ppt/slides/slide${k}.xml`, data: slideXml },
      { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
      { name: `ppt/notesSlides/notesSlide${k}.xml`, data: notesXml },
      { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: notesRels },
    );
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
    prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
    prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
  }
  if (!added && skipped > 0) return { ok: true, packFile: '', added: 0, skipped };
  if (!added) throw new Error('所选图片均无效或超过 15 MB 上限（支持 PNG / JPG / GIF / BMP / WebP）');
  const firstBase = path.basename(firstImportedPath || list[0], path.extname(firstImportedPath || list[0]));
  const baseName = packName || (added === 1 ? firstBase : `图片素材-${added}张`);
  const packFile = finalizeMaterialPack({ files, exts, ct, prs, prels, slideW, slideH, outDir, safeBase: baseName });
  return { ok: true, packFile, added, skipped };
}

// 批量扫描本机文件夹：同时发现本机图片（PNG/JPG/GIF/BMP/WebP）与普通 .pptx 里的原生图形素材
function scanFolderMaterials(dirPath, { maxDepth = 2, maxImages = 80, maxPptx = 20, maxItems = 120, existingFingerprints = null } = {}) {
  const rootReal = validateLocalDir(dirPath);
  const existing = existingFingerprints instanceof Set ? existingFingerprints : null;
  const imageFiles = [], pptxFiles = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth || (imageFiles.length >= maxImages && pptxFiles.length >= maxPptx)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name.startsWith('~$')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        try {
          const dirReal = fs.realpathSync(full);
          if (!/^[/\\]{2}/.test(dirReal) && insideDirectory(rootReal, dirReal)) walk(dirReal, depth + 1);
        } catch { /* skip unreadable subdir */ }
        continue;
      }
      if (!ent.isFile()) continue;
      if (IMAGE_EXT_RE.test(ent.name) && imageFiles.length < maxImages) imageFiles.push(full);
      else if (/\.pptx$/i.test(ent.name) && pptxFiles.length < maxPptx) pptxFiles.push(full);
    }
  };
  walk(rootReal, 0);

  const items = [];
  let idx = 0;
  for (const imgPath of imageFiles) {
    if (items.length >= maxItems) break;
    try {
      const st = fs.lstatSync(imgPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) continue;
      const real = fs.realpathSync(imgPath);
      if (/^[/\\]{2}/.test(real) || !insideDirectory(rootReal, real)) continue;
      const buf = fs.readFileSync(real);
      const dim = readImageDim(buf);
      if (!dim) continue;
      const fp = computeImageFingerprint(buf);
      idx++;
      items.push({
        id: `fimg-${idx}`,
        kind: 'image',
        filePath: real,
        sourceName: path.basename(real),
        name: cleanText(path.basename(real, path.extname(real)), 48) || `图片 ${idx}`,
        category: '本机图片素材',
        previewPath: real,
        w: dim.w,
        h: dim.h,
        fp,
        ...(existing && existing.has(fp) ? { alreadyImported: true } : {}),
      });
    } catch { /* 跳过无法读取的单张图 */ }
  }

  let scannedPptx = 0;
  for (const pptPath of pptxFiles) {
    if (items.length >= maxItems) break;
    try {
      const r = scanPptxMaterials(pptPath, { maxPages: 15, maxItems: Math.min(25, maxItems - items.length), existingFingerprints: existing });
      scannedPptx++;
      for (const it of r.items || []) {
        if (items.length >= maxItems) break;
        idx++;
        items.push({
          ...it,
          id: `fppt-${idx}`,
          kind: 'pptx',
          filePath: r.filePath,
          sourceName: r.fileName,
        });
      }
    } catch { /* 跳过损坏或加密的 pptx */ }
  }

  return {
    ok: true,
    dirPath: rootReal,
    dirName: path.basename(rootReal) || rootReal,
    packName: cleanText(path.basename(rootReal) || '文件夹素材', 24),
    scannedImages: imageFiles.length,
    scannedPptx,
    items,
  };
}

// 把文件夹扫描勾选结果（任意混合图片 + 多份 .pptx 原生图形）打成一个标准原生素材包（自动内容指纹去重）
function buildMaterialPackFromFolder({ dirPath, selections, outDir, packName = '', existingFingerprints = null } = {}) {
  const rootReal = validateLocalDir(dirPath);
  if (!Array.isArray(selections) || !selections.length) throw new Error('请至少勾选 1 个要加入素材库的素材');
  const insideRoot = file => insideDirectory(rootReal, file);
  const seenFp = new Set(existingFingerprints instanceof Set ? existingFingerprints : []);
  const files = [], exts = new Set();
  const pptxCache = new Map();
  const getPptx = filePath => {
    const real = validatePptxPath(filePath);
    if (!insideRoot(real)) throw new Error('文件不在所选文件夹范围内');
    if (pptxCache.has(real)) return pptxCache.get(real);
    const zipObj = openZip(real);
    const info = getSlideParts(zipObj);
    const entry = { zipObj, slides: info.slides, slideCache: new Map() };
    pptxCache.set(real, entry);
    return entry;
  };
  const getSlideData = (entry, pageNo) => {
    if (entry.slideCache.has(pageNo)) return entry.slideCache.get(pageNo);
    const part = entry.slides[pageNo - 1];
    if (!part) return null;
    const buf = readEntry(entry.zipObj, part);
    if (!buf) return null;
    const rawSlide = buf.toString('utf8');
    const data = { part, extraNs: extractExtraXmlns(rawSlide), elements: topLevelTreeElements(rawSlide), rels: readRelsMap(entry.zipObj, part) };
    entry.slideCache.set(pageNo, data);
    return data;
  };

  let mediaN = 0, ct = '', prs = '', prels = '', added = 0, skipped = 0;
  const slideW = 960, slideH = 540;

  for (const sel of selections.slice(0, 120)) {
    if (!sel || typeof sel !== 'object') continue;
    if (sel.kind === 'image') {
      const { real, size } = validateLocalFile(sel.filePath, IMAGE_EXT_RE, '图片文件');
      if (!insideRoot(real)) throw new Error('文件不在所选文件夹范围内');
      if (size <= 0 || size > MAX_IMAGE_BYTES) continue;
      const buf = fs.readFileSync(real);
      const dim = readImageDim(buf);
      if (!dim) continue;
      const fp = computeImageFingerprint(buf);
      if (seenFp.has(fp)) {
        skipped++;
        continue;
      }
      seenFp.add(fp);
      added++;
      mediaN++;
      const k = added;
      const ext = dim.ext === 'jpeg' ? 'jpg' : dim.ext;
      exts.add(ext);
      const fn = `image${mediaN}.${ext}`;
      const rid = `rIdM${mediaN}`;
      const name = cleanText(sel.name || path.basename(real, path.extname(real)), 60) || `图片素材 ${k}`;
      files.push({ name: `ppt/media/${fn}`, data: buf });
      const elXml = buildImagePicXml({ relId: rid, id: 2, name, wPx: dim.w, hPx: dim.h, slideW, slideH });
      const sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/><Relationship Id="${rid}" Type="${REL}/image" Target="../media/${fn}"/>`;
      const slideXml = `${XH}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${elXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
      const metaJson = JSON.stringify({ id: `fimg-${k}-${crypto.randomBytes(3).toString('hex')}`, name, category: cleanText(sel.category || '本机图片素材', 40) || '本机图片素材', fp });
      const notesXml = buildNotesSlideXml(metaJson);
      const notesRels = buildNotesSlideRels(k);
      files.push(
        { name: `ppt/slides/slide${k}.xml`, data: slideXml },
        { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
        { name: `ppt/notesSlides/notesSlide${k}.xml`, data: notesXml },
        { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: notesRels },
      );
      ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
      prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
      prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
    } else if (sel.kind === 'pptx') {
      const entry = getPptx(sel.filePath);
      const sdata = getSlideData(entry, Number(sel.page));
      const el = sdata?.elements?.[Number(sel.elementIndex)];
      if (!el) continue;
      const { entries: mediaEntries, validSourceRids } = collectElementMedia(el.xml, sdata.rels, entry.zipObj);
      const preSanitized = sanitizeExtractedShapeXml(el.xml, validSourceRids);
      const fp = computeElementFingerprint(el.tag, preSanitized, mediaEntries.map(e => e.buf));
      if (seenFp.has(fp)) {
        skipped++;
        continue;
      }
      seenFp.add(fp);
      added++;
      const k = added;
      let elXml = el.xml;
      let sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/>`;
      const validRelIds = new Set();
      const remap = new Map();
      for (const mEntry of mediaEntries) {
        mediaN++;
        const ext = detectImageExtFromBuffer(mEntry.buf, path.posix.extname(mEntry.resolved).slice(1) || 'png');
        exts.add(ext);
        const fn = `image${mediaN}.${ext}`;
        const newRid = `rIdM${mediaN}`;
        remap.set(mEntry.oldRid, newRid);
        validRelIds.add(newRid);
        files.push({ name: `ppt/media/${fn}`, data: mEntry.buf });
        sRels += `<Relationship Id="${newRid}" Type="${REL}/image" Target="../media/${fn}"/>`;
      }
      if (remap.size) elXml = elXml.replace(/\br:(embed|link)="([^"]+)"/g, (m, kind, id) => (remap.has(id) ? `r:${kind}="${remap.get(id)}"` : m));
      elXml = sanitizeExtractedShapeXml(elXml, validRelIds);
      const slideXml = `${XH}<p:sld ${NS}${sdata.extraNs || ''}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${elXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
      const metaJson = JSON.stringify({ id: `fppt-${k}-${crypto.randomBytes(3).toString('hex')}`, name: cleanText(sel.name || `素材 ${k}`, 60) || `素材 ${k}`, category: cleanText(sel.category || '自定义素材', 40) || '自定义素材', fp });
      const notesXml = buildNotesSlideXml(metaJson);
      const notesRels = buildNotesSlideRels(k);
      files.push(
        { name: `ppt/slides/slide${k}.xml`, data: slideXml },
        { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
        { name: `ppt/notesSlides/notesSlide${k}.xml`, data: notesXml },
        { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: notesRels },
      );
      ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
      prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
      prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
    }
  }

  if (!added && skipped > 0) return { ok: true, packFile: '', added: 0, skipped };
  if (!added) throw new Error('勾选的素材均未能读取，请重新扫描后再试');
  const packFile = finalizeMaterialPack({ files, exts, ct, prs, prels, slideW, slideH, outDir, safeBase: packName || path.basename(rootReal) || '文件夹素材' });
  return { ok: true, packFile, added, skipped };
}

function slideHasCorruptFragments(slideXml) {
  const txt = String(slideXml || '');
  if (/<mc:(?:Choice|Fallback)\b[^>]*?(?:\/>|>\s*<\/mc:(?:Choice|Fallback)>)/.test(txt)) return true;
  for (const m of txt.matchAll(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g)) {
    if (!/<a:tbl\b/.test(m[0])) return true;
  }
  return false;
}

// 自动修复早期版本生成的自拆/图片素材包：
// 1) 缺 notesMaster / presProps / viewProps / tableStyles / docProps / txStyles；
// 2) 残留非表格 graphicFrame 空壳（v3.3 剥掉 oleObj 后留下的空 OLE 框，会导致 PowerPoint 报 0x80070570 文件损坏）；
// 3) .bin 媒体实际上是 PNG/JPG 等图片导致 ContentType 为 application/octet-stream；
// 4) 残留悬空 r:* 引用。
function repairMaterialPackIfNeeded(filePath) {
  const file = validatePptxPath(filePath);
  const zipObj = openZip(file);
  const hasNotesMaster = zipObj.entries.has('ppt/notesmasters/notesmaster1.xml');
  const hasStdParts = zipObj.entries.has('ppt/presprops.xml')
    && zipObj.entries.has('ppt/viewprops.xml')
    && zipObj.entries.has('ppt/tablestyles.xml')
    && zipObj.entries.has('docprops/core.xml');
  const masterBuf = readEntry(zipObj, 'ppt/slideMasters/slideMaster1.xml');
  const hasTxStyles = Boolean(masterBuf && masterBuf.toString('utf8').includes('<p:txStyles'));
  const { slideW, slideH, slides, themePart } = getSlideParts(zipObj);
  if (!slides.length) return { repaired: false };

  let needsRepair = !hasNotesMaster || !hasStdParts || !hasTxStyles;
  if (!needsRepair) {
    for (const part of slides) {
      const sbuf = readEntry(zipObj, part);
      if (!sbuf) continue;
      const sxml = sbuf.toString('utf8');
      if (slideHasCorruptFragments(sxml)) { needsRepair = true; break; }
      const rels = readRelsMap(zipObj, part);
      for (const rel of rels.values()) {
        if (/\.bin$/i.test(rel.resolved) && /image$/i.test(rel.type)) {
          const mbuf = readEntry(zipObj, rel.resolved);
          if (mbuf && detectImageExtFromBuffer(mbuf, 'bin') !== 'bin') { needsRepair = true; break; }
        }
      }
      if (needsRepair) break;
      const relIds = new Set(rels.keys());
      for (const m of sxml.matchAll(/\br:[A-Za-z]+="([^"]+)"/g)) {
        if (!relIds.has(m[1])) { needsRepair = true; break; }
      }
      if (needsRepair) break;
    }
  }
  if (!needsRepair) {
    // 旧版自制包的两个母版指向同一份主题。PowerPoint 无法载入，取用时只拆目标页，保留原包。
    if (!zipObj.entries.has('ppt/theme/theme2.xml') &&
        readEntry(zipObj, 'docProps/app.xml')?.toString('utf8') === OFFICE_OOXML_PARTS.docApp) {
      const shared = ['slideMaster', 'notesMaster'].every(type =>
        [...readRelsMap(zipObj, 'ppt/' + type + 's/' + type + '1.xml').values()].some(rel =>
          rel.type === REL + '/theme' && rel.targetMode !== 'External' && rel.resolved === 'ppt/theme/theme1.xml'));
      if (shared) return { repaired: false, preferSingle: true };
    }
    return { repaired: false };
  }

  const themeBuf = readEntry(zipObj, themePart);
  const themeXml = themeBuf ? themeBuf.toString('utf8') : DEFAULT_THEME;
  const files = [], exts = new Set();
  const copiedBySource = new Map();
  const usedMediaNames = new Set();
  let ct = '', prs = '', prels = '', added = 0;

  for (let i = 0; i < slides.length; i++) {
    const part = slides[i];
    const sbuf = readEntry(zipObj, part);
    if (!sbuf) continue;
    const rawSlide = sbuf.toString('utf8');
    const rels = readRelsMap(zipObj, part);
    const notesRel = [...rels.values()].find(r => /notesSlide$/i.test(r.type));
    const notesBuf = notesRel ? readEntry(zipObj, notesRel.resolved) : null;
    if (!notesBuf) continue;
    const notesText = notesBuf.toString('utf8');
    const markerIdx = notesText.indexOf(MARKER);
    if (markerIdx < 0) continue;
    const texts = [];
    for (const tm of notesText.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
      texts.push(tm[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
    }
    const body = texts.join('\n'), at = body.indexOf(MARKER);
    const rest = at >= 0 ? body.slice(at + MARKER.length) : '';
    const open = rest.indexOf('{'), close = rest.lastIndexOf('}');
    const metaJson = (open >= 0 && close > open) ? rest.slice(open, close + 1) : JSON.stringify({ id: `rep-${i + 1}`, name: `素材 ${i + 1}`, category: '自定义素材' });

    added++;
    const k = added;
    let sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/>`;
    const validRelIds = new Set();
    const remap = new Map();
    let slideMediaN = 0;
    for (const [rid, rel] of rels.entries()) {
      if (rel.targetMode === 'External' || /slideLayout$|notesSlide$/i.test(rel.type)) continue;
      if (!/image$/i.test(rel.type)) continue;
      const mbuf = readEntry(zipObj, rel.resolved);
      if (!mbuf) continue;
      const srcKey = rel.resolved.toLowerCase();
      let fn = copiedBySource.get(srcKey);
      if (!fn) {
        const origFn = path.posix.basename(rel.resolved);
        const origExt = path.posix.extname(origFn).slice(1) || 'png';
        const ext = detectImageExtFromBuffer(mbuf, origExt);
        const base = path.posix.basename(origFn, path.posix.extname(origFn));
        fn = `${base}.${ext}`;
        let suffix = 2;
        while (usedMediaNames.has(fn.toLowerCase())) {
          fn = `${base}_${suffix++}.${ext}`;
        }
        usedMediaNames.add(fn.toLowerCase());
        copiedBySource.set(srcKey, fn);
        exts.add(ext);
        files.push({ name: `ppt/media/${fn}`, data: mbuf });
      }
      slideMediaN++;
      const newRid = `rIdM${slideMediaN}`;
      remap.set(rid, newRid);
      validRelIds.add(newRid);
      sRels += `<Relationship Id="${newRid}" Type="${REL}/image" Target="../media/${fn}"/>`;
    }
    const remappedSlide = remap.size
      ? rawSlide.replace(/\br:(embed|link)="([^"]+)"/g, (m, kind, id) => (remap.has(id) ? `r:${kind}="${remap.get(id)}"` : m))
      : rawSlide;
    const sanitizedSlide = sanitizeExtractedShapeXml(remappedSlide, validRelIds);
    files.push(
      { name: `ppt/slides/slide${k}.xml`, data: sanitizedSlide },
      { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
      { name: `ppt/notesSlides/notesSlide${k}.xml`, data: buildNotesSlideXml(metaJson) },
      { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: buildNotesSlideRels(k) },
    );
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
    prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
    prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
  }
  if (!added) return { repaired: false };
  finalizeMaterialPack({ files, exts, ct, prs, prels, slideW, slideH, themeXml, outPath: file });
  return { repaired: true, slides: added };
}

// 兜底单页隔离打包：当多页素材包因其他页面异常导致 PowerPoint 整包打开失败时，只抽目标这一页打成干净的 1 页临时 .pptx 供插入/复制
function extractSingleSlideTempPack(filePath, pageNo, tmpDir) {
  const file = validatePptxPath(filePath);
  const zipObj = openZip(file);
  const { slideW, slideH, slides, themePart } = getSlideParts(zipObj);
  const idx = Number(pageNo) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= slides.length) throw new Error('素材页码不对，请刷新素材库');
  const part = slides[idx];
  const sbuf = readEntry(zipObj, part);
  if (!sbuf) throw new Error('读取这一页素材失败');
  const rawSlide = sbuf.toString('utf8');
  const rels = readRelsMap(zipObj, part);
  const themeBuf = readEntry(zipObj, themePart);
  const themeXml = themeBuf ? themeBuf.toString('utf8') : DEFAULT_THEME;

  const files = [], exts = new Set();
  const validRelIds = new Set();
  const remap = new Map();
  let sRels = `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rIdN1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide1.xml"/>`;
  let mediaN = 0;
  for (const [rid, rel] of rels.entries()) {
    if (rel.targetMode === 'External' || /slideLayout$|notesSlide$/i.test(rel.type)) continue;
    if (!/image$/i.test(rel.type)) continue;
    const mbuf = readEntry(zipObj, rel.resolved);
    if (!mbuf) continue;
    mediaN++;
    const origExt = path.posix.extname(rel.resolved).slice(1) || 'png';
    const ext = detectImageExtFromBuffer(mbuf, origExt);
    const fn = `image${mediaN}.${ext}`;
    const newRid = `rIdM${mediaN}`;
    exts.add(ext);
    files.push({ name: `ppt/media/${fn}`, data: mbuf });
    remap.set(rid, newRid);
    validRelIds.add(newRid);
    sRels += `<Relationship Id="${newRid}" Type="${REL}/image" Target="../media/${fn}"/>`;
  }
  const remappedSlide = remap.size
    ? rawSlide.replace(/\br:(embed|link)="([^"]+)"/g, (m, kind, id) => (remap.has(id) ? `r:${kind}="${remap.get(id)}"` : m))
    : rawSlide;
  const sanitizedSlide = sanitizeExtractedShapeXml(remappedSlide, validRelIds);
  const metaJson = JSON.stringify({ id: 'single-fallback', name: '素材', category: '素材' });
  files.push(
    { name: 'ppt/slides/slide1.xml', data: sanitizedSlide },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sRels}</Relationships>` },
    { name: 'ppt/notesSlides/notesSlide1.xml', data: buildNotesSlideXml(metaJson) },
    { name: 'ppt/notesSlides/_rels/notesSlide1.xml.rels', data: buildNotesSlideRels(1) },
  );
  const ct = '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>';
  const prs = '<p:sldId id="256" r:id="rId3"/>';
  const prels = `<Relationship Id="rId3" Type="${REL}/slide" Target="slides/slide1.xml"/>`;
  fs.mkdirSync(tmpDir, { recursive: true });
  const outPath = path.join(tmpDir, `single-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.pptx`);
  return finalizeMaterialPack({ files, exts, ct, prs, prels, slideW, slideH, themeXml, outPath });
}

module.exports = {
  scanPptxMaterials,
  buildMaterialPackFromPptx,
  buildMaterialPackFromImages,
  scanFolderMaterials,
  buildMaterialPackFromFolder,
  repairMaterialPackIfNeeded,
  extractSingleSlideTempPack,
  detectImageExtFromBuffer,
  sanitizeExtractedShapeXml,
  computeImageFingerprint,
  computeShapeFingerprint,
  computeElementFingerprint,
  computeSlideFingerprint,
  formatPackStamp,
  topLevelTreeElements,
  getSlideParts,
  readRelsMap,
  readImageDim,
};
