'use strict';
// 技能正文仍由 weclaw-source 处理。本模块只看用户目录和安装包的公开清单。
// 不加载 JS、不启动 MCP，不把配置值、命令、路径或连接参数带到页面。
const path = require('node:path');
const fs = require('node:fs/promises');

async function entries(dir) {
  try {
    const s = await fs.lstat(dir);
    if (!s.isDirectory() || s.isSymbolicLink()) return [];
    if (path.relative(path.resolve(dir), await fs.realpath(dir))) return [];
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
}

async function manifest(file) {
  const s = await fs.lstat(file);
  if (!s.isFile() || s.isSymbolicLink()) return {};
  if (s.size > 2 * 1024 * 1024) throw Error('size');
  return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

async function weclawCatalog(service, signal) {
  if (signal?.aborted) return { aborted: true };
  if (!service?.homeDir || !path.isAbsolute(service.homeDir)) return { enabled: false, items: [] };
  // 页面先取 list，沿用该次探测到的安装位置；那次没查（技能目录已在）就补查一次，只有这一路等。
  if (!service.lastInstallFile && service.ensureInstallFile) await service.ensureInstallFile();
  if (signal?.aborted) return { aborted: true };
  const found = service.lastInstallFile;
  const install = typeof found === 'string' && path.isAbsolute(found) ? found : '';
  let partial = false;
  async function listDir(dir) {
    if (signal?.aborted) return [];
    try { return await entries(dir); } catch { partial = true; return []; }
  }
  const config = path.join(service.homeDir, '.config', 'weclaw');
  const bases = new Set([path.join(config, 'opencode'), path.join(service.homeDir, '.skillhub', 'workspace'),
    path.join(config, 'package', 'default')]);
  const scenario = path.join(config, 'scenario');
  const dirs = (await listDir(scenario)).filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name).sort().slice(0, 50);
  for (const name of dirs) bases.add(path.join(scenario, name));
  if (install) {
    for (const sub of ['resources/opencode-config/official_configs', 'opencode-config/official_configs'])
      bases.add(path.join(path.dirname(install), sub));
  }
  const items = new Map();
  const decisions = new Set();
  function add(kind, name) {
    if (typeof name !== 'string' || !/^(?:@[\w.-]+\/)?[\w\u4e00-\u9fff][\w.\u4e00-\u9fff-]{0,119}$/.test(name)) return;
    const id = 'weclaw-tools:' + kind + ':' + name.toLowerCase();
    if (items.has(id)) return;
    const type = kind === 'mcp' ? 'MCP 连接器' : '插件';
    items.set(id, { id, kind, name, displayName: name, source: 'weclaw-tools', repoName: '员工助手',
      description: '员工助手' + type, use: 'unavailable', unavailableReason: '请在员工助手中使用',
      deps: [], installedIn: [], companyOnly: true });
  }
  async function read(file, includePlugins) {
    try {
      const m = await manifest(file);
      for (const group of [m?.mcp, m?.mcpServers]) {
        if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
        for (const [name, value] of Object.entries(group)) {
          const key = name.toLowerCase();
          if (decisions.has(key)) continue;
          // 用户目录先于安装包。明确关闭也占位，后续清单不能重新添加。
          if (includePlugins) decisions.add(key);
          if (value && typeof value === 'object' && !Array.isArray(value) && value.enabled !== false) add('mcp', name);
        }
      }
      if (includePlugins && Array.isArray(m?.plugin)) for (const value of m.plugin) {
        if (typeof value === 'string') add('extension', value.replace(/@(?:latest|[0-9][\w.-]*)$/, ''));
      }
    } catch { partial = true; }
  }
  for (const base of bases) {
    if (signal?.aborted) return { aborted: true };
    const files = await listDir(base);
    if (!files.length) continue;
    if (files.some(e => e.isFile() && e.name === 'opencode.json')) await read(path.join(base, 'opencode.json'), true);
    for (const dir of ['plugins','plugin']) {
      for (const e of await listDir(path.join(base, dir))) {
        if (e.isFile() && /\.js$/i.test(e.name)) add('extension', e.name.slice(0, -3));
      }
    }
    for (const dir of await listDir(path.join(base, 'mcps'))) {
      if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
      const root = path.join(base, 'mcps', dir.name);
      for (const e of await listDir(root)) {
        if (signal?.aborted) return { aborted: true };
        if (e.isFile() && /\.json$/i.test(e.name)) await read(path.join(root, e.name), false);
      }
    }
  }
  if (signal?.aborted) return { aborted: true };
  const list = [...items.values()];
  const mcp = list.filter(x => x.kind === 'mcp').length;
  return { ok: !partial, items: list, counts: { plugins: list.length - mcp, mcps: mcp },
    ...(partial ? { error: '部分员工助手清单未读到，请检查文件权限或配置格式' } : {}) };
}
module.exports = { weclawCatalog };
