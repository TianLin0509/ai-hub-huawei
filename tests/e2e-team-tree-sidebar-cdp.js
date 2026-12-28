'use strict';
// 多级负责人树 · 侧栏（2026-12-10）：隔离 Hub（后台窗口、独立数据目录、独立 CDP 端口）+ CDP 真实鼠标键盘。
// 样例会话只在渲染层造（不起 CLI、不调模型）。默认在页面里注入一个按接口约定形状的 team:* 内存桩（只存在于本测试注入的页面里，
// 不进生产路径）；加 --real 时不注入桩，走真实主进程接口（组队后端合入后用）。
// 核对：① 没有组队时不发 team:tree；② Ctrl 多选 → 右键「新建负责人统筹所选」就地填标题与目标 → 两级；
// ③ 新负责人再挂到另一个负责人下 → 三级，中层可折叠，折叠后出现「决策 N」角标与子树最要紧状态；
// ④ 挂接被拒时原因就地写在小面板里；⑤「移到顶层」复原并带撤销；⑥ 不在树里的会话不画五态；⑦ 1440×900 无纵向滚动、行高不变。
// 用法：node tests/e2e-team-tree-sidebar-cdp.js [输出目录] [--real]
// --real：真实组队后端（PowerShell 会话当成员与负责人，只在隔离实例放行），核对无号失败终态、三级、右键挂接、超 3 级被拒、五态与 state5 一致、移到顶层与撤销。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2), flags = new Set(args.filter(a => a.startsWith('--')));
const REAL = flags.has('--real');
// 会话栏 S2（单行极简 + 悬停展开，v5.6.303 起默认开）：--s2-off 关掉跑一遍原版。
const S2ON = !flags.has('--s2-off');
const MODE = S2ON ? 'S2开' : 'S2关';
const out = path.resolve(args.find(a => !a.startsWith('--')) || path.join(__dirname, '../artifacts/team-tree-sidebar' + (REAL ? '-real' : '')));
fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-tree-'));
const checks = [], shots = [];
const ok = label => { checks.push(label); console.log('PASS ' + label); };
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// 接口约定形状的内存桩：A 的下级 = A 队 members[]；校验无环、深度 ≤3、一个会话只属于一个上级；team:tree 按会话状态给五态。
const STUB = String.raw`(()=>{
  const ipc=require('electron').ipcRenderer;
  const teams=new Map();const calls=[];window.__treeStubCalls=calls;window.__treeStubTeams=teams;window.__treeStubFail='';
  const parentOf=sid=>{for(const t of teams.values())if(t.members.some(m=>m.sid===sid&&m.status!=='dismissed'))return t.leadSid;return null};
  const kids=sid=>(teams.get(sid)?.members||[]).filter(m=>m.status!=='dismissed').map(m=>m.sid);
  const depth=sid=>{let d=1,p=parentOf(sid);while(p){d++;p=parentOf(p)}return d};
  const height=sid=>1+Math.max(0,...kids(sid).map(height));
  const inSub=(r,sid)=>r===sid||kids(r).some(k=>inSub(k,sid));
  const emit=lead=>{const t=teams.get(lead);if(t&&!t.members.length&&!t.registered)teams.delete(lead);ipc.emit('team:changed',{},{leadSid:lead,team:teams.get(lead)||null})};
  const detach=sid=>{const p=parentOf(sid);if(!p)return null;const t=teams.get(p);t.members=t.members.filter(m=>m.sid!==sid);emit(p);return p};
  const attach=(parentSid,sids)=>{const r={ok:true,attached:[],moved:[],rejected:[],warnings:[]};
    for(const sid of sids){
      if(window.__treeStubFail){r.rejected.push({sid,reason:window.__treeStubFail,code:'depth'});continue}
      if(sid===parentSid||inSub(sid,parentSid)){r.rejected.push({sid,reason:'会形成环：目标在它的下级里',code:'cycle'});continue}
      if(depth(parentSid)+height(sid)>3){r.rejected.push({sid,reason:'会超过 3 级',code:'depth'});continue}
      const from=parentOf(sid);if(from===parentSid)continue;if(from){detach(sid);r.moved.push({sid,from})}
      let t=teams.get(parentSid);if(!t){t={leadSid:parentSid,members:[],plans:[]};teams.set(parentSid,t)}
      t.members.push({sid,memberId:'m'+(t.members.length+1),status:'working'});r.attached.push(sid)}
    if(r.attached.length)emit(parentSid);return r};
  const own=sid=>{const s=sessions.get(sid)||{};if(window.__treeStubState&&window.__treeStubState[sid])return window.__treeStubState[sid];
    if(s.pendingQuestion)return 'decision';if(s.cliRuntime&&s.cliRuntime.state==='running')return 'work';return kids(sid).length?'wait':'done'};
  const tree=()=>{const out=[];const roots=[...teams.keys()].filter(id=>!parentOf(id));
    const walk=(sid,p,d)=>{const n={sid,parentSid:p,depth:d,isLead:teams.has(sid),memberId:(p&&teams.get(p).members.find(m=>m.sid===sid)?.memberId)||null,title:(sessions.get(sid)||{}).title||sid,state5:own(sid),rollup:null,oneLine:'测试桩一句话',detail:own(sid)==='decision'?'wait':own(sid)==='work'?'run':'idle',lastActivityAt:Date.now()};out.push(n);for(const k of kids(sid))walk(k,sid,d+1)};
    for(const r of roots)walk(r,null,1);return out};
  const inv=ipc.invoke.bind(ipc);
  ipc.invoke=(ch,a={},...rest)=>{
    if(/^team:/.test(ch))calls.push(ch);
    if(ch==='team:attach-sessions')return new Promise(res=>setTimeout(()=>res({ok:true,result:attach(a.parentSid,a.sids||[])}),400));
    if(ch==='team:detach-session'){const from=detach(a.sid);return Promise.resolve({ok:true,result:{ok:true,sid:a.sid,from}})}
    if(ch==='team:create-parent'&&window.__treeStubCreateFail)return new Promise(res=>setTimeout(()=>res({ok:true,result:{ok:false,attached:[],rejected:[],note:window.__treeStubCreateFail}}),1500));
    if(ch==='team:create-parent')return new Promise(res=>setTimeout(()=>{const sid='fx-new-'+calls.length;
      window.__hubE2E.addFakeSessions([{id:sid,kind:'codeagent',title:a.title||'新负责人',lastMessageTime:Date.now()}]);
      teams.set(sid,{leadSid:sid,members:[],plans:[],registered:true});const r=attach(sid,a.sids||[]);res({ok:true,result:{ok:true,sessionId:sid,attached:r.attached,rejected:r.rejected,warnings:r.warnings}})},1500));
    if(ch==='team:tree')return Promise.resolve({ok:true,result:tree()});
    if(ch==='team:list')return Promise.resolve({ok:true,result:[...teams.values()]});
    return inv(ch,a,...rest)};
  return true})()`;

let hub, c;
(async () => { try {
  hub = await launchIsolatedHub({ dataDir: path.join(root, 'data'), port: await freePort(), windowMode: 'background', label: 'team tree sidebar',
    extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(root, 'home'), DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' } });
  c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/i.test(t.url || ''));
  const until = async (expr, label, ms = 20000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await c.eval(expr).catch(() => null); if (v) return v; await sleep(150); } throw Error('timeout: ' + label + ' last=' + j(v)); };
  const shot = async name => { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 860 }); await sleep(500); const r = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, /^20261210-/.test(name) ? `${name}.png` : `20261210-m2-侧栏树-${MODE}-1440x900-${name}.png`); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); shots.push(f); console.log('SHOT ' + f); };
  const center = sel => until(`(()=>{const e=__q(${j(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return r.width?{x:Math.round(r.x+Math.min(r.width/2,90)),y:Math.round(r.y+r.height/2)}:null})()`, 'visible ' + sel, 8000);
  const mouse = (type, p, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra });
  const click = async (sel, { button = 'left', modifiers = 0 } = {}) => { const p = await center(sel); await mouse('mouseMoved', p, { modifiers });
    await mouse('mousePressed', p, { button, clickCount: 1, modifiers, buttons: button === 'left' ? 1 : 2 }); await mouse('mouseReleased', p, { button, clickCount: 1, modifiers }); await sleep(150); };
  const type = async text => { await c.send('Input.insertText', { text }); await sleep(80); };
  const S = id => `#session-list .session-item[data-session-id="${id}"]`;
  const menu = async (id, action) => { await click(S(id), { button: 'right' }); await until(`(()=>{const b=document.querySelector('#context-menu [data-action="${action}"]');return !!b&&getComputedStyle(b).display!=='none'})()`, 'menu item ' + action, 5000);
    // 菜单在下一帧才挪进视口（placeMenuInViewport）：等位置稳定再点，免得点到挪动前的空处。
    await sleep(250); await click(`#context-menu [data-action="${action}"]`); };
  await until('!!window.__hubE2E && typeof renderSessionList==="function" && !!window.__sidebarTree', 'renderer + sidebar tree');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // 按 S2 开关重载一次页面，核对开关真的生效。
  await c.eval(`(()=>{window.__e2eBeforeReload=1;localStorage.setItem('hubSidebarS2',${j(S2ON ? 'on' : 'off')});setTimeout(()=>location.reload(),50);return 1})()`).catch(() => {});
  await until('!window.__e2eBeforeReload && !!window.__hubE2E && typeof renderSessionList==="function" && !!window.__sidebarTree', 'renderer after reload', 40000);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  console.log('S2DBG', await c.eval(`JSON.stringify([localStorage.getItem('hubSidebarS2'),document.documentElement.dataset.sidebarS2||null,!!document.querySelector('.s2-row'),location.href.slice(-60)])`));
  assert.equal(await c.eval(`document.documentElement.hasAttribute('data-sidebar-s2')`), S2ON, 'S2 开关生效：' + MODE);
  ok('会话栏模式：' + MODE);
  // 侧栏里同一会话可能还有藏着的副本（助理页签的后台分组），一律取看得见的那一行。
  await c.eval(`window.__q=sel=>[...document.querySelectorAll(sel)].find(e=>e.getClientRects().length)||null;1`);
  // 两种布局现在共用多选和菜单，单行右键仍用 #context-menu。
  const createFromPair = async () => {
    const items = await until(`(()=>{const m=__q('#sidebar-s2-menu');return m&&[...m.querySelectorAll('.s2-menu-item')].filter(b=>b.getClientRects().length).map(b=>[b.textContent,[...m.children].indexOf(b)+1])})()`, 'multi menu', 5000);
    const labels = items.map(([text]) => text);
    assert.ok(labels.includes('新建负责人统筹所选（2）') && labels.includes('挂到负责人下面…（2）') && !labels.includes('移到顶层'), '多选菜单：' + j(labels));
    const [, index] = items.find(([text]) => text === '新建负责人统筹所选（2）');
    await click(`#sidebar-s2-menu .s2-menu-item:nth-child(${index})`);
  };
  if (!REAL) await c.eval(STUB);
  if (REAL) {
    // —— 真实后端：不注入接口桩。会话用隔离实例里的 PowerShell（后端 CLAUDE_HUB_E2E=1 放行，不登录 AI、不花 token）。——
    // 只在页面里给 ipcRenderer.invoke 加一层计数（原样转发），用来核对零怠速与重取次数。
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;const inv=ipc.invoke.bind(ipc);const calls=[];window.__treeRealCalls=calls;
      ipc.invoke=(ch,...a)=>{if(/^team:/.test(ch))calls.push(ch);return inv(ch,...a)};return 1})()`);
    const rshot = async name => { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1300, y: 860 }); await sleep(500); const r = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261210-m2-real-侧栏树-1440x900-${name}.png`); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); shots.push(f); console.log('SHOT ' + f); };
    const work = path.join(root, 'work'); fs.mkdirSync(work, { recursive: true });
    const people = [['ps-a1', '接口联调-鉴权'], ['ps-a2', '接口联调-网关'], ['ps-a3', '接口联调-计费'], ['ps-x1', '文档整理'], ['ps-x3', '周报改稿']];
    for (const [id, title] of people) {
      const sid = await c.eval(`require('electron').ipcRenderer.invoke('create-session',${j({ kind: 'powershell', opts: { cwd: work, id, title } })}).then(s=>s&&s.id)`);
      assert.equal(sid, id, '建出真实会话 ' + id);
    }
    await c.eval(`(()=>{for(const [id,t] of ${j(people)}){const s=sessions.get(id);if(s){s.title=t;s.userRenamed=true}}renderSessionList();return 1})()`);
    await until(`!!__q(${j(S('ps-x3'))})`, 'real rows');
    const realTree = () => c.eval(`require('electron').ipcRenderer.invoke('team:tree',{}).then(r=>r&&r.ok?r.result:null)`);
    const rfacts = () => c.eval(`(()=>{const rows=[...document.querySelectorAll('#session-list .session-item[data-session-id]')].filter(e=>e.getClientRects().length);
      return {rows:rows.map(e=>({id:e.dataset.sessionId,lvl:e.dataset.treeLevel||'',dot:e.querySelector('[data-state5]')?.dataset.state5||'',h:Math.round(e.getBoundingClientRect().height),chips:e.querySelector('.tree-rollup')?.textContent||''})),
        docScroll:document.scrollingElement.scrollHeight>innerHeight+1,notices:[...document.querySelectorAll('#hub-notice-stack .hub-notice')].map(n=>n.textContent)}})()`);
    await sleep(800);
    assert.equal(await c.eval('window.__treeRealCalls.filter(x=>x==="team:tree").length'), 0, '没有组队时不发 team:tree');
    ok('真实后端 · 零怠速：还没有组队时侧栏不发 team:tree');
    const newParent = async (title, goal) => {
      await until(`!!document.querySelector('.tree-new-parent [name=title]')`, 'title focused'); await click('.tree-new-parent [name=title]');
      await type(title); await click('.tree-new-parent [name=goal]'); await type(goal);
      await click('.tree-new-parent button[type=submit]');
    };
    const groupWith = id => until(`(()=>{const g=[...document.querySelectorAll('#session-list .team-group')].find(g=>g.getClientRects().length&&g.querySelector('.session-item.child[data-session-id="${id}"]'));return g?g.dataset.sidebarGroup:null})()`, 'group of ' + id, 30000);

    // 一、无可用号：新建负责人默认是 CodeAgent，隔离实例里没有号 → 就地人话失败终态，不卡住
    await menu('ps-x1', 'tree-new-parent');
    await newParent('没有号的负责人', '验证无号失败终态');
    const t0 = Date.now();
    const noAcct = await until(`(()=>{const f=document.querySelector('.tree-new-parent');if(!f)return 'closed';const e=f.querySelector('.tree-pop-error');return e&&!e.hidden?e.textContent:null})()`, 'no-account failure', 90000);
    assert.notEqual(noAcct, 'closed', '没号时不能报成功关面板');
    assert.ok(/[一-鿿]/.test(noAcct), '失败原因是中文人话：' + noAcct);
    assert.equal(await c.eval(`document.querySelector('.tree-new-parent button[type=submit]').textContent`), '重试', '按钮落到「重试」');
    assert.equal(await c.eval(`[...sessions.values()].filter(s=>s.title==='没有号的负责人').length`), 0, '没有多出会话');
    ok(`无可用号：${((Date.now() - t0) / 1000).toFixed(1)} 秒内就地显示「${noAcct.slice(0, 60)}」，按钮变「重试」`);
    await rshot('1-无号失败终态');
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(`!document.querySelector('.tree-pop')`, 'closed');

    // 二、PowerShell 当负责人（只在隔离实例放行）：Ctrl 多选 2 个 → 新建负责人 → 两级
    await c.eval(`window.__hubE2E.treeParentKind='powershell';1`);
    // 真实会话在两次点击间可能换位。读取看得见的选中行，不能再读旧的树操作内部集合。
    const selectedRows = `[...document.querySelectorAll('#session-list .session-item.s2-multi')].filter(e=>e.getClientRects().length).map(e=>e.dataset.sessionId).sort().join(',')`;
    for (let tries = 0; ; tries++) {
      if (tries) {
        for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await until(`(${selectedRows})===''`, '清除错位的多选', 3000);
      }
      await click(S('ps-a1'), { modifiers: 2 }); await click(S('ps-a2'), { modifiers: 2 });
      const picked = await c.eval(selectedRows);
      if (picked === 'ps-a1,ps-a2') break;
      if (tries >= 3) throw Error('多选两行没成功：' + picked);
    }
    await click(S('ps-a2'), { button: 'right' });
    assert.equal(await c.eval(selectedRows), 'ps-a1,ps-a2', '右键后仍选中原来两行');
    await createFromPair();
    await newParent('接口联调总负责', '三条接口今晚联调通过');
    const P1 = await groupWith('ps-a1');
    await until(`!document.querySelector('.tree-new-parent')`, 'form closed');
    ok('真实后端 · 右键新建负责人统筹 2 个：出现两级');
    // 三、计费单独建 P2，再右键挂到 P1 下 → 三级
    await menu('ps-a3', 'tree-new-parent');
    await newParent('计费子线负责', '计费接口对齐');
    const P2 = await groupWith('ps-a3');
    await menu(P2, 'tree-attach-to');
    await until(`!!document.querySelector('.tree-pop [data-tree-parent="${P1}"]')`, 'picker lists P1');
    await click(`.tree-pop [data-tree-parent="${P1}"]`);
    await until(`__q(${j(S('ps-a3'))})?.dataset.treeLevel==='3'`, 'three-level', 30000);
    let tree = await realTree();
    assert.deepEqual(tree.filter(n => [P1, P2, 'ps-a1', 'ps-a2', 'ps-a3'].includes(n.sid)).map(n => [n.sid, n.parentSid, n.depth]).sort(),
      [[P1, null, 1], [P2, P1, 2], ['ps-a1', P1, 2], ['ps-a2', P1, 2], ['ps-a3', P2, 3]].sort(), '后端树形与侧栏一致');
    ok('真实后端 · 右键「挂到负责人下面」把中层挂上：三级（后端 team:tree 深度 1/2/3 与侧栏层号一致）');
    // 五态点与后端 state5 一致（展开时每行显示自己的状态）
    await sleep(600);
    tree = await realTree();
    let f = await rfacts();
    const mismatch = tree.filter(n => { const r = f.rows.find(x => x.id === n.sid); return r && r.dot !== n.state5; }).map(n => [n.sid, n.state5, f.rows.find(x => x.id === n.sid).dot]);
    assert.deepEqual(mismatch, [], '侧栏五态与后端 state5 不一致：' + j(mismatch));
    assert.equal(f.rows.find(r => r.id === 'ps-x3').dot, '', '不在树里的会话不画五态');
    ok('真实后端 · 五态点与 team:tree 的 state5 逐个一致（' + tree.map(n => n.state5).join('/') + '）；树外会话不画');
    await rshot('2-三级展开');
    // 四、超过 3 级被拒：对整棵 3 级的树再新建负责人 → 后端预检全拒 → 就地人话
    await menu(P1, 'tree-new-parent');
    await newParent('再上一级', '测超过 3 级');
    const over = await until(`(()=>{const e=document.querySelector('.tree-new-parent .tree-pop-error');return e&&!e.hidden?e.textContent:null})()`, 'over-3 rejection', 30000);
    assert.match(over, /超过 3 级/);
    ok('真实后端 · 超过 3 级被拒：就地写「' + over.replace(/\n/g, ' / ').slice(0, 80) + '」');
    await rshot('3-超3级被拒');
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    // 五、折叠角标：折叠后显示子树最要紧的一态
    await click(`[data-team-toggle="${P1}"]`);
    await until(`!__q(${j(S('ps-a1'))})`, 'P1 collapsed');
    tree = await realTree();
    f = await rfacts();
    const p1 = tree.find(n => n.sid === P1);
    assert.equal(f.rows.find(r => r.id === P1).dot, p1.rollup && p1.rollup.top && ['stuck', 'decision', 'work', 'wait', 'done'].indexOf(p1.rollup.top) < ['stuck', 'decision', 'work', 'wait', 'done'].indexOf(p1.state5) ? p1.rollup.top : p1.state5, '折叠点 = 子树最要紧的一态');
    ok('真实后端 · 折叠后状态点取子树最要紧的一态（' + f.rows.find(r => r.id === P1).dot + '）');
    await click(`[data-team-toggle="${P1}"]`);
    await until(`!!__q(${j(S('ps-a3'))})`, 'expanded');
    // 六、移到顶层 + 撤销
    await menu('ps-a3', 'tree-detach');
    await until(`__q(${j(S('ps-a3'))})?.dataset.treeLevel==='1'`, 'a3 top', 30000);
    tree = await realTree();
    assert.ok(!tree.some(n => n.sid === 'ps-a3'), '后端树里已没有它');
    await until(`!__q(${j(S('ps-a3') + ' [data-state5]')})`, 'dot gone');
    f = await rfacts();
    assert.ok(f.notices.some(t => /已把 1 个会话移到顶层/.test(t) && /撤销/.test(t)), '带撤销：' + j(f.notices));
    await click('#hub-notice-stack .hub-notice .hub-button-primary');
    await until(`__q(${j(S('ps-a3'))})?.dataset.treeLevel==='3'`, 'undo back', 30000);
    ok('真实后端 · 右键「移到顶层」：后端树移除、五态消失；点「撤销」回到中层下');
    f = await rfacts();
    assert.equal(f.docScroll, false, '1440×900 无纵向滚动');
    await rshot('4-终态');
    const calls = await c.eval('window.__treeRealCalls.slice()');
    const report = { ok: true, real: true, checks, shots, treeFetches: calls.filter(x => x === 'team:tree').length, root };
    fs.writeFileSync(path.join(out, '20261210-m2-real-侧栏树-e2e.json'), JSON.stringify(report, null, 2));
    console.log('ALL PASS ' + checks.length + ' · team:tree 取了 ' + report.treeFetches + ' 次');
    return;
  }
  const now = Date.now(), m = 60000;
  const run = "{agentRuntime:'pty',cliRuntime:{state:'running',connection:'connected'},status:'running',runStartedAt:Date.now()-120000}";
  const wait = "{agentRuntime:'pty',cliRuntime:{state:'waiting',connection:'connected'},pendingQuestion:{text:'两种口径以哪个为准？'}}";
  await c.eval(`(()=>{const n=${now},m=${m};const run=${run},wait=${wait};
    window.__hubE2E.addFakeSessions([
      {id:'fx-a1',kind:'codeagent',title:'接口联调-鉴权',createdAt:n-4*3600000,lastMessageTime:n-60*m},
      {id:'fx-a2',kind:'codeagent',title:'接口联调-网关',createdAt:n-4*3600000,lastMessageTime:n-2*m,...run},
      {id:'fx-a3',kind:'codeagent',title:'接口联调-计费',createdAt:n-4*3600000,lastMessageTime:n-12*m,...wait},
      {id:'fx-x1',kind:'codeagent',title:'文档整理',createdAt:n-2*3600000,lastMessageTime:n-4*m,...run},
      {id:'fx-x3',kind:'codeagent',title:'周报改稿',createdAt:n-2*3600000,lastMessageTime:n-9*m}]);return 1})()`);
  await until(`!!__q(${j(S('fx-x3'))})`, 'fixture rows');
  const facts = () => c.eval(`(()=>{const L=document.getElementById('session-list');const rows=[...L.querySelectorAll('.session-item[data-session-id]')].filter(e=>e.getClientRects().length);
    return {rows:rows.map(e=>({id:e.dataset.sessionId,child:e.classList.contains('child'),lvl:e.dataset.treeLevel||'',h:Math.round(e.getBoundingClientRect().height),
      dot:e.querySelector('[data-state5]')?.dataset.state5||'',ring:getComputedStyle(e.querySelector('.sl-kind')||e).outlineColor,tip:e.querySelector('.sl-kind')?.title||'',chips:e.querySelector('.tree-rollup')?.textContent||'',picked:e.classList.contains('tree-picked')||e.classList.contains('s2-multi'),s2:e.dataset.s2State||'',bg:getComputedStyle(e).backgroundColor,bar:getComputedStyle(e).boxShadow})),
      brand:(()=>{const x=document.createElement('i');x.style.color='var(--hw-brand)';document.body.appendChild(x);const v=getComputedStyle(x).color;x.remove();return v})(),
      brandSoft:(()=>{const x=document.createElement('i');x.style.color='var(--hw-brand-soft)';document.body.appendChild(x);const v=getComputedStyle(x).color;x.remove();return v})(),
      shell:{hw:document.documentElement.hasAttribute('data-hw-shell'),v3:document.documentElement.hasAttribute('data-sidebar-v3')},
      docScroll:document.scrollingElement.scrollHeight>innerHeight+1,
      notices:[...document.querySelectorAll('#hub-notice-stack .hub-notice')].map(n=>n.textContent)}})()`);
  await sleep(800);
  if (!REAL) { assert.equal(await c.eval('window.__treeStubCalls.filter(x=>x==="team:tree").length'), 0, '没有组队时不发 team:tree'); ok('零怠速：还没有组队时侧栏不发 team:tree'); }
  const before = await facts();
  const rowH = before.rows.find(r => r.id === 'fx-x1').h;
  assert.ok(before.rows.every(r => !r.dot), '没有树时任何会话都不画五态');

  // 一、Ctrl 多选 2 个 → 右键「新建负责人统筹所选」→ 就地填标题与目标 → 两级
  await click(S('fx-a1'), { modifiers: 2 }); await click(S('fx-a2'), { modifiers: 2 });
  let f = await facts();
  assert.deepEqual(f.rows.filter(r => r.picked).map(r => r.id).sort(), ['fx-a1', 'fx-a2'], 'Ctrl 多选两行：' + j(f.rows));
  assert.ok(!(await c.eval('activeSessionId==="fx-a1"||activeSessionId==="fx-a2"')), 'Ctrl 点击只多选，不打开会话');
  // 复审 P1-2：HUB-H 默认壳下多选要看得见（浅强调底 + 左侧强调竖条），不只断言 class。
  assert.ok(f.shell.hw, 'HUB-H 默认壳（data-hw-shell）');
  const pickedRow = f.rows.find(r => r.id === 'fx-a1'), plainRow = f.rows.find(r => r.id === 'fx-x3');
  assert.equal(pickedRow.bg, f.brandSoft, '多选行底色 = 强调浅色：' + j([pickedRow.bg, f.brandSoft]));
  assert.notEqual(pickedRow.bg, plainRow.bg, '多选行与普通行底色不同');
  assert.ok(pickedRow.bar.includes(f.brand) && /inset/.test(pickedRow.bar), '多选行左侧强调竖条：' + pickedRow.bar);
  ok('Ctrl 点击两行多选（不打开会话），默认壳下浅蓝底 + 左蓝条看得见');
  await shot('0-多选高亮');
  await click(S('fx-a2'), { button: 'right' });
  await createFromPair();
  await until(`!!document.querySelector('.tree-new-parent [name=title]')`, 'title input focused'); await click('.tree-new-parent [name=title]');
  await click('.tree-new-parent button[type=submit]');
  assert.match(await c.eval(`document.querySelector('.tree-new-parent .tree-pop-error').textContent`), /先写个标题/, '空标题就地提示');
  await click('.tree-new-parent [name=title]'); await type('接口联调总负责');
  await click('.tree-new-parent [name=goal]'); await type('三条接口今晚联调通过');
  await shot('1-新建负责人小面板');
  await click('.tree-new-parent button[type=submit]');
  const busy = await until(`(()=>{const b=document.querySelector('.tree-new-parent button[type=submit]');return b&&b.disabled&&/正在新建/.test(b.textContent)?b.textContent:null})()`, 'submit shows progress', 1500);
  ok('点「新建并挂上」立刻变「' + busy + '」');
  const P1 = await until(`(()=>{const g=[...document.querySelectorAll('#session-list .team-group')].find(g=>g.querySelector('.session-item.child[data-session-id="fx-a1"]'));return g?g.dataset.sidebarGroup:null})()`, 'two-level');
  await until(`!document.querySelector('.tree-new-parent')`, 'form closed');
  await until(`!!__q(${j(S(P1) + ' [data-state5]')})`, 'five-state on new lead');
  f = await facts();
  assert.equal(f.rows.find(r => r.id === 'fx-a1').lvl, '2');
  assert.ok(f.notices.some(t => /已新建负责人「接口联调总负责」，统筹 2 个会话/.test(t)), '成功小提示：' + j(f.notices));
  assert.equal(f.rows.find(r => r.id === 'fx-x3').dot, '', '不在树里的普通会话不画五态');
  assert.equal(f.rows.find(r => r.id === 'fx-a2').dot, 'work');
  // 复审 P1-4：工作 = 强调蓝圈，与完结绿圈区分。
  const workRing = f.rows.find(r => r.id === 'fx-a2').ring, doneRing = f.rows.find(r => r.id === 'fx-a1').ring;
  assert.equal(f.rows.find(r => r.id === 'fx-a1').dot, 'done');
  if (S2ON) {
    // S2 的状态由行首图形表示（logo 不再套外圈）：图形取后端五态。
    assert.equal(f.rows.find(r => r.id === 'fx-a2').s2, 'work'); assert.equal(f.rows.find(r => r.id === 'fx-a1').s2, 'done');
  } else {
    assert.equal(workRing, f.brand, '工作外圈是强调蓝：' + j([workRing, f.brand]));
    assert.notEqual(workRing, doneRing, '工作与完结外圈颜色不同');
  }
  ok('右键新建负责人：出现两级，成员在跑 = 工作（蓝圈 ' + workRing + '，完结 ' + doneRing + '）；不在树里的「周报改稿」不画五态');
  await shot('2-两级');

  // 复审 P1-1 / P1-6：新建负责人预检全被拒，且用户在等待中按 Esc 关掉了面板 → 右下角给出失败终态，不报成功、不多出会话。
  await c.eval(`window.__treeStubCreateFail='所选会话都没通过预检，没有新建负责人'`);
  const sessionsBefore = await c.eval('sessions.size');
  await menu('fx-x3', 'tree-new-parent');
  await until(`!!document.querySelector('.tree-new-parent [name=title]')`, 'title input focused (fail case)'); await click('.tree-new-parent [name=title]');
  await type('不会建成'); await click('.tree-new-parent [name=goal]'); await type('测失败终态');
  await click('.tree-new-parent button[type=submit]');
  await until(`/正在新建/.test(document.querySelector('.tree-new-parent button[type=submit]')?.textContent||'')`, 'in flight', 1500);
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(`!document.querySelector('.tree-new-parent')`, 'form closed while in flight');
  const failNote = await until(`[...document.querySelectorAll('#hub-notice-stack .hub-notice')].map(n=>n.textContent).find(t=>/没建成负责人/.test(t))||null`, 'failure notice after closing');
  assert.match(failNote, /所选会话都没通过预检/);
  f = await facts();
  assert.ok(!f.notices.some(t => /已新建负责人「不会建成」/.test(t)), '不报成功');
  assert.equal(await c.eval('sessions.size'), sessionsBefore, '没有多出会话');
  ok('新建负责人被后端整体拒绝、面板中途被关：右下角出「没建成负责人：所选会话都没通过预检…」，不报成功');
  await shot('2b-中途关面板的失败终态');
  await c.eval(`window.__treeStubCreateFail=''`);

  // 二、计费单独建负责人 P2，再把 P2 挂到 P1 下 → 三级
  await menu('fx-a3', 'tree-new-parent');
  await until(`!!document.querySelector('.tree-new-parent [name=title]')`, 'title input focused 2'); await click('.tree-new-parent [name=title]');
  await type('计费子线负责'); await click('.tree-new-parent [name=goal]'); await type('计费接口对齐');
  await click('.tree-new-parent button[type=submit]');
  const P2 = await until(`(()=>{const g=[...document.querySelectorAll('#session-list .team-group')].find(g=>g.querySelector('.session-item.child[data-session-id="fx-a3"]'));return g?g.dataset.sidebarGroup:null})()`, 'P2');
  await menu(P2, 'tree-attach-to');
  await until(`!!document.querySelector('.tree-pop [data-tree-parent="${P1}"]')`, 'attach picker lists P1');
  await click(`.tree-pop [data-tree-parent="${P1}"]`);
  const busy2 = await until(`(()=>{const b=document.querySelector('.tree-pop [data-tree-parent]:disabled');return b&&/正在挂接/.test(b.textContent)?b.textContent:null})()`, 'attach progress', 1500);
  ok('点负责人后按钮立刻变「' + busy2 + '」');
  await until(`__q(${j(S('fx-a3'))})?.dataset.treeLevel==='3'`, 'three-level');
  await until(`__q(${j(S('fx-a3') + ' [data-state5]')})?.dataset.state5==='decision'`, 'leaf decision');
  f = await facts();
  assert.equal(f.rows.find(r => r.id === P2).lvl, '2'); assert.ok(f.rows.find(r => r.id === P2).child);
  assert.ok(await c.eval(`!!document.querySelector('[data-sidebar-group="${P2}"].tree-mid')`), '中层是可折叠的二级分组');
  assert.match(await c.eval(`__q(${j(S(P2))}).innerHTML`), /data-team-toggle[^]*>m3</, '中层行：折叠键 + 上级队编号');
  if (S2ON) {
    assert.equal(f.rows.find(r => r.id === 'fx-a3').s2, 'decide', 'S2 图形 = 后端决策');
    assert.equal(f.rows.find(r => r.id === 'fx-a2').s2, 'work');
    // 悬停浮层：0.3 秒后出现，带树信息一行
    await mouse('mouseMoved', { x: 1300, y: 860 }); await sleep(300);
    const hp = await center(S('fx-a3')); await mouse('mouseMoved', { x: hp.x + 20, y: hp.y });
    const peek = await until(`(()=>{const p=document.getElementById('sidebar-s2-peek');return p&&!p.hidden&&p.dataset.id==='fx-a3'&&p.querySelector('.s2-tree')?p.querySelector('.s2-tree').textContent:null})()`, 's2 peek tree line', 5000)
      .catch(async e => { throw Error(e.message + ' peek=' + await c.eval(`(()=>{const p=document.getElementById('sidebar-s2-peek');return JSON.stringify([p&&p.dataset.id,p&&p.hidden,document.elementFromPoint(${hp.x + 20},${hp.y})?.closest?.('[data-session-id]')?.dataset.sessionId])})()`)); });
    assert.match(peek, /决策·等你响应·测试桩一句话/);
    ok('S2 悬停浮层带树信息：「' + peek + '」');
    await shot('3a-S2悬停浮层');
  }
  assert.ok(f.rows.filter(r => r.lvl).every(r => r.h === rowH), '行高不变：' + j(f.rows.map(r => [r.id, r.h])));
  assert.match(f.rows.find(r => r.id === 'fx-a3').tip, /决策 · 等你响应 · 测试桩一句话/, '悬停：五态 · 细分 · 一句话');
  ok('中层「计费子线负责」挂到「接口联调总负责」下：三级，第 3 层「接口联调-计费」等你回答 = 决策（橙圈）');
  await shot('3-三级展开');
  // Observe the interval between a local pending question and the existing tree update.
  // The first six use the driver's unmodified tree response. The last three deliberately
  // return the previous status until an explicit refresh. None of the log text is exported.
  if (S2ON && process.argv.includes('--timing')) {
    const timings = [], controls = [];
    const expr = j(S(P2));
    const onLead = async () => {
      const h = await center(S(P2));
      await mouse('mouseMoved', { x: h.x + 16, y: h.y });
    };
    const away = async () => { await mouse('mouseMoved', {x:1300,y:860});await sleep(350); };
    const snap = `(() => {
      const e=__q(${expr}), t=e.querySelector('.s2-slot'), chip=e.querySelector('[data-state5]');
      const tip=t?.title||t?.getAttribute('data-hub-tip')||'';
      const peek=document.getElementById('sidebar-s2-peek');
      const loaded=!!peek&&!peek.hidden&&peek.dataset.id===e.dataset.sessionId;
      const line=loaded&&peek.querySelector('.s2-tree')?.textContent;
      return [Math.round(performance.now()-(window.__timingAt||0)),e.dataset.s2State==='decide',
        t?.textContent?.includes('等你')||false,chip?.dataset.state5==='decision',tip.startsWith('等待'),
        tip.startsWith('决策'),loaded,!!line&&line.startsWith('等待'),!!line&&line.startsWith('决策'),
        window.__treeStubCalls.filter(x=>x==='team:tree').length];
    })()`;
    await away();
    const id=j(P2);
    const original=await c.eval(`(()=>{const s=sessions.get(${id}); const keys=['agentRuntime','cliRuntime','pendingQuestion'];
      const keep=keys.map(k=>[k,Object.hasOwn(s,k),s[k]]);
      window.__timingSaved=()=>{for(const [k,exists,v] of keep){if(exists)s[k]=v;else delete s[k]}};
      return [!!s.pendingQuestion, __q(${expr}).querySelector('[data-state5]')?.dataset.state5==='wait']})()`);
    console.log('ORIGIN '+j(original));
    for (let i=0;i<9;i++) {
      const delayed = i>=6;
      await away();
      await c.eval(`(()=>{window.__treeStubState=${delayed?' {['+id+']:"wait"} ':'{}'};
        window.__timingAt=performance.now();
        Object.assign(sessions.get(${id}),${wait});
        renderSessionList(); return true;})()`);
      const marks=[await c.eval(snap)];
      await onLead();
      for (const at of [105,320,500,1000]) {
        const elapsed = await c.eval('performance.now()-window.__timingAt');
        if (elapsed<at) await sleep(at-elapsed);
        marks.push(await c.eval(snap));
      }
      if(delayed){
        await c.eval(`(()=>{window.__treeStubState={};window.__teamUi.refreshTree();return true;})()`);
        await sleep(420);
      }
      marks.push(await c.eval(snap));
      timings.push(marks);
      if (i===0 || i===6) {
        await sleep(3050 - Math.min(3050, marks.at(-1)[0]));
        const still = await c.eval(snap);
        await away(); await onLead(); await sleep(550);
        const again = await c.eval(snap);
        controls.push([still[0],still[6],still[7],still[8],again[6],again[7],again[8]]);
      }
      await c.eval(`(()=>{window.__timingSaved();renderSessionList();return true;})()`);
      await sleep(500);
      await c.eval('window.__teamUi.refreshTree().then(()=>true)');
      await sleep(210);
    }
    await away();
    const summary=timings.map(s=>{
      const score=s.map(([ms,...flags])=>flags.slice(0,-1).reduce((mask,v,k)=>mask+(v?(1<<k):0),0));
      return [s.map(v=>v[0]),score,s.at(-1).at(-1)-s[0].at(-1)];
    });
    console.log('TIMINGS '+j(summary));
    console.log('CONTROLS '+j(controls));
    // A status update during a real menu press must preserve the pressed element.
    await onLead();
    const selector='#sidebar-s2-peek:not([hidden]) [data-s2-act="menu"]';
    const button=await center(selector);
    await mouse('mouseMoved',button);
    await mouse('mousePressed',button,{button:'left',buttons:1,clickCount:1});
    await c.eval(`(()=>{window.__pressedMenu=__q(${j(selector)});
      Object.assign(sessions.get(${id}),${wait});renderSessionList(); return true;})()`);
    await sleep(740);
    const held=await c.eval(`[!!window.__pressedMenu,window.__pressedMenu===__q(${j(selector)}),
       __q(${expr}).dataset.s2State==='decide',__q(${expr}).querySelector('[data-state5]').dataset.state5==='decision']`);
    await mouse('mouseReleased',button,{button:'left',buttons:0,clickCount:1});
    await sleep(230);
    const opened=await c.eval(`!!document.querySelector('#context-menu [data-action]')?.getClientRects().length`);
    console.log('HELD '+j([...held,opened]));
    await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await c.eval(`(()=>{window.__timingSaved();renderSessionList();return true;})()`);
    await sleep(520);await away();
    assert.ok(held.every(Boolean)&&opened,'menu press survives a decision transition');
    assert.ok(controls.every(c=>c[1]&&!c[2]&&c[3]&&c[4]&&!c[5]&&c[6]), 'stationary and re-opened views agree');
    assert.ok(timings.every(s=>s.at(-1)[6]&&s.at(-1)[8]), 'visible details updated in place');
    assert.ok(timings.every(s=>s.some(r=>r[1]&&r[2])), 'local pending marker checked');
    assert.ok(timings.every(s=>s.at(-1)[3]), 'tree recovered on all samples');
  }
  await shot(`20261210-m2-${MODE}-侧栏树`);
  await click(`[data-team-toggle="${P2}"]`);
  await until(`!__q(${j(S('fx-a3'))})`, 'P2 collapsed');
  f = await facts();
  assert.equal(f.rows.find(r => r.id === P2).chips, '决策 1'); assert.equal(f.rows.find(r => r.id === P2).dot, 'decision', '折叠后显示子树最要紧的一态');
  await c.eval(`(()=>{window.__treeStubState={'fx-a1':'stuck'};window.__teamUi.refreshTree();return 1})()`);
  await click(`[data-team-toggle="${P1}"]`);
  await until(`!__q(${j(S('fx-a1'))})`, 'P1 collapsed');
  await until(`/卡住 1/.test(__q(${j(S(P1) + ' .tree-rollup')})?.textContent||'')`, 'P1 rollup stuck');
  f = await facts();
  assert.equal(f.rows.find(r => r.id === P1).chips, '卡住 1决策 1'); assert.equal(f.rows.find(r => r.id === P1).dot, 'stuck');
  ok('折叠后：中层角标「决策 1」、顶层角标「卡住 1 · 决策 1」，状态点取子树最要紧的一态');
  await shot('4-折叠角标');
  await c.eval(`(()=>{window.__treeStubState={};window.__teamUi.refreshTree();return 1})()`);
  // 复原展开（折叠键本身上面已用真实鼠标测过；这里只为后续步骤复原，直接调接口，免得行换位点偏）。
  await c.eval(`(()=>{window.__teamUi.setCollapsed(${j(P1)},false);window.__teamUi.setCollapsed(${j(P2)},false);return 1})()`);
  await until(`!!__q(${j(S('fx-a3'))})`, 'expanded again');

  // 三、挂接被拒：原因就地写在小面板里
  await c.eval(`window.__treeStubFail='会超过 3 级：目标已在第 3 层'`);
  await menu('fx-x1', 'tree-attach-to');
  await until(`!!document.querySelector('.tree-pop [data-tree-parent="${P1}"]')`, 'picker 2');
  await click(`.tree-pop [data-tree-parent="${P1}"]`);
  const err = await until(`(()=>{const e=document.querySelector('.tree-pop .tree-pop-error');return e&&!e.hidden?e.textContent:null})()`, 'inline error');
  assert.match(err, /「文档整理」会超过 3 级/);
  ok('挂接被拒：小面板里就地写「' + err + '」，按钮恢复可点');
  await shot('5-被拒就地提示');
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(`!document.querySelector('.tree-pop')`, 'picker closed by Esc');
  await c.eval(`window.__treeStubFail=''`);

  // 四、移到顶层（带撤销）
  // 右键前行可能刚因提示或状态刷新换位：落点不对就再点一次（最多 3 次），每次都核对结果。
  for (let tries = 0; ; tries++) {
    await menu('fx-a3', 'tree-detach');
    try { await until(`__q(${j(S('fx-a3'))})?.dataset.treeLevel==='1'`, 'a3 top-level', 5000); break; }
    catch (e) { if (tries >= 2) throw e; console.log('RETRY 移到顶层第 ' + (tries + 2) + ' 次', await c.eval(`JSON.stringify([window.__treeStubCalls.slice(-4),document.querySelector('#context-menu').style.display,[...document.querySelectorAll('.tree-pop')].length,__q(${j(S('fx-a3'))})?.dataset.treeLevel])`)); }
  }
  f = await facts();
  assert.ok(f.notices.some(t => /已把 1 个会话移到顶层/.test(t) && /撤销/.test(t)), '移到顶层带撤销：' + j(f.notices));
  assert.equal(f.rows.find(r => r.id === 'fx-a3').dot, '', '离开树后不再画五态');
  await click('#hub-notice-stack .hub-notice .hub-button-primary');
  await until(`__q(${j(S('fx-a3'))})?.dataset.treeLevel==='3'`, 'undo back to level 3');
  ok('右键「移到顶层」：回到顶层、五态消失；点「撤销」回到原中层下');

  f = await facts();
  assert.equal(f.docScroll, false, '1440×900 页面无纵向滚动');
  ok('1440×900 页面无纵向滚动，树内行高与普通行一致（' + rowH + 'px）');
  await shot('6-终态');
  const calls = REAL ? [] : await c.eval('window.__treeStubCalls.slice()');
  const report = { ok: true, real: REAL, checks, shots, treeFetches: calls.filter(x => x === 'team:tree').length, root };
  fs.writeFileSync(path.join(out, '20261210-m2-侧栏树-e2e.json'), JSON.stringify(report, null, 2));
  console.log('ALL PASS ' + checks.length + ' · team:tree 取了 ' + report.treeFetches + ' 次');
} catch (e) {
  console.error('FAIL', e && e.stack || e);
  try { if (c) console.error('DUMP', await c.eval(`JSON.stringify([...document.querySelectorAll('[data-session-id]')].map(e=>[e.dataset.sessionId,e.dataset.treeLevel,e.className,e.parentElement&&e.parentElement.className,e.getClientRects().length]))`)); } catch {}
  try { if (c) { const r = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261210-m2-侧栏树-失败现场.png'), Buffer.from(r.data, 'base64')); } } catch {}
  process.exitCode = 1;
} finally {
  try { c?.close?.(); } catch {}
  if (hub) await gracefulQuit(hub).catch(() => {});
} })();
