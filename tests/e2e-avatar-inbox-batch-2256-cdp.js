'use strict';
// #2256 分身待确认翻页 + 批量处理的真实界面检查：隔离数据目录 + 假 welink-cli + 合成的 20 条待确认，不登录、不碰真实 WeLink。
// 用法：node tests/e2e-avatar-inbox-batch-2256-cdp.js <截图目录> [before]
//   before：只截改前的待确认页并记录列表是否出纵向滚动（改前代码上跑）。
//   默认：一屏翻页 → 全选本页 → 批量忽略（二次确认、结果）→ 勾两条批量确认发送（核对假 CLI 收到的命令）。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/avatar-inbox-batch-2256'), mode = process.argv[3] || 'after';
const prefix = process.env.SHOT_PREFIX || '20261213-r9-2256';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16), N = 20;

function seed(dataDir, now) {
  const msgs = Array.from({ length: N }, (_, i) => ({ sourceId: `msg:g001:${i + 1}`, conv: 'g001', convName: '工具用户群', key: String(i + 1), at: now - (N - i) * 60000, sender: '同事' + (i + 1), account: 'c' + (i + 1), mine: false, atMe: false, text: `示例提问 ${i + 1}：导出按钮在哪里？`, contentType: 'TEXT_MSG' }));
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [{ id: 'g001', name: '工具用户群', group: true }], messages: { g001: msgs } };
  const ca = path.join(dataDir, 'company-assistant'); fs.mkdirSync(ca, { recursive: true });
  fs.writeFileSync(path.join(ca, `raw-${snap.day}.json`), JSON.stringify(snap));
  const root = path.join(dataDir, 'avatar', h16(ME)); fs.mkdirSync(path.join(root, 'agents', 'vqa'), { recursive: true });
  const av = { id: 'vqa', tpl: 'qa', name: '工具答疑', kind: 'pick', targets: [{ id: 'g001', name: '工具用户群', type: 'group', action: 'draft' }], prefix: '工具答疑分身', enabled: true, action: 'draft', atOnly: false, only: [], skip: [], persona: '我发消息很短。', notes: '', authorities: [], sources: [], backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: now };
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ version: 1, paused: false, avatars: [av] }));
  const items = Object.fromEntries(msgs.map((m, i) => {
    const id = `g001:${m.key}`, remind = i % 5 === 4;
    return [id, { id, conv: 'g001', convName: '工具用户群', group: true, account: m.account, who: m.sender, firstKey: m.key, lastKey: m.key, since: m.at, at: m.at, count: 1, text: m.text, action: remind ? 'remind' : 'draft', level: 3, state: remind ? 'remind' : 'ready', senders: [m.account], flags: [], confidence: 72, why: '已写好草稿，等你确认', basis: '历史问答', draft: remind ? '' : `在右上角菜单里（示例回答 ${i + 1}）` }];
  }));
  fs.writeFileSync(path.join(root, 'agents', 'vqa', 'state.json'), JSON.stringify({ cursor: { g001: now }, items, log: [], stats: { day: D.dayKey(now), read: N, model: N, ready: N, remind: 4, sent: 0 }, memoryLines: 10, memoryAt: now }));
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-avx-2256-')), dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const now = Date.now(), cliLog = path.join(root, 'welink-commands.jsonl'); seed(dataDir, now);
  const result = { mode, passed: false, testRoot: root, checks: [], fixture: '隔离 Hub，假 welink-cli，合成 20 条待确认；不登录、不碰真实 WeLink' };
  let hub, c;
  const stop = async () => { if (hub) { result.hubPid = hub.pid || hub.child?.pid; result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'avatar-2256', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: cliLog, WELINK_STANDIN_ANY_GROUP: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    result.hubPid = hub.pid || hub.child?.pid;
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
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `${prefix}-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); (result.shots ||= []).push(f); };
    const text = sel => c.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent||''`);
    // 列表卡片、列表区、页面三处纵向溢出（像素）。
    const scroll = () => c.eval(`(()=>{const p=document.getElementById('avatar-page'),l=p.querySelector('[data-sc="il"]'),r=p.querySelector('[data-inbox-rows]'),k=p.querySelector('.avx-body');return{card:l?l.scrollHeight-l.clientHeight:-1,rows:r?r.scrollHeight-r.clientHeight:-1,body:k.scrollHeight-k.clientHeight,doc:document.documentElement.scrollHeight-innerHeight,shown:p.querySelectorAll('[data-sc="il"] .avx-it').length}})()`);
    const sends = () => (fs.existsSync(cliLog) ? fs.readFileSync(cliLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : []).filter(a => a[1] === 'send-to-user' || a[1] === 'send-to-group');
    await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`);
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden`);
    await until(`document.querySelectorAll('#avatar-page [data-sc="il"] .avx-it').length>0`);
    await _waitMs(400);
    if (mode === 'before') {
      result.scroll = await scroll(); await shot('before');
      result.checks.push(`改前：${N} 条待确认堆成一列，列表显示 ${result.scroll.shown} 条、纵向溢出 ${result.scroll.card} 像素，只能逐条处理`);
    } else {
      let m = await scroll(); result.paged = m;
      assert.ok(m.card <= 1 && m.rows <= 1 && m.body <= 1 && m.doc <= 1, '待确认出现纵向滚动：' + JSON.stringify(m));
      assert.ok(m.shown >= 3 && m.shown < N, '没有分页：' + JSON.stringify(m));
      assert.match(await text('#avatar-page .avx-pager'), /第 1 \/ \d+ 页，共 20 条/);
      await shot('after-1-paged'); result.checks.push(`1440×900：每页 ${m.shown} 条，列表、内容区、页面都不出纵向滚动；底部翻页栏`);
      await click('#avatar-page [data-av="inbox-page"][data-d="1"]'); await until(`(document.querySelector('#avatar-page .avx-pager')?.textContent||'').includes('第 2 /')`, 3000); m = await scroll(); assert.ok(m.card <= 1 && m.rows <= 1, '第 2 页出滚动');
      await click('#avatar-page [data-av="inbox-page"][data-d="-1"]'); await until(`(document.querySelector('#avatar-page .avx-pager')?.textContent||'').includes('第 1 /')`, 3000);
      result.checks.push('翻到第 2 页再点「上一页」回到第 1 页（点一下就生效），仍一屏');
      await click('#avatar-page [data-ipick-all]'); await until(`(document.querySelector('#avatar-page .avx-bbar')?.textContent||'').includes('已选 ${m.shown} 条')`);
      await shot('after-2-picked'); result.checks.push('全选本页：每行勾上，批量栏显示已选几条，「确认发送 / 忽略」可点');
      await click('#avatar-page [data-av="batch"][data-op="drop"]');
      await until(`(document.querySelector('#avatar-page .avx-md')?.textContent||'').includes('忽略选中的')`);
      await shot('after-3-confirm'); result.checks.push('批量忽略先二次确认，写清不会发消息');
      await click('#avatar-page [data-av="confirm-yes"]');
      await until(`(document.querySelector('#avatar-page .avx-bn.b')?.textContent||'').includes('已忽略 ${m.shown} 条')`);
      assert.equal(sends().length, 0, '忽略不发任何消息');
      const left = await c.eval(`document.querySelector('#avatar-page .avx-dh .avx-ch')?.textContent||''`);
      assert.ok(left.includes(`${N - m.shown} 条`), '待确认数没刷新：' + left);
      await shot('after-4-dropped'); result.checks.push(`忽略完成：提示「已忽略 ${m.shown} 条」，待确认剩 ${N - m.shown} 条，没有发出消息`);
      // 勾两条有草稿的 + 一条提醒，批量确认发送：草稿的照发，提醒的写原因留在列表。
      const picks = await c.eval(`(()=>{const rows=[...document.querySelectorAll('#avatar-page .avx-itw')];const d=rows.filter(r=>r.textContent.includes('起草')).slice(0,2),r=rows.filter(r=>r.textContent.includes('提醒')).slice(0,1);return [...d,...r].map(x=>x.querySelector('[data-ipick]').dataset.ipick)})()`);
      assert.equal(picks.length, 3, '没找到两条草稿 + 一条提醒');
      for (const k of picks) await click(`#avatar-page [data-ipick="${k}"]`);
      await until(`(document.querySelector('#avatar-page .avx-bbar')?.textContent||'').includes('已选 3 条')`);
      await click('#avatar-page [data-av="batch"][data-op="send"]');
      await until(`(document.querySelector('#avatar-page .avx-md')?.textContent||'').includes('发送选中的 3 条草稿')`);
      const md = await text('#avatar-page .avx-md');
      assert.match(md, /将发给：工具用户群 2 条/); assert.match(md, /其中 1 条是提醒/);
      await shot('after-5a-send-confirm'); result.checks.push('批量发送二次确认写明「将发给：工具用户群 2 条」和「其中 1 条是提醒，不会发出」');
      await click('#avatar-page [data-av="confirm-yes"]');
      await until(`!!document.querySelector('#avatar-page .avx-bres')`, 60000);
      const res = await text('#avatar-page .avx-bres');
      assert.match(res, /已发送 2 条，1 条没成功/); assert.match(res, /提醒/); assert.ok(!/重试没成功/.test(res), '提醒类不进重试');
      const sent = sends(); assert.equal(sent.length, 2); assert.ok(sent.every(a => a[1] === 'send-to-group' && a[3] === 'g001' && String(a[5]).startsWith('🤖【工具答疑分身】')));
      m = await scroll(); assert.ok(m.card <= 1 && m.rows <= 1 && m.body <= 1, '结果框把列表挤出滚动：' + JSON.stringify(m));
      await shot('after-5-send-result'); result.checks.push('批量确认发送：2 条草稿逐条发到原群（带前缀），提醒那条写明原因留在列表；结果框在，列表仍一屏');
      result.after = m;
    }
    result.passed = true;
  } catch (error) {
    result.error = error.stack; result.logTail = error.logTail; process.exitCode = 1;
    if (c) try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `${prefix}-${mode}-failure.png`), Buffer.from(s.data, 'base64')); } catch {}
  } finally { await stop(); fs.writeFileSync(path.join(out, `${prefix}-${mode}-result.json`), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result)); }
})();
