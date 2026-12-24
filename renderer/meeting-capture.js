'use strict';
const { MeetingRecorder } = require('./meeting-recorder');
const { CaptionSplitter } = require('./meeting-caption-splitter');
const { createSoundClock, shouldAutoStop, AUTO_STOP_QUIET_MS, LONG_QUIET_MS } = require('./meeting-auto-stop');
function wavBuffer(samples, rate) {
  const ab = new ArrayBuffer(44 + samples.length * 2), b = Buffer.from(ab);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return ab;
}
function wav(samples, rate) {
  return Buffer.from(wavBuffer(samples, rate)).toString('base64');
}
async function canvasToJpegBuffer(canvas) {
  const blob = await new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('截图编码失败'))), 'image/jpeg', 0.9));
  const raw = await blob.arrayBuffer();
  return raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
}
function distance(a, b) { if (!a || !b || a.length !== b.length) return Infinity; let sum = 0; for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]); return sum / a.length; }
// 同一页上的小变化（PPT 逐条出现、批注、高亮）：变化像素少于 3%、平均差也小，服务端会用它覆盖上一张而不是新增（2026-10-25）。
function minorChange(a, b) { if (!a || !b || a.length !== b.length) return false; let pixels = 0; for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 24) pixels++; return pixels / a.length < 0.03 && distance(a, b) < 6; }
function changed(a, b) { if (!a || !b) return true; let pixels = 0; for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 24) pixels++; return distance(a, b) >= 3 || pixels / a.length > 0.002; }
// 语音分段：在说话停顿处切（2026-11-07）。原来固定 15 秒硬切会把一个词切成两半，两边都识别错；
// 合成会议音频上，噪声条件下错字率 18% → 9%。8 秒后遇到安静的 256 毫秒就切，最长 20 秒（识别模型一次最好不超过 30 秒）。
// 「安静」相对本路的底噪判断：底噪取最近的最小音量，慢慢回升，适应开着空调或风扇的会议室。
// 采集上限 1920×1080（2026-11-30 实测）：4K 屏原样采集时整套 Hub 录制占 1.2 个核、多 830 MB 内存，H.264 编码走的是软件编码；
// 加上限后同一台机器同一屏降到 0.5 个核、多 400 MB。只给上限不给下限：按比例缩小、不放大、不加黑边，1080p 及以下的屏和窗口不变。
const CAPTURE_MAX = Object.freeze({ maxWidth: 1920, maxHeight: 1080 });
// 录制档位（2026-11-30；2026-12-12 降帧减负）：开始前选，录制中不换，续录沿用原档。
// normal：1080p 上限、每秒 5 帧、1.2 Mbps，精选画面每秒比一次；
// low「低开销」：画面 720p 上限、每秒 2 帧、录像码率 0.5 Mbps，精选画面每 2 秒比一次；声音和转写不受影响。
// 低开销档的页面预览不播实时视频，改成每 2 秒画一张静态画面（drawStill）：同轮对比实时预览要多占 GPU 和渲染进程 15～20 个点。
// frameEvery：每几秒（心跳几次）比一次画面、刷一次静态预览，心跳本身仍每秒一次。
const CAPTURE_PROFILES = Object.freeze({
  normal: Object.freeze({ ...CAPTURE_MAX, maxFrameRate: 5, videoBitsPerSecond: 1200000, frameEvery: 1 }),
  low: Object.freeze({ maxWidth: 1280, maxHeight: 720, maxFrameRate: 2, videoBitsPerSecond: 500000, frameEvery: 2 }),
});
const captureProfile = lowOverhead => lowOverhead ? CAPTURE_PROFILES.low : CAPTURE_PROFILES.normal;
const CUT_MIN_S = 8, CUT_MAX_S = 20;
// 设备残留（2026-12-05 群反馈「共享设备被占用」，重启 Hub 才好）：采集流挂在主窗口里，哪一次没停干净，设备就一直被 Hub 自己占着。
// LIVE 登记本窗口所有还握着设备的采集；打开失败且是「被占用 / 启动超时」时，先停掉不在 keep 里的 Hub 自己的残留，再重试一次。
// 只停本窗口自己拿到的媒体轨道，不碰任何别的程序。
const LIVE = new Set();
const BUSY_ERRORS = new Set(['NotReadableError', 'AbortError', 'TrackStartError']);
const OPEN_TIMEOUT_MS = 20000;
const isBusy = e => !!e && (BUSY_ERRORS.has(e.name) || e.code === 'MEETING_OPEN_TIMEOUT');
const stopStream = s => { for (const t of s?.getTracks?.() || []) { try { t.onended = null; t.stop(); } catch (_) { /* 已停 */ } } };
function releaseStale(keep = []) {
  const kept = new Set(keep.filter(Boolean)); let released = 0;
  for (const c of [...LIVE]) {
    if (kept.has(c)) continue;
    LIVE.delete(c); if (c.releaseDevices()) released++;
    void c.dispose().catch(() => { /* 只为收尾，设备已停 */ });
  }
  return released;
}
const liveCount = () => LIVE.size;
function cutHere(n, buffer, rate) {
  let sum = 0; for (const v of buffer) sum += v * v;
  const rms = Math.sqrt(sum / Math.max(1, buffer.length));
  n.floor = n.floor == null ? rms : Math.min(rms, n.floor * 1.01 + 1e-5);
  const len = n.length / rate;
  return len >= CUT_MAX_S || (len >= CUT_MIN_S && rms <= Math.max(0.004, n.floor * 2));
}
class MeetingCapture {
  // offsetMs / segment：「继续录制」中断的会议时，时间轴从已保存的那一刻往后接，画面存成续录片段（R51）。
  constructor({ document, window, save, status, waitMs = 10000, offsetMs = 0, segment = false, lowOverhead = false, hwEncode = 'unknown', keep = [], openTimeoutMs = OPEN_TIMEOUT_MS, now = Date.now, autoStopQuietMs = AUTO_STOP_QUIET_MS, longQuietMs = LONG_QUIET_MS }) { this.now = now; this.autoStopQuietMs = autoStopQuietMs; this.longQuietMs = longQuietMs; this.sound = createSoundClock(); this.lowOverhead = !!lowOverhead; this.hwEncode = hwEncode || 'unknown'; this.profile = captureProfile(this.lowOverhead); this.d = document; this.w = window; this.save = save; this.status = status; this.waitMs = waitMs; this.offsetMs = Math.max(0, Math.round(offsetMs) || 0); this.segment = !!segment; this.keep = keep.filter(Boolean); this.openTimeoutMs = openTimeoutMs; this.streams = []; this.nodes = []; this.queue = []; this.levels = {}; }
  async wait(promise, message, progressAt) {
    let timer;
    const startedAt = performance.now();
    try { return await Promise.race([promise, new Promise((_, reject) => {
      const check = () => {
        const remaining = this.waitMs - (performance.now() - Math.max(startedAt, progressAt?.() || 0));
        if (remaining > 0) { timer = setTimeout(check, remaining); return; }
        reject(Object.assign(new Error(message), { code: 'MEETING_RECORDING_TIMEOUT' }));
      };
      timer = setTimeout(check, this.waitMs);
    })]); }
    finally { clearTimeout(timer); }
  }
  // 拿设备：超时不无限挂着；超时后才拿到的流当场停掉，不留成没人管的残留。拿到就登记进 LIVE。
  // 打开设备超过 5 秒还没好：每秒经 status 报一次「正在打开…（已用 N 秒）」，不让人对着「开始中」干等（审查 P2）。
  // 超过 2 秒就报（「绝不没有响应」：超过 2 秒的操作要说在做哪一步）；play 那一步报「等画面出图」，不和打开设备混在一起。
  openProgress(phase = 'open') {
    const started = Date.now(); let shown = false;
    const t = setInterval(() => {
      const s = Math.round((Date.now() - started) / 1000), max = Math.round(this.openTimeoutMs / 1000); if (s < 2) return; shown = true;
      try { this.status(phase === 'play' ? `正在等共享画面出图…（已用 ${s} 秒，最长等 ${max} 秒）` : `正在打开共享设备…（已用 ${s} 秒，最长等 ${max} 秒）`); } catch (_) {}
    }, 1000);
    return () => { clearInterval(t); return shown; };
  }
  async acquire(constraints) {
    let timer, late = false;
    const done = this.openProgress();
    const request = Promise.resolve().then(() => this.w.navigator.mediaDevices.getUserMedia(constraints));
    request.then(s => { if (late || this.released) stopStream(s); }, () => {});
    try {
      const stream = await Promise.race([request, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('打开设备超时'), { code: 'MEETING_OPEN_TIMEOUT' })), this.openTimeoutMs); })]);
      if (this.released) throw new Error('本次采集已取消');
      this.streams.push(stream); LIVE.add(this); return stream;
    } catch (e) { late = true; throw e; }
    finally { clearTimeout(timer); done(); }
  }
  // 被占用或启动超时：先停掉 Hub 自己残留的采集，再重试一次（用户无感）；别的错误原样抛。
  async acquireRetry(constraints) {
    try { return await this.acquire(constraints); }
    catch (e) {
      if (!isBusy(e) || this.released) throw e;
      this.recovered = (this.recovered || 0) + releaseStale([this, ...this.keep]); this.retried = true;
      try { this.status(constraints.video ? '共享画面暂时读不到，正在释放 Hub 自己残留的录制并重试…' : '麦克风暂时读不到，正在释放 Hub 自己残留的录制并重试…'); } catch (_) {}
      await new Promise(r => setTimeout(r, this.recovered ? 300 : 800));
      return this.acquire(constraints);
    }
  }
  // 立即停掉本次采集握着的所有设备（同步、不等录像收尾）。返回是否真的停了东西。
  releaseDevices() {
    let stopped = false; this.released = true; this.paused = true; clearInterval(this.timer);
    this.stoppedTracks ||= new WeakSet();
    for (const s of this.streams) for (const track of s.getTracks()) {
      if (this.stoppedTracks.has(track)) continue;
      try { track.onended = null; track.stop(); this.stoppedTracks.add(track); stopped = true; } catch (_) { /* 已停 */ }
    }
    if (this.video) this.video.srcObject = null;
    LIVE.delete(this); return stopped;
  }
  async open(sourceId, audio) {
    this.retried = false; // 只有这一次打开真的重试过，报错里才写「已释放并重试过一次」
    try {
      const stream = await this.acquireRetry({ audio: audio.system ? { mandatory: { chromeMediaSource: 'desktop' } } : false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: this.profile.maxFrameRate, maxWidth: this.profile.maxWidth, maxHeight: this.profile.maxHeight } } });
      if (audio.system && !stream.getAudioTracks().length) throw new Error('未获取系统声音，请换为整个屏幕或关闭系统声音后重试');
      this.video = this.d.createElement('video'); this.video.muted = true; this.video.srcObject = stream;
      // 画面一直不出图（窗口最小化、来源已失效）时 play() 会一直等：限时，超时按「读不到画面」收尾并释放设备，不把按钮卡在「开始中」。
      { let timer; const done = this.openProgress('play'); try { await Promise.race([this.video.play(), new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('共享画面没有出图'), { code: 'MEETING_OPEN_TIMEOUT', phase: 'play' })), this.openTimeoutMs); })]); } finally { clearTimeout(timer); done(); } }
      for (const t of stream.getVideoTracks()) {
        // 标注为屏幕细节内容，让编码器优先保清晰度而非帧率。
        try { t.contentHint = 'detail'; } catch (_) {}
        t.onended = () => { this.markDisconnected(); void this.pause('共享画面断开').catch(e => this.status(e.message)); this.status(`共享画面已断开。会开完了就点「结束会议」；之后 ${Math.round(this.autoStopQuietMs / 60000)} 分钟没有声音会自动停止并保存`); };
      }
      if (audio.system) this.audio(stream, 'system');
      if (audio.mic) {
        let mic;
        try { mic = await this.acquireRetry({ audio: { echoCancellation: true, noiseSuppression: true }, video: false }); }
        catch (e) {
          if (this.released) throw e; // 本次采集已取消：不当成「麦克风不可用」继续往下开
          audio.mic = false;
          const reason = { NotAllowedError: '麦克风权限被拒绝', NotFoundError: '没找到麦克风', NotReadableError: '麦克风被占用或无法读取' }[e.name] || '麦克风暂时不可用';
          this.warning = reason + (audio.system ? '，本场只录电脑声音' : '，本场只录画面'); this.status(this.warning);
        }
        if (mic) { this.micStream = mic; if (this.micOff) this.setMic(false); this.audio(mic, 'mic'); }   // 先关好再接上，开头也不留一段本人的声音
      }
      this.recorder = new MeetingRecorder({ window: this.w, streams: this.streams, elapsed: () => this.elapsed(), save: this.save, waitMs: this.waitMs, segment: this.segment, videoBitsPerSecond: this.profile.videoBitsPerSecond, hwEncode: this.hwEncode, onError: message => { void this.pause('录屏保存异常').catch(() => {}); this.status('录像出错：' + message + '。已录的内容都在，请先点「重试保存」。'); } });
      // 录像编码器准备（AudioContext 启动）也限时：卡住时同样释放设备，不让设备一直被这次没开成的采集占着。
      { let timer; try { await Promise.race([this.recorder.open(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('录像编码器准备超时，请重试')), this.openTimeoutMs); })]); } finally { clearTimeout(timer); } }
    } catch (e) {
      const message = { NotAllowedError: '采集权限被拒绝，请在系统隐私设置中允许访问后重试', NotFoundError: '未找到共享设备，请刷新并重新选择窗口或屏幕' }[e.name];
      // 出图超时这一步没有重试（重试的是打开设备），提示单独写，不说「已重试过」。
      if (e.phase === 'play') e = Object.assign(new Error(`所选窗口或屏幕一直没有出画面（等了 ${Math.round(this.openTimeoutMs / 1000)} 秒）。常见是所选窗口已最小化、已关闭，或别的录屏、投屏或远程控制软件正在占用这块屏幕。请把窗口还原后点「释放并重试」，或换一个窗口、整个屏幕再开始`), { code: 'MEETING_DEVICE_BUSY', cause: e.code });
      else if (isBusy(e)) e = Object.assign(new Error(this.retried
        ? '所选窗口或屏幕的画面暂时读不到：Hub 已释放自己残留的录制并重试过一次，仍不行。常见是别的录屏、投屏或远程控制软件正在占用这块屏幕，或所选窗口已最小化、已关闭。请点「释放并重试」，或换一个窗口、整个屏幕再开始'
        : '所选窗口或屏幕的画面暂时读不到。常见是别的录屏、投屏或远程控制软件正在占用这块屏幕，或所选窗口已最小化、已关闭。请点「释放并重试」，或换一个窗口、整个屏幕再开始'), { code: 'MEETING_DEVICE_BUSY', cause: e.name || e.code });
      else if (message) e = new Error(message);
      // 收尾出错（如编码器超时后 AudioContext 关不上）不盖住原因：用户要看到的是为什么没开成。
      try { await this.dispose(); } catch (_) { /* 设备已尽量释放；原错误照抛 */ }
      throw e;
    }
  }
  // 只关、开麦克风这一路（2026-12-24）：关掉后录像、转写、字幕里都没有本人的声音，会议里其他人的声音照录，时间轴不断。
  // 会议软件里的静音管不到这里：我们是直接从麦克风取的，静音时本人说话照样会录到，所以要能单独关。
  get micOn() { return !!this.micStream?.getAudioTracks().some(t => t.enabled && t.readyState !== 'ended'); }
  setMic(on) {
    if (!this.micStream) return false;
    this.micOff = on !== true;
    if (!on) for (const n of this.nodes) if (n.track === 'mic') { this.flush(n); this.levels.mic = 0; }
    this.micStream.getAudioTracks().forEach(t => { t.enabled = on === true; });
    return this.micOn;
  }
  audio(stream, track) {
    const ctx = new this.w.AudioContext({ sampleRate: 16000 }), src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1), mute = ctx.createGain(); mute.gain.value = 0;
    const n = { ctx, src, proc, mute, track, samples: [], length: 0, at: null }; this.nodes.push(n); this.hearing = true;
    proc.onaudioprocess = e => {
      if (!this.running) return;
      // 音量暂停时也测（只测不录）：画面断开后采集会自动暂停，自动停止要靠它判断断开后还有没有人说话（#2253）。
      const muted = track === 'mic' && this.micOff === true;   // 关掉的那一刻，已经在路上的那一小段也不留
      const input = muted ? new Float32Array(e.inputBuffer.length) : e.inputBuffer.getChannelData(0); let peak = 0; for (const v of input) peak = Math.max(peak, Math.abs(v)); this.hearLevel(peak);
      if (this.paused) return;
      const copy = new Float32Array(input);
      if (n.at === null) n.at = this.elapsed();
      n.samples.push(copy); n.length += copy.length; this.levels[track] = peak;
      if (cutHere(n, copy, ctx.sampleRate)) this.flush(n);
      // 实时字幕旁路：只在字幕开着时切短句，和上面的转写切段互不影响。
      if (this.captionSend) this.captionFeed(n, copy, ctx.sampleRate);
    };
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    stream.getAudioTracks().forEach(t => { t.onended = () => { this.markDisconnected(); void this.pause((track === 'mic' ? '麦克风' : '系统声音') + '断开').catch(e => this.status(e.message)); this.status('声音来源已断开，已暂停采集，请结束并重新选择设备'); }; });
  }
  // 实时字幕（2026-11-29）：send({ track, at, end, data }) 收 16 kHz 单声道 WAV 的 base64；传 null 关掉。
  // 关掉时手里正在说的那句交出去（够长的话），不再切新的。
  setCaption(send) {
    if (!send) { const prev = this.captionSend; this.captionSend = null; for (const n of this.nodes) { if (n.caption && prev) { n.caption.onClip = clip => this.captionClip(n, clip, prev); n.caption.flush(); } n.caption = null; } return; }
    this.captionSend = send;
  }
  // 会议页开关用（m2 接这一个方法即可）：call 是页面的 company-assistant IPC 调用。
  // 开：主进程先确认能开（录制中、识别装好、会议 AI 有可用翻译路线），能开才开始切短句；不能开把 { ok:false, reason } 原样交回页面显示。
  // 关：先停切句，再告诉主进程，主进程收掉在途翻译、推 status off。
  async toggleCaption(call, meetingId, enabled) {
    if (!enabled) { this.setCaption(null); return call('meeting-caption:set', { meetingId, enabled: false }); }
    const r = await call('meeting-caption:set', { meetingId, enabled: true });
    if (r?.ok) this.setCaption(clip => call('meeting-caption:audio', { meetingId, ...clip }));
    return r;
  }
  captionFeed(n, copy, rate) {
    if (!n.caption) n.caption = new CaptionSplitter({ rate, onClip: clip => this.captionClip(n, clip, this.captionSend) });
    n.caption.push(copy, this.elapsed() - copy.length / rate * 1000);
  }
  captionClip(n, clip, send) {
    if (!send) return;
    try { void Promise.resolve(send({ track: n.track, at: clip.at, end: clip.end, forced: clip.forced, data: wavBuffer(clip.samples, clip.rate) })).catch(() => {}); } catch (_) { /* 字幕失败不影响录制 */ }
  }
  // 自动停止（#2253）：共享画面或声音来源断开时记下时刻；各路音量喂给有声时钟；页面每隔几秒问一次 autoStopDue。
  markDisconnected(at = this.now()) { this.disconnected = true; if (this.disconnectedAt == null) this.disconnectedAt = at; }
  hearLevel(peak, at = this.now()) { this.sound.feed(peak, at); }
  // 返回 'ended'（共享断开后无声）| 'quiet'（录制中长时间无声）| false。用户自己暂停（不是断开）期间不停，点继续后重新起算；
  // 只录画面、一路声音都没有时测不到声音，不走长时间无声兜底（hearing：至少接上了一路音轨）。
  autoStopReason(now = this.now()) {
    if (!this.running || this.ending || this.autoStopTried) return false;
    if (this.paused && !this.disconnected) return false;
    return shouldAutoStop({ now, endedAt: this.disconnectedAt ?? null, lastSoundAt: this.sound.lastSoundAt, since: this.disconnected || !this.hearing ? null : this.recordingSince ?? null, quietMs: this.autoStopQuietMs, longQuietMs: this.longQuietMs });
  }
  autoStopDue(now = this.now()) { return !!this.autoStopReason(now); }
  elapsed() { return (this.offsetMs || 0) + Math.max(0, Math.round(this.w.performance.now() - this.started)); }
  // 界面时钟：暂停期间停在暂停那一刻。elapsed() 是墙上时钟，录像时间轴靠它记录暂停缺口，不能改。
  displayMs() { return this.paused && this.gapAt != null ? this.gapAt : this.elapsed(); }
  start(crop) { this.crop = crop; this.started = this.w.performance.now(); this.recordingSince = this.now(); this.running = true; this.paused = false; this.recorder?.start(); let tick = 0; this.timer = setInterval(() => { if (!this.paused) { if (++tick % this.profile.frameEvery === 0) { void this.frame().catch(e => this.status(e.message)); this.drawStill(); } this.enqueue({ kind: 'heartbeat', at: this.elapsed() }); } }, 1000); void this.frame(true).catch(e => this.status(e.message)); }
  enqueue(item) { this.queue.push(item); if (this.queue.length > 30) { this.suspendForError('材料保存积压'); this.status('保存积压，已暂停采集；点击重试保存后继续。尚未写入的片段保留在内存中。'); } void this.drain(); }
  suspendForError(reason) { if (this.paused) return; this.paused = true; this.openGap(reason); this.pausing = this.recorder?.pause(); void this.pausing?.catch(() => {}); }
  openGap(reason) { if(this.gapAt==null){this.gapAt=this.elapsed();this.gapReason=reason;this.enqueue({kind:'recording-gap-open',at:this.gapAt,reason});} }
  drain() {
    if (this.saving) return this.saveTask;
    if (this.saveError) return Promise.resolve();
    this.saving = true;
    this.saveTask = Promise.resolve().then(async () => {
      try { while (this.queue.length) { await this.save(this.queue[0]); this.queue.shift(); this.lastSavedAt = performance.now(); } }
      catch (e) { this.saveError = e.message; this.suspendForError('材料保存失败'); this.status('材料保存失败，已暂停：' + e.message + '。请重试保存，暂勿关闭 Hub。'); }
      finally { this.saving = false; }
    });
    return this.saveTask;
  }
  async retry() {
    await this.pausing?.catch(()=>{}); this.saveError = '';
    await this.wait(this.drain(), '会议内容还没存完，已录的都在。请稍后点「重试保存」，先别关 Hub。', () => this.lastSavedAt);
    await this.recorder?.retry(); if (this.paused) await this.flushAll();
  }
  flush(n) {
    if (!n.length) return;
    const samples = new Float32Array(n.length); let i = 0; for (const b of n.samples) { samples.set(b, i); i += b.length; }
    this.enqueue({ kind: 'audio', track: n.track, at: n.at, end: n.at + Math.round(n.length / n.ctx.sampleRate * 1000), data: wavBuffer(samples, n.ctx.sampleRate) });
    n.samples = []; n.length = 0; n.at = null;
  }
  async frame(force = false) {
    if (this.paused) throw new Error('请先继续采集再截图');
    const v = this.video; if (!v?.videoWidth || this.drawing) return; this.drawing = true;
    try {
      const c = this.crop, x = v.videoWidth * c.x, y = v.videoHeight * c.y, width = v.videoWidth * c.w, height = v.videoHeight * c.h;
      const small = this.d.createElement('canvas'); small.width = 160; small.height = 90;
      const ctx = small.getContext('2d', { willReadFrequently: true }); ctx.drawImage(v, x, y, width, height, 0, 0, 160, 90);
      const rgba = ctx.getImageData(0, 0, 160, 90).data, sig = new Uint8Array(160 * 90); for (let i = 0; i < sig.length; i++) sig[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
      const stable = distance(sig, this.previous) < 1.5; this.previous = sig;
      if (!force && (!stable || !changed(sig, this.saved))) return;
      const canvas = this.d.createElement('canvas'); canvas.width = Math.round(width); canvas.height = Math.round(height); canvas.getContext('2d').drawImage(v, x, y, width, height, 0, 0, width, height);
      const minor = !force && minorChange(sig, this.saved);
      const data = await canvasToJpegBuffer(canvas);
      if (this.paused || this.released || this.ending) return;
      this.enqueue({ kind: 'slide', at: this.elapsed(), data, forced: force, minor }); this.saved = sig;
    } finally { this.drawing = false; }
  }
  // 静态预览：把当前画面缩到不超过 960×540 画进页面给的 canvas（stillCanvas）；没给就什么都不做。
  drawStill() {
    const canvas = this.stillCanvas, v = this.video; if (!canvas || !v?.videoWidth) return;
    try {
      const k = Math.min(1, 960 / v.videoWidth, 540 / v.videoHeight), w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      canvas.getContext('2d').drawImage(v, 0, 0, w, h);
    } catch (_) { /* 预览画不上不影响录制 */ }
  }
  async flushAll() { for (const n of this.nodes) this.flush(n); await this.wait(this.drain(), '会议内容还没存完，已录的都在。请稍后点「重试保存」，先别关 Hub。', () => this.lastSavedAt); if (this.queue.length) throw new Error('还有材料未保存，请重试保存'); }
  async pause(reason = '用户暂停') {
    this.paused = true; this.openGap(reason); this.pausing=this.recorder?.pause();
    try { await this.pausing; await this.flushAll(); }
    catch (error) {
      if (error.code === 'MEETING_RECORDING_TIMEOUT') { try { await this.dispose(); } catch (_) { /* A timeout never discards the original pending data. */ } }
      throw error;
    }
  }
  assertCanResume() {
    if (this.ending || this.released) throw new Error('本场已停止录制，请再点一次「结束会议」。这场不能再继续录了。');
    if (this.disconnected) throw new Error('共享来源已断开，请结束会议后重新选择');
    if (this.queue.length || this.recorder?.queue.length) throw new Error('请先重试保存');
    this.recorder?.assertCanStart();
  }
  resume() { this.assertCanResume(); if (this.gapAt != null) { this.enqueue({ kind: 'recording-gap', at: this.gapAt, end: this.elapsed(), reason: this.gapReason }); this.gapAt = null; } this.recorder?.start(); this.paused = false; this.recordingSince = this.now(); }
  async stop() {
    this.paused = true; this.ending = true; clearInterval(this.timer);
    try {
      await this.recorder?.pause();
      if (this.gapAt != null) { this.enqueue({ kind: 'recording-gap', at: this.gapAt, end: this.elapsed(), reason: this.gapReason }); this.gapAt = null; }
      await this.flushAll(); await this.dispose(); this.running = false;
    } catch (error) {
      try { await this.dispose(); } catch (_) { /* Preserve the original unresolved operation and its queued data. */ }
      throw error;
    }
  }
  async dispose() {
    clearInterval(this.timer); this.paused = true; this.released = true; this.captionSend = null;
    let error;
    try { await this.recorder?.close(); } catch (e) { error = e; }
    finally {
      this.stoppedTracks ||= new WeakSet();
      for (const s of this.streams) for (const track of s.getTracks()) {
        if (this.stoppedTracks.has(track)) continue;
        try { track.onended = null; track.stop(); this.stoppedTracks.add(track); } catch (e) { error ||= e; }
      }
      const nodes = this.nodes;
      this.streams = this.streams.filter(s => s.getTracks().some(track => !this.stoppedTracks.has(track)));
      if (!this.streams.length) LIVE.delete(this);
      if (this.video) this.video.srcObject = null;
      // Keep flushed and pending data owned by this capture even when the devices have been released.
      this.detachedNodes ||= new WeakSet();
      for (const n of nodes) {
        try { this.flush(n); } catch (e) { error ||= e; }
        for (const node of [n.proc, n.src]) {
          if (this.detachedNodes.has(node)) continue;
          try { node.disconnect(); this.detachedNodes.add(node); } catch (e) { error ||= e; }
        }
      }
      try {
        const results = await this.wait(Promise.allSettled(nodes.map(n => {
          if (n.closed) return Promise.resolve();
          return n.closeTask ||= Promise.resolve().then(() => n.ctx.close()).then(() => { n.closed = true; }, e => { n.closeTask = null; throw e; });
        })), '录音设备还没关好，请稍后再点一次「结束会议」。');
        for (const result of results) if (result.status === 'rejected') error ||= result.reason;
      }
      catch (e) { error ||= e; }
      this.nodes = this.nodes.filter(n => !n.closed || n.length);
    }
    if (error) throw error;
  }
}
module.exports = { MeetingCapture, releaseStale, liveCount, isBusy, wav, wavBuffer, canvasToJpegBuffer, distance, changed, minorChange, cutHere, CAPTURE_MAX, CAPTURE_PROFILES, captureProfile };
