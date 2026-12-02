'use strict';
// Issue #33 实测：分身页「上下文」页签「当前会话」卡里的启动目录——默认显示「更改」，设成普通文件夹后显示路径与说明，目录被删后显示找不到并退回。
// 复用 R64 脚本的合成数据（隔离 Hub、假 welink-cli，不碰真实 WeLink）。用法：node tests/e2e-m4-issue33-avatar-work-cwd-cdp.js [截图目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const D = require('../core/company-assistant/data');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'D:/AIWork/20261201-hubh-issues-triage-claude/shots');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const ME = 'user001', h16 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const NAMES = ['项目周会群', '午饭拼单群', '版本发布群', '工具用户群', '算法讨论群', '读书会', '羽毛球群', '项目评审群', '值班群', '部门通知群'];

function seedSnapshot(dataDir, now) {
  let n = 0;
  const m = (conv, name, account, text, ago, extra = {}) => ({ sourceId: `msg:${conv}:${++n}`, conv, convName: name, key: String(n), at: now - ago * 60000, sender: name, account, mine: account === ME, atMe: false, text, contentType: 'TEXT_MSG', displayTime: '', preview: text, ...extra });
  const groups = Array.from({ length: 30 }, (_, i) => ({ id: `g${String(i + 1).padStart(3, '0')}`, name: `${NAMES[i % NAMES.length]}${i >= NAMES.length ? Math.floor(i / NAMES.length) + 1 : ''}`, group: true }));
  const people = [['c001', '同事甲'], ['c002', '同事乙'], ['b001', '上级甲']].map(([id, name]) => ({ id, name, group: false }));
  const snap = { at: now - 120000, day: D.dayKey(now), login: { ok: true, uid: ME }, conversations: [...groups, ...people], messages: {}, meetings: [], calendar: [], mails: [], errors: [] };
  // g005 被 @ 3 次、g012 被 @ 1 次；g002（午饭拼单群）消息最多但没 @——默认起点应是 g005、g012、g002。
  snap.messages.g005 = [1, 2, 3].map(k => m('g005', groups[4].name, 'c002', `@我 帮忙看下第 ${k} 项`, 30 - k, { atMe: true }));
  snap.messages.g012 = [m('g012', groups[11].name, 'c001', '@我 明天评审', 20, { atMe: true })];
  snap.messages.g002 = Array.from({ length: 8 }, (_, k) => m('g002', groups[1].name, 'c001', `拼单 ${k}`, 50 - k));
  snap.messages.g001 = [m('g001', groups[0].name, 'c001', '周会改到下午', 60)];
  const dir = path.join(dataDir, 'company-assistant'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `raw-${snap.day}.json`), JSON.stringify(snap));
  return snap;
}
function seedLegacy(dataDir, now, snap) {
  const root = path.join(dataDir, 'avatar', h16(ME)); fs.mkdirSync(root, { recursive: true });
  const av = { id: 'vw', tpl: 'watch', name: '帮我盯消息', enabled: true, kind: 'all', action: 'remind', atOnly: false, targets: [], only: [], skip: [{ id: 'g002', name: '午饭拼单群', type: 'group' }], persona: '', notes: '', authorities: [], sources: [], prefix: '我的数字分身', backend: { account: 'auto', model: '', effort: '' }, hideModel: true, createdAt: now };
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ version: 1, paused: false, avatars: [av] }));
  const d = path.join(root, 'agents', 'vw'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ cursor: Object.fromEntries(snap.conversations.map(c => [c.id, now])), items: {}, log: [], stats: { day: D.dayKey(now) } }));
}


(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m4-i33-')), dataDir = path.join(root, 'data'), plain = path.join(root, '我的项目文件夹');
  fs.mkdirSync(dataDir); fs.mkdirSync(plain);
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const now = Date.now(), snap = seedSnapshot(dataDir, now);
  seedLegacy(dataDir, now, snap);
  const fleetFile = path.join(dataDir, 'avatar', h16(ME), 'fleet.json');
  const result = { passed: false, lines: {}, shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'm4-i33', extraEnv: {
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_ANY_GROUP: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261201-m4-issue33-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    const has = text => `[...document.querySelectorAll('#avatar-page .avx-m')].some(e=>e.textContent.includes(${JSON.stringify(text)}))`;
    const line = () => c.eval(`(()=>{const p=[...document.querySelectorAll('#avatar-page .avx-m')].find(e=>e.textContent.includes('启动目录'));if(!p)return null;p.scrollIntoView({block:'nearest'});p.style.outline='2px solid #3478f6';return JSON.stringify({text:p.textContent.trim(),buttons:[...p.querySelectorAll('button')].map(b=>b.dataset.av+':'+b.textContent.trim())})})()`).then(v => v && JSON.parse(v));
    const reopen = async () => {
      // 再点一次左栏「分身」：页面重新取状态（open() → load）。点一下若是收起，就再点一下。
      await click('#btn-avatar'); await _waitMs(400);
      if (await c.eval(`!!document.getElementById('avatar-page')?.hidden`)) await click('#btn-avatar');
      await until(`!document.getElementById('avatar-page')?.hidden`);
      await _waitMs(1200);
    };
    await until(`(()=>{const b=document.getElementById('btn-avatar');return !!b&&!b.hidden&&getComputedStyle(b).display!=='none'})()`, 40000);
    await click('#btn-avatar');
    await until(`!document.getElementById('avatar-page')?.hidden`);
    await click('#avatar-page .avx-row[data-id="vw"]');
    await click('#avatar-page .avx-tabs [data-k="ctx"]');
    await until(has('启动目录'));
    result.lines.default = await line();
    assert.match(result.lines.default.text, /分身自己的工作目录（默认）/);
    assert.ok(result.lines.default.buttons.includes('work-cwd-pick:更改'));
    await shot('1-default');

    // 等同在系统选目录对话框里选了这个普通文件夹（setWorkCwd 的产物，见 tests/unit-avatar-work-cwd-issue33.test.js）
    const fleet = JSON.parse(fs.readFileSync(fleetFile, 'utf8'));
    fleet.workCwd = { path: plain, source: 'manual', repo: false, at: Date.now() };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    await reopen();
    await until(has(plain));
    result.lines.plain = await line();
    assert.match(result.lines.plain.text, /不是公司代码仓库/);
    assert.ok(result.lines.plain.buttons.includes('work-cwd-reset:恢复默认'));
    await shot('2-plain-folder');

    fs.rmSync(plain, { recursive: true, force: true });
    await reopen();
    await until(has('找不到这个文件夹了'));
    result.lines.missing = await line();
    await shot('3-folder-missing');

    await click('#avatar-page [data-av="work-cwd-reset"]');
    await until(has('分身自己的工作目录（默认）'));
    result.lines.reset = await line();
    result.resetSaved = JSON.parse(fs.readFileSync(fleetFile, 'utf8')).workCwd === undefined;
    assert.ok(result.resetSaved, '恢复默认写回 fleet.json');
    result.passed = true;
  } catch (error) {
    result.error = error.stack; result.logTail = error.logTail; process.exitCode = 1;
    if (c) try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261201-m4-issue33-failure.png'), Buffer.from(s.data, 'base64')); } catch {}
  } finally {
    try { if (c) await c.close(); } catch {}
    if (hub) result.teardown = await gracefulQuit(hub).catch(e => String(e));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    fs.writeFileSync(path.join(out, '20261201-m4-issue33-evidence.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, lines: result.lines, error: result.error && result.error.slice(0, 500) }));
  }
})();
