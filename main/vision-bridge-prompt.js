'use strict';
//   开始：会话旁一条常驻提示「正在请 X 看图…」（读图要 5–20 秒，不让用户以为没反应）；
//   成功：收起进度提示，说明进会话状态行的 ⓘ（消息里本身也写明了「下面是 X 把图片转成的文字」）；
//   失败：消息照常只带图片路径发出，会话旁常驻一行原因和下一步。
// 只有消息里有图片、会话走公司模型代理时才会走到读图；其余情况 prepare 立刻返回原请求。
// 同一会话的消息按提交顺序走完这一步：带图那条在读图时，紧跟着发的纯文字消息排在它后面，不先送给模型（复审 P2-2）。
const bridge = require('../core/vision-bridge');

const lanes = new Map();
function prepare(request, session, sendToRenderer = () => {}, opts = {}) {
  const sessionId = request?.sessionId || session?.id || '';
  const prev = lanes.get(sessionId);
  const run = prev ? prev.then(() => prepareNow(request, session, sendToRenderer, opts)) : prepareNow(request, session, sendToRenderer, opts);
  const tail = run.catch(() => {});
  lanes.set(sessionId, tail);
  tail.then(() => { if (lanes.get(sessionId) === tail) lanes.delete(sessionId); });
  return run;
}

async function prepareNow(request, session, sendToRenderer, { alive = () => true } = {}) {
  const sessionId = request?.sessionId || session?.id || '';
  const noticeKey = `vision-bridge:${sessionId}`;
  const send = payload => { try { if (alive()) sendToRenderer('session-notice', { sessionId, ...payload }); } catch { /* 提示失败不影响发送 */ } };
  let started = false;
  let result = null;
  try {
    result = await bridge.prepare(request, session, {
      notify: ({ count, model }) => {
        started = true;
        send({ level: 'info', persistent: true, keepVisible: true, noticeKey,
          message: `正在请 ${model} 看图，把${count > 1 ? ` ${count} 张` : ''}图片转成文字交给当前模型（通常 5–20 秒）…` });
      },
    });
  } catch (error) {
    result = { failure: { message: `读图转述出错（${String(error?.message || error).slice(0, 120)}），这条消息只带图片路径发出。` } };
  }
  if (!result) return request;
  if (result.failure) {
    send({ dismissKey: started ? noticeKey : undefined, level: 'warning', persistent: true, keepVisible: true, noticeKey, message: result.failure.message });
    return request;
  }
  send({ dismissKey: noticeKey, level: 'info', persistent: true, message: result.note });
  return { ...request, text: result.text, visionBridge: { model: result.model, source: result.source } };
}

module.exports = { prepare };
