'use strict';
// 桌宠 → 会议页（2026-12-24）：用户在桌宠上点了「开始录制 / 结束录制 / 接着录」，这里替他把会议页上现成的那几步走完。
// 不另写录制：选窗口、加密会议拦截、转写没装的确认、打开设备、保存，全部走会议页自己的 action()。
const { meetingRank } = require('./meeting-source-pick');
const hwndOf = id => (/^window:(\d+):/.exec(String(id || '')) || [])[1] || '';

// 该选哪个窗口。windows：会议软件的窗口清单（可能为 null＝没读到，就只按窗口名认）。
// 只有一个能确定时才返回 { id }；拿不准一律返回 { code, error }，由用户在会议页自己选，不替他猜。
// 读到了清单就只认清单里的窗口：浏览器里打开的「CloudMeeting 使用说明」这类同名网页不算。
const EXACT = /^(cloud\s*meeting|云会议|welink\s*meeting)$/i;
function pickMeetingSource(sources, windows) {
  const list = Array.isArray(sources) ? sources : [], byTitle = Array.isArray(windows) ? [] : list.filter(s => /^window:/.test(String(s.id)) && EXACT.test(String(s.name || '').trim()));
  if (Array.isArray(windows) && windows.length) {
    const usable = windows.filter(w => !w.minimized), ids = new Set(usable.map(w => w.hwnd));
    if (!usable.length) return { code: 'minimized', error: '会议窗口最小化了，录不到画面。先把它还原，再试一次。' };
    let hit = list.filter(s => ids.has(hwndOf(s.id)));
    if (hit.length > 1) { const best = Math.min(...hit.map(s => meetingRank(s.name))), named = hit.filter(s => meetingRank(s.name) === best); if (best < 2 && named.length === 1) hit = named; }
    if (hit.length === 1) return { id: hit[0].id };
    if (hit.length > 1) return { code: 'multiple', error: `会议软件开着 ${hit.length} 个窗口，请在会议页选好要录的那个，再点「开始会议」。` };
  }
  if (byTitle.length === 1) return { id: byTitle[0].id };
  if (byTitle.length > 1) return { code: 'multiple', error: `找到 ${byTitle.length} 个会议窗口，请在会议页选好要录的那个，再点「开始会议」。` };
  return { code: 'not-found', error: '没找到会议窗口（可能最小化了）。把它放到桌面上再试一次，或在会议页自己选。' };
}

async function runPetCommand(page, cmd = {}) {
  const fail = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });
  // mic：true 正在录本人麦克风 / false 有这一路但关了 / null 这一场没有这一路。hwnd：正在录的窗口，用来「回到会议」。
  const info = () => ({ ok: page.capturing(), state: page.captureState(), meetingId: page.meetingId(), mic: page.hasMic() ? page.micOn() : null, hwnd: hwndOf(page.sourceId()) });
  if (cmd.op === 'info') return info();
  if (cmd.op === 'mic') { if (!page.capturing() || !page.hasMic()) return fail('no-mic', '这一场没有在录麦克风。', { retry: false }); page.setMic(cmd.on === true); return info(); }
  if (cmd.op === 'stop') {
    if (!page.capturing()) return page.meetingLive() ? fail('elsewhere', '这场录制不在当前页面里，请到会议页处理。') : { ok: true };
    const r = await page.exclusive('stop', () => page.stop(cmd.auto ? { auto: '会议已结束（离会约 1 分钟没有回来）', autoKind: 'left' } : {}));
    return r || fail('busy', '会议页正在做别的操作，请稍后再试。');
  }
  if (cmd.op === 'rejoin') {
    // 画面还在就什么都不用做；断了才把已录的收好，再接着往同一场里录。
    if (!page.capturing()) return { ok: true };
    if (!page.disconnected()) return page.captureState() === 'lost' ? fail('save', '录制的内容没存上，已暂停。请到会议页点「重试保存」。') : info();
    const r = await page.exclusive('stop', async () => { await page.stop({ auto: '会议窗口断开后重新入会', autoKind: 'left' }); await page.resume(cmd.id, cmd.mic === false); return info(); });
    return r || fail('busy', '会议页正在做别的操作，请稍后再试。');
  }
  if (page.capturing()) return fail('recording', '已经有一场会议在录了。', { retry: false });
  await page.open();
  if (cmd.op === 'continue') {
    const r = await page.exclusive('continue', async () => { await page.resume(cmd.id, cmd.mic === false); return info(); });
    return r || fail('busy', '会议页正在做别的操作，请稍后再试。');
  }
  if (cmd.op !== 'start') return fail('unknown', '不认识的操作');
  const r = await page.exclusive('start', async () => {
    page.newMeeting();
    await page.loadSources();
    const pick = pickMeetingSource(page.sources(), cmd.windows);
    // 加密会议：公司的安全控制，一律不录（checkEncrypted 会直接抛出原因）。这里是替用户开录，核不出来也不录。
    if (!await page.checkEncrypted(pick.id || '')) { const text = '没能确认这场会议有没有加密，先不录。请再试一次，或在会议页自己开始。'; page.say(text); return fail('protection-unknown', text); }
    page.startMicOff(cmd.mic === false, [...(cmd.windows || []).map(w => String(w.hwnd)), hwndOf(pick.id)].filter(Boolean));
    if (!pick.id) { page.say(pick.error); return fail(pick.code, pick.error); }
    page.select(pick.id);
    await page.start();
    if (page.waitingAsrChoice()) return fail('asr', '本地转写还没装好，录了也出不了纪要。请在会议页点「先只录音」，或先装好本地转写。', { retry: false });
    return page.capturing() ? info() : fail('unknown', page.lastMessage() || '会议页没能开始录制');
  });
  return r || fail('busy', '会议页正在做别的操作，请稍后再试。');
}

// 会议页「更多」里的开关：入会时由桌宠问要不要录。和「助理 → 设置 → 桌宠」里是同一个设置；桌宠没开时说清楚，并能就地打开。
function petSwitchHtml() {
  return `<div class="meeting-pet-ask"><label class="meeting-chip"><input type="checkbox" role="switch" data-m="pet-ask">进入云会议时，由桌宠问我要不要录</label><small data-m="pet-ask-note"></small><button type="button" class="ca-btn" data-act-local="pet-on" hidden>打开桌宠</button></div>`;
}
function mountPetSwitch({ root, ipcRenderer }) {
  const input = root.querySelector('[data-m="pet-ask"]'), note = root.querySelector('[data-m="pet-ask-note"]'), on = root.querySelector('[data-act-local="pet-on"]');
  if (!input || !ipcRenderer) return () => {};
  const paint = data => {
    const s = data?.settings;
    root.querySelector('.meeting-pet-ask').hidden = !data?.available;
    if (!s) return;
    input.checked = s.meetAsk !== false; on.hidden = s.enabled === true || s.meetAsk === false;
    note.textContent = s.meetAsk === false ? '' : s.enabled === true ? '点「开始录制」才会录' : '桌宠没开，现在不会问';
  };
  const save = async patch => { try { paint(await ipcRenderer.invoke('hub-pet:set-settings', patch)); } catch (error) { note.textContent = '没存上：' + error.message; } };
  const load = () => { void ipcRenderer.invoke('hub-pet:get-settings').then(paint).catch(() => {}); };
  const onChanged = (_e, data) => paint(data);
  input.addEventListener('change', () => void save({ meetAsk: input.checked }));
  on.addEventListener('click', () => void save({ enabled: true }));
  root.querySelector('[data-m="more"]')?.addEventListener('toggle', load);
  ipcRenderer.on('hub-pet:settings-changed', onChanged);
  load();
  return () => ipcRenderer.removeListener('hub-pet:settings-changed', onChanged);
}

function wirePetMeeting({ ipcRenderer, page }) {
  if (!ipcRenderer) return () => {};
  const onCommand = async (_event, cmd = {}) => {
    let r;
    try { r = await runPetCommand(page, cmd); }
    catch (error) { const text = String(error?.message || error); r = { ok: false, code: error?.code || 'failed', error: text, ...(error?.code === 'MEETING_SOURCE_PROTECTED' ? { retry: false } : {}) }; try { page.say(text); } catch { /* 会议页还没建好 */ } }
    ipcRenderer.send('hub-pet:meeting-result', { ...r, token: cmd.token });
    void page.refresh().catch(() => {});
  };
  ipcRenderer.on('hub-pet:meeting-command', onCommand);
  return () => ipcRenderer.removeListener('hub-pet:meeting-command', onCommand);
}
module.exports = { petSwitchHtml, mountPetSwitch, pickMeetingSource, runPetCommand, wirePetMeeting };
