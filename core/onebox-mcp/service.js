'use strict';
// OneBox 在线表格与云文档内置 MCP 服务（core/onebox-mcp/service.js）：
//   - 与 core/w3-reader/service.js 同构架构：
//     1) 仅向普通 Claude / CodeAgent / Codex / DSH（ACP）及本机组队会话挂载 `onebox_doc`；
//        严禁挂给带 purpose / meetingId / autonomous / visitorAccess / codeagentRemote 的特殊或外部会话，尊重前序 `{}` 否决；
//     2) 每会话独立 48 位十六进制随机通行证，`timingSafeEqual` 恒定时间鉴权，会话关闭可收回，Map 有上限不膨胀；
//     4) 仅开放 3 个受控工具（`onebox_read`、`onebox_sheet_write`、`onebox_space_list`），全部鉴权态驻留主进程内存，Agent 永不接触 Cookie/令牌；
//     5) 单会话限流 + 串行队列 + 调用总超时保护；日志仅记录操作类型、成败、鉴权方式与耗时，绝不记录文档正文与 URL 凭据。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const policy = require('./policy');
const { OneboxClient, OneboxAuthError } = require('./client');

const MCP_NAME = 'onebox_doc';
const RATE_MAX = 30;
const WRITE_RATE_MAX = 20;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const TOTAL_MS = 85 * 1000;
const QUEUE_MAX_MS = 25 * 1000;
const MAP_MAX = 500;
const MAX_BRIDGE_BODY_BYTES = 512 * 1024; // 支持单次最多 2000 格写入的 UTF-8 JSON 负载

function eligibleSession({ kind, opts = {} } = {}, kinds = require('../ai-kinds')) {
  if (!opts || opts.purpose || opts.meetingId || opts.autonomous || opts.visitorAccess || opts.codeagentRemote) return false;
  const base = String(kind || '').replace(/-resume$/, '');
  if (base === 'claude' || base === 'deepseek-legacy') return true;
  try { if (require('../acp-profiles').isAcpKind(base)) return true; } catch { /* 无 ACP 外壳 */ }
  try { if (require('../deepseek-claude-profile').isDeepSeekClaudeKind(base)) return true; } catch { /* 无该外壳 */ }
  return !!(kinds.isCodeAgentKind?.(base) || kinds.isCodexCliKind?.(base));
}

function createLoopbackServer(invoke, { resolveIdentity, maxBodyBytes = MAX_BRIDGE_BODY_BYTES } = {}) {
  let server = null;
  let url = '';
  return {
    get url() { return url; },
    async start() {
      if (server) return this;
      server = http.createServer((req, res) => {
        const identity = resolveIdentity ? resolveIdentity(String(req.headers.authorization || '')) : null;
        if (req.method !== 'POST' || req.url !== '/tool' || !identity) {
          res.writeHead(403);
          res.end();
          return;
        }
        const chunks = [];
        let total = 0;
        let tooLarge = false;
        req.on('data', chunk => {
          total += chunk.length;
          if (total > maxBodyBytes) {
            tooLarge = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: '请求体超过上限' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', async () => {
          if (tooLarge) return;
          try {
            const body = Buffer.concat(chunks).toString('utf8');
            const request = JSON.parse(body);
            request.callerSessionId = identity;
            const result = await invoke(request);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true, result }));
          } catch (error) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: policy.redactForLog(error?.message || error) }));
          }
        });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      server.unref();
      url = `http://127.0.0.1:${server.address().port}/tool`;
      return this;
    },
    close() {
      try { server?.close(); } catch { /* 已关 */ }
      server = null;
      url = '';
    },
  };
}

class OneboxMcpService {
  constructor({
    dataDir = '',
    center = () => null,
    domain = () => '',
    client = null,
    clientOpts = {},
    now = () => Date.now(),
    logger = console,
    nodeExecutable = process.execPath,
    rateMax = RATE_MAX,
    writeRateMax = WRITE_RATE_MAX,
    rateWindowMs = RATE_WINDOW_MS,
    totalMs = TOTAL_MS,
    queueMaxMs = QUEUE_MAX_MS,
    writeEnabled = false,
    allowInsecureTestOrigin = false,
    testHosts = null,
    mountWhen = null,
  } = {}) {
    this.dataDir = dataDir;
    // 按需挂载（2026-12-10 包2#2）：main.js 传「w3 登录中心已登录」；不传＝照旧总挂。
    this.mountWhen = typeof mountWhen === 'function' ? mountWhen : () => true;
    this.domain = typeof domain === 'function' ? domain : () => String(domain || '');
    this.writeEnabledFn = typeof writeEnabled === 'function' ? writeEnabled : () => writeEnabled === true;
    this.now = now;
    this.logger = logger;
    this.nodeExecutable = nodeExecutable;
    this.rateMax = rateMax;
    this.writeRateMax = writeRateMax;
    this.rateWindowMs = rateWindowMs;
    this.totalMs = totalMs;
    this.queueMaxMs = queueMaxMs;
    this.insecureTest = allowInsecureTestOrigin === true;
    this.testHosts = this.insecureTest && Array.isArray(testHosts) ? testHosts : null;

    this.client = client || new OneboxClient({
      domain: this.domain,
      center,
      now,
      allowTestOrigins: this.insecureTest,
      ...clientOpts,
    });

    this.passes = new Map();
    this.calls = new Map();
    this.writeCalls = new Map();
    this.queue = Promise.resolve();
    this.bridge = null;
    this.endpointFile = dataDir ? path.join(dataDir, 'onebox-mcp', 'endpoint.json') : '';
    this.mcpFile = '';
    this.stats = { ok: 0, failed: 0, read: 0, write: 0, space: 0, lastAt: 0 };
  }

  log(line) {
    try { this.logger?.log?.(`[onebox-mcp] ${line}`); } catch { /* 日志失败不影响功能 */ }
  }

  async start() {
    if (this.bridge) return this;
    const bridge = createLoopbackServer(request => this.invoke(request), {
      resolveIdentity: auth => this.identityOf(auth),
    });
    try {
      await bridge.start();
    } catch (error) {
      try { bridge.close(); } catch { /* 已关 */ }
      throw error;
    }
    try {
      const dir = path.dirname(this.endpointFile);
      fs.mkdirSync(dir, { recursive: true });
      atomicWrite(this.endpointFile, JSON.stringify({ url: bridge.url }));
      const mcp = path.join(dir, 'mcp.js');
      atomicWrite(mcp, fs.readFileSync(path.join(__dirname, 'mcp.js')));
      this.mcpFile = mcp;
    } catch (error) {
      try { bridge.close(); } catch { /* 已关 */ }
      throw error;
    }
    this.bridge = bridge;
    return this;
  }

  close() {
    try { this.bridge?.close(); } catch { /* 已关 */ }
    this.bridge = null;
    try { this.client?.close?.(); } catch { /* 已关 */ }
    if (this.endpointFile) {
      try { fs.rmSync(this.endpointFile, { force: true }); } catch { /* 无害 */ }
    }
  }

  identityOf(auth) {
    const m = /^Bearer ([a-f0-9]{48})$/.exec(String(auth || ''));
    if (!m) return null;
    const given = Buffer.from(m[1]);
    let owner = null;
    for (const [pass, sid] of this.passes) {
      if (timingSafeEqual(Buffer.from(pass), given)) owner = sid;
    }
    return owner;
  }

  passFor(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of this.passes) if (owner === id) return pass;
    const pass = randomBytes(24).toString('hex');
    this.passes.set(pass, id);
    trimMap(this.passes);
    return pass;
  }

  revokeSession(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of [...this.passes]) if (owner === id) this.passes.delete(pass);
    this.calls.delete(id);
    this.writeCalls.delete(id);
  }

  mcpEntry(sessionId) {
    const script = this.mcpFile && fs.existsSync(this.mcpFile) ? this.mcpFile : path.join(__dirname, 'mcp.js');
    return {
      name: MCP_NAME,
      acp: true,
      command: this.nodeExecutable,
      args: [script],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        HUB_ONEBOX_MCP_ENDPOINT: this.endpointFile,
        HUB_ONEBOX_MCP_PASS: this.passFor(sessionId),
      },
    };
  }

  sessionPlan(request, earlierPlan = null) {
    if (!this.bridge || !eligibleSession(request)) return earlierPlan;
    let mountable = false;
    try { mountable = this.mountWhen() === true; } catch { mountable = false; }
    if (!mountable) return earlierPlan;
    // 前序提供者回 {}（无 mcp 且无 env）表示明确不挂任何 MCP，照办。
    if (earlierPlan && typeof earlierPlan === 'object' && !earlierPlan.mcp && !earlierPlan.env) return earlierPlan;
    const id = request?.opts?.id || request?.id;
    if (!id) return earlierPlan;
    const earlier = earlierPlan?.mcp ? (Array.isArray(earlierPlan.mcp) ? earlierPlan.mcp : [earlierPlan.mcp]) : [];
    if (earlier.some(e => e?.name === MCP_NAME)) return earlierPlan;
    return { ...(earlierPlan || {}), mcp: [...earlier, this.mcpEntry(id)] };
  }

  _checkRate(map, limit, sessionId) {
    const key = String(sessionId || '-');
    const t = this.now();
    const list = (map.get(key) || []).filter(x => t - x < this.rateWindowMs);
    if (list.length >= limit) { map.set(key, list); return false; }
    list.push(t);
    map.delete(key);
    map.set(key, list);
    trimMap(map);
    return true;
  }

  _enqueue(opTag, callerSessionId, fn) {
    const started = this.now();
    const run = async () => {
      if (this.now() - started > this.queueMaxMs) {
        return { ok: false, code: 'busy', message: '其他会话正在操作 OneBox 文档，排队超过 25 秒：请稍后重试', tookMs: this.now() - started };
      }
      const minBudget = Math.min(5000, Math.max(50, this.totalMs));
      const signal = AbortSignal.timeout(Math.max(minBudget, this.totalMs - (this.now() - started)));
      let r;
      try {
        r = await fn(signal);
      } catch (error) {
        if (error instanceof OneboxAuthError || error?.needsLogin) {
          r = { ok: false, code: error.code || 'need-login', needsLogin: error.needsLogin !== false, message: error.message };
        } else if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          r = { ok: false, code: 'timeout', message: '操作 OneBox 文档超时，请稍后重试' };
        } else {
          r = { ok: false, code: 'error', message: policy.redactForLog(error?.message || error) };
        }
      }
      r.tookMs = this.now() - started;
      this.stats[r.ok ? 'ok' : 'failed'] += 1;
      if (r.ok && opTag in this.stats) this.stats[opTag] += 1;
      this.stats.lastAt = this.now();
      // 日志绝不记录文档正文、单元格值、Cookie、令牌或完整 URL
      this.log(`op=${opTag} ok=${!!r.ok} via=${r.via || '-'} code=${r.code || ''} ms=${r.tookMs}`);
      return r;
    };
    const p = this.queue.then(run, run);
    this.queue = p.then(() => {}, () => {});
    return p;
  }

  isWriteEnabled() {
    return safe(() => this.writeEnabledFn() === true) === true;
  }

  async invoke(request = {}) {
    const name = String(request.name || '');
    const args = request.arguments || {};
    const sid = request.callerSessionId || '';
    if (name === '__capabilities') return { ok: true, writeEnabled: this.isWriteEnabled() };
    if (name === 'onebox_read') return this.read({ ...args, callerSessionId: sid });
    if (name === 'onebox_sheet_write') return this.writeSheet({ ...args, callerSessionId: sid });
    if (name === 'onebox_space_list') return this.listSpace({ ...args, callerSessionId: sid });
    throw new Error('未知工具');
  }

  read({ url, sheet = '', range = '', callerSessionId = '' } = {}) {
    const checked = policy.checkOneboxUrl(url, safe(() => this.domain()) || '', {
      insecureTest: this.insecureTest,
      testHosts: this.testHosts,
    });
    if (!checked.ok) return Promise.resolve({ ok: false, code: checked.reason, message: checked.message });
    const sh = policy.validateSheetName(sheet || checked.sheet, { required: false });
    if (!sh.ok) return Promise.resolve({ ok: false, code: sh.reason, message: sh.message });
    if (range) {
      try { policy.parseRange(range); } catch (e) {
        return Promise.resolve({ ok: false, code: 'bad-range', message: e.message });
      }
    }
    if (!this._checkRate(this.calls, this.rateMax, callerSessionId)) {
      return Promise.resolve({ ok: false, code: 'rate-limited', message: `本会话 10 分钟内调用已达 ${this.rateMax} 次上限，请稍后再试` });
    }
    return this._enqueue('read', callerSessionId, signal => this.client.readDocument({
      docId: checked.docId,
      url: checked.url,
      linkCode: checked.linkCode,
      sheet: sh.sheet,
      range: String(range || '').trim(),
      signal,
    }));
  }

  writeSheet({ url, op, sheet = '', startCell = 'A1', rows, allowFormula = false, callerSessionId = '' } = {}) {
    if (!this.isWriteEnabled()) {
      return Promise.resolve({
        ok: false,
        code: 'write-disabled',
        message: 'OneBox 在线表格写入默认关闭；如需让 AI 填写或修改表格，请在「设置 → 性能与组件 → 功能与组件 → 可选功能」中开启「OneBox 在线表格写入」',
      });
    }
    const checked = policy.checkOneboxUrl(url, safe(() => this.domain()) || '', {
      insecureTest: this.insecureTest,
      testHosts: this.testHosts,
    });
    if (!checked.ok) return Promise.resolve({ ok: false, code: checked.reason, message: checked.message });
    const valid = policy.validateWriteArgs({ op, sheet: sheet || (op !== 'create_sheet' ? checked.sheet : ''), startCell, rows, allowFormula });
    if (!valid.ok) return Promise.resolve({ ok: false, code: valid.reason, message: valid.message });
    if (!this._checkRate(this.calls, this.rateMax, callerSessionId)
      || !this._checkRate(this.writeCalls, this.writeRateMax, callerSessionId)) {
      return Promise.resolve({ ok: false, code: 'rate-limited', message: '本会话近期写入次数过多，已触发频控保护，请稍后再试' });
    }
    return this._enqueue('write', callerSessionId, signal => this.client.writeSpreadsheet({
      docId: checked.docId,
      url: checked.url,
      linkCode: checked.linkCode,
      op: valid.op,
      sheet: valid.sheet,
      startCell: valid.startCell,
      startRow: valid.startRow,
      startCol: valid.startCol,
      rows: valid.rows,
      totalCells: valid.totalCells,
      allowFormula: valid.allowFormula,
      signal,
    }));
  }

  listSpace({ query = '', path: folderPath = '', limit, callerSessionId = '' } = {}) {
    const valid = policy.validateSpaceListArgs({ query, path: folderPath, limit });
    if (!valid.ok) return Promise.resolve({ ok: false, code: valid.reason, message: valid.message });
    if (!this._checkRate(this.calls, this.rateMax, callerSessionId)) {
      return Promise.resolve({ ok: false, code: 'rate-limited', message: `本会话 10 分钟内调用已达 ${this.rateMax} 次上限，请稍后再试` });
    }
    return this._enqueue('space', callerSessionId, signal => this.client.listSpace({
      query: valid.query,
      segments: valid.segments,
      limit: valid.limit,
      signal,
    }));
  }

  status() {
    return { listening: !!this.bridge?.url, writeEnabled: this.isWriteEnabled(), ...this.stats };
  }
}

function trimMap(map) {
  while (map.size > MAP_MAX) map.delete(map.keys().next().value);
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 留下的临时文件无害 */ }
    throw error;
  }
}

function safe(fn) {
  try { return fn(); } catch { return null; }
}

module.exports = { OneboxMcpService, eligibleSession, MCP_NAME };
