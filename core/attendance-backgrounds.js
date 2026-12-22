'use strict';
// 考勤日历背景（2026-12-22）：默认「湖湾暮色」随包；其余按需从公司内源下载，选哪张才下哪张，下好后离线可用。
// 目录 attendance-backgrounds-catalog.json 随程序走，写死每个包的字节数和 SHA-256；包只是数据（一张 webp），写到
// <数据目录>/attendance-backgrounds/<id>-<版本>.webp。下载失败、取消都不影响正在用的背景。
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { downloadWithFallback } = require('./app-update/downloader');
const { onlyFailReason } = require('./app-update/bundled-catalog');
const CATALOG = require('./attendance-backgrounds-catalog.json');

const DEFAULT_ID = 'bay-dusk';
const MAX_IMAGE_BYTES = 512 * 1024;
const known = new Set(CATALOG.items.map(x => x.id));
// 设置里存的值：none（不要背景）或目录里的一张；认不出的（没存过、旧值）一律用默认。
const normalizeId = v => (v === 'none' || known.has(v) ? v : DEFAULT_ID);

function decodePack(raw, item) {
  const m = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw?.image || '');
  const buf = m ? Buffer.from(m[1], 'base64') : null;
  if (raw?.schema !== 1 || raw.id !== item.id || !buf || buf.length !== item.imageBytes || buf.length > MAX_IMAGE_BYTES || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') throw new Error('背景包内容不对，请稍后重试');
  return buf;
}

function createBackgroundStore({ dataDir, fetchImpl, download = downloadWithFallback, sources = [], catalog = CATALOG, emit = () => {} }) {
  const root = path.join(dataDir, 'attendance-backgrounds');
  const byId = new Map(catalog.items.map(x => [x.id, x]));
  const fileOf = item => path.join(root, `${item.id}-${catalog.version}.webp`);
  let busy = null;   // { id, ac, promise }
  const srcOf = item => {
    if (item.bundled) return `assets/attendance-backgrounds/${item.id}.webp`;
    // 大小和目录对不上（被截断、写坏）就当没下载，再点会重新下。
    try { return fs.statSync(fileOf(item)).size === item.imageBytes ? pathToFileURL(fileOf(item)).href : ''; } catch { return ''; }
  };
  const list = () => catalog.items.map(x => ({ id: x.id, name: x.name, thumb: `assets/attendance-backgrounds/thumbs/${x.id}.webp`, src: srcOf(x), bytes: x.bytes || 0 }));

  async function fetchOne(item, ac) {
    const pack = path.join(root, 'downloads', item.file), temp = fileOf(item) + '.tmp';
    try {
      fs.mkdirSync(path.dirname(pack), { recursive: true });
      const r = await download({ sources, version: catalog.version, openx: { release: `attendance-bg-${catalog.version}` },
        expect: { file: item.file, bytes: item.bytes, sha256: item.sha256 }, dest: pack, fetchImpl, signal: ac.signal,
        onProgress: p => emit({ id: item.id, received: p.received, total: p.total || item.bytes }) });
      if (ac.signal.aborted || r?.cancelled) return { ok: false, cancelled: true };
      if (!r?.ok) return { ok: false, error: onlyFailReason(r) || '请检查公司网络后重试' };
      fs.writeFileSync(temp, decodePack(JSON.parse(fs.readFileSync(pack, 'utf8')), item));
      fs.renameSync(temp, fileOf(item));
      return { ok: true, src: srcOf(item) };
    } catch (error) {
      if (ac.signal.aborted) return { ok: false, cancelled: true };
      return { ok: false, error: ['ENOSPC', 'EPERM', 'EACCES'].includes(error.code) ? '写不进本机数据目录，请检查磁盘空间和权限' : error.message };
    } finally { for (const f of [pack, temp]) try { fs.rmSync(f, { force: true }); } catch { /* 下次覆盖 */ } }
  }
  // 同一时间只下一张：点了另一张就取消前一张（以最后一次点的为准）。
  async function get(id) {
    const item = byId.get(id);
    if (!item) return { ok: false, error: '没有这张背景' };
    const src = srcOf(item);
    if (src) { cancel(); return { ok: true, src }; }
    if (busy?.id === id && !busy.ac.signal.aborted) return busy.promise;
    cancel();
    const ac = new AbortController(), job = { id, ac };
    busy = job;
    job.promise = fetchOne(item, ac).finally(() => { if (busy === job) busy = null; });
    return job.promise;
  }
  function cancel() { if (busy) busy.ac.abort(); return { ok: true }; }
  return { list, get, cancel };
}

module.exports = { DEFAULT_ID, CATALOG, normalizeId, createBackgroundStore };
