'use strict';
// 真实启动隔离 Hub：三人群丢了两人（会话总表里只剩一人）、两人都休眠的群、没存成员种类的老群。
// 期望：群成员栏有两行「会话已丢失」、能逐个移除；最后一位还在的成员在成员栏和左侧右键都删不掉；移除休眠成员重启保存后不回来；老群详细配置能打开。
// 用法：node tests/e2e-20261230-group-lost-members-cdp.js [--shot-dir <目录>] [--shot-text]（--shot-text 把截图转成文字打印，远端跑时用）
// 不唤醒成员、不调用模型。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const dirAt = process.argv.indexOf('--shot-dir'), shotDir = dirAt > 0 ? process.argv[dirAt + 1] : '', shotText = process.argv.includes('--shot-text');
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-lost-')), data = path.join(root, 'data'), work = path.join(root, 'ws', '20261230-demo');
  for (const d of [data, work]) fs.mkdirSync(d, { recursive: true });
  const now = Date.now(), MODEL = 'deepseek-v4.1-flash-1214', RETIRED = 'MiniMax-M2.7';
  require('../core/company-proxy/model-catalog.cjs').writeCache(data, { schema: 1, accounts: { personal: { at: now, models: [{ id: MODEL, label: MODEL, menuId: MODEL }] } } });
  const session = (n, title, meetingId, model = MODEL) => ({ hubId: uid(n), title, kind: 'codeagent', cwd: work, meetingId, ccSessionId: uid(n), currentModel: { id: model, displayName: model },
    fixedModel: model, lastMessageTime: now - n * 60000, updatedAt: now, schemaVersion: 1, agentRuntime: 'pty' });
  const meeting = (id, title, ids, extra = {}) => ({ id, type: 'meeting', title, userRenamed: true, groupChat: true, scene: 'general', mode: 'free', subSessions: ids, participants: ids.map((_, i) => i),
    slotSpecs: ids.map((_, i) => ({ memberId: 'm' + (i + 1), kind: 'codeagent', model: MODEL })), createdAt: now, lastMessageTime: now, workspace: work, ...extra });
  const sessions = [session(1, '方案评审员', 'g-lost'), session(4, '接口核对', 'g-dorm'), session(5, '用例补充', 'g-dorm'), session(6, '老成员', 'g-old', RETIRED)];
  const meetings = [
    meeting('g-lost', '接口评审群', [uid(1), uid(2), uid(3)], { slotSpecs: [{ memberId: 'm1', kind: 'codeagent' }, { memberId: 'm2', kind: 'claude' }, { memberId: 'm3', kind: 'codex' }] }),
    meeting('g-dorm', '用例讨论群', [uid(4), uid(5)]), meeting('g-old', '早期建的群', [uid(6)], { slotSpecs: null })];
  const stateFile = path.join(data, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, cleanShutdown: true, sessions, meetings, immersiveByMeeting: {} }));
  const saved = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const R = { checks: {} }; let hub, c;
  const check = (name, ok, detail) => { R.checks[name] = ok ? true : { failed: detail ?? null }; };
  const start = async () => {
    hub = await launchIsolatedHub({ entryPath: path.join(__dirname, '..'), cwd: path.join(__dirname, '..'), dataDir: data, port: await freePort(), windowMode: 'background', label: 'group-lost',
      extraEnv: { AI_HUB_WORKSPACE_ROOT: path.dirname(work), CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until('typeof sessions!=="undefined"&&sessions.size>=3&&dormantHydration.complete', 'boot', 40000);
    await sleep(3000);
  };
  const stop = async () => { try { c.close(); } catch { /* 随 Hub 关闭 */ } await gracefulQuit(hub); hub = null; };
  const until = async (expr, what, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await c.eval(expr).catch(() => false)) return; await sleep(150); } throw Error('等不到：' + what); };
  const click = async (selector, button = 'left') => {
    const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    if (!p) throw Error('找不到 ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, clickCount: 1 });
    await sleep(250);
  };
  const accept = async () => { await until(`!!document.querySelector('dialog[open] .hub-button-primary')`, '确认框'); const text = await c.eval(`document.querySelector('dialog[open] .hub-button-primary').closest('dialog')?.innerText||''`); await click('dialog[open] .hub-button-primary'); return text; };
  const shot = async (name, clip, quality) => {
    const s = await c.send('Page.captureScreenshot', { format: 'jpeg', quality, ...(clip ? { clip } : {}) });
    if (shotDir) { fs.mkdirSync(shotDir, { recursive: true }); fs.writeFileSync(path.join(shotDir, name + '.jpg'), Buffer.from(s.data, 'base64')); }
    if (shotText) console.log(`SHOT ${name} ${s.data}`);
  };
  const open = async id => { await c.eval(`selectMeeting(${JSON.stringify(id)},{wakeDormantMembers:false}).then(()=>true)`); await until(`!!document.querySelector('#mr-btn-group-members')`, '打开群聊'); await sleep(500);
    if (!(await c.eval(`document.querySelector('#mr-btn-group-members').classList.contains('active')`))) await click('#mr-btn-group-members');
    await until(`!!document.querySelector('.mr-gc-member-row')`, '群成员栏'); };
  const rows = () => c.eval(`[...document.querySelectorAll('.mr-gc-member-row')].map(r=>({name:r.querySelector('.mr-gc-member-name').textContent.trim(),meta:r.querySelector('.mr-gc-member-meta').textContent.trim(),lost:!!r.querySelector('.is-lost'),canRemove:!r.querySelector('.mr-gc-member-remove').disabled}))`);
  const subs = id => c.eval(`require('electron').ipcRenderer.invoke('get-meetings').then(l=>l.find(m=>m.id===${JSON.stringify(id)}).subSessions)`);
  const removeBtn = sid => `.mr-gc-member-remove[data-gc-member-remove-sid="${sid}"]`;
  const panel = () => c.eval(`(()=>{const r=document.querySelector('.mr-gc-side').getBoundingClientRect();return{x:r.left,y:r.top,width:r.width,height:Math.min(r.height,360),scale:1}})()`);
  try {
    await start();
    await open('g-lost');
    const before = await rows(); R.before = before;
    check('三人群：一位还在、两行会话已丢失', before.length === 3 && before.filter(r => r.lost && r.name === '会话已丢失').length === 2, before);
    check('丢失的能移除，唯一还在的不能', before.every(r => r.canRemove === r.lost), before);
    R.counts = await c.eval(`({header:document.querySelector('#mr-btn-group-members').textContent,fold:document.querySelector('.mr-gc-side-collapse').textContent,side:document.querySelector('.session-item[data-meeting-id="g-lost"]').getAttribute('aria-label')})`);
    check('人数按还在的成员算', /群成员 1$/.test(R.counts.header) && R.counts.fold === '1/1' && R.counts.side.includes('1/1 已选'), R.counts);
    await shot('01-lost-members', { x: 0, y: 0, width: 1440, height: 900, scale: 0.6 }, 40);
    // 左侧展开群，右键唯一还在的成员 → 删除 → 确认：要被拦下。
    await click('.session-item[data-meeting-id="g-lost"] [data-action="toggle-expand"]');
    await until(`!!document.querySelector('.session-item[data-session-id="${uid(1)}"]')`, '左侧成员行');
    await click(`.session-item[data-session-id="${uid(1)}"]`, 'right');
    await until(`!!document.querySelector('.context-menu-item[data-action="delete"]')?.getClientRects().length`, '右键菜单');
    await click('.context-menu-item[data-action="delete"]');
    await accept(); await sleep(800);
    check('左侧右键删不掉最后一位', (await subs('g-lost')).length === 3 && await c.eval(`sessions.has(${JSON.stringify(uid(1))})&&document.body.innerText.includes('这是最后一个成员')`), await subs('g-lost'));
    for (const n of [2, 3]) {
      await until(`!!document.querySelector('${removeBtn(uid(n))}:not([disabled])')`, '移除按钮');
      await click(removeBtn(uid(n)));
      R.confirmText = await accept();
      await until(`!document.querySelector('${removeBtn(uid(n))}')`, '占位行消失');
    }
    const after = await rows(); R.after = after;
    check('两个丢失的位置都移除，剩下一位删不掉', after.length === 1 && !after[0].lost && !after[0].canRemove && (await subs('g-lost')).join() === uid(1), after);
    await shot('02-after-remove', await panel(), 45);
    await open('g-dorm');
    await click(removeBtn(uid(5))); await accept();
    await until(`!document.querySelector('${removeBtn(uid(5))}')`, '休眠成员移除');
    check('移除休眠成员后界面列表也没有它', await c.eval(`!sessions.has(${JSON.stringify(uid(5))})`));
    await c.eval(`(sessions.get(${JSON.stringify(uid(4))}).pinned=true,schedulePersist(),true)`);
    for (const end = Date.now() + 20000; Date.now() < end && !saved().sessions.find(s => s.hubId === uid(4))?.pinned; ) await sleep(300);
    check('自动保存没有写回', saved().sessions.find(s => s.hubId === uid(4))?.pinned === true && !saved().sessions.some(s => s.hubId === uid(5)), saved().sessions.map(s => s.hubId));
    await c.eval(`(window.__edit=MemberDetailModal.editMember(meetings['g-old'],0).catch(e=>{window.__editError=e.message}),true)`);
    await until(`window.__editError||document.getElementById('member-detail-modal')&&!document.getElementById('member-detail-modal').hidden`, '详细配置');
    R.detail = await c.eval(`window.__editError||document.getElementById('member-detail-modal').innerText.slice(0,160)`);
    check('没存种类的老群能打开详细配置', await c.eval(`!window.__editError`), R.detail);
    await stop();
    check('正常退出后仍没有写回', !saved().sessions.some(s => s.hubId === uid(5)) && saved().meetings.find(m => m.id === 'g-lost').subSessions.join() === uid(1));
    await start();
    check('重启后群名单保持', (await subs('g-lost')).join() === uid(1) && (await subs('g-dorm')).join() === uid(4) && !(await c.eval(`sessions.has(${JSON.stringify(uid(5))})`)));
    await stop();
    R.pass = Object.values(R.checks).every(v => v === true);
  } catch (e) { R.error = e.message; R.pass = false; if (c && hub) await shot('99-error', { x: 0, y: 0, width: 1440, height: 900, scale: 0.6 }, 40).catch(() => {}); }
  finally { if (hub) await gracefulQuit(hub).catch(() => {}); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 系统稍后清 */ } }
  console.log('RESULT ' + JSON.stringify(R));
  process.exit(R.pass ? 0 : 1);
})();
