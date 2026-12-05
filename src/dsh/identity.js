// SPDX-License-Identifier: Apache-2.0
// Identity adapter only. Never changes cwd, creates a worktree, migrates a note,
// executes Git/hooks, or discovers agent instructions from model-controlled files.
import path from 'node:path';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { resolveProjectMemoryRoot } from '../storage.js';

const SCOPES = new Set(['user', 'project', 'local']);
const own = (obj, key) => typeof key === 'string' && obj != null && Object.hasOwn(obj, key);
const diagnostic = (code, message) => ({ code, message });
const isMissing = err => err?.code === 'ENOENT';
const key = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const equal = (a, b) => key(a) === key(b);
const inside = (p, parent) => { const r = path.relative(key(parent), key(p)); return r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };
const abs = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
const toolAliases = new Map([['read',['read']],['write',['write']],['edit',['edit']],['glob',['glob']],['grep',['grep']],['bash',['bash','pwsh']],['agent',['subagent','subagent_fork']]]);

// Parse only the memory declaration from explicitly enrolled Markdown. Never
// follow references or act on prose, model choices, or permissionMode.
// Tool-specific rules (e.g. Bash(rm ...)) are not DSH predicates: reject the
// binding rather than quietly dropping such a prohibition.
function parseDefinition(text, selector, namedFile = false) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > PROFILE_BYTES) throw new Error('Expected a trusted inline Markdown agent definition of at most 64 KiB');
  const front = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/u.exec(text);
  if (!front) {
    // Ordinary documentation in an authorized directory is not a definition.
    if(selector!==undefined && !namedFile && !/^\uFEFF?---(?:\s|$)/u.test(text))return null;
    throw new Error('Missing Markdown frontmatter');
  }
  const doc = parseDocument(front[1], { schema:'core', uniqueKeys:true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid or unsupported YAML frontmatter');
  const values = doc.toJS({ maxAliasCount:0 });
  // Other agents do not participate in this child's memory contract. Ignore
  // their scope, unsupported tools, missing description, and inert body.
  if(selector!==undefined && typeof values?.name==='string' && values.name.trim()!==selector)return null;
  if(selector!==undefined && !namedFile && values?.name===undefined)return null;
  if (!values || typeof values.name !== 'string' || !values.name.trim() || typeof values.description !== 'string' || !values.description.trim()) throw new Error('Agent frontmatter requires a name and description');
  if (own(values,'memory') && !SCOPES.has(values.memory)) throw new Error('Agent memory must be user, project or local');
  function namesOf(list) {
    const names = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[,\s]+/u).filter(Boolean) : undefined;
    if (!names || names.some(n => typeof n !== 'string' || !/^[\w-]+$/u.test(n))) throw new Error('Unsupported tool-list rule: use explicit DSH tool names');
    return [...new Set(names.flatMap(n => toolAliases.get(n.toLowerCase()) ?? [n.toLowerCase()]))];
  }
  const denied = values.disallowedTools === undefined ? [] : namesOf(values.disallowedTools);
  const allowed = values.tools === undefined ? undefined : [...new Set([...namesOf(values.tools),...(values.memory ? ['write','edit'] : [])])];
  return { name:values.name.trim(), scope:values.memory, deniedTools:denied, allowedTools:allowed };
}

export function resolveAgentMemoryBinding({ agent, config = {} }) {
  const header = agent.session.header;
  const legacy = config.customAgents ?? {};
  const profiles = header.origin === 'subagent' ? config.agentMemoryProfiles ?? {} : {};
  const select = [...new Set([agent.id,header.agentPreset].filter(n=>typeof n==='string'))];
  const legacyKey = select.find(n => own(legacy,n));
  const profileKeys = select.filter(n => own(profiles,n));
  // An existing 0.2.1 mapping owns any notes already under its exact selector;
  // even an explicit new ID definition must not silently switch that folder.
  const selector = legacyKey ?? profileKeys[0];
  if (!selector) return { key:undefined, scope:undefined, deniedTools:[], diagnostics:[] };
  const direct = legacyKey ? legacy[legacyKey] : undefined;
  try {
    const parsed=profileKeys.map(n=>parseDefinition(profiles[n]));
    const selected=parsed[0];
    const limits=parsed.reduce(withRestrictions,{deniedTools:[]});
    return { key:selector, scope:direct ?? selected?.scope, ...limits,
      diagnostics: direct && selected?.scope && (direct !== selected.scope || selector!==profileKeys[0]) ? [diagnostic('AGENT_SCOPE_CONFLICT','The existing explicit DSH custom-agent memory binding was retained; the imported binding differs.')] : [] };
  } catch (err) {
    return { key:selector, scope:undefined, deniedTools:[], diagnostics:[diagnostic('INVALID_AGENT_MEMORY_PROFILE', `Skipped agent memory: ${err.message}`)] };
  }
}

const PROFILE_BYTES = 64 * 1024;

function sameProfileFile(a,b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n && a.dev === b.dev &&
    a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Shared fd-bound file read. A pin and a directory grant differ only in which
// file(s) may be read; neither may follow an alias, import prose, or race a swap.
const PROFILE_COUNT=256, PROFILE_TOTAL_BYTES=2*1024*1024;
const limitError=()=>Object.assign(new Error('Agent discovery exceeded its directory budget'),{code:'AGENT_SCAN_LIMIT'});
const validBasename = file => typeof file==='string' && Buffer.byteLength(file)<=255 && /^[^./\\][^/\\]*\.(?:md|markdown)$/iu.test(file) &&
  !/[\x00-\x1f\x7f<>:"|?*]/u.test(file) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(file) && !/^memory\.(md|markdown)$/iu.test(file);
async function checkAgentDirectory(directory) {
  if(!abs(directory)||path.basename(directory)!=='agents'||path.normalize(directory)!==directory||await realpath(directory)!==directory)throw new Error('Expected a physical absolute agents directory');
  const st=await lstat(directory,{bigint:true});if(!st.isDirectory())throw new Error('Expected a regular agents directory');return st;
}
async function readAgentBytes(directory,file,signal,budget) {
  signal?.throwIfAborted();
  if(!validBasename(file))throw new Error('Invalid regular agent Markdown basename');
  const target=path.join(directory,file);
  if(await realpath(target)!==target)throw new Error('Refusing an aliased definition');
  const before=await lstat(target,{bigint:true});
  if(!before.isFile()||before.nlink!==1n||(!budget && before.size<=0n)||before.size>BigInt(PROFILE_BYTES))throw new Error('Expected a regular Markdown file with one link and at most 64 KiB');
  if(budget && (budget.remaining-=Number(before.size))<0)throw limitError();
  const handle=await open(target,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    if(!sameProfileFile(before,await handle.stat({bigint:true})))throw new Error('The agent definition changed during open');
    const buffer=Buffer.alloc(Number(before.size));
    for(let offset=0;offset<buffer.length;){
      signal?.throwIfAborted();const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);
      if(!bytesRead)throw new Error('The agent definition changed while reading');offset+=bytesRead;
    }
    if(!sameProfileFile(before,await handle.stat({bigint:true}))||!sameProfileFile(before,await lstat(target,{bigint:true}))||await realpath(target)!==target)throw new Error('The agent definition changed while reading');
    signal?.throwIfAborted();return buffer;
  } finally { await handle.close(); }
}
const utf8=bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes);
async function readPinnedAgentFile(directory,grant,signal) {
  if(typeof grant?.sha256!=='string'||!/^[a-f\d]{64}$/iu.test(grant.sha256))throw new Error('A pinned SHA-256 is required');
  await checkAgentDirectory(directory);const bytes=await readAgentBytes(directory,grant.file,signal);
  if(createHash('sha256').update(bytes).digest('hex')!==grant.sha256.toLowerCase())throw new Error('The agent definition does not match its approved SHA-256');
  return parseDefinition(utf8(bytes));
}

// Immutable session cwd is the lookup key; enrollment is never inherited from
// an ancestor or another project. Keep case aliases/duplicate grants ambiguous.
function projectGrant(projects,cwd){
  const matches=Object.entries(projects??{}).filter(([directory])=>abs(directory)&&equal(directory,cwd));
  if(matches.length>1)throw new Error('Ambiguous authorized workspace paths');
  if(!matches.length)return undefined;
  const [directory,value]=matches[0];if(path.normalize(directory)!==directory||directory!==cwd)throw new Error('Expected the exact physical workspace path');
  return value;
}
async function discoverInDirectory(directory,scopes,selector,signal){
  if(!Array.isArray(scopes)||!scopes.length||scopes.some(s=>!SCOPES.has(s)))throw new Error('No authorized agent memory scopes for this directory');
  const before=await checkAgentDirectory(directory),dir=await opendir(directory);
  let count=0,found=null;const budget={remaining:PROFILE_TOTAL_BYTES};
  for await(const entry of dir){
    signal?.throwIfAborted();if(++count>PROFILE_COUNT)throw limitError();
    if(entry.isDirectory()||!validBasename(entry.name))continue;
    const namedFile=path.parse(entry.name).name===selector;
    // An unreadable Markdown candidate can declare any name (the filename is
    // not necessarily the name). Fail closed rather than fall through to a
    // broader bank based on an incomplete scan. Non-profile docs are ignored.
    const bytes=await readAgentBytes(directory,entry.name,signal,budget);
    const definition=parseDefinition(utf8(bytes),selector,namedFile);
    if(!definition)continue;
    if(found)throw new Error('Multiple definitions declare the selected agent in the same authorized directory');
    found=definition;
  }
  const after=await checkAgentDirectory(directory);
  if(before.dev!==after.dev||before.ino!==after.ino||before.ctimeNs!==after.ctimeNs||before.mtimeNs!==after.mtimeNs)throw new Error('Agent directory changed during discovery');
  signal?.throwIfAborted();return found;
}
function withRestrictions(base,definition) {
  if(!definition)return base;
  const limits=[base.allowedTools,definition.allowedTools].filter(a=>a!==undefined);
  return {...base,deniedTools:[...new Set([...base.deniedTools,...definition.deniedTools])],
    allowedTools:limits.length?limits[0].filter(x=>limits.every(a=>a.includes(x))):undefined};
}
function chooseBinding(base,definition,selector,profileSource){
  return {...base,key:base.key??selector,scope:base.scope??definition.scope,profileSource,
    diagnostics:base.scope && definition.scope && base.scope!==definition.scope
      ? [...base.diagnostics,diagnostic('AGENT_SCOPE_CONFLICT','The existing explicit DSH memory scope was retained instead of changing the note directory.')]:base.diagnostics};
}
// A live plugin generation knows that a project override once existed. A deletion
// must not silently unmask a broader fallback. No payload, paths into other banks,
// credentials or persisted state. Replacing the Host config releases this memory.
const projectSelections=new WeakMap();
function projectHistory(config,cwd) {
  let projects=projectSelections.get(config);if(!projects)projectSelections.set(config,projects=new Map());
  let known=projects.get(cwd);if(!known)projects.set(cwd,known=new Map());return known;
}
export async function resolveDiscoveredAgentMemoryBinding({agent,config={},signal}) {
  signal?.throwIfAborted();const previous=resolveAgentMemoryBinding({agent,config});const {origin,agentPreset:selector,cwd}=agent.session.header;
  if(origin!=='subagent'||typeof selector!=='string'||!selector||!abs(cwd)||previous.key&&!previous.scope)return previous;
  const pins=config.agentProfileSources??{},grants=config.agentDirectoryDiscovery??{};
  let protectedBinding=previous,known;
  try{
    const pinnedProject=projectGrant(pins.projects,cwd),projectPin=own(pinnedProject,selector),userPin=own(pins.users,selector);
    // Pins are per-agent, independent approvals; directory discovery never
    // substitutes a failed pin. Project sets the scope; both explicit denials hold.
    if(projectPin||userPin){
      known=projectHistory(config,projectPin?cwd:pins.userDirectory);
      let definition,fileRestrictions={deniedTools:[]};
      for(const [directory,grant] of [[pins.userDirectory,userPin?pins.users[selector]:null],[path.join(cwd,'.zcode','agents'),projectPin?pinnedProject[selector]:null]]){
        if(!grant)continue;
        definition=await readPinnedAgentFile(directory,grant,signal);
        if(definition.name!==selector)throw new Error('Agent frontmatter name must match the enrolled preset');
        fileRestrictions=withRestrictions(fileRestrictions,definition);
        protectedBinding=withRestrictions(protectedBinding,definition);
      }
      // Pinned entries are already bounded by the explicit per-selector config.
      known.set(selector,fileRestrictions);
      return chooseBinding(protectedBinding,definition,selector,projectPin?'project-file':'user-file');
    }
    const project=projectGrant(grants.projects,cwd),user=grants.user,hasUser=!!(user?.directory&&user.scopes?.length);
    // Schemastery materializes missing objects/arrays as {scopes: []}/{}.
    if(project===undefined && !hasUser)return previous;
    if(!/^[a-zA-Z0-9_-]+$/u.test(selector))throw new Error('Directory discovery requires an unambiguous DSH agent key');
    known=project===undefined?null:projectHistory(config,cwd);
    const fallback=hasUser?await discoverInDirectory(user.directory,user.scopes,selector,signal):null;
    // Only restrictions, never an unapproved user bank, can accompany a project override.
    protectedBinding=withRestrictions(protectedBinding,fallback);
    if(known){
      const higher=await discoverInDirectory(path.join(cwd,'.zcode','agents'),project,selector,signal);
      if(higher){
        protectedBinding=withRestrictions(protectedBinding,higher);
        // Presence, even without memory, is an explicit project decision. Keep
        // only its restriction facts (not Markdown) to protect the next Session.
        if(!known.has(selector)&&known.size>=PROFILE_COUNT)throw limitError();
        const current=withRestrictions({deniedTools:higher.deniedTools,allowedTools:higher.allowedTools},fallback);
        if(!higher.scope||!project.includes(higher.scope)){
          known.set(selector,withRestrictions(current,known.get(selector)));
          throw new Error('Selected project agent has no authorized memory scope');
        }
        known.set(selector,current);
        return chooseBinding(protectedBinding,higher,selector,'project-directory');
      }
      if(known.has(selector))throw new Error('Previously selected project definition is missing; not falling back to another bank');
    }
    if(!fallback)return previous;
    if(!fallback.scope || !user.scopes.includes(fallback.scope))throw new Error('Selected user agent has no authorized memory scope');
    // At cold start, deletion and first-time absence are indistinguishable. Never
    // open the cross-project user bank solely because a higher definition is absent.
    if(project!==undefined && (!project.includes(fallback.scope)||fallback.scope==='user'))throw new Error('No authorized project declaration permits fallback to this bank');
    return chooseBinding(protectedBinding,fallback,selector,'user-directory');
  }catch(error){
    signal?.throwIfAborted();const detail=error.code==='ENOENT'?'The authorized file or directory is missing.':error.code==='AGENT_SCAN_LIMIT'?error.message:error.code?'Could not safely read the agent definition.':error.message;
    return {...withRestrictions(protectedBinding,known?.get(selector)),key:previous.key??selector,scope:undefined,diagnostics:[...previous.diagnostics,diagnostic('AGENT_PROFILE_FILE_REJECTED',`Skipped file-based agent memory: ${detail}`)]};
  }
}

export function guardAgentMemoryTools(agent, deniedTools = [], allowedTools) {
  if (!deniedTools.length && allowedTools===undefined) return () => {};
  const deny = new Set(deniedTools), allow=allowedTools===undefined ? undefined : new Set(allowedTools);
  const tools=agent.ctx.tools;
  const reason=name=>deny.has(name) ? 'Denied by the trusted agent memory profile (disallowedTools).'
    : allow && !allow.has(name) ? 'Not admitted by the trusted agent memory profile tool list.' : undefined;
  // Hide known global names before the prompt is rendered. Restrict() cannot
  // name a scope-local-only tool, or the reserved PTC transport, so the guard
  // also enforces the intersection for scoped, newly registered and dynamic tools.
  const hide=tools.definitions().map(t=>t.name).filter(n=>n!=='run_code' && reason(n.toLowerCase()));
  const releaseMask=hide.length?tools.restrict({deny:hide}):()=>{};
  try {
    const releaseGuard=tools.guard(exec=>reason(exec.name.toLowerCase()));
    return ()=>{try{releaseGuard();}finally{releaseMask();}};
  } catch(err) {releaseMask();throw err;}
}

async function plainDirectory(p) {
  const st = await lstat(p);
  return st.isDirectory() && !st.isSymbolicLink() && equal(await realpath(p),p);
}
async function smallGitFile(p) {
  // The inspected files are Git's one-line pointers, never contents of a worktree
  // document or script. Do not follow symlinks, special files, or giant payloads.
  const s = await lstat(p);
  if (!s.isFile() || s.isSymbolicLink() || s.size > 8192) return null;
  const h = await open(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const t = await h.stat();
    if (!t.isFile() || t.size > 8192 || s.dev !== t.dev || s.ino !== t.ino) return null;
    const buf = Buffer.alloc(8193);
    const {bytesRead} = await h.read(buf,0,buf.length,0);
    if (bytesRead !== t.size) return null;
    const value=buf.toString('utf8',0,bytesRead).replace(/\r?\n$/u,'');
    return value && !/[\r\n\0]/u.test(value) ? value : null;
  } finally { await h.close(); }
}
async function adminDirectory(root) {
  const marker=path.join(root,'.git');
  if ((await lstat(marker)).isDirectory()) return { admin:marker, common:marker, linked:false };
  const value=await smallGitFile(marker);
  if (!value?.startsWith('gitdir: ')) return null;
  const admin=path.resolve(root,value.slice(8));
  // Only local, standard linked-worktree administration is supported. A submodule
  // also has a .git file but its admin folder is under modules/, not worktrees/.
  if (path.basename(path.dirname(admin)) !== 'worktrees' || !(await plainDirectory(admin))) return null;
  const common=path.dirname(path.dirname(admin));
  const backlink=await smallGitFile(path.join(admin,'gitdir'));
  const pointer=await smallGitFile(path.join(admin,'commondir'));
  return backlink && pointer && equal(path.resolve(admin,backlink),marker) && equal(path.resolve(admin,pointer),common)
    ? { admin, common, linked:true } : null;
}
async function recordsFor(ctx, session, cwd, signal) {
  const projections=ctx.get('sessionProjections');
  if (!projections || !ctx.get('worktrees')) return [];
  const snapshot = s => projections.snapshot(s,['worktree']).values.worktree ?? [];
  // Only owned records attest a creator. An inherited-only row is accepted for
  // this Session itself: its exact checkout reference was part of the seed.
  const rows=[...snapshot(session)];
  const seen=new Set([session.id]);
  for (const a of ctx.agents.list()) {
    if (seen.has(a.session.id)) continue;
    seen.add(a.session.id);
    rows.push(...snapshot(a.session).filter(r=>r.owned));
  }
  const cold=ctx.get('sessionQuery');
  if (cold) {
    const cache=ctx.get('sessionProjectionCache');
    for(const {header} of await cold.listSessions(signal)) {
      signal?.throwIfAborted();
      if(seen.has(header.id))continue;
      const cached=cache?.cachedSnapshot(header,['worktree'])?.values.worktree;
      // Cache lookups reveal only typed worktree rows. Without a cache, prepare
      // only Sessions whose immutable starting cwd could be the recorded source.
      // A receding Session created after arbitrary cd needs an explicit binding
      // if its worktree projection is neither cached nor reachable here.
      const view=cached ?? (abs(header.cwd) && inside(cwd,header.cwd) ? await cold.inspectSession(header.id,snapshot,signal) : []);
      rows.push(...view.filter(r=>r.owned));
    }
  }
  return rows;
}
async function managedSource(ctx, session, cwd, signal) {
  if(!ctx.get('worktrees'))return undefined;
  // Never use just the Git remote, common directory, path prefix or folder name.
  const marker=await lstat(path.join(cwd,'.git')).catch(e=>{if (isMissing(e))return null;throw e;});
  if(!marker?.isFile() || marker.isSymbolicLink())return undefined;
  const registered=(await recordsFor(ctx,session,cwd,signal)).map(row=>row?.worktree).filter(w=>w && abs(w.path) && equal(w.path,cwd) && abs(w.repositoryRoot) && inside(cwd,w.repositoryRoot) && !equal(w.repositoryRoot,cwd));
  if (!registered.length) return undefined;
  const owners=new Set(registered.map(w=>key(w.repositoryRoot)));
  if (owners.size!==1 || !(await plainDirectory(cwd)))throw new Error('Conflicting or non-canonical managed worktree record');
  const [owner]=owners;
  if (!(await plainDirectory(owner))) throw new Error('The recorded source checkout is no longer canonical');
  const original=await adminDirectory(owner), checkout=await adminDirectory(cwd);
  if(!original || !checkout?.linked || !equal(checkout.common,original.common) || equal(checkout.admin,original.admin)) throw new Error('The recorded checkout no longer belongs to the same Git registration');
  const head=await smallGitFile(path.join(checkout.admin,'HEAD'));
  if(!registered.some(w=>head===`ref: refs/heads/${w.branch}`))throw new Error('The checkout no longer uses its recorded worktree branch');
  return owner;
}

async function hasLegacyEntries(directory) {
  const st=await lstat(directory).catch(e=>{if(isMissing(e))return null;throw e;});
  if (!st)return false;
  if (!st.isDirectory() || st.isSymbolicLink() || !equal(await realpath(directory),directory))throw new Error('Unverifiable legacy memory directory');
  const handle=await opendir(directory);
  try { return (await handle.read())!==null; } finally { await handle.close(); }
}

export async function resolveProjectMemoryBinding({ ctx, agent, config = {}, storageRoot, signal }) {
  const cwd=agent.session.header.cwd;
  if (!abs(cwd)) throw new TypeError('Project memory requires the Session’s absolute original cwd');
  const legacy={ workspacePath:cwd, workspaceIdentity:undefined, source:'session-cwd', diagnostics:[] };
  const diagnostics=legacy.diagnostics;
  try {
    signal?.throwIfAborted();
    const bindings=config.projectMemoryBindings ?? {};
    const lookup=p=>{
      const matches=Object.entries(bindings).filter(([k])=>abs(k)&&equal(k,p));
      if(matches.length>1)throw new Error('Duplicate explicit bindings for the same workspace path');
      return matches[0]?.[1];
    };
    const explicit=lookup(cwd);
    const nested=[];
    let current=cwd;
    for (;;) {
      const parent=await managedSource(ctx,agent.session,current,signal);
      if (!parent)break;
      if(nested.length>=16 || nested.some(p=>equal(p,parent)))throw new Error('Cyclic or excessively deep managed checkout chain');
      nested.push(parent);current=parent;
    }
    const managed=nested.at(-1);
    if (explicit?.projectDirectory && !abs(explicit.projectDirectory))throw new Error('projectDirectory must be an absolute path');
    if (managed && explicit?.projectDirectory && !equal(managed,explicit.projectDirectory))throw new Error('Explicit and recorded managed worktree owners disagree');
    const owner=explicit?.projectDirectory ?? managed ?? cwd;
    const ownerBinding=equal(owner,cwd)?explicit:lookup(owner);
    if(ownerBinding?.projectDirectory && !equal(ownerBinding.projectDirectory,owner))throw new Error('Chained project directory bindings are not supported');
    const inherited=ownerBinding?.workspaceIdentity?.trim() || undefined;
    const requested=explicit?.workspaceIdentity?.trim() || undefined;
    if(requested && !equal(owner,cwd) && requested!==inherited)throw new Error('Configure the same workspace identity on the source project before assigning it to a checkout');
    const workspaceIdentity=requested ?? inherited;
    if(!explicit && !managed)return legacy;
    const candidate={ workspacePath:owner, workspaceIdentity, source:explicit?'explicit':'managed-worktree', diagnostics };
    const directory = b => resolveProjectMemoryRoot({storageRoot,...b});
    if(equal(directory(legacy),directory(candidate)))return candidate;
    // The trusted source owns all *new* sessions, including when an older
    // plugin already created a per-copy bank. Do not migrate or delete notes.
    // An operator can opt back into the former per-copy policy explicitly.
    const oldCandidates=[legacy,...nested.slice(0,-1).map(workspacePath=>({workspacePath,source:'legacy-source',diagnostics}))];
    if(workspaceIdentity&&!equal(owner,cwd))oldCandidates.push({workspacePath:owner,source:'legacy-source',diagnostics});
    for(const old of oldCandidates){
      if(equal(directory(old),directory(candidate))||!(await hasLegacyEntries(directory(old))))continue;
      if(config.legacyBindingPolicy==='keep'){
        diagnostics.push(diagnostic('LEGACY_MEMORY_RETAINED','Using the older per-path library by explicit configuration; nothing was moved.'));
        return old;
      }
      diagnostics.push(diagnostic('LEGACY_LIBRARY_PRESERVED','This session uses its source library. Old per-path notes still exist separately in the local memory catalog. No notes were moved or merged.'));
      break;
    }
    signal?.throwIfAborted();
    return candidate;
  } catch(e) {
    signal?.throwIfAborted();
    diagnostics.push(diagnostic('PROJECT_BINDING_REJECTED',`Retained the original workspace memory: ${e.message}`));
    return legacy;
  }
}
