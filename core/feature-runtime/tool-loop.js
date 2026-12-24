'use strict';
// Hub 自写的极简工具循环（方案 H）：直接调本机公司模型代理，只给这个功能的固定工具，工具在 Hub 进程内执行，
// 循环到模型给出最终答复。安全底线（评审要求，缺一不可）：
//   1. 污点闸门：本轮调用过读外部内容的工具（readsExternal）后，再调有副作用的工具（sideEffect:'action'）必须经 confirmAction
//      由用户点「执行」；没给 confirmAction 或用户拒绝就不执行，把原因回喂模型。没读过外部内容时，用户原话要求的动作直接执行。
//   2. 副作用上限：本轮最多 maxActions 个有副作用的调用（默认 2），再要执行就停下，返回已做清单（不降级、不重问）。
//   3. 工具超时：单工具默认 30 秒（工具自己的 timeoutMs 优先），超时作为工具错误回喂模型；整轮默认 120 秒。
//   4. 工具查找只认本次给的工具表（Map，不走原型链）；只读功能（catalog readOnly）调到动作工具直接判「禁止副作用」，可降级。
// 失败时 failure.fallback 在已执行过动作时恒为 false：已经建了会话、设了提醒的轮次，重问会重复执行。
const catalog = require('./catalog');
const failure = require('./failure');
const client = require('./client');

const TOOL_OUTPUT_MAX = 12000;
const DEFAULT_TOOL_TIMEOUT = 30000;

function toolDefs(tools) {
  return tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } }));
}
// 模型不出 tool_calls、把调用写进正文（如 <tool_call>、{"name":"…","arguments":…}）：判协议失败，可降级。
function looksLikeTextToolCall(text, names) {
  const s = String(text || '');
  if (/<\/?tool_call>|<\|tool_call|<function=/i.test(s)) return true;
  const m = s.match(/"(?:name|tool|function)"\s*:\s*"([A-Za-z0-9_.-]+)"/);
  return !!(m && names.has(m[1]) && /"(?:arguments|args|parameters)"\s*:/.test(s));
}
const clip = v => {
  let text;
  try { text = typeof v === 'string' ? v : JSON.stringify(v ?? null); } catch { text = String(v); }
  text = text ?? 'null';
  return text.length > TOOL_OUTPUT_MAX ? text.slice(0, TOOL_OUTPUT_MAX) + `\n…（已截断，原长 ${text.length} 字）` : text;
};

// 带超时执行一个工具：超时或整轮取消都把子信号中止；取消时立即返回，不等工具自己结束。
async function runTool(tool, args, { signal, timeoutMs }) {
  const ctrl = new AbortController();
  let onAbort = null;
  let timer;
  try {
    if (signal?.aborted) return { ok: false, aborted: true, out: { error: '已取消' } };
    const aborted = new Promise(resolve => { onAbort = () => { ctrl.abort(); resolve({ ok: false, aborted: true, out: { error: '已取消' } }); }; signal?.addEventListener('abort', onAbort, { once: true }); });
    return await Promise.race([
      Promise.resolve().then(() => tool.run(args, { signal: ctrl.signal })).then(out => ({ ok: true, out })),
      aborted,
      new Promise(resolve => { timer = setTimeout(() => { ctrl.abort(); const msg = typeof tool.timeoutMessage === 'function' ? tool.timeoutMessage(timeoutMs) : `工具 ${tool.name} 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回，已放弃`; resolve({ ok: false, timedOut: true, out: { error: msg } }); }, timeoutMs); }),
    ]);
  } catch (e) {
    return { ok: false, out: { error: String(e?.message || e).slice(0, 500) } };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

async function runToolLoop(o = {}) {
  const started = Date.now();
  const steps = [], actions = [];
  let source = o.source || 'company';
  const done = (extra) => ({ steps, actions, ms: Date.now() - started, ...extra });
  const failWith = (e) => {
    const f = { ...failure.classify(e, { source }) };
    if (actions.length) f.fallback = false;
    return done({ ok: false, failure: f });
  };
  let f;
  try {
    f = catalog.featureOf(o.feature);
    if (!Array.isArray(o.messages) || !o.messages.length) throw failure.fail('other', 'messages 不能为空');
    if (!Array.isArray(o.tools) || !o.tools.length) throw failure.fail('other', 'tools 不能为空（无工具请用 runInterface）');
    if (!o.source) { const plan = require('./resolve').resolveRuntime(f.id); source = plan.source || 'company'; if (!o.model && plan.model) o = { ...o, model: plan.model }; }
  } catch (e) { return failWith(e); }

  const tools = new Map();
  for (const t of o.tools) {
    if (!t || typeof t.name !== 'string' || typeof t.run !== 'function') return failWith(failure.fail('other', '工具定义缺 name 或 run'));
    tools.set(t.name, t);
  }
  const names = new Set(tools.keys());
  const defs = toolDefs(o.tools);
  const maxSteps = o.maxSteps || 6;
  const maxActions = Number.isInteger(o.maxActions) ? o.maxActions : 2;
  const totalMs = o.timeoutMs || 120000;
  // 整轮时限只算机器在跑的时间：等用户点「执行 / 取消」的时间不计入（每次确认结束后把截止时间往后顺延）。
  let deadline = started + totalMs;
  const readOnly = !!(o.readOnly ?? f.readOnly);
  const outer = new AbortController();
  const onOuter = () => outer.abort();
  if (o.signal) { if (o.signal.aborted) outer.abort(); else o.signal.addEventListener('abort', onOuter, { once: true }); }
  const messages = [...(o.system ? [{ role: 'system', content: o.system }] : []), ...o.messages];
  // 调用方已把外部内容（消息、邮件、会议、资料）内联进提问时传 tainted:true：本轮一开始就算已读外部，动作一律走确认。
  let tainted = !!o.tainted;
  const step = rec => { steps.push(rec); try { o.onStep?.(rec); } catch { /* 回调出错不影响循环 */ } };

  try {
    let route = await client.routeFor({ source, model: o.model || '', feature: f.id, signal: outer.signal });
    let rerouted = false;
    for (let n = 0; n < maxSteps; n++) {
      const left = deadline - Date.now();
      if (left <= 0) throw failure.fail('timeout', `整轮超过 ${Math.round(totalMs / 1000)} 秒`);
      if (o.signal?.aborted) throw Object.assign(failure.fail('aborted', '已取消'), { userAbort: true });
      let r;
      try {
        r = await client.call({ ...route, feature: f.id, messages, tools: defs, maxTokens: o.maxTokens, temperature: o.temperature, thinking: o.thinking,
          signal: outer.signal, timeoutMs: left, queueMs: o.queueMs });
      } catch (e) {
        if (e?.featureFailure === 'timeout' && Date.now() >= deadline - 50) throw failure.fail('timeout', `整轮超过 ${Math.round(totalMs / 1000)} 秒`);
        // 首次打开的竞态（同 client.runInterface）：没指定模型、默认模型在本账号下未注册时，等目录更新后换默认模型重试这一步，只试一次。
        if (!o.model && !rerouted && source !== 'gateway' && client.isModelMissing(e)) {
          // 重试的等待计入整轮时限：最多等剩余时间（且不超过 3 秒）。
          const next = await client.rerouteAfterCatalog({ source, feature: f.id, signal: outer.signal, was: route.model, maxMs: Math.min(3000, deadline - Date.now() - 1000) });
          if (next) { route = next; rerouted = true; n--; continue; }
        }
        throw e;
      }
      const rec = { step: n, ms: r.ms, finish: r.finish, usage: r.usage, tools: r.toolCalls.map(c => c.function.name) };
      if (!r.toolCalls.length) {
        if (looksLikeTextToolCall(r.content, names)) { step(rec); throw failure.fail('protocol', '模型把工具调用写在了正文里'); }
        step(rec);
        messages.push({ role: 'assistant', content: r.content });
        return done({ ok: true, text: r.content.trim(), model: r.model || route.model, source, messages });
      }
      step(rec);
      messages.push({ role: 'assistant', content: r.content || '', tool_calls: r.toolCalls, ...(r.reasoning ? { reasoning_content: r.reasoning } : {}) });
      for (const c of r.toolCalls) {
        // 整轮已取消：后面的工具一个都不再执行（含确认后、上一个工具执行中途取消的情况）。
        if (o.signal?.aborted || outer.signal.aborted) throw Object.assign(failure.fail('aborted', '已取消'), { userAbort: true });
        const name = c.function.name;
        const reply = out => messages.push({ role: 'tool', tool_call_id: c.id, content: clip(out) });
        const tool = tools.has(name) ? tools.get(name) : null; // Map 查找，不走原型链（__proto__、constructor 之类拿不到）
        if (!tool) { reply({ error: `没有名为 ${name} 的工具，可用：${[...names].join('、')}` }); continue; }
        let args;
        try { args = c.function.arguments ? JSON.parse(c.function.arguments) : {}; if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数不是对象'); }
        catch (e) { reply({ error: `参数不是合法 JSON 对象：${String(e.message || e).slice(0, 120)}` }); continue; }
        // sideEffect 可以是函数 (args) => 'none' | 'action'：同一工具的只读子操作（如列出、搜索）不占动作名额、不弹确认。
        // 判断函数出错按「有副作用」处理（宁可多确认一次）。
        let effect = tool.sideEffect;
        if (typeof effect === 'function') { try { effect = effect(args); } catch { effect = 'action'; } }
        const action = effect === 'action';
        if (action) {
          if (readOnly) throw failure.fail('forbidden', `只读功能尝试调用动作工具 ${name}`);
          if (actions.length >= maxActions) {
            const f2 = failure.make('action-limit', { detail: `已执行 ${actions.length} 个动作，又要执行 ${name}` });
            return done({ ok: false, failure: { ...f2, fallback: false }, text: '', messages });
          }
          if (tainted) {
            let approved = false;
            const reason = '本轮读过外部内容（消息、邮件、会议或资料），执行动作前需要你确认';
            if (typeof o.confirmAction === 'function') {
              const askedAt = Date.now();
              try { approved = !!(await o.confirmAction({ name, args, reason, description: tool.description || '', signal: outer.signal })); } catch { approved = false; }
              deadline += Date.now() - askedAt;
              if (o.signal?.aborted) throw Object.assign(failure.fail('aborted', '已取消'), { userAbort: true });
            }
            if (!approved) {
              steps.push({ step: n, gate: name, approved: false });
              reply({ error: typeof o.confirmAction === 'function' ? '用户没有确认，这个动作没有执行' : '这个动作需要用户确认，当前不能执行；请在回答里说明需要用户做什么' });
              continue;
            }
            steps.push({ step: n, gate: name, approved: true });
          }
        }
        const toolLimit = tool.timeoutMs || o.toolTimeoutMs || DEFAULT_TOOL_TIMEOUT;
        if (tool.extendDeadline && toolLimit > Math.max(0, deadline - Date.now())) {
          deadline = Date.now() + toolLimit + 15000;
        }
        const timeoutMs = Math.max(1, Math.min(toolLimit, Math.max(1, deadline - Date.now())));
        if (tool.readsExternal) tainted = true;
        const res = await runTool(tool, args, { signal: outer.signal, timeoutMs });
        // 动作在执行中途被取消：可能已经生效，记进已做清单后再停。
        if (res.aborted) { if (action) actions.push({ name, args, ok: false, aborted: true }); throw Object.assign(failure.fail('aborted', '已取消'), { userAbort: true }); }
        // 动作超时也计入已做：可能已经生效。
        if (action) actions.push({ name, args, ok: res.ok, ...(res.timedOut ? { timedOut: true } : {}) });
        reply(res.out);
        // 工具要求就此收尾（转交写文件会话，C31b 复审 r3 P1-2）：同一步后面的工具不再执行，也不再多问一轮模型。
        // 只认登记了 allowStopLoop 的工具，别的工具回包里碰巧有 stopLoop 也不截断（C31b 复审 P2-2）。
        if (tool.allowStopLoop === true && res.ok && res.out && res.out.stopLoop === true) return done({ ok: true, text: '', handedOff: true, model: r.model || route.model, source, messages });
      }
    }
    throw failure.fail('steps', `超过 ${maxSteps} 步仍未给出答复`);
  } catch (e) {
    return failWith(e);
  } finally {
    o.signal?.removeEventListener('abort', onOuter);
  }
}

module.exports = { runToolLoop, toolDefs, looksLikeTextToolCall };
