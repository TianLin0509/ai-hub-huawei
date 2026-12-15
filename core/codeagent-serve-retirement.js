'use strict';

// CodeAgent 的会话记录和运行实例是两回事。1.2616 的新建接口允许顺带释放
// 一个旧实例，记录仍可接回。不能按工具名 disconnect，那会影响同目录的其他会话。
// 每代共享后台各自持有：仅记关闭的个人卡编号，不保留对话、工具参数或客户端。
class SessionRetirement {
  constructor() {
    this.closedIds = new Map();
    this.clients = new Set();
    this.releasing = new Map();
    this.supported = null;
  }
  track(client) {
    this.clients.add(client);
    return this.reclaim(client.resumeId);
  }
  reclaim(id) {
    if (!id) return;
    this.closedIds.delete(id);
    return this.releasing.get(id);
  }
  forget(client) { this.clients.delete(client); }
  inUse(id, except) {
    for (const c of this.clients) {
      if (c !== except && (c.sessionId === id || c.resumeId === id)) return true;
    }
    return false;
  }
  offer(client) {
    const id = client.sessionId;
    if (!id || !this.clients.has(client) || this.inUse(id, client) || client.closed ||
        client.serveStatus !== 'idle' || client.pending || client.busyWithoutPrompt ||
        client.statusFresh === false || client.incoming.size || client.activeTools.size ||
        [...client.children.values()].some(child => !child.done)) return;
    this.closedIds.set(id, client.cwd);
    if (this.closedIds.size > 64) this.closedIds.delete(this.closedIds.keys().next().value);
  }
  async create(client, post) {
    if (!this.closedIds.size || ![...this.closedIds.values()].includes(client.cwd)) return post();
    // 只在有可回收实例时查一次本进程声明的能力。旧版照常新建；不重发状态不明的 POST。
    this.supported ??= client.call('GET', '/doc', undefined, 1800).then(res => {
      const spec = res.json?.paths?.['/api/v2/session']?.post?.requestBody?.content?.['application/json'];
      return res.status === 200 && spec?.schema?.properties?.disposeSessionId?.type === 'string';
    });
    const enabled = await this.supported;
    if (client.closed || client.host.retirement !== this) throw new Error('CodeAgent 后台连接已更换');
    if (!enabled) return post();
    for (const [id, cwd] of this.closedIds) {
      if (cwd !== client.cwd) continue;
      this.closedIds.delete(id);
      if (this.inUse(id)) continue;
      // 先占用编号，直到这次创建结束。用户同时接回旧卡时，等释放结束再读历史。
      let done;
      this.releasing.set(id, new Promise(resolve => { done = resolve; }));
      try { return await post(id); }
      finally { this.releasing.delete(id); done(); }
    }
    return post();
  }
}

module.exports = { SessionRetirement };
