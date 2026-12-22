'use strict';
// 全天伴侣录音页（隐藏窗口里跑，2026-12-21）：系统声音（对方）+ 麦克风（自己）→ 16 kHz → Opus（默认 32 kbps 单声道），
// 每 10 秒交一块给主进程追加落盘。不录画面：系统声音必须借屏幕源才能采，拿到后立刻停掉画面轨道。
// stereo=true 时改成双声道：左 = 对方，右 = 自己（留给以后区分说话人）。
(function (root) {
  const TIMESLICE_MS = 10000;
  const MIME = 'audio/webm;codecs=opus';

  function createCompanionCapture({ media, AudioContextCtor, MediaRecorderCtor, MediaStreamCtor, send, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
    let ctx = null, recorder = null, streams = [], chain = Promise.resolve(), stopping = null;

    async function systemAudio(sourceId) {
      const video = { mandatory: { chromeMediaSource: 'desktop', ...(sourceId ? { chromeMediaSourceId: sourceId } : {}), maxWidth: 320, maxHeight: 180, maxFrameRate: 1 } };
      const stream = await media.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } }, video });
      streams.push(stream);
      const audio = stream.getAudioTracks();
      if (!audio.length) throw new Error('没拿到系统声音');
      // 不录画面：停掉画面轨道。个别系统上停画面会连带停声音，那就保留画面轨道（1 帧/秒、320×180，开销很小）。
      const videoTracks = stream.getVideoTracks();
      videoTracks.forEach(t => t.stop());
      await wait(300);
      if (audio[0].readyState === 'ended') {
        const again = await media.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } }, video });
        streams.push(again);
        return { track: again.getAudioTracks()[0], keptVideo: true };
      }
      return { track: audio[0], keptVideo: false };
    }

    async function micAudio() {
      const stream = await media.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      streams.push(stream);
      return stream.getAudioTracks()[0];
    }

    async function start({ sourceId = '', bitrate = 32000, stereo = false } = {}) {
      let sys = null, mic = null, sysError = '', micError = '';
      try { sys = await systemAudio(sourceId); } catch (error) { sysError = error?.message || String(error); }
      try { mic = await micAudio(); } catch (error) { micError = error?.message || String(error); }
      if (!sys && !mic) throw new Error(`系统声音和麦克风都没打开（${sysError || '?'}；${micError || '?'}）`);
      ctx = new AudioContextCtor({ sampleRate: 16000 });
      if (ctx.state === 'suspended' && ctx.resume) await ctx.resume();
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = stereo ? 2 : 1;
      dest.channelCountMode = 'explicit';
      const node = track => ctx.createMediaStreamSource(new MediaStreamCtor([track]));
      if (stereo) {
        const merger = ctx.createChannelMerger(2);
        if (sys) node(sys.track).connect(merger, 0, 0);
        if (mic) node(mic).connect(merger, 0, 1);
        merger.connect(dest);
      } else {
        for (const track of [sys?.track, mic].filter(Boolean)) {
          const gain = ctx.createGain(); gain.gain.value = sys && mic ? 0.7 : 1;
          node(track).connect(gain); gain.connect(dest);
        }
      }
      recorder = new MediaRecorderCtor(dest.stream, { mimeType: MIME, audioBitsPerSecond: bitrate });
      recorder.ondataavailable = event => {
        if (!event.data || !event.data.size) return;
        // 按到达顺序依次交，保证文件里的块不乱序。
        chain = chain.then(() => event.data.arrayBuffer()).then(data => send({ type: 'chunk', data }))
          .catch(error => send({ type: 'chunk-failed', message: error?.message || String(error) }));
      };
      recorder.onerror = event => send({ type: 'error', message: `编码出错：${event?.error?.message || '未知'}` });
      recorder.start(TIMESLICE_MS);
      // 录音中设备断开（拔耳机、切蓝牙、远程桌面重连）：一路断了照录另一路并提示；两路都断了按出错收尾（主进程 1 分钟后重开）。
      const live = { system: !!sys, mic: !!mic };
      const lost = which => () => {
        if (stopping || !live[which]) return;
        live[which] = false;
        if (!live.system && !live.mic) send({ type: 'error', message: '系统声音和麦克风都断开了' });
        else send({ type: 'warn', message: which === 'mic' ? '麦克风断开了，只录到系统声音' : '系统声音断开了，只录到麦克风' });
      };
      if (sys) sys.track.addEventListener?.('ended', lost('system'));
      if (mic) mic.addEventListener?.('ended', lost('mic'));
      const warn = !sys ? `只录到麦克风（系统声音没打开：${sysError}）` : !mic ? `只录到系统声音（麦克风没打开：${micError}）` : '';
      const info = { type: 'started', system: !!sys, mic: !!mic, keptVideo: !!sys?.keptVideo, warn, mime: MIME, bitrate, stereo };
      send(info);
      return info;
    }

    function release() {
      for (const s of streams) for (const t of s.getTracks()) { try { t.stop(); } catch { /* 已停 */ } }
      streams = [];
      try { ctx?.close(); } catch { /* 已关 */ }
      ctx = null; recorder = null;
    }

    function stop() {
      if (stopping) return stopping;
      stopping = new Promise(resolve => {
        if (!recorder || recorder.state === 'inactive') { chain.then(() => { release(); resolve(); }); return; }
        recorder.onstop = () => { chain.then(() => { release(); resolve(); }); };
        try { recorder.stop(); } catch { release(); resolve(); }
      }).then(() => send({ type: 'stopped' }));
      return stopping;
    }

    return { start, stop };
  }

  if (typeof module === 'object' && module.exports) module.exports = { createCompanionCapture, TIMESLICE_MS, MIME };
  if (root && root.mcomp) {
    const capture = createCompanionCapture({ media: root.navigator.mediaDevices, AudioContextCtor: root.AudioContext, MediaRecorderCtor: root.MediaRecorder, MediaStreamCtor: root.MediaStream, send: m => root.mcomp.send(m) });
    root.mcomp.onCommand(cmd => {
      if (cmd?.op === 'start') capture.start(cmd).catch(error => root.mcomp.send({ type: 'error', message: error?.message || String(error) }));
      if (cmd?.op === 'stop') capture.stop();
    });
  }
})(typeof window !== 'undefined' ? window : null);
