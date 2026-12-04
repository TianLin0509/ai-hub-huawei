'use strict';
// Issue #171 / #135 回归（2026-12-05）真实界面实测：隔离 Hub + 假 welink-cli + 合成长期档案；self-distill:* 走真实主进程，不调真实模型。
//   第 1 轮：档案里发送人账号全为空（取数没带发送人）→ 仍 0 条，原因条下方出一行脱敏统计（只有形状，不含账号原值）。
//   第 2 轮：登录账号 user001，档案里本人发的 30 条发送人是 W3 拼音账号 zsan0001（2 个私聊 + 1 个群）；隔离用户目录里命令行登录记着
//           uid=user001、w3Account=zsan0001 → 认出本人 30 条，同事 16 条、两个私聊里都发卡片的机器人 8 条都不算。
// 周边路径：切到分身再回画像；打开助理页再回来；重开 Hub 后画像仍在。
//   node tests/e2e-m9-distill-selfids-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/m4-distill-reid-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const LINES = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把结果整理成一页发给大家', '先这样', '收到'];

function seed(dataDir, now, mode) {
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }], messages: { g001: [] }, meetings: [], calendar: [], mails: [], errors: [] };
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const root = path.join(dir, 'archive', h16(ME)); fs.rmSync(path.join(root, 'msgs'), { recursive: true, force: true }); fs.mkdirSync(path.join(root, 'msgs'), { recursive: true });
  const convs = { p001: { name: '同事甲', group: false }, p002: { name: '同事乙', group: false }, g001: { name: '工具用户群', group: true } }, by = { p001: [], p002: [], g001: [] };
  const self = mode === 'blank' ? '' : 'zsan0001', at = (k, i) => now - (k * 40 + i + 1) * 3600000;
  for (let i = 0; i < 12; i += 1) by.p001.push({ id: 'a' + i, at: at(0, i), a: self, t: LINES[i % LINES.length], ct: 'TEXT_MSG' });
  for (let i = 0; i < 6; i += 1) by.p001.push({ id: 'b' + i, at: at(0, i) + 60000, a: mode === 'blank' ? '' : 'p001', t: '同事甲的话' + i, ct: 'TEXT_MSG' });
  for (let i = 0; i < 10; i += 1) by.p002.push({ id: 'c' + i, at: at(1, i), a: self, t: LINES[(i + 3) % LINES.length], ct: 'TEXT_MSG' });
  for (let i = 0; i < 4; i += 1) by.p002.push({ id: 'd' + i, at: at(1, i) + 60000, a: mode === 'blank' ? '' : 'p002', t: '同事乙的话' + i, ct: 'TEXT_MSG' });
  for (let i = 0; i < 4; i += 1) for (const c of ['p001', 'p002']) by[c].push({ id: 'r' + c + i, at: at(3, i), a: mode === 'blank' ? '' : 'robot9', t: '', ct: 'CARD_MSG' });
  const home = path.join(dataDir, '..', 'home'); fs.mkdirSync(path.join(home, '.welink-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.welink-cli', 'credentials.json'), JSON.stringify(mode === 'blank' ? { uid: ME } : { uid: ME, w3Account: 'zsan0001' }));
  for (let i = 0; i < 8; i += 1) by.g001.push({ id: 'e' + i, at: at(2, i), a: self, t: LINES[(i + 5) % LINES.length], ct: 'TEXT_MSG' });
  for (let i = 0; i < 6; i += 1) by.g001.push({ id: 'f' + i, at: at(2, i) + 60000, a: 'y00300003', t: '群里同事的话' + i, ct: 'TEXT_MSG' });
  for (const [c, rows] of Object.entries(by)) fs.writeFileSync(path.join(root, 'msgs', h16(c) + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const idx = {}; for (const [c, m] of Object.entries(convs)) idx[c] = { ...m, count: by[c].length, backfill: 'done' };
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ version: 1, owner: ME, createdAt: now - 100 * 86400000, convs: idx, names: {}, runs: [], lastDay: '', lastAttemptAt: 0 }));
  const av = path.join(dataDir, 'avatar', h16(ME)); fs.mkdirSync(av, { recursive: true });
  const base = { enabled: true, action: 'draft', atOnly: false, only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: now };
  fs.writeFileSync(path.join(av, 'fleet.json'), JSON.stringify({ version: 1, paused: false, avatars: [{ ...base, id: 'vdr', tpl: 'draft', name: '帮我起草回复', kind: 'all', atOnly: true, targets: [], prefix: '我的数字分身' }] }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m9-selfids-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seed(dataDir, Date.now(), 'blank');
  const result = { passed: false, testRoot: root, steps: [], shots: [], fixture: '隔离 Hub，假 welink-cli，合成长期档案；self-distill:* 走真实主进程' };
  let hub, c;
  const open = async () => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'm9-selfids', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink.jsonl'), WELINK_STANDIN_ANY_GROUP: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('Timeout: ' + expr); };
  const click = async selector => {
    await until(`!!document.querySelector(${JSON.stringify(selector)})`);
    // 页头按钮会随状态刷新挪位置：等目标位置稳定、且鼠标落点确实在目标上再按，免得点到旁边的「全部暂停」。
    let point = null;
    for (let i = 0; i < 30; i += 1) {
      const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const hit=document.elementFromPoint(x,y);return{x,y,ok:!!hit&&(hit===e||e.contains(hit))}})()`);
      if (p && p.ok && point && Math.abs(p.x - point.x) < 1 && Math.abs(p.y - point.y) < 1) break;
      point = p; await _waitMs(150);
    }
    if (!point || !point.ok) throw Error('点不到：' + selector);
    (result.clicks ||= []).push({ at: Date.now(), selector, x: Math.round(point.x), y: Math.round(point.y) });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: point.x, y: point.y });
  };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261205-m9-selfids-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  const text = sel => c.eval(`(document.querySelector(${JSON.stringify(sel)})?.textContent||'')`);
  const openPortrait = async () => {
    await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 40000);
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden && !!document.querySelector('#avatar-page [data-av="self-open"]')`, 30000);
    // 页头右侧的状态标签（WeLink 在线 / 模型状态）是异步出来的，出来时按钮整体左移：等它们出来再点「蒸馏自己」。
    await until(`/WeLink/.test(document.querySelector('#avatar-page .avx-head')?.textContent||'') && /[0-9]+ 个运行中/.test(document.querySelector('#avatar-page .avx-head')?.textContent||'')`, 30000);
    await _waitMs(800);
    await click('#avatar-page .avx-head [data-av="self-open"]');
    await until(`!!document.querySelector('[data-self-portrait]')`);
  };
  try {
    await open();
    await openPortrait();
    // 记下主进程推来的进度事件，回执里能看到每一步。
    await c.eval(`(()=>{window.__sdEv=[];require('electron').ipcRenderer.on('self-distill:progress',(e,ev)=>window.__sdEv.push(ev));return true})()`);
    await click('[data-self-portrait] [data-av="sd-run"]:not([data-stats])');
    await until(`!!document.querySelector('[data-sd-empty]')`, 60000);
    await _waitMs(300); await shot('0-空发送人-脱敏统计');
    const diag = await text('[data-sd-empty] .sd-diag');
    result.diag = diag;
    assert.match(diag, /empty×48/, diag);
    assert.ok(!/y003|00300003|user001/.test(await text('[data-sd-empty]')), '脱敏统计不该带账号原值');
    result.steps.push(`第 1 轮（发送人全空）：仍 0 条，原因条下方显示「${diag}」，不含任何账号原值`);
    result.teardown0 = await gracefulQuit(hub); await c.close().catch(() => {}); hub = null; c = null;
    seed(dataDir, Date.now(), 'w3');
    await open();
    await openPortrait();
    await c.eval(`(()=>{window.__sdEv=[];require('electron').ipcRenderer.on('self-distill:progress',(e,ev)=>window.__sdEv.push(ev));return true})()`);
    await click('[data-self-portrait] [data-av="sd-run"]:not([data-stats])');
    // 进度里「取材」一步会写「取到你自己发的消息 N 条」：抓住这一刻。
    let collected = '';
    for (const end = Date.now() + 60000; Date.now() < end;) {
      const t = await text('.sd-prog');
      const m = /取到你自己发的消息\s*(\d+)\s*条/.exec(t); if (m) { collected = m[1]; break; }
      if (await c.eval(`!!document.querySelector('[data-sd-empty]') || !!document.querySelector('.sd-grid')`)) break;
      await _waitMs(80);
    }
    await shot('1-蒸馏取材');
    await until(`!!document.querySelector('.sd-grid') || !!document.querySelector('[data-sd-empty]')`, 120000).finally(async () => { result.events = await c.eval('JSON.stringify(window.__sdEv||[])'); });
    await _waitMs(300); await shot('2-蒸馏完成-画像');
    const chip = await c.eval(`[...document.querySelectorAll('[data-self-portrait] .avx-dh .avx-ch')].map(e=>e.textContent).join(' | ')`);
    result.collected = collected; result.chip = chip;
    assert.ok(!(await c.eval(`!!document.querySelector('[data-sd-empty]')`)), '不该再报「没有你自己发的」');
    assert.match(chip, /本人 30 条消息/, `画像来源应为本人 30 条：${chip}`);
    result.steps.push(`点「开始蒸馏」：第 2 轮（登录账号 user001、档案里本人发送人是另一种写法 zsan0001）：认出本人 30 条（进度里抓到 ${collected || '（一闪而过没抓到）'} 条），私聊对方 10 条、群里同事 6 条、两个私聊里发卡片的机器人 8 条都没算进来。画像来源：${chip}`);

    // 周边 1：切到分身再回画像
    await click('#avatar-page [data-av="sel"][data-id="vdr"]');
    await until(`(document.querySelector('#avatar-page .avx-detail h2')?.textContent||'').includes('帮我起草回复')`);
    await click('#avatar-page .avx-list [data-av="self-open"]');
    await until(`!!document.querySelector('.sd-grid')`);
    result.steps.push('切到分身「帮我起草回复」再切回「我的画像」：画像仍在、三栏正常');
    // 周边 2：打开助理页再回来
    await click('#btn-company-assistant');
    await _waitMs(1500); await shot('3-助理页');
    result.assistantVisible = await c.eval(`(()=>{const p=document.getElementById('avatar-page');return !p||p.hidden})()`);
    assert.equal(result.assistantVisible, true, '点「助理」后分身页应收起');
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden`);
    result.steps.push(`点左侧「助理」进公司助理页（分身页已收起：${result.assistantVisible}），再点「分身」回来，页面正常`);
    // 周边 3：重开 Hub，画像仍在
    result.teardown1 = await gracefulQuit(hub); await c.close().catch(() => {}); hub = null; c = null;
    await open();
    await openPortrait();
    await until(`!!document.querySelector('.sd-grid')`, 30000);
    const chip2 = await c.eval(`[...document.querySelectorAll('[data-self-portrait] .avx-dh .avx-ch')].map(e=>e.textContent).join(' | ')`);
    assert.match(chip2, /本人 30 条消息/);
    await _waitMs(300); await shot('4-重开Hub后画像仍在');
    result.steps.push(`关掉并重开 Hub，再进「我的画像」：画像仍在（${chip2}）`);
    result.passed = true;
  } catch (e) {
    result.error = e.stack || String(e);
    try { if (c) result.events = await c.eval('JSON.stringify(window.__sdEv||[])'); } catch { /* 取不到就算了 */ }
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261205-m9-selfids-失败现场.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截不到就算了 */ }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261205-m9-selfids-e2e结果.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, steps: result.steps, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : undefined, shots: result.shots }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
