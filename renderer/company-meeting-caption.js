'use strict';
// 会议页「实时字幕（英→中）」开关（2026-11-29）：只在录制中可开；暂停、结束、换会议时自动关并收起悬浮窗。
// 开关调 meeting-caption:set，回 ok:false 时在开关旁就地一行原因；busy/error 只在悬浮窗角落显示，这里不提示。
const CHECK_MS = 1000;
const INFO = '英文发言约 2 秒后，在屏幕下方的悬浮条上显示中文（上行英文原句、下行中文）。只把识别出的英文句子交给会议 AI 翻译，声音不出本机。暂停或结束录制会自动关。字幕条可拖动，右侧 A+ 切换字号。';

function captionToggleHtml() {
  return `<span class="meeting-caption-toggle meeting-when-live" data-m="caption-wrap"><label class="meeting-chip" title="英文发言实时翻成中文，显示在置顶的字幕条上"><input type="checkbox" role="switch" data-m="caption" aria-label="实时字幕（英→中）">实时字幕（英→中）</label><small class="meeting-caption-reason" data-m="caption-reason" role="status" hidden></small><span class="meeting-caption-info" tabindex="0" title="${INFO}" aria-label="${INFO}">ⓘ</span></span>`;
}

function reasonText(error) {
  const text = String(error && error.message || error || '');
  if (/No handler registered/i.test(text)) return '这个版本还没装好字幕服务，更新 Hub 后再开';
  return text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').slice(0, 80) || '字幕没开起来，请稍后再试';
}

// setCaption(meetingId, enabled) → { ok, reason? }：页面传入，开时顺带让采集开始切短句（meeting-capture.js toggleCaption）。
// 主进程的处理器带 company-assistant: 前缀（meeting-ipc.js 统一注册）。
const SET_CHANNEL = 'company-assistant:meeting-caption:set';
// onOff：后端主动收了字幕（status off，例如暂停、会议中断）时调用，页面借它让采集停止切短句。
function createCaptionToggle({ root, ipc, getMeetingId, isRecording, setCaption, onOff = () => {}, setTimer = setInterval, clearTimer = clearInterval }) {
  const set = setCaption || ((meetingId, enabled) => ipc.invoke(SET_CHANNEL, { meetingId, enabled }));
  const input = root.querySelector('[data-m="caption"]'), reason = root.querySelector('[data-m="caption-reason"]');
  let on = false, pending = false, meetingId = null, timer = null;
  const showReason = text => { reason.textContent = text || ''; reason.title = text || ''; reason.hidden = !text; };
  const sync = () => { input.checked = on; input.disabled = pending || (!on && !isRecording()); };

  function watch() {
    if (on && !timer) timer = setTimer(check, CHECK_MS);
    if (!on && timer) { clearTimer(timer); timer = null; }
  }
  async function enable() {
    const target = getMeetingId();
    if (!target || !isRecording()) { showReason('开始录制后才能开字幕'); sync(); return; }
    pending = true; showReason(''); sync();
    try {
      const r = await set(target, true);
      if (r && r.ok) { on = true; meetingId = target; }
      else showReason(r?.reason || '字幕没开起来，请稍后再试');
    } catch (error) { showReason(reasonText(error)); }
    pending = false;
    // 等回复期间录制停了：立刻关掉，不留字幕条。
    if (on && (!isRecording() || getMeetingId() !== meetingId)) await disable();
    sync(); watch();
  }
  async function disable() {
    const target = meetingId || getMeetingId();
    on = false; meetingId = null; watch();
    try { ipc.send('meeting-caption-overlay:hide'); } catch (_) {}
    sync();
    if (!target) return;
    try { await set(target, false); } catch (_) { /* 关不掉后端也已收起字幕条 */ }
  }
  function check() {
    if (on && !pending && (!isRecording() || getMeetingId() !== meetingId)) void disable();
    else sync();
  }
  const onStatus = (_event, status) => {
    if (pending || !status) return;
    if (status.state === 'off' && on) { on = false; meetingId = null; watch(); try { onOff(); } catch (_) { /* 停切句失败不影响开关 */ } }
    sync();
  };

  input.addEventListener('change', () => { if (input.checked) void enable(); else void disable(); });
  ipc.on('meeting-caption:status', onStatus);
  sync();
  return {
    render: check,
    isOn: () => on,
    dispose: () => { ipc.removeListener('meeting-caption:status', onStatus); if (on) void disable(); clearTimer(timer); timer = null; },
  };
}

module.exports = { captionToggleHtml, createCaptionToggle, reasonText, SET_CHANNEL };
