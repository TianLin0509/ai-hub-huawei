'use strict';

// Keep only the last state of each member, but never lose a timer tick.
// Swapping the map before flush also handles events fired by a view update.
function memberFrames(schedule, flush) {
  let batch = null;
  return (meetingId, sid, tick = false) => {
    if (batch?.meetingId !== meetingId) {
      const next = batch = { meetingId, members: new Map() };
      schedule(() => {
        if (batch !== next) return;
        batch = null;
        flush(next.meetingId, next.members);
      });
    }
    batch.members.set(sid, tick || batch.members.get(sid) || false);
  };
}

function avatarHint(label, dormant, running) {
  return label + (dormant ? '（休眠中，先在侧栏唤醒）'
    : running ? '（正在执行，也可接收补充；勾选决定下一条消息发给谁）' : '（勾选决定下一条消息发给谁）');
}

// Preserve focus, selection, and the existing keyboard/click handlers.
function updateAvatar(avatar, { dormant, running, label, src }) {
  if (!avatar) return false;
  const input = avatar.querySelector('input');
  const changed = avatar.classList.contains('disabled') !== dormant || input?.disabled !== dormant;
  if (changed) {
    avatar.classList.toggle('disabled', dormant);
    avatar.classList.toggle('dormant', dormant);
    avatar.tabIndex = dormant ? -1 : 0;
    avatar.setAttribute('aria-disabled', String(dormant));
    if (input) input.disabled = dormant;
  }
  const title = avatarHint(label, dormant, running);
  if (avatar.title !== title) avatar.title = title;
  const image = avatar.querySelector('img');
  if (image && image.alt !== label) {
    image.alt = label;
    avatar.setAttribute('aria-label', '发送给 ' + label);
  }
  if (image && image.getAttribute('src') !== src) image.setAttribute('src', src);
  return changed;
}

module.exports = { memberFrames, avatarHint, updateAvatar };
