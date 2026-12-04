import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdir,realpath,writeFile,readFile,stat } from 'node:fs/promises';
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
    const old=await h.agent({meta:{cwd:managed.path}});assert.equal(await realpath(controller.inspect(old.id).rootDir),await realpath(legacy));
    const childOfOld=await h.agent({meta:{cwd:nested.path}});assert.equal(await realpath(controller.inspect(childOfOld.id).rootDir),await realpath(legacy));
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
