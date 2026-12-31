'use strict';
// 自动导出调度：只在闲置、没锁屏时动；用户回来就停在当前这一位；换号、关助理立即终止；导出的文件按已知会话补档。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { WelinkArchive } = require('../core/company-assistant/archive');
const { BadgeStudio } = require('../core/company-assistant/annual-badges-studio');
const { ExportRunner } = require('../core/company-assistant/welink-export-runner');

const free = async () => '';
const until = async ok => { for (let i = 0; i < 300 && !ok(); i++) await new Promise(res => setTimeout(res, 10)); assert.ok(ok()); };
const ZONE = 8 * 3600000, bj = (mo, d, h = 9, mi = 0, s = 0) => Date.UTC(2026, mo - 1, d, h, mi, s) - ZONE;
const stamp = at => { const d = new Date(at + ZONE), p = n => String(n).padStart(2, '0'); return `2026-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`; };
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = bj(12, 23, 12);
  const settings = { ignoreKeywords: [], ignoreConversations: [{ id: 'u900' }] };
  const auth = { state: 'online', login: { ok: true, uid: 'u100' }, lastOkAt: now };
  const service = { dir, defaultDir: dir, settings: () => settings, auth: { status: () => auth }, now: () => now };
  const archive = service.archive = new WelinkArchive(service);
  const idx = archive.loadIndex('u100');
  const add = (id, name, count, oldestAt) => { idx.convs[id] = { name, group: false, count, backfill: 'done', oldestAt }; idx.names[id] = name; archive.append('u100', { id }, [{ id: String(count), at: oldestAt, a: id, t: 'x', ct: 'TEXT_MSG' }, { id: String(count + 1), at: oldestAt + 1000, a: 'u100', t: 'y', ct: 'TEXT_MSG' }]); };
  archive.syncOne = async () => ({ ok: true, fresh: true });
  add('u200', '星星', 900, bj(8, 4)); add('u300', '月亮', 300, bj(8, 10)); add('u400', '太阳', 50, bj(1, 1, 8));
  add('u900', '不看的人', 2000, bj(8, 4));
  idx.convs.g1 = { name: '项目群', group: true, count: 5000, oldestAt: bj(8, 4) };
  archive.saveIndex('u100', idx);
  const studio = new BadgeStudio({ service, dataDir: dir, now: () => now, emit: () => {}, documents: () => path.join(dir, 'docs') });
  studio.emit = () => {};
  return { dir, service, archive, auth, studio, now };
}
const exportOf = (dir, name, peer) => {
  const p = path.join(dir, 'docs', 'HistoryRecord', name + '.txt'); fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${name}(${peer})\t${stamp(bj(1, 2))}\r\n一月\r\n\r\n我(u100)\t${stamp(bj(1, 2, 9, 1))}\r\n回\r\n`);
  const st = fs.statSync(p); return { path: p, name: name + '.txt', size: st.size, mtimeMs: st.mtimeMs };
};

// 用显式 tick 代替调度定时器，失败时可以准确数出原本会打开哪些聊天。
function batch(t, run, opts = {}) {
  const x = setup(t), calls = [], waits = [];
  const r = new ExportRunner({ studio: x.studio, drive: (c, o) => { calls.push(c.id); return run(c, o, x); },
    idle: () => ({ seconds: 0, locked: false }), occupied: free });
  r.schedule = ms => waits.push(ms);
  r.start({ visible: true, ...opts });
  t.after(() => r.close());
  return { r, calls, waits, ...x };
}

test('自动补齐：有档案时签名失效仍按名单直达，导出前后不访问消息服务', async t => {
  const x = down(t), seen = []; let checks = 0;
  x.studio.service.auth.check = async () => { checks++; };
  const r = new ExportRunner({ studio: x.studio, occupied: free, now: () => x.now,
    drive: c => { seen.push([c.id, c.link]); return { ok: true, by: 'link', file: exportOf(x.dir, c.name, c.id) }; } });
  r.schedule = () => {}; t.after(() => r.close());
  r.start({ visible: true });
  for (let i = 0; i < 3; i++) await r.tick();
  assert.deepEqual(seen, [['u200', true], ['u300', true]]);
  assert.equal(checks, 0); assert.equal(r.state().done, 2);
});

test('自动补齐：归并唯一同名数字号，不重复加总条数，保留仅在导入中的人', t => {
  const { r, archive } = batch(t, () => {});
  const idx = archive.loadIndex('u100');
  idx.convs.z00123456 = { name: '木星', group: false, count: 600 };
  archive.saveIndex('u100', idx);
  const im = archive.imports(), extra = im.loadIndex('u100');
  extra.convs = { '00123456': { name: '木星', group: false, rows: 700 },
    z00233456: { name: '金星', group: false, rows: 800 }, u900: { name: '忽略', group: false, rows: 3000 },
    u100: { name: '我', group: false, rows: 3000 }, g4: { name: '群', group: true, rows: 3000 } };
  im.saveIndex('u100', extra);
  assert.deepEqual(r.targets('u100').map(c => c.id), ['u200', 'z00233456', 'z00123456', 'u300']);
});

test('自动补齐：导入和档案部分重叠，只增加未重复的消息', t => {
  const { r, archive } = batch(t, () => {});
  const store = archive.imports(), idx = store.loadIndex('u100');
  idx.convs.u300 = { name: '月亮', group: false, rows: 2 };
  store.append('u100', 'u300', [{ id: 'old', a: 'u300', at: bj(8, 10), t: 'x' },
    { id: 'extra', a: 'u300', at: bj(4, 1), t: '早上好' }]);
  store.saveIndex('u100', idx);
  assert.equal(r.targets('u100').find(c => c.id === 'u300').count, 301);
});

test('自动补齐：五分钟内只看本机，过期轻查一次，写入前退出或关闭助理立即停', async t => {
  for (const change of ['gone', 'closed', 'switched']) {
    const checks = []; let writes = 0;
    const { r, studio, service, auth, now } = batch(t, c => {
      if (c.id === 'u300') {
        if (change === 'gone') studio.gone = () => true;
        if (change === 'closed') service.paused = true;
        if (change === 'switched') auth.login.uid = 'u999';
      }
      return { ok: true, file: {} };
    });
    studio.importFiles = async () => { writes++; return { ok: true }; };
    service.auth.check = async opts => checks.push(opts);
    r.now = () => now + 300000;
    await r.tick(); assert.deepEqual(checks, []);
    r.now = () => now + 300001;
    await r.tick(); assert.deepEqual(checks, [{ force: false, refresh: false }]);
    assert.equal(writes, 1); assert.equal(r.state().state, 'stopped');
  }
});

test('自动补齐：第 4 位找不到滚动条，跳过后继续第 5 位，首扫不完整则停止', async t => {
  const { r, calls } = batch(t, c => ({ ok: false, stop: true, step: 'find', reason: c.id === 'u702' ? 'no-scrollbar' : 'moved' }),
    { add: [1, 2, 3].map(i => ({ account: 'u70' + i, name: '示例' + i })) });
  for (let i = 0; i < 6; i++) await r.tick();
  assert.deepEqual(calls, ['u200', 'u300', 'u701', 'u702', 'u703']);
  assert.equal(r.state().state, 'done'); assert.equal(r.state().failed, 5);
  r.start({ visible: true, byList: true }); r.drive = () => ({ ok: false, step: 'find', reason: 'no-scrollbar' });
  await r.tick(); assert.equal(r.state().state, 'stopped'); assert.match(r.state().why, /列表|滚动条/);
});

test('自动补齐：完整员工号与外协号直达，短号和不可信号码走列表，未核实不进入导入', async t => {
  const people = ['00123456', 'wx0123456', '', '00999999'].map((rawId, i) => ({
    digits: ['123456', 'wx123456', '123457', '123458'][i], name: '示例' + i, rawId, at: i }));
  const imported = [], opened = [];
  const { r, studio } = batch(t, (c, o) => {
    if (o.list) return { ok: true, people };
    opened.push([c.id, !!c.link]);
    return { ok: true, by: c.link ? 'link' : 'id', verified: c.name !== '示例2', file: {} };
  }, { byList: true });
  studio.importFiles = async (_, o) => { imported.push(o.target); return { ok: true }; };
  for (let i = 0; i < 6; i++) await r.tick();
  assert.deepEqual(opened, [['00123456', true], ['wx0123456', true], ['123457', false], ['123458', false]]);
  assert.deepEqual(imported.map(c => [c.id, c.fromList]), [['123456', true], ['wx123456', true], ['123458', true]]);
  assert.equal(r.state().done, 3);
});

test('自动补齐：同一轮每人只核一次归档范围，可见模式间隔 60ms，后台仍等 4 秒', async t => {
  for (const visible of [true, false]) {
    const { r, waits, calls, studio } = batch(t, () => ({ ok: true, file: {} }), { visible });
    r.idle = () => ({ seconds: 500, locked: false });
    studio.importFiles = async () => ({ ok: true });
    let checks = 0;
    const allowed = r.allowed.bind(r);
    r.allowed = (...args) => { checks++; return allowed(...args); };
    await r.tick();
    assert.equal(calls.length, 1);
    assert.equal(checks, 1);
    assert.equal(waits.at(-1), visible ? 60 : 4000);
  }
});

test('自动补齐：不同两位连续结构错误即停，保留失败及未做的，去掉成功的', async t => {
  const { r, studio } = batch(t, c => c.id === 'u300' ? { ok: true, file: {} } : { ok: false, reason: 'no-icon' },
    { add: [1, 2, 3].map(i => ({ account: 'u70' + i, name: '示例' + i })) });
  studio.importFiles = async () => ({ ok: true });
  for (let i = 0; i < 6; i++) await r.tick();
  const s = r.state();
  assert.deepEqual([s.mode, s.state, s.needRelay, s.done], ['auto', 'stopped', false, 1]);
  assert.equal(s.why, '这台电脑的 WeLink 界面暂未自动识别，已停下，可先看已补好的报告或手动导出 TXT 导入');
  assert.deepEqual(s.remaining.map(c => c.id), ['u200', 'u701', 'u702', 'u703']);
});

test('跨环境：持续打字原地静默等 2 秒，不扣次数，能暂停或停止', async t => {
  const { r, calls, waits } = batch(t, () => ({ ok: false, reason: 'typing' }));
  for (let i = 0; i < 4; i++) {
    await r.tick();
    assert.equal(r.state().state, 'waiting'); assert.match(r.state().why, /等你停笔/);
    assert.equal(waits.at(-1), 2000); assert.equal(r.state().failed, 0);
  }
  r.pause(); await r.tick(); assert.equal(r.state().state, 'paused');
  r.resume(); await r.tick(); r.stop(); await r.tick();
  assert.deepEqual(calls, Array(5).fill('u200'));
});

for (const reason of ['no-icon', 'no-advanced', 'no-export-icon', 'no-export-dialog', 'no-ocr', 'en-ui']) {
  test('跨环境：连续两人识别失败停止，系统故障立即停 ' + reason, async t => {
    const { r, calls } = batch(t, () => ({ ok: false, reason, step: 'history', env: { wlVer: '7.39.20', u: 2.5 } }));
    for (let i = 0; i < 5; i++) await r.tick();
    const hard = ['no-ocr', 'en-ui'].includes(reason);
    assert.deepEqual(calls, hard ? ['u200'] : ['u200', 'u300']);
    assert.equal(r.state().state, 'stopped');
    assert.equal(r.state().needRelay, false);
    if (!hard) { assert.match(r.state().why, /已停下.*手动导出 TXT 导入/); return; }
    assert.ok(r.state().why.includes(reason)); assert.match(r.state().why, /手动|自己导出/);
    if (reason === 'en-ui') assert.match(r.state().why, /简体中文/);
    assert.deepEqual(r.state().remaining.map(c => c.id), ['u200', 'u300']);
  });
}

test('跨环境：五位都在原有窗口新增标签，整批完成后汇总', async t => {
  const { r, calls } = batch(t, (c, o, x) => ({ ok: true, by: 'link', folder: 'mixed', file: exportOf(x.dir, c.name, c.id) }),
    { add: [1, 2, 3].map(i => ({ account: 'u71' + i, name: '示例' + i })) });
  r.studio.importFiles = async () => ({ ok: true, added: 2 });
  for (let i = 0; i < 6; i++) await r.tick();
  assert.equal(calls.length, 5); assert.equal(r.state().done, 5); assert.equal(r.state().state, 'done');
  assert.match(require('../core/company-assistant/welink-export-view').exportView(r.state()).why, /5.*标签/);
});

test('第三方遮挡时停在原位，保留出错步骤与原因', async t => {
  const { r, calls } = batch(t, () => ({ ok: false, stop: true, covered: 1, reason: 'no-icon', step: 'history' }));
  await r.tick(); await r.tick(); assert.equal(calls.length, 1);
  assert.equal(r.state().state, 'paused'); assert.match(r.state().why, /挡住.*history\/no-icon/);
});

test('名单被截断时只提示未读完，不把部分名单交给下一步', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const { dir } = setup(t);
  const r = await drive({}, { list: true, workDir: dir, since: 0, spawnImpl: () => {
    const p = pipeChild();
    queueMicrotask(() => {
      p.stdout.emit('data', 'WLDRV={"ok":true,"incomplete":true,"step":"list"}\n');
      p.emit('close', 0);
    });
    return p;
  } });
  assert.deepEqual([r.ok, r.incomplete, r.reason, r.people], [false, true, 'no-scrollbar', undefined]);
  assert.match(r.why, /完整/);
});

test('策略禁止执行时，日志仅记录退出码与类别，提示不带系统原文', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const { dir } = setup(t), log = path.join(dir, 'diag.jsonl');
  const r = await drive({}, { workDir: dir, log, since: 0, spawnImpl: () => {
    const p = pipeChild();
    queueMicrotask(() => { p.stderr.emit('data', 'PSSecurityException D:\\不应回传'); p.emit('close', 1); });
    return p;
  } });
  const row = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.deepEqual([row.exitCode, row.category, r.noReplay], [1, 'policy', true]);
  assert.match(r.why, /系统策略/); assert.doesNotMatch(JSON.stringify({ row, r }), /不应回传|PSSecurityException/);
});

function pipeChild() {
  const { EventEmitter } = require('node:events');
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), kill: () => false });
}

test('跨环境：发单后管道断开，全批只投递一次，不回退单次也不由外层重放', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const jobs = [], results = [];
  const { r, calls } = batch(t, async (c, o, x) => {
    const result = await drive(c, { ...o, workDir: x.dir, spawnImpl: () => {
      const p = pipeChild(); p.stdin.writable = true;
      p.stdin.write = s => { jobs.push(JSON.parse(s).Id); p.emit('exit', 1); p.emit('close', 1); };
      queueMicrotask(() => p.stdout.emit('data', 'WLREADY\n')); return p;
    } });
    results.push(result); return result;
  });
  for (let i = 0; i < 6; i++) await r.tick();
  assert.deepEqual(jobs, ['u200']); assert.equal(calls.length, 1);
  assert.ok(results[0].noReplay || results[0].ambiguous);
  assert.equal(r.state().state, 'stopped'); assert.match(r.state().why, /确认|未知/);
});

test('跨环境：停止后强退失败，迟到的结果不清 stop，未退出前不能重开', async t => {
  const { drive, sweep } = require('../core/company-assistant/welink-export-driver');
  const p = pipeChild(); let stop, spawned = 0;
  const { r, dir } = batch(t, (c, o, x) => drive(c, { ...o, workDir: x.dir, killMs: 1, spawnImpl: (_, args) => {
    spawned++; stop = path.join(args[args.indexOf('-Out') + 1], 'stop'); return p;
  } }), { limit: 1 });
  const first = r.tick(); await until(() => stop);
  try {
    r.stop(); await new Promise(resolve => setTimeout(resolve, 1100));
    p.stdout.emit('data', 'WLDRV={"ok":false,"reason":"aborted"}\n'); sweep(dir);
    assert.ok(fs.existsSync(stop)); assert.equal(r.state().state, 'stopping');
    assert.match(r.start({ visible: true, limit: 1 }).why, /正在停止/);
    r.resume(); await r.tick(); assert.equal(spawned, 1);
  } finally { p.emit('close', 1); await first; }
  assert.equal(r.state().state, 'stopped'); assert.ok(!fs.existsSync(stop));
});

test('两位之间停止时，等可复用的空闲进程退出再允许开始', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const p = pipeChild(); p.stdin.writable = true; p.stdin.end = () => {};
  p.stdin.write = line => {
    const job = JSON.parse(line);
    assert.ok(job.OwnPids.split(',').includes(String(process.pid)));
    fs.writeFileSync(path.join(job.Out, 'example.txt'), 'example');
    p.stdout.emit('data', 'WLDRV={"ok":true,"by":"link","scale":1.5,"warmKey":"11:1200:900:120"}\n');
  };
  const { r, calls } = batch(t, (c, o, x) => drive(c, { ...o, workDir: x.dir, spawnImpl: () => {
    queueMicrotask(() => p.stdout.emit('data', 'WLREADY\n')); return p;
  } }));
  r.studio.importFiles = async () => ({ ok: true, added: 1 });
  await r.tick();
  assert.equal(r.job.warmKey, '11:1200:900:120');
  r.stop(); r.start({ visible: true }); await r.tick(); assert.equal(calls.length, 1);
  assert.equal(r.state().state, 'stopping'); p.emit('exit', 0);
  await until(() => r.state().state === 'stopped');
});

test('跨环境：环境日志只记首帧和失败变化，正文、姓名、路径与工号片段不外泄', async t => {
  const { drive } = require('../core/company-assistant/welink-export-driver');
  const { dir } = setup(t), log = path.join(dir, 'diag.jsonl'), diagnostics = {};
  const privateText = '虚构群名 z00918762 D:\\私有地址\\聊天内容';
  const rows = [];
  for (const u of [1.5, 1.5, 2.5]) {
    const r = await drive({ name: '示例', id: 'z00918762' }, { since: 0, workDir: dir, log, diagnostics,
      visible: true, warmScale: 1.5, warmKey: '11:1200:900:120', spawnImpl: (_, args) => {
        rows.push(args);
        const p = pipeChild();
        queueMicrotask(() => {
          p.stderr.emit('data', privateText);
          p.stdout.emit('data', 'WLDRV=' + JSON.stringify({ ok: false, reason: 'no-icon', step: 'history', detail: privateText, by: privateText,
            folder: privateText, trace: 'link=lost918 end=345', env: { u, wlVer: '7.39.20', dpiMain: 120, unknown: privateText, ocrLang: privateText } }) + '\n');
          p.emit('close', 0);
        }); return p;
      } });
    assert.doesNotMatch(JSON.stringify(r), /虚构群名|918|私有地址|聊天内容/);
  }
  const data = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.doesNotMatch(JSON.stringify(data.map(({ at, ms, ...rest }) => rest)), /虚构群名|918|私有地址|聊天内容/);
  assert.equal(data[0].env.wlVer, '7.39.20'); assert.equal(data[1].env, undefined); assert.deepEqual(data[2].env, { u: 2.5 });
  assert.ok(rows[0].includes('-OwnPids') && rows[0].includes('11:1200:900:120'));
});

test('只挑要补的私聊：聊得多的先，群、忽略名单、已到年初的不挑', t => {
  const { studio } = setup(t);
  const r = new ExportRunner({ studio, drive: async () => ({}), idle: () => ({ seconds: 999, locked: false }) });
  assert.deepEqual(r.targets('u100').map(c => c.id), ['u200', 'u300']);
});

test('闲置才动、回来就停在当前这一位、导出的文件按已知会话补进来', async t => {
  const { studio, dir, archive } = setup(t);
  let idle = { seconds: 10, locked: false }; const calls = [];
  let comeBack = true;
  const drive = async conv => { calls.push(conv.id); if (comeBack) { comeBack = false; return { ok: false, stop: true }; } return { ok: true, file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => idle, tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start();
  await new Promise(res => setTimeout(res, 40));
  assert.equal(calls.length, 0);
  assert.match(r.state().why, /离开电脑/);
  idle = { seconds: 300, locked: false };
  for (let i = 0; i < 200 && r.state().state !== 'done'; i++) await new Promise(res => setTimeout(res, 25));
  assert.equal(r.state().state, 'done');
  assert.deepEqual(calls, ['u200', 'u200', 'u300']); // 第一次被打断，接着从同一位再来
  assert.equal(r.state().done, 2);
  assert.equal(archive.imports().read('u100', 'u200').length, 2);
  assert.equal(archive.imports().read('u100', 'u300').length, 2);
});

test('锁屏说明人不在：直接开始；换号立即终止，不再导出', async t => {
  const { studio, archive } = setup(t); const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); await new Promise(q => setTimeout(q, 15)); return { ok: false, reason: 'x' }; }, idle: () => ({ seconds: 0, locked: true }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await new Promise(q => setTimeout(q, 12)); assert.deepEqual(calls, ['u200']);
  archive.owner = () => 'u777'; await new Promise(q => setTimeout(q, 60));
  assert.equal(r.state().state, 'stopped'); assert.match(r.state().why, /换了账号/); assert.equal(calls.length, 1);
});

test('同一位失败两次就跳过并记下，用户点停止后不再继续', async t => {
  const { studio } = setup(t);
  const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: 'no-button' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start();
  for (let i = 0; i < 200 && r.state().state !== 'done'; i++) await new Promise(res => setTimeout(res, 25));
  assert.deepEqual(calls, ['u200', 'u200', 'u300', 'u300']);
  assert.equal(r.state().failed, 2);
  r.start(); r.stop();
  assert.equal(r.state().state, 'stopped');
});

test('导出的内容和要导的会话对不上：一条不写、跳过这一位；连着两位都对不上才整个停下', async t => {
  const { studio, dir, archive } = setup(t);
  const calls = [];
  const drive = async conv => { calls.push(conv.id); return { ok: true, file: exportOf(dir, conv.name, 'u555') }; }; // 内容是别人的
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'stopped');
  assert.match(r.state().why, /对不上/); assert.deepEqual(calls, ['u200', 'u300']);
  for (const id of ['u200', 'u300']) assert.equal(archive.imports().read('u100', id).length, 0);
});

// ---- Codex 第 1 轮审查反例的回归（2026-12-23）----
test('审查H9：操作窗口期间换号立刻中断，驱动交回的文件不写进任何账号', async t => {
  const { studio, dir, auth, archive } = setup(t);
  let release; const gate = new Promise(r => { release = r; });
  const drive = async (conv, { signal }) => { await Promise.race([gate, new Promise(r => signal.addEventListener('abort', r))]); return { ok: true, file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await new Promise(res => setTimeout(res, 30));
  assert.equal(r.state().state, 'running');
  auth.login.uid = 'u999';
  for (let i = 0; i < 100 && r.state().state !== 'stopped'; i++) await new Promise(res => setTimeout(res, 30));
  release();
  assert.equal(r.state().state, 'stopped');
  assert.match(r.state().why, /换了账号/);
  assert.equal(archive.imports().read('u100', 'u200').length, 0);
});

test('审查M7/低3：自己消不掉的遮挡连续三次就停；驱动还不支持时第一次就停并说明', async t => {
  const { studio } = setup(t);
  const r = new ExportRunner({ studio, drive: async () => ({ ok: false, stop: true, why: '窗口被挡住' }), idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); for (let i = 0; i < 100 && r.state().state !== 'stopped'; i++) await new Promise(res => setTimeout(res, 20));
  assert.equal(r.state().state, 'stopped'); assert.match(r.state().why, /挡住/);
  const calls = [];
  const r2 = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: 'not-ready' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r2.start(); for (let i = 0; i < 100 && r2.state().state !== 'stopped'; i++) await new Promise(res => setTimeout(res, 20));
  assert.deepEqual(calls, ['u200']); assert.match(r2.state().why, /还不支持/);
});

test('审查H2/H4/H5：只认领授权之后的新文件；登录核对中不认领；中途收回授权剩下的不处理', async t => {
  const { studio, dir, archive } = setup(t);
  const old = exportOf(dir, '星星', 'u200');
  fs.utimesSync(old.path, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  studio.now = () => Date.now();
  studio.importAllow(true);
  await new Promise(res => setTimeout(res, 50));
  assert.equal(archive.imports().read('u100', 'u200').length, 0); // 授权前的旧文件不自动收
  studio.checking = Promise.resolve();
  exportOf(dir, '月亮', 'u300');
  assert.equal(studio.scanExports(), false);
  studio.checking = null;
  // 两份新文件，第一份处理完就收回授权
  const files = [exportOf(dir, '月亮', 'u300'), { ...exportOf(dir, '星星', 'u200'), mtimeMs: Date.now() }];
  const orig = studio.importCtx.bind(studio); let n = 0;
  studio.importCtx = snap => { if (n++ === 1) studio.importAllow(false); return orig(snap); };
  const out = await studio.importFiles(files, { auto: true });
  studio.importCtx = orig;
  assert.equal(archive.imports().read('u100', 'u300').length, 2);
  assert.equal(archive.imports().read('u100', 'u200').length, 0);
  assert.match(out.stopped, /停止自动认领/);
});

test('Antigravity 审查：换号后再点开始不接旧账号的任务；开始后加进忽略名单的不去点；处理过的文件不再起一批', async t => {
  const { studio, auth, dir, service } = setup(t);
  const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: 'no-button' }; }, idle: () => ({ seconds: 10, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); const first = r.job;
  auth.login.uid = 'u101'; auth.login.uid = 'u100';
  r.job.owner = 'someone-else'; // 模拟旧任务属于别的账号
  r.start();
  assert.notEqual(r.job, first);
  service.settings().ignoreConversations.push({ id: 'u200' });
  // ignoreConversations 改了，快照指纹变了，但 allowed() 用当前快照重新判断
  let idle = 999; r.idle = () => ({ seconds: idle, locked: false });
  for (let i = 0; i < 200 && r.state().state !== 'done'; i++) await new Promise(res => setTimeout(res, 20));
  assert.ok(!calls.includes('u200'));
  r.stop();
  studio.now = () => Date.now(); studio.importAllow(true);
  exportOf(dir, '月亮', 'u300');
  await studio.importFiles([exportOf(dir, '月亮', 'u300')], { auto: true });
  assert.equal(studio.scanExports(), false);
});

test('核对2：授权前 30 秒导出的文件不自动认领；上一年的导出不让调度跳过这一位', async t => {
  const { studio, dir, archive } = setup(t);
  const f = exportOf(dir, '星星', 'u200');
  const t0 = Date.now(); fs.utimesSync(f.path, new Date(t0 - 30e3), new Date(t0 - 30e3));
  studio.now = () => t0; studio.importAllow(true);
  await new Promise(res => setTimeout(res, 50));
  assert.equal(archive.imports().read('u100', 'u200').length, 0);
  // 2025 年的导出
  const p = path.join(dir, 'docs', 'HistoryRecord', '星星2025.txt');
  fs.writeFileSync(p, `星星(u200)\t2025-03-01 09:00:00\r\nold\r\n\r\n我(u100)\t2025-03-01 09:01:00\r\nold2\r\n`);
  const st = fs.statSync(p);
  await studio.importFiles([{ path: p, name: '星星.txt', size: st.size, mtimeMs: st.mtimeMs }]);
  assert.ok(archive.imports().read('u100', 'u200').length > 0);
  const r = new ExportRunner({ studio, drive: async () => ({}), idle: () => ({ seconds: 0, locked: false }) });
  assert.ok(r.targets('u100').some(c => c.id === 'u200'));
});

// ---- 让路后的重试节奏与「没碰键鼠但在用」（2026-12-23 自查）----
test('前台申请一直被拒：重试间隔翻倍拉长，不会每 4 秒起一次驱动', async t => {
  const { studio } = setup(t);
  let calls = 0;
  const r = new ExportRunner({ studio, drive: async () => { calls += 1; return { ok: false, stop: true, user: true, reason: 'front' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 40, occupied: free });
  const at = []; { const d = r.drive; r.drive = async c => { at.push(Date.now()); return d(c); }; }
  r.start(); await new Promise(res => setTimeout(res, 450)); r.stop();
  assert.ok(at[1] - at[0] >= 38 && at[2] - at[1] >= 78 && at[3] - at[2] >= 155, at.map((x, i) => x - at[i - 1 < 0 ? 0 : i - 1]).join());
  assert.ok(calls <= 5, `450 毫秒内起了 ${calls} 次`);
  assert.equal(r.job.failed.length, 0); // 让路不算这一位失败
});

test('会议软件开着或占着麦克风也不自动拦截：由用户自己决定是否暂停', async t => {
  const { studio, dir } = setup(t);
  let calledOccupied = 0;
  const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; }, occupied: async () => { calledOccupied += 1; return '会议软件开着，关掉后再继续'; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5 });
  r.start({ visible: true });
  await until(() => r.state().state === 'done');
  assert.deepEqual(calls, ['u200', 'u300']);
  assert.equal(calledOccupied, 0, '批量导出不因会议软件或麦克风状态自动停下');
});

test('核对账号的那一会儿里用户回来、或点了停止：都不起驱动', async t => {
  for (const how of ['back', 'stop']) {
    const { studio, service } = setup(t);
    let seconds = 999, calls = 0, r;
    service.auth.check = async () => { if (how === 'back') seconds = 0; else r.stop(); };
    r = new ExportRunner({ studio, drive: async () => { calls += 1; return { ok: false, reason: 'x' }; }, idle: () => ({ seconds, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5 });
    r.start(); await new Promise(res => setTimeout(res, 50));
    assert.equal(calls, 0, how); r.stop();
  }
});

test('让路等待期间换号、关助理：马上停，不等到点；闲置时长读不出来当在用；锁屏不算故障', async t => {
  const { studio, auth } = setup(t); let calls = 0;
  const r = new ExportRunner({ studio, drive: async () => { calls += 1; return { ok: false, stop: true, user: true, reason: 'front' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 600000, occupied: free });
  r.start(); await new Promise(res => setTimeout(res, 40)); assert.equal(calls, 1); assert.equal(r.state().state, 'waiting');
  auth.login.uid = 'u999'; await new Promise(res => setTimeout(res, 40)); assert.equal(r.state().state, 'stopped'); auth.login.uid = 'u100';
  for (const bad of [{ seconds: NaN, locked: false }, null, {}]) { calls = 0; const q = new ExportRunner({ studio, drive: r.drive, idle: () => bad, tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free }); q.start(); await new Promise(res => setTimeout(res, 25)); assert.equal(calls, 0); q.stop(); }
  // 用可控时钟走完四次重试，避免把机器忙时的定时器延迟当成锁屏误停。
  let now = studio.now();
  const k = new ExportRunner({ studio, now: () => now, drive: async () => { calls += 1; return { ok: false, stop: true, reason: 'locked' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 1, occupied: free });
  k.schedule = () => {};
  k.start();
  for (let i = 0; i < 4; i++) {
    await k.tick();
    assert.equal(calls, i + 1); assert.equal(k.state().state, 'waiting');
    now += 2 ** i;
  }
  k.stop();
});

test('读档案偶尔失败：过一会儿再试；一直读不出来就停下说明，不停在等待', async t => {
  const { studio } = setup(t), wait = async ok => { for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(ok()); };
  let bad = 2, calls = 0; const opts = { studio, drive: async () => { calls += 1; return { ok: false, reason: 'x' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free };
  const r = new ExportRunner(opts), allowed = r.allowed; r.allowed = function (...a) { if (bad-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return allowed.apply(this, a); };
  r.start(); await wait(() => calls > 0); r.stop();
  const q = new ExportRunner(opts); q.allowed = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  q.start(); await wait(() => q.state().state === 'stopped'); assert.match(q.state().why, /读不出来/);
});

test('有未读的先放到最后再试一次，还有未读就跳过并说明；不在最近会话里的只试一次', async t => {
  const { studio } = setup(t); const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: c.id === 'u200' ? 'unread' : 'not-in-list' }; }, idle: () => ({ seconds: 0, locked: true }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start(); await new Promise(q => setTimeout(q, 150)); const st = r.state();
  assert.equal(st.state, 'done'); assert.deepEqual(calls, ['u200', 'u300', 'u200']);
  assert.deepEqual(st.failedWhy.map(x => x.why).sort(), ['不在 WeLink 最近会话里', '有未读消息，没去点开'].sort());
});

test('只按全名认出来的，文件对不上就跳过这一位继续；按工号认的对不上才整个停下；临时文件都收走', async t => {
  const { studio, dir } = setup(t); let cleaned = 0; const calls = [];
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: true, by: c.id === 'u200' ? 'name' : 'id', file: exportOf(dir, c.name, c.id === 'u200' ? 'u555' : c.id), cleanup: () => { cleaned += 1; } }; }, idle: () => ({ seconds: 0, locked: true }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start(); await new Promise(q => setTimeout(q, 250)); const st = r.state();
  assert.deepEqual(calls, ['u200', 'u300']); assert.equal(st.state, 'done'); assert.equal(st.done, 1); assert.deepEqual(st.failedWhy, [{ why: '同名的另一位', n: 1 }]); assert.equal(cleaned, 2);
});

// ---- 后台驱动版的审查反例（2026-12-24）----
test('点「离开时自动导出」不顺带打开自动认领', async t => {
  const { studio, dir } = setup(t); if (process.platform !== 'win32') return;
  studio.exportStart(); studio.exportStop();
  assert.equal(studio.importAuth('u100'), null); exportOf(dir, '星星', 'u200'); assert.equal(studio.scanExports(), false);
});

test('登录续期短暂掉线：等连上再接着做，不停、不写；动手前和写入前都强制核一次账号', async t => {
  const { studio, dir, auth, archive } = setup(t); let checks = 0, cut = true; const calls = [];
  studio.service.auth.check = async o => { checks++; assert.equal(o.force, true); };
  const drive = async conv => { calls.push(conv.id); if (cut) { cut = false; auth.state = 'unknown'; setTimeout(() => { auth.state = 'online'; }, 60); } return { ok: true, file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done');
  assert.equal(r.state().done, 2); assert.equal(calls[0], 'u200'); assert.ok(checks >= calls.length * 2); assert.equal(archive.imports().read('u100', 'u200').length, 2);
});

test('核账号时才发现换了号：不起驱动', async t => {
  const { studio, auth } = setup(t); const calls = [];
  studio.service.auth.check = async () => { auth.login.uid = 'u999'; };
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: 'x' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'stopped'); assert.match(r.state().why, /换了账号/); assert.deepEqual(calls, []);
});

test('通讯录里还有同名的人，就只按工号认；没有同名才允许按全名认', t => {
  const { studio, archive } = setup(t), r = new ExportRunner({ studio, drive: async () => ({}), idle: () => ({ seconds: 999, locked: false }) });
  const idx = archive.loadIndex('u100'); idx.names.u777 = '星星'; archive.saveIndex('u100', idx);
  assert.deepEqual(r.targets('u100').map(c => c.uniqueName), [false, true]);
});

test('最后一位做完人正好回来：直接显示完成；失败原因照实写，读不出来不说成同名', async t => {
  const { studio, dir } = setup(t); let idle = { seconds: 999, locked: false }; const calls = [];
  const drive = async conv => { calls.push(conv.id); if (conv.id === 'u300') idle = { seconds: 0, locked: false }; return conv.id === 'u200' ? { ok: true, by: 'name', file: { path: path.join(dir, 'gone.txt'), name: 'gone.txt', size: 1, mtimeMs: 1 } } : { ok: true, file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => idle, tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done');
  assert.equal(r.state().done, 1); assert.deepEqual(r.state().failedWhy, [{ why: '文件可能还在写入或被占用，请稍后重试', n: 1 }]);
});

test('对方单方面发的（没有我的发言）：跳过这一位，后面的照做', async t => {
  const { studio, dir } = setup(t);
  const drive = async conv => { const f = exportOf(dir, conv.name, conv.id); if (conv.id === 'u200') { fs.writeFileSync(f.path, `星星(u200)\t${stamp(bj(1, 2))}\r\n通知\r\n`); f.size = fs.statSync(f.path).size; } return { ok: true, by: 'id', file: f }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done');
  assert.equal(r.state().done, 1); assert.deepEqual(r.state().failedWhy, [{ why: '里面没有你的发言', n: 1 }]);
});

test('导完那一刻用户点停止：临时文件照样删，不写入', async t => {
  const { studio, dir, archive } = setup(t); let cleaned = 0; const r = new ExportRunner({ studio, drive: async conv => { const file = exportOf(dir, conv.name, conv.id); r.stop(); return { ok: true, file, cleanup: () => { cleaned++; } }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => cleaned === 1); assert.equal(r.state().state, 'stopped'); assert.equal(archive.imports().read('u100', 'u200').length, 0);
});

test('WeLink 掉线时不起驱动；缺文字识别这类停下的原因说清楚；锁屏状态查不出来当在用', async t => {
  const { studio, auth } = setup(t); const calls = []; let st = { seconds: 999, locked: false };
  studio.ownerNow(); auth.state = 'unknown'; // 刚确认过账号的宽限期里
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, stop: true, why: '没有文字识别组件' }; }, idle: () => st, tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  auth.state = 'online'; r.start(); auth.state = 'unknown'; await new Promise(q => setTimeout(q, 40)); assert.deepEqual(calls, []); assert.match(r.state().why, /没连上/);
  st = { seconds: 0, locked: null }; auth.state = 'online'; await new Promise(q => setTimeout(q, 40)); assert.deepEqual(calls, []);
  st = { seconds: 999, locked: false }; await until(() => r.state().state === 'stopped'); assert.match(r.state().why, /文字识别/);
});

test('连着三位都因非结构性错误没成：停下，不空跑完全部', async t => {
  const { studio, archive } = setup(t), idx = archive.loadIndex('u100'); for (const n of [1, 2, 3]) { idx.convs['u50' + n] = { name: '同事' + n, group: false, count: 9, oldestAt: bj(8, 4) }; idx.names['u50' + n] = '同事' + n; } archive.saveIndex('u100', idx);
  const calls = [], r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: false, reason: 'no-button' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'stopped'); assert.equal(new Set(calls).size, 3); assert.match(r.state().why, /连着几位/);
});

// ---- 按工号直达，未读不点开（2026-12-24 真机走通）----
const speak = (archive, id, a, at) => archive.append('u100', { id }, [{ id: 'n' + id + at, at, a, t: 'z', ct: 'TEXT_MSG' }]);
test('最后一条是本人发的先做、直接按工号打开；对方发的先翻一遍列表：有红点的不点开，没有的照做', async t => {
  const { studio, dir, archive, now } = setup(t); speak(archive, 'u200', 'u200', now - 5000);
  const idx = archive.loadIndex('u100'); idx.convs.u250 = { name: '木星', group: false, count: 200, oldestAt: bj(8, 4) }; idx.names.u250 = '木星'; archive.saveIndex('u100', idx); speak(archive, 'u250', 'u250', now - 9000);
  const calls = [], drive = async (conv, o) => { if (o.who) { calls.push('scan:' + o.who.map(w => w.id)); return { ok: true, seen: [0, 1], red: [0] }; } calls.push(conv.id + (conv.link ? '+link' : '')); return { ok: true, by: 'link', file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, now: () => now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done');
  assert.deepEqual(calls, ['u300+link', 'scan:u200,u250', 'u250+link']); // 只翻一遍列表
  assert.equal(r.state().done, 2); assert.deepEqual(r.state().failedWhy, [{ why: '有未读消息，没去点开', n: 1 }]);
});

test('翻列表之后对方又发来新消息：当有未读，不点开；最新消息查不到也不点开', async t => {
  const { studio, dir, archive, now } = setup(t); speak(archive, 'u200', 'u200', now - 5000); speak(archive, 'u300', 'u300', now - 5000);
  const calls = [], drive = async (conv, o) => { if (o.who) { speak(archive, 'u200', 'u200', now + 60000); return { ok: true, seen: [0, 1], red: [] }; } calls.push(conv.id); return { ok: true, by: 'link', file: exportOf(dir, conv.name, conv.id) }; };
  archive.syncOne = async c => { if (c.id === 'u300') throw new Error('offline'); return { ok: true, fresh: true }; };
  const r = new ExportRunner({ studio, drive, now: () => now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done');
  assert.deepEqual(calls, []); assert.deepEqual(r.state().failedWhy.map(f => f.why).sort(), ['有未读消息，没去点开', '没能核对有没有未读，没去点开'].sort());
});

test('列表里没看到的人不打开（只认亲眼看到的），也不反复重翻', async t => {
  const { studio, archive, dir, now } = setup(t); speak(archive, 'u200', 'u200', now - 5000); speak(archive, 'u300', 'u300', now - 5000);
  const calls = [], drive = async (conv, o) => { calls.push(o.who ? 'scan' : conv.id); return o.who ? { ok: true, seen: [1], red: [] } : { ok: true, by: 'link', file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, now: () => now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done'); assert.deepEqual(calls, ['scan', 'u300']);
  assert.deepEqual(r.state().failedWhy, [{ why: '会话列表里没看到，不确定有没有未读，没去点开', n: 1 }]);
});

test('最新消息没补上时（没抛错、只回 ok:false）：旧的「最后一条是本人」不作数，不点开；只是更早的历史没补完不影响', async t => {
  const { studio, archive, dir, now } = setup(t); const calls = [];
  archive.syncOne = async c => c.id === 'u200' ? { ok: false, fresh: false } : { ok: false, fresh: true };
  const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; }, now: () => now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done'); assert.deepEqual(calls, ['u300']);
});

test('补一个人时分得清：最新一页认不出 → fresh 为假；最新的接上了、更早的历史出错 → fresh 为真', async t => {
  for (const [bad, fresh] of [[1, false], [2, true]]) {
    const { archive } = setup(t); delete archive.syncOne; let n = 0;
    archive.enabled = () => true; archive.ignored = () => () => false; archive.call = async () => { n += 1; return n; };
    archive.rows = raw => raw === bad ? null : Array.from({ length: 100 }, (_, i) => ({ id: String(100000 - raw * 1000 - i), at: 1, a: 'u555', t: 'x', ct: '' }));
    const idx = archive.loadIndex('u100'); idx.convs.u555 = { name: '水星', group: false, newestId: '98950', oldestId: '90000' }; idx.names.u555 = '水星'; archive.saveIndex('u100', idx);
    const r = await archive.syncOne({ id: 'u555', name: '水星' }, { expect: 'u100' }); assert.equal(r.ok, false); assert.equal(r.fresh, fresh, 'bad page ' + bad);
  }
});

test('翻列表时看到了红点：哪怕补完消息后最后一条是本人的旧消息，也不点开', async t => {
  const { studio, archive, dir, now } = setup(t); speak(archive, 'u200', 'u200', now - 5000); speak(archive, 'u300', 'u300', now - 5000); const calls = [];
  const drive = async (conv, o) => { if (o.who) { speak(archive, 'u200', 'u100', now - 1000); return { ok: true, seen: [0, 1], red: [0] }; } calls.push(conv.id); return { ok: true, by: 'link', file: exportOf(dir, conv.name, conv.id) }; };
  const r = new ExportRunner({ studio, drive, now: () => now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => r.state().state === 'done'); assert.deepEqual(calls, ['u300']);
});

test('导出完核对账号的那一会儿点了停止：不写入，不算完成，临时文件照删', async t => {
  const { studio, archive, dir, service } = setup(t); let cleaned = 0, exported = false, r;
  service.auth.check = async () => { if (exported) r.stop('已停止'); };
  r = new ExportRunner({ studio, drive: async c => { exported = true; return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id), cleanup: () => { cleaned += 1; } }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); await until(() => cleaned === 1); assert.equal(r.state().state, 'stopped'); assert.equal(r.state().done, 0); assert.equal(archive.imports().read('u100', 'u200').length, 0);
});

test('撤销时清临时目录不动正在用的那个：驱动还要看里面的停止标记来收尾', async t => {
  const { drive, sweep } = require('../core/company-assistant/welink-export-driver'); const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sweep-')); t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, 'x-old')); const child = new (require('node:events'))(); child.stdout = new (require('node:events'))(); child.stderr = new (require('node:events'))(); child.kill = () => {};
  const c = new AbortController(), p = drive({ id: 'u200', name: '星星' }, { signal: c.signal, since: bj(1, 1), workDir: work, spawnImpl: () => child });
  c.abort(); sweep(work); const left = fs.readdirSync(work); assert.equal(left.length, 1); assert.ok(fs.existsSync(path.join(work, left[0], 'stop')));
  child.emit('close'); await p; assert.deepEqual(fs.readdirSync(work), []);
});

test('WeLink 弹出的文件夹窗口连着两位没关成就停，不接着导；中间关成一次重新数', async t => {
  for (const [seq, calls0, state] of [[['left', 'error', 'closed'], 2, 'stopped'], [['left', 'mixed', 'error'], 3, 'done'], [['left', 'closed', 'error'], 3, 'done']]) {
    const { studio, archive, dir } = setup(t), idx = archive.loadIndex('u100'); idx.convs.u250 = { name: '木星', group: false, count: 200, oldestAt: bj(8, 4) }; idx.names.u250 = '木星'; archive.append('u100', { id: 'u250' }, [{ id: '9', at: bj(8, 4), a: 'u100', t: 'y', ct: 'TEXT_MSG' }]); archive.saveIndex('u100', idx);
    let n = 0; const r = new ExportRunner({ studio, drive: async c => ({ ok: true, by: 'link', folder: seq[n++], file: exportOf(dir, c.name, c.id) }), idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
    r.start(); await until(() => ['stopped', 'done'].includes(r.state().state)); assert.equal(r.state().state, state); assert.equal(n, calls0); assert.equal(r.state().done, calls0); // 已经导好的照样写入
    if (state === 'stopped') assert.match(r.state().why, /文件夹窗口没能自动关掉/);
  }
});

// ---- welink-cli 取不到（没装、过期、续期失败）：账号认桌面端的，名单从会话列表里读（2026-12-24 用户要求）----
function down(t, { state = 'unknown', desk = 'u100', keep = true } = {}) {
  const x = setup(t); x.auth.state = state; x.auth.login = null; x.auth.lastOkAt = 0;
  if (!keep) fs.rmSync(path.join(x.dir, 'archive'), { recursive: true, force: true });
  x.service.archive.syncOne = async () => { throw new Error('不该再问 welink-cli'); };
  x.studio = new BadgeStudio({ service: x.service, deskAccount: () => desk, dataDir: x.dir, now: () => x.now, emit: () => {}, documents: () => path.join(x.dir, 'docs'), resolveAgent: () => ({ label: 'CodeAgent' }) }); x.studio.emit = () => {};
  return x;
}
const list = (...rows) => rows.map(([digits, name, at = 100, red = false]) => ({ digits, name, at, red }));
test('零私聊时不论消息服务是否在线都可以直接读列表，单独看也可按完整工号搜索', async t => {
  for (const state of ['', 'offline', 'not-installed', 'idle', 'online']) {
    const x = down(t, { state, keep: false }), s = x.studio;
    if (state === 'online') x.auth.login = { ok: true, uid: 'u100' };
    const v = s.state();
    assert.equal(v.ready, true); assert.equal(v.cliDown, state !== 'online');
    if (v.cliDown) {
      const sync = t.mock.method(x.service.archive, 'start', async () => {});
      assert.equal(s.opened(), false);
      await s.checking;
      assert.equal(sync.mock.callCount(), 0, '桌面端可用时，打开年度徽章不启动近期同步');
      for (const id of ['a00123456', '00123456']) assert.equal((await s.search(id)).people[0].account, id);
    }
    const calls = [];
    s.occupied = free;
    s.driveExport = async (conv, o) => {
      calls.push(o.list ? 'list' : conv.id);
      return o.list ? { ok: true, people: list(['123456', '橙子']) } : { ok: true, by: 'id', verified: true, file: exportOf(x.dir, '橙子', 'a00123456') };
    };
    s.exportStart(v.who, { visible: true, byList: true });
    s.exporter.gapMs = 1;
    await until(() => s.exporter.state().state === 'done');
    assert.deepEqual(calls, ['list', '123456']);
    assert.equal(s.state().imports.rows, 2);
    s.close();
  }
});
test('短时占用退避后读通，暂停不落盘，失败诊断没有身份或正文', async t => {
  const { studio, dir, archive } = setup(t), target = { id: 'u200', group: false, name: '星星' };
  const file = exportOf(dir, '星星', 'u200'), read = fs.readFileSync;
  let n = 0, stop;
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p === file.path && ++n <= 3) { stop?.(); throw Object.assign(new Error('星星'), { code: 'EBUSY' }); }
    return read(p, ...args);
  });
  const ac = new AbortController(); stop = () => ac.abort();
  assert.ok((await studio.importFiles([file], { target, signal: ac.signal })).stopped);
  assert.equal(archive.imports().read('u100', target.id).length, 0);
  n = 0; stop = null;
  assert.equal((await studio.importFiles([file], { target })).added, 2); assert.equal(n, 4);
  const res = await studio.importFiles([exportOf(dir, '星星', 'u300')], { target });
  assert.deepEqual(res.codes, ['mismatch']);
  const log = read(path.join(dir, 'welink-export-log.jsonl'), 'utf8');
  assert.doesNotMatch(log, /星星|u200|u300|一月|\.txt|HistoryRecord/);
  const last = JSON.parse(log.trim().split('\n').at(-1));
  assert.deepEqual([last.kind, last.reason, last.subReason, last.rows, last.othersCount], ['import', 'mismatch', 'account-diff', 2, 1]);
});
test('电脑版换号和退出不沿用五秒内的缓存，退避期间换号也不能写入', async t => {
  const { studio, archive, dir } = down(t, { state: 'offline' });
  let desk = 'u100'; studio.deskAccount = () => desk;
  assert.ok(studio.state().ready);
  const file = exportOf(dir, '星星', 'u200'), read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p === file.path && desk === 'u100') { desk = 'u999'; throw Object.assign(new Error(), { code: 'EPERM' }); }
    return read(p, ...args);
  });
  const out = await studio.importFiles([file], { expect: 'u100' });
  assert.match(out.stopped, /换了账号/);
  for (const owner of ['u100', 'u999']) assert.equal(archive.imports().read(owner, 'u200').length, 0);
  desk = ''; assert.equal(studio.state().ready, false);
});
test('单独看和按名单导出都把备用账号传给写入校验，零重叠时只补一次', async t => {
  for (const batch of [true, false]) {
    const x = one(t), id = 'a00123456', alt = 'b00765432', idx = x.archive.loadIndex('u100');
    idx.convs[id] = { name: '橙子', group: false, count: 3, oldestAt: bj(8, 1) };
    x.archive.saveIndex('u100', idx);
    x.archive.append('u100', { id }, [1, 2, 3].map(i => ({ id: String(6000 + i), at: bj(8, i), a: alt, t: '讨论' + i, ct: 'TEXT' })));
    x.studio.driveExport = async c => {
      assert.equal(c.alt, alt);
      return { ok: true, by: 'link', file: exportOf(x.dir, '橙子 Orange(' + alt + ')', alt) };
    };
    if (batch) {
      x.studio.exportStart(x.studio.state().who, { only: [id], visible: true });
      await until(() => x.studio.exporter.state().state === 'done');
      assert.equal(x.studio.exporter.state().done, 1);
    } else await x.go({ account: id, name: '橙子' });
    assert.equal(x.archive.imports().read('u100', id).length, 2);
    x.studio.close();
  }
});
test('welink-cli 取不到：页面照样能开，写明取不到；本人退出登录或命令行登着别的账号时不这样做', async t => {
  assert.equal(new BadgeStudio({ service: down(t).service, dataDir: '', resolveAgent: () => ({}) }).state().ready, false); // 旧行为：整页打不开
  const s = down(t).studio.state(); assert.equal(s.ready, true); assert.equal(s.cliDown, true); assert.ok(s.cover.messages > 0);
  for (const state of ['signed-out', 'account-mismatch']) assert.equal(down(t, { state }).studio.state().ready, false);
  assert.equal(down(t, { desk: '' }).studio.state().ready, false);
  const on = down(t); on.auth.state = 'online'; on.auth.login = { ok: true, uid: 'u100' }; assert.equal(on.studio.state().cliDown, false);
  assert.equal(on.service.archive.owner(), 'u100'); on.auth.state = 'unknown'; assert.equal(on.service.archive.owner(), null); // 取数、归档那边的口径不变
});

test('列表新人仅凭行和标题核对过的工号接收单向及双工号，不接收错号、外协、忽略对象或冒名文件', async t => {
  const run = async ({ ids, by = 'id', verified = true, tag = 'z00200200', ignore = '', digits = '200200', name = '星星' }) => {
    const x = down(t, { desk: 'z00100100', keep: false });
    if (ignore) x.service.settings().ignoreConversations.push({ id: ignore });
    const drive = async (conv, opts) => {
      if (opts.list) return { ok: true, people: list([digits, '星星']) };
      const p = path.join(x.dir, 'chat.txt');
      fs.writeFileSync(p, ['z00100100', ...ids].map((a, i) =>
        `${i ? '星星' : '我'}(${a})\t${stamp(bj(1, 2, 9, i))}\r\n消息内容\r\n`).join('\r\n'));
      const { size, mtimeMs } = fs.statSync(p);
      return { ok: true, by, verified, file: { path: p, name: `${name}(${tag}).txt`, size, mtimeMs } };
    };
    const r = new ExportRunner({ studio: x.studio, drive, now: () => x.now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, occupied: free });
    r.start(); await until(() => ['done', 'stopped'].includes(r.state().state));
    return Object.entries(x.archive.imports().loadIndex('z00100100').convs);
  };
  const dual = ['z00200200', 'z00300300'];
  await t.test('列表新人员工目标拒绝七位纯数字编号或发言人', async () => {
    for (const opts of [{ ids: [], tag: '0200200' }, { ids: ['0200200'] }, { ids: ['0200200'], tag: '0200200' }]) {
      assert.deepEqual(await run(opts), []);
    }
  });
  assert.equal((await run({ ids: [] }))[0]?.[0], dual[0]);
  for (const id of ['0200200', 'wx0200200', 'lwx0200200']) {
    const [peer] = await run({ ids: [id], digits: 'wx200200', tag: id });
    assert.equal(peer?.[0], id === '0200200' ? 'wx0200200' : id);
    assert.ok(peer[1].alts.includes('wx200200'));
  }
  const [peer] = await run({ ids: dual });
  assert.equal(peer[0], dual[0]); assert.ok(peer[1].alts.includes(dual[1]));
  for (const opts of [{ ids: [], verified: false }, { ids: [], by: 'name' }, { ids: [], tag: 'z00200201' },
    { ids: ['wx0200200'] }, { ids: ['wx0333333'] }, { ids: dual, ignore: dual[1] }, { ids: [], name: '月亮' },
    { ids: ['00200200'], digits: 'wx200200', tag: '00200200' },
    { ids: ['x00200200'] }, { ids: ['z00200200', 'x00200200'] },
    { ids: dual, verified: false }, { ids: dual, tag: 'z00400400' }, { ids: [...dual, 'z00500500'] }]) {
    assert.deepEqual(await run(opts), [], JSON.stringify(opts));
  }
});

test('welink-cli 取不到、本机一条记录都没有：从会话列表读名单，按工号一位一位导，补进来就能出报告', async t => {
  const x = down(t, { desk: 'z00100100', keep: false }), calls = [];
  const txt = (name, acc) => { const p = path.join(x.dir, 'docs', name + '.txt'); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Array.from({ length: 60 }, (_, i) => `${i % 2 ? '我' : name}(${i % 2 ? 'z00100100' : acc})\t${stamp(bj(1 + i % 10, 2, 9, i))}\r\n第${i}句`).join('\r\n\r\n') + '\r\n'); const st = fs.statSync(p); return { path: p, name: `${name}(${acc}).txt`, size: st.size, mtimeMs: st.mtimeMs }; };
  const drive = async (conv, o) => { if (o.list) { calls.push('list' + (o.max || '')); return { ok: true, people: list(['200200', '星星', 40], ['300300', '月亮', 60, true], ['100100', '我'], ['400400', '太阳', 80]) }; } calls.push(`${conv.id}@${conv.at}${conv.link ? '+link' : ''}`); if (conv.name === '月亮') return { ok: false, reason: 'unread' }; return { ok: true, by: 'id', verified: true, file: conv.name === '太阳' ? txt('太阳', 'z00400401') : txt('星星', 'z00200200') }; };
  const r = new ExportRunner({ studio: x.studio, drive, now: () => x.now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start(); assert.equal(r.state().state, 'waiting'); await until(() => ['done', 'stopped'].includes(r.state().state));
  assert.deepEqual(calls, ['list', '200200@40', '400400@80', '300300@60', '300300@60']); // 不用直达；有红点的放最后，再看一次还有就跳过
  assert.equal(r.state().done, 1); assert.deepEqual(r.state().failedWhy.map(f => f.why).sort(), ['导出的内容对不上，没有写入', '有未读消息，没去点开'].sort()); // 工号差一位的不收
  const im = x.studio.state().imports; assert.equal(im.privates, 1); assert.equal(im.rows, 60);
  x.studio.start({ model: false }); await until(() => !x.studio.jobs.some(j => ['queued', 'running'].includes(j.state))); assert.equal(x.studio.state().top?.result.people[0]?.name, '星星');
});

test('welink-cli 取不到时的名单：忽略名单里的、已经补到年初的不列；档案里有的沿用档案里的账号；名单两次读不出来就停', async t => {
  const x = down(t), idx = x.archive.loadIndex('u100'); idx.convs.z00555555 = { name: '水星', group: false, count: 5, oldestAt: bj(8, 1) }; idx.convs.z00666666 = { name: '火星', group: false, count: 5, oldestAt: bj(1, 1, 8) }; x.archive.saveIndex('u100', idx);
  x.service.settings().ignoreConversations.push({ id: 'z00777777' });
  const r = new ExportRunner({ studio: x.studio, drive: async () => ({ ok: false, reason: 'no-list' }), idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  assert.deepEqual(r.fromList('u100', list(['555555', '水星'], ['666666', '火星'], ['777777', '忽略的'], ['888888', '新人'])).map(c => [c.id, c.fresh]), [['z00555555', false], ['888888', true]]);
  r.start({ byList: true }); await until(() => r.state().state === 'stopped'); assert.match(r.state().why, /没能从 WeLink 会话列表里读出名单/);
});

// ---- 单独看一个人：从 WeLink 取全年；批量默认只做最常聊的几位（2026-12-24 用户定）----
function one(t, extra = {}) {
  const x = extra.down ? down(t) : setup(t), calls = [];
  const drive = async (c, o) => { calls.push({ id: c.id, link: c.link, attended: o.attended, unique: c.uniqueName }); return extra.result || { ok: true, by: 'link', file: exportOf(x.dir, c.name, extra.acc || c.id) }; };
  x.studio = new BadgeStudio({ service: x.service, deskAccount: extra.down ? () => 'u100' : null, dataDir: x.dir, now: () => x.now, emit: () => {}, drive, occupied: async () => extra.busy || '', documents: () => path.join(x.dir, 'docs'), resolveAgent: () => ({ label: 'CodeAgent' }) }); x.studio.emit = () => {};
  const go = async (o = {}) => { x.studio.start({ kind: 'person', account: 'u200', name: '星星', model: false, full: true, ...o }); await until(() => !x.studio.jobs.some(j => ['queued', 'running'].includes(j.state))); return { result: x.studio.load('u100').people[0]?.result, job: x.studio.jobs[0] }; };
  return { ...x, calls, go };
}
test('单独看一个人选「看全年」：只打开这一位、人在电脑前也做，补进来再分析；近几个月那条路不碰 WeLink 窗口', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t), { result } = await a.go();
  assert.deepEqual(a.calls, [{ id: 'u200', link: true, attended: true, unique: true }]); assert.equal(result.yearWhy, undefined); assert.match(result.scope.from, /-01-02$/);
  const b = one(t); await b.go({ full: false }); assert.equal(b.calls.length, 0);
});
test('单独看一个人没能导出：说明原因，用近几个月的照样出结果；会议软件开着不拦；导错人不写入', { skip: process.platform !== 'win32' }, async t => {
  const a = await one(t, { result: { ok: false, stop: true, user: true, reason: 'user' } }).go(); assert.match(a.result.yearWhy, /正在用 WeLink/); assert.ok(a.result.people[0].n > 0);
  const b = one(t, { busy: '会议软件开着，关掉后再继续' }), r = await b.go(); assert.equal(b.calls.length, 1); assert.equal(r.result.yearWhy, undefined);
  const c = one(t, { acc: 'u201' }); assert.match((await c.go()).result.yearWhy, /对不上/); assert.equal(Object.keys(c.archive.imports().loadIndex('u100').convs).length, 0);
});
test('welink-cli 取不到、本机也没有这一位：选「看全年」能从 WeLink 导出来分析；也导不出就说清楚', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t, { down: true }); assert.equal((await a.go({ account: 'u777', name: '木星' })).result.people[0].name, '木星');
  const b = await one(t, { down: true, result: { ok: false, reason: 'no-link' } }).go({ account: 'u777', name: '木星' }); assert.equal(b.job.state, 'failed'); assert.match(b.job.error, /没能打开和他的聊天/);
});
test('批量默认只做最常聊的几位；页面拿到前 30 位里还差几位', { skip: process.platform !== 'win32' }, async t => {
  const { studio, dir } = setup(t), calls = []; const r = new ExportRunner({ studio, drive: async c => { calls.push(c.id); return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  const { n, top, list } = studio.state().imports.todo;
  assert.deepEqual({ n, top, list }, { n: 2, top: 3, list: [{ id: 'u200', name: '星星', count: 900 }, { id: 'u300', name: '月亮', count: 300 }] });
  r.start({ limit: 1 }); await until(() => r.state().state === 'done'); assert.deepEqual(calls, ['u200']); assert.equal(r.state().total, 1);
});

// ---- 增量审查（2026-12-24）----
test('桌面端退出登录后留下的旧目录不当成本人：只认 logininfo 里此刻登着的账号', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'annual-badges-studio.js'), 'utf8'), f = /deskAccount: (\(\) => \{.*?\*\/ \})/.exec(src)[1];
  const desk = client => new Function('service', `return (${f})()`)({ welinkAccounts: () => ({ client }) });
  assert.equal(desk({ account: 'z00999999', via: 'userdata' }), ''); assert.equal(desk(null), ''); assert.equal(desk({ account: 'z00123456', via: 'logininfo' }), 'z00123456');
});
test('看着做时中途掉线，桌面账号一致则继续，不逐位标成跳过', async t => {
  const x = down(t, { state: 'online' }); x.auth.login = { ok: true, uid: 'u100' }; const calls = [];
  const r = new ExportRunner({ studio: x.studio, drive: async c => { calls.push(c.id); return { ok: true, by: 'link', file: exportOf(x.dir, c.name, c.id) }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start({ visible: true }); x.auth.state = 'renewing'; await until(() => r.state().state === 'done');
  assert.equal(r.state().failed, 0); assert.deepEqual(calls, ['u200', 'u300']); r.stop();
});
test('桌面端和命令行的工号写法不同：导出里的本人认得出；命令行恢复后，之前补的记录搬到现在的账号下', async t => {
  const x = down(t, { desk: 'z00100100', keep: false }), p = path.join(x.dir, 'a.txt');
  fs.writeFileSync(p, Array.from({ length: 40 }, (_, i) => `${i % 2 ? '我(z00100100)' : '星星(z00200200)'}\t${stamp(bj(2, 3, 9, i))}\r\n第${i}句`).join('\r\n\r\n') + '\r\n'); const st = fs.statSync(p), file = { path: p, name: '星星(z00200200).txt', size: st.size, mtimeMs: st.mtimeMs };
  assert.equal((await x.studio.importFiles([file], { digits: '200200' })).added, 40);
  x.auth.state = 'online'; x.auth.login = { ok: true, uid: '00100100' };
  const im = x.studio.state().imports; assert.equal(im.rows, 40); assert.equal(x.service.archive.imports().read('00100100', 'z00200200').filter(r => r.a === '00100100').length, 20);
  assert.equal(fs.existsSync(x.service.archive.imports().root('z00100100')), false);
  x.studio.start({ model: false }); await until(() => !x.studio.jobs.some(j => ['queued', 'running'].includes(j.state))); assert.equal(x.studio.state().top?.result.people[0]?.n, 40);
});
test('读名单时群不当成人：以数字结尾的群名不点开；连续两位内容错人即停；一个都没读到算没读成', async t => {
  const x = down(t), idx = x.archive.loadIndex('u100'); idx.convs.g9 = { name: '接入网88001', group: true, count: 9 }; x.archive.saveIndex('u100', idx); let r = new ExportRunner({ studio: x.studio, drive: async () => ({}), idle: () => ({ seconds: 999, locked: false }) });
  assert.deepEqual(r.fromList('u100', list(['202601', '评审'], ['20261224', '活动'], ['88001', '接入网'], ['888888', '新人'])).map(c => c.name), ['新人']);
  const names = ['甲甲', '乙乙', '丙丙'], drive = async (c, o) => o.list ? { ok: true, people: list(...names.map((n, i) => [`30030${i}`, n])) } : { ok: true, by: 'id', verified: true, file: exportOf(x.dir, c.name, c.name === '丙丙' ? 'z00300302' : 'z00999999') };
  r = new ExportRunner({ studio: x.studio, drive, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free }); r.start({ byList: true }); await until(() => ['done', 'stopped'].includes(r.state().state)); assert.equal(r.state().state, 'stopped'); assert.equal(r.state().failed, 2); assert.match(r.state().why, /对不上/);
  r = new ExportRunner({ studio: x.studio, drive: async () => ({ ok: true, people: [] }), idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free }); r.start({ byList: true }); await until(() => r.state().state === 'stopped'); assert.match(r.state().why, /没能从 WeLink 会话列表里读出名单/);
});

test('只做一批时，读名单告诉驱动读够多少就停：这一批再加上会被剔掉的；做全部才翻到底', async t => {
  const x = down(t, { keep: false }), max = [], r = new ExportRunner({ studio: x.studio, drive: async (c, o) => { max.push(o.max); return { ok: false, reason: 'no-list' }; }, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  r.start({ limit: 50 }); await until(() => max.length); r.stop(); assert.equal(max[0], 60);
  max.length = 0; r.start(); await until(() => max.length); r.stop(); assert.equal(max[0], 0);
});

// ---- 增量审查 3（2026-12-24）----
test('命令行时好时坏：第二次取不到时补的，恢复后照样搬过来；新账号下只点过「允许」不挡；大小写不同的本人发言不丢，再导一遍不重复', async t => {
  const x = down(t, { desk: 'z00100100', keep: false }), im = x.service.archive.imports(), on = () => { x.auth.state = 'online'; x.auth.login = { ok: true, uid: '00100100' }; };
  on(); x.studio.state(); fs.mkdirSync(im.root('00100100'), { recursive: true }); fs.writeFileSync(path.join(im.root('00100100'), 'auth.json'), '{"at":7}');
  x.auth.state = 'unknown'; x.auth.login = null; x.studio.desk = null; x.studio.state();
  const p = path.join(x.dir, 'a.txt'); fs.writeFileSync(p, Array.from({ length: 40 }, (_, i) => `${i % 2 ? '我(Z00100100)' : '星星(z00200200)'}\t${stamp(bj(2, 3, 9, i))}\r\n第${i}句`).join('\r\n\r\n') + '\r\n');
  const st = fs.statSync(p), file = { path: p, name: '星星(z00200200).txt', size: st.size, mtimeMs: st.mtimeMs }; assert.equal((await x.studio.importFiles([file], { digits: '200200' })).added, 40);
  on(); assert.equal(x.studio.state().imports.rows, 40); assert.equal(im.read('00100100', 'z00200200').filter(r => r.a === '00100100').length, 20); assert.equal(JSON.parse(fs.readFileSync(path.join(im.root('00100100'), 'auth.json'), 'utf8')).at, 7);
  const idx = im.loadIndex('00100100'); idx.files = {}; im.saveIndex('00100100', idx); assert.equal((await x.studio.importFiles([file], { digits: '200200' })).added, 0);
});
test('近几个月一条都没有、全年又没导成：说清楚是没取到，不说成今年没聊过', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t, { result: { ok: false, reason: 'no-link' } }); a.service.archive.syncOne = async () => ({ ok: true, fresh: true, added: 0 });
  const r = await a.go({ account: 'u777', name: '木星' }); assert.equal(r.job.state, 'failed'); assert.match(r.job.error, /近几个月.*没有私聊.*没能打开和他的聊天/);
});
test('搜到的账号和导出里的写法不同（X00777777 / 00777777）：导进来就能出结果', { skip: process.platform !== 'win32' }, async t => {
  for (const account of ['X00777777', '00777777']) { const a = one(t, { acc: 'x00777777' }); a.service.archive.syncOne = async () => ({ ok: true, fresh: true, added: 0 });
    const r = await a.go({ account, name: '木星' }); assert.equal(r.result?.people[0].name, '木星', r.job?.error); }
});
test('看全年之前和写入之前各强制核一次账号：核出换了号就停，不去动 WeLink、不写入；旧页面上的点击不作数', { skip: process.platform !== 'win32' }, async t => {
  for (const [at, moved] of [[1, 0], [2, 1]]) { const a = one(t); let n = 0; a.service.auth.check = async o => { if (o?.force && ++n >= at) a.auth.login = { ok: true, uid: 'u999' }; };
    a.studio.start({ kind: 'person', account: 'u200', name: '星星', model: false, full: true }); await until(() => a.studio.jobs.length === 0 || a.studio.jobs.every(j => !['queued', 'running'].includes(j.state)));
    assert.equal(a.calls.length, moved); assert.equal(Object.keys(a.archive.imports().loadIndex('u100').convs).length, 0); }
  const b = one(t); assert.throws(() => b.studio.start({ kind: 'person', account: 'u200', name: '星星', who: 'other' }), /换了账号/);
});
test('结果页的提示条：没取到全年一定说出来（哪怕以前导过一部分）；已经是全年的不再催', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'annual-badges-page.js'), 'utf8'), f = /const yearBar = (\(r, group\) => \{.*\});?\r?\n/.exec(src)[1];
  const bar = r => new Function('st', 'esc', 'md', `return (${f})`)({ imports: { autoAvailable: true } }, x => x, x => x)(r);
  assert.match(bar({ yearWhy: '你在开会', scope: { from: '2026-06-01', imported: { convs: 1 } }, people: [{}] }), /你在开会.*再试一次/);
  assert.equal(bar({ scope: { from: '2026-03-01' }, people: [{ whole: true }] }), ''); assert.match(bar({ scope: { from: '2026-08-03' }, people: [{}] }), /从 WeLink 取全年/);
});

test('自己导出 TXT 补进来的老同事：档案里没有、命令行也取不到，单独看照样出结果', async t => {
  const a = one(t), who = { account: 'x00777777', name: '木星', full: false }; a.archive.syncOne = async () => { throw new Error('not found'); };
  const before = await a.go(who); assert.equal(before.result, undefined); assert.match(before.job.error, /没能从 WeLink 取到/); a.studio.jobs.length = 0;
  const out = await a.studio.importFiles([exportOf(a.dir, '木星', 'x00777777')], { digits: '777777' }); assert.ok(out.added > 0, JSON.stringify(out));
  const r = await a.go(who); assert.equal(r.result?.people[0].name, '木星', r.job?.error); assert.equal(a.calls.length, 0);
});

test('单独看一个人：工号数字相同、名字不同的导入记录不算到他头上；大小写不同的算；导入索引坏了不打断', async t => {
  const a = one(t), im = a.archive.imports(); a.archive.syncOne = async () => { throw new Error('not found'); };
  for (const id of ['00777777', 'x00777777']) { const name = id[0] === 'x' ? '木星' : '火星'; const out = await a.studio.importFiles([exportOf(a.dir, name, id)], { digits: '777777' }); assert.ok(out.added > 0, JSON.stringify(out)); }
  const as = (account, name) => a.studio.importedAs({ owner: 'u100', account, name });
  assert.equal(as('X00777777', '木星'), 'x00777777'); assert.equal(as('00777777', '火星'), '00777777'); assert.equal(as('y00777777', '水星'), ''); assert.equal(as('y00777777', ''), '');
  const r = await a.go({ account: 'y00777777', name: '水星', full: false }); assert.equal(r.result, undefined); assert.match(r.job.error, /没能从 WeLink 取到/);
  im.loadIndex = () => { throw new Error('broken'); }; a.archive.imports = () => im; assert.equal(as('X00777777', '木星'), '');
});

test('自己导出的 TXT 里账号写法和档案不同（00… / x00…）、名字一样：并进同一位，搜到的条数和点进去的一致；名字不同的不并', async t => {
  for (const [name, same] of [['木星', true], ['火星', false]]) {
    const a = one(t), idx = a.archive.loadIndex('u100'), at = bj(8, 4); a.archive.syncOne = async () => ({ ok: true, fresh: true, added: 0 });
    idx.convs['00777777'] = { name: '木星', group: false, count: 2, backfill: 'done', oldestAt: at }; idx.names['00777777'] = '木星';
    a.archive.append('u100', { id: '00777777' }, [{ id: '1', at, a: '00777777', t: 'x', ct: 'TEXT_MSG' }, { id: '2', at: at + 1000, a: 'u100', t: 'y', ct: 'TEXT_MSG' }]); a.archive.saveIndex('u100', idx);
    const out = await a.studio.importFiles([exportOf(a.dir, name, 'x00777777')]); assert.equal(out.added, 2, JSON.stringify(out));
    assert.deepEqual(Object.keys(a.archive.imports().loadIndex('u100').convs), [same ? '00777777' : 'x00777777']);
    a.service.welink = async () => { throw new Error('offline'); };
    const hit = (await a.studio.search('木星')).people; assert.deepEqual(hit.map(p => [p.account, p.count]), [['00777777', same ? 4 : 2]]);
    const r = await a.go({ account: '00777777', name: '木星', full: false }); assert.equal(r.result.people[0].n, hit[0].count, r.job?.error); assert.match(r.result.scope.from, same ? /-01-02$/ : /-08-04$/);
  }
});

test('只在导出文件里出现的人：命令行失效时也搜得到，条数写对，点进去能看', async t => {
  const a = one(t); a.service.welink = async () => { throw new Error('offline'); }; a.archive.syncOne = async () => { throw new Error('not found'); };
  assert.equal((await a.studio.search('木星')).people.length, 0);
  const out = await a.studio.importFiles([exportOf(a.dir, '木星', 'x00777777')], { digits: '777777' });
  const s = await a.studio.search('木星'); assert.deepEqual(s.people.map(p => [p.account, p.name, p.count]), [['x00777777', '木星', out.added]]);
  const r = await a.go({ account: s.people[0].account, name: s.people[0].name, full: false }); assert.equal(r.result?.people[0].name, '木星', r.job?.error);
});

// ---- 看着它导（2026-12-24）：本人点开始，全程可见，一有情况就暂停 ----
test('看着做：不用等离开；名单能点掉、能加人；已有全年的说明白；结果带条数和没导成的名字', async t => {
  const { studio, dir, archive } = setup(t); archive.syncOne = async () => ({ ok: true, fresh: true }); const seen = [];
  const drive = async (c, o) => { if (o.who) return { ok: true, seen: o.who.map((_, i) => i), red: [] }; seen.push([c.id, !!o.visible, !!o.attended, !!o.raise]); o.onStep?.('export'); return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true, limit: 2, skip: ['U300'], add: [{ account: 'u500', name: '木星' }, { account: 'u400', name: '太阳' }, { account: 'u200', name: '星星' }] });
  await until(() => r.state().state === 'done'); const z = r.state();
  assert.deepEqual(seen.map(x => x[0]).sort(), ['u200', 'u500']); assert.ok(seen.every(x => x[1] && x[2])); assert.deepEqual(seen.map(x => x[3]), [true, false]); // 只在刚开始时把 WeLink 露出来一次
  assert.deepEqual([z.done, z.total, z.visible], [2, 3, true]); assert.ok(z.added >= 2); assert.deepEqual(z.missed, [{ id: 'u400', name: '太阳', why: '已经有全年记录了', again: false, unsure: false }]);
});

test('看着做：点暂停就停在这一位，点继续从这一位重来；碰了 WeLink 先暂停，开会不人为限制', async t => {
  const { studio, dir } = setup(t); let locked = false, act = 'hold'; const calls = [];
  const drive = (c, o) => new Promise(res => { calls.push([c.id, !!o.raise]); if (act === 'hold') return o.signal.addEventListener('abort', () => res({ ok: false, stop: true, why: '已停止' }), { once: true }); if (act === 'touch') return res({ ok: false, stop: true, user: true }); res({ ok: true, file: exportOf(dir, c.name, c.id) }); });
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: async () => '会议软件开着，关掉后再继续' });
  r.start({ visible: true, limit: 1 }); await until(() => calls.length === 1); r.pause(); assert.equal(r.state().state, 'paused'); await new Promise(q => setTimeout(q, 40)); assert.equal(calls.length, 1); assert.equal(r.state().failed, 0);
  act = 'touch'; r.resume(); await until(() => calls.length === 2 && r.state().state === 'paused'); assert.match(r.state().why, /先交给你/); assert.equal(calls[1][1], true); // 点继续后先把 WeLink 露出来
  await new Promise(q => setTimeout(q, 60)); assert.deepEqual([calls.length, r.state().state], [2, 'paused'], '本人接手了就一直停着，不自己抢回来：他可能正在 WeLink 里打字');
  act = 'ok'; r.resume(); await until(() => r.state().state === 'done'); assert.equal(r.state().done, 1); r.pause(); assert.equal(r.state().state, 'done');
});

test('看着做：驱动还在收尾时点继续、开始前核对时点暂停又继续，都从这一位接着做，不停住也不重复导', async t => {
  { const { studio, dir } = setup(t); let n = 0; // 驱动停下要花一会儿
    const drive = (c, o) => new Promise(res => { n += 1; if (n === 1) o.signal.addEventListener('abort', () => setTimeout(() => res({ ok: false, stop: true, why: '已停止' }), 120), { once: true }); else res({ ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }); });
    const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2 });
    r.start({ visible: true, limit: 1 }); await until(() => n === 1); r.pause(); r.resume(); await until(() => r.state().state === 'done'); assert.deepEqual([n, r.state().done, r.state().failed], [2, 1, 0]); }
  { const { studio, dir, archive, auth, service } = setup(t); archive.syncOne = async () => ({ ok: true, fresh: true }); auth.lastOkAt = 0; service.auth.check = () => new Promise(q => setTimeout(q, 40)); let live = 0, max = 0; const calls = [];
    const drive = async (c, o) => { if (o.who) return { ok: true, seen: o.who.map((_, i) => i), red: [] }; calls.push(c.id); max = Math.max(max, ++live); await new Promise(q => setTimeout(q, 40)); live -= 1; return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; };
    const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2 });
    r.start({ visible: true, limit: 2 }); await new Promise(q => setTimeout(q, 15)); r.pause(); r.resume(); await until(() => r.state().state === 'done'); assert.equal(max, 1); assert.equal(calls.length, 2); assert.equal(new Set(calls).size, 2); assert.equal(r.state().done, 2); }
});

test('看着做：去掉的人记着，再导时页面照样跳过；只加了不用导的人，立刻有结果和真正的原因', async t => {
  const { studio } = setup(t), r = new ExportRunner({ studio, drive: async () => ({}), idle: () => ({ seconds: 0, locked: false }), occupied: free });
  const z = r.start({ visible: true, limit: -1, skip: ['u200'], add: [{ account: 'u400', name: '太阳' }] }); assert.deepEqual(z.off, ['u200']); assert.equal(z.state, 'done'); assert.ok(z.endedAt); assert.match(z.missed[0].why, /全年/);
  studio.service.settings().ignoreConversations.push({ id: 'u300' }); assert.match(r.start({ visible: true, limit: -1, add: [{ account: 'u300', name: '月亮' }] }).missed[0].why, /忽略名单/);
});

test('看着做：消息服务掉线，only 仅选第二位时按档案直达，不扫描也不打开第一位', { skip: process.platform !== 'win32' }, async t => {
  const { studio, dir, archive } = down(t), calls = [];
  t.after(() => studio.close());
  studio.occupied = free;
  studio.driveExport = async (c, opts) => {
    calls.push([c.id, c.link, !!opts.list]);
    return { ok: true, by: 'link', verified: true, file: exportOf(dir, c.name, c.id) };
  };
  const v = studio.state();
  assert.equal(v.cliDown, true);
  studio.exportStart(v.who, { visible: true, only: ['u300'] });
  studio.exporter.gapMs = 1;
  await until(() => studio.exporter.state().state === 'done');
  assert.deepEqual(calls, [['u300', true, false]]);
  assert.deepEqual(Object.keys(archive.imports().loadIndex('u100').convs), ['u300']);
});

test('看着做：选好人之后 welink-cli 掉线，不改成「列表里全导」，只导原来选的人', async t => {
  const { studio } = setup(t); studio.cliDown = () => true; let n = 0;
  const r = new ExportRunner({ studio, drive: async () => { n += 1; return { ok: false }; }, idle: () => ({ seconds: 0, locked: false }), occupied: free });
  for (const o of [{ limit: -1, add: [{ account: 'u300', name: '月亮' }] }, { limit: 10, skip: ['u200'] }]) {
    r.start({ visible: true, ...o }); assert.deepEqual(r.state().remaining.map(c => c.id), ['u300']); r.stop();
  }
  assert.equal(n, 0);
});

test('看着做：连着四位直达失败也只跳过本人；人还在用 WeLink、一直在打字时先交给他', async t => {
  const { studio, archive } = setup(t); archive.syncOne = async () => ({ ok: true, fresh: true }); let out = { ok: false, reason: 'no-link' };
  const r = new ExportRunner({ studio, drive: async (c, o) => (o.who ? { ok: true, seen: o.who.map((_, i) => i), red: [] } : out), idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true, limit: 2, add: [{ account: 'u777', name: '木星' }, { account: 'u778', name: '火星' }] }); await until(() => ['done', 'stopped'].includes(r.state().state)); assert.equal(r.state().state, 'done'); assert.equal(r.state().failed, 4);
  out = { ok: false, stop: true, user: true, reason: 'busy' }; r.start({ visible: true, limit: 1 }); await until(() => r.state().state === 'paused'); assert.match(r.state().why, /先交给你/); r.stop();
  out = { ok: false, stop: true, user: true, reason: 'typing' }; r.start({ visible: true, limit: 1 }); await until(() => /停笔/.test(r.state().why)); assert.equal(r.state().state, 'waiting'); assert.equal(r.state().failed, 0); r.stop();
  out = { ok: false, stop: true, user: true, reason: 'popped' }; r.start({ visible: true, limit: 1 }); await until(() => r.state().state === 'paused'); assert.match(r.state().why, /自己弹到了最前面/); assert.equal(r.state().failed, 0); r.stop();
});

test('重档审查回归：自弹接力仅透传上一位零输入；导完补进统计点亮第 4 步；整批未停时拦住单独看且批停止不误伤单独看', { skip: process.platform !== 'win32' }, async t => {
  const { studio, dir } = setup(t), seenOpts = [], steps = [], ats = [];
  let emits = 0; const origEmit = studio.emit.bind(studio);
  studio.emit = info => { emits += 1; const st = studio.exportShown(); if (st?.step) steps.push(st.step); if (st?.at) ats.push(st.at); origEmit(info); };
  const drive = async (c, o) => {
    seenOpts.push({ id: c.id, selfFront: !!o.selfFront, prevInput: o.prevInput || 0 });
    const e0 = emits; o.onAt?.({ x: 2560, y: 0, width: 1200, height: 800 });
    if (seenOpts.length === 1) assert.ok(emits > e0, '首次 onAt 应立即刷新小条位置');
    else assert.equal(emits, e0, '相同坐标 onAt 不重复触发刷新');
    return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id), ...(seenOpts.length === 1 ? { selfFront: true, endInput: 987654 } : {}) };
  };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  studio.exporter = r;
  r.start({ visible: true, limit: 2 });
  await until(() => r.state().state === 'done');
  assert.deepEqual(seenOpts, [{ id: 'u200', selfFront: false, prevInput: 0 }, { id: 'u300', selfFront: true, prevInput: 987654 }]);
  assert.ok(steps.includes('done'), '补进统计阶段应发出 step=done');
  assert.ok(ats.length >= 1);

  // 整批暂停时拦住单独看；批停止不误伤单独看；单独看打字/自弹给出准确提示且补进统计也发 step=done
  const a = one(t), soloSteps = [];
  const origEmit2 = a.studio.emit.bind(a.studio);
  a.studio.emit = info => { if (a.studio.solo?.step) soloSteps.push(a.studio.solo.step); origEmit2(info); };
  a.studio.exporter = { job: { state: 'paused' }, running: null, stop() { this.stopped = true; }, state: () => ({ visible: true, state: 'paused' }) };
  const blocked = await a.go({ account: 'u200', name: '星星' });
  assert.match(blocked.result?.yearWhy || '', /正在批量获取全年消息/);
  a.studio.exporter.job.state = 'done';
  a.studio.driveExport = async (c, o) => { o.onStep('file'); return { ok: true, by: 'link', file: exportOf(a.dir, '星星', 'u200') }; };
  await a.go({ account: 'u200', name: '星星' });
  assert.ok(soloSteps.includes('done'), '单独看补进统计阶段应发出 step=done');

  const b = one(t); let batchStopped = 0, soloStopped = 0;
  b.studio.exporter = { job: { state: 'done' }, running: null, stop() { batchStopped += 1; }, state: () => null };
  b.studio.driveExport = (c, o) => new Promise(res => {
    o.signal.addEventListener('abort', () => { soloStopped += 1; res({ ok: false, stop: true, why: '已停止' }); });
    setImmediate(() => { b.studio.exportStop('batch'); assert.equal(batchStopped, 1); assert.equal(soloStopped, 0, '批停止不能误停单独看'); b.studio.exportStop('all'); });
  });
  await b.go({ account: 'u200', name: '星星' }).catch(() => {});
  assert.equal(soloStopped, 1);

  const c = one(t); c.studio.driveExport = async () => ({ ok: false, stop: true, user: true, reason: 'typing' });
  const rType = await c.go({ account: 'u200', name: '星星' }); assert.match(rType.result?.yearWhy || '', /一直在打字/);
  const d = one(t); d.studio.driveExport = async () => ({ ok: false, stop: true, user: true, reason: 'popped' });
  const rPop = await d.go({ account: 'u200', name: '星星' }); assert.match(rPop.result?.yearWhy || '', /自己弹到了最前面/);
});

test('看着做：读会话列表的时候点暂停，说明一直留着，不被旧一趟清空', async t => {
  const { studio } = setup(t); studio.cliDown = () => true; let scanning = 0; // welink-cli 取不到：先从会话列表里读名单
  const drive = (c, o) => new Promise(res => { scanning += o.list ? 1 : 0; o.signal.addEventListener('abort', () => setTimeout(() => res({ ok: false, stop: true, why: '已停止' }), 20), { once: true }); });
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true, limit: 2, byList: true }); await until(() => scanning === 1); r.pause(); await new Promise(q => setTimeout(q, 80)); assert.deepEqual([r.state().state, r.state().why], ['paused', '已暂停']); r.stop();
});

test('看着做：名单上的都直接导，不翻列表看未读，最后一条是对方发的也导；聊得多的先', async t => {
  const { studio, dir } = setup(t); let scans = 0; const calls = [];
  studio.importCtx = (f => snap => ({ ...f.call(studio, snap), isMine: () => false }))(studio.importCtx); // 最后一条都是对方发的
  const drive = async (c, o) => { if (o.who) { scans += 1; return { ok: true, seen: [], red: [] }; } calls.push(c.id); return { ok: false, reason: 'no-link' }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true, limit: 2 }); await until(() => r.state().state === 'done'); assert.deepEqual([calls, scans], [['u200', 'u300'], 0]);
  assert.equal(r.start({ limit: 1, force: true }).visible, false); assert.ok(!r.job.force); r.stop(); // 只有本人看着做才这样
});

test('自己加的人：姓名只有他一位时，标题没显示工号也认；有同名的只按工号认。整趟结束才叫重新统计，只叫一次', async t => {
  const { studio, dir, archive } = setup(t); archive.syncOne = async () => ({ ok: true, fresh: true }); const seen = [], told = []; let r; studio.freshen = () => told.push(r.state().state);
  const owner = archive.owner(), idx = archive.loadIndex(owner); idx.names.u901 = '同名'; idx.names.u902 = '同名'; archive.saveIndex(owner, idx);
  r = new ExportRunner({ studio, drive: async c => { seen.push([c.id, c.uniqueName]); return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; }, idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true, limit: -1, add: [{ account: 'u910', name: '海王星' }, { account: 'u901', name: '同名' }] }); await until(() => r.state().state === 'done'); await new Promise(q => setTimeout(q, 20));
  assert.deepEqual(seen, [['u910', true], ['u901', false]]); assert.ok(r.state().added > 0); assert.equal(told.filter(x => x === 'done').length, 1); // 中途的由 studio.freshen 自己挡掉
});

test('没导成的人跨几趟都留着：接着再导别人不会没了，导成或本人去掉才移除', async t => {
  const { studio, dir } = setup(t); let broken = true;
  const r = new ExportRunner({ studio, drive: async c => (broken && c.id !== 'u910' ? { ok: false, reason: 'no-link' } : { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }), idle: () => ({ seconds: 0, locked: false }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free }), end = () => until(() => r.state().state === 'done'), left = () => r.state().open.filter(x => x.again).map(x => x.id).sort();
  r.start({ visible: true }); await end(); assert.deepEqual(left(), ['u200', 'u300']);
  r.start({ visible: true, limit: -1, pass: left(), add: [{ account: 'u910', name: '海王星' }] }); await end(); assert.equal(r.state().done, 1); assert.deepEqual([left(), r.state().off], [['u200', 'u300'], []]);
  broken = false; r.start({ visible: true, limit: -1, add: [{ account: 'u200', name: '星星' }] }); await end(); assert.deepEqual(left(), ['u300']);
  r.start({ visible: true, limit: -1, skip: ['u300'] }); await end(); assert.deepEqual(left(), []);
});

// 2026-12-25 真机锁屏 3 位 3 成：点开始后锁屏走开也能接着导
test('看着做时锁屏：不暂停，按离开时的方式接着导；刚锁屏、刚解锁时这一位重来，不算失败', async t => {
  const { studio, dir } = setup(t); let locked = false; const calls = [];
  const drive = async (c, o) => { calls.push([c.id, !!o.visible, !!o.attended, !!o.raise]); const n = calls.length;
    if (n === 1) { locked = true; return { ok: false, stop: true, reason: 'covered', why: 'WeLink 被完全挡住' }; } // 导到一半锁屏，锁屏画面盖住了
    if (n === 2) { locked = false; return { ok: false, stop: true, user: true, reason: 'user' }; } // 锁着做，人回来解锁
    if (n === 3) { locked = true; } return { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) }; };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked }), tickMs: 2, gapMs: 2, yieldMs: 2, occupied: free });
  r.start({ visible: true }); await until(() => r.state().state === 'done'); const z = r.state(); assert.deepEqual([z.done, z.failed], [2, 0]);
  assert.deepEqual(calls, [['u200', true, true, true], ['u200', false, false, false], ['u200', true, true, true], ['u300', false, false, false]]);
});

test('锁屏走开后碰上一次小故障：自己等一会儿再试，不停到人回来；连着三次才停', async t => {
  const { studio, dir } = setup(t); let n = 0, bad = 1;
  const drive = async c => (n++ < bad ? { ok: false, stop: true, reason: 'other-window', why: 'WeLink 还开着别的弹窗' } : { ok: true, by: 'link', file: exportOf(dir, c.name, c.id) });
  const make = () => new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: true }), tickMs: 2, gapMs: 2, yieldMs: 2 });
  const r = make(); r.start({ visible: true, limit: 1 }); await until(() => r.state().state === 'done'); assert.equal(r.state().done, 1); assert.equal(n, 2);
  n = 0; bad = 99; const q = make(); q.start({ visible: true, limit: 1 }); await until(() => q.state().state !== 'waiting' && q.state().state !== 'running'); assert.equal(q.state().state, 'stopped'); assert.equal(n, 3);
});

// 员工 00123456 和外协 WX0123456 去掉 0 之后数字相同：名单里是两位，导过一位不能把另一位当成也导过
test('从列表读名单：数字相同的员工和外协是两位；导出的是另一位就不收', async t => {
  const x = down(t), a = one(t), r = new ExportRunner({ studio: x.studio, drive: async () => ({ ok: false }), idle: () => ({ seconds: 999, locked: false }), occupied: free });
  const idx = x.archive.loadIndex('u100'); idx.convs.wx0888888 = { name: '外协甲', group: false, count: 5, oldestAt: bj(1, 1, 8) }; x.archive.saveIndex('u100', idx);
  assert.deepEqual(r.fromList('u100', list(['888888', '员工乙'], ['wx888888', '外协甲'], ['wx999999', '外协丙'])).map(c => [c.id, c.digits]), [['888888', '888888'], ['wx999999', 'wx999999']]);
  assert.deepEqual((await a.studio.importFiles([exportOf(a.dir, '木星', 'wx0777777')], { digits: '777777' })).codes, ['mismatch']);
  assert.ok((await a.studio.importFiles([exportOf(a.dir, '木星', 'wx0777777')], { digits: 'wx777777' })).added > 0);
  assert.deepEqual((await a.studio.importFiles([exportOf(a.dir, '火星', '00777778')], { digits: 'wx777778' })).codes, ['mismatch']); // 文件里是员工的 8 位工号
});
test('名字太长、工号看不全的：结果里写明没导的原因，不算失败、不再提示补导', async t => {
  const x = down(t), seen = [], r = new ExportRunner({ studio: x.studio, drive: async (c, o) => { if (o.list) return { ok: true, people: list(['888888', '新人']), cut: ['阿卜杜拉买买提', '欧阳慕容'] }; seen.push(c.id); return { ok: false, reason: 'cut' }; }, now: () => x.now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free });
  x.service.settings().ignoreConversations.push({ id: 'z00777777', name: '欧阳慕容雪' }); // 已忽略的，看不全也不提
  r.start({ byList: true }); await until(() => ['done', 'stopped'].includes(r.state().state)); const s = r.state(); assert.equal(s.state, 'done'); assert.deepEqual(seen, ['888888']); // 只试一次
  assert.deepEqual(s.missed.map(m => [m.name, m.why, m.again]), [['阿卜杜拉买买提', '名字太长，认不全，没导', false], ['新人', '名字太长，认不全，没导', false]]);
  assert.equal(require('../core/company-assistant/welink-export-view').exportView(s).tip, '2 位名字太长没导');
});
test('锁着屏却一直有键鼠输入：隔一会儿再试，不一两秒就起一次驱动', async t => {
  const { studio } = setup(t); let n = 0; const r = new ExportRunner({ studio, drive: async () => { n += 1; return { ok: false, stop: true, user: true, reason: 'user' }; }, idle: () => ({ seconds: 0, locked: true }), tickMs: 5, gapMs: 1, yieldMs: 60000, occupied: free });
  r.start({ visible: true }); await until(() => n >= 1); await new Promise(k => setTimeout(k, 120)); assert.equal(n, 1); assert.equal(r.state().state, 'waiting'); r.stop();
});

// ---- 1 对 1 直接导全年；群按群号导（2026-12-25 用户定）----
test('看全年直接去 WeLink 导，不先向命令行一页页取；没导成才退回命令行', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t); let asked = 0; a.archive.syncOne = async () => { asked++; return { ok: true, fresh: true }; };
  const ok = await a.go(); assert.equal(asked, 0, ok.job?.error); assert.match(ok.result.scope.from, /-01-02$/);
  const b = one(t, { result: { ok: false, reason: 'no-link' } }); let more = 0; b.archive.syncOne = async () => { more++; return { ok: true, fresh: true }; };
  const no = await b.go(); assert.ok(more > 0); assert.ok(no.result.yearWhy); assert.ok(no.result.people[0].n > 0);
});
function groupFile(dir, fileName) {
  const p = path.join(dir, 'docs', 'HistoryRecord', fileName + '.txt'); fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `星星(u200)\t${stamp(bj(1, 2))}\r\n一月\r\n\r\n我(u100)\t${stamp(bj(1, 2, 9, 1))}\r\n回\r\n\r\n水星(u777)\t${stamp(bj(1, 2, 9, 2))}\r\n好\r\n`);
  const st = fs.statSync(p); return { path: p, name: fileName + '.txt', size: st.size, mtimeMs: st.mtimeMs };
}
test('列表新人先导出外协再连消息服务，保留前导零且同一段记录只统计一次', async t => {
  const owner = 'z00100100', id = 'wx0200200', name = '星星';
  const x = down(t, { desk: owner, keep: false });
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: String(i + 1), at: bj(3, 2, 9, i), a: i % 2 ? owner : id, t: '消息内容' + i, ct: 'TEXT_MSG' }));
  const drive = async (_, opts) => {
    if (opts.list) return { ok: true, people: list(['wx200200', name]) };
    const p = path.join(x.dir, 'chat.txt');
    fs.writeFileSync(p, rows.map(r => (r.a === owner ? '我' : name) + '(' + r.a + ')\t' + stamp(r.at) + '\r\n' + r.t + '\r\n').join('\r\n'));
    const { size, mtimeMs } = fs.statSync(p);
    return { ok: true, by: 'id', verified: true, file: { path: p, name: '星星(WX0200200).txt', size, mtimeMs } };
  };
  const r = new ExportRunner({ studio: x.studio, drive, now: () => x.now, idle: () => ({ seconds: 999, locked: false }), tickMs: 5, gapMs: 5, occupied: free });
  r.start(); await until(() => ['done', 'stopped'].includes(r.state().state));
  assert.equal(r.state().done, 1);
  Object.assign(x.auth, { state: 'online', login: { ok: true, uid: owner }, lastOkAt: x.now });
  const idx = x.archive.loadIndex(owner);
  idx.convs[id] = { name, group: false, count: rows.length, backfill: 'done' }; idx.names[id] = name;
  x.archive.append(owner, { id, name }, rows); x.archive.saveIndex(owner, idx);
  const a = await require('../core/company-assistant/annual-badges').analyze(x.archive, owner, x.service.settings(), { now: x.now });
  assert.deepEqual(a.people.map(p => p.n), [60]);
  assert.deepEqual(Object.keys(x.archive.imports().loadIndex(owner).convs), [id]);
});

test('未能确认切群时明确引导点开群重试，不套用私聊失败提示', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t, { result: { ok: false, reason: 'no-link' } });
  const { job } = await a.go({ account: '888800001111', name: '专项攻关组', group: true });
  assert.match(job.error, /先在 WeLink 点开这个群.*重试/);
  const b = one(t, { result: { ok: false, reason: 'no-link' } });
  const unknown = await b.go({ account: '888800001111', name: '', group: true });
  assert.match(unknown.job.error, /切到别的聊天.*重试.*手动选 TXT 导入/);
  assert.doesNotMatch(unknown.job.error, /点开这个群/);
  assert.deepEqual(a.archive.imports().loadIndex('u100').convs, {});
});
test('按群号导全年：驱动知道是群；文件名里的群号对得上才写入，名字从文件名里取', { skip: process.platform !== 'win32' }, async t => {
  const id = '888800001111', a = one(t), seen = []; let name = `专项攻关组(${id})`;
  a.studio.driveExport = async c => { seen.push(c); return { ok: true, by: 'link', file: groupFile(a.dir, name) }; };
  const ok = await a.go({ account: id, name: id, group: true }); assert.ok(ok.result, ok.job?.error);
  assert.deepEqual([seen[0].id, seen[0].group, seen[0].name, seen[0].uniqueName], [id, true, '', false]);
  assert.equal(ok.result.group.title, '专项攻关组'); assert.equal(ok.result.group.n, 3); assert.equal(ok.result.group.others.length, 2);
  a.studio.load('u100').people.length = 0; const b = one(t); name = '另一个群(999900002222)'; b.studio.driveExport = async () => ({ ok: true, by: 'link', file: groupFile(b.dir, name) });
  const no = await b.go({ account: id, name: id, group: true }); assert.equal(no.result, undefined); assert.match(no.job.error, /没有「888800001111」今年的记录/); assert.deepEqual(Object.keys(b.archive.imports().loadIndex('u100').convs), []);
  const c = one(t); c.studio.driveExport = async () => ({ ok: true, by: 'link', file: exportOf(c.dir, '星星', 'u200') });
  const wrong = await c.go({ account: id, name: id, group: true }); assert.equal(wrong.result, undefined); assert.deepEqual(Object.keys(c.archive.imports().loadIndex('u100').convs), []);
});
test('单独看一个人时也有小条：看得到做到哪一步、WeLink 在哪块屏，点停止就停；做完收起', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t), seen = []; const at = { x: 2551, y: -9, width: 2578, height: 1398 };
  a.studio.driveExport = async (c, o) => { o.onAt(at); o.onStep('date'); seen.push({ ...a.studio.exportShown() }); return { ok: true, by: 'link', file: exportOf(a.dir, '星星', 'u200') }; };
  await a.go({ account: 'u200', name: '星星' }); assert.equal(seen.length, 1); assert.deepEqual([seen[0].single, seen[0].visible, seen[0].step, seen[0].at], [true, true, 'date', at]); assert.equal(a.studio.exportShown(), null);
  const b = one(t); let stopped = 0; b.studio.driveExport = (c, o) => new Promise(res => { o.signal.addEventListener('abort', () => { stopped++; res({ ok: false, stop: true, why: '已停止' }); }); setImmediate(() => b.studio.exportStop()); });
  await b.go({ account: 'u200', name: '星星' }).catch(() => {}); assert.equal(stopped, 1); assert.equal(b.studio.exportShown(), null); assert.deepEqual(Object.keys(b.archive.imports().loadIndex('u100').convs), []);
});
test('驱动报 WeLink 在哪块屏、做到哪一步', async () => {
  const { drive } = require('../core/company-assistant/welink-export-driver'), { EventEmitter } = require('node:events'), at = [], step = [];
  const spawnImpl = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => { c.stdout.emit('data', 'WLSTEP=begin\r\nWLAT=25'); c.stdout.emit('data', '51,-9,2578,1398\r\nWLAT=x,1,2,3\r\nWLSTEP=nav\r\n'); c.emit('exit', 0); c.emit('close', 0); }); return c; };
  await drive({ id: 'z00123456', name: '星星', link: true }, { since: bj(1, 1), spawnImpl, settleMs: 1, onAt: r => at.push(r), onStep: s => step.push(s) });
  assert.deepEqual(at, [{ x: 2551, y: -9, width: 2578, height: 1398 }]); assert.deepEqual(step, ['begin', 'nav']);
});
test('驱动按群号发链接，按工号的不变', async () => {
  const { drive } = require('../core/company-assistant/welink-export-driver'), { EventEmitter } = require('node:events'), got = [];
  const spawnImpl = (cmd, args) => { got.push(args); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => { c.emit('exit', 0); c.emit('close', 0); }); return c; };
  for (const c of [{ id: '888800001111', group: true, link: true }, { id: 'z00123456', name: '星星', link: true }]) await drive(c, { since: bj(1, 1), spawnImpl, settleMs: 1 });
  assert.match(got[0][got[0].indexOf('-Link') + 1], /ChatActivity\?groupId=$/); assert.ok(got[0].includes('-Group')); assert.match(got[1][got[1].indexOf('-Link') + 1], /ChatActivity\?account=$/); assert.ok(!got[1].includes('-Group'));
});
test('没说过话的群也能看；短群号写着别的号不收；手动选的文件照旧要有本人发言', { skip: process.platform !== 'win32' }, async t => {
  const quiet = (dir, name) => { const p = path.join(dir, 'docs', 'HistoryRecord', name + '.txt'); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `星星(u200)\t${stamp(bj(1, 2))}\r\n一月\r\n\r\n水星(u777)\t${stamp(bj(1, 2, 9, 2))}\r\n好\r\n`); const st = fs.statSync(p); return { path: p, name: name + '.txt', size: st.size, mtimeMs: st.mtimeMs }; };
  const a = one(t); a.studio.driveExport = async () => ({ ok: true, by: 'link', file: quiet(a.dir, '周例会群(123456)(1)') }); const ok = await a.go({ account: '123456', name: '周例会群', group: true });
  assert.equal(ok.result?.group.m, 0, ok.job?.error); assert.equal(ok.result.people[0].tag, '安静的听众');
  const b = one(t); b.studio.driveExport = async () => ({ ok: true, by: 'link', file: groupFile(b.dir, '周例会群(654321)') }); const no = await b.go({ account: '123456', name: '周例会群', group: true });
  assert.equal(no.result, undefined); assert.match(no.job.error, /不是这个群/); assert.deepEqual(Object.keys(b.archive.imports().loadIndex('u100').convs), []);
  const c = one(t), hand = await c.studio.importFiles([quiet(c.dir, '周例会群(888800001111)')]); assert.match(hand.failed[0].why, /没有你的发言/);
});
test('同一个群隔天再点会重新导，当天再点不重复导', { skip: process.platform !== 'win32' }, async t => {
  const id = '888800001111', a = one(t); let n = 0; a.studio.driveExport = async () => { n++; return { ok: true, by: 'link', file: groupFile(a.dir, `专项攻关组(${id})`) }; };
  let now = a.now; a.studio.now = () => now; const o = { account: id, name: '专项攻关组', group: true };
  await a.go(o); assert.equal(n, 1); await a.go(o); assert.equal(n, 1); now += 2 * 86400000; await a.go(o); assert.equal(n, 2);
});
test('群链接已批准开启，但关闭群开关时（如非 Windows）不列群；页面拿得到这个开关', async t => {
  const D = require('../core/company-assistant/welink-export-driver');
  assert.equal(D.GROUP, true);
  const a = one(t); a.service.welink = async () => ({ code: 0, stdout: '{"data":[]}' });
  assert.equal(a.studio.state().imports.autoGroup, process.platform === 'win32');
  a.studio.groupOn = () => false; assert.deepEqual((await a.studio.search('888800001111')).people, []); assert.equal(a.studio.state().imports.autoGroup, false);
});
test('只有工号没有姓名地直达：导出里写法差一个字母也照样出结果', { skip: process.platform !== 'win32' }, async t => {
  const a = one(t); a.archive.syncOne = async () => { throw new Error('not found'); }; a.studio.driveExport = async () => ({ ok: true, by: 'link', file: exportOf(a.dir, '木星', '00999888') });
  const r = await a.go({ account: 'z00999888', name: 'z00999888' }); assert.equal(r.result?.people[0].n, 2, r.job?.error);
});

test('看着导连导两位：第二位透传上一位的 warmScale 且间隔 <= 350ms；暂停或失败后清空 warmScale', async t => {
  const { studio, dir } = setup(t);
  const seen = [], ts = [], sessions = [];
  let failOnce = false;
  const drive = async (conv, opts) => {
    seen.push({ id: conv.id, raise: !!opts.raise, warmScale: opts.warmScale || 0 });
    sessions.push(opts.worker); ts.push(Date.now());
    if (failOnce && conv.id === 'u300') { failOnce = false; return { ok: false, stop: true, user: true, reason: 'user' }; }
    return { ok: true, by: 'link', scale: 1.5, file: exportOf(dir, conv.name, conv.id) };
  };
  const r = new ExportRunner({ studio, drive, idle: () => ({ seconds: 0, locked: false }), tickMs: 10, gapMs: 4000, yieldMs: 10, occupied: free });
  r.start({ visible: true });
  await until(() => r.state().state === 'done');
  assert.deepEqual(seen, [{ id: 'u200', raise: true, warmScale: 0 }, { id: 'u300', raise: false, warmScale: 1.5 }]);
  assert.ok(sessions[0]); assert.equal(sessions[0], sessions[1]); assert.equal(r.worker, null);
  assert.ok(ts[1] - ts[0] < 1000, `visible inter-person gap too slow: ${ts[1] - ts[0]}ms`);

  // 暂停恢复后必须清空 warmScale 并重新 raise
  const { studio: studio2, dir: dir2 } = setup(t);
  const seen2 = []; failOnce = true;
  const r2 = new ExportRunner({ studio: studio2, drive: async (conv, opts) => {
    sessions.push(opts.worker);
    seen2.push({ id: conv.id, raise: !!opts.raise, warmScale: opts.warmScale || 0 });
    if (failOnce && conv.id === 'u300') { failOnce = false; return { ok: false, stop: true, user: true, reason: 'user' }; }
    return { ok: true, by: 'link', scale: 1.5, file: exportOf(dir2, conv.name, conv.id) };
  }, idle: () => ({ seconds: 0, locked: false }), tickMs: 10, gapMs: 5, yieldMs: 10, occupied: free });
  r2.start({ visible: true });
  await until(() => r2.state().state === 'paused');
  r2.resume();
  await until(() => r2.state().state === 'done');
  assert.equal(sessions[2], sessions[3]); assert.notEqual(sessions[3], sessions[4]); assert.equal(r2.worker, null);
  assert.deepEqual(seen2, [
    { id: 'u200', raise: true, warmScale: 0 },
    { id: 'u300', raise: false, warmScale: 1.5 },
    { id: 'u300', raise: true, warmScale: 0 },
  ]);
});

test('审查回归 A3：导出成功后的二次账号复核期间点暂停，无论在线或掉线均不导入、不回写缩放、不覆盖暂停状态也不重调度', async t => {
  for (const offline of [false, true]) {
    const { studio, dir, auth } = setup(t);
    let imports = 0, cleaned = 0, releaseVerify;
    const origImport = studio.importFiles.bind(studio);
    studio.importFiles = async (...a) => { imports += 1; return origImport(...a); };
    let verifyEntered;
    const verifyReady = new Promise(res => { verifyEntered = res; });
    let verifyCount = 0;
    const r = new ExportRunner({
      studio,
      drive: async conv => ({ ok: true, by: 'link', scale: 1.5, selfFront: true, endInput: 99, file: exportOf(dir, conv.name, conv.id), cleanup: () => { cleaned += 1; } }),
      idle: () => ({ seconds: 0, locked: false }),
      tickMs: 5, gapMs: 5, yieldMs: 5, occupied: free,
    });
    r.verify = async () => {
      verifyCount += 1;
      if (verifyCount === 2) {
        verifyEntered();
        await new Promise(res => { releaseVerify = res; });
        if (offline) { auth.state = 'renewing'; auth.login = null; }
      }
    };
    r.start({ visible: true, limit: 1 });
    await verifyReady;
    r.pause();
    assert.equal(r.state().state, 'paused');
    releaseVerify();
    await until(() => !r.running);
    await new Promise(res => setTimeout(res, 30));
    assert.equal(imports, 0, `offline=${offline} 暂停后不得继续导入`);
    assert.equal(cleaned, 1, `offline=${offline} 临时文件必须清理`);
    assert.equal(r.state().state, 'paused', `offline=${offline} 暂停状态不得被覆盖`);
    assert.equal(r.job.warmScale, 0, `offline=${offline} 暂停后不得回写 warmScale`);
    assert.equal(r.job.selfFront, false, `offline=${offline} 暂停后不得回写 selfFront`);
    assert.equal(r.timer, null, `offline=${offline} 暂停后不得重新调度`);
  }
});
