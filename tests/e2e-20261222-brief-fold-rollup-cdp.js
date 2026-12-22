'use strict';
// 长回答精要折叠 + 多次回答归并，真实界面验收：隔离数据目录 + 空 HOME 的真实 Hub，卡片从 CodeAgent 会话记录文件读出，不启动任何 CLI、不联网。
// 用法：VIEW=classic|clean node tests/e2e-20261222-brief-fold-rollup-cdp.js [截图目录]；HUB_ENTRY 指向旧代码目录可做对照。
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path'), crypto = require('crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const { projectSlugOf } = require('../core/codeagent-transcript-dirs');
const { patrolResumeText } = require('../core/auto-resume/decide');
const { noticeText } = require('../core/orchestration/prompt');
const inPage = name => `require(${JSON.stringify('./' + name)})`; // 在页面里执行，相对 renderer 目录
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const VIEW = process.env.VIEW || 'classic', tag = process.env.HUB_E2E_TAG || 'after';
const outDir = path.resolve(process.argv[2] || 'artifacts/20261222-brief-fold');

const BRIEF = `**W49 只有华东超过阈值：缺陷密度 0.62 个/千行，阈值 0.50，比上周高 0.11；其余 5 个区域都在阈值内。**

- **主因**：新接入的 2 个模块占了华东新增问题的 71%（22 / 31 条），老模块和上周持平。
- **建议**：这 2 个模块先补单元测试再合入，下周三复查一次。
- **要你定**：华北数据缺周五一天，是按 4 天折算，还是等补齐再出周报？`;
const DETAIL = `## 各区域对比

| 区域 | W48 | W49 | 变化 | 阈值 | 判断 |
| --- | --- | --- | --- | --- | --- |
| 华东 | 0.51 | 0.62 | +0.11 | 0.50 | 超过 |
| 华南 | 0.44 | 0.41 | -0.03 | 0.50 | 正常 |
| 华北 | 0.39 | 0.40 | +0.01 | 0.50 | 正常（缺 1 天） |
| 西南 | 0.47 | 0.45 | -0.02 | 0.50 | 正常 |

## 华东为什么变高

华东本周新增 31 条问题，其中 22 条来自本周新接入的「订单同步」和「报表导出」两个模块。两个模块合计 1.9 万行，自带单元测试覆盖率分别是 34% 和 41%，明显低于老模块平均的 68%。把这两个模块剔除后，华东的缺陷密度是 0.49，与上周的 0.51 基本持平，说明老模块质量没有变差。

22 条里有 14 条属于边界输入没有处理，例如空订单号、跨月导出、重复提交；另外 5 条是接口超时后没有重试，3 条是界面显示错位。前两类都可以在单元测试里提前发现。

## 计算口径

1. 缺陷密度 = 本周新增问题数 ÷ 本周变更代码千行数，变更行数取自合入记录，不含自动生成的文件。
2. 同一问题被多人重复提交时只算 1 条，本周合并了 6 条重复单。
3. 华北周五的数据没有导出，表中按 4 天折算；如果周五新增超过 5 条，华北会升到 0.46，仍在阈值以内，不影响结论。

## 后续安排

- 「订单同步」补空订单号与重复提交的用例，预计 1 天。
- 「报表导出」补跨月导出的用例，并给接口超时加一次重试，预计 1.5 天。`;
const MARKED = BRIEF + '\n\n<!-- hub:detail -->\n\n' + DETAIL;
const PLAIN = `**三个方案里推荐缓存方案，上线最快。**\n\n${'缓存方案只改读取一层，写入路径和现有接口都不动，两天能上线，出问题可以直接关掉开关退回原状。'.repeat(4)}\n\n${DETAIL}`;
const ASK = `**三个方案都能做，差别在工期。**\n\n${'三个方案都不改现有接口，差别在上线时间和后续维护的工作量，下面分别说明。'.repeat(5)}\n\n${DETAIL}\n\n上面两项安排需要你确认后再开工。`;
const R1 = `**项目 A 已整理完：本周完成 6 项，延期 1 项。**\n\n延期的是接口联调，原因是测试环境周二、周三不可用，已改到周五。其余 6 项都有验收记录，可以直接写进周报。`;
const R2 = `**项目 B 已整理完：本周完成 4 项，没有延期。**\n\n群里有一条关于上线时间的讨论还没结论，我先按「下周四上线」写，并在素材里标了待确认。`;
const R3 = `**三个项目的周报素材已汇总成一份，共 15 项进展、1 项延期、1 项待确认。**\n\n- **延期**：项目 A 接口联调，改到周五。\n- **待确认**：项目 B 上线时间，暂按下周四写。\n- **文件**：D:/工作/周报/周报素材-W49.md，可以直接贴进周报模板。`;

function transcript(sid, cwd, rows) {
  const base = new Date(); base.setHours(10, 12, 0, 0);
  return rows.map(([role, text, min]) => {
    const uuid = crypto.randomUUID(), common = { uuid, timestamp: new Date(base.getTime() + min * 60000).toISOString(), sessionId: sid, cwd };
    return j(role === 'u' ? { type: 'user', ...common, message: { role: 'user', content: text } }
      : { type: 'assistant', ...common, message: { id: 'msg_' + uuid, role: 'assistant', model: 'GLM-5.2-WX', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  }).join('\n') + '\n';
}
const SESSIONS = {
  marked: ['各区域数据周对比', [['u', '统计这份 Excel 里各区域的数据，按周对比，标出超过阈值的区域。', 0], ['a', MARKED, 1]]],
  plain: ['缓存方案对比', [['u', '三个方案选哪个上线最快？', 0], ['a', PLAIN, 1]]],
  ask: ['方案工期确认', [['u', '三个方案都能做吗？', 0], ['a', ASK, 1]]],
  rollup: ['本周项目进展周报素材', [['u', '把三个项目群本周的进展汇总成周报素材，后台跑完一个就先告诉我。', 0], ['a', R1, 4],
    ['u', patrolResumeText('后台任务已完成'), 5], ['a', R2, 8], ['u', noticeText([{ state: 'done', text: '项目 C 的消息读取已完成，共 218 条' }]), 9], ['a', R3, 12]]],
};
// 很早的一轮里先后答了两次，后面又问了 60 轮：命中在没加载、又收进阶段汇报的那条里。
// 隔离环境不唤醒 CLI，会话打开满 1 分钟会换成「唤醒没有完成」：后面的场景各用没打开过的会话。
for (const key of ['marked', 'rollup', 'plain']) SESSIONS[key + '2'] = SESSIONS[key];
SESSIONS.live = SESSIONS.rollup;
SESSIONS.segs = ['分段汇总', [['u', '先看一眼进度。', 0], ['a', '都在跑。', 1]]];
SESSIONS.deep = ['很长的会话', [['u', '先查两个仓的覆盖率。', 0], ['a', '**甲仓覆盖率 61%。**\n\n漏测集中在「梳状导频配置」这一段。', 1], ['u', patrolResumeText('后台任务已完成'), 2], ['a', '**两个仓都查完了，乙仓 74%。**', 3],
  ...Array.from({ length: 60 }, (_, i) => [['u', `第 ${i + 1} 个问题`, 4 + i], ['a', `第 ${i + 1} 个回答，给出结论和依据。`, 4 + i]]).flat()]];

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-brief-fold-'));
  const data = path.join(root, 'data'), home = path.join(root, 'home'), cwd = path.join(root, 'work'), caDir = path.join(root, 'codeagent');
  for (const d of [data, home, cwd, caDir, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  const now = Date.now(), ids = {};
  const rows = Object.entries(SESSIONS).map(([key, [title, turns]], i) => {
    const sid = crypto.randomUUID(), file = path.join(caDir, 'projects', projectSlugOf(cwd), sid + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, transcript(sid, cwd, turns));
    ids[key] = `ws-${key}-${now}`;
    return { hubId: ids[key], title, kind: 'codeagent', cwd, ccSessionId: sid, transcriptPath: file, codeagentConfigDir: caDir, lastMessageTime: now - i * 1000, updatedAt: now - i * 1000, savedAt: now, schemaVersion: 1 };
  });
  fs.writeFileSync(path.join(data, 'state.json'), j({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {}, sessions: rows }));
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    AI_HUB_CODEAGENT_COMMAND: path.join(root, 'no-codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: caDir,
    [pathKey]: [path.dirname(process.execPath), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(';'),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
    CLAUDE_PROXY: 'http://127.0.0.1:9', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
  };
  for (const provider of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${provider}_ROOTS`] = path.join(root, 'empty');
  const failures = [], errors = [], report = {};
  let hub = null, c = null;
  const check = (name, ok, detail) => { report[name] = { ok: !!ok, detail }; if (!ok) failures.push(name); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' ' + String(j(detail)).slice(0, 500)); };
  const until = async (expr, what, ms = 45000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(120); } throw Error('timeout ' + what + ' ' + String(last).slice(0, 200)); };
  const shot = async (name, bottom = false) => { if (bottom) await c.eval(`(()=>{const o=document.getElementById('msg-overlay');o.scrollTop=o.scrollHeight;return true})()`); await sleep(250); fs.writeFileSync(path.join(outDir, `20261222-${tag}-${VIEW}-${name}.png`), Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  const O = `document.getElementById('msg-overlay')`;
  const click = async sel => {
    const p = await c.eval(`(()=>{const e=[...document.querySelectorAll(${j(sel)})].find(x=>x.getClientRects().length);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(30,r.width/2),y:r.y+Math.min(12,r.height/2)};})()`);
    if (!p) throw Error('点不到 ' + sel);
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 });
    await sleep(200);
  };
  const open = async key => {
    const id = ids[key];
    await c.eval(`selectSession(${j(id)})`);
    await until(`activeSessionId===${j(id)}`, 'active');
    if (await c.eval(`currentView!=='card'`)) await c.eval(`applyViewMode('card')`);
    // 等的是这个会话自己的卡片：机器忙时上一个会话的卡片会多留一会儿。
    await until(`[...${O}.querySelectorAll(':scope > .turn-card.assistant')].some(k=>k.dataset.sessionId===${j(id)})&&![...${O}.querySelectorAll(':scope > .turn-card')].some(k=>k.dataset.sessionId&&k.dataset.sessionId!==${j(id)})`, 'cards ' + key);
    await sleep(900);
  };
  const last = `[...${O}.querySelectorAll(':scope > .turn-card.assistant')].at(-1)`;
  const fold = () => c.eval(`(()=>{const k=${last},d=k.querySelector('details.brief-detail'),s=d?.querySelector('summary');return{folded:!!d,open:!!d?.open,label:s?.querySelector('.brief-toggle')?.innerText.trim()||'',always:s?.querySelector('.brief-always')?.getClientRects().length?s.querySelector('.brief-always').textContent:'',
    height:k.offsetHeight,frames:k.querySelectorAll('.conversation-long-frame').length,byHeight:k.querySelectorAll('.body-fold-toggle').length,text:k.querySelector('.turn-body').innerText}})()`);
  const stage = () => c.eval(`(()=>{const o=${O},b=[...o.querySelectorAll('.stage-rollup')];const cards=[...o.querySelectorAll(':scope > .turn-card')];return{boxes:b.length,text:b[0]?.innerText||'',rolled:cards.filter(x=>x.classList.contains('stage-rolled')).length,
    shown:cards.filter(x=>x.getClientRects().length).map(x=>(x.classList.contains('assistant')?'A':x.dataset.noticeKind||'U')).join(''),height:cards.reduce((n,x)=>n+x.offsetHeight,0),
    nav:document.querySelectorAll('.card-question-nav .card-question-nav-item, #card-question-nav [data-question-index]').length,sub:o.dataset.cpSub||''}})()`);
  const search = async text => {
    await c.eval(`(()=>{for(const t of ['keydown'])document.dispatchEvent(new KeyboardEvent(t,{key:'f',code:'KeyF',ctrlKey:true,bubbles:true}));return true})()`);
    await until(`!!document.getElementById('terminal-search-input')?.getClientRects().length`, 'search bar', 5000);
    await c.eval(`(()=>{const i=document.getElementById('terminal-search-input');i.focus();i.select();return true})()`);
    await c.send('Input.insertText', { text });
    await sleep(900);
    const r = await c.eval(`(()=>{const o=${O},cur=CSS.highlights?.get('session-find-current');if(!cur)return{count:document.getElementById('terminal-search-count').textContent};let out={};for(const r of cur){const b=r.getBoundingClientRect(),v=o.getBoundingClientRect();out={text:r.toString(),visible:b.height>0&&b.top>=v.top&&b.bottom<=v.bottom}}return{...out,count:document.getElementById('terminal-search-count').textContent}})()`);
    await c.eval(`(()=>{document.getElementById('terminal-search-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true})()`);
    return r;
  };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'brief-fold-' + tag, extraEnv: env, entryPath: path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..')), cwd: path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..')) });
    c = await connectFirstPage(hub);
    c.ws.on('message', raw => { try { const m = JSON.parse(raw); if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); } catch { /* framing */ } });
    await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions!=='undefined' && typeof selectSession==='function' && !!document.querySelector('.session-item[data-session-id="${ids.marked}"]')`, 'rows');
    await until(`!!document.querySelector('[data-card-style-pick="${VIEW}"]')`, 'view toggle');
    await c.eval(`document.querySelector('[data-card-style-pick="${VIEW}"]').click()`); await sleep(600);
    // 不唤醒 CLI：唤醒请求一直等待，卡片照常从记录读。
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);ipcRenderer.invoke=(ch,...a)=>{if(ch==='resume-session')return new Promise(()=>{});if(ch==='resume-session:status')return Promise.resolve({canRetry:false});return inv(ch,...a)};return true})()`);

    await open('marked');
    let f = await fold(); await shot('1-精要-默认');
    check('写了分界：只露精要，详情收成一行，只有一层折叠', f.folded && !f.open && /^›?\s*展开详情 · [\d,]+ 字，含 1 张表$/.test(f.label.replace(/\n/g, ' ')) && f.frames === 0 && f.byHeight === 0 && !f.text.includes('计算口径') && f.text.includes('要你定'), { ...f, text: undefined });
    const closed = f.height;
    const copied = await c.eval(`(()=>{const k=${last},t=${inPage('visible-card-text')}.extractVisibleCardText(k.querySelector('.turn-body')),m=${inPage('reply-copy-menu')}.cardMarkdownSource?.(window._sessionTurns.get(k.dataset.turnId));return{t,m}})()`).catch(e => ({ error: e.message }));
    check('复制带全文，不带分界标记和按钮文字', copied.t?.includes('计算口径') && !/hub:detail|展开详情|以后都展开/.test(copied.t) && (copied.m == null || (copied.m.includes('计算口径') && !copied.m.includes('hub:detail'))), { chars: copied.t?.length, md: copied.m?.length, error: copied.error });
    if (f.folded) {
      await click('.brief-detail > summary .brief-toggle'); f = await fold(); await shot('2-精要-展开后');
      check('点开原位展开，右侧有「以后都展开」', f.open && f.always === '以后都展开' && f.text.includes('计算口径') && f.height > closed, { height: [closed, f.height], label: f.label, always: f.always });
      await click('.brief-always'); f = await fold();
      check('「以后都展开」点了变成「恢复折叠」', f.open && f.always === '恢复折叠', { always: f.always });
      await open('plain'); f = await fold();
      check('选了以后都展开：换个会话也直接展开', f.folded && f.open && f.always === '恢复折叠', { open: f.open });
      await click('.brief-always'); f = await fold();
      check('「恢复折叠」当场收起', f.folded && !f.open, { open: f.open });
    }
    await open('plain'); f = await fold(); await shot('3-没写分界-自动折');
    check('没写分界、超过 800 字：自动折，表格完整留在详情里', f.folded && !f.open && f.text.includes('推荐缓存方案') && !f.text.includes('| 区域') && await c.eval(`${last}.querySelectorAll('.brief-detail table').length===1&&${last}.querySelectorAll('.brief-text table').length===0`), { label: f.label });
    let s = await search('重复提交时只算');
    f = await fold();
    check('搜索命中藏起来的详情：自动展开并定位', s.text === '重复提交时只算' && s.visible && f.open, { ...s, open: f.open });
    await open('ask'); f = await fold();
    check('要用户决定的内容会落进折叠区：整条不折', !f.folded && f.text.includes('需要你确认'), { folded: f.folded, frames: f.frames });

    await open('rollup');
    let g = await stage(); await shot('4-阶段汇报-默认');
    const counts = await c.eval(`(()=>{const n=[...document.querySelectorAll('nav.card-question-nav, #card-question-nav')].map(x=>x.querySelectorAll('button[aria-label^="跳转到问题"], button[title^="问题"]').length);return n})()`);
    check('三次回答只摊开最后一次，前两次收成一行；两条系统提醒并成一行', g.boxes === 1 && /阶段汇报 2 条/.test(g.text) && g.rolled === 2 && /^U(system)A$/.test(g.shown), { ...g, counts });
    check('系统提醒不算提问', VIEW === 'clean' ? / · 1 个问题$/.test(g.sub) : Math.max(0, ...counts) <= 1, { sub: g.sub, counts });
    if (g.boxes) {
      await click('.stage-rollup-bar'); await click('.stage-rollup-row:first-child .stage-rollup-head'); g = await stage(); await shot('5-阶段汇报-展开后');
      check('点开按时间列出每条，点一条看全文', /测试环境周二/.test(g.text) && /项目 B 已整理完/.test(g.text) && !/下周四上线/.test(g.text), { text: g.text });
      await click('.stage-rollup-bar'); g = await stage();
      check('再点收起', !/测试环境周二/.test(g.text), { text: g.text });
    }
    s = await search('下周四上线');
    check('搜索命中收起的回答：自动摊开并定位', s.text === '下周四上线' && s.visible, s);
    // 全局搜索（Ctrl+K）点结果跳进会话走的定位入口：收起的回答摊开、折起的详情展开，命中那句在眼前。
    const jump = async (key, text, query = '', snippet = '…**' + text + '**…') => {
      await open(key);
      const id = await c.eval(`[...${O}.querySelectorAll(':scope > .turn-card.assistant')].find(k=>k.querySelector('.turn-body').textContent.includes(${j(text)}))?.dataset.turnId`);
      const ok = await c.eval(`focusOrdinarySearchHit({bestMatch:{eventId:${j(id)},text:${j(snippet)}}},null,activeSessionId,undefined,${j(query)})`);
      // 平滑滚动靠出帧推进：隐藏窗口里截图推帧，直到位置连续两次不变；停下后再等过 400 毫秒的「离开视口就收起」检查。
      for (let i = 0, top = -1, same = 0; i < 40 && same < 3; i += 1) {
        await c.send('Page.captureScreenshot', { format: 'png' }); await sleep(120);
        const now = await c.eval(`${O}.scrollTop`); same = now === top ? same + 1 : 0; top = now;
      }
      await sleep(700); await c.send('Page.captureScreenshot', { format: 'png' });
      return c.eval(`(()=>{const o=${O}.getBoundingClientRect(),n=[...${O}.querySelectorAll('.turn-body :is(p,li,td,h2)')].find(x=>x.textContent.includes(${j(text)})&&x.getClientRects().length),r=n?.getBoundingClientRect();return{ok:${ok},top:Math.round(${O}.scrollTop),y:r&&Math.round(r.top-o.top),h:Math.round(o.height),visible:!!r&&r.top>=o.top&&r.bottom<=o.bottom}})()`);
    };
    const jumps = [await jump('marked2', '同一问题被多人重复提交时只算'), await jump('rollup2', '原因是测试环境周二、周三不可用'),
      await jump('plain2', '西南', '西南', DETAIL.slice(0, 300)), await jump('plain2', '计算口径', '计算口径', DETAIL.slice(0, 500))];
    check('全局搜索跳转：详情里的、阶段汇报里的都摊开并停在那句话', jumps.every(x => x.ok && x.visible), jumps);

    if (fs.existsSync(path.join(path.resolve(process.env.HUB_ENTRY || path.join(__dirname, '..')), 'renderer', 'card-history-search.js'))) {
      await open('deep');
      const loaded = await c.eval(`${O}.querySelectorAll(':scope > .turn-card').length`);
      await search('梳状导频配置'); await sleep(2500);
      s = await search('梳状导频配置'); await shot('10-整段搜索命中收起的回答');
      check('整段搜索：命中在没加载、又收起来的回答里，加载后摊开并定位', loaded < 100 && s.text === '梳状导频配置' && s.visible, { loaded, ...s });
    } else console.log('SKIP 整段搜索（本分支没有这项功能，和它合并后再测）');

    await open('live');
    // 正在输出：真实挂卡入口逐次更新同一张卡。
    const live = (id, uid, text, extra = {}) => ({ id, role: 'assistant', source: 'acp', kind: 'codeagent', ts: Date.now() - 1000, userMessageId: uid, text, toolCalls: [], simpleChat: true, model: 'GLM-5.2-WX', ...extra });
    const mount = t => c.eval(`(()=>{const id=activeSessionId;window._mountSessionTurnCard(id,${j(t)},{kind:'codeagent'});return true})()`);
    const run = on => c.eval(`(()=>{const s=sessions.get(activeSessionId);Object.assign(s,{status:${on ? "'running'" : "'idle'"},lastOutputAt:${on ? 'Date.now()' : '0'},lastActivityAt:0,runStartedAt:Date.now()-60000});return true})()`);
    await run(true);
    await mount({ id: 'live-u', role: 'user', text: '再按周对比一次。', ts: Date.now() - 2000 });
    await mount(live('live-a', 'live-u', BRIEF)); await mount(live('live-a', 'live-u', BRIEF + '\n\n<!-- hub:detail -->\n\n' + DETAIL.slice(0, 430)));
    f = await fold(); await shot('6-精要-正在输出', true);
    check('边写边折：写到详情时收成一行并显示已写字数', f.folded && !f.open && /正在写详情 · 已 [\d,]+ 字/.test(f.label) && !f.text.includes('hub:detail'), { label: f.label });
    await run(false); await mount(live('live-a', 'live-u', MARKED, { stopReason: 'end_turn', durationMs: 46000 }));
    f = await fold();
    check('写完后换成「展开详情」', /展开详情/.test(f.label) && !f.open, { label: f.label });
    await run(true);
    await mount({ id: 'live-u2', role: 'user', text: '方案再讲一遍。', ts: Date.now() - 500 });
    await mount(live('live-b', 'live-u2', PLAIN.slice(0, 700), { ts: Date.now() })); await mount(live('live-b', 'live-u2', PLAIN, { ts: Date.now() }));
    await run(false); await mount(live('live-b', 'live-u2', PLAIN, { ts: Date.now(), stopReason: 'end_turn', durationMs: 46000 }));
    f = await fold();
    check('正看着写完的那条不当面收起', !f.folded && f.text.includes('计算口径'), { folded: f.folded });
    await run(true);
    await mount({ id: 'live-u3', role: 'user', text: '再来一次。', ts: Date.now() });
    await mount(live('live-c', 'live-u3', BRIEF + '\n\n<!-- hub:detail -->\n\n' + DETAIL.slice(0, 430), { ts: Date.now() }));
    await run(false); await mount(live('live-c', 'live-u3', BRIEF + '\n\n<!-- hub:detail -->\n\n' + DETAIL.slice(0, 430), { ts: Date.now(), stopReason: 'error', nativeOutcome: 'failed' }));
    f = await fold(); await shot('7-精要-输出中断', true);
    check('没写完的回答不折，内容全部露出', !f.folded && f.text.includes('华东为什么变高'), { folded: f.folded });
    // 归并：新回答开始输出后上一条才收；最后一次出错时前面的照样收着。
    await run(true);
    await mount({ id: 'r-u', role: 'user', text: '把进展再汇总一次。', ts: Date.now() });
    await mount(live('r-1', 'r-u', R1, { ts: Date.now(), stopReason: 'end_turn' }));
    await mount(live('r-2', 'r-u2', '', { ts: Date.now() }));
    const before = await c.eval(`${O}.querySelector('[data-turn-id="r-1"]').classList.contains('stage-rolled')`);
    await mount(live('r-2', 'r-u2', '**三个项目的周报素材正在汇总。**', { ts: Date.now() }));
    const during = await c.eval(`${O}.querySelector('[data-turn-id="r-1"]').classList.contains('stage-rolled')`); await shot('8-阶段汇报-正在输出', true);
    check('新回答有了内容，上一条才收进去', before === false && during === true, { before, during });
    await run(false);
    await mount(live('r-2', 'r-u2', 'API Error: 429 {"error":{"message":"请求过于频繁，请稍后重试"}}', { ts: Date.now(), stopReason: 'error', nativeOutcome: 'failed' }));
    await shot('9-阶段汇报-最后一次出错', true);
    check('最后一次出错：前面的成果仍在阶段汇报里', await c.eval(`${last}.querySelector('.stage-rollup-title')?.textContent==='阶段汇报 1 条'`), {});
    // 同一张卡里先后几段回答（后台任务唤起同一回合）：最后一段逐字更新时，点开的阶段汇报不重建、不弹回；跨日时间不压正文。
    await open('segs');
    const day = 86400000, segs = tail => ({ replySegments: [{ id: 'g1', text: R1, ts: Date.now() - day }, { id: 'g2', text: R2, ts: Date.now() - day + 60000 }, { id: 'g3', text: tail, ts: Date.now() }] });
    // 前面垫两条长回答，页面够长才滚得出视口。
    for (const n of [1, 2]) { await mount({ id: 'f-u' + n, role: 'user', text: '再列一遍。', ts: Date.now() }); await mount(live('f-a' + n, 'f-u' + n, ASK, { ts: Date.now(), stopReason: 'end_turn' })); }
    await run(true);
    await mount({ id: 'g-u', role: 'user', text: '分段再汇总一次。', ts: Date.now() });
    await mount(live('g-a', 'g-u', R1 + R2 + '正在汇总', { ts: Date.now(), ...segs('**正在汇总。**') }));
    await c.eval(`(()=>{const k=${last};k.scrollIntoView({block:'start'});k.querySelector('.stage-rollup-bar').click();k.querySelector('.stage-rollup-head').click();k.querySelector('.stage-rollup').__mark=1;return true})()`);
    for (let i = 1; i <= 5; i += 1) await mount(live('g-a', 'g-u', R1 + R2 + '正在汇总' + '，继续写'.repeat(i), { ts: Date.now(), ...segs('**正在汇总' + '，继续写'.repeat(i) + '。**') }));
    const seg = await c.eval(`(()=>{const k=${last},b=k.querySelector('.stage-rollup'),t=b.querySelector('.is-open time').getBoundingClientRect(),f=b.querySelector('.stage-rollup-full').getBoundingClientRect();
      return{same:b.__mark===1,rows:b.querySelectorAll('.stage-rollup-row').length,hidden:[...k.querySelectorAll('.reply-segment')].filter(x=>!x.getClientRects().length).length,time:b.querySelector('.is-open time').textContent,gap:Math.round(f.left-t.right),tail:k.querySelector('.turn-body').innerText.includes('继续写，继续写')}})()`);
    await shot('11-同一张卡几段-流式中点开');
    check('同一张卡几段回答：流式更新不重建、不弹回，跨日时间不压正文', seg.same && seg.rows === 2 && seg.hidden === 2 && seg.gap >= 0 && seg.tail, seg);
    await run(false);
    await mount(live('g-a', 'g-u', R1 + R2 + R3, { ts: Date.now(), stopReason: 'end_turn', ...segs(R3) }));
    // 摊开的那条滚出视口后照常收起，正在看的地方不跳。
    await c.eval(`${inPage('card-stage-rollup')}.reveal(${last}.querySelector('.reply-segment p'))`);
    const opened = await c.eval(`${last}.querySelectorAll('.reply-segment:not(.stage-rolled)').length`);
    await c.eval(`(()=>{const o=${O};o._cardFollowController.pause();o.scrollTop=0;return true})()`); await c.send('Page.captureScreenshot', { format: 'png' }); await sleep(900); // 隐藏窗口不出帧就不发滚动事件，截一帧推动它
    const closedAgain = await c.eval(`${last}.querySelectorAll('.reply-segment:not(.stage-rolled)').length`);
    check('摊回原位的那条，滚出视口后照常收起', opened === 2 && closedAgain === 1, { opened, closedAgain });
    check('界面没有报错', !errors.length, errors.slice(0, 3));
  } catch (e) { failures.push(e.message); console.log('FAIL ' + e.stack); }
  finally {
    if (hub) await gracefulQuit(hub).catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留给系统清理 */ }
    fs.writeFileSync(path.join(outDir, `20261222-${tag}-${VIEW}-结果.json`), JSON.stringify({ failures, report }, null, 2));
    console.log(failures.length ? 'FAILURES ' + failures.length : 'ALL PASS');
    process.exit(failures.length ? 1 : 0);
  }
})();
