'use strict';
// Issue #2993 回归测试：CodeAgent-Lite 卡片切换模型后，切到「后台」终端不再复用旧模型的保活终端，必须按新模型重启。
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

test('#2993 离开后台保温期间卡片换模型：立刻释放旧终端，再开后台按新模型重启而非复用旧终端', async t => {
  const { session, terminals } = await setup(t);
  const first = await session.attachTerminal({ cols: 120, rows: 30 });
  assert.equal(first.reused, false);
  assert.equal(argVal(terminals[0].options.args, '--model'), 'deepseek-v4.1-flash-1017');
  assert.equal(argVal(terminals[0].options.args, '--provider'), 'w3');

  // 离开后台，进入 3 分钟保温
  session.detachTerminal({ delayMs: 60_000 });
  assert.equal(terminals[0].killed, false, '未换模型前保温终端仍在');

  // 在卡片里切到新模型 GLM-5.3
  const switched = await session.configure({ model: 'GLM-5.3', provider: 'w3' });
  assert.equal(switched.ok, true);
  assert.equal(switched.modelId, 'GLM-5.3');
  assert.equal(switched.terminalClosed, true, '换模型后应自动释放闲置保温的旧模型终端');
  assert.equal(terminals[0].killed, true, '旧模型保温终端必须被关闭');

  // 3 分钟内再次点「后台」：不得复用旧终端，必须用新模型重启
  const second = await session.attachTerminal({ cols: 120, rows: 30 });
  assert.equal(second.reused, false, '换模型后再进后台不得复用旧终端');
  assert.equal(terminals.length, 2, '应启动新的后台终端进程');
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
  assert.equal(argVal(terminals[1].options.args, '--provider'), 'w3');
});

test('#2993 切到同一个模型与同一线路：保温终端照常复用，不无故重启', async t => {
  const { session, terminals } = await setup(t);
  await session.attachTerminal({});
  session.detachTerminal({ delayMs: 60_000 });
  const switched = await session.configure({ model: 'deepseek-v4.1-flash-1017', provider: 'w3' });
  assert.equal(switched.ok, true);
  assert.notEqual(switched.terminalClosed, true);
  assert.equal(terminals[0].killed, false);
  const second = await session.attachTerminal({});
  assert.equal(second.reused, true);
  assert.equal(terminals.length, 1);
});

test('#2993 同模型名换线路（provider 变化）：释放旧终端并按新 provider 重启', async t => {
  const { session, terminals } = await setup(t, { model: 'GLM-5.3', provider: 'w3' });
  await session.attachTerminal({});
  assert.equal(argVal(terminals[0].options.args, '--provider'), 'w3');
  session.detachTerminal({ delayMs: 60_000 });

  const switched = await session.configure({ model: 'GLM-5.3', provider: 'volcano' });
  assert.equal(switched.ok, true);
  assert.equal(terminals[0].killed, true, 'provider 变更也必须释放旧终端');

  const second = await session.attachTerminal({});
  assert.equal(second.reused, false);
  assert.equal(terminals.length, 2);
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
  assert.equal(argVal(terminals[1].options.args, '--provider'), 'volcano');
});

test('#2993 默认模型启动（options.model 为空）后在卡片里指定新模型：释放旧终端并带新 --model 重启', async t => {
  const { session, terminals } = await setup(t, { model: '', provider: '' });
  await session.attachTerminal({});
  assert.equal(argVal(terminals[0].options.args, '--model'), '');
  session.detachTerminal({ delayMs: 60_000 });

  await session.configure({ model: 'GLM-5.3', provider: 'w3' });
  assert.equal(terminals[0].killed, true);

  const second = await session.attachTerminal({});
  assert.equal(second.reused, false);
  assert.equal(terminals.length, 2);
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
  assert.equal(argVal(terminals[1].options.args, '--provider'), 'w3');
});

test('#2993 模型切换失败（清单里没有该模型）：不误关健康的保温终端', async t => {
  const { session, terminals } = await setup(t);
  await session.attachTerminal({});
  session.detachTerminal({ delayMs: 60_000 });

  await assert.rejects(() => session.configure({ model: 'no-such-model-xyz' }), /清单|没有|模型/);
  assert.equal(terminals[0].killed, false, '切换失败不得关掉原保温终端');
  const second = await session.attachTerminal({});
  assert.equal(second.reused, true);
  assert.equal(terminals.length, 1);
});

test('#2993 后台终端正忙时切模型不中断命令；命令结束并空闲后再开后台按新模型重启', async t => {
  const { serve, session, terminals } = await setup(t);
  await session.attachTerminal({});
  serve.busy();
  await until(() => session.client?.busyWithoutPrompt === true, '服务端报忙');
  session.detachTerminal({ delayMs: 60_000 });

  // 终端正忙：configure 不中断正在跑的命令
  const switched = await session.configure({ model: 'GLM-5.3', provider: 'w3' });
  assert.equal(switched.ok, true);
  assert.equal(terminals[0].killed, false, '后台终端在跑命令时不强杀');

  // 在忙期间回看后台仍复用正在跑的终端
  const whileBusy = await session.attachTerminal({});
  assert.equal(whileBusy.reused, true);
  assert.equal(terminals.length, 1);

  // 命令结束后再次进入后台：attachTerminal 比对到模型过期且已空闲，重启为新模型
  serve.idle();
  await until(() => session.client?.busyWithoutPrompt !== true, '服务端回到空闲');
  const afterIdle = await session.attachTerminal({});
  assert.equal(afterIdle.reused, false, '空闲后 attachTerminal 兜底比对模型不同并重启');
  assert.equal(terminals[0].killed, true);
  assert.equal(terminals.length, 2);
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
});

test('#2993 未经 detachTerminal（终端仍挂着）时模型变化，再离开后台不保留过期终端，下次打开按新模型重启', async t => {
  const { session, terminals } = await setup(t);
  await session.attachTerminal({});
  // 终端仍在挂着（无 terminalTimer）时调用 configure
  const switched = await session.configure({ model: 'GLM-5.3', provider: 'w3' });
  assert.equal(switched.ok, true);
  assert.equal(terminals[0].killed, false, '用户正看着终端时不突兀关掉');

  // 离开后台时已空闲且模型过期，直接收掉不白保温 3 分钟
  session.detachTerminal({ delayMs: 60_000 });
  assert.equal(terminals[0].killed, true, '离开后台时空闲过期终端直接释放');

  const reopened = await session.attachTerminal({});
  assert.equal(reopened.reused, false);
  assert.equal(terminals.length, 2);
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
});

test('#2993 R1 P1-1：后台忙时换模型，空闲后在卡片发 /config 并自动打开后台，命令落在新模型终端且不再被二次挂接杀掉', async t => {
  const { serve, session, terminals } = await setup(t, {
    liteParity: { tuiDisposeGuard: false, slashRoute: true },
    spawnTerminal: opts => {
      const term = new FakeTerminal(opts);
      terminals.push(term);
      setTimeout(() => { if (!term.killed) term.emitData('CodeAgent ready\r\n'); }, 20);
      return term;
    },
  });
  await session.attachTerminal({});
  serve.busy();
  await until(() => session.client?.busyWithoutPrompt === true, '服务端报忙');
  session.detachTerminal({ delayMs: 60_000 });

  // 后台正忙时在卡片换模型：保留正在跑命令的旧终端
  await session.configure({ model: 'GLM-5.3', provider: 'w3' });
  assert.equal(terminals[0].killed, false);

  // 后台恢复空闲
  serve.idle();
  await until(() => session.client?.busyWithoutPrompt !== true, '服务端空闲');

  // 从卡片发终端专用斜杠命令 /config
  session.welinkHooks = require('./fixtures/codeagent-terminal-screen').hooksFor(session);
  const cmdRes = await session.runInTerminal({ name: 'config', raw: '/config', reason: '配置页' });
  assert.equal(cmdRes.ok, true);
  assert.equal(cmdRes.openBackstage, true);
  assert.equal(terminals[0].killed, true, '代输入前应先释放旧模型终端');
  assert.equal(terminals.length, 2, '应在代输入前启动新模型终端');
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
  assert.ok(terminals[1].written.includes('/config'), '新模型终端必须收到 /config');
  assert.ok(terminals[1].written.includes('\r'), '新模型终端必须收到回车');
  assert.equal(terminals[0].written.length, 0, '旧模型终端不应收到 /config');

  // 界面响应 openBackstage 立即打开后台：应复用刚收到 /config 的新模型终端，绝不杀掉它
  const autoOpen = await session.attachTerminal({});
  assert.equal(autoOpen.reused, true, '自动打开后台应复用刚收到 /config 的新终端');
  assert.equal(terminals[1].killed, false, '刚收到 /config 的新终端不得被杀');
  assert.equal(terminals.length, 2);
});

test('#2993 R1 P1-2：卡片切模型尚未回包时立刻点后台，等待切换成功后按新模型重开而非复用旧终端', async t => {
  const { serve, session, terminals } = await setup(t);
  await session.attachTerminal({});
  session.detachTerminal({ delayMs: 60_000 });

  // 暂停模型清单响应，制造「切换未返回就点后台」竞态
  let releaseCatalog;
  serve.catalogGate = new Promise(resolve => { releaseCatalog = resolve; });

  const switchPromise = session.configure({ model: 'GLM-5.3', provider: 'w3' });
  await wait(30);
  const attachPromise = session.attachTerminal({});
  await wait(30);

  // 放行模型清单响应
  serve.catalogGate = null;
  releaseCatalog();

  const [sw, att] = await Promise.all([switchPromise, attachPromise]);
  assert.equal(sw.ok, true);
  assert.equal(att.ok, true);
  assert.equal(att.reused, false, '等待模型切换完成后不得复用旧模型终端');
  assert.equal(terminals[0].killed, true, '旧模型终端必须被关闭');
  assert.equal(terminals.length, 2);
  assert.equal(argVal(terminals[1].options.args, '--model'), 'GLM-5.3');
});

test('#2993 R1 P1-2 失败保留与中途离开：切换失败复用原终端；等切换时切回卡片不偷开终端', async t => {
  const { serve, session, terminals } = await setup(t);
  await session.attachTerminal({});
  session.detachTerminal({ delayMs: 60_000 });

  // 1) 切换失败：attach 等完后仍复用健康原终端
  let releaseFail;
  serve.catalogGate = new Promise(resolve => { releaseFail = resolve; });
  serve.catalogError = { status: 500, body: { error: 'fail' } };
  const failSw = session.configure({ model: 'GLM-5.3', provider: 'w3' });
  await wait(25);
  const attOnFail = session.attachTerminal({});
  await wait(25);
  serve.catalogGate = null;
  releaseFail();
  await assert.rejects(() => failSw, /读不到|清单/);
  const resFail = await attOnFail;
  assert.equal(resFail.ok, true);
  assert.equal(resFail.reused, true, '模型切换失败后应继续复用原健康终端');
  assert.equal(terminals[0].killed, false);
  assert.equal(terminals.length, 1);

  // 2) 等切换时用户再次切回卡片（detachTerminal）：切换成功后关闭旧终端，但不偷开新终端
  serve.catalogError = null;
  session.detachTerminal({ delayMs: 60_000 });
  let releaseOk;
  serve.catalogGate = new Promise(resolve => { releaseOk = resolve; });
  const okSw = session.configure({ model: 'GLM-5.3', provider: 'w3' });
  await wait(25);
  const attCancelled = session.attachTerminal({});
  await wait(25);
  session.detachTerminal({ delayMs: 60_000 });
  serve.catalogGate = null;
  releaseOk();
  const [sw2, att2] = await Promise.all([okSw, attCancelled]);
  assert.equal(sw2.ok, true);
  assert.equal(att2.cancelled, true, '等待期间切回卡片应取消本次挂接');
  assert.equal(terminals[0].killed, true, '旧模型保温终端仍被释放');
  assert.equal(terminals.length, 1, '无人观看后台时不得偷开新终端');
});

