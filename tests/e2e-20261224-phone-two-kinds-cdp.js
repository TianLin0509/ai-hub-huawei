'use strict';
// 手机入口端到端（#2994，2026-12-24）：真实 Hub（源码版或安装包）+ 真实后台取数、群轮询、发送；WeLink 与 CodeAgent 都是本机替身，
// 用户目录、数据目录全隔离，不登录、不碰真 WeLink、不带任何凭据。
//   在「手机」上往专用群发一句 → Hub 6 秒一查收到 → 两类问题直接答并发回群里、不开会话；其余问题开会话答。
// 用法：node tests/e2e-20261224-phone-two-kinds-cdp.js [输出目录]；安装包：HUB_E2E_EXE=<AI HUB 的 exe>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..'), exe = process.env.HUB_E2E_EXE || '';
const out = path.resolve(process.argv[2] || 'artifacts/phone-two-kinds-cdp');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-phone-two-')), dataDir = path.join(root, 'data'), ca = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(ca, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  fs.writeFileSync(path.join(ca, 'settings.json'), JSON.stringify({ enabled: true, phone: { enabled: true, groupId: 'g-phone', groupName: '助理 CodeAgent', since: 0 } }));
  const standin = path.join(repo, 'tests/fixtures/welink-cli-standin.js'), state = path.join(root, 'welink-state.txt'), log = path.join(root, 'cmd.jsonl');
  // 替身的 WeLink 一直在线；会话那边的 CodeAgent 替身照固定一句回答，好认出「这句是会话答的」。
  fs.writeFileSync(state, 'ok'); fs.writeFileSync(path.join(root, 'welink-exchange'), 'user001@example.com');
  const agentLog = path.join(root, 'agent.jsonl'), modelFile = path.join(root, 'model.txt'), reply = path.join(root, 'reply.js');
  fs.writeFileSync(modelFile, 'fixture-model'); fs.writeFileSync(reply, "module.exports = () => '这句是会话答的';");
  const standinEnv = { WELINK_STANDIN_LOG: log, WELINK_STANDIN_STATE: state };
  const result = { passed: false, exe: exe || 'source', rows: [], checks: [] };
  const check = (name, ok, detail = '') => { result.checks.push(`${ok ? 'ok' : 'FAIL'} ${name}${detail ? ' (' + detail + ')' : ''}`); assert.ok(ok, name + ' ' + detail); };
  const lines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const group = () => lines(path.join(root, 'welink-phone-group.jsonl')), spawns = () => lines(agentLog).filter(x => !x.probe).length;
  const waitFor = async (what, fn, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await _waitMs(200); } throw Error('等不到：' + what); };
  let hub, c, hubLog = '';
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, ...(exe ? { executablePath: exe } : {}), dataDir, port: await freePort(), windowMode: 'hidden', label: 'phone-two', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CODEAGENT_POOL_FAKE_LOG: agentLog, CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile, CODEAGENT_POOL_FAKE_REPLY_MODULE: reply,
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      // 后台定时器要开着：取数和收手机消息都靠它。WeLink 命令行已换成替身，碰不到真的。
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: standin, ...standinEnv,
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    for (const s of ['stdout', 'stderr']) hub.child?.[s]?.on('data', d => { hubLog += d; });
    c = await connectFirstPage(hub);
    const snapFile = () => fs.readdirSync(ca).find(n => /^raw-\d{4}-\d\d-\d\d\.json$/.test(n));
    const snap = await waitFor('后台第一次取数', () => { const n = snapFile(); if (!n) return null; try { const s = JSON.parse(fs.readFileSync(path.join(ca, n), 'utf8')); return s.meetings?.length && Object.keys(s.messages || {}).length ? s : null; } catch { return null; } }, 180000);
    const sc = snap.scope || {};
    result.snapshot = { meetingCoverage: snap.meetingCoverage?.status, calendarCoverage: snap.calendarCoverage?.status, errors: (snap.errors || []).length, scope: Object.fromEntries(Object.entries(sc).filter(([, v]) => typeof v !== 'object' && v)) };
    const ask = async text => {
      const before = group().length, spawned = spawns(), t0 = Date.now();
      spawnSync(process.execPath, [standin, '__test', 'say', '--text', text], { env: { ...process.env, ...standinEnv }, windowsHide: true });
      const answer = await waitFor('「' + text + '」的回答', () => group().slice(before + 1).map(m => m.content).find(x => /下一场会是|个人在等你回复|没有明确在等|这句是会话答的|没答|失败/.test(x)), 150000);
      const row = { q: text, ms: Date.now() - t0, opened: spawns() - spawned, answer }; result.rows.push(row); return row;
    };
    for (const q of ['下一场会几点、在哪？', '帮我看看下一场会在哪']) {
      const r = await ask(q); check(q, /按 \d\d:\d\d 的会议记录，下一场会是今天 \d\d:\d\d.*「.+（占位）」，地点：.+后开始/.test(r.answer) && /查询范围：会议和日历 · 截至/.test(r.answer) && r.opened === 0, `${r.ms}ms`);
    }
    for (const q of ['谁在等我回复', '我还有哪些消息没回']) {
      const r = await ask(q); check(q + '（不带出处编号）', !/\[(?:msg|meeting):/.test(r.answer) && /同事甲.*「评审材料能先帮我看一下吗？」/.test(r.answer) && r.opened === 0, `${r.ms}ms`);
    }
    for (const q of ['这周四前要交什么', '下一场会要准备什么']) { const r = await ask(q); check(q + '（仍走会话）', /这句是会话答的/.test(r.answer), `${r.ms}ms`); }
    const r = await ask('下一场会几点开始'); check('会话答完后再问，仍直接答', /下一场会是今天/.test(r.answer) && r.opened === 0, `${r.ms}ms`);
    const sent = group().filter(m => /下一场会是|个人在等你回复/.test(m.content)).length; check('每问只回一次', sent === 5, String(sent));
    check('没有登录、退出或给同事发消息', lines(log).every(a => !/^(login|logout|send-to-user)$/.test(a[1] || '') && (a[1] !== 'send-to-group' || a.includes('g-phone'))));
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(`document.querySelector('#btn-company-assistant')?.click()`); await _waitMs(1500);
    const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'assistant.png'), Buffer.from(s.data, 'base64'));
    result.passed = true;
  } catch (e) { result.error = e.stack; result.group = group().slice(-6).map(m => m.content.slice(0, 300)); process.exitCode = 1; }
  finally {
    result.lookupLog = [...hubLog.matchAll(/phone-lookup .*/g)].map(m => m[0].trim());
    if (hub) await gracefulQuit(hub).catch(() => {}); if (c) await c.close().catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch {}
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 1)); console.log(JSON.stringify(result, null, 1)); process.exit();
  }
})();
