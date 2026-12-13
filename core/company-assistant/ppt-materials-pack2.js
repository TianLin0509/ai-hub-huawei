'use strict';
// 团队素材库·第二期（2026-12-13，可选）：和 PPT Doctor 共用同一个内源组件——项目 8214、版本 ppt-doctor-materials2-<版本>，
// 附件 component.json + component.zip（zip 里只有 team-materials.pptx、index.json、thumbs.zip 三个文件）。
// 客户端照模板库（ppt-templates.js）的写法：程序自带清单快照 → 统一取件只从内源 8214 下（release 限定在这一版、strict，
// 不会串到第一期同名的 component.zip）→ 解压后逐个文件核 sha256 → 全部就绪才整目录换上，中途失败旧包原样保留。
// 装在 <PPT 工作目录>/ppt-team-materials2/，和第一期的 ppt-team-materials/ 互不影响；最后写 installed.json（有它才算装好）。
// 素材的名称、分类、综合分从 pptx 每页备注里的 JSON 读（和第一期同一个读法，见 ppt-materials.js readPack）。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const tpl = require('./ppt-templates');

const POINT = 'ppt-materials2';
const DIR_NAME = 'ppt-team-materials2';
const PROJECT_ID = 8214;
const PACK_FILE = 'team-materials.pptx';
const FILES = ['team-materials.pptx', 'index.json', 'thumbs.zip'];
// 单包条数上限（组件规格：不超过 500 条）。清单里写的条数和解开后实际读到的条数都要查。
const MAX_ITEMS = 500;
// 清单取不到时界面显示的大概下载量（MB）。
const APPROX_MB = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const VER = /^\d+\.\d+\.\d+$/;
const SNAPSHOT_FILE = path.join(__dirname, 'ppt-materials2-manifest-snapshot.json');
// 内源 8214 上的版本名与附件名（PPT Doctor 的组件约定：每个版本里固定叫 component.zip，靠版本名区分）。
const releaseOf = version => `ppt-doctor-materials2-${version}`;
const openxFile = () => 'component.zip';

// 清单校验：种类（kind 仍是 materials，靠 pack=phase2 区分第一期）、版本、整包与三件套 sha256。
function validManifest(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.kind !== 'materials' || m.pack !== 'phase2' || !VER.test(String(m.version || ''))) {
    throw new Error('第二期素材清单格式不对（可能被网络拦截页替换）');
  }
  const ar = m.archive && typeof m.archive === 'object' ? m.archive : {};
  if (typeof ar.hash !== 'string' || !HEX64.test(ar.hash) || !Number.isSafeInteger(ar.size) || ar.size < 1 || ar.size > 200 * 1024 ** 2 || ar.name !== 'component.zip') {
    throw new Error('第二期素材清单缺少完整包校验值');
  }
  const files = m.files && typeof m.files === 'object' && !Array.isArray(m.files) ? m.files : null;
  const names = files ? Object.keys(files) : [];
  // 只认约定的三件套：多一个、少一个、名字不对都整份拒绝（也挡住了路径穿越）。
  if (names.length !== FILES.length || !FILES.every(n => Object.prototype.hasOwnProperty.call(files, n))) throw new Error('第二期素材清单的文件列表不对');
  for (const n of FILES) if (!files[n] || typeof files[n].hash !== 'string' || !HEX64.test(files[n].hash)) throw new Error(`第二期素材清单含非法哈希：${n}`);
  if (!Number.isSafeInteger(m.items) || m.items < 1 || m.items > MAX_ITEMS) throw new Error(`第二期素材清单的条数不对（应为 1–${MAX_ITEMS} 条）`);
  return m;
}

function bundledManifest(file = SNAPSHOT_FILE) {
  return validManifest(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
}

// 测试用下载源（只在内源不生效时用：单测注入或 AI_HUB_UPDATE_SOURCES 指向本机服务的界面测试）。
function testSources(deps = {}, env = process.env) {
  if (Array.isArray(deps.urls)) return deps.urls;
  let raw = String(env.AI_HUB_PPT_MATERIALS2_SOURCES || '').trim();
  if (!raw) return [];
  try { raw = raw.startsWith('[') ? JSON.parse(raw) : raw.split(','); } catch { return []; }
  return raw.map(s => String(s).trim()).filter(u => /^https?:\/\//i.test(u)).map(u => u.replace(/\/?$/, '/'));
}
const openxOn = (deps, env) => deps.openx !== false && require('../app-update/openx-source').active(env);

// 下载前先读一遍 8214 的 Pages 索引，确认这一版在上面，才交给统一取件。
// 为什么：统一取件的查找在 Pages 没命中时会走老接口，老接口把版本列表写进不分项目的全局缓存，
// 8214 的列表会顶掉主程序（7938）查更新用的那份、影响 10 分钟。这里保证只在 Pages 能直接命中时才去查找。
// 命中判断和统一取件的 Pages 快速路径（openx-source.js find / matchPackage）完全同一口径：版本名按 normVersion 区分大小写，
// 「<版本名>」或「<版本名> 后缀」都算；附件名不分大小写，且地址必须是内源域名下的合法 https（分片版看 .000）。
// 只要这里放行，统一取件就一定在 Pages 上命中，不会掉进老接口。
function hitOnPages(pages, version) {
  const openx = require('../app-update/openx-source');
  const want = openx.normVersion(releaseOf(version));
  const key = openxFile(version).toLowerCase();
  const same = r => { const n = openx.normVersion(r.version); return n === want || n.startsWith(want + ' '); };
  const okPkg = p => p && openx.safeUrl(p.url) && [key, key + '.000'].includes(String(p.originalFileName || '').toLowerCase());
  return pages.records.some(r => same(r) && (pages.details.get(String(r.id)) || []).some(okPkg));
}
async function ensureOnPages(fetch, version, env, signal) {
  const openx = require('../app-update/openx-source');
  const file = `第二期素材库 v${version}`;
  const base = openx.pagesUrlFor(PROJECT_ID, env);
  openx.clearDown();   // 和统一取件下载前一样：清掉上次失败的标记，真的再读一次
  const read = url => openx.loadPages({ fetchImpl: fetch, projectId: PROJECT_ID, env, ...(url ? { url } : {}) });
  let pages;
  try { pages = await read(); }
  catch (error) { if (signal?.aborted) throw new Error('已取消'); throw new Error('第二期素材库下载失败：' + openx.userReason(error && error.message, { file })); }
  // 没有这一版时，可能读到的是 10 分钟内的旧缓存（组件刚上内源、索引刚刷新）：只绕过 8214 这份索引的缓存再读一次，
  // 读到了再按原地址读一遍新的，让后面统一取件用的就是这份新索引。主程序那份索引和登录状态都不碰。
  if (!hitOnPages(pages, version) && base && !signal?.aborted) {
    try {
      const fresh = await read(base + (base.includes('?') ? '&' : '?') + '_=' + Date.now());
      if (hitOnPages(fresh, version)) pages = await read();
    } catch { /* 再读失败：按第一次读到的结果说原因 */ }
  }
  if (signal?.aborted) throw new Error('已取消');
  if (!hitOnPages(pages, version)) throw new Error('第二期素材库下载失败：' + openx.userReason('内源上没有这个文件', { file }));
}

// 内源生效时只用程序自带快照（发版时 scripts/refresh-bundled-manifests.js 刷新），不联网读清单。
const MAX_MANIFEST_BYTES = 1024 * 1024;
async function fetchManifest(fetch, deps = {}, env = process.env, signal = null) {
  if (openxOn(deps, env)) {
    try { return { base: null, manifest: bundledManifest(deps.snapshotFile) }; }
    catch (error) { throw new Error(error.code === 'ENOENT' ? '这个版本的 Hub 还没带上第二期素材库，升级 Hub 后再试' : error.message); }
  }
  const reasons = [];
  for (const base of testSources(deps, env)) {
    try {
      const timeout = AbortSignal.timeout(12000);
      const response = await fetch(new URL('component.json', base).href, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: 'no-store' });
      if (!response.ok) throw new Error(`清单 HTTP ${response.status}`);
      const body = await response.text();
      if (Buffer.byteLength(body) > MAX_MANIFEST_BYTES) throw new Error('第二期素材清单过大');
      return { base, manifest: validManifest(JSON.parse(body.replace(/^\uFEFF/, ''))) };
    } catch (error) { if (signal?.aborted) throw new Error('已取消'); reasons.push(require('../app-update/downloader').reasonOf(error)); }
  }
  throw new Error(`第二期素材清单暂时取不到：${reasons[reasons.length - 1] || '没有可用的下载源'}`);
}

// 读已装好的第二期：安装记录 + 素材包里的条目（备注 JSON 带 score/role 等）。记录坏了返回 { version:'' }，由 status 提示重新下载。
function readInstalled(dir) {
  const pack = path.join(dir, PACK_FILE);
  if (!fs.existsSync(path.join(dir, 'installed.json')) || !fs.existsSync(pack)) return null;
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(path.join(dir, 'installed.json'), 'utf8')); } catch { doc = null; }
  return { version: doc && typeof doc.version === 'string' && VER.test(doc.version) ? doc.version : '', count: Number(doc?.count) || 0, pack };
}

class PptMaterialsPack2 {
  // a：助理服务（取 PPT 工作目录）；deps：fetchImpl / download / extract / openx / urls / snapshotFile / swap / bus / env（测试注入）。
  constructor(a, deps = {}) {
    this.a = a; this.deps = deps; this.env = deps.env || process.env;
    this.state = { phase: 'idle' }; this.pending = null; this.abort = null;
  }
  bus(progress) { (this.deps.bus || require('../app-update/progress-bus')).emit(POINT, progress); }
  set(patch) { this.state = { ...this.state, ...patch }; }
  roots() {
    const wd = require('./ppt-work-dir');
    let current = '';
    try { current = wd.workDir(this.a); } catch { /* 工作目录不可用：只看旧目录 */ }
    return [...new Set([current, ...wd.previousWorkDirs(this.a)].filter(Boolean))];
  }
  // 已装好的目录：当前工作目录优先，换过工作目录时也去旧目录找。
  dir() { return this.roots().map(r => path.join(r, DIR_NAME)).find(d => fs.existsSync(path.join(d, 'installed.json')) && fs.existsSync(path.join(d, PACK_FILE))) || ''; }
  installed() { const d = this.dir(); return d ? readInstalled(d) : null; }
  // 并入素材列表用：已装好的素材包文件路径，没装返回空串。
  packFile() { return this.installed()?.pack || ''; }
  // 随包快照运行中不会变：读一次记住（素材列表每次刷新都会问状态）。
  manifestInfo() {
    if (this.info) return this.info;
    try { const m = bundledManifest(this.deps.snapshotFile); this.info = { latest: m.version, count: Number(m.items) || 0, sizeMb: Math.max(1, Math.round(m.archive.size / 1048576)) }; }
    catch { return { latest: null, count: 0, sizeMb: APPROX_MB }; }
    return this.info;
  }
  status() {
    let got = null;
    try { got = this.installed(); } catch { got = null; }
    const info = this.manifestInfo();
    const broken = Boolean(got && !got.version);
    let cmp = null;
    if (got && info.latest && !broken) { try { cmp = require('../app-update/manifest').compareVersions(info.latest, got.version) > 0; } catch { cmp = null; } }
    return { ok: true, installed: got ? { version: got.version, count: got.count } : null, ...info,
      update: Boolean(broken || cmp), broken, note: broken ? '第二期素材库的安装记录损坏，看不出是哪个版本，建议重新下载一次' : cmp ? `第二期素材库有新版 v${info.latest}` : '',
      busy: Boolean(this.pending), progress: { ...this.state } };
  }
  install() {
    if (!this.pending) this.pending = this.perform().finally(() => { this.pending = null; });
    return this.pending;
  }
  cancel() { this.abort?.abort(); return this.status(); }
  close() { this.abort?.abort(); }
  async perform() {
    const env = this.env, deps = this.deps;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const emit = patch => { this.set(patch); this.bus({ ...this.state }); };
    const fetch = require('./fetch-util').resolveFetch(deps.fetchImpl);
    let root, job;
    emit({ phase: 'connecting', message: '正在读取第二期素材清单…', error: null, received: 0, total: 0, percent: 0 });
    try {
      root = require('./ppt-work-dir').workDir(this.a, { writable: true });
      job = path.join(root, '.hub-materials2-' + crypto.randomUUID());
      // 上次进程被强杀留下的临时目录顺手清掉（同一时刻只装一份，pending 保证不会误删在用的）。
      for (const n of fs.readdirSync(root)) if (n.startsWith('.hub-materials2-')) await fsp.rm(path.join(root, n), { recursive: true, force: true }).catch(() => {});
      const { base, manifest } = await fetchManifest(fetch, deps, env, signal);
      if (openxOn(deps, env)) await ensureOnPages(fetch, manifest.version, env, signal);
      const ar = manifest.archive, version = manifest.version, mb = (ar.size / 1048576).toFixed(1);
      emit({ phase: 'downloading', message: `正在下载第二期素材库 v${version}（${mb} MB）…`, version, total: ar.size });
      await fsp.mkdir(job, { recursive: true });
      const downloader = require('../app-update/downloader');
      const bases = [base, ...testSources(deps, env).filter(u => u !== base)].filter(Boolean);
      const result = await (deps.download || downloader.downloadWithFallback)({ version,
        sources: bases.map(b => ({ id: new URL(b).host, name: downloader.friendlySourceName(b), url: new URL(ar.name, b).href })),
        // 只在内源 8214 的这一版里找 component.zip（strict：这一版没有就停，不去别的版本里找同名附件）。
        openx: deps.openx === false ? false : { release: releaseOf(version), projectId: PROJECT_ID, strict: true, env, ...(deps.openx || {}) },
        expect: { file: openxFile(version), bytes: ar.size, sha256: ar.hash },
        dest: path.join(job, 'component.zip'), fetchImpl: fetch, signal, ...(deps.resumeDelayMs != null ? { resumeDelayMs: deps.resumeDelayMs } : {}),
        onProgress: p => emit({ phase: 'downloading', received: p.received, total: p.total, speed: p.speed, etaSec: p.etaSec, sourceId: p.sourceId, sourceName: p.sourceName,
          percent: p.total ? Math.min(99, Math.floor(p.received / p.total * 100)) : 0 }) });
      if (!result.ok) {
        if (result.cancelled) throw new Error('已取消');
        const why = require('../app-update/bundled-catalog').onlyFailReason(result) || (result.attempts || []).map(a => `${a.name}：${a.reason}`).join('；') || '没有可用的下载源';
        throw new Error('第二期素材库下载失败：' + why);
      }
      if (signal.aborted) throw new Error('已取消');
      emit({ phase: 'verifying', message: '正在解压并逐个校验素材文件…' });
      const unpacked = path.join(job, DIR_NAME);
      await fsp.mkdir(unpacked);
      await (deps.extract || require('./ppt-doctor-install').extractZip)(path.join(job, 'component.zip'), unpacked);
      await tpl.verifyUnpacked(unpacked, manifest, signal);
      const count = require('./ppt-materials').readPack(path.join(unpacked, PACK_FILE)).length;
      if (!count) throw new Error('第二期素材库里没有读到素材，请重试');
      if (count > MAX_ITEMS || count !== manifest.items) throw new Error(`第二期素材库的条数不对（清单 ${manifest.items} 条，实际 ${count} 条），已拒绝，请重试`);
      fs.writeFileSync(path.join(unpacked, 'installed.json'), JSON.stringify({ version, count, archive_hash: ar.hash, installedAt: Date.now() }));
      if (signal.aborted) throw new Error('已取消');
      emit({ phase: 'installing', message: '正在换上第二期素材库…' });
      await tpl.swapIn(unpacked, path.join(root, DIR_NAME), { ...(deps.swap || {}), signal, onWait: () => emit({ message: '旧的第二期素材库正被占用，等它空闲（最多约 10 秒）…' }) });
      // 装好后让素材列表马上看得到（做页按名字取素材、ppt_materials 工具都不强制刷新缓存）。
      try { deps.onInstalled?.(); } catch { /* 刷新缓存失败不影响安装结果 */ }
      emit({ phase: 'done', message: `第二期素材库 v${version} 已就绪，共 ${count} 条`, percent: 100, count });
      return { ok: true, version, count };
    } catch (error) {
      const cancelled = signal.aborted || error.message === '已取消';
      // swapIn 的报错文字按模板库写的，这里换成素材库的说法。
      const text = String(error.message || '').replace(/模板库/g, '第二期素材库').replace(/PowerPoint 开着库里的模板/g, 'PowerPoint 开着第二期素材包').replace(/关掉这些模板/g, '关掉它');
      emit({ phase: cancelled ? 'cancelled' : 'error', error: cancelled ? null : text, message: cancelled ? '已取消下载' : text });
      throw new Error(cancelled ? '已取消下载第二期素材库' : text);
    } finally {
      // job 是本次新建的随机目录，只放本次下载与解压的文件。
      if (job) await fsp.rm(job, { recursive: true, force: true }).catch(() => {});
      this.abort = null;
    }
  }
}

module.exports = { PptMaterialsPack2, validManifest, bundledManifest, fetchManifest, readInstalled, releaseOf, openxFile, ensureOnPages, hitOnPages, MAX_ITEMS, SNAPSHOT_FILE, APPROX_MB, DIR_NAME, PACK_FILE, PROJECT_ID, POINT, FILES };
