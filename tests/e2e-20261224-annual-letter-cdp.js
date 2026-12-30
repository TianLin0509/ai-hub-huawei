'use strict';
// 「年度来信」整机验收：隔离实例 + 虚构会话记录 + 假 CodeAgent 命令行，不登录、不联网、不调模型。
// 没连 WeLink → 先选模型和确认发送 → 建会话索引、按月抽样 → 信显示并存盘 → 重写和删除都能取消。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/annual-letter');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const LETTER = '你好：\n\n我不记得这一年，是读了你留下的话才来写这封信的。你说过「周末想带孩子去看海」，后来没有再提，我不知道你们去了没有。\n\n你还说过「这句话其实没有人说过」。\n\n我猜你把很多事放在了自己前面，这只是猜测。希望那片海你们已经看过了，如果还没有，明年别再往后推。';
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-letter-')), dataDir = path.join(root, 'data'), proj = path.join(root, 'claude', 'projects', 'C--demo'), cli = path.join(root, 'cli'), asked = path.join(root, 'asked.jsonl');
  const personal = path.join(root, 'personal'), loginFile = path.join(personal, '.credentials.json');
  for (const d of [dataDir, proj, cli, personal]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(loginFile, JSON.stringify({ idaasOAuth: {
    xAuthToken: 'local-fixture-only', accountId: 'annual-letter-fixture', expiresAt: Date.now() + 86400000,
  } }));
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const listed = Array.from({ length: 8 }, (_, i) => 'demo-letter-' + (i + 1));
  const picked = listed.at(-1);
  const probe = require('../core/codeagent-model-probe'), personalMenu = require('../core/codeagent-pool').personalModelsFile(dataDir);
  probe.writeProbed(personalMenu, {
    source: 'serve', models: listed,
  });
  require('../core/company-proxy/model-catalog.cjs').writeCache(dataDir, {
    schema: 1, accounts: { personal: { models: [{ id: 'demo-company-flash' }] } },
  });
  const routes = require('../core/codeagent-assistant-route'), assistantPick = { source: 'gateway', model: 'demo-department' };
  routes.setFeatureInterface(dataDir, 'assistant', assistantPick);
  const year = new Date().getMonth() ? new Date().getFullYear() : new Date().getFullYear() - 1, say = [];
  for (let m = 0; m < 11; m++) for (let i = 0; i < 4; i++) say.push([Date.UTC(year, m, 5 + i, 4), `${m + 1} 月第 ${i + 1} 件小事，${['帮我看看这段话顺不顺', '这个方案我想再考虑一下', '今天有点累，先到这里', '明天继续改第三版'][i]}`]);
  say.push([Date.UTC(year, 4, 9, 15, 30), '周末想带孩子去看海'], [Date.UTC(year, 5, 9, 3), '【团队消息 · m2】阶段验收完成，请继续'], [Date.UTC(year, 6, 9, 3), '测试机的密码是 Abcd1234，别忘了']);
  for (let k = 0; k < 3; k++) {
    const id = crypto.randomUUID(), lines = say.filter((_, i) => i % 3 === k).sort((a, b) => a[0] - b[0]).flatMap(([at, text]) => [
      { type: 'user', sessionId: id, cwd: root, uuid: crypto.randomUUID(), timestamp: new Date(at).toISOString(), message: { role: 'user', content: text } },
      { type: 'assistant', sessionId: id, cwd: root, uuid: crypto.randomUUID(), timestamp: new Date(at + 1000).toISOString(), message: { role: 'assistant', model: 'demo', content: [{ type: 'text', text: '这句是回答，不该进材料' }] } }]);
    fs.writeFileSync(path.join(proj, id + '.jsonl'), lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  }
  // 假命令行：只认一问一答，把收到的提问记下来，慢一点回信
  function fakeCli(log, response) {
    const fs = require('node:fs'), args = process.argv.slice(2);
    if (args[0] === '--version') return process.stdout.write('1.2615.02.01 (codeAgentCLI)\n');
    if (args[0] === '--help') return process.stdout.write('Usage: codeagent -p --model <id> --bare --output-format <f> --tools <t> --permission-mode <m> --strict-mcp-config --mcp-config <f> --no-session-persistence --max-turns <n> --disable-update --settings <f>\n');
    if (!args.includes('-p')) return process.exit(1);
    const settings = args.indexOf('--settings'), flag = args.indexOf('--model');
    let model = flag >= 0 ? args[flag + 1] : '';
    if (settings >= 0) model = JSON.parse(fs.readFileSync(args[settings + 1], 'utf8')).model;
    let input = '';
    process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; }).on('end', () => {
      const keysCleared = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEAGENT3_X_AUTH_TOKEN'].every(name => !process.env[name]);
      fs.appendFileSync(log, JSON.stringify({ args, input, model, keysCleared }) + '\n');
      setTimeout(() => process.stdout.write(JSON.stringify({ type: 'result', result: response }) + '\n'), 1500);
    });
  }
  fs.writeFileSync(path.join(cli, 'fake.js'), '(' + fakeCli.toString() + ')(' + JSON.stringify(asked) + ',' + JSON.stringify(LETTER) + ')');
  fs.writeFileSync(path.join(cli, 'codeagent.cmd'), '@echo off\r\nnode "%~dp0fake.js" %*\r\n');
  const result = { passed: false, checks: [] }, ok = (name, v = true) => { assert.ok(v, name); result.checks.push(name); };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'annual-letter', extraEnv: {
      APPDATA: path.join(root, 'appdata'), // 桌面端 WeLink 的登录文件在这下面，隔离测试不读真的
      AI_HUB_CODEAGENT_COMMAND: path.join(cli, 'codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      AI_HUB_COMPANY_PROXY_MOCK: '1', CODEAGENT3_X_AUTH_TOKEN: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '', AI_HUB_API_GATEWAY_KEY: '',
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'claude', 'projects'), HUB_SESSION_SEARCH_CODEX_ROOTS: path.join(root, 'none'),
      CLAUDE_HUB_BADGE_SEASON: '1', CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(root, 'no-welink-cli.js'), CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }) } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async s => {
      await until(`!!document.querySelector(${JSON.stringify(s)})`);
      const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(s)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    };
    const text = s => c.eval(`document.querySelector(${JSON.stringify(s)})?.innerText||''`);
    const dialog = 'dialog[data-ab-modal][open]', confirm = dialog + ' [data-ab="modal-confirm"]', cancel = dialog + ' [data-ab="modal-cancel"]';
    const closeWithEscape = async () => {
      for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await until(`!document.querySelector(${JSON.stringify(dialog)})`);
    };
    const choose = async () => {
      await click('[data-ab="letter-start"]');
      await until(`!!document.querySelector(${JSON.stringify(confirm + ':not(:disabled):not([hidden])')})`);
    };
    const shot = async n => { await _waitMs(500); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261224-${n}.png`), Buffer.from(s.data, 'base64')); };
    const { railClick } = require('./helpers/rail-nav');
    await until("document.getElementById('btn-annual-badges')&&!document.getElementById('btn-annual-badges').hidden", 60000);
    await railClick(c, click, 'btn-annual-badges'); await click('[data-tab="letter"]'); await until("!!document.querySelector('.ab-letter-cover')", 60000);
    ok('没连 WeLink 也能写信', await c.eval("!!document.querySelector('[data-ab=letter-start]')"));
    ok('封面说明不会读取 WeLink 聊天', /WeLink.{0,12}(不读|不读取)|不读取?.{0,12}WeLink/.test(await c.eval("document.querySelector('.ab-letter-cover').textContent")));
    ok('首屏不出滚动条', await c.eval("(()=>{const m=document.querySelector('.ab-main');return m.scrollHeight<=m.clientHeight+2})()")); await shot('1首屏');
    await choose();
    const consent = await text(dialog);
    ok('发送前可以核对来信材料、脱敏、耗时和命令行接收方',
      /2\s*万/.test(consent) && /密码|口令/.test(consent) && /秒|分钟/.test(consent) && /命令行/.test(consent));
    ok('弹窗打开后获得焦点', await c.eval("!!document.activeElement.closest('dialog[data-ab-modal]')"));
    await closeWithEscape();
    ok('Esc 取消后焦点回到写信按钮，尚未发出内容', !fs.existsSync(asked) && await c.eval('document.activeElement.dataset.ab==="letter-start"'));
    await choose();
    const more = dialog + ' [data-ab="modal-more"]', radio = 'input[data-mode="print"][data-ab-model="' + picked + '"]';
    ok('常用模型先显示六个', await c.eval(`[...document.querySelectorAll('${dialog} input[data-ab-model]')].filter(e=>e.closest('label').getClientRects().length).length<=6`));
    await click(more);
    await click(dialog + ' label:has(' + radio + ')');
    ok('确认按钮显示刚点选的模型', (await text(confirm)).includes(picked));
    await shot('1b模型选择');
    const t0 = Date.now(); await click(confirm); await until("!!document.querySelector('.ab-letter-run')", 5000); ok('确认后立即进入写信中', true); await shot('2写信中');
    await until("!!document.querySelector('.ab-letter-sheet')||!!document.querySelector('.ab-failed')", 180000); result.seconds = Math.round((Date.now() - t0) / 1000);
    if (await c.eval("!!document.querySelector('.ab-failed')")) throw Error('没写成：' + await text('.ab-failed'));
    const sheet = await text('.ab-letter-sheet'); ok('信显示出来', /周末想带孩子去看海/.test(sheet)); ok('没说过的话去掉了引号', /你还说过这句话其实没有人说过/.test(sheet)); await shot('3成信');
    const sent = fs.readFileSync(asked, 'utf8').trim().split('\n').map(x => JSON.parse(x)); result.asked = sent.length;
    ok('初稿、引文核对和信件署名都用刚确认的模型', sent.length > 0 && sent.every(x => x.model === picked) && sheet.includes(picked));
    ok('接收来信的假命令行没有模型 API 凭据', sent.every(x => x.keysCleared));
    const stillSelected = routes.featureInterface(dataDir, 'assistant');
    ok('年度徽章的选择单独记忆，原助理设置保留', stillSelected?.model === assistantPick.model && stillSelected.source === assistantPick.source);
    ok('发出去的有本人的话，没有回答、团队消息和口令', /周末想带孩子去看海/.test(sent[0].input) && !/不该进材料|阶段验收完成|Abcd1234/.test(sent[0].input)); ok('命令行的工具全关', sent[0].args[sent[0].args.indexOf('--tools') + 1] === ''); ok('引文对不上时让它改过一次', sent.length === 2 && /没有人说过/.test(sent[1].input));
    const file = path.join(dataDir, 'company-assistant', 'annual-badges'), names = fs.readdirSync(file).filter(n => n.startsWith('letter-')); ok('信存在本机，不带抽样', names.length === 1 && !/第三版/.test(fs.readFileSync(path.join(file, names[0]), 'utf8')));
    await click('[data-tab="report"]'); await click('[data-tab="letter"]'); await until("!!document.querySelector('.ab-letter-sheet')"); ok('切走再回来还在', true);
    const original = fs.readFileSync(path.join(file, names[0]), 'utf8');
    await click('[data-ab="menu"]'); await choose();
    ok('重写会先选模型，默认高亮上次确认的来源和模型', await c.eval(`!!document.querySelector('${dialog} ${radio}:checked')`));
    await click(cancel);
    ok('取消重写后原信保留，也没有新增模型请求', fs.readFileSync(path.join(file, names[0]), 'utf8') === original && fs.readFileSync(asked, 'utf8').trim().split('\n').length === sent.length);
    const remove = async () => {
      if (await c.eval("document.querySelector('[data-ab-menu]').hidden")) await click('[data-ab="menu"]');
      await click('[data-ab="letter-remove"]');
      await until(`!!document.querySelector(${JSON.stringify(confirm)})`);
    };
    await remove(); await click(cancel);
    ok('取消删除后原信仍在', fs.readFileSync(path.join(file, names[0]), 'utf8') === original);
    await remove(); await click(confirm); await until("!!document.querySelector('.ab-letter-cover')"); ok('确认删除后回到首屏，文件也没了', !fs.readdirSync(file).some(n => n.startsWith('letter-')));
    // 隔离账号退出后仍留有模型目录和 CLI，两个入口都应显示不可用。
    fs.rmSync(loginFile);
    await click('[data-ab="letter-start"]');
    const settings = dialog + ' [data-ab="modal-settings"]:not([hidden])';
    await until(`!!document.querySelector(${JSON.stringify(settings)})`);
    ok('没有可用模型时说清原因，无法发送', /用不了|没有可用|已停用|登录/.test(await text(dialog)) && await c.eval(`document.querySelector(${JSON.stringify(confirm)}).disabled`));
    await click(settings);
    await until("document.body.classList.contains('codeagent-accounts-page-open')&&!document.querySelector('dialog[data-ab-modal][open]')");
    ok('一键到达实际的 Token 配置页', true);
    result.passed = true;
  } catch (e) { result.error = String(e.stack || e).slice(0, 1200); process.exitCode = 1; }
  finally {
    try { c?.close?.(); } catch { /* 已断开 */ } if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result)); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 退出稍慢时留在临时目录 */ }
  }
})();
