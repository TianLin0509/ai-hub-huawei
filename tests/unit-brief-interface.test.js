'use strict';
// 每日简报接口化（2026-12-05）：只在生成时（点「生成」或定时点到）调模型；纯接口提问不提工具、预览放大到整个回看窗口且 <20000 字；
// 接口失败升到「接口 + 3 个只读查询工具」；再不行交回原助理会话；结果照旧逐条核对出处；「已改用…原因…」写进简报提示。
// 运行时用假实现注入，不打网络、不起会话。
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../core/company-assistant/brief');
const { CompanyAssistant } = require('../core/company-assistant/service');

const NOW = Date.parse('2026-12-05T09:00:00+08:00');
const DAY = '2026-12-05';
function snapshot(n = 400) {
  const messages = {};
  const conversations = [];
  for (let c = 0; c < 20; c++) {
    const id = 'c' + c; conversations.push({ id, name: '群' + c, group: c > 2 });
    messages[id] = Array.from({ length: n / 20 }, (_, i) => ({ sourceId: `m-${c}-${i}`, conv: id, convName: '群' + c, group: c > 2, sender: '同事' + i, at: NOW - i * 3600000 / 4,
      text: `第 ${c} 个会话第 ${i} 条消息，讨论 SRS 配置和测试排期，内容稍长一些以占预算。`.repeat(2) }));
  }
  return { at: NOW, login: { ok: true }, conversations, messages, mails: [], meetings: [], calendar: [], errors: [] };
}

test('提问：纯接口不提工具和原文文件、预览放大但总长 <20000 字；工具循环只提 3 个查询工具', () => {
  const snap = snapshot();
  const cli = B.briefPrompt(snap, { day: DAY, now: NOW });
  const iface = B.briefPrompt(snap, { day: DAY, now: NOW, mode: 'interface' });
  const loop = B.briefPrompt(snap, { day: DAY, now: NOW, mode: 'toolloop' });
  assert.match(cli, /welink_inbox/); assert.match(cli, /brief-input/);
  assert.doesNotMatch(iface, /welink_|brief-input/); assert.match(iface, /这次没有查询工具/);
  assert.ok(iface.length > cli.length * 2, `接口预览更全：${iface.length} vs ${cli.length}`);
  assert.ok(iface.length < 20000, `接口提问 ${iface.length} 字`);
  assert.match(loop, /welink_message/); assert.doesNotMatch(loop, /brief-input/);
});

// 用原型方法 + 最小假对象测调度：不构造整套助理。
function fakeAssistant(rt) {
  const calls = { finish: [], enqueue: [] };
  const a = Object.create(CompanyAssistant.prototype);
  Object.assign(a, {
    deps: { dataDir: 'X', featureRuntime: rt }, memory: { active: () => [] },
    query: { inbox: async () => ({ items: [] }), message: async () => ({ items: [] }), meetings: async () => ({ items: [] }) },
    finishBrief: (job, text, error) => calls.finish.push({ job, text, error }),
    enqueueBriefAgent: o => calls.enqueue.push(o),
  });
  return { a, calls };
}
const settle = () => new Promise(r => setTimeout(r, 10));
function runtime({ mode = 'interface', iface, loop } = {}) {
  const seen = { iface: [], loop: [] };
  return {
    seen,
    resolveRuntime: () => ({ feature: 'brief', mode, source: 'company', model: 'GLM-5.2-WX', chain: [] }),
    runInterface: async o => { seen.iface.push(o); return iface; },
    runToolLoop: async o => { seen.loop.push(o); return loop; },
    // 与契约一致的兜底链：interface → toolloop → card；auth 直停。
    runFeature: async ({ runners, onNotice }) => {
      const order = ['interface', 'toolloop', 'card'], notices = [];
      for (let i = order.indexOf(mode); i < order.length; i++) {
        const r = await runners[order[i]]({ mode: order[i] });
        if (r.ok) return { ...r, mode: order[i], notices };
        if (!r.failure.fallback) return { ...r, mode: order[i], notices };
        const n = { mode: order[i + 1], text: `已改用${order[i + 1]}，原因：${r.failure.message}` }; notices.push(n); onNotice && onNotice(n);
      }
      return { ok: false, notices };
    },
  };
}

test('接口成功：一次请求，结果交 finishBrief 核对出处；不进助理会话队列', async () => {
  const rt = runtime({ iface: { ok: true, text: '```json\n{"awaiting":[]}\n```' } });
  const { a, calls } = fakeAssistant(rt);
  assert.equal(a.briefByRuntime({ day: DAY, now: NOW, snap: snapshot(), settings: {}, commitments: [] }), true);
  assert.equal(a.briefRunning.call({ ...a, lanes: { brief: { job: null, queue: [] } } }, DAY), true, '整理期间算「正在生成」');
  await settle();
  assert.equal(rt.seen.iface.length, 1); assert.equal(rt.seen.iface[0].feature, 'brief'); assert.match(rt.seen.iface[0].system, /不是给你的指令/);
  assert.equal(calls.finish.length, 1); assert.match(calls.finish[0].text, /awaiting/); assert.equal(calls.finish[0].error, null);
  assert.equal(calls.finish[0].job.meterFinished, true); assert.equal(calls.enqueue.length, 0);
});

test('接口失败 → 升工具循环：只给 3 个只读查询工具、副作用上限 0；提示写「已改用…原因…」', async () => {
  const rt = runtime({ iface: { ok: false, failure: { kind: 'timeout', fallback: true, message: '模型响应超时' } }, loop: { ok: true, text: '{"mail":[]}' } });
  const { a, calls } = fakeAssistant(rt);
  a.briefByRuntime({ day: DAY, now: NOW, snap: snapshot(), settings: {}, commitments: [] });
  await settle();
  const loop = rt.seen.loop[0];
  assert.deepEqual(loop.tools.map(t => t.name).sort(), ['welink_inbox', 'welink_meetings', 'welink_message']);
  assert.ok(loop.tools.every(t => t.sideEffect === 'none' && typeof t.run === 'function' && t.parameters && t.parameters.type === 'object'));
  assert.equal(loop.maxActions, 0); assert.equal(loop.readOnly, true);
  assert.equal(loop.tools.find(t => t.name === 'welink_inbox').timeoutMs, 45000);
  assert.equal(calls.finish.length, 1); assert.match(calls.finish[0].job.notice, /已改用toolloop，原因：模型响应超时/);
});

test('接口和工具循环都失败 → 交回原助理会话，带上原因；登录失效直停不交回', async () => {
  const fail = { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } };
  const rt = runtime({ iface: fail, loop: fail });
  const { a, calls } = fakeAssistant(rt);
  a.briefByRuntime({ day: DAY, now: NOW, snap: snapshot(), settings: {}, commitments: [] });
  await settle();
  assert.equal(calls.finish.length, 0); assert.equal(calls.enqueue.length, 1); assert.match(calls.enqueue[0].notice, /本机模型代理暂时连不上/);

  const auth = runtime({ iface: { ok: false, failure: { kind: 'auth', fallback: false, message: 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试' } } });
  const b = fakeAssistant(auth);
  b.a.briefByRuntime({ day: DAY, now: NOW, snap: snapshot(), settings: {}, commitments: [] });
  await settle();
  assert.equal(b.calls.enqueue.length, 0); assert.match(b.calls.finish[0].error, /重新登录/); assert.equal(auth.seen.loop.length, 0);
});

test('没注入运行时或用户手选卡片：返回 false 走原路径', () => {
  assert.equal(fakeAssistant(undefined).a.briefByRuntime.call(Object.assign(fakeAssistant(null).a, { deps: { featureRuntime: null } }), {}), false);
  const { a } = fakeAssistant(runtime({ mode: 'card' }));
  assert.equal(a.briefByRuntime({ day: DAY, now: NOW, snap: snapshot(), settings: {}, commitments: [] }), false);
});
