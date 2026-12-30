'use strict';
// 真实启动隔离 Hub，验证「一处出错不连累整个启动」和「启动中心点得快也走对线路」。零凭据、不调模型。
// 阶段 1：总表里夹两条坏会话、一条坏群聊。期望正常会话与群聊全部显示、能点开。
// 阶段 2：启动中心从 CodeAgent 切到 Claude Code 后立即点启动（线路设置故意晚到 1.5 秒）。期望先保存公司线路，再带公司模型建会话。
//         测试机没装 CodeAgent 和 Claude Code，先标成已装；建会话这一步在界面里截下来，不真的起命令行。
// 阶段 3：本地存储写不进去时重新载入界面。期望界面照常起来。
// 阶段 4：正常退出。期望坏记录还在磁盘上。
// 用法：node tests/e2e-20261230-launch-boot-cdp.js [--shots <目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const at = process.argv.indexOf('--shots'), shots = at > 0 ? process.argv[at + 1] : '';
const MODEL = 'deepseek-v4.1-flash-1214';

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-boot-')), data = path.join(root, 'data'), work = path.join(root, 'ws', '20261230-demo');
  for (const d of [data, work]) fs.mkdirSync(d, { recursive: true });
  if (shots) fs.mkdirSync(shots, { recursive: true });
  require('../core/company-proxy/model-catalog.cjs').writeCache(data, { schema: 1, accounts: { personal: { at: Date.now(), models: [{ id: MODEL, label: MODEL, menuId: MODEL }] } } });
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, when = Date.now() - 3600000;
  const session = (n, extra = {}) => ({ hubId: id(n), kind: 'codeagent', title: `历史会话 ${n}`, cwd: work, ccSessionId: id(n), agentRuntime: 'pty', currentModel: { id: MODEL, displayName: MODEL },
    lastMessageTime: when - n * 60000, updatedAt: when, schemaVersion: 1, ...extra });
  const group = (n, extra = {}) => ({ id: id(900 + n), type: 'meeting', title: `历史群聊 ${n}`, scene: 'general', mode: 'free', groupChat: true, layout: 'focus', subSessions: [], slotSpecs: [], userRenamed: true,
    createdAt: when, lastMessageTime: when - n * 60000, updatedAt: when, schemaVersion: 2, ...extra });
  const sessions = Array.from({ length: 12 }, (_, i) => session(i + 1));
  // 坏会话 1：模型名混进控制字符（旧版会让它后面的全部不加载）；坏会话 2：标题和目录不是文字。
  sessions[3] = session(4, { kind: 'codex', title: '坏会话 模型名', codexSid: id(4), codexSessionsRoot: path.join(data, 'codex-api-profile', 'sessions'), currentModel: null, model: 'gpt-5\u0007' });
  sessions[6] = session(7, { title: { text: '坏会话 标题' }, cwd: ['x'] });
  const meetings = [group(1), group(2, { title: { text: '坏群聊' }, subSessions: { a: 1 }, participants: 3 }), group(3), group(4)];
  const stateFile = path.join(data, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, cleanShutdown: true, sessions, meetings, immersiveByMeeting: {} }));
  const R = {}; let hub, c;
  const until = async (expr, label, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await c.eval(expr).catch(() => false)) return; throw new Error('等不到：' + label); };
  const shot = async name => { if (!shots) return; const s = await c.send('Page.captureScreenshot', { format: 'webp', quality: 45 }); fs.writeFileSync(path.join(shots, name + '.webp'), Buffer.from(s.data, 'base64')); };
  const listed = `[...sessions.values()].filter(s=>/^0{8}-/.test(s.id)).length`;
  // 休眠的和超出行数的默认收着：逐个点开，才数得全。
  const expand = async () => { for (let i = 0; i < 8; i++) { const more = await c.eval(`(()=>{const b=[...document.querySelectorAll('#session-list button')].find(x=>x.matches('.sidebar-dormant-fold[aria-expanded="false"]')||/^展开更多/.test(x.textContent));if(!b)return false;b.click();return true})()`); await sleep(400); if (!more) break; } };
  const ready = `typeof initialSidebarBootDone!=='undefined'&&initialSidebarBootDone&&sessions.size>0`;
  try {
    hub = await launchIsolatedHub({ entryPath: path.join(__dirname, '..'), cwd: path.join(__dirname, '..'), dataDir: data, port: await freePort(), windowMode: 'background', label: 'launch-boot',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: path.dirname(work), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(ready, '启动收尾'); await sleep(3000);
    await expand();
    // 阶段 1
    R.sessionsInUi = await c.eval(listed);
    R.meetingsInUi = await c.eval('Object.keys(meetings).length');
    R.rows = await c.eval(`(()=>{const t=document.getElementById('session-list').innerText;return {sessions:[1,2,3,5,6,8,9,10,11,12].filter(n=>t.includes('历史会话 '+n)).length,groups:[1,3,4].filter(n=>t.includes('历史群聊 '+n)).length}})()`);
    await shot('1-sidebar');
    await c.eval(`(document.querySelector('.session-item[data-session-id="${id(12)}"]').click(),true)`);
    await until(`activeSessionId===${JSON.stringify(id(12))}`, '打开坏记录后面的会话', 15000);
    R.openSession = true; await sleep(800);
    await c.eval(`(document.querySelector('.session-item[data-meeting-id="${id(904)}"]').click(),true)`);
    await until(`activeMeetingId===${JSON.stringify(id(904))}&&document.body.innerText.includes('历史群聊 4')`, '打开坏记录后面的群聊', 15000);
    R.openGroup = true; await sleep(1500); await shot('2-group');
    // 阶段 2
    await c.eval(`(()=>{const {ipcRenderer}=require('electron');const real=ipcRenderer.invoke.bind(ipcRenderer);window.__calls=[];
      ipcRenderer.invoke=async(ch,...a)=>{
        if(ch==='codeagent:available')return {installed:true};
        if(ch==='company-api:get')await new Promise(r=>setTimeout(r,1500));
        if(ch==='company-api:save'){const r=await real(ch,...a);window.__calls.push({ch,req:a[0],ok:!!r?.ok,error:r?.error||''});return r;}
        if(ch==='create-session'){window.__calls.push({ch,kind:a[0]?.kind,opts:a[0]?.opts});throw new Error('实测到此为止，不启动命令行');}
        return real(ch,...a);};return require('.'+'/codeagent-preference').refresh(ipcRenderer,{force:true});})()`);
    await c.eval(`(LaunchCenter.open('session',{kind:'codeagent'}),true)`);
    await until(`document.getElementById('new-session-menu').style.display==='flex'`, '启动中心打开');
    await sleep(2500);
    R.instant = await c.eval(`(()=>{const k=document.querySelector('.new-session-option[data-kind="claude"]');k.dataset.installed='1';k.click();const b=document.getElementById('new-session-submit');b.click();return {text:b.textContent,busy:WorkspaceController.isBusy()};})()`);
    await sleep(300); await shot('3-launching');
    await until(`window.__calls.some(x=>x.ch==='create-session')`, '走到建会话', 60000); await sleep(500);
    R.calls = await c.eval('window.__calls');
    R.error = await c.eval(`document.getElementById('new-session-error').textContent`);
    // 阶段 3
    await c.send('Page.enable');
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `Storage.prototype.setItem=function(){throw new DOMException('exceeded the quota','QuotaExceededError');};` });
    await c.send('Page.reload'); await sleep(1500);
    await until(ready, '本地存储写不进时启动收尾'); await sleep(3000);
    await expand();
    R.fullStorage = await c.eval(`(()=>{let blocked=false;try{localStorage.setItem('x','1')}catch{blocked=true}return {blocked,sessions:${listed},rows:document.querySelectorAll('#session-list .session-item').length,home:currentAppToolbarView()}})()`);
    await c.eval(`(document.querySelector('.session-item[data-session-id="${id(11)}"]').click(),true)`);
    await until(`activeSessionId===${JSON.stringify(id(11))}`, '本地存储写不进时打开会话', 15000);
    await shot('4-full-storage');
    // 阶段 4：改一条正常会话触发保存，再正常退出
    await c.eval(`(sessions.get(${JSON.stringify(id(1))}).pinned=true,schedulePersist(),true)`);
    await sleep(3000);
    try { c.close(); } catch { /* 随 Hub 关闭 */ }
    await gracefulQuit(hub); hub = null;
    const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8')), find = n => disk.sessions.find(s => s.hubId === id(n));
    R.disk = { sessions: disk.sessions.filter(s => /^0{8}-/.test(s.hubId)).length, meetings: disk.meetings.length, badModel: find(4)?.model === 'gpt-5\u0007' && find(4)?.codexSid === id(4),
      badTitle: JSON.stringify(find(7)?.cwd) === '["x"]', badGroup: disk.meetings.some(m => m.id === id(902)), savedPin: find(1)?.pinned === true };
    const [save, create] = [R.calls.find(x => x.ch === 'company-api:save'), R.calls.find(x => x.ch === 'create-session')];
    R.checks = { all: R.sessionsInUi === 12 && R.meetingsInUi === 4 && R.rows.sessions === 10 && R.rows.groups === 3, instant: /检查内存|读取模型/.test(R.instant.text) && R.instant.busy,
      route: !!save && save.ok && save.req.kind === 'claude' && save.req.backend === 'proxy' && R.calls.indexOf(save) < R.calls.indexOf(create) && create.kind === 'claude' && create.opts.model === save.req.model,
      storage: R.fullStorage.blocked && R.fullStorage.sessions === 12 && R.fullStorage.rows > 0, disk: R.disk.sessions === 12 && R.disk.meetings === 4 && R.disk.badModel && R.disk.badTitle && R.disk.badGroup && R.disk.savedPin };
    R.pass = Object.values(R.checks).every(Boolean);
  } catch (e) { R.failed = e.message; R.pass = false; if (c) await shot('failed').catch(() => {}); }
  finally { if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 系统稍后清 */ } }
  console.log('RESULT ' + JSON.stringify(R));
  process.exit(R.pass ? 0 : 1);
})();
