'use strict';
const { codehubIssue: site } = require('../app-update/openx-config');
const { openMarketPage, networkError } = require('./market-page');
const { createHash } = require('node:crypto');
const { isSafeRelPath } = require('../community-plaza/catalog');
const { validAgcId } = require('./scenes');
const policy = require('./inner-policy');
// 仅查已核实的内源主仓。索引不决定请求地址、安装命令或跳转域名。
const repos = [
  { id: 2063364, label: 'ADO', files: ['market/index.json'] },
  { id: 1666625, label: 'NIS', files: ['.cac-plugin/marketplace.json', '.claude-plugin/marketplace.json'], skills: true },
  { id: 2087482, label: 'DSH', files: [], collections: true },
  { id: 1625083, label: '云服务', files: [], skills: true, mcps: true },
];

async function readRepository(origin, repo) {
  if (location.origin !== origin) return null;
  const get = async (suffix, meta) => {
    const r = await fetch('/api/v4/projects/' + repo.id + suffix, { redirect: 'error', credentials: 'same-origin' });
    if (meta) meta.total = Number(r.headers.get('X-Total'));
    if (!r.ok || !r.headers.get('content-type')?.match(/json|text|octet-stream/)) throw Error('index');
    const s = await r.text();
    if (s.length > 2000000) throw Error('size');
    return JSON.parse(s);
  };
  const info = await get('');
  if (!['public','internal'].includes(info.visibility) || info.default_branch !== 'master') return null;
  const files = [...repo.files];
  const list = [];
  const title = v => String(typeof v === 'string' ? v : v?.['zh-cn'] || v?.zh || v?.en || '').replace(/[\s\x00-\x1f]+/g, ' ').trim().slice(0, 140);
  const addPlugins = (index, market) => {
    if (!Array.isArray(index?.plugins) || (market && (index.format !== 1 || !index.plugins.length))) throw Error('format');
    for (const p of index.plugins) {
      const name = title(p?.name);
      if (!name) continue;
      const row = { name, displayName: title(p.title), description: title(p.description) };
      if (repo.collections || repo.label === 'ADO') {
        // 只收插件说明、区域和版本。地址、下载参数与命令均不从第三方插件读取。
        const versions = Array.isArray(p.versions) ? p.versions : [];
        const latest = versions.filter(v => typeof v?.version === 'string' && /^[\d][\w.+-]{0,39}$/.test(v.version))
          .sort((a, b) => (Number(b.publishTimestamp) || 0) - (Number(a.publishTimestamp) || 0))[0];
        const zones = ['green', 'yellow', 'open'].filter(zone => p.metadata?.labels?.includes?.(zone));
        const requirement = latest?.engines?.dsh;
        if (latest) row.pluginVersion = latest.version;
        if (zones.length) row.zones = zones;
        // 只标记正式索引中标题和同站项目主页一致的开放区项目，不信任下载地址。
        if (market && repo.collections && zones.includes('open') && p.homepage === origin + '/' + row.displayName
            && /^innersource\/[A-Za-z0-9_-][\w.-]*\/[A-Za-z0-9_-][\w.-]*$/.test(row.displayName)) row.openProject = true;
        if (typeof requirement === 'string' && /^[\w.* ~^=<>|+-]{1,42}$/.test(requirement)) row.requiresDsh = requirement;
        if (Array.isArray(p.metadata?.keywords)) row.tags = p.metadata.keywords.filter(k => typeof k === 'string').slice(0, 12).map(title);
      }
      list.push(row);
    }
  };
  let partial = false;
  if (repo.collections) {
    // 正式市场从发布分支读。仍读取用户分享的合集，重名以发布分支为准。
    try {
      const names = await get('/repository/tree?ref=master&per_page=100&path=collections');
      if (!Array.isArray(names) || names.length >= 100) throw Error('collections');
      for (const n of names) if (n.type === 'blob' && /^[a-z0-9_-]+\.json$/i.test(n.name)) files.push('collections/' + n.name);
    } catch { partial = true; }
  }
  for (const file of files) {
    try { addPlugins(await get('/repository/files/' + encodeURIComponent(file) + '/raw?ref=master'), false); }
    catch { partial = true; }
  }
  if (repo.collections) {
    const org = String(origin).replace(/^https?:\/\//i, '').split(/[/?#:]/)[0].toLowerCase().split('.').slice(-2, -1)[0];
    try { addPlugins(await get('/repository/files/' + org + '-all-index.json/raw?ref=deploy'), true); }
    catch { partial = true; }
  }
  // 仅从公开树索引判断是否存在技能入口，不读取正文、附件或安装脚本。
  if (repo.skills) {
    const commit = (await get('/repository/branches/master'))?.commit?.id;
    if (!/^[0-9a-f]{40}$/.test(commit)) return null;
    const prefix = '/repository/tree?recursive=true&per_page=100&ref=' + commit + '&path=skills&page=';
    const meta = {};
    const first = await get(prefix + 1, meta);
    if (!Array.isArray(first) || !Number.isSafeInteger(meta.total) || meta.total < first.length || meta.total > 50000) return null;
    const pages = Math.ceil(meta.total / 100);
    const seen = new Map();
    const append = rows => {
      for (const row of rows) {
        if (typeof row.path !== 'string' || seen.has(row.path)) throw Error('tree');
        seen.set(row.path, { type: row.type, mode: row.mode });
        if (row.type !== 'blob' || !/^skills\/.+\/SKILL\.md$/.test(row.path)) continue;
        const folder = row.path.slice(0, -9);
        list.push({ name: folder.split('/').at(-1), kind: 'skill', description: folder.slice(0, 250), folder });
      }
    };
    append(first);
    for (let page = 2; page <= pages; page += 3) {
      const batch = [];
      for (let p = page; p < page + 3 && p <= pages; p++) batch.push(get(prefix + p));
      for (const rows of await Promise.all(batch)) append(rows);
    }
    if (seen.size !== meta.total) return null;
    const roots = new Map(list.filter(x => x.folder).map(x => [x.folder, x.entries = []]));
    for (const [path, props] of seen) {
      let split = path.lastIndexOf('/');
      while (split > 6) {
        roots.get(path.slice(0, split))?.push({ ...props, rel: path.slice(split + 1) });
        split = path.lastIndexOf('/', split - 1);
      }
    }
  }
  if (repo.mcps) {
    // 只收 mcp 下有独立说明的项目，跳过共享文件和脚本。这里只列目录，不解析命令。
    const tree = await get('/repository/tree?ref=master&per_page=100&path=mcp');
    if (!Array.isArray(tree) || tree.length >= 100) return null;
    for (const row of tree) {
      if (row.type !== 'tree' || !/^[\w.-]+$/.test(row.name) || row.name.startsWith('.')) continue;
      const dir = 'mcp/' + row.name;
      const files = await get('/repository/tree?ref=master&per_page=100&path=' + encodeURIComponent(dir));
      if (files.some(f => f.type === 'blob' && f.name === 'README.md'))
        list.push({ name: row.name, kind: 'mcp', description: dir });
    }
  }
  return { url: info.web_url, list, partial };
}

// 仓库编号仅来自本地清单。路径只从同源目录取得，安装时再用固定提交的树核对。
function skillLocation(item) {
  if (item?.source !== 'inner' || item.kind !== 'skill') return null;
  const repo = repos.find(r => r.skills && item.repoName === r.label);
  const folder = item.folder || item.description;
  if (!repo || typeof folder !== 'string' || !folder.startsWith('skills/') || !isSafeRelPath(folder)
    || typeof item.name !== 'string' || !isSafeRelPath(item.name) || folder.split('/').at(-1) !== item.name
    || /[\uD800-\uDFFF]/u.test(folder)) return null;
  return { repo, folder };
}
// 仅查看目录无需命令行编号。旧缓存也从同源项目和已校验的文件夹生成链接。
function folderLink(location, project) {
  if (!location || typeof project !== 'string' || !URL.canParse(project)) return undefined;
  const url = new URL(project);
  if (url.origin !== site.origin || url.username || url.password || url.search || url.hash
    || !/^\/innersource\/[\w.-]+\/[\w.-]+\/?$/.test(url.pathname)) return undefined;
  return url.origin + url.pathname.replace(/\/$/, '') + '/tree/master/' + location.folder.split('/').map(encodeURIComponent).join('/');
}
function descriptor(item) {
  const location = skillLocation(item);
  if (!location || !validAgcId(item.name)) return null;
  const { repo, folder } = location;
  const key = createHash('sha256').update(folder).digest('hex').slice(0, 16);
  return { id: 'inner:' + repo.id + ':skill:' + item.name + ':' + key, repo: repo.id, name: item.name, folder };
}

const indexes = new WeakMap();
function remember(cloud, record) {
  if (!Array.isArray(record?.items)) return record;
  const origin = cloud.origin?.();
  if (record.origin && origin !== record.origin) return { ok: false, items: [], error: '市场已切换，请刷新' };
  const prior = indexes.get(cloud);
  const refs = new Map();
  const items = record.items.map(row => {
    const ref = descriptor(row);
    if (row.source === 'inner' && row.kind === 'skill' && !row.entryUrl) {
      const entryUrl = folderLink(skillLocation(row), row.repoUrl);
      if (entryUrl) row = { ...row, entryUrl };
    }
    if (!ref || row.packageCheck === 'review') return row;
    refs.set(ref.id, ref);
    // 旧版缓存只有目录名。先标明还需核对，点击时再取当前提交的完整文件树。
    return { ...row, id: ref.id, folder: ref.folder, use: 'ok', packageCheck: row.packageCheck || 'pending', unavailableReason: '' };
  });
  if (!prior || prior.origin !== origin || !record.cached || !prior.at || record.at >= prior.at)
    indexes.set(cloud, { origin, at: record.at, refs });
  return { ...record, items };
}
function resolve(cloud, id) {
  const index = indexes.get(cloud);
  const ref = index?.origin === cloud.origin?.() ? index?.refs.get(id) : null;
  if (!ref) throw new Error('内源目录已变化，请重新搜索或刷新后再安装');
  return ref;
}

function cards(repo, result) {
  const url = new URL(result.url);
  if (url.origin !== site.origin || url.username || url.password || !url.pathname.startsWith('/innersource/')) throw Error('project');
  const items = new Map();
  for (const row of result.list) {
    const name = row.name.trim();
    if (!name || name.length > 120) continue;
    const kind = ['skill', 'mcp'].includes(row.kind) ? row.kind : 'extension';
    const base = { name, source: 'inner', kind, repoName: repo.label, ...(row.folder ? { folder: row.folder } : {}) };
    const ref = descriptor(base);
    const link = folderLink(skillLocation(base), url.href);
    if (link) base.entryUrl = link;
    const id = ref?.id || 'inner:' + repo.id + ':' + kind + ':' + name;
    if (kind === 'extension' && ['ADO', 'DSH'].includes(repo.label)) {
      base.dshPlugin = true;
      const zones = { green: '绿区', yellow: '黄区', open: '开放区' };
      base.zones = Object.keys(zones).filter(k => Array.isArray(row.zones) && row.zones.includes(k)).map(k => zones[k]);
      if (repo.collections && row.openProject === true && base.zones.includes('开放区')
          && /^innersource\/[A-Za-z0-9_-][\w.-]*\/[A-Za-z0-9_-][\w.-]*$/.test(row.displayName))
        base.entryUrl = url.origin + '/' + row.displayName;
      base.tags = ['DSH', ...base.zones, ...(Array.isArray(row.tags) ? row.tags.filter(k => typeof k === 'string').slice(0, 12) : [])];
      if (row.pluginVersion) base.version = row.pluginVersion;
      if (row.requiresDsh) base.requiresDsh = row.requiresDsh;
    }
    let why = base.dshPlugin ? '在 DSH 网页打开「设置」中的「插件市场」，按完整名称搜索，核对适用区域和版本后安装。' : '请按内源仓库说明安装';
    if (ref) {
      try {
        if (row.entries) policy.inspect(row.entries);
        base.packageCheck = row.entries ? 'ready' : 'pending';
        why = '';
      } catch (e) { base.packageCheck = 'review'; why = e.message === policy.invalid ? '目录含兼容性问题，请按原仓库说明安装' : e.message; }
    }
    items.set(id, { ...base, id,
      displayName: row.displayName || name, description: row.description, repoUrl: url.href,
      use: why ? 'unavailable' : 'ok', unavailableReason: why, installedIn: [], deps: [] });
  }
  return [...items.values()];
}

async function readInner(center, signal, progress = () => {}, { pluginsOnly = false } = {}) {
  if (!center?.withPage) return { ok: false };
  return center.withPage({ feature: 'skill-plaza-inner', signal }, async page => {
    const failure = await openMarketPage(page, site.repoUrl, '内源仓库', signal);
    if (failure) return failure;
    const items = [], counts = {}, failed = [];
    let timedOut = 0;
    for (const repo of [...repos].sort((a, b) => Number(!!a.skills) - Number(!!b.skills))) {
      if (pluginsOnly && repo.skills) continue;
      if (signal.aborted || page.closed) return { ok: false, aborted: true };
      try {
        const expression = '(' + readRepository.toString() + ')(' + JSON.stringify(site.origin) + ',' + JSON.stringify(repo) + ')';
        const ev = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, repo.skills ? 120000 : 20000);
        if (ev?.closed || ev?.timeout) { timedOut++; failed.push(repo.label); continue; }
        const result = ev?.result?.result?.value;
        const part = cards(repo, result);
        if (result.partial) failed.push(repo.label);
        counts[repo.label] = part.length;
        items.push(...part);
        if (repo.collections && items.length) progress({ items: items.slice(), counts: { ...counts } });
      } catch { failed.push(repo.label); }
    }
    if (signal.aborted || page.closed) return { ok: false, aborted: true };
    if (timedOut && timedOut === failed.length && !items.length) return networkError('内源仓库');
    return { ok: !failed.length, items, counts, error: failed.length ? failed.join('、') + ' 未同步，请重试' : '' };
  });
}
module.exports = { readInner, readRepository, cards, repos, descriptor, remember, resolve };
