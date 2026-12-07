'use strict';
// 休眠唤醒「点开 → 能打字」实测（2026-12-03 卡顿治理）。隔离 Hub（后台窗口、独立数据目录）+ 替身 CodeAgent
// （tests/fixtures/codeagent-pool-fake，不调模型、不需要登录），按用户真实操作：
//   休眠 → 侧栏点会话 → 输入框一出现就用 CDP 真实键入一句并回车 → 等替身回答。
// 分段计时（都从点下那一刻起算，毫秒）：
//   histMs   卡片区出现这个会话的历史（种子回答可见）
//   inputMs  本会话的输入框可见、可打字
//   createdMs 会话进程起来（session-created 到达，status 不再是 dormant）
//   answerMs 唤醒期间打的那句话被替身收到并回答（卡片里出现「夹具已收到：<标记>」）
// --slow-resume-ms N：渲染层把 resume-session 请求推迟 N 毫秒再发，模拟忙机器上 CodeAgent 启动慢（改前改后同一延迟）。
// 用法：node tests/perf-wake-codeagent-cdp.js [--wakes 3] [--slow-resume-ms 5000] [--out <json>] [--entry <仓库目录>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const WAKES = Number(arg('wakes', 3));
const SLOW_RESUME_MS = Number(arg('slow-resume-ms', 5000));
const ENTRY = path.resolve(arg('entry', path.join(__dirname, '..')));
// --busy：休眠前先让替身「正在输出」（每 0.3 秒吐一行、持续 60 秒才答完），输出中途休眠，再点开唤醒。
const BUSY = process.argv.includes('--busy');
const REPO = path.join(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-codeagent-'));
const OUT = arg('out', path.join(os.tmpdir(), `wake-codeagent-${Date.now()}.json`));
const log = m => console.error('[wake] ' + m);
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const median = xs => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

const PROBE = `(()=>{if(window.__wk)return true;const W=window.__wk={};
window.__wkStart=(sid,marker)=>{const R=W.r={sid,t0:Date.now(),marker,strip:[]};
  const tick=()=>{const now=Date.now();const s=sessions.get(sid);const ov=document.getElementById('msg-overlay');
    if(!R.hist&&activeSessionId===sid&&ov&&!ov.classList.contains('hidden')&&ov.offsetParent!==null&&ov.textContent.includes(marker))R.hist=now;
    const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===sid);
    const box=bar&&bar.querySelector('.floating-input-box');
    if(!R.input&&activeSessionId===sid&&bar&&bar.offsetParent!==null&&box&&box.offsetParent!==null&&!box.disabled)R.input=now;
    if(!R.focus&&box&&document.activeElement===box)R.focus=now;
    if(!R.created&&s&&s.status!=='dormant')R.created=now;
    const st=document.querySelector('.composer[data-wake] .composer-status');if(st){const tx=st.textContent;if(!R.strip.length||R.strip[R.strip.length-1].text!==tx)R.strip.push({t:now-R.t0,text:tx.slice(0,120)});}
    if(R.tag&&ov&&!R.answer&&ov.textContent.includes('夹具已收到：'+R.tag))R.answer=now;
    if(now-R.t0>90000||R.answer){R.done=true;return;}
    requestAnimationFrame(tick);};requestAnimationFrame(tick);return R.t0;};
window.__wkSnap=()=>{const R=W.r;if(!R)return null;const rel=t=>t?t-R.t0:null;
  return {done:!!R.done,histMs:rel(R.hist),inputMs:rel(R.input),focusMs:rel(R.focus),createdMs:rel(R.created),typedMs:rel(R.typed),answerMs:rel(R.answer),strip:R.strip};};
return true;})()`;

let hub = null, c = null;
async function until(expr, what, ms = 60000, every = 30) {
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

async function main() {
  const data = path.join(ROOT, 'data'), work = path.join(ROOT, 'ws', '20261203-wake'), personal = path.join(ROOT, 'codeagent-personal');
  for (const d of [data, work, personal]) fs.mkdirSync(d, { recursive: true });
  const modelFile = path.join(ROOT, 'answer-model.txt'); fs.writeFileSync(modelFile, 'fixture-model');
  let fakeCmd = path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd');
  if (BUSY) {
    const dir = path.join(ROOT, 'fake'); fs.mkdirSync(dir, { recursive: true });
    for (const f of ['codeagent.cmd', 'team-control.js']) fs.copyFileSync(path.join(REPO, 'tests/fixtures/codeagent-pool-fake', f), path.join(dir, f));
    const src = fs.readFileSync(path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent-fake.js'), 'utf8')
      .replace('function answer(text) {', String.raw`function answer(text) {
  if (/^BUSY/.test(text) && !answer.streaming) { answer.streaming = true; let n = 0; const t = setInterval(() => { out('streaming line ' + (++n) + '\r\n'); if (n >= 200) { clearInterval(t); answer.streaming = false; answer(text.slice(4)); } }, 300); return; }`);
    fs.writeFileSync(path.join(dir, 'codeagent-fake.js'), src);
    fakeCmd = path.join(dir, 'codeagent.cmd');
  }
  const R = { entry: ENTRY, slowResumeMs: SLOW_RESUME_MS, root: ROOT, startedAt: new Date().toISOString(), wakes: [], errors: [] };
  const save = () => fs.writeFileSync(OUT, j(R, null, 2));
  try {
    hub = await launchIsolatedHub({ entryPath: ENTRY, cwd: ENTRY, dataDir: data, port: await freePort(), windowMode: 'background', label: 'wake-codeagent', extraEnv: {
      AI_HUB_WORKSPACE_ROOT: path.dirname(work), AI_HUB_CODEAGENT_COMMAND: fakeCmd, AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(ROOT, 'fake.jsonl'), CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile, CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1',
      CLAUDE_CONFIG_DIR: path.join(ROOT, 'unused-claude'), CODEX_HOME: path.join(ROOT, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions!=="undefined" && typeof ipcRenderer!=="undefined" && typeof selectSession==="function"', 'renderer', 90000, 200);
    await c.eval(PROBE);
    if (SLOW_RESUME_MS > 0) await c.eval(`(()=>{if(window.__slowResume)return true;window.__slowResume=true;const o=ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke=(ch,...a)=>ch==='resume-session'?new Promise(r=>setTimeout(r,${SLOW_RESUME_MS})).then(()=>o(ch,...a)):o(ch,...a);return true;})()`);
    const created = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'codeagent', opts: { cwd: work, title: 'wake-A', codeagentAccount: 'personal' } })})`);
    if (!created?.id) throw Error('create-session ' + j(created));
    const A = created.id;
    const other = await c.eval(`ipcRenderer.invoke('create-session',${j({ kind: 'powershell', opts: { cwd: work, title: 'wake-other' } })})`);
    await c.eval(`(selectSession(${j(A)}),applyViewMode('card'),true)`);
    await until(`(()=>{const b=document.querySelector('#terminal-panel .floating-input-box');return b&&b.offsetParent!==null})()`, 'session visible', 60000, 200);
    await sleep(2500);
    const marker = 'MARK' + Math.random().toString(36).slice(2, 7);
    await c.eval(`(window.__seed=ipcRenderer.invoke('session:send-prompt',{sessionId:${j(A)},text:${j('种子 ' + marker)},clientSubmissionId:'wk-seed'}).then(r=>window.__seedResult=r,e=>window.__seedResult={error:e.message}),true)`);
    await until(`(()=>{const ov=document.getElementById('msg-overlay');return ov&&ov.textContent.includes(${j('夹具已收到：种子 ' + marker)});})()`, 'seed answer', 60000, 200).catch(async e => {
      const ring = await c.eval(`ipcRenderer.invoke('get-ring-buffer',${j(A)}).then(t=>String(t).slice(-600))`).catch(() => '');
      const ov = await c.eval(`(document.getElementById('msg-overlay')?.textContent||'').slice(-400)`).catch(() => '');
      let fake = ''; try { fake = fs.readFileSync(path.join(ROOT, 'fake.jsonl'), 'utf8').slice(-800); } catch {}
      log('seedResult: ' + j(await c.eval('window.__seedResult||null').catch(() => null)));
      log('ring: ' + j(ring)); log('overlay: ' + j(ov)); log('fake: ' + fake);
      throw e;
    });
    await sleep(2000);
    for (let i = 0; i < WAKES; i++) {
      try {
        if (other?.id) await c.eval(`(selectSession(${j(other.id)}),true)`);
        await sleep(800);
        if (BUSY) {
          await c.eval(`(ipcRenderer.invoke('session:send-prompt',{sessionId:${j(A)},text:${j('BUSY 忙 ' + i)},clientSubmissionId:'busy-${i}'}),true)`);
          await sleep(6000);
        }
        const suspendAt = Date.now();
        await c.eval(`ipcRenderer.invoke('suspend-session',{sessionId:${j(A)}})`);
        await until(`sessions.get(${j(A)})?.status==='dormant'`, 'dormant', 60000, 100);
        const suspendMs = Date.now() - suspendAt;
        await sleep(1500);
        const tag = 'w' + i + Math.random().toString(36).slice(2, 6);
        await c.eval(`window.__wkStart(${j(A)},${j(marker)})`);
        const clicked = await click(`.session-item[data-session-id="${A}"]`);
        if (!clicked) await c.eval(`(selectSession(${j(A)}),true)`);
        await until(`window.__wkSnap()?.inputMs!=null`, 'input', 60000, 10);
        await c.eval(`(()=>{const bar=[...document.querySelectorAll('.floating-input-bar')].find(b=>b.dataset.sessionId===${j(A)});bar.querySelector('.floating-input-box').focus();window.__wk.r.tag=${j(tag)};window.__wk.r.typed=Date.now();return true;})()`);
        await c.send('Input.insertText', { text: tag });
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await until('window.__wkSnap()?.done', 'answer', 95000, 100).catch(e => R.errors.push({ i, error: e.message }));
        const snap = await c.eval('window.__wkSnap()');
        const row = { i, clicked, suspendMs, ...snap };
        delete row.done;
        R.wakes.push(row); save();
        log(`#${i} suspend ${row.suspendMs} hist ${row.histMs} input ${row.inputMs} focus ${row.focusMs} created ${row.createdMs} answer ${row.answerMs}`);
        await sleep(2000);
      } catch (e) { R.errors.push({ i, error: e.message }); log('wake #' + i + ' ' + e.message); save(); }
    }
  } catch (e) { R.errors.push({ fatal: e.message }); log('fatal ' + e.stack); }
  finally {
    const col = k => R.wakes.map(w => w[k]);
    R.summary = Object.fromEntries(['histMs', 'inputMs', 'focusMs', 'createdMs', 'answerMs'].map(k => [k, { median: median(col(k)), values: col(k) }]));
    R.summary.wakes = R.wakes.length; R.summary.errors = R.errors.length;
    save();
    console.log('SUMMARY ' + j(R.summary));
    try { c?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
