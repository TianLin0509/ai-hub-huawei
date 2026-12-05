'use strict';
// 桌宠轻音效（内源 #162，2026-12-05）：摸它时一声很轻、很短的「啵 / 呼噜 / 叮」，等你确认时一声低双音。
// 纯 WebAudio 合成（振荡器 + 音量包络），不带音频文件、不加依赖。默认关，设置页和右键菜单里打开。
// 纯函数部分（这一刻能不能响、冷却）渲染端与单测共用；播放器第一次真要响时才建 AudioContext，窗口隐藏时挂起。
(function (root) {
  // 音量三档（设置页「轻 / 中 / 响」），默认中 = 35%。
  const VOLUMES = Object.freeze({ low: 0.2, mid: 0.35, high: 0.6 });
  const PEAK = 0.25;            // 音量 100% 时的峰值增益：整体压得很轻，办公室里不突兀
  const SAME_KIND_MS = 400;     // 同一种音 400ms 内只响一次，连摸不刺耳
  const ALERT_GAP_MS = 5000;    // 提醒音全局至少隔 5 秒；同一张等你确认卡片只响一次
  const PENDING_ALERT_MS = 3000; // 「只在提醒时出现」：窗口还没显出来时提醒音先记着，3 秒内显出来且还是这张卡片就补响
  const SAME_TAP_MS = 80;       // 一下动作只响一声：摸头时主进程连发「摸头」和「+1」，后到的那声不叠上去

  // 每种音的音色：notes 依次播放，每个音 { f: 起始频率, to: 结束频率, ms: 时长, type: 波形 }。
  // 摸它的音都在 40–150ms 之内，彼此音高、走向不同，听得出是哪种动作。
  const VOICES = Object.freeze({
    pat:   { touch: true,  notes: [{ f: 220, to: 170, ms: 140, type: 'triangle' }] },                                  // 摸头：低低的「呼噜」
    poke:  { touch: true,  notes: [{ f: 520, to: 880, ms: 60, type: 'sine' }] },                                       // 戳肚子：上扬的「啵」
    pet:   { touch: true,  notes: [{ f: 600, to: 720, ms: 100, type: 'sine' }] },                                      // 摸摸：软软的一声
    plus:  { touch: true,  notes: [{ f: 1320, to: 1320, ms: 90, type: 'sine' }] },                                     // 亲密度 +1：「叮」
    combo: { touch: true,  notes: [{ f: 900, to: 320, ms: 150, type: 'sine' }] },                                      // 连点晕了：往下滑
    cheer: { touch: true,  notes: [{ f: 784, to: 784, ms: 60, type: 'sine' }, { f: 1047, to: 1047, ms: 70, type: 'sine' }] },  // 勾掉待办：两个小音往上
    alert: { touch: false, notes: [{ f: 392, to: 392, ms: 110, type: 'sine' }, { f: 330, to: 330, ms: 130, type: 'sine' }] },  // 等你确认：低双音
  });

  const volumeOf = v => (Object.prototype.hasOwnProperty.call(VOLUMES, v) ? VOLUMES[v] : VOLUMES.mid);

  // 这一刻能不能响：返回空串＝能响，否则是不响的原因（单测和调试用）。
  // state：主进程推来的桌宠状态（sound 只在开着任一开关时才带）；hidden：窗口不可见。
  function blockReason(kind, state, { hidden = false } = {}) {
    const voice = Object.prototype.hasOwnProperty.call(VOICES, kind) ? VOICES[kind] : null;   // 只认自己的音色（toString 之类不算）
    if (!voice) return 'unknown';
    const s = state || {};
    const sound = s.sound || null;
    if (!sound || (voice.touch ? sound.touch !== true : sound.alert !== true)) return 'off';
    if (hidden) return 'hidden';
    if (s.hush === true || s.mode === 'quiet') return 'quiet';        // 安静档、安静一小时、今天别说话、专注中
    if (s.focus) return 'focus';
    if (s.meeting === true) return 'meeting';
    // 全屏：躲到屏幕边（peeking），或关了「全屏时躲边」/ 全屏中被拖出来（主进程在 sound 里带 fullscreen）
    if (s.peeking === true || sound.fullscreen === true) return 'fullscreen';
    if (s.lowPower === true) return 'low-power';
    if (s.locked === true) return 'locked';   // 锁屏、睡眠：没人在电脑前（r2f 复审 P2-3）
    return '';
  }

  // 冷却：同种音 400ms；不同的摸它音 80ms 内只响第一声；提醒音同一张卡片只响一次（卡片 id 每次等待都不同：同一个长会话第二次等确认照样响）、全局至少隔 5 秒。
  // ready 只看能不能响、不记账；note 在真放出声后才记账（复审 P2-2：没建成音频时不占冷却名额）。allow = ready + note。
  function createGate() {
    const lastAt = Object.create(null);
    const alerted = new Set();
    let lastAlertAt = -Infinity, lastTouchAt = -Infinity;
    function ready(kind, t, cardId) {
      if (kind === 'alert') {
        const key = String(cardId || '');
        return !(key && alerted.has(key)) && t - lastAlertAt >= ALERT_GAP_MS;
      }
      return t - (lastAt[kind] ?? -Infinity) >= SAME_KIND_MS && t - lastTouchAt >= SAME_TAP_MS;
    }
    function note(kind, t, cardId) {
      lastAt[kind] = t;
      if (kind !== 'alert') { lastTouchAt = t; return; }
      lastAlertAt = t;
      const key = String(cardId || '');
      if (key) { alerted.add(key); if (alerted.size > 200) alerted.delete(alerted.values().next().value); }
    }
    return { ready, note, allow(kind, t, cardId) { if (!ready(kind, t, cardId)) return false; note(kind, t, cardId); return true; } };
  }

  // 播放器。getState / isHidden / now 由调用方给；AudioCtx 默认取 window.AudioContext（单测传假的）。
  function createPlayer({ getState, isHidden = () => false, now = () => Date.now(), AudioCtx } = {}) {
    const gate = createGate();
    let ctx = null, pending = null;
    const Ctor = () => AudioCtx || (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null;
    function ensure() {
      if (ctx) return ctx;
      const C = Ctor();
      if (!C) return null;
      try { ctx = new C(); } catch (_) { ctx = null; }
      return ctx;
    }
    function schedule(c, voice, volume) {
      const peak = Math.max(0.0002, Math.min(1, Number(volume) || 0) * PEAK);   // 指数包络不能到 0
      let at = c.currentTime + 0.005;
      for (const n of voice.notes) {
        const dur = n.ms / 1000;
        const osc = c.createOscillator();
        const g = c.createGain();
        osc.type = n.type;
        osc.frequency.setValueAtTime(n.f, at);
        if (n.to !== n.f) osc.frequency.exponentialRampToValueAtTime(n.to, at + dur);
        // 包络：8ms 起音，之后指数衰减到几乎无声，不咔哒
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(peak, at + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(g); g.connect(c.destination);
        osc.start(at); osc.stop(at + dur + 0.02);
        at += dur;
      }
    }
    // 返回空串＝放了；否则是没放的原因。
    function play(kind, { cardId } = {}) {
      const state = (getState && getState()) || {};
      const why = blockReason(kind, state, { hidden: !!isHidden() });
      // 复审 P1-1：「只在提醒时出现」时主进程先推状态、再把藏起来的窗口放出来，卡片举起那一刻窗口还不可见。
      // 只有「仅因为不可见」被拦的提醒音才记下，等窗口显出来再补（真藏着时照样不响）。
      if (kind === 'alert') pending = why === 'hidden' && cardId ? { cardId, at: now() } : null;
      if (why) return why;
      const t = now();
      if (!gate.ready(kind, t, cardId)) return 'cooldown';
      const c = ensure();
      if (!c) return 'no-audio';
      try {
        if (c.state === 'suspended' && typeof c.resume === 'function') void Promise.resolve(c.resume()).catch(() => {});
        schedule(c, VOICES[kind], volumeOf(state.sound && state.sound.volume));
      } catch (_) { return 'error'; }
      gate.note(kind, t, cardId);
      return '';
    }
    // 窗口隐藏时挂起，回来时不主动恢复（下次真要响时 play 里再恢复）。
    function suspend() { if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') void Promise.resolve(ctx.suspend()).catch(() => {}); }
    // 窗口显出来时调用：还挂着的提醒音、3 秒内、卡片还是那张（currentCardId），就补响一次。返回 play 的结果，没得补返回 'none'。
    function onVisible(currentCardId) {
      const p = pending; pending = null;
      if (!p || p.cardId !== currentCardId || now() - p.at > PENDING_ALERT_MS) return 'none';
      return play('alert', { cardId: p.cardId });
    }
    return { play, suspend, onVisible, hasContext: () => !!ctx };
  }

  const api = { VOLUMES, VOICES, PEAK, SAME_KIND_MS, SAME_TAP_MS, ALERT_GAP_MS, PENDING_ALERT_MS, volumeOf, blockReason, createGate, createPlayer };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HubPetSound = api;
})(typeof window !== 'undefined' ? window : globalThis);
