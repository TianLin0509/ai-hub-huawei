'use strict';
// 发版真机冒烟：真实 CodeAgent 会话收发后，扫 serve 输出、会话通知原文、卡片报错和回复文本，
// 出现权限规则无效 / 括号不配对 / settings 解析失败 / 大段乱码即判失败（2026-12-12）。
// 起因：12-11 往 CodeAgent 注入了括号不配对的 permissions.deny，真实会话刷满「Invalid permission rule」「Mismatched parentheses」
// （用户看到的是「后台大量乱码」），单测和替身冒烟都没拦住。判定规则统一用 scripts/release-warn-scan.js 的 scanText。
//
//   shared  普通卡片会话：共享 serve，叠加设置取法同产品（core/serve-guard-settings.js sharedServeSettings）：PowerPoint 拦截
//           + 受限电脑上的上传拦截（这里固定注入 hub-probe.invalid 的上传规则，不论本机受不受限，让上传规则必定进 --settings；
//           2026-12-17 起：此前只带 PowerPoint 拦截，349 的非法「:*」规则因此没被发版冒烟测到）
//           公开版没有这个模块时跳过这一种
//   member  组队/群聊卡片成员：成员专用 serve，镜像用户目录 + 成员 deny 叠加设置（core/member-card-serve.js acquireMemberCardHost），
//           「每步确认」档由守卫作答（这里一律放行，本条只看告警）
//   avatar  分身：无 MCP 镜像 serve（core/avatar-card-serve.js）；用户没登记 MCP 时产品就借共享 serve，这里同样
// 每个会话发一条「只回复 OK」，等到回复；serve 的 stdout/stderr 改成管道收下来（同 tests/e2e-serve-ppt-deny-probe.js）。
//
//   node tests/e2e-release-codeagent-warn-real.js [--command <codeagent 路径>] [--model deepseek-v4.1-flash-1017] [--provider w3]
//        [--data-dir <Hub 数据目录，默认临时隔离目录>] [--timeout-sec 180]
// 退出码：0 = 各会话都回复了且没有命中；1 = 有命中、有会话没回复或出错。命中行逐条打印（WARNING 开头），
// 最后一行是 JSON 摘要：{ ok, sessions, firstTokenSec, replied, hits, top }。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017'), PROVIDER = arg('--provider', 'w3');
const TURN_MS = Math.max(30, Number(arg('--timeout-sec', 180)) || 180) * 1000;
const { scanText } = require('../scripts/release-warn-scan');

const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key)) delete process.env[key];
const env = { ...process.env, USERPROFILE: realHome, HOME: realHome, APPDATA: path.join(realHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(realHome, 'AppData', 'Local') };
const config = require('../core/codeagent-config').resolveCodeAgentConfig(env);
if (arg('--command')) config.command = arg('--command');
const hostMod = require('../core/codeagent-serve-host');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const cardServe = require('../core/member-card-serve');

// 收到的全部原文按来源攒起来，最后统一交给 scanText（同一来源的同一行只记一次）
const hits = [];
const scan = (from, text) => { if (text) scanText(String(text), from, hits); };

// 同 core/codeagent-serve.js spawnServe（含 --settings、--disabled-mcp-servers），只把 stdio 从 ignore 改成 pipe，收 serve 自己打印的告警。
function spawnServePiped({ command, port, token, configDir, cwd, env: childEnv, settingsFile = '', disabledMcp = [] }) {
  if (childEnv) { childEnv = { ...childEnv }; require('../core/codeagent-launch-env').applyDirectCliEnv(childEnv, command); }
  const head = /^[A-Za-z0-9_.-]+$/.test(command) ? command : `"${path.normalize(String(command).replace(/"/g, ''))}"`;
  const mcpOff = (Array.isArray(disabledMcp) ? disabledMcp : []).filter(name => typeof name === 'string' && /^[\w.@:][\w.@:-]{0,119}$/.test(name));
  const extra = (settingsFile ? ` --settings "${String(settingsFile).replace(/"/g, '')}"` : '') + (mcpOff.length ? ` --disabled-mcp-servers "${mcpOff.join(',')}"` : '');
  const args = `serve --host 127.0.0.1 --port ${port} --token ${token} --config-dir "${String(configDir).replace(/"/g, '')}"${extra}`;
  const proc = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"call ${head} ${args}"`], { cwd, env: childEnv, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('/bin/sh', ['-c', `${head} ${args}`], { cwd, env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: false });
  const tag = settingsFile ? path.basename(settingsFile) : 'no-settings';
  for (const [name, stream] of [['stdout', proc.stdout], ['stderr', proc.stderr]]) {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => { const lines = (rest + chunk).split(/\n/); rest = lines.pop(); scan(`serve-${name}:${tag}`, lines.join('\n')); });
    stream.on('end', () => scan(`serve-${name}:${tag}`, rest));
  }
  return proc;
}
const withPipe = options => ({ ...options, spawnImpl: spawnServePiped });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const base = (d => (fs.mkdirSync(d, { recursive: true }), fs.mkdtempSync(path.join(d, 'codeagent-warn-real-'))))(path.join(realHome, '.hub-e2e-tmp'));
const dataDir = arg('--data-dir') ? path.resolve(arg('--data-dir')) : path.join(base, 'hub-data');
fs.mkdirSync(dataDir, { recursive: true });

// 各种卡片会话的 serve，取法与 core/session-manager.js createCodeAgentServeDriver 一致，只多了 spawnImpl（管道收输出）。
const PROBE_HOSTS = ['upload.hub-probe.invalid'];
let bridgeCard = null;
const probeSettingsDir = path.join(base, 'probe-settings');
// 设置文件里必须真的有探针主机的上传规则（被剔光、注入失败都算失败，审查 P1-3）。
const mustCarryUpload = (file, label) => {
  const deny = JSON.parse(fs.readFileSync(file, 'utf8')).permissions.deny || [];
  const n = deny.filter(r => String(r).includes(PROBE_HOSTS[0])).length;
  const want = bridgeCard.uploadDeny(PROBE_HOSTS).length;
  if (n !== want) throw new Error(`${label} 设置里上传规则 ${n} 条，应为 ${want} 条：${file}`);
  console.log(`SETTINGS ${label} ${path.basename(file)} deny=${deny.length} upload=${n}`);
};
const sharedSettings = () => require('../core/serve-guard-settings').sharedServeSettings(bridgeCard ? probeSettingsDir : dataDir, { env,
  ...(bridgeCard ? { uploadDeny: () => bridgeCard.uploadDeny(PROBE_HOSTS) } : {}) });
const sharedHost = () => { const s = sharedSettings(); if (s.failed) throw new Error(s.failed);
  if (bridgeCard) { if (!s.required) throw new Error('共享 serve 设置没带上传拦截'); mustCarryUpload(s.file, 'shared'); }
  return hostMod.acquireHost(withPipe({ command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env,
    disabledMcp: [], settingsFile: s.file, settingsOptional: !s.required })); };
const KINDS = {
  shared: sid => ({ host: sharedHost(), permissionMode: 'bypassPermissions', systemPrompt: require('../scripts/hub-identity').promptSection(sid) }),
  member: (sid, cwd) => ({
    host: cardServe.acquireMemberCardHost({ sid, config, env, dataDir, cwd, acquire: (id, options) => hostMod.acquireMemberHost(id, withPipe(options)) }),
    permissionMode: 'default', permissionGate: async () => ({ decision: 'allow' }), systemPrompt: '' }),
  avatar: sid => ({
    host: require('../core/avatar-card-serve').acquireAvatarCardHost({ config, env, dataDir, shared: sharedHost,
      acquire: (prefix, options, prepare) => hostMod.acquireMirrorHost(prefix, withPipe(options), prepare) }).host,
    permissionMode: 'bypassPermissions', systemPrompt: require('../scripts/hub-identity').promptSection(sid) }),
};
if (bridgeCard) KINDS.bridge = (sid, cwd) => {
  // 不传 allow / hubOff：按产品默认白名单精简 MCP（空数组在产品里表示不筛选，Antigravity 审查 P1-4）。
  const host = bridgeCard.acquireBridgeCardHost({ config, env, dataDir: path.join(base, 'bridge-data'), cwd,
    settingsFileOf: () => { const file = bridgeCard.writeSettings(probeSettingsDir, { env, hosts: PROBE_HOSTS }); mustCarryUpload(file, 'bridge'); return file; },
    acquire: (options, prepare) => hostMod.acquireBridgeHost(withPipe(options), prepare) });
  // 同 session-manager：取到主机就看镜像有没有建成，没建成不起这台 serve（产品改走终端）。
  if (host.bridgeHomeIssue) throw new Error('通道卡片镜像没建成（产品会改走终端）：' + host.bridgeHomeIssue);
  return { host, ...bridgeCard.sessionOptions({ gate: async () => ({ decision: 'allow' }) }), systemPrompt: '' };
};

async function runSession(kind) {
  const sid = `warnreal-${kind}-` + crypto.randomBytes(3).toString('hex');
  const cwd = fs.mkdtempSync(path.join(base, `work-${kind}-`));
  const r = { kind, sid, replied: false, firstTokenSec: null, seconds: null, state: '', reply: '', error: '' };
  let session = null, picked = null;
  try {
    picked = KINDS[kind](sid, cwd);
    if (picked.host.memberHomeIssue) r.note = '镜像目录没建成：' + picked.host.memberHomeIssue;
    try { await picked.host.ensure(); } finally { await sleep(1500); /* 给启动时打印的告警留点时间进管道 */ }
    session = new CodeAgentServeSession({ id: sid, kind: 'codeagent', cwd, host: picked.host, model: MODEL, provider: PROVIDER, permissionMode: picked.permissionMode,
      ...(picked.permissionGate ? { permissionGate: picked.permissionGate } : {}),
      title: `告警扫描冒烟 ${kind}`, systemPrompt: picked.systemPrompt, profileId: 'codeagent-serve', storeDir: path.join(base, 'store', kind), logDir: path.join(base, 'logs', kind),
      launch: { env: {} }, liteParity: require('../core/codeagent-lite-parity').normalizeLiteParity(undefined),
      spawnTerminal: () => { throw new Error('冒烟不开终端'); } });
    session.on('action-error', message => scan(`card-error:${kind}`, message));
    session.on('serve-fallback', info => { r.fallback = String(info && info.reason || '').slice(0, 200); scan(`serve-fallback:${kind}`, r.fallback); });
    await session.start();
    let sentAt = 0;
    const onNote = note => {
      let raw = '';
      try { raw = JSON.stringify(note); } catch { /* 不可序列化的跳过 */ }
      scan(`notification:${kind}`, raw);
      const u = note && note.params && note.params.update;
      if (sentAt && r.firstTokenSec == null && u && /agent_message_chunk|agent_thought_chunk/.test(String(u.sessionUpdate || '')))
        r.firstTokenSec = Math.round((Date.now() - sentAt) / 100) / 10;
    };
    session.client?.on?.('notification', onNote);
    sentAt = Date.now();
    await session.send('只回复 OK，不要用任何工具，不要多写别的字。');
    const end = Date.now() + TURN_MS;
    while (Date.now() < end && !(!session.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(session.runtime?.state))) await sleep(500);
    await sleep(2000); // 收尾通知、serve 末尾的告警
    session.client?.off?.('notification', onNote);
    r.seconds = Math.round((Date.now() - sentAt) / 1000);
    r.state = String(session.runtime?.state || '');
    const turn = [...session.history.values()].at(-1);
    r.reply = (turn?.items || []).filter(i => i.type === 'agentMessage').map(i => i.text || '').join('').trim();
    scan(`reply:${kind}`, r.reply);
    r.replied = r.state === 'completed' && r.reply.length > 0;
    if (!r.replied && !r.error) r.error = `没等到回复（状态 ${r.state || '无'}，${Math.round(TURN_MS / 1000)} 秒内）`;
  } catch (error) {
    r.error = String(error && error.message || error).slice(0, 300);
    scan(`error:${kind}`, r.error);
  } finally {
    try { session && session.kill(); } catch { /* 已结束 */ }
    try { picked && picked.host.release(); } catch { /* 已放 */ }
  }
  return r;
}

// 收尾：停掉本进程起的全部 serve；镜像用户目录先只摘链接（不穿透到真实用户目录），全部摘干净才整体删临时目录。
async function cleanup() {
  try { hostMod.shutdownHosts(); } catch { /* 尽力 */ }
  await sleep(2000);
  let clean = true;
  const roots = [path.join(base, 'bridge-data', 'member-card-settings')];
  if (!arg('--data-dir')) roots.push(path.join(dataDir, 'member-card-settings'));
  for (const mirrorRoot of roots) {
    let names = [];
    try { names = fs.readdirSync(mirrorRoot); } catch { /* 没建镜像 */ }
    for (const name of names) {
      if (!/^home-/.test(name) || name.endsWith('.owner')) continue;
      try { if (!cardServe.clearMirror(path.join(mirrorRoot, name))) clean = false; } catch { clean = false; }
    }
  }
  if (arg('--data-dir')) { if (!clean) console.log('通道镜像目录没摘干净，留着手动查看：' + base); return; }
  if (clean) { try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 占用中的留着 */ } }
  else console.log('镜像目录没摘干净，临时目录留着手动查看：' + base);
}

(async () => {
  const kinds = Object.keys(KINDS);
  let results = [];
  try {
    // 各会话同时开（共享 serve 上的 shared、avatar 会复用同一台，和用户同时开几张卡一样）
    results = await Promise.all(kinds.map(runSession));
  } finally { await cleanup(); }
  for (const r of results) console.log('SESSION', JSON.stringify({ kind: r.kind, replied: r.replied, firstTokenSec: r.firstTokenSec, seconds: r.seconds, state: r.state,
    reply: r.reply.slice(0, 60), ...(r.error ? { error: r.error } : {}), ...(r.fallback ? { fallback: r.fallback } : {}), ...(r.note ? { note: r.note } : {}) }));
  for (const h of hits) console.log('WARNING', h);
  const ok = !hits.length && results.length === kinds.length && results.every(r => r.replied);
  console.log(JSON.stringify({ ok, model: MODEL, sessions: results.length, firstTokenSec: Object.fromEntries(results.map(r => [r.kind, r.firstTokenSec])),
    replied: results.filter(r => r.replied).length, hits: hits.length, top: hits.slice(0, 5) }));
  process.exitCode = ok ? 0 : 1;
})().catch(e => {
  for (const h of hits) console.log('WARNING', h);
  console.log(JSON.stringify({ ok: false, model: MODEL, sessions: 0, firstTokenSec: {}, replied: 0, hits: hits.length, top: hits.slice(0, 5), fatal: String(e && e.stack || e).slice(0, 500) }));
  process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 3000));
