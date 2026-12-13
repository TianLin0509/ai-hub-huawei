#!/usr/bin/env node
'use strict';
// PPT 模板库打包（2026-12-12）：把模板库源目录打成 component.json + component.zip（发布物格式见 core/company-assistant/ppt-templates.js）。
// 源目录结构：index.json（templates[]：id、name、category、when_to_use、when_to_switch、argument_chain、keywords…）、
//   specs/<编号>.json（做页引擎页面说明）、templates/<编号>.pptx、cards/<编号>.json、previews/<编号>.png。
// 打包前硬检查：四样文件齐全、编号合法、页面说明是 JSON 对象、pptx 里不含图片（模板只用形状和占位文字）、
// 预览图不超过 1600×900 且单张不超过 200 KB。任一不过就不出包。
// zip 用固定时间戳，同一份源目录重复打包字节完全相同（sha256 不变），发布方可以照清单快照重建。
// 用法：node scripts/build-ppt-templates.js --src <模板库源目录> --out <输出目录> [--version 1.0.0] [--min-hub 5.6.322] [--snapshot]
//   --snapshot 同时把清单写进 core/company-assistant/ppt-templates-manifest-snapshot.json（随程序发布的清单快照）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const ID_RE = /^[A-Z][0-9]{2,3}$/;
const MAX_PREVIEW = { w: 1600, h: 900, bytes: 200 * 1024 };
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function arg(argv, name, fallback = '') {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}
// pptx 中央目录里的条目名（只读名字，不解压），用来查有没有 ppt/media/ 图片。
function zipNames(buf) {
  const names = [];
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('不是有效的 zip');
  let off = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录损坏');
    const nameLen = buf.readUInt16LE(off + 28), extra = buf.readUInt16LE(off + 30), comment = buf.readUInt16LE(off + 32);
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extra + comment;
  }
  return names;
}

function build({ src, version = '1.0.0', minHub = '' }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('版本号要三段式，如 1.0.0');
  if (minHub && !/^\d+\.\d+\.\d+$/.test(minHub)) throw new Error(`最低 Hub 版本格式不对：${minHub}（要三段式数字，如 5.6.322）`);
  const index = JSON.parse(fs.readFileSync(path.join(src, 'index.json'), 'utf8').replace(/^\uFEFF/, ''));
  const list = Array.isArray(index.templates) ? index.templates : [];
  if (!list.length) throw new Error('index.json 里没有模板');
  const problems = [], files = [], seen = new Set(), categories = {};
  const read = rel => { try { return fs.readFileSync(path.join(src, rel)); } catch { problems.push(`缺文件 ${rel}`); return null; } };
  for (const t of list) {
    const id = String(t.id || '');
    if (!ID_RE.test(id) || seen.has(id)) { problems.push(`编号不合法或重复：${id}`); continue; }
    seen.add(id);
    if (!t.name || !t.category || !t.when_to_use) problems.push(`${id} 缺名称、分类或适用场景`);
    categories[t.category] = (categories[t.category] || 0) + 1;
    const spec = read(`specs/${id}.json`), pptx = read(`templates/${id}.pptx`), card = read(`cards/${id}.json`), png = read(`previews/${id}.png`);
    if (spec) { try { const o = JSON.parse(spec.toString('utf8').replace(/^\uFEFF/, '')); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('不是对象'); } catch (e) { problems.push(`specs/${id}.json 不是有效的页面说明：${e.message}`); } }
    if (card) { try { JSON.parse(card.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { problems.push(`cards/${id}.json 不是有效 JSON：${e.message}`); } }
    if (pptx) { try { const media = zipNames(pptx).filter(n => /^ppt\/media\//i.test(n)); if (media.length) problems.push(`templates/${id}.pptx 含图片 ${media.length} 张（模板只用形状和占位文字）`); } catch (e) { problems.push(`templates/${id}.pptx 打不开：${e.message}`); } }
    if (png) {
      const s = pngSize(png);
      if (!s) problems.push(`previews/${id}.png 不是 PNG`);
      else if (s.w > MAX_PREVIEW.w || s.h > MAX_PREVIEW.h || png.length > MAX_PREVIEW.bytes) problems.push(`previews/${id}.png ${s.w}×${s.h}、${Math.round(png.length / 1024)} KB，超过 ${MAX_PREVIEW.w}×${MAX_PREVIEW.h} / ${MAX_PREVIEW.bytes / 1024} KB，请先压到 1280×720 左右`);
    }
    files.push([`specs/${id}.json`, spec], [`templates/${id}.pptx`, pptx], [`cards/${id}.json`, card], [`previews/${id}.png`, png]);
  }
  if (problems.length) throw new Error('模板库源目录没通过检查：\n- ' + problems.join('\n- '));
  const outIndex = { ...index, version, count: list.length };
  files.unshift(['index.json', Buffer.from(JSON.stringify(outIndex, null, 1) + '\n', 'utf8')]);
  files.sort((a, b) => (a[0] === 'index.json' ? -1 : b[0] === 'index.json' ? 1 : a[0] < b[0] ? -1 : 1));
  const archive = require(path.join(ROOT, 'core/company-assistant/ppt-make-engine')).zip(files.map(([name, data]) => ({ name, data })));
  const manifest = {
    kind: 'ppt-templates', version, schema: 1, ...(minHub ? { minHub } : {}), count: list.length, categories,
    files: Object.fromEntries(files.map(([rel, data]) => [rel, { hash: sha(data), size: data.length }])),
    archive: { name: 'component.zip', hash: sha(archive), size: archive.length },
  };
  require(path.join(ROOT, 'core/company-assistant/ppt-templates')).validManifest(manifest, { appVersion: minHub || '0.0.0' });
  return { manifest, archive };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const src = arg(argv, '--src'), out = arg(argv, '--out');
  if (!src || !out) { console.error('用法：node scripts/build-ppt-templates.js --src <模板库源目录> --out <输出目录> [--version 1.0.0] [--min-hub X.Y.Z] [--snapshot]'); process.exit(2); }
  try {
    const { manifest, archive } = build({ src: path.resolve(src), version: arg(argv, '--version', '1.0.0'), minHub: arg(argv, '--min-hub') });
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'component.zip'), archive);
    const text = JSON.stringify(manifest, null, 1) + '\n';
    fs.writeFileSync(path.join(out, 'component.json'), text, 'utf8');
    if (argv.includes('--snapshot')) fs.writeFileSync(path.join(ROOT, 'core/company-assistant/ppt-templates-manifest-snapshot.json'), text, 'utf8');
    console.log(`模板库 v${manifest.version}：${manifest.count} 个模板，${Object.keys(manifest.files).length} 个文件，包 ${(archive.length / 1048576).toFixed(2)} MB，sha256 ${manifest.archive.hash}`);
  } catch (error) { console.error(error.message); process.exit(1); }
}

module.exports = { build, zipNames, pngSize };
