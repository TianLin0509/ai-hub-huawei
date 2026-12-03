'use strict';
// 群聊派发前唤醒休眠成员（main/groupchat/tier-member-wake.js）真实界面验收：隔离 Hub + 假 CLI + 3 位休眠成员，1440×900。
//   1. 头像只选 1 位（3 位都休眠）→ 横幅「正在唤醒 1 位成员…」，只恢复这 1 位，消息发给它；
//   2. 头像选 A、正文 @m2 → 只唤醒 B；
//   3. 唯一目标 C 的会话记录被删 → 本轮不派发，界面显示「…找不到它的会话记录…没有发出去」，原话回到输入框；
//   对照：不设档位（隔离实例按高配）、成员是手动休眠（suspendReason=user-suspend，非自动收走） → 不出唤醒横幅、不恢复（行为同原来）。
// 用法：node tests/capture-group-wake-cdp.js   截图目录 HUB_CAPTURE_DIR（默认系统临时目录）。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(label, read, ms = 30000, step = 150) { const end = Date.now() + ms; while (Date.now() < end) { const v = await read().catch(() => null); if (v) return v; await wait(step); } throw Error('Timeout: ' + label); }
const outDir = process.env.HUB_CAPTURE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'group-wake-shots-'));
fs.mkdirSync(outDir, { recursive: true });
const MEETING_ID = 'meeting-group-wake-e2e';
const MEMBERS = ['member-wake-a', 'member-wake-b', 'member-wake-c'];
const TITLES = ['方案组', '仿真组', '审查组'];

function seed(root, { suspendReason, lowOverhead }) {
  const data = path.join(root, 'data'), home = path.join(root, 'home'), work = path.join(root, 'workspace'), bin = path.join(root, 'fake-bin'), codexHome = path.join(root, 'codex-home');
  for (const d of [data, home, work, bin, codexHome, path.join(data, 'meetings'), path.join(data, 'sessions')]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(bin, 'fake-cli.js');
  fs.writeFileSync(cli, "'use strict';\nprocess.stdout.write('[fake-cli]\\r\\n');\nsetInterval(() => {}, 60000);\n", 'utf8');
  for (const p of ['claude', 'codex']) fs.writeFileSync(path.join(bin, `${p}.cmd`), `@echo off\r\n"${process.execPath}" "${cli}" ${p} %*\r\n`, 'utf8');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: {
    claude: { backend: 'subscription' },
    codex: { backend: 'subscription', subscription_profile: 'e2e', subscription_profiles: [{ id: 'e2e', label: 'E2E', home: codexHome }] } } }, null, 2));
  if (lowOverhead) fs.writeFileSync(path.join(data, 'optional-features.json'), JSON.stringify({ lowOverhead: true, lowOverheadVersion: 1, lowOverheadUserSet: true }));
  const now = Date.now();
  const projDir = path.join(home, '.claude', 'projects', 'gc-wake');
  fs.mkdirSync(projDir, { recursive: true });
  const sessions = MEMBERS.map((hubId, i) => {
    const sid = `7777777${i}-7777-4777-8777-77777777777${i}`;
    const file = path.join(projDir, `${sid}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-03T10:00:00Z', sessionId: sid, cwd: work, message: { role: 'user', content: '你好' } }) + '\n');
    const meta = { schemaVersion: 1, hubId, kind: 'claude', title: TITLES[i], cwd: work, meetingId: MEETING_ID, ccSessionId: sid, transcriptPath: file,
      status: 'dormant', suspendReason, lastMessageTime: now - 60000, updatedAt: now - 60000 };
    fs.writeFileSync(path.join(data, 'sessions', `${hubId}.json`), JSON.stringify(meta, null, 2));
    return meta;
  });
  const meeting = { schemaVersion: 2, id: MEETING_ID, title: '休眠唤醒群', scene: 'general', mode: 'free', groupChat: true, groupMode: 'deliberation',
    workspace: work, workspaceLabel: '休眠唤醒群', createdAt: now - 60000, updatedAt: now - 60000, lastMessageTime: now - 60000,
    subSessions: MEMBERS, slotSpecs: MEMBERS.map(() => ({ kind: 'claude' })), participants: [0],
    _cursors: Object.fromEntries(MEMBERS.map(m => [m, 0])), _nextIdx: 0, _timeline: [] };
  fs.writeFileSync(path.join(data, 'meetings', `${MEETING_ID}.json`), JSON.stringify(meeting));
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, immersiveByMeeting: {}, meetings: [meeting], sessions }, null, 2));
  return { data, home, bin, codexHome };
}

async function launch(root, label, tierEnv, fx) {
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const hub = await launchIsolatedHub({ dataDir: fx.data, port: await freePort(), label, windowMode: 'hidden', extraEnv: {
    [pathKey]: `${fx.bin}${path.delimiter}${process.env[pathKey] || ''}`,
    CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: fx.home, HOME: fx.home, USERPROFILE: fx.home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    HUB_CLAUDE_BACKEND: 'subscription', HUB_CODEX_BACKEND: 'subscription', HUB_CODEX_PROFILE: 'e2e', HUB_SESSION_SEARCH_PREWARM: '0', ...tierEnv } });
  const c = await connectFirstPage(hub, t => t.type === 'page' && /renderer[\\/]index\.html/.test(t.url));
  await c.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('meeting in sidebar', () => c.eval(`!!document.querySelector('[data-meeting-id="${MEETING_ID}"]')`), 60000);
  await clickSel(c, `[data-meeting-id="${MEETING_ID}"]`);
  await until('group composer', () => c.eval(`activeMeetingId === ${JSON.stringify(MEETING_ID)} && !!document.getElementById('mr-input-box')`));
  await wait(800);
  // 点开群聊会自动恢复全部成员（侧栏点开群聊的既有做法）。所以等它们起来后，再把 3 位成员休眠，
  await until('成员恢复完成', () => c.eval(`${JSON.stringify(MEMBERS)}.every(s=>{const x=sessions.get(s);return x&&x.status!=='dormant'})`), 60000, 300);
  await wait(1500);
  for (const sid of MEMBERS) {
    const r = await c.eval(`require('electron').ipcRenderer.invoke('suspend-session',{sessionId:${JSON.stringify(sid)}})`);
    if (!r || !r.ok) throw Error('休眠成员失败 ' + sid + ' ' + JSON.stringify(r));
  }
  await until('3 位成员休眠', () => c.eval(`${JSON.stringify(MEMBERS)}.every(s=>{const x=sessions.get(s);return x&&x.status==='dormant'})`), 30000, 300);
  await wait(1000);
  // 记录横幅出现过的每一版文字（唤醒可能很快，截图之外留文字证据）。
  // __bannerTrace 带时间戳（含收起），用来从录屏帧里挑出「正在唤醒」亮着的那一帧。
  await c.eval(`(()=>{window.__bannerLog=[];window.__bannerTrace=[];let last=null;const seen=()=>{const b=document.getElementById('mr-gc-soft-alert-banner');const t=b&&b.style.display!=='none'?b.innerText.replace(/\\s+/g,' ').trim():'';
    if(t!==last){last=t;window.__bannerTrace.push({t:Date.now(),text:t});}if(t&&window.__bannerLog.at(-1)!==t)window.__bannerLog.push(t);};
    new MutationObserver(seen).observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['style','class']});})()`);
  return { hub, c };
}
async function clickSel(c, sel) {
  const p = await until(sel + ' clickable', () => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();if(r.width<=0)return null;return {x:r.x+r.width/2,y:r.y+r.height/2}})()`), 15000);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
}
async function typeText(c, text) { for (const ch of text) { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }); } await wait(200); }
async function pressEsc(c) { const b = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }; await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...b }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...b }); await wait(150); }
async function shot(c, name) {
  const file = path.join(outDir, `20261203-群聊唤醒-${name}.png`);
  fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  console.log('  📷 ' + file);
  return file;
}
const readUi = c => c.eval(`(()=>{const b=document.getElementById('mr-gc-soft-alert-banner');
  const st=${JSON.stringify(MEMBERS)}.map(s=>{const x=sessions.get(s);return x?x.status:null});
  const checked=[...document.querySelectorAll('.mr-free-avatar-chk[data-slot-idx]')].filter(e=>e.classList.contains('checked')).map(e=>+e.dataset.slotIdx);
  return {banner:b&&b.style.display!=='none'?b.innerText.replace(/\\s+/g,' ').trim():'',status:st,checked,log:window.__bannerLog.slice(),
    box:readContenteditablePlainText(document.getElementById('mr-input-box'))}})()`);
// 发一句：点输入框 → 清空 → 打字 → 若 @ 菜单弹出就 Esc 关掉 → 点发送按钮（等同回车）。
async function send(c, text) {
  await clickSel(c, '#mr-input-box');
  await c.eval(`(()=>{const b=document.getElementById('mr-input-box');b.textContent='';b.focus();b.dispatchEvent(new Event('input',{bubbles:true}));window.__bannerLog=[];window.__bannerTrace=[];})()`);
  await typeText(c, text);
  if (await c.eval(`(()=>{const m=document.getElementById('mr-gc-mention-menu');return !!m&&m.style.display!=='none'&&!!m.querySelector('.mr-gc-mention-item')})()`)) await pressEsc(c);
  const b = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await c.send('Input.dispatchKeyEvent', { type: 'keyDown', ...b, text: '\r', unmodifiedText: '\r' });
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...b });
}
// 「正在唤醒…」实测只亮几十毫秒（恢复会话很快返回，之后等 CLI 就绪在派发里），轮询截图抓不到。
// 改为发送期间录屏（Page.startScreencast），按横幅时间戳挑出「正在唤醒」亮着时渲染出的帧存盘。
async function recordWaking(c, name, action) {
  const frames = [];
  const onMsg = data => { let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.method !== 'Page.screencastFrame') return;
    frames.push({ t: m.params.metadata.timestamp * 1000, data: m.params.data });
    c.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {}); };
  c.ws.on('message', onMsg);
  await c.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  try {
    await action();
    await until('唤醒横幅出现', () => c.eval(`(window.__bannerTrace||[]).some(x=>/正在唤醒/.test(x.text))`), 20000, 100).catch(() => null);
    await wait(500);
  } finally { await c.send('Page.stopScreencast').catch(() => {}); c.ws.off('message', onMsg); }
  const trace = await c.eval(`window.__bannerTrace`);
  const i = trace.findIndex(x => /正在唤醒/.test(x.text));
  if (i < 0) { console.log('    录屏期间横幅轨迹没有「正在唤醒」：' + JSON.stringify(trace).slice(0, 300)); return null; }
  const from = trace[i].t, to = trace[i + 1] ? trace[i + 1].t : Infinity;
  const frame = frames.find(f => f.t >= from && f.t <= to + 5);
  console.log(`    「正在唤醒」亮了 ${to === Infinity ? '?' : to - from} ms，录到 ${frames.length} 帧，${frame ? '命中 1 帧' : '期间没有渲染帧'}`);
  if (!frame) return null;
  const file = path.join(outDir, `20261203-群聊唤醒-${name}.png`);
  fs.writeFileSync(file, Buffer.from(frame.data, 'base64'));
  console.log('  📷 ' + file);
  return file;
}
const wakeLogs = hub => hub.log().filter(l => l.includes('[hardware-tier] 群聊') && l.includes('派发前唤醒'));
// 本轮发出去的 user 消息：读主进程群聊记录里是否出现这句话。
const sentTo = (c, text) => c.eval(`(async()=>{const {ipcRenderer}=require('electron');try{const s=await ipcRenderer.invoke('groupchat:get-state',{meetingId:${JSON.stringify(MEETING_ID)}});return JSON.stringify(s||null).includes(${JSON.stringify(text)});}catch(e){return 'ERR '+e.message}})()`);

(async () => {
  const ok = (cond, label, detail) => { assert.ok(cond, label + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); console.log('  ✓ ' + label + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); };
  let run = null;
  const t0 = Date.now();
  try {
    console.log('A. 标准档 + 低开销模式开，3 位成员休眠（suspendReason=idle-timeout）');
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), '20261203-群聊唤醒-a-'));
    const fxA = seed(rootA, { suspendReason: 'idle-timeout', lowOverhead: true });
    run = await launch(rootA, 'group-wake-a', { AI_HUB_HW_TIER: 'standard' }, fxA);
    let { c, hub } = run;
    let ui = await readUi(c);
    ok(ui.status.every(s => s === 'dormant'), '启动后 3 位成员都是休眠', ui.status);
    ok(JSON.stringify(ui.checked) === '[0]', '头像只点亮第 1 位（方案组）', ui.checked);
    await shot(c, 'A0-三位休眠只选1位');

    // 1. 头像单选
    await recordWaking(c, 'A1-正在唤醒1位', () => send(c, '请方案组先说'));
    await until('A 恢复', async () => (await readUi(c)).status[0] !== 'dormant', 70000, 300);
    await wait(2500);
    ui = await readUi(c);
    console.log('    横幅历史', JSON.stringify(ui.log), '日志', JSON.stringify(wakeLogs(hub)));
    ok(ui.log.some(t => t.includes('正在唤醒 1 位成员')), '横幅出现过「正在唤醒 1 位成员…」', ui.log);
    ok(ui.status[0] !== 'dormant' && ui.status[1] === 'dormant' && ui.status[2] === 'dormant', '只恢复方案组，另 2 位仍休眠', ui.status);
    ok(wakeLogs(hub).some(l => /唤醒休眠成员 1 位，失败 0 位/.test(l)), '主进程日志：唤醒 1 位失败 0 位', wakeLogs(hub));
    ok(!/没有发出去|没唤醒/.test(ui.banner), '没有失败横幅', ui.banner);
    ok(await sentTo(c, '请方案组先说') === true, '消息已进群聊记录（发给了方案组）');
    await shot(c, 'A2-单选唤醒完成');

    // 2. 头像 A + @m2
    const before2 = wakeLogs(hub).length;
    await recordWaking(c, 'B1-点名正在唤醒', () => send(c, '@m2 请仿真组补充一下'));
    await until('B 恢复', async () => (await readUi(c)).status[1] !== 'dormant', 70000, 300);
    await wait(2500);
    ui = await readUi(c);
    const logs2 = wakeLogs(hub).slice(before2);
    console.log('    横幅历史', JSON.stringify(ui.log), '日志', JSON.stringify(logs2));
    ok(ui.log.some(t => t.includes('正在唤醒 1 位成员')), '@点名：横幅「正在唤醒 1 位成员…」', ui.log);
    ok(ui.status[1] !== 'dormant' && ui.status[2] === 'dormant', '@m2 只唤醒仿真组，审查组仍休眠', ui.status);
    ok(logs2.some(l => /唤醒休眠成员 1 位，失败 0 位/.test(l)), '主进程日志：本轮唤醒 1 位', logs2);
    ok(JSON.stringify(ui.checked) === '[0]', '头像选择不被 @点名改动', ui.checked);
    await shot(c, 'B2-点名唤醒完成');

    // 3. 唯一目标的会话记录被删 → 全失败
    const metaC = path.join(fxA.data, 'sessions', `${MEMBERS[2]}.json`);
    fs.rmSync(metaC, { force: true });
    ok(!fs.existsSync(metaC), '已删掉审查组的会话记录文件');
    const before3 = wakeLogs(hub).length;
    const text3 = '@m3 审查组看下这版';
    await send(c, text3);
    const fail = await until('失败提示', () => c.eval(`(()=>{const b=document.getElementById('mr-gc-soft-alert-banner');const t=b&&b.style.display!=='none'?b.innerText.replace(/\\s+/g,' '):'';return /没有发出去/.test(t)?t:null})()`), 70000, 200);
    await wait(800);
    ui = await readUi(c);
    const logs3 = wakeLogs(hub).slice(before3);
    console.log('    横幅历史', JSON.stringify(ui.log), '日志', JSON.stringify(logs3));
    ok(/(审查组|m3)（找不到它的会话记录） 没唤醒，这条没有发出去/.test(fail), "界面显示原因「m3（找不到它的会话记录）…没有发出去」（记录没了，名字只能退回成员编号）", fail);
    ok(logs3.some(l => /唤醒休眠成员 1 位，失败 1 位/.test(l)), '主进程日志：唤醒 1 位失败 1 位', logs3);
    ok(ui.box.includes('审查组看下这版'), '原话回到输入框，没有丢', ui.box);
    ok(ui.status[2] === 'dormant', '审查组仍休眠', ui.status);
    await shot(c, 'C1-全失败没有发出去');
    await gracefulQuit(hub); run = null;

    if (process.env.SKIP_CONTROL !== '1') {
      console.log('D. 对照：不设档位（按高配）、成员手动休眠（user-suspend）');
      const rootD = fs.mkdtempSync(path.join(os.tmpdir(), '20261203-群聊唤醒-d-'));
      const fxD = seed(rootD, { suspendReason: 'manual', lowOverhead: false });
      run = await launch(rootD, 'group-wake-d', { AI_HUB_HW_TIER: '' }, fxD);
      ({ c, hub } = run);
      await send(c, '对照组发一句');
      await wait(6000);
      ui = await readUi(c);
      console.log('    横幅历史', JSON.stringify(ui.log), '日志', JSON.stringify(wakeLogs(hub)));
      ok(!ui.log.some(t => /正在唤醒/.test(t)), '不出现唤醒横幅', ui.log);
      ok(wakeLogs(hub).length === 0, '主进程没有唤醒日志');
      ok(ui.status.every(s => s === 'dormant'), '成员保持休眠（当缺席，同原来）', ui.status);
      await shot(c, 'D1-对照不唤醒');
      await gracefulQuit(hub); run = null;
    }
    console.log(`全部通过，用时 ${Math.round((Date.now() - t0) / 1000)} 秒；截图目录 ${outDir}`);
  } catch (e) {
    console.error('✗ ' + (e && e.stack || e));
    if (run) {
      try { await shot(run.c, 'fail'); } catch {}
      try { console.error('--- 主进程日志尾部 ---\n' + run.hub.log().slice(-40).join('\n')); } catch {}
    }
    process.exitCode = 1;
  } finally {
    if (run) await gracefulQuit(run.hub).catch(() => {});
  }
})();
