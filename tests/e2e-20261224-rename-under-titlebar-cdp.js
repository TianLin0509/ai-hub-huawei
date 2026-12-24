'use strict';
// 内源 #3012：右键会话的「重命名会话」跑到窗口顶端时点不到。
// 根因：菜单夹紧到窗口顶时盖在顶栏上，顶栏是「拖窗口」区，菜单没声明 no-drag，Windows 把那几项判成标题栏，真鼠标点下去变成拖窗口。
// CDP 注入的点击不走系统命中测试，看不出这个洞；所以这里向真窗口发 WM_NCHITTEST，和真鼠标用同一个判定（1=客户区，2=标题栏），不动鼠标、不抢焦点。
// 用法：node tests/e2e-20261224-rename-under-titlebar-cdp.js [--out 目录] [--pkg-dir 安装包目录] [--dsf 1,1.5]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path'), crypto = require('crypto'), { spawn } = require('child_process');
const arg = (k, d = '') => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
if (arg('--pkg-dir')) process.env.HUB_E2E_EXE = path.resolve(arg('--pkg-dir'), 'AI Hub Community.exe');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher'), { connectFirstPage } = require('./helpers/cdp-client');
const out = path.resolve(arg('--out', 'artifacts/rename-top')), sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify; fs.mkdirSync(out, { recursive: true });
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const PS = `$ProgressPreference='SilentlyContinue'; Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public class H { public delegate bool E(IntPtr h, IntPtr l); [StructLayout(LayoutKind.Sequential)] public struct P { public int X, Y; } [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Ri, B; }
[DllImport("user32.dll")] public static extern bool EnumWindows(E e, IntPtr l); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref P p); [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r);
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f); [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
public static IntPtr Find(uint pid) { IntPtr best = IntPtr.Zero; long area = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid) { var s = new StringBuilder(64); GetClassName(h, s, 64); R r; GetClientRect(h, out r); long a = (long)r.Ri * r.B; if (s.ToString() == "Chrome_WidgetWin_1" && a > area) { best = h; area = a; } } return true; }, IntPtr.Zero); return best; }
public static int Hit(IntPtr h, int x, int y) { P p; p.X = x; p.Y = y; ClientToScreen(h, ref p); return (int)SendMessage(h, 0x84, IntPtr.Zero, (IntPtr)(((p.Y & 0xffff) << 16) | (p.X & 0xffff))); } }
'@; [void][H]::SetProcessDpiAwarenessContext([IntPtr](-4)); $h=[H]::Find([uint32]$env:HIT_PID); [Console]::Out.WriteLine("ready $h");
while(($l=[Console]::In.ReadLine()) -ne $null){ $a=$l.Split(' '); if($a[0] -eq 'size'){ [void][H]::SetWindowPos($h,[IntPtr]::Zero,0,0,[int]$a[1],[int]$a[2],0x16); [Console]::Out.WriteLine('ok') } else { [Console]::Out.WriteLine((($a[1..($a.Length-1)] | % { $q=$_.Split(','); [H]::Hit($h,[int]$q[0],[int]$q[1]) }) -join ',')) } }`;
async function native(pid) {
  const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')], { windowsHide: true, env: { ...process.env, HIT_PID: String(pid) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', wait = null, err = ''; const lines = []; p.stderr.on('data', d => { err += d; });
  p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (wait) { const w = wait; wait = null; w(l); } else lines.push(l); } });
  const read = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((ok, no) => { const t = setTimeout(() => no(Error('命中测试没有回音 ' + err.slice(0, 300))), 60000); wait = l => { clearTimeout(t); ok(l); }; }));
  const ready = await read(); if (!/^ready [1-9]/.test(ready)) throw Error('没找到窗口：' + ready);
  return { ask: l => { p.stdin.write(l + '\n'); return read(); }, close: () => { p.stdin.end(); } };
}
(async () => {
  const bad = [], rows = []; let total = 0, clamped = 0, hub, c, n;
  for (const dsf of arg('--dsf', '1,1.5').split(',').map(Number)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rename-top-')), data = path.join(root, 'data'), home = path.join(root, 'home'), cwd = path.join(root, 'work'), ca = path.join(home, '.cac'); for (const d of [data, home, cwd, ca]) fs.mkdirSync(d, { recursive: true });
    const now = Date.now(), sessions = Array.from({ length: 26 }, (_, i) => ({ hubId: 'top-' + i, title: '第 ' + (i + 1) + ' 个会话', kind: 'codeagent', cwd, ccSessionId: crypto.randomUUID(), codeagentConfigDir: ca, lastMessageTime: now - i * 1000, updatedAt: now - i * 1000, savedAt: now, schemaVersion: 1 }));
    fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions }));
    try {
      hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'rename-top', windowMode: 'background', extraArgs: ['--force-device-scale-factor=' + dsf], extraEnv: { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E: '1',
        AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/', AI_HUB_CODEAGENT_COMMAND: path.join(root, 'none.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: ca, AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'), AI_HUB_ONBOARDING: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js') } });
      c = await connectFirstPage(hub); const ROW = '.session-item[data-session-id^="top-"],[data-session-id^="top-"]';
      const until = async (x, what) => { for (const e = Date.now() + 40000; Date.now() < e; await sleep(200)) { const v = await c.eval(x).catch(() => 0); if (v) return v; } throw Error('等不到 ' + what); };
      // 侧栏默认把休眠会话收成一行「休眠 N」：改成「照常显示」再重载，列表才铺满一屏。
      await until(`!!window.WorkspaceController&&!!document.getElementById('context-menu')`, '主界面'); await c.eval(`localStorage.setItem('hubSidebarDormantMode','show');window.__old=1;setTimeout(()=>location.reload(),0);1`); await until(`!window.__old&&!!window.WorkspaceController`, '重载后的主界面');
      // 每个目录默认只列 6 行，其余在「展开更多」里：点开它。
      await until(`(()=>{const b=document.querySelector('.sidebar-folder-more[aria-expanded="false"]');if(b)b.click();return document.querySelectorAll(${j(ROW)}).length>6})()`, '展开更多').catch(()=>{});
      try { await until(`document.querySelectorAll(${j(ROW)}).length>=20`, '会话列表'); } catch (e) { fs.writeFileSync(path.join(out, '列表没出来.jpg'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 50 })).data, 'base64')); throw Error(e.message + ' ' + await c.eval(`document.querySelectorAll(${j(ROW)}).length+' 行；'+(document.querySelector('.sidebar-auto-group')?.parentElement?.innerText||document.body.innerText).slice(0,300)`)); } await sleep(2500); await c.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());1`);
      n = await native(hub.pid || hub.child.pid);
      const hit = async pts => { const k = await c.eval('devicePixelRatio'); return (await n.ask('hit ' + pts.map(p => Math.round(p.x * k) + ',' + Math.round(p.y * k)).join(' '))).split(',').map(Number); };
      const mouse = async (button, p) => { for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button, clickCount: 1 }); };
      for (const [w, h] of [[1440, 900], [1100, 700], [1000, 640]]) for (const zoom of [100, 125]) {
        await n.ask(`size ${Math.round(w * dsf)} ${Math.round(h * dsf)}`); await c.eval(`require('electron').webFrame.setZoomFactor(${zoom / 100});1`); await sleep(900);
        const size = await c.eval('[innerWidth,innerHeight]'), bar = await c.eval(`(()=>{const t=document.getElementById('app-toolbar').getBoundingClientRect();return {h:t.height,x:t.left+t.width/2}})()`);
        // 自证：顶栏空白处应判成标题栏，否则这台机器上的命中测试不可信（最上面几像素是窗口边框，取中线、横着扫一遍）
        const caption = (await hit(Array.from({ length: 40 }, (_, i) => ({ x: Math.round(size[0] * (0.05 + i * 0.02)), y: Math.round(bar.h / 2) })))).filter(v => v === 2).length;
        const ys = await c.eval(`[...new Set([...document.querySelectorAll(${j(ROW)})].map(e=>e.getBoundingClientRect()).filter(r=>r.height>10&&r.left<400&&r.top>60&&r.bottom<innerHeight-30).map(r=>Math.round(r.top+r.height/2)+':'+Math.round(r.left+r.width/2)))]`);
        const tag = `${w}x${h} 界面${zoom}% 系统${dsf * 100}%`; let miss = 0, minTop = 1e9, shotDone = false;
        for (const s of ys) { const [y, x] = s.split(':').map(Number); await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await mouse('right', { x, y }); await sleep(130);
          const m = await c.eval(`(()=>{const m=document.getElementById('context-menu');if(m.style.display==='none')return null;return {top:m.getBoundingClientRect().top,bottom:m.getBoundingClientRect().bottom,items:[...m.querySelectorAll('button')].filter(b=>b.getClientRects().length).map(b=>{const r=b.getBoundingClientRect();return{t:b.textContent.trim(),x:r.left+r.width/2,y:r.top+r.height/2,h:r.height}})}})()`); if (!m || !m.items.length) continue;
          await sleep(60); const v = await hit(m.items); total += 1; minTop = Math.min(minTop, m.top); if (m.top < bar.h) clamped += 1;
          const lost = m.items.filter((it, i) => v[i] !== 1 && it.y + it.h / 2 <= m.bottom) /* 菜单比窗口高时能滚动，底下露半截的不算 */.map(it => it.t); if (lost.length) { miss += 1; if (!shotDone) { shotDone = true; fs.writeFileSync(path.join(out, tag.replace(/[^\w]+/g, '-') + '.jpg'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 50 })).data, 'base64')); rows.push({ tag, 行高度: y, 菜单顶: Math.round(m.top), 点不到: lost }); } }
          await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await c.eval(`document.getElementById('context-menu').style.display='none';1`); }
        // 改名框本身：框、输入、两个按钮都要点得到
        await c.eval(`document.getElementById('context-menu').style.display='none';1`); const [y0, x0] = ys[Math.floor(ys.length / 2)].split(':').map(Number); await mouse('right', { x: x0, y: y0 }); await sleep(150); await c.eval(`document.querySelector('#context-menu [data-action="rename"]').click();1`); await sleep(350);
        const box = await c.eval(`[...document.querySelectorAll('.hub-name-dialog input,.hub-name-dialog button')].map(e=>{const r=e.getBoundingClientRect();return{t:e.textContent||'输入框',x:r.left+r.width/2,y:r.top+r.height/2}})`), bv = box.length ? await hit(box) : []; await c.eval(`document.querySelector('.hub-name-dialog button')?.click();1`);
        const ok = caption > 0 && ys.length > 3 && !miss && box.length === 3 && bv.every(v => v === 1); if (!ok) bad.push(tag); console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} ${j({ 内容区: size, 顶栏高: bar.h, 自证拖动区: caption + '/40', 试了几行: ys.length, 有项点不到的行: miss, 菜单最高到: Math.round(minTop), 改名框: bv })}`);
      }
    } catch (e) { bad.push('中断'); console.log('FAIL 中断 ' + String(e.stack || e).slice(0, 600)); }
    try { n?.close(); } catch { /* 已关 */ } try { await c?.close?.(); } catch { /* 已断 */ } if (hub) await gracefulQuit(hub).catch(() => {}); hub = c = n = null; try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留着 */ }
  }
  for (const r of rows) console.log('LOST ' + j(r)); if (!clamped) { bad.push('没有一次菜单压到顶栏，场景没造出来'); }
  console.log(`${bad.length ? 'ALL FAIL ' + bad.length : 'ALL PASS'} 共右键 ${total} 次，菜单压到顶栏 ${clamped} 次 ${bad.join('；')}`); process.exit(bad.length ? 1 : 0);
})();
