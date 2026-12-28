'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { buildPlan, toItem, normStats } = require('./agentcenter-cloud');
const DAY = 24 * 3600 * 1000;

// 一个临时页依次读各页，同一页最多三路。统计是全站口径，不能用来判断翻页结束。
function planFor(page, done) {
  const plan = buildPlan({ stats: page === 1, skills: done.skills ? 0 : 500, mcps: 0, page });
  if (!done.mcps) {
    const [mcp] = buildPlan({ mcps: 200, page });
    mcp.take = mcp.body.pageSize = 200;
    plan.push(mcp);
  }
  if (!done.extensions) plan.push({ key: 'extensions', kind: 'extension', take: 200,
    url: '/mcpService/internal/extension/v1/query',
    body: { pageNum: page, pageSize: 200, sortField: 'RELEVANCE', sortOrder: 'DESC' } });
  return plan;
}

async function crawl(read, signal, progress) {
  const done = {}, counts = {}, totals = {}, seen = new Set(), items = [], preview = [];
  let stats = null;
  for (let page = 1; ; page++) {
    const plan = planFor(page, done);
    if (!plan.length) return { ok: true, items, stats, counts, totals };
    if (signal.aborted) return { ok: false, aborted: true };
    const result = await read(plan);
    if (!result.ok) return result;
    const rows = JSON.parse(result.text).results;
    for (const p of plan) {
      const r = rows.find(x => x.key === p.key);
      if (p.kind === 'stats') { stats = normStats(r?.stats); continue; }
      if (r?.login) return { ok: false, needsLogin: true };
      if (r?.status !== 200 || !Array.isArray(r.rows) || !Number.isSafeInteger(r.total) || r.total < (totals[p.key] || 0)
        || (r.page != null && Number(r.page) !== page)) return { ok: false };
      const size = Number(r.size) || p.take;
      const offset = counts[p.key] || 0;
      if (size > p.take || size < 1 || (page - 1) * size !== offset ||
        r.rows.length !== Math.max(0, Math.min(size, r.total - offset))) return { ok: false };
      const previous = seen.size;
      let taken = 0;
      for (const raw of r.rows) {
        if (!raw || typeof raw !== 'object') continue;
        let item = toItem(raw, p.kind);
        // 目录允许的名称比命令行宽。保留可检索的记录，不向安装器传入无效参数。
        if (!item) {
          const name = String(raw.skillId || raw.mcpId || raw.extensionId || raw.name || '').trim();
          if (!name || name.length > 250 || /[\x00-\x1f]/.test(name)) continue;
          item = { id: 'readonly:' + p.kind + ':' + name, name, kind: p.kind, source: 'cloud',
            displayName: String(raw.displayName || raw.name || name).slice(0, 80),
            description: String(raw.latestDescription || '').slice(0, 90), use: 'unavailable',
            unavailableReason: '该编号暂不支持命令行安装，请在官方市场查看', deps: [], installedIn: [] };
        }
        if (seen.has(item.id)) continue;
        seen.add(item.id); items.push(item);
        if (page === 1 && taken++ < 30) preview.push(item);
      }
      totals[p.key] = r.total;
      counts[p.key] = offset + r.rows.length;
      done[p.key] = counts[p.key] >= r.total;
      if (r.rows.length && previous === seen.size) return { ok: false };
    }
    progress({ stats, counts: { ...counts }, totals: { ...totals }, ...(page === 1 ? { items: preview } : {}) });
  }
}

// 大目录独立存放，避免社区首页和按词搜索反复解析它。失败/取消不替换完整快照。
const snapshotFile = (cloud, name) => cloud.dataDir && path.join(cloud.dataDir, 'skill-plaza-' + name + '-v1.json');
async function cached(cloud, name) {
  if (!cloud?.status().enabled || !['official', 'inner'].includes(name)) return null;
  const file = snapshotFile(cloud, name);
  if (!file) return null;
  try {
    const j = JSON.parse(await fs.readFile(file, 'utf8'));
    if (j.origin !== cloud.origin() || !j.ok || !Number.isFinite(j.at) || j.at > cloud.now()
      || !Array.isArray(j.items) || j.items.length !== j.length) return null;
    return { ...j, cached: true, stale: cloud.now() - j.at >= DAY };
  } catch { return null; } // 无快照或本地缓存损坏时，调用方按需重新查询。
}
async function snapshot(cloud, name, refresh, signal, notify, load) {
  const origin = cloud.origin();
  const file = snapshotFile(cloud, name);
  const old = await cached(cloud, name);
  if (signal.aborted) return { aborted: true };
  if (old && !refresh && cloud.now() - old.at < DAY) return { ...old, cached: true };
  if (old) notify({ ...old, cached: true, stale: true });
  let next;
  try {
    next = await load(p => {
      // 内源的第一批插件只用于首次预览。有完整旧目录时保留它，直到新目录全量读取成功。
      if (old && name === 'inner') return;
      notify(old ? { ...p, items: undefined } : p);
    });
  }
  catch { next = { ok: false }; }
  if (signal.aborted || cloud.origin() !== origin) return { aborted: true };
  if (!next?.ok) return { ok: false, stale: !!old, ...(next?.needsLogin ? { needsLogin: true } : {}), ...(!old && next?.items?.length ? { items: next.items } : {}),
    error: next?.needsLogin ? '需要登录 w3' : next?.error || '目录未同步完整' };
  const record = { ...next, origin, length: next.items.length, at: cloud.now() };
  if (file) {
    const tmp = file + '.' + require('node:crypto').randomUUID() + '.tmp';
    try {
      await fs.mkdir(cloud.dataDir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(record), { flag: 'wx' });
      if (signal.aborted) return { aborted: true };
      await fs.rename(tmp, file);
    } catch { record.error = '目录已更新，未能保存离线缓存'; }
    finally { await fs.unlink(tmp).catch(() => {}); }
  }
  return record;
}

function catalog(cloud, { source, refresh, signal, notify }) {
  if (!cloud?.status().enabled) return { enabled: false, items: [] };
  if (source === 'inner') {
    const inner = require('./inner-catalog');
    const remember = result => inner.remember(cloud, result);
    return snapshot(cloud, 'inner', refresh, signal, part => notify(remember(part)),
      progress => inner.readInner(cloud.centerFn(), signal, progress)).then(remember);
  }
  return snapshot(cloud, 'official', refresh, signal, notify,
    progress => cloud.withMarket(signal, read => crawl(read, signal, progress)));
}
module.exports = { catalog, crawl, planFor, cached };
