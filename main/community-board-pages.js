'use strict';
// 社区黑板写到内源 Pages（2026-11-29）：收件机每次发黑板时，把同一份快照提交到代码仓 hub-pages 分支的 community-board.json，
// 内源 Pages 自动重建后匿名可读（黄区、绿区都通），客户端不用登录就能看到在线人数、分区人数和排行榜。
// 做法与发版流水线的 openx/pages-commit.js 相同：用本机已登录的 codehub-cli 调代码仓的提交接口；本机没装或没登录就如实返回原因，
// 不影响原来写内源发布描述的那条路。内容只有黑板快照（匿名昵称、桌宠、等级、人数），与内源发布里写的一致。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

function findCli(env = process.env) {
  const base = path.join(env.APPDATA || '', 'npm', 'node_modules', '@codehub', 'codehub-cli');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin || {})[0];
    if (!bin) return '';
    const file = path.join(base, bin);
    return fs.existsSync(file) ? file : '';
  } catch { return ''; }
}

// 用当前程序当 Node 运行 codehub-cli（Electron 里设 ELECTRON_RUN_AS_NODE），隐藏窗口。
function defaultRun(args, { env = process.env, timeoutMs = 120000, signal = null } = {}) {
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve({ code: 'ABORT_ERR', stdout: '', stderr: '已取消' });
    execFile(process.execPath, args, { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => resolve({ code: error ? (error.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function createPagesBoardWriter({ openx, env = process.env, run = defaultRun, cliFinder = findCli, tmpDir = os.tmpdir(), logger = console, timeoutMs = 120000 } = {}) {
  const repo = openx && openx.pagesRepo;
  let seq = 0;
  async function write(content, { signal = null } = {}) {
    if (signal && signal.aborted) return { ok: false, reason: '已取消' };
    if (!repo || !Number(repo.id) || !repo.branch || !repo.file) return { ok: false, reason: '未配置 Pages 代码仓' };
    if (!content) return { ok: false, reason: '黑板为空' };
    const cli = cliFinder(env);
    if (!cli) return { ok: false, reason: '本机没有 codehub-cli' };
    const body = path.join(tmpDir, `hub-community-board-pages-${process.pid}-${Date.now()}-${++seq}.json`);
    const once = async action => {
      fs.writeFileSync(body, JSON.stringify({ branch: repo.branch, commit_message: 'community-board: 社区黑板', actions: [{ action, file_path: repo.file, content }] }));
      const r = await run([cli, 'api', 'POST', `/api/v4/projects/${Number(repo.id)}/repository/commits`, '--input', body, '-H', 'open'], { env, timeoutMs, signal });
      let j = null; try { j = JSON.parse(r.stdout); } catch { /* 不是 JSON */ }
      const id = j && j.body && j.body.id;
      return { id: id ? String(id).slice(0, 12) : '', text: (r.stdout + r.stderr).slice(0, 300) };
    };
    try {
      let r = await once('update');
      // 分支上还没有这个文件时改为新建；其他失败保留原始报错。
      if (!r.id && !(signal && signal.aborted) && /not exist|doesn't exist|不存在|not found/i.test(r.text)) r = await once('create');
      if (signal && signal.aborted) return { ok: false, reason: '已取消' };
      if (r.id) return { ok: true, commit: r.id };
      logger.warn?.('[community-board] Pages 提交失败：', r.text.replace(/\s+/g, ' ').slice(0, 160));
      return { ok: false, reason: 'Pages 提交失败：' + r.text.replace(/\s+/g, ' ').slice(0, 120) };
    } catch (e) {
      return { ok: false, reason: 'Pages 提交出错：' + (e && e.message ? e.message : String(e)).slice(0, 120) };
    } finally {
      try { fs.unlinkSync(body); } catch { /* 已删 */ }
    }
  }
  return { write };
}

module.exports = { createPagesBoardWriter, findCli };
