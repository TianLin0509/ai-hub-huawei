'use strict';
// Issue #143 Hermes 会话引用：隔离 Hub 里预置一个已聊两轮的 Hermes 休眠会话（真实 ACP 历史库格式，内容为虚构），
// 走输入框「引用会话」同一段渲染端逻辑，真实鼠标点选 Hermes 那一行，看输入框里插入了记录路径、md 里有两轮对话；
// 再引用一个还没答完的 Hermes 会话，看提示是「还没有完成的对话」而不是「还没有聊天记录」。
// 用法：node tests/e2e-reference-hermes-cdp.js [--out 目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { AcpSession } = require('../core/acp-session');

const outIdx = process.argv.indexOf('--out');
const out = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(__dirname, '..', 'artifacts', `reference-hermes-${Date.now()}`));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ref-hermes-'));
fs.mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
let hub, c;
const checks = [];
const check = (ok, label) => { assert(ok, label); checks.push(label); console.log('PASS ' + label); };
const waitFor = async (expr, label, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await c.eval(expr)) return; } catch {} await sleep(200); } throw Error('timeout ' + label); };
const shot = async name => {
  const s = await c.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(out, `20261205-m5-ref-hermes-${name}.png`);
  fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
  return file;
};

function seed(dataDir, cwd) {
  const storeDir = path.join(dataDir, 'acp-history');
  const write = (id, rounds) => {
    const live = new AcpSession({ id, kind: 'hermes', cwd, profileId: 'hermes:default', storeDir, launch: {} });
    live.threadId = `sid-${id}`;
    rounds.forEach(([q, a], i) => live.history.set(`t${i}`, { id: `t${i}`, status: a ? 'completed' : 'inProgress', items: [
      { id: `t${i}:user`, type: 'userMessage', content: [{ type: 'text', text: q }] },
      ...(a ? [{ id: `a${i}`, type: 'agentMessage', text: a }] : [])] }));
    live.persist();
    live._historyStore?.close();
  };
  write('herm-e2e-two', [['用一句话介绍 Hermes', 'Hermes 是一个开源 Agent 框架。'], ['它能接哪些模型？', '可以接 OpenAI 兼容接口的模型。']]);
  write('herm-e2e-new', [['第一句还没答完', '']]);
  const now = Date.now();
  const row = (hubId, title, i) => ({ hubId, title, kind: 'hermes', cwd, acpProfileId: 'hermes:default', lastMessageTime: now - i * 1000, updatedAt: now - i * 1000, savedAt: now, schemaVersion: 1 });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {},
    sessions: [row('herm-e2e-two', 'Hermes 两轮对话', 0), row('herm-e2e-new', 'Hermes 刚开的会话', 1)] }));
}

const clickRow = async title => {
  const p = await c.eval(`(()=>{const r=[...document.querySelectorAll('.modal-row')].find(e=>e.textContent.includes(${JSON.stringify(title)}));if(!r)return null;const b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()`);
  assert(p, 'row ' + title);
  for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
};
const openPicker = () => c.eval(`(()=>{let box=document.getElementById('m5-ref-box');if(!box){box=document.createElement('div');box.id='m5-ref-box';box.contentEditable='true';box.style.cssText='position:fixed;left:20px;bottom:80px;width:600px;min-height:60px;background:#fff;border:1px solid #888;z-index:5;padding:6px;font-size:12px';document.body.appendChild(box);}
  referenceSessionIntoInput('m5-source', box, null, {isCurrent:()=>true, saveDraft:()=>{}}); return true;})()`);

(async () => {
  const shots = [];
  try {
    const dataDir = path.join(temp, 'data');
    const cwd = path.join(temp, 'work');
    fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true });
    seed(dataDir, cwd);
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'ref-hermes', windowMode: 'hidden' });
    // 本机满载时主窗口要晚几秒才出现：带过滤条件的连接不轮询，这里自己等最多 60 秒。
    for (let end = Date.now() + 60000; ;) { try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url)); break; } catch (e) { if (Date.now() > end) throw e; await sleep(1000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor('typeof referenceSessionIntoInput==="function"', 'renderer ready');
    await openPicker();
    await waitFor('[...document.querySelectorAll(".modal-row")].some(e=>e.textContent.includes("Hermes 两轮对话"))', 'picker lists hermes');
    check(true, '引用会话清单里列出 Hermes 会话');
    shots.push(await shot('picker'));
    await clickRow('Hermes 两轮对话');
    await waitFor('/acp-herm-e2e-two\\.md/.test(document.getElementById("m5-ref-box").textContent)', 'reference inserted', 20000);
    const boxText = await c.eval('document.getElementById("m5-ref-box").textContent');
    console.log('box', boxText);
    check(true, '点选 Hermes 会话后输入框插入了聊天记录路径');
    const mdPath = path.join(dataDir, 'transcripts', 'acp-herm-e2e-two.md');
    const mdFile = fs.existsSync(mdPath) ? mdPath : (boxText.match(/[A-Za-z]:[^\s「」]*acp-herm-e2e-two\.md/) || [])[0];
    const md = fs.readFileSync(mdFile, 'utf8');
    check(['用一句话介绍 Hermes', 'Hermes 是一个开源 Agent 框架。', '它能接哪些模型？', '可以接 OpenAI 兼容接口的模型。'].every(t => md.includes(t)), 'md 里有两轮问答原文');
    shots.push(await shot('inserted'));
    await openPicker();
    await waitFor('[...document.querySelectorAll(".modal-row")].some(e=>e.textContent.includes("Hermes 刚开的会话"))', 'picker 2');
    await clickRow('Hermes 刚开的会话');
    await waitFor('/还没有完成的对话/.test(document.body.innerText)', 'not-finished alert', 20000);
    check(!(await c.eval('/还没有可读取的聊天记录/.test(document.body.innerText)')), '没答完的 Hermes 会话提示「还没有完成的对话」，不再说「还没有聊天记录」');
    shots.push(await shot('not-finished'));
  } finally {
    try { if (c) await c.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261205-m5-ref-hermes-evidence.json'), JSON.stringify({ checks, shots }, null, 2));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
