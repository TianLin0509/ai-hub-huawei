'use strict';
// 分身会话的专用 serve（2026-12-11）：每个账号一个，同账号的分身会话共用；镜像用户目录里的 .cac.json 不带任何 MCP。
// 为什么：分身只读工作目录里的文件、用不到 MCP。终端方式早就把它的 MCP 全部禁用（session-manager 的 disabledMcp）；
// 卡片方式原先借用户自己的共享 serve，那份 serve 照读 ~/.cac.json 登记的全部 MCP（serve 无视 --config-dir，只认用户目录），
// 分身既多拉一串无用插件，又看得到本不该给它的工具。改成镜像目录（core/member-card-serve.js prepareMemberHome，其余文件按链接原样带上）。
// 用户一个 MCP 都没登记时直接借共享 serve（两者工具边界一样）。镜像没建成（数据目录和用户目录不在同一盘、另一个 Hub 窗口占着同名镜像等）：
// 退回共享 serve，和改动前一样能用，只记一行原因。镜像里 CodeAgent 自建的 ~\.cac 视为运行目录，清理时一并删掉。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function isAvatarCard(kind, opts) {
  return String(kind || '').replace(/-resume$/, '') === 'codeagent' && !!opts && opts.purpose === 'avatar-agent' && opts.codeagentRunMode === 'serve'
    && !opts.codeagentRemote && opts.codeagentMemberCard !== true;
}

function accountTag(configDir) {
  return crypto.createHash('sha256').update(path.resolve(String(configDir || '')).toLowerCase()).digest('hex').slice(0, 10);
}

// 只清自己账号的旧镜像（叠加设置变过留下的），在用的不动；延后执行，不拖慢建会话。
// prefix：镜像种类（avatar 分身；lazymcp 工具按需网关的共享后台，core/codeagent-lazy-mcp.js）。
function sweepOldMirrors(dataDir, tag, keepSid, { delayMs = 15_000, card = require('./member-card-serve'), listHosts = null, prefix = 'avatar' } = {}) {
  const timer = setTimeout(() => {
    let names = [];
    try { names = fs.readdirSync(path.join(dataDir, 'member-card-settings')); } catch { return; }
    const keep = path.basename(card.homePath(dataDir, keepSid));
    let inUse = new Set();
    // 拿不到在用清单就不清（复审 S5：不能把在用的当成没人用）。
    try { inUse = new Set((listHosts || require('./codeagent-serve-host').listHosts)().filter(h => !h.stopped).map(h => path.resolve(String(h.host?.env?.USERPROFILE || '')).toLowerCase())); } catch { return; }
    for (const name of names) {
      // -kept-*：清不干净、改名留存的（里面有别人新建的内容），不再反复扫（复审 S3）。
      if (!name.startsWith('home-' + prefix + '-' + tag + '-') || name === keep || name.endsWith('.owner') || /-kept-\d+$/.test(name)) continue;
      const dir = path.join(dataDir, 'member-card-settings', name);
      if (inUse.has(path.resolve(dir).toLowerCase())) continue;
      let ownerPid = 0;
      try { ownerPid = Number(JSON.parse(fs.readFileSync(dir + '.owner', 'utf8')).pid) || 0; } catch { ownerPid = 0; }
      if (ownerPid && ownerPid !== process.pid && card.ownerAlive(dir + '.owner')) continue;
      try { if (card.clearMirror(dir)) fs.rmSync(dir + '.owner', { force: true }); } catch { /* 下次再清 */ }
    }
  }, delayMs);
  timer.unref?.();
}

// 取（或起）这个账号的分身 serve；镜像建不成就返回共享 serve（shared 由调用方给，和改动前同一个取法）。
// 返回 { host, mirror: true|false, issue }。
// 真实用户目录登记的 MCP 个数（全局 + 各目录 + 项目 .mcp.json 的批准记录）。读不到、读不懂按「有」算（走镜像，宁可多起一个干净的 serve）；
// 没有这个文件就是 0。
function userMcpCount(env, fsModule = fs) {
  const home = env.USERPROFILE || env.HOME || require('os').homedir();
  if (!home) return Infinity;
  let raw;
  try { raw = fsModule.readFileSync(path.join(home, '.cac.json'), 'utf8'); } catch (error) { return error?.code === 'ENOENT' ? 0 : Infinity; }
  let cac;
  try { cac = JSON.parse(String(raw).replace(/^\uFEFF/, '')); } catch { return Infinity; }
  if (!cac || typeof cac !== 'object' || Array.isArray(cac)) return Infinity;
  const count = node => {
    if (!node || typeof node !== 'object') return 0;
    return Object.keys(node.mcpServers || {}).length + (Array.isArray(node.enabledMcpjsonServers) ? node.enabledMcpjsonServers.length : 0) + (node.enableAllProjectMcpServers === true ? 1 : 0);
  };
  let n = count(cac);
  if (cac.projects && typeof cac.projects === 'object') for (const p of Object.values(cac.projects)) n += count(p);
  return n;
}

function acquireAvatarCardHost({ config, env, dataDir, shared, acquire = null, prepareHome = null, settingsFileOf = null, mcpCount = null }) {
  // 用户一个 MCP 都没登记：共享 serve 本来就没有 MCP，和分身镜像在工具边界上完全一样，直接借共享的（同号再开普通卡片会话时少占约 0.5 GB；审查取舍）。
  // 有 1 个以上就坚持独立的无 MCP 镜像：分身处理外部消息，又在免确认档，一个高权限 MCP 也不给。
  const userMcp = typeof mcpCount === 'function' ? mcpCount(env) : userMcpCount(env);
  if (userMcp === 0) return { host: shared(), mirror: false, issue: '', noMcp: true };
  // 叠加设置与普通共享 serve 同一份（PowerPoint 拦截 + 受限电脑上的上传拦截，core/serve-guard-settings.js）；带上传拦截时不许去掉设置硬起。
  let settingsFile = '', settingsRequired = false;
  try {
    const got = (settingsFileOf || (() => require('./serve-guard-settings').sharedServeSettings(dataDir, { env })))();
    // 上传拦截设置没写成：不起分身镜像，借普通共享后台（它同样带 startBlocker 起不来，会话改走终端；审查 P0-3）。
    if (got && typeof got === 'object' && got.failed) return { host: shared(), mirror: false, issue: String(got.failed) };
    if (got && typeof got === 'object') { settingsFile = String(got.file || ''); settingsRequired = !!got.required && !!settingsFile; }
    else settingsFile = String(got || '');
  } catch { settingsFile = ''; settingsRequired = false; }
  let settingsBody = '';
  try { settingsBody = settingsFile ? fs.readFileSync(settingsFile, 'utf8') : ''; } catch { settingsBody = ''; }
  const settingsKey = crypto.createHash('sha256').update(JSON.stringify({ avatar: 'no-mcp', settingsFile, settingsBody })).digest('hex').slice(0, 16);
  const tag = accountTag(config.configDir);
  const sid = 'avatar-' + tag + '-' + settingsKey.slice(0, 8);
  const prepare = () => {
    const card = require('./member-card-serve');
    try { card.sweepStaleHomes(dataDir, sid); } catch { /* 只是清理 */ }
    let prepared = { dir: '', issue: '' };
    // 工作目录、代码位置都不传：servers 已定为空，镜像只用它们挑 MCP。
    try { prepared = (prepareHome || card.prepareMemberHome)({ dataDir, sid, env, configDir: config.configDir, servers: {}, noProjectMcp: true }); }
    catch (error) { prepared = { dir: '', issue: error.message }; }
    if (!prepared.dir) return { env, mirrorIssue: prepared.issue || '原因不明' };
    // 只在镜像建成时清旧镜像（复审 S2）。
    if (!prepareHome) sweepOldMirrors(dataDir, tag, sid);
    return { env: require('./codeagent-serve').applyShadowHome({ ...env }, prepared.dir) };
  };
  const take = acquire || require('./codeagent-serve-host').acquireMirrorHost;
  const host = take('avatar', { command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env,
    settingsFile, settingsOptional: !settingsRequired, settingsKey }, prepare);
  if (!host.mirrorIssue) return { host, mirror: true, issue: '' };
  // 镜像没建成：放掉这个空壳；没人用就当场摘掉（不在登记里挂 60 秒，复审 S2），下次建会话再试一次镜像；这次用共享 serve。
  const issue = host.mirrorIssue;
  try { host.release(); if (!host.refs) host.stop('mirror-failed').catch(() => {}); } catch { /* 只是放引用 */ }
  console.warn('[avatar-card] 分身镜像目录没建成，这次借用共享 serve（会带上用户登记的 MCP）：', issue);
  return { host: shared(), mirror: false, issue };
}

module.exports = { isAvatarCard, accountTag, acquireAvatarCardHost, sweepOldMirrors, userMcpCount };
