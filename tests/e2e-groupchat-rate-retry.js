'use strict';


const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const j = JSON.stringify;
const smoke = process.argv.includes('--smoke');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rate-ui-'));
const out = path.resolve('artifacts', '20261223-room396-ui-m3-' + Date.now());
const dir = name => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
const home = dir('home'), work = dir('work'), data = dir('data'), bin = dir('bin');
const log = path.join(root, 'requests.jsonl');
fs.mkdirSync(out, { recursive: true });
const clean = {};
for (const k of ['SystemRoot', 'SYSTEMDRIVE', 'windir', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'ProgramData',
  'TEMP', 'TMP', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) if (process.env[k]) clean[k] = process.env[k];
const system = path.join(clean.SystemRoot, 'System32');
process.env = Object.assign(clean, {
  PATH: [path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
  USERPROFILE: home, HOME: home, APPDATA: dir('roaming'), LOCALAPPDATA: dir('local'), CODEX_HOME: dir('codex'),
  CLAUDE_HUB_HOME_DIR: home, CLAUDE_CONFIG_DIR: dir('claude'), AI_HUB_CODEAGENT_CONFIG_DIR: dir('codeagent'),
  CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'),
  CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E_FAKE_CLIPBOARD: '1', HUB_SESSION_SEARCH_PREWARM: '0',
  AI_HUB_WORKSPACE_ROOT: dir('workspaces'), AI_HUB_SERVE_REGISTRY_DIR: dir('registry'),
});
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
function standIn() {
  const providers = path.join(bin, 'providers.json'), cmd = path.join(bin, 'codeagent.cmd'), js = path.join(bin, 'cli.js');
  const id = 'GLM-5.2-WX-Auto';
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available',
    models: { [id]: { id, display_name: id, max_context_tokens: 202752 } } }] }));
  const fake = { SERVE_FAKE_SESSION: '1', SERVE_FAKE_PROVIDERS: providers, SERVE_FAKE_ROOM_LOG: log,
    SERVE_FAKE_ROOM_SHORT: smoke ? '1' : '',
    CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: path.join(bin, 'unused-model') };
  fs.writeFileSync(js, 'Object.assign(process.env,' + j(fake) + ');\nrequire(process.argv[2] === "serve" ? ' +
    j(path.join(__dirname, 'fixtures/codeagent-serve-fake/codeagent-serve-fake.js')) + ' : ' +
    j(path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent-fake.js')) + ');\n');
  fs.writeFileSync(cmd, '@echo off\r\n"' + process.execPath + '" "' + js + '" %*\r\n');
  return cmd;
}
const port = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject).listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
let hub, c, stage = 'launch';
const cases = [], failures = [];
const ipc = (name, value) => c.eval('ipcRenderer.invoke(' + j(name) + ',' + j(value) + ')');
async function until(label, check, ms = 30000) {
  stage = label;
  const end = Date.now() + ms;
  do {
    const v = await check();
    if (v) return v;
    await wait(300);
  } while (Date.now() < end);
  throw Error(label);
}
async function shot(name) {
  const clip = await c.eval('({x:0,y:0,width:innerWidth,height:innerHeight,scale:1})');
  const data = (await c.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: true, clip }, { timeoutMs: 60000 })).data;
  fs.writeFileSync(path.join(out, '20261223-room396-m3-' + name + '.png'), Buffer.from(data, 'base64'));
}
const received = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const rows = key => received().filter(r => r.key === key);
const visibleText = text => c.eval('document.body.innerText.includes(' + j(text) + ')');
async function launch() {
  hub = await launchIsolatedHub({ dataDir: data, port: await port(), label: 'room-rate', windowMode: 'hidden',
    entryPath:path.resolve(__dirname,'fixtures/room-rate-late.js'),
    extraEnv: { ...clean, CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', AI_HUB_CODEAGENT_COMMAND: standIn() } });
  c = await connectFirstPage(hub);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('ready', () => c.eval('!!window.WorkspaceController?.openNewSessionModal'), 60000);
}
const state = id => ipc('groupchat:get-state',{meetingId:id});
const replies = s => s.messages.filter(m => m.role === 'assistant' && m.status !== 'progress_update');
async function start(key) {
  const room = 'ROOMRATE-' + key;
  const count = key === 'pair' ? 2 : 1;
  const m = await ipc('create-meeting', {title: room, workspace: dir(room), scene:'general',
    slots: Array.from({length:count}, () => ({kind:'codeagent',codeagentRunMode:'serve',codeagentAccount:'personal'}))});
  assert.equal(m.subSessions.length,count);
  await c.eval('window.__hubEnsureMeetingRoom().then(()=>true)');
  await c.eval('selectMeeting(' + j(m.id) + ').then(()=>true)');
  await until(key+'-open',()=>c.eval('!!document.querySelector("#mr-input-box")?.getClientRects().length'));
  const result = await ipc('groupchat:turn',{meetingId:m.id,userInput:room});
  const s = await state(m.id);
  const list = replies(s);
  console.log(j({key, results:result?.results?.map(r=>({code:r.failure?.code,status:r.status,empty:r.emptyRejection,source:r.signalSource})),cards:list.map(a=>({status:a.status,wait:!!a.rateRetry}))}));
  assert.equal(list.length,count);
  if (key === 'quota') {
    assert.equal(list[0].failure.code,'quota_exceeded');
    assert.ok(!list[0].rateRetry);
  } else {
    assert.ok(list.every(a => a.rateRetry?.autoAt && a.failure?.code==='rate_limited'));
    await until(key+'-visible',()=>c.eval('document.querySelectorAll("[data-gc-rate-at]").length==='+count));
    assert.ok(await visibleText('分钟后自动重试该成员'));
    await shot(key);
  }
  return m;
}
async function run() {
  await launch();
  const rooms = {};
  for (const key of ['manual','stop','late','quota','uncertain','restart','pair']) {
    stage = key;
    const m = rooms[key] = await start(key);
    if (key === 'manual') {
      await c.eval('document.querySelector("[data-gc-resend-member]").click();true');
      await until('manual-received',()=>rows(key).length===2);
      await until('manual-finished',async()=>replies(await state(m.id))[0]?.status==='completed');
    }
    if (key === 'stop') {
      await until('stop-available',()=>c.eval('!!document.querySelector("[data-gc-stop-turn]")'));
      await c.eval('document.querySelector("[data-gc-stop-turn]").click();true');
      await until('stopped',async()=>!replies(await state(m.id))[0]?.rateRetry);
    }
    if (key === 'late') await until('late-answer',async()=>{
      const msg = replies(await state(m.id))[0];
      return !msg.rateRetry && msg.content === '迟到的原答案';
    },15000);
  }
  stage = 'restart';
  assert.equal(path.resolve(hub.isolatedDataDir),path.resolve(data));
  await gracefulQuit(hub);
  hub = null;
  // 隔离实例已退出。模拟落盘计划尚在，但重启核对原尝试时只能确认送达不明。
  const fp = path.join(data, 'arena-prompts', rooms.uncertain.id+'-groupchat.json');
  const saved = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const pending = replies(saved)[0];
  assert.equal(pending.rateRetry.attemptId, pending.attemptId);
  const original = saved.attempts[pending.attemptId];
  assert.equal(original.failure.code,'rate_limited');
  original.failure = pending.failure = {code:'submission_unknown', retryable:true, autoRetry:false};
  fs.writeFileSync(fp, j(saved));
  for (const key of ['pair','restart','uncertain']) assert.equal(rows(key).length,rooms[key].subSessions.length);
  await launch();
  await wait(4500);
  await until('pair-recovered',()=>rows('pair').length>=4 && rows('restart').length>=2,smoke?100000:360000);
  for (const key of ['pair','restart']) {
    await until(key+'-answers',async()=>replies(await state(rooms[key].id)).filter(a=>a.status==='completed').length===rooms[key].subSessions.length,30000);
  }
  await wait(2500);
  assert.equal(new Set(rows('pair').slice(0,2).map(r=>r.token)).size,2);
  for (const [key,m] of Object.entries(rooms)) {
    const msgs = await state(m.id);
    const answers = replies(msgs);
    const calls = rows(key);
    const waiting = answers.filter(a => a.rateRetry).length;
    const solved = answers.filter(a => a.status === 'completed').length;
    const want = key === 'pair' ? 4 : ['manual','restart'].includes(key) ? 2 : 1;
    const ok = calls.length === want && !calls.some(r=>r.generic)
      && (!['pair','restart'].includes(key) || waiting + solved === m.subSessions.length)
      && msgs.messages.filter(m=>m.role==='user').length===1 && msgs.currentTurn===1
      && answers.length === m.subSessions.length
      && (key!=='uncertain' || answers[0].failure?.code==='submission_unknown')
      && !waiting && solved === (key==='pair'?2:['stop','quota','uncertain'].includes(key)?0:1);
    cases.push({key,ok,waiting,solved,sends:calls.length,seconds:calls.map(r=>Math.round((r.at-calls[0].at)/1000))});
    if (!ok) failures.push(key);
  }
  for (const key of ['pair','restart']) {
    const firsts = rows(key).slice(0,rooms[key].subSessions.length);
    assert.equal(new Set(firsts.map(r=>r.sid)).size,rooms[key].subSessions.length);
    for (const first of firsts) {
      const calls = rows(key).filter(r=>r.sid===first.sid);
      assert.equal(calls.length,2);
      assert.ok(calls[1].at-first.at>=(smoke?35000:first.token?300000:60000));
    }
  }
  assert.ok(!rows('unknown').length);
}
run().catch(async error=>{
  failures.push(stage);
  fs.writeFileSync(path.join(out,'20261223-room396-error-m3.txt'),error.stack);
  await shot('error').catch(()=>{});
}).finally(async()=>{
  if (hub) await gracefulQuit(hub).catch(()=>failures.push('quit'));
  console.log(j({ok:!smoke && !failures.length && cases.length===7,smoke,failures,requests:received().length,cases}));
  if (failures.length) process.exitCode = 1;
});
