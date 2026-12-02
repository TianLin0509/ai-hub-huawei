'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const screen=require('../core/channel/screen');

function fakePty(cols=80,rows=24){
  const events=new EventEmitter();
  return {cols,rows,onData(fn){events.on('data',fn);return{dispose:()=>events.off('data',fn)};},
    onExit(fn){events.on('exit',fn);return{dispose:()=>events.off('exit',fn)};},
    data:text=>events.emit('data',text),exit:()=>events.emit('exit'),listeners:()=>events.listenerCount('data')};
}

test('ANSI redraw erases startup/lock history and only the current visible screen is read',async t=>{
  const handle=fakePty();t.after(()=>screen.disposePty(handle));screen.trackPty(handle);
  handle.data('Resuming session\r\n🔒 conversation is open in another app');await screen.flush(handle);
  assert.match(screen.readSession({pty:handle}),/Resuming session/);
  handle.data('\x1b[2J\x1b[H› Ask Codex\r\n? for shortcuts');await screen.flush(handle);
  assert.equal(screen.readSession({pty:handle,ringBuffer:'Resuming session'}),'› Ask Codex\n? for shortcuts');
});

test('each spawned handle starts empty and has a fresh retry budget',async t=>{
  const old=fakePty(),next=fakePty();t.after(()=>{screen.disposePty(old);screen.disposePty(next);});
  screen.trackPty(old);old.data('context left');await screen.flush(old);
  for(let i=0;i<3;i++)assert.equal(screen.consumeRetry(old,'r'),true);
  assert.equal(screen.consumeRetry(old,'r'),false);
  screen.trackPty(next);assert.equal(screen.readSession({pty:next,ringBuffer:'context left'}),'');
  assert.equal(screen.retryCount(next),0);assert.equal(screen.consumeRetry(next,'r'),true);
  assert.equal(screen.trackPty(old).retryCount(),3,'reading/tracking same handle never clears retries');
});

test('alternate-screen redraw and restoration follow terminal semantics',async t=>{
  const handle=fakePty();t.after(()=>screen.disposePty(handle));screen.trackPty(handle);
  handle.data('base prompt\x1b[?1049h\x1b[2J\x1b[Hlive terminal');await screen.flush(handle);
  assert.equal(screen.readPty(handle),'live terminal');
  handle.data('\x1b[?1049l');await screen.flush(handle);assert.equal(screen.readPty(handle),'base prompt');
});

test('wrap, CR erasure, split ANSI sequences and real dimensions are respected',async t=>{
  const handle=fakePty(8,4);t.after(()=>screen.disposePty(handle));screen.trackPty(handle);
  handle.data('1234567890\r\nResuming\r\x1b[');handle.data('2Kready');await screen.flush(handle);
  assert.equal(screen.readPty(handle),'12345678\n90\nready');
  handle.cols=20;handle.rows=5;handle.data('\x1b[2J\x1b[H中文abcd中文');await screen.flush(handle);
  assert.equal(screen.readPty(handle),'中文abcd中文');
});

test('blocker text above the last lines cannot trigger a startup response',async t=>{
  const handle=fakePty(100,30);t.after(()=>screen.disposePty(handle));screen.trackPty(handle);
  handle.data('Trust this folder?\r\n'+Array(14).fill('normal output').join('\r\n')+'\r\nready');await screen.flush(handle);
  assert.doesNotMatch(screen.readSession({pty:handle}),/Trust/);
  handle.data('\r\nDo you trust this folder?\r\nYes, proceed');await screen.flush(handle);
  assert.match(screen.readSession({pty:handle}),/Do you trust this folder/);
});

test('attached TUI is independent of structured output; late old data never contaminates it',async t=>{
  const old=fakePty(),attached=fakePty();t.after(()=>{screen.disposePty(old);screen.disposePty(attached);});
  screen.trackPty(old);screen.trackPty(attached);
  old.data('old lock');attached.data('TUI prompt');await Promise.all([screen.flush(old),screen.flush(attached)]);
  const session={pty:old,attachedPty:attached};assert.equal(screen.readSession(session),'TUI prompt');
  old.data('\r\nold Resuming session');await screen.flush(old);assert.equal(screen.readSession(session),'TUI prompt');
  attached.exit();assert.equal(screen.readSession(session),'');assert.equal(attached.listeners(),0);
});

test('an untracked process and historical buffer never establish readiness',()=>{
  assert.equal(screen.readSession({pty:fakePty(),ringBuffer:'? for shortcuts'}),'');
  assert.equal(screen.readSession(null),'');
});
