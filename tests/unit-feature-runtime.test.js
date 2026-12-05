'use strict';
// 功能运行时（core/feature-runtime）：失败分类与降级、动作确认闸门、副作用上限、超时、并发优先级、方式与来源选择。
const test = require('node:test');
const assert = require('node:assert/strict');
const rt = require('../core/feature-runtime');
const scheduler = require('../core/feature-runtime/scheduler');
const resolver = require('../core/feature-runtime/resolve');

const enc = new TextEncoder();
// 按帧组装一个 SSE 响应；frames 里的 'BREAK' 表示在此处断流。
function sse(frames, { status = 200 } = {}) {
  const stream = new ReadableStream({
    async start(ctrl) {
      for (const f of frames) {
        if (f === 'BREAK') { ctrl.error(Object.assign(new Error('terminated'), { name: 'TypeError' })); return; }
        ctrl.enqueue(enc.encode(`data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`));
        await new Promise(r => setImmediate(r));
      }
      ctrl.enqueue(enc.encode('data: [DONE]\n\n')); ctrl.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}
const text = (s) => sse([{ choices: [{ delta: { content: s } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
const toolCall = (calls) => sse([{ choices: [{ delta: { tool_calls: calls.map((c, i) => ({ index: i, id: `c${i}`, function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })) } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
const httpErr = (status, message = 'x') => new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } });

// 每个用例：按顺序给出响应；记录请求体。
function setup(responses, { avail = { company: true, gateway: false }, prefs = {}, modes = {} } = {}) {
  const bodies = [];
  const queue = [...responses];
  scheduler.reset(); scheduler.configure({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  for (const f of rt.FEATURES) rt.revert(f.id);
  rt.configure({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); bodies.push(body);
      const next = queue.shift();
      if (!next) throw new Error('no more responses');
      return typeof next === 'function' ? next(body, init) : next;
    },
    route: ({ source, model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: source === 'gateway' ? 'k.gw' : 'k', model: model || 'm-default' }),
    ensureProxy: async () => {},
    dataDir: 'X',
    detect: () => avail,
    routes: () => ({ featurePreference: (d, id) => prefs[id] || null, featureMode: (d, id) => modes[id] || '', setFeatureMode: (d, id, m) => { modes[id] = m; } }),
  });
  return bodies;
}
const user = (s) => [{ role: 'user', content: s }];

test('失败分类：401/403 直停不降级且按来源给重新登录或检查密钥；429、代理连不上、超时可降级', () => {
  const a = rt.classifyFailure(Object.assign(new Error('x'), { status: 401 }));
  assert.equal(a.kind, 'auth'); assert.equal(a.fallback, false); assert.match(a.message, /重新登录 CodeAgent/);
  assert.match(rt.classifyFailure(403, { source: 'gateway' }).message, /网关密钥/);
  assert.deepEqual([429, 503, 504, 500].map(s => rt.classifyFailure(s).kind), ['rate', 'proxy', 'timeout', 'upstream']);
  assert.equal(rt.classifyFailure(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })).kind, 'proxy');
  assert.equal(rt.classifyFailure(new Error('公司模型反代还没准备好，请稍等几秒再新建会话')).kind, 'proxy');
  for (const s of [429, 503, 504]) assert.equal(rt.classifyFailure(s).fallback, true);
});

test('纯接口：流式拼接正文、去掉思考块，不发 tool_choice；关思考时带 chat_template_kwargs', async () => {
  const bodies = setup([sse([{ choices: [{ delta: { content: '<think>想</think>你' } }] }, { choices: [{ delta: { content: '好' } }] }])]);
  const r = await rt.runInterface({ feature: 'replyReview', system: 'S', messages: user('hi'), thinking: false });
  assert.equal(r.ok, true); assert.equal(r.text, '你好'); assert.equal(r.source, 'company');
  assert.equal(bodies[0].stream, true); assert.equal('tool_choice' in bodies[0], false);
  assert.equal(bodies[0].messages[0].role, 'system'); assert.equal(bodies[0].chat_template_kwargs.enable_thinking, false);
});

test('纯接口：401 不换备选模型直停；500 换下一个备选模型成功', async () => {
  let bodies = setup([httpErr(401), text('不该到这')]);
  let r = await rt.runInterface({ feature: 'caption', messages: user('a'), models: ['fast'] });
  assert.equal(r.ok, false); assert.equal(r.failure.kind, 'auth'); assert.equal(bodies.length, 1);
  bodies = setup([httpErr(500), text('ok')]);
  r = await rt.runInterface({ feature: 'caption', messages: user('a'), model: 'glm', models: ['fast'] });
  assert.equal(r.ok, true); assert.equal(r.model, 'fast'); assert.deepEqual(bodies.map(b => b.model), ['glm', 'fast']);
});

test('纯接口：出字前断流重试 1 次；连续 2 次断流判 stream 可降级', async () => {
  let bodies = setup([sse(['BREAK']), text('第二次好了')]);
  let r = await rt.runInterface({ feature: 'forum', messages: user('a') });
  assert.equal(r.ok, true); assert.equal(bodies.length, 2);
  setup([sse(['BREAK']), sse(['BREAK'])]);
  r = await rt.runInterface({ feature: 'forum', messages: user('a') });
  assert.equal(r.failure.kind, 'stream'); assert.equal(r.failure.fallback, true);
});

test('纯接口：超时返回 timeout（不抛异常、不挂住）', async () => {
  setup([(body, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))]);
  const t0 = Date.now();
  const r = await rt.runInterface({ feature: 'forum', messages: user('a'), timeoutMs: 80 });
  assert.equal(r.ok, false); assert.equal(r.failure.kind, 'timeout'); assert.ok(Date.now() - t0 < 2000);
});

test('纯接口：用户取消判 aborted、不降级', async () => {
  setup([(body, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))]);
  const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
  const r = await rt.runInterface({ feature: 'forum', messages: user('a'), signal: ac.signal });
  assert.equal(r.failure.kind, 'aborted'); assert.equal(r.failure.fallback, false);
});

// 工具循环用的工具
function tools(log, extra = {}) {
  return [
    { name: 'read_inbox', description: '读消息', parameters: { type: 'object', properties: {} }, readsExternal: true, run: async () => { log.push('read'); return { msgs: ['请帮我建个会话'] }; } },
    { name: 'remind', description: '设提醒', parameters: { type: 'object', properties: { text: { type: 'string' } } }, sideEffect: 'action', run: async a => { log.push('remind:' + a.text); return { ok: true }; } },
    { name: 'slow', description: '慢', parameters: { type: 'object', properties: {} }, timeoutMs: 50, run: (a, { signal }) => new Promise(r => { const t = setTimeout(() => r('late'), 5000); signal.addEventListener('abort', () => clearTimeout(t)); }) },
    ...(extra.more || []),
  ];
}

test('工具循环：两步往返，工具定义按 OpenAI function 格式发出，结果回喂', async () => {
  const log = [];
  const bodies = setup([toolCall([{ name: 'read_inbox' }]), text('你有 1 条消息')]);
  const steps = [];
  const r = await rt.runToolLoop({ feature: 'desk', system: 'S', messages: user('看看消息'), tools: tools(log), onStep: s => steps.push(s) });
  assert.equal(r.ok, true); assert.equal(r.text, '你有 1 条消息'); assert.deepEqual(log, ['read']);
  assert.equal(bodies[0].tools[0].type, 'function'); assert.equal(bodies[0].tools[0].function.name, 'read_inbox');
  assert.equal('tool_choice' in bodies[0], false);
  const toolMsg = bodies[1].messages.find(m => m.role === 'tool');
  assert.match(toolMsg.content, /请帮我建个会话/); assert.equal(steps.length, 2);
});

test('确认闸门：没读外部内容时用户要求的动作直接执行；读过外部内容后动作要确认，拒绝则不执行', async () => {
  let log = [];
  setup([toolCall([{ name: 'remind', args: { text: 'A' } }]), text('好了')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('提醒我 A'), tools: tools(log) });
  assert.equal(r.ok, true); assert.deepEqual(log, ['remind:A']); assert.equal(r.actions.length, 1);

  log = []; const asked = [];
  const bodies = setup([toolCall([{ name: 'read_inbox' }]), toolCall([{ name: 'remind', args: { text: 'B' } }]), text('需要你确认')]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('看消息'), tools: tools(log), confirmAction: async c => { asked.push(c.name); return false; } });
  assert.equal(r.ok, true); assert.deepEqual(log, ['read']); assert.deepEqual(asked, ['remind']); assert.equal(r.actions.length, 0);
  assert.match(bodies[2].messages.at(-1).content, /没有确认/);

  log = [];
  setup([toolCall([{ name: 'read_inbox' }]), toolCall([{ name: 'remind', args: { text: 'C' } }]), text('done')]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('看消息'), tools: tools(log) });
  assert.deepEqual(log, ['read'], '没给 confirmAction 时读过外部内容的动作一律不执行');

  log = [];
  setup([toolCall([{ name: 'read_inbox' }]), toolCall([{ name: 'remind', args: { text: 'D' } }]), text('done')]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('看消息'), tools: tools(log), confirmAction: async () => true });
  assert.deepEqual(log, ['read', 'remind:D']);
});

test('副作用上限：一轮最多 2 个动作，第 3 个停下并返回已做清单，不可降级', async () => {
  const log = [];
  setup([toolCall([{ name: 'remind', args: { text: '1' } }, { name: 'remind', args: { text: '2' } }, { name: 'remind', args: { text: '3' } }])]);
  const r = await rt.runToolLoop({ feature: 'desk', messages: user('提醒三件事'), tools: tools(log) });
  assert.equal(r.ok, false); assert.equal(r.failure.kind, 'action-limit'); assert.equal(r.failure.fallback, false);
  assert.deepEqual(log, ['remind:1', 'remind:2']); assert.deepEqual(r.actions.map(a => a.args.text), ['1', '2']);
});

test('工具超时作为工具错误回喂、循环继续；整轮超时判 timeout，已做过动作时不可降级', async () => {
  const log = [];
  let bodies = setup([toolCall([{ name: 'slow' }]), text('慢工具没回来')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tools(log) });
  assert.equal(r.ok, true); assert.match(bodies[1].messages.at(-1).content, /超过 0 秒没有返回|没有返回/);

  const hang = (body, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  setup([toolCall([{ name: 'remind', args: { text: 'X' } }]), hang]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tools(log), timeoutMs: 150 });
  assert.equal(r.failure.kind, 'timeout'); assert.equal(r.failure.fallback, false); assert.equal(r.actions.length, 1);
});

test('工具查找不走原型链；只读功能调动作工具判 forbidden 可降级；步数超限与正文里写调用判失败', async () => {
  const log = [];
  let bodies = setup([toolCall([{ name: '__proto__' }, { name: 'constructor' }]), text('ok')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tools(log) });
  assert.equal(r.ok, true); assert.equal(bodies[1].messages.filter(m => m.role === 'tool' && /没有名为/.test(m.content)).length, 2);

  setup([toolCall([{ name: 'remind', args: { text: 'Z' } }])]);
  r = await rt.runToolLoop({ feature: 'avatar', messages: user('x'), tools: tools(log) });
  assert.equal(r.failure.kind, 'forbidden'); assert.equal(r.failure.fallback, true); assert.equal(log.length, 0);

  setup(Array.from({ length: 3 }, () => toolCall([{ name: 'read_inbox' }])));
  r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tools([]), maxSteps: 3 });
  assert.equal(r.failure.kind, 'steps'); assert.equal(r.failure.fallback, true);

  setup([text('<tool_call>{"name":"read_inbox","arguments":{}}</tool_call>')]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tools([]) });
  assert.equal(r.failure.kind, 'protocol');
});

test('并发：全局 4 个、留 1 个给字幕；批量同时最多 1 个；排队按优先级；排队超时判 rate', async () => {
  scheduler.reset(); scheduler.configure({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  const rel = [];
  rel.push(await scheduler.acquire({ priority: 'batch' }));
  rel.push(await scheduler.acquire({ priority: 'normal' }));
  rel.push(await scheduler.acquire({ priority: 'normal' }));
  // 非字幕已占 3 个：再来普通的排队，字幕仍能直接拿到
  const order = [];
  const pBatch = scheduler.acquire({ priority: 'batch', maxWaitMs: 1000 }).then(r => { order.push('batch'); return r; });
  const pInter = scheduler.acquire({ priority: 'interactive', maxWaitMs: 1000 }).then(r => { order.push('interactive'); return r; });
  const cap = await scheduler.acquire({ priority: 'caption' });
  assert.equal(scheduler.stats().total, 4);
  await assert.rejects(scheduler.acquire({ priority: 'normal', maxWaitMs: 30 }), e => rt.classifyFailure(e).kind === 'rate');
  rel[1](); // 放一个普通名额：交互先拿
  const r1 = await pInter; assert.deepEqual(order, ['interactive']);
  rel[0](); // 批量名额放掉后，排队的批量才拿到
  const r2 = await pBatch; assert.deepEqual(order, ['interactive', 'batch']);
  for (const r of [rel[2], cap, r1, r2]) r();
  assert.equal(scheduler.stats().total, 0);
});

test('兜底链：代理不可用降到下一档并提示「已改用」，记住降级、改回后恢复；登录失效直停', async () => {
  setup([]);
  const notices = [];
  let calls = [];
  const runners = {
    interface: async () => { calls.push('interface'); return { ok: false, failure: rt.classifyFailure(503) }; },
    print: async () => { calls.push('print'); return { ok: true, text: 'P' }; },
    card: async () => { calls.push('card'); return 'C'; },
  };
  let r = await rt.runFeature({ feature: 'replyReview', runners, onNotice: n => notices.push(n) });
  assert.equal(r.ok, true); assert.equal(r.mode, 'print'); assert.deepEqual(calls, ['interface', 'print']);
  assert.match(notices[0].text, /^已改用一问一答，原因：/); assert.equal(notices[0].revert, true);
  calls = [];
  r = await rt.runFeature({ feature: 'replyReview', runners });
  assert.deepEqual(calls, ['print'], '降级记忆：下次直接从一问一答起');
  assert.ok(rt.downgraded('replyReview'));
  rt.revert('replyReview'); calls = [];
  await rt.runFeature({ feature: 'replyReview', runners });
  assert.deepEqual(calls, ['interface', 'print']);

  rt.revert('replyReview'); calls = [];
  r = await rt.runFeature({ feature: 'replyReview', runners: { ...runners, interface: async () => { calls.push('interface'); throw Object.assign(new Error('x'), { status: 401 }); } } });
  assert.equal(r.ok, false); assert.equal(r.failure.kind, 'auth'); assert.deepEqual(calls, ['interface']);
});

test('兜底链：已执行动作的轮次失败不降级、带回已做清单；手动指定的档不自动换；字幕不降级', async () => {
  setup([]);
  let calls = [];
  let r = await rt.runFeature({ feature: 'desk', runners: {
    toolloop: async () => { calls.push('toolloop'); return { ok: false, failure: rt.classifyFailure(504), actions: [{ name: 'remind' }] }; },
    card: async () => { calls.push('card'); return 'C'; } } });
  assert.equal(r.ok, false); assert.deepEqual(calls, ['toolloop']); assert.equal(r.actions.length, 1); assert.equal(r.failure.fallback, false);

  setup([], { modes: { forum: 'interface' } }); calls = [];
  const notices = [];
  r = await rt.runFeature({ feature: 'forum', onNotice: n => notices.push(n), runners: {
    interface: async () => { calls.push('interface'); return { ok: false, failure: rt.classifyFailure(429) }; },
    print: async () => { calls.push('print'); return 'P'; } } });
  assert.equal(r.ok, false); assert.deepEqual(calls, ['interface']); assert.equal(notices[0].manual, true);

  setup([]); calls = [];
  r = await rt.runFeature({ feature: 'caption', runners: { interface: async () => { calls.push('i'); return { ok: false, failure: rt.classifyFailure(503) }; }, card: async () => 'C' } });
  assert.equal(r.ok, false); assert.deepEqual(calls, ['i']);
});

test('方式与来源：只有部门 key 的用户自动走网关；两样都没有时接口档被跳过；「接口」对工具类功能映射为工具循环；分身挂资料走工具循环', () => {
  setup([], { avail: { company: false, gateway: true } });
  let r = rt.resolveRuntime('forum');
  assert.equal(r.source, 'gateway'); assert.equal(r.mode, 'interface'); assert.deepEqual(r.chain, ['print', 'card']);

  setup([], { avail: { company: false, gateway: false } });
  r = rt.resolveRuntime('desk');
  assert.equal(r.source, null); assert.equal(r.mode, 'card'); assert.match(r.reason, /接口方式不可用/);

  setup([], { avail: { company: true, gateway: true }, prefs: { assistant: { kind: 'api-gateway', model: 'qwen' } }, modes: { assistant: 'interface' } });
  r = rt.resolveRuntime('desk');
  assert.equal(r.source, 'gateway'); assert.equal(r.model, 'qwen'); assert.equal(r.mode, 'toolloop'); assert.equal(r.manual, true); assert.deepEqual(r.chain, []);
  r = rt.resolveRuntime('replyReview');
  assert.equal(r.mode, 'interface');

  setup([]);
  r = rt.resolveRuntime('avatar', { prefer: 'toolloop' });
  assert.equal(r.mode, 'toolloop'); assert.deepEqual(r.chain, ['card', 'pty']);
  assert.deepEqual(rt.userModesOf('assistant'), ['interface', 'card', 'pty', 'print']);
  assert.deepEqual(rt.userModesOf('help'), ['interface', 'print']);
  assert.throws(() => resolver.setMode('X', 'help', 'card'), /不能选/);
});

test('增补：tainted 初始为真时首个动作就要确认；sideEffect 为函数时只读子操作不占名额、不弹确认', async () => {
  let log = []; const asked = [];
  setup([toolCall([{ name: 'remind', args: { text: 'A' } }]), text('需要确认')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('消息内联：…'), tools: tools(log), tainted: true, confirmAction: async c => { asked.push(c.name); return false; } });
  assert.equal(r.ok, true); assert.deepEqual(asked, ['remind']); assert.deepEqual(log, []);

  log = []; asked.length = 0;
  const memory = { name: 'memory', description: '记忆', parameters: { type: 'object', properties: { op: { type: 'string' } } },
    sideEffect: a => (['list', 'search'].includes(a.op) ? 'none' : 'action'), run: async a => { log.push('memory:' + a.op); return { ok: true }; } };
  setup([toolCall([{ name: 'memory', args: { op: 'list' } }, { name: 'memory', args: { op: 'search' } }, { name: 'memory', args: { op: 'list' } }, { name: 'memory', args: { op: 'add' } }]), text('ok')]);
  r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: [memory], tainted: true, maxActions: 1, confirmAction: async c => { asked.push(c.args.op); return true; } });
  assert.equal(r.ok, true); assert.deepEqual(log, ['memory:list', 'memory:search', 'memory:list', 'memory:add']);
  assert.deepEqual(asked, ['add']); assert.equal(r.actions.length, 1);

  const bad = { ...memory, sideEffect: () => { throw new Error('x'); } };
  log = []; asked.length = 0;
  setup([toolCall([{ name: 'memory', args: { op: 'list' } }]), text('ok')]);
  r = await rt.runToolLoop({ feature: 'avatar', messages: user('x'), tools: [bad] });
  assert.equal(r.failure.kind, 'forbidden', '判断函数出错按有副作用处理');
});

test('适配层出口：noteDowngrade 让下次从降级档起；noteFallback 与 runFeature 的降级都发到 onNotice', async () => {
  setup([]);
  const seen = []; const off = rt.onNotice(n => seen.push(n));
  rt.noteDowngrade('text', 'print', 'interface', '代理不通');
  assert.equal(rt.resolveRuntime('text').mode, 'print');
  rt.revert('text'); assert.equal(rt.resolveRuntime('text').mode, 'interface');
  rt.noteFallback({ feature: 'text', from: 'interface', to: 'print', reason: '超时' });
  assert.equal(seen[0].text, '已改用一问一答，原因：超时');
  await rt.runFeature({ feature: 'forum', runners: { interface: async () => ({ ok: false, failure: rt.classifyFailure(503) }), print: async () => 'P' } });
  assert.equal(seen.length, 2); assert.match(seen[1].text, /^已改用一问一答/); off();
});

test('等用户确认的时间不计入整轮时限；确认期间取消判 aborted', async () => {
  const log = [];
  setup([toolCall([{ name: 'read_inbox' }]), toolCall([{ name: 'remind', args: { text: 'W' } }]), text('done')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('看消息'), tools: tools(log), timeoutMs: 200,
    confirmAction: () => new Promise(res => setTimeout(() => res(true), 400)) });
  assert.equal(r.ok, true, JSON.stringify(r.failure)); assert.deepEqual(log, ['read', 'remind:W']);

  setup([toolCall([{ name: 'read_inbox' }]), toolCall([{ name: 'remind', args: { text: 'V' } }]), text('done')]);
  const ac = new AbortController();
  r = await rt.runToolLoop({ feature: 'desk', messages: user('看消息'), tools: tools([]), signal: ac.signal,
    confirmAction: ({ signal }) => new Promise(res => { setTimeout(() => ac.abort(), 20); signal.addEventListener('abort', () => res(false)); }) });
  assert.equal(r.failure.kind, 'aborted');
});

test('代理级失败跳过同代理的另一档接口：分身接口限流直接到卡片，只出一条提示；协议错误仍先试接口 + 工具', async () => {
  setup([]);
  const calls = [], notices = [];
  const runners = {
    interface: async () => { calls.push('interface'); return { ok: false, failure: rt.classifyFailure(429) }; },
    toolloop: async () => { calls.push('toolloop'); return 'T'; },
    card: async () => { calls.push('card'); return 'C'; },
  };
  let r = await rt.runFeature({ feature: 'avatar', runners, onNotice: n => notices.push(n.text) });
  assert.equal(r.mode, 'card'); assert.deepEqual(calls, ['interface', 'card']); assert.equal(notices.length, 1); assert.match(notices[0], /^已改用卡片/);
  rt.revert('avatar'); calls.length = 0;
  r = await rt.runFeature({ feature: 'avatar', runners: { ...runners, interface: async () => { calls.push('interface'); return { ok: false, failure: rt.classifyFailure({ featureFailure: 'protocol', message: 'x' }) }; } } });
  assert.equal(r.mode, 'toolloop'); assert.deepEqual(calls, ['interface', 'toolloop']);
  rt.revert('avatar');
});

test('审查③：第一个工具里取消整轮，第二个工具不再执行；执行中的工具收到的子信号被真正取消', async () => {
  const ran = []; let childSignal = null;
  const ac = new AbortController();
  const tl = [
    { name: 'a', description: 'a', parameters: { type: 'object', properties: {} }, run: async () => { ran.push('a'); ac.abort(); return 'ok'; } },
    { name: 'b', description: 'b', parameters: { type: 'object', properties: {} }, run: async () => { ran.push('b'); return 'ok'; } },
  ];
  setup([toolCall([{ name: 'a' }, { name: 'b' }]), text('不该到这')]);
  let r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: tl, signal: ac.signal });
  assert.equal(r.failure.kind, 'aborted'); assert.deepEqual(ran, ['a']);

  const ac2 = new AbortController();
  const hang = { name: 'h', description: 'h', parameters: { type: 'object', properties: {} }, sideEffect: 'action',
    run: (a, { signal }) => { childSignal = signal; setTimeout(() => ac2.abort(), 10); return new Promise(() => {}); } };
  setup([toolCall([{ name: 'h' }])]);
  const t0 = Date.now();
  r = await rt.runToolLoop({ feature: 'desk', messages: user('x'), tools: [hang], signal: ac2.signal });
  assert.equal(r.failure.kind, 'aborted'); assert.equal(childSignal.aborted, true); assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.actions.length, 1, '执行中途取消的动作记进已做清单'); assert.equal(r.failure.fallback, false);
});

test('审查⑤：SSE 错误帧里的鉴权错误（type 或数字状态）直停、不重试不降级', async () => {
  for (const err of [{ type: 'authentication_error', message: 'login needed' }, { status: 403, message: 'no' }, { code: 'COMPANY_LOGIN_NEEDED', message: 'x' }]) {
    const bodies = setup([sse([{ error: err }]), text('不该重试')]);
    const r = await rt.runInterface({ feature: 'forum', messages: user('a') });
    assert.equal(r.failure.kind, 'auth', JSON.stringify(err)); assert.equal(r.failure.fallback, false); assert.equal(bodies.length, 1);
  }
  const bodies = setup([sse([{ choices: [{ delta: { content: '半' } }] }, { error: { type: 'rate_limit_error', message: 'slow' } }])]);
  const r = await rt.runInterface({ feature: 'forum', messages: user('a') });
  assert.equal(r.failure.kind, 'rate'); assert.equal(bodies.length, 1);
});
