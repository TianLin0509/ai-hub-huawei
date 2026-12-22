'use strict';
const { codehubIssue: site } = require('../app-update/openx-config');
const { openMarketPage, networkError } = require('./market-page');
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
  if (repo.collections) {
    const names = await get('/repository/tree?ref=master&per_page=100&path=collections');
    if (!Array.isArray(names) || names.length >= 100) return null;
    for (const n of names) if (n.type === 'blob' && /^[a-z0-9_-]+\.json$/i.test(n.name)) files.push('collections/' + n.name);
  }
  const list = [];
  const title = v => String(typeof v === 'string' ? v : v?.['zh-cn'] || v?.zh || v?.en || '').slice(0, 120);
  for (const file of files) {
    const index = await get('/repository/files/' + encodeURIComponent(file) + '/raw?ref=master');
    if (!Array.isArray(index.plugins)) return null;
    for (const p of index.plugins) list.push({ name: title(p.name), displayName: title(p.title), description: title(p.description) });
  }
  // 仅从公开树索引判断是否存在技能入口，不读取正文、附件或安装脚本。
  if (repo.skills) {
    const prefix = '/repository/tree?recursive=true&per_page=100&ref=master&path=skills&page=';
    const meta = {};
    const first = await get(prefix + 1, meta);
    if (!Array.isArray(first) || !Number.isSafeInteger(meta.total) || meta.total < first.length || meta.total > 50000) return null;
    const pages = Math.ceil(meta.total / 100);
    const seen = new Set();
    const append = rows => {
      for (const row of rows) {
        if (typeof row.path !== 'string' || seen.has(row.path)) throw Error('tree');
        seen.add(row.path);
        if (row.type !== 'blob' || !/^skills\/.+\/SKILL\.md$/.test(row.path)) continue;
        const folder = row.path.slice(0, -9);
        list.push({ name: folder.split('/').at(-1), kind: 'skill', description: folder.slice(0, 250) });
      }
    };
    append(first);
    for (let page = 2; page <= pages; page += 3) {
      const batch = [];
      for (let p = page; p < page + 3 && p <= pages; p++) batch.push(get(prefix + p));
      for (const rows of await Promise.all(batch)) append(rows);
    }
    if (seen.size !== meta.total) return null;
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
  return { url: info.web_url, list };
}

function cards(repo, result) {
  const url = new URL(result.url);
  if (url.origin !== site.origin || url.username || url.password || !url.pathname.startsWith('/innersource/')) throw Error('project');
  const items = new Map();
  for (const row of result.list) {
    const name = row.name.trim();
    if (!name || name.length > 120) continue;
    const kind = ['skill', 'mcp'].includes(row.kind) ? row.kind : 'extension';
    const id = 'inner:' + repo.id + ':' + kind + ':' + name;
    items.set(id, { id, name, source: 'inner', kind, repoName: repo.label,
      displayName: row.displayName || name, description: row.description, repoUrl: url.href,
      use: 'unavailable', unavailableReason: '请按内源仓库说明安装', installedIn: [], deps: [] });
  }
  return [...items.values()];
}

async function readInner(center, signal) {
  if (!center?.withPage) return { ok: false };
  return center.withPage({ feature: 'skill-plaza-inner', signal }, async page => {
    const failure = await openMarketPage(page, site.repoUrl, '内源仓库', signal);
    if (failure) return failure;
    const items = [], counts = {}, failed = [];
    let timedOut = 0;
    for (const repo of repos) {
      if (signal.aborted || page.closed) return { ok: false, aborted: true };
      try {
        const expression = '(' + readRepository.toString() + ')(' + JSON.stringify(site.origin) + ',' + JSON.stringify(repo) + ')';
        const ev = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, repo.skills ? 120000 : 20000);
        if (ev?.closed || ev?.timeout) { timedOut++; failed.push(repo.label); continue; }
        const part = cards(repo, ev?.result?.result?.value);
        counts[repo.label] = part.length;
        items.push(...part);
      } catch { failed.push(repo.label); }
    }
    if (signal.aborted || page.closed) return { ok: false, aborted: true };
    if (timedOut === repos.length) return networkError('内源仓库');
    return { ok: !failed.length, items, counts, error: failed.length ? failed.join('、') + ' 未同步，请重试' : '' };
  });
}
module.exports = { readInner, cards, repos };
