'use strict';
// Issue #23：展开的思考摘要（进展行）在流式输出时不能先收起再展开、位置不能跳。
// 隔离 Hub（临时数据目录、独立 CDP、窗口隐藏）里用真实卡片渲染器挂一张 Claude 回答卡，不调模型：
// 1) 真实鼠标悬停 + 点「展开」第一条思考摘要；
// 2) 模拟流式：同一回合陆续多出思考、工具与正文，每一步都走真实的原位重画（与实时工具活动 rerenderTurn 同一函数）；
//    每帧采样：被展开那条始终展开、高度与屏幕位置不变；没点过的那条保持收起；
// 3) 点「收起」后再流式重画，保持收起。
// 截图写到 HUB_E2E_ARTIFACT_DIR（默认临时目录），1440×900；SHOT_PREFIX 给截图名加前缀（改前 / 改后对照）。
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher.js');
const { connectFirstPage } = require('./helpers/cdp-client.js');
const sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-progress-expand-'));
const OUT = process.env.HUB_E2E_ARTIFACT_DIR || path.join(ROOT, 'artifacts');
const PREFIX = process.env.SHOT_PREFIX || '';
const SID = 'card-question-nav-e2e';
const T0 = Date.now() - 60000;
const lines = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} 第 ${i + 1} 步：核对调度权重与信道质量的对应关系，确认边界条件。`).join('\n\n');
const thinking = (id, tag, n, dt) => ({ id, text: lines(tag, n), phase: 'commentary', displayVisibility: 'process', fromThinking: true, ts: T0 + dt });
const tool = (id, n) => ({ id, name: 'Bash', input: { command: `node --check step-${n}.js` }, output: 'ok', status: 'completed' });

// 第 k 步的回合：思考、工具、正文逐步变多（id 稳定，与真实 Claude 记录一致）。
function turnAt(step) {
  const messages = [thinking('r1:thinking:m1:0', '思考一', 8, 1000), thinking('r1:thinking:m2:0', '思考二', 6, 2000)];
  // 再垫 8 条进展：用户把第一条翻到屏幕中部时，离底部还有一段距离（不在「跟随到底」状态）。
  for (let k = 0; k < 8; k++) messages.push(thinking(`r1:thinking:p${k}:0`, `中间思考${k}`, 3, 2500 + k * 10));
  const tools = [tool('t1', 1)];
  for (let k = 1; k <= step; k++) {
    messages.push(thinking(`r1:thinking:m${k + 2}:0`, `后续思考${k}`, 3, 2000 + k * 1000));
    tools.push(tool(`t${k + 1}`, k + 1));
  }
  if (step >= 4) messages.push({ id: 'r1:final', text: '改完了，单测已过。\n\n' + lines('结论', 4), phase: 'final_answer', displayVisibility: 'body', ts: T0 + 9000 });
  return { id: 'r1', role: 'assistant', kind: 'claude', ts: T0 + 500, displayMessages: messages, toolCalls: tools };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  let hub, c;
  const evidence = { out: OUT, checks: [], frames: [] };
  const ok = (label, value) => { evidence.checks.push((value ? 'PASS ' : 'FAIL ') + label); assert.ok(value, label); };
  const until = async expr => { for (let n = 0; n < 300; n++) { if (await c.eval(expr)) return; await sleep(100); } throw Error('timeout ' + expr); };
  const shot = async name => fs.writeFileSync(path.join(OUT, PREFIX + name), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const ROW = id => id.startsWith('#') ? id : `#msg-overlay .conversation-progress-row[data-message-id="${id}"]`;
  const mouse = async (type, pos) => c.send('Input.dispatchMouseEvent', { type, ...pos, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  const clickExpand = async id => {
    // 悬停时量出「超出两行」，右下角才出按钮；鼠标进卡片可能让卡片头部变化，量到真的悬停在这一条上为止。
    let row;
    for (let n = 0; n < 5; n++) {
      row = await c.eval(`(()=>{const r=document.querySelector(${j(ROW(id))}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await mouse('mouseMoved', row); await sleep(200);
      if (await c.eval(`document.querySelector(${j(ROW(id))}).matches(':hover')`)) break;
    }
    const pos = await c.eval(`(()=>{const b=document.querySelector(${j(ROW(id) + ' > .conversation-progress-expand')});const r=b.getBoundingClientRect();
      return getComputedStyle(b).display==='none'||r.width===0?null:{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    if (!pos) console.log('hover-debug', j(await c.eval(`(()=>{const r=document.querySelector(${j(ROW(id))});const c=r.querySelector('.conversation-progress-content');
      const h=document.elementFromPoint(${row.x},${row.y});return{cls:r.className,hover:r.matches(':hover'),sh:c.scrollHeight,ch:c.clientHeight,
      at:h&&(h.className||h.tagName),hitId:h&&h.dataset&&h.dataset.turnId,rowCard:r.closest('.turn-card').dataset.turnId,rect:r.getBoundingClientRect().toJSON(),
      cards:[...document.querySelectorAll('#msg-overlay > .turn-card')].map(x=>[x.dataset.turnId,Math.round(x.getBoundingClientRect().top),Math.round(x.getBoundingClientRect().height),getComputedStyle(x).position]),row:${j(row)},overlay:document.getElementById('msg-overlay').getBoundingClientRect().toJSON()}})()`)));
    assert.ok(pos, '悬停后出现「展开/收起」按钮');
    await mouse('mousePressed', pos); await mouse('mouseReleased', pos); await sleep(250);
  };
  const rowState = id => c.eval(`(()=>{const r=document.querySelector(${j(ROW(id))});if(!r)return null;const b=r.getBoundingClientRect();
    return{expanded:r.classList.contains('progress-expanded'),top:Math.round(b.top),height:Math.round(b.height)}})()`);
  try {
    hub = await launchIsolatedHub({ dataDir: path.join(ROOT, 'data'), port, windowMode: 'hidden', label: 'progress-expand',
      extraEnv: { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_HOME_DIR: path.join(ROOT, 'home'), CODEX_HOME: path.join(ROOT, 'codex'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude') } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
    await c.send('Page.enable');
    await until('!!window.__hubE2E?.cardQuestionNavigator && !!window._mountSessionTurnCard');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await c.eval(`__hubE2E.cardQuestionNavigator.mountFixture({count:2});
      window.__mount=t=>_mountSessionTurnCard(${j(SID)},t,{kind:'claude'});
      __mount({id:'u1',role:'user',kind:'claude',text:'帮我把调度权重的边界条件改一下，并跑单测。',ts:${T0}});
      __mount(${j(turnAt(0))});
      // 真实打开会话时整批加载结束会跑一次分组同步（renderer.js loadSessionHistoryToOverlay 末尾），夹具照做。
      require(['.', 'conversation-message-view'].join('/')).syncResponseGroups(document.getElementById('msg-overlay'));`);
    await sleep(400);
    const first = 'r1:thinking:m1:0', second = 'r1:thinking:m2:0';
    // 用户的真实动作：停在底部看输出，再用滚轮往上翻到思考摘要（滚轮会让「跟随到底」让位给用户）。
    await c.eval(`(()=>{const o=document.getElementById('msg-overlay');o.scrollTop=o.scrollHeight;})()`); await sleep(200);
    const center = await c.eval(`(()=>{const r=document.getElementById('msg-overlay').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const gap = () => c.eval(`(()=>{const o=document.getElementById('msg-overlay');return o.scrollHeight-o.scrollTop-o.clientHeight})()`);
    for (let n = 0; n < 40 && (await rowState(first)).top < 600 && await gap() < 150; n++) {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...center, deltaX: 0, deltaY: -60 }); await sleep(80);
    }
    // 滚轮是平滑滚动：等滚动位置连续两次不变再量。
    for (let last = -1, n = 0; n < 30; n++) { const now = await c.eval(`document.getElementById('msg-overlay').scrollTop`); if (now === last) break; last = now; await sleep(150); }
    evidence.rowTopAfterWheel = (await rowState(first)).top; evidence.bottomGapAfterWheel = await gap();
    ok('滚轮上翻后离开底部（不再跟随到底）：距底 ' + evidence.bottomGapAfterWheel + 'px', evidence.bottomGapAfterWheel >= 100);
    ok('初始两条思考摘要都压成两行', !(await rowState(first)).expanded && !(await rowState(second)).expanded);
    await clickExpand(first);
    const opened = await rowState(first);
    ok('点「展开」后第一条展开：' + j(opened), opened.expanded);
    ok('只展开点过的那一条，第二条仍收起', !(await rowState(second)).expanded);
    await shot('01-展开第一条思考.png');

    // 每帧采样，记录有没有任何一帧被收起或挪位。
    await c.eval(`(()=>{window.__frames=[];const sel=${j(ROW(first))};const tick=()=>{const r=document.querySelector(sel);
      if(r){const b=r.getBoundingClientRect();__frames.push({e:r.classList.contains('progress-expanded'),t:Math.round(b.top),h:Math.round(b.height)});}
      if(!window.__stopFrames)requestAnimationFrame(tick);};requestAnimationFrame(tick);})()`);
    for (let step = 1; step <= 5; step++) {
      // 真实流式：工具活动到达（rerenderTurn）与记录追加（增量挂卡）都走原位重画；这里一步一帧多次重画。
      await c.eval(`__mount(${j(turnAt(step))})`);
      await sleep(120);
      if (step === 2) await shot('02-流式输出中.png');
    }
    await sleep(300);
    const frames = await c.eval('(()=>{window.__stopFrames=true;return __frames})()');
    evidence.frames = { count: frames.length, collapsed: frames.filter(f => !f.e).length,
      tops: [...new Set(frames.map(f => f.t))], heights: [...new Set(frames.map(f => f.h))] };
    console.log('frames', j(evidence.frames));
    ok(`流式重画 5 步、采样 ${frames.length} 帧，被展开那条没有一帧收起（收起帧数 ${evidence.frames.collapsed}）`, frames.length > 10 && evidence.frames.collapsed === 0);
    ok('被展开那条高度不变：' + j(evidence.frames.heights), evidence.frames.heights.length === 1);
    ok('被展开那条屏幕位置不跳（≤2px）：' + j(evidence.frames.tops), Math.max(...evidence.frames.tops) - Math.min(...evidence.frames.tops) <= 2);
    ok('没点过的第二条仍收起', !(await rowState(second)).expanded);
    await shot('03-流式结束仍展开.png');

    await clickExpand(first);
    ok('点「收起」后收起', !(await rowState(first)).expanded);
    await c.eval(`__mount(${j({ ...turnAt(5), toolCalls: [...turnAt(5).toolCalls, tool('t9', 9)] })})`); await sleep(200);
    ok('收起后再流式重画仍收起', !(await rowState(first)).expanded);

    // 4) 返工 r1：没有 message id 的几条进展各记各的；停在底部「跟随最新」时直接点开一条，跟随暂停、这条不被新输出顶走。
    const noIdTurn = k => ({ id: 'r2', role: 'assistant', kind: 'claude', ts: T0 + 20000, phase: 'final_answer', text: '第二轮结果'.repeat(k),
      chatProcessMessages: Array.from({ length: 3 + k }, (_, i) => ({ text: lines(`无编号进展${i}`, 4), phase: 'commentary', ts: T0 + 20000 + i })) });
    const NOID = n => `#msg-overlay .turn-card[data-turn-id="r2"] .chat-progress-timeline > .conversation-progress-row:nth-child(${n})`;
    await c.eval(`__mount(${j({ id: 'u2', role: 'user', kind: 'claude', text: '再看一轮', ts: T0 + 19000 })});__mount(${j(noIdTurn(1))})`);
    await sleep(300);
    ok('无 message id 的进展渲染出来：' + await c.eval(`document.querySelectorAll(${j(NOID(1).replace(':nth-child(1)', ''))}).length`),
      await c.eval(`!!document.querySelector(${j(NOID(1))}) && document.querySelector(${j(NOID(1))}).dataset.messageId===''`));
    // 回到底部并处于跟随状态（与用户一直盯着最新输出一致），再把要点的那一条放进视野内。
    await c.eval(`(()=>{const o=document.getElementById('msg-overlay');o.scrollTop=o.scrollHeight;o._cardFollowController?.follow?.();})()`); await sleep(300);
    evidence.followingBefore = await c.eval(`document.getElementById('msg-overlay')._cardFollowController?.isFollowing?.()`);
    await clickExpand(NOID(2));
    const noIdOpened = await rowState(NOID(2));
    ok('点开第 2 条无编号进展：' + j(noIdOpened), noIdOpened.expanded);
    evidence.followingAfterExpand = await c.eval(`document.getElementById('msg-overlay')._cardFollowController?.isFollowing?.()`);
    ok(`点开进展后停止自动跟到底部（点前跟随 ${evidence.followingBefore} → 点后 ${evidence.followingAfterExpand}）`, evidence.followingAfterExpand === false);
    for (let k = 2; k <= 4; k++) { await c.eval(`__mount(${j(noIdTurn(k))})`); await sleep(150); }
    const noIdAfter = await rowState(NOID(2));
    ok(`流式后第 2 条仍展开且位置不跳（${noIdOpened.top} → ${noIdAfter.top}）`, noIdAfter.expanded && Math.abs(noIdAfter.top - noIdOpened.top) <= 2);
    ok('同卡其他无编号进展没被连带展开', !(await rowState(NOID(1))).expanded && !(await rowState(NOID(3))).expanded);
    await shot('04-无编号进展-跟随暂停.png');
    fs.writeFileSync(path.join(OUT, PREFIX + 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ ok: true, out: OUT, checks: evidence.checks }, null, 2));
  } catch (error) {
    fs.writeFileSync(path.join(OUT, PREFIX + 'evidence.json'), JSON.stringify({ ...evidence, error: String(error && error.message || error) }, null, 2));
    throw error;
  } finally {
    if (c) try { c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
main().catch(error => { console.error(error && error.stack || error); process.exitCode = 1; });
