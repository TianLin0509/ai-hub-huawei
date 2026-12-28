'use strict';

// 内源只读文件接口与技能市场共用当前用户的登录。固定到一次提交，不解析第三方安装命令。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { codehubIssue: site } = require('../app-update/openx-config');
const { downloadWithFallback } = require('../app-update/downloader');
const { openMarketPage } = require('./market-page');
const { hasScriptFile } = require('../community-plaza/catalog');
const { resolve, descriptor, repos } = require('./inner-catalog');
const ledger = require('./cloud-ledger');
const installer = require('./installer');
const { skillEntry } = require('./target-check');

const { inspect, limit: MAX_ENTRIES, invalid, unsupported } = require('./inner-policy');
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
const hash = (algo, bytes) => crypto.createHash(algo).update(bytes).digest('hex');
const objectId = bytes => hash('sha1', Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes]));
const OID = /^[0-9a-f]{40}$/;
const MAX_MS = 150000;
const login = '请先在技能页登录公司内源，再重试';
const tooLarge = '单个附件过大，请到内源仓库安装';
const tooMany = '该技能有超过 400 项附件，请到原仓库查看安装要求';
const tooBig = '该技能超过 32 MB，请到原仓库查看安装要求';
const moved = '内源技能已移动，请刷新目录后重试';
const network = '内源暂时不可用，请检查公司网络后重试';
const saveFailed = '内源文件未能保存，请检查可用空间后重试';
// 登录中心会统一处理未捕获异常。在回调里只回传程序自带的提示，外部错误和路径不透出。
const publicErrors = new Set([login, tooLarge, tooMany, tooBig, moved, network, saveFailed, invalid, unsupported]);

// 在已有的同源页面中执行。不接收调用者提供的网址、脚本或请求头。
async function readOnPage(origin, url, limit) {
  if (location.origin !== origin || new URL(url).origin !== origin) return { auth: true };
  const r = await fetch(url, { credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (r.type === 'opaqueredirect' || r.status === 401 || r.status === 403) return { auth: true };
  if (!r.ok) return { status: r.status };
  if (Number(r.headers.get('content-length')) > limit) return { large: true };
  const text = await r.text();
  if (text.length > limit) return { large: true };
  if (/^\s*</.test(text)) return { auth: true };
  return { value: JSON.parse(text), total: Number(r.headers.get('X-Total')) };
}

function reader(page, repo, signal) {
  return async suffix => {
    signal.throwIfAborted();
    const url = site.origin + '/api/v4/projects/' + repo + '/repository/' + suffix;
    const args = [site.origin, url, MAX_FILE * 1.5 + 8192].map(v => JSON.stringify(v)).join(',');
    const ev = await page.send('Runtime.evaluate', { expression: '(' + readOnPage.toString() + ')(' + args + ')',
      awaitPromise: true, returnByValue: true }, 25000);
    signal.throwIfAborted();
    const value = ev?.result?.result?.value;
    if (value?.auth) throw Error(login);
    if (value?.large) throw Error(tooLarge);
    if (value?.status === 404) throw Error(moved);
    if (!value?.value) throw Error(network);
    return { ...value, url };
  };
}

async function manifest(ref, read) {
  const branch = await read('branches/master');
  const commit = branch.value?.commit?.id;
  if (!OID.test(commit)) throw Error(invalid);
  const rows = [];
  let total, offset = 0;
  for (let page = 1; ; page++) {
    const part = await read('tree?recursive=true&per_page=100&ref=' + commit + '&path=' + encodeURIComponent(ref.folder) + '&page=' + page);
    if (!Number.isSafeInteger(part.total) || part.total < 1 || (total != null && total !== part.total)) throw Error(invalid);
    total = part.total;
    if (total > MAX_ENTRIES) throw Error(tooMany);
    if (!Array.isArray(part.value) || part.value.length !== Math.min(100, total - offset)) throw Error(invalid);
    offset += part.value.length;
    for (const row of part.value) {
      if (typeof row?.path !== 'string' || !row.path.startsWith(ref.folder + '/')) throw Error(invalid);
      const rel = row.path.slice(ref.folder.length + 1);
      if (row.type === 'blob' && !OID.test(row.id)) throw Error(invalid);
      rows.push({ rel, path: row.path, id: row.id, type: row.type, mode: row.mode });
    }
    if (offset === total) break;
  }
  return { files: inspect(rows), commit };
}

function checkedFile(file, raw) {
  if (raw?.file_path !== file.path || raw.blob_id !== file.id || raw.encoding !== 'base64'
    || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > MAX_FILE || typeof raw.content !== 'string'
    || raw.content.length > MAX_FILE * 1.5 || !/^[0-9a-f]{64}$/.test(raw.content_sha256)) throw Error(invalid);
  const content = Buffer.from(raw.content, 'base64');
  if (content.length !== raw.size || objectId(content) !== file.id || hash('sha256', content) !== raw.content_sha256) throw Error(invalid);
  if (!/\.(png|webp|jpe?g)$/i.test(file.rel)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    if (text.includes('\0') || hasScriptFile([{ rel: file.rel, content: text }])) throw Error(unsupported);
    if (file.rel === 'SKILL.md' && !text.trim()) throw Error(invalid);
  }
  return content;
}

// CodeHub 的文件接口把内容和服务端校验值一起返回。将同一份内源响应送入统一下载器，
// 不再开第二条网络请求。安装过程不运行仓库中的任何代码。
async function materialize(dir, ref, read, task, signal) {
  const { files, commit } = await manifest(ref, read);
  let total = 0;
  for (const [index, f] of files.entries()) {
    task?.check();
    signal.throwIfAborted();
    task?.progress('正在核对内源文件 ' + (index + 1) + ' / ' + files.length, Math.max(5, files.length - index));
    const { value: raw, url } = await read('files/' + encodeURIComponent(f.path) + '?ref=' + commit);
    const buf = checkedFile(f, raw);
    total += buf.length;
    if (total > MAX_TOTAL) throw Error(tooBig);
    const dest = path.join(dir, f.rel);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const result = await downloadWithFallback({
      sources: [{ id: 'codehub', name: '内源仓库', url }], version: commit,
      expect: { file: path.basename(dest), bytes: buf.length, sha256: raw.content_sha256 },
      dest, signal, openx: false, fetchImpl: async requested => {
        if (requested !== url || new URL(url).origin !== site.origin) throw Error(invalid);
        return new Response(buf, { headers: { 'content-length': String(buf.length) } });
      },
    });
    if (!result.ok) { signal.throwIfAborted(); throw Error(saveFailed); }
  }
  return { commit, count: files.length, bytes: total };
}

function exists(file) {
  try { fs.lstatSync(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
function eligible(service, ids) {
  const all = service.targets();
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !all.some(t => t.id === id))) throw Error('请选择有效的安装位置');
  return all.filter(t => ids.includes(t.id));
}

async function publish(service, ref, dir, ids, task, signal) {
  return installer.serializeLedgerWrite(service.dataDir, async () => {
    const targets = eligible(service, ids);
    const installed = [], skipped = [], writtenHashes = new Map();
    const before = ledger.snapshotBefore(ref.name, targets);
    const sourceHash = ledger.fingerprint(dir);
    if (!sourceHash || !skillEntry(fs, dir)) throw Error(invalid);
    // 与下载分开。等待期间用户可能已经在目标工具里自行装好，已有目录一律保留。
    for (const t of targets) {
      const dest = path.join(t.dir, ref.name);
      const skip = reason => skipped.push({ target: t.id, reason });
      if (!t.present) { skip('未检测到 ' + t.label); continue; }
      if (signal.aborted || task?.cancelled) { skip('已取消，未写入'); continue; }
      let scratch;
      try {
        if (installer.targetChainProblem(fs, t.dir, dest)) { skip('安装目录含链接，未写入'); continue; }
        if (before.has(t.id) || exists(dest)) { skip('已有同名目录，保留了原文件'); continue; }
        task?.begin('正在写入 ' + t.label, 5);
        fs.mkdirSync(t.dir, { recursive: true });
        scratch = fs.mkdtempSync(path.join(t.dir, '.hub-inner-'));
        const stage = path.join(scratch, 'payload');
        await fs.promises.cp(dir, stage, { recursive: true, force: false, errorOnExist: true });
        if (signal.aborted || task?.cancelled) { skip('已取消，未写入'); continue; }
        if (exists(dest) || installer.targetChainProblem(fs, t.dir, dest) || ledger.fingerprint(stage) !== sourceHash) {
          skip('目标目录已变化，保留了原文件'); continue;
        }
        const dshName = t.id === 'dsh' ? require('./dsh-target').adaptStagedName(stage, ref.name) : '';
        const writtenHash = dshName ? ledger.fingerprint(stage) : sourceHash;
        if (!writtenHash) throw Error(invalid);
        task?.check();
        fs.renameSync(stage, dest);
        writtenHashes.set(t.id, writtenHash);
        installed.push({ target: t.id, dir: dest, ...(dshName ? { dshName } : {}) });
      } catch (e) {
        if (signal.aborted || task?.cancelled) skip('已取消，未写入');
        else if (t.id === 'dsh' && /^DSH /.test(e.message)) skip(e.message);
        else skip('无法写入 ' + t.label + '，请检查磁盘和权限（' + (e.code || '写入失败') + '）');
      }
      finally {
        if (scratch) {
          try {
            if (installer.targetChainProblem(fs, t.dir, scratch)) throw Error('安装目录已变化');
            fs.rmSync(scratch, { force: true, recursive: true, maxRetries: 3 });
          } catch (err) { service.log('内源安装暂存目录未清理：' + (err.code || '目录已变化')); }
        }
      }
    }
    if (!installed.length) throw Error(skipped[0]?.reason || '没有可写入的安装位置');
    try {
      const owned = ledger.recordInstall(service.dataDir, ref.name, installed, targets, before, { source: 'inner' });
      if (owned.recorded.length !== installed.length) throw Error('未能记下全部安装位置');
      return { installed, skipped, owned };
    } catch (e) {
      const kept = [];
      for (const item of installed) {
        try {
          if (installer.targetChainProblem(fs, item.dir) || ledger.fingerprint(item.dir) !== writtenHashes.get(item.target)) kept.push(item.target);
          else fs.rmSync(item.dir, { recursive: true, maxRetries: 3 });
        } catch { kept.push(item.target); }
      }
      throw Error('未能保存安装记录，' + (kept.length ? '请检查这些位置：' + kept.join('、') : '已撤回本次写入'));
    }
  });
}

async function installInner(service, id, ids, task) {
  const cloud = service.cloud;
  if (!cloud?.status().enabled) throw Error('请在公司版技能市场使用内源安装');
  const ref = resolve(cloud, id);
  if (descriptor({ ...ref, source: 'inner', kind: 'skill', repoName: repos.find(x => x.id === ref.repo)?.label })?.id !== id)
    throw Error(invalid);
  if (!eligible(service, ids).some(t => t.present)) throw Error('请先在启动中心打开一次要使用的工具');
  const center = cloud.centerFn();
  if (!center?.withPage) throw Error(login);
  const timeout = AbortSignal.timeout(MAX_MS);
  const signal = task?.signal ? AbortSignal.any([task.signal, timeout]) : timeout;
  task?.progress('正在读取内源技能包', 30);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'hub-inner-skill-'));
  try {
    const r = await center.withPage({ feature: 'skill-plaza-inner', signal }, async page => {
      try {
        const failure = await openMarketPage(page, site.repoUrl, '内源仓库', signal);
        if (failure) return failure;
        return { ok: true, ...(await materialize(dir, ref, reader(page, ref.repo, signal), task, signal)) };
      } catch (e) {
        const error = publicErrors.has(e?.message) ? e.message : e?.code === 'ENOSPC' ? saveFailed : network;
        return { ok: false, needsLogin: error === login, error };
      }
    });
    signal.throwIfAborted();
    if (!r?.ok) throw Error(r?.needsLogin ? login : r?.error || '内源技能未下载完整，请检查公司网络后重试');
    const result = await publish(service, ref, dir, ids, task, signal);
    service.changed();
    try { service.onChanged({ op: 'import', id, ok: true }); } catch (e) { service.log('内源安装通知失败：' + e.message); }
    return result;
  } catch (e) {
    if (timeout.aborted) throw Error('内源响应超时，请检查网络并重新扫描');
    if (signal.aborted) throw Error('已取消安装');
    throw e;
  } finally {
    try { fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 }); }
    catch (e) { service.log('内源临时目录未清理：' + e.code); }
  }
}

module.exports = { installInner, manifest, checkedFile, materialize, publish };
