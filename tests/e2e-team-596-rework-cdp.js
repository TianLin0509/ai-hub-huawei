'use strict';
// #596 返工端到端：隔离 Electron + 本地 CodeAgent 协议夹具（不调用模型）+ 真实 hub-team 命令。
// A. 组队 → 成员交付 → 负责人收到 → Hub 收工 → 叫醒成员补交 → 自动归队、负责人收到补交。
// B. 团队文件被别的进程占住（只共享读）：Hub 主线程不卡（CDP 往返延迟采样），改动记待补写；
//    占用期间关闭 Hub → 快照落 rescue；解除占用后重启 Hub，团队与最新消息都在。
// 用法：node tests/e2e-team-596-rework-cdp.js [--out 目录] [--late-team-suspend | --leave-team-member]
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { spawn } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const pool = require('../core/codeagent-pool');
const { writeProbed } = require('../core/codeagent-model-probe');

const REPO = path.resolve(__dirname, '..');
const outIdx = process.argv.indexOf('--out');
const ART = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(REPO, 'artifacts', `team-596-${Date.now()}`));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-596-e2e-'));
const DATA = path.join(ROOT, 'data'), WORK = path.join(ROOT, 'work'), PERSONAL = path.join(ROOT, 'personal');
const CONTROL = path.join(ROOT, 'fixture-control'), LOG = path.join(ROOT, 'fixture.jsonl');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 60000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(300); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
const launches = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
function seed(dir, accountId, model) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model }));
  writeProbed(path.join(dir, 'hub-models.json'), { models: [model], defaultModel: model, source: 'test-fixture' });
}
const nativeTexts = sid => launches().filter(v => v.hubSession === sid).flatMap(v => {
  const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(r => r.type === 'user').map(r => String(r.message?.content || '')) : [];
});
// 用只共享读的句柄占住文件（杀毒/索引占用的同类效果）：别人改名覆盖它会报 EPERM/EACCES。
function holdFile(file, seconds) {
  const ps = `$f=[System.IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','Read'); Write-Output 'LOCKED'; Start-Sleep -Seconds ${seconds}; $f.Close()`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((resolve, reject) => { child.stdout.on('data', d => /LOCKED/.test(String(d)) && resolve()); child.once('exit', c => reject(Error('lock exited ' + c))); });
  return { child, ready, release: () => { try { child.kill(); } catch {} } };
}

(async () => {
  for (const dir of [DATA, WORK, ART, CONTROL]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(WORK, '.aiwork-root'), '');
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ team: { autoApproveLeads: true } }), 'utf8');
  const glm = 'GLM-5.2-WX-Auto';
  seed(PERSONAL, 'p-fixture', glm);
  const a = pool.addAccount(DATA, { note: '成员甲' }); seed(pool.accountDir(DATA, a), 'a-fixture', glm);
  const evidence = { checks: [], root: ROOT, artifacts: ART, model: 'none; local CodeAgent protocol fixture' };
  const ok = (label, condition = true) => { assert(condition, label); evidence.checks.push(label); console.log('PASS ' + label); };
  let hub, cdp, failure, seq = 0, lock;
  const invoke = (channel, args) => cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args)})`);
  const command = async (sid, args, deliveryModel) => {
    await wait(() => fs.existsSync(path.join(CONTROL, `${sid}.ready`)), 'fixture ready ' + sid);
    const id = ++seq, request = path.join(CONTROL, `${sid}.request`), result = path.join(CONTROL, `${sid}.${id}.response`);
    fs.writeFileSync(request + '.tmp', JSON.stringify({ id, args, deliveryModel })); fs.renameSync(request + '.tmp', request);
    await wait(() => fs.existsSync(result), `CLI ${args[0]}`);
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.equal(r.code, 0, r.err || r.error); return JSON.parse(r.out);
  };
  const env = { HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', AI_HUB_WORKSPACE_ROOT: WORK, AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: PERSONAL, CODEAGENT_POOL_FAKE_LOG: LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: CONTROL,
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(ROOT, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex') };
  const launch = async label => {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), windowMode: 'hidden', label, extraEnv: env });
    cdp = await connectFirstPage(hub, t => /index\.html/.test(t.url));
    await wait(() => cdp.eval('!!window.__teamUi'), 'renderer ready');
  };
  const teamOf = async () => (await invoke('team:list')).result[0];
  try {
    await launch('team-596-a');
    const lead = await invoke('create-session', { kind: 'codeagent', opts: { cwd: WORK, title: '596 负责人', codeagentAccount: 'pool', codeagentPoolPick: a, model: glm, codeagentModelPick: true } });
    ok('负责人会话已建', !!lead?.id);
    const planFile = path.join(ROOT, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ goal: '596 验收', members: [{ account: a, model: glm, title: '成员甲', role: '实现', task: '交一份结果' }] }));
    const plan = await command(lead.id, ['propose', '--plan-file', planFile]);
    ok('计划经 hub-team 提交并自动批准', plan.status === 'approved' && plan.created.length === 1);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const team = await wait(async () => { const t = await teamOf(); return t?.members.length === 1 && t.members[0].status === 'active' && t; }, 'member active');
    const m1 = team.members[0];
    const left = process.argv.includes('--leave-team-member');
    const lateSuspend = left || process.argv.includes('--late-team-suspend');
    if (lateSuspend) {
      // 真实的进程收工通知晚于用户点开。同一份通知只延迟递送，保留原会话、时间和退出原因。
      await cdp.eval(`(() => {
        const id = ${JSON.stringify(m1.sid)}, ipc = require('electron').ipcRenderer, original = ipc.emit;
        ipc.emit = function(channel, ...args) {
          if (channel !== 'session-suspended' || args[1]?.sessionId !== id || args[1]?.session?.suspendReason !== 'team-delivered') {
            return original.call(this, channel, ...args);
          }
          ipc.emit = original;
          window.__deliverTeamSuspend = () => {
            delete window.__deliverTeamSuspend;
            return original.call(ipc, channel, ...args);
          };
          return true;
        };
        return true;
      })()`);
    }
    const waitMemberTag = async (want, label) => {
      const since = Date.now(), samples = [];
      return wait(async () => {
        const tag = await cdp.eval(`(() => {
          const list = document.getElementById('session-list');
          if (!list) return { state: 'no list' };
          const area = list.getBoundingClientRect();
          const rows = [...list.querySelectorAll('.session-item')].filter(el => el.dataset.sessionId === ${JSON.stringify(m1.sid)});
          const tags = rows.flatMap(row => [...row.querySelectorAll('.team-member-tag')]);
          for (const tag of tags) {
            const r = tag.getBoundingClientRect();
            if (!r.width || !r.height || getComputedStyle(tag).visibility !== 'visible') continue;
            if (r.left < area.left - 1 || r.right > area.right + 1 || r.top < area.top - 1 || r.bottom > area.bottom + 1) continue;
            return { state: 'visible', text: tag.textContent.trim(), review:tag.dataset.teamReview || '', width:Math.round(r.width) };
          }
          return { state: 'hidden', rows: rows.length, tags: tags.length,
            rects: [area, ...tags.map(t => t.getBoundingClientRect())].map(r => [r.x,r.y,r.width,r.height].map(Math.round)) };
        })()`);
        if (JSON.stringify(samples.at(-1)?.tag) !== JSON.stringify(tag)) samples.push({ atMs: Date.now() - since, tag });
        return tag.state === 'visible' && tag.review === want && tag;
      }, label).finally(() => {
        const record = { ms: Date.now() - since, samples };
        (evidence.tags ||= {})[label] = record;
        console.log('MEMBER_TAG', label, JSON.stringify(record));
      });
    };
    // A1 成员交付 → 负责人收到
    if (require('../core/coding-driver').enabled()) {
      await wait(() => nativeTexts(m1.sid).length, 'member got task',60000);
      const unknown = await command(m1.sid, ['send','--to','lead','--deliver','--message','交卷前核对：没有本轮型号记录']);
      ok('未核实的点名模型只留进展', unknown.replyModelUnverified && !(await teamOf()).members[0].delivered);
      await wait(() => nativeTexts(lead.id).some(t => t.includes('交卷前核对') && t.includes('未核实')), 'lead got note',60000);
      const tag = await waitMemberTag('unverified', 'unverified label');
      ok('真实侧栏在本成员旁标明型号待核',/型号待核/.test(tag.text));
      fs.writeFileSync(path.join(ART,'20261227-member-unverified-codex.png'),Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
    const d1 = await command(m1.sid, ['send', '--to', 'lead', '--deliver', '--message', '交付 v1：结果在 a.md'], glm);
    ok('成员交付排队', d1.status === 'queued' && !d1.replyModelUnverified && !d1.modelMismatch);
    if (require('../core/coding-driver').enabled()) {
      const restored = await waitMemberTag('', 'member tag restored');
      ok('核实后显示原编号，不再挂旧提醒', restored.text === 'm1');
    }
    await wait(() => nativeTexts(lead.id).some(t => t.includes('交付 v1')), 'lead got v1', 60000);
    ok('负责人收到交付 v1');
    // A2 Hub 收工（负责人收到 60 秒后）
    await wait(async () => (await teamOf()).members[0].status === 'dismissed', 'auto release', 120000).catch(async error=>{
      const snapshot=await teamOf();
      const m=snapshot.members[0];
      const messages=snapshot.messages.map(x=>[x.from,x.to,x.state,+!!x.deliver,+!!x.notSent]).slice(-4);
      const sessions=await cdp.eval('['+JSON.stringify(lead.id)+','+JSON.stringify(m.sid)+'].map(id=>sessions.get(id)?.status)');
      throw Error('auto release '+JSON.stringify([m.status,m.state,!!m.delivered,!!m.modelMismatch,sessions,messages]));
    });
    ok('成员交付后被 Hub 收工', (await teamOf()).members[0].dismissReason === 'delivered');
    // A3 用户叫醒成员会话、它补交
    // 用户真实操作：在侧栏点开已休眠的成员会话（selectSession 会唤醒它）
    // 离队先写入账本，进程可能还在收尾；只看离队会把第一次启动误当成重开成功。
    await wait(() => cdp.eval(lateSuspend
      ? "typeof window.__deliverTeamSuspend === 'function'"
      : `sessions.get(${JSON.stringify(m1.sid)})?.status === 'dormant'`), 'actual suspend notice', 150000)
      .catch(async err => {
        const m = (await teamOf()).members[0];
        throw Error(err.message + ' pending=' + !!m.suspendPending + ' reason=' + (m.suspendError || '-'));
      });
    ok('原成员进程已实际收工');
    await wait(() => cdp.eval(`(() => {
      if ([...document.querySelectorAll('#session-list .session-item')].some(el => el.dataset.sessionId === ${JSON.stringify(m1.sid)} && el.offsetWidth)) return true;
      document.querySelector('#session-list button.sidebar-dormant-groups[aria-expanded="false"]')?.click();
      return false;
    })()`), 'released member row', 15000);
    const woke = await cdp.eval(`(async () => {
      const id = ${JSON.stringify(m1.sid)};
      const row = [...document.querySelectorAll('#session-list .session-item')].find(el => el.dataset.sessionId === id && el.offsetWidth);
      if (!row) return 'member row hidden';
      row.click();
      if (activeSessionId !== id) return 'member not selected';
      if (${left}) {
        const leadRow = [...document.querySelectorAll('#session-list .session-item')].find(el => el.dataset.sessionId === ${JSON.stringify(lead.id)} && el.offsetWidth);
        if (!leadRow) return 'leader row hidden';
        leadRow.click();
      }
      if (${lateSuspend}) window.__deliverTeamSuspend();
      return true;
    })()`, { timeoutMs: 90000 });
    evidence.resume = woke;
    ok('侧栏点开成员会话已响应', woke === true);
    const selected = () => cdp.eval(`activeSessionId === ${JSON.stringify(m1.sid)}`);
    if (left) {
      ok('切走后仍在负责人会话，成员没有自行唤醒', await cdp.eval(`activeSessionId === ${JSON.stringify(lead.id)}
        && sessions.get(${JSON.stringify(m1.sid)})?.status === 'dormant' && !_pendingDormantResumes.has(${JSON.stringify(m1.sid)})`));
      await cdp.eval(`[...document.querySelectorAll('#session-list .session-item')].find(el => el.dataset.sessionId === ${JSON.stringify(m1.sid)} && el.offsetWidth).click()`);
    }
    ok('已收工的成员保持选中，不跳回首页', await selected());
    await wait(() => launches().filter(v => v.hubSession === m1.sid).length >= 2, 'second member process');
    const runs = launches().filter(v => v.hubSession === m1.sid);
    evidence.memberLaunches = runs.length;
    ok('原会话只重新启动一次', evidence.memberLaunches === 2);
    ok('确实续接了原生对话', runs[1].resumed && runs[1].sessionId === runs[0].sessionId);
    const d2 = await command(m1.sid, ['send', '--to', 'lead', '--deliver', '--message', '交付 v2：补交结果在 b.md'], glm);
    ok('收工后补交不报「不在任何团队」，自动归队', d2.status === 'queued' && !d2.replyModelUnverified && !d2.modelMismatch && /重新归队/.test(d2.note));
    await wait(() => nativeTexts(lead.id).some(t => t.includes('交付 v2')), 'lead got v2', 60000);
    ok('负责人收到补交 v2 且只收到一份', nativeTexts(lead.id).filter(t => t.includes('交付 v2')).length === 1);
    { await cdp.eval(`selectSession(${JSON.stringify(lead.id)})`, { timeoutMs: 90000 }); await sleep(800); const s = await cdp.send('Page.captureScreenshot', { format: 'png' }); evidence.screenshot = path.join(ART, '20261208-team-596-m79-lead-after-v2.png'); fs.writeFileSync(evidence.screenshot, Buffer.from(s.data, 'base64')); }
    // B1 团队文件被占住：改动不报错，主线程不卡
    const teamFile = path.join(DATA, 'teams', `${lead.id}.json`);
    lock = holdFile(teamFile, 120); await lock.ready;
    const sampleLag = async () => {
      const lags = [], begin = Date.now();
      while (Date.now() - begin < 12000) {
        const t0 = Date.now();
        await cdp.eval('1+1');
        lags.push(Date.now() - t0);
        await sleep(250);
      }
      return lags;
    };
    // 从占用开始同步采样，避免发信本身等过 12 秒后出现 0 次采样也“通过”。
    const [r3, lags] = await Promise.all([
      command(lead.id, ['send', '--to', 'm1', '--note', '--message', '占用期间的留言 NOTE-596']),
      sampleLag()
    ]);
    ok('团队文件被占住时负责人发话照常返回', r3.status === 'queued');
    evidence.mainThreadLagMs = { max: Math.max(...lags), samples: lags.length };
    ok(`占用 12 秒内主线程往返最大 ${Math.max(...lags)}ms（<500ms，没有卡死）`, lags.length > 0 && Math.max(...lags) < 500);
    ok('占用期间磁盘上还没有新留言（确实写不进）', !fs.readFileSync(teamFile, 'utf8').includes('NOTE-596'));
    // B2 占用中关闭 Hub → rescue；解除占用后重启，团队还在
    try { await cdp.close(); } catch {}
    await gracefulQuit(hub); hub = null; cdp = null;
    const rescue = path.join(DATA, 'teams', 'rescue', `${lead.id}.json`);
    ok('关闭时快照写进 rescue', fs.existsSync(rescue) && fs.readFileSync(rescue, 'utf8').includes('NOTE-596'));
    lock.release(); await sleep(1500);
    await launch('team-596-b');
    const back = await wait(async () => { const t = await teamOf(); return t?.leadSid === lead.id && t; }, 'team after restart');
    ok('重启后团队还在', back.members.length === 1);
    await wait(() => fs.readFileSync(teamFile, 'utf8').includes('NOTE-596'), 'rescue merged to main file', 20000);
    ok('占用期间的留言已补写回正式团队文件，rescue 已删除', !fs.existsSync(rescue));
    evidence.ok = true;
  } catch (e) {
    failure = e; evidence.error = e.stack || String(e);
    if (cdp) try {fs.writeFileSync(path.join(ART,'20261227-member-failure-codex.png'),Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64'));} catch (err) {evidence.screenshotError=err.message;}
  } finally {
    lock?.release();
    try { if (cdp) await cdp.close(); } catch {}
    try { if (hub) await gracefulQuit(hub); } catch (e) { evidence.exitError = e.message; }
    fs.writeFileSync(path.join(ART, '20261208-team-596-m79-evidence.json'), JSON.stringify(evidence, null, 2));
    if (!failure) try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  }
  if (failure) { console.error(failure); process.exit(1); }
  console.log('e2e-team-596: ok');
})();
