'use strict';
// 真实设置页，临时用户目录，隐藏窗口，不创建模型请求。--baseline 只抓改动前同页。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-context-'));
  const dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  fs.mkdirSync(work);
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'agent-context', windowMode: 'hidden',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'c'), CODEX_HOME: path.join(root, 'x'),
        HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', ...Object.fromEntries(Object.keys(process.env)
          .filter(k => /API_KEY|^ANTHROPIC_|^OPENAI_|^DEEPSEEK_|_AUTH_TOKEN$/i.test(k)).map(k => [k, ''])) } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 30000 });
    const until = async expr => {
      for (let i = 0; i < 150; i++) { if (await c.eval(expr).catch(() => false)) return; await wait(200); }
      throw new Error('Timed out: ' + expr);
    };
    await until('document.readyState==="complete" && typeof selectSession==="function"');
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const el = s => 'document.querySelector(' + JSON.stringify(s) + ')';
    async function click(s) {
      await until(el(s) + '?.getClientRects().length');
      await c.eval(el(s) + '.scrollIntoView({block:"nearest"})');
      await wait(120);
      const pos = await c.eval('(()=>{const r=' + el(s) + '.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { ...pos, type, button: 'left', clickCount: 1 });
    }
    async function shot(name) {
      await wait(350);
      const dir = process.argv.find(a => a.startsWith('--shots='))?.slice(8);
      const stats = await c.eval('(()=>{const v=document.querySelector("#config-main-view");return [v.clientWidth,v.clientHeight,v.scrollHeight,v.innerText.length]})()');
      console.log(name, 'width,height,scrollHeight,chars', stats);
      if (dir) fs.writeFileSync(path.join(dir, '20261226-context-' + name + '.png'), Buffer.from((await c.send('Page.captureScreenshot')).data,'base64'));
    }
    const open = async () => {
      await click('#btn-options');
      await click('[data-cfg-section="models"]');
      await until('!document.getElementById("config-save").disabled && document.getElementById("cfg-model-unavailable-policy").getClientRects().length');
    };
    await wait(700);
    await open();
    if (process.argv.includes('--baseline')) return await shot('before');
    await shot('after');
    const panel = '#cfg-context-windows';
    if (!await c.eval(el(panel) + '.open')) await click(panel + ' summary');
    await shot('open');
    const field = k => '#cfg-window-' + k;
    const preset = (k, n) => click('[data-window-kind="' + k + '"] [data-window-size="' + n + '"]');
    const type = async (k, text) => {
      await click(field(k));
      await c.eval(el(field(k)) + '.select()');
      await c.send('Input.insertText', { text });
    };
    const stored = () => c.eval('require("electron").ipcRenderer.invoke("get-hub-config-raw").then(x=>x.agentContextWindows)');
    assert.deepEqual(await stored(), {});
    for (const bad of [-1, 31999, '2.5M', 'not-a-size']) {
      const rejected = await c.eval('require("electron").ipcRenderer.invoke("save-hub-config",{agentContextWindows:{codex:400000,claude:' + JSON.stringify(bad) + '}})');
      assert.equal(rejected.success, false);
      assert.match(rejected.message, /32K/);
    }
    assert.deepEqual(await stored(), {});
    await preset('claude', '200K');
    assert.equal(await c.eval(el(field('claude')) + '.value'), '200K');
    await type('claude', '1M');
    await type('codex', '512K');
    await preset('dsh', '400K');
    await preset('pi', '1M');
    await type('pi', '2.5M');
    await click('#config-save');
    await until(el(field('pi')) + '.getAttribute("aria-invalid")==="true"');
    assert.deepEqual(await stored(), {});
    await shot('invalid');
    await c.eval('window.__hubI18n.i18n.setLanguage("en")');
    await until(el(panel + ' summary') + '.innerText.includes("Context window")');
    await shot('english');
    const translated = await c.eval(el('#config-main-view') + '.innerText + Array.from(' + el(panel) + '.querySelectorAll("input"),x=>x.placeholder).join("")');
    assert.doesNotMatch(translated, /[\u3400-\u9fff]/u);
    await c.eval('window.__hubI18n.i18n.setLanguage("zh-CN")');
    await preset('pi', '1M');
    await click('#config-save');
    await until('document.getElementById("config-modal").dataset.cfgDirty==="false"');
    const expected = { claude:1000000, codex:512000, dsh:400000, pi:1000000 };
    assert.deepEqual(await stored(), expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir,'config.json'),'utf8')).runtime.agentContextWindows, expected);
    await click('#config-close');
    await open();
    if (!await c.eval(el(panel) + '.open')) await click(panel + ' summary');
    for (const [k, val] of Object.entries({ claude:'1M', codex:'512K', dsh:'400K', pi:'1M' })) {
      assert.equal(await c.eval(el(field(k)) + '.value'), val);
      await preset(k, '');
    }
    await click('#config-save');
    await until('document.getElementById("config-modal").dataset.cfgDirty==="false"');
    assert.deepEqual(await stored(), {});
    await shot('reset');
    console.log('PASS: presets, custom, invalid, save, reopen, reset');
  } finally {
    c?.close();
    if (hub) await gracefulQuit(hub);
    fs.rmSync(root, { recursive:true, force:true, maxRetries:3 });
  }
}
check().catch(e => { console.error(e); process.exitCode = 1; });
