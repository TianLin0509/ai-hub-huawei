'use strict';
// 无历史目录、无账号初次启动。从侧栏进入、设置切换再启动。只为外部目录注入离线和未登录两种应答。
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { railClick } = require('./helpers/rail-nav');
const { openSettingsAt } = require('./helpers/settings-navigator');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const repo = path.resolve(__dirname, '..');
const report = { stage: 'prepare', visits: [] };
async function getPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function visit(dataDir, home, port, modern) {
  const result = { modern };
  report.visits.push(result);
  const env = { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
    CLAUDE_HUB_HOME_DIR: home, AI_HUB_WORKSPACE_ROOT: path.join(home, 'work'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(home, 'scan'), AI_HUB_CODEAGENT_SERVE: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_HUB_SKILL_PLAZA_CLOUD: '1', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0',
    CLAUDE_HUB_FORUM_TIMER: '0', AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'offline', name: '离线验证',
      manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) };
  const hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port, windowMode: 'hidden',
    label: 'skill-first-open', extraEnv: env, extraArgs: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
  let c;
  try {
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 35000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    async function until(expr, timeout = 22000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const ready = await c.eval(expr);
        if (ready) return ready;
        await sleep(120);
      }
      throw Error('timeout');
    }
    async function click(selector) {
      const s = JSON.stringify(selector);
      result.button = selector;
      const pos = await until("(()=>{const el=document.querySelector(" + s + ");if(!el?.offsetWidth||el.disabled)return null;" +
        "el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;" +
        "return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()");
      for (const type of ['mousePressed','mouseReleased'])
        await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...pos });
      await sleep(145);
      delete result.button;
    }
    report.stage = 'offline';
    await until("!!document.getElementById('btn-skill-plaza') && typeof window.__skillPlazaShow==='function'");
    await sleep(1100);
    const active = await c.eval("(()=>{const ipc=require('electron').ipcRenderer,f=ipc.invoke;window.__sample={fail:true,official:0,inner:0};" +
      "const send=function(k,...args){const source=args[0]?.source;if(k==='skill-plaza:catalog'&&['official','inner'].includes(source)){" +
      "const s=window.__sample;s[source]++;return Promise.resolve(s.fail?{ok:false,error:'网络不可用'}:{ok:false,error:'需要登录',needsLogin:true})}" +
      "return f.call(ipc,k,...args)};ipc.invoke=send;return ipc.invoke===send})()");
    assert.equal(active, true);
    report.stage = 'sidebar';
    const start = Date.now();
    await railClick(c, click, 'btn-skill-plaza');
    await until("!!document.querySelector('#skill-plaza-page .spz-card')?.offsetWidth");
    result.visibleMs = Date.now() - start;
    report.stage = 'empty';
    const modernNow = () => c.eval("document.querySelector('#skill-plaza-page').classList.contains('spz-market')");
    result.current = await modernNow();
    assert.equal(result.current, modern);
    result.initial = await c.eval("(()=>{const p=document.querySelector('#skill-plaza-page');return {cards:p.querySelectorAll('.spz-card').length,over:p.scrollWidth>p.clientWidth,choice:p.querySelector('.spz-tools')?.offsetWidth>0}})()");
    assert(result.initial.cards > 0 && !result.initial.over && result.initial.choice === modern);
    report.stage = 'retry';
    const retry = '.spz-bar [data-spz=rescan]';
    await until("!!document.querySelector('.spz-bar [data-spz=rescan]')?.offsetWidth");
    assert(await c.eval("document.querySelector('.spz-bar').innerText.includes('重试') && window.__sample.official>=1 && window.__sample.inner>=1"));
    if (!modern) assert(await c.eval("!!document.querySelector('.spz-bar [data-spz=pack]')?.offsetWidth"));
    await c.eval("window.__sample.fail=false");
    await click(retry);
    report.stage = 'login';
    await until("!!document.querySelector('.spz-bar [data-spz=w3-login]')?.offsetWidth");
    if (!modern) {
      result.packTogether = await c.eval("!!document.querySelector('.spz-bar [data-spz=pack]')?.offsetWidth && document.querySelector('.spz-bar').scrollWidth <= document.querySelector('.spz-bar').clientWidth");
      assert(result.packTogether);
    }
    result.retried = await c.eval('window.__sample.official>=2 && window.__sample.inner>=2');
    assert(result.retried);
    report.stage = 'query';
    await click('.spz-search');
    await c.send('Input.insertText', { text: '会议纪要技能' });
    await until("!!document.querySelector('.spz-card')?.innerText.includes('纪要')");
    result.offline = true;
    report.stage = 'settings';
    await openSettingsAt(c, click, 'display');
    assert.equal(await c.eval("document.getElementById('cfg-skill-market').checked"), modern);
    await click('#cfg-skill-market');
    result.choice = await c.eval("localStorage.getItem('hubSkillMarket')");
    assert.equal(result.choice, modern ? 'legacy' : 'new');
    await click('#config-close');
    await until("!document.querySelector('#config-modal')?.offsetWidth");
    report.stage = 'return';
    assert.equal(await modernNow(), !modern);
    await until("!!document.querySelector('#skill-plaza-page .spz-card')?.offsetWidth");
    result.preserved = await c.eval("document.querySelector('.spz-search').value==='会议纪要技能' && document.querySelector('.spz-card').innerText.includes('纪要')");
    assert(result.preserved);
  } catch (err) {
    if (c) result.state = await c.eval("(()=>{const p=document.querySelector('#skill-plaza-page'),e=document.querySelector('.spz-bar');return {open:!!p?.offsetWidth," +
      "cards:p?.querySelectorAll('.spz-card').length,settings:!!document.querySelector('#config-modal')?.offsetWidth,bar:!!e?.offsetWidth," +
      "actions:[...e?.querySelectorAll('button')||[]].map(b=>b.dataset.spz),calls:window.__sample}})()");
    throw err;
  } finally {
    try { if (c) await c.close(); } finally { await gracefulQuit(hub); }
  }
}
async function run() {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'hub-skill-empty-'));
  const dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  try {
    for (const d of [dataDir, home, path.join(home, 'work'), path.join(home, 'scan')]) fs.mkdirSync(d, { recursive: true });
    assert(!fs.existsSync(path.join(home, '.cac')));
    await visit(dataDir, home, await getPort(), true);
    await visit(dataDir, home, await getPort(), false);
    report.stage = 'done';
  } finally {
    assert(fs.realpathSync(root) === root && path.dirname(root) === temp && path.basename(root).startsWith('hub-skill-empty-'));
    fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 350 });
    report.cleaned = !fs.existsSync(root);
  }
}
run().catch(err => {
  report.problem = err.code || err.name;
  report.at = String(err.stack).match(/skill-first-open\.js:(\d+)/)?.[1];
  process.exitCode = 1;
}).finally(() => console.log(JSON.stringify(report)));
