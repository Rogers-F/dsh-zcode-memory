import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile, mkdtemp, mkdir, realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { watch } from 'node:fs';
import {createHarness, isAgentLoopRequest, createUserMessage, installed, pluginEntry} from './runtime.mjs';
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


// Run the real shipped dsh entry in two isolated OS processes. The only
// test-specific layer adds a scripted model and the opt-in fixture module;
// do not replace the SDK/one-shot runner, native tool executor or policies.
test('independent compatibility CLI uses the real SDK, waits for a local memory file and rejects disabled memory', {timeout:40000}, async()=>{
  const root=await mkdtemp(path.join(process.env.DSH_INTEGRATION_TEMP,'bench-cli-'));
  const cwd=path.join(root,'empty'),home=path.join(root,'home'),temp=path.join(root,'temp');
  for(const dir of [cwd,home,temp])await mkdir(dir);
  const model=path.join(root,'model.mjs');
  const llmUrl=pathToFileURL(path.join(installed,'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href;
  // Per-process test fixture only: the raw candidate is not an installed SDK
  // bundle, so resolve its declared DSH peers against the real ASAR once.
  const fixtureEntry=path.join(root,'memory-fixture.mjs');
  await writeFile(fixtureEntry,`import {registerHooks,createRequire} from 'node:module';import {pathToFileURL} from 'node:url';
const anchor=createRequire(${JSON.stringify(path.join(installed,'package.json'))});let resolving=false;
registerHooks({resolve(spec,context,next){if(!resolving&&spec.startsWith('@deepseek-ai/')&&context.parentURL?.startsWith(${JSON.stringify(new URL('.',pluginEntry).href)})){resolving=true;try{return {url:pathToFileURL(anchor.resolve(spec)).href,shortCircuit:true};}finally{resolving=false;}}return next(spec,context);}});
export const {apply,Config,name,inject,getController}=await import(${JSON.stringify(pluginEntry)});`);
  const enteredFile=path.join(root,'interrupt-entered');
  await writeFile(model, `import {LlmAdapter,isAgentLoopRequest} from ${JSON.stringify(llmUrl)};import {writeFile} from 'node:fs/promises';
export const name='bench-fixture-model'; export const inject=['llm'];
export function apply(ctx){ let writes=0;ctx.llm.registerAdapter(['bench-fixture'],new class extends LlmAdapter {
async *stream(r){if(!isAgentLoopRequest(r)&&r.messages.flatMap(m=>m.content??[]).some(b=>b.text==='Hold this synthetic extraction.')){await writeFile(${JSON.stringify(enteredFile)},String(process.pid));if(!r.signal.aborted)await new Promise(ok=>r.signal.addEventListener('abort',ok,{once:true}));yield {type:'finish',reason:{kind:'aborted'}};return;}if(!isAgentLoopRequest(r)&&++writes===1){
const m=r.messages.flatMap(m=>m.content??[]).map(b=>b.text??'').join(' ').match(/persistent file-based memory at .([^\\x60]+)\\x60/);
if(!m)throw Error('expected memory path');
yield {type:'tool-call-delta',index:0,id:'write-cli-proof',name:'write',argumentsDelta:JSON.stringify({file_path:m[1]+'/cli-proof.md',content:'Synthetic SDK receipt.'})};
yield {type:'finish',reason:{kind:'tool-calls'}};
}else{yield {type:'text-delta',index:0,text:isAgentLoopRequest(r)?'Synthetic foreground answer.':'Done.'};yield {type:'finish',reason:{kind:'stop'}};}}
});}`);
  // Private test HOME; load the model fixture for both profiles while keeping
  // the executable's production grammar and arguments completely unchanged.
  const dshHome=path.join(home,'.dsh');await mkdir(dshHome);
  const layer=path.join(dshHome,'cordis.patch.yml');
  const json=JSON.stringify;
  const configure=(enabled,ptc=false)=>writeFile(layer,`- id: agent-default-model
  config: {provider: bench-fixture, model: scripted}
- insert:
    - id: bench-fixture-model
      name: ${json(model)}
    - id: zcode-memory
      name: ${json(fixtureEntry)}
      config: {enabled: ${enabled}}
${ptc?"- id: tool-executor-native\n  disabled: true\n- id: tool-executor-ptc\n  disabled: false\n":""}`);
  const bin=path.join(path.dirname(path.dirname(fileURLToPath(pluginEntry))),'bin','dsh-zcode-memory.mjs');
  const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,TMPDIR:temp,DSH_HOME:path.join(home,'.dsh'),DSH_AGENTS_HOME:path.join(home,'.agents'),DSH_TELEMETRY_DISABLED:'1',DSH_NODE_EXECUTABLE:process.execPath,DSH_INSTALL_DIR:path.join(installed,'node_modules','@deepseek-ai','dsh'),ELECTRON_RUN_AS_NODE:'1'};
  const exec=promisify(execFile);
  const run=(bench,task='Remember this synthetic SDK convention.')=>exec(process.execPath,[bin,'--prompt',task,...(bench?['--memory-bench','--json']:[])],{cwd,env,timeout:16000,maxBuffer:1024*1024});
  await configure(true);
  const {resolveProjectMemoryRoot}=await import(new URL('./storage.js',pluginEntry));const library=resolveProjectMemoryRoot({storageRoot:path.join(env.DSH_HOME,'zcode-memory'),workspacePath:await realpath(cwd)});
  const ordinary=await run(false);assert.equal(ordinary.stdout.trim(),'Synthetic foreground answer.');
  await assert.rejects(readFile(path.join(library,'cli-proof.md')),{code:'ENOENT'});
  const success=await run(true);const parsed=JSON.parse(success.stdout);
  assert.equal(parsed.reason,'completed');assert.equal(parsed.extraction,'settled');assert.equal(parsed.response,'Synthetic foreground answer.');
  assert.match(parsed.sessionId,/^session-memory-bench-/);
  assert.equal(await readFile(path.join(library,'cli-proof.md'),'utf8'),'Synthetic SDK receipt.');
  await configure(false);await assert.rejects(run(true),e=>e.code===1 && /没有启用|未启用|disabled/u.test(e.stderr));
  await configure(true,true);await assert.rejects(run(true),e=>e.code===1 && JSON.parse(e.stdout).extraction==='unsupported-tool-surface');
  // No timer race: the fixture reports the *child* pid only after the real
  // extraction has entered and is awaiting abort. SIGINT only the wrapper.
  await configure(true);const ready=Promise.withResolvers();
  const watcher=watch(root,(kind,n)=>{if(String(n)===path.basename(enteredFile))ready.resolve();});
  const pending=run(true,'Hold this synthetic extraction.');pending.catch(()=>{});
  let timer;
  try{
    await Promise.race([ready.promise,pending.then(()=>{throw Error('unexpected early completion');}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture did not reach extraction')),10000);})]);
    pending.child.kill('SIGINT');await assert.rejects(pending,e=>e.code===130);
    const pid=Number(await readFile(enteredFile,'utf8'));assert.ok(Number.isSafeInteger(pid)&&pid>0);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  }finally{watcher.close();clearTimeout(timer);if(pending.child.exitCode===null && pending.child.signalCode===null)pending.child.kill('SIGTERM');await pending.catch(()=>{});}
});
