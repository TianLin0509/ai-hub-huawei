'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 只把明确安装到 DSH 的技能提供给会话，不共享其他工具的用户目录、账号或 MCP 凭据。
function dshSkillRoot(dataDir) {
  return dataDir && path.isAbsolute(dataDir) ? path.join(dataDir, 'skill-plaza', 'dsh', 'skills') : '';
}
const LEGACY_CORE = '0.2.1-rc.2';
const LEGACY_TUI = '@deepseek-harness-tui/dsh-tui';
const SKILL_PLUGIN = '@deepseek-ai/dsh-skill-filesystem';

// 仅支持验过的整套托管运行时。读取实际包清单，不执行插件，也不按版本范围推断其他旧版。
function marketMode({ modules, entryPath, tuiPackage, split, inner } = {}, io = fs, env = process.env) {
  // 用户自己装的内源 DSH：按试跑读到的版本判，不读它的包。
  if (inner) { const m = /^(\d+)\.(\d+)\./.exec(inner.version || ''); return m && (+m[1] > 0 || +m[2] >= 3) ? 'default' : null; }
  let root = modules;
  if (!root && entryPath) {
    let dir = path.dirname(entryPath);
    for (let i = 0; i < 6; i++, dir = path.dirname(dir)) {
      if (path.basename(dir) === 'node_modules') { root = dir; break; }
    }
  }
  if (!root || !path.isAbsolute(root)) return null;
  try {
    const read = name => JSON.parse(io.readFileSync(path.join(root, name, 'package.json'), 'utf8'));
    const { name, version } = read('@deepseek-ai/dsh');
    const v = /^(\d+)\.(\d+)\.\d+(?:[-+].*)?$/.exec(version);
    if (v && (+v[1] > 0 || +v[2] >= 3)) return 'default';
    if (version !== LEGACY_CORE || name !== '@deepseek-ai/dsh' || split || (tuiPackage && tuiPackage !== LEGACY_TUI)) return null;
    const managed = require('../cli-tools/registry').managedDshRoot(env);
    if (!managed || path.relative(path.join(managed, 'node_modules'), root)) return null;
    if (entryPath && path.relative(path.join(root, '@deepseek-ai/dsh/lib/bin.js'), entryPath)) return null;
    if (io.existsSync(path.join(root, '@deepseek-ai/dsh-tui/package.json'))) return null;
    for (const pkg of [LEGACY_TUI, '@deepseek-ai/dsh-base', SKILL_PLUGIN, '@deepseek-ai/dsh-tool-skill']) {
      const manifest = read(pkg);
      if (manifest.name !== pkg || manifest.version !== (pkg === LEGACY_TUI ? '0.16.1' : LEGACY_CORE)) return null;
      const entry = pkg === LEGACY_TUI || pkg === '@deepseek-ai/dsh-base' ? 'cordis.patch.yml' : 'lib/index.js';
      if (!io.statSync(path.join(root, pkg, entry)).isFile()) return null;
    }
    return 'dedicated';
  } catch { return null; }
}
function acceptsMarketSkills(runtime, io = fs, env = process.env) {
  return !!marketMode(runtime, io, env);
}
function marketSkillPatch(runtime, dir, env) {
  const mode = marketMode(runtime, fs, env);
  if (!mode) return null;
  if (mode === 'default') return { id: 'skill-filesystem', config: { customSkillDirs: [dir] } };
  if (runtime.tuiPackage !== LEGACY_TUI || !runtime.modules || !runtime.entryPath) return null;
  // 终端 0.16.1 的 bundle 禁用了默认提供方。两种会话都只额外挂载市场目录，保留原生默认策略。
  return { insert: [{ id: 'hub-market-skills', name: SKILL_PLUGIN,
    config: { providerName: 'hub-market', includeDefaultRoots: false, customSkillDirs: [dir] } }] };
}
function dshTarget(dataDir, homeDir, io = fs) {
  const dir = dshSkillRoot(dataDir);
  if (!dir) return [];
  let present = false, currentHome = false, env = {};
  try {
    currentHome = path.resolve(homeDir) === path.resolve(require('node:os').homedir());
    env = currentHome
      ? { ...process.env, CLAUDE_HUB_DATA_DIR: dataDir } : { AI_HUB_CLI_TOOLS_DIR: path.join(dataDir, 'tools') };
    if (env.AI_HUB_DSH_CLI_ROOT) {
      // 指定运行时时沿用会话启动的选择逻辑，工具缓存目录不应遮住已配置的运行时。
      present = acceptsMarketSkills(require('../dsh-cli-profile').resolveDshCliRuntime({}, env), io, env);
    } else {
      const managed = require('../cli-tools/registry').managedDshRoot(env);
      const entryPath = !env.AI_HUB_CLI_TOOLS_DIR && require('../harness-locator').quick?.('dsh')?.form?.script;
      const managedRuntime = { modules: managed && path.join(managed, 'node_modules') };
      const mode = marketMode(entryPath ? { entryPath } : managedRuntime, io, env);
      // PATH 上的半套旧版可能先被发现，但启动会优先用一键修复后的完整托管包。
      const checkLaunch = currentHome && (mode === 'dedicated' ||
        (!mode && entryPath && managed && marketMode(managedRuntime, io, env) === 'dedicated'));
      present = checkLaunch
        ? acceptsMarketSkills(require('../dsh-cli-profile').resolveDshCliRuntime({}, env), io, env)
        : !!mode;
    }
  } catch { /* 未检测到安装 */ }
  // 只装了自己那份内源 DSH：卡片会话用它，技能照样带得进去。
  if (!present && currentHome) { try { present = acceptsMarketSkills(require('../dsh-cli-profile').resolveDshCliRuntime({}, env, { card: true }), io, env); } catch { /* 没装 */ } }
  return [{ id: 'dsh', label: 'DSH', present, dir }];
}
function installedDshRoot(dataDir) {
  const dir = dshSkillRoot(dataDir);
  if (!dir) return '';
  try {
    if (!fs.lstatSync(dir).isDirectory()) return '';
    if (require('./installer').targetChainProblem(fs, dir, '')) return '';
    return dir;
  } catch { return ''; }
}
module.exports = { dshSkillRoot, dshTarget, installedDshRoot, acceptsMarketSkills, marketSkillPatch };
