'use strict';
// 精简、标准两档共享后台的「工具按需」接入（2026-12-13）。
// 共享后台改用镜像用户目录：镜像里的 .cac.json 由真实那份复制而来，只把 stdio 型 MCP 登记改成 type:http 指向
// 工具按需网关（core/codeagent-mcp-gateway.js），名字不变；http/sse 型登记、项目 .mcp.json 原样不动。
// 镜像其余内容全部链回真实用户目录（linkAll），git、npm、ssh、.cac、.claude 等与直接用真实目录一致。
// 什么时候不用：AI_HUB_CODEAGENT_LAZY_MCP=0、非 Windows、读不懂 .cac.json、一个 stdio MCP 都没登记，照旧借原来的共享后台。
// 网关起不来或镜像建不成：这台后台照原环境起（全部 MCP 由 CodeAgent 自己拉起，与改动前一样），只记一行原因。
// 原生档（直接开 CodeAgent 终端）不经这里，完全不受影响；从不改写用户自己的 .cac.json。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PREFIX = 'lazymcp';
const sha = (text, n = 16) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, n);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

function enabled(env = process.env, platform = process.platform) {
  if (String(env.AI_HUB_CODEAGENT_LAZY_MCP || '') === '0') return false;
  return platform === 'win32' || String(env.AI_HUB_CODEAGENT_LAZY_MCP || '') === '1';
}

function realHomeOf(env) { return env.USERPROFILE || env.HOME || os.homedir(); }

function readCac(home, fsModule = fs) {
  let raw;
  try { raw = fsModule.readFileSync(path.join(home, '.cac.json'), 'utf8'); }
  catch (error) { return { state: null, reason: error?.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  try {
    const state = JSON.parse(String(raw).replace(/^﻿/, ''));
    return isObj(state) ? { state } : { state: null, reason: 'invalid' };
  } catch { return { state: null, reason: 'invalid' }; }
}

// 只接管本机拉起的 stdio 登记（type 缺省或 stdio、带 command）；远程登记本来就不起进程。
function eligible(entry) {
  return isObj(entry) && (entry.type === undefined || entry.type === 'stdio') && typeof entry.command === 'string' && !!entry.command.trim();
}

// 全局一层 + 各项目一层（.cac.json 的 projects[目录].mcpServers）。
function collect(state, relayName) {
  const out = [];
  const take = (scope, servers) => {
    if (!isObj(servers)) return;
    for (const [name, entry] of Object.entries(servers)) if (name !== relayName && eligible(entry)) out.push({ scope, name, entry });
  };
  take('', state.mcpServers);
  if (isObj(state.projects)) for (const [dir, p] of Object.entries(state.projects)) if (isObj(p)) take(dir, p.mcpServers);
  return out;
}

// 深拷贝一份 .cac.json，按 map(scope, name, entry) 换掉 MCP 登记。
function rewriteState(state, map) {
  const body = JSON.parse(JSON.stringify(state));
  const swap = (scope, servers) => {
    if (!isObj(servers)) return servers;
    const next = {};
    for (const [name, entry] of Object.entries(servers)) next[name] = map(scope, name, entry);
    return next;
  };
  if (isObj(body.mcpServers)) body.mcpServers = swap('', body.mcpServers);
  if (isObj(body.projects)) for (const [dir, p] of Object.entries(body.projects)) if (isObj(p) && isObj(p.mcpServers)) p.mcpServers = swap(dir, p.mcpServers);
  return body;
}

// MCP 子进程的推算环境（没收到环境回报时用）：serve 的环境 + 官方入口壳设的证书与代理。真实用户目录。
function childEnv(env, config) {
  const serve = require('./codeagent-serve');
  const out = serve.serveEnv(env, { configDirEnv: config.configDirEnv, configDir: config.configDir });
  try {
    const cli = require('./company-proxy/codeagent-cli-path.cjs');
    const command = String(config.command || '').replace(/^"|"$/g, '');
    if (path.isAbsolute(command)) cli.applyWrapperEnv(out, cli.installRootOf(command));
  } catch { /* 公开版或找不到入口壳：只用 serve 环境 */ }
  return out;
}

function accountTag(configDir) { return sha(path.resolve(String(configDir || '')).toLowerCase(), 10); }

// 影响「这台后台加载哪些 MCP」的全部字段：全局与各项目的 mcpServers（含 http/sse），以及项目 .mcp.json 的批准与禁用名单。
// CodeAgent 自己常写的缓存字段（enterprise*Cache、userID、numStartups 等）不算，免得它一写就换后台。
const MCP_SWITCHES = ['enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers', 'disabledMcpServers', 'enabledMcpServers'];
// 对象按键排序、数组保持原顺序（参数顺序有意义），键顺序变化不算配置变化。
const stable = v => (Array.isArray(v) ? v.map(stable) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v);
function mcpFingerprint(state) {
  const pick = node => {
    if (!isObj(node)) return null;
    const out = {};
    if (isObj(node.mcpServers) && Object.keys(node.mcpServers).length) out.mcpServers = node.mcpServers;
    for (const k of MCP_SWITCHES) if (node[k] !== undefined && node[k] !== null && !(Array.isArray(node[k]) && !node[k].length)) out[k] = node[k];
    return Object.keys(out).length ? out : null;
  };
  // 只看真有 MCP 登记或开关的项目：新增一个只记了 lastCost 的项目不换后台（复核二 P2-8）。
  const projects = isObj(state.projects) ? Object.keys(state.projects).sort().map(dir => [dir, pick(state.projects[dir])]).filter(([, v]) => v) : [];
  return JSON.stringify(stable({ top: pick(state), projects }));
}
const PROCESS_TAG = (process.pid.toString(36) + crypto.randomBytes(2).toString('hex')).slice(0, 8);
let mirrorGeneration = 0;

// 取（或起）这个账号的工具按需共享后台；不适用时返回 shared()（原来的共享后台）。
function acquireLazyMcpHost({ config, env, dataDir, disabledMcp = [], settingsFile = '', settingsOptional = true, shared, acquire = null, gateway = null, prepareHome = null, platform = process.platform, fsModule = fs, log = null }) {
  if (!enabled(env, platform) || !dataDir || !config?.configDir) return shared();
  const gwModule = require('./codeagent-mcp-gateway');
  const home = realHomeOf(env);
  const first = readCac(home, fsModule);
  if (!first.state) return shared();
  const servers = collect(first.state, gwModule.RELAY_NAME);
  if (!servers.length) return shared();
  // 禁用名单把本机 stdio 工具全关了（精简「不加载外接工具」，2026-12-13）：不需要网关和每会话的环境回报，直接借普通共享后台（带同一份禁用名单）。
  const offNames = new Set((Array.isArray(disabledMcp) ? disabledMcp : []).map(String));
  if (!servers.some(s => !offNames.has(s.name))) return shared();
  const gw = gateway || gwModule.getGateway({ dataDir, log });
  gw.start().catch(() => { /* 起不来：beforeStart 里照原环境起 */ });
  let settingsBody = '';
  try { settingsBody = settingsFile ? fsModule.readFileSync(settingsFile, 'utf8') : ''; } catch { settingsBody = ''; }
  const off = [...new Set((Array.isArray(disabledMcp) ? disabledMcp : []).map(String))].sort();
  // 登记名单（含配置）、叠加设置、禁用名单变了才换新后台；.cac.json 里别的字段（CodeAgent 自己常写的缓存）变了不换。
  const settingsKey = sha(JSON.stringify({ v: 2, mcp: mcpFingerprint(first.state), settingsFile, settingsBody, off }), 16);
  const tag = accountTag(config.configDir);
  // 镜像目录按后台实例各用一份（复核 P2-9：配置 A→B→A 时，退休中的 A 还在用的目录不能被新 A 清掉重建）。
  const makeBeforeStart = sid => async () => {
    await gw.start();
    const base = childEnv(env, config);
    const urls = new Map();
    for (const s of servers) urls.set(s.scope + '\u0000' + s.name, gw.register({ name: s.name, config: s.entry, cwd: config.configDir, acct: config.configDir, baseEnv: base, realHome: home }).url);
    // 非 MCP 字段取此刻真实 .cac.json 的最新内容；中途新增的 stdio 登记照原样交给 CodeAgent。
    const fresh = readCac(home, fsModule).state || first.state;
    const body = rewriteState(fresh, (scope, name, entry) => (urls.has(scope + '\u0000' + name) && eligible(entry) ? { type: 'http', url: urls.get(scope + '\u0000' + name) } : entry));
    const relay = gw.relayEntry(config.configDir);
    if (relay) body.mcpServers = { ...(isObj(body.mcpServers) ? body.mcpServers : {}), [gwModule.RELAY_NAME]: relay };
    const card = require('./member-card-serve');
    try { card.sweepStaleHomes(dataDir, sid); } catch { /* 只是清理 */ }
    const prepared = (prepareHome || card.prepareMemberHome)({ dataDir, sid, env, configDir: config.configDir, fullBody: body, linkAll: true, fsModule });
    if (!prepared || !prepared.dir) throw new Error('镜像用户目录没建成：' + ((prepared && prepared.issue) || '原因不明'));
    if (!prepareHome) { try { require('./avatar-card-serve').sweepOldMirrors(dataDir, tag, sid, { prefix: PREFIX }); } catch { /* 只是清理 */ } }
    return { env: require('./codeagent-serve').applyShadowHome({ ...env }, prepared.dir) };
  };
  const take = acquire || require('./codeagent-serve-host').acquireMirrorHost;
  const host = take(PREFIX, { command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env,
    // settingsOptional=false：设置里有上传拦截（core/serve-guard-settings.js），serve 不接受就按启动失败处理，不去掉设置硬起。
    disabledMcp: off, settingsFile, settingsOptional: settingsOptional !== false, settingsKey, cardHome: true, dataDir },
    () => ({ beforeStart: makeBeforeStart(`${PREFIX}-${tag}-${settingsKey.slice(0, 8)}-${PROCESS_TAG}${(++mirrorGeneration).toString(36)}`) }));
  try { host.personalShared = true; host.lazyMcp = true; } catch { /* 替身 */ }
  return host;
}

// 一个会话实际挂的后台（测试与排查用，main/ipc/session-handlers.js 的 debug:get-session-backend）：
// 是不是共享后台、后台是否启用了工具按需网关且启动前准备成功（准备失败会照原环境起、等于没走网关）、后台进程号。
function sessionBackendInfo(entry) {
  if (!entry) return null;
  const host = entry.pty?.host || null;
  return { serve: !!host, lazyMcp: !!host?.lazyMcp, gatewayApplied: !!(host?.lazyMcp && host?.prepared && !host?.prepareIssue), hostPid: Number(host?.pid) || 0 };
}

module.exports = { PREFIX, enabled, readCac, eligible, collect, rewriteState, childEnv, accountTag, mcpFingerprint, acquireLazyMcpHost, sessionBackendInfo };
