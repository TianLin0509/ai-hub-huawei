'use strict';

// 隔离桌面才装入。原卡片已经返回限流错误后，按真实提交号回放一条迟到的完成事件。
if (process.env.CLAUDE_HUB_E2E_FAKE_HOME !== '1' || !process.env.CLAUDE_HUB_DATA_DIR) throw Error('isolated only');
const { TranscriptTap } = require('../../core/transcript-tap');
const emit = TranscriptTap.prototype.emit;
TranscriptTap.prototype.emit = function(type, ev, ...args) {
  if (type === 'turn-error' && ev?.signalSource === 'acp' && ev.message === '429 Too Many Requests (late)') {
    setTimeout(() => this.emit('turn-complete', { ...ev, type:'turn-complete', message:undefined,
      answerText:'迟到的原答案', text:'迟到的原答案', completedAt:Date.now() }), 5000).unref();
  }
  return emit.call(this, type, ev, ...args);
};
require('../../main');
