'use strict';
// 实时字幕的短句切分（2026-11-29）：和会议转写的 8–20 秒切段（meeting-capture.js cutHere）是两条互不影响的路。
// 字幕要在说完约 2 秒内出中文，所以按说话停顿切短句：静音满 0.5 秒、且这句里有效语音满 0.6 秒就切；一直没停顿满 10 秒强切。
// 有效语音不到 0.6 秒的（咳嗽、敲键盘、一声「嗯」）直接丢掉，不送识别。
// 每 30 毫秒一帧判断有没有人说话：音量高于本路底噪的 3 倍（且不低于一个绝对下限）算说话；
// 底噪取最近的最小音量、慢慢回升，适应空调、风扇这类持续噪声。句首多留 0.3 秒、句尾留 0.2 秒，免得吞掉轻声的首尾音。
const FRAME_S = 0.03, SILENCE_S = 0.5, MIN_VOICE_S = 0.6, MAX_S = 10, PRE_S = 0.3, TAIL_S = 0.2, ABS_MIN = 0.006;

class CaptionSplitter {
  // onClip({ at, end, samples, rate, forced })：at / end 是会议时间轴上的毫秒。
  constructor({ rate = 16000, onClip } = {}) {
    this.rate = rate; this.onClip = onClip || (() => {}); this.frame = Math.max(1, Math.round(rate * FRAME_S));
    this.floor = null; this.reset(); this.pre = []; this.preLen = 0; this.rest = new Float32Array(0); this.restAt = 0;
  }
  reset() { this.parts = []; this.length = 0; this.voiced = 0; this.silent = 0; this.at = null; }
  // at：这块采样第一个点在会议时间轴上的毫秒。
  push(samples, at) {
    let buf = samples, start = at;
    if (this.rest.length) { buf = new Float32Array(this.rest.length + samples.length); buf.set(this.rest); buf.set(samples, this.rest.length); start = this.restAt; }
    let i = 0;
    for (; i + this.frame <= buf.length; i += this.frame) this.step(buf.subarray(i, i + this.frame), start + (i / this.rate) * 1000);
    this.rest = buf.slice(i); this.restAt = start + (i / this.rate) * 1000;
  }
  step(frame, at) {
    let sum = 0; for (const v of frame) sum += v * v;
    const rms = Math.sqrt(sum / frame.length);
    this.floor = this.floor == null ? rms : Math.min(rms, this.floor * 1.002 + 1e-6);
    const speech = rms > Math.max(ABS_MIN, this.floor * 3), copy = Float32Array.from(frame), dur = frame.length / this.rate;
    if (this.at === null) {
      if (!speech) { this.pre.push({ copy, at }); this.preLen += copy.length; while (this.preLen > PRE_S * this.rate && this.pre.length) this.preLen -= this.pre.shift().copy.length; return; }
      this.at = this.pre.length ? this.pre[0].at : at;
      for (const p of this.pre) { this.parts.push(p.copy); this.length += p.copy.length; }
      this.pre = []; this.preLen = 0;
    }
    this.parts.push(copy); this.length += copy.length;
    if (speech) { this.voiced += dur; this.silent = 0; } else this.silent += dur;
    const len = this.length / this.rate;
    if (this.silent >= SILENCE_S - 1e-9) {
      if (this.voiced >= MIN_VOICE_S - 1e-9) this.emit(Math.max(0, this.silent - TAIL_S), false);
      else this.reset();
    } else if (len >= MAX_S - 1e-9) this.emit(0, true);
  }
  // trimS：句尾多出来的静音，切掉后再送识别。
  emit(trimS, forced) {
    const keep = Math.max(0, this.length - Math.round(trimS * this.rate)), samples = new Float32Array(keep);
    let i = 0; for (const p of this.parts) { if (i >= keep) break; const n = Math.min(p.length, keep - i); samples.set(n === p.length ? p : p.subarray(0, n), i); i += n; }
    const at = Math.round(this.at), end = Math.round(this.at + keep / this.rate * 1000);
    this.reset();
    this.onClip({ at, end, samples, rate: this.rate, forced });
  }
  // 停止字幕或暂停采集时：手里正在说的这句，有效语音够就交出去，不够就丢。
  flush() { if (this.at !== null && this.voiced >= MIN_VOICE_S - 1e-9) this.emit(this.silent, false); else this.reset(); this.rest = new Float32Array(0); }
}

module.exports = { CaptionSplitter, FRAME_S, SILENCE_S, MIN_VOICE_S, MAX_S };
