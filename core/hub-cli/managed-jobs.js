'use strict';
// 每个作业独立记录。只有发起实例巡检，恢复时只接手已退出实例的记录，绝不重放命令。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { acquireLock, releaseLock } = require('../file-lock');
const { duration, running, reminder, trigger } = require('./wake-me');

const DAY = 86400000;
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
function createManagedJobs({ dataDir, now, arm, note, deliver, target, logger }) {
  const root = path.join(dataDir, 'hub-cli', 'jobs');
  const queue = path.join(root, 'active');
  const active = new Map();
  const folder = j => path.join(root, j.id);
  const record = j => path.join(folder(j), 'state.json');
  const marker = j => path.join(queue, j.id);
  const read = id => JSON.parse(fs.readFileSync(record({ id }), 'utf8'));
  function save(j) {
    const file = record(j);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j));
    fs.renameSync(tmp, file);
    if (j.state !== 'running' && !j.pending) {
      active.delete(j.id);
      try { fs.unlinkSync(marker(j)); } catch {}
    }
  }
  function start() {
    if (!fs.existsSync(queue)) return;
    for (const id of fs.readdirSync(queue).filter(validId)) {
      const lock = path.join(folder({ id }), 'claim.lock');
      const fd = acquireLock(lock, { retries: 0 });
      if (fd == null) continue;
      try {
        const j = read(id);
        if (j.id !== id || (j.owner !== process.pid && running(j.owner))) continue;
        j.owner = process.pid;
        active.set(id, j);
        save(j);
      } catch (e) { logger.warn?.('[hub-job] 恢复失败', id, e.code); }
      finally { releaseLock(fd, lock); }
    }
    if (active.size) arm();
  }
  function register(sid, type, fields) {
    if ([...active.values()].filter(j => j.sid === sid && j.type === type).length >= 8) throw Error('本会话已有 8 项待处理，请先核对已有任务');
    const j = { id: randomUUID(), sid, type, owner: process.pid, startedAt: now(), state: 'running', ...fields };
    fs.mkdirSync(queue, { recursive: true });
    fs.mkdirSync(folder(j));
    save(j);
    fs.writeFileSync(marker(j), '', { flag: 'wx' });
    active.set(j.id, j);
    arm();
    return j;
  }
  function run(sid, args, cwd) {
    if (typeof args.cmd !== 'string' || !args.cmd.trim() || args.cmd.includes('\0')) throw Error('请给出 --cmd 命令');
    const dir = path.resolve(args.cwd || cwd || '.');
    if (process.platform === 'win32' && dir.startsWith('\\\\')) throw Error('作业目录必须在本机');
    if (!fs.statSync(dir).isDirectory()) throw Error('工作目录不可用');
    const timeout = args.timeout == null ? 0 : duration(args.timeout);
    if (timeout > 2147483647) throw Error('最长超时为 596 小时');
    const j = register(sid, 'job', {
      title: String(args.title || '后台作业').replace(/\s+/g, ' ').slice(0, 120),
      heartbeatMs: duration(args.heartbeat ?? '30m'), timeout, heartbeatAt: now(),
    });
    j.logPath = path.join(folder(j), 'output.log');
    let fd;
    try {
      fd = fs.openSync(j.logPath, 'wx');
      // 只传运行命令所需的系统环境，不传 Hub 身份、模型账号、代理或上一会话的启动参数。
      const env = { ELECTRON_RUN_AS_NODE: '1', HUB_JOB_CMD: args.cmd, HUB_JOB_TIMEOUT: String(timeout) };
      for (const key of Object.keys(process.env)) {
        if (/^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PSMODULEPATH|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG)$/i.test(key)) env[key] = process.env[key];
      }
      const child = spawn(process.execPath, [require.resolve('./job-runner'), folder(j)], {
        cwd: dir, windowsHide: true, stdio: ['ignore', fd, fd], env,
      });
      child.once('error', () => { j.spawnFailed = true; });
      child.unref();
      j.pid = child.pid;
      save(j);
      return { id: j.id, pid: j.pid, logPath: j.logPath, state: j.state };
    } catch (e) {
      if (!j.pid) {
        j.state = 'failed';
        j.finishedAt = now();
        j.delivery = 'reported';
        save(j);
        throw e;
      }
      throw Error('作业已启动，状态写入失败，请勿重跑。作业编号 ' + j.id);
    } finally { if (fd != null) fs.closeSync(fd); }
  }
  function invoke(sid, type, args, cwd) {
    if (type === 'job' && args.sub === 'run') return run(sid, args, cwd);
    if (type === 'wake-me' && !args.sub) {
      const j = register(sid, type, reminder(args, now()));
      return { id: j.id, title: j.title, deadline: j.deadline };
    }
    if (args.sub === 'list') {
      if (!fs.existsSync(root)) return [];
      const rows = [];
      for (const id of fs.readdirSync(root).filter(validId)) {
        try {
          const j = read(id);
          if (j.sid === sid && j.type === type) rows.push(j);
        } catch {}
      }
      return rows.sort((a,b) => b.startedAt - a.startedAt).slice(0, 100);
    }
    const j = validId(args.id) && (active.get(args.id) || (fs.existsSync(record({ id: args.id })) && read(args.id)));
    if (!j || j.type !== type || j.sid !== sid) throw Error('找不到本会话的任务');
    if (args.sub === 'show') return { ...j };
    if (j.owner !== process.pid && running(j.owner)) throw Error('请在发起任务的窗口操作');
    if (args.sub === 'ack' && type === 'job') {
      if (j.state === 'running' && !j.stalledAt) throw Error('作业尚无异常');
      j.ackAt = now();
      delete j.pending;
    } else if (args.sub === 'cancel') {
      if (j.state !== 'running') throw Error('任务已结束');
      if (type === 'job') {
        try { fs.writeFileSync(path.join(folder(j), 'stop'), 'cancelled', { flag: 'wx' }); }
        catch (e) {
          if (e.code !== 'EEXIST') throw e;
          // 上回停止失败，修改时间通知仍持有进程句柄的执行器重试，不从旧 PID 推断归属。
          if (fs.existsSync(path.join(folder(j), 'stop-error'))) {
            const at = new Date();
            fs.utimesSync(path.join(folder(j), 'stop'), at, at);
          }
        }
        j.cancelRequested = true;
      } else { j.state = 'cancelled'; delete j.message; }
      delete j.pending;
    } else throw Error('未知的后台任务操作');
    save(j);
    return { id: j.id, state: j.state, cancelRequested: j.cancelRequested, ackAt: j.ackAt };
  }
  function alert(j, reason, quiet = false) {
    const text = j.type === 'wake-me' ? '【本会话提醒 · ' + reason + '】\n' + j.message
      : '【本机作业】' + reason + ' · ' + j.title + '。用 hub job show --id ' + j.id + ' 查看详情。';
    j.pending = { text, quiet, at: now(), submissionId: randomUUID() };
    delete j.message;
    delete j.ackAt;
    save(j);
  }
  function stopSession(sid) {
    for (const j of active.values()) {
      if (j.sid !== sid) continue;
      if (j.type === 'wake-me') { j.state = 'cancelled'; delete j.message; }
      j.silent = true;
      delete j.pending;
      save(j);
    }
  }
  async function check(j) {
    if (j.type === 'wake-me') {
      const reason = trigger(j, now());
      if (reason) { j.state = 'due'; alert(j, reason); }
      return;
    }
    let result;
    try { result = JSON.parse(await fs.promises.readFile(path.join(folder(j), 'exit.json'), 'utf8')); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!j.spawnFailed && running(j.pid)) {
        if (fs.existsSync(path.join(folder(j), 'stop-error'))) {
          if (!j.stopError) { j.stopError = true; alert(j, '未能确认进程已停止，请核实'); }
          return;
        }
        const stat = await fs.promises.stat(j.logPath);
        if (stat.size && stat.mtimeMs > j.heartbeatAt) {
          j.heartbeatAt = stat.mtimeMs;
          if (j.stalledAt) { delete j.stalledAt; delete j.pending; }
          save(j);
        }
        if (!j.cancelRequested && !j.stalledAt && now() - j.heartbeatAt >= j.heartbeatMs) {
          j.stalledAt = now();
          alert(j, '长时间没有新输出，请检查进度，勿重复启动');
        }
        return;
      }
      // 读取退出记录与进程退出可能交错，下一拍确认，不重新执行。
      if (!j.missingSince) { j.missingSince = now(); return; }
      result = { code: null };
    }
    j.exitCode = result.code;
    j.finishedAt = now();
    j.state = result.stopped === 'cancelled' ? 'cancelled' : result.stopped === 'timeout' ? 'timeout'
      : result.code === 0 ? 'succeeded' : result.code == null ? 'lost' : 'failed';
    if (j.state === 'cancelled') { delete j.pending; save(j); return; }
    alert(j, ({ timeout: '执行超时', succeeded: '执行成功', lost: '未取得退出码，请核实', failed: '执行失败，退出码 ' + j.exitCode })[j.state], j.state === 'succeeded');
  }
  async function dispatch(j) {
    const p = j.pending;
    if (!p) return;
    const status = j.silent ? 'stopped' : target(j.sid);
    if (status === 'stopped' || now() - p.at >= DAY) {
      j.delivery = 'expired';
    } else if (p.quiet) {
      j.note = p.text; // 单会话无需等待其他会话发话，可直接从 list / show 读取。
      try { note(j.sid, p.text, j); j.delivery = 'noted'; }
      catch { j.delivery = 'note-failed'; logger.warn?.('[hub-job] 留言未入箱，结果仍可查看', j.id); }
    } else {
      if (status !== 'ready') return;
      const r = await deliver({ sessionId: j.sid, text: p.text, submissionId: p.submissionId, noQueue: true,
        attempted: !!p.attempted, beforeWrite: () => {
          if (j.pending !== p || target(j.sid) !== 'ready') return false;
          p.attempted = true;
          p.attemptedAt = now();
          save(j);
          return true;
        } });
      if (j.pending !== p) return;
      if (r.state === 'busy') return;
      if (r.state === 'retry') {
        delete p.attempted;
        p.retries = (p.retries || 0) + 1;
        if (p.retries < 3) { save(j); return; }
        r.state = 'failed';
      }
      if (r.state === 'unconfirmed') {
        p.attemptedAt ??= now();
        if (now() - p.attemptedAt < 120000) return;
      }
      j.delivery = r.state;
    }
    delete j.pending;
    save(j);
  }
  async function poll() {
    for (const j of [...active.values()]) {
      try {
        if (j.state === 'running') await check(j);
        if (j.pending) await dispatch(j);
        else if (j.state !== 'running' && active.has(j.id)) save(j);
      } catch (e) { logger.warn?.('[hub-job] 巡检失败', j.id, e.code); }
    }
  }
  return { start, stopSession, invoke, poll, active: () => active.size > 0 };
}
module.exports = { createManagedJobs };
