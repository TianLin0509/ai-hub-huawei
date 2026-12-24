'use strict';
// #3079 真机：小队闲置久了，成员被档位自动休眠（会话从内存删掉、只留磁盘记录）以后，用户在群里要求派工，成员要真的收到任务。
// 隔离 HUB-H（源码树、隐藏窗口、隔离数据目录与用户目录），三位成员都是 Claude 会话（公司版结构化方式，真实的 Hub 启动、休眠、唤醒、派发链路），
// 终端另一头是协议替身 tests/fixtures/claude-stream.js --fixture=squad-script（绿区没装 Claude Code；替身说同一套 stream-json 控制协议），
// 公司反代用合成上游（AI_HUB_COMPANY_PROXY_MOCK=1）：不借号、不放任何真实钥匙、不调真实模型。
// 休眠走真实闲置路径：AI_HUB_HW_TIER=light（轻载档，群聊成员闲置 30 分钟、巡检每 5 分钟），不调休眠 IPC、不改状态。
// 两个群同时跑：
//   A 只有成员休眠：期间每隔几分钟直接给负责人发一句（用户在跟负责人聊），负责人保持活跃；
//   B 负责人也休眠：全员闲置。
// 每个群都核对：负责人收到小队提示词（列着 @m2 @m3）；m2、m3 在自己的 Claude 会话记录里「恰好 1 次」收到本轮派工提示；交回负责人。
// 替身约定：每条用户消息记进 <数据目录>/fixture-trace/users.jsonl（数成员收到几次）；消息里点名的 .txt 原样当回答
// （负责人读 leader.txt 回派工块，成员读自己的文件回标记），没有就回「收到」。
// 用法：node tests/e2e-20261224-squad-dormant-dispatch-3079.js [--label new|old] [--max-wait-min 50] [--keep]
// 输出：HUB_E2E_ARTIFACT_DIR（默认 output/playwright/squad-dormant-3079）/20261224-squad-dormant-<label>.json
// 退出码：0 全过；1 有检查失败；2 环境不满足（Claude 没装、群没建起来、等不到休眠等）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const LABEL = String(arg('label', 'run')).replace(/[^\w-]/g, '');
const MAX_WAIT_MS = Math.max(5, Number(arg('max-wait-min', 50))) * 60_000;
const KEEPALIVE_MS = 7 * 60_000;
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(__dirname, '..', 'output', 'playwright', 'squad-dormant-3079'));
const GLM = 'GLM-5.2-WX', DS = 'deepseek-v4.1-flash-1017';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = JSON.stringify;
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

const report = { label: LABEL, at: new Date().toISOString(), mockUpstream: true, realCli: 'claude', tier: 'light', checks: [], timeline: [], groups: {} };
const check = (name, pass, detail) => { report.checks.push({ name, pass: !!pass, ...(detail === undefined ? {} : { detail }) }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ' ' + j(detail).slice(0, 500)}`); };
const mark = what => { report.timeline.push({ at: new Date().toISOString(), what }); console.log(`[${new Date().toISOString().slice(11, 19)}] ${what}`); };
class EnvProblem extends Error {}

// 替身记下的每条用户消息（每行 = 某个 CLI 进程真的收到一次）。
function transcriptUsers(data) {
  let raw = ''; try { raw = fs.readFileSync(path.join(data, 'fixture-trace', 'users.jsonl'), 'utf8'); } catch { return []; }
  return raw.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-3079-'));
  report.root = root;
  const home = path.join(root, 'home'), data = path.join(root, 'data'), claude = path.join(root, 'claude'), ws = path.join(root, 'workspaces');
  for (const dir of [home, data, claude, ws, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(data, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(data, 'profile', 'profile.json'), j({ v: 1, days: {}, nickname: '测试用户' }));
  fs.writeFileSync(path.join(claude, '.claude.json'), j({ hasCompletedOnboarding: true, theme: 'light', bypassPermissionsModeAccepted: true, numStartups: 5 }));
  fs.mkdirSync(path.join(data, 'codeagent-pool'), { recursive: true });
  fs.writeFileSync(path.join(data, 'codeagent-pool', 'pool.json'), j({ accounts: [{ id: 'aaaaaa1', label: 'Fixture' }] }));
  const account = path.join(data, 'codeagent-pool', 'accounts', 'aaaaaa1'); fs.mkdirSync(account, { recursive: true });
  fs.writeFileSync(path.join(account, 'hub-models.json'), j({ models: [GLM, DS], defaultModel: GLM, at: new Date().toISOString(), source: 'serve' }));
  // 两个群的工作目录与脚本文件：负责人读 leader.txt 回复派工块；成员读自己的文件回复标记。
  const groups = {};
  for (const g of ['A', 'B']) {
    const dir = path.join(ws, `20261224-squad-3079-${g}`); fs.mkdirSync(dir, { recursive: true });
    const f = name => path.join(dir, name);
    fs.writeFileSync(f('m2.txt'), `M2${g}_MARKER_OK\n`);
    fs.writeFileSync(f('m3.txt'), `M3${g}_MARKER_OK\n`);
    fs.writeFileSync(f('leader.txt'), ['', '【派工·同时】', `@m2：${g}组-m2任务 读取 ${f('m2.txt')} 后只回复读到的标记`, `@m3：${g}组-m3任务 读取 ${f('m3.txt')} 后只回复读到的标记`, '', ''].join('\n'));
    // 热身轮：休眠前小队先正常干过一轮（用户真实情形；也让每位成员绑上原生会话编号——没答过话的会话不参与自动休眠）。
    fs.writeFileSync(f('warm.txt'), ['', '【派工·同时】', `@m2：${g}组-m2热身 读取 ${f('m2.txt')} 后只回复读到的标记`, `@m3：${g}组-m3热身 读取 ${f('m3.txt')} 后只回复读到的标记`, '', ''].join('\n'));
    groups[g] = { dir, leaderFile: f('leader.txt'), warmFile: f('warm.txt') };
  }
  // 假 claude 命令：版本 / 帮助探测直接回答，其余交给协议替身。
  const fakeBin = path.join(root, 'bin'); fs.mkdirSync(fakeBin, { recursive: true });
  const fixture = path.join(__dirname, 'fixtures', 'claude-stream.js');
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), ['@echo off',
    'if "%~1"=="--version" (echo 2.1.322 ^(Claude Code^)& exit /b 0)', 'if "%~1"=="-v" (echo 2.1.322 ^(Claude Code^)& exit /b 0)',
    'if "%~1"=="--help" (echo Usage: claude [options] [command] [prompt]& exit /b 0)',
    `"${process.execPath}" "${fixture}" --fixture=squad-script %*`, ''].join('\r\n'));
  const cliDirs = [fakeBin, path.dirname(process.execPath)];
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const welink = path.join(root, 'welink-cli-stub.js');
  fs.writeFileSync(welink, "console.log(JSON.stringify({ authenticated: false, loggedIn: false }));\n");
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', HUB_SESSION_SEARCH_PREWARM: '0',
    AI_HUB_WORKSPACE_ROOT: ws, CLAUDE_CONFIG_DIR: claude,
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_COMPANY_PROXY_MOCK: '1',
    AI_HUB_HW_TIER: 'light', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welink,
    AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
    [pathKey]: [...new Set(cliDirs), system, path.join(system, 'WindowsPowerShell/v1.0')].join(';'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', HUB_CODEX_API_KEY: '', HUB_CLAUDE_API_KEY: '', AI_HUB_TOKEN_PLAN_KEY: '', DEEPSEEK_API_KEY: '',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' };
  let hub, c;
  const ipc = (name, payload, timeoutMs = 120000) => c.eval(`require('electron').ipcRenderer.invoke(${j(name)}, ${j(payload)})`, { timeoutMs });
  const liveSids = async () => new Set(((await ipc('get-sessions', null).catch(() => [])) || []).filter(s => s && s.status !== 'dormant').map(s => s.id));
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'squad-dormant-3079', windowMode: 'hidden', extraEnv: env });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    for (let i = 0; i < 240 && !(await c.eval('typeof sessions !== "undefined" && !!window.WorkspaceController').catch(() => false)); i += 1) await sleep(500);
    const tierInfo = await ipc('low-overhead:state', null).catch(e => ({ error: String(e.message || e) }));
    report.tierState = tierInfo;
    mark('Hub 已起：' + j(tierInfo).slice(0, 200));
    // ① 建两个三人群（Claude · 公司模型），开小队：负责人 m1、每次最多 1 轮。
    for (const g of ['A', 'B']) {
      const created = await ipc('create-meeting', { title: `小队${g}`, scene: 'general', workspace: groups[g].dir,
        slots: [1, 2, 3].map(i => ({ kind: 'claude', model: GLM, memberId: 'm' + i })) }, 240000).catch(e => ({ error: String(e.message || e) }));
      if (!created || !created.id) throw new EnvProblem(`建群 ${g} 失败：` + j(created).slice(0, 300));
      groups[g].id = created.id;
      let subs = created.subSessions || [];
      for (let i = 0; i < 120 && subs.length < 3; i += 1) { await sleep(1000); subs = ((await ipc('get-meetings', null)) || []).find(m => m.id === created.id)?.subSessions || []; }
      if (subs.length < 3) throw new EnvProblem(`群 ${g} 成员没起齐：` + j(subs));
      groups[g].sids = subs.slice(0, 3);
      const cfg = await ipc('squad:configure', { meetingId: created.id, enabled: true, leaderMemberId: 'm1', maxRounds: 1 });
      if (!cfg || cfg.ok === false) throw new EnvProblem(`群 ${g} 开小队失败：` + j(cfg));
      mark(`群 ${g} 建好、小队已开：${groups[g].sids.map(s => s.slice(0, 8)).join(',')}`);
    }
    const sessionsMeta = (await ipc('get-sessions', null)) || [];
    report.memberRuntime = sessionsMeta.filter(s => groups.A.sids.includes(s.id) || groups.B.sids.includes(s.id)).map(s => ({ id: s.id.slice(0, 8), kind: s.kind, runtimeBackend: s.runtimeBackend || null, model: s.currentModel?.id || null }));
    // ①b 热身：每个群先正常跑一轮小队（成员醒着），确认能派到、会交回。
    const runTurn = async (G, file, tag) => {
      const t0 = Date.now();
      const text = `请按小队流程完成：先读取 ${file} ，按里面写的派工块派给成员。`;
      const turn = await ipc('groupchat:turn', { meetingId: G.id, userInput: text, recipientSids: [G.sids[0]], clientMessageId: `e2e-${tag}-${Date.now()}` }, 900000).catch(e => ({ status: 'error', reason: String(e.message || e) }));
      let view = null;
      for (let i = 0; i < 180; i += 1) {
        view = await ipc('squad:view', { meetingId: G.id }).catch(() => null);
        const st = view && view.run && view.run.status;
        if (['done', 'limit', 'stopped', 'error'].includes(st)) break;
        if (!view?.run && i > 20) break;
        await sleep(2000);
      }
      return { turn, view, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
    };
    for (const g of ['A', 'B']) {
      const w = await runTurn(groups[g], groups[g].warmFile, 'warm-' + g);
      const users = transcriptUsers(data);
      const got = tag => users.filter(u => u.text.includes('【小队任务') && u.text.includes(tag)).length;
      report.groups['warm' + g] = { run: w.view && w.view.run && { status: w.view.run.status, steps: w.view.run.steps }, seconds: w.seconds, m2: got(`${g}组-m2热身`), m3: got(`${g}组-m3热身`) };
      mark(`群 ${g} 热身：${j(report.groups['warm' + g]).slice(0, 300)}`);
      if (got(`${g}组-m2热身`) !== 1 || got(`${g}组-m3热身`) !== 1) throw new EnvProblem(`群 ${g} 热身轮成员没收到任务（醒着时都派不到，环境不对）：` + j(report.groups['warm' + g]));
    }
    // ② 等真实闲置休眠：A 的成员、B 的全员不在内存里；A 的负责人靠用户直接跟它说话保持活跃。
    const start = Date.now();
    let lastKeep = 0, keeps = 0, snapshot = null;
    const want = live => ({ aLeader: live.has(groups.A.sids[0]), aMembers: groups.A.sids.slice(1).map(s => live.has(s)), b: groups.B.sids.map(s => live.has(s)) });
    while (Date.now() - start < MAX_WAIT_MS) {
      if (Date.now() - lastKeep >= KEEPALIVE_MS) {
        const r = await ipc('session:send-prompt', { sessionId: groups.A.sids[0], text: `保持在线确认 ${keeps + 1}：只回复 OK`, clientSubmissionId: 'keep-' + Date.now(), fromComposer: true }, 180000).catch(e => ({ ok: false, error: String(e.message || e) }));
        keeps += 1; lastKeep = Date.now();
        mark(`给 A 负责人发第 ${keeps} 句保持活跃：${j({ ok: r && r.ok, status: r && r.sendStatus, error: r && r.error }).slice(0, 160)}`);
      }
      snapshot = want(await liveSids());
      if (!snapshot.aMembers.some(Boolean) && !snapshot.b.some(Boolean)) break;
      await sleep(20000);
    }
    report.idleWaitMin = +((Date.now() - start) / 60000).toFixed(1);
    report.dormantSnapshot = snapshot;
    mark(`闲置等待结束（${report.idleWaitMin} 分钟）：${j(snapshot)}`);
    if (!snapshot || snapshot.aMembers.some(Boolean) || snapshot.b.some(Boolean)) {
      const pv = await ipc('preview-auto-suspend', null).catch(e => ({ error: String(e.message || e) }));
      const all = [...groups.A.sids, ...groups.B.sids];
      report.suspendPreview = pv && Array.isArray(pv.items) ? { checkIntervalMs: pv.checkIntervalMs, running: pv.schedulerRunning,
        items: pv.items.filter(x => all.includes(x.sessionId)).map(x => ({ id: x.sessionId.slice(0, 8), eligible: x.eligible, reason: x.reason, message: x.message, idleMin: +(x.idleMs / 60000).toFixed(1) })) } : pv;
      mark('自动休眠预演：' + j(report.suspendPreview).slice(0, 800));
    }
    if (!snapshot || snapshot.aMembers.some(Boolean) || snapshot.b.some(Boolean)) throw new EnvProblem(`${MAX_WAIT_MS / 60000} 分钟内成员没有被自动休眠：` + j(snapshot));
    check('真实闲置休眠：A 的 m2/m3、B 的 m1/m2/m3 都已从内存里消失（不在会话列表里）', true, snapshot);
    report.scenarioALeaderAwake = snapshot.aLeader;
    if (!snapshot.aLeader) mark('A 负责人也被休眠了：场景 A（只有成员休眠）没造出来，按事实记录');
    // ③ 依次在两个群里要求派工（和群聊输入框同一个 IPC，收件人是亮着的负责人头像）。
    for (const g of ['A', 'B']) {
      const G = groups[g];
      const before = transcriptUsers(data).length;
      const t0 = Date.now();
      const text = `请按小队流程完成：先读取 ${G.leaderFile} ，按里面写的派工块派给成员。`;
      const turn = await ipc('groupchat:turn', { meetingId: G.id, userInput: text, recipientSids: [G.sids[0]], clientMessageId: `e2e-${g}-${Date.now()}` }, 900000).catch(e => ({ status: 'error', reason: String(e.message || e) }));
      let view = null;
      for (let i = 0; i < 180; i += 1) {
        view = await ipc('squad:view', { meetingId: G.id }).catch(() => null);
        const st = view && view.run && view.run.status;
        if (['done', 'limit', 'stopped', 'error'].includes(st)) break;
        if (!view?.run && i > 20) break;   // 小队根本没跑（被绕过）
        await sleep(2000);
      }
      const seconds = +((Date.now() - t0) / 1000).toFixed(1);
      const live = await liveSids();
      const users = transcriptUsers(data);
            const leaderSquad = users.some(u => u.text.includes(G.leaderFile) && /@m2/.test(u.text) && /@m3/.test(u.text));
      const count = tag => users.filter(u => u.text.includes('【小队任务') && u.text.includes(tag)).length;
      const state = await ipc('groupchat:get-state', { meetingId: G.id }).catch(() => null);
      const messages = (state && (state.messages || state.state?.messages)) || [];
      const notes = messages.filter(m => m.systemNote || m.role === 'system').map(m => String(m.content || '').slice(0, 160));
      const backs = messages.filter(m => m.dispatch && m.dispatch.kind === 'squad-notice').length;
      const r = { turn: turn && { status: turn.status, reason: turn.reason || null }, run: view && view.run ? { status: view.run.status, round: view.run.round, note: view.run.note, steps: view.run.steps } : null,
        seconds, m2Count: count(`${g}组-m2任务`), m3Count: count(`${g}组-m3任务`), leaderGotSquadPrompt: leaderSquad, 
        membersAwakeAfter: G.sids.slice(1).map(s => live.has(s)), handbacks: backs, notes: notes.slice(-6), newUserRows: users.length - before };
      report.groups[g] = r;
      mark(`群 ${g} 结果：${j(r).slice(0, 400)}`);
      const name = g === 'A' ? '场景 A（只有成员休眠）' : '场景 B（负责人也休眠）';
      check(`${name}：负责人收到小队提示词，名单里有 @m2 @m3`, leaderSquad, { run: r.run && r.run.status });
      check(`${name}：m2 恰好收到 1 次派工`, r.m2Count === 1, { count: r.m2Count });
      check(`${name}：m3 恰好收到 1 次派工`, r.m3Count === 1, { count: r.m3Count });
      check(`${name}：成员交回负责人`, backs >= 1 && !!r.run && (r.run.steps || []).every(s => s.state === 'done'), { handbacks: backs, steps: r.run && r.run.steps });
      check(`${name}：没有「没对上群成员 / 任务派发出错」`, !notes.some(n => /没对上群成员|任务派发出错/.test(n)), notes.slice(-4));
    }
  } catch (error) {
    report.error = String(error && error.stack || error).slice(0, 1500);
    if (error instanceof EnvProblem) report.envProblem = error.message; else check('跑通', false, report.error.split('\n')[0]);
  } finally {
    if (c) { try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, `20261224-squad-dormant-${LABEL}.png`), Buffer.from(s.data, 'base64')); } catch {} try { c.close?.(); } catch {} }
    if (hub) { try { await gracefulQuit(hub); } catch { report.quitProblem = true; } }
    const failed = report.checks.filter(x => !x.pass).length;
    report.summary = { checks: report.checks.length, failed, envProblem: report.envProblem || null };
    const file = path.join(OUT, `20261224-squad-dormant-${LABEL}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log('report', file);
    console.log(`[summary] checks=${report.checks.length} failed=${failed}${report.envProblem ? ' env=' + report.envProblem : ''}`);
    if (!process.argv.includes('--keep') && !report.quitProblem) { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
    process.exit(report.envProblem ? 2 : failed ? 1 : 0);
  }
}
if (require.main === module) main();
