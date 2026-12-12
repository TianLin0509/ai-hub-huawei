'use strict';
// 三类决策卡（排队中 / 需要终端 / 结果不明）。主进程接线（P4）还没合入，结构化状态用渲染端 channelUi.store 注入，
// 会话用一个真 PowerShell 会话标成结构化 Claude——验的是界面画法与门控，不是交接本身。
//   node tests/e2e-structured-ui-shots-cdp.js <截图目录>
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || 'artifacts/structured-ui-shots');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-structured-ui-')), dataDir = path.join(root, 'data'), work = path.join(root, 'work');
  for (const p of [dataDir, work]) fs.mkdirSync(p, { recursive: true });
  const result = { passed: false, checks: [], screenshots: [], fixture: '隔离 Hub（隐藏窗口）+ 真 PowerShell 会话标成结构化 Claude；结构化状态由渲染端注入；不登录、不调模型' };
  const record = () => fs.writeFileSync(path.join(out, '20261201-ui-截图结果.json'), JSON.stringify(result, null, 2));
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'structured-ui', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: work, CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'),
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, label, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await c.eval(expr)) return; } catch { /* 页面还没好 */ } await _waitMs(150); } throw Error('timeout: ' + label); };
    const shot = async name => { await _waitMs(400); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const file = path.join(out, `20261201-ui-${name}.png`); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); result.screenshots.push(file); record(); };
    const check = text => { result.checks.push(text); record(); };

    await until(`document.readyState==='complete' && typeof channelUi==='object' && !!document.getElementById('options-settings')`, 'renderer ready');

    // ---------- 1. 设置「高级」页：默认（registry 未放开 → 置灰「验收中」） ----------
    // 设置读配置时注入「Claude、CodeAgent 已放开、Claude 已开」的夹具，另截一张可勾状态；先截真实默认。
    await c.eval(`document.getElementById('options-settings').click()`);
    await until(`!document.getElementById('config-modal').classList.contains('hidden') && !!document.getElementById('cfg-tab-accounts')`, 'settings open');
    await c.eval(`document.querySelector('[data-cfg-section="models"]').click();document.getElementById('cfg-tab-accounts').click()`);
    await until(`!!document.getElementById('cfg-structured-primary-field') && document.getElementById('cfg-structured-primary-field').getBoundingClientRect().height>0`, 'advanced tab');
    const adv = await c.eval(`(()=>{const body=document.querySelector('#config-modal .config-modal-body');const f=document.getElementById('cfg-structured-primary-field');
      const boxes=['claude','codeagent','dsh'].map(k=>{const b=document.getElementById('cfg-structured-primary-'+k);return{k,checked:b.checked,disabled:b.disabled,note:b.closest('label').querySelector('.config-structured-note').textContent}});
      const icon=f.previousElementSibling.querySelector('.field-hint-icon');
      return{scroll:body?body.scrollHeight-body.clientHeight:null,boxes,hint:icon?(icon.getAttribute('title')||icon.getAttribute('data-hub-tip')||''):'',hintHidden:getComputedStyle(f.querySelector('.config-structured-hint')).display}})()`);
    result.settings = adv; record();
    assert.ok(adv.scroll !== null && adv.scroll <= 1, '高级页一屏不滚动：' + adv.scroll);
    assert.ok(adv.boxes.every(b => !b.checked), '默认全关');
    assert.match(adv.hint, /默认关；只影响之后新建的会话；出问题自动回终端/);
    await shot('设置-高级页-默认');
    check(`设置「高级」：一屏不滚动（多出 ${adv.scroll}px），三家默认关；未放开的标「${adv.boxes.find(b => b.disabled)?.note || ''}」；说明进 ⓘ`);

    await c.eval(`document.getElementById('config-close').click()`);
    await c.eval(`(()=>{const original=ipcRenderer.invoke.bind(ipcRenderer);window.__origInvoke=original;ipcRenderer.invoke=async(ch,a)=>{const r=await original(ch,a);
      if((ch==='get-hub-config-raw'||ch==='get-hub-config')&&r&&typeof r==='object')return {...r,structuredPrimaryByKind:{claude:true,codeagent:false,dsh:false},structuredPrimaryAvailable:{claude:true,codeagent:true,dsh:false}};return r;};})()`);
    await c.eval(`document.getElementById('options-settings').click()`);
    await until(`!document.getElementById('config-modal').classList.contains('hidden')`, 'settings reopen');
    await c.eval(`document.querySelector('[data-cfg-section="models"]').click();document.getElementById('cfg-tab-accounts').click()`);
    await until(`document.getElementById('cfg-structured-primary-claude').checked===true`, 'fixture applied');
    const adv2 = await c.eval(`(()=>{const body=document.querySelector('#config-modal .config-modal-body');return{scroll:body.scrollHeight-body.clientHeight}})()`);
    assert.ok(adv2.scroll <= 1);
    await shot('设置-高级页-已放开两家');
    check('设置「高级」（夹具：Claude、CodeAgent 已放开、Claude 已开）：可勾的两家可点、DSH 置灰「验收中」，仍一屏');
    await c.eval(`document.getElementById('config-close').click()`);
    await c.eval(`ipcRenderer.invoke=window.__origInvoke`);

    // ---------- 2. 一个结构化会话 ----------
    const sid = await c.eval(`(async()=>{const r=await ipcRenderer.invoke('create-session',{kind:'powershell',opts:{title:'结构化 Claude · 界面验收'}});return r?.id||r?.session?.id||r?.sessionId||''})()`);
    assert.ok(sid, 'session created');
    await until(`sessions.has(${JSON.stringify(sid)})`, 'session in map');
    await c.eval(`(async()=>{const s=sessions.get(${JSON.stringify(sid)});s.channelPrimary='structured';await selectSession(${JSON.stringify(sid)});})()`);
    await until(`activeSessionId===${JSON.stringify(sid)}`, 'session active');
    result.session = sid; record();

    // 门控对照：同一个会话没有 channelPrimary 时「⋯」没有真实终端条目
    const plain = await c.eval(`(()=>{const s=sessions.get(${JSON.stringify(sid)});const keep=s.channelPrimary;delete s.channelPrimary;syncBackstageButton();
      const r={realTerminal:document.getElementById('backstage-control').dataset.realTerminal||'',label:document.querySelector('#btn-backstage span').textContent};s.channelPrimary=keep;syncBackstageButton();return r;})()`);
    assert.equal(plain.realTerminal, '');
    assert.equal(plain.label, '后台');
    check('门控：同一会话去掉 channelPrimary 时「⋯」没有真实终端条目、按钮仍写「后台」');

    // ---------- 3. 「⋯」菜单：打开真实终端（CodeAgent 口径带 ⓘ） ----------
    await c.eval(`(()=>{const s=sessions.get(${JSON.stringify(sid)});s.kind='codeagent';channelUi.store.apply({sessionId:${JSON.stringify(sid)},channel:'structured',phase:'active'});syncBackstageButton();})()`);
    await c.eval(`document.getElementById('btn-backstage-menu').click()`);
    await until(`!document.getElementById('backstage-menu').hidden`, 'menu open');
    const menu = await c.eval(`(()=>{const it=document.querySelector('#backstage-menu [data-backstage-action="force-pty"]');return{hidden:it.hidden,label:it.querySelector('strong').firstChild.nodeValue,desc:it.querySelector('small').textContent,info:it.querySelector('.backstage-menu-info')?.title||'',alt:getComputedStyle(document.querySelector('#backstage-menu [data-backstage-action="terminal-alt"]')).display,dots:getComputedStyle(document.querySelector('#btn-backstage-menu .backstage-more-dots')).display}})()`);
    result.menu = menu; record();
    assert.equal(menu.hidden, false); assert.equal(menu.label, '打开真实终端'); assert.match(menu.info, /完全放行/);
    assert.equal(menu.alt, 'none', '只有一个条目时第二个条目真的藏起来');

    await shot('⋯菜单-打开真实终端');
    check(`「⋯」：结构化会话出现「${menu.label}」（${menu.desc}），旁边 ⓘ：${menu.info}`);
    await c.eval(`document.getElementById('btn-backstage-menu').click()`);

    // ---------- 4. 点「后台」= 纯视图（不发任何 IPC），冷启动动画「已等待 N 秒」 ----------
    await c.eval(`applyViewMode('card')`);
    const toggle = await c.eval(`(async()=>{const calls=[];const orig=ipcRenderer.invoke;ipcRenderer.invoke=(ch,a)=>{calls.push(ch);return orig.call(ipcRenderer,ch,a);};
      const t0=performance.now();document.getElementById('btn-backstage').click();const ms=performance.now()-t0;await new Promise(r=>setTimeout(r,200));
      ipcRenderer.invoke=orig;const label=document.querySelector('#btn-backstage span').textContent;return{ms:Math.round(ms),view:currentView,label,calls:calls.filter(c=>/terminal|relay|serve|channel:takeover/.test(c))}})()`);
    result.backstageToggle = toggle; record();
    assert.equal(toggle.view, 'pty'); assert.deepEqual(toggle.calls, []);
    assert.ok(toggle.ms < 100, '切换在 100 ms 内：' + toggle.ms);
    check(`点「后台」：${toggle.ms} ms 切到工作记录视图，按钮写「${toggle.label}」，没有发任何接管 / 终端接线请求`);
    // 走 renderer 的真实入口 channelTakeover（与「⋯ → 打开真实终端」同一函数）：主进程的 channel:takeover 用桩替代——
    // 300 ms 后才推「交接中」、3.6 s 后推「到终端」再返回，复现真机时序（发起时状态仍是「结构化 · 空闲」，G07 曾因此动画从未显示）。
    await c.eval(`(()=>{const sid=${JSON.stringify(sid)};const orig=ipcRenderer.invoke;window.__takeoverStubDone=false;
      ipcRenderer.invoke=(ch,a)=>{if(ch!=='channel:takeover')return orig.call(ipcRenderer,ch,a);
        return new Promise(r=>{setTimeout(()=>channelUi.store.apply({sessionId:sid,channel:'structured',phase:'handing-off',stepDetail:'正在启动真实终端'}),300);
          setTimeout(()=>{window.__takeoverStubRelease=()=>{channelUi.store.apply({sessionId:sid,channel:'pty',phase:'active'});ipcRenderer.invoke=orig;window.__takeoverStubDone=true;r({ok:true,channel:'pty'});};},10);});};
      void channelTakeover(sid,'pty');})()`);
    await _waitMs(3300);
    const warm = await c.eval(`document.querySelector('.terminal-warmup span')?.textContent||''`);
    const warmStatus = await c.eval(`document.querySelector('.floating-input-bar .composer-status-text')?.textContent||''`);
    result.warmupStatus = warmStatus;
    result.warmup = warm; record();
    assert.match(warm, /^已等待 \d+ 秒（通常约 10 秒）$/);
    await shot('打开真实终端-已等待N秒');
    check(`打开真实终端过渡动画：「${warm}」；状态行「${warmStatus}」`);
    // 交接完成（到真实终端）：动画淡出
    await c.eval(`window.__takeoverStubRelease()`);
    await until(`!document.querySelector('.terminal-warmup')`, 'warmup gone after handoff', 3000);
    check('交接完成（channel=pty、phase=active）后动画淡出');
    await c.eval(`channelUi.store.apply({sessionId:${JSON.stringify(sid)},channel:'structured',phase:'active'});applyViewMode('card')`);
    await until(`currentView==='card'`, 'back to card');

    // ---------- 5. 三类决策卡 ----------
    const fakeUserCard = text => `(()=>{const o=document.getElementById('msg-overlay');const c=document.createElement('div');c.className='turn-card turn-user';c.dataset.sessionId=${JSON.stringify(sid)};
      const h=document.createElement('div');h.className='turn-head';const n=document.createElement('span');n.textContent='你';h.append(n);const b=document.createElement('div');b.className='turn-body';b.textContent=${JSON.stringify(text)};
      c.append(h,b);o.append(c);return c;})()`;
    // 5a 排队中：终端这一轮在跑（撤回 + 打断并发送）与 CodeAgent 服务端正忙（只打断并发送）
    await c.eval(`(()=>{channelUi.store.apply({sessionId:${JSON.stringify(sid)},channel:'pty-attached',phase:'active',outboxPending:1});
      const a=${fakeUserCard('把测试再跑一遍')};channelUi.markQueued(${JSON.stringify(sid)},a,{ok:true,queued:true,holdReason:'terminal-turn',outboxId:'o1'});
      const b=${fakeUserCard('顺便看下覆盖率')};channelUi.markQueued(${JSON.stringify(sid)},b,{ok:true,queued:true,holdReason:'serve-busy'});
      document.getElementById('msg-overlay').scrollTop=1e9;})()`);
    const queued = await c.eval(`[...document.querySelectorAll('#msg-overlay .channel-queued-chip')].map(c=>[c.textContent,[...c.parentElement.querySelectorAll('.channel-queued-action')].map(b=>b.textContent)])`);
    result.queued = queued; record();
    assert.equal(queued.length, 2);
    await shot('决策卡-排队中');
    check(`排队中：${queued.map(q => `「${q[0]}」[${q[1].join(' / ')}]`).join('；')}`);
    // 5b 需要终端
    await c.eval(`channelUi.store.apply({sessionId:${JSON.stringify(sid)},channel:'structured',phase:'active',outboxPending:0,serverQueued:0});channelUi.handleSubmitResult(${JSON.stringify(sid)},{ok:false,needsTerminal:true,command:'/login'},'/login');channelUi.paintDecisions(${JSON.stringify(sid)});document.getElementById('msg-overlay').scrollTop=1e9`);
    const nt = await c.eval(`[...document.querySelectorAll('#msg-overlay .channel-decision')].map(d=>d.dataset.kind+':'+d.querySelector('.channel-decision-title').textContent)`);
    assert.ok(nt.some(t => t.startsWith('needs-terminal')));
    await shot('决策卡-需要终端');
    check(`需要终端：${nt.join('；')}`);
    // 5c 结果不明：工具结果不明（已核对，继续）+ 可能未送达（重发）
    await c.eval(`channelUi.store.resolveNeedsTerminal(${JSON.stringify(sid)},'');channelUi.store.apply({sessionId:${JSON.stringify(sid)},channel:'structured',phase:'active',
      unknownTool:{id:'toolu_1',name:'Bash',unknownId:'u-1',epoch:1},uncertainSends:[{id:'o9',text:'把 tests 目录下失败的用例修掉再提交',why:'not-started'}]});channelUi.paintDecisions(${JSON.stringify(sid)});document.getElementById('msg-overlay').scrollTop=1e9`);
    const unk = await c.eval(`({cards:[...document.querySelectorAll('#msg-overlay .channel-decision')].map(d=>[d.dataset.kind,d.querySelector('.channel-decision-title').textContent,[...d.querySelectorAll('.channel-decision-actions button')].map(b=>b.textContent)]),status:document.querySelector('.floating-input-bar .composer-status-text')?.textContent||''})`);
    result.unknown = unk; record();
    assert.ok(unk.cards.some(c => c[0] === 'unknown-result'));
    assert.ok(unk.cards.some(c => c[0] === 'uncertain-send'));
    await shot('决策卡-结果不明');
    check(`结果不明：${unk.cards.map(c => `${c[1]} [${c[2].join(' / ')}]`).join('；')}；状态行「${unk.status}」`);

    result.passed = true; record();
    console.log(JSON.stringify({ passed: true, screenshots: result.screenshots.length, checks: result.checks }, null, 1));
  } catch (error) {
    result.error = String(error && error.stack || error); record();
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261201-ui-失败现场.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截不到 */ }
    console.error(result.error);
    process.exitCode = 1;
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch { /* 已退出 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未释放，留给系统临时目录清理 */ }
  }
})();
