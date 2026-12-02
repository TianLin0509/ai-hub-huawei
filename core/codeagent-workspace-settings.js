'use strict';
// CodeAgent 自动会话自管工作区的局部模型配置清理（2026-12-02）：
// CodeAgent CLI 会把实际模型写进当前工作目录的 .cac/settings.local.json，且带 --setting-sources user 启动时
// 仍可能读取它并把旧模型回写进全局 ~/.cac/settings.json。模型下线后，Hub 自己创建的隐藏自动工作区里若还残留
// 失效模型，自动会话每次定时启动都会把全局默认模型翻回失效值。
//
// 安全边界：
//   - 只处理 Hub 自己创建并管理的自动工作区目录，绝不碰用户自己的项目目录与账号配置目录；
//   - 仅在模型清单权威且命中「不在清单里（且非自配供应商模型）」或「带 --settings 启动但工作区写了别的模型」时清理；
//   - 修改前保留原文件备份，仅移除冲突/失效的 model（及工作区里随之残留的 provider），原子替换写盘。
const fs = require('node:fs');
const path = require('node:path');

const BACKUP_PREFIX = '.hub-model-sanitize-';
const KEEP_BACKUPS = 5;

function stamp(now) {
  const d = new Date(Number(now) + 8 * 3600000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`;
}

function canonical(dir, fsModule = fs) {
  if (!dir) return '';
  return require('./codeagent-config').canonicalDir(dir, { fsModule });
}

function sameDir(a, b, fsModule = fs) {
  if (!a || !b) return false;
  return canonical(a, fsModule) === canonical(b, fsModule);
}

function strictlyInside(child, parent, fsModule = fs) {
  if (!child || !parent) return false;
  const c = canonical(child, fsModule), p = canonical(parent, fsModule);
  if (!c || !p || c === p) return false;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const base = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(base);
}

function insideOrSame(child, parent, fsModule = fs) {
  return sameDir(child, parent, fsModule) || strictlyInside(child, parent, fsModule);
}

function readJsonQuiet(file, fsModule = fs) {
  try {
    const raw = fsModule.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

// 收集 Hub 自管的自动会话工作区目录（不碰用户项目目录）：
//   exact：单目录自动工作区（助理工作区、PPT 工作区、论坛摘要工作区等）；
//   parents：按子任务/分身划分的父目录（其直接或深层子目录属于 Hub 自管自动工作区）。
function managedWorkspaceDirs(dataDir, { fsModule = fs } = {}) {
  if (!dataDir) return { exact: [], parents: [] };
  const exact = [];
  const parents = [];
  const addExact = d => { if (typeof d === 'string' && d.trim() && path.isAbsolute(d.trim())) exact.push(path.resolve(d.trim())); };
  const addParent = d => { if (typeof d === 'string' && d.trim() && path.isAbsolute(d.trim())) parents.push(path.resolve(d.trim())); };

  const assistantDefault = path.join(dataDir, 'company-assistant');
  addExact(path.join(assistantDefault, 'workspace'));
  addExact(path.join(assistantDefault, 'ppt-workspace'));
  addExact(path.join(dataDir, 'company-forum', 'workspace'));
  addParent(path.join(dataDir, 'avatar'));
  addParent(path.join(dataDir, 'assistant-runtime'));

  const assistantSettings = readJsonQuiet(path.join(assistantDefault, 'settings.json'), fsModule);
  if (assistantSettings) {
    const roots = [assistantSettings.dataRoot, assistantSettings.dataRootActive,
      ...(Array.isArray(assistantSettings.dataRootHistory) ? assistantSettings.dataRootHistory : [])];
    for (const root of roots) {
      if (typeof root === 'string' && root.trim() && path.isAbsolute(root.trim())) {
        addExact(path.join(path.resolve(root.trim()), 'workspace'));
        addExact(path.join(path.resolve(root.trim()), 'ppt-workspace'));
      }
    }
    const pptDir = assistantSettings.ppt && typeof assistantSettings.ppt.workDir === 'string' ? assistantSettings.ppt.workDir.trim() : '';
    if (pptDir && path.isAbsolute(pptDir)) addExact(path.join(path.resolve(pptDir), 'ppt-workspace'));
  }

  try {
    const workRoot = require('./work-file-root');
    if (workRoot.current()) {
      addExact(workRoot.directory('assistant-workspace', path.join(assistantDefault, 'workspace')));
      addParent(workRoot.directory('analysis-workspaces', path.join(dataDir, 'assistant-runtime')));
    }
    for (const prev of workRoot.previousDirectories('assistant-workspace', '')) addExact(prev);
    for (const prev of workRoot.previousDirectories('analysis-workspaces', '')) addParent(prev);
  } catch { /* work-file-root 不可用时只看数据目录 */ }

  const dedupe = list => {
    const seen = new Set(), out = [];
    for (const d of list) {
      const key = canonical(d, fsModule);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out;
  };
  return { exact: dedupe(exact), parents: dedupe(parents) };
}

function isManagedAutoWorkspace(cwd, { dataDir, personalDir = '', fsModule = fs } = {}) {
  if (!cwd || !dataDir) return false;
  // 绝不把账号配置目录或包含账号配置目录的上级目录当作可清理工作区。
  if (personalDir && (insideOrSame(cwd, personalDir, fsModule) || insideOrSame(personalDir, cwd, fsModule))) return false;
  const { exact, parents } = managedWorkspaceDirs(dataDir, { fsModule });
  return exact.some(dir => sameDir(cwd, dir, fsModule)) || parents.some(dir => strictlyInside(cwd, dir, fsModule));
}

// 模型是否在账号权威权限清单里（或属于账号 settings.json 里自配供应商的模型）。
// 沿用 session-model-pin / codeagent-personal-model 的一致口径：区分主小版本，不误判自配模型与同模型不同写法。
function isPermittedModel(model, { models = [], authoritative = false, configDir = '', fsModule = fs } = {}) {
  const raw = String(model || '').trim();
  if (!raw) return false;
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  if (!authoritative || !list.length) return true;
  const lower = raw.toLowerCase();
  const bare = lower.replace(/^(?:w3|built-in|builtin)\//i, '');
  if (list.some(id => {
    const candidate = String(id).toLowerCase();
    return candidate === lower || candidate === bare || candidate === `${bare}-auto`;
  })) return true;
  try {
    if (require('./model-name-match').findSame(raw, list)) return true;
  } catch { /* 回退到前面的精确与去前缀匹配 */ }
  if (configDir) {
    try {
      const custom = require('./codeagent-models').settingsProviderModels(configDir, fsModule);
      if (custom.some(row => String(row.id || '').toLowerCase() === lower)) return true;
    } catch { /* 读不到自配供应商时只按清单 */ }
  }
  return false;
}

function atomicWriteJson(file, value, fsModule = fs) {
  const tmp = `${file}.hub-sanitize-${process.pid}-${Date.now()}.tmp`;
  fsModule.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try {
    require('./claude-project-trust').renameWithRetrySync(tmp, file, { fsImpl: fsModule });
  } catch (error) {
    try { fsModule.unlinkSync(tmp); } catch { /* 临时文件已不在 */ }
    throw error;
  }
}

function pruneBackups(dir, baseName, fsModule = fs) {
  try {
    const prefix = `${baseName}${BACKUP_PREFIX}`;
    const names = fsModule.readdirSync(dir).filter(n => n.startsWith(prefix)).sort();
    for (const old of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) {
      try { fsModule.rmSync(path.join(dir, old), { force: true }); } catch { /* 清理失败不影响主流程 */ }
    }
  } catch { /* 目录不可读 */ }
}

// 清理单个 settings.json / settings.local.json 中失效（不在权威清单内）或与本次目标冲突的 model。
// 仅动 model（以及 clearProvider=true 时一并清理残留的 provider），保留其余字段并留备份。
function sanitizeSettingsFile(file, {
  allowed = [],
  authoritative = false,
  targetModel = '',
  configDir = '',
  removeConflict = false,
  clearProvider = false,
  now = Date.now(),
  fsModule = fs,
} = {}) {
  let raw;
  try { raw = fsModule.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error && error.code === 'ENOENT') return { file, changed: false, exists: false };
    return { file, changed: false, exists: true, error: error.message || String(error) };
  }
  let parsed;
  try {
    const trimmed = String(raw).replace(/^\uFEFF/, '').trim();
    parsed = trimmed ? JSON.parse(trimmed) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { file, changed: false, exists: true, error: '配置不是 JSON 对象' };
    }
  } catch (error) {
    return { file, changed: false, exists: true, error: '配置 JSON 解析失败：' + (error.message || String(error)) };
  }
  const currentModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (!currentModel) return { file, changed: false, exists: true, model: '' };

  const unpermitted = !!(authoritative && Array.isArray(allowed) && allowed.length > 0
    && !isPermittedModel(currentModel, { models: allowed, authoritative: true, configDir, fsModule }));
  const conflict = !!(removeConflict && targetModel && currentModel.toLowerCase() !== String(targetModel).trim().toLowerCase());
  if (!unpermitted && !conflict) return { file, changed: false, exists: true, model: currentModel };

  const dir = path.dirname(file), base = path.basename(file);
  const backupName = `${base}${BACKUP_PREFIX}${stamp(now)}`;
  try { fsModule.writeFileSync(path.join(dir, backupName), raw, 'utf8'); }
  catch (error) { return { file, changed: false, exists: true, model: currentModel, error: '写备份失败：' + (error.message || String(error)) }; }

  const next = { ...parsed };
  delete next.model;
  let clearedProvider = false;
  if (clearProvider && typeof next.provider === 'string') {
    delete next.provider;
    clearedProvider = true;
  }
  try { atomicWriteJson(file, next, fsModule); }
  catch (error) { return { file, changed: false, exists: true, model: currentModel, error: '写回失败：' + (error.message || String(error)) }; }
  pruneBackups(dir, base, fsModule);
  return {
    file,
    changed: true,
    exists: true,
    before: currentModel,
    reason: unpermitted ? 'unpermitted' : 'conflict',
    clearedProvider,
    backup: backupName,
  };
}

// 启动自动会话前清理 Hub 自管工作区下的 .cac/settings(.local).json。
function sanitizeWorkspaceCac(cwd, {
  dataDir,
  configDir = '',
  allowed = [],
  authoritative = false,
  targetModel = '',
  removeConflict = false,
  sessionId = '',
  now = Date.now(),
  fsModule = fs,
} = {}) {
  if (!isManagedAutoWorkspace(cwd, { dataDir, personalDir: configDir, fsModule })) {
    return { managed: false, cleaned: [], errors: [] };
  }
  // 只有权威清单已知时才动手，避免新装未探测时误清。
  if (!authoritative || !Array.isArray(allowed) || !allowed.length) {
    return { managed: true, cleaned: [], errors: [] };
  }
  const cacDir = path.join(cwd, '.cac');
  const cleaned = [], errors = [];
  for (const name of ['settings.local.json', 'settings.json']) {
    const r = sanitizeSettingsFile(path.join(cacDir, name), {
      allowed, authoritative, targetModel, configDir, removeConflict, clearProvider: true, now, fsModule,
    });
    if (r.changed) {
      cleaned.push(r);
      try {
        require('./codeagent-models').appendModelLog(dataDir, {
          event: 'workspace-model-sanitized',
          ...(sessionId ? { session: String(sessionId).slice(0, 8) } : {}),
          workspace: path.basename(cwd),
          file: name,
          before: r.before,
          target: targetModel || '-',
          reason: r.reason,
        });
      } catch { /* 只影响日志 */ }
    } else if (r.error) {
      errors.push({ file: name, error: r.error });
    }
  }
  return { managed: true, cleaned, errors };
}

// 枚举所有已存在的 Hub 自管自动工作区并清理其中失效（不在权威清单内）的局部模型配置。
function sanitizeAllManagedWorkspaces({
  dataDir,
  personalDir = '',
  allowed = [],
  authoritative = false,
  now = Date.now(),
  fsModule = fs,
} = {}) {
  if (!dataDir || !authoritative || !Array.isArray(allowed) || !allowed.length) {
    return { cleaned: [], errors: [] };
  }
  const { exact, parents } = managedWorkspaceDirs(dataDir, { fsModule });
  const candidates = [...exact];
  const walkParent = (dir, depth) => {
    if (depth <= 0) return;
    let entries;
    try { entries = fsModule.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.cac' || entry.name === '.git' || entry.name === 'node_modules') continue;
      const child = path.join(dir, entry.name);
      candidates.push(child);
      walkParent(child, depth - 1);
    }
  };
  for (const parent of parents) walkParent(parent, 3);
  const seen = new Set(), cleaned = [], errors = [];
  for (const dir of candidates) {
    const key = canonical(dir, fsModule);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try { if (!fsModule.existsSync(path.join(dir, '.cac'))) continue; } catch { continue; }
    const res = sanitizeWorkspaceCac(dir, {
      dataDir, configDir: personalDir, allowed, authoritative, targetModel: '', removeConflict: false, now, fsModule,
    });
    cleaned.push(...res.cleaned);
    errors.push(...res.errors);
  }
  return { cleaned, errors };
}

module.exports = {
  BACKUP_PREFIX,
  managedWorkspaceDirs,
  isManagedAutoWorkspace,
  isPermittedModel,
  sanitizeSettingsFile,
  sanitizeWorkspaceCac,
  sanitizeAllManagedWorkspaces,
};
