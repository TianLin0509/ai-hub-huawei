'use strict';
// 手动更新包只有带签名的清单和完整更新载荷；所有大文件读写均走流。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { verifyManifest } = require('./manifest-signing');
const { validateManifest, compareVersions, sameRuntime } = require('./manifest');
const MAGIC = Buffer.from('AIHUBUP1');
const MAX_MANIFEST = 1024 * 1024, MAX_SIG = 4096;

async function readAt(handle, length, position) {
  const buf = Buffer.alloc(length);
  let n = 0;
  while (n < length) {
    const r = await handle.read(buf, n, length - n, position + n);
    if (!r.bytesRead) throw new Error('手动更新包被截断');
    n += r.bytesRead;
  }
  return buf;
}
async function hashStream(stream) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}
async function hasMagic(file) {
  let h;
  try { h = await fs.promises.open(file, 'r'); return (await readAt(h, 8, 0)).equals(MAGIC); }
  catch (_) { return false; }
  finally { await h?.close(); }
}

async function inspect(file, { publicKey } = {}) {
  const h = await fs.promises.open(file, 'r');
  try {
    const before = await h.stat();
    if (!before.isFile() || !(await readAt(h, 8, 0)).equals(MAGIC)) throw new Error('不是手动更新包');
    const n1 = (await readAt(h, 4, 8)).readUInt32BE();
    if (!n1 || n1 > MAX_MANIFEST) throw new Error('手动更新包清单长度无效');
    const raw = await readAt(h, n1, 12);
    const n2 = (await readAt(h, 4, 12 + n1)).readUInt32BE();
    if (!n2 || n2 > MAX_SIG) throw new Error('手动更新包签名长度无效');
    const sig = await readAt(h, n2, 16 + n1);
    if (!verifyManifest(raw, sig.toString('utf8'), publicKey)) throw new Error('手动更新包签名未通过');
    const manifest = validateManifest(raw.toString('utf8'));
    if (!manifest.incremental) throw new Error('手动更新包缺少完整更新载荷');
    const payloadOffset = 16 + n1 + n2, payloadLength = before.size - payloadOffset;
    if (payloadLength !== manifest.incremental.bytes) throw new Error('手动更新包载荷长度不符');
    const payloadSha256 = await hashStream(h.createReadStream({ start: payloadOffset, end: before.size - 1, autoClose: false }));
    if (payloadSha256 !== manifest.incremental.sha256) throw new Error('手动更新包载荷校验失败');
    const after = await h.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('手动更新包仍在变化');
    return { ok: true, version: manifest.version, signatureValid: true, payloadValid: true,
      manifest, payloadOffset, payloadLength, payloadSha256, path: path.resolve(file) };
  } finally { await h.close(); }
}

// 在扫描和安装前都检查；安装不信任上次扫描缓存。
function eligibility(info, { version, product, runtime }) {
  if (info.manifest.product !== product) return { ok: false, reason: '产品不匹配' };
  if (compareVersions(info.version, version) <= 0) return { ok: false, reason: '版本不比本机新' };
  return { ok: true, kind: sameRuntime(info.manifest.runtime, runtime) ? 'incremental' : 'full' };
}

async function pack({ manifestBuf, sigBuf, payloadPath, outPath, publicKey }) {
  const raw = Buffer.from(manifestBuf), sig = Buffer.from(sigBuf);
  if (!raw.length || raw.length > MAX_MANIFEST || !sig.length || sig.length > MAX_SIG) throw new Error('手动更新包头长度无效');
  if (!verifyManifest(raw, sig.toString('utf8'), publicKey)) throw new Error('手动更新包签名未通过');
  const m = validateManifest(raw.toString('utf8'));
  if (!m.incremental) throw new Error('清单没有完整更新包');
  const header = Buffer.alloc(16 + raw.length + sig.length);
  MAGIC.copy(header); header.writeUInt32BE(raw.length, 8); raw.copy(header, 12);
  header.writeUInt32BE(sig.length, 12 + raw.length); sig.copy(header, 16 + raw.length);
  const temp = outPath + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temp, header, { flag: 'wx' });
    await pipeline(fs.createReadStream(payloadPath), fs.createWriteStream(temp, { flags: 'a' }));
    const result = await inspect(temp, { publicKey });
    await fs.promises.rename(temp, outPath);
    return { ...result, path: path.resolve(outPath) };
  } finally { await fs.promises.rm(temp, { force: true }); }
}

// 下载目录里的文件可能在扫描后被替换。先重新验签，再拷贝、再校验独立暂存文件。
async function copyPayload(file, dest, options) {
  const info = await inspect(file, options);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  // 排他创建失败时，不清理调用方原有的文件。
  const output = await fs.promises.open(dest, 'wx');
  try {
    await pipeline(fs.createReadStream(file, { start: info.payloadOffset, end: info.payloadOffset + info.payloadLength - 1 }), output.createWriteStream());
    const stat = await fs.promises.stat(dest);
    if (stat.size !== info.payloadLength || await hashStream(fs.createReadStream(dest)) !== info.payloadSha256) throw new Error('拷贝后的更新载荷校验失败');
    return info;
  } catch (error) { await output.close(); await fs.promises.rm(dest, { force: true }); throw error; }
}

module.exports = { MAGIC, hasMagic, inspect, pack, copyPayload, eligibility };
