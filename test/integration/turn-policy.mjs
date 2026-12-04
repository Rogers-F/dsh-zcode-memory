import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import {createHarness, isAgentLoopRequest, createUserMessage} from './runtime.mjs';
const { CommandRuntime }=await import('@deepseek-ai/dsh-commands');
const {provideCmdline}=await import('@deepseek-ai/dsh-cmdline');
const headlessStartup=await import('@deepseek-ai/dsh-headless/startup');
const text=(m)=>m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
const background=h=>h.model.requests.filter(r=>!isAgentLoopRequest(r));
const invoke=(h,a,line)=>h.ctx.commands.execute(a,line,[],new AbortController().signal);

test('real commands: skip suppresses only automatic extraction, not foreground writes; ordinary text cannot set skip',async()=>{
  const h=await createHarness();
  try {
    await h.ctx.plugin(CommandRuntime,{}).await();
    const {controller}=await h.memory({enabled:true});
    const a=await h.agent(), root=controller.inspect(a.id).rootDir;
    const initial=await invoke(h,a,'/memory-status');assert.match(initial.result.text,/已启用.*0 个事实文件（无索引）/);
    let foreground=0;
    h.model.respond=r=>isAgentLoopRequest(r)&&++foreground===1?{calls:[{id:'explicit-write',name:'write',arguments:{file_path:path.join(root,'explicit.md'),content:'Foreground memory remains enabled.'}}]}:{text:'ok'};
    const receipt=await invoke(h,a,'/memory-skip Please write this preference explicitly.');
    await a.whenIdle(); await controller.drainSession(a);
    assert.equal(receipt.result.kind,'success'); assert.equal(background(h).length,0);
    assert.equal(await readFile(path.join(root,'explicit.md'),'utf8'),'Foreground memory remains enabled.');
    await a.whenIdle();assert.match((await invoke(h,a,'/memory-status')).result.text,/1 个事实文件（无索引）/);
    const visible=h.model.requests[0].messages.filter(m=>m.role==='user').map(text);
    assert.ok(visible.includes('Please write this preference explicitly.')); assert.ok(!visible.some(s=>s.includes('/memory-skip')));
    h.model.respond=()=>({text:'ok'});
    // A skip does not move the scheduler cursor. On the first *ordinary* turn,
    // the earlier explicit foreground Write can make the bounded window a no-op.
    await h.turn(a,'Exercise normal post-write eligibility.'); await controller.drainSession(a);
    assert.ok(controller.inspect(a.id).cursor, 'normal scheduling has resumed');
    await h.turn(a,'The words /memory-skip and memoryExtraction skip are just plain text.'); await controller.drainSession(a);
    assert.equal(background(h).length,1,'host policy requires trusted submission, not a string');
  } finally {await h.close();}
});

test('actual headless startup grammar: ordinary prompt reads existing memory without extraction, explicit plugin bench waits for its file',async()=>{
  const h=await createHarness();
  const release=Promise.withResolvers(), entered=Promise.withResolvers();
  try {
    await h.ctx.plugin({name:'memory-test-argv',apply(c){provideCmdline(c,{args:['A normal task'],exit:code=>assert.fail('unexpected '+code)});}},{}).await();
    await h.ctx.plugin(headlessStartup,{}).await();
    assert.equal(h.ctx.get('headlessStartup').task,'A normal task');
    const {controller}=await h.memory({enabled:true});
    const seed=await h.agent(), dir=controller.inspect(seed.id).rootDir;
    await writeFile(path.join(dir,'MEMORY.md'),'- [Seed pointer](seed.md)');
    const a=await h.agent();
    await h.turn(a,'This plain native headless task uses the frozen index.');await controller.drainSession(a);
    assert.equal(background(h).length,0);
    assert.ok(h.model.requests.at(-1).messages.some(m=>m.source?.kind==='zcode-memory-index'&&text(m).includes('Seed pointer')));
    let count=0;h.model.respond=async r=>{if(isAgentLoopRequest(r))return {text:'foreground complete'};
      if(++count===1){entered.resolve();await release.promise;return {calls:[{id:'bench-write',name:'write',arguments:{file_path:path.join(dir,'bench.md'),content:'Fake headless benchmark observation.'}}]};}
      return {text:'saved'};};
    let settled=false;
    const bench=controller.runMemoryPrompt(a,'Benchmark this synthetic durable preference.',{mode:'bench'}).then(x=>{settled=true;return x;});
    await entered.promise; await a.whenIdle(); assert.equal(settled,false);
    release.resolve();const result=await bench;
    assert.equal(result.reason,'completed');assert.equal(result.extraction,'settled');assert.equal(count,2);
    assert.equal(await readFile(path.join(dir,'bench.md'),'utf8'),'Fake headless benchmark observation.');
    await h.turn(a,'Return to ordinary headless behavior.');await controller.drainSession(a);
    assert.equal(background(h).length,2);
  } finally {release.resolve();await h.close();}
});

test('real inbox refuses busy/queued/maintenance calls; normal followup queued behind accepted skip is not suppressed',async()=>{
  const h=await createHarness(),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  try {
    const {controller}=await h.memory({enabled:true});const a=await h.agent();
    a.inbox.append('next-turn',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'pending user message'}]}));
    await assert.rejects(controller.runMemoryPrompt(a,'Do not enqueue',{}),{code:'MEMORY_BUSY'});a.inbox.clear();
    const reserved=Promise.withResolvers();const maintenance=a.runMaintenance(()=>reserved.promise);
    try{await assert.rejects(controller.runMemoryPrompt(a,'Do not latch behind maintenance'),/active work/);}finally{reserved.resolve();await maintenance;}
    let calls=0;h.model.respond=async r=>{if(isAgentLoopRequest(r)&&++calls===1){entered.resolve();await gate.promise;}return {text:'ok'};};
    const receipt=controller.runMemoryPrompt(a,'First skip this extraction.');await entered.promise;
    await assert.rejects(controller.runMemoryPrompt(a,'Must not bind to the following turn'),{code:'MEMORY_BUSY'});
    a.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'A later ordinary preference should be evaluated.'}]}));
    gate.resolve(); assert.equal((await receipt).extraction,'skipped');await a.whenIdle();await controller.drainSession(a);
    assert.equal(background(h).length,1);assert.equal(a.session.log.filter(e=>e.type==='turn/end').length,2);
  } finally{gate.resolve();await h.close();}
});

test('after selection switches, extraction stays on the originating request header route',async()=>{
  const h=await createHarness();
  try {
    const replacement=new h.model.constructor();
    h.ctx.llm.registerAdapter(['next-memory-route'],replacement);
    const {controller}=await h.memory({enabled:true});const a=await h.agent();
    h.model.respond=r=>{
      if(isAgentLoopRequest(r))a.model.select({provider:'next-memory-route',model:'next-generation'});
      return {text:'first model route'};
    };
    await h.turn(a,'Please remember this synthetic model preference.'); await controller.drainSession(a);
    assert.equal(background(h).length,1);assert.equal(background(h)[0].provider,'memory-integration');
    assert.equal(replacement.requests.length,0);
    await h.turn(a,'A different subsequent preference.'); await controller.drainSession(a);
    assert.ok(replacement.requests.some(r=>isAgentLoopRequest(r)));
    assert.ok(replacement.requests.some(r=>!isAgentLoopRequest(r)));
  }finally{await h.close();}
});

test('real commands report refused disabled bench and do not equate background failure with a successful primary turn',async()=>{
  const h=await createHarness();
  try{
    await h.ctx.plugin(CommandRuntime,{}).await();const {controller,unload}=await h.memory({enabled:false});
    const old=await h.agent();assert.match((await invoke(h,old,'/memory-status')).result.text,/未启用/);
    assert.equal((await invoke(h,old,'/memory-bench Save durable details.')).result.kind,'error');assert.equal(h.model.requests.length,0);
    await unload();const {controller:active}=await h.memory({enabled:true});const a=await h.agent();
    h.model.respond=r=>isAgentLoopRequest(r)?{text:'ok'}:{error:'Controlled extraction error'};
    const response=await invoke(h,a,'/memory-bench This task succeeds but extraction fails.');
    assert.equal(response.result.kind,'error');assert.match(response.result.text,/completed.*unconfirmed/);
    await a.whenIdle();assert.equal(active.inspect(a.id).cursor,undefined);
  }finally{await h.close();}
});
