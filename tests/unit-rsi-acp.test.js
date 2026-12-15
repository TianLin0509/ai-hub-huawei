'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KEEP, SLACK } = require('../core/native-history-cap');
const { AcpSession, readStoredAcpTranscript, readStoredAcpSubmission, acpTurnUsage } = require('../core/acp-session');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-acp-page-'));
  t.after(() => {
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  });
  return dir;
}
const count = KEEP + SLACK + 4;
function turn(i) {
  return { id:'t'+i, status:'completed', model:'m', hubStartedAt:1000+i, hubCompletedAt:1100+i,
    contextUsage:{ used:i+42, size:40000 }, items:[
      { id:'u'+i, type:'userMessage', clientId:'c'+i, content:[{type:'text',text:'question '+i}] },
      { id:'x'+i, type:'acpTool', title:'result', kind:'read', status:'completed', result:'output '+i },
      { id:'a'+i, type:'agentMessage', text:'answer '+i }
    ] };
}
function history(t, kind = 'opencode') {
  const storeDir = temp(t);
  const cfg = { id:'hub', kind, cwd:storeDir, storeDir, profileId:kind };
  const seed = new AcpSession(cfg);
  seed.threadId = 'thread';
  for (let i = 0; i < count; i++) seed.history.set('t'+i, turn(i));
  seed.history.get('t1').status = 'inProgress';
  seed.history.get('t3').items[0].externalPrompt = true;
  seed.persist();
  seed.kill();
  const live = new AcpSession(cfg);
  live.loadHistory({recent:true});
  live.threadId = live.saved.sessionId;
  return { cfg, live };
}
test('stored ACP cards match full projection in both directions, including explicit turn, metadata and tools', t => {
  const { cfg, live } = history(t);
  try {
    assert.equal(live.history.size, KEEP);
    assert.equal(live.history.get('t1').status, 'inProgress');
    for (const opts of [{limit:0}, {limit:1}, {limit:4,toolPreviews:true}, {limit:5,fromTail:false}, {limit:count+1}, {latestTurn:true}, {turnId:'t0'}, {turnId:'t2',limit:1}, {turnId:'missing'}, {}]) {
      const got = readStoredAcpTranscript(cfg, opts);
      assert.deepEqual(got, live.readTranscript(opts), JSON.stringify(opts));
    }
    assert.equal(readStoredAcpTranscript({...cfg,profileId:'elsewhere'}, {limit:1}), null);
    assert.throws(() => readStoredAcpTranscript({...cfg,cwd:path.join(cfg.cwd,'other'),throwOnError:true}, {limit:1}), /配置域/);
  } finally { live.kill(); }
});
test('single old turn reads leave the active writer intact and avoid full history recovery', async t => {
  const { cfg, live } = history(t, 'hermes');
  try {
    const store = live.historyStore();
    const n = store.items.size;
    assert.equal(store.turns.size, count);
    const full = live.fullHistory.bind(live);
    live.fullHistory = () => { throw new Error('unexpected full history scan'); };
    assert.equal(live.submissionTurnId('c'+(count-1)), 't'+(count-1));
    assert.equal((await live.readOutcome('t0')).answerText, 'answer 0');
    assert.equal(await live.readOutcome('missing'), null);
    assert.ok(live.readTranscript({turnId:'t2'}).length);
    assert.equal(live.readTranscript({fromTail:false,limit:4}).length, 4);
    assert.equal(live.readToolResult({threadId:'thread',turnId:'t0',itemId:'x0'}), 'output 0');
    assert.throws(() => live.readToolResult({threadId:'another',turnId:'t0',itemId:'x0'}), /不属于/);
    assert.equal(store.items.size, n);
    live.history.set('t'+count, turn(count));
    live.persist({onlyTurn:'t'+count});
    assert.equal(store.turns.get('t'+count).ordinal, count);
    assert.equal(full().length, count+1);
    assert.equal((await readStoredAcpSubmission(cfg,'c0')).turnId, 't0');
    assert.equal((await readStoredAcpSubmission(cfg,'c3')).turnId, undefined);
    assert.equal(await readStoredAcpSubmission({...cfg,sessionId:'wrong'},'c0'), null);
  } finally { live.kill(); }
});
test('archived submission lookup preserves last match, ignores tools and external prompts, and withdraws only the missing queued id', async t => {
  const { cfg, live } = history(t, 'pi');
  const id = 'repeated "id"';
  try {
    for (const [n, external] of [[count,false], [count+1,false], [count+2,true]]) {
      const item = turn(n);
      Object.assign(item.items[0], {clientId:id,externalPrompt:external});
      item.items[1].clientId = id;
      live.history.set(item.id, item);
    }
    live.promptQueue.records = [{id:'pending',text:'hold',status:'held'}, {id:'other',text:'hold',status:'held'}];
    live.persist();
  } finally { live.kill(); }
  const req = {...cfg,sessionId:'thread',withdrawHeld:true};
  assert.equal((await readStoredAcpSubmission(req,id)).turnId, 't'+(count+1));
  assert.deepEqual(await readStoredAcpSubmission(req,'pending'), {held:true});
  assert.deepEqual(await readStoredAcpSubmission(req,'pending'), {held:false});
  const again = new AcpSession(cfg);
  try {
    again.loadHistory();
    assert.deepEqual(again.promptQueue.records.map(record => record.id), ['other']);
    assert.equal(again.fullHistory().length, count+3);
    assert.equal(again.historyStore().turns.get('t'+(count+2)).ordinal, count+2);
  } finally { again.kill(); }
});
test('Qwen usage retains escaped ids and ignores unrelated, non-main and out-of-window rows', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi-qwen-'));
  const dir = path.join(home,'.qwen','usage'), file = path.join(dir,'token-usage-2026-11.jsonl');
  fs.mkdirSync(dir,{recursive:true});
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(dir); fs.rmdirSync(path.dirname(dir)); fs.rmdirSync(home); });
  const at = new Date(2026,10,4,12).getTime();
  const line = (id,extra={}) => JSON.stringify({sessionId:id,source:'main',timestamp:new Date(at).toISOString(),inputTokens:10,outputTokens:5,apiDurationMs:20,...extra});
  const escaped = line('sid1').replace('sid1','sid\\u0031');
  fs.writeFileSync(file,['bad',line('else'),line('sid1',{source:'other'}),line('sid1'),escaped,line('sid1',{timestamp:new Date(at-1).toISOString()})].join('\n'));
  assert.deepEqual(acpTurnUsage({kind:'qwen',home},'sid1',null,at,at+100),{
    hubUsage:{input_tokens:20,output_tokens:10},hubGeneration:{outputTokens:10,activeMs:40,calls:2,method:'api-duration'}
  });
});
