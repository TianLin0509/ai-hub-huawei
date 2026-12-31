'use strict';

const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

// ACP stdio is newline-delimited JSON-RPC 2.0, never a PTY or shell.
class AcpClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.pending = new Map();
    this.incoming = new Set();
    this.nextId = 1;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    this.stderrBuffer = '';
    this.tail = Promise.resolve();
    this.closed = false;
  }
  async start() {
    if (this.ready) return this.ready;
    this.ready = this._start();
    return this.ready;
  }
  redact(value) {
    let text = String(value);
    for (const secret of this.options.secrets || []) if (secret) text = text.split(secret).join('[REDACTED]');
    return text.replace(/\bsk-[\w.\-]{8,}/g, '[REDACTED]');
  }
  async _start() {
    const { command, args = [], cwd, env } = this.options;
    if (!command) throw new Error('ACP 可执行文件未配置');
    try {
      this.proc = (this.options.spawn || spawn)(command, args, {
        cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc.once('error', error => this.fail(error));
      // processExited：后端进程真的退出了（不是 Hub 主动关闭、协议出错后由 Hub 结束），会话据此给这一轮收尾（core/acp-session.js）。
      this.proc.once('exit', (code, signal) => this.fail(Object.assign(new Error(`ACP 进程退出 (${code ?? signal})`), { processExited: true })));
      this.proc.stdin.on('error', error => this.fail(error));
      this.proc.stdout.on('data', bytes => this.feed(bytes));
      this.proc.stdout.on('error', error => this.fail(error));
      // 输出先断、退出事件稍后才到：等它一小会儿，让「进程退出」这个更准的原因先报（exit 处理器收尾）。
      // 300 毫秒还没等到 exit：Hub 已收不到这个后端的任何回答——常见于经 cmd 等包装进程启动，真正的后端已退出、包装进程还在。
      // 这时结束 Hub 自己起的这棵进程树（只按本进程 PID），等真实 exit；最晚 3 秒按「后端已退出」收尾，卡片不再一直「工作中」。
      // Hub 主动关闭、协议出错由 Hub 结束进程时 closed 已置位，不走这条，也不误报。
      this.proc.stdout.once('end', () => {
        const proc = this.proc;
        if (this.closed) return;
        if (proc.exitCode != null || proc.signalCode != null) return this.fail(Object.assign(new Error('ACP 进程退出 (' + (proc.exitCode ?? proc.signalCode) + ')'), { processExited: true }));
        const killTimer = setTimeout(() => {
          if (this.closed || proc.exitCode != null || proc.signalCode != null) return;
          Promise.resolve((this.options.killTree || require('../core/child-lifecycle').defaultKillTree)(proc.pid))
            .then(ok => { if (!ok && !this.closed) this.emit('diagnostic', 'ACP 输出已断开，进程树清理未确认'); }, () => {});
        }, 300);
        const deadline = setTimeout(() => this.fail(Object.assign(new Error('ACP 输出已断开，后端进程已结束'), { processExited: true })), 3000);
        killTimer.unref?.(); deadline.unref?.();
        this.endTimers = [killTimer, deadline];
        proc.once('exit', () => { clearTimeout(killTimer); clearTimeout(deadline); });
      });
      this.proc.stderr.on('data', bytes => {
        this.stderrBuffer += this.stderrDecoder.write(bytes);
        for(let nl;(nl=this.stderrBuffer.indexOf('\n'))>=0;) {
          const line=this.stderrBuffer.slice(0,nl);this.stderrBuffer=this.stderrBuffer.slice(nl+1);
          this.emit('diagnostic',this.redact(line).slice(-8192));
        }
        if(this.stderrBuffer.length>65536){this.stderrBuffer='';this.emit('diagnostic','ACP 超长诊断已省略');}
      });
      this.proc.stderr.on('error', error => this.fail(error));
      this.proc.stderr.once('end',()=>{
        this.stderrBuffer+=this.stderrDecoder.end();
        if(this.stderrBuffer)this.emit('diagnostic',this.redact(this.stderrBuffer).slice(-8192));
        this.stderrBuffer='';
      });
      const result = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'ai-hub', version: '1' },
        clientCapabilities: this.options.capabilities || {},
      });
      if (result?.protocolVersion !== 1) throw new Error('ACP 协议版本不兼容');
      this.initialized = result;
      return result;
    } catch (error) { this.fail(error); throw error; }
  }
  feed(bytes) {
    if (this.closed) return;
    this.buffer += this.decoder.write(bytes);
    if (!this.feedContinuation) this.drain();
  }
  drain() {
    if (this.closed) return;
    const deadline = performance.now() + 8;
    const max = this.options.maxBytes || 16 * 1024 * 1024;
    for (let nl; (nl = this.buffer.indexOf('\n')) >= 0;) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > max) return this.fail(new Error('ACP 消息超过大小限制'));
      let message;
      try { message = JSON.parse(line); }
      catch { return this.fail(new Error('ACP stdout 含非 JSON 协议消息')); }
      if (!message || message.jsonrpc !== '2.0' || Array.isArray(message)) return this.fail(new Error('ACP JSON-RPC 消息无效'));
      if (typeof message.method === 'string') {
        if (message.id != null) {
          if (this.incoming.has(message.id)) return this.fail(new Error('ACP 交互请求 ID 重复'));
          this.incoming.add(message.id);
          if (!this.listenerCount('request')) {
            this.respond(message.id, null, { code: -32601, message: 'Client method unsupported' }).catch(error => this.fail(error));
          } else this.emit('request', message);
        } else this.emit('notification', message);
      } else if (message.id != null) {
        const pending = this.pending.get(message.id);
        if (!pending) { this.emit('late-response', { id: message.id }); continue; }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          const summary = message.error.message || 'ACP 请求失败';
          const detail = message.error.data?.details;
          const reason = summary === 'Internal error' && typeof detail === 'string'
            ? `${summary}: ${detail.slice(0, 2048)}` : summary;
          pending.reject(Object.assign(new Error(this.redact(reason)), {
          code: message.error.code, details: message.error.data == null ? null : this.redact(JSON.stringify(message.error.data)), uncertain: false }));
        } else if (Object.hasOwn(message, 'result')) pending.resolve(message.result);
        else pending.reject(Object.assign(new Error('ACP 响应缺少 result/error'), { uncertain: true }));
      } else return this.fail(new Error('ACP 消息缺少请求身份'));
      if (this.closed) return;
      if (performance.now() >= deadline && this.buffer.includes('\n')) {
        this.proc?.stdout?.pause();
        this.feedContinuation = setImmediate(() => {
          this.feedContinuation = null;
          this.drain();
        });
        return;
      }
    }
    if (Buffer.byteLength(this.buffer) > max) this.fail(new Error('ACP 未结束消息超过大小限制'));
    else if (!this.closed) this.proc?.stdout?.resume();
  }
  send(message) {
    const write = this.tail.then(() => new Promise((resolve, reject) => {
      if (this.closed || !this.proc) return reject(Object.assign(new Error('ACP 连接不可用'), { notSent: true }));
      // Evaluate response guards at the actual serialized write, not when an
      // approval first joins the queue. Stop can revoke it while stdin drains.
      const frame = typeof message === 'function' ? message() : message;
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', 'utf8', error => error ? reject(error) : resolve());
    }));
    this.tail = write.catch(error => { if (!error.notSent) this.fail(error); });
    return write;
  }
  request(method, params, timeoutMs = this.options.timeoutMs || 30000) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`ACP 请求超时：${method}；结果待核对`), { uncertain: true, timeoutMs }));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params }).catch(error => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(Object.assign(error, { uncertain: !error.notSent }));
      });
    });
    promise.requestId = id;
    return promise;
  }
  notify(method, params) { return this.send({ method, params }); }
  async respond(id, result, error, beforeWrite) {
    if (!this.incoming.has(id)) throw new Error('ACP 交互请求已失效');
    this.incoming.delete(id);
    await this.send(() => ({ id, ...(error ? { error } : { result: beforeWrite ? beforeWrite(result) : result }) }));
  }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.endTimers || []) clearTimeout(timer);
    this.endTimers = null;
    clearImmediate(this.feedContinuation);
    this.feedContinuation = null;
    const failure = Object.assign(new Error(this.redact(error.message)), { uncertain: true, processExited: error.processExited === true });
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(failure); }
    this.pending.clear();
    this.incoming.clear();
    this.emit('disconnect', failure);
    // Only the exact child we spawned, never a name/command-line process scan.
    if (this.proc && this.proc.exitCode == null && !this.proc.killed) {
      if (process.platform === 'win32') {
        // Office／WPS 在跑时按树结束但跳过 Office 子树（AI 打开的 PowerPoint，core/office-safe-kill.js）；没在跑照旧 taskkill /T。
        const spared = require('../core/office-safe-kill').killTreeSparingOfficeSync(this.proc.pid);
        if (spared === false) this.emit('diagnostic','ACP 进程树清理未确认：跳过 Office 的结束没成功');
        if (spared === null) {
          const result = spawnSync('taskkill.exe',['/pid',String(this.proc.pid),'/t','/f'],{windowsHide:true,stdio:'ignore',timeout:7000});
          if (result.error || result.status !== 0) this.emit('diagnostic','ACP 进程树清理未确认：'+(result.error?.message || result.status));
        }
      } else this.proc.kill();
    }
    this.proc?.stdin?.destroy();
  }
  close() { this.fail(new Error('ACP 连接已关闭')); }
}

module.exports = { AcpClient };
