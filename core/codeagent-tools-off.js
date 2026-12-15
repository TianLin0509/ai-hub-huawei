'use strict';
// 精简档「不加载外接工具」（2026-12-13 产品负责人定：精简默认不加载任何工具，供新用户体验；老用户在启动中心自己选加载）。
// 卡片后台加载哪些 MCP 是整台后台定的，所以做法是：这类会话用一台带禁用名单的后台（--disabled-mcp-servers，CodeAgent ≥1.2616），
// 名字来源（与 core/codeagent-member-mcp.js 同口径，只读不改任何配置文件）：
//   用户目录 .cac.json（全局 + 各项目）、号目录 .cac.json、AI 市场登记（inner-installed.json）、号里已启用插件自带的 MCP
//   （serve 列表里叫 plugin:<插件>:<名字>，两种写法都列上；多列的名字 CodeAgent 不认就是空操作）。
// 哪一类读不到就少禁那一类（照常加载），不报错、不挡建会话。
const fs = require('node:fs');
const path = require('node:path');

const KEEP = Object.freeze(['read-KIA']);
const VALUES = Object.freeze(['none', 'all']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

function readJson(file, fsModule) {
  try {
    const data = JSON.parse(fsModule.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return isObj(data) ? data : null;
  } catch { return null; }
}

function cacNames(file, fsModule) {
  const data = readJson(file, fsModule);
  const out = [];
  if (!data) return out;
  if (isObj(data.mcpServers)) out.push(...Object.keys(data.mcpServers));
  if (isObj(data.projects)) for (const p of Object.values(data.projects)) if (isObj(p) && isObj(p.mcpServers)) out.push(...Object.keys(p.mcpServers));
  return out;
}

// 已启用插件的名字（enabledPlugins 的键去掉 @来源，如 codebase-win@aimarket → codebase-win）。
function enabledPluginNames(configDir, fsModule) {
  const settings = readJson(path.join(configDir, 'settings.json'), fsModule);
  const raw = settings && settings.enabledPlugins;
  const ids = Array.isArray(raw) ? raw.filter(x => typeof x === 'string')
    : isObj(raw) ? Object.entries(raw).filter(([, on]) => on === true).map(([k]) => k) : [];
  return [...new Set(ids.map(id => String(id).split('@')[0]).filter(Boolean))];
}

// 「不加载外接工具」要禁用的名单（已按 validName 过滤、去重排序）。
function toolsOffList({ realHome = '', configDir = '', keep = KEEP, fsModule = fs } = {}) {
  const names = new Set();
  if (realHome) for (const n of cacNames(path.join(realHome, '.cac.json'), fsModule)) names.add(n);
  if (configDir) {
    for (const n of cacNames(path.join(configDir, '.cac.json'), fsModule)) names.add(n);
    try { for (const row of require('./codeagent-market-mcp').readMarketMcpRegistry(configDir, { fsModule }).rows) names.add(row.name); } catch { /* 少禁这一类 */ }
    let pluginServers = [];
    if (pluginServers.length) {
      const plugins = enabledPluginNames(configDir, fsModule);
      for (const server of pluginServers) {
        names.add(server);
        for (const plugin of plugins) names.add(`plugin:${plugin}:${server}`);
      }
    }
  }
  const keepSet = new Set((keep || []).map(k => String(k).toLowerCase()));
  // 白名单也认插件形式的名字（plugin:<插件>:<服务>，Codex 复核 P2）：按最后一段服务名比。
  const kept = n => keepSet.has(String(n).toLowerCase()) || keepSet.has(String(n).split(':').pop().toLowerCase());
  return require('./codeagent-market-mcp').serveDisabledMcp([...names].filter(n => !kept(n)));
}

// 建会话参数里的选择：'none' 不加载（只留白名单）、'all' 照常（用到才启动）；其余当没选。
function normalizeTools(value) { return VALUES.includes(value) ? value : ''; }

// 建会话时实际生效的选择（主进程统一定，Codex 复核 P1）：明确选过的照选的；新建且任务档是精简 → 'none'；
// 其余（标准、没有任务档、恢复与改建没带的）返回 ''，按「加载」处理，与改动前一样。
function effectiveTools(opts = {}, { kind = 'codeagent', freshLaunch = false } = {}) {
  const explicit = normalizeTools(opts && opts.codeagentTools);
  if (explicit) return explicit;
  if (freshLaunch && require('./task-mode').modeFor({ ...(opts || {}), kind }) === 'lean') return 'none';
  return '';
}

module.exports = { KEEP, VALUES, toolsOffList, normalizeTools, effectiveTools, enabledPluginNames };
