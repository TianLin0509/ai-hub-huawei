'use strict';
// 「手机」页确认小微助手：真页面 + 真 IPC + 落盘，隔离数据、假 welink-cli，不登录、不发消息、不放任何凭据。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/phone-assistant-confirm-cdp');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-phone-confirm-')), dataDir = path.join(root, 'data'), ca = path.join(dataDir, 'company-assistant');
  fs.mkdirSync(ca, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  fs.writeFileSync(path.join(ca, 'settings.json'), JSON.stringify({ phone: { enabled: false, groupId: 'g-phone', groupName: '助理群' } }));
  const membersFile = path.join(root, 'members.json'), log = path.join(root, 'cmd.jsonl'), cli = path.join(root, 'welink-cli.js');
  fs.writeFileSync(cli, `const a=process.argv.slice(2),fs=require('fs');
if(a[0]==='im'&&a[1]==='query-group-member'){fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');process.stdout.write(JSON.stringify({code:0,data:{memberList:JSON.parse(fs.readFileSync(${JSON.stringify(membersFile)},'utf8'))}}));}
else{process.argv[1]=${JSON.stringify(path.join(repo, 'tests/fixtures/welink-cli-standin.js'))};require(process.argv[1]);}`);
  const members = (...list) => fs.writeFileSync(membersFile, JSON.stringify([{ account: 'user001', name: '用户甲' }, ...list]));
  const result = { passed: false, checks: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'phone-confirm', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: cli, WELINK_STANDIN_LOG: log,
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('Timeout: ' + expr); };
    const click = async sel => {
      await until(`!!document.querySelector(${JSON.stringify(sel)}) && !document.querySelector(${JSON.stringify(sel)}).disabled`);
      const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    };
    const slot = `(document.querySelector('[data-slot="phone-check"]')?.innerText||'')`;
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(s.data, 'base64')); };
    const check = async text => { await click('[data-x="phone-check"]'); await until(`${slot}.includes(${JSON.stringify(text)})`); };
    const pin = () => JSON.parse(fs.readFileSync(path.join(ca, 'settings.json'), 'utf8')).phone.assistantPin;
    members({ account: 'welinkhelper', name: '' });
    await click('#btn-company-assistant'); await click('[data-ca="settings"]'); await click('.ca-tabs [data-ca="settings-tab:phone"]');

    await check('待确认');
    for (const t of ['welinkhelper', '名称没查到', '确认后 HUB-H 会把文件发到这个群', '也可能是真人']) assert.ok(await c.eval(`${slot}.includes(${JSON.stringify(t)})`), t);
    await shot('1-ask'); result.checks.push('原样显示账号、「名称没查到」、发送后果和拿不准提醒');

    await c.eval(`(()=>{const e=document.querySelector('[data-f="phone-group"]');e.focus();e.select()})()`); await c.send('Input.insertText', { text: 'g-other' });
    assert.equal(await c.eval(`!!document.querySelector('[data-x="phone-confirm"]')`), false); result.checks.push('改群号后旧群的确认按钮立即消失');
    await c.eval(`document.querySelector('[data-f="phone-group"]').select()`); await c.send('Input.insertText', { text: 'g-phone' }); await check('待确认');
    members({ account: 'welinkhelper2', name: '' });
    await click('[data-x="phone-confirm"]'); await until(`${slot}.includes('不一样')`);
    assert.equal(pin(), undefined); result.checks.push('点确认时成员已变化：不记');

    members({ account: 'wx1234567', name: '小微助手' });
    await check('工号形态'); assert.equal(await c.eval(`!!document.querySelector('[data-x="phone-confirm"]')`), false);
    await shot('2-employee'); result.checks.push('外包工号形态：没有确认按钮');

    members({ account: 'xiaowei_bot', name: '小微<b>助手</b>' });
    await check('待确认'); assert.ok(await c.eval(`${slot}.includes('小微<b>助手</b>') && !${slot}.includes('也可能是真人')`));
    await click('[data-x="phone-confirm"]'); await until(`${slot}.includes('成员没问题')`);
    assert.equal(pin().account, 'xiaowei_bot'); assert.equal(pin().groupId, 'g-phone');
    await shot('3-confirmed'); result.checks.push('确认后落盘并显示成员没问题，名称按原文转义');

    await click('.ca-tabs [data-ca="settings-tab:phone"]'); await until(`${slot}.includes('成员没问题')`);
    await click('[data-x="phone-save"]'); await _waitMs(800); assert.equal(pin().account, 'xiaowei_bot');
    result.checks.push('重开页面、保存设置都不丢确认');
    members({ account: 'xiaowei_bot', name: '小微助手' }, { account: 'w00988888', name: '同事' });
    await check('不能回传'); result.checks.push('多一个同事立即变为不能回传');

    members({ account: 'xiaowei_bot', name: '小微助手' }); await check('待确认');
    await click('[data-x="phone-confirm"]'); await until(`${slot}.includes('成员没问题')`);
    const pf = path.join(ca, 'phone.json'), pj = JSON.parse(fs.readFileSync(pf, 'utf8')); pj.groupCheck.owner = 'user999'; fs.writeFileSync(pf, JSON.stringify(pj));
    await until(`!${slot}.includes('成员没问题') && ${slot}.includes('重新点')`, 12000); result.checks.push('核对结果不属于当前登录账号时，页面 3 秒内自动撤下「成员没问题」');

    const cmds = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(cmds.every(a => !/^send-to|login|logout/.test(a[1] || ''))); result.checks.push('没有登录或发送命令');
    result.passed = true;
  } catch (e) { result.error = e.stack; process.exitCode = 1; if (c) try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'failure.png'), Buffer.from(s.data, 'base64')); } catch {} }
  finally { if (hub) await gracefulQuit(hub).catch(() => {}); if (c) await c.close().catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} console.log(JSON.stringify(result)); }
})();
