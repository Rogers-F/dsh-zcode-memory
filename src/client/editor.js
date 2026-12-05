// SPDX-License-Identifier: Apache-2.0
// No native launch route. Only DSH's existing authenticated Session Remote may open a file.
// Desktop's preload publishes fileActions exclusively to the top-level dsh-app://app frame.
import { MemoryClientError } from './model.js';

const fail = (code) => new MemoryClientError(code, code);
const filenameOK = name => typeof name === 'string' && name.endsWith('.md') && !/[\\/:\u0000-\u001f\u007f]/u.test(name);
const workspaceOK = id => typeof id === 'string' && /^[a-z0-9._-]+-[a-f0-9]{16}$/u.test(id);

function targetPath(preview, id, name) {
  // The metadata is issued *after* the catalog's stable-handle read. Do not accept
  // guesses based on $HOME, client settings, filenames from Markdown, or paths from a form.
  const target=preview?.nativeTarget;
  if (!workspaceOK(id) || !filenameOK(name) || target?.workspaceId!==id || target.fileName!==name || typeof target.absolutePath!=='string') throw fail('EDITOR_TARGET_INVALID');
  const p=target.absolutePath;
  if (/[\u0000-\u001f\u007f]/u.test(p) || (!/^\/(?!\/)/u.test(p) && !/^[a-z]:[\\/]/iu.test(p))) throw fail('EDITOR_TARGET_INVALID');
  const normalized=p.replaceAll('\\','/');
  if (normalized.slice(1).includes('//') || normalized.split('/').some(x=>x==='.'||x==='..') || !normalized.endsWith(`/memories/projects/${id}/memory/${name}`)) throw fail('EDITOR_TARGET_INVALID');
  return p;
}

export function createNoteEditors({connection, getSessionRemote, getNativePreview, environment=globalThis}) {
  const win=environment.window;
  const gen=()=>connection?.generation?.getSnapshot?.();
  function desktop() {
    return !!win && win.top===win && win.location?.protocol==='dsh-app:' && win.location?.hostname==='app' && win.location?.port==='' &&
      environment.__DSH_TRANSPORT__?.ownsHost===true && win.dshDesktop?.protocolVersion===1 && typeof win.dshDesktop?.fileActions?.save==='function' && connection.isLoopback===true;
  }
  function surface() {
    if (!desktop()) return null;
    const remote=getSessionRemote();
    const generation=gen();
    if (!Number.isSafeInteger(generation?.id) || !remote || ['canOpenWorkspacePath','workspacePathApplications','openWorkspacePath'].some(k=>typeof remote[k]!=='function')) return null;
    return {generation,remote};
  }
  const check=(s,signal)=>{
    signal.throwIfAborted();
    if(!desktop()||!s||gen()!==s.generation||getSessionRemote()!==s.remote)throw fail('EDITOR_SURFACE_CHANGED');
  };
  function gesture(event){
    if(!win?.MouseEvent || !(event instanceof win.MouseEvent) || event.type!=='click' || event.isTrusted!==true || event.target?.ownerDocument!==win.document || win.navigator?.userActivation?.isActive!==true)throw fail('EDITOR_GESTURE_REQUIRED');
  }
  return {
    generation:()=>surface()?.generation?.id ?? null,
    subscribe:cb=>connection?.generation?.subscribe?.(cb) ?? (()=>{}),
    async available(signal){
      const s=surface();if(!s)return false;
      try {const r=await s.remote.canOpenWorkspacePath();check(s,signal);return r?.ok===true && r.value===true;}
      catch {signal.throwIfAborted();return false;}
    },
    async choices({id,name,preview,event,signal}){
      const s=surface();check(s,signal);gesture(event);
      if(!workspaceOK(id)||!filenameOK(name))throw fail('EDITOR_TARGET_INVALID');
      // Verify the exact preview revision the human is looking at, not a new path after selection changed.
      const validate=async sig=>{check(s,sig);const value=await getNativePreview(id,name,sig);check(s,sig);
        if(value.updatedAt!==preview.updatedAt||value.content!==preview.content)throw fail('FILE_CHANGED');return targetPath(value,id,name);};
      const path=await validate(signal);
      const response=await s.remote.workspacePathApplications({path},signal);check(s,signal);
      if(!response?.ok||!Array.isArray(response.value))throw fail('EDITOR_QUERY_FAILED');
      const apps = new Set();
      return response.value.map(app=>{
        if(!app||typeof app.id!=='string'||!app.id||apps.has(app.id)||typeof app.name!=='string'||!app.name.trim())throw fail('EDITOR_QUERY_FAILED');
        apps.add(app.id);const application=app.id;
        return {id:application,name:app.name,default:app.default===true,async open(e,sig){
          gesture(e);check(s,sig);if(path!==await validate(sig))throw fail('EDITOR_TARGET_INVALID');
          // DSH once again verifies the filesystem mapping and registered OS handler at dispatch.
          // It takes a path, not an fd: do not promise protection against all external OS renames.
          const out=await s.remote.openWorkspacePath({path,application},sig);check(s,sig);
          if(!out?.ok||out.value?.opened!==true)throw fail('EDITOR_OPEN_FAILED');
        }};
      });
    },
  };
}
