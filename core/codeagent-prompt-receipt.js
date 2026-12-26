'use strict';

// 同一后台 8 路实测，两轮正常 7 路从提交到 busy 最慢分别为 1.753 和 2.241 秒。
// 慢启动也可能返回空列表，给首问与普通发送相同的等待时间再核查。
const { SILENCE_MS, timerResumeAt } = require('./session-warning');
const STOP_MS = 3000;

function watchReceipt(client, pending, response, repeat) {
  if (response.status !== 202 || response.json?.message_id || response.json?.messageID ||
      !client.personalCard || !client.retirement || !client.canCheckReceipt?.() ||
      pending.requireTranscriptIdentity || pending.adopted || pending.round !== 1 ||
      client.resumeId || client.pending !== pending || pending.sawBusy) return;
  const stream = client.sse;
  const key = '/api/v2/session/' + encodeURIComponent(client.sessionId);
  const fresh = () => client.pending === pending && !client.closed && !pending.cancelled &&
    !pending.sawBusy && !pending.unknown && !pending.firstAssistantSeen && !pending.lastLiveAt &&
    !pending.newMessages.size && !client.incoming.size && !client.activeTools.size;
  const certain = () => fresh() && stream && client.sse === stream && !stream.destroyed &&
    client.host.retirement === client.retirement && client.canCheckReceipt?.() &&
    client.serveStatus === 'idle' && client.transcriptSize() === pending.transcriptBase;

  const unknown = () => {
    if (!fresh()) return;
    // 保留迟到的原轮结果和停止按钮，不能把一次收件超时当作断线或未送达。
    pending.receiptUnconfirmed = true;
    client.markUnknown('CodeAgent 没有确认开始处理。为防止重复执行，请核对后台记录再继续。', 'receipt');
  };
  async function empty() {
    const res = await client.call('GET', key + '/message' + client.query + '&limit=1', undefined, STOP_MS);
    const rows = Array.isArray(res.json) ? res.json : res.json?.data;
    if (res.status !== 200 || !Array.isArray(rows)) return null;
    return !rows.length && !res.json?.cursor?.previous;
  }
  async function check() {
    if (!certain()) return;
    client.emit('receipt-check', 'CodeAgent 还没开始回答，正在核对是否收到。');
    // 空列表只能说明还没落盘。另需停止请求成功、此后新到的空闲事件和再次核空。
    const missing = await empty();
    if (!certain() || missing === false) return client.emit('receipt-check', '');
    if (missing !== true) return unknown();
    // 仅收到 idle 不能证明排队中的消息也作废了。必须先收到该首问明确的中止事件。
    let abortedAt = null;
    pending.receiptStopping = () => {
      if (!certain()) return false;
      abortedAt = client.statusSeq || 0;
      return true;
    };
    const stop = await client.call('POST', key + '/abort' + client.query, {}, STOP_MS);
    if (!(stop.status >= 200 && stop.status < 300) || !certain()) return unknown();
    const stopped = () => abortedAt !== null && client.statusSeq > abortedAt;
    if (!stopped()) {
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); client.off('serve-idle', done); resolve(); };
        const timer = setTimeout(done, STOP_MS);
        timer.unref?.();
        client.once('serve-idle', done);
      });
    }
    if (!stopped() || !certain() || !await empty() || !certain()) return unknown();
    pending.receiptStopping = null;
    const rejected = () => {
      pending.submitted = false;
      client.rejectBeforeSend('CodeAgent 两次都没收到这条消息，请重试。');
    };
    if (!repeat) return rejected();
    client.emit('receipt-check', '已确认后台没有收到，正在重新发送一次。');
    if (!certain()) return unknown();
    const retry = await repeat();
    if (!fresh()) return;
    if (retry.connectError || retry.status >= 400) return rejected();
    if (!(retry.status >= 200 && retry.status < 300)) return unknown();
    client.emit('receipt-check', '');
    watchReceipt(client, pending, retry, null);
  }
  const waitMs = client.firstEventMs || SILENCE_MS;
  const beginCheck = expectedAt => {
    const left = timerResumeAt(pending, expectedAt) + waitMs - Date.now();
    if (left > 0) {
      pending.receiptTimer = setTimeout(beginCheck, left, Date.now() + left);
      pending.receiptTimer.unref?.();
      return;
    }
    void check().catch(unknown).finally(() => { pending.receiptStopping = null; });
  };
  pending.receiptTimer = setTimeout(beginCheck, waitMs, Date.now() + waitMs);
  pending.receiptTimer.unref?.();
}

module.exports = { watchReceipt };
