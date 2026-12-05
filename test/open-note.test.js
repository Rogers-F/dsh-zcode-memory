// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {simulatedDesktop} from './helpers/native-editor.js';
import {createNoteEditors} from '../src/client/editor.js';
const id='work-0123456789abcdef', name='release.md', path=`/private/test/zcode-memory/memories/projects/${id}/memory/${name}`;
function fixture(){
  // Browser gesture and OS app invocation are injected test seams, never real input or a native launch.
  const {environment,event}=simulatedDesktop(),{window}=environment,connection={isLoopback:true,generation:{getSnapshot:()=>generation,subscribe:()=>()=>{}}};
  const calls=[], preview={content:'Document',updatedAt:100};let value={...preview,nativeTarget:{workspaceId:id,fileName:name,absolutePath:path}}, generation={id:1};
  const remote={canOpenWorkspacePath:async()=>({ok:true,value:true}),workspacePathApplications:async q=>{calls.push(['query',q]);return {ok:true,value:[{id:'existing-handler',name:'Example Editor',default:true}]};},openWorkspacePath:async q=>{calls.push(['open',q]);return {ok:true,value:{opened:true}};}};
  const editors=createNoteEditors({connection,getSessionRemote:()=>remote,environment,getNativePreview:async(i,n)=>{calls.push(['validated',i,n]);return value;}});
  const signal=new AbortController().signal;
  return {editors,window,environment,connection,remote,calls,event,signal, args:{id,name,preview,signal,event},replaceTarget:v=>{value=v;},replaceGeneration:()=>{generation={id:2};}};
}
test('editor: a trusted simulated Desktop click queries installed associations; second click revalidates before the single native open',async()=>{
  const x=fixture();assert.ok(await x.editors.available(x.signal));const apps=await x.editors.choices(x.args);assert.deepEqual(apps.map(a=>a.name),['Example Editor']);
  assert.deepEqual(x.calls,[['validated',id,name],['query',{path}]]);await apps[0].open(x.event,x.signal);
  assert.deepEqual(x.calls.slice(2),[['validated',id,name],['open',{path,application:'existing-handler'}]]);
});
test('editor: non-local, loopback Web, disconnected, unowned, iframe and untrusted gestures never open or query native associations',async()=>{
  for(const alter of [x=>x.connection.isLoopback=false,x=>x.window.location=new URL('http://127.0.0.1/'),x=>x.environment.__DSH_TRANSPORT__.ownsHost=false,x=>x.connection.generation.getSnapshot=()=>undefined,x=>x.window.top={},x=>x.window.dshDesktop={protocolVersion:1},x=>x.window.navigator.userActivation.isActive=false,x=>x.event.isTrusted=false]){
    const x=fixture();alter(x);await assert.rejects(x.editors.choices(x.args));assert.equal(x.calls.length,0);
  }
});
test('editor: invalid metadata, arbitrary locations and replaced content cannot be opened',async()=>{
  for(const bad of ['/etc/passwd',`/files/../memories/projects/${id}/memory/${name}`,`//untrusted/memories/projects/${id}/memory/${name}`,'https://any.test/'+name]){
    const x=fixture();x.replaceTarget({...x.args.preview,nativeTarget:{workspaceId:id,fileName:name,absolutePath:bad}});await assert.rejects(x.editors.choices(x.args),{code:'EDITOR_TARGET_INVALID'});assert.ok(!x.calls.some(c=>c[0]==='query'));
  }
  for(const alter of [x=>x.replaceTarget({...x.args.preview,content:'changed',nativeTarget:{workspaceId:id,fileName:name,absolutePath:path}}),x=>x.replaceGeneration(),x=>x.window.navigator.userActivation.isActive=false]){
    const x=fixture();const apps=await x.editors.choices(x.args);alter(x);await assert.rejects(apps[0].open(x.event,x.signal));assert.ok(!x.calls.some(c=>c[0]==='open'));
  }
});
test('editor: empty associations, native refusal, cancellation and a missing open acknowledgement never report success',async()=>{
  const x=fixture();x.remote.workspacePathApplications=async()=>({ok:true,value:[]});assert.deepEqual(await x.editors.choices(x.args),[]);assert.equal(x.calls.length,1);
  const y=fixture();const apps=await y.editors.choices(y.args);y.remote.openWorkspacePath=async()=>({ok:true,value:{}});await assert.rejects(apps[0].open(y.event,y.signal),{code:'EDITOR_OPEN_FAILED'});
  await assert.rejects(apps[0].open(y.event,AbortSignal.abort()),{name:'AbortError'});
  y.remote.workspacePathApplications=async()=>({ok:false});await assert.rejects(y.editors.choices(y.args),{code:'EDITOR_QUERY_FAILED'});
});
