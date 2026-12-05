// SPDX-License-Identifier: Apache-2.0
// Bind plugin read-before-write to the provider's opaque version. Never call
// writeText/editText ourselves: only the registered native body may mutate.
import {isDeepStrictEqual as equal} from 'node:util';
import {randomUUID} from 'node:crypto';
import {originalService} from './ptc-bindings.js';

const denied=()=>Object.assign(new Error('Memory target, observation or file authority could not be confirmed.'),{code:'MEMORY_TOOL_DENIED'});
export function fileReceipts(ctx){
  const calls=new WeakMap(),providers=new WeakMap();
  const dispose=ctx.on('fs/observed',(target,observation,actor)=>{
    const call=calls.get(actor);
    if(!call)return;
    if(call.seen||observation.kind!=='present'||typeof observation.version!=='string'||!observation.version||typeof target.targetKey!=='string'||call.fs.processPath(target)!==call.path){call.invalid=true;return;}
    call.seen={provider:call.provider,targetKey:target.targetKey,version:observation.version};
  });
  function begin(exec,path){
    const fs=originalService(ctx.get('fs'));
    if(!fs||fs.processPathFromHostPath?.(path)!==path)return;
    if(!providers.has(fs))providers.set(fs,randomUUID());
    const call={fs,path,provider:providers.get(fs)};calls.set(exec,call);return call;
  }
  async function mutate(exec,next,{target,storage,readState,key,stillBound}){
    const name=exec.name, call=begin(exec,target), prior=readState.get(key);
    // A policy without an enforcing fs backend cannot fence this binding.
    if(!['read-only','workspace-write','danger-full-access'].includes(call?.fs.sandboxMode)||!ctx.get('sandboxPolicy'))throw denied();
    const info=await storage.checkMutationTarget(target,{readState,operation:name,signal:exec.signal});
    const proof=prior?.hostRead;
    if(info.kind==='present'&&(!proof||proof.provider!==call.provider||prior.isPartialView))throw denied();
    if(info.kind!=='present'&&(info.kind!=='absent'||name!=='write'||prior))throw denied();
    const expected=info.kind==='absent'?{kind:'createIfAbsent'}:name==='edit'?{version:proof.version}:{kind:'replaceIfVersion',version:proof.version};
    // Install immediately before dispatch, outside any pre-existing single-slot
    // decider. An undefined host intent is unconditional: narrow it. Any host
    // rejection or conflicting version remains a rejection, not a fallback.
    let requested=false;
    const release=ctx.on(`fs/${name}-intent`,async(fsTarget,actor,policy)=>{
      if(actor!==exec)return policy();
      if(requested)throw denied();requested=true;
      const host=await policy();
      if(host!==undefined&&!equal(host,expected))throw denied();
      if(call.fs.processPath(fsTarget)!==target||proof&&proof.targetKey!==fsTarget.targetKey||!stillBound())throw denied();
      exec.signal.throwIfAborted();return expected;
    },{prepend:true});
    try{
      exec.signal.throwIfAborted();if(!stillBound())throw denied();
      const result=await next();
      if(!result.isError&&(!requested||!call.seen||call.invalid||result.value?.path!==target||!stillBound()))throw denied();
      return result;
    }finally{release();calls.delete(exec);}
  }
  return {begin,mutate,dispose};
}
