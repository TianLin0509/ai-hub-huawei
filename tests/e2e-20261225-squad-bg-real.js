'use strict';
// #3144 真登录（绿区）：小队成员把活交给后台命令，先说「等结果」就结束这一轮；看负责人收到的是第一句，还是后台回来后的结果。
// 账号：绿区原登录的 ~/.cac 原地用（不复制、不新登录、不碰模型菜单，模型在建群时点名）；Hub 数据和工作目录是本次临时目录，收尾只删本次会话记录。
// node tests/e2e-20261225-squad-bg-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--seconds 45] [--model deepseek-v4.1-flash-1017]（点名账号当前默认的那款，免得要确认换模型）
// 末尾一行 SQUAD_BG_DIGEST <json>：只含状态、秒数和有没有收到暗号，不含回答原文。
const fs = require('fs'), path = require('path'), net = require('net'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
// --fake：本机用假 CodeAgent 只走到「负责人接棒」，派绿区前查脚本本身通不通；不读任何登录。
const FAKE = process.argv.includes('--fake');
const entry = FAKE ? null : require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);
delete process.env.ELECTRON_RUN_AS_NODE;
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const SECONDS = Number(arg('--seconds', '45')), MODEL = arg('--model', 'deepseek-v4.1-flash-1017');
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
  // 数据目录不能放系统临时目录：在 AppData 里时 Hub 会把卡片成员改成终端方式，就测不到了。
  const root = require('./helpers/company-fake-home').makeRoot('squad-bg-'), dataDir = path.join(root, 'data'), work = path.join(root, 'work'), out = path.join(root, 'out');
  for (const d of [dataDir, work, out]) fs.mkdirSync(d, { recursive: true });
  const code = 'K' + crypto.randomInt(100000, 999999), R = { seconds: SECONDS, model: MODEL, waits: [], errors: [] };
  // 暗号只有后台命令跑完才打印出来；脚本里拆开写，读脚本也看不到整串。
  fs.writeFileSync(path.join(work, 'slow.js'), `setTimeout(() => console.log('结果暗号 ' + ${j(code.slice(0, 3))} + ${j(code.slice(3))}), ${SECONDS * 1000});\n`);
  const question = `请按小队流程做：派给 @m2 一件事，原样把下面这段话交给它，不要改写：在当前目录用 Bash 工具运行 node slow.js，必须带 run_in_background 为 true。启动后只回复一句「已在后台运行，等结果」就结束这一轮，不要等待、不要轮询、不要读脚本内容。等系统通知你后台命令完成后，再读取它的输出，回复输出里的结果暗号。——m2 交回后，你用一句话告诉我结果暗号是什么；如果 m2 交回的内容里没有暗号，就直接说「没有收到暗号」，不要再派工。`;
  const fake = FAKE ? require('./helpers/company-fake-home').fakeCompanyHome(root) : null;
  const began = Date.now(), at = name => { (R.steps ||= []).push([name, Math.round((Date.now() - began) / 1000)]); }; // 停在哪一步、各步用时
  let hub = null, c = null, quitOk = true;
  try {
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'squad-bg', windowMode: 'hidden', extraEnv: { CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      ...(fake ? { ...fake.env, CLAUDE_HUB_COMPANY_ASSISTANT: '0' } : entry.hubEnv(dataDir)), AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { commandTimeoutMs: 180000 }); // 真机建群要现启动 CodeAgent 服务，超过默认的 30 秒
    const ipc = (ch, payload) => c.eval(`(async()=>{try{return await require('electron').ipcRenderer.invoke(${j(ch)},${j(payload ?? null)})}catch(e){return{ok:false,error:String(e&&e.message||e)}}})()`);
    const until = async (fn, what, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { /* 再试 */ } await sleep(500); } throw Error('等不到：' + what); };
    await until(() => c.eval(`typeof window.selectMeeting==='function'||typeof selectMeeting==='function'`), '界面就绪', 60000);
    at('界面就绪');
    const slot = i => ({ index: i, kind: 'codeagent', ...(FAKE ? {} : { model: MODEL }), detail: { codeagentRunMode: 'serve' } });
    // 点名的模型用不了时主进程会停下等人确认：边等边看确认卡片，出现就报出来，不代点、不干等。
    const made = ipc('create-meeting', { mode: 'general', scene: 'general', sceneHint: '', slots: [slot(0), slot(1)], title: '后台任务核对', groupChat: true, groupMode: 'deliberation', groupRecentRawN: 5, participants: [0, 1], workspace: work, workspaceLabel: 'work', workspaceDraft: false, serialWorkflow: null }); let meeting = null, failure = null;
    made.then(v => { meeting = v; }, e => { failure = e; });
    await until(async () => {
      if (meeting || failure) return true;
      const card = await c.eval(`document.querySelector('[data-model-request-id]')?.innerText||''`);
      if (card) { failure = Error('建群在等模型确认：' + card.replace(/\s+/g, ' ').slice(0, 260)); return true; }
      return false;
    }, '建群', 170000);
    if (failure) throw failure;
    if (!meeting?.id) throw Error('建群失败 ' + j(meeting).slice(0, 200));
    at('建群');
    await c.eval(`(selectMeeting(${j(meeting.id)}),true)`);
    const view = () => ipc('squad:view', { meetingId: meeting.id });
    const members = await until(async () => { const v = await view(); return v.members?.length === 2 && v.members; }, '两位成员', 120000);
    R.kinds = members.map(m => m.kind + '/' + (m.model || ''));
    const set = await ipc('squad:configure', { meetingId: meeting.id, enabled: true, leaderMemberId: members[0].memberId });
    if (set?.ok === false) throw Error('开小队失败 ' + j(set).slice(0, 200));
    const sessions = await c.eval(`[...sessions.values()].filter(s=>s.meetingId===${j(meeting.id)}).map(s=>({mode:s.codeagentRunMode,backend:s.runtimeBackend,why:s.codeagentServeFallbackReason||''}))`).catch(() => []);
    R.sessions = sessions; at('开小队');
    if (sessions.length !== 2 || sessions.some(s => s.mode !== 'serve')) throw Error('成员不是卡片方式，这次测不到要测的');
    await sleep(15000);
    await until(() => c.eval(`!!document.querySelector('#mr-input-box')?.getClientRects().length`), '输入框', 60000);
    await c.eval(`document.querySelector('#mr-input-box').focus(),true`);
    await c.send('Input.insertText', { text: question });
    await c.eval(`document.querySelector('#mr-send-btn').click(),true`);
    at('已发出');
    if (fake) {
      await until(async () => (await view()).run?.status === 'leader', '负责人接棒', 30000);
      R.status = 'fake-sent'; return;
    }
    const t0 = Date.now(); let run = null, shot = false, last = '';
    while (Date.now() - t0 < 9 * 60000) {
      run = (await view()).run;
      const strip = await c.eval(`document.querySelector('[data-squad-background-member]')?.innerText||''`).catch(() => '');
      if (strip && strip !== last) { last = strip; R.waits.push([Math.round((Date.now() - t0) / 1000), strip.slice(0, 120)]); }
      if (strip && !shot) { shot = true; fs.writeFileSync(path.join(out, '20261225-squad-waiting.png'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); }
      if (run && ['done', 'limit', 'stopped', 'error'].includes(run.status)) break;
      await sleep(1000);
    }
    R.took = Math.round((Date.now() - t0) / 1000); R.status = run?.status; R.round = run?.round; R.note = String(run?.note || '').slice(0, 80);
    const state = await ipc('groupchat:get-state', { meetingId: meeting.id }), messages = state?.messages || state?.state?.messages || [];
    const answers = messages.filter(m => m.role === 'assistant' && String(m.content || '').trim());
    R.answers = answers.map(m => ({ who: m.memberId || '', status: m.status, len: String(m.content).length, hasCode: String(m.content).includes(code) }));
    R.memberGotCode = answers.some(m => m.memberId === members[1].memberId && String(m.content).includes(code));
    R.leaderGotCode = answers.filter(m => m.memberId === members[0].memberId).some(m => String(m.content).includes(code));
  } catch (error) { R.errors.push(String(error && error.message || error).slice(0, 400)); }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => { quitOk = false; });
    if (entry) try { const done = entry.finish({ dataDir, quitOk }); R.settingsUnchanged = done.settingsUnchanged; } catch (error) { R.errors.push('收尾 ' + String(error.message).slice(0, 200)); }
    R.ok = FAKE ? !R.errors.length && R.status === 'fake-sent' : !R.errors.length && R.status === 'done' && !!R.memberGotCode && !!R.leaderGotCode;
    console.log('SQUAD_BG_DIGEST ' + j(R));
    try { fs.rmSync(path.join(root, 'data'), { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    process.exit(R.ok ? 0 : 1);
  }
})();
