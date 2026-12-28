'use strict';
// 假 CodeAgent serve（tests/unit-codeagent-serve.test.js）：照公司 1.2615.02.03 真机实测（Q-1030-02/03）的行为——
// 只认 serve --host --port --token --config-dir；接口要 Bearer token（不带 401）；没有关闭接口，只能结束进程。
// 启动时再起一个子进程（模拟 MCP 子进程），用来验证结束的是整棵进程树。
// 环境变量：SERVE_FAKE_LOG=<文件> 记下启动参数和子进程 pid；SERVE_FAKE_MODE=never-ready | exit；
// SERVE_FAKE_PROVIDERS=<json 文件> 作为 /api/v2/config/providers 的返回；SERVE_FAKE_QUOTA_DIR=<目录> 下 <模型>.json 作为配额返回。
// SERVE_FAKE_CLEANUP=1 只供清理兜底用例：各实例提供唯一 IPC 管道，自行退出，避免按历史 PID 误杀。
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');

function cleanupPipe() {
  const name = `hub-serve-fake-${randomUUID()}`;
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
  const control = net.createServer(socket => {
    socket.setEncoding('utf8');
    let input = '';
    socket.on('error', () => {});
    socket.on('data', chunk => {
      input += chunk;
      if (input === 'stop\n') socket.end('stopping\n', () => process.exit(0));
      else if (input.length > 16 || input.includes('\n')) socket.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    control.once('error', reject);
    control.listen(endpoint, () => resolve(endpoint));
  });
}

async function main() {
const argv = process.argv.slice(2);
if (argv[0] === 'cleanup-child') {
  const endpoint = await cleanupPipe();
  process.send({ cleanupPipe: endpoint });
  return;
}
if (argv[0] !== 'serve') { console.error('only serve'); process.exit(2); }
const opts = {};
for (let i = 1; i < argv.length; i += 2) {
  if (argv[i] === '--settings' && (process.env.SERVE_FAKE_ROOM_LOG || process.env.SERVE_FAKE_REPLY_FILE)) continue;
  if (!['--host', '--port', '--token', '--config-dir'].includes(argv[i])) { console.error(`Unknown serve option: ${argv[i]}`); process.exit(2); }
  opts[argv[i].slice(2)] = argv[i + 1];
}
if (process.env.SERVE_FAKE_MODE === 'exit') process.exit(3);
// relaunch（C4 r3，F1 真机：正常退出后 codeagentcli serve 仍在）：真正干活的进程脱离启动它的外壳——
// 自己以同样参数再起一份（脱离父进程），启动壳等它接上后退出（外层 cmd 随之退出）；
// Hub 记下的进程树里就没有干活的那份了，只有命令行里的 --token 认得出。
if (process.env.SERVE_FAKE_MODE === 'relaunch' && !process.env.SERVE_FAKE_RELAUNCHED) {
  spawn(process.execPath, [__filename, ...argv], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, SERVE_FAKE_RELAUNCHED: '1' } }).unref();
  setTimeout(() => process.exit(0), Number(process.env.SERVE_FAKE_RELAUNCH_EXIT_MS || 3000));
  return;
}
const cleanup = process.env.SERVE_FAKE_CLEANUP === '1';
const child = spawn(process.execPath, cleanup ? [__filename, 'cleanup-child'] : ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: cleanup ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore', windowsHide: true,
});
let cleanupPipes;
if (cleanup) {
  const childReady = new Promise((resolve, reject) => {
    child.once('message', message => resolve(message.cleanupPipe));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`cleanup child exited before ready: ${code}`)));
  });
  cleanupPipes = await Promise.all([cleanupPipe(), childReady]);
}
if (process.env.SERVE_FAKE_LOG) fs.appendFileSync(process.env.SERVE_FAKE_LOG, JSON.stringify({ pid: process.pid, child: child.pid, opts,
  ...(cleanupPipes ? { cleanupPipes } : {}), env: { CODEAGENT3_CONFIG_DIR: process.env.CODEAGENT3_CONFIG_DIR || null } }) + '\n');
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const server = http.createServer((req, res) => {
  if (process.env.SERVE_FAKE_MODE === 'never-ready') return send(res, 503, { error: 'starting' });
  if (req.headers.authorization !== `Bearer ${opts.token}`) return send(res, 401, { error: { code: 'auth.invalid_request', message: 'Missing authentication token' } });
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/v1/global/health') return send(res, 200, { healthy: true, version: '1.2615.02.03' });
  if (url.pathname === '/api/v2/config/providers') {
    const file = process.env.SERVE_FAKE_PROVIDERS;
    return send(res, 200, file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : { providers: [] });
  }
  const quota = url.pathname.match(/^\/api\/v2\/model\/([^/]+)\/quota$/);
  if (quota) {
    const file = process.env.SERVE_FAKE_QUOTA_DIR && path.join(process.env.SERVE_FAKE_QUOTA_DIR, `${decodeURIComponent(quota[1])}.json`);
    return send(res, 200, file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'null');
  }
  if (scripted && scripted.handle(req, res, url, send)) return;
  return send(res, 404, { error: 'not found' });
});
const scripted = process.env.SERVE_FAKE_SESSION === '1' ? scriptedSessions(opts) : null;
server.listen(Number(opts.port), opts.host || '127.0.0.1');
}
// SERVE_FAKE_SESSION=1：脚本会话（tests/e2e-codeagent-lite-parity-cdp.js 用）。会话、事件流、发送、中断四个接口，
// 事件格式照 tests/unit-codeagent-serve-session.test.js 的 FakeServe；按提示文字里的关键词回放剧本：
// 「改文件」Edit + TodoWrite + 回答；「沉默」一个 running 的 Bash 之后不再发事件（直到中断）；「子任务」子会话跑约 20 秒；其他直接回答。
// SERVE_FAKE_SUBTASK_MS 可改子任务时长。
// SERVE_FAKE_SILENT_MATCH=<正则>：提示文字匹配时按「沉默」处理（模拟公司模型看图修正要好几分钟，等中断；tests/e2e-company-ppt-imgtext-real.js 用）。
// SERVE_FAKE_REPLY_FILE=<文件>：提示里有「长回答验收」时，把文件内容分片流式答出来，并像真 CLI 那样写会话记录
// <配置目录>/projects/<目录>/<会话号>.jsonl，Hub 重启后能读回（tests/e2e-20261222-brief-fold-codeagent-cdp.js 用）。
// 斜杠命令验收（tests/e2e-codeagent-lite-slash-cdp.js）另用：命令清单、上下文用量、压缩、消息列表、撤销（形状照公司真机 1.2615.02.05）；
// SERVE_FAKE_PROMPT_LOG=<文件> 记下每条送进发消息接口的正文（核对斜杠命令没被当普通话发给模型）。
// SERVE_FAKE_REQUEST_LOG=<文件>：逐行记下建会话（带 model）、读会话（接回）、发消息（带 model）三类请求，核对模型与线路成对（tests/e2e-20261223-codeagent-card-model-pair-cdp.js）。
// SERVE_FAKE_STRICT_MODEL=1：发消息带的 model 在 SERVE_FAKE_PROVIDERS 清单里对不上（线路不存在或线路里没有这个模型）时回 400「Model not found」，照真机报模型不存在（#2998）。
function scriptedSessions(opts = {}) {
  const qa = process.env.UPGRADE_REPLAY_DIR && require('../upgrade-replay')(process.env.UPGRADE_REPLAY_DIR);
  const resumed = new Map();
  const streams = new Set();
  const sessions = new Map();
  // SERVE_FAKE_STORE=<文件>：会话登记落盘，新起的假 serve 读回（模拟真 serve 按磁盘记录恢复会话，远程重连用）。
  const store = process.env.SERVE_FAKE_STORE;
  const roomLog = process.env.SERVE_FAKE_ROOM_LOG;
  if (roomLog) for (const name of fs.readdirSync(path.dirname(roomLog))) {
    if (!/^ses_main_[a-f0-9]+\.json$/.test(name)) continue;
    const info = JSON.parse(fs.readFileSync(path.join(path.dirname(roomLog), name),'utf8'));
    sessions.set(info.id, info);
  }
  if (store && fs.existsSync(store)) { try { for (const [id, info] of Object.entries(JSON.parse(fs.readFileSync(store, 'utf8')))) sessions.set(id, info); } catch { /* 坏文件当空 */ } }
  const users = new Map();
  const used = new Map();
  const timers = new Map();
  let seq = 0;
  const logRequest = entry => { if (process.env.SERVE_FAKE_REQUEST_LOG) fs.appendFileSync(process.env.SERVE_FAKE_REQUEST_LOG, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + '\n'); };
  // 发消息带的 { providerID, modelID } 在清单里有没有：清单读不到时不拦。
  const modelMissing = model => {
    if (process.env.SERVE_FAKE_STRICT_MODEL !== '1' || !model || !process.env.SERVE_FAKE_PROVIDERS) return false;
    let list; try { list = JSON.parse(fs.readFileSync(process.env.SERVE_FAKE_PROVIDERS, 'utf8')).providers; } catch { return false; }
    if (!Array.isArray(list)) return false;
    const want = String(model.modelID || model.id || '').toLowerCase();
    const provider = list.find(p => String(p.id || '').toLowerCase() === String(model.providerID || '').toLowerCase());
    return !provider || !Object.entries(provider.models || {}).some(([key, m]) => key.toLowerCase() === want || String(m?.id || '').toLowerCase() === want);
  };
  const emit = (sessionID, type, properties = {}) => {
    const frame = `data: ${JSON.stringify({ type, properties: { sessionID, ...properties } })}\n\n`;
    for (const s of streams) s.write(frame);
  };
  const busy = sid => emit(sid, 'session.status', { status: { type: 'busy' } });
  const idle = sid => { emit(sid, 'session.idle', { runningSubagents: 0 }); emit(sid, 'session.status', { status: { type: 'idle' } }); };
  const part = (sid, part) => emit(sid, 'message.part.updated', { part: { sessionID: sid, ...part } });
  const reply = (sid, messageID, text) => {
    part(sid, { id: messageID + '_t', messageID, type: 'text', text: '' });
    emit(sid, 'message.part.delta', { messageID, partID: messageID + '_t', field: 'text', delta: text.slice(0, 2) });
    emit(sid, 'message.part.delta', { messageID, partID: messageID + '_t', field: 'text', delta: text.slice(2) });
    part(sid, { id: messageID + '_t', messageID, type: 'text', text });
  };
  const later = (sid, ms, fn) => { const t = setTimeout(fn, ms); (timers.get(sid) || timers.set(sid, new Set()).get(sid)).add(t); };
  const clear = sid => { for (const t of timers.get(sid) || []) clearTimeout(t); timers.delete(sid); };
  const play = (sid, text) => {
    const m = 'msg_' + (qa ? randomUUID() : ++seq);
    if (qa) {
      const requested = sid;
      const info = sessions.get(sid) || qa.lookup(sid);
      sid = resumed.get(sid) || sid;
      const cwd = info?.directory || process.cwd();
      const dir = path.join(opts['config-dir'], 'projects', require('../../../core/codeagent-transcript-dirs').projectSlugOf(cwd));
      const file = path.join(dir, sid + '.jsonl');
      const answer = qa.receive(text, sid, requested, 'serve', file);
      if (answer) {
        fs.mkdirSync(dir, { recursive: true });
        qa.inherit(sid, file);
        const row = (role, content) => JSON.stringify({ type: role, uuid: randomUUID(), timestamp: new Date().toISOString(),
          sessionId: sid, cwd, message: { role, content, ...(role === 'assistant' ? { id: m, model: 'GLM-5.2-WX-Auto', stop_reason: 'end_turn' } : {}) } }) + '\n';
        fs.appendFileSync(file, row('user', text));
        busy(sid);
        if (answer === 'PARTIAL_LIVE_BEFORE') {
          // 只有正文开头，不发完成、idle 或后半段。旧进程退出即中断。
          later(sid, 250, () => {
            const partial = JSON.parse(row('assistant', [{ type: 'text', text: answer }]));
            partial.message.stop_reason = null;
            fs.appendFileSync(file, JSON.stringify(partial) + '\n');
            part(sid, { id: m + '_t', messageID: m, type: 'text', text: '' });
            emit(sid, 'message.part.delta', { messageID: m, partID: m + '_t', field: 'text', delta: answer });
          });
          return;
        }
        later(sid, 250, () => {
          fs.appendFileSync(file, row('assistant', [{ type: 'text', text: answer }]));
          reply(sid, m, answer);
          idle(sid);
        });
        return;
      }
    }
    busy(sid);
    if (process.env.SERVE_FAKE_ROOM_LOG) {
      const file = process.env.SERVE_FAKE_ROOM_LOG;
      const key = text.match(/ROOMRATE-(pair|manual|stop|late|restart|quota|uncertain)/)?.[1] || 'unknown';
      const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
      const prior = lines.find(row => row.sid === sid);
      let token = prior?.token || false;
      if (!prior && key === 'pair') {
        try { fs.writeFileSync(file+'.first','1',{flag:'wx'}); }
        catch (err) { if (err.code !== 'EEXIST') throw err; token = true; }
      }
      fs.appendFileSync(file, JSON.stringify({ sid, key, token, at: Date.now(), generic: text.includes('Hub 续跑') }) + '\n');
      return later(sid, 500, () => {
        if (prior) {
          // 重启后的卡片会按 prompt_async 的 message_id 核实回答归属，和真实 CLI 一样写原生记录。
          const cwd = sessions.get(sid)?.directory || process.cwd(), asked = users.get(sid).at(-1);
          const dir = path.join(opts['config-dir'], 'projects', require('../../../core/codeagent-transcript-dirs').projectSlugOf(cwd));
          fs.mkdirSync(dir, { recursive: true });
          const row = (type, uuid, at, message) => JSON.stringify({type, uuid, timestamp:new Date(at).toISOString(), sessionId:sid, cwd, message}) + '\n';
          fs.appendFileSync(path.join(dir, sid + '.jsonl'), row('user', asked.id, asked.at, {role:'user', content:text})
            + row('assistant', randomUUID(), Date.now(), {id:m, role:'assistant', model:'GLM-5.2-WX-Auto', stop_reason:'end_turn', content:[{type:'text',text:'补发成功'}]}));
          reply(sid, m, '补发成功');
        }
        else {
          const message = key === 'quota' ? 'API Error: 429 当日额度已用完' : key === 'late' ? '429 Too Many Requests (late)'
            : token ? 'API Error token 消耗过快' : '429 Too Many Requests';
          const hint = process.env.SERVE_FAKE_ROOM_SHORT && ['pair','restart','uncertain'].includes(key) ? ' retry-after: 35' : '';
          emit(sid, 'session.error', { error: { name: 'SessionRequestError', message:message+hint } });
        }
        idle(sid);
      });
    }
    // 会议预热和整理都带本轮回执。整理提示本身含「不改文件」，须先于改文件用例匹配。
    const receipt = process.env.SERVE_FAKE_MEETING_FILE && text.match(/\[会议回执:[\da-f-]+\]/i)?.[0];
    if (!receipt && text.includes('改文件') && !(process.env.SERVE_FAKE_REPLY_FILE && text.includes('长回答验收'))) {
      // 思考分片与回答用量（形状照真机：assistant 的 message.updated 带 tokens{input,output,reasoning,cache{read,write}}），卡片统计行用。
      later(sid, 60, () => emit(sid, 'message.part.delta', { messageID: m, partID: m + '_r', field: 'thinking', delta: '先读代码，' }));
      later(sid, 260, () => emit(sid, 'message.part.delta', { messageID: m, partID: m + '_r', field: 'thinking', delta: '再改 a 的值。' }));
      later(sid, 1300, () => emit(sid, 'message.updated', { info: { id: m, role: 'assistant', tokens: { input: 2400, output: 1300, reasoning: 210, cache: { read: 36800, write: 800 } } } }));
      later(sid, 300, () => part(sid, { id: m + '_e', messageID: m, type: 'tool', tool: 'edit', callID: m + '-edit', state: { status: 'running', input: { file_path: 'src/app.js', old_string: 'const a = 1;', new_string: 'const a = 2;' } } }));
      later(sid, 700, () => part(sid, { id: m + '_e', messageID: m, type: 'tool', tool: 'edit', callID: m + '-edit', state: { status: 'completed', input: { file_path: 'src/app.js', old_string: 'const a = 1;', new_string: 'const a = 2;' }, output: 'ok' } }));
      later(sid, 1000, () => part(sid, { id: m + '_d', messageID: m, type: 'tool', tool: 'todowrite', callID: m + '-todo', state: { status: 'completed', output: 'ok',
        input: { todos: [{ content: '读代码', status: 'completed' }, { content: '改代码', status: 'in_progress', activeForm: '正在改代码' }] } } }));
      later(sid, 1400, () => { reply(sid, m, '已把 src/app.js 里的 a 改成 2。'); idle(sid); });
    } else if (text.includes('只看回答验收')) {
      // 📌 回答与「只看回答」（tests/e2e-answers-only-cdp.js）：长任务中途多段 📌 回答（多行，分属不同消息）夹着思考、普通进展、
      // 工具和文件改动；普通进展到达后 3 秒才来下一条 📌（验运行中普通进展不跳进回答）；全部发完后保持「运行中」SERVE_FAKE_ANSWERS_HOLD_MS（默认 15 秒）供界面检查，再给最终回答。
      const hold = Number(process.env.SERVE_FAKE_ANSWERS_HOLD_MS) || 15000;
      const ids = [1, 2, 3, 4].map(i => m + '_' + i);
      later(sid, 100, () => emit(sid, 'message.part.delta', { messageID: ids[0], partID: ids[0] + '_r', field: 'thinking', delta: 'Distributed pipelines running concurrently across remote and local hardware.' }));
      later(sid, 400, () => reply(sid, ids[0], '📌 **收到，已按低 CPU 策略开跑。**\n刚出炉的抢先结果：精调版在基准集上明显下降。\n第三行细节：云端同步冲两轮，本机只跑单任务。'));
      later(sid, 700, () => part(sid, { id: ids[1] + '_b', messageID: ids[1], type: 'tool', tool: 'bash', callID: ids[1] + '-bash', state: { status: 'completed', input: { command: 'python train.py --stage 1', description: '开跑第一阶段' }, output: 'ok' } }));
      later(sid, 1000, () => part(sid, { id: ids[1] + '_e', messageID: ids[1], type: 'tool', tool: 'edit', callID: ids[1] + '-edit', state: { status: 'completed', input: { file_path: 'src/app.js', old_string: 'const a = 1;', new_string: 'const a = 2;' }, output: 'ok' } }));
      later(sid, 1300, () => emit(sid, 'message.part.delta', { messageID: ids[1], partID: ids[1] + '_r', field: 'thinking', delta: 'Telemetry confirms the parameter configuration runs within hardware limits.' }));
      later(sid, 1600, () => reply(sid, ids[1], '普通进展：正在上传数据包到云端。'));
      later(sid, 4600, () => reply(sid, ids[2], '📌 **巡检正常**：第 100 步损失从 5.90 压到 1.75。\n本机清洗已完成 4/16 批。\n继续后台静默推进。'));
      later(sid, 4900, () => emit(sid, 'message.part.delta', { messageID: ids[3], partID: ids[3] + '_r', field: 'thinking', delta: 'Validation loss dropping sharply to 1.49.' }));
      later(sid, 4900 + hold, () => { reply(sid, ids[3], '📌 **全部完成**：第一轮训练结束，结果已归档。'); idle(sid); });
    } else if (receipt || (process.env.SERVE_FAKE_REPLY_FILE && text.includes('长回答验收'))) {
      const template = receipt ? (text.includes('现在只做准备') ? '已就绪' : fs.readFileSync(process.env.SERVE_FAKE_MEETING_FILE, 'utf8')) + '\n' + receipt
        : fs.readFileSync(process.env.SERVE_FAKE_REPLY_FILE, 'utf8');
      // Only the concurrent replay fixture opts into a unique, checkable suffix per request.
      const owner = !receipt && process.env.SERVE_FAKE_IDENTIFY_REPLY === '1' && /第(\d+)组·第(\d+)次长回答验收/.exec(text);
      const answer = owner ? template + '·第' + owner[1] + '组完毕' : template;
      const chunks = answer.match(/[\s\S]{1,120}/g) || [];
      later(sid, 200, () => part(sid, { id: m + '_t', messageID: m, type: 'text', text: '' }));
      chunks.forEach((delta, i) => later(sid, 300 + i * 120, () => emit(sid, 'message.part.delta', { messageID: m, partID: m + '_t', field: 'text', delta })));
      later(sid, 500 + chunks.length * 120, () => {
        part(sid, { id: m + '_t', messageID: m, type: 'text', text: answer });
        const cwd = sessions.get(sid)?.directory || process.cwd(), asked = users.get(sid)?.at(-1);
        const dir = path.join(opts['config-dir'], 'projects', require('../../../core/codeagent-transcript-dirs').projectSlugOf(cwd));
        fs.mkdirSync(dir, { recursive: true });
        const row = (type, uuid, at, message) => JSON.stringify({ type, uuid, timestamp: new Date(at).toISOString(), sessionId: sid, cwd, message }) + '\n';
        fs.appendFileSync(path.join(dir, sid + '.jsonl'), row('user', asked?.id || randomUUID(), asked?.at || Date.now(), { role: 'user', content: text })
          + row('assistant', randomUUID(), Date.now(), { id: m, role: 'assistant', model: 'GLM-5.2-WX-Auto', stop_reason: 'end_turn', content: [{ type: 'text', text: answer }] }));
        idle(sid);
      });
    } else if (text.includes('跑测试')) {
      // 会话体检验收（tests/e2e-session-health-cdp.js）：先读文件，再跑一条失败的命令（状态 error，形状照真机），开口前先等约 1.2 秒。
      later(sid, 200, () => part(sid, { id: m + '_r', messageID: m, type: 'tool', tool: 'read', callID: m + '-read', state: { status: 'completed', input: { file_path: 'src/app.js' }, output: 'const a = 2;' } }));
      later(sid, 400, () => part(sid, { id: m + '_b', messageID: m, type: 'tool', tool: 'bash', callID: m + '-bash', state: { status: 'running', input: { command: 'npm test', description: '跑单测' } } }));
      later(sid, 1100, () => part(sid, { id: m + '_b', messageID: m, type: 'tool', tool: 'bash', callID: m + '-bash', state: { status: 'error', input: { command: 'npm test', description: '跑单测' }, error: 'Error: 2 tests failed (expected 2, got 1)' } }));
      later(sid, 1200, () => emit(sid, 'message.updated', { info: { id: m, role: 'assistant', tokens: { input: 3100, output: 420, reasoning: 0, cache: { read: 41200, write: 600 } } } }));
      later(sid, 1300, () => { reply(sid, m, '单测有 2 个失败，原因是 a 的期望值没同步。'); idle(sid); });
    } else if (text.includes('沉默') || (process.env.SERVE_FAKE_SILENT_MATCH && new RegExp(process.env.SERVE_FAKE_SILENT_MATCH).test(text))) {
      later(sid, 300, () => part(sid, { id: m + '_b', messageID: m, type: 'tool', tool: 'bash', callID: m + '-bash', state: { status: 'running', input: { command: 'npm test', description: '跑单测' } } }));
    } else if (text.includes('子任务')) {
      const child = 'ses_child_' + seq;
      const ms = Number(process.env.SERVE_FAKE_SUBTASK_MS) || 20000;
      later(sid, 300, () => {
        emit(undefined, 'session.created', { info: { id: child, parentID: sid, title: '查资料子任务' } });
        emit(child, 'session.status', { status: { type: 'busy' } });
        part(child, { id: 'cp_' + seq, messageID: 'cm_' + seq, type: 'tool', tool: 'grep', callID: 'cg_' + seq, state: { status: 'running', input: { pattern: 'TODO' } } });
        emit(child, 'message.part.delta', { messageID: 'cm_' + seq, partID: 'cx_' + seq, field: 'text', delta: '子任务的正文' });
      });
      later(sid, 300 + ms, () => { emit(child, 'session.idle', {}); emit(child, 'session.status', { status: { type: 'idle' } }); });
      later(sid, 800 + ms, () => { reply(sid, m, '子任务查完了：共 3 处 TODO。'); idle(sid); });
    } else if (process.env.SERVE_FAKE_SHELL === '1' && /RUN-SHELL:\s*(.+)$/m.test(text)) {
      // 真机工具调用的进程形状（C24 卡片会话 hub 命令认领）：由 serve 进程用 Git Bash 起命令，输出作为回答。
      const command = /RUN-SHELL:\s*(.+)$/m.exec(text)[1].trim();
      const bash = process.env.SERVE_FAKE_BASH || 'C:\\Program Files\\Git\\bin\\bash.exe';
      part(sid, { id: m + '_b', messageID: m, type: 'tool', tool: 'bash', callID: m + '-bash', state: { status: 'running', input: { command } } });
      const child = spawn(bash, ['-c', command], { cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
      const done = code => {
        part(sid, { id: m + '_b', messageID: m, type: 'tool', tool: 'bash', callID: m + '-bash', state: { status: 'completed', input: { command }, output } });
        reply(sid, m, `SHELL-EXIT ${code} SHELL-OUT ${output.replace(/\s+/g, ' ').slice(0, 1500)} SHELL-END`); idle(sid);
      };
      child.once('error', error => { output += String(error.message); done(-1); });
      child.once('close', done);
    } else {
      later(sid, 300, () => { reply(sid, m, '收到：' + text.slice(0, 40)); idle(sid); });
    }
  };
  const readBody = req => new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { resolve({}); } });
  });
  return {
    handle(req, res, url, send) {
      const p = url.pathname;
      if (p === '/api/v2/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: {"type":"server.connected","properties":{}}\n\n');
        streams.add(res); res.on('close', () => streams.delete(res));
        return true;
      }
      if (req.method === 'POST' && p === '/api/v2/session') {
        readBody(req).then(body => {
          const id = 'ses_main_' + randomUUID().slice(0, 8);
          const info = { id, title: body.title || '', model: body.model || { providerID: 'w3', id: 'GLM-5.2-WX-Auto' }, ...(url.searchParams.get('directory') ? { directory: url.searchParams.get('directory') } : {}) };
          sessions.set(id, info);
          if (qa) qa.remember(info);
          logRequest({ op: 'create', sessionID: id, model: body.model || null });
          if (roomLog) fs.writeFileSync(path.join(path.dirname(roomLog), id+'.json'), JSON.stringify(info));
          if (store) fs.writeFileSync(store, JSON.stringify(Object.fromEntries(sessions)));
          send(res, 200, info);
        });
        return true;
      }
      if (p === '/api/v2/command/all') {
        send(res, 200, [{ name: 'git-ai', type: 'prompt', source: 'userSettings', description: 'Install and manage git-ai' },
          { name: 'sdd:proposal', type: 'prompt', source: 'userSettings', description: 'SDD 提案' }]);
        return true;
      }
      const m = p.match(/^\/api\/v2\/session\/([^/]+)(\/prompt_async|\/abort|\/context|\/summarize|\/message|\/revert)?$/);
      if (!m) return false;
      const sid = decodeURIComponent(m[1]);
      if (m[2] === '/context') {
        const n = used.get(sid) ?? 0;
        send(res, 200, { session_id: sid, totalTokens: n, maxTokens: 202752, percentage: Math.round(n * 100 / 202752), autoCompactThreshold: 153000, isAutoCompactEnabled: true,
          categories: [], messageBreakdown: { userMessageTokens: Math.round(n / 3), assistantMessageTokens: Math.round(n / 3) } });
        return true;
      }
      if (m[2] === '/summarize') {
        readBody(req).then(() => setTimeout(() => { used.set(sid, 0); send(res, 200, { result: 'ok', summaryText: 'This session is being continued.\nSummary:\n1. 用户在验收 Lite 斜杠命令。' }); }, 1500));
        return true;
      }
      if (m[2] === '/message') {
        send(res, 200, { data: (users.get(sid) || []).map(u => ({ info: { id: u.id, role: 'user', time: { created: u.at } }, parts: [{ type: 'text', text: u.text }] })) });
        return true;
      }
      if (m[2] === '/revert') {
        readBody(req).then(body => { const info = sessions.get(sid); if (info) info.revert = { messageID: body.messageID, operation: body.operation }; send(res, 200, info || {}); });
        return true;
      }
      if (qa && !m[2] && req.method === 'GET') {
        const info = qa.lookup(sid);
        logRequest({ op: 'get', sessionID: sid, found: !!info });
        if (!info) { send(res, 404, { error: 'not found' }); return true; }
        const id = qa.resume(sid, 'serve');
        if (id !== sid) { resumed.set(sid, id); qa.remember({ ...info, id }); }
        sessions.set(sid, info);
        send(res, 200, { ...info, id });
        return true;
      }
      if (!m[2] && req.method === 'GET') { logRequest({ op: 'get', sessionID: sid, found: sessions.has(sid) }); send(res, sessions.has(sid) ? 200 : 404, sessions.get(sid) || { error: 'not found' }); return true; }
      if (m[2] === '/prompt_async') {
        readBody(req).then(body => {
          const missing = modelMissing(body.model);
          logRequest({ op: 'prompt', sessionID: sid, model: body.model || null, rejected: missing });
          if (missing) return send(res, 400, { error: { name: 'ProviderModelNotFoundError', message: `Model not found: ${body.model.providerID}/${body.model.modelID || body.model.id}` } });
          const userId = 'msg_u' + (++seq);
          send(res, 202, process.env.SERVE_FAKE_ROOM_LOG ? {message_id:userId} : {});
          const text = (body.parts || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
          if (process.env.SERVE_FAKE_PROMPT_LOG) fs.appendFileSync(process.env.SERVE_FAKE_PROMPT_LOG, JSON.stringify({ text, thinking: body.thinking_config || null }) + '\n');
          (users.get(sid) || users.set(sid, []).get(sid)).push({ id: userId, text, at: Date.now() });
          used.set(sid, (used.get(sid) || 12000) + 3000);
          setImmediate(() => play(sid, text));
        });
        return true;
      }
      if (m[2] === '/abort') {
        // SERVE_FAKE_PROMPT_LOG 同时记下中断（复现「回合进行中被中断」用）。
        if (process.env.SERVE_FAKE_PROMPT_LOG) fs.appendFileSync(process.env.SERVE_FAKE_PROMPT_LOG, JSON.stringify({ abort: sid, at: Date.now() }) + '\n');
        readBody(req).then(() => {
          send(res, 200, {});
          clear(sid);
          setImmediate(() => { emit(sid, 'session.error', { error: { name: 'MessageAbortedError', message: 'Request was aborted.' }, result: 'aborted' }); idle(sid); });
        });
        return true;
      }
      return false;
    },
  };
}

main().catch(error => { console.error(error); process.exit(1); });
