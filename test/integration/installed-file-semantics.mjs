// Black-box counterparts of the probes against the installed ZCode 4.1.2 CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {writeFile, readFile, symlink} from 'node:fs/promises';
import {createHarness} from './runtime.mjs';
const text=m=>m?.content?.map(b=>b.text??'').join('\n')??'';
async function setup(h){const {controller}=await h.memory({enabled:true,extractionEnabled:false});const agent=await h.agent();return {agent,root:controller.inspect(agent.id).rootDir};}
function command(id,name,args){return {id,name,arguments:args};}
async function checkedTurn(h,agent,steps){let n=0;h.model.respond=r=>steps[n++](r);await h.turn(agent,'Inspect the disposable reference fixture.');assert.equal(agent.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');assert.equal(n,steps.length);}
const lastTool=r=>r.messages.findLast(m=>m.role==='tool');

test('installed 4.1.2 counterpart: complete explicit one-line range permits replacement; implicit truncation stays protected',async()=>{
 const h=await createHarness();try{
   const {agent,root}=await setup(h);const f=path.join(root,'range-probe.md');await writeFile(f,'LINE_ONE\nLINE_TWO\nTRAILER_SENTINEL');
   await checkedTurn(h,agent,[()=>({calls:[command('range','read',{file_path:f,offset:1,limit:1})]}),r=>{assert.equal(lastTool(r).isError,false);assert.ok(text(lastTool(r)).includes('LINE_ONE'));assert.ok(!text(lastTool(r)).includes('TRAILER_SENTINEL'));return {calls:[command('overwrite','write',{file_path:f,content:'REPLACEMENT'})]};},r=>{assert.equal(lastTool(r).isError,false);return {text:'Done'};}]);assert.equal(await readFile(f,'utf8'),'REPLACEMENT');
 }finally{await h.close();}
});
test('installed 4.1.2 counterpart: runtime can read a range beyond 5 MiB, while the settings preview refuses the file',async()=>{
 const h=await createHarness();try{
   const {controller}=await h.memory({enabled:true,extractionEnabled:false});const agent=await h.agent();const root=controller.inspect(agent.id).rootDir;const f=path.join(root,'large-note.md');await writeFile(f,'SIZE_SAMPLE\n'+('x'.repeat(1023)+'\n').repeat(5120));
   await checkedTurn(h,agent,[()=>({calls:[command('sample','read',{file_path:f,offset:1,limit:1})]}),r=>{assert.equal(lastTool(r).isError,false);assert.match(text(lastTool(r)),/SIZE_SAMPLE/);return {text:'Done'};}]);
   const id=path.basename(path.dirname(root));await assert.rejects(controller.catalog.readFile(id,'large-note.md'),{code:'FILE_TOO_LARGE'});
 }finally{await h.close();}
});
test('installed 4.1.2 counterpart: local file link reads the actual fact but an outside-root link cannot be read as a note',async()=>{
 const h=await createHarness();try{
   const {agent,root}=await setup(h);const f=path.join(root,'target.md'),alias=path.join(root,'alias.md'),outside=path.join(h.workspace,'outside.md'),escape=path.join(root,'outside-link.md');await writeFile(f,'INSIDE_LINK_SENTINEL');await writeFile(outside,'OUTSIDE_MARKER');await symlink(f,alias);await symlink(outside,escape);
   await checkedTurn(h,agent,[()=>({calls:[command('inside','read',{file_path:alias,offset:1,limit:1})]}),r=>{assert.equal(lastTool(r).isError,false);assert.match(text(lastTool(r)),/INSIDE_LINK_SENTINEL/);return {calls:[command('outside','read',{file_path:escape,limit:1})]};},r=>{assert.equal(lastTool(r).isError,true);assert.doesNotMatch(text(lastTool(r)),/OUTSIDE_MARKER/);return {text:'Done'};}]);
 }finally{await h.close();}
});
