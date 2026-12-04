'use strict';
const { validateName } = require('./name-editor');
const { titleMetadata, titleRevision } = require('../core/title-metadata');

function createSessionRenamer({ getSession, getMeeting, ipcRenderer, render, syncClaude = () => {}, notify = () => {} }) {
  async function rename(id, value) {
    if (value === null) return false;
    const title = validateName(value), meeting = getMeeting(id), session = getSession(id), target = meeting || session;
    if (!target) throw new Error('会话或群聊不存在');
    if (target.readOnly) throw new Error('只读会话不能重命名');
    let result;
    try { result = await ipcRenderer.invoke('session:rename-title', { type: meeting ? 'meeting' : 'session', id, title }); }
    catch (error) { throw new Error('名称保存失败，请重试：' + error.message); }
    if (!result?.ok || !result.record) throw new Error(result?.error || '名称未保存，请重试');
    const current = (meeting ? getMeeting(id) : getSession(id)) || target;
    if (titleRevision(result.record) >= titleRevision(current)) Object.assign(current, titleMetadata(result.record));
    render(id);
    if (!meeting && session.status !== 'dormant' && /^(?:claude|claude-resume)$/.test(session.kind)) syncClaude(id, title);
    if (result.nativeRename?.status === 'failed') {
      // 提示盘点 T63：Hub 名称已生效；只留一条后台级轻提示，告诉用户 resume 列表里名字可能对不上，细节进日志。
      console.warn('[rename] Claude 历史同步失败：' + result.nativeRename.message);
      notify('已改名；Claude 自己的历史列表里可能还是旧名字，从 resume 列表找这个会话时留意', 'info');
    }
    return true;
  }
  return { rename };
}
module.exports = { createSessionRenamer };
