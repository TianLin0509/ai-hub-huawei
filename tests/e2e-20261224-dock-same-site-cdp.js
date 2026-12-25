'use strict';
// 同一家网页开两个窗口（2026-12-24）：真 Hub + 真浏览器停靠 + 本机假网页，不访问外网、不用任何账号。
// own：自己开的两个网页，关掉后各自记住哪个对话；table：两场圆桌关掉网页再追问，提问落在哪个对话；
// restart：同 table，但中间重启 Hub；draft：自己的网页里有没发出的字，圆桌提问后那段字还在不在。
// 会真的打开浏览器窗口，只在绿区跑。用法：node tests/e2e-20261224-dock-same-site-cdp.js [--runs 3] [--only own,table] [--out 目录]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const fake = require('./fixtures/roundtable-fake-site');

const argv = process.argv.slice(2), j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const arg = (k, d) => argv.includes(k) ? argv[argv.indexOf(k) + 1] : d;
const RUNS = Number(arg('--runs', 3)), ONLY = arg('--only', 'own,table,restart,draft').split(',');
const OUT = path.resolve(arg('--out', path.join(__dirname, '..', 'artifacts', '20261224-dock-same-site')));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// 假网页外加三件事：第一次提问后换成 /c/<编号> 的对话网址；提问报给服务器；听服务器指挥（换对话、写草稿）。
const EXTRA = `<script>(()=>{const pg=Math.random().toString(36).slice(2,10);
const pre=location.hostname.startsWith('gemini')?'/app/':'/c/';const at=()=>location.pathname.startsWith(pre)?location.pathname.slice(pre.length):'';
const go=id=>{history.pushState({},'',pre+id);document.title='同名网页';};document.title='同名网页';
const say=(k,v)=>fetch('/hub-e2e/'+k+'?'+new URLSearchParams({pg,conv:at(),...v})).then(r=>r.json()).catch(()=>({}));
const box=document.querySelector('textarea,[contenteditable]');
btn.addEventListener('click',()=>{const q=('value' in box?box.value:box.innerText).trim();if(!q)return;if(!at())go('n'+Math.random().toString(36).slice(2,10));say('asked',{q});},true);
const loop=async()=>{const c=await say('poll',{draft:'value' in box?box.value:box.innerText});if(c.go)go(c.go);
 if(c.draft){if('value' in box)box.value=c.draft;else box.innerText=c.draft;box.dispatchEvent(new Event('input',{bubbles:true}));}setTimeout(loop,300);};loop();})();</script>`;

async function scenario(kind, run) {
  const root = fs.mkdtempSync(path.join(process.env.HUB_E2E_ROOT || os.tmpdir(), 'rt-same-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'workspaces'), profiles = path.join(root, 'profiles');
  for (const d of [OUT, data, work, profiles, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(data, 'optional-features.json'), j({ assistant: false, forum: false }));
  fs.writeFileSync(path.join(data, 'web-sessions.json'), j({ version: 1, settings: { dockEnabled: true }, items: [] }));
  const pages = new Map(), asked = [], orders = new Map();
  const server = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x'), site = (q.headers.host || '').split('.')[0];
    if (u.pathname.startsWith('/hub-e2e/')) {
      const p = Object.fromEntries(u.searchParams);
      if (u.pathname.endsWith('asked')) asked.push({ site, conv: p.conv, q: p.q });
      pages.set(p.pg, { site, conv: p.conv, draft: p.draft ?? pages.get(p.pg)?.draft, first: pages.get(p.pg)?.first || Date.now(), at: Date.now() });
      const o = orders.get(p.pg) || {}; orders.delete(p.pg);
      r.setHeader('Content-Type', 'application/json'); r.end(j(o)); return;
    }
    r.setHeader('Content-Type', 'text/html; charset=utf-8');
    r.end(fake.page(site, ['<p>好</p>']).replace('</body>', () => EXTRA + '</body>'));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const extraEnv = { HUB_WEB_SESSIONS_FIXTURE_URL: `http://{site}.localhost:${server.address().port}/`, HUB_WEB_DOCK_SITES: 'chatgpt,gemini', HUB_WEB_DOCK_PROFILE_ROOT: profiles,
    AI_HUB_WORKSPACE_ROOT: work, HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' };
  const until = async (fn, what, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v; } throw new Error('等待超时：' + what); };
  let hub, c;
  const start = async () => {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: 'rt-same', extraEnv });
    c = await connectFirstPage(hub, t => t.type === 'page' && /index\.html/.test(t.url), { waitMainMs: 60000 });
    await c.send('Runtime.enable');
  };
  const stop = async () => { const h = hub; hub = null; try { await c.close(); } catch { /* 已关 */ } await gracefulQuit(h); };
  const call = async (channel, payload) => { const r = await c.eval(`require('electron').ipcRenderer.invoke(${j(channel)},${j(payload || {})})`); if (r?.ok === false) throw new Error(channel + '：' + r.error); return r; };
  const items = async () => (await call('web-sessions:list')).items;
  const convOf = async id => { const i = (await items()).find(x => x.id === id); return (new URL(i.url).pathname.match(/^\/c\/(.+)/) || [])[1] || ''; };
  const bounds = { x: 300, y: 100, width: 800, height: 600 };
  const openOwn = async () => {
    const before = new Set(pages.keys());
    const { id } = await call('web-sessions:create', { site: 'chatgpt' });
    await call('web-sessions:show', { id, bounds });
    const pg = await until(() => [...pages.keys()].find(k => !before.has(k)), '自己的网页打开');
    return { id, pg };
  };
  const makeTable = async () => { const made = await call('web-roundtable:create', { sites: ['chatgpt', 'gemini'], captainSite: 'chatgpt' }); return made.tables.find(t => t.id === made.tableId); };
  const ask = async (tableId, text) => {
    await call('web-roundtable:ask', { tableId, kind: 'ask', text });
    return until(async () => {
      const t = (await call('web-roundtable:list')).tables.find(x => x.id === tableId), jobs = t.rounds.at(-1).jobs;
      return jobs.every(x => ['done', 'error', 'attention'].includes(x.status)) && jobs.map(x => [x.status, x.error]);
    }, '圆桌「' + text + '」结束', 150000);
  };
  const landed = text => asked.filter(a => a.site === 'chatgpt' && a.q.includes(text)).map(a => a.conv);
  const res = { kind, run, ok: false };
  try {
    await start();
    if (kind === 'own') {
      const a = await openOwn(), b = await openOwn();
      orders.set(a.pg, { go: 'A' + run }); await until(() => pages.get(a.pg)?.conv === 'A' + run, 'A 换对话');
      orders.set(b.pg, { go: 'B' + run }); await until(() => pages.get(b.pg)?.conv === 'B' + run, 'B 换对话');
      await sleep(4000);   // 浏览器约 2.5 秒才把网址写进资料
      for (const x of run % 2 ? [a, b] : [b, a]) { await call('web-sessions:suspend', { id: x.id }); await sleep(1500); }
      res.got = [await convOf(a.id), await convOf(b.id)]; res.want = ['A' + run, 'B' + run];
      res.wrong = res.got[0] === res.want[1] || res.got[1] === res.want[0];
      res.ok = j(res.got) === j(res.want);
    } else if (kind === 'table' || kind === 'restart') {
      const t1 = await makeTable(), t2 = await makeTable();
      res.first = [await ask(t1.id, '甲桌第一问'), await ask(t2.id, '乙桌第一问')];
      // 点开看过两边的 ChatGPT 网页：浏览器会留 10 分钟，关网页时它还开着（没看过的，答完 0.3 秒就整个收掉，走不到出错的路）。
      for (const id of [t1.members[0], t2.members[0]]) { await call('web-sessions:show', { id, bounds }); await sleep(800); }
      await call('web-sessions:hide', { slot: 'primary' });
      await sleep(run % 2 ? 4000 : 200);   // 偶数次：看完马上关，浏览器还没到定时写盘
      if (kind === 'table') { for (const id of [...t1.members, ...t2.members]) await call('web-sessions:suspend', { id }); await sleep(2000); }
      else { await stop(); await sleep(1500); await start(); }
      res.second = [await ask(t1.id, '甲桌追问'), await ask(t2.id, '乙桌追问')];
      res.want = [landed('甲桌第一问'), landed('乙桌第一问')]; res.got = [landed('甲桌追问'), landed('乙桌追问')];
      res.wrong = res.got.some((g, i) => g.some(x => !res.want[i].includes(x)));
      res.ok = !!res.want[0].length && j(res.got) === j(res.want);
    } else {
      const a = await openOwn();
      orders.set(a.pg, { draft: '写了一半还没发的字' }); await until(() => /写了一半/.test(pages.get(a.pg)?.draft || ''), '草稿写上');
      const t = await makeTable();
      await call('web-sessions:show', { id: a.id, bounds });
      res.first = await ask(t.id, '甲桌第一问');
      await sleep(1500);
      const p = pages.get(a.pg);
      res.draftKept = Date.now() - p.at < 3000 && /写了一半/.test(p.draft || '');
      res.sent = landed('甲桌第一问').length;
      res.wrong = !res.draftKept; res.ok = res.draftKept && !res.sent && /自己的网页/.test(res.first[0][1]);
    }
  } catch (e) { res.error = e.message; }
  finally {
    if (hub) { try { await stop(); } catch (e) { res.teardownError = e.message; } }
    server.closeAllConnections?.(); server.close();
    try { res.log = fs.readFileSync(path.join(data, 'web-dock', 'dock-log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).event).join(' ').slice(-600); } catch { /* 没有日志 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留给系统清理 */ }
  }
  console.log(`${res.ok ? 'PASS' : 'FAIL'} ${kind} 第 ${run} 次 ${j(res)}`);
  return res;
}
(async () => {
  const all = [];
  for (const kind of ONLY) for (let i = 1; i <= RUNS; i++) all.push(await scenario(kind, i));
  const summary = ONLY.map(k => { const r = all.filter(x => x.kind === k); return `${k}：正确 ${r.filter(x => x.ok).length}，出错 ${r.filter(x => x.wrong).length}，没跑成 ${r.filter(x => x.error).length}，共 ${r.length}`; });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, '20261224-dock-same-site.json'), JSON.stringify({ summary, all }, null, 2));
  console.log(summary.join('\n'));
  if (!all.every(r => r.ok)) process.exitCode = 1;
})();
