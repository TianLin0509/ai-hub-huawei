'use strict';
// 结构化 CodeAgent 会话（共享 serve）的 Hub 身份（2026-12-06）。
// 同一账号的多个结构化会话共用一个 serve 进程，命令工具起的子进程继承的是这个共享进程的环境，
// 拿不到「本会话」的 CLAUDE_HUB_SESSION_ID / PORT / TOKEN / TEAM_TOKEN，hub-team、hub 命令因此报「组队身份不可用」。
// 核对它是不是该结构化会话所在 serve 进程的后代（main/team/serve-claim.js）。组队成员、终端会话、外部终端都不是，认领不了。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SID_RE = /^[\w-]{4,80}$/;

// 找数据目录：CLAUDE_HUB_DATA_DIR（隔离实例）→ AI_HUB_REAL_HOME（共享 serve 改写了用户目录时记下的真实目录，#3049）→ 当前用户目录。
function dataDir(env = process.env) {
  const override = env.CLAUDE_HUB_DATA_DIR;
  if (override && override.trim()) return override;
  const realHome = env.AI_HUB_REAL_HOME;
  return path.join(realHome && realHome.trim() ? realHome : os.homedir(), '.ai-hub-community');
}
const endpointFile = env => path.join(dataDir(env), 'hub-identity', 'endpoint.json');

// Hub 侧：监听成功后登记端口（每次启动覆盖）。
function writeEndpoint(env, port) {
  const file = endpointFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ port: Number(port), hubPid: process.pid, at: Date.now() }), 'utf8');
  return file;
}

function promptSection(sid) {
  return `\n\n## AI HUB 会话身份\n本会话是 AI HUB 的卡片模式（结构化）会话，会话号 ${sid}。命令行里没有 Hub 身份变量：` +
    `运行 hub-team 或 hub 命令（组队、开会话、给别的会话发话）时，每条都在参数末尾加 --hub-session ${sid}` +
    `（例：hub-team status --hub-session ${sid}）。Hub 会核对命令确实出自本会话后放行，不必重开会话。\n`;
}

const alive = pid => { try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// 命令侧：从 argv 里取出 --hub-session（不传给后续参数解析）。
// 环境里已有完整身份（终端会话、组队成员）时照旧用环境，不允许借参数换成别的会话。
// 环境缺身份时改为认领模式：env 带 CLAUDE_HUB_SERVE_CLAIM=1、端口取自 endpoint.json，会话号可省（Hub 按进程血缘判定）。
function resolveEnv(argv, env = process.env) {
  const rest = [];
  let sid = null;
  // 正文类参数的值（如 --message "--hub-session=x"）原样保留，不当成本参数。
  const VALUE_OPTS = new Set(['--message', '--task', '--reason', '--title', '--query', '--to', '--id', '--key', '--cwd', '--model', '--account', '--goal', '--goal-file', '--parent', '--sessions']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (i > 0 && VALUE_OPTS.has(argv[i - 1]) && rest[rest.length - 1] === argv[i - 1]) { rest.push(a); continue; }
    if (a === '--hub-session') {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v.startsWith('--')) throw Error('--hub-session 缺少会话号（见系统提示「AI HUB 会话身份」）');
      sid = v; i++; continue;
    }
    if (typeof a === 'string' && a.startsWith('--hub-session=')) { sid = a.slice('--hub-session='.length); if (!sid) throw Error('--hub-session 缺少会话号'); continue; }
    rest.push(a);
  }
  if (sid !== null && !SID_RE.test(sid)) throw Error(`--hub-session 会话号格式不对：${sid}`);
  const hasAll = env.CLAUDE_HUB_SESSION_ID && env.CLAUDE_HUB_PORT && (env.CLAUDE_HUB_TOKEN || env.CLAUDE_HUB_HOOK_AUTH)
    && (env.CLAUDE_HUB_TEAM_TOKEN || env.CLAUDE_HUB_TEAM_AUTH);
  // 旧终端会话只缺组队令牌：不进认领模式，照旧报「重新打开该会话」。
  if (!hasAll && env.CLAUDE_HUB_SESSION_ID && env.CLAUDE_HUB_PORT && sid === null) return { argv: rest, env };
  if (hasAll) {
    if (sid && sid !== env.CLAUDE_HUB_SESSION_ID) throw Error(`--hub-session ${sid} 不是本会话：本会话已有 Hub 身份，去掉这个参数即可。`);
    return { argv: rest, env };
  }
  let ep = null;
  try { ep = JSON.parse(fs.readFileSync(endpointFile(env), 'utf8')); } catch { ep = null; }
  if (!ep || !Number.isInteger(ep.port) || !alive(ep.hubPid)) return { argv: rest, env };
  const next = { ...env, CLAUDE_HUB_SERVE_CLAIM: '1', CLAUDE_HUB_PORT: String(ep.port) };
  for (const k of ['CLAUDE_HUB_TOKEN', 'CLAUDE_HUB_HOOK_AUTH', 'CLAUDE_HUB_TEAM_TOKEN', 'CLAUDE_HUB_TEAM_AUTH']) delete next[k];
  if (sid) next.CLAUDE_HUB_SESSION_ID = sid; else delete next.CLAUDE_HUB_SESSION_ID;
  return { argv: rest, env: next };
}

module.exports = { writeEndpoint, promptSection, resolveEnv, endpointFile, SID_RE };
