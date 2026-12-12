'use strict';
// CodeAgent serve 启动登记（C4，2026-12-10，F1 测试电脑真机 3 个样本里 1 个复现）：
// Hub 被强行结束（任务管理器、测试脚本超时强杀、崩溃）时，退出清理来不及跑，它拉起的 codeagentcli serve
// （含首次准备读模型清单这类临时探测）留在后台常驻，还把数据目录占住。
// 这里在数据目录 runtime\ 下记一份「本 Hub 拉起的 serve」：每条带本次启动的随机 token（serve 命令行里的 --token）和登记它的 Hub 进程号。
// 正常结束时撤掉；下次启动时，登记它的 Hub 已经不在的条目按 token 精确结束（只认 Hub 自己生成的 64 位随机串，不按命令行别的内容找），
// 同一数据目录里还活着的另一个 Hub 登记的不碰。
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'codeagent-serve-tokens.json';
// Hub 生成的 token 固定是 32 字节随机数的十六进制（64 位）；别的长度一律不认（复审 P1-1）。
const TOKEN = /^[a-f0-9]{64}$/i;
const MAX_ENTRIES = 200;
const MAX_FILE_BYTES = 64 * 1024;
// 本进程大致的启动时刻：新 Hub 恰好复用了崩溃旧 Hub 的进程号时，旧 Hub 启动前登记的照样清（复审 P2-1）。
const HUB_START_MS = Date.now() - Math.floor(process.uptime() * 1000);

// 登记放在哪：显式给的数据目录 → AI_HUB_SERVE_REGISTRY_DIR（测试用）→ Hub 数据目录。
// 单测进程（NODE_TEST_CONTEXT）没显式指定时不登记，免得写进本机真实的数据目录。
function registryFile(dataDir, env = process.env) {
  let dir = dataDir || env.AI_HUB_SERVE_REGISTRY_DIR || '';
  if (!dir && !env.NODE_TEST_CONTEXT) { try { dir = require('./data-dir').getHubDataDir(); } catch { dir = ''; } }
  return dir ? path.join(dir, 'runtime', FILE_NAME) : '';
}
function readAll(file, fsImpl = fs) {
  try {
    if (fsImpl.statSync(file).size > MAX_FILE_BYTES) return [];
    const rows = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return Array.isArray(rows) ? rows.filter(r => r && TOKEN.test(String(r.token || ''))) : [];
  } catch { return []; }
}
function writeAll(file, rows, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fsImpl.writeFileSync(tmp, JSON.stringify(rows.slice(-MAX_ENTRIES)));
    fsImpl.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// 起了一个 serve：记下它的 token（同步、很小，失败不影响启动）。
function record(token, { pid = 0, kind = 'serve', dataDir = '', hubPid = process.pid, fsImpl = fs } = {}) {
  if (!TOKEN.test(String(token || ''))) return false;
  const file = registryFile(dataDir);
  if (!file) return false;
  const rows = readAll(file, fsImpl).filter(r => r.token !== token);
  rows.push({ token, pid: Number(pid) || 0, kind: String(kind).slice(0, 24), hubPid: Number(hubPid) || 0, at: Date.now() });
  return writeAll(file, rows, fsImpl);
}
// 确认结束了：撤掉这一条。
function forget(token, { dataDir = '', fsImpl = fs } = {}) {
  const file = registryFile(dataDir);
  if (!file || !TOKEN.test(String(token || ''))) return false;
  const rows = readAll(file, fsImpl);
  const next = rows.filter(r => r.token !== token);
  return next.length === rows.length ? true : writeAll(file, next, fsImpl);
}
// 启动时清扫：登记它的 Hub 已不在的条目，按 token 结束（后台、不等）。返回结束了几条。
// killByTokens(tokens)：一次后台查询结束全部（不再每条起一个 PowerShell，复审 P1-1）。
// 撤登记漏洞 2（2026-12-12 m14）：后台结束不等结果，原来发出请求就撤登记，没结束成的 serve 从此不在登记里。
// 现在只给这批打 sweptAt 标记、留在登记里；confirmSwept 稍后按 token 再查一次，确认没了才撤。
// 还在的下次启动再结束、再查；连续 MAX_SWEEPS 次都还在的不再追（防止登记里永远挂着收不掉的条目）。
const MAX_SWEEPS = 5;
function sweepLeftovers({ dataDir = '', killByTokens = null, isAlive = alive, fsImpl = fs, now = Date.now() } = {}) {
  const file = registryFile(dataDir);
  if (!file) return 0;
  const rows = readAll(file, fsImpl);
  if (!rows.length) return 0;
  const kill = killByTokens || (tokens => require('./codeagent-serve').killByTokensInBackground(tokens));
  const keep = [], swept = [];
  for (const row of rows) {
    const mine = row.hubPid === process.pid && Number(row.at) >= HUB_START_MS - 2000;
    if (mine) keep.push(row);
    else if (row.hubPid && row.hubPid !== process.pid && isAlive(row.hubPid)) keep.push(row);
    else swept.push(row);
  }
  if (!swept.length) return 0;
  // 先筛掉已经追满 MAX_SWEEPS 次的（不再结束、直接撤），再结束剩下的（m18 审查 P2-3）
  const marked = swept.map(row => ({ ...row, sweptAt: Number(row.sweptAt) || now, sweeps: (Number(row.sweeps) || 0) + 1 }))
    .filter(row => row.sweeps <= MAX_SWEEPS);
  if (marked.length) { try { kill(marked.map(row => row.token)); } catch { /* 尽力 */ } }
  // 活着的 Hub 的条目放后面：writeAll 满 MAX_ENTRIES 条时保留尾部，截断先丢待确认的旧条目、不丢活 Hub 的（m18 审查 P2-3）
  writeAll(file, [...marked, ...keep], fsImpl);
  return marked.length;
}
// 清扫过的条目按 token 再查一次：查到已经没有这个 serve 的撤掉，还在的留着（下次启动再结束、再查）。
// liveTokens(tokens) → 还在的 token 集合；查询失败返回 null（一条都不撤）。返回撤掉了几条。
async function confirmSwept({ dataDir = '', liveTokens = null, fsImpl = fs } = {}) {
  const file = registryFile(dataDir);
  if (!file) return 0;
  const pending = readAll(file, fsImpl).filter(row => row.sweptAt);
  if (!pending.length) return 0;
  const query = liveTokens || (tokens => require('./codeagent-serve').liveTokens(tokens));
  let live;
  try { live = await query(pending.map(row => row.token)); } catch { live = null; }
  if (!live) return 0;
  const gone = new Set(pending.filter(row => !live.has(row.token)).map(row => row.token));
  if (!gone.size) return 0;
  // 重新读一遍再写：查询期间别处可能登记了新的
  writeAll(file, readAll(file, fsImpl).filter(row => !gone.has(row.token)), fsImpl);
  return gone.size;
}

module.exports = { record, forget, sweepLeftovers, confirmSwept, registryFile, FILE_NAME, MAX_SWEEPS };
