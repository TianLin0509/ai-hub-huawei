'use strict';
// 会议实时字幕界面 e2e：真实隐藏 Hub 渲染端 + 真实字幕悬浮窗；后端字幕服务用假事件代替（不连任何模型）。
// 验证：开关只在录制中出现、ok:false 就地原因、悬浮窗两行（先英后中）、skip 让位、最多 2 句、状态点、
// 字号切换、位置记忆、暂停/结束自动关并收起。截图存到参数 1 指定目录（默认任务目录 shots-m2）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict'), { execFileSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/meeting-caption-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const fixtureSource = fs.readFileSync(path.join(__dirname, 'e2e-company-meeting-flow-cdp.js'), 'utf8');
const fixtureStart = fixtureSource.indexOf('function installFixture() {'), fixtureEnd = fixtureSource.indexOf('\n(async () => {', fixtureStart);
assert.ok(fixtureStart >= 0 && fixtureEnd > fixtureStart, 'meeting-flow fixture extraction boundary');
const fixtureFunction = fixtureSource.slice(fixtureStart, fixtureEnd).trim();

// 假后端：meeting-caption:set 按开关回 ok，并像真服务一样经主进程推 status（走 sendToRenderer，悬浮窗同样收到）。
function installCaptionFixture() {
  const original = ipcRenderer.invoke.bind(ipcRenderer), f = window.m3Fixture;
  f.asr = { ready: true }; f.captionCalls = []; f.captionFail = null;
  f.emit = (channel, data) => original('meeting-caption-e2e', { op: 'emit', channel, data });
  ipcRenderer.invoke = async (channel, args = {}) => {
    if (channel !== 'company-assistant:meeting-caption:set') return original(channel, args);
    f.captionCalls.push({ ...args });
    if (args.enabled && f.captionFail) return { ok: false, reason: f.captionFail };
    await f.emit('meeting-caption:status', { state: args.enabled ? 'on' : 'off' });
    return { ok: true };
  };
}

(async () => {
  fs.mkdirSync(out, { recursive: true }); let hub, c, o;
  const result = { passed: false, checks: [], screenshots: [], evidence: 'real hidden Hub renderer + real caption overlay window; synthetic meeting IPC and synthetic caption events, no model/company/credentials',
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim() };
  const record = () => fs.writeFileSync(path.join(out, 'meeting-caption-cdp.json'), JSON.stringify(result, null, 2));
  const windowAudit = () => JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'helpers/reskin-window-audit.ps1'), '-RootProcessId', String(hub.pid)], { windowsHide: true, encoding: 'utf8', timeout: 30000 }));
  const check = text => { result.checks.push(text); record(); };
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-caption-ui-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work'), welink = path.join(root, 'welink-disabled.js');
    for (const p of [dataDir, work, path.join(root, 'personal'), path.join(root, 'scan')]) fs.mkdirSync(p);
    fs.writeFileSync(path.join(work, '.aiwork-root'), ''); fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: false, forum: false }));
    fs.writeFileSync(welink, 'process.stdout.write(JSON.stringify({authenticated:false,loggedIn:false}));');
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'meeting caption UI', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(root, 'missing-cli.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, errorCode: 'offline_test', error: 'offline fixture' }, foreign: { ok: false, errorCode: 'offline_test', error: 'offline fixture' } }),
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welink,
    } }); result.hubPid = hub.pid; result.root = root; record();
    // 满载机器上主窗口可能 40 秒后才出现，等久一点。
    c = await connectFirstPage(hub, null, { waitMainMs: 90000 });
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const q = s => `document.querySelector(${JSON.stringify(s)})`;
    const until = async (client, expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await client.eval(expr)) return; await _waitMs(120); } throw Error('timeout ' + label); };
    const click = async (client, selector) => {
      await until(client, `(()=>{const e=${q(selector)};return !!e&&!e.disabled&&e.getBoundingClientRect().width>0})()`, selector);
      const point = await client.eval(`(()=>{const e=${q(selector)},r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);if(!(e===h||e.contains(h)))throw Error('covered '+${JSON.stringify(selector)}+' by '+(h?h.outerHTML.slice(0,160):'nothing'));return{x,y};})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await client.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    // 隐藏窗口内容不变时不出新帧，截图会一直等：截图前轻推一次重绘（透明度 0.999 ↔ 1，肉眼无差别）。
    const shot = async (client, name, settle = 200) => { await _waitMs(settle);
      let image;
      for (let attempt = 0; !image; attempt++) {
        await client.eval(`document.body.style.opacity=document.body.style.opacity==='0.999'?'1':'0.999'`);
        try { image = await client.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 15000 }); }
        catch (error) { if (attempt >= 2) throw error; }
      } fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64')); result.screenshots.push(path.join(out, name + '.png')); record(); };
    const overlay = () => c.eval(`ipcRenderer.invoke('meeting-caption-e2e',{op:'state'})`);
    const emit = (channel, data) => c.eval(`m3Fixture.emit(${JSON.stringify(channel)},${JSON.stringify(data)})`);
    const toggle = '[data-m="caption"]', toggleLabel = '.meeting-caption-toggle .meeting-chip';
    const toggleVisible = () => c.eval(`(${q(toggleLabel)}?.getBoundingClientRect().width||0)>0`);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    await until(c, `!!${q('#btn-company-meeting')}`, 'meeting nav', 60000);
    await c.eval('(' + fixtureFunction + ')()'); await c.eval('(' + installCaptionFixture.toString() + ')()');
    await click(c, '#btn-company-meeting'); await until(c, `${q('[data-m="source"]')}?.options.length===1`, 'fixture source');
    assert.equal(await toggleVisible(), false, '未录制时不显示字幕开关');
    check('idle meeting page has no caption toggle');

    await c.eval(`${q('[data-m="system"]')}.checked=false;${q('[data-m="mic"]')}.checked=false;`);
    await click(c, '[data-act="start"]'); await until(c, `${q('.company-meeting')}?.dataset.phase==='live'`, 'recording');
    if (await c.eval(`${q('[data-act-local="dismiss"]')}?.offsetWidth>0`)) await click(c, '[data-act-local="dismiss"]');
    assert.equal(await toggleVisible(), true, '录制中显示字幕开关');
    result.togglePlace = await c.eval(`(()=>{const t=${q('.meeting-caption-toggle')},p=${q('[data-act="pause"]')};return {parent:t.parentElement.className,beforePause:!!(t.compareDocumentPosition(p)&Node.DOCUMENT_POSITION_FOLLOWING),rect:t.getBoundingClientRect().toJSON()}})()`);
    assert.equal(result.togglePlace.parent, 'meeting-actions'); assert.ok(result.togglePlace.beforePause);
    check('caption toggle appears in the live recording control bar, left of 暂停');

    // 失败：后端回 ok:false → 开关弹回，旁边一行原因；悬浮窗不出现。
    await c.eval(`m3Fixture.captionFail='当前会议 AI 没有可用模型'`);
    await click(c, toggleLabel);
    await until(c, `${q('[data-m="caption-reason"]')}.hidden===false`, 'failure reason');
    assert.equal(await c.eval(`${q('[data-m="caption-reason"]')}.textContent`), '当前会议 AI 没有可用模型');
    assert.equal(await c.eval(`${q(toggle)}.checked`), false);
    assert.equal((await overlay()).exists, false, '失败时不建悬浮窗');
    await shot(c, '20261129-m2-01-开关失败原因-1440');
    check('set ok:false keeps toggle off and shows one inline reason; overlay not created');

    // 成功打开 → 悬浮窗出现在主屏下方居中（隔离测试里不真的显示到桌面）。
    await c.eval(`m3Fixture.captionFail=null`);
    await click(c, toggleLabel);
    await until(c, `${q(toggle)}.checked===true`, 'toggle on');
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>s.visible&&s.ready)`, 'overlay ready');
    let st = await overlay(); result.overlayFirst = st;
    assert.equal(await c.eval(`${q('[data-m="caption-reason"]')}.hidden`), true, '成功后原因清掉');
    // Windows 按显示缩放取整，窗口宽高可能多出 1–3 px；位置要准。
    const near = (a, b, label) => assert.ok(Math.abs(a - b) <= 4, `${label}: ${a} vs ${b}`);
    assert.deepEqual({ x: st.bounds.x, y: st.bounds.y }, { x: st.default.x, y: st.default.y }, '首次在主屏下方居中');
    near(st.bounds.width, st.default.width, 'width'); near(st.bounds.height, st.default.height, 'height');
    assert.deepEqual(await c.eval('m3Fixture.captionCalls.at(-1)'), { meetingId: 'fixture-live', enabled: true });
    await shot(c, '20261129-m2-02-开关已开-1440');
    check('toggle on calls meeting-caption:set {meetingId, enabled:true}; overlay created at primary-screen bottom center');

    const targets = JSON.parse(await (await fetch(`${hub.cdpHttpBase}/json/list`)).text());
    const target = targets.find(t => t.type === 'page' && /meeting-caption[\\/]caption\.html/.test(t.url));
    assert.ok(target, 'overlay CDP target');
    o = await require('./helpers/cdp-client').connectCDP(target.webSocketDebuggerUrl);
    const snap = () => o.eval('window.__captionSnapshot()');
    assert.equal(await o.eval(`document.getElementById('hint').hidden`), false, '还没有句子时显示等待提示');

    // 先英后中。
    await emit('meeting-caption:line', { id: 's1', at: Date.now(), en: 'We should compare the BLER of scheme B under the same channel seed.', state: 'en' });
    await until(o, `window.__captionSnapshot().length===1`, 'first english');
    let s = await snap(); assert.equal(s[0].state, 'en'); assert.match(s[0].en, /BLER/); assert.equal(s[0].zh, '…');
    await emit('meeting-caption:line', { id: 's1', at: Date.now(), en: 'We should compare the BLER of scheme B under the same channel seed.', zh: '我们应该在相同信道种子下比较方案 B 的 BLER。', state: 'zh', ms: 1100 });
    await until(o, `window.__captionSnapshot()[0].state==='zh'`, 'first chinese');
    s = await snap(); assert.match(s[0].zh, /方案 B 的 BLER/);
    await emit('meeting-caption:line', { id: 's2', at: Date.now(), en: 'And the OLLA offset converges in about two hundred milliseconds.', state: 'en' });
    await emit('meeting-caption:line', { id: 's2', at: Date.now(), en: 'And the OLLA offset converges in about two hundred milliseconds.', zh: '而且 OLLA 偏移大约 200 毫秒就收敛。', state: 'zh', ms: 900 });
    await until(o, `window.__captionSnapshot().filter(x=>!x.leaving).length===2&&window.__captionSnapshot()[1].state==='zh'`, 'two sentences');
    s = await snap(); assert.equal(s[0].old, true, '较早的一句变淡'); assert.equal(s[1].old, false);
    await shot(o, '20261129-m2-03-悬浮窗两句');
    check('overlay shows english first then chinese for same id; two sentences, older one dimmed');

    // 第三句进来，最老的一句淡出移除。
    await emit('meeting-caption:line', { id: 's3', at: Date.now(), en: 'Next week we will check the HARQ retransmission rate.', state: 'en' });
    await until(o, `window.__captionSnapshot().filter(x=>!x.leaving).map(x=>x.id).join()==='s2,s3'`, 'oldest fades');
    await until(o, `window.__captionSnapshot().length===2`, 'oldest removed');
    check('third sentence pushes out the oldest (fade then remove), at most 2 kept');

    // skip：中文行淡色「—」，2 秒后让位。
    const skipAt = Date.now();
    await emit('meeting-caption:line', { id: 's3', at: Date.now(), state: 'skip' });
    await until(o, `window.__captionSnapshot().find(x=>x.id==='s3')?.state==='skip'`, 'skip shown');
    assert.equal((await snap()).find(x => x.id === 's3').zh, '—');
    result.skipSnapshot = await snap(); // 满载机器截图要 2 秒以上，「—」只留 2 秒，这里留 DOM 快照作证据
    await until(o, `!window.__captionSnapshot().some(x=>x.id==='s3')`, 'skip yields', 6000);
    result.skipYieldMs = Date.now() - skipAt; assert.ok(result.skipYieldMs >= 1900, `skip 留约 2 秒（实测 ${result.skipYieldMs} ms）`);
    check(`skip shows faint — then yields after ~2 s (measured ${result.skipYieldMs} ms incl. fade)`);

    // 状态点：busy/error 只在悬浮窗角落一个点 + 悬停一行原因。
    await emit('meeting-caption:status', { state: 'busy', message: '翻译排队，部分句子只显示英文' });
    await until(o, `document.getElementById('dot').hidden===false`, 'busy dot');
    assert.equal(await o.eval(`document.getElementById('dot').title`), '翻译排队，部分句子只显示英文');
    await emit('meeting-caption:status', { state: 'error', message: '会议 AI 超时' });
    await until(o, `document.getElementById('dot').dataset.state==='error'`, 'error dot');
    await shot(o, '20261129-m2-05-悬浮窗出错点');
    assert.equal(await c.eval(`${q('[data-m="caption-reason"]')}.hidden`), true, '会议页不因 busy/error 弹提示');
    await emit('meeting-caption:status', { state: 'on' });
    await until(o, `document.getElementById('dot').hidden===true`, 'dot cleared');
    check('busy/error show only a corner dot with hover reason in overlay; meeting page stays quiet');

    // 字号两档（真实点击悬浮窗上的 A+）。
    const h0 = (await overlay()).bounds.height;
    await click(o, '#size');
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>s.prefs.size==='large')`, 'large size saved');
    await until(o, `document.body.dataset.size==='large'`, 'large applied');
    st = await overlay(); assert.ok(st.bounds.height > h0, '大字号窗口变高'); near(st.bounds.y + st.bounds.height, result.overlayFirst.bounds.y + h0, '下沿不动');
    await emit('meeting-caption:line', { id: 's4', at: Date.now(), en: 'Rank two is preferred when SINR is above fifteen dB.', zh: 'SINR 高于 15 dB 时优先用 rank 2。', state: 'zh' });
    await until(o, `window.__captionSnapshot().some(x=>x.id==='s4')`, 's4');
    await shot(o, '20261129-m2-06-悬浮窗大字号');
    check('A+ toggles 2 font sizes, window grows upward keeping bottom edge, size saved');

    // 拖动后位置写盘。
    const moved = { x: st.default.x - 200, y: st.default.y - 300 };
    await c.eval(`ipcRenderer.invoke('meeting-caption-e2e',{op:'move',x:${moved.x},y:${moved.y}})`);
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>s.prefs.x===${moved.x}&&s.prefs.y===${moved.y})`, 'position saved', 5000);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'meeting-caption-overlay.json'), 'utf8')), { size: 'large', x: moved.x, y: moved.y });
    check('moved position persisted to data dir');

    // 暂停 → 自动关、悬浮窗收起。
    await o.close(); o = null;
    await click(c, '[data-act="pause"]');
    await until(c, `${q(toggle)}.checked===false`, 'auto off on pause');
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>!s.exists&&!s.visible)`, 'overlay gone on pause');
    assert.deepEqual(await c.eval('m3Fixture.captionCalls.at(-1)'), { meetingId: 'fixture-live', enabled: false });
    assert.equal(await c.eval(`${q(toggle)}.disabled`), true, '暂停中不能开');
    await shot(c, '20261129-m2-07-暂停自动关-1440');
    check('pause auto-turns caption off (set enabled:false), overlay destroyed, toggle disabled while paused');

    // 继续录制后再开：回到记住的位置和字号。
    await click(c, '[data-act="pause"]');
    await until(c, `${q(toggle)}.disabled===false`, 'toggle enabled after resume');
    await click(c, toggleLabel);
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>s.visible&&s.ready)`, 'overlay again');
    st = await overlay();
    assert.deepEqual({ x: st.bounds.x, y: st.bounds.y }, moved, '位置记忆');
    assert.equal(st.prefs.size, 'large');
    check('reopen restores remembered position and size');

    // 结束会议 → 自动关。
    await click(c, '[data-act="stop"]');
    await until(c, `${q('.company-meeting')}?.dataset.phase==='review'`, 'ended');
    await until(c, `ipcRenderer.invoke('meeting-caption-e2e',{op:'state'}).then(s=>!s.exists)`, 'overlay gone on stop');
    assert.equal(await toggleVisible(), false, '结束后开关不显示');
    assert.deepEqual(await c.eval('m3Fixture.captionCalls.at(-1)'), { meetingId: 'fixture-live', enabled: false });
    check('stop meeting auto-turns caption off, overlay destroyed, toggle hidden');

    result.windowAudit = windowAudit(); assert.deepEqual(result.windowAudit.visible, [], 'no visible windows from owned Hub');
    check('no visible window from the isolated Hub (overlay stays off-desktop in hidden mode)');
    result.captionCalls = await c.eval('m3Fixture.captionCalls');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; process.exitCode = 1;
    if (c) try { const image = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'failure.png'), Buffer.from(image.data, 'base64')); } catch {}
  } finally {
    if (c) await c.eval('clearInterval(window.m3DrawTimer)').catch(() => {});
    if (o) await o.close().catch(() => {});
    try { if (hub) result.teardown = await gracefulQuit(hub); } catch (error) { result.teardownError = error.message; result.passed = false; process.exitCode = 1; }
    if (c) await c.close(); record();
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.length, out, error: result.error || null }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
