'use strict';
// 目录和群聊数字只在年度徽章页中展示，不生成分享图。
const labels = { person: '联系人', fixed: '固定群', discussion: '讨论组', group: '其他群聊' };
const stepText = { window: '正在识别 WeLink 窗口', nav: '正在定位头像', history: '正在打开聊天记录', export: '正在选择 TXT', date: '正在核对起止日期', confirm: '正在确认导出', folder: '正在选择临时目录', file: 'WeLink 正在导出聊天记录', scan: '正在检查文件夹' };
const size = 5;
// 以客户端常见布局画出操作位置，示意图不含真实头像、姓名或聊天内容。
function guide(year) {
  return `<ol class="ab-walk" aria-label="手动导出三步图解">
    <li><div aria-hidden="true" class="ab-wl-shot ab-wl-profile">
      <div class="ab-wl-rail"><i class="ab-wl-face ab-wl-mark"></i><span>消息</span>会议<br>邮件</div>
      <div class="ab-wl-menu"><div><i class="ab-wl-face"></i>个人中心</div><strong class="ab-wl-mark">聊天记录</strong><span>状态　　● 在线　›</span><span>收藏</span></div>
    </div><b>① 打开聊天记录</b><p>点 WeLink 左上角头像，选择「聊天记录」。</p></li>
    <li><div aria-hidden="true" class="ab-wl-shot ab-wl-export">
      <div class="ab-wl-caption">聊天记录<strong class="ab-wl-mark"><svg viewBox="0 0 16 16"><path d="M8 1v9m-4-4 4 4 4-4M2 9v5h12V9" fill="none" stroke="currentColor" stroke-width="1.6"/></svg> 导出</strong></div>
      <div class="ab-wl-box"><b>导出聊天记录</b><div><span class="ab-wl-mark">◉ TXT</span>　○ BAK</div>
      <div><span class="ab-wl-date">${year}-01-01</span> 至 结束日期</div><em>导出</em></div>
    </div><b>② 导出为 TXT</b><p>点右上角导出，选 TXT。从 ${year} 年 1 月 1 日起，核对结束日期。</p></li>
    <li><div aria-hidden="true" class="ab-wl-shot ab-wl-explorer">
      <div class="ab-wl-path">message › <strong class="ab-wl-mark">HistoryRecord</strong></div>
      <div class="ab-wl-files"><span>名称</span><span>类型</span><b>固定群</b>文件夹<b>联系人</b>文件夹<b>讨论组</b>文件夹</div>
    </div><b>③ 交给 HUB-H 解析</b><p>等导出完成，在下方选 HistoryRecord 文件夹，也可只选其中一类。</p></li>
  </ol>`;
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}
function view({ st, run, history, result, notice, busy, esc, num, btn, cacheStats = null }) {
  const m = st.imports, year = st.season.year;
  const link = (action, label) => `<button type="button" class="ab-link" data-ab="${action}">${label}</button>`;
  if (m.historyBusy || busy) {
    const kind = m.historyBusy || busy;
    const title = run?.running ? `正在导入 ${Math.min(run.done + 1, run.total)} / ${run.total} 份，已补 ${num(run.added)} 条` :
      kind === 'browse' ? '正在按人和群统计本机记录' : kind === 'export' ? stepText[m.historyStep] || '正在准备导出' :
      kind === 'mbti' ? '正在分析职场 MBTI' : kind === 'letter' ? '正在统计本人发言' : kind === 'story' ? '正在统计两人交流' :
      m.historyBusy ? '正在检查文件夹' : '请选择导出文件夹';
    return `<h2 role="status"><i class="ab-spin"></i>${title}</h2><p class="ab-hint">${kind === 'export' && !run?.running ? '正在操作 WeLink，请先不要点击它。约需几分钟，可随时停止。' : ''}关掉此页后仍会继续。</p>${m.historyBusy ? link('history-stop', '停止') : ''}`;
  }
  if (!history) {
    const browse = m.convs || st.cover?.messages ? link('history-list', '按人和群查看') : '';
    if (result) {
      const counts = [m.privates && `${num(m.privates)} 个私聊`, m.groups && `${num(m.groups)} 个群聊`].filter(Boolean);
      return `<h2>已读完 ${year} 年的导出文件</h2>
        <p class="ab-hint" role="status">${esc(notice)}</p>
        ${counts.length ? `<p>本机已导入 ${counts.join('、')}。群聊单独统计，不计入私聊十佳。</p>` : ''}
        <div class="ab-im-foot">${btn('history-list', '按人和群查看', { main: true })}${m.rows || st.cover?.privates ? link('im-restat','看年度报告') : ''}${link('history-back','继续导入')}</div>`;
    }
    const fallback = st.cliDown ? link('assistant','去助理页连接 welink-cli') :
      st.cover?.job ? '正在同步近期记录…' : link('backfill','用 welink-cli 同步近期记录');
    return `<h2>手动导入 ${year} 年聊天记录</h2>
      ${notice ? `<p class="ab-hint ab-wl-notice" role="status">${esc(notice)}</p>` : ''}
      ${guide(year)}
      <div class="ab-im-foot">${btn('history-folder','选择导出文件夹',{ main: true, off: run?.running })}${m.autoAvailable ? link('history-export','重试一键获取') : ''}${browse}</div>
      <div class="ab-im-foot">${link('import-pick','选单份 TXT')}${m.auth ? link('import-stop','停止自动认领') : link('import-allow','自动认领文档里的新导出')}${m.autoAvailable ? link('im-back','按人自动导出') : ''}${link('im-person','单独查找')}</div>
      ${cacheStats && cacheStats.cleanableBytes > 0 ? `<div class="ab-cache-bar"><span>当前账号本机导入与索引缓存 <b>${formatBytes(cacheStats.cleanableBytes)}</b>（${num(cacheStats.cleanableFiles)} 个文件）</span><button type="button" class="ab-link" data-ab="cache-clean">一键清理旧导入缓存</button></div>` : ''}
      <details class="ab-privacy ab-single-guide"><summary>如何只导出一个会话</summary><p>打开聊天 → 聊天记录 → 高级搜索 → 导出 → TXT。自动认领只读授权后保存在文档 HistoryRecord 下的新 TXT。</p></details>
      <details class="ab-privacy ab-cli-fallback"><summary>仍然无法导出？同步近期记录</summary><p>仅能取回最近几个月的记录，无法替代全年导出。${fallback}</p></details>`;
  }
  const list = history.entries, counts = {};
  for (const row of list) counts[row.type] = (counts[row.type] || 0) + 1;
  const active = history.type, part = list.filter(x => x.type === active), personal = active === 'person';
  const tabs = Object.keys(labels).filter(k => counts[k]).map(k => `<button type="button" data-ab="history-tab" data-id="${k}" aria-pressed="${active === k}">${labels[k]} · ${counts[k]}</button>`).join('');
  const orders = { n: '消息总数', ...(personal ? { mutual: '互聊天数', streak: '连续互聊' } : { speakers: '发言人数' }), peak: '单日最多消息', laughs: '带“哈哈”的消息', mine: '我发的消息' };
  const sort = history.order in orders ? history.order : 'n';
  const options = Object.entries(orders).map(([key, label]) => `<option value="${key}"${key === sort ? ' selected' : ''}>${label}</option>`).join('');
  const by = key => part.reduce((a, b) => a[key] >= b[key] ? a : b);
  const peak = by('peak'), talk = by('streak'), laugh = by('laughs');
  const best = personal && talk.streak >= 2 ? `和 ${esc(talk.name)} 连续 ${talk.streak} 天互发消息` :
    `${esc(peak.name)} 在 ${peak.date.slice(5).replace('-', ' 月 ')} 日最热闹，聊了 ${num(peak.peak)} 条`;
  const fun = laugh.laughs ? `${esc(laugh.name)} 的聊天里有 ${num(laugh.laughs)} 条消息带“哈哈”` : '';
  const subset = part.filter(x => [x.name, x.account].some(v => v.toLowerCase().includes(history.filter.toLowerCase()))).sort((a,b) => b[sort] - a[sort] || b.n - a.n);
  const pages = Math.ceil(subset.length / size);
  const rows = subset.slice(history.page * size, (history.page + 1) * size).map((x, i) => {
    const info = sort === 'laughs' ? `带“哈哈” ${num(x.laughs)} 条` : sort === 'peak' ? `单日 ${num(x.peak)} 条` : sort === 'streak' ? `连续 ${num(x.streak)} 天` : personal ? `互聊 ${x.mutual} 天` : `${num(x.speakers)} 人发过言`;
    return `<button type="button" data-ab="history-open" data-id="${list.indexOf(x)}" title="${esc(x.name)} · ${esc(x.account)}"><b>${esc(x.name)}</b><span>${num(x.n)} 条</span><span>${info}</span><span>我发了 ${num(x.mine)} 条</span><span>查看 ›</span></button>`;
  }).join('');
  const page = pages > 1 ? `${history.page ? link('history-prev','上一页') : ''} ${history.page + 1} / ${pages} ${history.page + 1 < pages ? link('history-next','下一页') : ''}` : '';
  return `<div class="ab-directory"><h2>${year} 年的聊天记录</h2><nav>${tabs}</nav>
    <div class="ab-stat"><b>${best}</b>${fun ? '<div>' + fun + '</div>' : ''}</div>
    <div class="ab-history-tools"><input type="search" data-history-query aria-label="筛选会话" placeholder="输入名字或编号" value="${esc(history.filter)}"><label>按 <select data-history-sort aria-label="会话排序">${options}</select> 排序</label><span>${page}</span></div>
    <div class="ab-items">${rows || '<p>没有匹配的会话，请换个名字或编号</p>'}</div>
    <div class="ab-history-tools">${link('history-back','返回导入')}<span>仅统计本机已有记录${history.partial ? ' · 有 ' + history.partial + ' 个会话没能读全' : ''}</span>${personal ? link('im-restat', '看年度报告') : ''}</div></div>`;
}
module.exports = { view };
