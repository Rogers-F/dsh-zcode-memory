import test from 'node:test';
import assert from 'node:assert/strict';
import { installTurnPolicy } from '../src/dsh/turn-policy.js';

// The adapter decides from trusted admission identity, not text, the next
// guessed number or a global boolean. Actual Cordis events are tested separately.
function harness() {
  const listeners = new Map(); let dispose;
  const ctx = {on(k,cb) { listeners.set(k,cb); }, inject() {}, effect(f) { dispose=f(); }, get() {} };
  const session={deriveMessages:()=>[{id:'answer',role:'assistant'}]}; let submitted, cursor='answer';
  const agent={session, status:'idle', inbox:{nextTurn:[],nextStep:[]}, async runMaintenance(f){return f();},followup(m){submitted=m;} };
  const life=new AbortController(); const state={agent,enabled:true,extractionEnabled:true,lifecycle:life, engine:{async drain(){},getCursor:()=>cursor}};
  const p=installTurnPolicy(ctx,{getState:x=>x===agent?state:undefined,createUserMessage:m=>({...m,id:'issued-id'})});
  return {p,agent,state,dispose,get message(){return submitted;},fire(k,...args){listeners.get(k)(...args);},setCursor(v){cursor=v;}};
}

test('only a claimed submission id binds skip to one exact turn of one live agent',async()=>{
  const h=harness(), run=h.p.runMemoryPrompt(h.agent,'do not rewrite me');
  assert.equal(h.message.source.kind,'user');
  h.fire('agent/inbox/claimed',{agent:h.agent,message:{id:'wrong'},turn:6});
  assert.equal(h.p.shouldSkip(h.agent,6),false);
  h.fire('agent/inbox/claimed',{agent:h.agent,message:h.message,turn:7});
  h.fire('session/event',h.agent.session,{type:'user/message',data:h.message});
  assert.equal(h.p.shouldSkip(h.agent,7),true);
  assert.equal(h.p.shouldSkip({...h.agent,session:{}},7),false);
  h.fire('session/event',h.agent.session,{type:'turn/end',data:{turn:7,reason:{kind:'completed'}}});
  assert.equal(h.p.shouldSkip(h.agent,7),true,'all synchronous end listeners can still see the flag');
  assert.deepEqual(await run,{messageId:'issued-id',turn:7,reason:'completed',admitted:true,extraction:'skipped'});
  assert.equal(h.p.shouldSkip(h.agent,8),false);
  h.dispose();
});

test('removed or replaced input releases its ticket; a later admission cannot inherit skip',async()=>{
  const h=harness(), run=h.p.runMemoryPrompt(h.agent,'queue item');
  h.fire('agent/inbox/discarded',{agent:h.agent,message:h.message});
  await assert.rejects(run,{code:'MEMORY_PROMPT_DISCARDED'});
  h.fire('agent/inbox/claimed',{agent:h.agent,message:{id:'replacement'},turn:7});
  assert.equal(h.p.shouldSkip(h.agent,7),false);
  h.dispose();
});

test('when the command caller cancels after dispatch it stops waiting, not protecting the admitted turn',async()=>{
  const h=harness(), abort=new AbortController(), run=h.p.runMemoryPrompt(h.agent,'skip attached',{signal:abort.signal});
  h.fire('agent/inbox/claimed',{agent:h.agent,message:h.message,turn:1});
  abort.abort(); await assert.rejects(run,{name:'AbortError'});
  assert.equal(h.p.shouldSkip(h.agent,1),true);
  h.fire('session/event',h.agent.session,{type:'turn/end',data:{turn:1,reason:{kind:'error'}}});
  await Promise.resolve(); assert.equal(h.p.shouldSkip(h.agent,1),false);
  h.dispose();
});

test('an idle driver without a committed end or its original pending input fails rather than hanging', async()=>{
  const h=harness();assert.equal(h.p.shouldSkip(h.agent,undefined),false);
  const run=h.p.runMemoryPrompt(h.agent,'synthetic input');
  h.fire('agent/status',{agent:h.agent,status:'idle'});
  await assert.rejects(run,{code:'MEMORY_TURN_UNSETTLED'});
  h.dispose();
});

test('bench does not report a stale or superseded cursor as evaluated, and blocked admission spends no memory work',async()=>{
  const h=harness();h.setCursor('unrelated');
  const run=h.p.runMemoryPrompt(h.agent,'test bench',{mode:'bench'});
  h.fire('agent/inbox/claimed',{agent:h.agent,message:h.message,turn:3});
  h.fire('session/event',h.agent.session,{type:'user/message',data:h.message});
  h.fire('session/event',h.agent.session,{type:'turn/end',data:{turn:3,reason:{kind:'completed'}}});
  assert.equal((await run).extraction,'unconfirmed');
  const refused=h.p.runMemoryPrompt(h.agent,'blocked bench',{mode:'bench'});
  h.fire('agent/inbox/claimed',{agent:h.agent,message:h.message,turn:4});
  h.fire('session/event',h.agent.session,{type:'turn/end',data:{turn:4,reason:{kind:'blocked'}}});
  assert.equal((await refused).extraction,'not-scheduled');
  h.dispose();
});
