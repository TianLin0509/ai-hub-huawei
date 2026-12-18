'use strict';
// PPT 素材（2026-11-10）：只读 PPT Doctor 的素材库，加上用户直接打开的「团队素材包」pptx。
// Doctor 素材库在 %LOCALAPPDATA%\pptx-finder\materials\<id>\（item.json + material.pptx + preview.png），
// Hub 只读不写；Doctor 的命令行联动协议没有素材接口，所以这里直接读它的目录。
// 素材包：一页一个原生形状，备注首行 "PPT Doctor Material v1"，下一段是 JSON {id,name,category}。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MARKER = 'PPT Doctor Material v1';
// 团队素材包（2026-11-11）：和 PPT Doctor 的「团队素材包」组件同一份发布物（component.json + component.zip，
// zip 里只有 team-materials.pptx）。Hub 自己下载后直接读，不需要先装 Doctor，也不需要 PowerPoint 导入。
const TEAM_PACK_FILE = 'team-materials.pptx';
// 下载只走公司内源（R29/R35）；内源不生效时（纯 Node 单测、测试注入）由调用方给地址，默认不提供外网源。
const TEAM_PACK_SOURCES = Object.freeze([]);
function packSources(deps = {}) {
  return deps.pptTeamPackUrls || TEAM_PACK_SOURCES;
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
// r59：边收边报进度（统一进度条要已下/总量/速度/来源）；没有回调或拿不到流时照旧一次读完。
async function readBody(response, onProgress, source, total) {
  if (!onProgress || !response.body || typeof response.body.getReader !== 'function') return Buffer.from(await response.arrayBuffer());
  const size = Number(total) || Number(response.headers.get('content-length')) || 0;
  const reader = response.body.getReader(), chunks = [];
  let received = 0, at = Date.now(), lastBytes = 0, speed = 0;
  const report = () => onProgress({ phase: 'downloading', received, total: size, speed, etaSec: speed > 0 && size ? Math.max(0, Math.round((size - received) / speed)) : null,
    sourceId: source.id, sourceName: source.name });
  report();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value)); received += value.length;
    const now = Date.now();
    if (now - at >= 250) { const inst = (received - lastBytes) / Math.max(0.001, (now - at) / 1000); speed = speed ? speed * 0.7 + inst * 0.3 : inst; at = now; lastBytes = received; report(); }
  }
  report();
  return Buffer.concat(chunks);
}
const hostOf = url => require('../app-update/downloader').friendlySourceName(url);
const newerVersion = (a, b) => { const x = String(a).split('.').map(Number), y = String(b || '0.0.0').split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
const hex64 = v => /^[0-9a-f]{64}$/.test(v || '');
const validTeamManifest = m => !!m && m.kind === 'materials' && /^\d+\.\d+\.\d+$/.test(m.version) && hex64(m.files?.[TEAM_PACK_FILE]?.hash) && hex64(m.archive?.hash);
// r60b：随程序发布的团队素材包清单快照（发版时 scripts/refresh-bundled-manifests.js 刷新）；读不到或格式不对返回 null。
function bundledTeamManifest() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'ppt-materials-manifest-snapshot.json'), 'utf8').replace(/^\uFEFF/, ''));
    return validTeamManifest(m) ? m : null;
  } catch { return null; }
}

// 依次试各下载源，取第一个给出有效清单的。
async function teamPackManifest(deps = {}) {
  // R29/R35：内源生效时只用程序自带的清单快照（发版时刷新），不去外网读清单；素材包只从内源下。
  if (deps.openx !== false && require('../app-update/openx-source').active((deps.openx && deps.openx.env) || process.env)) {
    const snap = deps.bundledTeamManifest !== undefined ? deps.bundledTeamManifest : bundledTeamManifest();
    if (!snap) throw new Error('程序自带的团队素材包清单缺失，请更新 Hub 后再试');
    return { base: packSources(deps)[0] || null, manifest: snap, bundled: true };
  }
  const fetch = require('./fetch-util').resolveFetch(deps.pptDownloadFetch);
  const { reasonOf } = require('../app-update/downloader');
  const reasons = [];
  let gateNote = '', found = null;
  for (const base of packSources(deps)) {
    try {
      const response = await fetch(new URL('component.json', base).href, { signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error(`清单 HTTP ${response.status}`);
      const manifest = JSON.parse((await response.text()).replace(/^\uFEFF/, ''));
      if (!validTeamManifest(manifest)) throw new Error('清单格式不对（可能被网络拦截页替换）');
      found = { base, manifest };
      break;
    } catch (error) { reasons.push(reasonOf(error)); if (error.blocked || error.passed) gateNote = error.message; }
  }
  if (found) return found;
  // 被公司网络确认页拦住的，直接说清楚，不拿最后一个源的原因顶替。
  if (gateNote) throw new Error(gateNote);
  throw new Error(`团队素材包暂时下载不了：${reasons[reasons.length - 1] || '没有可用的下载源'}。请检查网络后重试，或用「打开素材包…」打开同事发来的素材包文件`);
}
// 逐个源下载素材包文件，返回第一个 sha256 对得上的；都不行时说清原因。
async function teamPackArchive(fetch, manifest, bases, onProgress = null) {
  let mismatch = false, last = '';
  for (const base of bases) {
    try {
      const response = await fetch(new URL('component.zip', base).href, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) { last = `HTTP ${response.status}`; continue; }
      const archive = await readBody(response, onProgress, { id: hostOf(base), name: hostOf(base) }, manifest.archive.size);
      if (sha256(archive) === manifest.archive.hash) return archive;
      mismatch = true;
    } catch (error) { last = require('../app-update/downloader').reasonOf(error); }
  }
  if (mismatch) throw new Error('下载的团队素材包校验不一致（可能被网络改写），请重试');
  throw new Error(`团队素材包下载失败（${last}），请重试`);
}
// 团队素材包在公司内源上的文件名（发版同步时按这个名字上传）。找不到、连不上、校验不对都返回 null，不报错。
const openxPackFile = version => `pptutor-materials-${version}.zip`;
async function teamPackFromOpenx(fetch, manifest, opts = {}) {
  if (opts === false || !require('../app-update/openx-source').active((opts && opts.env) || process.env)) return null;
  const openxSource = require('../app-update/openx-source');
  const file = openxPackFile(manifest.version);
  let hit = null;
  try {
    openxSource.clearDown();
    hit = await openxSource.find({ ...opts, file, version: manifest.version, release: `ppt-materials-${manifest.version}`, fetchImpl: fetch });
    if (!hit) return null;
    const response = await fetch(hit.url, { signal: AbortSignal.timeout(180000), redirect: 'error' });
    if (response.status >= 300 && response.status < 400) throw new Error(`HTTP ${response.status}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const archive = await readBody(response, opts && opts.onProgress, { id: 'openx', name: '公司内源' }, manifest.archive.size);
    if (sha256(archive) === manifest.archive.hash) {
      try {
        require('../app-update/downloader').notifyOpenxDownloadSuccess({
          projectId: hit.projectId != null ? hit.projectId : null,
          releaseId: hit.releaseId != null ? hit.releaseId : null,
          releaseVersion: hit.releaseVersion || `ppt-materials-${manifest.version}`,
          packageId: hit.packageId != null ? hit.packageId : null,
          packageTag: hit.packageTag || '',
          urlSource: hit.urlSource != null ? hit.urlSource : null,
          projectName: hit.projectName || '',
          file,
          version: manifest.version || '',
        });
      } catch (_) {}
      return archive;
    }
  } catch (_) { /* 内源不可用：调用方报原因 */ }
  if (hit) openxSource.markBad(file);
  return null;
}
const MAX_ITEMS = 2000;
const LIST_MAX = MAX_ITEMS + 200; // 用户素材 2000 条上限之外，另给内置图标留位
const MAX_PACKS = 20;
const CACHE_MS = 5000;
const hashId = text => crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// 把磁盘素材包文件名整理成可读名称：去掉 .pptx、时间戳后缀与旧版 base36 随机后缀（如 -mxclmw8n），绝不误伤普通英文文件名。
function friendlyPackName(filePath, { isExtracted = false } = {}) {
  const rawBase = path.basename(String(filePath || ''), path.extname(String(filePath || '')));
  let importedAt = 0;
  let name = rawBase;
  const stampM = name.match(/^(.*)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(?:-\d+)?$/);
  if (stampM && stampM[1].trim()) {
    name = stampM[1].trim();
    const dt = new Date(Number(stampM[2]), Number(stampM[3]) - 1, Number(stampM[4]), Number(stampM[5]), Number(stampM[6]));
    if (!Number.isNaN(dt.getTime())) importedAt = dt.getTime();
  } else {
    const legacyRe = isExtracted
      ? /^(.*)-[a-z0-9]{7,9}$/i
      : /^(.*)-(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[k-z][a-z0-9]{7}$/i;
    const legacyM = name.match(legacyRe);
    if (legacyM && legacyM[1].trim()) name = legacyM[1].trim();
  }
  name = name.replace(/^图片素材-(\d+)张$/, '图片素材（$1张）');
  if (!importedAt && filePath) {
    try { importedAt = Math.round(fs.statSync(filePath).mtimeMs) || 0; } catch { /* 文件可能已被移除 */ }
  }
  return { displayName: name || rawBase || '素材包', importedAt, isExtracted: Boolean(isExtracted) };
}

function doctorDataDir(env = process.env) {
  if (env.PPTX_FINDER_DATA_DIR) return env.PPTX_FINDER_DATA_DIR;
  return path.join(env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local'), 'pptx-finder');
}

// Doctor 素材库：每个子目录一条；Doctor 的回收站（.trash）和半成品（没有 material.pptx）跳过。
function readDoctorLibrary(dir) {
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const items = [];
  for (const entry of names) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || items.length >= MAX_ITEMS) continue;
    const folder = path.join(dir, entry.name), pptx = path.join(folder, 'material.pptx');
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(folder, 'item.json'), 'utf8').replace(/^\uFEFF/, '')); }
    catch { continue; }
    if (!fs.existsSync(pptx)) continue;
    const preview = path.join(folder, 'preview.png');
    items.push({ id: 'd:' + clean(meta.id || entry.name, 64), name: clean(meta.name, 120) || '未命名素材', category: clean(meta.category, 80) || '未分类',
      created: Number(meta.created) || 0, source: 'doctor', pptx, page: 1, ...(fs.existsSync(preview) ? { preview } : {}) });
  }
  return items;
}

// 第二期素材（2026-12-13）备注 JSON 多带综合分 score（0–100）、档 grade、用途 role、来源 origin；没有、类型不对或写坏的字段都按缺失处理。
function scoreFields(meta) {
  const out = {};
  const s = typeof meta.score === 'number' ? meta.score : typeof meta.score === 'string' && meta.score.trim() ? Number(meta.score) : NaN;
  if (Number.isFinite(s) && s >= 0 && s <= 100) out.score = Math.round(s * 10) / 10;
  if (typeof meta.grade === 'string' && /^[SABC]$/.test(meta.grade)) out.grade = meta.grade;
  const role = typeof meta.role === 'string' ? clean(meta.role, 20) : '', origin = typeof meta.origin === 'string' ? clean(meta.origin, 20) : '';
  if (role) out.role = role;
  if (origin) out.origin = origin;
  return out;
}
// 列表排序（2026-12-13）：按综合分稳定降序；没有分数的当 0，所以全都没有分数时顺序和原来逐条一致。
const byScore = list => list.map((it, i) => [it, i]).sort((a, b) => ((b[0].score || 0) - (a[0].score || 0)) || (a[1] - b[1])).map(x => x[0]);

// 素材包：按备注里的标记逐页取名称、分类与去重指纹；没标记的页不算素材。
function readPack(file, { withFingerprint = false } = {}) {
  const { openZip, readEntry, parseXml } = require('./ppt-slide-preview');
  const extract = withFingerprint ? require('./ppt-material-extract') : null;
  const zip = openZip(file);
  const text = name => { const buf = readEntry(zip, name); return buf ? buf.toString('utf8') : ''; };
  const rels = part => {
    const relsPart = part.replace(/([^/]+)$/, '_rels/$1.rels');
    const map = new Map();
    for (const m of text(relsPart).matchAll(/<Relationship\b[^>]*>/g)) {
      const id = (m[0].match(/\bId="([^"]+)"/) || [])[1], target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1], type = (m[0].match(/\bType="([^"]+)"/) || [])[1] || '';
      if (id && target) map.set(id, { target: path.posix.normalize(path.posix.join(path.posix.dirname(part), target)), type });
    }
    return map;
  };
  const presRels = rels('ppt/presentation.xml');
  const ids = [...text('ppt/presentation.xml').matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)].map(m => m[1]);
  const fileKey = hashId(path.resolve(file).toLowerCase());
  const items = [];
  ids.forEach((rid, index) => {
    if (items.length >= MAX_ITEMS) return;
    const slide = presRels.get(rid)?.target;
    if (!slide) return;
    const notes = [...rels(slide).values()].find(r => /notesSlide$/.test(r.type))?.target;
    if (!notes) return;
    const tree = parseXml(text(notes));
    const paras = [];
    (function walk(node) {
      for (const child of node.children || []) {
        if (/(^|:)p$/.test(child.name)) { let s = ''; (function runs(n) { for (const c of n.children || []) { if (/(^|:)t$/.test(c.name)) s += c.text || ''; else runs(c); } })(child); paras.push(s); }
        else walk(child);
      }
    })(tree);
    // 备注里还可能有页码占位符：找到标记后取其后的第一段 JSON。
    const body = paras.join('\n'), at = body.indexOf(MARKER);
    if (at < 0) return;
    const rest = body.slice(at + MARKER.length), open = rest.indexOf('{'), close = rest.lastIndexOf('}');
    let meta;
    try { meta = JSON.parse(rest.slice(open, close + 1)); } catch { return; }
    let fp = clean(meta.fp, 32);
    if (!fp && extract) {
      try { fp = extract.computeSlideFingerprint(zip, slide); } catch { fp = ''; }
    }
    const keywords = Array.isArray(meta.keywords)
      ? meta.keywords.map(k => clean(k, 32)).filter(Boolean).slice(0, 12)
      : [];
    const metaId = clean(meta.id, 64);
    items.push({ id: `p:${fileKey}:${index + 1}`, name: clean(meta.name, 120) || '未命名素材', category: clean(meta.category, 80) || '未分类',
      created: 0, source: 'pack', pptx: path.resolve(file), page: index + 1, ...(fp ? { fp } : {}), ...(metaId ? { metaId } : {}), ...(keywords.length ? { keywords } : {}), ...(meta.mono ? { mono: true } : {}), ...scoreFields(meta) });
  });
  return items;
}

class PptMaterials {
  constructor(library, deps = {}) {
    this.lib = library; this.deps = deps; this.env = deps.pptEnv || process.env;
    this.cache = null; this.busy = false; this.installing = null; this.latest = null;
  }
  teamPackDir() { return path.join(require('./ppt-work-dir').workDir(this.lib.a), 'ppt-team-materials'); }
  teamPackFile() {
    const current = path.join(this.teamPackDir(), TEAM_PACK_FILE);
    return fs.existsSync(current) ? current : require('./ppt-work-dir').previousWorkDirs(this.lib.a)
      .map(root => path.join(root, 'ppt-team-materials', TEAM_PACK_FILE)).find(file => fs.existsSync(file)) || current;
  }
  // 第二期素材包文件（由 PptMaterialsPack2 管下载与安装）；没装或模块不在返回空串。
  team2PackFile() { try { return this.lib.materials2?.packFile?.() || ''; } catch { return ''; } }
  builtinLucideEnabled() {
    if (this.deps.builtinIcons === false) return false;
    if (String(this.env?.AI_HUB_PPT_BUILTIN_ICONS || '') === '0') return false;
    return true;
  }
  builtinLucidePackFile() {
    if (!this.builtinLucideEnabled()) return '';
    try {
      let cacheRoot = '';
      try { cacheRoot = require('./ppt-work-dir').workDir(this.lib.a, { writable: true }); }
      catch { cacheRoot = this.lib.a?.dir || ''; }
      if (!cacheRoot) return '';
      return require('./ppt-lucide-pack').ensureLucidePackFile(cacheRoot);
    } catch {
      return '';
    }
  }
  builtinIconsInfo() {
    if (!this.builtinLucideEnabled()) return null;
    try {
      const m = require('./ppt-lucide-pack').loadLucideMeta();
      return m.count > 0 ? m : null;
    } catch {
      return null;
    }
  }
  teamPack2() {
    try {
      const s = this.lib.materials2?.status?.();
      return s ? { installed: s.installed?.version || null, items: s.installed?.count || 0, latest: s.latest, broken: Boolean(s.broken) } : null;
    } catch { return null; }
  }
  teamPack() {
    let installed = null;
    if (fs.existsSync(this.teamPackFile())) {
      try { installed = JSON.parse(fs.readFileSync(path.join(path.dirname(this.teamPackFile()), 'installed.json'), 'utf8')); } catch { installed = { version: '0.0.0' }; }
    }
    return { installed: installed?.version || null, items: installed?.items || 0, latest: this.latest, update: Boolean(installed && this.latest && newerVersion(this.latest, installed.version)) };
  }
  // 看一眼有没有新版素材包；一次运行只查一次，查不到不打扰用户。
  async checkTeamPack() {
    if (!this.latest) { try { this.latest = (await teamPackManifest(this.deps)).manifest.version; } catch { /* 离线时不提示更新 */ } }
    return { ok: true, ...this.teamPack() };
  }
  // 一键下载（或更新）团队素材包：下载 → 两层 sha256 校验 → 确认读得出素材 → 换掉旧文件。
  installTeamPack() {
    const bus = require('../app-update/progress-bus');
    if (!this.installing) this.installing = this.downloadTeamPack()
      .then(r => { bus.emit('ppt-materials', { phase: 'done', message: `团队素材包 v${r.version} 已就绪，共 ${r.items} 个素材` }); return r; },
        error => { bus.emit('ppt-materials', { phase: 'error', error: error.message }); throw error; })
      .finally(() => { this.installing = null; });
    return this.installing;
  }
  async downloadTeamPack() {
    const dir = path.join(require('./ppt-work-dir').workDir(this.lib.a, { writable: true }), 'ppt-team-materials');
    const { base, manifest } = await teamPackManifest(this.deps);
    const fetch = require('./fetch-util').resolveFetch(this.deps.pptDownloadFetch);
    // 只走公司内源（R29/R35）：openx 上的 pptutor-materials-<版本>.zip，校验对才用；内源不生效（测试）时按给定源下。
    const bus = require('../app-update/progress-bus'), onProgress = p => bus.emit('ppt-materials', p);
    bus.emit('ppt-materials', { phase: 'connecting' });
    const openxOn = this.deps.openx !== false && require('../app-update/openx-source').active((this.deps.openx && this.deps.openx.env) || process.env);
    let archive = await teamPackFromOpenx(fetch, manifest, this.deps.openx === false ? false : { ...(this.deps.openx || {}), onProgress });
    // 内源没下成直接说原因（连不上 → 检查公司网络），不再从别处下载。
    if (!archive && openxOn) {
      const reason = require('../app-update/openx-source').userReason(require('../app-update/openx-source').lastReason() || '内源下载失败', { file: `pptutor-materials-${manifest.version}.zip` });
      bus.emit('ppt-materials', { phase: 'error', error: reason });
      throw new Error(`团队素材包暂时下载不了：${reason}`);
    }
    if (!archive) archive = await teamPackArchive(fetch, manifest, [base, ...packSources(this.deps).filter(u => u !== base)].filter(Boolean), onProgress);
    bus.emit('ppt-materials', { phase: 'verifying', message: '正在校验并读取素材…' });
    const stamp = `${process.pid}-${Date.now()}`;
    // 临时文件不用 .pptx 后缀（5.6.2）：公司电脑的文档安全软件会扫描并占住新写出的 Office 文件，
    // 紧跟着的改名、删除报 EPERM（2026-11-11 用户截图）。清理一律尽力而为，删不掉的留给下次。
    const zipTmp = path.join(dir, `download-${stamp}.zip`), packTmp = path.join(dir, `download-${stamp}.part`);
    const tidy = file => { try { fs.rmSync(file, { force: true }); } catch { /* 被占用：下次下载时再清 */ } };
    fs.mkdirSync(dir, { recursive: true });
    // 上次下载中途崩掉留下的半成品，顺手清掉。
    for (const name of fs.readdirSync(dir)) if (/^download-/.test(name)) tidy(path.join(dir, name));
    try {
      const { openZip, readEntry } = require('./ppt-slide-preview');
      fs.writeFileSync(zipTmp, archive);
      const pack = readEntry(openZip(zipTmp), TEAM_PACK_FILE);
      if (!pack || sha256(pack) !== manifest.files[TEAM_PACK_FILE].hash) throw new Error('团队素材包内容校验不一致，请重试');
      fs.writeFileSync(packTmp, pack);
      const items = readPack(packTmp).length;
      if (!items) throw new Error('团队素材包里没有读到素材，请重试');
      // 换掉旧文件：旧素材包正被 PowerPoint 或安全软件占着时改名会报 EPERM/EBUSY，隔半秒再试，最多约 5 秒。
      for (let attempt = 0; ; attempt += 1) {
        try { fs.renameSync(packTmp, path.join(dir, TEAM_PACK_FILE)); break; }
        catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
          if (attempt >= 10) throw new Error('团队素材包已下载好，但素材文件正被别的程序占用（PowerPoint 开着它，或安全软件在扫描），没能换上；请关掉用到素材包的 PPT 后再点一次下载');
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ version: manifest.version, items, installedAt: Date.now() }));
      this.latest = manifest.version; this.cache = null;
      return { ok: true, version: manifest.version, items };
    } finally { tidy(zipTmp); tidy(packTmp); }
  }
  config() { return this.lib.config(); }
  dir() { return this.config().materialsDir || path.join(doctorDataDir(this.env), 'materials'); }
  // Hub 自己下载的团队素材包排在用户手动打开的素材包前面。
  openedPacks() { return (this.config().materialPacks || []).filter(p => typeof p === 'string' && path.isAbsolute(p)).slice(0, MAX_PACKS); }
  packs() { return fs.existsSync(this.teamPackFile()) ? [this.teamPackFile(), ...this.openedPacks()] : this.openedPacks(); }
  deletedSet() {
    const raw = this.config().materialDeleted;
    return new Set(Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.trim()) : []);
  }
  renameMap() {
    const raw = this.config().materialRenames;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  }
  categoryOrder() {
    const raw = this.config().materialCategoryOrder;
    return Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.trim()) : [];
  }
  isTeamPackFile(file) {
    if (!file) return false;
    const team = this.teamPackFile();
    return Boolean(team && path.resolve(file).toLowerCase() === path.resolve(team).toLowerCase());
  }
  isExtractedPackFile(file) {
    if (!file) return false;
    try {
      const exDir = path.resolve(this.extractDir()).toLowerCase();
      return path.resolve(file).toLowerCase().startsWith(exDir + path.sep);
    } catch { return false; }
  }
  sourceLabelForPack(file) {
    if (this.isTeamPackFile(file)) return '团队基础素材包';
    const isExtracted = this.isExtractedPackFile(file);
    const { displayName } = friendlyPackName(file, { isExtracted });
    return `${isExtracted ? '自导入' : '素材包'} · ${displayName}`;
  }
  load({ force = false } = {}) {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const errors = [];
    const deleted = this.deletedSet();
    const renames = this.renameMap();
    let doctor = [];
    try { doctor = readDoctorLibrary(this.dir()).map(it => ({ ...it, removable: false, sourceLabel: 'PPT Doctor 素材库' })); } catch (error) { errors.push(`PPT Doctor 素材库读不出来：${error.message}`); }
    const seenCatName = new Set(doctor.map(i => i.category + '\0' + i.name));
    const seenFp = new Set();
    const packs = [];
    const packStatsByFile = new Map();

    // 1. 先加载团队基础素材包（只读，不可单条删除；与 Doctor 按分类+名称去重）
    const teamFile = fs.existsSync(this.teamPackFile()) ? this.teamPackFile() : '';
    if (teamFile) {
      try {
        const rawItems = readPack(teamFile);
        const visible = rawItems.filter(it => !deleted.has(it.id));
        const kept = [];
        for (const it of visible) {
          const catName = it.category + '\0' + it.name;
          if (seenCatName.has(catName)) continue;
          seenCatName.add(catName);
          if (it.fp) seenFp.add(it.fp);
          kept.push({ ...it, removable: false, sourceLabel: '团队基础素材包' });
        }
        packs.push({ file: teamFile, count: kept.length });
        doctor.push(...kept);
      } catch (error) { errors.push(`素材包读不出来（${path.basename(teamFile)}）：${error.message}`); }
    }

    // 1b. 团队素材库·第二期（可选，2026-12-13）：只读、不可单条删除；和前面所有来源按名称去重（做页按名字取第一条命中）。
    const team2File = this.team2PackFile();
    if (team2File) {
      try {
        const seenName = new Set(doctor.map(i => i.name));
        const kept = [];
        for (const it of readPack(team2File)) {
          if (deleted.has(it.id) || seenName.has(it.name)) continue;
          seenName.add(it.name);
          seenCatName.add(it.category + '\0' + it.name);
          kept.push({ ...it, source: 'team2', removable: false, sourceLabel: '团队素材库·第二期' });
        }
        packs.push({ file: team2File, count: kept.length });
        doctor.push(...kept);
      } catch (error) { errors.push(`第二期素材库读不出来：${error.message}`); }
    }

    // 2. 用户导入素材包：按「先导入优先」做内容指纹去重（保住最早导入素材的收藏/改名 ID），展示仍保持最新导入在前。
    const userPacks = this.openedPacks();
    const keptByIndex = new Array(userPacks.length).fill(null);
    const statsByIndex = new Array(userPacks.length).fill(null);
    const packErrorsByIndex = new Array(userPacks.length).fill('');
    for (let i = userPacks.length - 1; i >= 0; i--) {
      const file = userPacks[i];
      const key = path.resolve(file).toLowerCase();
      if (!fs.existsSync(file)) {
        const { displayName } = friendlyPackName(file, { isExtracted: this.isExtractedPackFile(file) });
        packErrorsByIndex[i] = `素材包不在了：${displayName}`;
        statsByIndex[i] = { file, exists: false, count: 0, total: 0, duplicateCount: 0, error: '' };
        packStatsByFile.set(key, statsByIndex[i]);
        continue;
      }
      try {
        const rawItems = readPack(file, { withFingerprint: true });
        const visible = rawItems.filter(it => !deleted.has(it.id));
        const kept = [];
        const packFps = new Set();
        const packCatNames = new Set();
        const srcLabel = this.sourceLabelForPack(file);
        for (const it of visible) {
          const catName = it.category + '\0' + it.name;
          if (seenCatName.has(catName)) continue;
          // 跨来源按内容指纹去重；同一个素材包里的多页变体彼此保留，不互相误杀。
          if (it.fp && seenFp.has(it.fp)) continue;
          if (it.fp) packFps.add(it.fp);
          else packCatNames.add(catName);
          kept.push({ ...it, removable: true, sourceLabel: srcLabel });
        }
        for (const fp of packFps) seenFp.add(fp);
        for (const cn of packCatNames) seenCatName.add(cn);
        keptByIndex[i] = kept;
        statsByIndex[i] = { file, exists: true, count: kept.length, total: visible.length, duplicateCount: visible.length - kept.length, error: '' };
        packStatsByFile.set(key, statsByIndex[i]);
      } catch (error) {
        const { displayName } = friendlyPackName(file, { isExtracted: this.isExtractedPackFile(file) });
        packErrorsByIndex[i] = `素材包读不出来（${displayName}）：${error.message}`;
        statsByIndex[i] = { file, exists: true, count: 0, total: 0, duplicateCount: 0, error: error.message };
        packStatsByFile.set(key, statsByIndex[i]);
      }
    }
    for (let i = 0; i < userPacks.length; i++) {
      if (packErrorsByIndex[i]) errors.push(packErrorsByIndex[i]);
      if (statsByIndex[i]?.exists && !statsByIndex[i].error) packs.push({ file: userPacks[i], count: statsByIndex[i].count });
      if (keptByIndex[i]?.length) doctor.push(...keptByIndex[i]);
    }

    // 3. 内置 Lucide 开源现代矢量图标（只读、离线随 Hub 自带；放于个人/团队素材之后，绝不挤占用户导入素材，但左侧「现代图标」默认置顶方便即点即用）
    let builtinIconsCount = 0, builtinKept = [];
    const lucideFile = this.builtinLucidePackFile();
    if (lucideFile) {
      try {
        const { LUCIDE_SOURCE_LABEL } = require('./ppt-lucide-pack');
        const kept = [];
        // 用户自己有同分类同名的素材时让位（带指纹的用户素材不在 seenCatName 里）
        const userCatNames = new Set(doctor.map(i => i.category + '\0' + i.name));
        // 图标包按内容哈希命名、只读，解析一次后复用（空库每 5 秒自动刷新时不重复解析 370 KB）
        if (this.lucideItems?.file !== lucideFile) this.lucideItems = { file: lucideFile, items: readPack(lucideFile) };
        for (const it of this.lucideItems.items) {
          const stableId = it.metaId && it.metaId.startsWith('lucide:') ? it.metaId : it.id;
          if (deleted.has(stableId)) continue;
          const catName = it.category + '\0' + it.name;
          if (seenCatName.has(catName) || userCatNames.has(catName)) continue;
          seenCatName.add(catName);
          kept.push({ ...it, id: stableId, source: 'builtin-lucide', removable: false, mono: true, sourceLabel: LUCIDE_SOURCE_LABEL });
        }
        builtinIconsCount = kept.length;
        if (kept.length) {
          packs.push({ file: lucideFile, count: kept.length });
          builtinKept = kept;
        }
      } catch (error) { errors.push(`内置现代图标读不出来：${error.message}`); }
    }

    const items = doctor.slice(0, MAX_ITEMS).concat(builtinKept).map(it => {
      const customName = clean(renames[it.id], 80);
      return customName && customName !== it.name ? { ...it, name: customName } : it;
    });
    const counts = new Map();
    for (const it of items) counts.set(it.category, (counts.get(it.category) || 0) + 1);
    const order = this.categoryOrder();
    const { LUCIDE_CATEGORY } = require('./ppt-lucide-pack');
    const rank = new Map(order.map((name, idx) => [name, idx]));
    const categories = [...counts].map(([name, count]) => ({ name, count }))
      .sort((a, b) => {
        if (!order.length) {
          if (a.name === LUCIDE_CATEGORY && b.name !== LUCIDE_CATEGORY) return -1;
          if (b.name === LUCIDE_CATEGORY && a.name !== LUCIDE_CATEGORY) return 1;
          return 0;
        }
        const ra = rank.has(a.name) ? rank.get(a.name) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.name) ? rank.get(b.name) : Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    const builtinMeta = this.builtinIconsInfo();
    const builtinIcons = builtinMeta && builtinIconsCount > 0 ? { ...builtinMeta, count: builtinIconsCount } : null;
    this.cache = { at: Date.now(), items, byId: new Map(items.map(i => [i.id, i])), categories,
      dir: this.dir(), packs, packStatsByFile, errors, doctorCount: items.filter(i => i.source === 'doctor').length, builtinIcons };
    return this.cache;
  }
  existingFingerprints() {
    const data = this.load({ force: true });
    const fps = new Set();
    for (const it of data.items) {
      if (it.fp) fps.add(it.fp);
    }
    return fps;
  }
  favoriteSet() {
    const raw = this.config().materialFavorites;
    return new Set(Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.trim()) : []);
  }
  toggleFavorite(id) {
    const key = String(id || '').trim();
    if (!key) throw new Error('素材编号不能为空');
    const set = this.favoriteSet();
    const live = this.load().byId;
    let favorite;
    let next;
    if (set.has(key)) {
      set.delete(key);
      favorite = false;
      next = [...set].filter(x => live.has(x));
    } else {
      this.get(key);
      favorite = true;
      const existing = [...set].filter(x => x !== key && live.has(x));
      if (existing.length >= 500) throw new Error('收藏数量已达 500 个上限，请先取消不常用的收藏后再添加');
      next = [key, ...existing];
    }
    this.lib.a.setSettings({ ppt: { materialFavorites: next } });
    return { ok: true, id: key, favorite, favoriteCount: next.length, favorites: next };
  }
  // 界面和 AI 共用：按分类和名称筛。query 按空格拆词，每个词都要出现在名称或分类里；已收藏素材自动置顶。
  list({ query = '', category = '', offset = 0, limit = 60, force = false } = {}) {
    const data = this.load({ force });
    const favs = this.favoriteSet();
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const onlyFav = category === '__favorites__';
    const hits = data.items.filter(i => {
      if (onlyFav ? !favs.has(i.id) : (category && i.category !== category)) return false;
      if (!words.length) return true;
      const hay = (i.name + ' ' + i.category + (i.keywords?.length ? ' ' + i.keywords.join(' ') : '')).toLowerCase();
      return words.every(w => hay.includes(w));
    });
    // 收藏置顶（保持各自相对顺序；无收藏时顺序 100% 不变）
    // 收藏组、其余组内各自按综合分稳定降序（没有分数时等于原顺序）。
    const ordered = favs.size ? [...byScore(hits.filter(i => favs.has(i.id))), ...byScore(hits.filter(i => !favs.has(i.id)))] : byScore(hits);
    const start = Math.max(0, Number(offset) || 0), size = Math.max(1, Math.min(LIST_MAX, Number(limit) || 60));
    const favoriteCount = favs.size ? data.items.reduce((n, i) => n + (favs.has(i.id) ? 1 : 0), 0) : 0;
    return { ok: true, total: ordered.length, offset: start, favoriteCount,
      items: ordered.slice(start, start + size).map(({ pptx, preview, ...rest }) => ({ ...rest, pptx, ...(preview ? { preview } : {}), ...(favs.has(rest.id) ? { favorite: true } : {}) })),
      categories: data.categories, library: { dir: data.dir, doctorCount: data.doctorCount, packs: data.packs, errors: data.errors, total: data.items.length, favoriteCount, teamPack: this.teamPack(), teamPack2: this.teamPack2(), ...(data.builtinIcons ? { builtinIcons: data.builtinIcons } : {}) } };
  }
  // 做页按名字取素材：先按精确名字找（顺序和 list 一致：收藏置顶、再按综合分），不受模糊筛选只取前若干条的限制。
  findByName(name) {
    const key = String(name || '');
    if (!key) return null;
    return this.list({ query: key, limit: LIST_MAX }).items.find(it => it.name === key) || null;
  }
  get(id) {
    const item = this.load().byId.get(String(id || '')) || this.load({ force: true }).byId.get(String(id || ''));
    if (!item) throw Object.assign(new Error('这个素材已不在素材库里，请刷新'), { code: 'UNKNOWN_MATERIAL' });
    if (!fs.existsSync(item.pptx)) throw Object.assign(new Error('素材文件已被移走，请刷新'), { code: 'UNKNOWN_MATERIAL' });
    return item;
  }
  async preview(id) {
    const item = this.get(id);
    const scene = await this.lib.previewScene(item.pptx, item.page);
    return { ok: true, id: item.id, scene, ...(item.preview ? { image: item.preview } : {}) };
  }
  addPack(file) {
    const raw = String(file || '').trim();
    if (!raw || /^(\\\\|\/\/)/.test(raw)) {
      throw new Error('暂不支持直接从网络共享路径（UNC）导入素材包，请先复制到本机目录');
    }
    const resolved = path.resolve(raw);
    if (!/\.pptx$/i.test(resolved) || !fs.existsSync(resolved)) throw new Error('请选择有效的团队素材包或 .pptx 文件');
    let lstat;
    try { lstat = fs.lstatSync(resolved); } catch { throw new Error('无法读取这份素材包文件'); }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('请选择有效的本机 .pptx 文件（暂不支持符号链接或文件夹）');
    }
    const real = fs.realpathSync(resolved);
    if (/^(\\\\|\/\/)/.test(real)) {
      throw new Error('暂不支持直接从网络共享路径（UNC）导入素材包，请先复制到本机目录');
    }
    const items = readPack(real, { withFingerprint: true });
    if (!items.length) {
      throw Object.assign(
        new Error('这份文件不是团队素材包，可通过智能识别拆出其中的图形、卡片与组合图示。'),
        { code: 'NOT_MATERIAL_PACK', filePath: real }
      );
    }
    const resolvedLower = real.toLowerCase();
    const existingPacks = this.openedPacks();
    if (existingPacks.some(p => path.resolve(p).toLowerCase() === resolvedLower)) {
      return { ok: true, added: 0, skipped: items.length, alreadyImported: true, file: real };
    }
    const current = this.load({ force: true });
    const existingFps = new Set(current.items.map(i => i.fp).filter(Boolean));
    // 与 load() 保持一致：有内容指纹的条目按指纹去重，允许不同内容但同名的图片/图示共存；仅无指纹条目退回按分类+名称去重
    const existingNoFpCatNames = new Set(current.items.filter(i => !i.fp && i.source !== 'builtin-lucide').map(i => i.category + '\0' + i.name));
    let newCount = 0, skipped = 0;
    for (const it of items) {
      const catName = it.category + '\0' + it.name;
      const isDup = existingNoFpCatNames.has(catName) || Boolean(it.fp && existingFps.has(it.fp));
      if (isDup) skipped++;
      else newCount++;
    }
    if (newCount === 0 && skipped > 0) {
      return { ok: true, added: 0, skipped, file: '' };
    }
    const packs = [real, ...existingPacks.filter(p => path.resolve(p).toLowerCase() !== resolvedLower)].slice(0, MAX_PACKS);
    this.lib.a.setSettings({ ppt: { materialPacks: packs } });
    this.cache = null;
    return { ok: true, added: items.length, newAdded: newCount, skipped, file: real };
  }
  extractDir() {
    if (typeof this.deps.extractDir === 'function') return this.deps.extractDir();
    try { return path.join(require('./ppt-work-dir').workDir(this.lib.a, { writable: true }), 'ppt-extracted-materials'); }
    catch { return path.join(this.lib.a.dir, 'ppt-extracted-materials'); }
  }
  scanFromPptx(file) {
    const { scanPptxMaterials } = require('./ppt-material-extract');
    return scanPptxMaterials(file, { existingFingerprints: this.existingFingerprints() });
  }
  importFromPptx({ filePath, selections, packName = '' } = {}) {
    const { buildMaterialPackFromPptx } = require('./ppt-material-extract');
    const built = buildMaterialPackFromPptx({ filePath, selections, outDir: this.extractDir(), packName, existingFingerprints: this.existingFingerprints() });
    if (!built.added) return { ok: true, added: 0, skipped: built.skipped || 0, file: '', packName: packName || path.basename(filePath, path.extname(filePath)) };
    const res = this.addPack(built.packFile);
    if (!res.file) { try { fs.unlinkSync(built.packFile); } catch { /* 清理孤儿包 */ } }
    return { ok: true, added: res.added, skipped: (built.skipped || 0) + (res.skipped || 0), file: res.file || '', packName: packName || path.basename(filePath, path.extname(filePath)) };
  }
  importImages({ files, packName = '', category = '本机图片素材' } = {}) {
    const { buildMaterialPackFromImages } = require('./ppt-material-extract');
    const built = buildMaterialPackFromImages({ files, outDir: this.extractDir(), packName, category, existingFingerprints: this.existingFingerprints() });
    if (!built.added) return { ok: true, added: 0, skipped: built.skipped || 0, file: '' };
    const res = this.addPack(built.packFile);
    if (!res.file) { try { fs.unlinkSync(built.packFile); } catch { /* 清理孤儿包 */ } }
    return { ok: true, added: res.added, skipped: (built.skipped || 0) + (res.skipped || 0), file: res.file || '' };
  }
  scanFromFolder(dirPath) {
    const { scanFolderMaterials } = require('./ppt-material-extract');
    return scanFolderMaterials(dirPath, { existingFingerprints: this.existingFingerprints() });
  }
  importFromFolder({ dirPath, selections, packName = '' } = {}) {
    const { buildMaterialPackFromFolder } = require('./ppt-material-extract');
    const built = buildMaterialPackFromFolder({ dirPath, selections, outDir: this.extractDir(), packName, existingFingerprints: this.existingFingerprints() });
    if (!built.added) return { ok: true, added: 0, skipped: built.skipped || 0, file: '' };
    const res = this.addPack(built.packFile);
    if (!res.file) { try { fs.unlinkSync(built.packFile); } catch { /* 清理孤儿包 */ } }
    return { ok: true, added: res.added, skipped: (built.skipped || 0) + (res.skipped || 0), file: res.file || '' };
  }
  packsInfo() {
    const loaded = this.load({ force: true });
    const team = this.teamPack();
    const docDir = this.dir();
    let doctorCount = 0;
    try { doctorCount = readDoctorLibrary(docDir).length; } catch { doctorCount = 0; }
    const packs = this.openedPacks().map(file => {
      const isExtracted = this.isExtractedPackFile(file);
      const { displayName, importedAt } = friendlyPackName(file, { isExtracted });
      const stat = loaded.packStatsByFile?.get(path.resolve(file).toLowerCase());
      const exists = stat ? stat.exists : fs.existsSync(file);
      let count = stat ? stat.count : 0;
      let total = stat ? stat.total : count;
      let duplicateCount = stat ? stat.duplicateCount : 0;
      let error = stat ? stat.error : '';
      if (!stat && exists) {
        try { count = readPack(file).length; total = count; } catch (e) { error = e.message; }
      }
      return { path: file, name: path.basename(file), displayName, importedAt, isExtracted, exists, count, total, duplicateCount, error };
    });
    // 相同来源（同名）合并成一行展示：取最新导入时间、合计有效素材总数，避免同一份 PPT 多次导入拆成多行。
    const groupMap = new Map();
    for (const p of packs) {
      const gkey = `${p.isExtracted ? 'ext' : 'pkg'}:${String(p.displayName || p.name).trim().toLowerCase()}`;
      let g = groupMap.get(gkey);
      if (!g) {
        g = {
          displayName: p.displayName,
          importedAt: p.importedAt || 0,
          isExtracted: p.isExtracted,
          exists: p.exists,
          count: p.count,
          total: p.total,
          duplicateCount: p.duplicateCount,
          error: p.error || '',
          paths: [p.path],
          path: p.path,
        };
        groupMap.set(gkey, g);
      } else {
        g.importedAt = Math.max(g.importedAt || 0, p.importedAt || 0);
        g.count += p.count || 0;
        g.total += p.total || 0;
        g.duplicateCount += p.duplicateCount || 0;
        g.exists = g.exists || p.exists;
        if (g.count > 0) g.error = '';
        else if (!g.error && p.error) g.error = p.error;
        g.paths.push(p.path);
      }
    }
    const sources = [...groupMap.values()];
    return { ok: true, teamPack: team, teamPack2: this.teamPack2(), builtinIcons: loaded.builtinIcons || null, doctor: { dir: docDir, available: fs.existsSync(docDir), count: doctorCount }, packs, sources };
  }
  removePack(fileOrFiles) {
    const rawList = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
    const targets = new Set(rawList.filter(f => typeof f === 'string' && f.trim()).map(f => path.resolve(f).toLowerCase()));
    if (!targets.size) return { ok: true, packs: this.packsInfo().packs, sources: this.packsInfo().sources };
    const next = this.openedPacks().filter(p => !targets.has(path.resolve(p).toLowerCase()));
    const prefixes = [...targets].map(t => `p:${hashId(t)}:`);
    const matchesAny = id => prefixes.some(pre => id.startsWith(pre));
    const favs = [...this.favoriteSet()];
    const cleanedFavs = favs.filter(id => !matchesAny(id));
    const deleted = this.deletedSet();
    const cleanedDeleted = [...deleted].filter(id => !matchesAny(id));
    const renames = this.renameMap();
    let renamesChanged = false;
    for (const k of Object.keys(renames)) {
      if (matchesAny(k)) { delete renames[k]; renamesChanged = true; }
    }
    const patch = {
      materialPacks: next,
      ...(cleanedFavs.length !== favs.length ? { materialFavorites: cleanedFavs } : {}),
      ...(cleanedDeleted.length !== deleted.size ? { materialDeleted: cleanedDeleted } : {}),
      ...(renamesChanged ? { materialRenames: renames } : {}),
    };
    this.lib.a.setSettings({ ppt: patch });
    this.cache = null;
    const info = this.packsInfo();
    return { ok: true, packs: info.packs, sources: info.sources };
  }
  deleteItem(id) {
    const key = String(id || '').trim();
    if (!key) throw new Error('素材编号不能为空');
    const item = this.get(key);
    if (!item.removable) throw new Error('内置团队素材包与 PPT Doctor 只读素材不支持单个删除，仅支持删除自己导入的素材');
    const deleted = this.deletedSet();
    deleted.add(key);
    const favSet = this.favoriteSet();
    favSet.delete(key);
    const renames = this.renameMap();
    delete renames[key];

    // 若旧版重复导入包里藏着同一条素材（内容指纹完全一致），同步隐藏该副本，防止删完立刻从旧重复包复活；绝不动其他素材。
    const affectedPacks = new Set([path.resolve(item.pptx).toLowerCase()]);
    if (item.fp) {
      for (const packFile of this.openedPacks()) {
        const pLower = path.resolve(packFile).toLowerCase();
        if (pLower === path.resolve(item.pptx).toLowerCase() || !fs.existsSync(packFile)) continue;
        try {
          for (const other of readPack(packFile, { withFingerprint: true })) {
            if (other.fp === item.fp && !deleted.has(other.id)) {
              deleted.add(other.id);
              favSet.delete(other.id);
              delete renames[other.id];
              affectedPacks.add(pLower);
            }
          }
        } catch { /* 忽略不可读包 */ }
      }
    }

    // 仅当某个用户导入包里的全部素材均已删空时，才自动取消该空包引用并清理其残留已删标记
    let packs = this.openedPacks();
    let packRemoved = false;
    for (const pLower of affectedPacks) {
      const actualPath = packs.find(p => path.resolve(p).toLowerCase() === pLower);
      if (!actualPath) continue;
      const prefix = `p:${hashId(pLower)}:`;
      try {
        const remain = readPack(actualPath).filter(x => !deleted.has(x.id));
        if (!remain.length) {
          packs = packs.filter(p => path.resolve(p).toLowerCase() !== pLower);
          for (const d of [...deleted]) if (d.startsWith(prefix)) deleted.delete(d);
          packRemoved = true;
        }
      } catch { /* 读取失败时保留已删记录 */ }
    }

    const patch = {
      materialDeleted: [...deleted].slice(-2000),
      materialFavorites: [...favSet],
      materialRenames: renames,
      ...(packRemoved ? { materialPacks: packs } : {}),
    };
    this.lib.a.setSettings({ ppt: patch });
    this.cache = null;
    return { ok: true, id: key, deleted: true, packRemoved };
  }
  renameItem(id, name) {
    const key = String(id || '').trim();
    if (!key) throw new Error('素材编号不能为空');
    const cleanName = clean(name, 60);
    if (!cleanName) throw new Error('请输入有效的素材名称');
    this.get(key);
    const renames = this.renameMap();
    renames[key] = cleanName;
    const entries = Object.entries(renames).slice(-2000);
    this.lib.a.setSettings({ ppt: { materialRenames: Object.fromEntries(entries) } });
    this.cache = null;
    return { ok: true, id: key, name: cleanName };
  }
  setCategoryOrder(order) {
    if (!Array.isArray(order)) throw new Error('分类排序参数无效');
    const seen = new Set(), next = [];
    for (const raw of order) {
      const name = clean(raw, 80);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      next.push(name);
      if (next.length >= 200) break;
    }
    this.lib.a.setSettings({ ppt: { materialCategoryOrder: next } });
    this.cache = null;
    return { ok: true, order: next };
  }
  // 用户点「插入到当前 PPT」/「复制形状」时才执行；都会写剪贴板（PowerPoint 跨文稿搬形状只能经剪贴板）。
  async transfer(id, mode) {
    if (this.busy) throw new Error('上一个素材还在处理，请稍等');
    const item = this.get(id);
    // 若为本机拆出/图片导入生成的素材包，先自检并自动清理历史空 OLE 框、补齐标准 Office 部件与真实图片后缀，避免 PowerPoint 报 0x80070570
    let preferSingle = false;
    try {
      const exDir = path.resolve(this.extractDir()).toLowerCase();
      const itemPath = path.resolve(item.pptx).toLowerCase();
      if (itemPath.startsWith(exDir + path.sep)) {
        preferSingle = require('./ppt-material-extract').repairMaterialPackIfNeeded(item.pptx).preferSingle === true;
      }
    } catch { /* 被占用时继续尝试交由 PowerPoint 打开 */ }
    const runTransfer = this.deps.pptMaterialTransfer || transferMaterial;
    const isUserPrecondition = err => /先打开|管理员权限|受保护的视图|只读文稿|新建至少一页|素材是空的|弹窗|后台存在无窗口|剪贴板没有收到素材/.test(String(err?.message || ''));
    const single = () => require('./ppt-material-extract').extractSingleSlideTempPack(
      item.pptx, item.page, path.join(this.extractDir(), '.single-tmp'));
    let singleTmp = '';
    this.busy = true;
    try {
      if (preferSingle) {
        singleTmp = single();
        return await runTransfer(singleTmp, 1, mode);
      }
      try {
        return await runTransfer(item.pptx, item.page, mode);
      } catch (firstErr) {
        // 仅在非用户前置条件失败且源包为 .pptx 时触发单页隔离兜底（默认成功路径完全不动，不连累正常用户）
        if (isUserPrecondition(firstErr) || !/\.pptx$/i.test(item.pptx || '')) throw firstErr;
        try {
          singleTmp = single();
          return await runTransfer(singleTmp, 1, mode);
        } catch {
          throw firstErr;
        }
      }
    } finally {
      if (singleTmp) { try { fs.rmSync(singleTmp, { force: true }); } catch { /* 下次再清 */ } }
      this.busy = false;
    }
  }
}

// PowerShell + PowerPoint/WPS COM。insert：贴到当前打开、可编辑的 PPT 的当前页；copy：只放进剪贴板。
// 只关闭本次以只读、无窗口方式打开的素材文稿；用户的文稿和 PowerPoint 本身都不关。
// copy 也要求 PowerPoint/WPS 已经开着：剪贴板里的形状由演示程序按需提供，后台临时启动的实例实测会卡住或退出后丢失剪贴板。
function buildTransferMaterialScript(mode) {
  const { buildAttachActivePptLines } = require('./ppt-open');
  const insert = mode === 'insert';
  return [
    '$ErrorActionPreference="Stop"',
    '[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)',
    '$file=[Environment]::GetEnvironmentVariable("HUB_PPT_MATERIAL_FILE")',
    '$page=[int][Environment]::GetEnvironmentVariable("HUB_PPT_MATERIAL_PAGE")',
    '$src=$null',
    'try {',
    ...buildAttachActivePptLines({
      needAppMessage: insert ? '先打开要放素材的 PPT' : '先打开 PowerPoint 或 WPS 演示再复制（剪贴板里的形状要由 PPT 软件提供）',
      needDocMessage: '先打开要放素材的 PPT',
      requireEditableDoc: insert,
    }),
    ...(insert ? [
      '$slide=$null',
      '$activeMatches=$false',
      'try { $activeMatches=($null -ne $app.ActiveWindow -and $app.ActiveWindow.Presentation.FullName -eq $target.FullName) } catch {}',
      'if ($activeMatches) {',
      '  try { $cand=$app.ActiveWindow.View.Slide; if ($null -ne $cand -and $cand.Parent.FullName -eq $target.FullName) { $slide=$cand } } catch {}',
      '  if ($null -eq $slide) { try { $cand=$app.ActiveWindow.Selection.SlideRange.Item(1); if ($null -ne $cand -and $cand.Parent.FullName -eq $target.FullName) { $slide=$cand } } catch {} }',
      '}',
      'if ($null -eq $slide) { try { $cand=$target.Windows.Item(1).View.Slide; if ($null -ne $cand) { $slide=$cand } } catch {} }',
      'if ($null -eq $slide) { try { $cand=$target.Windows.Item(1).Selection.SlideRange.Item(1); if ($null -ne $cand) { $slide=$cand } } catch {} }',
      'if ($null -eq $slide) { try { if ($target.Slides.Count -gt 0) { $slide=$target.Slides.Item($target.Slides.Count) } } catch {} }',
      'if ($null -eq $slide) { throw "请先在目标 PPT 里新建至少一页并点选那一页后再试" }',
    ] : []),
    // 用户自己开着这份素材文稿时直接用它，且不关（避免关掉用户的窗口和未保存修改）。
    '$own=$null; foreach ($p in $app.Presentations) { if ($p.FullName -eq $file) { $own=$p; break } }',
    'if ($null -ne $own) { $src0=$own } else { $src=$app.Presentations.Open($file,-1,0,0); $src0=$src }',
    'if ($page -lt 1 -or $page -gt $src0.Slides.Count) {throw "素材页码不对，请刷新素材库"}',
    '$shapes=$src0.Slides.Item($page).Shapes',
    'if ($shapes.Count -lt 1) {throw "这个素材是空的"}',
    // 锁屏时 Office 的 Copy 可能正常返回，实际剪贴板完全没有变化。只核序号或格式，不读取内容。
    '$clipError="剪贴板没有收到素材。请先解锁桌面或关闭占用剪贴板的程序，再重试。"',
    'try {',
    '  Add-Type -TypeDefinition \'using System.Runtime.InteropServices; public static class HubPptClipboard { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); [DllImport("user32.dll")] public static extern int CountClipboardFormats(); }\'',
    '  $before=[HubPptClipboard]::GetClipboardSequenceNumber()',
    '} catch {',
    // 部分办公电脑不允许编译临时 DLL。此时沿用原来的 Office 联动，但先排除锁屏，复制后核对图形格式。
    '  $before=$null',
    '  $locked=Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId }',
    '  if ($locked) { throw $clipError }',
    '  Add-Type -AssemblyName System.Windows.Forms',
    '}',
    'try { $shapes.Range().Copy() } catch {',
    '  for ($cause=$_.Exception; $null -ne $cause; $cause=$cause.InnerException) { if ($cause.HResult -eq -2147221040) { throw $clipError } }',
    '  throw',
    '}',
    'if ($null -eq $before) {',
    '  try { $formats=[System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() } catch { throw $clipError }',
    '  if (-not ($formats -match "PowerPoint|Presentation|OfficeArt|Kingsoft|WPS|Drawing|Metafile|Bitmap|Image|PNG|Embed Source")) {throw $clipError}',
    '} else {',
    '  $elapsed=[Diagnostics.Stopwatch]::StartNew()',
    '  while ([HubPptClipboard]::GetClipboardSequenceNumber() -eq $before -or [HubPptClipboard]::CountClipboardFormats() -lt 1) {',
    '    if ($elapsed.ElapsedMilliseconds -ge 700) { throw $clipError }',
    '    Start-Sleep -Milliseconds 35',
    '  }',
    '}',
    '$count=$shapes.Count',
    ...(insert ? [
      '$pasted=$slide.Shapes.Paste()',
      'try {$pasted.Select()} catch {}',
      'if ($null -ne $src) { $src.Close(); $src=$null }',
      '@{ok=$true;mode="insert";target=$target.Name;page=$slide.SlideIndex;count=$pasted.Count}|ConvertTo-Json -Compress',
    ] : [
      'if ($null -ne $src) { $src.Close(); $src=$null }',
      'if ($null -ne $before -and [HubPptClipboard]::CountClipboardFormats() -lt 1) { throw $clipError }',
      '@{ok=$true;mode="copy";count=$count}|ConvertTo-Json -Compress',
    ]),
    '} catch { if ($null -ne $src) { try {$src.Close()} catch {} }; @{ok=$false;error=$_.Exception.Message}|ConvertTo-Json -Compress; exit 1 }',
  ].join('\n');
}

function transferMaterial(file, page, mode) {
  if (process.platform !== 'win32') return Promise.reject(new Error('素材插入需要 Windows 上的 PowerPoint 或 WPS 演示'));
  const script = buildTransferMaterialScript(mode);
  return new Promise((resolve, reject) => {
    let settled = false, stdout = '';
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HUB_PPT_MATERIAL_FILE: file, HUB_PPT_MATERIAL_PAGE: String(page) } });
    const timer = setTimeout(() => { child.kill(); finish(new Error('PPT 软件一分钟没有响应，请看一眼目标 PPT 后再试')); }, 60000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => { stdout += data; if (stdout.length > 65536) { child.kill(); finish(new Error('PPT 软件返回内容异常，请重试')); } });
    child.stderr.resume();
    child.on('error', error => finish(new Error('PPT 联动没能启动：' + error.message)));
    child.on('close', code => {
      if (settled) return;
      try {
        const result = require('./ppt-open').parseLastJsonLine(stdout);
        if (code !== 0 || result.ok !== true) throw new Error(result.error || 'PPT 软件没有完成这一步');
        finish(null, result);
      } catch (error) { finish(new Error(error instanceof SyntaxError ? 'PPT 软件没有返回结果，请看一眼目标 PPT 后再试' : error.message)); }
    });
  });
}

module.exports = { PptMaterials, friendlyPackName, bundledTeamManifest, validTeamManifest, teamPackFromOpenx, teamPackArchive, packSources, readDoctorLibrary, readPack, doctorDataDir, transferMaterial, buildTransferMaterialScript, teamPackManifest, MARKER, TEAM_PACK_FILE, TEAM_PACK_SOURCES };
