'use strict';
// 真机（绿区）：后台终端发问、答到一半点回卡片，卡片能不能显示回答（负责人头号嫌疑 e，2026-12-23）。
//   旧代码：卡片接管这一轮时，回答被当成旧消息丢掉，卡片一直转圈；新代码应显示回答。
//   每轮：建一个卡片会话 → 切到「后台」终端 → 在终端里问一句 → 看到终端开始出字后点回卡片 → 最多等 120 秒看卡片。
// 账号：绿区原登录账号的 ~/.cac 原地用（不复制、不新登录）；Hub 数据目录、工作目录都是本次临时目录。
// 收尾：删本次工作目录对应的 CodeAgent 会话记录目录（只删本次建的）；查删本次临时目录里的 WeLink 登录副本。
// node tests/e2e-20261223-card-backstage-takeover-real.js --codeagent-config <用户目录>\.cac --on-test-machine [--rounds 5] [--alternate] [--out <目录>]
//   --alternate：同一单里旧、新代码交替跑（旧1新1…各 rounds 次）。旧代码 = 把 tests/fixtures/20261223-takeover-old/ 里的
//   基线 0057bb8dd 产品文件盖到本树上（每轮前换、跑完换回新代码），每轮单独起一个 Hub。
// stdout 末尾一行 TAKEOVER_DIGEST <json>（≤3 KB）。
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
// 共用入口：三道检查（--codeagent-config 是用户目录下已登录的 .cac、--on-test-machine）不过就退出 2；hubEnv(dataDir) 为每轮数据目录登记放行原登录，收尾 finish 只按本次会话编号删记录
const entry = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const ROUNDS = Number(arg('--rounds', '5'));
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
const REAL_CAC = entry.dir; // 只读：收尾前后核对 settings.json 用，不传给隔离 Hub
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-'));
const out = path.resolve(arg('--out', path.join(root, 'out')));
const DATA = path.join(root, 'data'), WORK = path.join(root, 'work');
for (const d of [out, DATA, WORK]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const hide = s => String(s || '').split(realHome).join('~');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const QUESTION = n => `第${n}轮：用三句话说说 TCP 三次握手，每句单独一行，不要用工具`;
const R = { rounds: [], errors: [], startedAt: new Date().toISOString() };
const save = () => { try { fs.writeFileSync(path.join(out, '20261223-takeover-report.json'), j(R, null, 1)); } catch {} };

async function until(fn, ms, step = 500) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch {} await sleep(step); } return null; }

(async () => {
  if (!fs.existsSync(REAL_CAC)) throw Error('绿区没有 ~/.cac');
  const extraEnv = {
    AI_HUB_WORKSPACE_ROOT: WORK,
    CLAUDE_HUB_ASSISTANT_TIMER: '0', ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
    CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), WELINK_STANDIN_STATE: path.join(root, 'welink-state'),
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
  };
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const ALTERNATE = argv.includes('--alternate');
  const REPO = path.resolve(__dirname, '..');
  const OLD_DIR = path.join(__dirname, 'fixtures', '20261223-takeover-old');
  const swapFiles = ALTERNATE ? fs.readdirSync(OLD_DIR).filter(n => n.endsWith('.old')).map(n => n.slice(0, -4).split('__').join('/')) : [];
  const newCopy = new Map(swapFiles.map(rel => [rel, fs.readFileSync(path.join(REPO, rel))]));
  const applyVariant = v => { for (const rel of swapFiles) fs.writeFileSync(path.join(REPO, rel), v === 'old' ? fs.readFileSync(path.join(OLD_DIR, rel.split('/').join('__') + '.old')) : newCopy.get(rel)); };
  // --old-rounds/--new-rounds：先旧新交替，旧的用完后剩下全是新的（默认各 ROUNDS 轮）
  const OLD_N = Number(arg('--old-rounds', String(ROUNDS))), NEW_N = Number(arg('--new-rounds', String(ROUNDS)));
  const plan = [];
  if (ALTERNATE) { let o = 0, w = 0; while (o < OLD_N || w < NEW_N) { if (o < OLD_N) { plan.push('old'); o++; } if (w < NEW_N) { plan.push('new'); w++; } } } else for (let i = 0; i < ROUNDS; i++) plan.push('tree');
  const cacSettings = () => { try { const f = path.join(REAL_CAC, 'settings.json'); const st = fs.statSync(f); let model = null; try { model = JSON.parse(fs.readFileSync(f, 'utf8')).model || null; } catch {} return { model, mtime: st.mtime.toISOString() }; } catch (e) { return { error: e.code }; } };
  R.cacBefore = cacSettings();
  const cwds = [];
  try {
    for (let n = 1; n <= plan.length; n++) {
      const variant = plan[n - 1];
      if (ALTERNATE) applyVariant(variant);
      let hub = null, c = null;
      const row = { n, variant };
      R.rounds.push(row);
      const t0 = Date.now();
      try {
        const dataDir = path.join(DATA, 'r' + n);
        hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir, port: await freePort(), label: 'takeover-' + n, windowMode: 'hidden', extraEnv: { ...extraEnv, ...entry.hubEnv(dataDir) } });
        c = await connectFirstPage(hub, t => /renderer[\\/]index\.html/.test(t.url));
        await until(() => c.eval("typeof selectSession==='function' && typeof applyViewMode==='function'"), 60000);
        const ipc = (ch, payload) => c.eval('(async () => { try { return await ipcRenderer.invoke(' + j(ch) + (payload === undefined ? '' : ', ' + j(payload)) + '); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } })()');
        const cwd = path.join(WORK, 'r' + n); fs.mkdirSync(cwd, { recursive: true }); cwds.push(cwd);
        const created = await ipc('create-session', { kind: 'codeagent', opts: { cwd, title: 'takeover ' + n, codeagentAccount: 'personal', codeagentRunMode: 'serve' } });
        const sid = created?.id; if (!sid) throw Error('建会话失败 ' + j(created).slice(0, 160));
        row.sid = sid.slice(0, 8);
        await until(() => c.eval('sessions.has(' + j(sid) + ')'), 20000);
        await c.eval('selectSession(' + j(sid) + ');true');
        await until(() => c.eval('activeSessionId===' + j(sid)), 20000);
        // 切到「后台」终端，等终端起来（有输出）
        await c.eval("applyViewMode('pty');true");
        const termUp = await until(async () => (await c.eval('(()=>{const t=terminalCache.get(' + j(sid) + ')?.terminal;if(!t)return 0;const b=t.buffer.active;let s="";for(let i=0;i<b.length;i++){s+=b.getLine(i)?.translateToString(true)||""}return s.trim().length})()')) > 20, 90000, 1000);
        row.termUpSec = Math.round((Date.now() - t0) / 1000); row.termUp = !!termUp;
        if (!termUp) throw Error('后台终端没起来');
        // 等终端安静 1.5 秒（最多 20 秒）再打字：CodeAgent 先画欢迎框、连上服务前收到的键会被它自己丢掉（Hub 自己往后台终端送字也按这个口径，codeagent-serve-session.js TERMINAL_READY_*）
        { const bufLen = () => c.eval('(()=>{const t=terminalCache.get(' + j(sid) + ')?.terminal;if(!t)return 0;const b=t.buffer.active;let s="";for(let i=0;i<b.length;i++){s+=b.getLine(i)?.translateToString(true)||""}return s.length})()');
          let prev = -1, quietSince = Date.now(); const end = Date.now() + 20000;
          while (Date.now() < end) { const len = await bufLen(); if (len !== prev) { prev = len; quietSince = Date.now(); } else if (Date.now() - quietSince >= 1500) break; await sleep(250); } }
        // 在终端里问一句（模拟用户亲手打字）
        const q = QUESTION(n);
        await c.eval('(()=>{ipcRenderer.send("terminal-input",{sessionId:' + j(sid) + ',data:' + j(q) + '});return true})()');
        await sleep(400);
        await c.eval('(()=>{ipcRenderer.send("terminal-input",{sessionId:' + j(sid) + ',data:"\\r"});return true})()');
        const askedAt = Date.now();
        // 答到一半：终端里出现「握手」字样（回答开始了）就点回卡片；最多等 60 秒
        const mid = await until(async () => {
          const text = await c.eval('(()=>{const t=terminalCache.get(' + j(sid) + ')?.terminal;if(!t)return "";const b=t.buffer.active;let s="";for(let i=Math.max(0,b.length-40);i<b.length;i++){s+=(b.getLine(i)?.translateToString(true)||"")+"\\n"}return s})()');
          const lines = String(text).split('\n').filter(l => /握手|SYN|ACK/i.test(l) && !l.includes('第' + n + '轮'));
          return lines.length ? lines.length : 0;
        }, 60000, 300);
        row.midSec = Math.round((Date.now() - askedAt) / 1000); row.sawAnswerInTerminal = !!mid;
        if (!mid) { const tt = await c.eval('(()=>{const t=terminalCache.get(' + j(sid) + ')?.terminal;if(!t)return "";const b=t.buffer.active;const a=[];for(let i=0;i<b.length;i++){const l=(b.getLine(i)?.translateToString(true)||"").trim();if(l)a.push(l)}return a.slice(-8).join(" | ")})()'); row.termTail = hide(tt).slice(-600); row.termHasQuestion = String(tt).includes('第' + n + '轮'); }
        await c.eval("applyViewMode('card');true");
        // 卡片：最多等 120 秒，看有没有显示这一轮的回答、这一轮有没有收尾
        let last = null;
        const shown = await until(async () => {
          last = await c.eval('(()=>{const cards=[...document.querySelectorAll("#msg-overlay .turn-card.assistant")].filter(e=>e.getClientRects().length);const users=[...document.querySelectorAll("#msg-overlay .turn-card.user")].filter(e=>e.getClientRects().length).map(e=>e.innerText);const el=cards.at(-1);const lastA=el?.innerText||"";let body="";let thinkLen=0;if(el){const k=el.cloneNode(true);k.querySelectorAll("[class*=think],[class*=reason],details").forEach(x=>{thinkLen+=(x.textContent||"").length;x.remove()});document.body.appendChild(k);k.style.cssText="position:fixed;left:-99999px;top:0;width:800px";body=(k.innerText||"").split(' + j(QUESTION(n)) + ').join("");k.remove()}const cjk=(body.match(/[\\u4e00-\\u9fff]/g)||[]).length;const s=sessions.get(' + j(sid) + ');return {asked:users.some(u=>u.includes(' + j('第' + n + '轮') + ')),answer:lastA.slice(0,120),answerLen:lastA.length,hitAll:/握手/.test(lastA),thinkLen,bodyLen:body.length,bodyHit:/握手/.test(body)&&cjk>=30,cjk,bodyTail:body.slice(-220),state:s?.nativeRuntime?.state||null,turn:s?.nativeRuntime?.turnId?1:0}})()');
          // 判据（R2）：去掉思考段和问题原文后，正文里要有「握手」且汉字 ≥30 个（问题是中文，思考段是英文），不再只看前 120 字
          return last && last.asked && last.bodyHit && ['completed', 'idle'].includes(String(last.state)) ? last : null;
        }, 120000, 1000);
        row.card = last; row.cardShown = !!shown; row.cardSec = Math.round((Date.now() - askedAt) / 1000);
        row.ccSessionId = ((await ipc('get-sessions')) || []).find(s => s.id === sid)?.ccSessionId ? 'bound' : 'unbound';
        await ipc('close-session', sid).catch(() => {});
      } catch (error) { row.error = hide(error.message).slice(0, 200); }
      try { const evLog = path.join(DATA, 'r' + n, 'logs', 'codeagent-serve-events.log'); row.events = fs.existsSync(evLog) ? fs.readFileSync(evLog, 'utf8').trim().split('\n').filter(l => /identity|backfill|stream|rejoin/.test(l)).slice(-4).map(hide) : []; } catch {}
      if (c) await c.close().catch(() => {});
      row.quitOk = true;
      if (hub) await gracefulQuit(hub, { timeoutMs: 30000 }).catch(e => { row.quitOk = false; R.errors.push('quit ' + e.message); });
      console.log(j({ round: n, variant, cardShown: row.cardShown, mid: row.sawAnswerInTerminal, sec: row.cardSec, state: row.card?.state, err: row.error }));
      save();
    }
  } catch (error) { R.errors.push(hide(error.message).slice(0, 300)); }
  finally { if (ALTERNATE) applyVariant('new'); }
  // 收尾 1：用共用入口按本次会话编号删记录（编号取自每轮隔离 Hub 自己的状态文件），并核对原登录目录的设置文件
  R.cleaned = []; R.finish = [];
  R.cacAfter = cacSettings();
  for (let n = 1; n <= plan.length; n++) {
    const row = R.rounds[n - 1] || {};
    try { const f = entry.finish({ dataDir: path.join(DATA, 'r' + n), quitOk: row.quitOk !== false }); R.cleaned.push(...f.removed.map(x => String(x).slice(-24))); R.finish.push({ n, settingsUnchanged: f.settingsUnchanged, fatal: f.fatal.slice(0, 5) }); if (!f.settingsUnchanged) R.errors.push('第' + n + '轮收尾：原登录目录有变化 ' + f.fatal.slice(0, 3).join('；')); }
    catch (e) { R.errors.push('finish ' + n + ' ' + e.message.slice(0, 80)); }
  }
  // 收尾 2：本次临时目录里的 WeLink 登录副本（不打开内容）
  R.welinkCopies = [];
  (function walk(dir, depth) {
    if (depth > 8) return;
    let names = []; try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      const f = path.join(dir, name);
      let st; try { st = fs.lstatSync(f); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(f, depth + 1);
      else if (name === 'credentials.json' && /company-assistant[\\/]welink-home[\\/]\.welink-cli$/i.test(path.dirname(f))) {
        try { fs.unlinkSync(f); R.welinkCopies.push({ path: hide(f), deletedAt: new Date().toISOString() }); } catch (e) { R.welinkCopies.push({ path: hide(f), error: e.code }); }
      }
    }
  })(root, 0);
  const by = v => { const rs = R.rounds.filter(r => r.variant === v); return { rounds: rs.length, cardShown: rs.filter(r => r.cardShown).length, sawAnswerInTerminal: rs.filter(r => r.sawAnswerInTerminal).length }; };
  R.summary = ALTERNATE ? { old: by('old'), new: by('new') } : by('tree');
  save();
  console.log('TAKEOVER_DIGEST ' + j({ summary: R.summary, rounds: R.rounds.map(r => ({ n: r.n, v: r.variant, shown: r.cardShown, mid: r.sawAnswerInTerminal, midSec: r.midSec, sec: r.cardSec, state: r.card?.state, body: r.card?.bodyLen, think: r.card?.thinkLen, hitAll: r.card?.hitAll, tail: (r.card?.bodyTail || '').slice(-60), termQ: r.termHasQuestion, err: r.error })), cleaned: R.cleaned.length, cacBefore: R.cacBefore, cacAfter: R.cacAfter, welinkCopies: R.welinkCopies, errors: R.errors, events: R.rounds.filter(r => r.variant === 'new').flatMap(r => r.events || []).slice(-4) }).slice(0, 4500));
  process.exit(0);
})().catch(error => { console.log('TAKEOVER_DIGEST ' + j({ fatal: hide(error.message).slice(0, 300) })); process.exit(2); });
