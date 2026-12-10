'use strict';
// 没有 CodeAgent 权限时状态行就地「改用免费模型」（2026-12-11 计划外第 1 项）截图：隔离数据目录、隐藏窗口、1440×900。
//   node tests/capture-noaccess-free-model-cdp.js --out <目录>
// 流程：建 CodeAgent 会话（假 CLI）→ 把主进程读屏认出无权限后真实会发的 turn-failed-event（codeagent-screen-error）送进渲染进程
// → 截状态行（一句人话 +「改用免费模型」）→ 打开详情（原话与申请说明）→ 模拟免费线接不上，点按钮（失败原因行 + 按钮可重试）
// → 模拟已有免费 key，点按钮（打开新建会话并选好免费模型）。免费线的 IPC 用桩，不碰真实 w3、不领 key、不装组件。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const ENTRY = path.resolve(process.env.HUB_E2E_ENTRY || REPO); // 改前对比：HUB_E2E_ENTRY=<旧版仓库目录>
const LABEL = ENTRY === REPO ? 'after' : 'before';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

async function run(out) {
  fs.mkdirSync(out, { recursive: true });
  const se = require(path.join(ENTRY, 'core/codeagent-screen-error'));
  const [found] = se.findScreenErrors(['  ✗ SessionRequestError', '  当前账号未开通模型权限，请申请开通 CodeAgent CLI 模型访问权限。', '']);
  const MESSAGE = se.describeScreenError(found, { free: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-noaccess-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const evidence = { message: MESSAGE, shots: [], rendererErrors: [], states: {}, startedAt: new Date().toISOString() };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/cli-exit-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  let hub, c, sid;
  const wait = async (expr, what, timeout = 30000) => {
    let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(250); }
    throw Error('Timeout ' + what + (last ? ': ' + last : ''));
  };
  const shot = async name => {
    await sleep(600);
    const image = Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    const file = path.join(out, `20261211-plus5-1-noperm-free-model-${LABEL}-${name}.png`);
    fs.writeFileSync(file, image); evidence.shots.push(file);
  };
  const read = name => sleep(1200).then(() => c.eval(`(()=>{const t=s=>[...document.querySelectorAll(s)].filter(e=>e.offsetParent!==null).map(e=>e.innerText.trim()).filter(Boolean);
    const b=document.querySelector('.composer-fail-free');
    return {status:t('.composer-status').slice(0,3),freeBtn:b&&!b.hidden&&b.offsetParent!==null?{text:b.textContent,disabled:b.disabled}:null,failLine:t('.composer-status > .hub-free-model-fail'),
      detail:t('.composer-fail-detail'),launch:t('#new-session-modal .session-model-card[aria-checked="true"]').slice(0,2),toast:t('.toast, #toast-container').slice(0,3)};})()`))
    .then(v => { evidence.states[name] = v; return v; });
  const stub = mode => c.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(!ipc.__origInvoke)ipc.__origInvoke=ipc.invoke.bind(ipc);
    const mode=${JSON.stringify(mode)};
    ipc.invoke=async(ch,...a)=>{
      if(ch==='api-gateway:get'){await new Promise(r=>setTimeout(r,900));return {gateway:{keySet:true,enabled:true,model:'glm-5-free'}};}
      if(ch==='company-api:save'){await new Promise(r=>setTimeout(r,900));return mode==='fail'?{ok:false,error:'免费模型网关这会儿连不上（模拟）'}:{ok:true};}
      if(ch==='cli-tools:state')return {available:true,installed:{claude:true}};
      return ipc.__origInvoke(ch,...a);};return true;})()`);
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'noaccess-free', extraEnv });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') evidence.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function"', 'renderer ready');
    await sleep(1500);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title: '示例：没有 CodeAgent 权限' } })})`);
    if (!created?.id) throw Error('会话没建起来：' + JSON.stringify(created));
    sid = created.id;
    await c.eval(`selectSession(${JSON.stringify(sid)})`);
    await wait(`!!document.querySelector('.floating-input-bar[data-session-id="${sid}"] .floating-input-box')`, 'composer');
    await sleep(5000);
    await read('0-idle');
    const at = Date.now();
    await c.eval(`require('electron').ipcRenderer.emit('turn-failed-event',{},{hubSessionId:${JSON.stringify(sid)},transcriptPath:null,failedAt:${at},meetingId:null,kind:'codeagent',signalSource:'codeagent-screen-error',turnId:null,message:${JSON.stringify(MESSAGE)},trustedRepoRequired:false,occurrenceId:'codeagent-screen-error:${sid}:${at}'})`);
    await read('1-noaccess'); await shot('1-noaccess');
    const press = sel => c.eval(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.offsetParent!==null&&!x.hidden);if(!e)return false;e.click();return true})()`);
    if (await press('.composer-fail-toggle')) { await read('2-detail'); await shot('2-detail'); await press('.composer-fail-toggle'); }
    await stub('fail');
    await press('.composer-fail-free');
    await sleep(300); await read('3a-busy'); await shot('3a-busy');
    await sleep(2500); await read('3b-fail'); await shot('3b-fail');
    await stub('ok');
    await press('.composer-fail-free');
    await sleep(6000); await read('4-ok'); await shot('4-ok');
  } finally {
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { evidence.quitError = e.message; });
    evidence.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261211-plus5-1-noperm-free-model-' + LABEL + '-evidence.json'), JSON.stringify(evidence, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  return evidence;
}

if (require.main === module) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const out = arg('--out') || path.join(REPO, 'artifacts', 'noaccess-free-model');
  run(out).then(e => console.log(JSON.stringify({ shots: e.shots, states: e.states, errors: e.rendererErrors.slice(0, 3) }, null, 1)))
    .catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
module.exports = { run };
