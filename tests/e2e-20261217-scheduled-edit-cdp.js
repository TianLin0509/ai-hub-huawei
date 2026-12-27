'use strict';
// 定时任务编辑 + 一天多个时刻的隔离实例端到端（2026-12-17）：隔离 Hub + 假 CodeAgent（tests/fixtures/codeagent-pool-fake）。
// 照用户的操作路径走：
//   ① 数据目录里先放一条老版本格式的每天任务（只有 time）→ 启动 → 设置菜单打开列表，老任务原样显示；
//   ② 点「编辑」→ 表单预填原文和时刻、「发给」锁定 → 改文字、点「＋ 时刻」加一个 → 保存 → 列表显示两个时刻，文件里已发/错过次数保留；
//   ③ 给真实会话的一条任务点「编辑」改成每天两个相邻时刻（约 1、2 分钟后）→ 到点假 CLI 先后收到两次；
//   ④ 编辑时点「取消」回列表，「新建」页签是空白表单。不调用任何模型。
// 用法：node tests/e2e-20261217-scheduled-edit-cdp.js [--out <产物目录>]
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-edit-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const CONTROL = path.join(ROOT, 'fixture-control'), LOG = path.join(ROOT, 'fixture.jsonl');
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'output', 'scheduled-edit-e2e'));
const TASKS = path.join(DATA, 'scheduled-prompts.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(2, '0');
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
  const a = pool.addAccount(DATA, { note: '定时编辑夹具' });
  seed(pool.accountDir(DATA, a), 'a-fixture', [glm]);
  // ① 老版本（v5.6.355 及以前）写下的任务表：每天任务只有 time，跑过 5 次、错过 1 次。
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(8, 15, 0, 0);
  const OLD = { id: 'old-daily-1', target: { type: 'session', id: 'old-session', title: '老的日报会话' }, text: '老任务：汇总昨天的提交', spec: { kind: 'daily', time: '08:15' },
    enabled: true, createdAt: Date.now() - 7 * 86400e3, nextRunAt: tomorrow.getTime(), lastResult: { status: 'sent', message: '已发送', at: Date.now() - 86400e3 }, pending: null, runs: 5, missedTotal: 1 };
  fs.writeFileSync(TASKS, JSON.stringify({ version: 1, tasks: [OLD] }, null, 2));

  const checks = [];
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  let hub, cdp;
  const invoke = (channel, args) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args)})`);
  const shot = async name => { const s = await cdp.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(ART, name); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); return f; };
  const center = sel => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || !el.offsetParent) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const click = async (sel, button = 'left') => {
    const p = await wait(() => center(sel), 'visible ' + sel, 20000);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, clickCount: type === 'mouseMoved' ? 0 : 1 });
  };
  const setTimeInput = (i, v) => cdp.eval(`(() => { const el = document.querySelectorAll('.sched-form input[name="time"]')[${i}]; el.value = ${JSON.stringify(v)};
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`);
  const setText = v => cdp.eval(`(() => { const el = document.querySelector('.sched-form textarea'); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const rowText = id => cdp.eval(`document.querySelector('.sched-table tr[data-id="${id}"]')?.innerText || ''`);
  const receivedCount = (sid, needle) => launches().filter(v => v.hubSession === sid).reduce((n, v) => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    if (!fs.existsSync(file)) return n;
    return n + fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .filter(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle)).length;
  }, 0);
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', extraEnv: {
      HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK,
      AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
      AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: CONTROL,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'),
    } });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('typeof selectSession === "function"'), 'renderer ready');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const A = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '日报会话', codeagentAccount: 'pool', codeagentPoolPick: a } });
    ok('CodeAgent 会话已建', !!A?.id);
    await wait(() => fs.existsSync(path.join(CONTROL, `${A.id}.ready`)), 'fake CLI ready');
    const far = new Date(Date.now() + 2 * 86400e3);
    const B = await invoke('scheduled-prompts:create', { target: { type: 'session', id: A.id }, text: '先建一条一次性的', spec: { kind: 'once', date: `${far.getFullYear()}-${pad(far.getMonth() + 1)}-${pad(far.getDate())}`, time: '10:00' } });
    ok('另建一条一次性任务（之后改成每天两次）', B?.ok);

    // ① 设置菜单 → 定时发送任务：老任务原样显示
    await require('./helpers/settings-navigator').openSettingsAt(cdp, click, 'display'); await click('[data-setting-action="options-scheduled-prompts"]');
    await wait(() => cdp.eval(`document.querySelectorAll('.sched-table tbody tr').length === 2`), 'list');
    const oldRow = await rowText(OLD.id);
    ok(`老格式任务原样可读：${oldRow.replace(/\s+/g, ' ').slice(0, 60)}`, oldRow.includes('每天 08:15') && oldRow.includes('累计错过 1 次'));
    ok('每行有「编辑」按钮', await cdp.eval(`document.querySelectorAll('.sched-table tbody tr [data-op="edit"]').length === 2`));
    await shot('20261217-sched-edit-list-before-1440.png');

    // ② 编辑老任务：改文字、加一个时刻
    await click(`.sched-table tr[data-id="${OLD.id}"] [data-op="edit"]`);
    await wait(() => cdp.eval(`!!document.querySelector('.sched-form')`), 'edit form');
    const pre = await cdp.eval(`(() => ({ tab: document.querySelector('[data-tab="new"]').textContent, text: document.querySelector('.sched-form textarea').value,
      times: [...document.querySelectorAll('.sched-form input[name="time"]')].map(i => i.value), locked: document.querySelector('.sched-form select[name="target"]').disabled,
      kind: document.querySelector('.sched-kinds .active')?.dataset.kind }))()`);
    ok(`编辑表单预填：页签「${pre.tab}」、原文、时刻 ${pre.times.join(',')}、频率 ${pre.kind}、发送对象锁定`, pre.tab === '编辑' && pre.text === OLD.text && pre.times.join() === '08:15' && pre.kind === 'daily' && pre.locked);
    const pv0 = await cdp.eval(`document.querySelector('.sched-preview').textContent`);
    ok(`没改时间时预览显示任务现在的下次运行（${pv0}）`, pv0.includes('明天 08:15') && pv0.includes('时间没改'));
    // 审查 r1：切看别的频率再切回，不算改了频率
    await click('.sched-kinds [data-kind="weekly"]'); await click('.sched-kinds [data-kind="daily"]');
    ok('切到「每周」再切回「每天」：仍算没改时间', (await cdp.eval(`document.querySelector('.sched-preview').textContent`)).includes('时间没改'));
    await setTimeInput(0, '08:15:00');
    ok('原生控件的整分带零秒仍视为旧时刻', await cdp.eval(`document.querySelector('.sched-preview').textContent.includes('时间没改')`));
    // 审查 r1：点当前高亮的「编辑」页签不清空
    await setText('改了一半的指令');
    await click('[data-tab="new"]');
    ok('点当前的「编辑」页签：表单不清空、仍在编辑', await cdp.eval(`document.querySelector('.sched-form textarea').value === '改了一半的指令' && document.querySelector('[data-tab="new"]').textContent === '编辑'`));
    await click('.sched-form [data-time-add]');
    await wait(() => cdp.eval(`document.querySelectorAll('.sched-form input[name="time"]').length === 2`), 'second time input');
    await setTimeInput(1, '');
    await click('.sched-form button[type="submit"]');
    await wait(() => cdp.eval(`!!document.querySelector('.sched-error')?.textContent`), 'incomplete time rejected');
    await setTimeInput(1, '21:40:05');
    ok('不把非零秒截成整分', await cdp.eval(`document.querySelector('.sched-preview').classList.contains('bad')`));
    await setTimeInput(1, '21:40:00');
    ok('补齐整分时清除之前的时间格式错误', await cdp.eval(`!document.querySelector('.sched-error').textContent && !document.querySelector('.sched-preview').classList.contains('bad')`));
    await setText('老任务：汇总昨天的提交，晚上再对一次');
    const pv = await cdp.eval(`document.querySelector('.sched-preview').textContent`);
    ok(`预览带两个时刻（${pv}）`, pv.includes('08:15、21:40'));
    await shot('20261217-sched-edit-form-1440.png');
    await click('.sched-form button[type="submit"]');
    await wait(async () => (await rowText(OLD.id)).includes('21:40'), 'list after edit');
    const after = await rowText(OLD.id);
    ok('保存后回到列表，显示「每天 08:15、21:40」和新文字', after.includes('每天 08:15、21:40') && after.includes('晚上再对一次'));
    const saved = JSON.parse(fs.readFileSync(TASKS, 'utf8')).tasks.find(t => t.id === OLD.id);
    ok(`文件里：同一条任务（id 不变）、times=${JSON.stringify(saved.spec.times)}、time=${saved.spec.time}、已发 ${saved.runs} 次、错过 ${saved.missedTotal} 次保留`,
      JSON.stringify(saved.spec.times) === '["08:15","21:40"]' && saved.spec.time === '08:15' && saved.runs === 5 && saved.missedTotal === 1 && saved.target.id === 'old-session');
    ok('任务总数没变（编辑不是新建）', JSON.parse(fs.readFileSync(TASKS, 'utf8')).tasks.length === 2);
    await shot('20261217-sched-edit-list-after-1440.png');

    // ④ 编辑中点「取消」：回列表；「新建」页签是空白表单
    await click(`.sched-table tr[data-id="${OLD.id}"] [data-op="edit"]`);
    await wait(() => cdp.eval(`!!document.querySelector('.sched-form')`), 'edit form 2');
    await click('.sched-form [data-act="cancel"]');
    await wait(() => cdp.eval(`!!document.querySelector('.sched-table')`), 'back to list');
    await click('[data-tab="new"]');
    const blank = await cdp.eval(`({ tab: document.querySelector('[data-tab="new"]').textContent, text: document.querySelector('.sched-form textarea').value, locked: document.querySelector('.sched-form select[name="target"]').disabled })`);
    ok('取消编辑后「新建」是空白表单、发送对象可选', blank.tab === '新建' && blank.text === '' && !blank.locked);
    const tsel = await cdp.eval(`(() => { const s = document.querySelector('.sched-form select[name="target"]'); return { value: s.value, ghost: [...s.options].some(o => o.value.includes('old-session')) }; })()`);
    ok(`取消编辑后「新建」不继承被编辑任务的发送对象（选中「${tsel.value || '未选'}」，下拉里没有已删会话）`, tsel.value === '' && !tsel.ghost);
    await click('[data-tab="list"]');
    await wait(() => cdp.eval(`!!document.querySelector('.sched-table')`), 'list again');

    // ③ 把一次性任务改成每天两个相邻时刻，真实送达两次
    const t1 = new Date(Math.ceil((Date.now() + 70000) / 60000) * 60000), t2 = new Date(t1.getTime() + 60000);
    if (t2.getDate() !== new Date().getDate()) console.log('INFO 临近午夜：两个时刻跨天，仍按每天两次检查');
    const marker = `多时刻-e2e-${Date.now().toString(36)}`;
    await click(`.sched-table tr[data-id="${B.task.id}"] [data-op="edit"]`);
    await wait(() => cdp.eval(`!!document.querySelector('.sched-form')`), 'edit form 3');
    await click('.sched-kinds [data-kind="daily"]');
    await wait(() => cdp.eval(`document.querySelector('.sched-kinds .active')?.dataset.kind === 'daily'`), 'daily');
    await setTimeInput(0, hm(t1));
    await click('.sched-form [data-time-add]');
    await wait(() => cdp.eval(`document.querySelectorAll('.sched-form input[name="time"]').length === 2`), 'second time');
    await setTimeInput(1, hm(t2));
    await setText(`${marker} 汇报一下进展`);
    await click('.sched-form button[type="submit"]');
    await wait(async () => (await rowText(B.task.id)).includes(marker), 'edited B listed');
    const bRow = await rowText(B.task.id);
    ok(`一次性任务改成每天 ${hm(t1)}、${hm(t2)}，下次运行 ${hm(t1)}`, bRow.includes(`${hm(t1)}、${hm(t2)}`) || bRow.includes(`${hm(t2)}、${hm(t1)}`));
    await wait(() => receivedCount(A.id, marker) >= 1, 'first delivery', 200000);
    ok(`第 1 个时刻 ${hm(t1)} 送达（晚 ${Math.round((Date.now() - t1.getTime()) / 1000)} 秒）`, Date.now() - t1.getTime() < 60000);
    await wait(() => receivedCount(A.id, marker) >= 2, 'second delivery', 200000);
    ok(`第 2 个时刻 ${hm(t2)} 也送达（晚 ${Math.round((Date.now() - t2.getTime()) / 1000)} 秒），共 ${receivedCount(A.id, marker)} 次`, Date.now() - t2.getTime() < 60000 && receivedCount(A.id, marker) === 2);
    // 假 CLI 收到后，Hub 还要等提交回执才记一次「已发送」
    const bSaved = await wait(async () => { const t = (await invoke('scheduled-prompts:list')).tasks.find(x => x.id === B.task.id); return t.runs >= 2 && t; }, 'second run recorded', 60000)
      .catch(async () => (await invoke('scheduled-prompts:list')).tasks.find(x => x.id === B.task.id));
    ok(`两次都记为已发送（runs=${bSaved.runs}），下次是明天 ${hm(t1)}`, bSaved.runs === 2 && bSaved.enabled && new Date(bSaved.nextRunAt).getDate() !== new Date(t2).getDate());
    await shot('20261217-sched-edit-delivered-1440.png');
    const noScroll = await cdp.eval(`(() => { const b = document.querySelector('.sched-body'); return b.scrollHeight <= b.clientHeight + 1; })()`);
    ok('1440×900 下列表一屏放下', noScroll);
    fs.writeFileSync(path.join(ART, '20261217-sched-edit-e2e.json'), JSON.stringify({ ok: true, checks, root: ROOT }, null, 2));
    console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    try { await shot('20261217-sched-edit-failure.png'); } catch {}
    try { fs.writeFileSync(path.join(ART, '20261217-sched-edit-hub-log.txt'), (hub?.log?.() || []).join('\n')); } catch {}
    throw error;
  } finally {
    try { cdp?.close?.(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261217-sched-edit-e2e.json'), JSON.stringify({ ok: false, error: String(error.stack || error), root: ROOT }, null, 2)); process.exit(1); });
