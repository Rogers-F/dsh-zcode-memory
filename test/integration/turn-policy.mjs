import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile, mkdtemp, mkdir, realpath, stat } from 'node:fs/promises';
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
export const name='bench-fixture-model'; export const inject=['llm','tools'];
export function apply(ctx){ctx.tools.guard(e=>e.parent&&e.name==='write'&&e.arguments?.file_path?.endsWith('/denied.md')?'Synthetic inner denial':undefined); let writes=0;ctx.llm.registerAdapter(['bench-fixture'],new class extends LlmAdapter {
async *stream(r){if(!isAgentLoopRequest(r)&&r.messages.flatMap(m=>m.content??[]).some(b=>b.text==='Hold this synthetic extraction.')){await writeFile(${JSON.stringify(enteredFile)},String(process.pid));if(!r.signal.aborted)await new Promise(ok=>r.signal.addEventListener('abort',ok,{once:true}));yield {type:'finish',reason:{kind:'aborted'}};return;}if(!isAgentLoopRequest(r)&&++writes===1){
const m=r.messages.flatMap(m=>m.content??[]).map(b=>b.text??'').join(' ').match(/persistent file-based memory at .([^\\x60]+)\\x60/);
if(!m)throw Error('expected memory path');
const ptcTask=r.messages.flatMap(m=>m.content??[]).map(b=>b.text).find(s=>s?.startsWith('PTC fixture:'));
if(ptcTask){
 if(r.tools?.some(t=>t.name==='run_code')||!r.tools?.some(t=>t.name==='write'))throw Error('unexpected extraction surface');
 const file=ptcTask.slice(12).trim()+'.md';
 yield {type:'tool-call-delta',index:0,id:'save-ptc-fact',name:'write',argumentsDelta:JSON.stringify({file_path:m[1]+'/'+file,content:'Synthetic stateless PTC note.'})};
 yield {type:'tool-call-delta',index:1,id:'index-ptc-fact',name:'write',argumentsDelta:JSON.stringify({file_path:m[1]+'/MEMORY.md',content:'- [PTC note]('+file+')'})};
}else yield {type:'tool-call-delta',index:0,id:'write-cli-proof',name:'write',argumentsDelta:JSON.stringify({file_path:m[1]+'/cli-proof.md',content:'Synthetic SDK receipt.'})};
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
${ptc?`- id: tool-executor-native\n  disabled: true\n- id: tool-executor-ptc\n  disabled: false\n- id: sandbox-policy\n  config: {mode: workspace-write, additionalWritableRoots: [${json(library)}]}\n`:''}`);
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
  await configure(true,true);
   const ptc=JSON.parse((await run(true,'PTC fixture: allowed')).stdout);
   assert.equal(ptc.extraction,'settled');assert.equal(await readFile(path.join(library,'allowed.md'),'utf8'),'Synthetic stateless PTC note.');
   assert.equal(await readFile(path.join(library,'MEMORY.md'),'utf8'),'- [PTC note](allowed.md)');
   await assert.rejects(run(true,'PTC fixture: denied'),e=>e.code===1 && JSON.parse(e.stdout).extraction==='unconfirmed');
   await assert.rejects(stat(path.join(library,'denied.md')),{code:'ENOENT'});
   assert.equal(await readFile(path.join(library,'MEMORY.md'),'utf8'),'- [PTC note](allowed.md)');
   await configure(false,true);await assert.rejects(run(true,'PTC fixture: disabled'),e=>e.code===1 && /没有启用|未启用|disabled/u.test(e.stderr));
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

// Real Agent-owned per-call PTC, not a native-executor fallback.
async function ptcHarness(mode='danger-full-access'){
  const h=await createHarness({sandboxMode:mode});
  try{
    for(const name of ['dsh-subprocess-local','dsh-sandbox-local','dsh-ptc-runtime-node']){
      const mod=await import('@deepseek-ai/'+name);
      await h.ctx.plugin(mod.default, name==='dsh-ptc-runtime-node'?{executionMode:'per-call'}:{}).await();
    }
    const {controller}=await h.memory({enabled:true});const a=await h.agent();
    await a.ctx.plugin(await import('@deepseek-ai/dsh-tool-executor-ptc'),{}).await();
    return {h,a,controller,root:controller.inspect(a.id).rootDir};
  }catch(error){await h.close();throw error;}
}
test('foreground PTC saves and denials skip extraction only for that memory window',async()=>{
  const {h,a,controller,root}=await ptcHarness();try{
    const denied=path.join(root,'not-saved.md');h.ctx.tools.guard(e=>e.name==='write'&&e.arguments?.file_path===denied?'Fixture declines this write':undefined);
    for(const [target,expected] of [[path.join(root,'saved.md'),0],[denied,0],[path.join(h.workspace,'regular.md'),1]]){
      let asked=false,background=0;
      h.model.respond=request=>{
        if(!isAgentLoopRequest(request)){background++;return {text:'Nothing to extract.'};}
        if(asked)return {text:'Finished.'};asked=true;
        const args={file_path:target,content:'Synthetic fixture note.'};return {calls:[{id:'foreground-'+path.basename(target),name:'run_code',arguments:{description:'Save one synthetic fixture',code:`await tools.write(${JSON.stringify(args)}); return 'finished';`}}]};
      };
      await h.turn(a,'Save one synthetic note.');await controller.drainSession(a);
      assert.equal(a.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');assert.equal(background,expected,target);assert.ok(controller.inspect(a.id).cursor);
      if(target===denied)await assert.rejects(stat(target),{code:'ENOENT'});else assert.equal(await readFile(target,'utf8'),'Synthetic fixture note.');
    }
  }finally{await h.close();}
});

test('real ordinary PTC extraction uses final read content for Edit in a later call; no foreground program is executed',async()=>{
  const {h,a,controller,root}=await ptcHarness();try{
    const f=path.join(root,'small.md');await writeFile(f,'First line\nPreserved tail');let turns=0,intents=0;const observed=[];
    h.ctx.on('fs/edit-intent',(target,e,next)=>{if(e?.parent&&target.displayPath===f)intents++;return next();});
    h.ctx.on('fs/observed',(target,result,e)=>{if(e?.parent&&target.displayPath===f&&result.kind==='present')observed.push(e.name);});
    const updated='以引号 \" / 模板 ` / ${示例} 作为普通文字';
    h.model.respond=r=>{
      if(isAgentLoopRequest(r)){assert.deepEqual(r.tools.map(t=>t.name),['run_code']);return {text:'That is useful.'};}
      assert.deepEqual(r.tools.map(t=>t.name).sort(),['edit','read','write']);
      if(++turns===1)return {calls:[{id:'read-1',name:'read',arguments:{file_path:f}}]};
      if(turns===2){assert.match(text(r.messages.findLast(m=>m.role==='tool')),/First line/);return {calls:[{id:'edit-1',name:'edit',arguments:{file_path:f,old_string:'First line',new_string:updated}}]};}
      return {text:'No other updates.'};
    };
    await h.turn(a,'Update this synthetic memory note.');await controller.drainSession(a);
    assert.equal(turns,3);assert.equal(intents,1);assert.deepEqual(observed,['read','edit']);
    assert.ok(controller.inspect(a.id).cursor);assert.equal(await readFile(f,'utf8'),updated+'\nPreserved tail');
    const log=a.session.log;assert.equal(log.filter(e=>e.type==='tool/call').length,0,'no model program or foreground write');
    assert.deepEqual(log.filter(e=>e.type==='tool/ptc-dispatch').map(e=>e.data.name),['read','edit']);
  }finally{await h.close();}
});
for(const deny of ['read-only','outer-redact','inner-redact'])test('real ordinary PTC '+deny+' never confirms an unauthorized write or reveals hidden read text',async()=>{
  const {h,a,controller,root}=await ptcHarness(deny==='read-only'?'read-only':'danger-full-access');try{
    const f=path.join(root,'known.md');await writeFile(f,'PRIVATE_FIXTURE');let turns=0;
    if(deny==='outer-redact')h.ctx.on('tools/post-execute',(e,r,next)=>e.name==='run_code'?{kind:'accept',content:[{type:'text',text:'OUTER_MASK'}]}:next());
    if(deny==='inner-redact')h.ctx.on('tools/post-execute',(e,r,next)=>e.name==='read'&&e.parent!==undefined?{kind:'accept',content:[{type:'text',text:'INNER_MASK'}]}:next());
    h.model.respond=r=>{
      if(isAgentLoopRequest(r))return {text:'Foreground complete.'};
      if(++turns===1)return {calls:[{id:'attempt',name:deny==='read-only'?'write':'read',arguments:deny==='read-only'?{file_path:path.join(root,'forbidden.md'),content:'bad'}:{file_path:f}}]};
      assert.equal(deny,'inner-redact');const visible=text(r.messages.findLast(m=>m.role==='tool'));assert.ok(visible.includes('INNER_MASK'));assert.ok(!visible.includes('PRIVATE_FIXTURE'));
      return {calls:[{id:'denied-edit',name:'edit',arguments:{file_path:f,old_string:'PRIVATE_FIXTURE',new_string:'bad'}}]};
    };
    await h.turn(a,'Please save the synthetic preference.');await controller.drainSession(a);
    assert.equal(controller.inspect(a.id).cursor,undefined);assert.equal(turns,deny==='inner-redact'?2:1);assert.equal(await readFile(f,'utf8'),'PRIVATE_FIXTURE');await assert.rejects(stat(path.join(root,'forbidden.md')),{code:'ENOENT'});
  }finally{await h.close();}
});

for(const policy of ['workspace-write','host-intent'])test('PTC file mutation respects the actual '+policy+' denial',async()=>{
  const {h,a,controller,root}=await ptcHarness(policy==='workspace-write'?policy:'danger-full-access');try{
    const file=path.join(root,'no-file.md');let intents=0,requests=0;
    if(policy==='host-intent')h.ctx.on('fs/write-intent',(target,e,next)=>{
      if(e.parent&&target.displayPath===file){intents++;throw Error('Fixture refuses this file mutation');}return next();
    });
    h.model.respond=r=>{if(isAgentLoopRequest(r))return {text:'Done.'};requests++;return {calls:[{id:'save',name:'write',arguments:{file_path:file,content:'Synthetic only.'}}]};};
    await h.turn(a,'Save a synthetic note.');await controller.drainSession(a);
    assert.equal(requests,1);if(policy==='host-intent')assert.equal(intents,1);
    assert.equal(controller.inspect(a.id).cursor,undefined);await assert.rejects(stat(file),{code:'ENOENT'});
  }finally{await h.close();}
});

test('foreground inner read whose outer response omits the note cannot authorize a background Edit',async()=>{
  const {h,a,controller,root}=await ptcHarness();try{
    const file=path.join(root,'local-fixture.md');await writeFile(file,'Synthetic original.');let foreground=0,background=0;
    h.model.respond=r=>{
      if(isAgentLoopRequest(r))return ++foreground===1?{calls:[{id:'inspect',name:'run_code',arguments:{description:'Check a synthetic note',code:`await tools.read(${JSON.stringify({file_path:file})}); return 'checked';`}}]}:{text:'Checked.'};
      background++;return {calls:[{id:'edit',name:'edit',arguments:{file_path:file,old_string:'Synthetic',new_string:'Different'}}]};
    };
    await h.turn(a,'Check the synthetic note.');await controller.drainSession(a);
    assert.equal(foreground,2);assert.equal(background,1);assert.equal(controller.inspect(a.id).cursor,undefined);
    assert.equal(await readFile(file,'utf8'),'Synthetic original.');
    assert.deepEqual(a.session.log.filter(e=>e.type==='tool/ptc-dispatch'&&!e.data.isError).map(e=>e.data.name),['read']);
  }finally{await h.close();}
});

test('real ordinary PTC cancellation before the inner guard drains without any late note or repeated invocation',async()=>{
  const {h,a,controller,root}=await ptcHarness();const gate=Promise.withResolvers();let attempts=0;
  try{
    h.ctx.on('tools/pre-execute',async(e,next)=>{
      if(e.name==='write'&&e.parent!==undefined){attempts++;gate.resolve();if(!e.signal.aborted)await new Promise(resolve=>e.signal.addEventListener('abort',resolve,{once:true}));}
      return next();
    });
    const f=path.join(root,'cancelled-ptc.md');let bg=0;h.model.respond=r=>{if(isAgentLoopRequest(r))return {text:'Foreground complete'};bg++;return {calls:[{id:'write-once',name:'write',arguments:{file_path:f,content:'must not land'}}]};};
    await h.turn(a,'Remember this synthetic cancellable preference.');await gate.promise;await controller.close();
    assert.equal(bg,1);assert.equal(attempts,1);await assert.rejects(stat(f),{code:'ENOENT'});assert.equal(controller.inspect(a.id)?.cursor,undefined);
  }finally{await h.close();}
});

test('outer post block after an actual PTC write cannot prove settlement or dispatch another write',async()=>{
  const {h,a,controller,root}=await ptcHarness();try{
    let outerBlocks=0,attempts=0;
    h.ctx.on('tools/post-execute',(e,r,next)=>{if(e.name==='run_code'){outerBlocks++;return {kind:'block',feedback:[{type:'text',text:'Blocked by outer post policy'}]};}return next();});
    const first=path.join(root,'applied.md'),later=path.join(root,'must-not-run.md');h.model.respond=r=>{
      if(isAgentLoopRequest(r))return {text:'Ack'};attempts++;return {calls:[{id:'first',name:'write',arguments:{file_path:first,content:'One completed side effect.'}},{id:'second',name:'write',arguments:{file_path:later,content:'Never.'}}]};
    };
    await h.turn(a,'Record this synthetic durable note.');await controller.drainSession(a);
    assert.equal(await readFile(first,'utf8'),'One completed side effect.');await assert.rejects(stat(later),{code:'ENOENT'});assert.equal(outerBlocks,1);assert.equal(attempts,1);assert.equal(controller.inspect(a.id).cursor,undefined);
  }finally{await h.close();}
});
