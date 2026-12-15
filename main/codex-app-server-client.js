'use strict';
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { JsonImageFilter } = require('../core/json-image-filter');
const { randomBytes, createHash } = require('crypto');

async function loopbackEndpoint() {
  const server = require('net').createServer();
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  const port = server.address().port;
  await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  return 'ws://127.0.0.1:'+port;
}

function resolveNativeCommand(env = process.env) {
  // A test fixture is an explicit executable/script in an isolated Hub only.
  if (env.CLAUDE_HUB_DATA_DIR && env.CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE) {
    return { command:process.execPath, args:[env.CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE],
      env:{ ...env, ELECTRON_RUN_AS_NODE:'1' } };
  }
  if (process.platform !== 'win32') return { command:'codex', args:[], env };
  return require('./codex-windows-command').resolveWindowsCodex(env);
}
function websocketVersionSupported(version) {
  const match=String(version).match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  return !!match && (Number(match[1])>0 || Number(match[2])>=171);
}
// Structured cards use a separate server per writer, but --version describes
// the executable alone. Retain one successful native probe (or its in-flight
// promise), never a server, launch environment, wrapper or account response.
let lastVersionProbe;
async function probeVersion(launch,options) {
  if(options.versionProbe)return options.versionProbe(launch);
  if(launch.env?.CLAUDE_HUB_DATA_DIR && launch.env?.CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE)return '0.171.0';
  const run = () => new Promise((resolve,reject)=>execFile(launch.command,[...launch.args,'--version'],
    {env:launch.env,windowsHide:true,timeout:8000},(error,stdout)=>error ? reject(error) : resolve(stdout.trim())));
  const path = require('node:path');
  if (launch.args.length || !path.isAbsolute(launch.command)
      || !/^codex(?:\.exe)?$/i.test(path.basename(launch.command))) return run();
  let stat;
  try { stat = await require('node:fs/promises').stat(launch.command,{bigint:true}); }
  catch { return run(); }
  const key = [launch.command,stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('\0');
  if (lastVersionProbe?.key === key) return lastVersionProbe.promise;
  const entry = lastVersionProbe = {key,promise:run()};
  let version;
  try { return version = await entry.promise; }
  finally {
    if (lastVersionProbe === entry && !websocketVersionSupported(version)) lastVersionProbe = null;
  }
}

function transportSafeArgs(args = []) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw Object.assign(new Error('Codex 附加参数必须是字符串数组'), {notSent:true});
  }
  for (const arg of args) {
    const flag = arg.split('=', 1)[0].toLowerCase().replace(/_/g, '-');
    if (/^--(?:listen(?:-|$)|ws-(?:auth|token)(?:-|$)|(?:auth-)?token(?:-|$)|remote-auth-token-env$)/.test(flag)) {
      // Endpoint and authentication are owned by this transport. Never include
      // the supplied value in diagnostics: it can itself be a credential.
      throw Object.assign(new Error('Codex 附加参数不能覆盖连接或鉴权参数：'+flag), {
        code:'CODEX_TRANSPORT_ARGS_CONFLICT', notSent:true,
      });
    }
  }
  return args.slice();
}

class CodexAppServerClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.nextId = 1;
    this.closed = false;
    this.started = false;
    this.stderr = '';
    this.stderrDecoder = new StringDecoder('utf8');
    this.stderrPending = '';
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    this.imageFilter = new JsonImageFilter();
    this.writeTail = Promise.resolve();
  }
  async start() {
    if (this.ready) return this.ready;
    this.ready = this._start();
    return this.ready;
  }
  async _start() {
    const opts = this.options;
    // Validate before version probes or any child spawn, and retain a copy
    // across async setup/retries so caller mutation cannot bypass the check.
    const additionalArgs = transportSafeArgs(opts.args);
    const launch = opts.launch || resolveNativeCommand(opts.env || process.env);
    this.started = true;
    this.starting = true;
    // The local app-server listens on 127.0.0.1. A corporate HTTP(S)_PROXY must never
    // intercept that WebSocket handshake (it answers 502), so loopback is always exempt.
    const accountEnv = require('../core/company-model-proxy').applyNoProxy({...(launch.env || opts.env || process.env)});
    let websocket = opts.transport === 'ws';
    if(websocket){
      try {this.codexVersion=await probeVersion(launch,opts);}
      catch(error){this.transportFallback='无法确认 Codex 版本，改用 stdio：'+error.message;websocket=false;}
      if(websocket && !websocketVersionSupported(this.codexVersion)){
        this.transportFallback='Codex 版本低于 0.171，当前使用 stdio；终端需要冷接';websocket=false;
      }
    }
    try {
      for(let attempt=0;;attempt++){
        try {
          const initialized=await this.startTransport(launch,accountEnv,websocket,additionalArgs);
          this.starting=false;
          if(this.transportFallback)this.emit('diagnostic',{type:'transport-fallback',message:this.transportFallback});
          return initialized;
        }catch(error){
          // Cleanup can itself time out. Keep the transport failure visible
          // without exposing the capability token or account environment.
          this.emit('diagnostic',{type:'transport-start-failed',message:this.redactDiagnostic(error.message)});
          this.close({internal:true});await this.waitForExit();
          if(!websocket || this.cancelled)throw error;
          const bindFailure=/address.*(?:in use|already)|10048|EADDRINUSE/i.test(error.message+' '+this.stderr);
          this.resetTransport();
          if(bindFailure && attempt<2)continue; // New random port after a bind race.
          websocket=false;
          this.transportFallback='Codex WebSocket 不可用，当前使用 stdio；终端需要冷接';
        }
      }
    }catch(error){this.starting=false;this.emit('disconnect',{message:error.message});throw error;}
  }
  resetTransport() {
    this.socket?.removeAllListeners();this.socket=null;
    this.proc?.removeAllListeners();
    for(const stream of [this.proc?.stdin,this.proc?.stdout,this.proc?.stderr])stream?.removeAllListeners();
    this.proc=null;this.closed=false;this.closeRequested=false;this.killTimer=null;
    this.connectionToken=null;this._diagnosticSecrets=null;
    this.stderr='';this.stderrPending='';this.buffer='';
    this.decoder=new StringDecoder('utf8');this.stderrDecoder=new StringDecoder('utf8');
    this.imageFilter=new JsonImageFilter();this.writeTail=Promise.resolve();
  }
  async startTransport(launch,accountEnv,websocket,additionalArgs = transportSafeArgs(this.options.args)) {
    const opts=this.options;
    try {
      this.activeTransport=websocket ? 'ws' : 'stdio';
      this.endpoint = websocket ? await loopbackEndpoint() : 'stdio://';
      if (websocket) this.connectionToken = randomBytes(32).toString('hex');
      if (this.closed) throw new Error('Codex 启动已取消，未创建进程');
      this.proc = (opts.spawn || spawn)(launch.command,
        [...launch.args, 'app-server', '--listen', this.endpoint,
          ...(websocket ? ['--ws-auth','capability-token','--ws-token-sha256',
            createHash('sha256').update(this.connectionToken).digest('hex')] : []), ...additionalArgs], {
          cwd:opts.cwd, env:accountEnv,
          windowsHide:true, stdio:['pipe','pipe','pipe'],
        });
      this.proc.on('error', e => this.fail(e));
      this.proc.once('exit', (code, signal) => {
        if (this.killTimer) clearTimeout(this.killTimer);
        this.fail(new Error('Codex App Server 退出：' + code + (signal ? ' / ' + signal : '')));
      });
      this.proc.stdin.on('error', e => this.fail(e));
      this.proc.stdout.on('data', bytes => { if (!websocket) this.feed(bytes); });
      this.proc.stdout.on('error', e => this.fail(e));
      this.proc.stdout.once('end', () => { if (!websocket) this.fail(new Error('Codex App Server 输出连接已关闭')); });
      this.proc.stderr.on('data', bytes => this.feedStderr(this.stderrDecoder.write(bytes)));
      this.proc.stderr.once('end', () => { this.feedStderr(this.stderrDecoder.end()); this.flushStderr(); });
      this.proc.stderr.on('error', e => this.emit('diagnostic', { type:'stderr-error', message:e.message }));
      if (websocket) await this.connectWebSocket();
      const initialized = await this.request('initialize', {
        clientInfo:{name:'ai_hub',title:'AI Hub',version:'1'},
        capabilities:{experimentalApi:true},
      });
      await this.notify('initialized');
      this.initialized = initialized;
      return initialized;
    } catch (error) {
      this.fail(error);
      this.close({internal:true});
      throw error;
    }
  }
  async connectWebSocket() {
    const WebSocket = this.options.WebSocket || require('ws');
    const deadline = Date.now() + (this.options.connectTimeoutMs || 8000);
    while (!this.closed) {
      let socket;
      try {
        await new Promise((resolve,reject) => {
          socket = new WebSocket(this.endpoint, {headers:{Authorization:'Bearer '+this.connectionToken},
            maxPayload:32*1024*1024,handshakeTimeout:Math.max(1,deadline-Date.now())});
          socket.once('error',reject);
          socket.once('open',resolve);
        });
        if (this.closed) { socket.terminate(); throw new Error('Codex 启动已取消'); }
        this.socket = socket;
        socket.removeAllListeners('error');
        socket.on('error',error=>this.fail(error));
        socket.on('message',(bytes,isBinary)=>{
          if (isBinary) { this.fail(new Error('Codex WebSocket 收到非文本协议消息')); return; }
          // Every WebSocket text frame is one complete JSON-RPC message.
          this.feed(Buffer.from(String(bytes)+'\n'));
        });
        socket.once('close',()=>this.fail(new Error('Codex WebSocket 连接已关闭')));
        return;
      } catch (error) {
        socket?.terminate();
        if (this.closed || Date.now() >= deadline || !['ECONNREFUSED','ECONNRESET'].includes(error.code)) throw error;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
    }
    throw new Error('Codex 启动已取消');
  }
  remoteAttachment() {
    if (this.closed || !this.socket) throw new Error('Codex WebSocket 尚未就绪，需冷接终端');
    // The attached TUI also dials 127.0.0.1; keep it off any configured proxy.
    // Session-level NO_PROXY (own API hosts) wins over the process default; then add loopback.
    const source=this.options.env || this.options.launch?.env || process.env;
    const env=require('../core/company-model-proxy').applyNoProxy({NO_PROXY:source.NO_PROXY || source.no_proxy || ''});
    return {url:this.endpoint,env:{...env,AI_HUB_CODEX_REMOTE_TOKEN:this.connectionToken},
      args:['--remote',this.endpoint,'--remote-auth-token-env','AI_HUB_CODEX_REMOTE_TOKEN']};
  }
  feed(bytes) {
    if (this.closed) return;
    try { this.buffer += this.imageFilter.feed(this.decoder.write(bytes)); }
    catch (error) { this.fail(new Error('Codex 协议 JSON 损坏：' + error.message)); return; }
    let nl;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > 32 * 1024 * 1024) {
        this.fail(new Error('Codex 单条协议消息超过 32 MiB，连接待核对')); return;
      }
      let msg;
      try { msg = JSON.parse(line); }
      catch (error) { this.fail(new Error('Codex 协议 JSON 损坏：' + error.message)); this.close(); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        this.fail(new Error('Codex 协议消息格式无效')); this.close(); return;
      }
      if (msg.method) {
        if (msg.id != null) this.serverRequests.set(msg.id,msg);
        if (msg.method === 'serverRequest/resolved') this.serverRequests.delete(msg.params?.requestId);
        this.emit(msg.id == null ? 'notification' : 'server-request', msg);
        if (msg.id != null) setImmediate(()=>this.rejectOrphans());
      } else if (msg.id != null) {
        const pending = this.pending.get(msg.id);
        if (!pending) { this.emit('late-response', {id:msg.id}); continue; }
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const error = new Error(msg.error.message || 'Codex request failed');
          error.code = msg.error.code; error.data = msg.error.data; error.uncertain = false;
          pending.reject(error);
        } else if (Object.prototype.hasOwnProperty.call(msg,'result')) pending.resolve(msg.result);
        else pending.reject(Object.assign(new Error('Codex 响应缺少 result/error'),{uncertain:true}));
        setImmediate(()=>this.rejectOrphans());
      } else {
        this.fail(new Error('Codex 协议消息缺少身份')); this.close(); return;
      }
    }
    if (Buffer.byteLength(this.buffer) > 32 * 1024 * 1024) {
      this.fail(new Error('Codex 单条协议消息超过 32 MiB，连接待核对')); this.close();
    }
  }
  diagnosticSecrets() {
    if (this._diagnosticSecrets) return this._diagnosticSecrets;
    const secrets = [];
    if (this.connectionToken) secrets.push(this.connectionToken);
    for (const [key,value] of Object.entries(this.options.env || this.options.launch?.env || {})) {
      if (/token|secret|password|api.?key/i.test(key) && typeof value === 'string' && value.length > 6) secrets.push(value);
    }
    for (const argument of this.options.args || []) {
      const match = String(argument).match(/^([^=]*(?:token|secret|password|api.?key)[^=]*)=(.*)$/i);
      if (!match) continue;
      let value = match[2];
      try { value = JSON.parse(value); } catch { /* Non-JSON CLI literal. */ }
      if (typeof value === 'string' && value.length > 6) secrets.push(value);
    }
    this._diagnosticSecrets = [...new Set(secrets)].sort((a,b) => b.length - a.length);
    return this._diagnosticSecrets;
  }
  redactDiagnostic(text) {
    for (const value of this.diagnosticSecrets()) text = text.split(value).join('[redacted]');
    return text;
  }
  feedStderr(text) {
    this.stderrPending += text;
    // Retain possible split credentials until their following bytes arrive.
    // A short event-driven flush makes newline-free diagnostics visible too.
    if (!this.stderrTimer) {
      this.stderrTimer = setTimeout(() => { this.stderrTimer = null; this.flushStderr(false); }, 50);
      this.stderrTimer.unref?.();
    }
    if (this.stderrPending.length > 64 * 1024) this.flushStderr(false);
  }
  flushStderr(final = true) {
    if (this.stderrTimer) clearTimeout(this.stderrTimer);
    this.stderrTimer = null;
    // Replace complete credentials before looking for a suffix that might be
    // the beginning of another one (e.g. token-token ends in its own prefix).
    this.stderrPending = this.redactDiagnostic(this.stderrPending);
    let keep = 0;
    if (!final) for (const secret of this.diagnosticSecrets()) {
      for (let n = Math.min(secret.length - 1, this.stderrPending.length); n > keep; n--) {
        if (this.stderrPending.endsWith(secret.slice(0,n))) { keep = n; break; }
      }
    }
    const end = this.stderrPending.length - keep;
    if (!end) return;
    const text = this.redactDiagnostic(this.stderrPending.slice(0,end));
    this.stderrPending = this.stderrPending.slice(end);
    this.stderr = (this.stderr + text).slice(-8192);
    this.emit('stderr',text);
  }
  send(message, {beforeWrite} = {}) {
    if (this.closed || !this.proc) return Promise.reject(new Error('Codex 连接不可用'));
    const bytes = JSON.stringify(message) + '\n';
    const next = this.writeTail.then(() => new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('Codex 连接已断开')); return; }
      // A session can close while this shared transport is draining another
      // write. Reject that unsent intention without failing the other threads.
      try { beforeWrite?.(); }
      catch (error) { error.notSent = true; reject(error); return; }
      if (this.socket) this.socket.send(bytes.trimEnd(), error => error ? reject(error) : resolve());
      else this.proc.stdin.write(bytes, 'utf8', error => error ? reject(error) : resolve());
    }));
    this.writeTail = next.catch(error => { if (!error.notSent) this.fail(error); });
    return next;
  }
  request(method, params, timeoutMs = this.options.timeoutMs || require('../core/native-confirmation-policy').NATIVE_CONFIRMATION_MS, writeOptions) {
    const id = this.nextId++;
    return new Promise((resolve,reject) => {
      if (this.closed) { reject(new Error('Codex 连接不可用')); return; }
      let sent = false;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error('Codex 请求超时：' + method + (sent ? '；结果待核对' : '；尚未写入，已取消发送'));
        error.uncertain = sent;
        error.notSent = !sent;
        reject(error);
        setImmediate(()=>this.rejectOrphans());
      }, timeoutMs);
      this.pending.set(id,{resolve,reject,timer,method});
      this.send({id,method,params},{...writeOptions,beforeWrite:()=>{
        if (!this.pending.has(id)) throw Object.assign(new Error('Codex 请求已取消，未发送：'+method),{notSent:true});
        writeOptions?.beforeWrite?.();
        sent = true;
      }}).catch(error => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id); clearTimeout(timer);
        error.uncertain = !error.notSent;
        reject(error);
      });
    });
  }
  notify(method,params) { return this.send({method,...(params === undefined ? {} : {params})}); }
  respond(id,result) { this.serverRequests.delete(id); return this.send({id,result}); }
  rejectRequest(id,message) { this.serverRequests.delete(id); return this.send({id,error:{code:-32601,message}}); }
  rejectOrphans() {
    if (this.closed || this.terminalAttached || [...this.pending.values()].some(p=>/^thread\/(start|resume|fork)$/.test(p.method))) return;
    for (const [id,msg] of this.serverRequests) {
      if (msg.claimed) continue;
      const message = 'Codex 交互无法匹配受管会话：'+msg.method;
      this.emit('diagnostic',{type:'unmatched-request',message,threadId:msg.params?.threadId});
      this.rejectRequest(id,message).catch(error=>this.fail(error));
    }
  }
  fail(error) {
    if (this.closed) return;
    this.flushStderr();
    this.closed = true;
    if (this.stderr.trim()) {
      let diagnostic=this.stderr.trim();
      for(const [key,value] of Object.entries(this.options.env || {})) {
        if (/token|secret|password|api.?key/i.test(key) && typeof value==='string' && value.length>6) diagnostic=diagnostic.split(value).join('[redacted]');
      }
      for (const argument of this.options.args || []) {
        const match=String(argument).match(/^([^=]*(?:token|secret|password|api.?key)[^=]*)=(.*)$/i);
        if (!match) continue;
        let value=match[2];
        try { value=JSON.parse(value); } catch { /* Non-JSON CLI literal. */ }
        if (typeof value==='string' && value.length>6) diagnostic=diagnostic.split(value).join('[redacted]');
      }
      error=new Error(error.message+'\n'+diagnostic);
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      const rejected = new Error(error.message);
      rejected.uncertain = true;
      pending.reject(rejected);
    }
    this.pending.clear();
    this.serverRequests.clear();
    if(!this.starting)this.emit('disconnect',{message:error.message});
    // A broken pipe is unusable even if the child has not exited. Retire only
    // this owned process so a reconnect cannot leak the abandoned server.
    this.close({internal:true});
  }
  close({internal=false, force=false} = {}) {
    if(!internal)this.cancelled=true;
    const proc = this.proc;
    this.fail(new Error('Codex 连接已关闭'));
    if (!proc) return;
    const kill = () => {
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
      if (proc.exitCode != null || proc.signalCode != null) return;
      if (this.starting) {
        // No thread RPC has been sent before initialization completes. Retire
        // our held child directly; Windows /t enumeration can exceed the exit
        // barrier under load and mask the original startup error. The caller
        // still waits for this child's actual exit before starting a fallback.
        try { proc.kill('SIGTERM'); }
        catch (error) { this.emit('diagnostic',{type:'cleanup-error',message:this.redactDiagnostic(error.message)}); }
        return;
      }
      if (process.platform === 'win32') {
        // Office／WPS 在跑时按树结束但跳过 Office 子树（AI 打开的 PowerPoint，core/office-safe-kill.js）；没在跑照旧 taskkill /T。
        void require('../core/office-safe-kill').killTreeSparingOffice(proc.pid).then(spared => {
          if (spared === false) this.emit('diagnostic',{type:'cleanup-error',message:'跳过 Office 的进程树结束没成功'});
          if (spared !== null) return;
          const killer = spawn('taskkill.exe',['/pid',String(proc.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});
          killer.on('error',error => this.emit('diagnostic',{type:'cleanup-error',message:error.message}));
        });
      } else proc.kill('SIGTERM');
    };
    if (this.closeRequested) {
      if (force) kill();
      return;
    }
    this.closeRequested = true;
    this.socket?.terminate();
    proc.stdin.end();
    // A WS listener does not exit on stdin EOF. Retire this owned writer tree
    // immediately so a cold handoff never waits for the retained thread lock.
    if (force || this.activeTransport === 'ws') kill();
    else { this.killTimer = setTimeout(kill,5000); this.killTimer.unref?.(); }
  }
  async waitForExit() {
    const p=this.proc;
    if(!p || !p.pid || p.exitCode!==null || p.signalCode!==null)return;
    await new Promise((resolve,reject)=>{
      const done=()=>{clearTimeout(timer);resolve();};
      const timer=setTimeout(()=>{p.off('exit',done);reject(new Error('原 Codex 进程尚未退出，暂不重复恢复会话'));},this.options.exitTimeoutMs || 7000);
      p.once('exit',done);
    });
  }
}
module.exports = { CodexAppServerClient, resolveNativeCommand, websocketVersionSupported };
