'use strict';
// 「CLI 已退出」失败提示改前改后对比（2026-11-27）：隔离数据目录、隐藏窗口、1440×900。
//   node tests/capture-fail-notice-cdp.js --out <目录> [--label before|after]
//   HUB_E2E_ENTRY=<旧版仓库目录> 跑改前。
// 流程：建 CodeAgent 会话（正常假 CLI）→ 把主进程真实会发的 cli-exited-to-shell 失败事件送进渲染进程（真实失败）
// → 再连发两次（看是否堆叠）→ 发起新一轮并收尾（看旧提示是否自动消失）→ 再失败一次后重启 Hub（看重启后是否残留）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const ENTRY = path.resolve(process.env.HUB_E2E_ENTRY || REPO);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const MESSAGE = 'CLI 已退出到系统终端，本轮没有完成；请重连会话后再发消息。';

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

async function run(out, label) {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fail-notice-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const evidence = { label, entry: ENTRY, shots: [], rendererErrors: [], states: {}, startedAt: new Date().toISOString() };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/cli-exit-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c, sid;
  const open = async () => {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'fail-notice-' + label, extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
  };
  const wait = async (expr, what, timeout = 30000) => {
    let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(250); }
    throw Error('Timeout ' + what + (last ? ': ' + last : ''));
  };
  const shot = async name => {
    await sleep(600);
    const image = Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    const file = path.join(out, `20261127-fail-notice-${label}-${name}.png`);
    fs.writeFileSync(file, image); evidence.shots.push(file);
  };
  // 用户能看到的所有跟这次失败有关的字：输入框状态行、细提示条、侧栏行、舞台头部、轻提示。
  const read = name => sleep(1500).then(() => c.eval(`(()=>{const sid=${JSON.stringify(sid)};const bar=document.querySelector('.floating-input-bar[data-session-id="'+sid+'"]')||document;
    const t=s=>[...document.querySelectorAll(s)].filter(e=>e.offsetParent!==null).map(e=>e.innerText.trim()).filter(Boolean);
    const hits=[...document.querySelectorAll('body *')].filter(e=>e.children.length===0&&e.offsetParent!==null&&/退出|失败|重连/.test(e.textContent||'')).map(e=>e.textContent.trim().slice(0,120));
    return {status:t('.composer-status').slice(0,3),notice:t('.composer-fail-detail'),toast:t('#hub-err-toast'),hits:[...new Set(hits)].slice(0,20)};})()`)
    ).then(v => { evidence.states[name] = v; return v; });
  const failEvent = at => c.eval(`require('electron').ipcRenderer.emit('turn-failed-event',{},{hubSessionId:${JSON.stringify(sid)},transcriptPath:null,failedAt:${at},meetingId:null,kind:'codeagent',signalSource:'cli-exited-to-shell',turnId:null,message:${JSON.stringify(MESSAGE)},occurrenceId:'cli-exit:${sid}:${at}'})`);
  try {
    await open();
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title: '示例：CLI 退出的会话' } })})`);
    if (!created?.id) throw Error('会话没建起来：' + JSON.stringify(created));
    sid = created.id;
    await c.eval(`selectSession(${JSON.stringify(sid)})`);
    await wait(`!!document.querySelector('.floating-input-bar[data-session-id="${sid}"] .floating-input-box')`, 'composer');
    await sleep(6000);
    await read('idle'); await shot('0-idle');
    // 1. 真实失败
    await failEvent(Date.now());
    await read('fail'); await shot('1-fail');
    // 2. 同一会话又连着失败两次
    await sleep(300); await failEvent(Date.now()); await sleep(300); await failEvent(Date.now());
    await read('fail-repeat'); await shot('2-fail-repeat');
    const press = sel => c.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.offsetParent!==null&&!x.hidden);if(!e)return false;e.click();return true})()`);
    if (await press('.composer-fail-toggle')) {
      await read('detail'); await shot('2b-detail');
      await press('.composer-fail-close');
      await read('dismissed'); await shot('2c-dismissed');
      await failEvent(Date.now());
      await read('fail-again-after-dismiss');
      // 用户点开会话 = 失败「看过」：侧栏退出「运行异常」，输入框提示和「重连」应仍在。
      await c.eval(`acknowledgeSessionFailureState(${JSON.stringify(sid)})`).catch(() => {});
      await read('after-acknowledge'); await shot('2d-after-acknowledge');
    }
    // 3. 新一轮开始并成功收尾
    const hook = ev => c.eval(`require('electron').ipcRenderer.emit('hook-event',{},{event:${JSON.stringify(ev)},sessionId:${JSON.stringify(sid)},eventAt:Date.now(),latestUserMessage:'继续',lastAssistantMessage:'好的，已完成。'})`);
    await hook('prompt'); await sleep(800); await read('new-turn-running'); await hook('stop'); await sleep(1500);
    await read('after-success'); await shot('3-after-success');
    // 4. 再失败一次，然后重启 Hub
    await failEvent(Date.now());
    await read('fail-before-restart');
    if (await press('.composer-status-action')) {
      await sleep(12000);
      await read('after-reconnect'); await shot('3b-after-reconnect');
      await failEvent(Date.now());
      await read('fail-before-restart-2');
    }
    await sleep(2500);
    try { c.ws.close(); } catch {}
    await gracefulQuit(hub); hub = null;
    await open();
    await c.eval(`selectSession(${JSON.stringify(sid)})`).catch(() => {});
    await sleep(8000);
    await read('after-restart'); await shot('4-after-restart');
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { evidence.quitError = e.message; });
    evidence.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, `20261127-fail-notice-${label}-evidence.json`), JSON.stringify(evidence, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  return evidence;
}

if (require.main === module) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const label = arg('--label') || (ENTRY === REPO ? 'after' : 'before');
  const out = arg('--out') || path.join(REPO, 'artifacts', 'fail-notice');
  run(out, label).then(e => console.log(JSON.stringify({ shots: e.shots, states: e.states, errors: e.rendererErrors.slice(0, 3) }, null, 1)))
    .catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
module.exports = { run };
