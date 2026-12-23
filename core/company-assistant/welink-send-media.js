'use strict';
// WeLink 外发图片与文件的安全校验、来源登记与串行发送模块（2026-12-22）。
// 仅服务于 Hub 主进程「先审后发」流程（分身待确认、助理待审发送卡）与手机助理回传本人专用群；
// 与只读拉取模块 welink-media.js 职责分离，不改其任何接口。
//
// 安全红线：
//   1. 严格两类合法来源：
//      - 'user-picked'       ：用户在主进程 dialog.showOpenDialog 中亲手选中（渲染层不传裸路径直发）；
//      - 'session-generated' ：Agent 在本次会话启动后、在允许的工作目录内新生成/修改的常规文件（拒绝历史旧文件与符号链接越狱）。
//   2. 敏感凭据黑名单：任何来源命中凭据、私钥、令牌、环境密钥文件或敏感目录，一律拒绝。
//   3. 双重核验（入草稿时 + 点发送前）：入草稿记 size 与 sha256，真正调用 welink-cli 上传前重新 realpath、校验敏感名单、复算 sha256，
//      文件被删除或中途替换立刻中止发送。
//   4. 契合 welink-cli 1.0.20 真实限制：
//      - --text / --image / --file 严格互斥，必须按「文字 → 附件 1 → 附件 2…」串行发送；
//      - --image 仅支持 jpg / jpeg / png / gif / bmp，且校验文件头魔数与扩展名一致；
//      - 单文件 CLI 硬上限 200 MB；图片默认软阈值 20 MB（超限时提示一键改按文件发送；可按真实服务端校准上限）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const welink = require('./welink');

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const IMAGE_SOFT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_DRAFT = 5;
const IMAGE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const SESSION_MTIME_SKEW_MS = 5000;

const IMAGE_EXT_FORMAT = Object.freeze({
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.gif': 'gif',
  '.bmp': 'bmp',
});
const IMAGE_EXT_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
});
const CONVERTIBLE_IMAGE_EXTS = new Set(['.webp', '.svg', '.heic', '.heif', '.tif', '.tiff', '.ico', '.avif']);

const SENSITIVE_BASENAMES = new Set([
  '.credentials.json',
  'credentials.json',
  'auth.json',
  'welink-bot.bin',
  'tools-endpoint.json',
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'known_hosts',
  'authorized_keys',
]);
const SENSITIVE_BASENAME_RES = [
  /^\.env/i,
  /^credentials?\..*\.json$/i,
  /^(?:auth|token|secret|keychain|keystore)[._-].*\.(?:json|bin|txt|dat)$/i,
  /^welink[-_]?cred/i,
];
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk']);
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.claude', '.codex', '.welink', 'welink-home']);

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 1)} MB`;
}

function isSensitivePath(realPath) {
  const s = String(realPath || '').trim();
  if (!s) return true;
  const base = path.basename(s).toLowerCase();
  const ext = path.extname(base).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_EXTS.has(ext)) return true;
  if (SENSITIVE_BASENAME_RES.some(re => re.test(base))) return true;
  const segments = s.split(/[\\/]+/).map(seg => seg.toLowerCase()).filter(Boolean);
  // 目录段命中敏感目录名（忽略盘符本身）
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SENSITIVE_DIR_SEGMENTS.has(segments[i])) return true;
  }
  return false;
}

function isPathInsideDir(realFile, realDir) {
  if (!realFile || !realDir) return false;
  const a = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
  const b = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  const rel = path.relative(b, a);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 嗅探文件头前 12 字节判断真实图片格式（与 welink-cli 1.0.20 支持清单对齐：jpg/jpeg/png/gif/bmp）。
function sniffImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
      && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return 'gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  return null;
}

function readHeaderBytes(filePath, count = 16, fsModule = fs) {
  const fd = fsModule.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(count);
    const n = fsModule.readSync(fd, buf, 0, count, 0);
    return buf.subarray(0, n);
  } finally {
    fsModule.closeSync(fd);
  }
}

function sha256FileSync(filePath, fsModule = fs) {
  const hash = crypto.createHash('sha256');
  const fd = fsModule.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const n = fsModule.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fsModule.closeSync(fd);
  }
}

// 预览缩略图内存 LRU 缓存（绝不落盘进 welink-drafts.json / state.json，避免持久文件膨胀与主进程同步解析卡顿）。
const PREVIEW_CACHE_MAX = 32;
const previewCache = new Map();
function buildPreviewDataUrl(realPath, ext, size, fsModule = fs, cacheKey = '') {
  const mime = IMAGE_EXT_MIME[ext];
  if (!mime || size <= 0 || size > IMAGE_PREVIEW_MAX_BYTES) return '';
  if (cacheKey && previewCache.has(cacheKey)) {
    const hit = previewCache.get(cacheKey);
    previewCache.delete(cacheKey);
    previewCache.set(cacheKey, hit);
    return hit;
  }
  try {
    // 读取前按文件实时大小复查，防止旧登记文件被替换成超大文件后仍被整块读入内存生成 base64 预览。
    const st = fsModule.statSync(realPath);
    if (!st.isFile() || st.size <= 0 || st.size > IMAGE_PREVIEW_MAX_BYTES) return '';
    const raw = fsModule.readFileSync(realPath);
    const url = `data:${mime};base64,${raw.toString('base64')}`;
    if (cacheKey) {
      previewCache.set(cacheKey, url);
      if (previewCache.size > PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value);
    }
    return url;
  } catch {
    return '';
  }
}

function stripPreview(att) {
  if (!att || typeof att !== 'object') return att;
  if (!att.previewDataUrl) return att;
  const copy = { ...att };
  delete copy.previewDataUrl;
  return copy;
}

function sanitizeMediaError(raw, maxLen = 160) {
  let s = String(raw ?? '');
  if (!s.trim()) return '';
  // 1) 合并换行前先按整行脱敏独立请求头行（支持值里含 ] / ; / 空格等任意字符）。
  s = s.replace(/(^|\r?\n)([ \t]*)(Set-Cookie|Cookie|Proxy-Authorization|Authorization)\s*:\s*[^\r\n]+/gi, (_, lead, ws, h) => `${lead}${ws}${h}=[REDACTED]`);
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  // 2) 脱敏 JSON 数组（按引号字符串元素解析，不因值内 ] 提前截断）、JSON 引号串及行内请求头。
  s = s.replace(/["']?(Set-Cookie|Cookie|Proxy-Authorization|Authorization)["']?\s*:\s*\[(?:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]"']*)\s*,?)*\s*\]/gi, (_, h) => `"${h}":"[REDACTED]"`);
  s = s.replace(/["']?(Set-Cookie|Cookie|Proxy-Authorization|Authorization)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, (_, h) => `${h}=[REDACTED]`);
  s = s.replace(/\b(Set-Cookie|Cookie|Proxy-Authorization|Authorization)\s*[:=]\s*[^\r\n{}]+/gi, (_, h) => `${h}=[REDACTED]`);
  // 3) 再抹掉令牌、签名、长编码串，防止 CLI 原文中的敏感字段进审计日志或错误展示。
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  s = s.replace(/\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|x[-_]?auth[-_]?token|token|sign|signature|nonce|cookie|authorization|api[_-]?key|secret|password|sk)[=:\s"']+[^\s"',;}{]{4,}/gi, m => m.split(/[=:\s"']+/)[0] + '=[REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]');
  s = s.replace(/[A-Za-z0-9+/_=-]{48,}/g, '[REDACTED]');
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function originLabel(origin) {
  return origin === 'session-generated' ? '本次会话生成' : '本机选择';
}

// 校验并登记一个拟发送附件。
// options:
//   origin: 'user-picked' | 'session-generated'
//   kind: 'auto' | 'image' | 'file'
//   allowedDirs: string[]（origin === 'session-generated' 时必填）
//   sessionStartedAt: number（origin === 'session-generated' 时必填，毫秒时间戳；只放行本次会话生成/修改的文件）
//   imageSoftMaxBytes: number（默认 IMAGE_SOFT_MAX_BYTES = 20 MB）
//   imageHardMaxBytes: number（默认 MAX_UPLOAD_BYTES = 200 MB；如经服务端实测校准出更小硬上限可覆盖）
//   autoDowngradeLargeImage: boolean（手机助理自动回传场景下，大图/非白名单图直接改按文件发）
//   withPreview: boolean（是否生成缩略图 data URL，默认 true）
function inspectAttachment(rawPath, options = {}) {
  const {
    origin = 'user-picked',
    kind = 'auto',
    allowedDirs = [],
    excludedDirs = [],
    sessionStartedAt = 0,
    imageSoftMaxBytes = IMAGE_SOFT_MAX_BYTES,
    imageHardMaxBytes = MAX_UPLOAD_BYTES,
    autoDowngradeLargeImage = false,
    withPreview = true,
    fsModule = fs,
  } = options;

  if (!['user-picked', 'session-generated'].includes(origin)) {
    throw Object.assign(new Error('附件来源未授权，只能发送本机选中或本次会话生成的文件'), { code: 'WELINK_MEDIA_ORIGIN' });
  }
  const input = String(rawPath || '').trim();
  if (!input || /[\r\n\0]/.test(input)) {
    throw Object.assign(new Error('文件路径无效'), { code: 'WELINK_MEDIA_BAD_PATH' });
  }
  let realPath;
  try {
    realPath = fsModule.realpathSync(path.resolve(input));
  } catch {
    throw Object.assign(new Error(`找不到文件：${path.basename(input) || input}`), { code: 'WELINK_MEDIA_MISSING' });
  }
  if (isSensitivePath(realPath)) {
    throw Object.assign(new Error(`出于安全原因，禁止通过 WeLink 发送敏感凭据或私钥文件（${path.basename(realPath)}）`), { code: 'WELINK_MEDIA_SENSITIVE' });
  }
  let st;
  try {
    st = fsModule.statSync(realPath);
  } catch {
    throw Object.assign(new Error(`无法读取文件：${path.basename(realPath)}`), { code: 'WELINK_MEDIA_STAT' });
  }
  if (!st.isFile()) {
    throw Object.assign(new Error(`「${path.basename(realPath)}」不是普通文件，无法发送`), { code: 'WELINK_MEDIA_NOT_FILE' });
  }
  if (st.size <= 0) {
    throw Object.assign(new Error(`文件「${path.basename(realPath)}」是空的（0 字节），无法发送`), { code: 'WELINK_MEDIA_EMPTY' });
  }
  if (st.size > MAX_UPLOAD_BYTES) {
    throw Object.assign(
      new Error(`文件「${path.basename(realPath)}」大小 ${formatBytes(st.size)}，超过 WeLink 命令行上传上限（200 MB），请改用 WeLink 客户端直接发送`),
      { code: 'WELINK_MEDIA_TOO_LARGE' }
    );
  }

  if (origin === 'session-generated') {
    const resolvedExcluded = [];
    for (const d of Array.isArray(excludedDirs) ? excludedDirs : []) {
      if (!d) continue;
      try { resolvedExcluded.push(fsModule.realpathSync(path.resolve(String(d)))); }
      catch { resolvedExcluded.push(path.resolve(String(d))); }
    }
    if (resolvedExcluded.some(dir => isPathInsideDir(realPath, dir))) {
      throw Object.assign(
        new Error(`该路径属于助理内部数据目录，不允许作为会话产物自动附带（${path.basename(realPath)}）`),
        { code: 'WELINK_MEDIA_EXCLUDED_DIR' }
      );
    }
    const resolvedDirs = [];
    for (const d of Array.isArray(allowedDirs) ? allowedDirs : []) {
      if (!d) continue;
      try { resolvedDirs.push(fsModule.realpathSync(path.resolve(String(d)))); } catch { /* 跳过不存在目录 */ }
    }
    if (!resolvedDirs.length || !resolvedDirs.some(dir => isPathInsideDir(realPath, dir))) {
      throw Object.assign(
        new Error(`只能附带本次会话工作目录内生成的文件；如需发送本机其他位置的已有文件，请由用户在待审发送卡里点「添加图片/文件」手动选择（${path.basename(realPath)}）`),
        { code: 'WELINK_MEDIA_OUTSIDE_DIR' }
      );
    }
    const cutoff = Number(sessionStartedAt) > 0 ? Number(sessionStartedAt) - SESSION_MTIME_SKEW_MS : 0;
    const modifiedMs = Number(st.mtimeMs) || 0;
    if (!cutoff || modifiedMs < cutoff) {
      throw Object.assign(
        new Error(`文件「${path.basename(realPath)}」不是本次会话新生成的；出于安全原因，助理不能自动附带旧文件，请由用户在待审发送卡里手动添加`),
        { code: 'WELINK_MEDIA_NOT_SESSION_CREATED' }
      );
    }
  }

  const name = path.basename(realPath);
  const ext = path.extname(name).toLowerCase();
  const expectedFmt = IMAGE_EXT_FORMAT[ext] || null;
  const header = readHeaderBytes(realPath, 16, fsModule);
  const magicFmt = sniffImageMagic(header);
  const magicMatchesImage = Boolean(expectedFmt && magicFmt && expectedFmt === magicFmt);

  let resolvedKind = kind === 'image' || kind === 'file' ? kind : 'auto';
  let warning = '';
  let overImageSoftLimit = false;
  let convertibleToFile = false;

  // 伪装图片（扩展名是 jpg/jpeg/png/gif/bmp 但文件头魔数不匹配）：所有模式一律直接拒绝，不静默降级发送。
  if (expectedFmt && !magicMatchesImage) {
    throw Object.assign(
      new Error(`「${name}」的扩展名与文件内容不符（疑似伪装图片），已拒绝发送`),
      { code: 'WELINK_MEDIA_BAD_IMAGE_MAGIC' }
    );
  }

  if (resolvedKind === 'auto') {
    if (magicMatchesImage) {
      if (st.size > imageHardMaxBytes || (autoDowngradeLargeImage && st.size > imageSoftMaxBytes)) {
        resolvedKind = 'file';
        warning = `图片 ${formatBytes(st.size)} 超过图片建议上限（${formatBytes(Math.min(imageSoftMaxBytes, imageHardMaxBytes))}），已自动切换为按文件发送`;
      } else {
        resolvedKind = 'image';
      }
    } else {
      resolvedKind = 'file';
      if (CONVERTIBLE_IMAGE_EXTS.has(ext)) {
        warning = `WeLink 图片发送仅支持 jpg/png/gif/bmp，${ext.slice(1).toUpperCase()} 格式已按文件方式准备发送`;
      }
    }
  } else if (resolvedKind === 'image') {
    if (!expectedFmt) {
      if (CONVERTIBLE_IMAGE_EXTS.has(ext)) {
        if (autoDowngradeLargeImage) {
          resolvedKind = 'file';
          warning = `${ext.slice(1).toUpperCase()} 格式不支持按原图发，已改按文件发送`;
        } else {
          throw Object.assign(
            new Error(`WeLink 按图片发送仅支持 jpg/jpeg/png/gif/bmp，不支持 ${ext || '无扩展名'}，请改按文件发送`),
            { code: 'WELINK_MEDIA_BAD_IMAGE_EXT', suggestFile: true }
          );
        }
      } else {
        throw Object.assign(
          new Error(`「${name}」不是 WeLink 支持的图片格式（仅支持 jpg/jpeg/png/gif/bmp），请改按文件发送`),
          { code: 'WELINK_MEDIA_BAD_IMAGE_EXT', suggestFile: true }
        );
      }
    } else if (st.size > imageHardMaxBytes || (autoDowngradeLargeImage && st.size > imageSoftMaxBytes)) {
      if (autoDowngradeLargeImage) {
        resolvedKind = 'file';
        warning = `图片 ${formatBytes(st.size)} 超过图片建议上限（${formatBytes(Math.min(imageSoftMaxBytes, imageHardMaxBytes))}），已自动切换为按文件发送`;
      } else {
        throw Object.assign(
          new Error(`图片「${name}」大小 ${formatBytes(st.size)}，超过图片发送上限（${formatBytes(imageHardMaxBytes)}），请改按文件发送`),
          { code: 'WELINK_MEDIA_IMAGE_TOO_LARGE', suggestFile: true }
        );
      }
    }
  }

  if (resolvedKind === 'image' && st.size > imageSoftMaxBytes) {
    overImageSoftLimit = true;
    convertibleToFile = true;
    warning = `图片 ${formatBytes(st.size)} 超过 ${formatBytes(imageSoftMaxBytes)}，建议改按文件发送以免被服务端压缩或拒收`;
  }

  const sha256 = sha256FileSync(realPath, fsModule);
  const canSwitchToImage = magicMatchesImage && st.size <= imageHardMaxBytes;
  const cacheKey = `${realPath}|${sha256}`;
  const previewDataUrl = withPreview && magicMatchesImage ? buildPreviewDataUrl(realPath, ext, st.size, fsModule, cacheKey) : '';

  return {
    id: 'att_' + crypto.randomUUID(),
    path: realPath,
    name,
    ext,
    size: st.size,
    sizeText: formatBytes(st.size),
    sha256,
    kind: resolvedKind,
    origin,
    originLabel: originLabel(origin),
    canSwitchToImage,
    overImageSoftLimit,
    convertibleToFile: resolvedKind === 'image' ? true : convertibleToFile,
    warning,
    ...(previewDataUrl ? { previewDataUrl } : {}),
    previewTooLarge: magicMatchesImage && st.size > IMAGE_PREVIEW_MAX_BYTES,
    sent: false,
    messageId: '',
    error: '',
    createdAt: Date.now(),
  };
}

// 切换附件发送方式（图片 ↔ 文件）：绝不按 user-picked 重新登记；先用原路径+sha256 核验文件未被替换/劫持，再只改发送方式字段。
function toggleAttachmentKindValidated(att, nextKind, { imageSoftMaxBytes = IMAGE_SOFT_MAX_BYTES, imageHardMaxBytes = MAX_UPLOAD_BYTES, fsModule = fs } = {}) {
  if (!att || !att.path || !att.sha256) throw Object.assign(new Error('附件元数据不完整'), { code: 'WELINK_MEDIA_INVALID' });
  const want = nextKind === 'image' ? 'image' : nextKind === 'file' ? 'file' : (att.kind === 'image' ? 'file' : 'image');
  // 先校验原登记路径与 sha256 未变（按当前 kind='file' 避开切前模式报错，随后对 want==='image' 做格式复核）
  const verified = verifyBeforeSend({ ...att, kind: 'file' }, { imageHardMaxBytes, fsModule });
  const ext = path.extname(verified.realPath).toLowerCase();
  const expectedFmt = IMAGE_EXT_FORMAT[ext] || null;
  const magicFmt = sniffImageMagic(readHeaderBytes(verified.realPath, 16, fsModule));
  const magicMatchesImage = Boolean(expectedFmt && magicFmt && expectedFmt === magicFmt);
  if (want === 'image') {
    if (!expectedFmt) {
      throw Object.assign(new Error(`WeLink 按图片发送仅支持 jpg/jpeg/png/gif/bmp，不支持 ${ext || '无扩展名'}，请改按文件发送`), { code: 'WELINK_MEDIA_BAD_IMAGE_EXT', suggestFile: true });
    }
    if (!magicMatchesImage) {
      throw Object.assign(new Error(`「${att.name}」的扩展名与文件内容不符，不能按图片发送`), { code: 'WELINK_MEDIA_BAD_IMAGE_MAGIC' });
    }
    if (verified.size > imageHardMaxBytes) {
      throw Object.assign(new Error(`图片「${att.name}」大小 ${formatBytes(verified.size)}，超过图片发送上限（${formatBytes(imageHardMaxBytes)}），请改按文件发送`), { code: 'WELINK_MEDIA_IMAGE_TOO_LARGE', suggestFile: true });
    }
  }
  const overImageSoftLimit = want === 'image' && verified.size > imageSoftMaxBytes;
  const warning = overImageSoftLimit
    ? `图片 ${formatBytes(verified.size)} 超过 ${formatBytes(imageSoftMaxBytes)}，建议改按文件发送以免被服务端压缩或拒收`
    : (want === 'file' && CONVERTIBLE_IMAGE_EXTS.has(ext) ? `WeLink 图片发送仅支持 jpg/png/gif/bmp，${ext.slice(1).toUpperCase()} 格式已按文件方式准备发送` : '');
  return stripPreview({
    ...att,
    kind: want,
    canSwitchToImage: magicMatchesImage && verified.size <= imageHardMaxBytes,
    overImageSoftLimit,
    convertibleToFile: want === 'image' ? true : overImageSoftLimit,
    warning,
    error: '',
  });
}

// 真正发送前对单条附件做防篡改与有效性二次核验（同步核实文件未消失、未替换、仍非敏感文件）。
function verifyBeforeSend(att, { imageHardMaxBytes = MAX_UPLOAD_BYTES, fsModule = fs } = {}) {
  if (!att || !att.path || !att.sha256) {
    throw Object.assign(new Error('附件元数据不完整，已停止发送'), { code: 'WELINK_MEDIA_INVALID' });
  }
  if (!['image', 'file'].includes(att.kind)) {
    throw Object.assign(new Error(`未知附件发送类型：${att.kind}`), { code: 'WELINK_MEDIA_BAD_KIND' });
  }
  let realPath;
  try {
    realPath = fsModule.realpathSync(att.path);
  } catch {
    throw Object.assign(new Error(`文件「${att.name || path.basename(att.path)}」已被删除或移动，已停止发送，请重新添加`), { code: 'WELINK_MEDIA_MISSING' });
  }
  const sameReal = process.platform === 'win32'
    ? realPath.toLowerCase() === String(att.path).toLowerCase()
    : realPath === String(att.path);
  if (!sameReal) {
    throw Object.assign(new Error(`文件「${att.name}」路径指向已发生变化，已停止发送，请重新添加确认`), { code: 'WELINK_MEDIA_PATH_CHANGED' });
  }
  if (isSensitivePath(realPath)) {
    throw Object.assign(new Error(`禁止发送敏感凭据文件「${att.name}」`), { code: 'WELINK_MEDIA_SENSITIVE' });
  }
  let st;
  try { st = fsModule.statSync(realPath); } catch {
    throw Object.assign(new Error(`无法读取文件「${att.name}」，已停止发送`), { code: 'WELINK_MEDIA_STAT' });
  }
  if (!st.isFile() || st.size <= 0) {
    throw Object.assign(new Error(`文件「${att.name}」已失效或为空，已停止发送`), { code: 'WELINK_MEDIA_EMPTY' });
  }
  if (st.size > MAX_UPLOAD_BYTES) {
    throw Object.assign(new Error(`文件「${att.name}」超过 200 MB 上限，已停止发送`), { code: 'WELINK_MEDIA_TOO_LARGE' });
  }
  if (st.size !== Number(att.size)) {
    throw Object.assign(new Error(`文件「${att.name}」在预览后大小已变化，已停止发送，请重新添加后确认`), { code: 'WELINK_MEDIA_TAMPERED' });
  }
  const currentHash = sha256FileSync(realPath, fsModule);
  if (currentHash !== att.sha256) {
    throw Object.assign(new Error(`文件「${att.name}」在预览后内容已被修改，已停止发送，请重新添加后确认`), { code: 'WELINK_MEDIA_TAMPERED' });
  }
  if (att.kind === 'image') {
    const ext = path.extname(realPath).toLowerCase();
    const expectedFmt = IMAGE_EXT_FORMAT[ext];
    const magicFmt = sniffImageMagic(readHeaderBytes(realPath, 16, fsModule));
    if (!expectedFmt || !magicFmt || expectedFmt !== magicFmt) {
      throw Object.assign(new Error(`图片「${att.name}」格式校验不通过，请改按文件发送`), { code: 'WELINK_MEDIA_BAD_IMAGE_MAGIC' });
    }
    if (st.size > imageHardMaxBytes) {
      throw Object.assign(new Error(`图片「${att.name}」超过图片发送上限（${formatBytes(imageHardMaxBytes)}），请改按文件发送`), { code: 'WELINK_MEDIA_IMAGE_TOO_LARGE' });
    }
  }
  return { realPath, size: st.size, sha256: currentHash };
}

// 渲染层安全投影（保留展示与交互字段，不暴露本地路径；缩略图按需从内存 LRU 取，绝不落盘）。
function toClientAttachment(att, { includePreview = true, fsModule = fs } = {}) {
  if (!att || typeof att !== 'object') return null;
  let previewDataUrl = '';
  if (includePreview) {
    if (att.previewDataUrl) previewDataUrl = String(att.previewDataUrl);
    else if (att.path && att.sha256 && att.canSwitchToImage && Number(att.size) > 0 && Number(att.size) <= IMAGE_PREVIEW_MAX_BYTES) {
      const ext = String(att.ext || path.extname(att.path) || '').toLowerCase();
      previewDataUrl = buildPreviewDataUrl(att.path, ext, Number(att.size), fsModule, `${att.path}|${att.sha256}`);
    }
  }
  return {
    id: String(att.id || ''),
    name: String(att.name || ''),
    ext: String(att.ext || ''),
    size: Number(att.size) || 0,
    sizeText: att.sizeText || formatBytes(att.size || 0),
    kind: att.kind === 'image' ? 'image' : 'file',
    origin: att.origin === 'session-generated' ? 'session-generated' : 'user-picked',
    originLabel: att.originLabel || originLabel(att.origin),
    canSwitchToImage: !!att.canSwitchToImage,
    overImageSoftLimit: !!att.overImageSoftLimit,
    convertibleToFile: att.kind === 'image' || !!att.convertibleToFile,
    warning: String(att.warning || ''),
    previewDataUrl,
    previewTooLarge: !!att.previewTooLarge,
    sent: !!att.sent,
    messageId: String(att.messageId || ''),
    error: String(att.error || ''),
  };
}

function findReceiptMessageId(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4) return '';
  for (const k of ['msgId', 'msg_id', 'messageId', 'message_id']) {
    if (v[k] != null && String(v[k])) return String(v[k]);
  }
  for (const x of Object.values(v)) {
    const hit = findReceiptMessageId(x, depth + 1);
    if (hit) return hit;
  }
  return '';
}

function checkSendReceipt(result) {
  const stdout = String(result?.stdout || '');
  const stderr = String(result?.stderr || '');
  const receipt = welink.parseJsonBig(stdout);
  const exitBad = !result || typeof result.code !== 'number' || result.code !== 0;
  const emptyWithStderr = !stdout.trim() && !!stderr.trim();
  const failed = exitBad || emptyWithStderr || welink.hasBizError(receipt);
  if (failed) {
    const rawMsg = receipt?.error?.error_msg || receipt?.error?.message || receipt?.message || receipt?.resultContext || stderr || stdout || '发送命令失败';
    const friendly = welink.friendlyError(String(rawMsg));
    // 针对 CLI 媒体常见错误补白话说明，未命中白话映射的一律先脱敏（抹 Cookie/Authorization/令牌/签名/长串）再输出。
    let msg = (friendly && friendly !== String(rawMsg)) ? friendly : (sanitizeMediaError(rawMsg, 160) || '发送命令失败');
    let errCode = 'WELINK_SEND_FAILED';
    if (/File size exceeds maximum limit/i.test(rawMsg)) { msg = '文件超过 WeLink 命令行 200 MB 上传上限，请改用 WeLink 客户端发送'; errCode = 'WELINK_MEDIA_TOO_LARGE'; }
    else if (/File content does not match image format/i.test(rawMsg)) { msg = '图片文件内容与扩展名不符，WeLink 拒发；请改按文件发送'; errCode = 'WELINK_MEDIA_BAD_IMAGE_MAGIC'; }
    else if (/Unsupported image format/i.test(rawMsg)) { msg = 'WeLink 按图片发送不支持这种格式（仅支持 jpg/jpeg/png/gif/bmp），请改按文件发送'; errCode = 'WELINK_MEDIA_BAD_IMAGE_EXT'; }
    else if (/unknown flag.*--(?:image|file)/i.test(rawMsg)) { msg = '当前 welink-cli 版本不支持发图片或文件，请先升级到 1.0.20 及以上'; errCode = 'WELINK_MEDIA_CLI_UNSUPPORTED'; }
    else if (/not allow(?:ed)? to send messages? to self/i.test(rawMsg)) { msg = 'WeLink 不能私聊发给自己，请改发到只有你自己的群，或在电脑上直接打开文件'; errCode = 'WELINK_SEND_TO_SELF'; }
    throw Object.assign(new Error(sanitizeMediaError(msg, 200)), { code: errCode, raw: sanitizeMediaError(rawMsg, 200) });
  }
  return { receipt, messageId: findReceiptMessageId(receipt) };
}

// 严格版撤回回执校验（供助理待审卡与分身撤回共用）：拒收非 0/空退出码、空 stdout + 非空 stderr、顶层或嵌套业务错误码/success:false/error 对象。
function checkRecallReceipt(result) {
  const stdout = String(result?.stdout || '');
  const stderr = String(result?.stderr || '');
  const receipt = welink.parseJsonBig(stdout);
  const exitBad = !result || typeof result.code !== 'number' || result.code !== 0;
  const emptyWithStderr = !stdout.trim() && !!stderr.trim();
  const nonJsonWithError = !receipt && !!stderr.trim();
  const failed = exitBad || emptyWithStderr || nonJsonWithError || welink.hasBizError(receipt);
  if (failed) {
    const rawMsg = receipt?.error?.error_msg || receipt?.error?.message || receipt?.message || receipt?.resultContext || stderr || stdout || '可能已超过撤回时限';
    const friendly = welink.friendlyError(String(rawMsg));
    const reason = sanitizeMediaError((friendly && friendly !== String(rawMsg)) ? friendly : rawMsg, 100) || '可能已超过撤回时限';
    return { ok: false, reason, receipt };
  }
  return { ok: true, reason: '', receipt };
}

// 探测当前 welink-cli 是否支持 --image 与 --file（按路径与 mtime 缓存，不阻塞日常文字发送）。
const capabilityCache = new Map();
async function ensureMediaCliSupported({ cli = '', welinkRun, fsModule = fs } = {}) {
  let cacheKey = String(cli || '');
  if (cli) {
    try {
      const st = fsModule.statSync(cli);
      cacheKey = `${cli}|${st.mtimeMs}|${st.size}`;
    } catch { /* 用裸路径作键 */ }
  }
  if (cacheKey && capabilityCache.has(cacheKey)) {
    const cached = capabilityCache.get(cacheKey);
    if (!cached.supported) {
      throw Object.assign(new Error(cached.reason || '当前 welink-cli 版本不支持发图片或文件，请先升级到 1.0.20 及以上'), { code: 'WELINK_MEDIA_CLI_UNSUPPORTED' });
    }
    return cached;
  }
  const r = await welinkRun(['im', 'send-to-user', '--help'], { timeoutMs: 10000, priority: 'user' });
  const text = `${r?.stdout || ''}\n${r?.stderr || ''}`;
  const supported = /--image\b/.test(text) && /--file\b/.test(text);
  const entry = {
    supported,
    reason: supported ? '' : '当前 welink-cli 版本不支持发图片或文件，请先升级到 1.0.20 及以上',
    checkedAt: Date.now(),
  };
  if (cacheKey) {
    capabilityCache.set(cacheKey, entry);
    if (capabilityCache.size > 20) capabilityCache.delete(capabilityCache.keys().next().value);
  }
  if (!supported) {
    throw Object.assign(new Error(entry.reason), { code: 'WELINK_MEDIA_CLI_UNSUPPORTED' });
  }
  return entry;
}

// 按「文字（如有且未发）→ 附件 1 → 附件 2…」串行发送，支持部分失败续发（不重复发已成功部分）。
async function sendWelinkPackage({
  welinkRun,
  cli = '',
  target,
  text = '',
  textSent = false,
  textMessageId = '',
  attachments = [],
  priority = 'user',
  beforeRun = null,
  onStep = null,
  onProgress = null,
  imageHardMaxBytes = MAX_UPLOAD_BYTES,
  fsModule = fs,
  skipCapabilityCheck = false,
} = {}) {
  if (!target || !target.id) throw new Error('缺少发送目标');
  const targetId = String(target.id);
  const isGroup = !!target.group;
  const body = String(text || '');
  const list = Array.isArray(attachments) ? attachments.map(a => stripPreview({ ...a })) : [];
  const unsentAtts = list.filter(a => !a.sent);
  const needText = Boolean(body.trim()) && !textSent;

  if (!needText && !unsentAtts.length) {
    return {
      ok: true,
      textSent: Boolean(textSent),
      textMessageId: String(textMessageId || ''),
      attachments: list,
      messageIds: [textMessageId, ...list.map(a => a.messageId)].filter(Boolean),
    };
  }

  // 1. 若本次包含待发附件：先核对 CLI 能力，并一次性预检全部待发附件（避免发出文字后才发现第 2 个附件已被删/被改）。
  if (unsentAtts.length > 0) {
    if (!skipCapabilityCheck) {
      await ensureMediaCliSupported({ cli, welinkRun, fsModule });
    }
    for (const att of unsentAtts) {
      verifyBeforeSend(att, { imageHardMaxBytes, fsModule });
    }
  }

  let curTextSent = Boolean(textSent);
  let curTextMsgId = String(textMessageId || '');
  const totalSteps = (needText ? 1 : 0) + unsentAtts.length;
  let stepIndex = 0;
  const emitProgress = (phase) => {
    try {
      onProgress?.({
        phase,
        textSent: curTextSent,
        textMessageId: curTextMsgId,
        attachments: list.map(a => stripPreview({ ...a })),
        messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
      });
      return { ok: true, error: '' };
    } catch (e) {
      return { ok: false, error: sanitizeMediaError(e?.message || '进度落盘失败', 160) || '进度落盘失败' };
    }
  };

  try {
    if (needText) {
      stepIndex += 1;
      onStep?.({ phase: 'text', step: stepIndex, total: totalSteps, label: '正在发送文字…' });
      const args = isGroup
        ? ['im', 'send-to-group', '--group-id', targetId, '--text', body]
        : ['im', 'send-to-user', '--receiver', targetId, '--text', body];
      const opts = {
        ...(isGroup ? { sendGroup: targetId } : { sendUser: targetId }),
        timeoutMs: 30000,
        priority,
        ...(beforeRun ? { beforeRun: () => beforeRun({ phase: 'text', textSent: curTextSent, anySent: curTextSent || list.some(x => x.sent) }) } : {}),
      };
      const r = await welinkRun(args, opts);
      const { messageId } = checkSendReceipt(r);
      curTextSent = true;
      curTextMsgId = messageId;
      const progRes = emitProgress('text');
      if (!progRes.ok) {
        return {
          ok: false,
          partial: true,
          persistFailed: true,
          failedIndex: -1,
          error: `文字已发出，但保存进度失败（${progRes.error}），已立即停止后续发送；请先到 WeLink 核对已发内容，切勿整包重发`,
          textSent: curTextSent,
          textMessageId: curTextMsgId,
          attachments: list,
          messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
        };
      }
    }

    for (let i = 0; i < list.length; i += 1) {
      const att = list[i];
      if (att.sent) continue;
      stepIndex += 1;
      onStep?.({ phase: 'attachment', step: stepIndex, total: totalSteps, index: i, attachmentId: att.id, name: att.name, label: `正在上传附件 ${stepIndex}/${totalSteps}：${att.name}` });
      // 每发一个附件前再次核实文件未变，且在队列真正执行前（beforeRun）再次复核防排队期间替换
      const verified = verifyBeforeSend(att, { imageHardMaxBytes, fsModule });
      const flag = att.kind === 'image' ? '--image' : '--file';
      const args = isGroup
        ? ['im', 'send-to-group', '--group-id', targetId, flag, verified.realPath]
        : ['im', 'send-to-user', '--receiver', targetId, flag, verified.realPath];
      const opts = {
        ...(isGroup ? { sendGroup: targetId } : { sendUser: targetId }),
        sendMedia: { kind: att.kind, path: verified.realPath },
        timeoutMs: welink.mediaSendTimeoutMs(verified.size),
        priority,
        beforeRun: async () => {
          verifyBeforeSend(att, { imageHardMaxBytes, fsModule });
          if (beforeRun) await beforeRun({ phase: 'attachment', textSent: curTextSent, anySent: curTextSent || list.some(x => x.sent), attachmentId: att.id });
        },
      };
      try {
        const r = await welinkRun(args, opts);
        const { messageId } = checkSendReceipt(r);
        att.sent = true;
        att.messageId = messageId;
        att.error = '';
        const progRes = emitProgress('attachment');
        if (!progRes.ok) {
          return {
            ok: false,
            partial: true,
            persistFailed: true,
            failedIndex: i,
            error: `部分附件已发出，但保存进度失败（${progRes.error}），已立即停止后续发送；请先到 WeLink 核对已发内容，切勿整包重发`,
            textSent: curTextSent,
            textMessageId: curTextMsgId,
            attachments: list,
            messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
          };
        }
      } catch (err) {
        att.error = sanitizeMediaError(err?.message || '上传发送失败', 200);
        const anySucceeded = curTextSent || list.some(x => x.sent);
        return {
          ok: false,
          partial: anySucceeded,
          failedIndex: i,
          error: att.error,
          textSent: curTextSent,
          textMessageId: curTextMsgId,
          attachments: list,
          messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
        };
      }
    }

    return {
      ok: true,
      partial: false,
      textSent: curTextSent,
      textMessageId: curTextMsgId,
      attachments: list,
      messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
    };
  } catch (err) {
    const anySucceeded = curTextSent || list.some(x => x.sent);
    const cleanErr = sanitizeMediaError(err?.message || '发送中断', 200);
    if (!anySucceeded) {
      if (err && typeof err === 'object' && cleanErr && cleanErr !== err.message) err.message = cleanErr;
      throw err;
    }
    return {
      ok: false,
      partial: true,
      failedIndex: -1,
      error: cleanErr,
      textSent: curTextSent,
      textMessageId: curTextMsgId,
      attachments: list,
      messageIds: [curTextMsgId, ...list.map(a => a.messageId)].filter(Boolean),
    };
  }
}

module.exports = {
  MAX_UPLOAD_BYTES,
  IMAGE_SOFT_MAX_BYTES,
  MAX_ATTACHMENTS_PER_DRAFT,
  IMAGE_PREVIEW_MAX_BYTES,
  IMAGE_EXT_FORMAT,
  IMAGE_EXT_MIME,
  CONVERTIBLE_IMAGE_EXTS,
  formatBytes,
  isSensitivePath,
  isPathInsideDir,
  sniffImageMagic,
  sha256FileSync,
  buildPreviewDataUrl,
  stripPreview,
  sanitizeMediaError,
  originLabel,
  inspectAttachment,
  toggleAttachmentKindValidated,
  verifyBeforeSend,
  toClientAttachment,
  findReceiptMessageId,
  checkSendReceipt,
  checkRecallReceipt,
  ensureMediaCliSupported,
  sendWelinkPackage,
  _clearCapabilityCache: () => capabilityCache.clear(),
  _clearPreviewCache: () => previewCache.clear(),
};
