'use strict';
// 「功能使用的 Agent」里的「方式」下拉：隔离真实 Electron、鼠标键盘操作、模拟 CLI；不访问真实模型。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function main() {
  const out = path.resolve(process.env.FEATURE_MODE_OUTPUT || path.join(os.tmpdir(), 'feature-mode-shots'));
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-mode-gui-')), data = path.join(root, 'data'), personal = path.join(root, 'personal');
  fs.mkdirSync(personal); fs.mkdirSync(data);
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const result = { ok: false, checks: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port, windowMode: 'hidden', label: 'feature-mode', extraEnv: {
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      AI_HUB_CODEAGENT_COMMAND: path.resolve('tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async expr => { for (let i = 0; i < 150; i++) { const v = await c.eval(expr); if (v) return v; await sleep(200); } throw Error('等待失败：' + expr); };
    const click = async sel => {
      const xy = await wait(`(() => { const e=document.querySelector(${JSON.stringify(sel)}); if(!e||e.disabled) return null; const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2, hit=document.elementFromPoint(x,y); return r.width&&r.height&&(hit===e||e.contains(hit))?{x,y}:null; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    const key = async k => { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: { Home: 36, ArrowDown: 40, Enter: 13 }[k] }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k }); };
    const select = async (sel, value) => {
      const index = await c.eval(`Array.from(document.querySelector(${JSON.stringify(sel)}).options).findIndex(o=>o.value===${JSON.stringify(value)})`);
      assert.ok(index >= 0, value + ' 在选项里'); await click(sel); await key('Home');
      for (let i = 0; i < index; i++) await key('ArrowDown');
      await key('Enter');
    };
    const shot = async name => { await sleep(300); const file = path.join(out, `20261205-mode-${name}-1440x900.png`); fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); result.shots.push(file); };
    const modeOf = id => c.eval(`(async()=> (await require('electron').ipcRenderer.invoke('feature-agents:get')).features.find(f=>f.id===${JSON.stringify(id)}).mode.current)()`);
    await wait(`typeof window.__hubOpenConfigModal==='function' && !!window.__featureAgents && document.readyState==='complete'`);
    await c.eval('window.__hubOpenConfigModal()');
    await click('#cfg-tab-agents');
    await wait(`document.querySelectorAll('#cfg-feature-agents [data-fa-mode]').length>0`);
    const forum = '#cfg-feature-agents [data-fa-row="forum"] [data-fa-mode]';
    const opts = await c.eval(`Array.from(document.querySelector(${JSON.stringify(forum)}).options).map(o=>o.textContent)`);
    assert.deepEqual(opts, ['自动', '接口', '卡片', '一问一答']);
    assert.match(await c.eval(`document.querySelector(${JSON.stringify(forum)}).title`), /接口 → 一问一答 → 卡片/);
    result.checks.push('论坛行「方式」：自动 / 接口 / 卡片 / 一问一答，悬停看自动顺序 接口 → 一问一答 → 卡片');
    const layout = await c.eval(`(() => { const p=document.querySelector('#config-main-view'); return {h:p.clientHeight,sh:p.scrollHeight}; })()`);
    result.layout = layout;
    assert.ok(layout.sh <= layout.h + 2, '设置页一屏不滚动 ' + JSON.stringify(layout));
    result.checks.push('1440×900 一屏不滚动'); await shot('default');
    await select(forum, 'print');
    await wait(`document.querySelector(${JSON.stringify(forum)}).value==='print'`);
    assert.equal(await modeOf('forum'), 'print');
    assert.match(await c.eval(`document.querySelector('#cfg-feature-agents [data-fa-message]').textContent`), /已保存方式/);
    result.checks.push('鼠标键盘选「一问一答」后即时保存并显示回执'); await shot('print');
    await select(forum, '');
    await wait(`document.querySelector(${JSON.stringify(forum)}).value===''`);
    assert.equal(await modeOf('forum'), '');
    result.checks.push('选回「自动」清除手动档');
    await click('[data-fa-group="ppt"]');
    await wait(`!!document.querySelector('#cfg-feature-agents [data-fa-row="ppt"] [data-fa-mode]')`);
    const ppt = await c.eval(`Array.from(document.querySelector('#cfg-feature-agents [data-fa-row="ppt"] [data-fa-mode]').options).map(o=>o.textContent)`);
    assert.deepEqual(ppt, ['自动', '接口', '卡片', '终端']);
    result.checks.push('PPT 找页：接口即接口 + 工具，选项 接口 / 卡片 / 终端'); await shot('ppt');
    result.ok = true;
  } finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    console.log(JSON.stringify(result, null, 1));
  }
}
main().catch(e => { console.error(e.stack || e.message); process.exitCode = 1; });
