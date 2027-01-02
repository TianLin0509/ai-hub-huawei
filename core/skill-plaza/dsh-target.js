'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { envGet } = require('../harness-locator/specs');

// 市场技能单独保存，用户原生目录只交给技能发现插件。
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
function sessionSkillPatch(runtime, dataDir, env, unified, card) {
  const dir = installedDshRoot(dataDir);
  const market = dir ? marketSkillPatch(runtime, dir, env) : null;
  const patches = market ? [market] : [];
  const mode = unified && marketMode(runtime, fs, env);
  if (!mode) return { patches };
  const roots = personalSkillRoots(env, dir);
  if (!Object.keys(roots).length) return { patches };
  if (mode === 'default') {
    return { roots, patches: [{ id: 'skill-filesystem', config: { ...market?.config, ...roots } }] };
  }
  if (card) {
    patches.push({ id: 'skill-filesystem', config: roots });
  } else {
    // 旧终端禁用了默认提供方。沿用独立实例，交给原生插件处理项目和个人目录的优先级。
    const provider = market?.insert[0] || { id: 'hub-market-skills', name: SKILL_PLUGIN,
      config: { providerName: 'hub-market' } };
    Object.assign(provider.config, roots, { includeDefaultRoots: true });
    if (!market) patches.push({ insert: [provider] });
  }
  return { patches, roots };
}
function personalSkillRoots(env,dir) {
  const home = envGet(env, 'USERPROFILE') || envGet(env, 'HOME');
  const roots = {};
  // Keep DSH_HOME (history, credentials and model settings) isolated. The
  // filesystem provider alone resolves its normal user roots and priorities.
  for (const [key, override, folder] of [
    ['dshHome', envGet(env, 'DSH_HOME'), '.dsh'], ['agentsHome', envGet(env, 'DSH_AGENTS_HOME'), '.agents'],
  ]) {
    const parent = override || (home && path.join(home, folder));
    if (!parent || !path.isAbsolute(parent)) continue;
    const skills = path.join(parent, 'skills');
    if (dir && !path.relative(dir, skills)) continue;
    try {
      if (fs.statSync(skills).isDirectory()) roots[key] = parent;
    } catch (error) {
      // The native provider watches the nearest existing ancestor. Keep a
      // missing root in the launch config without creating user directories.
      if (error.code === 'ENOENT') roots[key] = parent;
      // A link loop or an offline share must not block session startup.
      // Skip that root only. Keep surfacing errors unrelated to filesystem I/O.
      else if (error.syscall !== 'stat' && !['ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return roots;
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
// DSH 0.2.1 与 0.3.0 的技能加载器都会忽略名称不合规的条目。仅处理新建、已校验的 DSH 暂存副本。
// 能识别的名称、其他元数据、附件和正文逐字保留。不读取或执行用户装的 DSH 模块。
const dshNameFormat = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function adaptStagedName(dir, id, io = fs) {
  const file = path.join(dir, 'SKILL.md');
  const st = io.lstatSync(file);
  if (!st.isFile() || st.nlink > 1) throw Error('DSH 技能入口含链接，未写入');
  if (st.size > 8 * 1024 * 1024) return ''; // 超过内源单文件上限的大文档不自动改写
  const bytes = io.readFileSync(file);
  const raw = bytes.toString('utf8');
  const head = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!head) return '';
  const rows = [...head[2].matchAll(/^(name[ \t]*:[ \t]*)([^\r\n]*)/gm)];
  if (rows.length !== 1) return '';
  const [, prefix, value] = rows[0];
  if (value.length > 2048) return '';
  const m = /^(?:"([^"\\]+)"|'([^']+)'|([\p{L}\p{N}@._/-][^#]*?))([ \t]+#.*|[ \t]*)$/u.exec(value);
  if (!m || dshNameFormat.test(m[1] || m[2] || m[3])) return '';
  const alias = String(id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!dshNameFormat.test(alias) || !Buffer.from(raw, 'utf8').equals(bytes)) throw Error('DSH 无法识别该技能名称');
  const start = head[1].length + rows[0].index + prefix.length;
  const name = /^(?:true|false|null|[0-9])/.test(alias) ? JSON.stringify(alias) : alias;
  const text = raw.slice(0, start) + name + m[4] + raw.slice(start + value.length);
  io.writeFileSync(file, text, 'utf8');
  return alias;
}

module.exports = { dshSkillRoot, dshTarget, installedDshRoot, acceptsMarketSkills, marketSkillPatch, sessionSkillPatch, personalSkillRoots, adaptStagedName, dshNameFormat };
