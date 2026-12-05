// SPDX-License-Identifier: Apache-2.0
// Real authenticated DSH fetch handler and catalog, real files; intentionally never launch an OS application.
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,symlink} from 'node:fs/promises';
import path from 'node:path';
import {createHarness,pluginEntry} from './runtime.mjs';
import {simulatedDesktop} from '../helpers/native-editor.js';
const {SessionController}=await import('@deepseek-ai/dsh-api-session-controller');
const {createNoteEditors}=await import(new URL('./client/editor.js',pluginEntry));

test('rc.5 owner reads native target metadata only after requested catalog validation; guests, nested paths, links and non-file launch routes are refused',async()=>{
  const h=await createHarness();let owner,guest;
  try{
    const cx=await h.connection();const {controller}=await h.memory({enabled:true,extractionEnabled:false});
    const a=await h.agent(),root=controller.inspect(a.id).rootDir, workspaceId=path.basename(path.dirname(root)),fileName='note.md';
    await writeFile(path.join(root,fileName),'native open fixture');
    await symlink(path.join(root,fileName),path.join(root,'link.md'));
    owner=cx.createPeer({principal:{kind:'owner'},interactions:'none'});guest=cx.createPeer({principal:{kind:'guest',id:'reader'},interactions:'none'});
    const carrier=cx.createSharedFetchHandler('/api');
    const body=(payload,principal=owner)=>carrier.fetch(new Request('http://fixture.invalid/api/zcode-memory/file',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'editor-test',method:'zcode-memory/file',payload})}),principal);
    const preview=(await (await body({workspaceId,fileName})).json()).result;assert.equal(preview.ok,true);assert.equal(preview.value.nativeTarget,undefined);
    const first=(await (await body({workspaceId,fileName,nativeTarget:true})).json()).result;assert.equal(first.ok,true);assert.equal(first.value.content,'native open fixture');assert.deepEqual(first.value.nativeTarget,{workspaceId,fileName,absolutePath:path.join(root,fileName)});
    // The installed SessionController validates the composed fs and consumes the
    // selected association. Only its OS discovery/launch are injected; no process starts.
    const launches=[];const apps=[];
    const native=new SessionController(h.ctx,{nativeOpen:true},{canOpenPath:()=>true,
      fileApplications:async p=>{apps.push(p);return [{id:'simulated-editor',name:'Editor',icon:null,default:true}];},
      openFileApplication:async(p,app)=>{launches.push({p,app});},openPath:async()=>assert.fail('no default launcher fallback')});
    const signal=new AbortController().signal,generation={id:1};
    const remote={canOpenWorkspacePath:async()=>({ok:true,value:native.canOpenWorkspacePath()}),
      workspacePathApplications:async(q,s)=>({ok:true,value:await native.workspacePathApplications(q,s)}),
      openWorkspacePath:async(q,s)=>({ok:true,value:await native.openWorkspacePath(q,s)})};
    const {environment,event}=simulatedDesktop();
    const editors=createNoteEditors({environment,connection:{isLoopback:true,generation:{getSnapshot:()=>generation}},getSessionRemote:()=>remote,
      getNativePreview:async(i,n)=>{const x=(await (await body({workspaceId:i,fileName:n,nativeTarget:true})).json()).result;assert.ok(x.ok);return x.value;}});
    assert.ok(await editors.available(signal));
    const choices=await editors.choices({id:workspaceId,name:fileName,preview:preview.value,event,signal});
    assert.deepEqual(apps,[path.join(root,fileName)]);assert.deepEqual(launches,[]);
    await choices[0].open(event,signal);assert.deepEqual(launches,[{p:path.join(root,fileName),app:'simulated-editor'}]);
    for(const payload of [{workspaceId,fileName:'../note.md',nativeTarget:true},{workspaceId,fileName:'link.md',nativeTarget:true},{workspaceId,fileName,nativeTarget:true,path:'/etc/passwd'}])assert.equal((await (await body(payload)).json()).result.ok,false);
    assert.equal((await body({workspaceId,fileName,nativeTarget:true},guest)).status,403);
    assert.equal((await carrier.fetch(new Request('http://fixture.invalid/api/zcode-memory/open',{method:'POST'}),owner)).status,404);
  } finally {await guest?.dispose();await owner?.dispose();await h.close();}
});
