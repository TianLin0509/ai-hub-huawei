'use strict';
// 工具结果里的图片：读图、浏览器截图、生图的结果在三类驱动里形状不同——
//   Claude tool_result：{type:'image', source:{type:'base64', media_type, data}} 或 source.type='url'
//   ACP / MCP：{type:'image', mimeType, data, uri}，ACP 工具内容再包一层 {type:'content', content:{…}}
//   Codex：imageView {path}、imageGeneration {savedPath|saved_path|path, result(base64)}
// 这里统一认出来：卡片只拿「有几张、什么格式、本地路径」，base64 正文不进实时快照，也不再被当成文字塞进 <pre>。
const path = require('node:path');
const MAX_IMAGES = 8;
const MAX_DEPTH = 6;
// 与点开预览一致只认位图：svg 是可带脚本的文档，不当图片显示。
const IMAGE_MIME = /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i;
const EXT_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif' };

const mimeOf = file => EXT_MIME[path.extname(String(file || '')).toLowerCase()] || null;
// 网络共享路径（\\server\share、//server/share）和带主机名的 file URL 不自动加载：
// 浏览器去取这种地址会向对方主机发起 SMB 连接并带上 Windows 登录凭据。
const isNetworkPath = file => typeof file === 'string' && /^(\\\\|\/\/)/.test(file);
// 只认位图扩展名（不含 svg）：缩略图和点开放大都只给真正的图片文件，不把任意路径交给系统去打开。
const RASTER_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif']);
const isImageFileName = name => {
  try { return RASTER_EXT.has(path.extname(decodeURIComponent(String(name || '').split(/[?#]/)[0])).toLowerCase()); }
  catch { return false; }
};
// 文件头魔数：扩展名对了内容也得真是图片。返回 mime 或 null。
function sniffImage(head) {
  const b = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  const at = (offset, bytes) => bytes.every((v, i) => b[offset + i] === v);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (b.slice(0, 6).toString('latin1') === 'GIF87a' || b.slice(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (at(0, [0x42, 0x4d])) return 'image/bmp';
  if (b.slice(4, 12).toString('latin1') === 'ftypavif' || b.slice(4, 12).toString('latin1') === 'ftypavis') return 'image/avif';
  return null;
}
// 本地图片要先确认真在本机：映射的网络盘、指向共享的目录联接或符号链接，字面上像本地路径，实际在别的机器上。
// 不用 realpath：Windows 上它会先打开目标，映射盘或联接可能在被拒之前就已经连网并卡住界面。做法改为——
//   1. 盘符必须是本机固定磁盘：异步问一次系统的盘符类型（DriveInfo.DriveType，即 GetDriveType，不打开任何文件），缓存 10 分钟；
//   2. 从盘根逐级 lstat（不跟随链接），路径上任何一级是目录联接或符号链接就拒绝，最后一级必须是普通文件；
//   3. 读文件头 16 字节核对是真图片。
// 全程异步，只在卡片渲染之后或点开时做，渲染线程里没有任何同步文件操作。
const DRIVE_TTL_MS = 10 * 60 * 1000;
let driveProbe = null;
function localFixedDrives({ run = require('node:child_process').execFile, now = Date.now() } = {}) {
  if (driveProbe && now - driveProbe.at < DRIVE_TTL_MS) return driveProbe.promise;
  // 先登记再发起问询：问询同步抛错时 catch 里清掉的是这一条，不会在之后又被写回、把失败缓存 10 分钟。
  const entry = { at: now, promise: null };
  driveProbe = entry;
  const forget = () => { if (driveProbe === entry) driveProbe = null; };
  entry.promise = new Promise(resolve => {
    try {
      const child = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name.Substring(0,1) + '=' + $_.DriveType }"],
      { windowsHide: true, timeout: 15000 }, (error, stdout = '') => {
        const fixed = new Set(String(stdout || '').split(/\r?\n/).map(line => line.trim().match(/^([A-Za-z])=Fixed$/i)?.[1]?.toUpperCase()).filter(Boolean));
        // 出错或一个固定磁盘都没问到（本机至少有系统盘）都算没问到：不缓存，下次再问；这次按「都不是固定磁盘」处理。
        if (error || !fixed.size) forget();
        resolve(fixed);
      });
      // 问询不需要输入：立刻关掉 stdin，免得子进程等输入挂到超时。
      try { child?.stdin?.end(); } catch {}
    } catch { forget(); resolve(new Set()); }
  });
  return entry.promise;
}
// 返回 mime；不合格抛出原因。fsp / drives / platform 可注入，便于单测。
// read=true 时返回 { mime, dataUrl }：数据从核对用的同一个文件句柄读出（上限 maxBytes）。
async function checkLocalImage(file, { fsp = require('node:fs').promises, drives = localFixedDrives, platform = process.platform,
  read = false, maxBytes = 20 * 1024 * 1024 } = {}) {
  if (typeof file !== 'string' || !file || isNetworkPath(file) || !path.isAbsolute(file)) throw new Error('不是本机的图片文件路径');
  if (!isImageFileName(file)) throw new Error('不是图片文件');
  const full = path.resolve(file);
  if (platform === 'win32') {
    const letter = /^([A-Za-z]):[\\/]/.exec(full)?.[1]?.toUpperCase();
    if (!letter) throw new Error('不是本机的图片文件路径');
    const fixed = await drives();
    if (!fixed.has(letter)) throw new Error('图片不在本机固定磁盘上（网络盘、可移动盘不自动打开）');
  }
  const root = path.parse(full).root;
  const parts = full.slice(root.length).split(/[\\/]+/).filter(Boolean);
  // 逐级 lstat，不跟随链接；返回最后一级的 lstat 结果。
  const walk = async () => {
    let current = root, last = null;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      try { last = await fsp.lstat(current); } catch { throw new Error('图片文件不存在'); }
      if (last.isSymbolicLink()) throw new Error('图片路径经过目录联接或链接，不自动打开');
      if (i === parts.length - 1 && !last.isFile()) throw new Error('不是图片文件');
    }
    return last;
  };
  const before = await walk();
  let handle;
  try {
    handle = await fsp.open(full, 'r');
    // 打开之后再核对一遍：路径在核对和打开之间被换成链接，或打开的不是刚才核对的那个文件，都拒绝。
    const opened = await handle.stat();
    const after = await walk();
    const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
    if (!same(opened, before) || !same(opened, after)) throw new Error('图片文件在核对期间被替换，不打开');
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    const mime = sniffImage(head.subarray(0, bytesRead));
    if (!mime) throw new Error('文件内容不是图片');
    if (!read) return mime;
    // 预览只用这个已核对句柄读出的数据，之后不再按路径重读（路径可能事后被换成链接）。
    if (opened.size > maxBytes) throw new Error('图片过大（' + Math.round(opened.size / 1048576) + ' MB），不在卡片里预览');
    const data = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead: n } = await handle.read(data, offset, data.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    return { mime, dataUrl: 'data:' + mime + ';base64,' + data.subarray(0, offset).toString('base64') };
  } finally { if (handle) await handle.close().catch(() => {}); }
}
const fileFromUri = uri => {
  if (typeof uri !== 'string' || !/^file:/i.test(uri)) return null;
  try {
    const host = new URL(uri).host;
    if (host && host.toLowerCase() !== 'localhost') return null;
    const file = require('node:url').fileURLToPath(uri);
    return isNetworkPath(file) ? null : file;
  } catch { return null; }
};

// 一个节点若是图片，返回 {mimeType, data?, path?, url?}；否则 null。
function imageOf(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  if (node.type === 'image') {
    const source = node.source && typeof node.source === 'object' ? node.source : null;
    const mimeType = String(source?.media_type || node.mimeType || node.mime_type || node.media_type || '');
    const data = typeof source?.data === 'string' ? source.data : typeof node.data === 'string' ? node.data : null;
    const url = source?.type === 'url' && typeof source.url === 'string' ? source.url
      : typeof node.uri === 'string' ? node.uri : typeof node.url === 'string' ? node.url : null;
    const file = fileFromUri(url) || (typeof node.path === 'string' && !isNetworkPath(node.path) ? node.path : null);
    if (data && IMAGE_MIME.test(mimeType)) return { mimeType: mimeType.toLowerCase(), data };
    // 历史卡片读盘时已把图片数据剥掉（core/transcript-tool-compact.js），只剩类型：标记为「需按需读原图」。
    if (source?.type === 'base64' && data === '' && IMAGE_MIME.test(mimeType)) return { mimeType: mimeType.toLowerCase(), omitted: true };
    if (file) return { mimeType: mimeOf(file) || mimeType || 'image/*', path: file };
    if (url && /^https?:/i.test(url)) return { mimeType: mimeType || 'image/*', url };
    return null;
  }
  if (node.type === 'imageView' && typeof node.path === 'string' && !isNetworkPath(node.path)) return { mimeType: mimeOf(node.path) || 'image/*', path: node.path };
  if (node.type === 'imageGeneration') {
    const file = [node.savedPath, node.saved_path, node.path].find(v => typeof v === 'string' && v && !isNetworkPath(v));
    if (file) return { mimeType: mimeOf(file) || 'image/png', path: file };
    if (typeof node.result === 'string' && /^[A-Za-z0-9+/=\r\n]{64,}$/.test(node.result.slice(0, 256))) {
      return { mimeType: 'image/png', data: node.result };
    }
  }
  return null;
}

// 深度、数量都有上限：结果再大也只走有限步，不逐字扫描字符串。
function collectToolImages(...values) {
  const images = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (images.length >= MAX_IMAGES || depth > MAX_DEPTH || !node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const image = imageOf(node);
    if (image) { images.push(image); return; }
    if (Array.isArray(node)) { for (const child of node.slice(0, 64)) visit(child, depth + 1); return; }
    for (const key of ['content', 'result', 'output', 'contents', 'items', 'resource']) visit(node[key], depth + 1);
  };
  for (const value of values) visit(value, 0);
  return images;
}

// 实时快照用：只留元数据。base64 图片标 inline，界面用原有的「读完整工具来源」按需取一次。
function toolImageMeta(images) {
  return images.map((image, index) => ({ index, mimeType: image.mimeType,
    ...(image.path ? { path: image.path } : image.url ? { url: image.url } : { inline: true,
      bytes: Math.floor((image.data?.length || 0) * 3 / 4) }) }));
}

// 文字预览里用「[图片 N · 类型 · 大小]」代替 base64 正文。
function withoutImageData(value) {
  let count = 0;
  const seen = new Map();
  const strip = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH + 2) return node;
    if (seen.has(node)) return seen.get(node);
    const image = imageOf(node);
    if (image?.data) {
      const kb = Math.round(image.data.length * 3 / 4 / 1024);
      const label = `[图片 ${++count} · ${image.mimeType} · ${kb} KB]`;
      seen.set(node, label);
      return label;
    }
    const copy = Array.isArray(node) ? [] : {};
    seen.set(node, copy);
    for (const [key, child] of Object.entries(node)) copy[key] = strip(child, depth + 1);
    return copy;
  };
  const result = strip(value, 0);
  return count ? result : value;
}

const dataUrl = image => image?.data ? `data:${image.mimeType};base64,${image.data.replace(/\s+/g, '')}` : '';

module.exports = { MAX_IMAGES, collectToolImages, toolImageMeta, withoutImageData, dataUrl, imageOf, isNetworkPath,
  isImageFileName, sniffImage, checkLocalImage, localFixedDrives };
