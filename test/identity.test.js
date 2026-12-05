import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { realpath,mkdtemp,mkdir,writeFile,readFile,rm,symlink,link } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolveProjectMemoryBinding,resolveAgentMemoryBinding,resolveDiscoveredAgentMemoryBinding,guardAgentMemoryTools } from '../src/dsh/identity.js';
import { resolveProjectMemoryRoot } from '../src/storage.js';

const agent=(cwd,other={})=>({id:'child-a',session:{id:'child-a',header:{cwd,...other}}});
const quiet={get(){return undefined;},agents:{list:()=>[]}};
async function env(t){
  const tmp=await realpath(os.tmpdir());const owned=await mkdtemp(path.join(tmp,'identity-unit-'));const storageRoot=path.join(owned,'private');
  t.after(async()=>{assert.equal(path.dirname(owned),tmp);assert.ok(path.basename(owned).startsWith('identity-unit-'));await rm(owned,{recursive:true,force:true});});
  const owner=path.join(owned,'A','repo'),copy=path.join(owned,'B','repo');await mkdir(owner,{recursive:true});await mkdir(copy,{recursive:true});
  const run=(cwd, projectMemoryBindings={},ctx=quiet,legacyBindingPolicy)=>resolveProjectMemoryBinding({ctx,agent:agent(cwd),config:{projectMemoryBindings,legacyBindingPolicy},storageRoot});
  const root=(workspacePath,workspaceIdentity)=>resolveProjectMemoryRoot({workspacePath,workspaceIdentity,storageRoot});return {root,run,owner,copy,storageRoot};
}

test('without trusted ownership, same-name workspaces remain separate; a configured identity is exact-keyed',async t=>{
  const x=await env(t);const left=await x.run(x.owner),right=await x.run(x.copy);assert.notEqual(x.root(left.workspacePath),x.root(right.workspacePath));
  assert.equal(right.source,'session-cwd');
  const map={ [x.owner]:{workspaceIdentity:'fixed-identity'},[x.copy]:{projectDirectory:x.owner} };
  const personal=await x.run(x.owner,map),copy=await x.run(x.copy,map);
  assert.equal(personal.workspaceIdentity,'fixed-identity');assert.equal(copy.workspacePath,x.owner);assert.equal(copy.workspaceIdentity,'fixed-identity');
  const outsider=await x.run(path.join(x.copy,'child'),map);assert.equal(outsider.source,'session-cwd');
});

test('changing a binding cannot hide, move, or silently merge private legacy notes',async t=>{
  const x=await env(t);const map={[x.copy]:{projectDirectory:x.owner},[x.owner]:{workspaceIdentity:'project-key'}};
  const make=async(root,name,value)=>{await mkdir(root,{recursive:true});await writeFile(path.join(root,name),value);};
  await make(x.root(x.owner),'owner.md','old-owner');await make(x.root(x.owner,'project-key'),'other.md','other-bank');
  const own=await x.run(x.owner,map);assert.equal(own.workspaceIdentity,'project-key');assert.equal(own.diagnostics[0].code,'LEGACY_LIBRARY_PRESERVED');
  const fresh=await x.run(x.copy,map);assert.equal(fresh.workspaceIdentity,'project-key');assert.equal(fresh.workspacePath,x.owner);
  await make(x.root(x.copy),'nested-notes','original-checkout');const source=await x.run(x.copy,map);
  assert.equal(source.source,'explicit');assert.equal(source.workspacePath,x.owner);assert.equal(source.diagnostics[0].code,'LEGACY_LIBRARY_PRESERVED');
  const old=await x.run(x.copy,map,quiet,'keep');assert.equal(old.workspacePath,x.copy);assert.equal(old.diagnostics[0].code,'LEGACY_MEMORY_RETAINED');
  assert.equal(await readFile(path.join(x.root(x.copy),'nested-notes'),'utf8'),'original-checkout');
  assert.equal(await readFile(path.join(x.root(x.owner),'owner.md'),'utf8'),'old-owner');
  assert.equal(await readFile(path.join(x.root(x.owner,'project-key'),'other.md'),'utf8'),'other-bank');
});

test('invalid path, inconsistent identities and cancelled lookup do not select another bank',async t=>{
  const x=await env(t);
  for(const map of [{[x.copy]:{projectDirectory:'repo'}},{[x.copy]:{projectDirectory:x.owner,workspaceIdentity:'unshared'}},{[x.copy]:{projectDirectory:x.owner},[x.owner]:{projectDirectory:x.copy}}]){
    const r=await x.run(x.copy,map);assert.deepEqual([r.workspacePath,r.source,r.diagnostics[0].code],[x.copy,'session-cwd','PROJECT_BINDING_REJECTED']);
  }
  await assert.rejects(resolveProjectMemoryBinding({ctx:quiet,agent:agent(x.copy),storageRoot:x.storageRoot,signal:AbortSignal.abort()}),{name:'AbortError'});
});

const profile='---\nname: reviewer\ndescription: Testing memory only\nmemory: local\ntools: [Read]\ndisallowedTools: [Write]\npermissionMode: bypassPermissions\n---\nNOT A SYSTEM PROMPT';
const makeConfig=fields=>({customAgents:{},agentMemoryProfiles:{reviewer:profile},...fields});
test('trusted frontmatter is memory-only, selects child scope, intersects lists, and explicit denial wins',()=>{
  const child=agent('/data',{origin:'subagent',agentPreset:'reviewer'});
  const out=resolveAgentMemoryBinding({agent:child,config:makeConfig()});assert.equal(out.key,'reviewer');assert.equal(out.scope,'local');
  assert.deepEqual(out.allowedTools,['read','write','edit']);assert.deepEqual(out.deniedTools,['write']);assert.equal(out.permissionMode,undefined);assert.equal(out.systemPrompt,undefined);
  let callback,mask,released=0;child.ctx={tools:{definitions:()=>['read','write','edit','bash'].map(name=>({name})),restrict:f=>{mask=f;return ()=>released++;},guard:fn=>{callback=fn;return ()=>released++;}}};
  const release=guardAgentMemoryTools(child,out.deniedTools,out.allowedTools);assert.deepEqual(mask,{deny:['write','bash']});assert.ok(callback({name:'write'}));assert.ok(callback({name:'bash'}));assert.equal(callback({name:'edit'}),undefined);release();assert.equal(released,2);
  const conflict=resolveAgentMemoryBinding({agent:child,config:makeConfig({customAgents:{reviewer:'project'}})});assert.equal(conflict.scope,'project');assert.ok(conflict.diagnostics.length);
  const id=resolveAgentMemoryBinding({agent:child,config:makeConfig({customAgents:{[child.id]:'user'}})});assert.equal(id.key,child.id);assert.equal(id.scope,'user');assert.deepEqual(id.deniedTools,['write']);
  const preserved=resolveAgentMemoryBinding({agent:child,config:{customAgents:{reviewer:'project'},agentMemoryProfiles:{[child.id]:profile}}});assert.equal(preserved.key,'reviewer');assert.equal(preserved.scope,'project');assert.ok(preserved.diagnostics.length);
  const main=resolveAgentMemoryBinding({agent:agent('/data',{agentPreset:'reviewer'}),config:makeConfig()});assert.equal(main.scope,undefined);
});

test('invalid scopes, names, duplicate fields, rules or aliases cannot widen memory capabilities',()=>{
  const child=agent('/data',{origin:'subagent',agentPreset:'reviewer'});
  for(const body of ['/tmp/reviewer.md',profile.replace('memory: local','memory: all'),profile.replace('memory: local','memory: user\nmemory: project'),profile.replace('description: Testing memory only','description:'),profile.replace('[Write]','["Bash(rm *)"]'), profile.replace('memory: local','memory: &here local\nother: *here')]) {
    const r=resolveAgentMemoryBinding({agent:child,config:{agentMemoryProfiles:{reviewer:body}}});assert.equal(r.scope,undefined);assert.equal(r.diagnostics[0].code,'INVALID_AGENT_MEMORY_PROFILE');
  }
});


const digest = content=>createHash('sha256').update(content).digest('hex');
const childIn = (cwd,agentPreset='reviewer')=>agent(cwd,{origin:'subagent',agentPreset});
const docFor = (scope,body='INERT BODY')=>`---\nname: reviewer\ndescription: Safe test definition\nmemory: ${scope}\ntools: [Read]\ndisallowedTools: [Write]\npermissionMode: bypassPermissions\n---\n${body}`;

async function trustedFileFixture(t) {
  const x=await env(t),userDirectory=path.join(x.storageRoot,'agents'), projectDirectory=path.join(x.owner,'.zcode','agents');
  await mkdir(userDirectory,{recursive:true});await mkdir(projectDirectory,{recursive:true});
  const user=docFor('user'),project=docFor('local');
  const uf='different-user-name.markdown',pf='different-project-name.md';
  await writeFile(path.join(userDirectory,uf),user);await writeFile(path.join(projectDirectory,pf),project);
  const users={reviewer:{file:uf,sha256:digest(user)}},projects={[x.owner]:{reviewer:{file:pf,sha256:digest(project)}}};
  const config={agentProfileSources:{userDirectory,users,projects}};
  const run=(who,settings=config,signal)=>resolveDiscoveredAgentMemoryBinding({agent:who,config:settings,signal});
  return {...x,userDirectory,projectDirectory,uf,pf,user,project,config,run};
}

test('enrolled direct user/project files bind by declared name, with project precedence and no implication of workspace trust',async t=>{
  const x=await trustedFileFixture(t);
  const picked=await x.run(childIn(x.owner));assert.deepEqual([picked.scope,picked.key,picked.profileSource],['local','reviewer','project-file']);
  assert.deepEqual(picked.deniedTools,['write']);assert.deepEqual(picked.allowedTools,['read','write','edit']);
  assert.equal(picked.systemPrompt,undefined);assert.equal(picked.permissionMode,undefined);
  assert.equal((await x.run(childIn(x.copy))).profileSource,'user-file');assert.equal((await x.run(childIn(x.copy))).scope,'user');
  assert.equal((await x.run(agent(x.owner,{agentPreset:'reviewer'}))).scope,undefined);
  assert.equal((await x.run(childIn(x.owner),{})).scope,undefined);
  assert.equal((await x.run(childIn(x.owner,'not-enrolled'))).scope,undefined);
  await assert.rejects(x.run(childIn(x.owner),x.config,AbortSignal.abort()),{name:'AbortError'});
});

test('file trust is pinned to bytes; a missing or replaced project file does not activate a lower-priority user bank',async t=>{
  const x=await trustedFileFixture(t),who=childIn(x.owner);await writeFile(path.join(x.projectDirectory,x.pf),x.project+'modified');
  const stale=await x.run(who);assert.equal(stale.scope,undefined);assert.equal(stale.diagnostics[0].code,'AGENT_PROFILE_FILE_REJECTED');
  const nameMismatch=x.project.replace('name: reviewer','name: impostor');await writeFile(path.join(x.projectDirectory,x.pf),nameMismatch);
  const input=structuredClone(x.config);input.agentProfileSources.projects[x.owner].reviewer.sha256=digest(nameMismatch);
  assert.equal((await x.run(who,input)).scope,undefined);
  input.agentProfileSources.projects[x.owner].reviewer.file='missing.md';assert.equal((await x.run(who,input)).scope,undefined);
  assert.equal((await x.run(childIn(x.copy))).scope,'user');
});

test('nested/redirected files, hardlinks, memory indexes, special names and oversized declarations fail closed',async t=>{
  const x=await trustedFileFixture(t),who=childIn(x.owner),bucket=x.projectDirectory,outside=path.join(x.copy,'outside.md');
  await writeFile(outside,x.project);await symlink(outside,path.join(bucket,'symlink.md'));await link(outside,path.join(bucket,'hardlink.md'));
  await writeFile(path.join(bucket,'MEMORY.md'),x.project);const giant=x.project+'z'.repeat(64*1024);await writeFile(path.join(bucket,'large.md'),giant);
  const guesses=[['../outside.md',x.project],['hardlink.md',x.project],['symlink.md',x.project],['MEMORY.md',x.project],['NUL.md',x.project],['large.md',giant],['nested/item.md',x.project]];
  for(const [file,text] of guesses){const input=structuredClone(x.config);input.agentProfileSources.projects[x.owner].reviewer={file,sha256:digest(text)};
    const out=await x.run(who,input);assert.equal(out.scope,undefined,file);assert.equal(out.diagnostics[0].code,'AGENT_PROFILE_FILE_REJECTED',file);}
  const physical=path.join(x.copy,'actual','agents');await mkdir(physical,{recursive:true});await writeFile(path.join(physical,'a.md'),x.user);
  const alias=path.join(x.copy,'alias');await symlink(path.dirname(physical),alias,'dir');
  const cfg={agentProfileSources:{userDirectory:path.join(alias,'agents'),users:{reviewer:{file:'a.md',sha256:digest(x.user)}}}};
  assert.equal((await x.run(who,cfg)).scope,undefined);
});

test('trusted files do not switch existing explicit stores or lift an existing tool restriction',async t=>{
  const x=await trustedFileFixture(t),settings={...x.config,customAgents:{reviewer:'project'},agentMemoryProfiles:{reviewer:docFor('local').replace('[Write]','[Edit]')}};
  const selected=await x.run(childIn(x.owner),settings);assert.equal(selected.scope,'project');assert.deepEqual(selected.deniedTools,['edit','write']);assert.ok(selected.diagnostics.some(x=>x.code==='AGENT_SCOPE_CONFLICT'));
});
