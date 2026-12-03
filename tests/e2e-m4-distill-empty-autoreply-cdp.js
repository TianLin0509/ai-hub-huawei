'use strict';
// 蒸馏自己「0 条」原因条 + 分身「自动回复」开关的真实界面检查（2026-12-04）：隔离 Hub + 假 welink-cli + 合成消息，不登录、不碰真实 WeLink。
// 不装假 IPC：self-distill:* 与 avatar:* 都走真实主进程服务。快照里只有别人的消息（本人 0 条）。
// 截图：0 条原因条 → 自动回复页签（默认关）→ 风险弹层（未勾 / 已勾）→ 开启后页头「自动回复中」。1440×900 下核对无纵向滚动。
//   node tests/e2e-m4-distill-empty-autoreply-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/m4-distill-empty-autoreply-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function seed(dataDir, now) {
  const others = Array.from({ length: 6 }, (_, i) => ({ key: 'o' + i, sourceId: 'msg:p001:o' + i, conv: 'p001', account: 'p001', sender: '同事甲', mine: false, text: '手册在哪下载？' + i, at: now - (i + 1) * 600000, contentType: 'TEXT_MSG' }));
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }, { id: 'p001', name: '同事甲', group: false }], messages: { g001: [], p001: others }, meetings: [], calendar: [], mails: [], errors: [] };
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const root = path.join(dataDir, 'avatar', h16(ME)); fs.mkdirSync(root, { recursive: true });
  const base = { enabled: true, action: 'draft', atOnly: false, only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: now };
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ version: 1, paused: false, avatars: [{ ...base, id: 'vdr', tpl: 'draft', name: '帮我起草回复', kind: 'all', atOnly: true, targets: [], prefix: '我的数字分身' }] }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-auto-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seed(dataDir, Date.now());
  const result = { passed: false, testRoot: root, checks: [], shots: [], fixture: '隔离 Hub，假 welink-cli，合成消息；self-distill:* 与 avatar:* 走真实主进程' };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'm4-auto', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink.jsonl'), WELINK_STANDIN_ANY_GROUP: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261204-m4-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    const noScroll = async name => {
      const m = await c.eval(`(()=>{const p=document.getElementById('avatar-page'),k=p.querySelector('.avx-detail .avx-body');
        return{over:k?k.scrollHeight-k.clientHeight:0,root:p.scrollHeight-p.clientHeight,doc:document.documentElement.scrollHeight-innerHeight}})()`);
      assert.ok(m.over <= 1 && m.root <= 1 && m.doc <= 1, `${name} 出现滚动：${JSON.stringify(m)}`);
      return m;
    };
    await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`);
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden && !!document.querySelector('#avatar-page [data-av="self-open"]')`, 30000);
    await until(`document.querySelectorAll('#avatar-page .avx-row').length>=3`, 30000);
    await click('#avatar-page .avx-head [data-av="self-open"]');
    await until(`!!document.querySelector('[data-self-portrait] [data-av="sd-run"]:not([data-stats])')`);
    await click('[data-self-portrait] [data-av="sd-run"]:not([data-stats])');
    await until(`!!document.querySelector('[data-sd-empty]')`, 30000);
    result.emptyCode = await c.eval(`document.querySelector('[data-sd-empty]').dataset.sdEmpty`);
    result.emptyText = await c.eval(`document.querySelector('[data-sd-empty]').textContent`);
    await _waitMs(200); await shot('1-蒸馏0条-原因与下一步'); await noScroll('0 条原因条');
    result.checks.push(`点「开始蒸馏」后本人 0 条：原因条 code=${result.emptyCode}，带下一步按钮`);

    await click('#avatar-page [data-av="sel"][data-id="vdr"]');
    await click('#avatar-page [data-av="tab"][data-k="auto"]');
    await until(`(document.querySelector('[data-auto-card]')?.textContent||'').includes('已关闭（默认）')`);
    await _waitMs(300); await shot('2-自动回复页签-默认关'); result.autoTab = await noScroll('自动回复页签');
    result.checks.push('分身新页签「自动回复」：默认关闭，写清始终留给本人确认的几类');
    await click('#avatar-page [data-av="auto-open"]');
    await until(`!!document.querySelector('[data-auto-dialog]')`);
    assert.equal(await c.eval(`document.querySelector('[data-av="auto-yes"]').disabled`), true);
    await _waitMs(150); await shot('3-风险提示-未勾选');
    await click('#avatar-page [data-chg="auto-ack"]');
    await until(`!document.querySelector('[data-av="auto-yes"]').disabled`);
    await _waitMs(150); await shot('4-风险提示-已勾选');
    result.checks.push('风险弹层：未勾「我已了解」时确认按钮不可点，勾选后可点');
    await click('#avatar-page [data-av="auto-yes"]');
    await until(`!!document.querySelector('#avatar-page [data-auto-on]')`);
    await _waitMs(300); await shot('5-已开启-页头一键关闭'); await noScroll('已开启');
    const fleetFile = path.join(dataDir, 'avatar', h16(ME), 'fleet.json');
    const saved = JSON.parse(fs.readFileSync(fleetFile, 'utf8')).avatars[0].autoSend;
    assert.equal(saved.on, true); assert.ok(saved.ackAt > 0); assert.equal(saved.scope, 'dm');
    result.checks.push('确认后写入本机 fleet.json：on=true、scope=dm、记下确认时间；页头出现「自动回复中」和「关闭自动回复」');
    // 开启后顶部会短暂出现一条提示、把页面往下推，坐标点击会点偏：这里直接触发按钮的点击事件。
    await _waitMs(300); await c.eval(`document.querySelector('#avatar-page .avx-dh [data-av="auto-off"]').click()`);
    await until(`!document.querySelector('#avatar-page [data-auto-on]')`);
    assert.equal(JSON.parse(fs.readFileSync(fleetFile, 'utf8')).avatars[0].autoSend.on, false);
    result.checks.push('页头「关闭自动回复」一点即关，fleet.json 回到 on=false');
    result.passed = true;
  } catch (e) {
    result.error = e.stack || String(e);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261204-m4-失败现场.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截不到就算了 */ }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261204-m4-e2e结果.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, emptyCode: result.emptyCode, emptyText: result.emptyText, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : undefined, shots: result.shots }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
