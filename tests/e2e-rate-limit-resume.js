'use strict';
// 实钟回放。只调用本文件的本地 CLI 子进程，不启动模型，不打开用户目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

// 用独占创建模拟有副作用的步骤。重新做第一步或重发最后一步都会报错。
async function replay() {
  const [id, prompt] = process.argv.slice(3);
  const first = prompt === '开始';
  if (first) fs.writeFileSync(id + '-started', '1', { flag: 'wx' });
  else {
    assert.match(prompt, /先自查.*已完成的不要重做/);
    assert.ok(fs.existsSync(id + '-started'));
  }
  if (id === 'quota') return 'API Error token消耗过快，当日额度已用完';
  if (id === 'probeQuota') return first ? 'HTTP 429 Too Many Requests, Retry-After: 10' : 'API Error 当日额度已用完';
  if (id === 'slow' && first) return 'API Error token消耗过快， 已达到4亿上限';
  if (id === 'gateway' && first) return '网关限流了：请求太密，请稍等半分钟再发。';
  if (id === 'twice') {
    if (first) return 'API Error: 429 {"error":{"message":"请求过于频繁，请稍后重试"}}';
    if (!fs.existsSync(id + '-second')) {
      fs.writeFileSync(id + '-second', '1', { flag: 'wx' });
      return 'API Error: 429 Too Many Requests (rate limit)';
    }
  } else if (first) return 'HTTP 429 Too Many Requests, Retry-After: 60';
  if (id.startsWith('group')) await wait(6000);
  fs.writeFileSync(id + '-finished', '1', { flag: 'wx' });
  return '完成';
}

// 用独立进程留下 DSH 的等待计划，退出后再由主测试进程读盘，不沿用内存。
async function seedRestart() {
  const info = { id: 'restart', kind: 'deepseek-acp', status: 'idle' };
  const manager = { sessions: new Map([[info.id, { info, pty: {} }]]), getAllSessions: () => [info] };
  const bridge = require('../main/resume-candidates-service').createResumeCandidatesService({
    dataDir: process.cwd(), sessionManager: manager, autoEnabled: () => true, ipcMain: { handle() {} } });
  const error = await replay();
  bridge.noteTurnFailed(info.id, { at: Date.now(), message: error });
  bridge.beforeQuit();
  console.log(bridge.service.list()[0].autoAt);
}

async function run() {
  const { createResumeCandidatesService } = require('../main/resume-candidates-service');
  const { createAutoResumeScheduler } = require('../renderer/auto-resume-countdown');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-rate-'));
  const rows = new Map(), log = [], failures = [];
  let scheduler, bridge, timer;
  const started = Date.now();
  const record = (id, event) => {
    const item = { id, event, ms: Date.now() - started };
    log.push(item);
    console.log(JSON.stringify(item));
  };
  const open = () => {
    scheduler?.sync([]);
    const manager = Object.assign(new EventEmitter(), { sessions: rows,
      getAllSessions: () => [...rows.values()].map(x => x.info), isHostShellActive: () => false });
    scheduler = createAutoResumeScheduler({ run: async key => {
      try {
        const prep = bridge.service.prepare(key, { auto: true });
        if (!prep.ok) {
          assert.equal(prep.code, 'early');
          return prep;
        }
        const id = prep.sessionId;
        record(id, 'send');
        const job = submit(id, prep.text);
        bridge.service.settle(key, prep.token, { ok: true, auto: true });
        job.catch(e => failures.push(e));
        return { ok: true };
      } catch (e) { failures.push(e); return { ok: false }; }
    } });
    bridge = createResumeCandidatesService({ ipcMain: { handle() {} }, dataDir: dir, sessionManager: manager,
      onRateStop: (id, reason) => record(id, reason.includes('额度受限') ? 'quota-stop' : 'other-stop'),
      autoEnabled: () => true, sendToRenderer: (_, data) => scheduler.sync(data.cards) });
    scheduler.sync(bridge.service.list());
  };
  async function submit(id, prompt) {
    const entry = rows.get(id);
    entry.agentTurnActive = true;
    entry.agentTurnStartedAt = Date.now();
    const msg = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [__filename, '--cli', id, prompt], {
        cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
        env: { SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TEMP: dir, TMP: dir },
      });
      let text = '';
      child.stdout.setEncoding('utf8').on('data', b => { text += b; });
      child.once('error', reject);
      child.once('close', code => code ? reject(Error('fixture failed: ' + id)) : resolve(text.trim()));
    });
    entry.agentTurnActive = false;
    if (msg === '完成') {
      entry.agentTurnCompletedAt = Date.now();
      record(id, 'done');
      bridge.noteCompleted(id, entry.agentTurnCompletedAt);
    } else {
      record(id, 'failure');
      bridge.noteTurnFailed(id, { at: Date.now(), message: msg });
    }
  }
  const events = (id, event) => log.filter(x => x.id === id && x.event === event).map(x => x.ms);
  try {
    const seed = spawnSync(process.execPath, [__filename, '--seed', 'restart', '开始'], {
      cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TEMP: dir, TMP: dir },
    });
    assert.equal(seed.status, 0, '初始续跑服务进程应正常退出');
    const due = Number(seed.stdout.trim());
    assert.ok(due > Date.now());
    rows.set('restart', { info: { id: 'restart', kind: 'deepseek-acp', status: 'idle' }, pty: {} });
    open();
    bridge.service.scanPreviousHubs();
    record('restart', 'reopen');
    for (const [id, kind] of Object.entries({ twice: 'codeagent', groupA: 'codex', groupB: 'codex',
      cancel: 'claude', quota: 'codeagent', slow: 'codeagent', gateway: 'claude', probeQuota: 'codeagent' })) {
      rows.set(id, { info: { id, kind, status: 'idle' }, pty: {} });
      await submit(id, '开始');
    }
    const card = id => bridge.service.list().find(c => c.sessionId === id);
    assert.equal(card('quota'), undefined);
    assert.ok(bridge.service.cancelAuto(card('cancel').key).ok);
    await wait(2500);
    bridge.beforeQuit();
    open();
    record('cancel', 'reopen');
    assert.equal(card('restart').autoAt, due);
    assert.equal(card('cancel').autoAt, undefined);
    timer = setInterval(() => bridge.service.tick(), 60000);
    const finished = new Promise((resolve, reject) => {
      const check = () => {
        if (failures.length) return reject(failures[0]);
        if (log.filter(x => x.event === 'done').length === 6) return resolve();
        if (Date.now() - started > 360000) return reject(Error('deadline'));
        setTimeout(check, 1000);
      };
      check();
    });
    await finished;
    const sends = events('twice', 'send'), errors = events('twice', 'failure');
    assert.equal(sends.length, 2);
    assert.equal(errors.length, 2);
    assert.ok(sends[0] - errors[0] >= 59990 && sends[1] - errors[1] >= 119990);
    const [a, b] = ['groupA', 'groupB'].sort((x, y) => events(x, 'send')[0] - events(y, 'send')[0]);
    assert.ok(events(b, 'send')[0] >= events(a, 'done')[0] + 4990);
    assert.ok(events('slow', 'send')[0] - events('slow', 'failure')[0] >= 299990);
    assert.ok(events('gateway', 'send')[0] - events('gateway', 'failure')[0] >= 29990);
    for (const id of ['groupA', 'groupB', 'restart', 'slow', 'gateway']) assert.equal(events(id, 'send').length, 1);
    for (const id of ['cancel', 'quota']) assert.equal(events(id, 'send').length, 0);
    assert.equal(events('probeQuota', 'send').length, 1);
    assert.equal(events('probeQuota', 'quota-stop').length, 1);
    assert.equal(card('probeQuota').action, 'quota');
    assert.equal(card('probeQuota').autoAt, undefined);
    for (const id of ['twice', 'groupA', 'groupB', 'restart', 'slow', 'gateway']) assert.ok(fs.existsSync(path.join(dir, id + '-finished')));
    console.log(JSON.stringify({ ok: true, cases: 8, realClock: true, elapsedMs: Date.now() - started }));
  } finally {
    clearInterval(timer);
    scheduler?.sync([]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === '--seed') seedRestart().catch(() => { process.exitCode = 1; });
else if (process.argv[2] === '--cli') replay().then(text => console.log(text));
else run().catch(e => { console.error(e); process.exitCode = 1; });
