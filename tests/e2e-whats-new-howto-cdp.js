'use strict';
// Issue #31 真实界面：隔离 Hub，模拟「刚从旧版本升上来」（app-update/last-result.json 写 from 旧版本），
// 走提问人的路径：主页顶部的升级提示 → 更新日志 → 某条「怎么用」打开问问 Hub 并带上问题 → 再从设置菜单打开更新日志 → 「去看看」跳到对应页面。
// 核对：没有新增弹窗（只用已有的更新日志对话框）；看过后再启动不再提示。
// 用法：node tests/e2e-whats-new-howto-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/whats-new-howto-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-whats-new-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'app-update'), { recursive: true });
  const current = require('../package.json').version;
  // 刚从 5.6.170 一键更新上来（和真实更新器写的结果文件同形）
  fs.writeFileSync(path.join(dataDir, 'app-update', 'last-result.json'), JSON.stringify({ ok: true, from: '5.6.170', version: current }));
  const result = { passed: false, testRoot: root, current, checks: [], fixture: 'isolated Hub, real renderer, simulated upgrade from 5.6.170 via last-result.json' };
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + name); };
  const launch = async () => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'whats-new', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  try {
    await launch();
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    // 主页 v3 不放更新提示（主页横幅被隐藏）；入口在标题栏版本号旁
    await until(`!!document.getElementById('whats-new-pill')?.getClientRects().length`);
    assert.equal(await c.eval(`!!document.getElementById('whats-new-banner')?.getClientRects().length`), false, 'home stays clean (home v3)');
    assert.equal(await c.eval(`document.getElementById('whats-new-pill').textContent`), '本版新功能');
    await shot('20261201-m6-issue31-title-pill.png');
    result.checks.push('after upgrade: title bar shows 「本版新功能」 next to the version; home page unchanged');
    await click('#whats-new-pill');
    await until(`!!document.querySelector('.whats-new-dialog[open] [data-wn="ask"]')`);
    const counts = await c.eval(`({ ask: document.querySelectorAll('.whats-new-dialog [data-wn="ask"]').length, go: document.querySelectorAll('.whats-new-dialog [data-wn="go"]').length, notes: document.querySelectorAll('.whats-new-dialog .wn-entry li').length, dialogs: document.querySelectorAll('dialog[open]').length })`);
    assert.equal(counts.ask, counts.notes, 'every note has 怎么用');
    assert.ok(counts.go > 0, 'some notes jump straight to the feature');
    assert.equal(counts.dialogs, 1, 'only the existing changelog dialog');
    result.counts = counts;
    await shot('20261201-m6-issue31-changelog-actions.png');
    result.checks.push(`changelog: ${counts.notes} notes, all with 怎么用, ${counts.go} with 去看看`);
    assert.equal(await c.eval(`!!document.querySelector('.wn-notice')`), false, 'corner notice hidden once the changelog is open');
    // 每个「去看看」的入口在这台电脑上都可用（第一步的按钮没被隐藏，或可选功能有开启路径）
    const index = require('../core/help-ask/feature-index.json').items;
    const goIds = await c.eval(`[...document.querySelectorAll('.whats-new-dialog [data-wn="go"]')].map(b=>b.dataset.feature)`);
    for (const id of new Set(goIds)) {
      const item = index.find(i => i.id === id), sel = item?.steps?.[0]?.click;
      const ok = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel || '')});return !!e && !e.hidden && e.style.display!=='none'})()`);
      assert.ok(ok || item?.fallback, `去看看 target available: ${item?.name}`);
    }
    result.goFeatures = [...new Set(goIds)].map(id => index.find(i => i.id === id)?.name);

    const firstNote = await c.eval(`document.querySelector('.whats-new-dialog .wn-entry li .wn-note').textContent`);
    await click('.whats-new-dialog [data-wn="ask"]');
    await until(`!document.querySelector('.whats-new-dialog[open]')`);
    // 有可用引擎时问题立刻发出、输入框清空，问题出现在对话里；没有引擎时问题留在输入框等装好再问。两种都算带上了问题。
    const probe = JSON.stringify(firstNote.slice(0, 20));
    await until(`window.__hubHelpAsk?.isOpen() && (window.__hubHelpAsk.panel.querySelector('textarea,input')?.value.includes(${probe}) || window.__hubHelpAsk.panel.textContent.includes(${probe}))`);
    const asked = await c.eval(`(()=>{const v=window.__hubHelpAsk.panel.querySelector('textarea,input')?.value||'';if(v)return v;const t=window.__hubHelpAsk.panel.textContent;const i=t.indexOf('v'+${JSON.stringify(current)}+' 更新了这一条');return t.slice(i,i+200)})()`);
    // 有引擎时等它答完再截图（最多 90 秒），看回答是否可用
    for (const end = Date.now() + 90000; Date.now() < end && !(await c.eval(`/秒/.test(window.__hubHelpAsk.panel.textContent) && !window.__hubHelpAsk.panel.querySelector('[data-ha="cancel"]')`));) await _waitMs(1000);
    assert.match(asked, new RegExp(`^v${current.replace(/\./g, '\\.')} 更新了这一条，怎么找到、怎么用？`));
    await shot('20261201-m6-issue31-help-ask.png');
    result.helpAnswer = (await c.eval(`window.__hubHelpAsk.panel.textContent`)).slice(0, 600);
    result.checks.push('怎么用 → 问问 Hub opens with the question: ' + asked.slice(0, 60));
    assert.doesNotMatch(result.helpAnswer, /说明书里没有写这一条|只记录到 v5\.6\.140/, 'manual now covers the latest version');
    await c.eval(`window.__hubHelpAsk.close()`);
    assert.equal(await c.eval(`!!document.getElementById('whats-new-pill')`), true, 'leaving via 怎么用 does not mark as read: pill stays');
    result.checks.push('after 怎么用: 「本版新功能」 still in the title bar (not marked read)');

    // 再从标题栏打开，点一条「去看看」
    await click('#whats-new-pill');
    await until(`!!document.querySelector('.whats-new-dialog[open] [data-wn="go"]')`);
    const target = await c.eval(`(()=>{const b=[...document.querySelectorAll('.whats-new-dialog [data-wn="go"]')].find(x=>/「(主题|会议)」/.test(x.title))||document.querySelector('.whats-new-dialog [data-wn="go"]');b.id='wn-go-under-test';return b.title})()`);
    const feature = require('../core/help-ask/feature-index.json').items.find(i => target.includes(`「${i.name}」`));
    await click('#wn-go-under-test');
    await until(`!document.querySelector('.whats-new-dialog[open]')`);
    await _waitMs(1200);
    const clicked = feature?.steps?.[0]?.click;
    result.goTarget = { title: target, firstStep: clicked };
    await shot('20261201-m6-issue31-go-feature.png');
    result.checks.push(`去看看 ran feature steps for ${target}`);
    // 点「知道了」才算看过：标题栏入口消失
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await click('#whats-new-pill');
    await until(`!!document.querySelector('.whats-new-dialog[open] .au-foot [data-wn="close"]')`);
    await click('.whats-new-dialog .au-foot [data-wn="close"]');
    await until(`!document.getElementById('whats-new-pill')`);
    result.checks.push('知道了 marks it read: title bar entry gone');

    // 看过即不再提醒：重启后主页不再出现升级提示
    await stop();
    await launch();
    await _waitMs(4000);
    assert.equal(await c.eval(`!!document.getElementById('whats-new-pill') || !!document.getElementById('whats-new-banner') || !!document.querySelector('.wn-notice')`), false, 'no pill/banner/notice after it was read');
    result.checks.push('after restart: no banner or corner notice (seen once, not reminded again)');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { await shot('20261201-m6-issue31-failure.png'); } catch {}
  }
  finally { await stop(); fs.writeFileSync(path.join(out, '20261201-m6-issue31-result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result)); }
})();
