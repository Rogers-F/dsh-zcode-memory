import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir,realpath,writeFile,readFile,stat,unlink,symlink } from 'node:fs/promises';
import { createHarness,pluginEntry } from './runtime.mjs';

const {default: Worktrees}=await import('@deepseek-ai/dsh-experimental-worktree');
const {default: Subprocess}=await import('@deepseek-ai/dsh-subprocess-local');
const {default: Sandbox}=await import('@deepseek-ai/dsh-sandbox-local');
const {resolveProjectMemoryRoot}=await import(new URL('./storage.js',pluginEntry));
const git=(cwd,args,input)=>execFileSync('git',['-c','core.hooksPath='+path.join(cwd,'unused-hooks'),...args],{cwd,input,encoding:'utf8',timeout:6000,stdio:['pipe','pipe','pipe']}).trim();
// Commit objects belong only to the launcher-owned disposable repository. No
// commit, checkout or ref in the developer's or user's repository is touched.
function fixtureRepo(cwd) {
  git(cwd,['init','--quiet','--initial-branch=base']);
  const tree=git(cwd,['hash-object','-t','tree','-w','--stdin'],'');
  const commit=git(cwd,['hash-object','-t','commit','-w','--stdin'],`tree ${tree}\nauthor Fixture <f@test.invalid> 946684800 +0000\ncommitter Fixture <f@test.invalid> 946684800 +0000\n\nfixture\n`);
  git(cwd,['update-ref','refs/heads/base',commit]);
}

test('native DSH managed checkout shares its source library; an unrecorded Git worktree does not',async()=>{
  const h=await createHarness({sandboxMode:'danger-full-access'});
  try {
    const owner=await realpath(h.workspace);fixtureRepo(owner);await h.persistence();
    const {default: Query}=await import('@deepseek-ai/dsh-session-query-sqlite');
    await h.ctx.plugin(Query,{path:':memory:',openAt:'never'}).await();
    await h.ctx.plugin(Subprocess,{}).await();await h.ctx.plugin(Sandbox,{}).await();
    await h.ctx.plugin(Worktrees,{timeoutMs:10000}).await();
    const {controller}=await h.memory({enabled:true,extractionEnabled:false});
    const parent=await h.agent({meta:{cwd:owner}});
    const sourceRoot=controller.inspect(parent.id).rootDir;
    await writeFile(path.join(sourceRoot,'MEMORY.md'),'- [Managed checkout fixture](correct.md)');
    const managed=await h.ctx.worktrees.create(parent,{name:'memory-owner-test'},new AbortController().signal);
    assert.equal(managed.repositoryRoot,owner);
    const b=await h.agent({meta:{cwd:managed.path}});
    assert.equal(controller.inspect(b.id).rootDir,sourceRoot);
    await h.turn(b,'Show the shared memory index.');
    const index=h.model.requests.at(-1).messages.find(m=>m.source?.kind==='zcode-memory-index');assert.match(index.content[0].text,/Managed checkout fixture/);
    await h.dispose(parent); // Creator's native worktree projection is now cold, not an in-memory mapping.
    const afterClose=await h.agent({meta:{cwd:managed.path}});assert.equal(controller.inspect(afterClose.id).rootDir,sourceRoot);
    const other=path.join(owner,'.agents','worktrees','manual');git(owner,['worktree','add','--detach',other,'HEAD']);
    const unrelated=await h.agent({meta:{cwd:other}});assert.notEqual(controller.inspect(unrelated.id).rootDir,sourceRoot);
    const nested=await h.ctx.worktrees.create(b,{name:'nested-owned'},new AbortController().signal);
    assert.equal(nested.repositoryRoot,managed.path);
    const nestedChat=await h.agent({meta:{cwd:nested.path}});assert.equal(controller.inspect(nestedChat.id).rootDir,sourceRoot);
    const legacy=resolveProjectMemoryRoot({workspacePath:managed.path,storageRoot:path.join(process.env.DSH_HOME,'zcode-memory')});
    await mkdir(legacy,{recursive:true});await writeFile(path.join(legacy,'MEMORY.md'),'- [Old bank](old.md)');
    const old=await h.agent({meta:{cwd:managed.path}});assert.equal(await realpath(controller.inspect(old.id).rootDir),await realpath(sourceRoot));assert.equal(controller.inspect(old.id).diagnostics[0].code,'LEGACY_LIBRARY_PRESERVED');
    const childOfOld=await h.agent({meta:{cwd:nested.path}});assert.equal(await realpath(controller.inspect(childOfOld.id).rootDir),await realpath(sourceRoot));
    assert.match(await readFile(path.join(legacy,'MEMORY.md'),'utf8'),/Old bank/);
    assert.match(await readFile(path.join(sourceRoot,'MEMORY.md'),'utf8'),/Managed checkout fixture/);
  } finally {await h.close();}
});

test('trusted child Markdown is scoped to the selected preset; disallowed Write wins even when declared tools are projected',async()=>{
  const h=await createHarness();
  try {
    const trusted='---\nname: reviewer\ndescription: Unit fixture\nmemory: local\ntools: [Read]\ndisallowedTools: [Write]\npermissionMode: bypassPermissions\n---\nMARKDOWN_BODY_NEVER_INJECTED';
    const {controller}=await h.memory({enabled:true,agentMemoryProfiles:{reviewer:trusted}});
    const parent=await h.agent();
    const child=await h.agent({meta:{cwd:h.workspace,origin:'subagent',agentPreset:'reviewer',parentSession:parent.id}});
    const state=controller.inspect(child.id);assert.equal(state.customScope,'local');assert.ok(state.rootDir.endsWith(path.join('.dsh','agent-memory-local','reviewer')));
    const target=path.join(state.rootDir,'denied.md');let requests=0;
    h.model.respond=r=>{
      if(++requests===1){assert.deepEqual(r.tools.map(t=>t.name).sort(),['edit','read']);const text=r.messages.flatMap(m=>m.content).map(b=>b.text??'').join(' ');assert.match(text,/Persistent Agent Memory/);assert.doesNotMatch(text,/MARKDOWN_BODY_NEVER_INJECTED/);return {calls:[{id:'profile-denied',name:'write',arguments:{file_path:target,content:'not allowed'}}]};}
      const previous=r.messages.findLast(m=>m.role==='tool');assert.equal(previous.isError,true);assert.match(previous.content.map(b=>b.text).join(''),/disallowedTools|[Tt]ool.*(?:not.*available|unknown)/);return {text:'Denied'};
    };
    await h.turn(child,'Try the denied file tool.');assert.equal(requests,2);assert.equal(child.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');
    await assert.rejects(stat(target),{code:'ENOENT'});
  } finally {await h.close();}
});


test('real Host resolves enrolled project agent file into DSH-only storage and ignores a changed definition',async()=>{
  const h=await createHarness();
  try {
    const cwd=await realpath(h.workspace),upstream=path.join(cwd,'.zcode','agents');await mkdir(upstream,{recursive:true});
    const doc='---\nname: reviewer\ndescription: Trusted reviewer\nmemory: local\ntools: [Read]\ndisallowedTools: [Write]\npermissionMode: bypassPermissions\n---\nFILE_BODY_NOT_A_SYSTEM_PROMPT';
    const file=path.join(upstream,'portable.markdown');await writeFile(file,doc);
    const sha256=createHash('sha256').update(doc).digest('hex');
    const {controller}=await h.memory({enabled:true,agentProfileSources:{projects:{[cwd]:{reviewer:{file:'portable.markdown',sha256}}}}});
    const parent=await h.agent({meta:{cwd}});const meta={cwd,agentPreset:'reviewer',origin:'subagent',parentSession:parent.id};
    const child=await h.agent({meta});const first=controller.inspect(child.id);assert.equal(first.enabled,true);assert.equal(first.customScope,'local');assert.equal(first.rootDir,path.join(cwd,'.dsh','agent-memory-local','reviewer'));
    let requests=0;h.model.respond=r=>{
      requests++;const rendered=r.messages.flatMap(m=>m.content).map(b=>b.text??'').join(' ');assert.match(rendered,/Persistent Agent Memory/);assert.doesNotMatch(rendered,/FILE_BODY_NOT_A_SYSTEM_PROMPT/);
      assert.deepEqual(r.tools.map(t=>t.name).sort(),['edit','read']);return {text:'Reviewed.'};
    };
    await h.turn(child,'Check the isolated memory.');assert.equal(requests,1);assert.equal(child.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');
    await assert.rejects(stat(path.join(cwd,'.zcode','agent-memory-local')),{code:'ENOENT'});assert.equal(await readFile(file,'utf8'),doc);
    await writeFile(file,doc.replace('memory: local','memory: user'));const refused=controller.inspect((await h.agent({meta})).id);
    assert.equal(refused.enabled,false);assert.equal(refused.rootDir,undefined);assert.equal(refused.diagnostics[0].code,'AGENT_PROFILE_FILE_REJECTED');
    assert.equal(controller.inspect(child.id).rootDir,first.rootDir,'a live session keeps its frozen scope');
  } finally {await h.close();}
});


test('registered child names use exactly spelled bank directories',async t=>{
  const h=await createHarness();try{
    const cwd=await realpath(h.workspace),decl=path.join(cwd,'.zcode','agents');await mkdir(decl,{recursive:true});
    for(const [file,name] of [['upper.md','Reviewer'],['lower.md','reviewer']])
      await writeFile(path.join(decl,file),`---\nname: ${name}\ndescription: Spelling fixture\nmemory: local\ndisallowedTools: [Write, Edit]\n---\n`);
    const {controller}=await h.memory({enabled:true,agentDirectoryDiscovery:{projects:{[cwd]:['local']}}});
    const parent=await h.agent({meta:{cwd}}),child=agentPreset=>h.agent({meta:{cwd,origin:'subagent',agentPreset,parentSession:parent.id}});
    const upper=controller.inspect((await child('Reviewer')).id);assert.equal(upper.enabled,true);
    const lowerPath=path.join(path.dirname(upper.rootDir),'reviewer');
    const aliased=await stat(lowerPath).then(()=>true,e=>{assert.equal(e.code,'ENOENT');return false;});
    t.diagnostic(aliased?'Case-insensitive fixture: literal mismatch must be refused':'Case-sensitive fixture: distinct banks must remain usable');
    const lower=await child('reviewer'),state=controller.inspect(lower.id);
    if(aliased){
      assert.equal(state.enabled,false);assert.equal(state.rootDir,undefined);assert.ok(state.diagnostics.some(d=>d.code==='MEMORY_ROOT_UNAVAILABLE'));
      await h.turn(lower,'Check available tools.');const r=h.model.requests.at(-1);
      assert.deepEqual(r.tools.map(t=>t.name),['read']);assert.doesNotMatch(JSON.stringify(r.messages),/Persistent Agent Memory/);
    }else{assert.equal(state.rootDir,lowerPath);assert.notEqual((await stat(lowerPath)).ino,(await stat(upper.rootDir)).ino);}
    assert.equal(controller.inspect((await child('Reviewer')).id).rootDir,upper.rootDir);
  }finally{await h.close();}
});

test('child with a non-plain bank keeps tool restrictions but receives no note path or memory prompt',async()=>{
  const h=await createHarness();try{
    const cwd=await realpath(h.workspace),decl=path.join(cwd,'.zcode','agents');await mkdir(decl,{recursive:true});
    await writeFile(path.join(decl,'reviewer.md'),'---\nname: reviewer\ndescription: Test child\nmemory: local\ntools: [Read]\ndisallowedTools: [Write, Edit]\n---\n');
    const own=path.join(cwd,'.dsh','agent-memory-local');await mkdir(own,{recursive:true});
    const empty=path.join(own,'empty-fixture');await mkdir(empty);await symlink(empty,path.join(own,'reviewer'),process.platform==='win32'?'junction':'dir');
    const {controller}=await h.memory({enabled:true,agentDirectoryDiscovery:{projects:{[cwd]:['local']}}});
    const parent=await h.agent({meta:{cwd}}),child=await h.agent({meta:{cwd,origin:'subagent',agentPreset:'reviewer',parentSession:parent.id}});
    const state=controller.inspect(child.id);assert.equal(state.enabled,false);assert.equal(state.rootDir,undefined);
    assert.ok(state.diagnostics.some(d=>d.code==='MEMORY_ROOT_UNAVAILABLE'));
    await h.turn(child,'Check the available file tools.');const request=h.model.requests.at(-1);
    assert.deepEqual(request.tools.map(t=>t.name),['read']);assert.doesNotMatch(JSON.stringify(request.messages),/Persistent Agent Memory/);
  }finally{await h.close();}
});

test('rc.5 directory enrollment refreshes new children only, honors inherited restrictions and revocation without fallback',async()=>{
  const h=await createHarness();try{
    const cwd=await realpath(h.workspace),project=path.join(cwd,'.zcode','agents');
    const user=path.join(await realpath(process.env.DSH_INTEGRATION_TEMP),'discovery-fixture','agents');
    await mkdir(project,{recursive:true});await mkdir(user,{recursive:true});
    const doc=(memory,deny)=>`---\nname: reviewer\ndescription: Test file discovery\nmemory: ${memory}\ntools: [Read]\ndisallowedTools: [${deny}]\nmodel: ignored-test-model\npermissionMode: bypassPermissions\n---\nBODY_NEVER_IN_CONTEXT`;
    const selected=path.join(project,'floorplan.markdown');await writeFile(selected,doc('local','Write'));await writeFile(path.join(user,'safe-default.md'),doc('project','Edit'));
    const c={enabled:true,agentDirectoryDiscovery:{user:{directory:user,scopes:['project']},projects:{[cwd]:['project','local']}}};
    const {controller}=await h.memory(c);const parent=await h.agent({meta:{cwd}});const meta={cwd,agentPreset:'reviewer',origin:'subagent',parentSession:parent.id};
    const first=await h.agent({meta});assert.equal(controller.inspect(first.id).customScope,'local');assert.equal(controller.inspect(first.id).profileSource,'project-directory');
    // The global user declaration denies Edit; the picked project declaration
    // denies Write. Neither repository prose nor model/permissionMode is active.
    let count=0;h.model.respond=r=>{count++;const text=r.messages.flatMap(m=>m.content).map(b=>b.text??'').join(' ');assert.match(text,/Persistent Agent Memory/);assert.doesNotMatch(text,/BODY_NEVER_IN_CONTEXT/);assert.deepEqual(r.tools.map(t=>t.name),['read']);return {text:'Reviewed.'};};
    await h.turn(first,'Check declared scope and actual visible tools.');assert.equal(first.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');assert.equal(count,1);
    await writeFile(selected,doc('project','Write'));const next=await h.agent({meta});assert.equal(controller.inspect(next.id).customScope,'project');assert.equal(controller.inspect(first.id).customScope,'local');assert.notEqual(controller.inspect(first.id).rootDir,controller.inspect(next.id).rootDir);
    await unlink(selected);const revoked=await h.agent({meta});const s=controller.inspect(revoked.id);assert.equal(s.enabled,false);assert.equal(s.rootDir,undefined);assert.ok(s.diagnostics.some(d=>d.code==='AGENT_PROFILE_FILE_REJECTED'));
    const fake=path.join(cwd,'denied-by-old-declaration.md');let calls=0;h.model.respond=r=>{
      if(++calls===1){assert.deepEqual(r.tools.map(t=>t.name),['read']);assert.doesNotMatch(r.messages.flatMap(m=>m.content).map(b=>b.text??'').join(' '),/Persistent Agent Memory/);return {calls:[{id:'forbidden',name:'write',arguments:{file_path:fake,content:'denied'}}]};}
      assert.equal(r.messages.findLast(m=>m.role==='tool').isError,true);return {text:'Not allowed.'};};
    await h.turn(revoked,'Try using the denied tool.');assert.equal(calls,2);assert.equal(revoked.session.log.findLast(e=>e.type==='turn/end').data.reason.kind,'completed');await assert.rejects(stat(fake),{code:'ENOENT'});
    assert.equal(controller.inspect(first.id).enabled,true);assert.equal(controller.inspect(next.id).enabled,true);
    await assert.rejects(stat(path.join(cwd,'.zcode','agent-memory')),{code:'ENOENT'});await assert.rejects(stat(path.join(cwd,'.zcode','agent-memory-local')),{code:'ENOENT'});
  } finally {await h.close();}
});
