'use strict';
// 团队页遗留缺陷实测（2026-12-07）：两台隔离 Hub（甲、乙）+ 假 CodeAgent，只监听回环，不调用任何模型。
// ① 全开分身改模型：下一问不复用旧来访会话，按新模型起新会话；
// ② 正在作答的全开会话，乙在编辑弹窗把权限改成只读点「保存」：弹窗关上的那一刻旧进程已经退出，甲收到失败、收不到旧答复；
// ③ 删分身、移除队友：返回时正在作答的旧进程已经退出；
// 外加周边路径：改只读后再问照常作答、团队页显示。
// 用法：node tests/e2e-teammates-teamfix-cdp.js [--out <截图目录>]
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mates-teamfix-'));
const ART = path.resolve(outAt > 0 ? process.argv[outAt + 1] : path.join(REPO, 'artifacts', `teammates-teamfix-${Date.now()}`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(e => e ? reject(e) : resolve(p)); }); });
async function wait(fn, label, ms = 90000, step = 250) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(step); } throw Error(`Timeout ${label}${last ? ': ' + last.message : ''}`); }
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function seed(dir, accountId, models) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId, expiresAt: Date.now() + 3600e3 } }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: models[0] }));
  writeProbed(path.join(dir, 'hub-models.json'), { models, defaultModel: models[0], source: 'test-fixture' });
}
function makeSide(name) {
  const base = path.join(ROOT, name);
  const side = { name, base, DATA: path.join(base, 'data'), WORK: path.join(base, 'work'), PERSONAL: path.join(base, 'personal'), CONTROL: path.join(base, 'control'), LOG: path.join(base, 'fixture.jsonl'), seq: 0 };
  for (const d of [side.DATA, side.WORK, side.CONTROL]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(side.WORK, '.aiwork-root'), '');
  seed(side.PERSONAL, `${name}-p-fixture`, ['GLM-5.2-WX-Auto', 'GLM-5.2-WX-Pro']);
  const nick = name === 'a' ? '队友甲' : '队友乙';
  fs.mkdirSync(path.join(side.DATA, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(side.DATA, 'profile', 'profile.json'), JSON.stringify({ v: 1, nickname: nick, identity: { name: nick, workId: '', email: '', dept: '', uid: '', from: 'manual', triedAt: Date.now(), at: Date.now() } }));
  fs.writeFileSync(path.join(base, 'gitconfig'), '');
  return side;
}
async function launch(side) {
  side.crewPort = side.crewPort || await freePort();
  side.hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: side.DATA, port: await freePort(), windowMode: 'hidden', label: 'teamfix-' + side.name, extraEnv: {
    HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CODEAGENT_POOL_FAKE_HELP_SETTINGS: '1', CODEAGENT_POOL_FAKE_WRITE_PROJECT_SETTINGS: '1', AI_HUB_WORKSPACE_ROOT: side.WORK,
    AI_HUB_CODEAGENT_COMMAND: path.join(REPO, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'),
    AI_HUB_CODEAGENT_CONFIG_DIR: side.PERSONAL, CODEAGENT_POOL_FAKE_LOG: side.LOG, CODEAGENT_TEAM_FAKE_CONTROL_DIR: side.CONTROL,
    // 只让乙的来访会话能「挂着不答完」：甲收到的状态通知里带着原文，甲也开的话它自己的会话会被挂住。
    ...(side.name === 'b' ? { CODEAGENT_TEAM_STOP_FIXTURE: '1' } : {}),
    AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(side.base, 'empty-scan'), CLAUDE_CONFIG_DIR: path.join(side.base, 'claude'), CODEX_HOME: path.join(side.base, 'codex'),
    GIT_CONFIG_GLOBAL: path.join(side.base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    AI_HUB_CREW_PORT: String(side.crewPort), AI_HUB_CREW_HTTP_HOST: '127.0.0.1', AI_HUB_CREW_NO_MODEL: '1',
  } });
  side.cdp = await connectFirstPage(side.hub, t => /index\.html/.test(t.url));
  await wait(() => side.cdp.eval('typeof selectSession === "function"'), 'renderer ready ' + side.name);
  side.invoke = (channel, args) => side.cdp.eval(`require('electron').ipcRenderer.invoke(${JSON.stringify(channel)},${JSON.stringify(args || {})})`);
  side.launches = () => fs.existsSync(side.LOG) ? fs.readFileSync(side.LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(v => v.configDir) : [];
  side.received = (sid, needle) => side.launches().filter(v => v.hubSession === sid).some(v => {
    const file = path.join(v.configDir, 'projects', v.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${v.sessionId}.jsonl`);
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
      .some(r => r.type === 'user' && String(JSON.stringify(r.message?.content || '')).includes(needle));
  });
  side.hubCmd = async (sid, args) => {
    await wait(() => fs.existsSync(path.join(side.CONTROL, `${sid}.ready`)), 'fixture ready ' + sid);
    const id = ++side.seq, file = path.join(side.CONTROL, `${sid}.request`), result = path.join(side.CONTROL, `${sid}.${id}.response`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ id, script: 'hub', args })); fs.renameSync(file + '.tmp', file);
    await wait(() => fs.existsSync(result), `hub ${args.join(' ')}`, 240000);
    const r = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.equal(r.code, 0, r.err || r.error); return JSON.parse(r.out);
  };
  return side;
}
async function click(side, selector, label) {
  const box = await wait(() => side.cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`), 'find ' + (label || selector), 30000);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await side.cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}
async function shot(side, file) {
  await side.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const r = await side.cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ART, file), Buffer.from(r.data, 'base64'));
}
async function openTeamPage(side) {
  await wait(async () => {
    const open = await side.cdp.eval(`(() => { const p = document.getElementById('teammates-page'); return !!p && !p.hidden && !!document.querySelector('#teammates-page .tmx-avcard'); })()`);
    if (open) return true;
    await click(side, '#btn-teammates', '团队入口'); await sleep(1200); return false;
  }, 'team page ' + side.name);
}

let passed = false;
async function run() {
  fs.mkdirSync(ART, { recursive: true });
  const checks = [];
  passed = false;
  const ok = (label, condition = true) => { assert(condition, label); checks.push(label); console.log('PASS ' + label); };
  const A = makeSide('a'), B = makeSide('b');
  const accA = pool.addAccount(A.DATA, { note: '队友夹具' });
  seed(pool.accountDir(A.DATA, accA), 'a-fixture', ['GLM-5.2-WX-Auto']);
  try {
    await launch(A); await launch(B);
    await A.invoke('profile:set-nickname', { name: '队友甲' }); await B.invoke('profile:set-nickname', { name: '队友乙' });
    for (const s of [A, B]) await openTeamPage(s);
    const inv = await A.invoke('teammates:invite-create');
    const joined = await B.invoke('teammates:join', { text: inv.line });
    ok('甲邀请、乙加入成为队友', joined.ok);
    // 乙把默认分身设成全开 CodeAgent，模型 GLM-5.2-WX-Auto
    const snapB = await B.invoke('teammates:snapshot');
    const av = snapB.me.avatars[0];
    const saved = await B.invoke('teammates:avatar-save', { id: av.id, name: av.name, desc: av.desc, cwd: av.cwd, kind: 'codeagent', access: 'full', opts: { model: 'GLM-5.2-WX-Auto' } });
    ok('乙把默认分身改成全开、模型 GLM-5.2-WX-Auto', saved.ok && saved.avatar.access === 'full');
    const sessA = await A.invoke('create-session', { kind: 'codeagent', opts: { cwd: A.WORK, title: '甲的发问会话', codeagentAccount: 'pool', codeagentPoolPick: accA } });
    const mates = await wait(async () => { const r = await A.hubCmd(sessA.id, ['mates']); return r.mates.length && r.mates[0].online && r.mates[0].avatars.length ? r : null; }, 'mates online', 120000);
    const bId = mates.mates[0].id;
    // 防成环：队友回复或状态通知写进甲的会话后，那一回合结束前不能再发问（loop-guard）。等那一回合过去再问，与真人操作一致。
    const ask = async (args, label) => { let r; await wait(async () => { r = await A.hubCmd(sessA.id, ['mate', 'ask', '--to', bId, ...args]); return r.error !== 'loop-guard'; }, 'ask ' + label, 90000, 2000); return r; };
    const visitorOf = needle => wait(() => B.launches().find(v => B.received(v.hubSession, needle)), 'B visitor ' + needle, 120000);
    const modelArg = v => { const i = (v.args || []).indexOf('--model'); return i >= 0 ? v.args[i + 1] : ''; };
    const settingsModel = v => { const i = (v.args || []).indexOf('--settings'); try { return i >= 0 ? JSON.parse(fs.readFileSync(v.args[i + 1], 'utf8').replace(/^﻿/, '')).model || '' : ''; } catch { return ''; } };

    // ① 全开改模型 → 不复用旧会话
    await ask(['--text', 'e2e-fp-第一问'], 'q');
    const v1 = await visitorOf('e2e-fp-第一问');
    await wait(() => A.received(sessA.id, '【队友回复】'), 'A got reply 1', 120000);
    ok('全开分身第一问：乙起来访会话作答，回复送回甲（启动模型 ' + (modelArg(v1) || settingsModel(v1) || '未显式') + '）', true);
    const saved2 = await B.invoke('teammates:avatar-save', { id: av.id, name: av.name, desc: av.desc, cwd: av.cwd, kind: 'codeagent', access: 'full', opts: { model: 'GLM-5.2-WX-Pro' } });
    ok('乙只改了全开分身的模型（GLM-5.2-WX-Pro），其余不变', saved2.ok);
    await ask(['--text', 'e2e-fp-第二问'], 'q');
    const v2 = await visitorOf('e2e-fp-第二问');
    ok('改模型后第二问起了新的来访会话，没有复用旧会话（' + String(v1.hubSession).slice(0, 8) + ' → ' + String(v2.hubSession).slice(0, 8) + '）', v2.hubSession !== v1.hubSession);
    // CodeAgent 的模型不在命令行参数里：Hub 起会话时把「请求的模型」记进启动日志（logs/codeagent-model.log 的 launch 行），按会话对照。
    const launchReq = sid => { try { return fs.readFileSync(path.join(B.DATA, 'logs', 'codeagent-model.log'), 'utf8').split(/\r?\n/).filter(l => / event=launch /.test(l) && l.includes(' session=' + String(sid).slice(0, 8) + ' ')).map(l => (l.match(/ requested=(\S+)/) || [])[1] || ''); } catch { return []; } };
    const r1 = launchReq(v1.hubSession), r2 = launchReq(v2.hubSession);
    fs.writeFileSync(path.join(ART, '20261207-teamfix-launch-models-m67.txt'), ['v1 ' + v1.hubSession + ' requested=' + r1.join(','), 'v2 ' + v2.hubSession + ' requested=' + r2.join(','), ''].join('\n'));
    ok('新来访会话按新模型请求启动（旧会话请求 ' + r1.join(',') + '；新会话请求 ' + r2.join(',') + '）', r1.includes('GLM-5.2-WX-Auto') && r2.length > 0 && r2.every(x => x === 'GLM-5.2-WX-Pro'));
    await wait(() => A.received(sessA.id, 'e2e-fp-第二问'), 'A reply 2', 120000).catch(() => null);

    // ② 正在作答时在界面上把全开改成只读
    await ask(['--text', 'STOP_FIXTURE_HOLD e2e-降级-正在作答'], 'q');
    const vh = await visitorOf('e2e-降级-正在作答');
    await wait(() => fs.existsSync(path.join(B.CONTROL, `${vh.hubSession}.held`)), 'visitor holding', 60000);
    const holdPid = B.launches().filter(v => v.hubSession === vh.hubSession && v.pid).pop()?.pid;
    ok('乙的全开来访会话正在作答（假 CLI 进程 ' + holdPid + ' 挂着不答完）', !!holdPid && pidAlive(holdPid));
    await openTeamPage(B);
    const selfB = (await B.invoke('teammates:snapshot')).me.id;
    await click(B, `[data-act="me"][data-person="${selfB}"]`, '我的分身');
    await click(B, `[data-act="av-edit"][data-id="${av.id}"]`, '编辑分身');
    await wait(() => B.cdp.eval(`!!document.querySelector('[data-slot="av-access"]')`), 'avatar modal');
    await B.cdp.eval(`(() => { const s = document.querySelector('[data-slot="av-access"]'); s.value = 'readonly'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(() => B.cdp.eval(`document.querySelector('[data-slot="av-model"]')?.disabled === true`), 'readonly rendered');
    await shot(B, '20261207-团队页-m67-全开改只读-保存前-1440.png');
    const t0 = Date.now();
    await click(B, '[data-act="av-save"]', '保存');
    const sawBusy = await wait(() => B.cdp.eval(`(() => { const b = document.querySelector('[data-act="av-save"]'); return !b || b.textContent.includes('保存中') ? (b ? 'busy' : 'closed') : null; })()`), 'save feedback', 5000, 20);
    let aliveAtClose = null;
    await wait(async () => { const open = await B.cdp.eval(`!!document.querySelector('[data-slot="av-access"]')`); if (!open) aliveAtClose = pidAlive(holdPid); return !open; }, 'modal closed', 15000, 30);
    const took = Date.now() - t0;
    ok('点「保存」后按钮立即有反馈（' + sawBusy + '）', !!sawBusy);
    ok('弹窗关上的那一刻，旧全开进程已经退出（耗时 ' + took + ' ms，进程仍在=' + aliveAtClose + '）', aliveAtClose === false);
    await shot(B, '20261207-团队页-m67-全开改只读-保存后-1440.png');
    const outOnA = async needle => (await A.invoke('teammates:snapshot')) && (await A.hubCmd(sessA.id, ['mate', 'status'])).records.find(r => r.text.includes(needle));
    const failed = await wait(async () => { const r = await outOnA('e2e-降级-正在作答'); return r && r.state === 'failed' ? r : null; }, 'A sees failed', 60000, 1000);
    ok('甲那边这一问变成失败并写明原因（' + failed.reason + '），没有旧答复', /只读/.test(failed.reason) && !failed.reply);
    // 周边：改成只读后再问照常作答
    await ask(['--text', 'e2e-只读后再问'], 'q');
    const vr = await visitorOf('e2e-只读后再问');
    ok('改只读后再问：起了新的只读来访会话', vr.hubSession !== vh.hubSession);
    await wait(async () => { const r = await outOnA('e2e-只读后再问'); return r && r.reply ? r : null; }, 'A got readonly reply', 120000, 1000);
    ok('只读分身的答复照常送回甲', true);

    // ③ 删分身：正在作答时删掉
    const av2 = (await B.invoke('teammates:avatar-save', { name: '待删分身', desc: '删除实测', kind: 'codeagent', access: 'readonly' })).avatar;
    await wait(async () => { const r = await A.hubCmd(sessA.id, ['mates']); return r.mates[0].avatars.some(x => x.id === av2.id); }, 'A sees av2', 60000, 1000);
    await ask(['--avatar', av2.id, '--text', 'STOP_FIXTURE_HOLD e2e-删分身-正在作答'], 'q');
    const vd = await visitorOf('e2e-删分身-正在作答');
    await wait(() => fs.existsSync(path.join(B.CONTROL, `${vd.hubSession}.held`)), 'av2 holding', 60000);
    const delPid = B.launches().filter(v => v.hubSession === vd.hubSession && v.pid).pop()?.pid;
    await click(B, `[data-act="av-del"][data-id="${av2.id}"]`, '删除分身');
    await click(B, '[data-act="av-del-go"]', '确认删除');
    let delAlive = null;
    // 以界面弹出「已删除分身」为准（删除请求返回后才弹）；卡片可能更早因后台推送刷新而消失，那时撤销已生效、进程正在结束。
    await wait(async () => { const done = await B.cdp.eval(`document.body.innerText.includes('已删除分身')`); if (done) delAlive = pidAlive(delPid); return done; }, 'av2 deleted', 15000, 30);
    ok('删分身：界面提示「已删除分身」时，正在作答的旧进程已经退出（仍在=' + delAlive + '）', delAlive === false);
    const delRec = await wait(async () => { const r = await outOnA('e2e-删分身-正在作答'); return r && r.state === 'failed' ? r : null; }, 'A sees del failed', 60000, 1000);
    ok('甲收到「删除了这个分身」的失败（' + delRec.reason + '）', /删除/.test(delRec.reason) && !delRec.reply);
    await shot(B, '20261207-团队页-m67-删分身后-1440.png');

    // ③b 移除队友：正在作答时移除
    await ask(['--text', 'STOP_FIXTURE_HOLD e2e-移除-正在作答'], 'q');
    const vm = await visitorOf('e2e-移除-正在作答');
    await wait(() => fs.existsSync(path.join(B.CONTROL, `${vm.hubSession}.held`)), 'remove holding', 60000);
    const rmPid = B.launches().filter(v => v.hubSession === vm.hubSession && v.pid).pop()?.pid;
    const aId = (await B.invoke('teammates:snapshot')).mates[0].id;
    const t1 = Date.now();
    const rm = await B.invoke('teammates:remove', { id: aId });
    const rmAlive = pidAlive(rmPid);
    ok('移除队友：返回时正在作答的旧进程已经退出（耗时 ' + (Date.now() - t1) + ' ms，仍在=' + rmAlive + '）', rm.ok && rmAlive === false);
    const after = await ask(['--text', 'e2e-移除后再问'], 'q');
    ok('移除后甲再问：对方已不认你', after.state === 'not-mate');
    await openTeamPage(A);
    await shot(A, '20261207-团队页-m67-甲-队友乙-1440.png');
    fs.writeFileSync(path.join(ART, '20261207-teammates-teamfix-e2e-m67.json'), JSON.stringify({ ok: true, checks }, null, 2));
    passed = true;
    console.log(JSON.stringify({ ok: true, checks: checks.length, artifacts: ART }));
  } catch (error) {
    for (const s of [A, B]) try { fs.writeFileSync(path.join(ART, `20261207-teamfix-hub-log-${s.name}-m67.txt`), (s.hub?.log?.() || []).join('\n')); } catch {}
    for (const s of [A, B]) try { const r = await s.cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(ART, `20261207-teamfix-fail-${s.name}-m67.png`), Buffer.from(r.data, 'base64')); } catch {}
    throw error;
  } finally {
    for (const s of [A, B]) { try { s.cdp?.close?.(); } catch {} if (s.hub) await gracefulQuit(s.hub).catch(() => {}); }
    if (passed && !process.env.TEAMFIX_KEEP) { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} } else console.log('KEEP ' + ROOT);
  }
}
run().catch(error => { console.error(error); fs.mkdirSync(ART, { recursive: true }); fs.writeFileSync(path.join(ART, '20261207-teammates-teamfix-e2e-m67.json'), JSON.stringify({ ok: false, error: String(error.stack || error) }, null, 2)); process.exit(1); });
