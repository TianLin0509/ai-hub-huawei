'use strict';
// 用独立数据目录和真实窗口验证统一搜索。可传截图目录。
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-top-search-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), label: 'top-search', windowMode: 'hidden',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const until = async expr => {
      for (let i = 0; i < 50; i++) { if (await c.eval(expr)) return; await wait(200); }
      await shot('error');
      console.error(await c.eval(`({ active:document.activeElement.id, drop:document.querySelector('#unisearch-drop')?.innerText.slice(0,100), scope:window.__hubE2E?.globalSessionSearch?.state().activeScope })`));
      throw new Error('等待超时 ' + expr);
    };
    const shot = async name => {
      if (!process.argv[2] || process.argv[2].startsWith('--')) return;
      await wait(300);
      fs.writeFileSync(path.join(process.argv[2], '20261221-top-search-' + name + '-codex.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    };
    const key = async (key, modifiers, vk) => {
      for (const type of ['rawKeyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, modifiers, windowsVirtualKeyCode: vk });
    };
    await until('!!window.__unifiedSearch');
    await wait(1800);
    const before = await c.eval(`({ sidebar: !!document.querySelector('#btn-global-search')?.getClientRects().length, top: !!document.querySelector('#unisearch-input')?.getClientRects().length, title: document.title })`);
    console.log(before);
    await shot(before.sidebar ? 'before' : 'after');
    assert.equal(before.top, true);
    assert.equal(before.sidebar, false);
    await key('k', 2, 75);
    await until("document.activeElement.id === 'unisearch-input'");
    const click = async selector => {
      const q = JSON.stringify(selector);
      await until(`!!document.querySelector(${q})?.getClientRects().length`);
      await wait(300);
      const point = await c.eval(`(() => { const r = document.querySelector(${q}).getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2 }; })()`);
      const target = await c.eval(`document.elementFromPoint(${point.x},${point.y})?.closest(${q}) != null`);
      console.log('click', selector, point, target);
      assert.ok(target, '被遮挡 ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    };
    const escape = () => key('Escape', 0, 27);
    const focused = "document.activeElement.id === 'unisearch-input' && !document.getElementById('unisearch-drop').hidden";
    await escape();
    if (process.argv.includes('--badge')) {
      await key('k', 2, 75);
      await until(focused);
      await c.send('Input.insertText', { text: '年度徽章' });
      await until("document.querySelector('#unisearch-drop .us-hit-t')?.textContent.includes('年度徽章')");
      await shot('badge');
      await click('#unisearch-drop [data-us="hit"]');
      await until(`[...document.querySelectorAll('[data-ca="annual-badges"], .of-gate[data-feature="assistant"] [data-of-gate="on"], [data-of-id="assistant"]')].some(el => el.getClientRects().length && (el.matches('.hub-search-flash') || el.closest('.hub-search-flash') || el.querySelector('.hub-search-flash')))`);
      console.log('PASS badge jump', await c.eval("document.querySelector('.hub-search-flash')?.outerHTML.slice(0,100)"));
      await shot('badge-jump');
      return;
    }
    await key('F', 10, 70);
    await until(focused);
    await escape();
    await click('#unisearch-input');
    await until(focused);
    await c.send('Input.insertText', { text: '快捷键' });
    await until("document.querySelector('#unisearch-drop .us-hit-t')?.textContent.includes('快捷键')");
    await shot('dropdown');
    await click('#unisearch-drop [data-us="dedicated"][data-src="sessions"]');
    await until("window.hubWorkspaces.isOpen() && document.getElementById('search-query').value === '快捷键'");
    assert.equal(await c.eval("document.querySelectorAll('#search-modal [data-search-layout], #search-modal [data-scope=pinned], #search-modal [data-scope=dormant], #search-modal.palette').length"), 0);
    await until("document.getElementById('session-search-time').value === 'all'");
    await shot('filters');
    await click('[data-hw-close]');
    await click('#sidebar-archive-host .session-archive-entry');
    const scope = name => until(`window.__hubE2E.globalSessionSearch.state().activeScope === '${name}' && window.__hubE2E.globalSessionSearch.state().open`);
    await scope('dormant');
    await click('[data-hw-close]');
    await click('[data-s2-tool="more"]');
    await click('[data-sidebar-control="s2-pinned"]');
    await scope('pinned');
    await shot('pinned');
    await click('[data-hw-close]');
    await click('#btn-options');
    await until("!!document.getElementById('cfg-search-layout')?.getClientRects().length");
    await shot('settings');
    await c.eval(`(() => {const s = document.getElementById('cfg-search-layout'); s.value = 'palette'; s.dispatchEvent(new Event('change', { bubbles:true })); })()`);
    await click('#config-close');
    await key('k', 2, 75);
    await until(focused);
    await click('#unisearch-drop [data-us="dedicated"][data-src="sessions"]');
    await until("!!document.querySelector('#search-modal.palette')?.getClientRects().length");
    assert.equal(await c.eval("document.querySelectorAll('#search-modal [data-search-layout]').length"), 0);
    await escape();
    await until("!window.__hubE2E.globalSessionSearch.state().open && !window.__unifiedSearch.isDropOpen()");
    console.log('PASS top search, shortcuts, filters, archive, pins and layout');
  } finally {
    c?.close?.();
    if (hub) await gracefulQuit(hub);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
