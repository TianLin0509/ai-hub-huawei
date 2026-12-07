'use strict';
// 唤醒失败与唤醒后发送失败：消息一条都不丢（2026-12-03 审查 r1 复测）。隔离 Hub（后台窗口、独立数据目录）+ 替身 CodeAgent，
// 按用户真实操作在输入框里键入、回车：
//   场景一：休眠 → 点开 → 唤醒期间连发两条 → 唤醒失败（渲染层让 resume-session 4 秒后报错）。
//           期望：两条原文都还在（一条回到输入框、一条在重发条），排队气泡撤掉，替身没收到；状态行给「重试」，点了能醒。
//   场景二：休眠 → 点开 → 唤醒期间发一条 → 唤醒成功，但这条发送被拒（渲染层让 session:send-prompt 回 notSent）。
//           期望：原文回到唤醒后重建的那个输入框（不写进已脱离页面的旧输入框），重发条可见。
// 用法：node tests/e2e-wake-failure-cdp.js [--out <json>] [--entry <仓库目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const ENTRY = path.resolve(arg('entry', path.join(__dirname, '..')));
const REPO = path.join(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-fail-'));
const OUT = arg('out', path.join(os.tmpdir(), `wake-fail-${Date.now()}.json`));
const log = m => console.error('[wake-fail] ' + m);
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

let hub = null, c = null;
async function until(expr, what, ms = 60000, every = 50) {
  const end = Date.now() + ms; let lastErr;
  while (Date.now() < end) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { lastErr = e.message; } await sleep(every); }
  throw Error('timeout: ' + what + (lastErr ? ' (' + lastErr + ')' : ''));
}
async function click(selector) {
  const pt = await c.eval(`(async()=>{const e=document.querySelector(${j(selector)});if(!e||e.offsetParent===null)return null;e.scrollIntoView({block:'nearest'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const r=e.getBoundingClientRect();return{x:r.x+Math.min(80,r.width/2),y:r.y+r.height/2};})()`);
  if (!pt) return false;
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...pt, button: 'left', clickCount: 1 });
  return true;
}
async function typeAndEnter(sid, text) {
  await c.eval(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(sid)}&&b.offsetParent!==null);const box=bar.querySelector('.floating-input-box');box.focus();return true;})()`);
  await c.send('Input.insertText', { text });
  for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
}
const composerState = sid => `(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(sid)}&&b.offsetParent!==null);
  const box=bar&&bar.querySelector('.floating-input-box');const strip=bar&&bar.querySelector('.composer-resend-strip');
  const ov=document.getElementById('msg-overlay');const ws=document.querySelector('.composer[data-wake] .composer-status');
  return {box:box?box.innerText.trim():null,strip:strip&&strip.offsetParent!==null?strip.innerText.trim().slice(0,200):null,
    queuedChips:document.querySelectorAll('.wake-queued-chip').length,draft:floatingInputDrafts.get(${j(sid)})||null,
    wakeStrip:ws&&ws.offsetParent!==null?ws.textContent.slice(0,120):null,status:sessions.get(${j(sid)})?.status,
    pending:(composerResendPending.get(${j(sid)})||[]).map(e=>e.text),toasts:[...document.querySelectorAll('.toast')].map(t=>t.textContent.slice(0,140)),overlayTail:(ov?.textContent||'').slice(-300)};})()`;
const fakeGot = tag => { try { return fs.readFileSync(path.join(ROOT, 'fake.jsonl'), 'utf8').includes(tag); } catch { return false; } };

async function main() {
  const data = path.join(ROOT, 'data'), work = path.join(ROOT, 'ws', '20261203-wakefail'), personal = path.join(ROOT, 'codeagent-personal');
  for (const d of [data, work, personal]) fs.mkdirSync(d, { recursive: true });
  const modelFile = path.join(ROOT, 'answer-model.txt'); fs.writeFileSync(modelFile, 'fixture-model');
  const R = { entry: ENTRY, startedAt: new Date().toISOString(), s1: null, s2: null, errors: [] };
  const save = () => fs.writeFileSync(OUT, j(R, null, 2));
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'background', label: 'wake-fail', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.dirname(work), AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(ROOT, 'fake.jsonl'), CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile, CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'unused-claude'), CODEX_HOME: path.join(ROOT, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions!=="undefined" && typeof ipcRenderer!=="undefined" && typeof selectSession==="function"', 'renderer', 90000, 200);
    // 渲染层注入：window.__resumeMode = 'fail' 时唤醒 4 秒后报错，'slow' 时推迟 2.5 秒再唤醒；window.__failSendTag 命中的发送回 notSent。
    await c.eval(`(()=>{window.__warns=[];for(const k of ['warn','error']){const f=console[k].bind(console);console[k]=(...a)=>{try{window.__warns.push(Date.now()+' '+k+' '+a.map(x=>x&&x.stack?x.stack.slice(0,400):String(x)).join(' ').slice(0,600));}catch{}return f(...a);};}
      window.addEventListener('error',e=>window.__warns.push('onerror '+(e.error&&e.error.stack||e.message).slice(0,600)));
      const o=ipcRenderer.invoke.bind(ipcRenderer);window.__resumeMode='';window.__failSendTag='';
      ipcRenderer.invoke=(ch,...a)=>{
        if(ch==='resume-session'&&window.__resumeMode==='fail')return new Promise((_,rej)=>setTimeout(()=>rej(new Error('模拟：CodeAgent 启动失败')),4000));
        if(ch==='resume-session'&&window.__resumeMode==='slow')return new Promise(r=>setTimeout(r,2500)).then(()=>o(ch,...a));
        if(ch==='session:send-prompt'&&window.__failSendTag&&String(a[0]?.text||'').includes(window.__failSendTag))return Promise.resolve({ok:false,notSent:true,message:'模拟：CLI 暂时不能接收输入'});
        return o(ch,...a);};return true;})()`);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: 'wake-fail-A', codeagentAccount: 'personal' } })})`);
    if (!created?.id) throw Error('create-session ' + j(created));
    const A = created.id;
    const other = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'powershell', opts: { cwd: work, title: 'wake-fail-other' } })})`);
    await c.eval(`(selectSession(${j(A)}),applyViewMode('card'),true)`);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'session visible', 60000, 200);
    await sleep(2500);
    await c.eval(`ipcRenderer.invoke('session:send-prompt',{sessionId:${j(A)},text:'种子 seed',clientSubmissionId:'wf-seed'})`);
    await until(`(document.getElementById('msg-overlay')?.textContent||'').includes('夹具已收到：种子 seed')`, 'seed answer', 60000, 200);
    await sleep(1500);
    const toDormant = async () => {
      const tl = []; const w0 = Date.now(); const watch = setInterval(() => { c.eval(`[activeSessionId===${j(A)},sessions.get(${j(A)})?.status,document.querySelectorAll('.floating-input-bar').length,[...document.querySelectorAll('.floating-input-bar')].filter(b=>b.dataset.sessionId===${j(A)}).length,!!document.querySelector('.composer[data-wake] .composer-status')].join(',')`).then(v => { if (tl[tl.length - 1]?.v !== v) tl.push({ t: Date.now() - w0, v }); }).catch(() => {}); }, 100);
      R.timelines = R.timelines || []; R.timelines.push(tl);
      try {
      if (other?.id) await c.eval(`(selectSession(${j(other.id)}),true)`);
      await sleep(800);
      await c.eval(`ipcRenderer.invoke('suspend-session',{sessionId:${j(A)}})`);
      await until(`sessions.get(${j(A)})?.status==='dormant'`, 'dormant', 60000, 100);
      await sleep(1200);
      if (!await click(`.session-item[data-session-id="${A}"]`)) await c.eval(`(selectSession(${j(A)}),true)`);
      await until(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(A)});const box=bar&&bar.querySelector('.floating-input-box');return activeSessionId===${j(A)}&&box&&box.offsetParent!==null&&!box.disabled;})()`, 'input', 60000, 20).catch(async e => {
        log('input diag ' + j(await c.eval(`({active:activeSessionId,status:sessions.get(${j(A)})?.status,bars:[...document.querySelectorAll('.floating-input-bar')].map(b=>({sid:b.dataset.sessionId,vis:b.offsetParent!==null,dis:b.querySelector('.floating-input-box')?.disabled})),panel:(document.getElementById('terminal-panel')?.innerText||'').slice(0,300),view:currentView,timedOut:dormantResumeWatch.isTimedOut(${j(A)}),kids:[...document.getElementById('terminal-panel').children].map(e=>e.id||e.className).slice(0,12),warns:window.__warns.slice(-12)})`).catch(x => x.message)));
        try { const shot = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join('D:/Temp/m2port', '20261203-wake-fail-noinput.png'), Buffer.from(shot.data, 'base64')); } catch {}
        throw e;
      });
      } finally { setTimeout(() => clearInterval(watch), 3000); }
    };

    // ── 场景一：唤醒期间连发两条后唤醒失败 ──
    {
      const t1 = 'first' + Math.random().toString(36).slice(2, 6), t2 = 'second' + Math.random().toString(36).slice(2, 6);
      await c.eval(`(window.__resumeMode='fail',true)`);
      await toDormant();
      const t0 = Date.now();
      await typeAndEnter(A, t1);
      await sleep(300);
      await typeAndEnter(A, t2);
      await sleep(300);
      const during = await c.eval(composerState(A));
      await until(`document.querySelectorAll('.wake-queued-chip').length===0&&sessions.get(${j(A)})?.status==='dormant'&&!!document.querySelector('.composer-status-action[data-action-kind="wake-retry"]')`, 'wake failed', 30000, 50);
      await sleep(600);
      const after = await c.eval(composerState(A));
      const failMs = Date.now() - t0;
      // 失败后走秒停下：1 秒内状态行文字不该再变（失败行不带秒数在跳）。
      const w1 = await c.eval(`document.querySelector('.composer[data-wake] .composer-status')?.textContent||''`); await sleep(1100);
      const w2 = await c.eval(`document.querySelector('.composer[data-wake] .composer-status')?.textContent||''`);
      const texts = [after.box || '', after.draft || '', ...(after.pending || [])].join('\n');
      // 点「重试」，恢复正常唤醒，看能醒。
      await c.eval(`(window.__resumeMode='',true)`);
      const r0 = Date.now();
      const hit = await c.eval(`(()=>{const e=document.querySelector('.composer-status-action[data-action-kind="wake-retry"]');const r=e.getBoundingClientRect();const x=r.x+Math.min(80,r.width/2),y=r.y+r.height/2;const h=document.elementFromPoint(x,y);return {rect:[r.x,r.y,r.width,r.height],hit:h?(h.className||h.tagName)+'':null,same:h===e,disabled:e.disabled};})()`);
      const retried = await click('.composer-status-action[data-action-kind="wake-retry"]');
      await sleep(300); const afterClick = await c.eval(`document.querySelector('.composer-status-action[data-action-kind="wake-retry"]')?.textContent||null`);
      const retryLine = []; const watch = setInterval(() => { c.eval(`[sessions.get(${j(A)})?.status,document.querySelector('.composer[data-wake] .composer-status')?.textContent||'']`).then(v => { const last = retryLine[retryLine.length - 1]; if (!last || last.v.join('|') !== v.join('|')) retryLine.push({ t: Date.now() - r0, v }); }).catch(() => {}); }, 250);
      let retryOk = false, retryMs = null;
      try { await until(`sessions.get(${j(A)})?.status!=='dormant'&&!document.querySelector('.composer-status-action[data-action-kind="wake-retry"]')`, 'retry wake', 60000, 50); retryOk = true; retryMs = Date.now() - r0; } catch (e) { R.errors.push({ s: 1, error: e.message }); }
      clearInterval(watch);
      R.s1 = { t1, t2, during, after, failMs, wakeStripStable: w1 === w2, wakeStripText: w2.slice(0, 120),
        keptFirst: texts.includes(t1), keptSecond: texts.includes(t2), fakeGotFirst: fakeGot(t1), fakeGotSecond: fakeGot(t2),
        retryClicked: retried, retryOk, retryMs, retryLine, hit, afterClick };
      R.s1.pass = R.s1.keptFirst && R.s1.keptSecond && !R.s1.fakeGotFirst && !R.s1.fakeGotSecond && after.queuedChips === 0 && during.queuedChips === 2 && retryOk;
      log('s1 ' + j(R.s1)); save();
      // 清掉输入框与重发条，免得影响场景二。
      await c.eval(`(()=>{for(const bar of document.querySelectorAll('.floating-input-bar')){if(bar.dataset.sessionId!==${j(A)})continue;const b=bar.querySelector('.floating-input-box');if(b){b.textContent='';saveFloatingInputDraft(${j(A)},b);}bar.querySelector('.composer-resend-close')?.click();}floatingInputDrafts.delete(${j(A)});return true;})()`);
      await sleep(1500);
    }

    // ── 场景二：唤醒成功后发送失败 ──
    {
      const t = 'after' + Math.random().toString(36).slice(2, 6);
      await c.eval(`(window.__resumeMode='slow',window.__failSendTag=${j(t)},true)`);
      await toDormant();
      await c.eval(`(window.__oldBox=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(A)}&&b.offsetParent!==null).querySelector('.floating-input-box'),true)`);
      const t0 = Date.now();
      await typeAndEnter(A, t);
      await sleep(300);
      const during = await c.eval(composerState(A));
      await until(`sessions.get(${j(A)})?.status!=='dormant'&&document.querySelectorAll('.wake-queued-chip').length===0`, 'woke + send settled', 60000, 50);
      await until(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(A)}&&b.offsetParent!==null);return !!bar&&bar.querySelector('.floating-input-box').innerText.includes(${j(t)});})()`, 'text back in live box', 15000, 50).catch(e => R.errors.push({ s: 2, error: e.message }));
      await sleep(500);
      const after = await c.eval(composerState(A));
      const oldBox = await c.eval(`({connected:window.__oldBox.isConnected,text:window.__oldBox.innerText.trim()})`);
      R.s2 = { t, during, after, settleMs: Date.now() - t0, oldBox, liveBoxHasText: (after.box || '').includes(t), stripHasText: (after.strip || '').includes(t), fakeGot: fakeGot(t) };
      R.s2.pass = R.s2.liveBoxHasText && !R.s2.fakeGot && after.queuedChips === 0 && during.queuedChips === 1;
      log('s2 ' + j(R.s2)); save();
      await c.eval(`(window.__resumeMode='',window.__failSendTag='',true)`);
    }
  } catch (e) { R.errors.push({ fatal: e.message }); log('fatal ' + e.stack); }
  finally {
    R.pass = !!(R.s1?.pass && R.s2?.pass);
    try { R.fakeLaunches = fs.readFileSync(path.join(ROOT, 'fake.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)).filter(x => x.args).map(x => ({ at: x.at, args: x.args.join(' ').slice(0, 200) })); } catch {}
    save();
    console.log('RESULT ' + j({ pass: R.pass, s1: R.s1?.pass, s2: R.s2?.pass, errors: R.errors, out: OUT }));
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
  return R.pass;
}
main().then(ok => process.exit(ok ? 0 : 1), e => { console.error(e); process.exit(1); });
