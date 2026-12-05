// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { createHarness, isAgentLoopRequest } from './runtime.mjs';

const text = m => (m?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
const reply = agent => text(agent.session.log.findLast(e => e.type === 'assistant/message').data.message);
const call = (id,name,args) => ({id,name,arguments:args});
async function turn(h,agent,prompt){
  await h.turn(agent,prompt);
  assert.equal(agent.session.log.findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed');
}

// Assertions inside a scripted response alone are insufficient: an adapter can
// translate exceptions to model errors. Always also verify the durable turn or file outcome.
test('two clean projects: generate a fresh marker, persist, recall from disk, isolate, then forget',async()=>{
  const h=await createHarness();
  try{
    const pair=process.env.DSH_INTEGRATION_CLEAN_PAIR;
    const a=pair?await realpath(path.join(pair,'project-a')):h.workspace;
    const b=pair?await realpath(path.join(pair,'project-b')):await mkdtemp(path.join(process.env.DSH_INTEGRATION_TEMP,'other-project-'));
    assert.notEqual(a,b);
    assert.deepEqual(await readdir(a),[]);assert.deepEqual(await readdir(b),[]);
    await h.shell();const {controller}=await h.memory({enabled:true,proseMode:'zcode'});
    const first=await h.agent({meta:{cwd:a}});
    const memory=controller.inspect(first.id).rootDir;
    assert.deepEqual(await readdir(memory),[]);
    const target=path.join(memory,'label.md'),index=path.join(memory,'MEMORY.md');
    const marker='lantern-'+randomUUID();
    const link='- [Project label](label.md)';
    let bg=0;
    h.model.respond=req=>{
      if(isAgentLoopRequest(req))return {text:'Noted.'};
      if(++bg!==1)return {text:'Done.'};
      const incoming=req.messages.filter(m=>m.source?.kind==='user').map(text).join(' ').match(/lantern-[0-9a-f-]{36}/)?.[0];assert.equal(incoming,marker);
      return {calls:[call('fact','write',{file_path:target,content:`---\nname: label\ndescription: Project naming convention\nmetadata:\n  type: project\n---\nProject label: ${incoming}\n`}),call('index','write',{file_path:index,content:link})]};
    };
    await turn(h,first,`Our project label is ${marker}`);await controller.drain();
    assert.equal(bg,2);assert.deepEqual(controller.inspect(first.id).activity,{requests:2,responses:2,toolCalls:2,toolResults:2,toolErrors:0,failures:0});
    assert.ok(!first.session.log.some(e=>e.type.startsWith('plugin:dsh-zcode-memory/')), 'background requests must not duplicate the transcript');
    assert.equal(first.session.log.filter(e=>e.type==='tool/call').length,0,'the foreground issued no writes');
    assert.ok((await readFile(target,'utf8')).includes(marker));assert.equal(await readFile(index,'utf8'),link);
    const catalog=await controller.catalog.listWorkspaces();assert.ok(catalog.some(w=>w.files.some(f=>f.name==='label.md')));
    const second=await h.agent({meta:{cwd:a}});
    let reads=0;
    h.model.respond=req=>{
      if(!isAgentLoopRequest(req))return {text:'No changes.'};
      if(++reads===1){
        assert.ok(!req.messages.map(text).join('\n').includes(marker));
        const filename=text(req.messages.find(m=>m.source?.kind==='zcode-memory-index')).match(/\[Project label\]\(([^)]+)\)/)?.[1];assert.equal(filename,'label.md');
        return {calls:[call('recall','read',{file_path:path.join(controller.inspect(second.id).rootDir,filename)})]};
      }
      const observed=text(req.messages.findLast(m=>m.role==='tool'&&!m.isError)).match(/Project label: (lantern-[0-9a-f-]{36})/)?.[1];assert.ok(observed);return {text:observed};
    };
    await turn(h,second,'What is our label?');await controller.drain();const readBack=reply(second);assert.equal(readBack,marker);
    const other=await h.agent({meta:{cwd:b}});assert.notEqual(controller.inspect(other.id).rootDir,memory);
    h.model.respond=req=>{
      if(isAgentLoopRequest(req)){assert.ok(!req.messages.some(m=>m.source?.kind==='zcode-memory-index'));assert.ok(!req.messages.map(text).join('\n').includes(marker));}
      return {text:'Unknown.'};
    };
    await turn(h,other,'What is our label?');await controller.drain();assert.equal(reply(other),'Unknown.');
    assert.deepEqual(await readdir(controller.inspect(other.id).rootDir),[]);
    // Forget uses the production tool chain. Never seed or delete .md files directly.
    let steps=0;h.model.respond=req=>{
      if(!isAgentLoopRequest(req))return {text:'Nothing else.'};
      if(++steps===1)return {calls:[call('observe-index','read',{file_path:index})]};
      if(steps===2){assert.ok(text(req.messages.findLast(m=>m.role==='tool')).includes(link));return {calls:[call('forget-file','pwsh',{command:`Remove-Item -LiteralPath '${target}'`,description:'Remove the synthetic test note'}),call('forget-link','edit',{file_path:index,old_string:link,new_string:''})]};}
      return {text:'Forgotten.'};
    };
    await turn(h,second,'Forget the project label.');await controller.drain();
    await assert.rejects(stat(target),{code:'ENOENT'});assert.equal((await readFile(index,'utf8')).trim(),'');
    const last=await h.agent({meta:{cwd:a}});h.model.respond=req=>{assert.ok(!req.messages.map(text).join('\n').includes(marker));assert.ok(!req.messages.some(m=>m.source?.kind==='zcode-memory-index'));return {text:'Unknown.'};};
    await turn(h,last,'Label?');await controller.drain();assert.equal(reply(last),'Unknown.');
    assert.deepEqual(await readdir(a),[]);assert.deepEqual(await readdir(b),[]);
    if(pair)console.log('CLEAN_PAIR_EVIDENCE '+JSON.stringify({a,b,marker,model:'scripted, local',foregroundWritesDuringSave:0,backgroundRequests:bg,visibleInCatalog:true,readBack,otherProjectHadNoIndex:true,factAndIndexEntryRemoved:true,newSessionAfterForget:'Unknown.',projectsRemainEmpty:true}));
  }finally{await h.close();}
});

test('the real provider retains tool results but the ZCode extraction window counts only user/assistant messages',async()=>{
  const h=await createHarness();try{
    const {controller}=await h.memory({enabled:true});const a=await h.agent();let front=0, bg=0;
    h.model.respond=req=>{
      if(!isAgentLoopRequest(req)){
        bg++;assert.ok(req.messages.some(m=>m.role==='tool'));assert.match(text(req.messages.at(-1)),/most recent ~3 messages/);return {text:'Nothing to save.'};
      }
      if(++front===1)return {calls:[call('read-missing','read',{file_path:path.join(h.workspace,'does-not-exist.txt')})]};
      return {text:'No such file.'};
    };
    await turn(h,a,'Please review this file.');await controller.drain();assert.equal(bg,1);assert.equal(controller.inspect(a.id).activity.failures,0);assert.ok(controller.inspect(a.id).cursor);
  }finally{await h.close();}
});

for(const [mode,count] of [[undefined,0],['zcode',0],['enhanced-zh',1]])test(`Chinese prose mode ${mode}: only the configured eligibility gate differs`,async()=>{
  const h=await createHarness();try{
    const {controller}=await h.memory({enabled:true,...(mode?{proseMode:mode}:{})});const agent=await h.agent();
    await turn(h,agent,'我画草图时喜欢先标注尺寸。');await controller.drain();
    assert.equal(h.model.requests.filter(r=>!isAgentLoopRequest(r)).length,count);
    await turn(h,agent,'I prefer labeled sketches.');await controller.drain();
    assert.equal(h.model.requests.filter(r=>!isAgentLoopRequest(r)).length,count+1);
  }finally{await h.close();}
});
