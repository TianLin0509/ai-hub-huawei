'use strict';
// 定时发送的隔离实例端到端（Issue #18 #27）：隔离 Hub + 假 CodeAgent（tests/fixtures/codeagent-pool-fake），全新数据目录。
// 照用户的操作路径走：侧栏会话上右键 →「定时发送…」→ 写指令、选「一次」、时间填约 1 分钟后 → 保存 → 列表里看到下次运行时间；
// 到点后假 CLI 的会话记录里出现这条指令，列表的「上次结果」变成「已发送」。再从设置菜单打开列表，暂停、删除。不调用任何模型。
// 用法：node tests/e2e-scheduled-prompts-cdp.js [--out <产物目录>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pool = require('../core/codeagent-pool');
const { writeProbed } = require('../core/codeagent-model-probe');

const REPO = path.resolve(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const CONTROL = path.join(ROOT, 'fixture-control'), LOG = path.join(ROOT, 'fixture.jsonl');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'artifacts', `scheduled-prompts-${Date.now()}`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(2, '0');
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(300); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
function seed(dir, accountId, models) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: models[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models, defaultModel: models[0], source: 'test-fixture' });
}

async function run() {
  for (const dir of [DATA, WORK, ART, CONTROL]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  const glm = 'GLM-5.2-WX-Auto';
  seed(PERSONAL, 'p-fixture', [glm]);
  const a = pool.addAccount(DATA, { note: '定时发送夹具' });
  seed(pool.accountDir(DATA, a), 'a-fixture', [glm]);
  const checks = [];
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  let hub, cdp;
  const invoke = (channel, args) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args)})`);
  const shot = async name => { const s = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(ART, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); return f; };
  const center = sel => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || !el.offsetParent) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const click = async (sel, button = 'left') => {
    const p = await wait(() => center(sel), 'visible ' + sel, 20000);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, clickCount: type === 'mouseMoved' ? 0 : 1 });
    if (button === 'right') await cdp.eval(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${p.x}, clientY: ${p.y}, button: 2 }))`).catch(() => {});
  };
  const received = (sid, needle) => launches().filter(v => v.hubSession === sid).some(v => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .some(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle));
  });
  // 同一个数据目录可以重启：第 ⑤ 步要验证「Hub 重启后群聊定时任务到点」。
  const bootOnce = async () => {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', extraEnv: {
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK,
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: CONTROL,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  // 重开时启动器偶尔核验不过 CDP 端口归属（它会结束自己的子进程），只对这一种错误重试，并打印出来。
  const boot = async () => {
    for (let i = 1; ; i++) {
      try { return await bootOnce(); }
      catch (error) {
        if (i >= 3 || !/not owned by spawned PID|refusing to attach/.test(error.message)) throw error;
        console.log(`INFO 启动时 CDP 端口核验没过，重试第 ${i} 次：${error.message.slice(0, 120)}`);
        await sleep(2000);
      }
    }
  };
  try {
    await boot();
    ok('全新数据目录：还没有任何定时任务文件', !fs.existsSync(path.join(DATA, 'scheduled-prompts.json')));
    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '日报会话', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('CodeAgent 会话已建', !!A?.id);
    await wait(() => fs.existsSync(path.join(CONTROL, `${A.id}.ready`)), 'fake CLI ready');
    await cdp.eval(`selectSession(${JSON.stringify(A.id)})`);
    await sleep(1500);

    // ① 侧栏会话右键 →「定时发送…」
    const row = `#session-list [data-session-id="${A.id}"]`;
    await click(row, 'right');
    await wait(() => cdp.eval(`getComputedStyle(document.getElementById('context-menu')).display === 'block'`), 'context menu');
    ok('右键菜单里有「定时发送…」', await cdp.eval(`(() => { const b = document.querySelector('#context-menu [data-action="schedule"]'); return !!b && b.style.display !== 'none' && b.textContent.includes('定时发送'); })()`));
    await click('#context-menu [data-action="schedule"]');
    await wait(() => cdp.eval(`!!document.querySelector('.sched-dialog .sched-form select[name="target"] option[selected]')`), 'dialog with target');
    ok('对话框打开，「发给」已预选这个会话', await cdp.eval(`document.querySelector('.sched-form select[name="target"]').value === ${JSON.stringify('session:' + A.id)}`));

    // ② 写指令、选「一次」、时间填 1 分钟后（按分钟取整，再多给 1 分钟避免保存时刚好过点）
    const marker = `定时任务-e2e-${Date.now().toString(36)}`;
    await click('.sched-form textarea');
    await cdp.send('Input.insertText', { text: `${marker} 请汇总今天的进展` });
    const due = new Date(Math.ceil((Date.now() + 60000) / 60000) * 60000);
    const date = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`, time = `${pad(due.getHours())}:${pad(due.getMinutes())}`;
    await cdp.eval(`(() => { const f = document.querySelector('.sched-form');
      for (const [n, v] of [['date', ${JSON.stringify(date)}], ['time', ${JSON.stringify(time)}]]) { const el = f.querySelector('[name="' + n + '"]'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    const pv = await cdp.eval(`document.querySelector('.sched-preview').textContent`);
    ok(`预览显示下次运行（${pv}）`, pv.includes(time));
    await shot('20261201-sched-form-m5-issue18.png');
    await click('.sched-form button[type="submit"]');
    await wait(() => cdp.eval(`!!document.querySelector('.sched-table tbody tr')`), 'list row');
    const listed = await cdp.eval(`document.querySelector('.sched-table tbody tr').innerText`);
    ok('保存后切到「全部定时任务」，列出目标、指令、下次运行', listed.includes('日报会话') && listed.includes(marker) && listed.includes(time));
    ok('任务落在 Hub 数据目录（升级不丢）', JSON.parse(fs.readFileSync(path.join(DATA, 'scheduled-prompts.json'), 'utf8')).tasks.length === 1);
    await shot('20261201-sched-list-m5-issue18.png');

    // ③ 到点：假 CLI 收到原文；列表的上次结果变成「已发送」
    const t0 = Date.now();
    await wait(() => received(A.id, marker), 'fake CLI received the scheduled prompt', 240000);
    const lag = Math.round((Date.now() - due.getTime()) / 1000);
    ok(`到点后假 CLI 收到了指令（比设定时间晚 ${lag} 秒，等了 ${Math.round((Date.now() - t0) / 1000)} 秒）`, lag < 60);
    await wait(() => cdp.eval(`(document.querySelector('.sched-table tbody tr')?.innerText || '').includes('已发送')`), 'list shows sent', 30000);
    ok('列表「上次结果」显示已发送，一次性任务显示已完成', await cdp.eval(`document.querySelector('.sched-table tbody tr').innerText.includes('已完成')`));
    await shot('20261201-sched-sent-list-m5-issue18.png');
    await click('.sched-close');
    await sleep(1500);
    await shot('20261201-sched-cli-received-m5-issue18.png');

    // ④ 设置菜单 →「⏰ 定时发送任务」：再建一条每天的，暂停、删除
    const daily = await invoke('scheduled-prompts:create', { target: { type: 'session', id: A.id }, text: '每天的日报', spec: { kind: 'daily', time: '09:00' } });
    ok('每天 09:00 的任务能建', daily.ok && /09:00/.test(daily.task.nextRunText));
    await require('./helpers/settings-navigator').openSettingsAt(cdp, click, 'display'); await click('[data-setting-action="options-scheduled-prompts"]');
    await wait(() => cdp.eval(`document.querySelectorAll('.sched-table tbody tr').length === 2`), 'list from options menu');
    ok('设置菜单能打开全部定时任务列表', true);
    await click(`.sched-table tr[data-id="${daily.task.id}"] [data-op="toggle"]`);
    await wait(() => cdp.eval(`(document.querySelector('.sched-table tr[data-id="${daily.task.id}"]')?.innerText || '').includes('已暂停')`), 'paused');
    ok('暂停后显示「已暂停」', true);
    const noScroll = await cdp.eval(`(() => { const b = document.querySelector('.sched-body'); return b.scrollHeight <= b.clientHeight + 1; })()`);
    ok('1440×900 下列表一屏放下，不出纵向滚动', noScroll);
    await shot('20261201-sched-options-list-m5-issue27.png');
    await click(`.sched-table tr[data-id="${daily.task.id}"] [data-op="remove"]`);
    await wait(() => cdp.eval(`document.querySelectorAll('.sched-table tbody tr').length === 1`), 'removed');
    ok('删除后列表只剩一条', true);
    await click('.sched-close');

    // ⑤ 群聊（#27 在群聊页提的，要的是长期任务）：开一个群聊 → 群聊右键「定时发送…」→ 约 3 分钟后
    //   → 关掉 Hub 再打开（群聊和成员都回到休眠）→ 到点 Hub 先唤醒成员，再把指令发进群里
    // 新建群聊、带一位新成员（不用「从会话分支」：假 CLI 不支持 --fork-session，分支成员和源会话共用身份，
    // Hub 的恢复保护会拒绝启动它；真实 CodeAgent 分支有独立身份，不受影响）。
    const group = await invoke('create-meeting', { title: '周报群', groupChat: true, workspace: WORK, slots: [{ kind: 'codeagent' }] });
    const mid = group?.id;
    ok('新建群聊（1 位 CodeAgent 成员）', !!mid && (group.subSessions || []).length === 1);
    await sleep(3000); // 让成员的会话记录落盘；成员 CLI 有没有先跑起来不影响「重启后到点唤醒」这个场景
    const groupRow = `#session-list [data-meeting-id="${mid}"]`;
    await wait(() => center(groupRow), 'group row', 30000);
    await click(groupRow, 'right');
    await wait(() => cdp.eval(`getComputedStyle(document.getElementById('context-menu')).display === 'block'`), 'group context menu');
    ok('群聊右键菜单里有「定时发送…」', await cdp.eval(`document.querySelector('#context-menu [data-action="schedule"]').style.display !== 'none'`));
    await click('#context-menu [data-action="schedule"]');
    await wait(() => cdp.eval(`document.querySelector('.sched-form select[name="target"]')?.value === ${JSON.stringify('meeting:' + mid)}`), 'group preselected');
    ok('「发给」预选了这个群聊', true);
    const marker2 = `群聊定时-e2e-${Date.now().toString(36)}`;
    await click('.sched-form textarea');
    await cdp.send('Input.insertText', { text: `${marker2} 各位汇报进展` });
    const due2 = new Date(Math.ceil((Date.now() + 150000) / 60000) * 60000);
    const time2 = `${pad(due2.getHours())}:${pad(due2.getMinutes())}`, date2 = `${due2.getFullYear()}-${pad(due2.getMonth() + 1)}-${pad(due2.getDate())}`;
    await cdp.eval(`(() => { const f = document.querySelector('.sched-form');
      for (const [n, v] of [['date', ${JSON.stringify(date2)}], ['time', ${JSON.stringify(time2)}]]) { const el = f.querySelector('[name="' + n + '"]'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await click('.sched-form button[type="submit"]');
    await wait(() => cdp.eval(`(document.querySelector('.sched-table')?.innerText || '').includes('群聊 · ')`), 'group task listed');
    await click('.sched-close');
    try { cdp.close(); } catch {}
    // 退出要等会话收尾，仓库里其他端到端也给 30-60 秒；还超时就由测试工具结束自己的进程（等同崩溃后重开），如实记下。
    let quitNote = '正常退出';
    try { await gracefulQuit(hub, { timeoutMs: 60000 }); } catch (error) { quitNote = '退出超时，测试工具已结束进程：' + error.message.split(/\r?\n/)[0]; }
    await wait(() => !hub.isAlive(), 'old hub gone', 30000); hub = null;
    console.log('INFO 重启方式：' + quitNote);
    ok('关掉 Hub（任务已落盘）', JSON.parse(fs.readFileSync(path.join(DATA, 'scheduled-prompts.json'), 'utf8')).tasks.some(x => x.target.type === 'meeting'));
    await boot();
    const roomStatus = () => cdp.eval(`(typeof meetings !== 'undefined' && meetings[${JSON.stringify(mid)}]) ? meetings[${JSON.stringify(mid)}].status : null`);
    const status0 = await wait(() => roomStatus(), 'meeting restored', 60000);
    ok(`重新打开后群聊是休眠的（status=${status0}），此时离到点还有 ${Math.round((due2.getTime() - Date.now()) / 1000)} 秒`, status0 === 'dormant' && due2.getTime() > Date.now());
    const anyReceived = needle => launches().some(v => {
      const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
      return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(needle);
    });
    await wait(() => anyReceived(marker2), 'group member received the scheduled prompt', 240000);
    ok(`到点后群聊成员收到指令（比设定时间晚 ${Math.round((Date.now() - due2.getTime()) / 1000)} 秒）`, true);
    await wait(async () => (await invoke('scheduled-prompts:list')).tasks.some(t => t.target.type === 'meeting' && t.lastResult?.status === 'sent'), 'group task sent', 120000).catch(() => null);
    const gt = (await invoke('scheduled-prompts:list')).tasks.find(t => t.target.type === 'meeting');
    ok(`群聊任务的上次结果：${gt.lastResult?.status} ${gt.lastResult?.message || ''}`, ['sent', 'sending'].includes(gt.lastResult?.status));
    ok(`到点前先唤醒了群聊（现在 status=${await roomStatus()}）`, (await roomStatus()) !== 'dormant');
    await cdp.eval(`selectMeeting(${JSON.stringify(mid)})`).catch(() => {});
    await sleep(2500);
    await shot('20261201-sched-group-received-m5-issue27.png');
    fs.writeFileSync(path.join(ART, '20261201-sched-e2e-m5.json'), JSON.stringify({ ok: true, checks, root: ROOT }, null, 2));
    console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    try { await shot('20261201-sched-failure-m5.png'); } catch {}
    try { fs.writeFileSync(path.join(ART, '20261201-sched-hub-log-m5.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261201-sched-e2e-m5.json'), JSON.stringify({ ok: false, error: String(error.stack || error), root: ROOT }, null, 2)); process.exit(1); });
