'use strict';
// 字幕条的数据规则（不碰 DOM，单测直接跑）：同一句 id 先出英文、再补中文或跳过；
// 最多留最近 2 句，更早的淡出；跳过的句子中文行显示「—」，2 秒后让位。
(function (root) {
  const KEEP = 2, SKIP_HOLD_MS = 2000;

  function createCueList({ setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {} } = {}) {
    let cues = [];
    const timers = new Map();
    const changed = () => onChange(cues.slice());
    function drop(id) {
      clearTimer(timers.get(id)); timers.delete(id);
      const before = cues.length; cues = cues.filter(c => c.id !== id);
      if (cues.length !== before) changed();
    }
    function apply(line) {
      if (!line || line.id == null) return cues.slice();
      const id = String(line.id), state = ['en', 'zh', 'skip'].includes(line.state) ? line.state : (line.zh ? 'zh' : 'en');
      let cue = cues.find(c => c.id === id);
      if (!cue) {
        cue = { id, en: '', zh: '', state: 'en' };
        cues.push(cue);
        while (cues.length > KEEP) { const old = cues.shift(); clearTimer(timers.get(old.id)); timers.delete(old.id); }
      }
      if (line.en) cue.en = String(line.en);
      if (state === 'zh') { cue.state = 'zh'; cue.zh = String(line.zh || ''); }
      else if (state === 'skip') {
        cue.state = 'skip'; cue.zh = '';
        clearTimer(timers.get(id));
        timers.set(id, setTimer(() => drop(id), SKIP_HOLD_MS));
      }
      changed();
      return cues.slice();
    }
    function clear() { for (const t of timers.values()) clearTimer(t); timers.clear(); cues = []; changed(); }
    return { apply, clear, list: () => cues.slice() };
  }

  // 状态点：只有 busy/error/paused 显示，悬停一行原因。
  function statusDot(status) {
    const state = status && status.state;
    if (state !== 'busy' && state !== 'error' && state !== 'paused') return { hidden: true, state: '', title: '' };
    const fallback = state === 'busy' ? '翻译变慢了，部分句子可能只显示英文' : '字幕暂停：翻译出错，英文照常显示';
    return { hidden: false, state, title: String(status.message || fallback).slice(0, 120) };
  }
  // 字幕条上直接看得见的一行「字幕暂停 + 原因」：error / paused 时显示，恢复（on）或关掉时收起。
  function pauseLine(status) {
    const state = status && status.state;
    if (state !== 'error' && state !== 'paused') return { hidden: true, text: '' };
    const text = String(status.message || '字幕暂停：翻译出错，英文照常显示').slice(0, 120);
    return { hidden: false, text: text.startsWith('字幕暂停') ? text : '字幕暂停：' + text };
  }

  const api = { createCueList, statusDot, pauseLine, KEEP, SKIP_HOLD_MS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CaptionView = api;
})(typeof window !== 'undefined' ? window : globalThis);
