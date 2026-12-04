'use strict';
// 分身页头按钮位置固定的真实界面实测（2026-12-04）：隔离 Hub + 假 welink-cli，界面与主进程都是真实代码。
// 按同事手快的真实情况：重开 Hub 10 次，每次一打开分身页、「蒸馏自己」一出现就按它当时的位置点下去，统计误触「全部暂停」的次数（应为 0）。
// 周边：最右的「全部暂停 / 恢复全部」照常可用；「新建分身」向导；切分身再回「我的画像」；1440/1200/1024 宽页头不裁不叠；删到 0 个分身后页头不留空洞。
//   node tests/e2e-m4-avatar-header-stable-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/m4-avatar-header-stable-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function seed(dataDir, now) {
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }], messages: { g001: [] }, meetings: [], calendar: [], mails: [], errors: [] };
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  const av = path.join(dataDir, 'avatar', h16(ME)); fs.mkdirSync(av, { recursive: true });
  const base = { enabled: true, action: 'draft', atOnly: false, only: [], skip: [], persona: '', notes: '', authorities: [], sources: [], backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: now };
  fs.writeFileSync(path.join(av, 'fleet.json'), JSON.stringify({ version: 1, paused: false, avatars: [{ ...base, id: 'vdr', tpl: 'draft', name: '帮我起草回复', kind: 'all', atOnly: true, targets: [], prefix: '我的数字分身' }] }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-head-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seed(dataDir, Date.now());
  const result = { passed: false, testRoot: root, steps: [], runs: [], shots: [], fixture: '隔离 Hub，假 welink-cli；分身页与主进程都是真实代码' };
  let hub, c;
  const open = async () => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'm4-head', extraEnv: {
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
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261204-m4-head-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  const fleetFile = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'avatar', h16(ME), 'fleet.json'), 'utf8'));
  const auditPauses = () => { try { return fs.readFileSync(path.join(dataDir, 'avatar', h16(ME), 'audit.jsonl'), 'utf8').split('\n').filter(l => l.includes('avatar-pause-all')).length; } catch { return 0; } };
  // 不等页面稳定：「蒸馏自己」一出现就按它当前的位置按下去（同事手快时的真实情况）。
  const quickClick = async selector => {
    await until(`!!document.querySelector(${JSON.stringify(selector)})`, 30000);
    const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    return p;
  };
  try {
    let mis = 0, ok = 0, pauses = 0;
    for (let i = 1; i <= 10; i += 1) {
      await open();
      await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 40000);
      await click('#btn-avatar');
      const p = await quickClick('#avatar-page .avx-head [data-av="self-open"]');
      await _waitMs(2500);
      const portrait = await c.eval(`!!document.querySelector('#avatar-page .avx-list [data-av="self-open"].on')`); // 左侧「我的画像」亮起才算真进了画像（不被其它空状态冒充）
      const wizard = await c.eval(`!!document.querySelector('#avatar-page .avx-md')`);
      const paused = fleetFile().paused === true || auditPauses() > 0;
      // 数据回来后「蒸馏自己」的位置：和按下去时的位置一致，才说明按钮没被挤走。
      const after = await c.eval(`(()=>{const r=document.querySelector('#avatar-page .avx-head [data-av="self-open"]').getBoundingClientRect();return Math.round(r.x+r.width/2)})()`);
      result.runs.push({ i, x: Math.round(p.x), y: Math.round(p.y), after, portrait, paused, wizard });
      if (i === 1) await shot('1-打开立即点蒸馏自己');
      if (paused) { pauses += 1; mis += 1; await shot(`误触-${i}`); break; }
      if (wizard || !portrait) { mis += 1; await shot(`点偏-${i}`); break; }
      ok += 1;
      if (i < 10) { try { await gracefulQuit(hub); } catch (e) { result.teardownErrors = (result.teardownErrors || 0) + 1; } await c.close().catch(() => {}); hub = null; c = null; }
    }
    result.steps.push(`重开 Hub 10 次，每次一打开分身页就立刻点「蒸馏自己」：点偏 ${mis} 次（其中误触「全部暂停」${pauses} 次），进到「我的画像」${ok} 次；按下时与数据回来后「蒸馏自己」的横坐标见 runs`);
    assert.equal(mis, 0, '不能点偏（包括误触全部暂停）');
    assert.equal(ok, 10);

    // 周边 1：「全部暂停」在最右，照常能用，并能恢复
    await click('#avatar-page .avx-head [data-av="pause-all"]');
    await until(`(document.querySelector('.avx-bn.r')?.textContent||'').includes('全部分身已暂停')`);
    await _waitMs(300); await shot('2-全部暂停在最右-照常可用');
    await click('#avatar-page .avx-head [data-av="pause-all"]');
    await until(`!(document.querySelector('.avx-bn.r')?.textContent||'').includes('全部分身已暂停')`);
    result.steps.push('点最右边的「全部暂停」：出现「全部分身已暂停」；再点「恢复全部」恢复');
    // 周边 2：新建分身打开向导再关掉
    await click('#avatar-page .avx-head [data-av="new"]');
    await until(`!!document.querySelector('#avatar-page .avx-md')`);
    await _waitMs(300); await shot('3-新建分身向导');
    result.steps.push('点「新建分身」：向导正常打开');
    await c.eval(`(()=>{const b=document.querySelector('#avatar-page .avx-md [data-av="wiz-close"], #avatar-page .avx-md .avx-x');if(b)b.click();return true})()`);
    // 周边 3：切到分身再回画像
    await click('#avatar-page [data-av="sel"][data-id="vdr"]');
    await until(`(document.querySelector('#avatar-page .avx-detail h2')?.textContent||'').includes('帮我起草回复')`);
    await click('#avatar-page .avx-list [data-av="self-open"]');
    await until(`!!document.querySelector('[data-self-portrait]') || !!document.querySelector('#avatar-page .avx-empty h2')`);
    result.steps.push('切到分身「帮我起草回复」再切回「我的画像」：正常');
    // 窄窗：1440 / 1200 / 1024 宽各量一次——按钮组完整在窗口内、不和状态标签重叠，「⚙ Agent」入口在状态标签左边。
    const layout = () => c.eval(`(()=>{const h=document.querySelector('#avatar-page .avx-head'),act=h.querySelector('.avx-hact'),st=h.querySelector('.avx-hstat'),fa=h.querySelector('.fa-entry');
      const r=e=>e?e.getBoundingClientRect():null,a=r(act),s=r(st),f=r(fa);
      const btns=[...act.querySelectorAll('button:not([data-slot-hold])')].map(b=>({t:b.textContent.trim(),l:Math.round(b.getBoundingClientRect().left),r:Math.round(b.getBoundingClientRect().right),w:b.scrollWidth-b.clientWidth}));
      return {iw:innerWidth,act:{l:Math.round(a.left),r:Math.round(a.right)},stat:s&&{l:Math.round(s.left),r:Math.round(s.right)},fa:f&&{l:Math.round(f.left),r:Math.round(f.right)},btns,headH:Math.round(h.getBoundingClientRect().height)}})()`);
    result.layouts = {};
    for (const w of [1440, 1200, 1024]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
      await _waitMs(600);
      const m = await layout(); result.layouts[w] = m;
      await shot(`4-页头-${w}宽`);
      assert.ok(m.act.r <= m.iw, `${w} 宽：按钮组超出窗口 ${JSON.stringify(m)}`);
      assert.ok(m.btns.every(b => b.r <= m.iw && b.w <= 1), `${w} 宽：有按钮被裁 ${JSON.stringify(m.btns)}`);
      assert.ok(!m.stat || m.stat.r <= m.act.l, `${w} 宽：状态标签压到按钮上 ${JSON.stringify(m)}`);
      assert.ok(!m.fa || !m.stat || m.fa.r <= m.stat.l + 1, `${w} 宽：「⚙ Agent」不在状态标签左边 ${JSON.stringify(m)}`);
      assert.ok(m.btns.some(b => b.t === '全部暂停'), `${w} 宽：看不到「全部暂停」`);
    }
    result.steps.push(`窄窗：1440 / 1200 / 1024 宽下按钮组都完整在窗口内、没被裁，「全部暂停」在最右；状态标签在按钮左边按省略号收缩，「⚙ Agent」在最左（各宽度位置见 layouts）`);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await _waitMs(400);
    // 0 个分身：删掉唯一的分身后，页头不留空洞、不悬空竖线
    await click('#avatar-page [data-av="sel"][data-id="vdr"]');
    await click('#avatar-page [data-av="remove"]');
    await click('#avatar-page [data-av="confirm-yes"]');
    await until(`!document.querySelector('#avatar-page [data-av="sel"][data-id="vdr"]')`, 20000);
    await until(`!document.querySelector('#avatar-page .avx-head [data-av="pause-all"]')`, 20000);
    await _waitMs(400); await shot('5-0个分身页头');
    const zero = await c.eval(`(()=>{const a=document.querySelector('#avatar-page .avx-hact');return {sep:!!a.querySelector('.avx-hsep'),hold:!!a.querySelector('[data-slot-hold]'),btns:[...a.querySelectorAll('button')].map(b=>b.textContent.trim())}})()`);
    result.zero = zero;
    assert.equal(zero.sep, false); assert.equal(zero.hold, false);
    assert.deepEqual(zero.btns, ['蒸馏自己', '反馈意见', '新建分身']);
    result.steps.push('删掉唯一的分身（0 个分身）：页头只剩「蒸馏自己 / 反馈意见 / 新建分身」，没有悬空的分隔线和空位');
    result.passed = true;
  } catch (e) {
    result.error = e.stack || String(e);
    try { if (c) { const s2 = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261204-m4-head-失败现场.png'), Buffer.from(s2.data, 'base64')); } } catch { /* 截不到就算了 */ }
  } finally {
    if (hub) { try { result.teardown = await gracefulQuit(hub); } catch (e) { result.teardownError = e.message; } }
    if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261204-m4-head-e2e结果.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, steps: result.steps, runs: result.runs, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : undefined, shots: result.shots }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
