'use strict';
// 插话 / 撤回 / 连排三条 / 停止后恢复 / 插话未读即停止 / 模型收到后未回复时停止，各 2 轮。假模型 + 场景 + 判据；两端驱动在同目录。
// node scripts/dsh-steer-parity/dsh-steer4-run.cjs <card|web> <dsh lib/bin.js> <结果 json（尚不存在）> [playwright 目录] [case,...]
// 只用回环假模型与页面上的可见控件（真实鼠标/键盘事件）；不调任何后端发送/排队/停止接口。
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');

const [side, entryArg, outArg, playwright, caseArg] = process.argv.slice(2);
const ALL = ['steer', 'withdraw', 'queue', 'stop', 'stopsteer', 'stoplate'];
const cases = caseArg ? caseArg.split(',') : ALL;
if (!['card', 'web'].includes(side) || !entryArg || !outArg || cases.some(c => !ALL.includes(c))) throw Error('usage');
const entry = fs.realpathSync(entryArg);

async function until(check, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await Promise.resolve().then(check).catch(() => false)) return true; await sleep(250); }
  return false;
}
const must = async (check, label, ms) => { if (!await until(check, ms)) throw Error('timeout:' + label); };

// 只读沙箱不写标记文件。两个工具都访问本轮独立回环端口，首个响应等界面操作后才返回。
function shellCall(tools, url) {
  const list = tools.map(t => t.function).filter(f => f?.parameters?.properties?.command);
  const tool = list.find(f => /^(bash|pwsh|powershell|shell|run_command|run_shell_command|exec_command)$/i.test(f.name)) ||
    list.find(f => /bash|shell|pwsh/i.test(f.name));
  if (!tool) return null;
  const args = { command: /^(pwsh|powershell)$/i.test(tool.name)
    ? `Write-Output (Invoke-RestMethod -Uri '${url}' -TimeoutSec 100)`
    : `node -e "fetch('${url}').then(r=>r.text()).then(console.log)"` };
  for (const k of tool.parameters.required || []) {
    if (k in args) continue;
    const type = tool.parameters.properties[k]?.type;
    args[k] = type === 'number' || type === 'integer' ? 120000 : type === 'boolean' ? false : 'controlled wait';
  }
  return [tool.name, args];
}

async function mockModel() {
  const log = [];
  let pending, expected, phase = 'idle';
  const release = () => {
    if (!pending || pending.destroyed || pending.writableEnded) return;
    phase = 'released';
    pending.end('TOOLDONE_' + expected);
  };
  let noShell = false, shellResult = 'notCalled';
  const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text || '').join('\n') : '';
  const marks = v => textOf(v).match(/MK_[A-Z0-9_]+?(?=_END)/g) || [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/s4/')) {
      res.setHeader('Content-Type','text/plain; charset=utf-8');
      if (expected && req.url === '/s4/hold/' + expected && phase === 'idle') {
        pending = res;
        phase = 'waiting';
        const timer = setTimeout(() => res.end('TIMEOUT'), 90000);
        res.once('close', () => clearTimeout(timer));
        return;
      }
      if (expected && req.url === '/s4/next/' + expected && phase === 'released') {
        phase = 'second';
        return res.end('SECOND_' + expected);
      }
      res.writeHead(409);
      return res.end('unexpected');
    }
    const chunks = []; for await (const c of req) chunks.push(c);
    const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/api/usage/token')) return json({ data: { total_used: 1, unlimited_quota: true } });
    if (!req.url.includes('chat/completions')) return json({ data: [{ id: 'deepseek-v4.1-flash' }] });
    const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = j.messages || [], tools = j.tools || [];
    const count = {};
    let last = 'NONE', tagAt = -1, tag = null;
    messages.forEach((m, i) => {
      if (m.role !== 'user') return;
      for (const k of marks(m.content)) {
        count[k] = (count[k] || 0) + 1;
        last = k;
        if (k.startsWith('MK_A_')) { tag = k; tagAt = i; }
      }
    });
    const results = tag ? messages.slice(tagAt + 1).filter(m => m.role === 'tool').map(m => textOf(m.content)) : [];
    if (results.length === 1) shellResult = results[0].includes('TOOLDONE_' + tag) ? 'done'
      : /CannotCreateTypeConstrainedLanguage/.test(results[0]) ? 'constrained'
      : /CommandNotFound|not recognized/i.test(results[0]) ? 'noCommand'
      : /access denied|denied|拒绝|不允许/i.test(results[0]) ? 'denied' : 'other';
    if (tools.length) log.push({ last, count, toolDone: results.some(r => r.includes('TOOLDONE_' + tag)) });
    if (expected?.startsWith("MK_A_STOPLATE_") && tools.length && log.length === 2 && last.startsWith('MK_B_')) {
      const timer = setTimeout(()=>res.end(), 45000);
      res.on('close',()=>clearTimeout(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'c' + log.length, model: j.model,
      choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
    let call = null;
    if (tools.length && tag === expected && (last === tag || last.startsWith('MK_S_')) && results.length < 2) {
      const action = results.length ? 'next' : 'hold';
      call = shellCall(tools, 'http://127.0.0.1:' + server.address().port + '/s4/' + action + '/' + expected);
      noShell ||= !call;
    }
    if (call) {
      write({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + log.length, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
      write({}, 'tool_calls');
    } else {
      write({ role: 'assistant', content: tools.length ? 'REPLY_' + last : 'ok' });
      write({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { log, release, expect: tag => { expected = tag; },
    waiting: () => phase === 'waiting' && !!pending && !pending.destroyed && !pending.writableEnded,
    second: () => phase === 'second',
    origin: 'http://127.0.0.1:' + server.address().port, noShell: () => noShell, shellResult: () => shellResult,
    close: () => { server.close(); server.closeAllConnections(); } };
}

async function run(name, round, ui, model, out) {
  const M = x => `MK_${x}_R${round}`, msg = k => k + '_END';
  const a = M('A_' + name.toUpperCase()), chat = model.log;
  const seen = k => chat.filter(r => r.count[k]).length;
  const dup = k => Math.max(0, ...chat.map(r => r.count[k] || 0));
  const turns = k => chat.filter(r => r.last === k).length;
  let approvals = 0;
  model.expect(a);
  const approve = async () => { if (await ui.approve()) { approvals++; await sleep(800); } };

  await ui.type(msg(a));
  await must(async () => {
    if (model.noShell()) throw Error('no_shell');
    await approve();
    return model.waiting();
  }, 'tool-start', 75000).catch(e => { throw model.noShell() ? Error('timeout:no-shell-tool') : e; });
  const release = model.release;
  // 发插话前确认：工具已启动、尚未放行、模型只收到过 1 次请求。
  out.inTool = chat.length === 1;
  out.approvals = approvals;
  const settle = async check => {
    await must(async () => { await approve(); return check(); }, 'after-release', 60000);
    await ui.idle();
    await sleep(4000); // 留出迟到的重复提交
  };

  try {
    if (name === 'steer') {
      const s = M('S_ONE');
      await ui.type(msg(s));
      await sleep(1500);
      const q = await ui.queue();
      Object.assign(out, { rows: q.rows, hint: q.hint, steerBtn: q.steer, withdrawBtn: q.withdraw, sentEarly: seen(s) > 0 });
      if (q.steer) { await ui.steer(); await sleep(1500); const after=await ui.queue(); out.rowsAfterClick=after.rows; out.marked=after.marked; }
      out.clicked = !!q.steer;
      release();
      await settle(() => seen(s) > 0 && chat.at(-1).last === s);
      Object.assign(out, { toolDone: !!chat[1]?.toolDone, req2Has: !!chat[1]?.count[s], firstReq: chat.findIndex(r => r.count[s]) + 1,
        total: chat.length, dup: dup(s), shown: await ui.shownTimes(msg(s)) });
      out.pendingAfter=(await ui.queue()).rows; out.pass = (out.marked===undefined || out.marked && out.pendingAfter===0) && out.inTool && out.rows === 1 && out.hint && out.clicked && !out.sentEarly && out.toolDone && out.req2Has && out.dup === 1 && out.total === 3;
    } else if (name === 'withdraw') {
      const w = M('W_ONE');
      await ui.type(msg(w));
      await sleep(1500);
      const q = await ui.queue();
      Object.assign(out, { rows: q.rows, hint: q.hint, withdrawBtn: q.withdraw });
      if (q.withdraw) { await ui.withdraw(); await sleep(1500); }
      out.clicked = !!q.withdraw;
      out.rowsAfter = (await ui.queue()).rows;
      out.backToInput = (await ui.composer()).includes(w);
      release();
      await settle(() => chat.length >= 3);
      Object.assign(out, { sent: seen(w), total: chat.length, toolDone: !!chat[1]?.toolDone });
      out.pass = out.inTool && out.rows === 1 && out.clicked && out.rowsAfter === 0 && (side !== 'card' || out.backToInput) && out.sent === 0 && out.total === 3 && out.toolDone;
    } else if (name === 'queue') {
      const list = [M('B'), M('C'), M('D')];
      for (const k of list) await ui.type(msg(k));
      await sleep(1500);
      const q = await ui.queue();
      const order = keys => keys.map(k => list.indexOf(k) + 1).join('');
      Object.assign(out, { rows: q.rows, shownOrder: order(q.order.filter(k => list.includes(k))), sentEarly: chat.length > 1 });
      release();
      await settle(() => list.every(k => seen(k)));
      Object.assign(out, { sentOrder: order([...new Set(chat.map(r => r.last).filter(k => list.includes(k)))]),
        turns: list.map(turns).join(''), dup: Math.max(...list.map(dup)), total: chat.length });
      out.pass = out.inTool && out.rows === 3 && out.shownOrder === '123' && !out.sentEarly && out.sentOrder === '123' && out.turns === '111' && out.dup === 1 && out.total === 6;
    } else {
      const b = M('B');
      await ui.type(msg(b));
      await sleep(1500);
      const first = await ui.queue();
      out.rows = first.rows;
      if (name === 'stopsteer'||name === 'stoplate') { // 点了插话、工具未放行模型还没读到，就停止
        out.clicked = first.steer;
        if (first.steer) { await ui.steer(); await sleep(1500); }
      }
      if (name === 'stoplate') {
      if (!out.clicked) throw Error('timeout:no-steer');
      release();
      await must(()=>chat.length===2 && chat[1].count[b]===1,'second-with-message',30000);
      out.sentBeforeStop = chat[1].count[b];
      }
      await ui.stop();
      await sleep(5000);
      release(); // 停止若没杀掉工具进程，让它自己退出
      await ui.idle();
      await sleep(2000);
      const q = await ui.queue();
      if (name === 'stoplate') {
      Object.assign(out,{ held:q.held, rowsAfter:q.rows, shownBefore:await ui.shownTimes(msg(b)), before:chat.length });
      out.recover=await ui.recover(b);
      if(out.recover==='none')await ui.type(msg(M('C')));
      await must(()=>chat.length>out.before,'next',30000);
      await ui.idle();
      Object.assign(out,{ nextCount:chat[out.before].count[b]||0, times:chat.map(r=>r.count[b]||0), shown:await ui.shownTimes(msg(b)) });
      out.pass=out.times.join() === "0,1,1" && out.before===2 && !out.held && out.recover==="none" && out.nextCount===1 && out.shown===1;
        return;
      }
      Object.assign(out, { autoSent: seen(b) > 0, rowsAfter: q.rows, held: q.held, backToInput: (await ui.composer()).includes(b) });
      out.recover = out.autoSent ? 'auto' : await ui.recover(b);
      if (out.recover !== 'none') await must(async () => { await approve(); return seen(b) > 0; }, 'recovered', 45000);
      await sleep(5000);
      Object.assign(out, { turns: turns(b), dup: dup(b), shown: await ui.shownTimes(msg(b)) });
      out.pass = (side!=='card' || out.held && out.shown===1) && out.inTool && out.rows === 1 && !out.autoSent && out.recover !== 'none' && out.turns === 1 && out.dup === 1 && (name !== 'stopsteer' || out.clicked);
    }
  } finally { try { release(); } catch {} }
}

(async () => {
  const report = { runs: [] };
  fs.writeFileSync(outArg, JSON.stringify(report), { flag: 'wx' });
  const open = require(side === 'card' ? './dsh-steer4-card.cjs' : './dsh-steer4-web.cjs');
  for (const round of [1, 2]) {
    for (const name of round === 1 ? cases : [...cases].reverse()) {
      const item = { case: name, round, out: {} };
      let model, ui;
      try {
        model = await mockModel();
        ui = await open({ model, item, entry, playwright, until, must });
        await run(name, round, ui, model, item.out);
        if (!name.startsWith('stop')) {
          item.out.second = model.second();
          item.out.pass = item.out.pass && item.out.second;
        }
        if (side === 'card' && name === 'steer') item.out.pass = item.out.pass && item.out.shown === 1;
        item.ok = true;
      } catch (error) {
        item.ok = false;
        item.out.requests = model?.log?.length;
        item.out.toolResult = model?.shellResult?.();
        item.error = /^timeout:[\w-]+/.exec(String(error.message))?.[0] || 'error';
        console.error(name, round, item.error);
      } finally {
        try { await ui?.close(); } catch { item.cleanupError = 'close'; }
        model?.close();
      }
      report.runs.push(item);
      fs.writeFileSync(outArg, JSON.stringify(report));
    }
  }
  process.exit(report.runs.every(r => r.ok && !r.cleanupError && r.out.pass === true) ? 0 : 1);
})();
