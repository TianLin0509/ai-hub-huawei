'use strict';
// 全桌面语音的「静音闸门」（浮条页与单测共用）：
//  - 没听到声音之前，录到的音频只在本地缓存，不送识别（纯静音段送识别会报错或白耗额度）；
//  - 第一次听到声音时，连同前面约 0.5 秒（preroll）一起放行，开口的第一个字不丢；
//  - 整段音频另存一份，识别失败时「重试」直接用这段重送，不用再说一遍（最长 5 分钟，约 28 MB）。
(function (root) {
  function createGate({ threshold = 0.02, prerollChunks = 6, maxKeep = 4000 } = {}) {
    let heard = false; const pre = []; const all = [];
    return {
      // 返回本次应当送去识别的音频块（可能是 0 个、1 个，或首次开口时的一串）
      push(pcm, peak) {
        if (all.length < maxKeep) all.push(pcm);
        if (heard) return [pcm];
        pre.push(pcm); if (pre.length > prerollChunks) pre.shift();
        if (peak > threshold) { heard = true; return pre.splice(0); }
        return [];
      },
      heard: () => heard,
      recorded: () => all.slice(),
    };
  }
  const api = { createGate };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.GvGate = api;
})(typeof window !== 'undefined' ? window : globalThis);
