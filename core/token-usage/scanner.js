'use strict';
// 各 AI 的本机会话记录 → 按「天 / 工具 / 模型 / 账号」聚合。只读本机文件，不调用模型，不上传。
// 口径：fresh=未命中缓存的输入，cached=缓存读取，write=缓存写入，output=输出（含思考）；四项之和是总量。
// 按启动的工具归类：同一工具里能选不同模型，模型明细单独列。
const fs = require('node:fs');
const path = require('node:path');

const pad = n => String(n).padStart(2, '0');
function dayKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
const num = v => (Number.isFinite(v) && v > 0 ? v : 0);
const parseTime = v => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : 0; };
const SEP = '\u0000';

class Tally {
  constructor(sinceMs) { this.sinceMs = sinceMs; this.rows = new Map(); }
  add(at, provider, model, account, usage) {
    if (!at || at < this.sinceMs) return;
    const fresh = num(usage.fresh), cached = num(usage.cached), write = num(usage.write), output = num(usage.output);
    if (!fresh && !cached && !write && !output) return;
    const key = [dayKey(at), provider, model || 'unknown', account || ''].join(SEP);
    const row = this.rows.get(key) || [0, 0, 0, 0];
    row[0] += fresh; row[1] += cached; row[2] += write; row[3] += output;
    this.rows.set(key, row);
  }
  byDay() {
    const days = {};
    for (const [key, v] of this.rows) { const [day, provider, model, account] = key.split(SEP); (days[day] ||= []).push([provider, model, account, ...v]); }
    return days;
  }
}

function walk(root, match, sinceMs, out = []) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue; // 目录链接指向的内容在它的真实位置已经统计过
    const p = path.join(root, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, match, sinceMs, out); }
    else if (e.isFile() && match(e.name)) { try { if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p); } catch {} }
  }
  return out;
}
const subdirs = root => { try { return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink()).map(e => e.name); } catch { return []; } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// 逐行读，needle 先在字节层筛一遍，日志动辄几 GB，绝大多数行不用解析。
async function eachLine(file, needle, onLine) {
  // needle 可以是一个或多个关键字，命中任一即解析
  const needles = (Array.isArray(needle) ? needle : [needle]).map(n => Buffer.from(n));
  let carry = [];
  const take = buf => { if (needles.some(n => buf.includes(n))) { let r; try { r = JSON.parse(buf.toString('utf8')); } catch { return; } onLine(r); } };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
    let start = 0, nl;
    while ((nl = chunk.indexOf(10, start)) !== -1) {
      const part = chunk.subarray(start, nl);
      if (carry.length) { carry.push(part); take(Buffer.concat(carry)); carry = []; } else take(part);
      start = nl + 1;
    }
    if (start < chunk.length) carry.push(Buffer.from(chunk.subarray(start)));
  }
  if (carry.length) take(Buffer.concat(carry));
}

// Hub 自己开的 Codex 会话不写 ~/.codex：公司模型代理、API 网关、自有 API、DeepSeek 各用数据目录下一个独立 CODEX_HOME，
// 订阅号的每个会话也有自己的运行目录（codex-account-runtime/<会话>），API 账号按连接版本各一个目录，会话记录都在这些目录的 sessions 下（#525 #168 #103）。
// 只看数据目录下名字带 codex 的目录本身和它的下一层，不扫全盘；同一次调用在多处出现由 scanCodex 的调用键去重。
const HUB_CODEX_ACCOUNT = { 'codex-company-proxy': '公司模型', 'codex-api-gateway': 'API 网关', 'codex-api-profile': '自有 API', 'deepseek-codex-profile': 'DeepSeek' };
function hubCodexHomes(hub) {
  const out = [], has = dir => { try { return fs.statSync(path.join(dir, 'sessions')).isDirectory(); } catch { return false; } };
  // API 账号会话：<数据目录>/cli-api-profiles/codex/<账号>/<连接版本>/sessions（core/cli-api-profiles.js）
  const api = path.join(hub, 'cli-api-profiles', 'codex');
  for (const id of subdirs(api)) for (const rev of subdirs(path.join(api, id))) {
    const home = path.join(api, id, rev);
    if (has(home)) out.push({ dir: path.join(home, 'sessions'), account: API_ACCOUNT_PREFIX + id, provider: 'codex' });
  }
  for (const name of subdirs(hub)) {
    if (!/codex/i.test(name)) continue;
    const top = path.join(hub, name);
    if (has(top)) { out.push({ dir: path.join(top, 'sessions'), account: HUB_CODEX_ACCOUNT[name] || (name.startsWith('codex-api-gateway-') ? 'API 网关·' + name.slice(18) : name), provider: 'codex' }); continue; }
    for (const id of subdirs(top)) {
      const home = path.join(top, id);
      if (!has(home)) continue;
      // 订阅号运行目录的标记文件记着它属于哪个账号，和 ~/.codex-profiles/<账号> 记在一起
      const marker = readJson(path.join(home, '.hub-codex-account-runtime.json'));
      out.push({ dir: path.join(home, 'sessions'), account: marker ? (marker.profile || 'default') : id, provider: 'codex' });
    }
  }
  return out;
}

function roots({ homeDir, dataDir: hub, codeAgentDir }) {
  const claude = [], codex = [];
  // CodeAgent 各账号：账号目录，加上卡片后台独立目录与归档里的记录（core/codeagent-card-home.js，卡片会话可能只记在那里；
  // 同一条回复在几处都有时按消息号去重，见 scanClaude）。
  const codeagent = (dir, account) => {
    claude.push({ dir: path.join(dir, 'projects'), account, provider: 'codeagent' });
    let extra = [];
    try { extra = require('../codeagent-card-home').cardHistoryRoots(dir, { dataDir: hub }); } catch { extra = []; }
    for (const p of extra) claude.push({ dir: p, account, provider: 'codeagent' });
  };
  codeagent(codeAgentDir || path.join(homeDir, '.cac'), 'personal');
  for (const id of subdirs(path.join(hub, 'codeagent-pool', 'accounts'))) codeagent(path.join(hub, 'codeagent-pool', 'accounts', id), id);
  claude.push({ dir: path.join(homeDir, '.claude', 'projects'), account: 'default', provider: 'claude' });
  for (const id of subdirs(path.join(homeDir, '.claude-profiles'))) claude.push({ dir: path.join(homeDir, '.claude-profiles', id, 'projects'), account: id, provider: 'claude' });
  codex.push({ dir: path.join(homeDir, '.codex', 'sessions'), account: 'default', provider: 'codex' });
  for (const id of subdirs(path.join(homeDir, '.codex-profiles'))) codex.push({ dir: path.join(homeDir, '.codex-profiles', id, 'sessions'), account: id, provider: 'codex' });
  codex.push(...hubCodexHomes(hub));
  const acp = subdirs(path.join(hub, 'acp')).map(id => path.join(hub, 'acp', id, 'home'));
  return { claude, codex, acp };
}

// Claude：一条回复的多个内容块共用 message.id 和累计用量；分支会话也会抄历史，所以跨文件去重，各字段取最大。
async function scanClaude(list, tally, ctx) {
  const seen = new Map();
  for (const src of list) for (const file of walk(src.dir, n => n.endsWith('.jsonl'), ctx.sinceMs)) {
    ctx.files++;
    try {
      await eachLine(file, '"usage"', r => {
        if (r?.type !== 'assistant' || !r.message?.usage || r.message.model === '<synthetic>') return;
        const key = r.message.id || r.requestId, u = r.message.usage, at = parseTime(r.timestamp);
        if (!key || !at) return;
        const v = [num(u.input_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens), num(u.output_tokens)];
        const old = seen.get(key);
        if (old) old.v = old.v.map((x, i) => Math.max(x, v[i]));
        else seen.set(key, { v, at, model: r.message.model, account: src.account, provider: src.provider });
      });
    } catch { ctx.errors++; }
  }
  for (const m of seen.values()) tally.add(m.at, m.provider, m.model, m.account, { fresh: m.v[0], cached: m.v[1], write: m.v[2], output: m.v[3] });
}

// Codex：每次调用都有 last_token_usage；恢复、分支会把旧记录重放到新文件，用累计值+本次值识别同一次调用。
async function scanCodex(list, tally, ctx) {
  const seen = new Set();
  for (const src of list) for (const file of walk(src.dir, n => n.endsWith('.jsonl'), ctx.sinceMs)) {
    ctx.files++;
    let model = '';
    try {
      // 只解析带调用用量或模型的行：其余行（对话正文、工具输出）占绝大多数，按 '_' 预筛几乎每行都要解析
      await eachLine(file, ['"token_count"', '"turn_context"'], r => {
        if (r?.type === 'turn_context') { model = r.payload?.model || model; return; }
        if (r?.type !== 'event_msg' || r.payload?.type !== 'token_count') return;
        const info = r.payload.info, last = info?.last_token_usage, at = parseTime(r.timestamp);
        if (!last || !at) return;
        const key = [info.total_token_usage?.total_tokens, last.total_tokens, last.input_tokens, last.output_tokens].join(':');
        if (seen.has(key)) return;
        seen.add(key);
        const cached = num(last.cached_input_tokens);
        tally.add(at, src.provider, model, src.account, { fresh: num(last.input_tokens) - cached, cached, output: num(last.output_tokens) });
      });
    } catch { ctx.errors++; }
  }
}

// DSH 终端会话的 Hub 事件日志（<会话 home>/.dsh/hub-events/*.jsonl）。用量在 assistant/message、compaction/summary 事件的 data.usage 里，
// 出现在两种行：bound 行（接上会话时的历史快照，events 数组）和之后逐条追加的 event 行（单个 event）。
// 只读 bound 行会漏掉新会话的全部用量——新召集的 DSH 会话接上时历史是空的，之后每轮都只写 event 行（#168）。
// 去重按「DSH 会话号 + 事件序号」：同一会话每次重新接上都会新开一份日志并重放整段历史快照，按文件去重会重复计数。
// stream 行里的 usage 帧与 event 行同一次请求，不重复计；第 1 轮的日志瘦身只删 stream 行，不影响这里。
async function scanDsh(homes, tally, ctx) {
  const seen = new Set();
  const take = (sessionId, e, fallbackModel, file) => {
    const u = e?.data?.usage;
    if (!u || !Number.isFinite(u.outputTokens)) return;
    // 事件序号缺失时用「时间 + 类型」兜底，免得所有缺序号的事件都撞成同一个键
    const key = (sessionId ? 's:' + sessionId : 'f:' + file) + ':' + (e.seq ?? `t${e.time}:${e.type}`);
    if (seen.has(key)) return;
    seen.add(key);
    tally.add(parseTime(e.time), 'dsh', e.data.message?.source?.model || e.data.model || fallbackModel, '', { fresh: u.inputTokens, cached: u.cacheReadTokens, output: u.outputTokens });
  };
  for (const home of homes) for (const file of walk(path.join(home, '.dsh', 'hub-events'), n => n.endsWith('.jsonl'), ctx.sinceMs)) {
    ctx.files++;
    try {
      // 预筛用 outputTokens：没有缓存命中的请求不带 cacheReadTokens，按它筛会漏计。
      // 事件自己没写模型时，用本文件最近一次 bound 行的模型兜底。
      let boundModel;
      await eachLine(file, ['outputTokens', '"type":"bound"'], r => {
        if (r?.type === 'bound' && r.model) boundModel = r.model;
        if (r?.type === 'event' && r.event) take(r.sessionId, r.event, r.model || boundModel, file);
        else if (Array.isArray(r?.events)) for (const e of r.events) take(r.sessionId, e, r.model || boundModel, file);
      });
    } catch { ctx.errors++; }
  }
}

async function scanAll({ homeDir, dataDir, codeAgentDir, sinceMs, onStage = () => {} }) {
  const tally = new Tally(sinceMs), r = roots({ homeDir, dataDir, codeAgentDir }), ctx = { sinceMs, files: 0, errors: 0 };
  onStage('CodeAgent、Claude'); await scanClaude(r.claude, tally, ctx);
  onStage('Codex'); await scanCodex(r.codex, tally, ctx);
  onStage('DSH'); await scanDsh(r.acp, tally, ctx);
  return { days: tally.byDay(), files: ctx.files, errors: ctx.errors };
}

// 账本里 API 账号记成「API·<编号>」（编号稳定，改名不拆历史），显示时换成用户起的账号名（#525 后续，RSI r6 X3）。
// 名字先取各连接版本 connection.json 里存的 label（明文，Key 是另存的密文；越新的版本越优先，账号删了也还认得），
// 再用设置里当前的账号名覆盖（改过名以最新为准）。只读名字，不碰 Key。
const API_ACCOUNT_PREFIX = 'API·';
function apiAccountLabels(hub) {
  const out = {};
  if (!hub) return out;
  for (const kind of ['codex', 'claude']) {
    const base = path.join(hub, 'cli-api-profiles', kind);
    for (const id of subdirs(base)) {
      let best = null;
      for (const rev of subdirs(path.join(base, id))) {
        const file = path.join(base, id, rev, 'connection.json');
        let mtime = 0; try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
        const label = String(readJson(file)?.label || '').trim();
        if (label && (!best || mtime > best.mtime)) best = { label, mtime };
      }
      if (best) out[API_ACCOUNT_PREFIX + id] = best.label;
    }
  }
  const raw = (() => { try { return JSON.parse(fs.readFileSync(path.join(hub, 'config.json'), 'utf8').replace(/^﻿/, '')); } catch { return null; } })();
  for (const kind of ['codex', 'claude']) {
    const list = raw?.providers?.[kind]?.api_profiles;
    for (const p of Array.isArray(list) ? list : []) {
      const label = String(p?.label || '').trim();
      if (p?.id && label) out[API_ACCOUNT_PREFIX + p.id] = label;
    }
  }
  return out;
}

module.exports = { dayKey, Tally, scanAll, apiAccountLabels, API_ACCOUNT_PREFIX };
