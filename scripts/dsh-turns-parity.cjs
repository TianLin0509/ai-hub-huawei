'use strict';
// 停止 / 恢复旧会话 / 排队 / 插话：原生 DSH 网页版（真浏览器）对候选卡片后端（DshCardSession.send，不含 Hub 界面）。
// node scripts/dsh-turns-parity.cjs <dsh lib/bin.js> <playwright 模块目录> <输出 json> [web|card|both] [case,...]
// 假模型只听回环地址；带 SLOW 的消息先吐半句，等测试放行（或连接被断开）。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const cp = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const [entryArg, playwrightPath, outFile, sideArg = 'both', caseArg, rounds = '1,2'] = process.argv.slice(2);
const entry = fs.realpathSync(entryArg);
const allCases = ['stop', 'resume', 'queue', 'stopqueue', 'steer'];
const CASES = caseArg ? caseArg.split(',') : allCases;
if (!['both', 'card', 'web'].includes(sideArg) || CASES.some(k => !allCases.includes(k)) ||
    new Set(CASES).size !== CASES.length || !['1', '2', '1,2'].includes(rounds)) throw Error('expected side, cases and rounds (1, 2 or 1,2)');

async function until(check, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}
async function must(check, label, ms) {
  if (!await until(check, ms)) throw new Error('timeout:' + label);
}

function mockModel() {
  const log = [], gates = new Map(), slowed = new Set(), t0 = Date.now();
  const marks = v => JSON.stringify(v ?? '').match(/MK_[A-Z0-9_]+?(?=_END)/g) || [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const b of req) raw += b;
    if (!req.url.includes('chat/completions')) return res.end('{"data":[]}');
    const j = JSON.parse(raw);
    const users = [], partials = [], replies = [];
    for (const m of j.messages) {
      const text = JSON.stringify(m.content ?? '');
      if (m.role === 'user') for (const k of marks(m.content)) { if (users.at(-1) !== k) users.push(k); }
      if (m.role === 'assistant') {
        partials.push(...(text.match(/PARTIAL_MK_[A-Z0-9_]+/g) || []));
        replies.push(...(text.match(/REPLY_MK_[A-Z0-9_]+/g) || []));
      }
    }
    const marker = users.at(-1) || 'NONE';
    const row = { n: log.length + 1, at: Date.now() - t0, tools: j.tools?.length || 0, users, historyPartials: partials, historyReplies: replies };
    log.push(row);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'test', model: 'mock-1',
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    const done = () => { write({}, 'stop'); res.end('data: [DONE]\n\n'); row.end = 'done'; row.endAt = Date.now() - t0; };
    if (row.tools && marker.includes('SLOW') && !slowed.has(marker)) {
      slowed.add(marker);
      row.slow = true;
      write({ role: 'assistant', content: 'PARTIAL_' + marker + ' ' });
      res.on('close', () => { if (!row.end) { row.end = 'aborted'; row.endAt = Date.now() - t0; } });
      gates.set(marker, () => { if (!res.destroyed && !row.end) done(); });
      return;
    }
    write({ role: 'assistant', content: 'REPLY_' + marker });
    done();
  });
  return {
    log, t0,
    async start() { await new Promise(r => server.listen(0, '127.0.0.1', r)); return 'http://127.0.0.1:' + server.address().port + '/v1'; },
    release(marker) { gates.get(marker)?.(); },
    asked: marker => log.some(r => r.users.at(-1) === marker),
    close() { server.close(); server.closeAllConnections(); },
  };
}

function isolated(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(k)));
  for (const k of ['HOME', 'USERPROFILE', 'TEMP', 'TMP']) env[k] = root;
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'DSH_HOME', 'CLAUDE_HUB_DATA_DIR', 'AI_HUB_CLI_TOOLS_DIR']) {
    env[k] = path.join(root, k);
    fs.mkdirSync(env[k]);
  }
  env.PARITY_TEST_KEY = 'mock';
  return env;
}
const providerConfig = baseURL => ({ api: 'openai-completions', baseURL, apiKeyEnv: 'PARITY_TEST_KEY',
  models: [{ id: 'mock-1', contextWindow: 128000, maxTokens: 4096 }] });

// ---------- 原生网页版 ----------
async function webDriver(root, baseURL) {
  const { chromium } = require(playwrightPath);
  const env = isolated(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify([
    ...['desktop-product-telemetry', 'product-analytics', 'session-title-llm'].map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { 'parity-test': providerConfig(baseURL) } } },
    { id: 'agent-default-model', config: { provider: 'parity-test', model: 'mock-1' } }]));
  let proc, browser, page;
  const killServer = () => {
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      const result = cp.spawnSync('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true });
      if (result.status !== 0) throw Error('web shutdown failed: ' + (result.error?.code || result.status));
    }
  };
  const close = async () => {
    try { await browser?.close(); } finally { browser = null; killServer(); proc = null; }
  };
  const body = () => page.locator('body').innerText();
  const open = async first => {
    const port = await new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    let raw = '';
    proc = cp.spawn(process.execPath, [entry, '--profile', 'web', '--no-open', '--port', String(port)], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', b => raw += b);
    const re = new RegExp('http://(?:127[.]0[.]0[.]1|localhost):' + port + '[^\\s]*');
    await must(() => re.test(raw) || proc.exitCode !== null, 'web-url', 90000);
    const url = raw.match(re)?.[0];
    if (!url) throw new Error('no web url');
    browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, env, args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    await page.route('**/*', r => new URL(r.request().url()).origin === new URL(url).origin ? r.continue() : r.abort());
    await page.goto(url, { timeout: 60000 });
    await sleep(2700);
    page.setDefaultTimeout(8000);
    if (first) {
      for (const text of ['Continue', 'Default workspace']) { await page.getByText(text, { exact: true }).last().click({ timeout: 60000 }); await sleep(700); }
      await page.keyboard.press('Escape');
    }
  };
  try { await open(true); } catch (err) {
    try { await close(); } catch (cleanup) { err.closeError = cleanup.message; }
    throw err;
  }
  const box = () => page.locator('[contenteditable=true]').last();
  return {
    cwd,
    async type(text, key = 'Enter') { await box().click(); await box().fill(text); await box().press(key); await sleep(500); },
    async stop() { await page.getByRole('button', { name: /^(Stop generating|Stop|Stop response)$/i }).last().click(); },
    settled: () => until(async () => !await page.getByRole('button', { name: /^Stop/i }).count()),
    async shows(text) { return (await body()).includes(text); },
    async queueUi() {
      const names = [];
      for (const name of ['Steer queued message', 'Edit queued message', 'Remove queued message', 'Resume queue']) {
        const n = await page.getByRole('button', { name, exact: true }).count();
        if (n) names.push(name + ' x' + n);
      }
      return names;
    },
    async steerQueued() { await page.getByRole('button', { name: 'Steer queued message', exact: true }).first().click(); await sleep(500); },
    async restart(oldMarker) {
      await close();
      await sleep(1500);
      await open(false);
      const inHistory = async () => (await body()).includes('REPLY_' + oldMarker);
      let how = 'auto';
      if (!await until(inHistory, 4000)) {
        how = 'sidebar-click';
        await page.getByText(new RegExp(oldMarker)).first().click();
        await must(inHistory, 'web-history');
      }
      return how;
    },
    async dump() { return (await body()).slice(0, 1500); },
    close,
  };
}

// ---------- 候选卡片后端 ----------
async function cardDriver(root, baseURL) {
  const env = isolated(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const model = { provider: 'hub-own-api', model: 'mock-1' };
  fs.writeFileSync(path.join(env.DSH_HOME, 'settings.yaml'), JSON.stringify({
    'agent-default-model': model, 'llm-pi-ai': { providers: { [model.provider]: providerConfig(baseURL) } } }));
  const { DshCardHost } = require('../core/dsh-card-host');
  const { DshCardSession } = require('../core/dsh-card-session');
  const modules = path.resolve(path.dirname(entry), '../../..');
  let host, session;
  const errors = [], events = [];
  const open = async resumeId => {
    const options = require('../core/acp-profiles').buildAcpOptions('deepseek-acp', {
      id: 'parity', cwd, dshCardAcp: true, dshCardScope: 'a'.repeat(24), dshCliRuntime: { entryPath: entry, modules },
    }, { companyCli: true, dshBackend: 'api', dshApiBaseUrl: baseURL, dshApiKey: 'mock', dshApiModel: model.model,
      acp: { nodePath: process.execPath, providers: { 'deepseek-acp': { entryPath: entry } } } }, env.CLAUDE_HUB_DATA_DIR, env);
    host = new DshCardHost({ scope: 'parity', index: 0, tag: 'parity' });
    host.setLaunch({ ...options.launch, cwd: options.home });
    session = new DshCardSession({ ...options, defaultMode: null, host, managedByChannel: true, ...(resumeId ? { resumeId } : {}) });
    session.on('action-error', m => errors.push(String(m)));
    for (const type of ['queue-held', 'queue-removed', 'queue-dispatch-failed']) session.on(type, () => events.push(type));
    await session.start();
  };
  const close = async () => {
    try { await session?.closeStrict({ cancelSettleMs: 5000 }); }
    finally {
      try { session?.kill(); }
      finally { host?.stop(); host = session = null; await sleep(500); }
    }
  };
  try { await open(); } catch (err) {
    try { await close(); } catch (cleanup) { err.closeError = cleanup.message; }
    throw err;
  }
  const transcript = () => JSON.stringify(session.readTranscript());
  return {
    cwd, errors, events,
    // 不等回执：DSH ACP 整段写完才回第一条更新，等回执会卡住“回合进行中”的操作。
    async type(text) {
      const sent = { text };
      session.send(text).then(r => sent.status = r.sendStatus, e => sent.error = e.message);
      await sleep(500);
      return sent;
    },
    stop: () => session.interrupt(),
    settled: () => until(() => !session.active),
    async shows(text) { return transcript().includes(text); },
    liveShows: text => [...session.items.values()].some(i => String(i.text || '').includes(text)),
    queued: () => (session.runtime.queued || []).map(q => ({ text: q.preview, status: q.status, reason: q.reason })),
    resumeQueued(text) {
      const record = session.runtime.queued.find(q => q.preview === text);
      return session.promptQueue.action(record.id, 'resume', session.runtime.epoch);
    },
    hasSteerApi: () => ['steer', 'sendSteer', 'updateQueue'].some(k => typeof session[k] === 'function'),
    async restart() {
      const id = session.threadId;
      await close();
      await open(id);
      return session.threadId === id ? 'same-session-id' : 'session-id-changed';
    },
    async dump() { return JSON.stringify({ runtime: session.runtime.connection, errors }).slice(0, 1500); },
    close,
  };
}

// ---------- 场景 ----------
const M = (name, round) => `MK_${name}_R${round}`;
const msg = marker => marker + '_END';
const firstAsk = (model, marker) => model.log.find(r => r.users.at(-1) === marker);

async function run(side, name, round, driver, model, out) {
  const web = side === 'web';
  if (name === 'stop') {
    const a = M('A_SLOW', round), b = M('B', round);
    await driver.type(msg(a));
    await must(() => model.asked(a), 'first-request');
    await sleep(1500);
    out.partialVisibleWhileRunning = web ? await driver.shows('PARTIAL_' + a) : driver.liveShows('PARTIAL_' + a);
    const at = Date.now() - model.t0;
    await driver.stop();
    await must(() => firstAsk(model, a).end, 'abort');
    out.firstRequestEnd = firstAsk(model, a).end;
    out.stopToDisconnectMs = firstAsk(model, a).endAt - at;
    out.settled = await driver.settled();
    await sleep(1000);
    out.partialKeptAfterStop = await driver.shows('PARTIAL_' + a);
    await driver.type(msg(b));
    await must(() => model.asked(b), 'after-stop-request');
    await must(() => driver.shows('REPLY_' + b), 'after-stop-reply');
    out.nextRequestHasStoppedPrompt = firstAsk(model, b).users.includes(a);
    out.nextRequestHasPartial = firstAsk(model, b).historyPartials.includes('PARTIAL_' + a);
  } else if (name === 'resume') {
    const a = M('A', round), b = M('B', round);
    await driver.type(msg(a));
    await must(() => driver.shows('REPLY_' + a), 'first-reply');
    await sleep(1500);
    const before = model.log.length;
    out.resume = await driver.restart(a);
    await sleep(1000);
    out.requestsDuringResume = model.log.length - before;
    out.oldPromptShown = await driver.shows(msg(a));
    out.oldReplyShown = await driver.shows('REPLY_' + a);
    await driver.type(msg(b));
    await must(() => driver.shows('REPLY_' + b), 'resumed-reply');
    out.resumedRequestHasOldPrompt = firstAsk(model, b).users.includes(a);
    out.resumedRequestHasOldReply = firstAsk(model, b).historyReplies.includes('REPLY_' + a);
  } else if (name === 'queue' || name === 'stopqueue') {
    const a = M('A_SLOW', round), b = M('B', round), c = M('C', round);
    await driver.type(msg(a));
    await must(() => model.asked(a), 'first-request');
    const sent = [await driver.type(msg(b)), await driver.type(msg(c))];
    await sleep(1500);
    out.requestsWhileBusy = model.log.filter(r => r.tools).length;
    out.queueState = web ? await driver.queueUi() : driver.queued();
    if (!web) out.sendReceipts = sent.map(s => s.status || s.error || 'pending');
    if (name === 'queue') {
      model.release(a);
    } else {
      await driver.stop();
      await must(() => firstAsk(model, a).end, 'abort');
      out.firstRequestEnd = firstAsk(model, a).end;
      await sleep(5000);
      out.autoRanAfterStop = [b, c].filter(m => model.asked(m));
      if (!web) out.queueAfterStop = driver.queued();
      else out.queueAfterStop = await driver.queueUi();
      if (!model.asked(b) && !web) {
        out.manualResume = '逐条确认';
        driver.resumeQueued(msg(b));
        await must(() => model.asked(b), 'resume-b');
        await sleep(2500);
        out.secondNeedsOwnConfirm = !model.asked(c);
        if (!model.asked(c)) driver.resumeQueued(msg(c));
      }
    }
    await must(() => model.asked(c), 'queued-c');
    await must(() => driver.shows('REPLY_' + c), 'queued-c-reply');
    out.order = model.log.filter(r => r.tools).map(r => r.users.at(-1));
  } else {
    // steer：回合进行中插话。web 测两种手势（Ctrl+Enter、排队条目上的插话按钮）；卡片只有 send。
    const variants = web ? ['ctrlEnter', 'queuedButton'] : ['send'];
    if (!web) out.hasSteerApi = driver.hasSteerApi();
    out.variants = [];
    for (const variant of variants) {
      const tag = variant === 'queuedButton' ? '2' : '';
      const a = M('A' + tag + '_SLOW', round), s = M('S' + tag, round);
      const v = { variant };
      out.variants.push(v);
      await driver.type(msg(a));
      await must(() => model.asked(a), 'first-request');
      if (variant === 'ctrlEnter') await driver.type(msg(s), 'Control+Enter');
      else if (variant === 'queuedButton') { await driver.type(msg(s)); await driver.steerQueued(); }
      else { const sent = await driver.type(msg(s)); v.receipt = sent.status || sent.error || 'pending'; }
      await sleep(2500);
      v.sentBeforeRelease = model.asked(s);
      v.firstRequestEndBeforeRelease = firstAsk(model, a).end || 'still-running';
      v.queueState = web ? await driver.queueUi() : driver.queued();
      model.release(a);
      await must(() => model.asked(s), 'steer-request');
      await must(() => driver.shows('REPLY_' + s), 'steer-reply');
      const row = firstAsk(model, s);
      v.steerRequest = { n: row.n, users: row.users, hasFirstAnswerText: row.historyPartials.includes('PARTIAL_' + a) };
      await driver.settled();
      await sleep(800);
    }
  }
}

(async () => {
  const temp = fs.realpathSync(os.tmpdir());
  const report = { dsh: require(path.resolve(entry, '../../package.json')).version, startedAt: new Date().toISOString(), runs: [] };
  const sides = sideArg === 'both' ? ['web', 'card'] : [sideArg];
  fs.writeFileSync(outFile, JSON.stringify(report), { flag: 'wx' });
  for (const round of rounds.split(',').map(Number)) {
    for (const name of CASES) {
      for (const side of round % 2 ? sides : [...sides].reverse()) {
        const root = fs.mkdtempSync(path.join(temp, 'dsh-turns-'));
        const model = mockModel();
        const out = {};
        const item = { side, case: name, round, out };
        let driver;
        try {
          const baseURL = await model.start();
          driver = await (side === 'web' ? webDriver : cardDriver)(root, baseURL);
          await run(side, name, round, driver, model, out);
          item.ok = true; // 流程结束，实际表现须核对 out 及 modelRequests
        } catch (error) {
          item.ok = false;
          if (error.closeError) item.closeError = error.closeError;
          item.error = String(error.message).split('\n').slice(0, 3).join(' | ');
          try { item.screen = await driver?.dump(); } catch {}
        } finally {
          if (driver?.errors?.length) item.actionErrors = driver.errors;
          if (driver?.events?.length) item.queueEvents = driver.events;
          try { await driver?.close(); } catch (error) { item.closeError = error.message; }
          item.modelRequests = model.log;
          model.close();
          await sleep(800);
          if (path.dirname(root) === temp && path.basename(root).startsWith('dsh-turns-')) {
            try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); }
            catch (error) { item.cleanupError = error.code; }
          }
        }
        report.runs.push(item);
        fs.writeFileSync(outFile, JSON.stringify(report, null, 1));
        console.log(side, name, round, item.ok ? 'ok' : item.error, JSON.stringify(out));
      }
    }
  }
  process.exit(report.runs.every(r => r.ok && !r.closeError && !r.cleanupError) ? 0 : 1);
})();
