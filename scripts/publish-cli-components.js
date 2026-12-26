#!/usr/bin/env node
'use strict';
// 把 auto-update-cli-components.js 打好的组件自动上线（2026-12-25），在发布机上跑：
// 避让正在进行的发版 → 备份线上旧目录 → 推包 → 再核对线上没被别人换过 → 换目录 → 同步 → 读回核对；
// 换目录之后任何一步不对，就把旧目录换回去并告警。每次都写一份中文简报。
//
//   node scripts/publish-cli-components.js --out <打包输出目录> --config <发布配置.json> --key <私钥.pem> [--build-exit <打包退出码>] [--since <这次打包开始的时间>]
//
// 配置（放在发布机上，不进仓库）里每条命令都是 [程序, 参数…]，占位 {components} 组件目录、{catalog} 要推的目录文件、{report} 打包报告、{out} 读回写到的文件、{brief} 简报文件：
//   busy         退出码 0 空闲，75 正忙，其他当查不清、按忙处理
//   pushFiles    只推这次更新的包文件，不动目录          pushCatalog  原子替换线上目录
//   sync         把包和目录同步到用户下载的地方            live         把线上目录原文写到 {out}（备份、核对用）
//   readback     [{ name, command }]，各把一处的目录原文写到 {out}
//   notify       发简报；alert 告警（缺省用 notify）
//   exclude      暂停自动更新的组件编号，如 ["dsh"]；由 auto-update-cli-components.js --config 读取
//   timeoutMinutes  各步超时，见 TIMEOUTS；restoreSync 是换回时那次同步（缺省同 sync）；waitMinutes（默认 240）、pollSeconds（60）、readbackMinutes（30）、retrySeconds（换回和告警的重试间隔）
//   budgetMinutes（默认 450，从打包开始算）：总时限，要小于计划任务的时限。剩下的时间不够「换目录 + 全套换回」就不换。publicKey（测试用）
// 退出码：0 已上线或没有要上线的；3 这次先不上线，顺延到下次；4 没上线、线上没变；5 上线后不对，已换回旧目录；6 换回也没成功，要人处理。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const catalogLib = require('../core/cli-tools/catalog');
const { shortVersion } = require('../core/cli-tools/versions');

const NAMES = { node: 'Node.js', git: 'Git', claude: 'Claude Code', codex: 'Codex', dsh: 'DSH', pi: 'pi', opencode: 'opencode', hermes: 'Hermes', kimi: 'Kimi Code', qwen: '千问 Qwen Code', zcode: 'ZCode' };
const TIMEOUTS = { busy: 2, live: 2, readback: 2, notify: 2, alert: 2, pushCatalog: 15, sync: 15, pushFiles: 60 };
const RETRY_SECONDS = [30, 60, 120, 240, 300];
const log = (...args) => console.log('[cli-publish]', ...args);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nameOf = id => NAMES[id] || id;

function parseArgs(argv) {
  const o = { buildExit: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 缺少参数`); return v; };
    if (a === '--out') o.out = path.resolve(next());
    else if (a === '--config') o.config = path.resolve(next());
    else if (a === '--key') o.key = path.resolve(next());
    else if (a === '--build-exit') o.buildExit = Number(next());
    else if (a === '--since') { o.since = next(); if (!Number.isFinite(Date.parse(o.since))) throw new Error('--since 不是时间'); }
    else throw new Error('不认识的参数：' + a);
  }
  for (const k of ['out', 'config', 'key']) if (!o[k]) throw new Error('请给出 --' + k);
  return o;
}

// 收齐字节再解码：按块拼字符串会切断汉字；中文 Windows 上的命令常输出 GBK。
function decode(buf) {
  const text = new TextDecoder('utf-8').decode(buf);
  if (!text.includes('\uFFFD')) return text;
  try { return new TextDecoder('gbk').decode(buf); } catch { return text; }
}
// 结束整棵进程树：只结束直接子进程的话，它的下级还占着输出管道，也可能在换回之后继续推新目录。
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}
function runCommand(command, vars = {}, timeoutMs = 2 * 60000, graceMs = 5000) {
  if (!Array.isArray(command) || !command.length) return Promise.resolve({ code: -1, out: '发布配置里缺少这条命令' });
  const [file, ...args] = command.map(x => String(x).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)));
  return new Promise(resolve => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let chunks = [], bytes = 0, done = false, grace = null;
    const add = d => { chunks.push(d); bytes += d.length; while (bytes > 1024 * 1024 && chunks.length > 1) bytes -= chunks.shift().length; };
    const finish = (code, extra = '') => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(grace);
      child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
      resolve({ code, out: (decode(Buffer.concat(chunks)).trim() + extra).slice(-4000), ...(timedOut ? { timedOut: true } : {}) });
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true; killTree(child);
      grace = setTimeout(() => finish(-1, '\n超时，已结束'), graceMs);   // 进程树没清干净也必须返回
    }, timeoutMs);
    child.stdout.on('data', add); child.stderr.on('data', add);
    child.on('error', e => finish(-1, e.message));
    child.on('close', code => finish(timedOut || code === null ? -1 : code, timedOut ? '\n超时，已结束' : ''));
  });
}

const lineOf = c => `${c.id} ${c.version} ${c.files.map(f => f.sha256).join(',')}`;
// 两份目录里的组件是否一致：版本号和每个文件的 sha256。返回不一致的组件编号。
function differs(want, got) {
  const a = want.components.map(lineOf), b = got.components.map(lineOf);
  return [...new Set([...a.filter(x => !b.includes(x)), ...b.filter(x => !a.includes(x))].map(x => x.split(' ')[0]))];
}

// 给人看的失败：reason 是写进简报的固定说法，原始输出只进 result.json 和日志。
class Trouble extends Error { constructor(reason, detail = '') { super(reason); this.reason = reason; this.detail = String(detail); } }
const reasonOf = error => (error instanceof Trouble ? error.reason : '程序内部出错');

function brief(r, now = new Date()) {
  const v = x => shortVersion(x), rep = r.report || {};
  const lines = [`命令行组件周更（${now.getMonth() + 1} 月 ${now.getDate()} 日）`, r.headline];
  const ups = rep.updated || [];
  if (ups.length) lines.push('', r.published ? '已更新：' : '打好了但还没上线：', ...ups.map(u => `- ${nameOf(u.id)}：${u.from ? v(u.from) + ' → ' : '新增 '}${v(u.to)}`));
  const whyHeld = h => (h.reason === 'excluded' ? '发布设置里暂停了它的自动更新'
    : h.reason === 'node-minor' ? `新版 ${v(h.upstream)} 要求的 Node 小版本（${h.nodeNeed}）高于旧版客户端能自动补装的门槛，需先确认客户端覆盖或用 --allow-node-minor 放行` : `新版 ${v(h.upstream)} 变化较大，要先人工试过`);
  const kept = [...(rep.held || []).map(h => `- ${nameOf(h.id)}：留在 ${v(h.version)}。${whyHeld(h)}`),
    ...(rep.failed || []).map(f => `- ${nameOf(f.id)}：${f.keep ? '留在 ' + v(f.keep) : '还没有可用版本'}。${f.stage === '查上游版本' ? '这次没查到新版' : `新版${f.version ? ' ' + v(f.version) + ' ' : ''}没通过${f.stage === '冒烟' ? '启动测试' : '打包'}`}`)];
  if (kept.length) lines.push('', '暂留旧版：', ...kept);
  if (r.next) lines.push('', r.next);
  return lines.join('\n') + '\n';
}

async function publish(o, deps = {}) {
  const cfg = JSON.parse(fs.readFileSync(o.config, 'utf8').replace(/^\uFEFF/, ''));
  const run = deps.run || runCommand, wait = deps.sleep || sleep, clock = deps.now || Date.now;
  const limits = { ...TIMEOUTS, ...(cfg.timeoutMinutes || {}) };
  limits.restoreSync = limits.restoreSync || limits.sync;
  let end = Infinity;   // 总时限，换目录前算出来；换回时的重试不越过它
  const readbackMinutes = cfg.readbackMinutes || 30, retries = (cfg.retrySeconds || RETRY_SECONDS).map(s => s * 1000);
  const key = cfg.publicKey ? catalogLib.publicKey(cfg.publicKey) : catalogLib.publicKey();
  const reportFile = path.join(o.out, 'auto-update-report.json'), components = path.join(o.out, 'components');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15), runDir = path.join(o.out, 'publish', stamp);
  fs.mkdirSync(runDir, { recursive: true });
  const parse = file => { const c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); catalogLib.validateCatalog(c, { key }); return c; };
  const result = { startedAt: new Date().toISOString(), published: false, steps: [] };
  const exec = async (kind, command, vars) => { const r = await run(command, { components, report: reportFile, ...vars }, limits[kind] * 60000); result.steps.push({ kind, code: r.code, ...(r.timedOut ? { timedOut: true } : {}), ...(r.code ? { output: r.out } : {}) }); return r; };
  const step = async (kind, label, vars) => { const r = await exec(kind, cfg[kind === 'restoreSync' ? 'sync' : kind], vars); if (r.code !== 0) throw new Trouble(r.timedOut ? `${label}超时` : `${label}没成功`, r.out); };
  // 短暂断网不该让换回失败：隔一段再试，最后一次的错误才往外抛。
  const persist = async (fn, minutes = 0) => { for (let i = 0; ; i++) { try { return await fn(); } catch (error) { if (i >= retries.length || (minutes && clock() + retries[i] + minutes * 60000 > end)) throw error; log(`${reasonOf(error)}，稍后重试`); await wait(retries[i]); } } };
  const finish = async (code, headline, next, { alert = false, error = null } = {}) => {
    Object.assign(result, { code, headline, next, finishedAt: new Date().toISOString(), ...(error ? { error: { reason: reasonOf(error), detail: error.detail || error.stack || error.message } } : {}) });
    const file = path.join(runDir, 'brief.md'), text = brief(result);
    const save = () => fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    fs.writeFileSync(file, text, 'utf8'); save(); log(text);
    const kind = alert && cfg.alert ? 'alert' : 'notify';
    if (cfg[kind]) { try { await (alert ? persist : f => f())(() => step(kind, '发简报', { brief: file })); } catch { log('简报没发出去'); result.notifyFailed = true; } save(); }
    return result;
  };
  const readLive = async name => { const out = path.join(runDir, name); fs.rmSync(out, { force: true }); await step('live', '读取线上目录', { out }); try { return parse(out); } catch (error) { throw new Trouble('线上目录没通过校验', error.message); } };
  // 等到没有发版在途。查不清也按忙：宁可顺延，不和发版抢。
  const idle = async deadline => {
    for (;;) {
      const r = await exec('busy', cfg.busy, {});
      if (r.code === 0) return true;
      log('正在发版，等：' + (r.out.slice(-200) || '查不清'));
      if (clock() >= deadline) return false;
      await wait((cfg.pollSeconds || 60) * 1000);
    }
  };
  // 读回：每一处都要验签通过、发布时间就是这次的、组件版本和 sha256 全对。
  const readback = async want => {
    const end = clock() + readbackMinutes * 60000;
    if (!Array.isArray(cfg.readback) || !cfg.readback.length) throw new Trouble('没有配置读回核对');
    for (const [i, place] of cfg.readback.entries()) for (;;) {
      const out = path.join(runDir, `readback-${i}.json`); fs.rmSync(out, { force: true });
      let why = '', reason = '没读到';
      const r = await exec('readback', place.command, { out });
      if (r.code !== 0) why = r.out || '读不到';
      else try {
        const got = parse(out), bad = differs(want, got);
        if (got.publishedAt !== want.publishedAt) { why = `publishedAt ${got.publishedAt}`; reason = '还是另一份目录'; }
        else if (bad.length) { why = bad.join(','); reason = bad.map(nameOf).join('、') + ' 和推上去的不一样'; }
      } catch (error) { why = error.message; reason = '没通过校验'; }
      if (!why) { log(`${place.name} 读回一致`); break; }
      if (clock() >= end) throw new Trouble(`上线后核对${place.name}：${reason}`, why);
      await wait((cfg.pollSeconds || 60) * 1000);
    }
  };

  // 打包只有 0（正常）和 2（个别组件没过）算跑成；其他退出码，或报告是以前留下的，都不能拿来上线。
  const began = o.since ? Date.parse(o.since) : clock();
  const notBuilt = detail => finish(4, '这次没跑成，线上组件没有变化。', '打包没有正常完成，详细记录在发布机的运行日志里。', { alert: true, error: new Trouble('打包没跑成', detail) });
  if (o.buildExit !== 0 && o.buildExit !== 2) return notBuilt('打包退出码 ' + o.buildExit);
  let report;
  try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch (error) { return notBuilt(error.message); }
  const reported = Date.parse(report.startedAt);
  if (!Number.isFinite(reported) || reported < (o.since ? began : clock() - 24 * 3600000)) return notBuilt('报告是以前留下的：' + report.startedAt);
  result.report = report;
  if (!report.catalog) return finish(0, (report.held || []).length || report.failed.length ? '这次没有可以自动上线的新版，线上组件没有变化。' : '各组件都已是最新，线上没有变化。');

  // 换目录和全套换回最坏要多久；剩余时间不够就不换，免得换到一半被系统结束。
  const checks = readbackMinutes + limits.readback * (cfg.readback || []).length, tries = retries.length + 1;
  const reserve = (2 * (limits.pushCatalog + checks) + limits.sync + limits.restoreSync + (limits.live + limits.alert) * tries) * 60000 + 2 * retries.reduce((a, b) => a + b, 0);
  end = began + (cfg.budgetMinutes || 450) * 60000;
  const switchBy = end - reserve;
  const deadline = Math.min(clock() + (cfg.waitMinutes || 240) * 60000, switchBy);
  const later = why => finish(3, `新版已打好，但${why}，这次先不上线。`, '线上组件没有变化，下次周更会再试。');
  let target, old;
  try {
    const catalog = path.join(components, 'components.json');
    try { target = parse(catalog); } catch (error) { throw new Trouble('新目录没通过校验', error.message); }
    if (!await idle(deadline)) return later('一直有别的版本在发布');
    old = await readLive('live.json');
    const backup = path.join(o.out, 'backups', `components-${stamp}.json`);
    fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.copyFileSync(path.join(runDir, 'live.json'), backup); result.backup = backup;
    // 打包之后线上又被别人换过：按旧底合并出来的目录会把那次改动盖掉。版本和 sha256 都要对得上。
    const { versions = {}, sha256 = {} } = report.base || {};
    const moved = old.components.filter(c => versions[c.id] !== c.version || sha256[c.id] !== c.files.map(f => f.sha256).join(',')).map(c => c.id).concat(Object.keys(versions).filter(id => !old.components.some(c => c.id === id)));
    if (moved.length) return later(`打包期间线上的 ${[...new Set(moved)].map(nameOf).join('、')} 被别的发布更新过`);
    if (clock() + limits.pushFiles * 60000 > switchBy) return later('剩下的时间不够安全上线');
    await step('pushFiles', '上传安装包', { catalog });
    // 上传可能要很久：换目录前再看一次有没有发版，并确认线上还是刚才那一份。
    if (!await idle(deadline)) return later('一直有别的版本在发布');
    const again = await readLive('live-before-switch.json');
    if (again.signature !== old.signature || again.publishedAt !== old.publishedAt || differs(old, again).length) return later('上传期间线上目录被别的发布更新过');
    if (clock() > switchBy) return later('剩下的时间不够安全上线');
  } catch (error) { return finish(4, '这次没能上线，线上组件没有变化。', `原因：${reasonOf(error)}。`, { alert: true, error }); }

  try {
    await step('pushCatalog', '更换线上目录', { catalog: path.join(components, 'components.json') });
    await step('sync', '同步到下载站');
    await readback(target);
    result.published = true;
    return finish(0, '新版已上线，读回核对一致。');
  } catch (error) {
    log('上线后不对：' + reasonOf(error));
    // 先看线上到底变没变：第一步就断网时线上还是原来那份，不用换回，也不能误报换回失败。
    const now = await persist(() => readLive('live-after-failure.json')).catch(() => null);
    if (now && now.signature === old.signature) return finish(4, '这次没能上线，线上仍是原来的版本，用户不受影响。', `原因：${reasonOf(error)}。`, { alert: true, error });
    if (now && now.signature !== target.signature) return finish(6, '上线没走完，线上目录又被别的发布换过，需要人看一下。', `原因：${reasonOf(error)}。为了不盖掉别人的更新，没有自动换回。`, { alert: true, error });
    try {
      // 客户端只认发布时间更新的目录，原样放回旧文件不生效：旧内容不变，换新的发布时间重签。
      const { signature, ...body } = old;
      const restored = catalogLib.sign({ ...body, publishedAt: new Date(Math.max(Date.now(), Date.parse(target.publishedAt) + 1000)).toISOString() }, crypto.createPrivateKey(fs.readFileSync(o.key)));
      const file = path.join(runDir, 'restore.json'); fs.writeFileSync(file, JSON.stringify(restored, null, 2) + '\n', 'utf8'); parse(file);
      await persist(() => step('pushCatalog', '换回旧目录', { catalog: file }), limits.pushCatalog);
      await persist(() => step('restoreSync', '同步旧目录'), limits.restoreSync);
      await readback(restored);
      result.restored = true;
      return finish(5, '新版上线后核对不通过，已换回原来的版本，用户不受影响。', `原因：${reasonOf(error)}。`, { alert: true, error });
    } catch (again) {
      result.restoreError = { reason: reasonOf(again), detail: again.detail || again.message };
      return finish(6, '新版上线后核对不通过，换回旧版也没成功，需要马上处理。', `原因：${reasonOf(error)}；换回时：${reasonOf(again)}。旧目录的备份在发布机上，位置见这次的运行记录。`, { alert: true, error });
    }
  }
}

async function main() {
  const r = await publish(parseArgs(process.argv.slice(2)));
  process.exitCode = r.code;
}
if (require.main === module) main().catch(error => { console.error('[cli-publish] 没跑成：' + error.message); process.exit(4); });
module.exports = { TIMEOUTS, parseArgs, runCommand, decode, differs, brief, publish };
