'use strict';
const { captionToggleHtml } = require('./company-meeting-caption');
const { companionToggleHtml, companionListHtml } = require('./company-meeting-companion');
const { iconHintHtml } = require('./launch-field-hint');
const { HINT: LOW_OVERHEAD_HINT } = require('./meeting-low-overhead');

// C layout: grounded topic navigation, one evidence stream, and persistent minutes.
const icon = (d, size = 16) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  speaker: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  export: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  doc: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  send: '<path d="M4 12l16-8-6 16-3-7z"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
};
const QUICK_QUESTIONS = ['我刚进来，用几句话讲清现在讨论到哪了、定了什么、要我做什么', '目前确定了哪些结论？', '还有哪些问题待确认？', '行动项和负责人是谁？'];

// 会前的折叠区与设置弹窗共用选项，前者只改新会议默认值。
function understandingFields(prefix = '') {
  return `<label class="meeting-menu-field">自动更新理解<select data-m="${prefix}interval" aria-label="自动更新间隔" disabled>${[[0,'关闭'],[1,'每 1 分钟'],[3,'每 3 分钟'],[5,'每 5 分钟'],[10,'每 10 分钟']].map(([v,l]) => `<option value="${v}"${v === 3 ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="meeting-menu-field" data-m="${prefix}engine-field" hidden>会议 AI（引擎 · 模型）<select data-m="${prefix}engine" aria-label="会议 AI" disabled></select></label>
        <label class="meeting-menu-field" data-m="${prefix}fast-model-field">快速档模型<select data-m="${prefix}fast-model" aria-label="快速档模型" disabled></select></label>`;
}
// 设置页「会议」分组（2026-12-12 拆「…」面板）：理解间隔、会议 AI / 快速档模型、截图区域、本地转写。
function meetingSettingsTemplate() {
  return `<div class="meeting-settings-block" data-m="settings-block">
    <p class="meeting-settings-note" data-m="settings-note">截图区域用于下一场开始录制。</p>
    <p class="meeting-settings-status" data-m="settings-status" role="status" aria-live="polite" hidden></p>
    <div class="meeting-settings-grid">
      <section class="meeting-settings-col"><h4>会议理解</h4>
        ${understandingFields()}
        <p class="meeting-route-line" data-m="route-line" role="status" hidden></p>
        <div class="meeting-model-catalog" data-m="model-catalog" hidden><span data-m="model-catalog-status" role="status"></span> <button class="ca-btn" data-m="model-catalog-retry" type="button" hidden>重新获取模型</button><button class="ca-btn" data-m="install-codeagent" type="button" hidden>去安装 CodeAgent</button></div>
        <p class="meeting-settings-sub" data-m="settings-meeting"></p>
      </section>
      <section class="meeting-settings-col"><h4>截图区域</h4><div class="meeting-region-row"><img data-m="preview" alt="所选窗口预览"><p>精选截图使用指定区域，原始录像保留完整共享窗口。</p><div class="meeting-crop">${[['x','左',0],['y','上',0],['w','宽',100],['h','高',100]].map(([k,l,v]) => `<label>${l}<input type="number" min="0" max="100" value="${v}" data-crop="${k}" aria-label="截图区域${l}">%</label>`).join('')}</div></div>
        <h4>本地转写</h4><p class="meeting-asr" data-m="asr">正在读取本地转写状态…</p><div class="meeting-asr-dlp" data-asr-dlp></div><p data-dl-source="meeting-asr"></p><div class="meeting-tools"><button class="ca-btn" data-act="install">安装 / 修复本地转写</button><button class="ca-btn" data-act="retry-asr" disabled>重试失败转写</button></div>
      </section>
    </div>
  </div>`;
}

function meetingTemplate() {
  return `<header class="meeting-topbar">
    <div class="meeting-record-state"><i data-m="record-dot"></i><strong data-m="record-label">尚未开始</strong><span data-m="clock">00:00</span></div>
    <div class="meeting-levels" data-m="levels"></div>
    <div class="meeting-session-name"><h3 data-m="session-title">会议伴侣</h3><button type="button" class="meeting-rename-btn" data-act-local="rename-title" data-m="rename-title" title="改会议名称" aria-label="改会议名称" hidden>✎</button><span data-m="source-label">截图、原话和问答，按时间留下来</span></div>
    <div class="meeting-actions">
      ${companionToggleHtml()}
      ${captionToggleHtml()}
      <button class="ca-btn meeting-when-live" data-act="pause" disabled>${icon(ICONS.pause)}<span>暂停</span></button>
      <button class="ca-btn meeting-stop meeting-when-live" data-act="stop" disabled>${icon(ICONS.stop)}<span>结束会议</span></button>
      <button class="ca-btn meeting-when-review" data-act="open-full" disabled>${icon(ICONS.play)}<span>完整录像</span></button>
      <button class="ca-btn meeting-when-review" data-act="save-video" disabled>${icon(ICONS.export)}<span>保存视频</span></button>
      <button class="ca-btn meeting-when-review" data-act="new">${icon(ICONS.plus)}<span>新会议</span></button>
      <details class="meeting-more" data-m="more"><summary class="ca-btn" aria-label="更多会议操作" title="更多会议操作">${icon(ICONS.more)}<span>更多</span></summary><div class="meeting-more-panel">
        <label class="meeting-menu-field">历史会议<select data-m="history" aria-label="历史会议"></select></label>
        <div class="meeting-autoname" data-m="autoname" hidden><span data-m="autoname-text"></span><button class="ca-btn" data-act="autoname" title="给还叫「未命名会议」的历史会议补上名字：先按当天的 WeLink 会议主题，再按纪要的第一个议题；文件夹不改名">一键补名</button></div>
        <div class="meeting-storage" data-m="storage"><span data-m="storage-text">材料保存在本机</span><button class="ca-btn" data-act="open-folder" title="在资源管理器里打开会议材料（纪要、原话、截图、录音、录像）所在的文件夹">打开材料文件夹</button></div><p class="meeting-storage-note" data-m="storage-note" hidden></p>
        ${companionListHtml()}
        ${require('./company-meeting-pet').petSwitchHtml()}
        <div class="meeting-menu-actions"><button class="ca-btn" data-act-local="meeting-settings">会议设置</button><button class="ca-btn" data-act="sources">刷新共享窗口列表</button><button class="ca-btn" data-act-local="toggle-transcript" aria-pressed="false">隐藏时间流中的原话</button></div>
      </div></details>
    </div>
  </header>
  <div class="meeting-resume" data-m="resume" role="alert" hidden><span class="meeting-resume-text" data-m="resume-text"></span><button class="ca-btn primary" data-act="continue">继续录制</button><button class="ca-btn" data-act-local="view-interrupted">查看记录</button><button class="meeting-notice-close" data-act-local="dismiss-resume" aria-label="关闭这条提示" title="不再提示">${icon(ICONS.close,14)}</button></div>
  <div class="meeting-notice"><p class="meeting-message" role="status" data-m="message"></p><div data-m="agent-help"></div><button class="ca-btn" data-act="retry-save" hidden>重试保存</button><button class="ca-btn" data-act="release-retry" data-m="release-retry" hidden>释放并重试</button><button class="meeting-notice-close" data-act-local="dismiss" aria-label="关闭提示">${icon(ICONS.close,14)}</button></div>
  <div class="meeting-columns">
    <nav class="meeting-topic-pane" aria-label="会议议题与时间定位"><h3 data-m="topics-label">议题</h3><p class="meeting-topic-hint" data-m="topics-hint">有出处的议题会显示在这里</p><div data-m="topics"></div></nav>
    <main class="meeting-evidence-pane">
      <section class="meeting-setup-card" data-m="setup"><div class="meeting-setup-main"><div class="meeting-setup-fields"><h3>准备开始一场会议</h3><p data-m="setup-text">选好共享窗口和声音来源。录像和声音只留在本机，会议 AI 只读取提炼后的图文。</p><div class="meeting-setup">
        <label class="meeting-field"><span>会议名称</span><input data-m="title" aria-label="会议名称" placeholder="可选；不填会按 WeLink 会议主题或会议内容自动起名"></label>
        <div class="meeting-field"><span>采集声音</span><span class="meeting-inline"><label class="meeting-chip"><input type="checkbox" data-m="system" checked>${icon(ICONS.speaker,15)}系统声音</label><label class="meeting-chip"><input type="checkbox" data-m="mic" checked>${icon(ICONS.mic,15)}麦克风</label></span></div>
        <div class="meeting-field"><span>录制画面</span><span class="meeting-inline"><label class="meeting-chip"><input type="checkbox" data-m="low-overhead">低开销</label>${iconHintHtml(LOW_OVERHEAD_HINT)}<small class="meeting-low-overhead-reason" data-m="low-overhead-reason" hidden></small></span></div>
      </div><details class="meeting-defaults" data-m="defaults"><summary>新会议默认设置</summary>
        ${understandingFields('default-')}
        <p class="meeting-route-line" data-m="default-route" hidden></p>
        <p class="meeting-settings-status" data-m="default-status" role="status" hidden></p>
      </details><div class="meeting-asr meeting-inline" role="status"><span data-m="setup-asr">正在检查本地转写…</span><button class="ca-btn" data-act="install" data-m="setup-asr-install" hidden>现在安装</button><span data-dl-source="meeting-asr"></span></div><div class="meeting-asr-dlp" data-asr-dlp></div>
      <div class="meeting-asr" data-m="record-only-confirm" role="group" aria-label="缺少本地转写，确认继续" hidden><p>先只录音，装好转写后再出纪要。共享窗口也会保存在本机。</p><div class="meeting-inline"><button class="ca-btn primary" data-act="start-without-asr">先只录音</button><button class="ca-btn" data-act="cancel-record-only">取消</button></div></div>
      </div><div class="meeting-setup-go"><button class="ca-btn primary meeting-start" data-act="start"><i></i><span>开始会议</span></button><small>开始后可随时暂停</small></div></div>
      <div class="meeting-setup-sources"><div class="meeting-setup-sources-head"><h3>共享哪个窗口</h3><button class="ca-btn" data-act="sources">刷新</button></div><select data-m="source" aria-label="共享窗口"></select><div class="meeting-source-grid" data-m="source-grid" role="radiogroup" aria-label="选择共享窗口"></div></div></section>
      <section class="meeting-viewer">
        <div class="meeting-stage" data-view="empty"><video data-m="live" muted playsinline aria-label="正在采集的共享画面"></video><canvas data-m="live-still" aria-label="正在采集的共享画面（静态）"></canvas><video data-m="player" preload="metadata" aria-label="会议录像回放"></video><div data-m="evidence"></div><div class="meeting-stage-empty">选择时间流中的一处，回看对应画面</div></div>
        <div class="meeting-viewer-controls"><div class="meeting-section-heading"><h3 data-m="viewer-label">共享画面</h3><button class="ca-btn" data-act="live" hidden>返回实时</button><button class="ca-btn meeting-live-toggle" data-act-local="live-toggle" aria-pressed="false" title="默认显示定时刷新的静态画面，省显卡和界面开销；点这里看实时画面。窗口不在前台或最小化时自动回到静态画面" hidden>看实时</button><button class="ca-btn meeting-viewer-size" data-act-local="expand-viewer" aria-pressed="false">放大</button></div>
          <p class="meeting-viewer-hint">点时间流里的截图，可在这里回看当时画面</p>
          <div class="meeting-mark-bar"><button class="ca-btn" data-act="snap" disabled>${icon(ICONS.camera,14)}<span>截图</span></button><input data-m="note" placeholder="记下重点，回车保存" aria-label="重点备注"><button class="ca-btn" data-act="mark" disabled>${icon(ICONS.star,14)}<span>记重点</span></button></div>
          <div class="meeting-replay"><div class="meeting-replay-row"><button class="meeting-play" data-act="play" disabled aria-label="回放">${icon(ICONS.play,14)}</button><span class="meeting-play-time"><span data-m="play-time">00:00</span> / <span data-m="duration">00:00</span></span><select class="meeting-rate" data-m="rate" aria-label="回放速度">${[1,1.25,1.5,2].map(v=>`<option value="${v}">${v}×</option>`).join('')}</select><button class="ca-btn" data-act="extract" disabled>${icon(ICONS.camera,14)}<span>截取此帧</span></button></div><input data-m="seek" type="range" min="0" max="0" value="0" step="0.1" aria-label="会议时间轴"><input data-m="seek-seconds" type="number" min="0" value="0" step="1" hidden aria-label="跳转到会议秒数"><p class="meeting-gaps" data-m="gaps"></p></div>
        </div>
      </section>
      <div class="meeting-flow-heading"><h3>时间流</h3><span data-m="flow-count">截图、原话与重点</span><button class="ca-link" data-act-local="latest" hidden>回到最新</button></div>
      <div class="meeting-flow" data-m="timeline" aria-label="截图、原话与重点时间流"></div>
    </main>
    <aside class="meeting-understanding"><div class="meeting-review-hero" data-m="review-hero"></div>
      <div class="meeting-aside-tabs" role="tablist" aria-label="右栏">
        <button type="button" role="tab" data-aside-tab="minutes" aria-selected="true" aria-controls="meeting-panel-minutes">会议理解</button>
        <button type="button" role="tab" data-aside-tab="chat" aria-selected="false" aria-controls="meeting-panel-chat">助手对话<small data-m="chat-busy" hidden></small><i class="meeting-tab-badge" data-m="chat-badge" hidden></i></button>
        <button type="button" role="tab" data-aside-tab="room" aria-selected="false" aria-controls="meeting-panel-room">本场</button>
      </div>
      <section class="meeting-aside-panel" id="meeting-panel-minutes" role="tabpanel" data-aside-panel="minutes">
        <div class="meeting-summary-heading"><h3>纪要</h3><span class="meeting-speed" role="radiogroup" aria-label="纪要理解速度">${[['fast','快速'],['normal','中等'],['deep','深入']].map(([v,l])=>`<button type="button" role="radio" data-speed="${v}">${l}</button>`).join('')}</span><button class="ca-btn" data-act="understand" disabled title="更新理解">${icon(ICONS.spark,14)}<span>更新</span></button><button class="ca-btn" data-act="export" title="导出纪要" aria-label="导出纪要">${icon(ICONS.export,14)}<span hidden>导出纪要</span></button><button class="ca-btn meeting-formal-minutes-btn" data-act="formal-minutes" title="按会议纪要模板整理一份可直接发出的纪要（会议结论、分议题纪要、遗留问题表），结果在「助手对话」里，并存入材料文件夹">${icon(ICONS.doc,14)}<span>会议纪要</span></button></div>
        <div class="meeting-understanding-status" role="status" data-m="understanding-status">开始采集后，再逐步整理讨论内容</div>
        <small class="meeting-engine-line" data-m="engine-line" hidden></small>
        <div class="meeting-und-alert" data-m="und-alert" role="alert" hidden><p data-m="und-alert-text"></p><small data-m="und-alert-sub"></small><div class="meeting-und-ops" data-m="und-alert-ops"></div></div>
        <div class="meeting-summary-scroll"><article data-m="summary"></article></div>
      </section>
      <section class="meeting-aside-panel meeting-chat-panel" id="meeting-panel-chat" role="tabpanel" data-aside-panel="chat" hidden>
        <div class="meeting-lane-alert" data-m="lane-alert" role="alert" hidden><p data-m="lane-alert-text"></p><div><button type="button" class="ca-btn" data-act-local="lane-engine">换引擎</button><button type="button" class="ca-btn" data-act-local="lane-backstage">看后台</button></div></div>
        <div class="meeting-chat-list" data-m="chat-list" aria-label="和会议助手的对话"><div class="meeting-chat-empty" data-m="chat-empty"><strong>问会议助手</strong><p>只放你和会议助手的问答。提问后这里会写清：已送达、第几步、卡在哪、为什么没答上；不打断纪要。</p></div></div>
        <div class="meeting-chat"><div class="meeting-chat-speed"><span>回答档位</span><span class="meeting-speed" role="radiogroup" aria-label="问答档位（与纪要档位互不影响）">${[['fast','快速'],['normal','中等'],['deep','深入']].map(([v,l])=>`<button type="button" role="radio" data-qspeed="${v}">${l}</button>`).join('')}</span><small data-m="qspeed-hint">快速：只带纪要和最近原话，先出字</small><details class="meeting-quick-menu" data-m="quick-menu"><summary title="常用问题，点一下直接问">常用问题</summary><div class="meeting-quick">${QUICK_QUESTIONS.map(q => `<button type="button" data-quick="${q}">${q}</button>`).join('')}</div></details></div><div class="meeting-ask-box"><textarea id="meeting-question" data-m="question" rows="2" placeholder="问一下这场会议，不打断纪要" aria-label="会议问题"></textarea><button class="meeting-send" data-act="ask" disabled title="问会议助手（Ctrl+Enter）" aria-label="问会议助手">${icon(ICONS.send,16)}</button></div></div>
      </section>
      <section class="meeting-aside-panel meeting-room-panel" id="meeting-panel-room" role="tabpanel" data-aside-panel="room" hidden><div class="meeting-room-scroll">
        <div class="meeting-room-block"><h4>发言人</h4><div class="meeting-speakers" data-m="speakers" hidden></div><p class="meeting-room-empty" data-m="speakers-empty">转写出原话后，这里按声音自动区分发言人，可以逐个改名。</p></div>
        <div class="meeting-room-block"><h4>专业词库<small>所有会议共用</small></h4><textarea data-m="glossary" rows="4" spellcheck="false" aria-label="专业词库" placeholder="每行一个词，如 OLLA&#10;欧亚=OLLA：把识别成「欧亚」的改成 OLLA"></textarea>
          <div class="meeting-glossary-hints" data-m="glossary-hints" hidden><span data-m="glossary-hint-text"></span><button class="ca-btn" data-act-local="add-hints">加入词库</button></div></div>
        <div class="meeting-room-block meeting-room-sessions"><h4>会议伴侣会话</h4><div class="meeting-inline"><button class="ca-btn" data-act-local="open-agent" disabled>打开理解会话</button><button class="ca-btn" data-act-local="open-question-agent" hidden disabled>打开问答会话</button></div></div>
      </div></section>
      <div class="meeting-backstage" data-m="backstage" role="dialog" aria-label="这题的后台记录" hidden></div>
    </aside>
  </div>
  <footer class="meeting-footer"><span class="meeting-footer-state"><i data-m="footer-dot"></i><span data-m="progress">尚未开始采集</span></span><button type="button" class="meeting-health-dot" data-m="health-dot" data-act-local="health" aria-haspopup="dialog" aria-expanded="false" aria-label="会议体检" hidden><i></i></button><span class="meeting-agent-state" data-m="agent-state"><i></i><span>会议 AI 待命</span></span><span class="hub-bs-slot meeting-bs-slot" data-m="bs-slot"></span><span data-m="recording-status">材料仅保存到本机</span><span class="meeting-footer-delete meeting-when-review"><span data-m="video-total"></span><button class="ca-btn" data-act="delete-video" disabled>删除这场的录像</button><button class="ca-btn meeting-delete-btn" data-act="delete-meeting" disabled title="删除这场会议的全部记录，删除前会再确认一次">删除这场会议</button></span>
    <div class="meeting-health-panel" data-m="health-panel" role="dialog" aria-label="会议体检" hidden></div></footer>`;
}
module.exports = { meetingTemplate, meetingSettingsTemplate };
