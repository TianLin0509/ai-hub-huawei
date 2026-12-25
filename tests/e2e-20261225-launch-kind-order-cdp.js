'use strict';
// 启动窗口左栏的行序：一打开就是最终顺序，之后检测结果晚到不在鼠标底下换行。
// 起因：400 安装包冒烟点 Claude 却建成了 CodeAgent。窗口刚开时 CodeAgent 在第一行、Claude 在第二行，下一帧两行对调，瞄好的点击落到了 CodeAgent 上。
// 隔离数据目录、替身 CLI、隐藏窗口、不联网。用法：node 本文件 [--entry 代码树]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), at = process.argv.indexOf('--entry'), ENTRY = at > 0 ? path.resolve(process.argv[at + 1]) : REPO;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-kind-order-')), mk = n => { const p = path.join(root, n); fs.mkdirSync(p, { recursive: true }); return p; };
  const home = mk('home'), data = mk('data'), work = mk('workspaces'), bin = mk('home/fake-bin'); for (const d of ['home/AppData/Roaming', 'home/AppData/Local', 'scan', 'personal']) mk(d);
  fs.writeFileSync(path.join(work, '.aiwork-root'), ''); fs.writeFileSync(path.join(data, 'optional-features.json'), '{"assistant":false,"forum":false}');
  fs.copyFileSync(path.join(REPO, 'tests/fixtures/fake-claude.ps1'), path.join(bin, 'fake-claude.ps1'));
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fake-claude.ps1" %*\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const checks = [], check = (name, fn) => { try { fn(); checks.push({ name, ok: true }); } catch (error) { checks.push({ name, ok: false, why: String(error.message).slice(0, 200) }); } };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'kind-order', entryPath: ENTRY, cwd: ENTRY, extraEnv: {
      USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: work,
      [pathKey]: [bin, path.dirname(process.execPath), system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js') } });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (x, what, ms = 60000) => { for (const e = Date.now() + ms; Date.now() < e;) { try { const v = await c.eval(x); if (v) return v; } catch { /* 页面还没好 */ } await sleep(30); } throw Error('等待超时：' + what); };
    const mouse = (type, p) => c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) });
    await until(`typeof selectSession==='function'&&!!window.LaunchCenter&&document.readyState==='complete'`, '界面就绪');
    await until(`document.querySelector('.session-kind-grid').firstElementChild?.dataset.kind==='codeagent'`, '检测到本机装了 CodeAgent');
    // 开窗缩放动画只有 200 毫秒，隐藏窗口一秒一帧会把它拖成两三秒、整窗位移约 35 像素：这里关掉，只验行序。
    await c.eval(`(document.head.append(Object.assign(document.createElement('style'),{textContent:'.new-session-menu{animation:none!important}'})),window.requestAnimationFrame=fn=>setTimeout(()=>fn(performance.now()),700),1)`); // 「下一帧」固定晚 0.7 秒：靠等下一帧才排好的旧写法必定露馅
    await sleep(3000); // 等启动期排着的重画都走完：否则残留的那次会抢先排好，旧写法碰巧通过
    // 打开后每 15 毫秒看一次可见的行序
    await c.eval(`(()=>{const L=window.__orders=[];const rows=()=>[...document.querySelectorAll('#lc-f1-kinds .new-session-option')].map(b=>[b.dataset.kind,b.getBoundingClientRect()]).filter(x=>x[1].height).sort((a,b)=>a[1].y-b[1].y).map(x=>x[0]);
      window.__rows=rows;setInterval(()=>{const s=rows().filter(k=>k==='claude'||k==='codeagent').join('>');if(s&&L.at(-1)!==s)L.push(s)},15);document.querySelector('#home-create-session').click();return 1})()`);
    const aim = k => until(`(()=>{const b=document.querySelector('.new-session-option[data-kind="${k}"]'),r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=r.height&&document.elementFromPoint(x,y);return h&&b.contains(h)?{x,y}:null})()`, k + ' 可点');
    const p = await aim('claude'); await sleep(2500);
    await mouse('mousePressed', p); await mouse('mouseReleased', p); await sleep(300);
    const picked = await c.eval(`document.querySelector('.new-session-option.selected')?.dataset.kind`), orders = await c.eval('window.__orders');
    check('窗口一显示就是最终行序，Claude 和 CodeAgent 不对调', () => assert.deepEqual(orders, ['claude>codeagent']));
    check('量好位置后隔 2.5 秒才按下，选中的仍是 Claude', () => assert.equal(picked, 'claude'));
    // 鼠标停在 CodeAgent 上时 Claude 的检测结果变成「没装」：行序不动、行内出现安装按钮；鼠标移开后才归到「一键安装」
    const q = await aim('codeagent'); await mouse('mouseMoved', q); await sleep(1200);
    await c.eval(`(()=>{const b=document.querySelector('.new-session-option[data-kind="claude"]');b.dataset.installed='0';window.dispatchEvent(new CustomEvent('launch-center:painted'));return 1})()`);
    await sleep(3500);
    const held = await c.eval(`({under:document.elementFromPoint(${q.x},${q.y})?.closest('.new-session-option')?.dataset.kind,install:!!document.querySelector('.new-session-option[data-kind="claude"] [data-f1-install]')})`);
    check('鼠标停在列表上 3.5 秒，检测结果变了也不换行，只改行内状态', () => assert.deepEqual(held, { under: 'codeagent', install: true }));
    await mouse('mouseMoved', { x: 1000, y: 400 }); await sleep(2300);
    const after = await c.eval(`!!document.querySelector('.lc-f1-missing .new-session-option[data-kind="claude"]')`);
    check('鼠标移开后再归到「一键安装」', () => assert.equal(after, true));
    // 键盘停在 PowerShell 上时，上面的 CodeAgent 变成「没装」移走：焦点留在 PowerShell
    await c.eval(`(()=>{document.querySelector('.new-session-option[data-kind="powershell"]').focus();document.querySelector('.new-session-option[data-kind="codeagent"]').dataset.installed='0';window.dispatchEvent(new CustomEvent('launch-center:painted'));return 1})()`); await sleep(2300);
    const focus = await c.eval(`[document.activeElement?.dataset?.kind||'',!!document.querySelector('.lc-f1-missing .new-session-option[data-kind="codeagent"]')]`);
    check('别的行归组时键盘焦点不丢', () => assert.deepEqual(focus, ['powershell', true]));
  } catch (error) { checks.push({ name: '跑完', ok: false, why: String(error.message).slice(0, 300) }); }
  finally { if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ } }
  const passed = checks.length === 5 && checks.every(x => x.ok); console.log(JSON.stringify({ passed, checks }, null, 1)); if (!passed) process.exitCode = 1;
})();
