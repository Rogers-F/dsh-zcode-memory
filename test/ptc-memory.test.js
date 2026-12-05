import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createPtcMemory,fileArguments,memorySurface} from '../src/dsh/ptc-memory.js';
import {nativeFileBinding} from '../src/dsh/ptc-bindings.js';
import {createMemoryToolBridge} from '../src/dsh/tools.js';
const dir='/memory',file=dir+'/test.md',scope={rootDir:dir,workspaceRoot:'/wk',workingDirectory:'/wk'};
const raw={type:'object',required:['file_path','content'],properties:{file_path:{type:'string'},content:{type:'string'},sandbox_permissions:{type:'string'}}};
const runtime={language:'typescript',programFormat:'function-body',retainsState:false};
function fixture(operation='write'){
  const rt={...runtime,ctx:{fiber:{effectiveConfig:{executionMode:'per-call',maxOutputBytes:65536}}}},def={name:operation,description:'Fixture note',parameters:operation==='write'?raw:{type:'object',required:['file_path'],properties:{file_path:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}}}};
  const agent={session:{id:'test'}};const state={enabled:true,closed:false,storage:{rootDir:dir},workspaceRoot:'/wk'};let visible=def, guard, result, cwd='/wk';
  const ctx={get:n=>n==='ptcRuntime'?rt:n==='workingDirectory'?{get:()=>cwd}:undefined,
    tools:{guard:f=>{guard=f;return ()=>{};},executable:n=>n===operation?visible:undefined},on:(_name,f)=>{result=f;return ()=>{};}};
  const getState=x=>x===agent?state:undefined;
  const binding=(c,n,a)=>c.tools.executable(n,a)===def?def:undefined;
  const transport=createPtcMemory(ctx,getState), surface=memorySurface(ctx,agent,[{name:'run_code'}],'/wk',state,binding), ac=new AbortController(),readState=new Map();
  let mode='normal',effects=0,dispatches=0;
  const content="strange ' \" ` ${notCode} \\n \\u2028 \u2028 \u2029 记住";
  ctx.tools.execute=async({agent:a,signal,calls:[call]})=>{
    dispatches++;const root={agent:a,signal,token:Symbol(),name:'run_code',callId:call.id,rootCallId:call.id,arguments:JSON.parse(call.arguments)};
    if(mode==='root-agent')root.agent={session:a.session};
    if(mode==='program')root.arguments={...root.arguments,code:'not the program'};
    if(mode==='signal')ac.abort();
    if(mode==='cwd')cwd='/different';
    if(mode==='closed')state.closed=true;
    if(mode==='replaced-definition')visible={...def};
    if(mode==='root-identity')root.rootCallId='falseID';
    if(guard(root)!==undefined)throw Error('guard denied');
    const transformed=await transport.outer(root,async()=>{
      let got,secondDenied=false;
      const bindings=new Proxy({}, {get:(_,name)=>async parsed=>{
        // Runtime ...:ptc:<n> is an opaque value; correlation must NOT parse it.
        const child={agent:a,signal,token:Symbol(),parent:root.token,name,callId:'opaque-child',rootCallId:call.id,arguments:JSON.parse(JSON.stringify(parsed))};
        if(mode==='wrong-parent')child.parent=Symbol();
        if(mode==='wrong-root')child.rootCallId='unrelated';
        if(mode==='wrong-args')child.arguments.file_path='/memory/other.md';
        if(mode==='wrong-agent')child.agent={session:a.session};
        if(mode==='wrong-name')child.name='read';
        if(mode==='retired-set')child.toolSet={};
        if(guard(child)!==undefined)throw Error('denied');
        if(mode==='second')secondDenied=guard({...child,token:Symbol(),callId:'opaque-2'})!==undefined;
        if(secondDenied)throw Error('second denied');
        const inner=transport.nested(child);if(name==='read')inner.readState.set(file,{isPartialView:mode==='partial',revisionId:'next'});effects++;got=parsed.content;
        if(mode==='lost-inner')return {};
        if(mode==='inner-token')child.token=Symbol();
        const body={isError:false,value:{private:'secret raw value'},content:[{type:'text',text:mode==='output-budget'?'a'.repeat(128):'approved projection'}]};
        if(name!=='read')inner.recordMutation(body);
        result(child,mode==='inner-masked'?{...body,content:[{type:'text',text:'masked'}]}:body);
        return {private:'secret raw value'};
      }});
      const receipt=await vm.runInNewContext(`(async()=>{${root.arguments.code}})()`,{tools:bindings});
      assert.equal(got,operation==='write'?content:undefined);return {isError:false,value:{logs:[],result:receipt},content:[{type:'text',text:receipt}]};
    });
    const rendered={isError:false,value:transformed.value,content:[{type:'text',text:transformed.value.result}]};
    if(mode==='outer-redact')rendered.content=[{type:'text',text:'redacted'}];
    if(mode==='blocked-outer')rendered.isError=true;
    if(mode==='late-abort')ac.abort();
    if(mode!=='missing-outer')result(root,rendered);
    return {results:[{callId:mode==='wrong-settlement'?'other':call.id,result:rendered}],additionalContexts:[],concluded:false};
  };
  return {rt,ctx,agent,state,surface,readState,ac,setMode:m=>mode=m,get effects(){return effects;},get dispatches(){return dispatches;},execute:()=>transport.execute(surface.ptc,operation,operation==='write'?{file_path:file,content}:{file_path:file},{readState,abortSignal:ac.signal})};
}
test('PTC projection is stateless and scope-bound; only unconditional tools with compatible signatures',()=>{
  const x=fixture();assert.deepEqual(x.surface.tools.map(t=>t.name),['write']);assert.deepEqual(Object.keys(x.surface.tools[0].parameters.properties),['file_path','content']);
  for(const extra of [{language:'python'},{programFormat:'script'},{retainsState:true}]){Object.assign(x.rt,runtime,extra);assert.deepEqual(memorySurface(x.ctx,x.agent,[{name:'run_code'}],'/wk',x.state).tools,[]);}
});
test('ordinary data cannot name another operation, pass code/authority, traverse roots, or trigger accessors',()=>{
  for(const [name,args] of [['run_code',{code:'invalid'}],['write',{file_path:file,content:'ok',code:'invalid'}],['read',{file_path:file,sandbox_permissions:'danger-full-access'}],['write',{file_path:'/memory/../old.md',content:'no'}],['edit',{file_path:file,old_string:'a',new_string:2}],['read',{file_path:file,offset:0}],['write',Object.assign(Object.create({extra:true}),{file_path:file,content:'bad'})]])assert.throws(()=>fileArguments(name,args,scope));
  let invoked=false;const a={file_path:file};Object.defineProperty(a,'content',{get(){invoked=true;return 'injected';},enumerable:true});assert.throws(()=>fileArguments('write',a,scope));assert.equal(invoked,false);
});
test('string data reaches exactly one binding; output never exposes structured raw value; authority waits for the outer final',async()=>{
  const x=fixture();const r=await x.execute();assert.deepEqual(r,{success:true,modelContent:[{type:'text',text:'approved projection'}]});assert.equal(x.effects,1);assert.equal(x.readState.size,0);
  const read=fixture('read');await read.execute();assert.equal(read.readState.get(file).revisionId,'next');
});
for(const mode of ['root-agent','program','signal','cwd','closed','replaced-definition','root-identity','wrong-parent','wrong-root','wrong-args','wrong-agent','wrong-name','retired-set','second'])test(`guard denies ${mode} before the file effect`,async()=>{
  const x=fixture();x.setMode(mode);await assert.rejects(x.execute());assert.equal(x.effects,0);assert.equal(x.readState.size,0);assert.equal(x.dispatches,1);
});
for(const mode of ['lost-inner','inner-token','inner-masked','outer-redact','blocked-outer','missing-outer','wrong-settlement','late-abort','output-budget'])test(`unconfirmed ${mode} result neither promotes prior Read nor replays completed effects`,async()=>{
  const x=fixture();x.setMode(mode);if(mode==='output-budget')x.rt.ctx.fiber.effectiveConfig.maxOutputBytes=64;await assert.rejects(x.execute());assert.equal(x.effects,1);assert.equal(x.dispatches,1);assert.equal(x.readState.size,0);
});

for(const mode of ['partial','lost-inner','outer-redact','blocked-outer','late-abort'])test(`private ${mode} read preserves an earlier confirmed observation`,async()=>{
  const x=fixture('read'), prior={revisionId:'previous',isPartialView:false};x.readState.set(file,prior);x.setMode(mode);
  if(mode==='partial')await x.execute();else await assert.rejects(x.execute());
  assert.equal(x.readState.get(file),prior);assert.equal(x.dispatches,1);
});

test('only an enabled native registration in the resolved registry and filesystem is projected',()=>{
  const owner={},agent={},native={name:'write',parameters:raw},fs={};let scoped=native;
  const api={apply:()=>{},scopeOf:c=>c.scope},tools={executable:(_name,scope)=>scope===owner?native:scoped};
  const get=n=>n==='tools'?tools:fs, fiber={uid:1,state:2,effectiveConfig:{write:true},ctx:{get,scope:owner}};
  const ctx={tools,get,registry:{get:k=>k===api.apply?{fibers:[fiber]}:undefined}};
  const bound=()=>nativeFileBinding(ctx,'write',agent,undefined,api);
  assert.equal(bound(),native);scoped={...native};assert.equal(bound(),undefined);
  scoped=native;fiber.effectiveConfig.write=false;assert.equal(bound(),undefined);
  fiber.effectiveConfig.write=true;fiber.state=1;assert.equal(bound(),undefined);
  fiber.state=2;fiber.ctx.get=n=>n==='tools'?tools:{};assert.equal(bound(),undefined);
  assert.equal(nativeFileBinding({...ctx,registry:{get:()=>undefined}},'write',agent,undefined,api),undefined);
});

// A controlled, memory-only host contract. It records the executor, intent and
// provider independently; the plugin's storage stub deliberately has no writer.
function bridgeHost(){
  const events=new Map(),files=new Map(),agent={session:{id:'fixture'}},readState=new Map();
  const fs={sandboxMode:'workspace-write',processPath:t=>t.displayPath,processPathFromHostPath:p=>p};
  const counters={body:0,intent:0,provider:0,mutation:0},defs=new Map(['read','write','edit'].map(name=>[name,{name,output:{render:(_args,v)=>[{type:'text',text:JSON.stringify(v)}]}}]));
  const host={permitted:false,denyIntent:false,missingObservation:false};
  function on(name,fn,{prepend=false}={}){const list=events.get(name)??[];events.set(name,list);list[prepend?'unshift':'push'](fn);return ()=>list.splice(list.indexOf(fn),1);}
  const emit=(name,...args)=>{for(const f of events.get(name)??[])f(...args);};
  const waterfall=(name,args,body)=>(events.get(name)??[]).reduceRight((inner,f)=>()=>f(...args,inner),body)();
  const ctx={on,get:n=>n==='fs'?fs:n==='sandboxPolicy'?{resolve:()=>({mode:fs.sandboxMode})}:undefined,tools:{executable:n=>defs.get(n),guard:()=>()=>{}}};
  const state={enabled:true,closed:false,workspaceRoot:'/wk',readState,storage:{rootDir:dir,readTarget:async p=>p,
    read:async p=>({path:p,content:files.get(p).text,revisionId:files.get(p).version}),
    async checkMutationTarget(p,{operation,readState:reads}){const v=files.get(p),prior=reads.get(p);
      if(v&&(!prior||prior.isPartialView||prior.revisionId!==v.version)||!v&&(operation==='edit'||prior))throw Error('Preflight refused');
      return {kind:v?'present':'absent'};}}};
  const bridge=createMemoryToolBridge({ctx,getState:a=>a===agent?state:undefined,binding:(_ctx,n)=>defs.get(n)});
  const run=async(name,args,{nested=true,redact=false}={})=>{
    const e={name,arguments:args,agent,parent:nested?Symbol():undefined,token:Symbol(),signal:new AbortController().signal};
    const target={targetKey:'fixture-key',displayPath:args.file_path};
    const result=await waterfall('tools/execute',[e],async()=>{
      counters.body++;let value, prior=files.get(file);
      if(name==='read'){
        const lines=prior.text.split('\n'),off=args.offset??1;
        value={path:file,offset:off,totalLines:lines.length,lines:lines.slice(off-1,off-1+(args.limit??lines.length)).map((text,i)=>({number:off+i,text}))};
      }else{
        const intent=await waterfall(`fs/${name}-intent`,[target,e],()=>{counters.intent++;if(host.denyIntent)throw Error('Intent denied');return host.intent;});
        counters.provider++;if(!host.permitted||fs.sandboxMode==='read-only'||prior&&intent?.version!==prior.version||!prior&&intent?.kind!=='createIfAbsent')return {isError:true,content:[{type:'text',text:'Provider denied'}]};
        const text=name==='edit'?prior.text.replace(args.old_string,args.new_string):args.content;
        prior={text,version:`v${++counters.mutation}`};files.set(file,prior);value={path:file,after:text};
      }
      if(!host.missingObservation)emit('fs/observed',target,{kind:'present',version:prior.version},e);
      return {isError:false,value,content:defs.get(name).output.render(args,value)};
    });
    const final=redact?{...result,content:[{type:'text',text:'Fixture masked'}]}:result;emit('tools/result',e,final);return final;
  };
  return {run,host,fs,files,readState,counters,close:bridge.detach};
}
const writeArgs={file_path:file,content:'note'},editArgs={file_path:file,old_string:'note',new_string:'saved'};
test('declared native writer reaches the current provider exactly once, retaining both policy denials',async()=>{
  const x=bridgeHost();try{
    let r=await x.run('write',writeArgs);assert.equal(r.content[0].text,'Provider denied');assert.equal(x.files.size,0);
    x.host.permitted=true;x.fs.sandboxMode='read-only';r=await x.run('write',writeArgs);assert.equal(r.isError,true);assert.equal(x.files.size,0);
    x.fs.sandboxMode='workspace-write';x.host.denyIntent=true;r=await x.run('write',writeArgs);assert.equal(r.isError,true);assert.equal(x.files.size,0);
    x.host.denyIntent=false;r=await x.run('write',writeArgs);assert.equal(r.isError,false);assert.equal(x.files.get(file).text,'note');
    assert.deepEqual(x.counters,{body:4,intent:4,provider:3,mutation:1});assert.equal(x.readState.size,0);
  }finally{x.close();}
});
test('foreground program reads never replace an existing observation; confirmed native reads authorize only their observed version',async()=>{
  const x=bridgeHost();x.host.permitted=true;x.files.set(file,{text:'note\ntail',version:'seed'});
  try{
    await x.run('read',{file_path:file});assert.equal(x.readState.size,0);
    assert.equal((await x.run('edit',editArgs)).isError,true);assert.equal(x.counters.intent,0);
    await x.run('read',{file_path:file,offset:1,limit:1},{nested:false});const prior=x.readState.get(file);
    assert.equal(prior.isRangeView,true);assert.equal(prior.hostRead.version,'seed');
    await x.run('read',{file_path:file},{redact:true});assert.equal(x.readState.get(file),prior);
    x.host.intent={version:'different'};assert.equal((await x.run('edit',editArgs)).isError,true);assert.equal(x.counters.provider,0);
    x.host.intent=undefined;assert.equal((await x.run('edit',editArgs)).isError,false);assert.equal(x.files.get(file).text,'saved\ntail');
    assert.equal((await x.run('write',writeArgs)).isError,true);assert.equal(x.counters.mutation,1);
  }finally{x.close();}
});
test('foreground PTC does not substitute its own memory shell implementation',async()=>{
  const x=bridgeHost();try{
    const result=await x.run('pwsh',{command:`Remove-Item -LiteralPath '${file}'`});
    assert.equal(result.error.info.code,'MEMORY_TOOL_DENIED');assert.equal(x.counters.body,0);
  }finally{x.close();}
});
test('missing native evidence and a transformed final Read do not authorize replacement',async()=>{
  const x=bridgeHost();x.host.permitted=true;x.files.set(file,{text:'note',version:'seed'});
  try{
    x.host.missingObservation=true;await x.run('read',{file_path:file},{nested:false});
    assert.equal((await x.run('write',writeArgs)).isError,true);
    x.host.missingObservation=false;await x.run('read',{file_path:file},{nested:false,redact:true});
    assert.equal((await x.run('edit',editArgs)).isError,true);assert.equal(x.counters.provider,0);
  }finally{x.close();}
});
