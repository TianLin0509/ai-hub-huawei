'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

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
// 工具自己认的启动字段（#3076/#3057，12-23）：只认有依据的写法，别的字段名不当成「装好了」。
const START_FIELDS = ['url', 'command'];
const startable = row => START_FIELDS.some(k => typeof row?.[k] === 'string' && row[k].trim());

/**
 * 连接器配置可能落在的位置（#3076/#3057）。reads=工具确实会读这一份。
 * 默认目录（~/.cac、~/.claude）：工具读用户目录下的 ~/.cac.json / ~/.claude.json（绿区、黄区真机只读核对：CodeAgent 的连接器都在 ~/.cac.json 顶层），
 * 配置目录里的同名文件照旧也查。自定义目录：工具读 <自定义目录>/<文件>；agentcenter 可能仍写进用户目录那份，那份记为 reads=false（未经真机证实，见交付说明）。
 */
function mcpLocations(home, target) {
  const file = configs[target?.id];
  if (!home || !file) return [];
  const toolDir = target.dir ? path.dirname(target.dir) : '';
  const standard = path.resolve(home, target.id === 'claude' ? '.claude' : '.cac');
  const isDefault = !toolDir || path.resolve(toolDir).toLowerCase() === standard.toLowerCase();
  const out = [];
  if (toolDir) out.push({ location: path.join(toolDir, file), role: isDefault ? 'tool-dir' : 'custom-dir', reads: true });
  if (!toolDir || path.resolve(toolDir).toLowerCase() !== path.resolve(home).toLowerCase()) out.push({ location: path.join(home, file), role: 'home', reads: isDefault });
  return out;
}

function readServers(io, location) {
  const { STATE_MAX_MB } = require('../capability-catalog');
  let stat;
  try { stat = io.statSync(location); } catch { return { exists: false }; }
  if (!stat.isFile() || stat.size > STATE_MAX_MB * 1024 * 1024) return { exists: true, unsafe: true };
  try {
    const servers = JSON.parse(io.readFileSync(location, 'utf8').replace(/^\uFEFF/, '')).mcpServers;
    return { exists: true, servers: servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {} };
  } catch { return { exists: true, unreadable: true }; }
}
const fieldNames = row => (row && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row).slice(0, 32) : []);
const fp = row => crypto.createHash('sha256').update(JSON.stringify(row ?? null)).digest('hex');

/** 装之前记下各位置 mcpServers 的键和每条内容的指纹（只在内存，不落盘、不外发）。 */
function snapshotMcp(io, home, target) {
  const snap = new Map();
  for (const { location } of mcpLocations(home, target)) {
    const r = readServers(io, location);
    snap.set(location, r.servers ? new Map(Object.entries(r.servers).map(([k, v]) => [k, fp(v)])) : null);
  }
  return snap;
}

/**
 * 连接器装完后的自检：返回 { reason, log }。reason 为空串表示确认装好；log 只有结构（查了哪几处、文件在不在、条目数变化、
 * 新增或变化条目的字段名、是否自定义目录），不含键值、地址、参数和路径，供一键反馈定因。
 * before：snapshotMcp 的结果。没给 before 时按旧口径（精确键名 + url/command）判。
 */
function checkMcp(io, home, target, id, before = null) {
  const locs = mcpLocations(home, target);
  const log = { target: target?.id || '', customDir: locs.some(l => l.role === 'custom-dir'), places: [], changed: 0, fields: [] };
  if (!locs.length) return { reason: '尚未确认这个工具的连接器配置位置', log };
  let readable = false, unsafe = false, broken = false, disabled = false, okHere = false, okUnread = false, changedAny = false, changedSame = false;
  for (const { location, role, reads } of locs) {
    const r = readServers(io, location);
    const prev = before ? before.get(location) : undefined;
    const keys = r.servers ? Object.keys(r.servers) : [];
    const changedKeys = before ? keys.filter(k => !prev || !prev.has(k) || prev.get(k) !== fp(r.servers[k])) : [];
    log.places.push({ role, reads, exists: !!r.exists, before: prev ? prev.size : (before ? 0 : null), after: r.servers ? keys.length : null, changed: changedKeys.length });
    // 只有工具真会读的那几份才说明「读不读得到」；没生效的默认位置可读，不能盖住生效那份太大或读不了
    if (r.unsafe) { if (reads) unsafe = true; continue; }
    if (r.unreadable && reads) broken = true;
    if (!r.servers) continue;
    if (reads) readable = true;
    log.changed += changedKeys.length;
    for (const k of changedKeys) for (const f of fieldNames(r.servers[k])) if (!log.fields.includes(f)) log.fields.push(f);
    if (changedKeys.length) changedAny = true;
    const row = Object.hasOwn(r.servers, id) ? r.servers[id] : null;
    if (!row) continue;
    // 同名条目要么是这次新增或变化的，要么是原本就有、重装没变的（照旧算装好）；不按别名或大小写去认别的条目
    if (changedKeys.includes(id)) changedSame = true;
    if (row.disabled === true) { if (reads) disabled = true; continue; }
    if (!startable(row)) continue;
    if (reads) okHere = true; else okUnread = true;
  }
  if (okHere) return { reason: '', log };
  if (disabled) return { reason: '连接器已禁用，请在对应工具中启用', log };
  if (okUnread) return { reason: '已写入默认位置，但你的 ' + (target.id === 'claude' ? 'Claude Code' : 'CodeAgent') + ' 用的是另一个配置目录，所以看不到这个连接器；请在工具里确认或改用默认目录', log };
  if (unsafe || broken || (!readable && !before)) return { reason: unsafe ? '无法安全核对连接器配置，请在工具中检查' : '读不到连接器配置，请检查配置文件和读取权限', log };
  if (before && (!changedAny || !changedSame)) return { reason: '安装命令已完成，但没能确认写入，请在 ' + (target.id === 'claude' ? 'Claude Code' : 'CodeAgent') + ' 里输入 /mcp 查看', log };
  return { reason: '未找到连接器启动配置，请在对应工具中检查', log };
}

function checkTarget(io, home, target, kind, id, { before = null } = {}) {
  if (kind === 'skill') {
    return target?.dir && skillEntry(io, path.join(target.dir, id)) ? '' : '没找到有效的 SKILL.md，请重新扫描并检查技能目录';
  }
  if (kind !== 'mcp') return '';
  return checkMcp(io, home, target, id, before).reason;
}
module.exports = { checkTarget, checkMcp, snapshotMcp, mcpLocations, skillEntry, START_FIELDS };
