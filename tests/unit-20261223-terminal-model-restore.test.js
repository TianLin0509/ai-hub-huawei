'use strict';
// 2026-12-23：卡片「后台」终端关掉后把账号默认模型恢复成原值（core/codeagent-terminal-model-restore.js）。
// 假 serve / 假终端照抄 #2993 回归（unit-20261222-codeagent-2993-backstage-model.test.js）。旧代码没有这个模块，各条都失败。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

const SID = '2993af01-c06d-4619-988b-ea0f99968c2f';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = check(); if (v) return v; await wait(5); }
  throw new Error('等待超时：' + label);
}

const DEFAULT_CATALOG = {
  providers: [
    {
      id: 'w3',
      name: 'W3',
      models: {
        'deepseek-v4.1-flash-1017': { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash' },
        'GLM-5.3': { id: 'GLM-5.3', name: 'GLM-5.3' },
      },
    },
    {
      id: 'volcano',
      name: 'Volcano-MaaS',
      models: {
        'GLM-5.3': { id: 'GLM-5.3', name: 'GLM-5.3' },
      },
    },
  ],
};

class FakeServe extends EventEmitter {
  constructor() {
    super();
    this.streams = new Set();
    this.token = 'fake-token-2993';
    this.proc = { pid: 9293 };
    this.status = { type: 'idle' };
    this.catalog = DEFAULT_CATALOG;
    this.catalogGate = null;
    this.server = http.createServer((req, res) => this.handle(req, res));
  }
  async listen() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
  }
  get pid() { return this.proc.pid; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  async ensure() { return this; }
  release() {}
  send(type, properties) {
    if (type === 'session.status') this.status = properties.status;
    if (type === 'session.idle') this.status = { type: 'idle' };
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID: SID, ...properties } })}\n\n`;
    for (const s of this.streams) s.write(frame);
  }
  busy() { this.send('session.status', { status: { type: 'busy' } }); }
  idle() { this.send('session.idle', {}); }
  async close() {
    for (const s of this.streams) s.destroy();
    this.streams.clear();
    this.server.closeAllConnections?.();
    await new Promise(resolve => this.server.close(resolve));
  }
  handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/api/v2/config/providers') {
        const respond = () => {
          if (this.catalogError) return json(this.catalogError.status || 500, this.catalogError.body || { error: 'boom' });
          json(200, this.catalog);
        };
        if (this.catalogGate) { this.catalogGate.then(respond, respond); return; }
        return respond();
      }
      if (url.pathname === '/api/v2/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"type":"server.connected","properties":{}}\n\n');
        this.streams.add(res);
        res.on('close', () => this.streams.delete(res));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/session') {
        return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      }
      if (req.method === 'GET' && url.pathname === `/api/v2/session/${SID}`) {
        return json(200, { id: SID, model: { providerID: 'w3', id: 'deepseek-v4.1-flash-1017' } });
      }
      if (url.pathname === '/api/v2/session/status') return json(200, { [SID]: this.status });
      if (url.pathname.endsWith('/message')) return json(200, []);
      if (url.pathname === '/api/v2/global/health') return json(200, { ok: true });
      json(404, {});
    });
  }
}

class FakeTerminal {
  constructor(options) {
    this.options = options;
    this.killed = false;
    this.resizes = [];
    this.written = [];
    this.exitListeners = [];
    this.dataListeners = [];
  }
  onData(fn) { this.dataListeners.push(fn); }
  onExit(fn) { this.exitListeners.push(fn); }
  emitData(chunk) { for (const fn of this.dataListeners) fn(chunk); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  write(data) { this.written.push(data); }
  kill() {
    if (this.killed) return;
    this.killed = true;
    for (const fn of this.exitListeners) fn();
  }
}

function argVal(args, flag) {
  const i = (args || []).indexOf(flag);
  return i >= 0 ? args[i + 1] : '';
}

async function setup(t, extra = {}) {
  const serve = new FakeServe();
  await serve.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-2993-'));
  const terminals = [];
  const session = new CodeAgentServeSession({
    id: 'hub-2993-1',
    cwd: dir,
    host: serve,
    model: 'deepseek-v4.1-flash-1017',
    provider: 'w3',
    dataDir: dir,
    liteParity: { tuiDisposeGuard: false },
    spawnTerminal: opts => { const term = new FakeTerminal(opts); terminals.push(term); return term; },
    ...extra,
  });
  await session.start();
  t.after(async () => {
    session.kill();
    await serve.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { serve, session, terminals };
}

// 用到时再加载：旧代码没有这个模块，各条逐条失败。
const R = new Proxy({}, { get: (_, k) => require('../core/codeagent-terminal-model-restore')[k] });
function account(t, initial = { model: 'User-Default', provider: 'w3', theme: 'dark' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'term-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'cac'); fs.mkdirSync(dir);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(initial));
  const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const cliWrites = (model, provider) => fs.writeFileSync(file, JSON.stringify({ ...read(), model, ...(provider ? { provider } : {}) }));
  return { root, dir, file, dataDir, read, cliWrites };
}
const quiet = { onWrite: () => {} };

test('单开：终端写成卡片模型，退出后写回原值，其余字段原样', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' });
  a.cliWrites('Card-A');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'restored');
  assert.deepEqual(a.read(), { model: 'User-Default', provider: 'w3', theme: 'dark' });
  assert.equal(fs.existsSync(path.join(a.dataDir, R.STATE_FILE)), false, '记录已删');
});

test('连开两个同模型：先关的不写回，最后一个关掉才写回', t => {
  const a = account(t);
  const t1 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  const t2 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  assert.equal(R.end({ dataDir: a.dataDir, tag: t1, ...quiet }), 'deferred');
  assert.equal(a.read().model, 'Card-A');
  assert.equal(R.end({ dataDir: a.dataDir, tag: t2, ...quiet }), 'restored');
  assert.equal(a.read().model, 'User-Default');
});

test('两个不同模型、后开先关：第二个不把第一个的临时值当原值，最后仍写回真正的原值', t => {
  const a = account(t);
  const t1 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  const t2 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-B' }); a.cliWrites('Card-B');
  assert.equal(R.end({ dataDir: a.dataDir, tag: t2, ...quiet }), 'deferred');
  assert.equal(R.end({ dataDir: a.dataDir, tag: t1, ...quiet }), 'restored', '当前值 Card-B 属于本轮写过的模型');
  assert.equal(a.read().model, 'User-Default');
});

test('用户中途在终端里换成别的模型：不动', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  a.cliWrites('User-Picked');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'unchanged');
  assert.equal(a.read().model, 'User-Picked');
});

test('Hub 中途退出：下次启动按记录补写回；别的活着的 Hub 窗口开着的终端不受影响', t => {
  const a = account(t);
  R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A', pid: 999991 }); a.cliWrites('Card-A');
  assert.deepEqual(R.recover({ dataDir: a.dataDir, alive: () => false, ...quiet }), ['restored']);
  assert.equal(a.read().model, 'User-Default');
  const b = account(t);
  R.begin({ dataDir: b.dataDir, configDir: b.dir, model: 'Card-A', pid: 999992 }); b.cliWrites('Card-A');
  assert.deepEqual(R.recover({ dataDir: b.dataDir, alive: p => p === 999992, ...quiet }), [], '那个 Hub 还活着：不写回');
  assert.equal(b.read().model, 'Card-A');
});

test('写回前文件刚被别人改过：这次不覆盖，重读重判后只改模型、保留别人刚改的字段', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  let reads = 0;
  const fsModule = { ...fs, readFileSync: (f, ...rest) => {
    const text = fs.readFileSync(f, ...rest);
    if (String(f) === a.file && ++reads === 1) fs.writeFileSync(a.file, JSON.stringify({ ...JSON.parse(text), theme: 'light' })); // 第一次读之后、写之前别人改了
    return text;
  } };
  assert.equal(R.end({ dataDir: a.dataDir, tag, fsModule, ...quiet }), 'restored', '第 2 次按最新内容重判后写回');
  assert.equal(a.read().theme, 'light', '别人刚改的字段没被覆盖'); assert.equal(a.read().model, 'User-Default');
});

test('抽查：写回时文件一直被改（3 次都放弃）：保留记录、清空登记，下次 Hub 启动补写回', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  let n = 0;
  const fsModule = { ...fs, readFileSync: (f, ...rest) => {
    const text = fs.readFileSync(f, ...rest);
    if (String(f) === a.file) fs.writeFileSync(a.file, JSON.stringify({ ...JSON.parse(text), tick: ++n })); // 每次读完都有人又写了一次
    return text;
  } };
  assert.equal(R.end({ dataDir: a.dataDir, tag, fsModule, ...quiet }), 'skipped');
  assert.equal(a.read().model, 'Card-A', '没覆盖');
  const state = JSON.parse(fs.readFileSync(path.join(a.dataDir, R.STATE_FILE), 'utf8'));
  const entry = Object.values(state.entries)[0];
  assert.ok(entry, '记录保留'); assert.deepEqual(entry.open, [], '登记已清空'); assert.equal(entry.prior, 'User-Default');
  assert.deepEqual(R.recover({ dataDir: a.dataDir, ...quiet }), ['restored'], '下次启动补写回');
  assert.equal(a.read().model, 'User-Default');
  assert.equal(fs.existsSync(path.join(a.dataDir, R.STATE_FILE)), false);
});

test('抽查：后台开着时用户主动把默认设成卡片同一个模型：关后台后仍是它', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  assert.equal(R.adopt({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }), 'adopted');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'unchanged');
  assert.equal(a.read().model, 'Card-A');
});

test('抽查：两个后台 A、B 开着，用户主动设默认为 B（本轮终端写过的值）：关掉两个后仍是 B', t => {
  const a = account(t);
  const t1 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  const t2 = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-B' }); a.cliWrites('Card-B');
  a.cliWrites('Card-B'); R.adopt({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-B' });
  assert.equal(R.end({ dataDir: a.dataDir, tag: t2, ...quiet }), 'deferred');
  R.end({ dataDir: a.dataDir, tag: t1, ...quiet });
  assert.equal(a.read().model, 'Card-B');
});

test('抽查：用户设了默认之后终端又发消息写回卡片模型：关后台时恢复成用户设的，不是更早的旧值', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  a.cliWrites('Third-B'); R.adopt({ dataDir: a.dataDir, configDir: a.dir, model: 'Third-B' });
  a.cliWrites('Card-A'); // 终端里又发了一条，CLI 再写一次
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'restored');
  assert.equal(a.read().model, 'Third-B');
  assert.equal(a.read().provider, 'w3');
});

test('抽查：没开后台时 adopt 什么都不做', t => {
  const a = account(t);
  assert.equal(R.adopt({ dataDir: a.dataDir, configDir: a.dir, model: 'X' }), 'none');
  assert.equal(fs.existsSync(path.join(a.dataDir, R.STATE_FILE)), false);
});

test('终端也改了 provider：成对写回；记录里只有模型名和渠道名', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A', provider: 'rams' });
  const state = JSON.parse(fs.readFileSync(path.join(a.dataDir, R.STATE_FILE), 'utf8'));
  const entry = Object.values(state.entries)[0];
  assert.deepEqual(Object.keys(entry).sort(), ['file', 'hadModel', 'hadProvider', 'models', 'open', 'prior', 'priorMtime', 'priorProvider', 'providers'].sort());
  a.cliWrites('Card-A', 'rams');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'restored');
  assert.deepEqual(a.read(), { model: 'User-Default', provider: 'w3', theme: 'dark' });
});

test('回退开关 AI_HUB_CODEAGENT_TERMINAL_MODEL_RESTORE=0：不记、不写回', t => {
  const a = account(t);
  const env = { AI_HUB_CODEAGENT_TERMINAL_MODEL_RESTORE: '0' };
  assert.equal(R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A', env }), '');
  a.cliWrites('Card-A');
  assert.equal(a.read().model, 'Card-A');
});

test('卡片后台：启动前记原值，「返回卡片」保温期间不写回，终端进程真正退出才写回', async t => {
  const a = account(t, { model: 'deepseek-v4.1-flash-1017', provider: 'w3' });
  const { serve, session, terminals } = await setup(t, { model: 'GLM-5.3', provider: 'w3' });
  serve.configDir = a.dir; serve.dataDir = a.dataDir;
  await session.attachTerminal({ cols: 120, rows: 30 });
  assert.equal(argVal(terminals[0].options.args, '--model'), 'GLM-5.3');
  a.cliWrites('GLM-5.3'); // 真 CLI 启动 0.8 秒就写
  session.detachTerminal({ delayMs: 60_000 });
  assert.equal(terminals[0].killed, false);
  assert.equal(a.read().model, 'GLM-5.3', '保温期间默认仍是卡片模型');
  terminals[0].kill();
  assert.equal(a.read().model, 'deepseek-v4.1-flash-1017', '终端退出后写回原值');
});

test('审查：记录文件损坏读不出时不改也不删它', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A' }); a.cliWrites('Card-A');
  const sf = path.join(a.dataDir, R.STATE_FILE);
  fs.writeFileSync(sf, '{broken');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'skipped');
  assert.equal(fs.readFileSync(sf, 'utf8'), '{broken', '损坏的记录原样保留');
  assert.equal(a.read().model, 'Card-A');
});

test('审查：用户把渠道改成本轮没写过的值（模型仍是卡片模型）：整对不动，免得模型和渠道错配', t => {
  const a = account(t);
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Card-A', provider: 'rams' }); a.cliWrites('Card-A', 'rams');
  a.cliWrites('Card-A', 'user-route');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'unchanged');
  assert.deepEqual(a.read(), { model: 'Card-A', provider: 'user-route', theme: 'dark' });
});

test('审查：卡片与默认同一个模型、只是线路不同：终端改了线路，退出后线路也恢复', t => {
  const a = account(t, { model: 'GLM-5.3', provider: 'w3' });
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'GLM-5.3', provider: 'rams' });
  a.cliWrites('GLM-5.3', 'rams');
  assert.equal(R.end({ dataDir: a.dataDir, tag, ...quiet }), 'restored');
  assert.deepEqual(a.read(), { model: 'GLM-5.3', provider: 'w3' });
});

test('审查：Hub 启动先补写回再起默认模型看护，看护把这次写回记成 Hub 来源、不回滚', t => {
  const a = account(t, { model: 'Card-A', provider: 'w3' }); // 上次 Hub 崩溃时终端已把默认改成卡片模型
  const guard = require('../core/codeagent-default-model-guard');
  fs.mkdirSync(path.join(a.dataDir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(a.dataDir, 'logs', 'codeagent-settings-state.json'), JSON.stringify({ model: 'Card-A', lastChange: { at: Date.now() - 60000, source: 'external' } }));
  const state = { entries: { [path.resolve(a.file).toLowerCase()]: { file: a.file, hadModel: true, prior: 'User-Default', hadProvider: true, priorProvider: 'w3', models: ['Card-A'], providers: ['w3'], open: ['999993:1:x'] } } };
  fs.writeFileSync(path.join(a.dataDir, R.STATE_FILE), JSON.stringify(state));
  assert.deepEqual(R.recover({ dataDir: a.dataDir, alive: () => false }), ['restored']); // 默认 onWrite 登记 Hub 写
  const w = guard.watchPersonal({ dataDir: a.dataDir, dir: a.dir, intervalMs: 60000 });
  t.after(() => w.stop());
  assert.equal(a.read().model, 'User-Default', '看护没有把写回回滚');
  const log = fs.readFileSync(path.join(a.dataDir, 'logs', 'codeagent-model.log'), 'utf8');
  assert.match(log, /source=hub:terminal-model-restore/);
});

test('抽查：看护开着时写回、修改时间又放回旧值：看护仍看到这次改动，记成 Hub 写，不回滚', async t => {
  // 两个模型名等长：文件大小不变、修改时间放回旧值，只剩换名和变更时间能让轮询看到（最难认的情形）
  const a = account(t, { model: 'Model-AAAA', provider: 'w3', theme: 'dark' });
  const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(a.file, old, old);
  const guard = require('../core/codeagent-default-model-guard');
  const w = guard.watchPersonal({ dataDir: a.dataDir, dir: a.dir, intervalMs: 50 });
  t.after(() => w.stop());
  const logFile = path.join(a.dataDir, 'logs', 'codeagent-model.log');
  const logText = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
  const until = async (ok, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms && !ok()) await new Promise(r => setTimeout(r, 50)); return ok(); };
  const tag = R.begin({ dataDir: a.dataDir, configDir: a.dir, model: 'Model-BBBB' });
  a.cliWrites('Model-BBBB'); // 终端写了卡片模型
  assert.ok(await until(() => /after=Model-BBBB/.test(logText())), '看护看到终端那次改写');
  assert.equal(R.end({ dataDir: a.dataDir, tag }), 'restored'); // 默认 onWrite 登记 Hub 写
  assert.ok(Math.abs(fs.statSync(a.file).mtimeMs - old.getTime()) < 2000, '修改时间放回旧值');
  assert.ok(await until(() => /after=Model-AAAA/.test(logText())), '修改时间放回旧值后看护仍看到写回');
  const line = logText().split('\n').filter(l => /after=Model-AAAA/.test(l)).pop();
  assert.match(line, /source=hub:terminal-model-restore/, '记成 Hub 自己写的，不当外部改动');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(a.read().model, 'Model-AAAA', '没有回滚');
  assert.doesNotMatch(logText(), /rollback/i, '没有回滚记录');
});
