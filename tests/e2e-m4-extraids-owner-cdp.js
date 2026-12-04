'use strict';
// 手机设置「额外属于我的账号」换号隔离的真实界面实测（2026-12-04 审查 r3）：隔离 Hub + 假 welink-cli（本人账号 user001）。
// 模拟换号：设置里已有前一个人（x00900009）加的额外账号 00300003。按同事真实路径：助理 → 设置 → 手机。
//   1) 表单不回填前一个人的号；2) 只改别的开关保存，前一个人的号不被过户；3) 本人加号记到本人名下；4) 本人清空；
//   周边：切到分身页再回来；重开 Hub 后本人的号正常回填。
//   node tests/e2e-m4-extraids-owner-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/m4-extraids-owner-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function seed(dataDir, now) {
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }], messages: { g001: [] }, meetings: [], calendar: [], mails: [], errors: [] };
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ phone: { enabled: false, groupId: '', pushWatched: true, pushStuck: true, extraIds: ['00300003'], extraIdsOwner: 'x00900009' } }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-extra-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  seed(dataDir, Date.now());
  const result = { passed: false, testRoot: root, steps: [], shots: [], fixture: '隔离 Hub，假 welink-cli（本人 user001），设置里预置前一个人的额外账号；助理设置走真实主进程' };
  let hub, c;
  const open = async () => {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'm4-extra', extraEnv: {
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
    // 设置弹层里下半部分要往下滚才看得到（同事也要滚）：先把目标滚到视野中间。
    await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(e)e.scrollIntoView({block:'center'});return true})()`);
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
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261204-m4-extra-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
  const settingsFile = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'company-assistant', 'settings.json'), 'utf8')).phone || {};
  const openPhoneTab = async () => {
    await until(`(()=>{const b=document.getElementById('btn-company-assistant');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 40000);
    await click('#btn-company-assistant');
    // 设置弹层可能还开着（切页面回来时）：开着就直接切到「手机」页签。
    if (!(await c.eval(`!!document.querySelector('.ca-tabs')`))) await click('.ca-head-btn[data-ca="settings"]');
    // 设置弹层有进场动画：点了没切过去就再点一次。
    for (let i = 0; i < 5 && !(await c.eval(`!!document.querySelector('[data-f="phone-extraIds"]')`)); i += 1) { await _waitMs(400); await click('.ca-tabs [data-ca="settings-tab:phone"]'); await _waitMs(600); }
    await until(`!!document.querySelector('[data-f="phone-extraIds"]')`, 20000);
    await _waitMs(500);
  };
  // 这页的额外账号只给「已确认在线」的账号：先等 WeLink 登录确认（假 welink-cli 的本人账号是 user001）。
  const waitOnline = async () => {
    for (const end = Date.now() + 40000; Date.now() < end;) {
      const st = await c.eval(`(async()=>{const r=await require('electron').ipcRenderer.invoke('company-assistant:status');return r&&r.auth?r.auth.state:''})()`);
      if (st === 'online') return;
      await c.eval(`require('electron').ipcRenderer.invoke('avatar:recheck',{}).catch(()=>null),true`);
      await _waitMs(1500);
    }
    throw Error('WeLink 登录一直没确认');
  };
  const save = async () => {
    await click('[data-x="phone-save"]');
    for (const end = Date.now() + 20000; Date.now() < end;) { if (/手机设置已保存|没有保存|没有接通/.test(await c.eval(`document.body.innerText`))) break; await _waitMs(150); }
    await _waitMs(600);
  };
  const typeExtra = async value => {
    await c.eval(`(()=>{const t=document.querySelector('[data-f="phone-extraIds"]');t.focus();t.select();return true})()`);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    if (value) await c.send('Input.insertText', { text: value });
  };
  try {
    await open();
    await waitOnline();
    await openPhoneTab();
    const shown = await c.eval(`document.querySelector('[data-f="phone-extraIds"]').value`);
    await shot('1-换号后手机设置-不回填前一个人的号');
    assert.equal(shown, '', '前一个人的号不回填进表单');
    result.steps.push('换号后（设置里的额外账号属于前一个人 x00900009）打开 助理 → 设置 → 手机：额外账号框是空的，没回填前一个人的号');

    await click('[data-f="phone-pushStuck"]');
    await save();
    let s = settingsFile();
    await shot('2-只改开关保存');
    assert.deepEqual(s.extraIds, ['00300003']); assert.equal(s.extraIdsOwner, 'x00900009'); assert.equal(s.pushStuck, false);
    result.steps.push('只取消勾选「其他会话卡住等你时也推到手机」并保存：开关已保存；前一个人的号仍归他（没有被过户给现在的人）');

    await typeExtra('00400004');
    await save();
    s = settingsFile();
    await shot('3-本人加额外账号');
    assert.deepEqual(s.extraIds, ['00400004']); assert.equal(s.extraIdsOwner, 'user001');
    result.steps.push('在额外账号框填 00400004 并保存：记到当前登录账号 user001 名下');

    await typeExtra('');
    await save();
    s = settingsFile();
    await shot('4-本人清空额外账号');
    assert.deepEqual(s.extraIds, []); assert.equal(s.extraIdsOwner, undefined);
    result.steps.push('清空额外账号并保存：清掉，绑定记录一并去掉');

    // 周边 1：切到分身页再回助理
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden`, 20000);
    await _waitMs(800); await shot('5-切到分身页');
    await click('#btn-company-assistant');
    await until(`(()=>{const p=document.getElementById('avatar-page');return !p||p.hidden})()`, 20000);
    result.steps.push('切到「分身」页再切回「助理」：页面正常');
    // 周边 2：再加一个号，然后重开 Hub，设置仍在、表单回填的是本人的号
    await openPhoneTab();
    await typeExtra('00500005');
    await save();
    try { result.teardown1 = await gracefulQuit(hub); } catch (e) { result.teardown1Error = e.message; } await c.close().catch(() => {}); hub = null; c = null;
    await open();
    await waitOnline();
    await openPhoneTab();
    const again = await c.eval(`document.querySelector('[data-f="phone-extraIds"]').value`);
    await shot('6-重开Hub后手机设置');
    assert.equal(again.trim(), '00500005');
    assert.equal(settingsFile().extraIdsOwner, 'user001');
    result.steps.push('再填 00500005 保存后关掉并重开 Hub：手机设置里仍是 00500005（本人名下的号正常回填）');
    result.passed = true;
  } catch (e) {
    result.error = e.stack || String(e);
    try { if (c) { const s2 = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261204-m4-extra-失败现场.png'), Buffer.from(s2.data, 'base64')); } } catch { /* 截不到就算了 */ }
  } finally {
    if (hub) { try { result.teardown = await gracefulQuit(hub); } catch (e) { result.teardownError = e.message; } }
    if (c) await c.close().catch(() => {});
    fs.writeFileSync(path.join(out, '20261204-m4-extra-e2e结果.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, steps: result.steps, error: result.error ? String(result.error).split('\n').slice(0, 3).join(' | ') : undefined, shots: result.shots }, null, 1));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
