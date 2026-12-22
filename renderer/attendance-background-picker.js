'use strict';
// 考勤日历「背景」的挑选流程（2026-12-22）：点一张 → 没下载就先下 → 存进设置。一律以最后一次点的为准：
// 每个等待之后都核对这次操作还是不是当前的，不是就什么都不做（取消、点「无」、点另一张都会换掉当前操作）。
// deps：get(id) / cancel() / reload() / save(id) 都返回 Promise，isReady(id) 说这张在不在本机，onChange() 通知重画。
function createBackgroundPicker({ get, cancel, reload, save, isReady, onChange = () => {} }) {
  let job = null, turn = 0;   // job：{ id, pct, error }，正在下载、正在保存或刚失败的那张
  const set = next => { job = next; onChange(); };
  async function pick(id) {
    if (job?.id === id && !job.error) return;
    const mine = ++turn, now = () => mine === turn;
    const fail = error => { if (now()) set({ id, pct: 0, error: error || '请检查公司网络后重试' }); };
    try {
      if (isReady(id)) { if (job) void cancel(); job = { id, pct: 100, error: '' }; }
      else {
        set({ id, pct: 0, error: '' });
        const r = await get(id);
        if (!now()) return;
        if (!r?.ok) return r?.cancelled ? set(null) : fail(r?.error);
        await reload();
        if (!now()) return;
      }
      await save(id);
      if (now()) set(null);
    } catch (error) { fail(error?.message); }
  }
  function stop() { turn += 1; void cancel(); set(null); }
  function progress(p) {
    if (!job || job.error || p?.id !== job.id || !p.total) return null;
    job.pct = Math.min(99, Math.floor(p.received / p.total * 100));
    return job;
  }
  return { pick, stop, progress, job: () => job };
}

module.exports = { createBackgroundPicker };
