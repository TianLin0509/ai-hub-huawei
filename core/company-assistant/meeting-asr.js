'use strict';
// 会议本地转写（2026-11-07 改）：识别引擎换成 SenseVoice（sherpa-onnx，CPU），整套运行环境打成分片离线包放在自家两台下载服务器上。
// 原因：旧安装要现场 pip、连 Hugging Face 和 python.org，公司代理下装不上；旧引擎 Whisper-small 在 2 个 CPU 线程上比实时还慢
// （90 秒录音要 134 秒，带噪声要 299 秒），长会议转写会越积越多。新引擎同一段 7 秒，中文噪声下错字率 32% → 9%（静音处切段后）。
// 每个分片 16 MB 单独核 SHA-256，下好的不再下：公司代理下老服务器约 170 KB/s，断一次不用从头来。期望值随程序发布（meeting-speech-pack.json），
// 服务器上的文件被换掉也装不进去。已经装好旧引擎（Whisper）的机器在新包装好前继续用旧的。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const readline = require('node:readline');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { downloadWithFallback, fmtBytes } = require('../app-update/downloader');
const { resolveFetch } = require('./fetch-util');

const PACK = require('./meeting-speech-pack.json');
// 下载只走公司内源（openx）；内源不生效时（纯 Node 单测）由调用方注入源，默认不提供外网源。
const SOURCES = Object.freeze([]);
const WORKER = path.join(__dirname, '../../scripts/meeting-speech-worker.py');
const LEGACY_WORKER = path.join(__dirname, '../../scripts/meeting-asr-worker.py');
const READY_TIMEOUT_MS = 120000;
const BACKLOG_WARN_THRESHOLD = 3;

const sha256File = file => new Promise((resolve, reject) => {
  const h = createHash('sha256'); fs.createReadStream(file).on('error', reject).on('data', b => h.update(b)).on('end', () => resolve(h.digest('hex')));
});
// 试运行刚结束时，杀毒或索引会扫描刚解出的 exe / dll，整个目录改名报 EPERM（2026-11-28 黄区全新用户首装实测：下载、解压、试运行都过了，
// 最后一步改名失败，289 MB 白下）。进程级改名重试只等约 0.3 秒不够，这里对目录改名多等一会儿，最多约 20 秒。
async function renameDirPatiently(from, to, { tries = 40, delayMs = 500, rename = (a, b) => fs.renameSync(a, b), wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let i = 0; ; i += 1) {
    try { return rename(from, to); }
    catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || i >= tries - 1) throw error;
      await wait(delayMs);
    }
  }
}
const minutes = sec => sec == null ? '' : sec < 90 ? `约 ${Math.max(1, Math.round(sec))} 秒` : `约 ${Math.round(sec / 60)} 分钟`;

class MeetingAsr {
  // 默认 1 线程（2026-12-12 录制减负）：SenseVoice int8 单线程处理 30.6 秒音频约 3.4 秒（快于实时约 9 倍），
  // 启动后设为低于正常优先级让路会议软件；积压超过 3 段只在状态里提示「转写排队 N 段」，不升线程。
  constructor(root, { pack = PACK, sources = SOURCES, fetchImpl, spawnImpl = spawn, setPriorityImpl = os.setPriority, worker = WORKER, threads = 1 } = {}) {
    Object.assign(this, { root, pack, sources, fetchImpl, spawnImpl, setPriorityImpl, worker, threads });
    this.phase = ''; this.progress = null; this.error = ''; this.blocked = false; this.child = null; this.pending = new Map(); this.queue = []; this.seq = 0;
  }
  get home() { return path.join(this.root, 'sv', this.pack.version); }
  get readyFile() { return path.join(this.home, 'ready.json'); }
  get downloads() { return path.join(this.root, 'download', this.pack.version); }
  get total() { return this.pack.files.reduce((n, f) => n + f.size, 0); }
  // 旧引擎：Hub 5.5.31 及以前用 pip 装的 Whisper。新包没装好前继续能用。
  get legacyPython() { const portable = path.join(this.root, 'python', 'python.exe'); return fs.existsSync(path.join(this.root, 'portable-ready')) ? portable : path.join(this.root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'); }
  engine() { return fs.existsSync(this.readyFile) ? 'sensevoice' : fs.existsSync(path.join(this.root, 'ready.json')) ? 'whisper' : ''; }
  workerPid() { return Number(this.child?.pid) > 0 ? Number(this.child.pid) : null; }
  queuedCount() {
    let n = 0;
    for (const j of this.queue) if (!j.caption) n++;
    for (const q of this.pending.values()) if (!q.caption) n++;
    return n;
  }
  status() {
    const engine = this.engine(), queued = this.queuedCount();
    const queueText = queued > BACKLOG_WARN_THRESHOLD ? `转写排队 ${queued} 段` : '';
    return { ready: !!engine, engine, phase: this.phase, progress: this.progress, error: this.error, blocked: this.blocked, sizeText: fmtBytes(this.total),
      upgrade: engine === 'whisper', voiceprint: engine === 'sensevoice' && fs.existsSync(path.join(this.home, 'model', 'voiceprint.onnx')),
      queued, queueText };
  }
  // 新包装好之前，旧引擎照常可用；install() 总是装新包（「重新安装」也走这里）。
  install() {
    if (this.installing) return this.status();
    if (this.engine() === 'sensevoice') return this.status();
    this.closed = false; this.error = ''; this.blocked = false; this.phase = '准备下载本地转写组件';
    // r59：结构化进度给统一进度条（已下/总量/速度/剩余/来源），phase 文本照旧留给旧界面和日志。
    this.progress = { phase: 'connecting', message: '正在连接…' };
    this.installing = this.installPack()
      .then(() => { this.phase = ''; this.progress = null; })
      .catch(e => { this.phase = ''; this.progress = null; this.error = e.blocked ? '下载被公司网络拦下了：确认电脑连着公司网络后再点「重新安装」。' : '安装未完成，可重试：' + e.message; this.blocked = !!e.blocked; })
      .finally(() => { this.installing = null; });
    return this.status();
  }
  async partReady(file, part) {
    try { if (fs.statSync(file).size !== part.size) return false; } catch { return false; }
    return await sha256File(file) === part.sha256;
  }
  async installPack() {
    fs.mkdirSync(this.downloads, { recursive: true });
    const doFetch = resolveFetch(this.fetchImpl), parts = this.pack.files.flatMap(f => f.parts), total = this.total;
    // 剩余时间按这次安装的平均速度估：单片的瞬时速度在代理下忽高忽低，估出来在 9 到 48 分钟间乱跳。
    let done = 0, fetched = 0; const started = Date.now();
    for (const part of parts) {
      const file = path.join(this.downloads, part.file);
      if (!await this.partReady(file, part)) {
        if (this.closed) throw new Error('Hub 已关闭，安装已中断');
        this.abort = new AbortController();
        const result = await downloadWithFallback({ sources: this.sources, version: this.pack.version, dest: file,
          openx: { release: `meeting-asr-${this.pack.version}` }, fetchImpl: doFetch, signal: this.abort.signal,
          expect: { file: part.file, bytes: part.size, sha256: part.sha256 },
          onProgress: p => { const got = done + p.received, rate = (fetched + p.received) / Math.max(1, (Date.now() - started) / 1000); this.phase = `下载本地转写组件 ${fmtBytes(got)} / ${fmtBytes(total)}${fetched + p.received > 2 * 1024 * 1024 ? ' · 还要' + minutes((total - got) / rate) : ''} · ${p.sourceName}`;
            this.progress = { phase: 'downloading', received: got, total, speed: p.speed, etaSec: fetched + p.received > 2 * 1024 * 1024 ? Math.round((total - got) / rate) : null,
              sourceId: p.sourceId, sourceName: p.sourceName };
            require('../app-update/progress-bus').emit('meeting-asr', this.progress); } });
        fetched += part.size;
        if (!result.ok) {
          const blocked = result.attempts.some(a => a.blocked);
          throw Object.assign(new Error(result.attempts.map(a => `${a.name}：${a.reason || '失败'}`).join('；') || '下载失败'), { blocked });
        }
      }
      done += part.size;
    }
    this.phase = '校验并解压组件'; this.progress = { ...(this.progress || {}), phase: 'extracting', step: null, message: '正在校验并解压组件…' }; require('../app-update/progress-bus').emit('meeting-asr', this.progress);
    const stage = this.home + '.staging';
    fs.rmSync(stage, { recursive: true, force: true }); fs.mkdirSync(path.join(stage, 'model'), { recursive: true });
    for (const f of this.pack.files) {
      const out = path.join(stage, f.extract ? f.name : path.join('model', f.name));
      const downloads = this.downloads;
      async function* chunks() { for (const p of f.parts) yield* fs.createReadStream(path.join(downloads, p.file)); }
      await pipeline(Readable.from(chunks()), fs.createWriteStream(out));
      if (await sha256File(out) !== f.sha256) throw new Error(`${f.name} 拼合后校验不一致，请重试`);
      if (f.extract) { await this.unzip(out, path.join(stage, f.extract)); fs.rmSync(out, { force: true }); }
    }
    this.phase = '试运行本地识别'; this.progress = { ...(this.progress || {}), phase: 'probing', message: '正在试运行本地识别…' }; require('../app-update/progress-bus').emit('meeting-asr', this.progress);
    await this.smoke(stage);
    fs.rmSync(this.home, { recursive: true, force: true }); await renameDirPatiently(stage, this.home, this.renameOptions);
    fs.writeFileSync(this.readyFile, JSON.stringify({ version: this.pack.version, engine: this.pack.engine, at: Date.now() }));
    fs.rmSync(path.join(this.root, 'download'), { recursive: true, force: true });
  }
  run(exe, args) {
    return new Promise((resolve, reject) => {
      const p = this.spawnImpl(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.installChild = p; let tail = '';
      for (const s of [p.stdout, p.stderr]) s?.on('data', b => { tail = (tail + b.toString()).slice(-1500); });
      p.on('error', reject); p.on('close', code => { this.installChild = null; code === 0 ? resolve() : reject(new Error(tail.trim() || `退出码 ${code}`)); });
    });
  }
  // Windows 10 1803 起自带 tar.exe；没有时用 PowerShell 解压。
  async unzip(zip, dir) {
    fs.mkdirSync(dir, { recursive: true });
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    try { await this.run(tar, ['-x', '-f', zip, '-C', dir]); return; } catch (e) { if (process.platform !== 'win32') throw e; }
    const q = p => "'" + p.replace(/'/g, "''") + "'";
    const cmd = `Expand-Archive -LiteralPath ${q(zip)} -DestinationPath ${q(dir)} -Force`;
    await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')]);
  }
  smoke(home) {
    return new Promise((resolve, reject) => {
      const p = this.spawnWorker(home); let tail = '';
      const timer = setTimeout(() => { p.kill(); reject(new Error('识别组件启动超时')); }, READY_TIMEOUT_MS);
      p.stderr?.on('data', b => { tail = (tail + b.toString()).slice(-800); });
      readline.createInterface({ input: p.stdout }).on('line', line => { try { if (JSON.parse(line).event === 'ready') { clearTimeout(timer); resolve(); p.kill(); } } catch {} });
      p.on('error', e => { clearTimeout(timer); reject(e); });
      p.on('exit', code => { clearTimeout(timer); reject(new Error(`识别组件没能启动（${code}）：${tail.trim().split('\n').slice(-2).join(' ')}`)); });
    });
  }
  // 脚本在 app.asar 里，Python 读不到，先拷进组件目录。
  spawnWorker(home = this.home, threads = this.threads) {
    const script = path.join(home, 'worker.py'); fs.writeFileSync(script, fs.readFileSync(this.worker));
    return this.spawnImpl(path.join(home, 'python', 'python.exe'), ['-u', '-I', script, path.join(home, 'model')],
      { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', MEETING_ASR_THREADS: String(threads), OMP_NUM_THREADS: String(threads) }, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  // 子进程起来后设为低于正常优先级，避免与视频会议软件抢 CPU；平台不支持或已退出时静默跳过。
  lowerPriority(p) {
    const pid = p?.pid;
    if (!Number.isInteger(pid) || pid <= 0 || typeof this.setPriorityImpl !== 'function') return false;
    const prio = os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10;
    try { this.setPriorityImpl(pid, prio); return true; } catch { return false; }
  }
  ensureWorker(threads = this.threads) {
    if (this.child) return;
    const engine = this.engine();
    if (!engine) throw new Error('本地语音组件尚未准备好；音频已保存，安装后可补转写');
    let p;
    if (engine === 'sensevoice') p = this.spawnWorker(this.home, threads);
    else {
      const script = path.join(this.root, 'worker.py'); fs.copyFileSync(LEGACY_WORKER, script);
      p = this.spawnImpl(this.legacyPython, ['-u', script, path.join(this.root, 'model')], { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', OMP_NUM_THREADS: String(threads) }, stdio: ['pipe', 'pipe', 'pipe'] });
    }
    this.lowerPriority(p);
    this.child = p; this.childEngine = engine; this.childThreads = engine === 'sensevoice' ? threads : this.threads;
    // 换引擎时旧进程晚一步退出：只收拾它自己的请求，不碰新进程上正在跑的那条。
    const rejectAll = e => { if (this.child && this.child !== p) return; this.child = null; for (const q of this.pending.values()) { clearTimeout(q.timer); q.reject(e); } this.pending.clear(); this.pump(); };
    p.on('error', rejectAll); p.on('exit', () => rejectAll(new Error('本地识别进程已停止，音频保留，可重试')));
    p.stderr.on('data', b => { this.workerLog = ((this.workerLog || '') + b.toString()).slice(-2000); });
    readline.createInterface({ input: p.stdout }).on('line', line => {
      let r; try { r = JSON.parse(line); } catch { return; }
      const q = this.pending.get(r.id); if (!q) return;
      this.pending.delete(r.id); clearTimeout(q.timer);
      if (r.error) q.reject(new Error(r.error));
      // 字幕请求回整段文字和语种；旧引擎（Whisper）不认 caption 字段，照常回分句，这里拼成一段、语种留空。
      else if (q.caption) q.resolve(typeof r.text === 'string' ? { text: r.text, lang: r.lang || '' } : { text: (r.segments || []).map(x => x.text).join(' ').trim(), lang: r.lang || '' });
      else q.resolve(r.segments);
      this.pump();
    });
  }
  // 识别进程一次只处理一条（同一进程按顺序读 stdin）。请求先进队列、进程空了再发下一条，
  // 实时字幕的短句（caption）插到会议转写段前面：转写段 8–20 秒、晚几秒无所谓，字幕要在说完 2 秒左右出来。
  // 字幕句在队列里等太久（captionWaitMs）就丢掉，免得积压后显示很久以前的话；转写段从不丢。
  // threads：识别线程数，低开销录制档的会议传 1（2026-11-30 实测 8–20 秒的段 1 线程耗时仍只有段长的 1/8～1/10，
  // 每秒音频少花约 30% CPU、同一时刻只占 1 个核）；不传用默认 2。和正在跑的进程不同时，下一条开跑前换进程（约 2 秒载入）。
  transcribe(file, { voiceprint = false, caption = false, captionWaitMs = 8000, threads } = {}) {
    return new Promise((resolve, reject) => {
      const job = { file, voiceprint, caption, threads: Number.isFinite(Number(threads)) && Number(threads) >= 1 ? Math.min(16, Math.round(Number(threads))) : this.threads, resolve, reject, at: Date.now() };
      if (caption) {
        // 字幕句按到达顺序排在所有转写段前面。
        const firstNormal = this.queue.findIndex(j => !j.caption);
        this.queue.splice(firstNormal < 0 ? this.queue.length : firstNormal, 0, job);
        job.stale = setTimeout(() => { const k = this.queue.indexOf(job); if (k >= 0) { this.queue.splice(k, 1); reject(Object.assign(new Error('识别排队太久，这句字幕跳过'), { code: 'CAPTION_STALE' })); } }, captionWaitMs);
      } else this.queue.push(job);
      this.pump();
    });
  }
  pump() {
    if (this.pending.size || !this.queue.length) return;
    const job = this.queue.shift(); clearTimeout(job.stale);
    try {
      // 新包装好后，正在跑的旧引擎进程在下一段时换掉。
      if (this.child && this.childEngine !== this.engine()) { this.child.kill(); this.child = null; }
      // 线程数不同（低开销档和正常档的会议交替）：旧引擎不认线程设置，不为它换进程。
      else if (this.child && this.childEngine === 'sensevoice' && this.childThreads !== job.threads) { this.child.kill(); this.child = null; }
      this.ensureWorker(job.threads);
    } catch (e) { job.reject(e); this.pump(); return; }
    const id = ++this.seq, timer = setTimeout(() => { this.child?.kill(); }, job.caption ? 60000 : 10 * 60000);
    this.pending.set(id, { resolve: job.resolve, reject: job.reject, timer, caption: job.caption });
    this.child.stdin.write(JSON.stringify(job.caption ? { id, file: job.file, caption: true } : { id, file: job.file, voiceprint: job.voiceprint }) + '\n');
  }
  close() { this.closed = true; for (const j of this.queue.splice(0)) { clearTimeout(j.stale); j.reject(new Error('Hub 已关闭')); } this.abort?.abort(); if (this.child) this.child.kill(); this.child = null; if (this.installChild) this.installChild.kill(); }
}
module.exports = { MeetingAsr, SOURCES, PACK, renameDirPatiently };
