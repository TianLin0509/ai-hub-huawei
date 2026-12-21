'use strict';
// 真机验收（2026-12-21，卡片划词「问一下」）：在绿区用本机已登录的 CodeAgent（不复制任何凭据，配置目录直接指向本机原有目录）跑：
// 账号口径：只在绿区跑，用的是公司侧在绿区自己登录的 CodeAgent（负责人 12-21 明确：绿区的 CodeAgent 不受「隔离测试不借号」限制）；
//   不碰 Claude、Codex、Gemini、DeepSeek 等任何个人账号，不复制凭据文件。不要在其他机器上运行。
//   1. 隔离 Hub（隐藏窗口）→ 新建 CodeAgent 会话（卡片方式）→ 发一句话，等卡片收到回答。
//   2. 真鼠标在回答卡片里拖选一句 → 松开后浮出「问一下」→ 点它 → 问一下抽屉打开，引用条里是选中的原文，光标在输入框。
//   3. 不补问题直接点「提问」→ 历史里引用 + 「解释一下这段」→ 收到回答。
//   4. 不该弹：只选 1 个字；在输入框里选中文字。Esc 收起。
// 结束：退出 Hub，删掉临时目录。结果只回布尔值、计数与耗时，不回账号、回答原文与日志。
// 用法（仅绿区）：node tests/e2e-20261221-card-selection-ask-real.js --green-zone [--out <截图目录>]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const argv = process.argv.slice(2);
const arg = (name, dflt = '') => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const j = JSON.stringify;
const pause = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const report = { ok: false, stage: 'init', checks: [], timings: {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); console.error((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? ' ' + j(detail) : '')); return !!ok; };

// 原 CodeAgent 配置目录的写入副作用（审查第 2 轮）：隔离 Hub 会按需部署钩子脚本、改 settings.json、给临时工作区写信任记录。
// 只在内存里记下 settings.json 与 scripts/ 的原内容，测完还原（新增的删掉）；.cac.json 里只删本次临时工作区的信任项，
// 不整份回写（里面可能有测试期间刷新的登录状态）。凭据文件不读、不碰。
function snapshotProfile(profile) {
  const files = new Map();
  const add = f => { try { if (fs.statSync(f).isFile()) files.set(f, fs.readFileSync(f)); } catch { /* 不存在 */ } };
  add(path.join(profile, 'settings.json'));
  const walk = d => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of list) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else add(f); } };
  walk(path.join(profile, 'scripts'));
  return files;
}
function restoreProfile(profile, before, tmpRoot) {
  const result = { restored: 0, removed: 0, trustRemoved: 0, errors: 0 };
  const now = snapshotProfile(profile);
  for (const [f, buf] of before) {
    const cur = now.get(f);
    if (!cur || !cur.equals(buf)) { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); result.restored++; } catch { result.errors++; } }
  }
  for (const f of now.keys()) if (!before.has(f)) { try { fs.rmSync(f, { force: true }); result.removed++; } catch { result.errors++; } }
  const state = path.join(profile, '.cac.json');
  try {
    const data = JSON.parse(fs.readFileSync(state, 'utf8'));
    const norm = v => String(v).replace(/\\/g, '/').toLowerCase();
    const mark = norm(tmpRoot);
    for (const k of Object.keys(data.projects || {})) if (norm(k).startsWith(mark)) { delete data.projects[k]; result.trustRemoved++; }
    if (result.trustRemoved) { const t = state + '.e2e-' + process.pid + '.tmp'; fs.writeFileSync(t, JSON.stringify(data, null, 2)); fs.renameSync(t, state); }
  } catch { /* 没有状态文件或读不了：不动 */ }
  const after = snapshotProfile(profile);
  result.clean = [...before].every(([f, b]) => after.get(f)?.equals(b)) && [...after.keys()].every(f => before.has(f));
  return result;
}

async function main() {
  if (!argv.includes('--green-zone')) throw Error('GREEN_ZONE_ONLY'); // 只在绿区由派单命令显式带上
  const profile = process.env.AI_HUB_CODEAGENT_CONFIG_DIR || process.env.CODEAGENT3_CONFIG_DIR || path.join(os.homedir(), '.cac');
  if (!fs.existsSync(profile)) throw Error('NO_CODEAGENT_PROFILE');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-card-ask-'));
  const out = path.resolve(arg('--out', path.join(__dirname, '..', 'output', 'card-selection-ask-' + Date.now())));
  fs.mkdirSync(out, { recursive: true });
  report.out = out;
  const dataDir = path.join(tmp, 'data'), work = path.join(tmp, 'work');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), j({ runtime: { codeagentRunMode: 'serve' } }));
  let hub, c, profileBefore = null;
  const wait = async (fn, ms = 60000, label = 'wait') => { const end = Date.now() + ms; do { const r = await fn(); if (r) return r; await pause(400); } while (Date.now() < end); throw Error('TIMEOUT_' + label); };
  const mouse = async (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1, ...extra });
  const click = async (selector, label) => {
    const p = await wait(() => c.eval('(() => {const e=document.querySelector(' + j(selector) + '); if (!e || e.disabled || e.hidden) return null; const r=e.getBoundingClientRect(); const x=r.left+r.width/2,y=r.top+r.height/2; return r.width && r.height && e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()'), 30000, label || selector);
    await mouse('mousePressed', p.x, p.y); await mouse('mouseReleased', p.x, p.y);
  };
  const key = async (k, code, vk) => { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
  const shot = async name => { try { fs.writeFileSync(path.join(out, `20261221-card-ask-${name}.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch { /* 截图失败不影响判定 */ } };
  // 真鼠标拖选：从回答卡片正文里含暗号那段文字的第 from 个字拖到第 to 个字（不含）。
  const dragSelect = async (sid, codeword, from, to) => {
    const pts = await c.eval(`(() => {
      const card = [...document.querySelectorAll('#msg-overlay .turn-card.assistant')].reverse().find(n => (n.innerText || '').includes(${j(codeword)}));
      if (!card) return null;
      card.scrollIntoView({ block: 'center' });
      const walker = document.createTreeWalker(card.querySelector('.turn-body') || card, NodeFilter.SHOW_TEXT);
      let node; while ((node = walker.nextNode())) if (node.nodeValue.includes(${j(codeword)})) break;
      if (!node) return null;
      const text = node.nodeValue, base = text.indexOf(${j(codeword)});
      const start = Math.max(0, base + ${from}), end = Math.min(text.length, base + ${to});
      const rectAt = i => { const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 1); return r.getBoundingClientRect(); };
      const a = rectAt(start), b = rectAt(end - 1);
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2, want: text.slice(start, end) };
    })()`);
    if (!pts) throw Error('NO_CARD_TEXT');
    await c.eval('window.getSelection().removeAllRanges()');
    await mouse('mousePressed', pts.x1, pts.y1);
    for (let i = 1; i <= 6; i++) await mouse('mouseMoved', pts.x1 + (pts.x2 - pts.x1) * i / 6, pts.y1 + (pts.y2 - pts.y1) * i / 6, { button: 'left', buttons: 1 });
    // 还没松手：不该浮出
    const midDrag = await c.eval('(() => { const b = document.querySelector(".card-ask-float"); return !!b && !b.hidden; })()');
    await mouse('mouseReleased', pts.x2, pts.y2);
    await pause(300);
    return { ...pts, midDrag, selected: await c.eval('String(window.getSelection())') };
  };
  const floatShown = () => c.eval('(() => { const b = document.querySelector(".card-ask-float"); return !!b && !b.hidden && b.getBoundingClientRect().width > 0; })()');

  try {
    profileBefore = snapshotProfile(profile);
    report.stage = 'launch';
    hub = await launchIsolatedHub({ dataDir, port: await freePort(), label: 'card-selection-ask', windowMode: 'hidden',
      extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: profile, CLAUDE_HUB_HOME_DIR: path.join(tmp, 'home'), AI_HUB_WORKSPACE_ROOT: work, DEEPSEEK_API_KEY: '',
        AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0' } });
    c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url), { waitMainMs: 90000 });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(() => c.eval('typeof sessions!=="undefined" && typeof getSessionRuntimeTruth==="function" && !!window.WorkspaceController?.openNewSessionModal'), 90000, 'renderer');
    check('设置默认开：根节点 data-card-selection-ask=on', await wait(() => c.eval('document.documentElement.dataset.cardSelectionAsk==="on"'), 20000, 'setting').catch(() => false));

    // ---- 1. 建 CodeAgent 会话，发一句话，等回答 ----
    report.stage = 'first-turn';
    const codeword = '蓝鲸' + crypto.randomInt(1000, 9999);
    const prompt = `请原样回复下面这一句，不要加任何别的内容，不使用工具：${codeword} 是这次验收用的暗号，用来核对划词引用是否完整。`;
    const prior = new Set(await c.eval('[...sessions.keys()]'));
    await c.eval('void window.WorkspaceController.openNewSessionModal({})');
    const option = '.new-session-option[data-kind="codeagent"]';
    await wait(() => c.eval('!!document.querySelector(' + j(option) + ')?.offsetWidth'), 30000, 'modal');
    if (!await c.eval('document.querySelector(' + j(option) + ').getAttribute("aria-pressed")==="true"')) await click(option);
    await click('#new-session-submit');
    const sid = await wait(async () => (await c.eval('[...sessions.keys()]')).find(id => !prior.has(id)), 90000, 'session');
    const box = '.floating-input-bar[data-session-id="' + sid + '"] .floating-input-box';
    await wait(() => c.eval('activeSessionId===' + j(sid)), 30000, 'active');
    await click(box, 'composer');
    await c.send('Input.insertText', { text: prompt });
    await key('Enter', 'Enter', 13);
    const t0 = Date.now();
    await wait(async () => {
      const st = await c.eval(`(() => { const s = sessions.get(${j(sid)}); const t = s ? getSessionRuntimeTruth(s).state : ''; const cards = [...document.querySelectorAll('#msg-overlay .turn-card.assistant')].map(n => n.innerText || ''); return { t, hit: cards.some(x => x.includes(${j(codeword)})) }; })()`);
      if (['failed', 'interrupted'].includes(st.t)) throw Error('TURN_FAILED');
      return st.t === 'completed' && st.hit;
    }, 240000, 'reply');
    report.timings.firstTurnMs = Date.now() - t0;
    check('CodeAgent 会话卡片收到回答（含暗号）', true, { ms: report.timings.firstTurnMs });
    await c.eval('typeof applyViewMode==="function" && applyViewMode("card")');
    await wait(() => c.eval('(() => { const b = window.__askAsideUi?.button; return !!b && !b.hidden; })()'), 60000, 'ask-entry').catch(() => false);
    check('当前会话的「问一下」可用（入口按钮显示）', await c.eval('(() => { const b = window.__askAsideUi?.button; return !!b && !b.hidden; })()'));

    // ---- 2. 不该弹：只选 1 个字 ----
    report.stage = 'no-pop';
    const one = await dragSelect(sid, codeword, 0, 1);
    check('只选 1 个字：不浮出「问一下」', !(await floatShown()), { selectedLen: Array.from(one.selected.trim()).length });
    // 输入框里选中文字：先输入一句，再全选
    await click(box, 'composer2');
    await c.send('Input.insertText', { text: '输入框里的一句话不该弹出问一下' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    const bp = await c.eval('(() => { const r = document.querySelector(' + j(box) + ').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()');
    await mouse('mousePressed', bp.x, bp.y, { clickCount: 3 }); await mouse('mouseReleased', bp.x, bp.y, { clickCount: 3 });
    await pause(300);
    const inBoxSel = await c.eval('String(window.getSelection()).length');
    check('输入框里选中文字：不浮出「问一下」', !(await floatShown()), { selectedLen: inBoxSel });
    await shot('1-no-pop-input');
    // 清掉输入框，免得影响后面
    await c.eval('(() => { const b = document.querySelector(' + j(box) + '); b.textContent = ""; b.dispatchEvent(new Event("input", { bubbles: true })); })()');

    // ---- 3. 选中一句 → 浮出 → Esc 收起 → 再选 → 点「问一下」 ----
    report.stage = 'select';
    const sel = await dragSelect(sid, codeword, 0, codeword.length + 14);
    check('拖选途中（没松手）不浮出', !sel.midDrag);
    check('松开鼠标后浮出「问一下」', await wait(floatShown, 3000, 'float').catch(() => false), { selected: Array.from(sel.selected).length });
    const placement = await c.eval(`(() => { const a = document.querySelector('.card-ask-float').getBoundingClientRect(); const q = document.querySelector('.card-quote-float'); const r = q && !q.hidden ? q.getBoundingClientRect() : null; return { askRight: a.right, quoteLeft: r ? r.left : null, sameRow: r ? Math.abs(a.top - r.top) < 2 : null, inView: a.left >= 0 && a.top >= 0 && a.right <= innerWidth && a.bottom <= innerHeight }; })()`);
    check('浮钮在视口内，与「❝ 引用」同一行且不重叠', placement.inView && (placement.quoteLeft == null || (placement.sameRow && placement.askRight <= placement.quoteLeft)), placement);
    await shot('2-float');
    await key('Escape', 'Escape', 27);
    await pause(200);
    check('Esc 收起浮钮', !(await floatShown()));
    const sel2 = await dragSelect(sid, codeword, 0, codeword.length + 14);
    await wait(floatShown, 3000, 'float2');
    await click('.card-ask-float', 'float-click');
    report.stage = 'drawer';
    const drawer = await wait(() => c.eval(`(() => { const d = document.querySelector('.ask-aside'); if (!d || d.hidden) return null; const q = d.querySelector('.ask-quote'); return { quoteShown: !!q && !q.hidden, quote: q?.querySelector('.ask-quote-text')?.textContent || '', focus: document.activeElement === d.querySelector('textarea'), sendEnabled: !d.querySelector('.ask-f .btn-pri').disabled }; })()`), 20000, 'drawer');
    const norm = s => String(s || '').replace(/\s+/g, '');
    check('点「问一下」打开问一下抽屉，引用条显示', drawer.quoteShown);
    check('引用的就是选中的原文', norm(drawer.quote) === norm(sel2.selected) && norm(drawer.quote).includes(codeword), { quoteLen: Array.from(drawer.quote).length, selLen: Array.from(sel2.selected).length });
    check('光标在问一下输入框', drawer.focus);
    check('不填问题也能点「提问」', drawer.sendEnabled);
    await shot('3-drawer-quote');

    // ---- 4. 直接提问 → 收到回答 ----
    report.stage = 'ask';
    const t1 = Date.now();
    await click('.ask-aside .ask-f .btn-pri', 'send');
    const done = await wait(async () => {
      const st = await c.eval(`(() => { const items = [...document.querySelectorAll('.ask-aside .ask-qa')]; const last = items[items.length - 1]; if (!last) return null; return { status: last.dataset.status, quote: last.querySelector('.ask-q-quote')?.textContent || '', q: last.querySelector('.ask-q p')?.textContent || '', answerLen: (last.querySelector('.ask-a')?.innerText || '').trim().length, err: last.querySelector('.ask-err')?.innerText || '' }; })()`);
      if (st && st.status === 'error') return st;
      return st && st.status === 'done' && st.answerLen > 0 ? st : null;
    }, 300000, 'answer');
    report.timings.askMs = Date.now() - t1;
    check('问题记录里显示引用和默认问题「解释一下这段」', norm(done.quote).includes(codeword) && done.q === '解释一下这段', { q: done.q });
    check('收到回答', done.status === 'done' && done.answerLen > 0, { answerLen: done.answerLen, ms: report.timings.askMs, error: done.status === 'error' ? String(done.err).slice(0, 80) : undefined });
    const after = await c.eval(`(() => { const d = document.querySelector('.ask-aside'); return { quoteCleared: d.querySelector('.ask-quote').hidden, engine: (d.querySelector('.ask-ttl p')?.textContent || '').length > 0 }; })()`);
    check('发出后引用条清空', after.quoteCleared);
    await shot('4-answer');
    report.stage = 'done';
  } finally {
    if (c) { try { c.close(); } catch { /* 已断 */ } }
    if (hub) { try { await gracefulQuit(hub, { captureDiagnostics: false }); } catch { report.hubExitError = true; } }
    await pause(1500);
    if (profileBefore) { report.profileRestore = restoreProfile(profile, profileBefore, tmp); check('原 CodeAgent 配置目录已还原（settings、scripts 原样，临时工作区信任项已删）', report.profileRestore.clean && !report.profileRestore.errors, report.profileRestore); }
    if (/hubh-card-ask-/.test(path.basename(tmp))) { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }); } catch { report.cleanupPending = true; } }
  }
  report.ok = report.checks.length >= 15 && report.checks.every(x => x.ok);
}

main().catch(e => { report.error = /^[A-Z_0-9-]{2,60}$/.test(e.message) ? e.message : 'STEP_FAILED'; report.errorText = String(e.message || '').slice(0, 200); })
  .finally(() => { console.log(JSON.stringify(report)); process.exit(report.ok ? 0 : 1); });
