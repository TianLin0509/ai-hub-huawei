'use strict';
// 内置 Lucide 开源现代矢量图标包生成器：
// 从随程序附带的精简矢量数据 ppt-lucide-icons.json（ISC / MIT 协议，许可证全文随附 ppt-lucide-LICENSE.txt）在本地工作目录按内容哈希缓存生成标准原生 .pptx 素材包，
// 保证 Dev 与打包后的 app.asar 环境下，PowerPoint / WPS 均能直接打开真实路径插入原生可编辑矢量形状（零联网下载、零运行期外部依赖）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { zip, OFFICE_OOXML_PARTS } = require('./ppt-make-engine');

const DATA_FILE = path.join(__dirname, 'ppt-lucide-icons.json');
const MARKER = 'PPT Doctor Material v1';
const LUCIDE_CATEGORY = '现代图标';
const LUCIDE_SOURCE_LABEL = '内置现代图标（Lucide 开源）';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const EMU_PER_PT = 12700;
const SLIDE_W = 960;
const SLIDE_H = 540;
const ICON_PT = 48; // 插入 PowerPoint 时的自然默认尺寸：48pt × 48pt（约 1.69cm）
const STROKE_EMU = 50800; // 4pt（4/48 = 2/24，与 Lucide 官方 24×24 / stroke-width=2 完全等比）
const GRID = 24000;

const EMPTY_TREE = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';
const DEFAULT_THEME = `${XH}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="AIHubLucide"><a:themeElements><a:clrScheme name="AIHub"><a:dk1><a:srgbClr val="1F2329"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="334155"/></a:dk2><a:lt2><a:srgbClr val="F7F8FA"/></a:lt2><a:accent1><a:srgbClr val="1F2329"/></a:accent1><a:accent2><a:srgbClr val="1F4E79"/></a:accent2><a:accent3><a:srgbClr val="C7000B"/></a:accent3><a:accent4><a:srgbClr val="0F766E"/></a:accent4><a:accent5><a:srgbClr val="D97706"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6><a:hlink><a:srgbClr val="1D4ED8"/></a:hlink><a:folHlink><a:srgbClr val="6D28D9"/></a:folHlink></a:clrScheme><a:fontScheme name="AIHub"><a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="AIHub"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
const NOTES_MASTER_XML = `${XH}<p:notesMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="1143000" y="685800"/><a:ext cx="4572000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:notesStyle><a:lvl1pPr marL="0" algn="l"><a:defRPr sz="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>`;

let cachedData = null;
let cachedHash = '';

const escXml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function loadLucideData() {
  if (!cachedData) {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    cachedData = JSON.parse(raw);
    cachedHash = crypto.createHash('sha256').update(raw).update('|ooxml-v2|').digest('hex').slice(0, 12);
  }
  return { data: cachedData, hash: cachedHash };
}

function loadLucideMeta() {
  try {
    const { data } = loadLucideData();
    return {
      source: data.source || 'Lucide',
      version: data.version || '1.91.0',
      license: data.license || 'ISC',
      category: data.category || LUCIDE_CATEGORY,
      count: Array.isArray(data.icons) ? data.icons.length : 0,
    };
  } catch {
    return { source: 'Lucide', version: '', license: 'ISC', category: LUCIDE_CATEGORY, count: 0 };
  }
}

// 把规范化的整数网格路径（仅含 M / L / C / Z）转成 OOXML <a:path> 内部元素
function parseNormalizedPathToOoxml(d) {
  const parts = [];
  const re = /([MLCZ])([^MLCZ]*)/g;
  let m;
  while ((m = re.exec(String(d || ''))) !== null) {
    const cmd = m[1];
    if (cmd === 'Z') {
      parts.push('<a:close/>');
      continue;
    }
    const nums = (m[2].match(/-?\d+/g) || []).map(Number);
    if (cmd === 'M' && nums.length >= 2) {
      parts.push(`<a:moveTo><a:pt x="${nums[0]}" y="${nums[1]}"/></a:moveTo>`);
    } else if (cmd === 'L' && nums.length >= 2) {
      parts.push(`<a:lnTo><a:pt x="${nums[0]}" y="${nums[1]}"/></a:lnTo>`);
    } else if (cmd === 'C' && nums.length >= 6) {
      parts.push(`<a:cubicBezTo><a:pt x="${nums[0]}" y="${nums[1]}"/><a:pt x="${nums[2]}" y="${nums[3]}"/><a:pt x="${nums[4]}" y="${nums[5]}"/></a:cubicBezTo>`);
    }
  }
  return parts.join('');
}

function buildIconShapeXml(icon, strokeHex) {
  const cx = Math.round(ICON_PT * EMU_PER_PT);
  const cy = cx;
  const x = Math.round((SLIDE_W * EMU_PER_PT - cx) / 2);
  const y = Math.round((SLIDE_H * EMU_PER_PT - cy) / 2);
  const pathBody = parseNormalizedPathToOoxml(icon.d);
  const color = /^[0-9A-Fa-f]{6}$/.test(String(strokeHex || '')) ? String(strokeHex).toUpperCase() : '1F2329';
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${escXml(icon.name)}" descr="${escXml(`Lucide ${icon.id}`)}"/><p:cNvSpPr><a:spLocks noChangeAspect="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="${GRID}" h="${GRID}" fill="none" stroke="1">${pathBody}</a:path></a:pathLst></a:custGeom><a:noFill/><a:ln w="${STROKE_EMU}" cap="rnd"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:round/></a:ln></p:spPr></p:sp>`;
}

function buildNotesSlideXml(metaJson) {
  return `${XH}<p:notes ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="3" sz="quarter"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escXml(MARKER)}</a:t></a:r></a:p><a:p><a:r><a:t>${escXml(metaJson)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
}

function buildLucidePackBuffer(dataOverride = null) {
  const data = dataOverride || loadLucideData().data;
  const icons = Array.isArray(data.icons) ? data.icons : [];
  const category = data.category || LUCIDE_CATEGORY;
  const strokeColor = data.strokeColor || '1F2329';
  const cx = Math.round(SLIDE_W * EMU_PER_PT);
  const cy = Math.round(SLIDE_H * EMU_PER_PT);

  const files = [];
  let ct = '';
  let prs = '';
  let prels = '';

  icons.forEach((icon, idx) => {
    const k = idx + 1;
    const shapeXml = buildIconShapeXml(icon, strokeColor);
    const slideXml = `${XH}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shapeXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    const slideRels = `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${k}.xml"/></Relationships>`;
    const metaJson = JSON.stringify({
      id: `lucide:${icon.id}`,
      name: icon.name,
      category,
      keywords: Array.isArray(icon.keywords) ? icon.keywords : [icon.id],
      mono: true,
    });
    const notesXml = buildNotesSlideXml(metaJson);
    const notesRels = `${XH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/notesMaster" Target="../notesMasters/notesMaster1.xml"/><Relationship Id="rId2" Type="${REL}/slide" Target="../slides/slide${k}.xml"/></Relationships>`;

    files.push(
      { name: `ppt/slides/slide${k}.xml`, data: slideXml },
      { name: `ppt/slides/_rels/slide${k}.xml.rels`, data: slideRels },
      { name: `ppt/notesSlides/notesSlide${k}.xml`, data: notesXml },
      { name: `ppt/notesSlides/_rels/notesSlide${k}.xml.rels`, data: notesRels },
    );
    ct += `<Override PartName="/ppt/slides/slide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide${k}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`;
    prs += `<p:sldId id="${255 + k}" r:id="rId${k + 2}"/>`;
    prels += `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/slide${k}.xml"/>`;
  });

  files.unshift(
    { name: '[Content_Types].xml', data: `${XH}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${OFFICE_OOXML_PARTS.contentTypeOverrides}${ct}</Types>` },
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
    { name: 'ppt/theme/theme1.xml', data: DEFAULT_THEME },
    { name: 'ppt/theme/theme2.xml', data: DEFAULT_THEME },
  );

  return zip(files);
}

// 按数据内容哈希在可写缓存目录生成（或复用）真实磁盘 .pptx 文件，供 readPack / previewScene / PowerPoint COM 直接读取
function ensureLucidePackFile(cacheRoot) {
  if (!cacheRoot) return '';
  const { data, hash } = loadLucideData();
  if (!Array.isArray(data.icons) || !data.icons.length) return '';
  const dir = path.join(cacheRoot, 'ppt-lucide-icons');
  const fileName = `lucide-icons-${hash}.pptx`;
  const target = path.join(dir, fileName);
  if (fs.existsSync(target) && fs.statSync(target).size > 0) return target;
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, buildLucidePackBuffer(data));
    try {
      fs.renameSync(tmpFile, target);
    } catch {
      // 并发进程可能刚写完同名文件
      if (!fs.existsSync(target)) throw new Error('无法写入内置现代图标缓存包');
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    throw err;
  }
  // 顺手清理旧哈希版本的缓存包
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name !== fileName && /^lucide-icons-[0-9a-f]+\.pptx$/i.test(name)) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* 可能被 PowerPoint 占用，忽略 */ }
      }
    }
  } catch { /* ignore */ }
  return target;
}

module.exports = {
  DATA_FILE,
  LUCIDE_CATEGORY,
  LUCIDE_SOURCE_LABEL,
  loadLucideData,
  loadLucideMeta,
  parseNormalizedPathToOoxml,
  buildLucidePackBuffer,
  ensureLucidePackFile,
};
