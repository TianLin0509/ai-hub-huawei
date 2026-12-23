'use strict';
// #3062 真实界面：恢复页不列空会话、显示改过的名字；顶部搜索按新名字、第一句、Hub 名字都搜得到，点开接上原对话。
// 隔离用户目录 + 纯假 CodeAgent（不联网、不借号），窗口隐藏；记录按真实字段合成。第二段量升级重建索引时界面最长停顿。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const REPO = path.resolve(__dirname, '..'), ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-3062-ui-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), CFG = path.join(ROOT, 'personal'), HOME = path.join(ROOT, 'home'), PROJ = path.join(WORK, 'proj'), LOG = path.join(ROOT, 'fake.jsonl');
const sleep = ms => new Promise(r => setTimeout(r, ms)), j = JSON.stringify, row = o => j(o) + '\n';
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const id = n => `30620000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let bad = 0; const check = (name, ok, extra = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + String(extra).slice(0, 300)}`); };
const dirOf = cwd => path.join(CFG, 'projects', path.resolve(cwd).replace(/[^\p{L}\p{N}]/gu, '-'));
function write(n, { q = '', name = '', ageMin = 0 }) {
  fs.mkdirSync(dirOf(PROJ), { recursive: true }); const f = path.join(dirOf(PROJ), id(n) + '.jsonl'), at = new Date(Date.now() - ageMin * 60000);
  fs.writeFileSync(f, row({ type: 'system', subtype: 'init', cwd: PROJ, sessionId: id(n) }) + (q ? row({ type: 'user', uuid: 'u' + n, cwd: PROJ, sessionId: id(n), timestamp: at.toISOString(), message: { role: 'user', content: q } }) + row({ type: 'assistant', uuid: 'a' + n, sessionId: id(n), timestamp: at.toISOString(), message: { id: 'm' + n, role: 'assistant', model: 'm', content: [{ type: 'text', text: '好的，这是回答。' }] } }) : '') + (name ? row({ type: 'custom-title', customTitle: name, sessionId: id(n) }) : ''));
  fs.utimesSync(f, at, at); return f;
}
const env = () => ({ AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: CFG, CODEAGENT_POOL_FAKE_LOG: LOG, USERPROFILE: HOME, HOME,
  AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), CLAUDE_HUB_CODEAGENT_STARTUP_PROBE: '0', AI_HUB_ONBOARDING: '0', AI_HUB_FIRST_RUN_PREP: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(REPO, 'tests/fixtures/welink-cli-standin.js') });
async function withHub(label, fn) {
  const hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label, windowMode: 'hidden', extraEnv: env() });
  const c = await connectFirstPage(hub, t => /index\.html/.test(t.url)); let fail = null;
  const until = async (e, name, ms = 30000) => { let v; for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { v = await c.eval(e).catch(x => x.message); if (v && typeof v !== 'string') return v; } throw Error('timeout ' + name + ' ' + v); };
  const invoke = (ch, a) => c.eval(`require('electron').ipcRenderer.invoke(${j(ch)},${j(a)}).then(v=>v,e=>({thrown:e.message}))`);
  try { await until("typeof selectSession==='function'&&!!window.LaunchF4Resume", 'ready', 60000); await fn({ c, until, invoke }); } catch (e) { fail = e; }
  await c.close().catch(() => {}); await gracefulQuit(hub, { timeoutMs: 30000 }).catch(e => { fail ||= e; }); if (fail) throw fail;
}
const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return {}; } }).filter(r => !r.probe && Array.isArray(r.args)) : [];
// 顶部统一搜索框：打字，等下拉里出现含 want 的会话结果，返回全部结果文字。
async function search(c, q, want, ms = 25000) {
  await c.eval(`(()=>{window.__unifiedSearch.open(${j(q)});const i=document.getElementById('unisearch-input');i.focus();i.value=${j(q)};i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  let t = []; for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { t = await c.eval(`[...document.querySelectorAll('[data-us="hit"]')].map(e=>e.innerText)`); if (t.some(x => x.includes(want))) break; }
  return t;
}
(async () => {
  for (const d of [DATA, WORK, HOME, PROJ, CFG]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), ''); fs.writeFileSync(path.join(CFG, '.credentials.json'), j({ idaasOAuth: { xAuthToken: 'fake', accountId: 'fake', expiresAt: Date.now() + 72 * 3600e3 } }));
  for (let n = 100; n < 108; n++) write(n, {}); // 空会话，最新
  write(1, { q: '看下调度日志里的丢包', name: '上行功控排查', ageMin: 60 }); write(2, { q: '普通的一问', ageMin: 120 });
  await withHub('ui', async ({ c, until, invoke }) => {
    await c.eval(`window.LaunchCenter.open('resume');1`); await until(`window.LaunchF4Resume.state().load==='done'`, 'resume loaded', 40000);
    const list = await c.eval(`[...document.querySelectorAll('#lc-f4-resume [data-f4-item]')].map(e=>e.innerText)`);
    check('恢复页：8 份空会话都不出现，只列 2 条', list.length === 2, j(list)); check('恢复页：改名会话显示新名字', list.some(x => x.includes('上行功控排查')) && !list.some(x => x.includes('看下调度日志')), j(list));
    await c.eval(`document.getElementById('new-session-menu').style.display='none';1`);
    for (const [q, name] of [['功控排查', '新名字'], ['调度日志', '旧的第一句']]) { let t = []; for (let k = 0; k < 8 && !t.some(x => x.includes('上行功控排查')); k++) t = await search(c, q, '上行功控排查', 5000); check(`顶部搜索：按${name}搜得到，标题是新名字`, t.some(x => x.includes('上行功控排查')), j(t)); }
    await c.eval(`(()=>{const e=[...document.querySelectorAll('[data-us="hit"]')].find(e=>e.innerText.includes('上行功控排查'));e&&e.click();return !!e})()`);
    let hit = null; for (const end = Date.now() + 40000; Date.now() < end && !hit; await sleep(400)) hit = (await invoke('get-sessions')).find(s => [s.ccSessionId, s.resumeCCSessionId].includes(id(1)));
    check('点开结果：接上的是原对话', !!hit, j({ launches: launches().map(r => r.args), sessions: (await invoke('get-sessions')).map(s => [s.title, s.ccSessionId]) }));
    if (hit) {
      await invoke('rename-session', { sessionId: hit.id, title: '甲侧会话' }); await sleep(1500);
      const title = (await invoke('get-sessions')).find(s => s.id === hit.id)?.title;
for (const q of ['甲侧会话', '功控排查', '调度日志']) { let t = []; const t0 = Date.now(); for (let k = 0; k < 16 && !t.some(x => x.includes('甲侧会话')); k++) t = await search(c, q, '甲侧会话', 5000); check(`Hub 里改名后搜「${q}」搜得到`, t.some(x => x.includes('甲侧会话')), j({ t, title })); console.log(`INFO 「${q}」${Math.round((Date.now() - t0) / 1000)} 秒后标题已是 Hub 名`); }
    }
  });
  if (process.argv.includes('--perf')) {
    for (let n = 200; n < 450; n++) write(n, { q: '第 ' + n + ' 问 ' + '调度波束时延 '.repeat(500), name: n % 30 ? '' : '改名' + n, ageMin: n });
    const measure = async label => withHub(label, async ({ c, until }) => {
      await sleep(3000); await c.eval(`(()=>{window.__s={max:0,ipc:0};let l=performance.now();setInterval(()=>{const n=performance.now();window.__s.max=Math.max(window.__s.max,n-l-10);l=n},10);(async()=>{for(;;){const t=performance.now();await require('electron').ipcRenderer.invoke('get-session-search-status');window.__s.ipc=Math.max(window.__s.ipc,performance.now()-t);await new Promise(r=>setTimeout(r,20))}})();return 1})()`);
      const t = Date.now(); await c.eval(`require('electron').ipcRenderer.invoke('search-past-sessions',{query:'改名240',limit:5}).then(()=>1)`);
      let st; for (const end = Date.now() + 60000; Date.now() < end; await sleep(200)) { st = await c.eval(`require('electron').ipcRenderer.invoke('get-session-search-status')`); if (st.ready && !st.refreshing) break; }
      await sleep(1500); const s = await c.eval('window.__s'); console.log(`PERF_UI ${label} rendererStallMs=${Math.round(s.max)} mainRoundTripMs=${Math.round(s.ipc)} doneMs=${Date.now() - t - 1500} sessions=${st.index?.sessions}`);
    });
    await measure('首次并入 250 份');
    const files = []; (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/search.*\.sqlite$/i.test(e.name)) files.push(p); } })(DATA);
    const { DatabaseSync } = require('node:sqlite'); let n = 0;
    for (const f of files) { const d = new DatabaseSync(f); for (const x of d.prepare("SELECT m.name t FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND p.name='signature'").all()) n += Number(d.prepare(`UPDATE ${x.t} SET signature=replace(signature, ':title-v1', '') WHERE signature LIKE '%:title-v1%'`).run().changes); d.close(); }
    console.log('PERF_UI stripped=' + n); await measure('升级重建'); await measure('不重建');
  }
  console.log(bad ? 'E2E_FAIL ' + bad : 'E2E_PASS'); if (process.exitCode === undefined) process.exitCode = bad ? 1 : 0;
})().catch(e => { console.log('E2E_ABORT ' + String(e.stack).slice(0, 500)); process.exitCode = 1; }).finally(() => { try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {} setTimeout(() => process.exit(), 500); });
