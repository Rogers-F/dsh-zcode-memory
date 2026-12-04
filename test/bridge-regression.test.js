import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createMemoryToolBridge } from '../src/dsh/tools.js';
import { createMemoryStorage } from '../src/storage.js';

// Exercise the real stable storage while faking only the documented rc.5
// dispatch/result waterfall. Real guards and executors are covered by integration.
async function fixture(t) {
  const tmp=await realpath(os.tmpdir());const root=await mkdtemp(path.join(tmp,'dsh-memory-bridge-test-'));
  t.after(async()=>{if(path.dirname(root)!==tmp||!path.basename(root).startsWith('dsh-memory-bridge-test-'))throw Error('Unsafe cleanup');await rm(root,{recursive:true,force:true});});
  const storage=createMemoryStorage({rootDir:root,sessionId:'bridge-test'});await storage.ensure();
  const agent={session:{id:'bridge-test'}};
  const state={agent,storage,workspaceRoot:root,readState:new Map(),enabled:true};
  const handlers=new Map(),dispatched=[];
  let nativeRead,post=r=>r,hidden=false,guard=false,readOnly=false;
  const ctx={
    on(kind,callback){handlers.set(kind,callback);return ()=>handlers.delete(kind);},
    get(name){return name==='sandboxPolicy'?{resolve:()=>({mode:readOnly?'read-only':'workspace-write'})}:undefined;},
    tools:{
      executable:()=>hidden?undefined:{},
      async execute(batch){
        dispatched.push(batch);assert.equal(batch.agent,agent);assert.equal(batch.calls.length,1);
        const call=batch.calls[0];assert.equal(call.type,'tool-call');assert.equal(typeof call.arguments,'string');
        const result=await invoke(call.name,JSON.parse(call.arguments),call.id,batch.signal);
        return {results:[{callId:call.id,result}],additionalContexts:[],concluded:false};
      },
    },
  };
  const bridge=createMemoryToolBridge({ctx,getState:()=>state});
  t.after(()=>bridge.detach());
  function denied(message){return {isError:true,error:{message},content:[{type:'text',text:message}]};}
  async function invoke(name,args,callId='foreground',signal=new AbortController().signal){
    const exec={agent,name,arguments:args,callId,token:Symbol(),signal};
    const raw=guard?denied('guard denied'):await handlers.get('tools/execute')(exec,async()=>{
      if(hidden||name!=='read')return denied('not available');
      const value=nativeRead();return {isError:false,value,content:[{type:'text',text:value.lines.map(x=>x.text).join('\n')}]};
    });
    const result=post(raw);
    handlers.get('tools/result')(exec,result);
    return result;
  }
  const file=path.join(root,'fact.md');
  const original='one\r\ntwo\r\nthree\r\n';await storage.write(file,original);
  const defaults={path:file,offset:1,totalLines:3,lines:[{number:1,text:'one'},{number:2,text:'two'},{number:3,text:'three'}]};
  nativeRead=()=>defaults;
  return {bridge,state,ctx,invoke,agent,file,original,dispatched,window:changes=>{nativeRead=()=>({...defaults,...changes});},post:fn=>{post=fn;},guard:value=>{guard=value;},hide:value=>{hidden=value;},readOnly:value=>{readOnly=value;}};
}

for(const mode of ['foreground','background'])test(`${mode}: an implicit read capped between complete lines cannot authorize overwrite; full CRLF read restores authority`,async t=>{
  const x=await fixture(t),readState=new Map();
  const call=(name,input)=>mode==='foreground'?x.invoke(name,input):x.bridge.execute(x.agent,{id:'model-id',name,input},{abortSignal:new AbortController().signal,readState,workingDirectory:x.state.workspaceRoot});
  const ok=r=>mode==='foreground'?!r.isError:r.success;
  const corpus=mode==='foreground'?x.state.readState:readState;
  x.window({lines:[{number:1,text:'one'},{number:2,text:'two'}]});
  assert.ok(ok(await call('read',{file_path:x.file})));assert.equal([...corpus.values()][0].isPartialView,true);
  assert.equal(ok(await call('write',{file_path:x.file,content:'overwrite'})),false);assert.equal(await readFile(x.file,'utf8'),x.original);
  x.window({});assert.ok(ok(await call('read',{file_path:x.file})));assert.equal([...corpus.values()][0].isPartialView,false);
  assert.ok(ok(await call('edit',{file_path:x.file,old_string:'two',new_string:'updated'})));assert.match(await readFile(x.file,'utf8'),/updated/);
  if(mode==='background') {assert.equal(x.state.readState.size,0);assert.match(x.dispatched[0].calls[0].id,/^memory-/);}
});

test('fully delivered explicit range remains writable; shorter-than-requested or transformed range is partial',async t=>{
  const x=await fixture(t),read=args=>x.invoke('read',{file_path:x.file,offset:2,...args});
  x.window({offset:2,lines:[{number:2,text:'two'}]});await read({limit:2});assert.equal([...x.state.readState.values()][0].isPartialView,true);
  await read({limit:1});assert.equal([...x.state.readState.values()][0].isPartialView,false);
  x.window({offset:2,lines:[{number:2,text:'two…'}]});await read({limit:1});assert.equal([...x.state.readState.values()][0].isPartialView,true);
});

test('guard denial, late post-execute block/redaction, unavailable registration and read-only policy grant no write',async t=>{
  const x=await fixture(t),args={file_path:x.file};
  x.guard(true);assert.equal((await x.invoke('read',args)).isError,true);assert.equal(x.state.readState.size,0);
  x.guard(false);x.post(()=>({isError:true,error:{message:'blocked'},content:[]}));await x.invoke('read',args);assert.equal(x.state.readState.size,0);
  x.post(r=>({...r,content:[{type:'text',text:'redacted'}]}));await x.invoke('read',args);assert.equal([...x.state.readState.values()][0].isPartialView,true);
  x.post(r=>r);await x.invoke('read',args);assert.equal([...x.state.readState.values()][0].isPartialView,false);
  x.hide(true);assert.equal((await x.invoke('write',{...args,content:'no'})).isError,true);
  x.hide(false);x.readOnly(true);assert.equal((await x.invoke('write',{...args,content:'no'})).isError,true);assert.equal(await readFile(x.file,'utf8'),x.original);
});

test('rc.5 bridge does not accept a missing/mismatched result and propagates cancellation without redispatch',async t=>{
  const x=await fixture(t),abort=new AbortController();let dispatches=0;
  x.ctx.tools.execute=async()=>{dispatches++;return {results:[{callId:'unrelated',result:{isError:false,value:'wrong',content:[]}}]};};
  const run=()=>x.bridge.execute(x.agent,{id:'r',name:'read',input:{file_path:x.file}},{abortSignal:abort.signal,readState:new Map()});
  await assert.rejects(run(),/did not settle/);abort.abort();await assert.rejects(run(),{name:'AbortError'});assert.equal(dispatches,1);
});
