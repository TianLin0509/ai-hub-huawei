'use strict';
// 会话附带的 Hub 小工具合并成一个 MCP 进程「hub_tools」（2026-12-10 包2#1）。
// 以前 w3 只读取数、OneBox 文档、本机 Outlook 邮件、桌宠提醒等各起一个以 Node 方式运行的常驻进程（各约 50 MB），
// 一个会话最多 5 个；现在由提供者照旧各自决定挂不挂，session-manager 在写配置前把这几条合成一条：
// 同一个合并进程（mcp.js）按参数里的模块路径在进程内加载各自的工具，调用仍走各自原来的本机接口。
// 工具名本身不变（w3_search、outlook_mail_search…），只有 MCP 服务名统一成 hub_tools。
// 合不了的条目（命令不同、带额外参数或字段、环境变量同名不同值）原样单独挂，行为与改前一致。
const fs = require('node:fs');
const path = require('node:path');

const HUB_TOOLS_NAME = 'hub_tools';
// 能并进 hub_tools 的服务名（提供者给的条目名）。
const HUB_TOOLS_MEMBERS = Object.freeze([
  'w3_reader', 'onebox_doc', 'outlook_mail',
  'pet_reminder',
]);
const MEMBER_SET = new Set(HUB_TOOLS_MEMBERS);
const PLAIN_KEYS = new Set(['name', 'command', 'args', 'env', 'acp']);
const RUNNER_SOURCE = path.join(__dirname, 'mcp.js');

function mergeable(entry) {
  if (!entry || !MEMBER_SET.has(entry.name)) return false;
  if (Object.keys(entry).some(key => !PLAIN_KEYS.has(key))) return false;
  if (typeof entry.command !== 'string' || !entry.command) return false;
  if (!Array.isArray(entry.args) || entry.args.length !== 1 || typeof entry.args[0] !== 'string' || !entry.args[0]) return false;
  return !entry.env || (typeof entry.env === 'object' && !Array.isArray(entry.env));
}

// entries：提供者给的条目列表；runnerPath：合并进程脚本（落在真实磁盘上的那份）。返回新的条目列表（顺序：合并条目放在第一个成员的位置）。
function mergeHubToolsEntries(entries, { runnerPath = RUNNER_SOURCE } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const members = [];
  let command = '';
  const env = {};
  for (const entry of list) {
    if (!mergeable(entry)) continue;
    if (command && entry.command !== command) continue;
    const own = entry.env || {};
    if (Object.entries(own).some(([key, value]) => Object.hasOwn(env, key) && String(env[key]) !== String(value))) continue;
    command = command || entry.command;
    Object.assign(env, own);
    members.push(entry);
  }
  if (!members.length) return list;
  const merged = { name: HUB_TOOLS_NAME, command, args: [runnerPath, ...members.map(entry => entry.args[0])], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  if (members.every(entry => entry.acp === true)) merged.acp = true;
  const out = [];
  for (const entry of list) {
    if (members.includes(entry)) { if (entry === members[0]) out.push(merged); continue; }
    out.push(entry);
  }
  return out;
}

// 外部 MCP 客户端（如 DSH）会先检查 args[0] 在磁盘上存在，包内 app.asar 里的路径它看不到：落一份到数据目录，内容没变就不重写。
// Windows 上升级后首个会话可能撞上杀毒或文件占用（EPERM / EBUSY / EACCES）：短暂退避重试几次，临时文件一定清掉；
// 仍失败时写一行日志，已有的旧副本还在就先用它（只是没更新到最新），都没有才退回包内路径。
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持就不等 */ } }

function materializeRunner(dir, { fsModule = fs, logger = console, retries = 4, delayMs = 50 } = {}) {
  const file = path.join(dir, 'hub-tools-mcp.js');
  let source;
  try { source = fsModule.readFileSync(RUNNER_SOURCE); } catch (error) { logger.warn?.('[hub-tools] 读不到合并进程脚本：' + String(error?.message ?? error)); return RUNNER_SOURCE; }
  try { if (fsModule.readFileSync(file).equals(source)) return file; } catch { /* 还没有或读不了，下面重写 */ }
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const tmp = `${file}.${process.pid}.${require('node:crypto').randomBytes(4).toString('hex')}.tmp`;
    try {
      fsModule.mkdirSync(dir, { recursive: true });
      fsModule.writeFileSync(tmp, source);
      fsModule.renameSync(tmp, file);
      return file;
    } catch (error) {
      lastError = error;
      if (!RETRY_CODES.has(error?.code) || attempt === retries) break;
      sleepSync(delayMs * (attempt + 1));
    } finally {
      try { fsModule.rmSync(tmp, { force: true }); } catch { /* 已改名走了或删不掉，下次再清 */ }
    }
  }
  const stale = (() => { try { return fsModule.existsSync(file); } catch { return false; } })();
  logger.warn?.(`[hub-tools] 合并进程脚本没能写到数据目录（${String(lastError?.code || lastError?.message || lastError)}）：${stale ? '先用已有的旧副本' : '退回包内路径，DSH 会话可能挂不上 Hub 小工具'}`);
  return stale ? file : RUNNER_SOURCE;
}

module.exports = { HUB_TOOLS_NAME, HUB_TOOLS_MEMBERS, mergeHubToolsEntries, materializeRunner, RUNNER_SOURCE };
