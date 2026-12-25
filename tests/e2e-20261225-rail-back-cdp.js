'use strict';
// 从「能力」类各页进出后点「返回」（或再点一次同一个入口收起），主区不能空白（2026-12-25）。
// 起点：主页、普通会话、群聊、圆桌；能力类各页两两进出，最后进「资源」点返回；会自己收起的页再点一次收起。
// 判据：主区中间那一点上是看得见的内容，而且是起点该有的（会话或主页 / 群聊），不是空底。隔离数据、替身 CLI、本机假网页、隐藏窗口。
// 用法：node tests/e2e-20261225-rail-back-cdp.js [--entry 仓库目录] [--exe 安装包 exe | --pkg-dir 安装包目录] [--out 目录] [--quick 只跑主页起点]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const fake = require('./fixtures/roundtable-fake-site');
const REPO = path.resolve(__dirname, '..'), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? path.resolve(process.argv[i + 1]) : ''; };
const exe = arg('--exe') || (arg('--pkg-dir') && path.join(arg('--pkg-dir'), 'AI Hub Community.exe'));
const WHICH = exe ? { executablePath: exe, cwd: path.dirname(exe) } : arg('--entry') ? { entryPath: arg('--entry'), cwd: arg('--entry') } : {};
const OUT = arg('--out') || path.join(REPO, 'artifacts', '20261225-rail-back'), QUICK = process.argv.includes('--quick');
const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const rows = [], check = (name, ok, detail) => { rows.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail === undefined ? '' : j(detail)}`); };

// 在界面里跑：像用户一样点外壳自己的大类和页签。返回每条路走完后主区露出的是什么。
const RUN = (start, quick, x0 = 0) => `(async()=>{
  const nodeTimer=require('node:timers').setTimeout,wait=ms=>new Promise(r=>nodeTimer(r,ms)),shown=e=>!!e&&e.getClientRects().length>0;
  // 隐藏窗口的重画和计时器被压慢：按正常屏幕的节奏驱动。
  if(!window.__qaRaf){window.__qaRaf=1;window.requestAnimationFrame=cb=>nodeTimer(()=>cb(performance.now()),16);window.cancelAnimationFrame=t=>require('node:timers').clearTimeout(t);const st=window.setTimeout;window.setTimeout=(f,ms,...a)=>ms>50||typeof f!=='function'?st(f,ms,...a):nodeTimer(()=>f(...a),ms||0)}
  const CATS=require('./'+'rail-categories').CATS,ability=CATS.find(x=>x.id==='ability');
  const usable=id=>{const b=document.getElementById(id);return !!b&&!b.hidden&&b.style.display!=='none'};
  const ids=ability.items.filter(usable),cur=()=>document.querySelector('#scene-rail .cw-current')?.id||'';
  const go=async id=>{const c=document.querySelector('#rail-cats [data-key="ability"]');if(!c.classList.contains('on')){c.click();await wait(60)}
    for(let i=0;i<20;i++){const t=document.querySelector('#cat-tabs [data-key="'+id+'"]');if(shown(t)){t.click();break}await wait(20)}await wait(90)};
  const under=()=>{const bar=document.getElementById('app-toolbar').getBoundingClientRect(),x=${x0}||Math.round(innerWidth*.62),pts=[[x,bar.bottom+80],[x,Math.round(innerHeight*.5)],[x,innerHeight-150]];
    const hosts=pts.map(([x,y])=>document.elementFromPoint(x,y)?.closest('#terminal-panel,#meeting-room-panel,#web-roundtable-panel,#rules-panel,#progress-panel,#preview-panel,#hub-workspace,section[id$="-page"]')?.id||'');return hosts};
  const back=()=>[...document.querySelectorAll('#hub-workspace [data-hw-close]')].find(shown);
  const origin=async()=>{${start};await wait(260)};
  const want=async()=>{await origin();return under()[1]};
  const base=await want(),out=[],bad=[];
  // 圆桌是盖在会话区上的一层，进别的页会收起它，返回后露出下面的会话区即可；其余起点要回到原来那块。
  const fine=h=>h.every(Boolean)&&(base==='web-roundtable-panel'?/terminal-panel|meeting-room-panel|web-roundtable-panel/.test(h[1]):h[1]===base||/^(rules|progress)-panel$/.test(h[1]));
  const see=(road,extra)=>{const h=under(),ok=fine(h);out.push(ok);if(!ok)bad.push({路:road,露出:h,...extra})};
  const names=Object.fromEntries(ids.map(id=>[id,document.querySelector('#cat-tabs [data-key="'+id+'"]')?.textContent||id.replace('btn-','')]));
  // 甲 → 乙 → 资源（或回顾）→ 返回。规则留在下面时，返回露出规则页也算对。
  const last=['btn-rail-capabilities','btn-rail-memo'].filter(usable);
  for(const a of ids)for(const b of ids)for(const z of last){if(a===b||b===z)continue;if(${quick}&&z!==last[0])continue;
    await origin();await go(a);await go(b);await go(z);const x=back();if(!x){bad.push({路:[a,b,z].join(' → '),露出:'没有返回按钮'});out.push(false);continue}x.click();await wait(120);see([a,b,z,'返回'].join(' → '))}
  // 进展页（入口不在大类里）起手，再转两手。
  if(usable('btn-progress'))for(const b of ids){if(/capabilities|memo/.test(b))continue;await origin();document.getElementById('btn-progress').click();await wait(120);await go(b);await go(last[0]);const x=back();if(x)x.click();await wait(120);see(['btn-progress',b,last[0],'返回'].join(' → '))}
  // 再点一次页签就收起的页：从规则过来，真点第二次，不替它调收起函数。
  for(const b of ['btn-teammates'].filter(id=>ids.includes(id))){await origin();await go('btn-rules');await go(b);await go(b);await wait(120);const h=under();if(h[1]!=='teammates-page')see(['btn-rules',b,b+'（再点收起）'].join(' → '));else out.push(true)}
  return{起点:base,页:ids,条数:out.length,空白或不对:bad.length,例:bad.slice(0,12)}})()`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rail-back-')), at = (...p) => path.join(root, ...p), home = at('home'), bin = at('bin');
  for (const d of [at('data'), at('work'), at('empty'), bin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(at('work', '.aiwork-root'), ''); fs.writeFileSync(at('data', 'optional-features.json'), j({ assistant: true, forum: true, attendance: true, rooms: true }));
  fs.writeFileSync(at('data', 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: false }, items: [] }));
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/fake-claude.ps1'), path.join(bin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  const server = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(fake.page(new URL(q.url, 'http://x').searchParams.get('site') || '', ['<p>答</p>'])); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: at('data'), port: await freePort(), windowMode: 'hidden', label: 'rail-back', ...WHICH, extraEnv: {
      AI_HUB_WORKSPACE_ROOT: at('work'), HUB_WEB_SESSIONS_FIXTURE_URL: `http://127.0.0.1:${server.address().port}/`, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      [pathKey]: [bin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
      CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, what, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await c.eval(expr).catch(() => null); if (v) return v; } throw new Error('等不到：' + what); };
    await until(`document.querySelectorAll('#rail-cats .rail-cat').length===6&&!document.querySelector('.boot-splash-layer')&&typeof selectSession==='function'`, '界面就绪');
    await sleep(2000); await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`);
    // 会话、群聊、圆桌各备一个。
    let s = null, m = null, t = null;
    if (!QUICK) {
      s = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'claude', opts: { cwd: at('work'), title: '返回用例会话' } })})`);
      m = await c.eval(`ipcRenderer.invoke('create-meeting',{title:'返回用例群聊'})`).catch(e => ({ error: e.message }));
      t = await c.eval(`ipcRenderer.invoke('web-roundtable:create',{sites:['deepseek','gemini'],title:'返回用例圆桌'}).then(r=>r.tableId)`);
      await sleep(2500); if (!s?.id || !t) throw new Error('起点没备好 ' + j({ s: s?.id, m, t }));
    }
    const chat = `document.querySelector('#rail-cats [data-key="chat"]').click();await wait(80)`;
    const starts = [['主页', chat]];
    if (!QUICK) starts.push(['普通会话', `${chat};await selectSession(${j(s.id)})`], ['群聊', `${chat};await selectMeeting(${j(m?.id || m?.meeting?.id || '')})`],
      ['圆桌', `${chat};[...document.querySelectorAll('[data-wrt-open="${t}"] .ws-title,[data-wrt-open="${t}"]')][0].click();await wait(200)`]);
    // 半窗预览：左边会话、右边文件。取样点落在左半边。
    const note = at('work', '预览.md'); fs.writeFileSync(note, '# 预览\n\n半窗');
    if (!QUICK) starts.push(['普通会话加半窗预览', `${chat};await selectSession(${j(s.id)});await wait(150);if(document.getElementById('preview-panel').style.display==='none')await window.openPreviewPanel(${j(note)});await wait(100);if(!document.getElementById('preview-panel').classList.contains('preview-split'))document.getElementById('preview-layout-split').click();await wait(150)`, 540]);
    const want = { 普通会话加半窗预览: 'terminal-panel', 主页: 'terminal-panel', 普通会话: 'terminal-panel', 群聊: 'meeting-room-panel', 圆桌: 'web-roundtable-panel' };
    for (const [name, start, x0] of starts) {
      await c.eval(`void(window.__qa=null,${RUN(start, QUICK || !!x0, x0)}.then(r=>window.__qa=r,e=>window.__qa={error:String(e&&e.stack||e)}))`);
      const r = await until('window.__qa', name + ' 跑完', 240000);
      check(`从${name}进出能力类各页再返回，主区不空白`, !r.error && r.起点 === want[name] && r.条数 > 0 && !r.空白或不对, r);
      if (r.空白或不对) try { const { data } = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(data, 'base64')); } catch { /* 拍不到不影响结果 */ }
    }
  } catch (e) { check('走完', false, e.message); }
  finally {
    try { await c?.close(); } catch { /* 已关 */ } try { if (hub) await gracefulQuit(hub); } catch (e) { console.log('收尾：' + e.message); } server.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
    const bad = rows.filter(x => !x.ok).map(x => x.name); console.log(j({ ok: !bad.length, checks: rows.length, bad })); process.exit(bad.length ? 1 : 0);
  }
})();
