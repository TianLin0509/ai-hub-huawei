'use strict';

const path = require('node:path');

// 仅确认用户目录中可读的入口，不启动第三方服务，也不把凭据或配置内容发给界面。
function skillEntry(io, dir) {
  const entry = path.join(dir, 'SKILL.md');
  try {
    if (!io.lstatSync(dir).isDirectory()) return false;
    const st = io.lstatSync(entry);
    return st.isFile() && st.size > 0;
  } catch { return false; }
}

const configs = { codeagent: '.cac.json', claude: '.claude.json' };
function checkTarget(io, home, target, kind, id) {
  if (kind === 'skill') {
    return target?.dir && skillEntry(io, path.join(target.dir, id)) ? '' : '没找到有效的 SKILL.md，请重新扫描并检查技能目录';
  }
  if (kind !== 'mcp') return '';
  const file = configs[target?.id];
  if (!home || !file) return '尚未确认这个工具的连接器配置位置';
  const { STATE_MAX_MB } = require('../capability-catalog');
  const dirs = target.dir ? [path.dirname(target.dir)] : [];
  const standard = target.id === 'claude' ? '.claude' : '.cac';
  if (!dirs.length || path.resolve(dirs[0]).toLowerCase() === path.resolve(home, standard).toLowerCase()) dirs.push(home);
  let reason = '读不到连接器配置，请检查配置文件和读取权限';
  for (const dir of dirs) try {
    const location = path.join(dir, file);
    const stat = io.statSync(location);
    if (!stat.isFile() || stat.size > STATE_MAX_MB * 1024 * 1024) { reason = '无法安全核对连接器配置，请在工具中检查'; continue; }
    const servers = JSON.parse(io.readFileSync(location, 'utf8').replace(/^\uFEFF/, '')).mcpServers;
    const row = servers && Object.hasOwn(servers, id) && servers[id];
    if (row?.disabled === true) return '连接器已禁用，请在对应工具中启用';
    if ([row?.url, row?.command].some(x => typeof x === 'string' && x.trim())) return '';
    reason = '未找到连接器启动配置，请在对应工具中检查';
  } catch { /* 继续核对工具支持的其他位置 */ }
  return reason;
}
module.exports = { checkTarget, skillEntry };
