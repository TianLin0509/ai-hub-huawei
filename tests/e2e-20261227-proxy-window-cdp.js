'use strict';
// Claude PTY 路径：隔离的本机代理、命令行替身，读取实际下发的窗口。没有网络模型请求。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify;
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().on('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-budget-'));
  const [data, home, claude, cwd, bin] = ['data', 'home', 'claude', 'work', 'bin'].map(s => path.join(root, s));
  const repo = path.resolve(__dirname, '..'), account = path.join(data, 'codeagent-pool', 'accounts', 'aaaaaa1');
  for (const dir of [account, claude, cwd, bin, path.join(home, 'AppData/Roaming'), path.join(home, 'AppData/Local')]) fs.mkdirSync(dir, { recursive: true });
  const model = 'deepseek-v4.1-flash-1017';
  const checkLabel = process.argv.includes('--last-answer');
  const widthCheck = process.argv.includes('--check-composer-width');
  const handoff = widthCheck || checkLabel || process.argv.includes('--handoff');
  // 与设置页使用同一个按工具保存的开关。能识别卡片协议的 CLI 也要单独跑一次纯终端。
  const defaultsRev = require('../core/channel/registry').STRUCTURED_DEFAULTS_REV;
  fs.writeFileSync(path.join(data, 'config.json'), j({ runtime: {
    agent: 'pty', structuredPrimaryByKind: { claude: handoff, defaultsRev }, cardRunModes: { claude: 'pty' },
  } }));
  const noWindow = checkLabel ? 'GLM-5.2-WX' : 'catalog-no-window';
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  catalog.writeCache(data, { schema: 1, accounts: { aaaaaa1: {
    models: [catalog.BUILTIN.find(m => m.id === model), { id: noWindow, label: noWindow }],
  } } });
  fs.writeFileSync(path.join(data, 'codeagent-pool', 'pool.json'), j({ accounts: [{ id: 'aaaaaa1', label: 'Fixture' }] }));
  fs.writeFileSync(path.join(account, 'hub-models.json'), j({ models: [model, noWindow], defaultModel: model, at: new Date().toISOString(), source: 'serve' }));
  const budgetFile = path.join(root, 'budget.txt');
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\n"'+process.execPath+'" "%~dp0window-cli.js" %*\r\n');
  fs.writeFileSync(path.join(bin, 'window-cli.js'), `
    const fs = require('node:fs');
    if (process.argv.includes('--version')) { console.log('2.1.322 (Claude Code)'); process.exit(0); }
    if (process.argv.includes('--help')) { console.log('Usage: claude [options]\\n  --model <model>\\n  --effort <level>\\n  --permission-mode <mode>\\n  --settings <file>\\n  --mcp-config <c>\\n  --session-id <uuid>\\n  -r, --resume [value]'); process.exit(0); }
    if (process.argv.includes('stream-json')) { require(${j(path.join(__dirname, 'fixtures/claude-stream.js'))}); return; }
    if (process.env.ANTHROPIC_MODEL === ${j(noWindow)}) fs.writeFileSync(${j(budgetFile + '.next')}, process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || 'unset');
    if (process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) fs.writeFileSync(${j(budgetFile)}, process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    process.stdout.write(fs.readFileSync(${j(path.join(__dirname, 'fixtures/claude-pty-startup/20261203-claude-2.1.322-manual-mode.txt'))}, 'utf8'));
    process.stdin.resume();
  `);
  const check = (label, ok, detail) => { console.log(ok ? 'PASS' : 'FAIL', label, j(detail)); if (!ok) process.exitCode = 1; };
  const envPath = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  let hub, c;
  async function until(fn, label, timeout = 35000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await fn()) return; await wait(175); }
    throw Error('等待超时 ' + label);
  }
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'proxy-context',
      extraEnv: { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
        [envPath]: [bin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell/v1.0')].join(path.delimiter),
        CLAUDE_HUB_HOME_DIR: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(home,'.codex'), CLAUDE_HUB_E2E_FAKE_HOME: '1',
        AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'),
        AI_HUB_CODEAGENT_SERVE: '0', AI_HUB_COMPANY_PROXY_MOCK: '1', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        CLAUDE_HUB_AGENT_RUNTIME: 'pty',
        ...(handoff ? { CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: path.join(__dirname, 'fixtures', 'claude-stream.js') } : {}),
        CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
        ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 45000 });
    await until(() => c.eval(`typeof sessions!=='undefined' && typeof selectSession==='function'`), '主界面');
    if (checkLabel) await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const saved = await c.eval(`ipcRenderer.invoke('company-api:save',${j({kind:'claude',backend:'proxy',model})}).then(r=>r.ok)`);
    if (!saved) throw Error('隔离实例未切到本机测试代理');
    await until(() => fs.existsSync(path.join(data,'company-model-proxy','endpoint.json')), '代理就绪');
    // 恢复已有回答的会话。真实点击模型菜单，下一条回答到来前观察输入框旁的说明。
    const prior = checkLabel ? { fixedModel: model, actualModel: { id: model, launchModel: model } } : {};
    const sid = await c.eval(`ipcRenderer.invoke('create-session',${j({kind:'claude',opts:{cwd,model,...prior}})}).then(s=>s.id)`);
    if (!sid) throw Error('未创建终端会话');
    await until(() => c.eval(`sessions.has(${j(sid)})`), '终端会话');
    if (widthCheck) {
      await require('./helpers/check-composer-width')({ c, sid, until, wait, check });
      return;
    }
    if (process.argv.includes('--check-effort')) {
      await c.eval(`selectSession(${j(sid)});true`);
      const selector = '#terminal-panel .composer-thinking[data-interactive="1"]';
      await until(() => c.eval(`!!document.querySelector(${j(selector)})?.getClientRects().length`), '思考档按钮');
      const entries = await c.eval(`(() => {
        const button = document.querySelector(${j(selector)});
        button.click();
        return [...document.querySelectorAll('.effort-picker-menu [data-effort]')].map(e => e.dataset.effort);
      })()`);
      check('公司模型主窗口实际菜单只列可用三档', entries.length === 3 &&
        ['low', 'medium', 'high'].every(value => entries.includes(value)), entries);
      return;
    }
    if (handoff) {
      await c.eval(`selectSession(${j(sid)});true`);
      const get = () => c.eval(`(async () => {
        const id=${j(sid)}, s=sessions.get(id), m=(await ipcRenderer.invoke('get-sessions')).find(e=>e.id===id), ch=channelUi.store.get(id);
        const pick=x=>({backend:x.runtimeBackend, used:x.contextUsed, max:x.contextMax, pct:x.contextPct, src:x.contextSource});
        return {on:activeSessionId===id, route:s.companyRoute, channel:ch?.channel, phase:ch?.phase, main:pick(m), view:pick(s)};
      })()`);
      const take = async to => {
        const result = await c.eval(`ipcRenderer.invoke('channel:takeover',{sessionId:${j(sid)},to:${j(to)}})`);
        if (!result?.ok) throw Error('切换 ' + to + ' 失败 ' + (result?.code || result?.reason || ''));
        await until(async () => { const s=await get(); return s.phase==='active' && s.channel===to; }, '切换到 ' + to);
      };
      // 结构化后端从仓库的离线 Claude 回放中实际读取 get_context_usage。
      const ready = r => r.main.backend === 'claude-stream-json' && r.main.used === 12500 && r.main.max === 1000000;
      await until(async () => ready(await get()), '卡片读取工具用量');
      const start = await get();
      check('代理卡片收到本地工具读数', start.on && start.route==='proxy' && start.view.used===12500, start);
      if (checkLabel) {
        const read = () => c.eval(`(async()=>{
          const id=${j(sid)}, s=sessions.get(id), m=(await ipcRenderer.invoke('get-sessions')).find(x=>x.id===id);
          const bar=document.querySelector('.floating-input-bar[data-session-id="'+id+'"]');
          const label=bar?.querySelector('.composer-actual-model');
          return {choice:s?.currentModel?.id, fixed:m?.fixedModel, selected:m?.currentModel?.id, answer:m?.actualModel?.id,
            current:activeSessionId===id, chip:bar?.querySelector('.composer-model')?.innerText,
            hover:bar?.querySelector('.composer-model')?.title,
            label:label?.hidden?'':label?.innerText, title:label?.title, width:label?.getBoundingClientRect().width, screen:innerWidth};
        })()`);
        const click = async sel => {
          // 工具栏和菜单会在查询完成后重新排版，落点连续稳定后才按下鼠标。
          const locate = () => c.eval(`(()=>{
            const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getClientRects().length&&!x.disabled);
            if (!e) return null;
            const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
            return e.contains(document.elementFromPoint(x,y))?{x,y}:null;
          })()`);
          let point, stable = 0;
          await until(async () => {
            const next = await locate();
            stable = next && next.x===point?.x && next.y===point?.y ? stable+1 : 0;
            point = next;
            if (point && !stable) await c.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
            return stable >= 3;
          }, sel, 12000);
          for (const type of ['mousePressed','mouseReleased']) {
            await c.send('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point});
          }
        };
        const choose = async id => {
          await click('#terminal-panel .composer-model');
          await click('.model-picker-menu [data-model-id="'+id+'"]');
          await until(async () => {
            const s=await read();
            return s.selected===id && s.choice===id && s.fixed===id && s.chip?.includes(id);
          }, '切换 ' + id);
          await wait(1300); // 等工具切换完成后再核对，不能凭短暂的乐观显示通过。
          return read();
        };
        const before=await read();
        check('模型一致不重复显示', before.current && before.answer===model && before.choice===model && before.width===0, before);
        const changed=await choose(noWindow);
        check('选择已生效，上次回答仍留在原记录', changed.current && changed.fixed===noWindow && changed.choice===noWindow &&
          changed.chip?.includes(noWindow) && changed.answer===model, changed);
        check('上次回答和当前选择分开显示', changed.screen===1440 && changed.width>0 && changed.label==='上次回答：'+model &&
          changed.title===changed.label && changed.hover?.includes(changed.label), changed);
        // 窄窗口按原设计隐藏旁边的标签，仍应能从模型按钮看到原来的作答记录。
        await c.send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 900, deviceScaleFactor: 1, mobile: false });
        await until(async () => (await read()).screen===1240, '窄窗口');
        const narrow=await read();
        check('窄窗口仍可从模型按钮核对上次回答', narrow.width===0 && narrow.choice===noWindow &&
          narrow.hover?.includes(noWindow) && narrow.hover.includes('上次回答：'+model), narrow);
        await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await until(async () => (await read()).screen===1440, '恢复宽窗口');
        const back=await choose(model);
        check('选回原模型不留重复提示', back.current && back.fixed===model && back.choice===model && back.width===0, back);
        return;
      }
      await take('pty');
      await c.eval(`ipcRenderer.emit('status-event', {}, {sessionId:${j(sid)},contextMax:409600,contextUsed:40960,contextPct:10});true`);
      const term = await get();
      check('真实终端可接收状态栏用量', term.view.used===40960 && term.view.max===409600 && term.view.pct===10, term);
      await take('structured');
      await until(async () => ready(await get()), '回到卡片重新读取用量');
      await wait(800);
      const end = await get();
      check('同一个会话收回终端后用新卡片读数', end.on && end.view.used===end.main.used &&
        end.view.max===end.main.max && end.view.pct===end.main.pct && end.view.src!=='statusline', end);
      return;
    }
    const meta = await c.eval(`(()=>{const s=sessions.get(${j(sid)});return {route:s.companyRoute,agent:s.agentRuntime,runtime:s.runtimeBackend,window:s.contextMax}})()`);
    console.log('UI-state', j(meta));
    if (meta.runtime) throw Error('未切到真实终端');
    await until(() => fs.existsSync(budgetFile), '测试命令行读取启动窗口');
    const budget = Number(fs.readFileSync(budgetFile,'utf8'));
    check('真实终端子进程收到本次输入上限', meta.route==='proxy' && !meta.runtime && budget===326860, {budget,...meta});
    const read = (channel, payload) => c.eval(`(()=>{
      const sessionId=${j(sid)},s=sessions.get(sessionId);
      ipcRenderer.emit(${j(channel)},{},{sessionId,...${j(payload)}});
      return {window:s.contextMax,pct:s.contextPct,used:s.contextUsed,source:s.contextSource}
    })()`);
    const estimated = await read('session-usage-updated',{usage:{context:37097}});
    check('记录估算分母与终端一致', estimated.window===budget && estimated.pct===37097/budget*100 && estimated.source==='transcript',estimated);
    const partial = await read('status-event',{contextUsed:37097,contextMax:null,contextPct:null});
    check('空窗口不会重置分母', partial.window===budget && partial.pct===37097/budget*100,partial);
    const measured = await read('status-event',{contextUsed:37097,contextMax:409600,contextPct:9.06});
    check('收到明确上限后按工具实报', measured.window===409600 && measured.pct===9.06,measured);
    const after = await read('session-usage-updated',{usage:{context:37097}});
    check('后来的记录不覆盖工具实报', after.pct===measured.pct && after.source==='statusline',after);
    await c.eval(`ipcRenderer.invoke('rename-session',{sessionId:${j(sid)},title:'复核用量',userRenamed:true}).then(()=>true)`);
    await until(()=>c.eval(`sessions.get(${j(sid)})?.title==='复核用量'`),'重命名写回');
    const refreshed=await c.eval(`(()=>{const s=sessions.get(${j(sid)});return {window:s.contextMax,pct:s.contextPct,used:s.contextUsed}})()`);
    check('普通会话更新不能把工具实报改回启动值',refreshed.window===409600 && refreshed.pct===9.06 && refreshed.used===37097,refreshed);
    const next=await read('status-event',{contextUsed:40960,contextMax:null,contextPct:null});
    check('后续只报用量时沿用最后明确窗口',next.window===409600 && next.pct===10,next);
    // 重开沿用上次元数据，但新模型只有名称，目录没有输入预算。
    const opts = { cwd, model:noWindow, contextMax:budget };
    const other = await c.eval(`ipcRenderer.invoke('create-session',${j({kind:'claude',opts})}).then(s=>s.id)`);
    await until(() => c.eval(`sessions.has(${j(other)})`), '第二个终端会话');
    console.log('UI-state', j(await c.eval(`(()=>{
      const s=sessions.get(${j(other)});return {model:s.currentModel?.id, route:s.companyRoute, max:s.contextMax, backend:s.runtimeBackend};
    })()`)));
    await until(() => fs.existsSync(budgetFile + '.next'), '缺窗口目录对应的命令行');
    const child = fs.readFileSync(budgetFile + '.next', 'utf8');
    const changed = await c.eval(`(()=>{
      const id=${j(other)}, s=sessions.get(id);
      ipcRenderer.emit('session-usage-updated', {}, {sessionId:id, usage:{context:37097}});
      return {model:s.currentModel?.id, route:s.companyRoute, max:s.contextMax, pct:s.contextPct};
    })()`);
    check('无输入上限的模型不继承旧预算', child==='unset' && changed.route==='proxy' && changed.model===noWindow &&
      !changed.max && changed.pct===37097/200000*100, {child,...changed});
  } finally {
    c?.close?.(); if (hub) await gracefulQuit(hub);
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('launch-budget-')) fs.rmSync(root, { recursive:true, force:true, maxRetries:3 });
  }
}
main().catch(e=>{console.error('FAIL',e.message?.replace(/[A-Z]:\\\S+/ig,'[path]').slice(0,185));process.exitCode=1;});
