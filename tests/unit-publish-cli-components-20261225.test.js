'use strict';
// 周更自动上线的四道护栏（2026-12-25）：大版本拦截、避让发版、备份与读回不对就换回、中文简报。命令用真实子进程，线上换成一个本地文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const auto = require('../scripts/auto-update-cli-components');
const pub = require('../scripts/publish-cli-components');
const catalogLib = require('../core/cli-tools/catalog');

const comp = (id, version, sha) => ({ id, name: id, version, kind: 'tgz', license: 't', files: [{ name: `${id}.tgz`, bytes: 5, sha256: sha.repeat(64), url: `${id}/${version}/${id}.tgz` }], install: { versionArgs: ['--version'] } });
const INNER = /[A-Za-z]:\\|https?:|sha256|Error|\bclaude\b|\bdsh\b|components\.json|exit/;
const COPY = "require('fs').copyFileSync(process.argv[1],process.argv[2])";
function setup(t, extra = {}) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-pub-')); t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const key = path.join(out, 'k.pem'), live = path.join(out, 'online.json'), log = path.join(out, 'steps.log'), components = path.join(out, 'components');
  fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' })); fs.mkdirSync(components);
  const sign = (at, comps) => JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: at, components: comps }, privateKey));
  fs.writeFileSync(live, sign('2026-12-01T00:00:00.000Z', [comp('claude', '2.1.319', 'a'), comp('dsh', '0.2.1', 'b')]));
  fs.writeFileSync(path.join(components, 'components.json'), sign('2026-12-25T00:00:00.000Z', [comp('claude', '2.1.358', 'c'), comp('dsh', '0.2.1', 'b')]));
  const report = { startedAt: new Date().toISOString(), base: { versions: { claude: '2.1.319', dsh: '0.2.1' }, sha256: { claude: 'a'.repeat(64), dsh: 'b'.repeat(64) } }, updated: [{ id: 'claude', from: '2.1.319', to: '2.1.358' }], unchanged: [], held: [{ id: 'dsh', version: '0.2.1', upstream: '0.3.0-rc.4+tui.0.21.3' }],
    failed: [{ id: 'zcode', version: '4.2.1-56', keep: '4.2.0-53', stage: '冒烟', error: 'x' }], catalog: 'components.json' };
  fs.writeFileSync(path.join(out, 'auto-update-report.json'), JSON.stringify(report));
  const node = (code, ...args) => [process.execPath, '-e', code, ...args];
  const note = word => node(`require('fs').appendFileSync(process.argv[1],'${word}\\n')`, log);
  const cfg = { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('hex'), pollSeconds: 0.01, readbackMinutes: 0.001, waitMinutes: 1, retrySeconds: [0.01, 0.01],
    busy: node(''), pushFiles: note('包'), pushCatalog: node(COPY, '{catalog}', live), sync: note('同步'), live: node(COPY, live, '{out}'),
    readback: [{ name: '线上', command: node(COPY, live, '{out}') }], notify: node(COPY, '{brief}', path.join(out, 'sent.md')), alert: node(COPY, '{brief}', path.join(out, 'alert.md')), ...(typeof extra === 'function' ? extra({ node, live, log, out }) : extra) };
  const config = path.join(out, 'publish.json'); fs.writeFileSync(config, JSON.stringify(cfg));
  const read = f => { try { return fs.readFileSync(path.join(out, f), 'utf8'); } catch { return ''; } };
  return { out, o: { out, config, key, buildExit: 0 }, read, report, live: () => JSON.parse(read('online.json')), versions: () => Object.fromEntries(JSON.parse(read('online.json')).components.map(c => [c.id, c.version])), publicKey };
}

test('大版本变化：主版本变了、0.x 的次版本变了都算；读不懂当大版本', () => {
  for (const [a, b] of [['1.5.2', '2.0.0'], ['22.23.4', '24.24.0'], ['0.2.1-rc.2+tui.0.16.1', '0.3.0-rc.4+tui.0.21.3'], ['2.1.0', '看不懂']]) assert.equal(auto.isMajorChange(a, b), true, `${a} → ${b}`);
  for (const [a, b] of [['2.1.319', '2.1.358'], ['1.5.2', '1.11.0'], ['0.3.0-rc.4+tui.0.21.3', '0.3.1+tui.0.22.0'], ['2.56.0+windows.4', '2.56.1+windows.2']]) assert.equal(auto.isMajorChange(a, b), false, `${a} → ${b}`);
  for (const id of ['codex', 'qwen']) { assert.equal(auto.isMajorChange('0.167.0', '0.180.0', id), false, id + ' 的 0.x 次版本是常规更新'); assert.equal(auto.isMajorChange('0.180.0', '1.0.0', id), true, id + ' 升主版本仍拦'); assert.equal(auto.isMajorChange('0.180.0', '看不懂', id), true); }
  for (const id of ['dsh', 'hermes']) assert.equal(auto.isMajorChange('0.2.1', '0.3.0', id), true, id + ' 的 0.x 次版本照拦');
  assert.deepEqual(auto.parseArgs(['--out', 'x', '--base', 'y', '--key', 'k', '--allow-major', 'dsh,node']).allowMajor, ['dsh', 'node']);
  assert.throws(() => auto.parseArgs(['--out', 'x', '--base', 'y', '--key', 'k', '--allow-major', 'abc']), /不认识/);
});

test('自动周更：大版本不打包、不进目录，记进 held；点名放行后才打包', async t => {
  const s = setup(t), base = path.join(s.out, 'online.json'), o = { out: s.out, key: s.o.key, base, basePublicKey: s.publicKey.export({ type: 'spki', format: 'der' }).toString('hex'), report: path.join(s.out, 'r.json'), only: ['dsh'] };
  const built = [], deps = { resolveOptions: async () => ({}), plan: async id => ({ id, version: '0.3.0', file: 'dsh.tgz' }), buildComponent: async p => { built.push(p.id); throw new Error('只看有没有走到打包'); } };
  const r = await auto.autoUpdate(o, deps);
  assert.deepEqual([r.held, r.updated, r.failed, built], [[{ id: 'dsh', version: '0.2.1', upstream: '0.3.0' }], [], [], []]);
  await auto.autoUpdate({ ...o, allowMajor: ['dsh'] }, deps); assert.deepEqual(built, ['dsh']);
  // 走一遍真实流程：同样是 0.x 次版本，codex 直接打包、不进 held
  const s2 = setup(t); fs.writeFileSync(path.join(s2.out, 'b.json'), JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: '2026-12-01T00:00:00.000Z', components: [comp('codex', '0.167.0', 'a')] }, crypto.createPrivateKey(fs.readFileSync(s2.o.key)))));
  built.length = 0;
  const c = await auto.autoUpdate({ ...o, out: s2.out, key: s2.o.key, base: path.join(s2.out, 'b.json'), basePublicKey: s2.publicKey.export({ type: 'spki', format: 'der' }).toString('hex'), report: path.join(s2.out, 'r.json'), only: ['codex'] }, { ...deps, plan: async id => ({ id, version: '0.180.0', file: 'codex.tgz' }) });
  assert.deepEqual([c.held, built], [[], ['codex']]);
});

test('正常上线：先备份、推包、换目录、同步、读回一致；简报写清更新了谁、谁留旧版', async t => {
  const s = setup(t), before = s.read('online.json'), r = await pub.publish(s.o);
  assert.equal(r.code, 0, r.next); assert.equal(s.versions().claude, '2.1.358');
  assert.equal(fs.readFileSync(r.backup, 'utf8'), before, '备份是旧目录原文'); assert.equal(s.read('steps.log'), '包\n同步\n');
  const text = s.read('sent.md');
  assert.match(text, /新版已上线/); assert.match(text, /Claude Code：2\.1\.319 → 2\.1\.358/); assert.match(text, /DSH：留在 0\.2\.1。新版 0\.3\.0-rc\.4 变化较大/); assert.match(text, /ZCode：留在 4\.2\.0-53。新版 4\.2\.1-56 没通过启动测试/);
  assert.doesNotMatch(text, /held|failed|sha256|catalog|components\.json/); assert.equal(s.read('alert.md'), '');
});

test('有版本在发布：等它结束再推；一直不结束或查不清就顺延，线上不动', async t => {
  const wait = setup(t, ({ node, out }) => ({ busy: node("const fs=require('fs'),f=process.argv[1];const n=fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0;fs.writeFileSync(f,String(n+1));if(n<2){console.log('5.6.401 正在上内源');process.exit(75)}", path.join(out, 'n')) }));
  assert.equal((await pub.publish(wait.o)).code, 0); assert.ok(+wait.read('n') >= 4, '推包前等过，换目录前又查了一次');
  for (const code of [75, 1]) {
    const s = setup(t, ({ node }) => ({ busy: node(`process.exit(${code})`), waitMinutes: 0.0001 })), r = await pub.publish(s.o);
    assert.equal(r.code, 3); assert.equal(s.versions().claude, '2.1.319'); assert.equal(s.read('steps.log'), ''); assert.match(s.read('sent.md'), /先不上线/);
  }
});

test('上线后读回不对或同步失败（重试后恢复）：换回旧版本、发布时间更新、签名有效，并告警', async t => {
  // 线上的 claude 校验值被改成别的：第一次读回给坏的，换回之后读真实文件
  const bad = ({ node, live, out }) => ({ readback: [{ name: '内源', command: node("const fs=require('fs');const j=JSON.parse(fs.readFileSync(process.argv[1]));if(j.components[0].version==='2.1.358')j.components[0].files[0].sha256='f'.repeat(64);fs.writeFileSync(process.argv[2],JSON.stringify(j))", live, '{out}') }] });
  const failSync = ({ node, out }) => ({ sync: node("const fs=require('fs'),f=process.argv[1];const n=fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0;fs.writeFileSync(f,String(n+1));if(n<2)process.exit(2)", path.join(out, 'once')) });
  for (const extra of [bad, failSync]) {
    const s = setup(t, extra), r = await pub.publish(s.o), live = s.live();
    assert.equal(r.code, 5, r.next); assert.equal(s.versions().claude, '2.1.319');
    assert.ok(Date.parse(live.publishedAt) > Date.parse('2026-12-25T00:00:00.000Z'), '比坏目录更新，客户端才会换回'); catalogLib.validateCatalog(live, { key: s.publicKey });
    assert.match(s.read('alert.md'), /已换回原来的版本/); assert.equal(s.read('sent.md'), ''); assert.doesNotMatch(s.read('alert.md'), INNER);
  }
});

test('换回也失败：明说要马上处理，备份位置记在运行记录里', async t => {
  const s = setup(t, ({ node }) => ({ sync: node('process.exit(2)') })), r = await pub.publish(s.o);
  assert.equal(r.code, 6); assert.match(s.read('alert.md'), /需要马上处理/); assert.ok(fs.existsSync(JSON.parse(fs.readFileSync(path.join(path.dirname(r.backup), '..', 'publish', fs.readdirSync(path.join(s.out, 'publish'))[0], 'result.json'), 'utf8')).backup)); assert.doesNotMatch(s.read('alert.md'), INNER);
});

test('没动线上就停：打包没跑成、上传失败、线上被别人换过；没有新版只发简报', async t => {
  const a = setup(t); assert.equal((await pub.publish({ ...a.o, buildExit: 1 })).code, 4); assert.match(a.read('alert.md'), /没跑成/); assert.doesNotMatch(a.read('alert.md'), /2\.1\.358/, '不拿上一次的报告充数');
  const b = setup(t, ({ node }) => ({ pushFiles: node('process.exit(9)') })); assert.equal((await pub.publish(b.o)).code, 4); assert.equal(b.versions().claude, '2.1.319');
  const c = setup(t); fs.writeFileSync(path.join(c.out, 'auto-update-report.json'), JSON.stringify({ ...c.report, base: { ...c.report.base, sha256: { claude: 'e'.repeat(64), dsh: 'b'.repeat(64) } } }));
  const r = await pub.publish(c.o); assert.equal(r.code, 3); assert.match(r.headline, /线上的 Claude Code 被别的发布更新过/); assert.equal(c.read('steps.log'), '');
  const d = setup(t); fs.writeFileSync(path.join(d.out, 'auto-update-report.json'), JSON.stringify({ ...d.report, updated: [], held: [], failed: [], catalog: null }));
  assert.equal((await pub.publish(d.o)).code, 0); assert.match(d.read('sent.md'), /都已是最新/); assert.equal(d.read('steps.log'), '');
});

test('计划任务：无窗、不要管理员；主干有这套脚本就用主干，没有用副本；打包后按配置上线', { skip: process.platform !== 'win32' && '只在 Windows 上有计划任务' }, t => {
  const { execFileSync } = require('node:child_process');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-task-')); t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const key = path.join(out, 'k.pem'), config = path.join(out, 'p.json'), repo = path.join(out, 'repo'); fs.writeFileSync(key, ''); fs.writeFileSync(config, '{}');
  const ps = (...args) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, encoding: 'utf8' });
  const script = path.join(__dirname, '..', 'scripts', 'register-weekly-cli-update.ps1');
  const text = ps('-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '${script}' -Out '${out}' -Key '${key}' -Base 'https://example.invalid/c.json' -PublishConfig '${config}' -PreferRepo '${repo}' -NodeExe '${process.execPath}' -DryRun`).replace(/\r/g, '');
  assert.match(text, /conhost\.exe --headless "[^"]*powershell\.exe" .*-WindowStyle Hidden/); assert.equal(fs.existsSync(path.join(out, 'runner')), false, '预览不落盘');
  const source = fs.readFileSync(script, 'utf8'); assert.match(source, /-LogonType Interactive -RunLevel Limited/); assert.doesNotMatch(source, /LogonType S4U/);
  // 真跑一遍生成的脚本：两边都放只会报自己位置的假脚本
  const lines = text.split('\n'), runner = path.join(out, 'weekly.ps1'); fs.writeFileSync(runner, '\uFEFF' + lines.slice(lines.findIndex(l => l.includes('生成的脚本')) + 1).join('\r\n'));
  const place = (root, tag) => { fs.mkdirSync(path.join(root, 'scripts'), { recursive: true }); for (const [n, extra] of [['auto-update', "require('fs').writeFileSync(require('path').join(process.argv[3],'auto-update-report.json'),'{}');process.exitCode=2;"], ['publish', '']]) fs.writeFileSync(path.join(root, 'scripts', n + '-cli-components.js'), `console.log('${tag} ${n} '+process.argv.slice(2).join(' '));${extra}`); };
  const go = () => { fs.rmSync(path.join(out, 'logs'), { recursive: true, force: true }); try { ps('-File', runner); } catch (e) { assert.equal(e.status, 2, String(e.stderr || e.message)); } return fs.readFileSync(path.join(out, 'logs', fs.readdirSync(path.join(out, 'logs'))[0]), 'utf8'); };
  place(path.join(out, 'runner'), '副本');
  const first = go(); assert.match(first, /副本 auto-update .*--base https:\/\/example/); assert.match(first, /副本 publish .*--build-exit 2/); assert.ok(first.split('\n').some(l => l.includes('副本 auto-update') && l.includes(`--config ${config}`)), '打包时也读发布配置里的排除名单');
  place(repo, '主干'); assert.match(go(), /主干 auto-update[\s\S]*主干 publish/);
});

test('打包退出码异常、报告是以前的：都不拿来上线', async t => {
  const a = setup(t); for (const buildExit of [-1073741510, 134, NaN]) { const r = await pub.publish({ ...a.o, buildExit }); assert.equal(r.code, 4); assert.match(r.headline, /没跑成/); }
  const b = setup(t); fs.writeFileSync(path.join(b.out, 'auto-update-report.json'), JSON.stringify({ ...b.report, startedAt: '2026-12-01T00:00:00.000Z' }));
  assert.equal((await pub.publish(b.o)).code, 4); assert.equal((await pub.publish({ ...b.o, since: new Date().toISOString() })).code, 4); assert.equal(b.versions().claude, '2.1.319');
  assert.equal((await pub.publish({ ...setup(t).o, buildExit: 2, since: '2026-12-01T00:00:00.000Z' })).code, 3, '开始得太早、剩余时间不够换回，就不换');
});

test('换目录那一步就断网：线上其实没变，如实说，不报换回失败；断网时读线上也会重试', async t => {
  const s = setup(t, ({ node, live, out }) => ({ pushCatalog: node("console.error('ECONNRESET C:\\\\x https://x');process.exit(1)"),
    live: node("const fs=require('fs'),f=process.argv[3];const n=fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0;fs.writeFileSync(f,String(n+1));if(n===2)process.exit(1);fs.copyFileSync(process.argv[1],process.argv[2])", live, '{out}', path.join(out, 'n')) }));
  const r = await pub.publish(s.o); assert.equal(r.code, 4); assert.match(s.read('alert.md'), /线上仍是原来的版本/); assert.doesNotMatch(s.read('alert.md'), INNER); assert.equal(s.read('n'), '4');
  assert.match(r.error.detail, /ECONNRESET/, '原始输出留在运行记录里');
});

test('上传或等发版期间线上被别人换过：顺延，不覆盖；失败后发现线上是第三份也不动', async t => {
  const other = s => JSON.stringify(catalogLib.sign({ schema: 1, publishedAt: '2026-12-24T00:00:00.000Z', components: [comp('claude', '2.1.319', 'a'), comp('dsh', '0.2.1', 'd')] }, crypto.createPrivateKey(fs.readFileSync(s.o.key))));
  const swap = ({ node, live, out }) => node(COPY, path.join(out, 'other.json'), live);
  const a = setup(t, x => ({ pushFiles: swap(x) })); fs.writeFileSync(path.join(a.out, 'other.json'), other(a));
  const r = await pub.publish(a.o); assert.equal(r.code, 3); assert.match(r.headline, /上传期间/); assert.equal(a.live().publishedAt, '2026-12-24T00:00:00.000Z');
  const b = setup(t, x => ({ sync: x.node(COPY + ';process.exit(1)', path.join(x.out, 'other.json'), x.live) })); fs.writeFileSync(path.join(b.out, 'other.json'), other(b));
  assert.equal((await pub.publish(b.o)).code, 6); assert.equal(b.live().publishedAt, '2026-12-24T00:00:00.000Z', '别人的目录原样留着'); assert.match(b.read('alert.md'), /没有自动换回/);
});

test('同步挂住：到时限就结束整棵进程树、换回旧目录；下级进程占着管道也一定返回', async t => {
  const hang = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit',windowsHide:true});require('fs').writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000)";
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const s = setup(t, ({ node, out }) => ({ timeoutMinutes: { sync: 0.03, restoreSync: 1 }, sync: node(`const fs=require('fs');if(!fs.existsSync(process.argv[1])){${hang}}`, path.join(out, 'pid')) }));
  const t0 = Date.now(), r = await pub.publish(s.o); assert.equal(r.code, 5, r.next); assert.match(r.next, /同步到下载站超时/); assert.ok(Date.now() - t0 < 30000);
  await new Promise(x => setTimeout(x, 500)); assert.equal(alive(+s.read('pid')), false, '孙进程也结束了'); assert.equal(s.versions().claude, '2.1.319');
  for (const k of ['busy', 'live', 'readback', 'notify', 'alert']) assert.ok(pub.TIMEOUTS[k] <= 2, k); assert.ok(pub.TIMEOUTS.sync <= 15 && pub.TIMEOUTS.pushCatalog <= 15 && pub.TIMEOUTS.pushFiles <= 60);
});

test('命令输出：GBK 和被切断的汉字都不乱码；计划任务时限大于脚本总时限', async () => {
  assert.equal(pub.decode(Buffer.from([0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca])), '拒绝访问');
  const r = await pub.runCommand([process.execPath, '-e', "const b=Buffer.from('汉字');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),100)"]);
  assert.equal(r.out, '汉字');
  const hours = Number(/-ExecutionTimeLimit \(New-TimeSpan -Hours (\d+)\)/.exec(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'register-weekly-cli-update.ps1'), 'utf8'))[1]);
  assert.ok(hours * 60 >= 450 + 30, '系统结束任务要晚于脚本自己的总时限');
});
