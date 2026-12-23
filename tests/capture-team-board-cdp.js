'use strict';
// 团队事项黑板（轻量版）隔离实测与截图（2026-12-22）：隔离数据目录、隐藏窗口、假 CodeAgent 夹具（不放任何账号凭据），1440×900。
//   node tests/capture-team-board-cdp.js --out <新目录>
// 真实路径：界面 IPC 建会话、team:attach-sessions 组队；成员 send（交卷 / 请示 / 普通汇报）经主进程调试口调用真实组队服务；
// 负责人「等你拍板」来自进展卡快照：卡的识别靠原生记录里的写文件动作，假 CodeAgent 写不出，
// 所以由主进程按 progress-cards:changed 的原格式广播一份快照（界面这一路是真实的）。
// 核对：没有团队的会话进展条不出现；负责人展开后提交栏在可视区内；「未选的按推荐」不覆盖手选；
// 发给负责人后共识写进团队文件；成员视角看到团队已定；终端窗口无纵向溢出。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage, connectCDP } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
const getJson = url => new Promise((resolve, reject) => { http.get(url, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject); });

function seed(dir) {
  const { writeProbed } = require(path.join(REPO, 'core/codeagent-model-probe'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'capture-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
}

async function run(out) {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-board-')), data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal');
  for (const dir of [data, work, path.join(root, 'scan')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  seed(personal);
  const ev = { root, shots: [], checks: {}, rendererErrors: [], startedAt: new Date().toISOString() };
  const extraEnv = { AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/help-ask-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'),
    CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex') };
  const inspectPort = await freePort();
  let hub, c, main;
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'team-board-capture', extraEnv, extraArgs: [`--inspect=${inspectPort}`] });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') ev.rendererErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch {} });
    await c.send('Runtime.enable');
    const targets = await getJson(`http://127.0.0.1:${inspectPort}/json/list`);
    main = await connectCDP(targets[0].webSocketDebuggerUrl);
    const mainEval = async expr => { const r = await main.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
    const wait = async (expr, label, timeout = 30000) => {
      let last; for (const end = Date.now() + timeout; Date.now() < end;) { try { const v = await c.eval(expr); if (v) return v; } catch (e) { last = e.message; } await sleep(200); }
      throw Error('Timeout ' + label + (last ? ': ' + last : ''));
    };
    const click = async selector => {
      const xy = await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect();return r.width?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`, 'clickable ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...xy });
    };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function" && !!document.getElementById("session-progress-strip")', 'renderer ready');
    await sleep(1500);
    const shot = async name => {
      await c.eval(`[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='知道了'&&b.offsetParent).forEach(b=>b.click())`);
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1430, y: 890 });
      await sleep(500);
      const file = path.join(out, `20261222-team-board-${name}-1440.png`);
      fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      ev.shots.push(file);
    };
    const strip = () => c.eval(`(()=>{const s=document.getElementById('session-progress-strip');const r=s.getBoundingClientRect();const send=s.querySelector('.tb-foot .pg-btn');const sr=send&&send.getBoundingClientRect();
      return {hidden:s.hidden,h:Math.round(r.height),text:s.innerText.replace(/\\s+/g,' ').slice(0,600),split:s.classList.contains('tb-split'),
        send:sr?{y:Math.round(sr.y),h:Math.round(sr.height),visible:sr.bottom<=r.bottom+1&&sr.top>=r.top-1,disabled:send.disabled,text:send.textContent.trim()}:null,
        bodyScroll:(()=>{const b=s.querySelector('.tb-body');return b?{scrollH:b.scrollHeight,clientH:b.clientHeight}:null})(),
        maxH:getComputedStyle(s).maxHeight}})()`);

    // 1) 建会话：负责人 + 3 名成员 + 1 个不组队的会话。
    const ids = {};
    for (const title of ['周报整理', 'm3 文字润色', 'm2 数据核对', 'm1 图表重绘', '评审材料（负责人）']) {
      const r = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title } })})`);
      ids[title] = r && r.id;
    }
    await sleep(4000);
    const lead = ids['评审材料（负责人）'], solo = ids['周报整理'], m = [ids['m1 图表重绘'], ids['m2 数据核对'], ids['m3 文字润色']];
    // 没有任何团队时：单会话进展条不出现、渲染进程没有团队数据。
    await c.eval(`selectSession(${JSON.stringify(solo)})`); await sleep(1500);
    ev.checks.soloBeforeTeam = { strip: await strip(), teamCount: await c.eval(`window.__teamUi?.teamList?.().length ?? -1`) };

    // 2) 组队：界面同款接口把 3 个会话挂到负责人下面。
    ev.checks.attach = await c.eval(`ipcRenderer.invoke('team:attach-sessions', { parentSid: ${JSON.stringify(lead)}, sids: ${JSON.stringify(m)} })`);
    await sleep(1500);
    const team = await mainEval(`global.__teamService.listTeams().find(t => t.leadSid === ${JSON.stringify(lead)})`);
    const sidOf = id => team.members.find(x => x.memberId === id)?.sid;
    ev.checks.members = team.members.map(x => [x.memberId, x.sid === m[0] || x.sid === m[1] || x.sid === m[2]]);
    // 3) 成员发话：真实组队服务（交卷带路径 / 请示 / 普通汇报）。
    const send = (sid, args) => mainEval(`global.__teamService.invoke(${JSON.stringify(sid)}, 'send', ${JSON.stringify(args)}).then(r => ({ ok: true, status: r.status }), e => ({ ok: false, error: e.message }))`);
    ev.checks.sends = [
      await send(sidOf('m3'), { to: 'lead', deliver: true, message: '第 1 章润色稿已完成，见 D:\\工作\\评审材料\\第1章-润色.docx' }),
      await send(sidOf('m2'), { to: 'lead', wake: true, message: '两份数据口径不一致，第 4 页差 7 项，请定以哪份为准' }),
      await send(sidOf('m1'), { to: 'lead', wake: false, message: '6 张图完成 4 张，剩下 2 张约 10 分钟' }),
    ];
    // 4) 负责人进展卡的「等你拍板」（见文件头说明）。
    const cardPath = path.join(work, '评审材料-进展卡.md');
    await mainEval(`(() => { const { BrowserWindow } = process.mainModule.require('electron'); const w = BrowserWindow.getAllWindows().find(x => !x.isDestroyed() && /index\\.html/.test(x.webContents.getURL()));
      w.webContents.send('progress-cards:changed', { cards: [{ sessionId: ${JSON.stringify(lead)}, cardPath: ${JSON.stringify(cardPath)}, cardTitle: '评审材料', mtimeMs: Date.now(), group: 'decide', running: true,
        plain: { status: '顺利', line: '三人在做，第 1 章已交付', decision: { question: '第 3 页图表配色', recommendation: '沿用部门模板蓝' } } }] }); return true; })()`);
    await sleep(1200);

    // 5) 负责人视角。
    await c.eval(`selectSession(${JSON.stringify(lead)})`); await sleep(2000);
    ev.checks.leadCollapsed = await strip();
    await shot('lead-collapsed');
    await click('#session-progress-strip .pg-bar'); await sleep(800);
    ev.checks.leadExpanded = await strip();
    await shot('lead-expanded');
    // 手选一项不是推荐的，再点「未选的按推荐」：手选的不能被盖掉（这里只有 1 件，用手选后检查按钮消失即可）
    await click('#session-progress-strip .tb-opt[data-key="rec"]'); await sleep(300);
    ev.checks.afterPick = await c.eval(`({on:[...document.querySelectorAll('#session-progress-strip .tb-opt.tb-on')].map(b=>b.textContent.trim()),fill:!!document.querySelector('#session-progress-strip [data-tb-action="fill-rec"]')})`);
    await c.eval(`(()=>{const i=document.querySelector('#session-progress-strip .tb-note');i.value='第 5 页也同步改';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await click('#session-progress-strip .tb-foot .pg-btn');
    await wait(`!/正在发送/.test(document.getElementById('session-progress-strip').innerText)`, 'send finished', 90000).catch(e => { ev.checks.sendWait = e.message; });
    await sleep(800);
    ev.checks.afterSend = await strip();
    await shot('lead-after-send');
    // 假 CodeAgent 收到后不开始处理：结果是「待核对」，不能记共识；用户核对后点「已收到，记为已定」才记。
    ev.checks.pendingBeforeManual = (() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'teams', lead + '.json'), 'utf8')).consensus || null; } catch { return 'read-error'; } })();
    if (await c.eval(`!!document.querySelector('#session-progress-strip [data-tb-action="record-manual"]')`)) {
      await click('#session-progress-strip [data-tb-action="record-manual"]'); await sleep(1500);
      ev.checks.afterManual = await strip();
      await shot('lead-after-confirm');
    }
    // 收起 / 展开团队汇总
    await click('#session-progress-strip [data-tb-action="mini"]'); await sleep(400);
    ev.checks.mini = await strip();
    await click('#session-progress-strip [data-tb-action="unmini"]'); await sleep(400);
    ev.checks.unmini = (await strip()).hidden === false;
    // 终端视图：团队汇总也在（收起时是右上角小条，展开时是浮层）
    await click('#session-progress-strip .pg-bar'); await sleep(400);
    await c.eval(`applyViewMode('pty', { remember: false })`); await sleep(800);
    ev.checks.terminalCollapsed = await c.eval(`(()=>{const s=document.getElementById('session-progress-strip');const r=s.getBoundingClientRect();return {display:getComputedStyle(s).display,x:Math.round(r.x),w:Math.round(r.width),h:Math.round(r.height),open:s.classList.contains('tb-team-open')}})()`);
    await shot('lead-terminal');
    await c.eval(`applyViewMode('card', { remember: false })`); await sleep(800);
    ev.checks.teamFile = (() => { try { const t = JSON.parse(fs.readFileSync(path.join(data, 'teams', lead + '.json'), 'utf8')); return { consensus: t.consensus || null }; } catch (e) { return { error: e.message }; } })();

    // 6) 成员视角、单会话视角。
    await c.eval(`selectSession(${JSON.stringify(sidOf('m2'))})`); await sleep(2000);
    ev.checks.member = await strip();
    await click('#session-progress-strip .pg-bar'); await sleep(600);
    ev.checks.memberExpanded = await strip();
    await shot('member-expanded');
    await c.eval(`selectSession(${JSON.stringify(solo)})`); await sleep(1500);
    ev.checks.soloAfterTeam = await strip();
    await shot('solo');
    ev.checks.docScroll = await c.eval(`document.documentElement.scrollHeight > innerHeight`);
  } finally {
    try { main?.close(); } catch {}
    try { c?.ws?.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(e => { ev.quitError = e.message; });
    ev.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(out, '20261222-team-board-evidence.json'), JSON.stringify(ev, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  return ev;
}

if (require.main === module) {
  const i = process.argv.indexOf('--out');
  const out = i > 0 ? process.argv[i + 1] : path.join(os.tmpdir(), 'team-board-capture-' + Date.now());
  run(out).then(e => { console.log(JSON.stringify({ shots: e.shots.length, errors: e.rendererErrors, checks: e.checks }, null, 1).slice(0, 6000)); }).catch(e => { console.error(e); process.exit(1); });
}
module.exports = { run };
