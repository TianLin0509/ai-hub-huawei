'use strict';
// E3（2026-12-10）#529 / #923 真实界面实测：隔离 Hub + 假 welink-cli + 合成长期档案 + 假 CodeAgent（tests/fixtures/distill-fake）；
// self-distill:* 走真实主进程，不调真实模型。
//   第 1 段（#529）：登录账号 user001（与假 welink-cli 的在线账号一致），本人发言挂在号码不同的 k20000001 上（5 个私聊里 4 个 + 1 个群）→ 点「开始蒸馏」后
//     就地问「这个账号是你吗」并附本机样本 → 点「是我，按这个账号重新蒸馏」→ 自动重蒸、认出本人、出画像；助理设置里记下 20000001。
//   第 2 段（#923）：在「功能模型 › 蒸馏自己」亲手选一个没开通的模型 → 点「重新蒸馏」→ 失败横幅写清走的路和原因、给「改用默认模型重试」
//     → 点它 → 这一次走 CodeAgent 默认模型，画像更新、横幅消失。
//   node tests/e2e-e3-distill-self-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/e3-distill-self-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', OTHER = 'k20000001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const LINES = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把结果整理成一页发给大家', '先这样', '收到'];

function seed(dataDir, now) {
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }], messages: { g001: [] }, meetings: [], calendar: [], mails: [], errors: [] };
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const root = path.join(dir, 'archive', h16(ME)); fs.mkdirSync(path.join(root, 'msgs'), { recursive: true });
  const convs = { g001: { name: '工具用户群', group: true } }, by = { g001: [] };
  const at = (k, i) => now - (k * 40 + i + 1) * 3600000;
  for (let p = 1; p <= 5; p += 1) {
    const id = 'b0000000' + p; convs[id] = { name: '同事' + p, group: false }; by[id] = [];
    for (let i = 0; i < 6; i += 1) {
      by[id].push({ id: `${id}-o${i}`, at: at(p, i), a: id, t: `同事${p}的话${i}`, ct: 'TEXT_MSG' });
      if (p <= 4) by[id].push({ id: `${id}-m${i}`, at: at(p, i) + 60000, a: OTHER, t: LINES[(p + i) % LINES.length], ct: 'TEXT_MSG' });
    }
  }
  for (let i = 0; i < 8; i += 1) by.g001.push({ id: 'e' + i, at: at(7, i), a: OTHER, t: LINES[(i + 5) % LINES.length], ct: 'TEXT_MSG' });
  for (let i = 0; i < 6; i += 1) by.g001.push({ id: 'f' + i, at: at(7, i) + 60000, a: 'y00300003', t: '群里同事的话' + i, ct: 'TEXT_MSG' });
  for (const [c, rows] of Object.entries(by)) fs.writeFileSync(path.join(root, 'msgs', h16(c) + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const idx = {}; for (const [c, m] of Object.entries(convs)) idx[c] = { ...m, count: by[c].length, backfill: 'done' };
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ version: 1, owner: ME, createdAt: now - 100 * 86400000, convs: idx, names: {}, runs: [], lastDay: '', lastAttemptAt: 0 }));
  // 本机 CodeAgent 模型目录缓存（第 2 段要在「功能模型 › 蒸馏自己」里亲手选一个模型）
  fs.mkdirSync(path.join(dataDir, 'codeagent-pool'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'codeagent-pool', 'personal-models.json'), JSON.stringify({ source: 'serve', models: ['GLM-5.2-WX-Auto', 'GLM-NOPE-Fixture'], at: new Date(now).toISOString() }));
  const home = path.join(dataDir, '..', 'home'); fs.mkdirSync(path.join(home, '.welink-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.welink-cli', 'credentials.json'), JSON.stringify({ uid: ME }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-e3-distill-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seed(dataDir, Date.now());
  const result = { passed: false, testRoot: root, steps: [], shots: [], fixture: '隔离 Hub，假 welink-cli，合成长期档案，假 CodeAgent；self-distill:* 走真实主进程' };
  let hub, c;
  const t0 = Date.now(), sec = () => ((Date.now() - t0) / 1000).toFixed(1);
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'e3-distill', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/distill-fake/codeagent.cmd'), DISTILL_FAKE_DENY_FILE: path.join(root, 'deny-model.txt'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink.jsonl'), WELINK_STANDIN_ANY_GROUP: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      let point = null;
      for (let i = 0; i < 30; i += 1) {
        const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const hit=document.elementFromPoint(x,y);return{x,y,ok:!!hit&&(hit===e||e.contains(hit))}})()`);
        if (p && p.ok && point && Math.abs(p.x - point.x) < 1 && Math.abs(p.y - point.y) < 1) break;
        point = p; await _waitMs(150);
      }
      if (!point || !point.ok) throw Error('点不到：' + selector);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: point.x, y: point.y });
    };
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261210-e3-distill-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    const text = sel => c.eval(`(document.querySelector(${JSON.stringify(sel)})?.textContent||'')`);
    await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 40000);
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden && !!document.querySelector('#avatar-page [data-av="self-open"]')`, 30000);
    await _waitMs(1500);
    await click('#avatar-page [data-av="self-open"]');
    await until(`!!document.querySelector('[data-self-portrait]')`);

    // ---- 第 1 段 #529 ----
    await click('[data-self-portrait] [data-av="sd-run"]:not([data-stats])');
    await until(`!!document.querySelector('.sd-whoami [data-av="sd-me"]')`, 60000);
    await _waitMs(300); await shot('1-这个账号是你吗');
    const ask = await text('.sd-whoami');
    result.ask = ask;
    assert.match(ask, /在你 5 个私聊里，有 4 个出现了账号 k20000001/);
    assert.match(ask, /只在本机显示/);
    result.steps.push(`${sec()}s 点「开始蒸馏」：没有直接报 0 条，而是就地问「${ask.slice(0, 80)}…」，附本机样本，按钮「是我」「不是我」`);
    await click('.sd-whoami [data-av="sd-me"]');
    const pressed = await text('.sd-whoami [data-av="sd-me"]').catch(() => '');
    result.pressedLabel = pressed;
    await until(`!!document.querySelector('.sd-grid')`, 120000);
    await _waitMs(300); await shot('2-确认后自动重蒸出画像');
    const chip = await c.eval(`[...document.querySelectorAll('[data-self-portrait] .avx-dh .avx-ch')].map(e=>e.textContent).join(' | ')`);
    result.chip1 = chip;
    assert.match(chip, /本人 32 条消息/, chip);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), 'utf8'));
    result.extraIds = saved.phone?.extraIds;
    assert.deepEqual(saved.phone?.extraIds, ['20000001']);
    result.steps.push(`${sec()}s 点「是我」（按下即显示「${pressed || '正在确认…'}」）：写进本人额外账号 20000001，自动重蒸，认出本人 32 条（4 个私聊 24 条 + 群 8 条），画像来源：${chip}`);

    // ---- 第 2 段 #923 ----
    // 从本机 CodeAgent 模型清单里挑第一个可用模型当「亲手选的模型」，并让假 CodeAgent 对它报「没开通」（模型清单后台异步读，最多等 30 秒）。
    let set = '', pick = '';
    for (const end = Date.now() + 30000; Date.now() < end;) {
      pick = await c.eval(`require('electron').ipcRenderer.invoke('feature-agents:get').then(s=>{const rows=(s&&(s.backends||s.rows||[]))||[];const b=rows.find(r=>r.kind==='codeagent'&&r.available);const m=b&&(b.models||[]).find(m=>!m.unavailable&&m.id);return m?m.id:''}).catch(()=>'')`);
      if (pick) {
        fs.writeFileSync(path.join(root, 'deny-model.txt'), pick);
        set = await c.eval(`require('electron').ipcRenderer.invoke('feature-agents:set',{feature:'distill',choice:{kind:'codeagent',model:${JSON.stringify(pick)}}}).then(r=>JSON.stringify(r&&r.ok===false?r:{ok:true}))`);
        if (/"ok":true/.test(set)) break;
      }
      await _waitMs(1000);
    }
    result.pickedModel = pick;
    result.setChoice = set;
    assert.match(set, /"ok":true/, '功能模型没选上：' + set);
    await click('[data-self-portrait] .avx-dh [data-av="sd-run"]');
    await until(`!!document.querySelector('.sd-fail')`, 120000);
    await _waitMs(300); await shot('3-亲手选的模型失败-横幅');
    const banner = await text('.sd-fail');
    result.banner = banner;
    assert.ok(banner.includes(`走的路：CodeAgent · ${pick}`), banner);
    assert.match(banner, /原因：/);
    assert.match(banner, /改用默认模型重试/);
    result.steps.push(`${sec()}s 亲手选一个没开通的模型后点「重新蒸馏」：横幅「${banner.slice(0, 120)}」`);
    await click('.sd-fail [data-av="sd-run"][data-default="1"]');
    await until(`!document.querySelector('.sd-fail') && !!document.querySelector('.sd-grid') && !document.querySelector('.sd-prog')`, 120000);
    await _waitMs(500); await shot('4-改用默认模型重试成功');
    const chip2 = await c.eval(`[...document.querySelectorAll('[data-self-portrait] .avx-dh .avx-ch')].map(e=>e.textContent).join(' | ')`);
    result.chip2 = chip2;
    const tone = await c.eval(`document.querySelector('.sd-grid')?.textContent||''`);
    assert.match(tone, /先给结论再补细节/);
    result.steps.push(`${sec()}s 点「改用默认模型重试」：这次走 CodeAgent 默认模型，横幅消失，画像出现模型提炼的口吻「先给结论再补细节」`);
    result.passed = true;
  } catch (e) {
    result.error = e.stack || String(e);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261210-e3-distill-失败现场.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截不到就算了 */ }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261210-e3-distill-e2e结果.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, steps: result.steps, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : undefined, shots: result.shots }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
