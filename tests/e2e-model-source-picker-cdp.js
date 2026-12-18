'use strict';
// 真实窗口与工作区控制器。本人目录、对话和源配置用桩，覆盖账号和模型选择，不安装、不登录、不开真实会话。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
async function wait(fn, label) {
  for (const end = Date.now() + 45000; Date.now() < end; await sleep(150)) if (await fn()) return;
  throw Error('Timeout: ' + label);
}
function installFixture() {
  const ipc = require('electron').ipcRenderer, invoke = ipc.invoke.bind(ipc);
  const test = window.sourceFixture = { model: 'deepseek-v4.1-flash-1017', mode: 'login', present: false, calls: [], saved: 0 };
  ipc.invoke = async (name, ...args) => {
    if (name === 'company-proxy:personal-models') {
      if (args.length) throw Error('unexpected catalog arguments');
      return test.mode ? { ok: false, code: test.mode } : { ok: true, models: ['GLM-5.2-WX', test.model] };
    }
    if (name === 'codeagent-pool:list') return { ok: true, personal: { present: test.present }, accounts: [] };
    if (name === 'company-api:save') { test.saved++; return { ok: false }; }
    if (name === 'company-proxy:verify-model') { test.calls.push(args[0]); return { ok: test.calls.length > 1, code: 'chat' }; }
    if (name === 'company-api:get') {
      const result = await invoke(name, ...args);
      for (const p of Object.values(result.providers)) p.companyModels = [{ id: 'GLM-5.2-WX' }, { id: test.model }];
      result.proxy = { state: 'running', accounts: [] };
      return result;
    }
    return invoke(name, ...args);
  };
}
async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-ui-'));
  let hub;
  try {
    const work = path.join(root, 'work');
    fs.mkdirSync(work); fs.writeFileSync(path.join(work, '.aiwork-root'), '');
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'hidden',
      label: 'sources', extraEnv: { AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures/codeagent-pool-fake/codeagent.cmd'),
        AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
        AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    const cdp = await connectFirstPage(hub);
    const ev = expr => cdp.eval(expr);
    const click = async selector => {
      const el = 'document.querySelector(' + JSON.stringify(selector) + ')';
      await wait(() => ev('!!' + el + ' && !' + el + '.disabled'), selector);
      await ev(el + '.click()');
    };
    const ms = (action, value) => click('[data-ms="' + action + '"]' + (value ? '[data-value="' + value + '"]' : ''));
    const note = text => wait(() => ev("document.querySelector('.ms-picker')?.innerText.includes(" + JSON.stringify(text) + ')'), text);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => ev('!!window.__hubTokenOpen && !!window.WorkspaceController'), 'renderer');
    await ev('(' + installFixture.toString() + ')()');
    await click('#btn-rail-accounts'); await click('[data-tk=sources]');
    await note('还未登录');
    assert.equal(await ev("document.querySelector('[data-ms-signin-slot]')?.hidden && document.getElementById('cfg-personal-signin-clear')?.hidden"), true);
    await ev('sourceFixture.present=true'); await ms('refresh'); await note('登录已过期');
    await ev("sourceFixture.mode='empty'"); await ms('refresh'); await note('没有返回模型');
    assert.equal(await ev("!!document.querySelector('[data-ms-signin-slot]')"), false);
    await ev("sourceFixture.mode=''"); await ms('refresh'); await note('待验证');
    await ms('pick', '1'); await ms('cancel');
    assert.equal(await ev('sourceFixture.calls.length'), 0);
    await ms('pick', '1'); await ms('confirm'); await note('未通过');
    for (const kind of ['claude', 'codex', 'deepseek-acp']) {
      if (kind !== 'claude') {
        await click('#new-session-menu .ms-link:not([hidden])');
        await note('待验证'); await ms('kind', kind);
      }
      await ms('pick', '1'); await ms('confirm'); await note('对话通过，可选用');
      await ms('pick', '1');
      await wait(() => ev("!document.querySelector('.ms-picker')"), 'selected');
      const result = await ev(`(()=>{
        const account=document.getElementById('new-session-company-account');
        account.value='auto'; account.dispatchEvent(new Event('change',{bubbles:true}));
        const w=window.WorkspaceController, s=w.launchSnapshot(), opts=w.tuningOpts();
        return [s.kind,account.disabled,s.companyPick?.once,opts.companyRoute,opts.companyProxyPick,opts.model===sourceFixture.model];
      })()`);
      assert.deepEqual(result, [kind, true, true, 'proxy', 'personal', true]);
      await click('.ms-link:not([hidden]):last-of-type');
      assert.equal(await ev('!!WorkspaceController.launchSnapshot().companyPick?.once'), false);
    }
    assert.equal(await ev('sourceFixture.saved'), 0);
    assert.deepEqual(await ev('sourceFixture.calls.map(r=>r.kind)'), ['claude','claude','codex','deepseek-acp']);
    console.log('PASS model sources: 5 states, 3 launch routes, restore and account lock');
  } finally {
    if (hub) await gracefulQuit(hub);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (require.main === module) run().catch(e => { console.error(e); process.exitCode = 1; });
