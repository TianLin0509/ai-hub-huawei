#!/usr/bin/env node
'use strict';
// Kimi Code 真实运行验收（2026-12-08）：走 Hub 自己的启动参数（core/kimi-acp-profile.js）和卡片会话（core/acp-session.js），
// 起真实的 `kimi acp`，跑「调工具要确认 → 在卡片里点允许 → 停止一轮 → 卡片里换权限档 → 关进程 → 真实终端 kimi --session 接着聊
// → 回卡片 session/load 接回、终端里聊的轮次补进卡片 → 追问记得上文」，结果写成一份小摘要 JSON。
//
//   node tests/e2e-kimi-acp-real.js --kimi <kimi.exe> --out <摘要.json>                       本机模拟模型（OpenAI 兼容，走 Hub 自有接口线路）
//   node tests/e2e-kimi-acp-real.js --kimi <kimi.exe> --native --out <摘要.json>              用 Kimi 自己的登录（真实模型；要先 kimi login）
//   node tests/e2e-kimi-acp-real.js --kimi <kimi.exe> --hub-config <Hub 数据目录> --out <摘要>  用这台电脑 Hub 的真实线路（公司模型等）
//   可选：--model <线路名/模型>  --skip-terminal（不跑终端那一段）  --work <工作目录>
// 不改 Hub 的数据：会话家目录、历史都放进临时目录；钥匙不进摘要。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const argv = process.argv.slice(2);
const arg = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : dflt; };
const flag = name => argv.includes('--' + name);
const out = arg('out');
const kimiBin = arg('kimi');
const hubDir = arg('hub-config');
const t0 = Date.now();
const log = [];
const note = (...a) => { const line = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ` + a.join(' '); log.push(line); console.log(line); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 本机模拟模型（OpenAI chat/completions，流式）：要求运行 echo 就发 shell 工具调用；拿到工具结果后复述；
// 「慢慢数」就每 400 ms 吐一个数字（给停止用）；问「上一条」就从历史里找出 echo 命令。
function startMock() {
  const text = m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(c => c.text || '').join('') : '';
  const seen = { tools: [], requests: 0 };
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => raw += d); req.on('end', async () => {
      if (/\/models/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] })); }
      if (req.headers.authorization !== 'Bearer mock-key') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock: bad key' } })); }
      seen.requests++;
      const body = JSON.parse(raw || '{}'); const msgs = body.messages || []; const last = msgs.at(-1) || {};
      const tools = (body.tools || []).map(t => t.function?.name || t.name).filter(Boolean);
      if (tools.length) seen.tools = tools;
      if (seen.requests <= 2) (seen.samples ||= []).push(msgs.slice(-3).map(m => ({ role: m.role, text: text(m).slice(0, 160) })));
      const shell = tools.find(n => /^(shell|bash|run_?shell|powershell)$/i.test(n)) || tools.find(n => /shell|bash|command/i.test(n)) || 'Shell';
      // kimi 在用户原话后面会再追加一条 <system-reminder> 用户消息：按最后一条真正的用户原话判断。
      const said = m => m.role === 'user' && !/^\s*<system-reminder>/.test(text(m));
      const lastUser = [...msgs].reverse().find(said) || {};
      let message, slow = false;
      if (last.role === 'tool') message = { content: '命令输出是：' + text(last).trim().slice(0, 200) };
      else if (/上一条/.test(text(lastUser))) message = { content: (msgs.filter(said).map(text).join('\n').match(/echo [\w-]+/g) || ['不记得']).at(-1) };
      else if (/慢慢数/.test(text(lastUser))) { slow = true; message = { content: '' }; }
      else if (/用写文件工具/.test(text(lastUser))) {
        // 「自动编辑」档的实测：调 kimi 自己的写文件工具（ACP 里 kind=edit），参数名按它报的工具说明取。
        const write = (body.tools || []).find(t => /^write(_?file)?$/i.test(t.function?.name || t.name));
        const props = Object.keys(write?.function?.parameters?.properties || {});
        seen.writeTool = { name: write?.function?.name || null, props };
        // 写到绝对路径（越权自查：工作目录外的文件）就原样用，否则写在工作目录里。
        const abs = (text(lastUser).match(/([A-Za-z]:[\\/][^\s，。]+\.txt)/) || [])[1];
        const name = abs || (text(lastUser).match(/([\w-]+\.txt)/) || [, 'kimi-edit-ok.txt'])[1];
        const pathKey = props.find(k => /path/i.test(k)) || 'path', contentKey = props.find(k => /content/i.test(k)) || 'content';
        message = { tool_calls: [{ id: 'call_' + seen.requests, type: 'function', function: { name: write?.function?.name || 'Write',
          arguments: JSON.stringify({ [pathKey]: abs || path.join(process.env.KIMI_E2E_WORK || '.', name), [contentKey]: 'kimi-edit-ok\n' }) } }] };
      }
      else {
        // 「写进文件」：会改文件的命令（编辑前确认档下 kimi 要先问）；否则只读的 echo（kimi 认为安全，不问）。
        const m = text(lastUser).match(/echo ([\w-]+)/);
        const command = m && (/写进文件/.test(text(lastUser)) ? `echo ${m[1]} > ${m[1]}.txt && cat ${m[1]}.txt` : 'echo ' + m[1]);
        message = m ? { tool_calls: [{ id: 'call_' + seen.requests, type: 'function', function: { name: shell, arguments: JSON.stringify({ command }) } }] } : { content: '模拟回复' };
      }
      const base = { id: 'x' + seen.requests, object: 'chat.completion.chunk', created: 1, model: body.model };
      const chunk = (delta, finish = null) => res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (slow) {
        let closed = false; req.on('close', () => { closed = true; }); res.on('close', () => { closed = true; });
        for (let i = 1; i <= 60 && !closed; i++) { chunk({ role: 'assistant', content: i + ' ' }); await sleep(400); }
        if (closed) return;
        chunk({}, 'stop');
      } else if (message.tool_calls) { chunk({ role: 'assistant', tool_calls: [{ index: 0, ...message.tool_calls[0] }] }); chunk({}, 'tool_calls'); }
      else { chunk({ role: 'assistant', content: message.content }); chunk({}, 'stop'); }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen })));
}

function lastTurn(session) {
  const turn = [...session.history.values()].at(-1) || {};
  const items = turn.id === session.active?.turnId ? [...session.items.values()] : turn.items || [];
  return { turn, items, reply: items.filter(i => i.type === 'agentMessage').map(i => i.text || '').join(''),
    tools: items.filter(i => i.type === 'acpTool').map(i => ({ title: String(i.title || '').slice(0, 120), status: i.status })) };
}

// 发一句话；遇到权限请求就像用户在卡片上点「允许一次」。
async function runTurn(session, text, { timeoutMs = 180000, approve = true, pick = 'allow_once' } = {}) {
  const t = Date.now();
  const permissions = [];
  const onState = state => {
    for (const r of state.requests || []) {
      if (permissions.some(p => p.id === r.id)) continue;
      const allow = (r.params?.options || []).find(o => o.kind === pick) || (r.params?.options || [])[0];
      permissions.push({ id: r.id, title: String(r.params?.toolCall?.title || r.params?.reason || '').slice(0, 120), kind: r.params?.toolCall?.kind || null, options: (r.params?.options || []).map(o => o.kind) });
      if (approve && allow) setTimeout(() => session.reply(r.id, { outcome: { outcome: 'selected', optionId: allow.optionId } }, session.runtime.epoch)
        .catch(e => note('点允许失败', e.message)), 300);
    }
  };
  session.on('state', onState);
  try {
    const ack = await session.send(text, {});
    await session.idle(timeoutMs);
  } finally { session.off('state', onState); }
  const { turn, items, reply, tools } = lastTurn(session);
  note('回合', turn.status, '用时', ((Date.now() - t) / 1000).toFixed(1) + 's', '权限确认', permissions.length, '工具', tools.length, '回复', JSON.stringify(reply.slice(0, 160)));
  return { status: turn.status, error: turn.error || null, reply: reply.slice(0, 400), tools, permissions, seconds: (Date.now() - t) / 1000, itemTypes: items.map(i => i.type) };
}

// 真实终端：node-pty 里起 kimi --session <id>（和 Hub 终端会话同一条命令行、同一家目录与钥匙变量），等状态栏，聊一句，退出。
async function runTerminal(bin, sid, env, cwd, flagArg) {
  const pty = require('node-pty');
  const args = [...(flagArg ? [flagArg] : []), '--session', sid];
  const p = pty.spawn(bin, args, { name: 'xterm-256color', cols: 140, rows: 40, cwd, env, useConpty: true });
  let screen = '';
  p.onData(d => { screen += d; if (screen.length > 400000) screen = screen.slice(-200000); });
  const plain = () => screen.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const waitFor = async (re, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(plain())) return true; await sleep(200); } return false; };
  const t = Date.now();
  // 和 Hub 交接一样处理「信任这个目录」提示（适配器 prelude）：出现就按回车，最多两次。
  const adapter = require('../core/channel/registry').adapterFor('kimi');
  let presses = 0;
  const trustWatch = setInterval(() => { const a = adapter.prelude(plain().slice(-4000)); if (a && presses < 2) { presses++; p.write(a.keys); } }, 500);
  const ready = await waitFor(/context:/i, 60000).finally(() => clearInterval(trustWatch));
  note('终端就绪', ready, ((Date.now() - t) / 1000).toFixed(1) + 's');
  const result = { ready, readySeconds: (Date.now() - t) / 1000, pid: p.pid };
  if (ready) {
    await sleep(800);
    for (const ch of '请运行 echo kimi-term-ok') { p.write(ch); await sleep(15); }
    await sleep(300); p.write('\r');
    result.replied = await waitFor(/命令输出是/, 90000);
    note('终端里回答', result.replied);
    await sleep(1500);
  }
  result.tail = plain().slice(-1500).replace(/\s+/g, ' ').slice(-600);
  try { p.write('\x03'); await sleep(400); p.write('\x03'); await sleep(400); p.write('\x04'); } catch (_) {}
  await sleep(1500);
  try { p.kill(); } catch (_) {}
  await sleep(1000);
  return result;
}

if (require.main === module) (async () => {
  const summary = { ok: false, host: os.hostname(), node: process.version, steps: {} };
  const work = path.resolve(arg('work', fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-e2e-work-'))));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-e2e-data-'));
  process.env.KIMI_E2E_WORK = work;
  let mock = null, session = null;
  try {
    if (!kimiBin) throw new Error('缺 --kimi');
    let config = {}, routeDataDir = data, model = arg('model');
    if (hubDir) {
      process.env.CLAUDE_HUB_DATA_DIR = path.resolve(hubDir);
      config = { ...require('../core/hub-config').getConfig() };
      routeDataDir = data;
    } else if (!flag('native')) {
      mock = await startMock();
      config = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: `http://127.0.0.1:${mock.server.address().port}/v1`, dshApiKey: 'mock-key', dshApiModel: 'mock-model' };
      model = model || 'hub-own/mock-model';
    }
    const env = { ...process.env, AI_HUB_KIMI_PATH: path.resolve(kimiBin) };
    const profile = require('../core/kimi-acp-profile');
    summary.routes = profile.availableRoutes(config, env, { dataDir: routeDataDir }).map(r => ({ id: r.id, models: r.models.slice(0, 6) }));
    summary.legacyFlags = profile.legacyFlags(path.resolve(kimiBin));
    const build = extra => ({ ...profile.buildKimiAcpOptions('kimi', { id: 'kimi-e2e-1', cwd: work, model, permissionMode: 'default', ...extra }, config, routeDataDir, env),
      storeDir: path.join(data, 'acp-history') });
    let options = build({});
    summary.launch = { model: options.hubModel, profileId: options.profileId, permissionPolicy: options.permissionPolicy, home: options.home, bin: options.launch.command };
    note('启动', JSON.stringify(summary.launch));
    const { AcpSession } = require('../core/acp-session');
    const open = async opts => {
      const s = new AcpSession(opts);
      s.on('action-error', e => note('会话提示', e?.message || e));
      const t = Date.now();
      await s.start();
      return { s, seconds: (Date.now() - t) / 1000 };
    };
    let opened = await open(options); session = opened.s;
    summary.steps.start = { seconds: opened.seconds, threadId: session.threadId, mode: session.configOptions?.find(o => o.category === 'mode')?.currentValue, pid: session.pid };
    note('已连接', JSON.stringify(summary.steps.start));
    // 1) 一轮对话 + 一次权限确认（编辑前确认档：kimi 运行命令前要问，卡片上点「允许一次」）。
    summary.steps.turn1 = await runTurn(session, '请运行 echo kimi-hub-ok 并写进文件，然后告诉我输出。');
    // 2) 停止：让它慢慢数，2 秒后点停止。
    const stopT = Date.now();
    const slow = session.send('慢慢数到六十', {});
    await sleep(2500);
    const interrupted = await session.interrupt().catch(e => ({ error: e.message }));
    await slow.catch(() => {});
    await session.idle(30000).catch(() => {});
    const afterStop = lastTurn(session);
    summary.steps.stop = { interrupt: interrupted, status: afterStop.turn.status, partial: afterStop.reply.slice(0, 80), seconds: (Date.now() - stopT) / 1000 };
    note('停止', JSON.stringify(summary.steps.stop));
    // 3a) 卡片里当场换到「自动编辑」：kimi 的写文件工具（kind=edit）由 Hub 自动允许；会改东西的命令仍要确认。
    const toEdits = await session.setPermissionMode('acceptEdits');
    summary.steps.acceptEdits = { switch: toEdits };
    summary.steps.acceptEditsWrite = await runTurn(session, '请用写文件工具写 kimi-edit-ok.txt', { approve: false });
    summary.steps.acceptEditsWrite.fileWritten = fs.existsSync(path.join(work, 'kimi-edit-ok.txt'));
    summary.steps.acceptEditsWrite.toolKinds = [...session.history.values()].at(-1)?.items?.filter(i => i.type === 'acpTool').map(i => i.kind) || [];
    summary.steps.acceptEditsCmd = await runTurn(session, '请运行 echo kimi-accept-cmd 并写进文件，然后告诉我输出。');
    if (mock) summary.writeTool = mock.seen.writeTool || null;
    // 3) 卡片里当场换权限档：→ 完全放行，再跑一条会改文件的命令应不再弹确认。
    const switched = await session.setPermissionMode('bypassPermissions');
    summary.steps.switch = { ...switched, mode: session.configOptions?.find(o => o.category === 'mode')?.currentValue };
    note('换档', JSON.stringify(summary.steps.switch));
    summary.steps.turn2 = await runTurn(session, '请运行 echo kimi-bypass-ok 并写进文件，然后告诉我输出。', { approve: false });
    const sid = session.threadId;
    session.kill(); session = null;
    // 4) 真实终端接着聊（交接到终端：同一会话、同一家目录）。
    if (!flag('skip-terminal')) {
      const terminal = profile.terminalLaunch({ id: 'kimi-e2e-1', model, permissionMode: 'bypassPermissions' }, config, routeDataDir, env);
      const termEnv = { ...env, ...terminal.env };
      summary.steps.terminal = await runTerminal(path.resolve(kimiBin), sid, termEnv, work, terminal.permissionFlag);
    }
    // 5) 回卡片：session/load 接回同一会话，终端里聊的补进卡片，追问记得上文。
    options = build({ acpSid: sid, permissionMode: 'bypassPermissions' });
    opened = await open(options); session = opened.s;
    const replayed = [...session.history.values()].filter(t => t.importedFrom === 'replay').map(t => (t.items.find(i => i.type === 'userMessage')?.content?.[0]?.text || '').slice(0, 80));
    summary.steps.resume = { seconds: opened.seconds, threadId: session.threadId, same: session.threadId === sid, replayed, turns: session.history.size,
      mode: session.configOptions?.find(o => o.category === 'mode')?.currentValue };
    note('已接回', JSON.stringify(summary.steps.resume));
    summary.steps.turn3 = await runTurn(session, '我上一条让你运行的命令是什么？只回答命令本身。');
    const t1 = summary.steps.turn1, t2 = summary.steps.turn2, t3 = summary.steps.turn3;
    summary.checks = {
      turn1Completed: t1.status === 'completed',
      permissionAsked: t1.permissions.length > 0,
      toolRan: t1.tools.length > 0 && /kimi-hub-ok/.test(t1.reply),
      stopped: ['interrupted', 'cancelled', 'failed'].includes(summary.steps.stop.status) || summary.steps.stop.interrupt?.ok === true,
      acceptEditsAutoWrite: summary.steps.acceptEditsWrite.permissions.length === 0 && summary.steps.acceptEditsWrite.fileWritten === true,
      acceptEditsStillAsksCommand: summary.steps.acceptEditsCmd.permissions.length > 0 && /kimi-accept-cmd/.test(summary.steps.acceptEditsCmd.reply),
      switchedToBypass: summary.steps.switch.policy === 'bypass',
      noPermissionAfterSwitch: t2.permissions.length === 0 && /kimi-bypass-ok/.test(t2.reply),
      ...(flag('skip-terminal') ? {} : { terminalReady: !!summary.steps.terminal?.ready, terminalReplied: !!summary.steps.terminal?.replied,
        terminalTurnInCard: summary.steps.resume.replayed.some(t => /kimi-term-ok/.test(t)) }),
      resumedSameSession: summary.steps.resume.same,
      turn3Completed: t3.status === 'completed',
      ...(mock ? { rememberedCommand: /echo\s+kimi-/.test(t3.reply), keyUsed: mock.seen.requests > 0 } : {}),
    };
    if (mock) { summary.mockTools = mock.seen.tools.slice(0, 30); summary.mockSamples = mock.seen.samples; }
    summary.ok = Object.values(summary.checks).every(Boolean);
  } catch (error) {
    summary.error = String(error && error.stack || error).slice(0, 2000); note('失败', error.message);
  } finally {
    try { session?.kill(); } catch (_) {}
    mock?.server.close();
    summary.totalSeconds = (Date.now() - t0) / 1000;
    summary.log = log;
    if (out) fs.writeFileSync(out, JSON.stringify(summary, null, 1));
    console.log('RESULT ' + (summary.ok ? 'PASS' : 'FAIL'));
    setTimeout(() => process.exit(summary.ok ? 0 : 1), 500);
  }
})();
module.exports = { startMock, runTurn, lastTurn };
