'use strict';
// 本机 Outlook 邮件（2026-12-10）真实界面：隔离 Hub + 假 Outlook（tests/fixtures/fake-outlook.js，测试环境没有真实 Outlook），
// 按用户路径走：打开助理 → 顶栏「✉️ 搜全量邮件」→ 首次允许 → 徽章显示主邮箱与归档 → 关键词回车 → 结果 → 打开原件 / 送进会话 → 关抽屉；
// 回答下方的邮件出处卡与「✉️ 生成 Outlook 草稿」按钮。1440×900 下核对抽屉不出现纵向滚动。
// 用法：node tests/e2e-outlook-mail-cdp.js [截图输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { idOf } = require('../core/outlook-mail/service');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/outlook-mail-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-outlook-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'company-assistant'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  // 一条已答完的提问：回答里引用了一封归档邮件，带出处卡（模拟 AI 用 outlook_mail_search 查到后的结果）。
  const cardId = idOf('S-2024Q1', 'E2'), now = Date.now();
  fs.writeFileSync(path.join(dataDir, 'company-assistant', 'chat.json'), JSON.stringify([{ id: 'c-olm-1', q: '去年 MSG 立项评审的材料是谁发的？', state: 'done', askedAt: now - 60000, startedAt: now - 58000, answeredAt: now - 40000,
    a: `## MSG 立项评审\n\n王五在 2024-02-10 发了评审材料 [${cardId}]，附件 3 个：\n\n| 附件 | 用途 |\n|---|---|\n| 立项.pptx | 评审主材料 |\n| 纪要.docx | 会议纪要 |`,
    sources: {}, mailCards: [{ id: cardId, entryId: 'E2', storeId: 'S-2024Q1', store: '2024Q1 归档', folder: 'Inbox', subject: 'MSG 立项评审材料', sender: '王五', at: '2024-02-10T14:00:00.0000000+08:00', attachments: 3 }] }]));
  const result = { passed: false, testRoot: root, checks: [], fixture: 'isolated Hub, real renderer + IPC + service, fake Outlook adapter (no real Outlook in test env)' };
  let hub, c;
  const stop = async () => { if (hub) { result.teardown = await gracefulQuit(hub); hub = null; } if (c) { await c.close(); c = null; } };
  const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, name), Buffer.from(s.data, 'base64')); result.checks.push('screenshot ' + name); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'outlook-mail', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_PAD: '0',
      CLAUDE_HUB_OUTLOOK_MAIL: '1', CLAUDE_HUB_OUTLOOK_FAKE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };

    await click('#btn-company-assistant');
    // 回答下的出处卡和草稿按钮
    await until(`!!document.querySelector('.ca-mail-card')`);
    const card = await c.eval(`document.querySelector('.ca-mail-card').textContent.replace(/\\s+/g,' ').trim()`);
    assert.match(card, /\[2024Q1 归档\]\s*2024-02-10\s*王五 · 《MSG 立项评审材料》 · 📎3/);
    assert.ok(await c.eval(`!!document.querySelector('[data-ca^="outlook-draft:c-olm-1"]')`), 'draft button under the answer');
    assert.match(await c.eval(`document.querySelector('.ca-answer .ca-src-tag')?.textContent || ''`), /邮件 · 王五 · MSG 立项评审材料/);
    assert.equal(await c.eval(`document.querySelector('.ca-answer .ca-src-tag')?.getAttribute('title') || ''`), '在 Outlook 打开原邮件');
    result.checks.push('answer: mail source card [archive] date sender · 《subject》 · 📎N, inline [olm:] tag labelled with Outlook open title, draft button present');
    await c.eval(`document.querySelector('.ca-mail-card').scrollIntoView({block:'center'})`);
    await shot('20261210-outlook-answer-card-draft.png');
    await click(`[data-ca="outlook-open:c-olm-1|${cardId}"]`);
    await click('[data-ca^="outlook-draft:c-olm-1"]');
    await _waitMs(800);
    result.checks.push('clicked 在 Outlook 打开原邮件 and 生成 Outlook 草稿 (fake adapter; no send path exists)');

    // 抽屉：首次允许 → 徽章 → 关闭检索后入口仍在 → 重新打开 → 挂载前展示路径确认 → 搜索
    assert.equal(await c.eval(`document.querySelector('[data-slot="outlook-btn"]').hidden`), false, 'head button visible when classic Outlook detected');
    await click('[data-ca="outlook-drawer"]');
    await until(`!!document.querySelector('.cao-consent [data-cao="allow"]')`);
    await shot('20261210-outlook-drawer-consent.png');
    await click('.cao-consent [data-cao="allow"]');
    await until(`!!document.querySelector('.cao-form')`);
    await until(`document.querySelector('.cao-badges').textContent.includes('主邮箱')`);
    const badges = await c.eval(`document.querySelector('.cao-badges').textContent`);
    assert.match(badges, /✓ 主邮箱/); assert.match(badges, /归档 \(6 个\)/); assert.match(badges, /1 个打不开/); assert.match(badges, /发现 1 个未挂载历史归档/);
    result.checks.push('first use: consent → badges ✓ 主邮箱 / ✓ … 归档 (6 个) / ⚠ 1 个打不开 / 发现 1 个未挂载历史归档');

    // 关闭检索后顶栏「搜全量邮件」入口仍在，且能再次点开并重新打开
    await click('[data-cao="disable"]');
    await until(`!!document.querySelector('.cao-consent [data-cao="allow"]')`);
    await click('[data-cao="close"]');
    await until(`!document.querySelector('.cao-drawer')`);
    await _waitMs(300);
    assert.equal(await c.eval(`document.querySelector('[data-slot="outlook-btn"]').hidden`), false, 'head button stays visible after disabling retrieval');
    await click('[data-ca="outlook-drawer"]');
    await until(`document.querySelector('.cao-consent [data-cao="allow"]')?.textContent?.includes('重新打开')`);
    await click('.cao-consent [data-cao="allow"]');
    await until(`!!document.querySelector('.cao-form')`);
    await until(`document.querySelector('.cao-badges').textContent.includes('主邮箱')`);
    result.checks.push('disable retrieval keeps top-bar button visible and allows re-enabling from drawer');

    // 一键纳入检索：先展示 .pst 路径确认清单，取消不挂载
    await click('[data-cao="mount"]');
    await until(`!!document.querySelector('[data-cao-mount-confirm]')`);
    const confirmText = await c.eval(`document.querySelector('[data-cao-mount-confirm]').textContent`);
    assert.match(confirmText, /2023Q4\.pst/);
    await click('[data-cao="mount-cancel"]');
    await until(`!document.querySelector('[data-cao-mount-confirm]')`);
    result.checks.push('mount shows .pst path confirmation list before mounting');

    // 未手动设工作目录时点提取附件，直接落盘到下载目录\Hub-Outlook附件（开箱即用不弹设置）
    await click('.cao-form input[name="keyword"]');
    await c.send('Input.insertText', { text: 'rrm' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(`document.querySelectorAll('.cao-row').length===2`);
    const status = await c.eval(`document.querySelector('.cao-status').textContent`);
    assert.match(status, /命中 2 封/); assert.match(status, /加密 归档 加密或异常，已跳过/);
    const noScroll = await c.eval(`(()=>{const d=document.querySelector('.cao-drawer');return d.scrollHeight<=d.clientHeight+2})()`);
    assert.equal(noScroll, true, 'drawer fits one screen at 1440×900');
    result.noVerticalScroll1440 = noScroll;
    await shot('20261210-outlook-drawer-results.png');
    await click('.cao-row [data-cao^="extract:"]');
    await _waitMs(500);
    await click('.cao-row [data-cao^="open:"]');
    await _waitMs(500);
    // 送进会话：抽屉关闭、DOM 清空，问题进入提问列表
    await click('.cao-row [data-cao^="chat:"]');
    await until(`!document.querySelector('.cao-drawer')`);
    assert.equal(await c.eval(`document.querySelector('[data-slot="panel"]').innerHTML`), '', 'drawer DOM cleared on close');
    await until(`[...document.querySelectorAll('.ca-turn.user .ca-bubble')].some(e=>e.textContent.includes('总结这封邮件'))`);
    result.checks.push('drawer: Enter search → 2 hits, skipped encrypted archive reported, open original, send to chat closes drawer and clears DOM');
    await shot('20261210-outlook-sent-to-chat.png');
    result.passed = true;
  } catch (error) {
    result.error = error.stack || error.message;
    try { if (c) await shot('20261210-outlook-failure.png'); } catch { /* 截图失败不影响报告 */ }
  } finally {
    await stop();
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.length, error: result.error?.split('\n')[0] }));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    process.exit(result.passed ? 0 : 1);
  }
})();
