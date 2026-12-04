'use strict';
// 跨版升级补齐与历史下载量分批补偿（2026-12-04 升级 v2）：
// 1. 常态跨版升级补齐：从旧版 A 升到新版 B（如 5.6.190 -> 5.6.200），把 (A, B] 区间内所有在内源实际发布的公开版本
//    各补记 1 次下载量（共 10 次），走单次无头 Edge 批量接口完成，零大文件流量、不反复启停浏览器。
// 2. 历史未记版本分批补偿：对有内源登录态的机器，按每次启动最多 1 批（默认 20 个版本、相邻历史批次至少隔 4 小时）
//    分批把未记过的历史公开版本补完；记账器按版本永久去重，每台机器每个版本最多记 1 次。
// 3. 零打扰保障：尊重下载记录关闭开关与环境变量 AI_HUB_OPENX_HISTORY_BACKFILL=0；记账器处于退避/无账号长冷却期时
//    直接跳过（不读索引、不开浏览器）；遇未登录、限流或 Hub 退出立刻停止，进度落盘（写前合并防并发覆盖）下次接着补。
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 2;
const COUNT = 10;                             // 兼容保留（previousReleases 默认数量）
const BATCH_SIZE = 20;                        // 每次启动最多补 1 批（20 个版本 ≈ 单次 Edge 会话 ~18 秒）
const MAX_BATCH_SIZE = 25;                    // 单批硬上限，防止单次无头会话运行过久
const RECORDER_QUEUE_CAP = 60;                // 与记账器待补记队列上限对齐
const QUEUE_RESERVE = 5;                      // 永远留给正常更新与组件的余量
const QUEUE_ROOM = 35;                        // 待补记队列达此阈值即暂停补记，绝不挤掉队列里已有项
const HISTORY_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 相邻两轮历史分批补偿至少间隔 4 小时（跳版区间不受此限）
const STATE_FILE = 'openx-history-backfill.json';
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/i;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function writeJsonAtomic(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    try { fs.renameSync(tmp, file); }
    catch {
      fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  } catch { /* 写盘失败不影响主流程，下次启动再试 */ }
}

function parts(v) { const m = VERSION_RE.exec(String(v || '').trim()); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; }
function cmp(a, b) { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }
function cmpVersion(a, b) {
  const pa = parts(a), pb = parts(b);
  if (!pa || !pb) return 0;
  return cmp(pa, pb);
}
const plain = v => { const p = parts(v); return p ? p.join('.') : String(v || '').trim().replace(/^v/i, ''); };
const spanKey = s => `${plain(s && s.from)}->${plain(s && s.to)}`;

function disabled(env = process.env) {
  return String(env.AI_HUB_OPENX_HISTORY_BACKFILL || '').trim() === '0';
}

function resolveBatchSize(batchSize, env = process.env) {
  const fromEnv = Number(env.AI_HUB_OPENX_BACKFILL_BATCH);
  const raw = batchSize != null ? Number(batchSize) : (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : BATCH_SIZE);
  if (!Number.isFinite(raw) || raw < 1) return BATCH_SIZE;
  return Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(raw)));
}

// Pages 全量索引 → 所有公开版主程序发布（从新到旧），排除 member-* 及非程序发布，每个带发布与附件编号。
function allPublicReleases(pages) {
  const seen = new Set(), list = [];
  for (const rec of (pages && pages.records) || []) {
    if (/^member-/i.test(String(rec.version || '').trim())) continue;
    const p = parts(rec.version);
    if (!p) continue;
    const v = p.join('.');
    if (seen.has(v)) continue;
    const pkgs = (pages.details && pages.details.get(String(rec.id))) || [];
    const esc = v.replace(/\./g, '\\.');
    const pick = [
      new RegExp(`^AIHubHuawei-${esc}-update\\.gz$`, 'i'),
      new RegExp(`^AIHubHuawei-Setup-${esc}\\.exe$`, 'i'),
      new RegExp(`^AIHubHuawei-${esc}-win-x64\\.zip$`, 'i'),
    ].map(re => pkgs.find(x => re.test(String(x.originalFileName || '')))).find(Boolean);
    if (!pick || pick.id == null) continue;
    seen.add(v);
    list.push({
      p,
      version: v,
      releaseId: rec.id,
      releaseVersion: rec.version,
      packageId: pick.id,
      file: pick.originalFileName,
      ...(pick.urlSource != null ? { urlSource: pick.urlSource } : {}),
      releasedAt: Date.parse(rec.releaseTime || '') || 0,
    });
  }
  return list.sort((a, b) => cmp(b.p, a.p)).map(({ p, ...x }) => x);
}

// 当前版本之前的公开版本（从新到旧）；count 传 0 或 Infinity 表示不限条数。
function previousReleases(pages, current, count = COUNT) {
  const cur = parts(current);
  if (!cur) return [];
  const list = allPublicReleases(pages).filter(x => cmp(parts(x.version), cur) < 0);
  return count && Number.isFinite(count) && count > 0 ? list.slice(0, count) : list;
}

// 跨版升级区间 (fromVersion, toVersion] 内的全部公开版本（从新到旧）。
// 例：from=5.6.190, to=5.6.200 → 5.6.200, 5.6.199, ..., 5.6.191（共 10 个版本）。
function rangeReleases(pages, fromVersion, toVersion) {
  const fromP = parts(fromVersion), toP = parts(toVersion);
  if (!fromP || !toP || cmp(toP, fromP) <= 0) return [];
  return allPublicReleases(pages).filter(x => {
    const p = parts(x.version);
    return p && cmp(p, fromP) > 0 && cmp(p, toP) <= 0;
  });
}

// 兼容保留：数据目录创建时间（供外部或诊断参考）。
function bornAt(dataDir, fsImpl = fs) {
  try { const st = fsImpl.statSync(dataDir); return Math.min(...[st.birthtimeMs, st.ctimeMs, st.mtimeMs].filter(x => Number.isFinite(x) && x > 0)); } catch { return 0; }
}

function loadState(file) {
  const raw = readJson(file);
  if (raw && raw.schema === SCHEMA) {
    return {
      schema: SCHEMA,
      lastVersion: plain(raw.lastVersion || ''),
      maxSeenVersion: plain(raw.maxSeenVersion || raw.lastVersion || ''),
      pendingSpans: Array.isArray(raw.pendingSpans) ? raw.pendingSpans.filter(x => x && x.from && x.to) : [],
      upgradeTodo: Array.isArray(raw.upgradeTodo) ? raw.upgradeTodo.filter(x => x && x.version) : [],
      legacyRecorded: Array.isArray(raw.legacyRecorded) ? raw.legacyRecorded.map(plain).filter(Boolean) : [],
      historyDone: Boolean(raw.historyDone),
      lastHistoryBatchAt: Number(raw.lastHistoryBatchAt) || 0,
      lastBatchRecorded: Number(raw.lastBatchRecorded) || 0,
      totalRecorded: Number(raw.totalRecorded) || 0,
      lastFinishedAt: Number(raw.lastFinishedAt) || 0,
    };
  }
  // 从 v1 无缝迁移：保存 v1 已记版本号列表（即使记账主文件缺失也不重发），开启 v2 全量历史分批补偿。
  const legacyResults = Array.isArray(raw && raw.results) ? raw.results : [];
  const legacyRecorded = [...new Set(legacyResults.filter(r => r && r.status === 'recorded' && r.version).map(r => plain(r.version)).filter(Boolean))];
  const fromVer = plain((raw && raw.from) || '');
  return {
    schema: SCHEMA,
    lastVersion: fromVer,
    maxSeenVersion: fromVer,
    pendingSpans: [],
    upgradeTodo: [],
    legacyRecorded,
    historyDone: false,
    lastHistoryBatchAt: 0,
    lastBatchRecorded: legacyRecorded.length,
    totalRecorded: legacyRecorded.length,
    lastFinishedAt: Number(raw && (raw.finishedAt || raw.at)) || 0,
  };
}

// 写前重读磁盘并合并异步期间由 noteUpgradeSpan 新写入的跨度，防止并发覆盖丢失新跨度。
function mergeAndSaveState(file, localState, consumedSpanKeys = new Set()) {
  const disk = fs.existsSync(file) ? loadState(file) : null;
  const mergedSpans = [];
  const seen = new Set();
  for (const sp of (localState.pendingSpans || [])) {
    const k = spanKey(sp);
    if (!seen.has(k)) { seen.add(k); mergedSpans.push(sp); }
  }
  if (disk && Array.isArray(disk.pendingSpans)) {
    for (const sp of disk.pendingSpans) {
      const k = spanKey(sp);
      if (consumedSpanKeys.has(k) || seen.has(k)) continue;
      seen.add(k);
      mergedSpans.push(sp);
    }
  }
  const merged = {
    ...localState,
    pendingSpans: mergedSpans.slice(-20),
  };
  writeJsonAtomic(file, merged);
  return merged;
}

// 已终态（已记账、已发出结果不明、或 v1 已记）：历史与跨版永不再重发，且可计入完成。
function isSettledVersion(recorder, version, legacySet = null) {
  const v = plain(version);
  if (legacySet && legacySet.has(v)) return true;
  if (!recorder || typeof recorder.statusFor !== 'function') return false;
  const s = recorder.statusFor(v);
  return !!(s && (s.status === 'recorded' || s.status === 'ambiguous'));
}

// 正在待补队列中：本轮跳过不重复入队，但不视作 historyDone 完成（防队列过期/失败后漏记）。
function isPendingVersion(recorder, version) {
  if (!recorder || typeof recorder.statusFor !== 'function') return false;
  const s = recorder.statusFor(plain(version));
  return !!(s && s.status === 'pending');
}

function shouldSkipCandidate(recorder, version, legacySet = null) {
  return isSettledVersion(recorder, version, legacySet) || isPendingVersion(recorder, version);
}

// 在更新下载校验通过时轻量登记升级跨度 (fromVersion, toVersion]，确保用户秒点重启后新版启动仍能补齐。
function noteUpgradeSpan({ dataDir, fromVersion, toVersion, now = Date.now } = {}) {
  if (!dataDir) return false;
  const from = plain(fromVersion), to = plain(toVersion);
  if (!parts(from) || !parts(to) || cmpVersion(to, from) <= 0) return false;
  const file = path.join(dataDir, STATE_FILE);
  const st = loadState(file);
  if (!st.lastVersion) st.lastVersion = from;
  const exists = st.pendingSpans.some(s => plain(s.from) === from && plain(s.to) === to);
  if (!exists) {
    st.pendingSpans.push({ from, to, at: now() });
    if (st.pendingSpans.length > 20) st.pendingSpans = st.pendingSpans.slice(-20);
  }
  writeJsonAtomic(file, st);
  return true;
}

// 供更新控制器在下载校验通过后当场拼装跨版批量目标：目标版排最前，加上 (fromVersion, toVersion] 间未记账且不在队列的公开版本。
function collectUpgradeBatch({ pages, fromVersion, toVersion, targetItem, projectName = '', recorder = null, maxBatch = MAX_BATCH_SIZE } = {}) {
  const base = targetItem ? { ...targetItem } : null;
  if (!pages || !base) return base ? [base] : [];
  const limit = Math.max(1, Math.min(MAX_BATCH_SIZE, Number(maxBatch) || MAX_BATCH_SIZE));
  const span = rangeReleases(pages, fromVersion, toVersion);
  if (!span.length) return [base];
  const primaryVer = plain(base.version || toVersion);
  const out = [];
  const used = new Set();
  if (primaryVer) {
    // 若目标版缺附件编号而 Pages 索引里有，顺手补齐。
    const hit = span.find(x => x.version === primaryVer);
    const merged = hit ? {
      ...hit,
      ...Object.fromEntries(Object.entries(base).filter(([, v]) => v != null && v !== '')),
      projectName: base.projectName || projectName || '',
    } : base;
    delete merged.releasedAt;
    out.push(merged);
    used.add(primaryVer);
  }
  for (const x of span) {
    if (out.length >= limit) break;
    if (used.has(x.version) || shouldSkipCandidate(recorder, x.version)) continue;
    const { releasedAt, ...item } = x;
    out.push({ ...item, projectName: projectName || base.projectName || '', kind: 'upgrade-span' });
    used.add(x.version);
  }
  return out;
}

async function backfillHistory({
  version,
  recorder,
  openxSource,
  fetchImpl,
  dataDir,
  batchSize = undefined,
  cooldownMs = HISTORY_COOLDOWN_MS,
  now = Date.now,
  logger = console,
  env = process.env,
} = {}) {
  if (disabled(env)) return { status: 'skipped', reason: '已用环境变量关闭' };
  const current = plain(version);
  if (!parts(current) || !recorder || !dataDir || !openxSource) return { status: 'skipped', reason: '缺少参数' };
  if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) return { status: 'skipped', reason: '下载记录已关闭' };

  const file = path.join(dataDir, STATE_FILE);
  const hadFile = fs.existsSync(file);
  const st = loadState(file);
  const legacySet = new Set(st.legacyRecorded || []);
  const consumedSpanKeys = new Set();
  const save = () => mergeAndSaveState(file, st, consumedSpanKeys);

  // 1. 检测版本升级（覆盖静默更新重启、安装包覆盖升级等全部路径）：只对版本升高生效，回退不触发。
  const baseVer = st.maxSeenVersion || st.lastVersion;
  let addedSpan = false;
  if (baseVer && parts(baseVer) && cmpVersion(current, baseVer) > 0) {
    const dup = st.pendingSpans.some(s => plain(s.from) === baseVer && plain(s.to) === current);
    if (!dup) { st.pendingSpans.push({ from: baseVer, to: current, at: now() }); addedSpan = true; }
  }
  st.lastVersion = current;
  if (!st.maxSeenVersion || !parts(st.maxSeenVersion) || cmpVersion(current, st.maxSeenVersion) > 0) {
    st.maxSeenVersion = current;
  }

  // 2. 若无跨版待补且历史已全部补完：只更新版本号即可，零网络、零 Edge。
  const hasUpgradeWork = st.pendingSpans.length > 0 || st.upgradeTodo.length > 0;
  if (!hasUpgradeWork && st.historyDone) {
    save();
    return { status: 'skipped', reason: '本机跨版与历史均已补完' };
  }

  // 3. 若记账器正处于 Edge 退避或无账号长冷却期：本轮直接跳过，不拉索引、不扰民。
  if (typeof recorder.isInEdgeCooldown === 'function' && recorder.isInEdgeCooldown()) {
    if (hadFile || addedSpan) save();
    return { status: 'skipped', reason: '记账器处于退避冷却期，下次再试' };
  }

  // 4. 若无跨版待补、且仍在历史分批冷静期（默认 4 小时）：避免一天频繁开关 Hub 多次拉 Edge。
  const historyReady = !st.historyDone && (!st.lastHistoryBatchAt || now() - st.lastHistoryBatchAt >= cooldownMs);
  if (!hasUpgradeWork && !historyReady) {
    if (hadFile || addedSpan) save();
    return { status: 'skipped', reason: '历史分批补偿处于冷却期，下次启动再补' };
  }

  // 5. 队列容量检查：保证队列剩余空位足以容纳本批而不挤掉已有待补项。
  const diag = typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
  const pendingCount = diag ? Math.max(0, Number(diag.pendingCount) || 0) : 0;
  const availSlots = Math.max(0, RECORDER_QUEUE_CAP - QUEUE_RESERVE - pendingCount);
  if (pendingCount >= QUEUE_ROOM || availSlots <= 0) {
    if (hadFile || addedSpan) save();
    return { status: 'partial', recorded: 0, left: st.upgradeTodo.length, reason: '待补记队列较满，下次再补' };
  }

  // 6. 读取内源 Pages 全量索引（客户端自带 10 分钟缓存）。
  let pages;
  try { pages = await openxSource.loadPages({ fetchImpl }); }
  catch (e) {
    if (hadFile || addedSpan) save();
    return { status: 'skipped', reason: '读不到版本索引：' + ((e && e.message) || e) };
  }
  const allPublic = allPublicReleases(pages);
  if (!allPublic.length) {
    if (hadFile || addedSpan) save();
    return { status: 'skipped', reason: '版本索引为空，下次再试' };
  }

  // 7. 展开所有待处理的升级跨度 (from, to] 进 upgradeTodo（按从新到旧去重）。
  if (st.pendingSpans.length) {
    const map = new Map(st.upgradeTodo.map(x => [x.version, x]));
    for (const sp of st.pendingSpans) {
      consumedSpanKeys.add(spanKey(sp));
      for (const rel of rangeReleases(pages, sp.from, sp.to)) {
        if (!map.has(rel.version)) {
          const { releasedAt, ...clean } = rel;
          map.set(rel.version, clean);
        }
      }
    }
    st.pendingSpans = [];
    st.upgradeTodo = [...map.values()].sort((a, b) => cmpVersion(b.version, a.version));
  }

  // 只从 upgradeTodo 清除真正已终态（recorded / ambiguous / legacy）的项；仍在 pending 里的留着防过期漏记。
  st.upgradeTodo = st.upgradeTodo.filter(x => !isSettledVersion(recorder, x.version, legacySet));

  const limit = Math.min(resolveBatchSize(batchSize, env), availSlots);
  const projectName = typeof openxSource.projectName === 'function' ? openxSource.projectName() : '';
  const batch = [];
  const inBatch = new Set();
  let upgradeInBatch = 0;
  let historyInBatch = 0;

  // 8. 优先装入跨版升级区间中不在队列的未终态版本（如 5.6.190 -> 5.6.200）。
  for (const x of st.upgradeTodo) {
    if (batch.length >= limit) break;
    if (inBatch.has(x.version) || isPendingVersion(recorder, x.version)) continue;
    inBatch.add(x.version);
    batch.push({ ...x, projectName, kind: 'upgrade-span' });
    upgradeInBatch += 1;
  }

  // 9. 若本批还有余量且历史补偿不在冷静期：补足本批的未记历史公开版本（严格 < current）。
  const unsettledHistory = st.historyDone
    ? []
    : allPublic.filter(x => cmpVersion(x.version, current) < 0 && !isSettledVersion(recorder, x.version, legacySet));
  if (!st.historyDone) {
    if (unsettledHistory.length === 0 && st.upgradeTodo.length === 0) {
      st.historyDone = true;
    } else if (historyReady && batch.length < limit) {
      for (const x of unsettledHistory) {
        if (batch.length >= limit) break;
        if (inBatch.has(x.version) || isPendingVersion(recorder, x.version)) continue;
        const { releasedAt, ...clean } = x;
        inBatch.add(x.version);
        batch.push({ ...clean, projectName, kind: 'history-backfill' });
        historyInBatch += 1;
      }
    }
  }

  if (!batch.length) {
    save();
    return { status: st.historyDone ? 'finished' : 'skipped', recorded: 0, left: unsettledHistory.length + st.upgradeTodo.length, reason: st.historyDone ? '已全部补完' : '暂无需要本轮补记的版本' };
  }

  // 10. 一次性提交给记账器批量执行（仅拉起 1 次无头 Edge）；兼容只有单条 record 的旧测试 mock。
  const recordedVersions = new Set();
  const droppedVersions = new Set();
  let skippedByRecorder = false;
  let ranEdgeFailed = false;

  if (typeof recorder.recordBatch === 'function') {
    let br;
    try {
      br = await recorder.recordBatch(batch, { acquire: true, respectCooldown: true, maxBatch: limit });
    } catch {
      br = { status: 'failed', recorded: 0, failed: batch.length, results: [] };
    }
    if (br && br.status === 'skipped') {
      skippedByRecorder = true;
    } else {
      for (const r of (Array.isArray(br && br.results) ? br.results : [])) {
        if (!r || !r.version) continue;
        if (r.status === 'recorded') recordedVersions.add(plain(r.version));
        else if (r.status === 'ambiguous' || r.sent) droppedVersions.add(plain(r.version));
      }
      if (br && br.ranEdge && (br.needsLogin || br.rateLimited || recordedVersions.size === 0)) {
        ranEdgeFailed = true;
      }
    }
  } else {
    for (const item of batch) {
      if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) { skippedByRecorder = true; break; }
      const d = typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
      if (d && Number(d.pendingCount) >= QUEUE_ROOM) break;
      let r;
      try { r = await recorder.record(item); } catch { r = { status: 'failed' }; }
      if (r && r.status === 'skipped') { skippedByRecorder = true; break; }
      if (r && r.status === 'recorded') recordedVersions.add(plain(item.version));
      else if (r && r.sent) droppedVersions.add(plain(item.version));
      if (r && r.status !== 'recorded' && r.ranEdge) { ranEdgeFailed = true; break; }
    }
  }

  if (skippedByRecorder && recordedVersions.size === 0) {
    save();
    return { status: 'partial', recorded: 0, left: st.upgradeTodo.length + unsettledHistory.length, reason: '记账器暂停或进程退出中' };
  }

  // 11. 结算跨版队列与历史分批进度（仅在实际成功补记历史项后记录历史冷静期，登录失败退避交由记账器管理）。
  const settledThisRound = v => recordedVersions.has(v) || droppedVersions.has(v) || isSettledVersion(recorder, v, legacySet);
  st.upgradeTodo = st.upgradeTodo.filter(x => !settledThisRound(x.version));
  if (historyInBatch > 0 && recordedVersions.size > 0) {
    st.lastHistoryBatchAt = now();
  }
  if (recordedVersions.size > 0) {
    st.lastBatchRecorded = recordedVersions.size;
    st.totalRecorded = (st.totalRecorded || 0) + recordedVersions.size;
    st.lastFinishedAt = now();
  }

  // 重算剩余未终态历史数：只认真正已记账或已标记不重发的终态，绝不把 pending 误当已完成！
  const remainingHistory = st.historyDone
    ? 0
    : allPublic.filter(x => cmpVersion(x.version, current) < 0 && !settledThisRound(x.version)).length;
  if (!st.historyDone && remainingHistory === 0 && !ranEdgeFailed && !skippedByRecorder) {
    st.historyDone = true;
  }

  const left = st.upgradeTodo.length + remainingHistory;
  const finished = left === 0 && st.historyDone;
  save();

  logger.info?.(`[openx-history] 本轮补记完成（${current}）：成功 ${recordedVersions.size}/${batch.length}（跨版 ${upgradeInBatch}，历史 ${historyInBatch}）${left > 0 ? `，剩余 ${left} 个待下次启动分批补` : '，已全部补齐'}`);
  return {
    status: finished ? 'finished' : 'partial',
    recorded: recordedVersions.size,
    attempted: batch.length,
    upgradeCount: upgradeInBatch,
    historyCount: historyInBatch,
    left,
    results: batch.map(b => ({ version: b.version, status: recordedVersions.has(b.version) ? 'recorded' : 'pending' })),
  };
}

// 检查更新界面的温和致谢：显示最近一轮补回的次数（14 天内有效，避免大数字突兀）。
function thanksCount(dataDir, now = Date.now) {
  const st = loadState(path.join(dataDir, STATE_FILE));
  const n = Number(st.lastBatchRecorded) || 0;
  const at = Number(st.lastFinishedAt) || 0;
  return n > 0 && now() - at < 14 * 24 * 60 * 60 * 1000 ? n : 0;
}

module.exports = {
  backfillHistory,
  noteUpgradeSpan,
  collectUpgradeBatch,
  allPublicReleases,
  previousReleases,
  rangeReleases,
  bornAt,
  thanksCount,
  disabled,
  SCHEMA,
  COUNT,
  BATCH_SIZE,
  MAX_BATCH_SIZE,
  HISTORY_COOLDOWN_MS,
  STATE_FILE,
  QUEUE_ROOM,
};
