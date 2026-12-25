'use strict';
// A separate OS process speaking the documented SDK control protocol.
const readline = require('readline');
const { randomUUID } = require('crypto');
const mode = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10) || 'normal';
let output = Promise.resolve();
const argValue = flag => { const index=process.argv.indexOf(flag); return index<0 ? undefined : process.argv[index+1]; };
let sessionId = argValue('--session-id') || argValue('--resume') || randomUUID();
let lastUser = null;
if (process.env.CLAUDE_HUB_FIXTURE_CONFIG_DIR) {
  if (!process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Config capture requires isolated Hub data');
  const fs = require('node:fs'); const path = require('node:path');
  const directory = process.env.CLAUDE_HUB_FIXTURE_CONFIG_DIR;
  fs.mkdirSync(directory, { recursive: true });
  const at = process.argv.indexOf('--settings');
  fs.writeFileSync(path.join(directory, process.pid + '.json'), JSON.stringify({ args: process.argv.slice(2),
    configDir:process.env.CLAUDE_CONFIG_DIR,claudeProfile:process.env.CLAUDE_HUB_CLAUDE_PROFILE,
    settings: at >= 0 ? JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8')) : null }), 'utf8');
}
const frame = value => {
  output = output.then(() => new Promise(resolve => {
    const data = Buffer.from(JSON.stringify(value) + '\n');
    // Deliberately split a multi-byte UTF-8 sequence as well as JSON frames.
    const unicode = data.findIndex(byte => byte >= 0xC0);
    const split = unicode < 0 ? 7 : unicode + 1;
    process.stdout.write(data.subarray(0, split));
    setImmediate(() => process.stdout.write(data.subarray(split), resolve));
  }));
  return output;
};
const success = (id, response = {}) => frame({ type: 'control_response',
  response: { subtype: 'success', request_id: id, response } });
const result = (extra = {}) => frame({ type: 'result', subtype: 'success', is_error: false,
  result: '完成 🧪', uuid: randomUUID(), session_id: sessionId, terminal_reason: 'completed',
  origin: { kind: 'human' }, ...extra });
const complete = async () => {
  await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
    parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: '完成 🧪' }] } });
  await result();
};
const PERMISSION_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'default', 'dontAsk', 'manual', 'plan'];
const flagSettings = (() => {
  const at = process.argv.indexOf('--settings');
  if (at < 0) return {};
  try { return JSON.parse(require('node:fs').readFileSync(process.argv[at + 1], 'utf8')); } catch { return {}; }
})();
let permissionMode = argValue('--permission-mode') || 'default';

const steer = { busy: false, queued: [], aborted: false, boundary: false };
const steerText = message => (typeof message.content === 'string' ? message.content
  : message.content.filter(block => block.type === 'text').map(block => block.text).join(''));
async function steerTurn(m) {
  steer.busy = true; steer.aborted = false; steer.boundary = false;
  await frame({ ...m, session_id: sessionId, isReplay: true });
  const tool = randomUUID();
  await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    message: { id: randomUUID(), role: 'assistant', content: [{ type: 'tool_use', id: tool, name: 'Bash', input: { command: 'sleep 1' } }] } });
  // 真实 Claude 收到停止后马上收尾，不等工具跑完。
  for (const end = Date.now() + Number(process.env.CLAUDE_HUB_FIXTURE_TOOL_MS || 400); Date.now() < end && !steer.aborted;) await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, end - Date.now()))));
  if (steer.aborted) {
    await result({ subtype: 'error_during_execution', is_error: true, result: undefined, terminal_reason: 'aborted_tools' });
  } else {
    await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'ok' }] } });
    const absorbed = steer.queued.splice(0);
    for (const q of absorbed) await frame({ ...q, session_id: sessionId, isReplay: true });
    steer.boundary = true;
    await new Promise(resolve => setTimeout(resolve, Number(process.env.CLAUDE_HUB_FIXTURE_TAIL_MS || 50)));
    const text = ['回答：' + steerText(m.message), ...absorbed.map(q => '已照顾插话：' + steerText(q.message))].join(' / ');
    await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] } });
    await result({ result: text });
  }
  steer.busy = false;
  // CLAUDE_HUB_FIXTURE_MERGE_LATE=1：本轮结束后排着的几条输入并成一轮（全部回显、一个 result）；默认逐条各成一轮。
  if (process.env.CLAUDE_HUB_FIXTURE_MERGE_LATE === '1' && steer.queued.length > 1) {
    const batch = steer.queued.splice(0);
    steer.busy = true;
    for (const q of batch) await frame({ ...q, session_id: sessionId, isReplay: true });
    const text = batch.map(q => '合并回答：' + steerText(q.message)).join(' / ');
    await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] } });
    await result({ result: text });
    steer.busy = false;
    return;
  }
  const next = steer.queued.shift();
  if (next) setTimeout(() => steerTurn(next), Number(process.env.CLAUDE_HUB_FIXTURE_RERUN_DELAY_MS || 0));
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    if (m.request.subtype === 'initialize') {
      if (process.env.CLAUDE_HUB_FIXTURE_INIT_GATE) {
        const fs = require('node:fs');
        const deadline = Date.now() + 60000;
        while (!fs.existsSync(process.env.CLAUDE_HUB_FIXTURE_INIT_GATE)) {
          if (Date.now() > deadline) throw new Error('Fixture initialize gate timed out');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      if (mode === 'exit-before-init') return process.exit(7);
      if (mode === 'malformed') return process.stdout.write('{broken}\n');
      if (mode === 'truncated') { process.stdout.write('{"type":'); return process.exit(8); }
      if (mode === 'no-init') return;
      await success(m.request_id, { commands: [], models: [], test: true,
        // The real engine reports these on initialize; the Hub's speed chip and
        // working-mode control read them, so the fixture must answer in kind.
        fast_mode_state: flagSettings.fastMode === true ? 'on' : 'off',
        ...(flagSettings.fastMode === true ? {} : { fast_mode_disabled_reason: 'sdk_opt_in_required' }),
        current_permission_mode: permissionMode });
    } else if (m.request.subtype === 'cancel_async_message' && mode === 'steer' && process.env.CLAUDE_HUB_FIXTURE_WITHDRAW_HANG === '1') {
      // 模拟撤回请求一直没答复（引擎忙或卡住）：不回，排着的输入照旧在本轮结束后单独跑。
    } else if (m.request.subtype === 'cancel_async_message' && mode === 'steer') {
      // 撤回还排着、没被读到的输入（2.1.322 协议）；CLAUDE_HUB_FIXTURE_NO_WITHDRAW=1 模拟撤不回：引擎已把它读进被停的这一轮，之后不会再单独跑
      const at = steer.queued.findIndex(q => q.uuid === m.request.message_uuid);
      const ok = at >= 0 && process.env.CLAUDE_HUB_FIXTURE_NO_WITHDRAW !== '1';
      if (at >= 0) steer.queued.splice(at, 1);
      await success(m.request_id, { cancelled: ok });
    } else if (m.request.subtype === 'interrupt' && mode === 'steer' && steer.busy) {
      // 2.1.322 实测：停止时排着的插话报 still_queued，本轮以 aborted_tools 结束，之后插话照样单独跑一轮。
      steer.aborted = true;
      await success(m.request_id, { still_queued: steer.queued.map(q => q.uuid) });
    } else if (m.request.subtype === 'interrupt') {
      await success(m.request_id);
      if (lastUser) { lastUser = null; await result({ terminal_reason: 'aborted_streaming' }); }
    } else if (m.request.subtype === 'get_usage') {
      const file = process.env.CLAUDE_HUB_FIXTURE_USAGE_FILE;
      if (!file) return success(m.request_id, { rate_limits_available: false });
      if (!process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Usage fixture requires isolated data');
      const fs = require('node:fs');
      fs.appendFileSync(file + '.requests', JSON.stringify({ at: Date.now(), sessionId }) + '\n');
      const usage = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (usage.error) return frame({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: usage.error } });
      await success(m.request_id, { rate_limits_available: true, rate_limits: usage });
    } else if (m.request.subtype === 'get_context_usage') {
      await success(m.request_id, { totalTokens: 12500, maxTokens: 950000, rawMaxTokens: 1000000,
        percentage: 12500 / 950000 * 100, model: 'claude-opus-5[1m]' });
    } else if (m.request.subtype === 'apply_flag_settings') {
      if (mode === 'late-fast-control') {
        process.stderr.write('fixture: waiting for delayed configuration confirmation\n');
        await new Promise(resolve=>setTimeout(resolve,require('../../core/native-confirmation-policy').NATIVE_CONFIRMATION_MS+4000));
      }
      if (!m.request.settings || typeof m.request.settings !== 'object' || Array.isArray(m.request.settings)) {
        return frame({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id,
          error: 'apply_flag_settings requires `settings` to be an object' } });
      }
      Object.assign(flagSettings, m.request.settings);
      await success(m.request_id, {});
    } else if (m.request.subtype === 'set_permission_mode') {
      if (!PERMISSION_MODES.includes(m.request.mode)) {
        return frame({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id,
          error: 'Cannot set permission mode: must be one of ' + PERMISSION_MODES.join(', ') } });
      }
      permissionMode = m.request.mode;
      await success(m.request_id, { mode: permissionMode });
    } else if (m.request.subtype === 'fixture-env') {
      await success(m.request_id, { inherited: Object.hasOwn(process.env, 'HUB_NATIVE_TEST_PARENT_ONLY') });
    } else if (m.request.subtype === 'fixture-config') {
      const fs = require('node:fs');
      const at = process.argv.indexOf('--settings');
      await success(m.request_id, { args: process.argv.slice(2),
        settings: at >= 0 ? JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8')) : null });
    } else if (m.request.subtype === 'fixture-error') {
      await frame({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'denied by fixture' } });
    } else if (m.request.subtype === 'fixture-timeout') {
      setTimeout(() => success(m.request_id), 100);
    } else await success(m.request_id, { requested: m.request });
  } else if (m.type === 'user' && !steer.busy && /^\/effort\s+[a-z]+\s*$/i.test(steerText(m.message))) {
    // 本地命令 /effort <档>（按真机：引擎自己执行，回 <command-name> 回显 + local_command_source 输出，不起模型回合）。
    if (m.session_id) sessionId = m.session_id;
    const level = /^\/effort\s+([a-z]+)/i.exec(steerText(m.message))[1].toLowerCase();
    await frame({ type: 'user', uuid: m.uuid, session_id: sessionId, message: { role: 'user', content: '<command-name>/effort</command-name>\n<command-args>' + level + '</command-args>' } });
    await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, local_command_source: 'effort',
      message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: 'Set effort level to ' + level + ' (this session only)' }] } });
    await result({ result: '' });
  } else if (m.type === 'user' && mode === 'steer') {
    // 回合中途插话（按 2.1.322 实测行为模拟）：回合跑工具时收到的 user 帧先排着，工具结束后回显（isReplay）
    // 并入本轮，整轮一个 result；工具边界之后才到的，等本轮 result 之后单独跑一轮。
    if (m.session_id) sessionId = m.session_id;
    if (steer.busy) { steer.queued.push(m); return; }
    steerTurn(m);
  } else if (m.type === 'user') {
    lastUser = m;
    if (m.session_id) sessionId = m.session_id;
    if (process.env.CLAUDE_HUB_NATIVE_FIXTURE_INSTRUCTIONS === '1') {
      if (!process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Instruction fixture requires isolated data');
      const {spawn} = require('node:child_process');
      await new Promise((resolve, reject) => {
        const child = spawn('python', [require('node:path').resolve(__dirname, '../../scripts/session-hub-hook.py'), 'instructions-loaded'], {windowsHide:true});
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('Instruction hook exited: ' + code)));
        child.stdin.end(JSON.stringify({session_id:sessionId, file_path:require('node:path').join(process.cwd(),'AGENTS.md'), load_reason:'include', hook_event_name:'InstructionsLoaded'}));
      });
    }
    // squad-script（2026-12-24 #3079 真机）：收到的每条用户消息记进隔离数据目录的轨迹文件（数「恰好收到几次」）；
    // 消息里点名的最后一个 .txt 文件原样当回答（负责人回派工块、成员回标记），没有就回「收到」。
    if (mode === 'squad-script') {
      const fs = require('node:fs'); const path = require('node:path');
      if (!process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Squad fixture requires isolated data');
      const text = steerText(m.message);
      const trace = path.join(process.env.CLAUDE_HUB_DATA_DIR, 'fixture-trace');
      fs.mkdirSync(trace, { recursive: true });
      fs.appendFileSync(path.join(trace, 'users.jsonl'), JSON.stringify({ at: Date.now(), pid: process.pid, sessionId, hub: process.env.CLAUDE_HUB_SESSION_ID || null, text }) + '\n');
      const files = text.match(/[A-Za-z]:[\\/][^\s"'<>|*?]+?\.txt/g) || [];
      let reply = '收到';
      if (files.length) { try { reply = fs.readFileSync(files[files.length - 1], 'utf8'); } catch { reply = '读不到 ' + files[files.length - 1]; } }
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
        message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: reply }] } });
      await result({ result: reply });
      return;
    }
    if (mode === 'crash-on-user') return process.exit(9);
    if (mode === 'crash-once') {
      const fs = require('node:fs'); const path = require('node:path');
      if (!process.env.CLAUDE_HUB_DATA_DIR || !process.env.CLAUDE_CONFIG_DIR) throw new Error('Crash fixture requires isolated config');
      const marker = path.join(process.env.CLAUDE_CONFIG_DIR, 'fixture-crashed');
      if (!fs.existsSync(marker)) { fs.writeFileSync(marker, 'crashed'); return process.exit(9); }
    }
    if (mode === 'overloaded') {
      // Claude Code 2.1.280 under a 529 storm (2026-09-24): the input lands in
      // the transcript at once; the stdout echo waits for the first streamed byte.
      const fs = require('node:fs'); const path = require('node:path');
      if (!process.env.CLAUDE_CONFIG_DIR) throw new Error('Overload fixture requires isolated config');
      const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', path.resolve(process.cwd()).replace(/[^A-Za-z0-9]/g, '-'));
      fs.mkdirSync(directory, { recursive: true });
      if (process.env.CLAUDE_HUB_FIXTURE_TRANSCRIPT !== 'off') {
        fs.appendFileSync(path.join(directory, sessionId + '.jsonl'), JSON.stringify({ type: 'user', uuid: m.uuid,
          sessionId, message: m.message, origin: m.origin }) + '\n');
      }
      await frame({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId, uuid: randomUUID() });
      const retries = Number(process.env.CLAUDE_HUB_FIXTURE_RETRIES || 3);
      const gap = Number(process.env.CLAUDE_HUB_FIXTURE_RETRY_MS || 100);
      for (let attempt = 1; attempt <= retries; attempt++) {
        await new Promise(resolve => setTimeout(resolve, gap));
        await frame({ type: 'system', subtype: 'api_retry', attempt, max_retries: Math.max(10, retries), retry_delay_ms: gap,
          error_status: 529, error: 'overloaded', session_id: sessionId, uuid: randomUUID() });
      }
      const releaseFile = process.env.CLAUDE_HUB_FIXTURE_RELEASE_FILE;
      while (releaseFile && !fs.existsSync(releaseFile)) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await new Promise(resolve => setTimeout(resolve, gap));
      await frame({ ...m, session_id: sessionId });
      return complete();
    }
    if (mode === 'no-echo') return;
    if (JSON.stringify(m.message?.content || '').includes('fixture:unconfirmed')) return;
    if (mode === 'old-result-first') await result({ uuid: 'old-result' });
    await frame({ ...m, session_id: sessionId, ...(mode === 'mismatch' ? { message: { ...m.message, content: 'changed text' } } : {}) });
    if (mode === 'echo-only' || mode === 'hold') return;
    if (mode === 'feedback') {
      const messageId=randomUUID();
      await frame({type:'stream_event',session_id:sessionId,event:{type:'message_start',message:{id:messageId,role:'assistant',content:[]}}});
      await frame({type:'stream_event',session_id:sessionId,event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
      let text='';
      for(let i=1;i<=12;i++) {
        await new Promise(resolve=>setTimeout(resolve,i===1?300:350));
        if(lastUser!==m)return;
        const delta=`FEEDBACK_${String(i).padStart(2,'0')}@${Date.now()}\n`;
        text+=delta;
        await frame({type:'stream_event',session_id:sessionId,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:delta}}});
      }
      await frame({type:'assistant',uuid:randomUUID(),session_id:sessionId,message:{id:messageId,role:'assistant',content:[{type:'text',text}]}});
      return;
    }
    if (mode === 'gated') {
      const fs = require('node:fs'); const path = require('node:path');
      const directory = process.env.CLAUDE_HUB_FIXTURE_GATE_DIR;
      if (!directory || !process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Gated fixture requires isolated data');
      fs.mkdirSync(directory, { recursive: true });
      const text = typeof m.message.content === 'string' ? m.message.content
        : m.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
      fs.appendFileSync(path.join(directory, 'received.jsonl'), JSON.stringify({ uuid: m.uuid, sessionId, text }) + '\n');
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
        message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: '阶段处理中' }] } });
      const gate = path.join(directory, m.uuid + '.json');
      const timer = setInterval(async () => {
        if (lastUser !== m) { clearInterval(timer); return; }
        if (!fs.existsSync(gate)) return;
        clearInterval(timer);
        await result(JSON.parse(fs.readFileSync(gate, 'utf8')));
      }, 25);
      return;
    }
    if (JSON.stringify(m.message?.content || '').includes('fixture:search')) {
      const text = '融合第一处。跨格式：融**合**第二处。\n\n'
        + Array.from({ length: 40 }, (_, i) => `段落 ${i + 1}：用于搜索滚动验证的普通内容。`).join('\n\n')
        + '\n\n融合最后一处。';
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
        message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] } });
      await result({ result: text });
      return;
    }
    if (JSON.stringify(m.message?.content || '').includes('fixture:layout')) {
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
        message: { id: randomUUID(), role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'text', text: '正在检查长回答与输入区边界。' },
            { type: 'tool_use', id: 'layout-read', name: 'Read', input: { file_path: 'layout.txt' } }] } });
      await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'layout-read', content: 'layout checked' }] } });
      const text = Array.from({ length: 42 }, (_, i) => `段落 ${i + 1}：Claude 长回答应在正文区域内滚动，标题跟随正文移动，输入框保持固定。`).join('\n\n');
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
        message: { id: randomUUID(), role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
      await result({ result: text });
      return;
    }
    if (mode === 'conversation') {
      for (const messageId of ['progress-one', 'progress-two']) {
        await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId,
          message: { id: messageId, role: 'assistant', stop_reason: 'tool_use',
            content: [{ type: 'text', text: '独立进度 — ' + messageId }] } });
      }
    }
    if (mode === 'many-tools') {
      // A long silent tool run, like a real multi-step task: many calls with no
      // prose between them, then one final answer. Reproduces cards that froze
      // mid-turn and a composer with no live progress.
      const count = Number(process.env.CLAUDE_HUB_FIXTURE_TOOL_COUNT) || 30;
      const gap = Number(process.env.CLAUDE_HUB_FIXTURE_TOOL_GAP_MS) || 60;
      for (let i = 1; i <= count; i += 1) {
        const id = 'tool-' + i;
        await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, timestamp: new Date().toISOString(),
          message: { id: 'assistant-' + i, role: 'assistant', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id, name: i % 3 ? 'Read' : 'Bash',
              input: i % 3 ? { file_path: 'file-' + i + '.txt' } : { command: 'echo step ' + i } }] } });
        await new Promise(resolve => setTimeout(resolve, gap));
        await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, timestamp: new Date().toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok ' + i }] } });
      }
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
        message: { id: 'assistant-final', role: 'assistant', stop_reason: 'end_turn',
          content: [{ type: 'text', text: '全部步骤完成：最终回答' }] } });
      await result({ result: '全部步骤完成：最终回答' });
      return;
    }
    if (mode === 'tool-result') {
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, message: {
        id: 'assistant-tool', role: 'assistant', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'file.txt' } }] } });
      await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, message: {
        role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'file text' }] } });
    }
    if (mode === 'delegated') {
      await frame({ type: 'system', subtype: 'task_started', session_id: sessionId, task_id: 'task-1', task_type: 'local_agent' });
      await result();
      await frame({ type: 'system', subtype: 'task_notification', session_id: sessionId, task_id: 'task-1', status: 'completed' });
      await result({ origin: { kind: 'task-notification' } });
      return;
    }
    // 小队成员的后台任务（#3144）：先答完这一轮，后台什么时候回来由测试写文件决定。脚本：{ first, tasks:[{id,type,description,command}] }。
    if (mode === 'squad-background') {
      const fs = require('node:fs'), path = require('node:path'), dir = process.env.CLAUDE_HUB_FIXTURE_GATE_DIR;
      const script = JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'));
      const say = (content, stop = 'end_turn') => frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', stop_reason: stop, content } });
      for (const t of script.tasks || []) {
        await say([{ type: 'tool_use', id: 'use-' + t.id, name: t.type === 'local_agent' ? 'Agent' : 'Bash', input: { run_in_background: true, description: t.description, command: t.command } }], 'tool_use');
        await frame({ type: 'system', subtype: 'task_started', session_id: sessionId, task_id: t.id, tool_use_id: 'use-' + t.id, task_type: t.type, description: t.description });
        await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'use-' + t.id, content: 'started' }] } });
      }
      // endsFirst：正写最后这段话时就结束了，引擎随后为它另起一轮。
      if (script.endsFirst) await frame({ type: 'system', subtype: 'task_notification', session_id: sessionId, task_id: script.endsFirst, status: 'completed' });
      for (const text of [].concat(script.first)) await say([{ type: 'text', text }]);
      await result({ result: [].concat(script.first).at(-1) });
      const seen = new Set();
      const timer = setInterval(async () => {
        if (lastUser !== m) { clearInterval(timer); return; }
        for (const t of script.tasks || []) {
          const gate = path.join(dir, 'done-' + t.id + '.json');
          if (seen.has(t.id) || !fs.existsSync(gate)) continue;
          seen.add(t.id);
          const back = JSON.parse(fs.readFileSync(gate, 'utf8'));
          await frame({ type: 'system', subtype: 'task_notification', session_id: sessionId, task_id: t.id, tool_use_id: 'use-' + t.id, status: 'completed' });
          if (!back.text) continue;
          await new Promise(resolve => setTimeout(resolve, 120));
          const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
          const replay = id => frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>' + id + '</task-notification>' } });
          // late：先出正文、快结束才回放通知（Claude Code 2.1.269 实测的顺序）；endsMid：另一件在这次续答中途结束，随后另起一轮。
          if (back.late) { await say([{ type: 'text', text: '收到，我来汇总。' }], null); await wait(back.late); await say([{ type: 'text', text: back.text }]); await replay(t.id); }
          else {
            await replay(t.id);
            if (back.endsMid) { seen.add(back.endsMid); await wait(60); await frame({ type: 'system', subtype: 'task_updated', session_id: sessionId, task_id: back.endsMid, patch: { status: 'completed' } }); await wait(60); }
            await say([{ type: 'text', text: back.text }]);
          }
          if (back.endsMid) {
            await result({ origin: { kind: 'task-notification' }, result: back.text }); await wait(120);
            await replay(back.endsMid); await say([{ type: 'text', text: back.midText }]);
            await result({ origin: { kind: 'task-notification' }, result: back.midText });
            continue;
          }
          await result({ origin: { kind: 'task-notification' }, result: back.text, ...(back.failed ? { subtype: 'error_during_execution', is_error: true } : {}) });
        }
      }, 20);
      return;
    }
    if (mode === 'background' || mode === 'interleaved') {
      await frame({ type: 'system', subtype: 'task_started', session_id: sessionId, task_id: 'background-agent', task_type: 'local_agent' });
      if (mode === 'background') await complete();
      else await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, message: { id: randomUUID(),
        role: 'assistant', content: [{ type: 'text', text: '用户回合尚在处理' }] } });
      await frame({ type: 'user', uuid: randomUUID(), session_id: sessionId, origin: { kind: 'task-notification' },
        message: { role: 'user', content: 'controlled task notification' } });
      if (mode === 'interleaved') await complete();
      await frame({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, message: { id: randomUUID(),
        role: 'assistant', content: [{ type: 'text', text: '后台任务独立回答 🧩' }] } });
      await result({ origin: { kind: 'task-notification' }, result: '后台任务独立回答 🧩' });
      await frame({ type: 'system', subtype: 'task_notification', session_id: sessionId, task_id: 'background-agent', status: 'completed' });
      return;
    }
    if (mode === 'approval' || mode === 'question') {
      await frame({ type: 'control_request', request_id: 'permission-1', request: {
        subtype: 'can_use_tool', tool_name: mode === 'question' ? 'AskUserQuestion' : 'Bash',
        tool_use_id: 'tool-1', input: mode === 'question'
          ? { questions: [{ question: '继续哪项？', options: [{ label: '甲' }, { label: '乙' }] }] }
          : { command: 'echo hello' },
      } });
      return;
    }
    if (mode === 'foreign-result') { await result({ session_id: 'foreign' }); return; }
    if (mode === 'background-result') {
      await result({ origin: { kind: 'task-notification' } });
      return;
    }
    if (mode === 'error-result') { await result({ is_error: true, result: 'API Error: fixture' }); return; }
    if (mode === 'empty-result') { await result({ result: '' }); return; }
    await complete();
  } else if (m.type === 'control_response') {
    await frame({ type: 'system', subtype: 'fixture_response', session_id: sessionId, reply: m });
    await complete();
  }
});
rl.on('close', () => { output.then(() => process.exit(0)); });
