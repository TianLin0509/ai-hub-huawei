'use strict';
// 全桌面「按住说话」状态机（纯逻辑，可单测）：
//   idle ──按下──▶ pending ──按住满 holdMs 且没按别的键──▶ recording ──松开──▶ finishing ──结果回来──▶ idle
//   pending 期间按了别的键（右 Ctrl+C 这类组合键）或提前松开：回 idle，什么都不做；
//   recording 期间按住不足 minMs 就松开：视为误按，取消；
//   finishing（上一段还在识别 / 送字）期间再按：提示「上一段还在处理」，不开新录音。
// 定时器只在 pending 期间存在（按住 0.3 秒的判定），其它时候零定时器。
class PttMachine {
  constructor({ holdMs = 300, minMs = 700, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
    onStart = () => {}, onStop = () => {}, onCancel = () => {}, onBusy = () => {}, onPrepare = () => {} } = {}) {
    Object.assign(this, { holdMs, minMs, now, setTimer, clearTimer, onStart, onStop, onCancel, onBusy, onPrepare });
    this.state = 'idle'; this.timer = null; this.target = null; this.startedAt = 0;
  }
  keyDown(target) {
    if (this.state === 'finishing') { this.onBusy(); return; }
    if (this.state !== 'idle') return;
    this.state = 'pending'; this.target = target;
    this.onPrepare(target); // 提前准备浮条窗口，抢出按住判定的 0.3 秒
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.state !== 'pending') return;
      this.state = 'recording'; this.startedAt = this.now();
      this.onStart(this.target);
    }, this.holdMs);
  }
  other() {
    if (this.state === 'pending') this.reset(); // 组合键：不开始录音
  }
  keyUp() {
    if (this.state === 'pending') { this.reset(); return; }
    if (this.state !== 'recording') return;
    if (this.now() - this.startedAt < this.minMs) { const t = this.target; this.reset(); this.onCancel(t, 'too-short'); return; }
    this.state = 'finishing';
    this.onStop(this.target);
  }
  // 识别 + 送字流程结束（不论成败）
  finished() { if (this.state === 'finishing' || this.state === 'recording') this.reset(); }
  // 关开关、助手退出：无条件回到 idle
  abort() { const was = this.state, t = this.target; this.reset(); if (was === 'recording' || was === 'finishing') this.onCancel(t, 'aborted'); }
  reset() { if (this.timer) { this.clearTimer(this.timer); this.timer = null; } this.state = 'idle'; this.target = null; }
  hasTimer() { return !!this.timer; }
}
module.exports = { PttMachine };
