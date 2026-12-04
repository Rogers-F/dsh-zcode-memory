// SPDX-License-Identifier: Apache-2.0
// Identity adapter only. Never changes cwd, creates a worktree, migrates a note,
// executes Git/hooks, or discovers agent instructions from model-controlled files.
import path from 'node:path';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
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

// Parse *only* explicitly operator-supplied inline Markdown and only its memory
// contract. Never follow a file path/URL or act on its prose, model, or permissions.
// Tool-specific rules (e.g. Bash(rm ...)) are not DSH predicates: reject the
// binding rather than quietly dropping such a prohibition.
function parseDefinition(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) throw new Error('Expected a trusted inline Markdown agent definition of at most 64 KiB');
  const front = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/u.exec(text);
  if (!front) throw new Error('Missing Markdown frontmatter');
  const doc = parseDocument(front[1], { schema:'core', uniqueKeys:true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid or unsupported YAML frontmatter');
  const values = doc.toJS({ maxAliasCount:0 });
  if (!values || typeof values.name !== 'string' || !values.name.trim() || typeof values.description !== 'string' || !values.description.trim()) throw new Error('Agent frontmatter requires a name and description');
  if (own(values,'memory') && !SCOPES.has(values.memory)) throw new Error('Agent memory must be user, project or local');
  function namesOf(list) {
    const names = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[,\s]+/u).filter(Boolean) : undefined;
    if (!names || names.some(n => typeof n !== 'string' || !/^[\w-]+$/u.test(n))) throw new Error('Unsupported tool-list rule: use explicit DSH tool names');
    return [...new Set(names.flatMap(n => toolAliases.get(n.toLowerCase()) ?? [n.toLowerCase()]))];
  }
  const denied = values.disallowedTools === undefined ? [] : namesOf(values.disallowedTools);
  const allowed = values.tools === undefined ? undefined : [...new Set([...namesOf(values.tools),...(values.memory ? ['write','edit'] : [])])];
  return { scope:values.memory, deniedTools:denied, allowedTools:allowed };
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
    const denials=[...new Set(parsed.flatMap(p=>p.deniedTools))];
    const lists=parsed.map(p=>p.allowedTools).filter(a=>a!==undefined);
    const allowed=lists.length ? lists[0].filter(tool=>lists.every(l=>l.includes(tool))) : undefined;
    return { key:selector, scope:direct ?? selected?.scope, deniedTools:denials, allowedTools:allowed,
      diagnostics: direct && selected?.scope && (direct !== selected.scope || selector!==profileKeys[0]) ? [diagnostic('AGENT_SCOPE_CONFLICT','The existing explicit DSH custom-agent memory binding was retained; the imported binding differs.')] : [] };
  } catch (err) {
    return { key:selector, scope:undefined, deniedTools:[], diagnostics:[diagnostic('INVALID_AGENT_MEMORY_PROFILE', `Skipped agent memory: ${err.message}`)] };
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
    // Nonempty private legacy data always wins, whether or not the candidate has
    // files. No rename, merge, deleting, or quietly hiding the old bank.
    if(await hasLegacyEntries(directory(legacy))) {
      diagnostics.push(diagnostic('LEGACY_MEMORY_RETAINED','Retained this workspace’s existing per-path memory; the requested mapping was not applied. No files were moved or merged.'));
      return legacy;
    }
    const possibleLegacy=nested.slice(0,-1);
    if(workspaceIdentity && !equal(owner,cwd))possibleLegacy.push(owner);
    for (const source of possibleLegacy) {
      const ownerLegacy={workspacePath:source,workspaceIdentity:undefined,source:'legacy-source',diagnostics};
      if(await hasLegacyEntries(directory(ownerLegacy))) {
        diagnostics.push(diagnostic('LEGACY_MEMORY_RETAINED','Retained the source checkout’s existing per-path memory instead of changing its library.'));
        return ownerLegacy;
      }
    }
    signal?.throwIfAborted();
    return candidate;
  } catch(e) {
    signal?.throwIfAborted();
    diagnostics.push(diagnostic('PROJECT_BINDING_REJECTED',`Retained the original workspace memory: ${e.message}`));
    return legacy;
  }
}
