'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 只把明确安装到 DSH 的技能提供给会话，不共享其他工具的用户目录、账号或 MCP 凭据。
function dshSkillRoot(dataDir) {
  return dataDir && path.isAbsolute(dataDir) ? path.join(dataDir, 'skill-plaza', 'dsh', 'skills') : '';
}
// 0.2.x 没有验证过自定义目录。只读实际包清单，不加载第三方代码。
function acceptsMarketSkills({ modules, entryPath } = {}, io = fs) {
  let root = modules;
  if (!root && entryPath) {
    let dir = path.dirname(entryPath);
    for (let i = 0; i < 6; i++, dir = path.dirname(dir)) {
      if (path.basename(dir) === 'node_modules') { root = dir; break; }
    }
  }
  if (!root || !path.isAbsolute(root)) return false;
  try {
    const file = path.join(root, '@deepseek-ai', 'dsh', 'package.json');
    const { version } = JSON.parse(io.readFileSync(file, 'utf8'));
    const v = /^(\d+)\.(\d+)\.\d+(?:[-+].*)?$/.exec(version);
    return !!v && (+v[1] > 0 || +v[2] >= 3);
  } catch { return false; }
}
function dshTarget(dataDir, homeDir, io = fs) {
  const dir = dshSkillRoot(dataDir);
  if (!dir) return [];
  let present = false;
  try {
    const env = path.resolve(homeDir) === path.resolve(require('node:os').homedir())
      ? { ...process.env, CLAUDE_HUB_DATA_DIR: dataDir } : { AI_HUB_CLI_TOOLS_DIR: path.join(dataDir, 'tools') };
    if (env.AI_HUB_DSH_CLI_ROOT) {
      // 指定运行时时沿用会话启动的选择逻辑，工具缓存目录不应遮住已配置的运行时。
      present = acceptsMarketSkills(require('../dsh-cli-profile').resolveDshCliRuntime({}, env), io);
    } else {
      const managed = require('../cli-tools/registry').managedDshRoot(env);
      const entryPath = !env.AI_HUB_CLI_TOOLS_DIR && require('../harness-locator').quick?.('dsh')?.form?.script;
      present = acceptsMarketSkills(entryPath ? { entryPath } : { modules: managed && path.join(managed, 'node_modules') }, io);
    }
  } catch { /* 未检测到安装 */ }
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
module.exports = { dshSkillRoot, dshTarget, installedDshRoot, acceptsMarketSkills };
