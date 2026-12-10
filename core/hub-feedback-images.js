'use strict';
// 一键反馈附图（2026-12-10，Issue #927）：发送端、收件机、内源上传共用的校验与打包。
// 界面把截图压成 JPEG（长边 ≤1600、单张 ≤200 KB）后以 base64 交给主进程；这里只认 JPEG / PNG 的文件头，
// 其余一律丢弃，不信任界面给的类型和大小。
const crypto = require('node:crypto');

const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 200 * 1024;
// 收件机单次请求上限：正文 96 KB + 3 张图的 base64（膨胀 4/3）+ 字段余量。
const MAX_IMAGES_JSON_BYTES = MAX_IMAGES * Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4096;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sniffType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return '';
}

// 输入：[{ name?, data: base64 或 data:URL }]。输出：合格的前 3 张 { name, type, data(base64), bytes, sha }。
function normalizeImages(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  // 审查 P1-4：只看前 12 项，超长字符串先按长度拒掉再做正则，免得畸形请求白耗 CPU。
  for (const item of list.slice(0, 12)) {
    if (out.length >= MAX_IMAGES) break;
    if (!item || typeof item.data !== 'string' || item.data.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 128) continue;
    const raw = item.data.replace(/^data:image\/[a-z+]+;base64,/i, '').replace(/\s+/g, '');
    if (!raw || raw.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4 || !B64_RE.test(raw)) continue;
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
    const type = sniffType(buf);
    if (!type) continue;
    const ext = type === 'image/png' ? 'png' : 'jpg';
    out.push({ name: `截图${out.length + 1}.${ext}`, type, data: buf.toString('base64'), bytes: buf.length,
      sha: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) });
  }
  return out;
}

// 只留传输需要的字段（收件机、待发队列落盘用）。
const wireImages = images => images.map(({ name, type, data }) => ({ name, type, data }));

// CodeHub（GitLab 兼容）上传接口 /api/v4/projects/:id/uploads 要 multipart/form-data，这里手工拼，免得依赖 FormData 实现差异。
function buildMultipart(image, boundary = '----hubfb' + crypto.randomBytes(12).toString('hex')) {
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(image.name)}"\r\n`
    + `Content-Type: ${image.type}\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, Buffer.from(image.data, 'base64'), tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

// 上传接口回执里取可嵌入正文的 Markdown：优先 markdown 字段，其次 url；只认站内相对路径或 https。
function uploadMarkdown(json, name) {
  if (!json || typeof json !== 'object') return '';
  const md = typeof json.markdown === 'string' ? json.markdown.trim() : '';
  if (/^!\[[^\]\n]*\]\((\/[^)\s]+|https:\/\/[^)\s]+)\)$/.test(md)) return md;
  const url = typeof json.url === 'string' ? json.url.trim() : '';
  if (/^(\/[^\s)]+|https:\/\/[^\s)]+)$/.test(url)) return `![${name}](${url})`;
  return '';
}

// 正文末尾的附图段落。uploaded：已嵌入的 Markdown 行；privateCount：没能公开上传、改私下送维护人的张数。
function issueImagesSection(uploaded = [], privateCount = 0) {
  const lines = [];
  if (uploaded.length) lines.push('### 截图', '', ...uploaded);
  if (privateCount > 0) lines.push(...(lines.length ? [''] : []), `（另有 ${privateCount} 张截图没能上传到内源，已私下送给维护人，不公开）`);
  return lines.length ? '\n\n' + lines.join('\n') : '';
}

// 文字先于截图发出，这里只说去向、不预言结果（审查 P2-3）。
function sideNote(count) {
  if (!count) return '';
  return `\n\n（本条另附 ${count} 张截图，经公司内网另外送给维护人，送不到会自动补发）`;
}

module.exports = { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_IMAGES_JSON_BYTES, sniffType, normalizeImages, wireImages, buildMultipart, uploadMarkdown, issueImagesSection, sideNote };
