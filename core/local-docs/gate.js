'use strict';
// 本地资料夹 · 启动门面（core/local-docs/gate.js，2026-12-09）。
// 怠速零开销锁 1 / 3：Hub 启动只加载这个文件（只依赖 node:fs、node:path）。
//   - 没有 <HubDataDir>/local-docs/folders.json 时，判断只是一次 fs.existsSync，不读文件、不加载服务、不起本机接口；
//   - 有文件但没有启用中的资料夹，新会话照样不挂 local_docs MCP；
//   - 只有用户打开「规则 › 本地资料夹」或确有启用资料夹的会话要用时，才 require('./service')。
const fs = require('node:fs');
const path = require('node:path');

const DIR_NAME = 'local-docs';
const FOLDERS_FILE = 'folders.json';

function foldersFile(dataDir) { return path.join(String(dataDir || ''), DIR_NAME, FOLDERS_FILE); }

let memo = { file: '', mtimeMs: -1, size: -1, active: false };
function hasActiveFolders(dataDir) {
  if (!dataDir) return false;
  const file = foldersFile(dataDir);
  if (!fs.existsSync(file)) return false;
  try {
    const st = fs.statSync(file);
    if (memo.file === file && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.active;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const active = Array.isArray(cfg?.folders) && cfg.folders.some(f => f && f.enabled !== false && f.path);
    memo = { file, mtimeMs: st.mtimeMs, size: st.size, active };
    return active;
  } catch { return false; }
}

// 资料夹配置刚写过：清掉缓存，下次判断重读文件（不依赖 mtime 精度）
function invalidateActiveCache() { memo = { file: '', mtimeMs: -1, size: -1, active: false }; }

// main.js 用的门面：sessionPlan 接到会话 MCP 提供链上；service() 惰性创建真正的服务。
function createLocalDocsFacade({ dataDir, factory = null, ...serviceOpts } = {}) {
  let svc = null;
  const make = factory || (opts => new (require('./service').LocalDocsService)(opts));
  return {
    dataDir,
    loaded: () => !!svc,
    service() { if (!svc) svc = make({ dataDir, ...serviceOpts }); return svc; },
    hasActiveFolders: () => (svc ? svc.hasActiveFolders() : hasActiveFolders(dataDir)),
    sessionPlan(request, earlierPlan = null) {
      if (!svc && !hasActiveFolders(dataDir)) return earlierPlan;
      return this.service().sessionPlan(request, earlierPlan);
    },
    revokeSession(id) { svc?.revokeSession(id); },
    close() { try { svc?.close(); } catch { /* 退出时无害 */ } },
  };
}

module.exports = { createLocalDocsFacade, hasActiveFolders, invalidateActiveCache, foldersFile, DIR_NAME };
