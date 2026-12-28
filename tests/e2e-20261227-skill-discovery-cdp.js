'use strict';

// 真正的 Electron 入口与 IPC。只用发行包自带的技能正文和离线目录，不连接模型。
// 传入空目录作为截图输出，可选第二个参数为已脱敏的市场目录缓存所在目录。
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { marketOrigin } = require('../core/skill-plaza/agentcenter-cloud');
const { DEFAULT_DOMAIN } = require('../core/company-domain');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const repo = path.resolve(__dirname, '..');
const bundled = path.join(repo, 'core', 'codeagent-skills', 'company-team', 'SKILL.md');
const output = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'skill-view-' + Date.now()));
const catalog = process.argv[3];
const result = { source: catalog ? 'offline-cache' : 'bundled-only', counts: {}, screenshots: [], queries: {} };

// 在当前隔离实例的 CodeAgent 会话内运行真实 CLI。仅模型进程是仓内替身，无网络与真实登录。
function setupCommand(root, home, dataDir) {
  const control = path.join(root, 'control'), cwd = path.join(root, 'work');
  const pool = require('../core/codeagent-pool');
  const { writeProbed } = require('../core/codeagent-model-probe');
  for (const d of [control, cwd, path.join(root, 'scan')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.aiwork-root'), '');
  const pick = pool.addAccount(dataDir, { note: '命令回归' });
  const account = pool.accountDir(dataDir, pick);
  for (const dir of [path.join(home, '.cac'), account]) {
    const model = 'GLM-5.2-WX-Auto';
    const temp = { idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: dir === account ? 'fixture-pool' : 'fixture-personal',
      expiresAt: Date.now() + 3600e3 } };
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify(temp));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model }));
    writeProbed(path.join(dir, 'hub-models.json'), { models: [model], defaultModel: model, source: 'test-fixture' });
  }
  return { dataDir, cwd, control, account, pick, env: { AI_HUB_WORKSPACE_ROOT: cwd,
    AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    CODEAGENT_POOL_FAKE_LOG: path.join(root, 'test-cli.jsonl'), CODEAGENT_TEAM_FAKE_CONTROL_DIR: control,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan') } };
}

async function exerciseCommand(c, setup, verify, hasPlugins) {
  const { cwd, control, account, pick } = setup;
  const invoke = (name, args) => c.eval("require('electron').ipcRenderer.invoke(" + JSON.stringify(name) + ',' + JSON.stringify(args) + ')');
  const wait = async file => {
    const end = Date.now() + 65000;
    while (Date.now() < end) {
      if (fs.existsSync(file)) return;
      await sleep(150);
    }
    throw Error('技能命令未按期返回');
  };
  const log = result.commands = { stage: 'create' };
  const session = await invoke('create-session', { kind: 'codeagent',
    opts: { cwd, title: '员工助手与内网技能', codeagentAccount: 'pool', codeagentPoolPick: pick } });
  assert(session?.id && /^[a-zA-Z0-9_-]+$/.test(session.id), '测试会话未创建');
  const sid = session.id;
  log.stage = 'ready';
  await wait(path.join(control, sid + '.ready'));
  log.deployed = fs.existsSync(path.join(account, 'skills/find-skill/SKILL.md'));
  assert(log.deployed);
  const root = path.join(setup.dataDir, 'hub-rules', 'system');
  const called = fs.readFileSync(setup.env.CODEAGENT_POOL_FAKE_LOG, 'utf8').trim().split(/\r?\n/).map(x => JSON.parse(x));
  const argsList = called.filter(x => Array.isArray(x.args) && x.configDir && path.resolve(x.configDir) === path.resolve(account));
  const delivered = keys => argsList.some(x => x.args.some(arg => {
    if (typeof arg !== 'string') return false;
    if (keys.every(key => arg.includes(key))) return true;
    if (!/^rules-[\da-f]{16}\.md$/.test(path.basename(arg)) || path.resolve(path.dirname(arg)) !== path.resolve(root)) return false;
    const body = fs.readFileSync(arg, 'utf8');
    return keys.every(key => body.includes(key));
  }));
  log.prompt = delivered(['hub skill find', 'find-skill']);
  log.readPrompt = delivered(['read-intranet', 'hub w3 read', 'hub w3 search']);
  log.readSkill = fs.existsSync(path.join(account, 'skills/read-intranet/SKILL.md'));
  assert(log.readPrompt && log.readSkill, '账号缺少内网说明或新会话未收到入口');
  log.cliStarted = !!argsList.length;
  assert(log.prompt, '会话没有收到公司技能指引');
  let seq = 0;
  const exec = async (args, refuse = false, group = 'skill') => {
    const id = ++seq, req = path.join(control, sid + '.request');
    const response = path.join(control, sid + '.' + id + '.response');
    fs.writeFileSync(req + '.tmp', JSON.stringify({ id, script: 'hub', args: [group, ...args] }));
    fs.renameSync(req + '.tmp', req);
    await wait(response);
    const r = JSON.parse(fs.readFileSync(response, 'utf8'));
    if (refuse) { assert.notEqual(r.code, 0); return; }
    if (r.code !== 0) {
      const msg = r.err || r.error || '';
      log.code = r.code;
      log.issue = /只读|限制/.test(msg) ? 'permission' : /身份|会话/.test(msg) ? 'identity' : /参数|动作|用法/.test(msg) ? 'usage' : 'command';
      throw Error('会话内命令未成功');
    }
    return JSON.parse(r.out);
  };
  log.stage = 'query';
  const query = ['find', '--query', '帮我给 Claude Code 装员工助手的 company-team 技能'];
  const first = await exec(query);
  const item = first.results.find(it => it.source === 'weclaw' && it.name === 'company-team');
  log.exact = !!item?.ticket;
  assert(log.exact && first.target === 'claude');
  assert(!verify('.claude'));
  log.stage = 'install';
  const args = ['install', '--ticket', item.ticket];
  const resp = await exec(args);
  log.written = resp.status === 'written' && resp.target === 'claude' && verify('.claude') && !verify('.cac') && !verify('.agents');
  assert(log.written);
  log.stage = 'replay';
  await exec(args, true);
  log.once = true;
  const again = (await exec(query)).results.find(it => it.name === 'company-team');
  log.recorded = !!again?.installed && !again.ticket;
  assert(log.recorded);
  if (hasPlugins) {
    log.stage = 'plugins';
    const list = (await exec(['find', '--query', 'DSH 插件'])).results;
    log.plugins = list.length;
    assert(list.length > 0 && list.every(r => r.kind === 'extension' && !r.ticket));
  }
  log.stage = 'inventory';
  const inventory = await exec(['find', '--query', '本机已装', '--source', 'local']);
  const imported = inventory.results.find(it => it.name === 'company-team' && it.source === 'weclaw');
  log.crossTool = !!(imported && !imported.installed && imported.installedIn.includes('claude') &&
    inventory.results.every(it => !it.ticket));
  assert(log.crossTool, '在 CodeAgent 盘点时漏掉了仅装在 Claude Code 的技能');
  log.stage = 'local-web';
  const local = (await exec(['find', '--query', 'W3 免密', '--source', 'local'])).results;
  log.localReader = local.some(it => it.name === 'read-intranet' && it.installed && it.installedIn.includes('codeagent') && !it.ticket);
  assert(log.localReader, '没能在已装里找到内网入口');
  log.stage = 'web-boundary';
  const denied = await exec(['read', 'https://outside.invalid/'], false, 'w3');
  log.outside = denied.code;
  assert(!denied.ok && denied.code === 'not-company' && !denied.text);
  log.stage = 'done';
  log.calls = seq;
}

async function getPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function run() {
  fs.mkdirSync(output, { recursive: true });
  assert.equal(fs.readdirSync(output).length, 0, '请用新的截图目录');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hubsess-skill-discovery-'));
  const dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  const source = path.join(home, '.config', 'weclaw', 'opencode', 'skills', 'company-team');
  let hub, c;
  try {
    for (const dir of [source, dataDir, path.join(home, '.claude'), path.join(home, '.cac'), path.join(home, '.codex')]) fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(bundled, path.join(source, 'SKILL.md'));
    const setup = setupCommand(root, home, dataDir);
    const published = process.argv[4];
    let directoryItem, unicodeItem;
    for (const key of ['official', 'inner']) {
      const file = 'skill-plaza-' + key + '-v1.json';
      const record = catalog ? JSON.parse(fs.readFileSync(path.join(catalog, file), 'utf8'))
        : { ok: true, length: 0, items: [], counts: {}, origin: marketOrigin(DEFAULT_DOMAIN) };
      assert(record.ok && record.length === record.items.length && record.origin === marketOrigin(DEFAULT_DOMAIN));
      if (catalog) assert(record.length > 0);
      if (key === 'inner' && published) {
        const { cards, repos } = require('../core/skill-plaza/inner-catalog');
        const part = cards(repos.find(r => r.collections), JSON.parse(fs.readFileSync(published, 'utf8')));
        if (process.argv[5]) {
          const { collected } = JSON.parse(fs.readFileSync(process.argv[5], 'utf8'));
          const actual = repos.filter(r => !r.collections).flatMap(r => cards(r, collected[r.id]));
          record.items = [...actual, ...part];
          directoryItem = actual.find(x => x.entryUrl && x.packageCheck === 'review'
            && /^[a-z0-9-]{5,45}$/.test(x.name) && !/dsh|skill|agent/.test(x.name)
            && actual.filter(row => row.name === x.name).length === 1);
          assert(directoryItem, '没有可核对的技能目录');
          if (process.argv.includes('--unicode-entry')) {
            unicodeItem = actual.find(x => x.kind === 'skill' && x.entryUrl && x.use === 'unavailable' && /[^\x00-\x7f]/.test(x.name));
            assert(unicodeItem && !unicodeItem.packageCheck, '缺少非英文只读目录');
          }
        } else record.items = [...record.items.filter(it => it.repoName !== 'DSH'), ...part];
        record.length = record.items.length;
        result.publishCount = part.length;
      }
      // 复用旧目录只验证读取与搜索，不把历史缓存当作刚同步的市场规模。
      result.counts[key] = { length: record.length, snapshotAt: record.at || null };
      fs.writeFileSync(path.join(dataDir, file), JSON.stringify({ ...record, at: Date.now() }));
    }
    const env = { ...setup.env, CLAUDE_HUB_HOME_DIR: home, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      CLAUDE_HUB_SKILL_PLAZA_CLOUD: '1', AI_HUB_CODEAGENT_SERVE: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      AI_HUB_UPDATE_SOURCES: JSON.stringify([{ id: 'offline', name: '离线验证', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]) };
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await getPort(), windowMode: 'hidden',
      label: 'skill-discovery', extraEnv: env, extraArgs: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 35000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const wait = async (expr, timeout = 30000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(80); }
      result.timeoutState = await c.eval(`(() => {
        const p = document.querySelector('#skill-plaza-page'), first = p?.querySelector('.spz-card');
        return { selected: p?.querySelector('.spz-tools')?.value, disabled: p?.querySelector('[data-spz="rescan"]')?.disabled,
          source: first?.dataset.source, use: first?.dataset.use, cards: p?.querySelectorAll('.spz-card').length,
          buttons: [...first?.querySelectorAll('button') || []].map(e => e.dataset.spz),
          dialog: !!document.querySelector('dialog[open]'), success: !!p?.querySelector('.spz-card.ok'),
          error: !!p?.querySelector('.spz-card.bad'), note: !!p?.querySelector('.spz-note.running') };
      })()`);
      throw Error('超时 ' + expr.slice(0, 192));
    };
    const shot = async name => {
      const file = '20261227-skill-' + name + '.jpg';
      const snap = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 88 });
      fs.writeFileSync(path.join(output, file), Buffer.from(snap.data, 'base64'));
      result.screenshots.push(file);
    };
    await wait("typeof window.__skillPlazaShow==='function' && !!document.getElementById('btn-skill-plaza')");
    await sleep(900);
    const at = Date.now();
    await c.eval("document.getElementById('btn-skill-plaza').click()");
    await wait("!!document.querySelector('#skill-plaza-page .spz-card')");
    result.firstMs = Date.now() - at;
    await wait("!!document.querySelector('#skill-plaza-page [data-id^=\"cloud:skill:\"]') || document.querySelectorAll('#skill-plaza-page .spz-card').length>2");
    await sleep(catalog ? 2800 : 600);
    result.first = await c.eval("(()=>{const p=document.querySelector('#skill-plaza-page');return {width:p.clientWidth,overflow:p.scrollWidth-p.clientWidth,cards:p.querySelectorAll('.spz-card').length,chars:p.innerText.replace(/\\s/g,'').length}})()");
    await shot('first');
    for (const q of ['工时填报', '帮我装一个能填工时的技能', '员工助手 会议纪要', 'company-team']) {
      const selector = '#skill-plaza-page .spz-search';
      const t0 = Date.now();
      const cpu = await c.eval("(()=>{const t = performance.now();const e=document.querySelector('" + selector + "');e.value=" + JSON.stringify(q) + ";e.dispatchEvent(new Event('input',{bubbles:true}));return Math.ceil(performance.now()-t)})()");
      await sleep(350);
      result.queries[q] = await c.eval("(()=>{const p=document.querySelector('#skill-plaza-page');const a=[...p.querySelectorAll('.spz-card')];return {n:a.length,first:/itimes-timesheet|meeting-wenote|company-team/.test(a[0]?.dataset.id),match:a.slice(0,3).some(c=>/itimes-timesheet|meeting-wenote|company-team/.test(c.dataset.id)),over:p.scrollWidth>p.clientWidth}})()");
      result.queries[q].syncMs = cpu;
      result.queries[q].readAfterMs = Date.now() - t0;
      if (q.startsWith('帮我')) await shot('intent');
    }
    assert(Object.values(result.queries).every(r => r.n > 0 && r.match && !r.over), '真实目录检索未命中预期用途');
    assert(result.queries['帮我装一个能填工时的技能'].first, '工时填报未排第一');
    assert(result.queries['员工助手 会议纪要'].first, '会议纪要未排第一');
    const findFile = path.join(home, '.cac', 'skills', 'find-skill', 'SKILL.md');
    result.findSkill = fs.existsSync(findFile) && fs.readFileSync(findFile, 'utf8').includes('hub skill find');
    assert(result.findSkill, '内置技能没有落盘');
    const readFile = path.join(home, '.cac', 'skills', 'read-intranet', 'SKILL.md');
    result.readSkill = fs.existsSync(readFile) && fs.readFileSync(readFile, 'utf8').includes('hub w3 read');
    assert(result.readSkill, '内网阅读技能没有落盘');
    const changeTool = async tool => c.eval("(()=>{const e=document.querySelector('.spz-tools');e.value=" + JSON.stringify(tool) + ";e.dispatchEvent(new Event('change',{bubbles:true}));})()");
    const query = async q => c.eval("(()=>{const e=document.querySelector('.spz-search');e.value=" + JSON.stringify(q) + ";e.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await query('W3 免密');
    result.readCard = await c.eval("!!document.querySelector('#skill-plaza-page .spz-card[data-id=\\\"local:read-intranet\\\"]')");
    assert(result.readCard, 'W3 免密没有命中本机阅读技能');
    result.intranet = [];
    for (const words of ['能装个在内网查资料的 skill 吗', '给我找个查内网资料的技能，只看员工助手。', '在 Codex 里给我配个内网搜索的技能。']) {
      await query(words);
      const state = await c.eval(`(() => {
        const page = document.querySelector('#skill-plaza-page');
        const cards = [...page.querySelectorAll('.spz-card')];
        return { hit: /weclaw-search|内网 3MS/i.test(cards[0]?.dataset.id + ' ' + cards[0]?.innerText),
          scoped: cards.every(x => /^(weclaw|curated)/.test(x.dataset.source)),
          tool: page.querySelector('.spz-tools').value, overflow: page.scrollWidth > page.clientWidth };
      })()`);
      result.intranet.push(state);
      assert(state.hit && !state.overflow, words);
      if (words.includes('员工助手')) assert(state.scoped);
      if (words.includes('Codex')) assert.equal(state.tool, 'agents');
    }
    if (!catalog) {
      const guide = '.spz-card[data-source="curated"][data-use="unavailable"]';
      result.guideOnly = await c.eval(`(() => {
        const card = document.querySelector('${guide}');
        if (!card || card.querySelector('[data-spz="import"]')) return false;
        card.querySelector('[data-spz="detail"]').click();
        return true;
      })()`);
      assert(result.guideOnly);
      await wait("!!document.querySelector('.spz-drawer [data-spz=\"close-detail\"]')");
      assert(await c.eval(`(() => {
        const drawer = document.querySelector('.spz-drawer');
        return drawer.innerText.includes('员工助手') && drawer.innerText.includes('登录')
          && !drawer.innerText.includes('AgentCenter 插件市场') && !drawer.querySelector('[data-spz="import"]');
      })()`));
      await shot('guide');
      await c.eval("document.querySelector('.spz-drawer [data-spz=\"close-detail\"]').click()");
      const toggle = "document.querySelector('.spz-types [data-spz=\"ready\"]').click()";
      await c.eval(toggle);
      assert(await c.eval(`!document.querySelector('${guide}')`), '获取说明不应当作可直接安装的技能');
      await c.eval(toggle);
      assert(await c.eval(`!!document.querySelector('${guide}')`));
      result.guideFilter = true;
    }
    await changeTool('');
    result.shortPhrases = [];
    for (const words of ['会议纪要技能', '工时填报技能', '员工助手的会议纪要技能', '查一下员工助手的会议纪要技能', '会议纪要skill']) {
      await query(words);
      const check = await c.eval("(()=>{const p=document.querySelector('#skill-plaza-page'),rows=[...p.querySelectorAll('.spz-card')];const first=rows[0];return {n:rows.length,matched:/" + (words.includes('工时') ? '工时填报|itimes-timesheet' : '会议纪要|meeting-wenote') + "/.test(first?.dataset.id+' '+first?.innerText),over:p.scrollWidth>p.clientWidth}})()");
      result.shortPhrases.push(check);
    }
    assert(result.shortPhrases.every(r => r.n > 0 && r.matched && !r.over), '带技能后缀的短语未命中首条');
    const speech = result.sourceSpeech = { minutes: 0, lists: 0, plugins: 0 };
    for (const phrase of ['员工助手 的 会议纪要 技能', '从员工助手下载会议纪要 skill', '帮我从员工助手安装会议纪要']) {
      await query(phrase);
      assert(await c.eval("(()=>{const a=document.querySelector('#skill-plaza-page .spz-card');return /会议纪要|meeting-wenote/.test(a?.dataset.id+' '+a?.innerText)})()"));
      speech.minutes++;
    }
    for (const phrase of ['员工助手有哪些技能', '员工助手的 skill 有哪些']) {
      await query(phrase);
      assert(await c.eval("(()=>{const a=[...document.querySelectorAll('#skill-plaza-page .spz-card')];return !!a.length && a.every(x=>/^(weclaw|curated)/.test(x.dataset.source))})()"));
      speech.lists++;
    }
    const press = async (sel, redraw = false) => {
      const point = await c.eval("(()=>{const b=document.querySelector(" + JSON.stringify(sel) + ");if(!b||b.disabled||!b.getClientRects().length)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
      assert(point, '按钮不可用 ' + sel);
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      if (redraw) {
        // 同一张卡按下和松开之间收到一次同尺寸排版通知，模拟同步完成时的无变化重绘。
        result.keptControl = await c.eval("(()=>{const b=document.querySelector(" + JSON.stringify(sel) + ");window.dispatchEvent(new Event('resize'));return b.isConnected;})()");
      }
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
      if (redraw) assert.equal(result.keptControl, true, '无变化的重画替换了按下的按钮');
    };
    const ready = '.spz-types [data-spz="ready"]';
    await query('帮我给 Claude Code 装员工助手的 company-team 技能');
    result.parsedTarget = await c.eval("document.querySelector('.spz-tools').value === 'claude' && !!document.querySelector('.spz-card[data-source=\"weclaw\"]')");
    assert(result.parsedTarget, '没有识别自然语言中的来源和安装位置');
    await press(ready);
    await wait("!!document.querySelector('.spz-card[data-source=\"weclaw\"] [data-spz=\"import\"]')");
    await shot('target');
    await press(ready);
    const dest = name => path.join(home, name, 'skills', 'weclaw-company-team');
    const verify = name => fs.existsSync(path.join(dest(name), 'SKILL.md'));
    await query('company-team');
    assert(!verify('.cac') && !verify('.claude'));
    await press('.spz-card[data-source="weclaw"] [data-spz="import"]');
    await wait("!document.querySelector('[data-spz=\"rescan\"]').disabled && !!document.querySelector('.spz-card.ok,.spz-card.bad')", 70000);
    result.targetOnly = verify('.claude') && !verify('.cac');
    await shot('installed');
    assert(result.targetOnly, '目标或落盘核对失败');
    await query('查一下现在我本机装了哪些 company-team 技能，不要再装一份。');
    const installedOnly = await c.eval(`(() => {
      const p = document.querySelector('#skill-plaza-page'), rows = [...p.querySelectorAll('.spz-card')];
      const first = rows[0];
      return { count: rows.length, origin: first?.dataset.source, state: first?.dataset.use,
        target: p.querySelector('.spz-tools').value, market: !!p.querySelector('[data-spz="cloud-search"]'),
        offer: !!p.querySelector('.spz-card [data-spz="import"]'), overflow: p.scrollWidth > p.clientWidth };
    })()`);
    result.installedOnly = installedOnly;
    assert.deepEqual(installedOnly, { count: 1, origin: 'weclaw', state: 'installed',
      target: 'claude', market: false, offer: false, overflow: false });
    await query('company-team');
    await changeTool('agents');
    await wait("!!document.querySelector('.spz-card[data-source=\"weclaw\"] [data-spz=\"import\"]')");
    result.canAdd = true;
    await press('.spz-card[data-source="weclaw"] [data-spz="import"]');
    await wait("!document.querySelector('[data-spz=\"rescan\"]').disabled && !!document.querySelector('.spz-card.ok,.spz-card.bad')", 70000);
    assert(verify('.claude') && verify('.agents') && !verify('.cac'), '第二处未安装或覆盖了第一处');
    result.dualInstall = true;
    const ask = async (redraw = false) => {
      await wait("!document.querySelector('[data-spz=\"rescan\"]').disabled && !!document.querySelector('.spz-card[data-source=\"weclaw\"] [data-spz=\"remove\"]')");
      await press('.spz-card[data-source="weclaw"] [data-spz="remove"]', redraw);
      await wait("!!document.querySelector('.spz-remove[open] [data-confirm-remove]')");
      return c.eval("document.querySelector('.spz-remove p').textContent");
    };
    const confirm = async () => {
      await press('.spz-remove [data-confirm-remove]');
      await wait("!document.querySelector('dialog.spz-remove') && !document.querySelector('[data-spz=\"rescan\"]').disabled && !!document.querySelector('.spz-card[data-source=\"weclaw\"] [data-spz=\"import\"]')");
    };
    await changeTool('');
    result.scopeBoth = await c.eval("(()=>{const d=document.querySelector('.spz-card[data-source=\"weclaw\"] .spz-cd')?.textContent;return !!d && /Claude/.test(d) && /Codex/.test(d) && !/本次未装/.test(d)})()");
    const allLabel = await ask(true);
    assert(result.scopeBoth, '安装位置不一致');
    assert(/Claude/.test(allLabel) && /Codex/.test(allLabel) && !/CodeAgent/.test(allLabel), '没有列明两个实际安装位置');
    await shot('remove');
    await press('.spz-remove button:first-child');
    await wait("!document.querySelector('dialog.spz-remove')");
    assert(verify('.claude') && verify('.agents'));
    result.cancelKeptBoth = true;
    await changeTool('claude');
    const oneLabel = await ask();
    assert(/Claude/.test(oneLabel) && !/Codex|CodeAgent/.test(oneLabel));
    await confirm();
    assert(!verify('.claude') && verify('.agents') && !verify('.cac'), '移除超出指定范围');
    result.removedOne = true;
    await changeTool('agents');
    await press('[data-spz="rescan"]');
    const lastLabel = await ask();
    assert(!/Claude/.test(lastLabel) && /Codex/.test(lastLabel));
    await confirm();
    assert(!verify('.claude') && !verify('.agents') && !verify('.cac') && fs.readFileSync(path.join(source, 'SKILL.md')).equals(fs.readFileSync(bundled)));
    result.removed = true;
    if (catalog) {
      await changeTool('');
      for (const current of [directoryItem, unicodeItem].filter(Boolean)) {
        await query('内源仓库 ' + current.name);
        const selector = '.spz-card[data-source="inner"][data-use="unavailable"] [data-spz="detail"]';
        await wait("!!document.querySelector(" + JSON.stringify(selector) + ")");
        await press(selector);
        const folder = '.spz-drawer [data-spz="entry-page"]';
        await wait("!!document.querySelector(" + JSON.stringify(folder) + ")");
        result.entryControl = await c.eval("(()=>{const b=document.querySelector('.spz-drawer [data-spz=entry-page]');return b.innerText.includes('查看技能目录')&&!!document.querySelector('.spz-drawer [data-spz=repository]')&&!document.querySelector('.spz-drawer [data-spz=import]');})()");
        assert(result.entryControl);
        // 验证按钮真实发给主进程的 URL；拦在发出之前，测试环境不能打开外部浏览器。
        const before = await c.eval("(()=>{const ipc=require('electron').ipcRenderer;const saved=ipc.invoke;window.__restoreFolder=()=>{ipc.invoke=saved;delete window.__restoreFolder;delete window.__checkedFolder};const trap=function(k,...args){if(k==='open-external-url'){window.__checkedFolder=args[0];return Promise.resolve({ok:true});}return saved.call(ipc,k,...args)};ipc.invoke=trap;return ipc.invoke===trap})()");
        assert.equal(before, true);
        await press(folder);
        await wait("!!window.__checkedFolder");
        result.exactFolder = await c.eval('window.__checkedFolder===' + JSON.stringify(current.entryUrl));
        await c.eval('window.__restoreFolder()');
        assert(result.exactFolder);
        if (current === unicodeItem) result.unicodeEntry = true;
        await press('.spz-drawer [data-spz="close-detail"]');
      }
      if (published) {
        for (const phrase of ['DSH 有哪些插件', 'DSH 的插件有哪些？', '安装 DSH 的 WeLink 插件']) {
          await query(phrase);
          const probe = await c.eval("(()=>{const a=[...document.querySelectorAll('#skill-plaza-page .spz-card')];return {count:a.length,only:a.every(b=>b.dataset.source==='inner'&&b.dataset.use==='unavailable'),welink:a.some(b=>/welink/i.test(b.innerText+' '+b.dataset.id))}})()");
          assert(probe.count && probe.only && (!phrase.includes('WeLink') || probe.welink));
          speech.plugins++;
        }
      }
      await query('DSH 插件');
      result.dshView = await c.eval("!!document.querySelector('.spz-card[data-source=\"inner\"][data-use=\"unavailable\"] [data-spz=\"detail\"]')");
      await shot('plugins');
      assert(result.dshView, '缺少 DSH 原生安装要求');
      if (published) {
        await press('[data-spz="type"][data-kind="dsh-plugin"]');
        await wait("!!document.querySelector('.spz-card[data-source=\"inner\"] [data-spz=\"detail\"]')");
        await press('.spz-card[data-source="inner"] [data-spz="detail"]');
        await wait("!!document.querySelector('.spz-drawer .spz-plugin-name')");
        result.nativeOnly = await c.eval("!!document.querySelector('.spz-drawer .spz-plugin-name').value && !document.querySelector('.spz-drawer [data-spz=\"import\"]')");
        assert(result.nativeOnly);
        const input = '.spz-drawer .spz-plugin-name';
        await c.eval("document.querySelector('.spz-drawer .spz-plugin-name').scrollIntoView({block:'nearest'})");
        await press(input);
        result.selectedFullName = await c.eval("(()=>{const e=document.querySelector('.spz-drawer .spz-plugin-name');return e.readOnly && e.selectionStart===0 && e.selectionEnd===e.value.length && e.value.length>0;})()");
        result.separateProfiles = await c.eval("document.querySelector('.spz-drawer').innerText.includes('不同配置')");
        assert(result.selectedFullName && result.separateProfiles, '单击应选中全名并说明网页配置与本会话的区别');
        await shot('plugin-requirements');
      }
    }
    await exerciseCommand(c, setup, verify, !!catalog);
    result.ok = result.first.cards > 0 && result.first.overflow <= 1;
    assert(result.ok);
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub);
    if (path.dirname(root) === fs.realpathSync(os.tmpdir()) && path.basename(root).startsWith('hubsess-skill-discovery-'))
      fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 400 });
    fs.writeFileSync(path.join(output, '20261227-skill-inspect.json'), JSON.stringify(result, null, 2));
  }
}
run().then(() => console.log(JSON.stringify(result))).catch(error => { console.error(JSON.stringify(result)); console.error(error.message); process.exitCode = 1; });
