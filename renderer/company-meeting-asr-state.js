'use strict';

const { reviewStage } = require('./company-meeting-understanding');

function meetingAsrState(asr = {}, meeting = null, status = {}) {
  const audio = (meeting?.events || []).filter(event => event.kind === 'audio' && event.asr !== 'done' && event.asr !== 'skipped');
  const failed = audio.filter(event => event.asr === 'error').length;
  const installing = !!asr.phase;
  const size = asr.sizeText || '300 MB';
  // r59：有结构化进度时，数字由下方统一进度条显示，这里只留一句话。
  const setupText = asr.error ? `本地转写：${asr.error}` : installing && asr.progress ? '本地转写：正在安装，可以先录音，装好后自动补转写' : installing ? `本地转写：${asr.phase}`
    : asr.upgrade ? `本地转写：旧引擎可用但较慢，建议升级（约 ${size}，更快、中文更准）` : asr.ready ? '本地转写：已就绪' : `本地转写：未安装（约 ${size}）`;
  const install = !asr.ready || !!asr.error || !!asr.upgrade;
  const reviewReady = !!meeting?.summary && !audio.length && !meeting.finalRequested && !meeting.requested
    && (!meeting.job || (meeting.job.kind === 'prime' && !meeting.job.timedOut));
  const installLabel = asr.error ? '重新安装' : installing ? '安装中' : asr.upgrade ? '升级转写引擎' : '现在安装';
  // 先等语音齐全。此时即便理解会话也报错，主提示和按钮都只处理转写。
  const reviewFailed = audio.length ? null : reviewStage({ ...status, meeting }, reviewReady);
  const failureText = reviewFailed && [reviewFailed.text, reviewFailed.reason].filter(Boolean).join('：');
  const waiting = `还有 ${audio.length} 段语音${failed ? `（${failed} 段失败）` : ''}`;
  const audioText = !asr.ready
    ? (asr.error || installing ? setupText : waiting + '，装好本地转写后会接着出纪要')
    : '等待本地转写：' + waiting;
  return {
    setupText, install, installing, installLabel,
    pending: audio.length, failed, reviewReady, reviewFailed,
    reviewText: audio.length ? audioText : failureText || (reviewReady ? '纪要已生成' : '纪要整理中'),
    reviewAction: audio.length ? (!asr.ready ? 'install' : failed ? 'retry-asr' : '') : reviewFailed?.action || '',
    reviewLabel: audio.length ? (!asr.ready ? installLabel : failed ? '重试失败转写' : '') : reviewFailed?.label || '',
  };
}

module.exports = { meetingAsrState };
