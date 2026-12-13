'use strict';
// 规则：只补本机「确实由 Hub 装好、留有落盘凭据」的组件（CLI 工具、会议室运行时、会议转写包、团队素材包、PPT 识别组件、Hub 装的 PPT Doctor），
// 每个按内源版本名（如 cli-claude-2.1.0）在 Pages 版本索引里精确找到发布与附件编号才补；找不到的不猜、不补。
// 本地落盘时间早于该版本在内源发布的时间（那次安装不可能来自内源）也不补。记账器按「rel:<版本名>」去重，已记过或在队列里的跳过。
// 每台电脑只补这一轮（状态文件 done 后不再跑）；逐个记，某个在 Edge 里没记上就停，剩下的下次启动接着补；队列快满就停。
// AI_HUB_OPENX_COMPONENT_BACKFILL=0 关闭。
const fs = require('node:fs');
const path = require('node:path');

const STATE_FILE = 'openx-component-backfill.json';
const QUEUE_ROOM = 35;     // 记账器待补记队列上限 60，留 25 格余量（单批 20 + 5 格给正常下载），绝不挤爆队列
const MAX_ITEMS = 40;      // 一台电脑最多补这么多条（防异常数据目录撑爆一轮）
const BATCH_LIMIT = 20;    // 单次启动最多同会话批量补 20 个组件
const SLACK_MS = 24 * 60 * 60 * 1000;   // 本地落盘时间早于内源发布时间超过一天才算「不是从内源下的」（时区、时钟偏差留余量）
const VERSION_RE = /^\d[0-9A-Za-z.+-]{0,39}$/;
const HEX64 = /^[0-9a-f]{64}$/i;
const CLI_IDS = ['claude', 'codex', 'dsh', 'node', 'git', 'pi', 'opencode', 'hermes'];

function readJson(file, fsImpl = fs) { try { return JSON.parse(String(fsImpl.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')); } catch { return null; } }
const isDir = (p, fsImpl = fs) => { try { return fsImpl.statSync(p).isDirectory(); } catch { return false; } };
const mtime = (p, fsImpl = fs) => { try { return fsImpl.statSync(p).mtimeMs || 0; } catch { return 0; } };
const stampOf = v => { const t = typeof v === 'number' ? v : Date.parse(v || ''); return Number.isFinite(t) && t > 0 ? t : 0; };
const inside = (root, rel) => { const full = path.resolve(root, ...String(rel || '').split('/')); return full.startsWith(path.resolve(root) + path.sep) ? full : null; };
const listDirs = (dir, fsImpl = fs) => { try { return fsImpl.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } };

function disabled(env = process.env) { return String(env.AI_HUB_OPENX_COMPONENT_BACKFILL || '').trim() === '0'; }

// CLI 工具：每个工具目录的 installed.json 里由内源下载装好的条目（带 sha256、目录在、目录里有「装好了」标记且版本一致）。
// npm 兜底装的（没有 sha256）不是从内源下载的，不补。
function scanCli(roots, fsImpl = fs) {
  const out = [];
  for (const root of roots || []) {
    const doc = readJson(path.join(root, 'installed.json'), fsImpl);
    if (!doc || doc.schema !== 1 || !doc.tools || typeof doc.tools !== 'object') continue;
    for (const id of CLI_IDS) {
      const t = doc.tools[id];
      if (!t || !VERSION_RE.test(String(t.version || '')) || !HEX64.test(String(t.sha256 || ''))) continue;
      const dir = inside(root, t.dir);
      if (!dir || !isDir(dir, fsImpl)) continue;
      const mark = readJson(path.join(dir, '.aihub-ready.json'), fsImpl);
      if (!mark || mark.id !== id || mark.version !== t.version) continue;
      out.push({ release: `cli-${id}-${t.version}`, at: stampOf(t.installedAt) || stampOf(mark.readyAt) });
    }
  }
  return out;
}

// 会议室运行时：<助理目录>/room-runtime/<sha256>/<文件>，只认和程序自带签名清单（同一个 sha256、同样大小）对得上的那一版。
function scanRoomRuntime(assistantDir, baseline, fsImpl = fs) {
  if (!assistantDir || !baseline || !baseline.exe || !HEX64.test(String(baseline.exe.sha256 || '')) || !VERSION_RE.test(String(baseline.version || ''))) return [];
  const exe = path.join(assistantDir, 'room-runtime', baseline.exe.sha256, String(baseline.exe.file || ''));
  try {
    const st = fsImpl.statSync(exe);
    if (!st.isFile() || st.size !== baseline.exe.size) return [];
    return [{ release: `room-runtime-${baseline.version}`, at: st.mtimeMs || 0 }];
  } catch { return []; }
}

// 会议转写包：<助理目录>/meeting-speech/sv/<包版本>/ready.json（装好才写）。
function scanMeetingAsr(assistantDir, fsImpl = fs) {
  if (!assistantDir) return [];
  const sv = path.join(assistantDir, 'meeting-speech', 'sv');
  return listDirs(sv, fsImpl).filter(v => /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/.test(v))
    .map(v => ({ ready: path.join(sv, v, 'ready.json'), v })).filter(x => fsImpl.existsSync(x.ready))
    .map(x => ({ release: `meeting-asr-${x.v}`, at: mtime(x.ready, fsImpl) }));
}

// 团队素材包：<PPT 工作目录>/ppt-team-materials/ 下素材包文件和 installed.json 都在（装好才写 installed.json）。
function scanPptMaterials(workDirs, teamPackFile, fsImpl = fs) {
  const out = [];
  for (const root of workDirs || []) {
    const dir = path.join(root, 'ppt-team-materials');
    if (!teamPackFile || !fsImpl.existsSync(path.join(dir, teamPackFile))) continue;
    const doc = readJson(path.join(dir, 'installed.json'), fsImpl);
    if (!doc || !VERSION_RE.test(String(doc.version || '')) || doc.version === '0.0.0') continue;
    out.push({ release: `ppt-materials-${doc.version}`, at: stampOf(doc.installedAt) || mtime(path.join(dir, 'installed.json'), fsImpl) });
  }
  return out;
}

// PPT 模板库（12-12）：<PPT 工作目录>/ppt-templates/installed.json（全部校验通过、换上之前才写）。
function scanPptTemplates(workDirs, fsImpl = fs) {
  const out = [];
  for (const root of workDirs || []) {
    const doc = readJson(path.join(root, 'ppt-templates', 'installed.json'), fsImpl);
    if (!doc || !VERSION_RE.test(String(doc.version || ''))) continue;
    out.push({ release: `ppt-templates-${doc.version}`, at: stampOf(doc.installedAt) || mtime(path.join(root, 'ppt-templates', 'installed.json'), fsImpl) });
  }
  return out;
}

// 团队素材库·第二期（12-13）：<PPT 工作目录>/ppt-team-materials2/ 下素材包文件和 installed.json 都在（全部校验通过、换上之前才写）。
// 组件在内源项目 8214：本轮补记只对得上本项目的版本索引，对不上时按「not-on-openx」跳过（和 PPT Doctor 同样处理）；新装的由下载时实时记账。
function scanPptMaterials2(workDirs, fsImpl = fs) {
  const out = [];
  for (const root of workDirs || []) {
    const dir = path.join(root, 'ppt-team-materials2');
    if (!fsImpl.existsSync(path.join(dir, 'team-materials.pptx'))) continue;
    const doc = readJson(path.join(dir, 'installed.json'), fsImpl);
    if (!doc || !/^\d+\.\d+\.\d+$/.test(String(doc.version || ''))) continue;
    out.push({ release: `ppt-doctor-materials2-${doc.version}`, at: stampOf(doc.installedAt) || mtime(path.join(dir, 'installed.json'), fsImpl) });
  }
  return out;
}

// PPT 识别组件：<Doctor 数据目录>/ocr/component.json，Hub 装的才带完整包哈希 archive_hash。
function scanOcr(doctorDir, fsImpl = fs) {
  if (!doctorDir) return [];
  const file = path.join(doctorDir, 'ocr', 'component.json');
  const doc = readJson(file, fsImpl);
  if (!doc || !/^\d+\.\d+\.\d+$/.test(String(doc.version || '')) || !HEX64.test(String(doc.archive_hash || ''))) return [];
  return [{ release: `ocr-${doc.version}`, at: mtime(file, fsImpl) }];
}

// PPT Doctor：只看 <数据目录>/tools/ppt-doctor/install-*/ 下 Hub 自己装出、留着主程序的版本（用户装在别处的不碰）。
// 内源上下载的是完整基线包（版本名 ppt-doctor-<完整包版本>）：清单里有 full.version 时以它为准，补到更新版本的增量不算内源下载。
function scanPptDoctor(dataDir, fsImpl = fs) {
  if (!dataDir) return [];
  const root = path.join(dataDir, 'tools', 'ppt-doctor');
  const out = [];
  for (const job of listDirs(root, fsImpl).filter(n => /^install-[0-9a-f-]{8,40}$/i.test(n))) {
    const app = path.join(root, job, 'app');
    for (const dir of [app, ...listDirs(app, fsImpl).map(n => path.join(app, n))]) {
      if (!fsImpl.existsSync(path.join(dir, 'PPT-Doctor.exe'))) continue;
      const m = readJson(path.join(dir, 'manifest.json'), fsImpl);
      const v = String((m && ((m.full && m.full.version) || m.version)) || '');
      if (VERSION_RE.test(v)) out.push({ release: `ppt-doctor-${v}`, at: mtime(path.join(dir, 'PPT-Doctor.exe'), fsImpl) });
      break;
    }
  }
  return out;
}

// 本机所有真实装过的组件：[{ release, at }]，按版本名去重（同名取最早落盘时间）。
function scanInstalled({ dataDir, cliRoots = [], assistantDir = '', roomBaseline = null, pptWorkDirs = [], teamPackFile = '', doctorDir = '', fsImpl = fs } = {}) {
  const all = [...scanCli(cliRoots, fsImpl), ...scanRoomRuntime(assistantDir, roomBaseline, fsImpl), ...scanMeetingAsr(assistantDir, fsImpl),
    ...scanPptMaterials(pptWorkDirs, teamPackFile, fsImpl), ...scanPptTemplates(pptWorkDirs, fsImpl), ...scanPptMaterials2(pptWorkDirs, fsImpl), ...scanOcr(doctorDir, fsImpl), ...scanPptDoctor(dataDir, fsImpl)];
  const map = new Map();
  for (const x of all) {
    const k = x.release.toLowerCase();
    const prev = map.get(k);
    if (!prev || (x.at && (!prev.at || x.at < prev.at))) map.set(k, x);
  }
  return [...map.values()];
}

// 第一个能记账的附件：有编号、地址是内源的；分片只认第一片 .000。
function pickPackage(pkgs) {
  const ok = (pkgs || []).filter(x => x && x.id != null && /^\d{1,12}$/.test(String(x.id)) && typeof x.originalFileName === 'string');
  return ok.find(x => !/\.\d{3}$/.test(x.originalFileName)) || ok.find(x => /\.000$/.test(x.originalFileName)) || null;
}

// Pages 索引里和内源版本名精确对得上的发布（「<版本名>」或「<版本名> 说明」，不区分大小写），发布时间从新到旧，第一个有附件的。
// 同时给出所有对得上的版本名（去重时一起看，任何一个记过都不再补）。
function matchRelease(pages, release) {
  const want = String(release || '').trim().toLowerCase();
  if (!want || !pages || !Array.isArray(pages.records)) return null;
  const same = (pages.records || []).filter(r => { const n = String(r.version || '').trim().toLowerCase(); return n === want || n.startsWith(want + ' '); })
    .sort((a, b) => (Date.parse(b.releaseTime || '') || 0) - (Date.parse(a.releaseTime || '') || 0));
  for (const rec of same) {
    const pkg = pickPackage(pages.details && pages.details.get(String(rec.id)));
    if (!pkg) continue;
    return { releaseId: rec.id, releaseVersion: String(rec.version).trim(), packageId: pkg.id, file: pkg.originalFileName,
      ...(pkg.urlSource != null ? { urlSource: pkg.urlSource } : {}), releasedAt: Date.parse(rec.releaseTime || '') || 0,
      aliases: same.map(r => String(r.version).trim()) };
  }
  return null;
}

function seen(recorder, releaseVersion) {
  if (typeof recorder.statusFor !== 'function') return false;
  const s = recorder.statusFor({ kind: 'component', releaseVersion });
  return !!(s && (s.status === 'recorded' || s.status === 'pending' || s.status === 'ambiguous'));
}

async function backfillComponents({ recorder, openxSource, fetchImpl, dataDir, scan, env = process.env, now = Date.now, logger = console } = {}) {
  if (disabled(env)) return { status: 'skipped', reason: '已用环境变量关闭' };
  if (!recorder || !dataDir || !openxSource || typeof scan !== 'function') return { status: 'skipped', reason: '缺少参数' };
  if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) return { status: 'skipped', reason: '下载记录已关闭' };
  const file = path.join(dataDir, STATE_FILE);
  let st = readJson(file) || {};
  if (st.done) return { status: 'skipped', reason: '本机已经补过' };
  const save = obj => { st = obj; try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); } catch { /* 下次再试 */ } };

  // 第一次：扫本机、对 Pages 索引，定下这一轮要补的清单（之后只按这份清单接着补）。
  if (!Array.isArray(st.todo)) {
    let local;
    try { local = await scan(); } catch (e) { return { status: 'skipped', reason: '扫描本机组件出错：' + ((e && e.message) || e) }; }
    if (!Array.isArray(local) || !local.length) { save({ done: true, at: now(), status: 'nothing', found: 0 }); return { status: 'skipped', reason: '本机没有 Hub 装过的组件' }; }
    let pages;
    try { pages = await openxSource.loadPages({ fetchImpl }); } catch (e) { return { status: 'skipped', reason: '读不到版本索引：' + ((e && e.message) || e) }; }
    const todo = [], skipped = [];
    for (const x of local.slice(0, MAX_ITEMS)) {
      const hit = matchRelease(pages, x.release);
      if (!hit) { skipped.push({ release: x.release, why: 'not-on-openx' }); continue; }
      if (x.at && hit.releasedAt && x.at < hit.releasedAt - SLACK_MS) { skipped.push({ release: x.release, why: 'before-openx' }); continue; }
      const { releasedAt, ...target } = hit;
      todo.push({ release: x.release, ...target });
    }
    if (!todo.length) { save({ done: true, at: now(), status: 'nothing', found: local.length, skipped }); return { status: 'skipped', reason: '本机组件在内源上都对不上', skipped }; }
    save({ done: false, at: now(), found: local.length, todo, skipped, results: [] });
  }

  const projectName = typeof openxSource.projectName === 'function' ? openxSource.projectName() : '';
  const results = Array.isArray(st.results) ? st.results.slice() : [];
  const todo = st.todo.slice();
  // 先剔除已记过或在队列里的项。
  const pendingTodo = [];
  for (const x of todo) {
    if ((x.aliases && x.aliases.length ? x.aliases : [x.releaseVersion]).some(v => seen(recorder, v))) {
      results.push({ release: x.release, status: 'already' });
    } else {
      pendingTodo.push(x);
    }
  }
  const rest = pendingTodo.slice();
  const diag0 = typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
  const queueBusy = !!(diag0 && Number(diag0.pendingCount) >= QUEUE_ROOM);
  const inCooldown = typeof recorder.isInEdgeCooldown === 'function' && recorder.isInEdgeCooldown();
  if (!queueBusy && !inCooldown && rest.length >= 2 && typeof recorder.recordBatch === 'function') {
    const pendingNow = diag0 ? Math.max(0, Number(diag0.pendingCount) || 0) : 0;
    const room = Math.max(0, Math.min(BATCH_LIMIT, 60 - 5 - pendingNow));
    const chunk = rest.slice(0, room);
    const payload = chunk.map(({ release, aliases, ...target }) => ({ ...target, projectName, kind: 'component' }));
    let br;
    try { br = await recorder.recordBatch(payload, { acquire: true, respectCooldown: true, maxBatch: room }); }
    catch { br = { status: 'failed', results: [] }; }
    if (br && br.status !== 'skipped') {
      const byKey = new Map();
      for (const r of (Array.isArray(br.results) ? br.results : [])) {
        if (r && r.key) byKey.set(String(r.key).toLowerCase(), r);
      }
      const nextRest = [];
      for (const x of chunk) {
        const k = `rel:${String(x.releaseVersion || x.file || '').trim().toLowerCase()}`;
        const hit = byKey.get(k);
        if (hit && (hit.status === 'recorded' || hit.status === 'ambiguous' || hit.sent)) {
          results.push({ release: x.release, status: hit.status });
        } else {
          nextRest.push(x);
        }
      }
      rest.splice(0, chunk.length, ...nextRest);
      save({ ...st, todo: rest, results });
    }
  } else if (!queueBusy && !inCooldown) {
    while (rest.length) {
      if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) break;   // 退出中或用户关了记账：剩下的留着下次补
      const x = rest[0];
      if ((x.aliases && x.aliases.length ? x.aliases : [x.releaseVersion]).some(v => seen(recorder, v))) { results.push({ release: x.release, status: 'already' }); rest.shift(); continue; }
      const diag = typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
      if (diag && Number(diag.pendingCount) >= QUEUE_ROOM) break;   // 队列快满：先让别的补完，下次启动再来
      const { release, aliases, ...target } = x;
      let r;
      try { r = await recorder.record({ ...target, projectName, kind: 'component' }); } catch (e) { r = { status: 'failed' }; }
      if (r && r.status === 'skipped') break;   // 记账器没接（Hub 正在退出、开关关了）：这一条和后面的都留着
      rest.shift();
      results.push({ release, status: (r && r.status) || 'unknown' });
      save({ ...st, todo: rest, results });
      // 在 Edge 里没记上（多半是内源登录不上）：这条已在记账器队列里等重试，剩下的下次启动再补，不连开浏览器。
      if (r && r.status !== 'recorded' && r.ranEdge) break;
    }
  }
  const finished = !rest.length;
  save({ ...st, done: finished, todo: rest, results, ...(finished ? { finishedAt: now() } : {}) });
  logger.info?.(`[openx-component] 组件下载量补记：${results.map(r => r.release + ':' + r.status).join(', ') || '无'}${finished ? '' : `（还剩 ${rest.length} 个下次补）`}`);
  return { status: finished ? 'finished' : 'partial', results, left: rest.length };
}

// 主进程用：按本机真实落盘位置拼出扫描函数（每一处读不到都只是少补那一类，不影响别的）。
function defaultScan({ dataDir, env = process.env, assistant = null } = {}) {
  return () => {
    const safe = fn => { try { return fn(); } catch { return undefined; } };
    const cliRoots = safe(() => require('../core/cli-tools/registry').toolsRoots(env)) || [];
    const assistantDir = assistant && typeof assistant.dir === 'string' ? assistant.dir : '';
    const roomBaseline = assistantDir ? safe(() => require('../core/company-assistant/room-component').bundledRuntime().baseline) : null;
    const pptWorkDirs = assistant ? (safe(() => {
      const wd = require('../core/company-assistant/ppt-work-dir');
      return [...new Set([safe(() => wd.resolveWorkDir(assistant).path), ...(safe(() => wd.previousWorkDirs(assistant)) || [])].filter(Boolean))];
    }) || []) : [];
    const teamPackFile = pptWorkDirs.length ? safe(() => require('../core/company-assistant/ppt-materials').TEAM_PACK_FILE) || '' : '';
    const doctorDir = safe(() => require('../core/company-assistant/ppt-materials').doctorDataDir(env)) || '';
    return scanInstalled({ dataDir, cliRoots, assistantDir, roomBaseline, pptWorkDirs, teamPackFile, doctorDir });
  };
}

module.exports = { backfillComponents, scanInstalled, scanPptMaterials2, matchRelease, pickPackage, defaultScan, disabled, STATE_FILE, QUEUE_ROOM };
