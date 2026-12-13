'use strict';
// One recorder writes the one video people watch. Time-slice blobs are appended to it, never kept as separate videos.
// MP4 first: High -> Main -> Baseline (High/Main are far more likely to hit hardware H.264 encoders in Chromium).
// WebM stays as the fallback for machines whose encoder refuses MP4.
const MIMES = Object.freeze([
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1.4D0028,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp8',
  'video/webm',
]);
// 明确无显卡编码（hwEncode === 'no'）时，软件编码优先 Baseline（avc1.42E01F），避免先试 High/Main 软编。
// 「是」或「未知」维持 High -> Main -> Baseline -> WebM。
const MIMES_NO_HW = Object.freeze([MIMES[2], MIMES[0], MIMES[1], ...MIMES.slice(3)]);
const orderedMimes = hwEncode => (hwEncode === 'no' ? MIMES_NO_HW : MIMES);
function chunkHasVideo(bytes, mime) {
  const b = Buffer.isBuffer(bytes) ? bytes : bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (/^video\/mp4/i.test(mime || '')) return b.includes('vide') || b.includes('avc1') || b.includes('avcC');
  if (/^video\/webm/i.test(mime || '')) return b.includes('V_VP8') || b.includes('V_VP9') || b.includes('V_MPEG4');
  return false;
}
// Chromium media_recorder_handler.cc treats pixel rates <= 1280*720*30 as unconditionally powerEfficient=true,
// so hardware-encode probing must query 1080p@30fps (above that threshold).
const HW_PROBE_CONFIG = Object.freeze({ width: 1920, height: 1080, bitrate: 2500000, framerate: 30 });
const HW_ENCODE_LABELS = Object.freeze({ yes: '是', no: '否', unknown: '未知' });

function videoCodec(mime) {
  const m = /codecs=([^;]+)/i.exec(String(mime || ''));
  if (!m) return '';
  return m[1].replace(/^["']|["']$/g, '').split(',')[0].trim();
}
function videoContentType(mime) {
  const s = String(mime || '').trim();
  const base = s.split(';')[0].trim();
  const codec = videoCodec(s);
  return codec ? `${base};codecs=${codec}` : base;
}
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('probe timeout')), ms); }),
  ]).finally(() => clearTimeout(timer));
}
async function probeHardwareEncode(win, { mimes = MIMES, timeoutMs = 1500 } = {}) {
  const unknown = (mime = '') => ({ hwEncode: 'unknown', label: HW_ENCODE_LABELS.unknown, method: 'none', mime, powerEfficient: null });
  if (!win) return unknown();
  const MR = win.MediaRecorder;
  const supportedMimes = typeof MR?.isTypeSupported === 'function' ? mimes.filter(x => { try { return MR.isTypeSupported(x); } catch { return false; } }) : [...mimes];
  const mp4Mimes = supportedMimes.filter(x => /^video\/mp4/i.test(x));
  const candidates = mp4Mimes.length ? mp4Mimes : supportedMimes.filter(x => videoCodec(x));
  if (!candidates.length) return typeof MR?.isTypeSupported === 'function'
    ? { hwEncode: 'no', label: HW_ENCODE_LABELS.no, method: 'none', mime: '', powerEfficient: false }
    : unknown();

  const mc = win.navigator?.mediaCapabilities;
  if (typeof mc?.encodingInfo === 'function') {
    let typeUnsupported = false, sawFalse = false, falseMime = '';
    for (const mime of candidates) {
      const contentType = videoContentType(mime);
      if (!contentType) continue;
      try {
        const info = await withTimeout(mc.encodingInfo({ type: 'record', video: { contentType, ...HW_PROBE_CONFIG } }), timeoutMs);
        if (info && info.supported === true) {
          if (info.powerEfficient === true) return { hwEncode: 'yes', label: HW_ENCODE_LABELS.yes, method: 'mediaCapabilities', mime, powerEfficient: true };
          if (info.powerEfficient === false) return { hwEncode: 'no', label: HW_ENCODE_LABELS.no, method: 'mediaCapabilities', mime, powerEfficient: false };
          return unknown(mime);
        }
        if (info && info.supported === false) { sawFalse = true; falseMime ||= mime; }
      } catch (e) {
        if (e && e.name === 'TypeError' && /record|MediaEncodingType/i.test(String(e.message || ''))) { typeUnsupported = true; break; }
      }
    }
    if (!typeUnsupported && sawFalse) return { hwEncode: 'no', label: HW_ENCODE_LABELS.no, method: 'mediaCapabilities', mime: falseMime, powerEfficient: false };
  }

  // Fallback for Chromium/Electron builds where MediaCapabilities MediaEncodingType excludes 'record'
  // (verified on Electron 41.2.0 / Chromium 146: VideoEncoder.isConfigSupported accurately reflects hardware encoder availability).
  const VE = win.VideoEncoder;
  if (typeof VE?.isConfigSupported === 'function') {
    const primary = candidates[0], codec = videoCodec(primary);
    if (codec) {
      try {
        const info = await withTimeout(VE.isConfigSupported({ codec, ...HW_PROBE_CONFIG, hardwareAcceleration: 'prefer-hardware' }), timeoutMs);
        if (info && typeof info.supported === 'boolean') {
          return info.supported
            ? { hwEncode: 'yes', label: HW_ENCODE_LABELS.yes, method: 'videoEncoder', mime: primary, powerEfficient: true }
            : { hwEncode: 'no', label: HW_ENCODE_LABELS.no, method: 'videoEncoder', mime: primary, powerEfficient: false };
        }
      } catch { /* fall through to unknown */ }
    }
  }
  return unknown(candidates[0] || '');
}
class MeetingRecorder {
  // segment：「继续录制」时新录的画面存成这一场的续录片段（整场录像只有一份，已录到中断那一刻）。
  // videoBitsPerSecond：录像码率，正常档 1.2 Mbps、低开销档 0.5 Mbps（meeting-capture.js 的 CAPTURE_PROFILES）。
  constructor({ window, streams, elapsed, save, onError, waitMs = 10000, segment = false, videoBitsPerSecond = 1200000, hwEncode = 'unknown' }) {
    Object.assign(this, { w: window, streams, elapsed, save, onError, waitMs, segment, videoBitsPerSecond, hwEncode: hwEncode || 'unknown' }); this.active = new Set(); this.mimes = []; this.queue = []; this.pending = Promise.resolve(); this.error = ''; this.running = false;
  }
  async wait(promise, message, progressAt) {
    let timer;
    const startedAt = performance.now();
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        const check = () => {
          const remaining = this.waitMs - (performance.now() - Math.max(startedAt, progressAt?.() || 0));
          if (remaining > 0) { timer = setTimeout(check, remaining); return; }
          this.lifecycleError = message;
          reject(Object.assign(new Error(message), { code: 'MEETING_RECORDING_TIMEOUT' }));
        };
        timer = setTimeout(check, this.waitMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  progressAt(stage) { return Math.max(stage?.at || 0, stage?.phase === 'saving' ? this.lastSavedAt || 0 : 0); }
  async open() {
    const MR = this.w.MediaRecorder;
    this.mimes = orderedMimes(this.hwEncode).filter(x => MR?.isTypeSupported(x)); this.mime = this.mimes[0];
    if (!this.mime) throw new Error('本机不支持会议视频编码，无法开始连续录制');
    const tracks = this.streams[0].getVideoTracks();
    this.ctx = new this.w.AudioContext(); this.destination = this.ctx.createMediaStreamDestination(); this.sources = [];
    for (const stream of this.streams) if (stream.getAudioTracks().length) {
      const source = this.ctx.createMediaStreamSource(stream), gain = this.ctx.createGain(); gain.gain.value = this.streams.filter(s => s.getAudioTracks().length).length > 1 ? 0.5 : 1;
      source.connect(gain); gain.connect(this.destination); this.sources.push({ source, gain });
    }
    this.stream = new this.w.MediaStream([...tracks, ...(this.sources.length ? this.destination.stream.getAudioTracks() : [])]);
    await this.ctx.resume();
  }
  push(item) { this.queue.push(item); if (this.queue.length > 45) this.fail(new Error('录屏保存积压，已暂停；请重试保存')); void this.drain(); }
  fail(e) { if (!this.error) { this.error = e.message; this.running = false; this.onError(e.message); } }
  drain() {
    if (this.saving) return this.saveTask;
    if (this.error) return Promise.resolve();
    this.saving = true;
    this.saveTask = Promise.resolve().then(async () => {
      try { while (this.queue.length) { await this.save(this.queue[0]); this.queue.shift(); this.lastSavedAt = performance.now(); } }
      catch (e) { this.fail(e); } finally { this.saving = false; }
    });
    return this.saveTask;
  }
  // recording-start is sent with the first bytes, so an encoder that fails before producing any can
  // still fall back to the next format without leaving a file of the wrong type behind.
  // MP4 only reaches disk at key frames. Without a short interval a still slide stays in memory until stop,
  // so a crash would lose it; 2 s keeps the possible loss near 2 s (measured on a still window).
  canFallback(part, durationMs = 0) {
    if (!part.hasData) return true;
    // 视频编码器起不来但音频已经吐出数据：仅限开录前 30 秒内允许回退替换，避免开会很久后报错把整段音频录像删掉。
    if (this.stream?.getVideoTracks?.().length > 0 && !part.hasVideo && durationMs <= 30000) return true;
    return part.chunks <= 3 && durationMs <= 10000;
  }
  part({ replaceKey = '' } = {}) {
    const recorder = new this.w.MediaRecorder(this.stream, { mimeType: this.mime, videoBitsPerSecond: this.videoBitsPerSecond, audioBitsPerSecond: 96000, videoKeyFrameIntervalDuration: 2000 });
    const key = this.w.crypto.randomUUID(), at = this.elapsed(), mime = this.mime; let offset = 0, finish;
    const settings = this.stream.getVideoTracks()[0].getSettings();
    const whole = !this.segment;
    const part = { recorder, full: whole, key, mediaMs: 0, resumedAt: at, announced: false, chunks: 0, hasVideo: false, replaceKey: replaceKey || '', done: new Promise(r => { finish = r; }) }; this.active.add(part);
    const duration = () => part.mediaMs + (part.resumedAt == null ? 0 : Math.max(0, this.elapsed() - part.resumedAt));
    const announce = () => { if (!part.announced) { part.announced = true; this.push({ kind: 'recording-start', key, full: whole, at, mime, width: settings.width, height: settings.height, ...(part.replaceKey ? { replaceKey: part.replaceKey } : {}) }); } };
    recorder.ondataavailable = event => {
      if (part.abandoned) return;
      const end = this.elapsed();
      const durationMs = duration();
      if (event.data.size) { part.hasData = true; part.chunks++; }
      this.pending = this.pending.then(async () => {
        if (part.abandoned) return;
        if (event.data.size) {
          const raw = await event.data.arrayBuffer();
          if (part.abandoned) return;
          const data = raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
          if (!part.hasVideo && chunkHasVideo(data, mime)) part.hasVideo = true;
          announce();
          this.push({ kind: 'recording-chunk', key, at: end, durationMs, offset, data });
          offset += data.byteLength;
        }
      }).catch(e => this.fail(e));
    };
    recorder.onerror = e => {
      if (this.canFallback(part, duration()) && this.fallback(part)) return;
      this.fail(new Error(e.error?.message || '视频编码失败'));
    };
    recorder.onstop = () => {
      if (part.finished) return;
      part.finished = true;
      const end = this.elapsed(), durationMs = duration(); this.active.delete(part);
      if (!part.abandoned) this.pending = this.pending.then(() => { announce(); this.push({ kind: 'recording-finish', key, at: end, durationMs }); });
      part.paused?.(); finish();
    };
    try { recorder.start(1000); } catch(e) { this.active.delete(part); part.finished = true; finish(); throw e; } return part;
  }
  fallback(part) {
    const next = this.mimes[this.mimes.indexOf(this.mime) + 1];
    if (!next || this.full !== part) return false;
    const replaceKey = part.announced ? part.key : part.replaceKey;
    part.abandoned = true; part.paused?.();
    try { if (part.recorder.state !== 'inactive') part.recorder.stop(); } catch {}
    this.mime = next;
    try { this.full = this.firstPart({ replaceKey }); } catch (e) { this.fail(e); }
    return true;
  }
  firstPart(opts = {}) {
    for (;;) {
      try { return this.part(opts); }
      catch (e) { const next = this.mimes[this.mimes.indexOf(this.mime) + 1]; if (!next) throw e; this.mime = next; }
    }
  }
  assertCanStart() {
    if (this.full?.recorder.state === 'inactive') throw new Error('录像已中断，已录的内容都在。请点「结束会议」，再新开一场。');
    if (this.closing) throw new Error('结束会议还没完成，请再点一次「结束会议」。这场不能再继续录了。');
    if (this.error || this.lifecycleError || this.pauseTask) throw new Error(this.error || this.lifecycleError || '暂停没能完成，录制已停下，已录的内容都在。请点「结束会议」。');
  }
  start() {
    this.assertCanStart();
    if (this.running) return;
    if (this.error) throw new Error(this.error); this.running = true;
    try {
      if (!this.full) this.full = this.firstPart();
      else if (this.full.recorder.state === 'paused') { this.full.pauseDone = null; this.full.resumedAt = this.elapsed(); this.full.recorder.resume(); }
    } catch(e) { this.fail(e); throw e; }
  }
  async pauseRecording(stage) {
    this.running = false;
    const full = this.full;
    if (full?.recorder.state === 'recording') {
      full.mediaMs += Math.max(0, this.elapsed() - full.resumedAt); full.resumedAt = null;
      full.pauseDone = new Promise(resolve => { full.paused = resolve; full.recorder.onpause = resolve; });
      full.recorder.requestData(); full.recorder.pause();
    }
    await full?.pauseDone;
    Object.assign(stage, { phase: 'pending', at: performance.now() }); await this.pending;
    Object.assign(stage, { phase: 'saving', at: performance.now() }); await this.flush();
  }
  async pause() {
    if (!this.pauseTask) {
      this.pauseStage = { phase: 'native', at: performance.now() };
      const task = this.pauseRecording(this.pauseStage); this.pauseTask = task;
      const clear = () => { if (this.pauseTask === task) this.pauseTask = null; };
      task.then(clear, clear);
    }
    const stage = this.pauseStage;
    await this.wait(this.pauseTask, '已停止录制，但暂停没能完成，已录的内容都在。请点「结束会议」。', () => this.progressAt(stage));
    this.lifecycleError = '';
  }
  async flush() { await this.drain(); if (this.queue.length || this.error) throw new Error(this.error || '视频尚未保存'); }
  async retry() {
    this.error = '';
    const message = '录像还没存完，已录的内容都在。请稍后点「重试保存」，先别关 Hub。';
    const pauseStage = this.pauseStage, closeStage = this.closeStage;
    await this.wait(this.pauseTask?.catch(() => {}), message, () => this.progressAt(pauseStage));
    await this.wait(this.closeTask?.catch(() => {}), message, () => this.progressAt(closeStage));
    await this.wait(this.pending, message);
    await this.wait(this.flush(), message, () => this.lastSavedAt);
    this.lifecycleError = '';
  }
  async finishRecording(stage) {
    let stopError;
    for (const p of this.active) if (p.recorder.state !== 'inactive') {
      try { p.recorder.stop(); } catch (error) { stopError ||= error; }
    }
    if (stopError) throw stopError;
    await Promise.all([...this.active].map(p => p.done));
    Object.assign(stage, { phase: 'pending', at: performance.now() }); await this.pending;
    Object.assign(stage, { phase: 'saving', at: performance.now() }); await this.flush();
  }
  async close() {
    this.running = false; this.closing = true;
    if (!this.closeTask) {
      this.closeStage = { phase: 'native', at: performance.now() };
      const task = this.finishRecording(this.closeStage); this.closeTask = task;
      const clear = () => { if (this.closeTask === task) this.closeTask = null; };
      task.then(clear, clear);
    }
    let error;
    const stage = this.closeStage;
    try { await this.wait(this.closeTask, '录像还没收尾，已录的内容都在。请再点一次「结束会议」，先别关 Hub。', () => this.progressAt(stage)); this.lifecycleError = ''; }
    catch (e) { error = e; }
    finally {
      this.detachedNodes ||= new WeakSet();
      for (const n of this.sources || []) for (const node of [n.source, n.gain]) {
        if (this.detachedNodes.has(node)) continue;
        try { node.disconnect(); this.detachedNodes.add(node); } catch (e) { error ||= e; }
      }
      this.sources = (this.sources || []).filter(n => !this.detachedNodes.has(n.source) || !this.detachedNodes.has(n.gain));
      this.stoppedTracks ||= new WeakSet();
      for (const track of this.destination?.stream.getTracks() || []) {
        if (this.stoppedTracks.has(track)) continue;
        try { track.stop(); this.stoppedTracks.add(track); } catch (e) { error ||= e; }
      }
      if (this.ctx && this.ctx.state !== 'closed') {
        try {
          this.contextClosing ||= Promise.resolve().then(() => this.ctx.close()).catch(e => { this.contextClosing = null; throw e; });
          await this.wait(this.contextClosing, '录音设备还没关好，请稍后再点一次「结束会议」。');
        }
        catch (e) { error ||= e; }
      }
    }
    if (error) throw error;
  }
}
module.exports = { MeetingRecorder, MIMES, MIMES_NO_HW, orderedMimes, chunkHasVideo, HW_PROBE_CONFIG, HW_ENCODE_LABELS, videoCodec, videoContentType, probeHardwareEncode };
