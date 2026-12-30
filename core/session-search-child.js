'use strict';

// 主进程把「Hub 工作文件根目录」经环境变量带过来，产物识别与敏感路径过滤和主进程一致。
require('./work-file-root').adoptFromEnv();
const { SessionSearchEngine } = require('./session-search-engine.js');

let engine = null;
let closing = false;
let activeRefreshes = 0;
let compactionPromise = null;

function withRuntime(status) {
  const memory = process.memoryUsage();
  return {
    ...(status || {}),
    runtime: {
      pid: process.pid,
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      external: memory.external,
      busy: activeRefreshes > 0,
    },
  };
}

function send(message) {
  try { if (process.connected) process.send(message); } catch {}
}

function fatal(error) {
  send({ type: 'fatal', error: error && error.message ? error.message : String(error) });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
}

async function handle(message = {}) {
  if (message.type === 'init') {
    if (engine) return withRuntime(engine.status());
    engine = new SessionSearchEngine(message.options || {}, status => send({ type: 'status', status: withRuntime(status) }));
    // search() can schedule a refresh after its response has already returned.
    // In particular a silent rescan has refreshing=false: report actual writer
    // activity as well so the parent cannot retire a still-running writer.
    const refresh = engine.refresh.bind(engine);
    engine.refresh = async (...args) => {
      if (compactionPromise) return { ...engine.status(), phase: 'waiting_writer' };
      activeRefreshes += 1;
      send({ type: 'status', status: withRuntime(engine.status()) });
      try { return await refresh(...args); }
      finally {
        activeRefreshes -= 1;
        send({ type: 'status', status: withRuntime(engine.status()) });
      }
    };
    send({ type: 'status', status: withRuntime(engine.status()) });
    return withRuntime(engine.status());
  }
  if (message.type === 'close') {
    closing = true;
    await compactionPromise;
    if (engine) await engine.close();
    engine = null;
    return { closed: true };
  }
  if (!engine) throw new Error('session search child is not initialized');
  if (message.type === 'compact') {
    if (compactionPromise || activeRefreshes || engine.refreshPromise) return { skipped: 'writer_active' };
    activeRefreshes += 1;
    send({ type: 'status', status: withRuntime(engine.status()) });
    compactionPromise = require('./session-search-compaction').runCompaction(engine.options.databasePath);
    try { return await compactionPromise; }
    finally {
      compactionPromise = null;
      activeRefreshes -= 1;
      engine.index.statsCache = null;
      send({ type: 'status', status: withRuntime(engine.status()) });
    }
  }
  if (message.type === 'status') return withRuntime(engine.status());
  if (message.type === 'refresh') return engine.refresh(message.snapshot || {}, { force: message.force === true, immediate: message.immediate === true });
  if (message.type === 'search') return engine.search(message.request || {}, message.snapshot ?? null);
  if (message.type === 'preview') return engine.preview(message.request || {});
  if (message.type === 'transcript') return engine.transcriptFor(message.request || {});
  // 年度来信（2026-12-24）：本人这一年对 Agent 说过的话，按月抽样。
  if (message.type === 'year-notes') return require('./session-search-year-notes').yearNotes(engine.index.db, message.request || {});
  // 文件库（2026-12-11）：和会话搜索同一个进程、同一个库。
  if (message.type === 'filelib') return engine.filelib(String(message.op || ''), message.request || {}, message.snapshot ?? null);
  throw new Error(`Unknown session-search child message: ${message.type}`);
}

process.on('message', message => {
  Promise.resolve(handle(message))
    .then(result => {
      send({ id: message && message.id, result });
      if (message && message.type === 'close') {
        try { process.disconnect(); } catch {}
        setImmediate(() => process.exit(0));
      }
    })
    .catch(error => {
      if (message && message.type === 'init') fatal(error);
      else send({ id: message && message.id, error: error && error.message ? error.message : String(error) });
    });
});

process.on('disconnect', () => {
  if (closing) return;
  try { if (engine) engine.close(); } catch {}
  process.exit(0);
});
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
