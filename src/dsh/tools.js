// Apache-2.0. DSH-specific scoped file tool Adapter, preserving existing policy stages.
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { memoryFileRelativePath,resolveSafeMemoryFilePath } from '../storage.js';
import { nativeFileBinding } from './ptc-bindings.js';
import { fileReceipts } from './ptc-file.js';
import { createPtcMemory, memorySurface } from './ptc-memory.js';

/** Deliberately finite PowerShell subset, interpreted as data; never executes shell code. */
export function parseMemoryShell(command, {rootDir,workingDirectory}) {
  if(typeof command!=='string'||/[\r\n;|&<>`$(){}]/u.test(command)) return undefined;
  const tokens=command.match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s]+/gu);
  if(!tokens?.length||tokens.join(' ').replace(/\s+/g,' ')!==command.trim().replace(/\s+/g,' ')) return undefined;
  const words=tokens.map(v=>(v[0]==='"'||v[0]==="'")?v.slice(1,-1):v);
  const name=words.shift().toLowerCase();
  const types={'get-content':'read','get-childitem':'list','get-item':'stat','test-path':'exists','remove-item':'remove','rm':'remove','cat':'read','ls':'list','stat':'stat'};
  const kind=Object.hasOwn(types,name)?types[name]:undefined; if(!kind)return undefined;
  const paths=[]; const allowed=new Set(['-literalpath','-path','-raw','--']);
  for(const word of words) {
    if(word.startsWith('-')) {if(!allowed.has(word.toLowerCase()))return undefined;continue;}
    if(/[\[\]*?,]/u.test(word)||!word||word.startsWith('@')) return undefined;
    paths.push(resolve(workingDirectory,word));
  }
  if(paths.length===0&&kind==='list')paths.push(rootDir);
  if(paths.length!==1&&kind!=='remove')return undefined;
  if(paths.length===0)return undefined;
  if(paths.some(p=>p!==rootDir&&!memoryFileRelativePath(rootDir,p))) return undefined;
  if(kind==='remove'&&paths.some(p=>!p.endsWith('.md')||!memoryFileRelativePath(rootDir,p)))return undefined;
  return {kind,paths};
}
function errorResult(error) {return {isError:true,error:{message:error.message,info:{code:error.code??'MEMORY_IO_ERROR'}},content:[{type:'text',text:`Error: ${error.message}`}]};}
function shellValue(text,cwd,args) {return {kind:'foreground',cwd,exitCode:0,signal:null,timedOut:false,aborted:false,timeoutMs:args.timeoutMs??120000,stdout:{text,truncated:false},stderr:{text:'',truncated:false}};}

// DSH excludes a final empty line and displays CRLF as LF. Only a fully delivered
// explicit range (or the whole file by default) can seed read-before-write.
function stageObservation(raw, window, args) {
  const offset = args.offset ?? 1;
  const lines = raw.content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const available = Math.max(0, lines.length - offset + 1);
  const count = Math.min(args.limit ?? available, available);
  const faithful = window.offset === offset && window.totalLines === lines.length &&
    window.lines.length === count && window.lines.every((line, i) =>
      line.number === offset + i && line.text === lines[offset - 1 + i].replace(/\r$/u, ''));
  return { ...raw, readAt: new Date(), offset, limit: args.limit,
    content: faithful ? lines.slice(offset - 1, offset - 1 + count).join('\n') : '',
    isRangeView: offset > 1 || count < lines.length, isPartialView: !faithful };
}

const pathKey = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
export function createMemoryToolBridge({ctx,getState,onTool=()=>{},binding=nativeFileBinding}) {
  const background=new Map(),files=fileReceipts(ctx);
  const ptcMemory=createPtcMemory(ctx,getState);
  const observations=new WeakMap();
  // The execute waterfall precedes post-execute redaction/denial. Grant authority
  // only after the final model-visible content has survived those later policies.
  const detachResult=ctx.on('tools/result',(exec,result)=>{
    const observed=observations.get(exec.token);
    if(!observed)return;
    observations.delete(exec.token);
    if(result.isError||exec.signal.aborted||observed.state.closed)return;
    const { record, readState, content, value }=observed;
    if(!isDeepStrictEqual(content,result.content)||!isDeepStrictEqual(value,result.value))record.isPartialView=true;
    readState.set(pathKey(record.path),record);
  });
  const detachExecute=ctx.on('tools/execute',async(exec,next)=>{
    const tracked=ptcMemory.isTracked(exec);
    if(tracked && exec.parent===undefined)return ptcMemory.outer(exec,next);
    const bg=tracked?ptcMemory.nested(exec):background.get(exec.callId);
    const state=getState(exec.agent);
    if(!state?.enabled||state.closed||!state.storage){
      if(bg)return errorResult(Object.assign(new Error('Background memory scope was closed'),{code:'MEMORY_TOOL_DENIED'}));
      return next();
    }
    const readState=bg?.readState??state.readState;
    const args=exec.arguments??{};
    const cwd=bg?.workingDirectory??ctx.get('workingDirectory')?.get(exec.agent.session)??state.workspaceRoot;
    const filePath=typeof args.file_path==='string'?resolve(cwd,args.file_path):undefined;
    const target=filePath&&memoryFileRelativePath(state.storage.rootDir,filePath)?filePath:undefined;
    const shellTool=exec.name==='pwsh'||exec.name==='bash';
    const shell=shellTool?parseMemoryShell(args.command,{rootDir:state.storage.rootDir,workingDirectory:args.workdir??cwd}):undefined;
    // Arbitrary foreground programs have no memory-shell adapter. In particular,
    // never substitute storage.remove for their host shell's permission checks.
    if(exec.parent!==undefined&&shell)return errorResult(Object.assign(new Error('Virtual memory shell operations are not available inside PTC'),{code:'MEMORY_TOOL_DENIED'}));
    // Fail closed for all background PowerShell; an approved virtual command must never fall through to a real shell.
    if(bg&&exec.name==='pwsh'&&!shell)return errorResult(Object.assign(new Error('Background PowerShell command is outside the supported memory-only subset'),{code:'MEMORY_TOOL_DENIED'}));
    if(bg&&['write','edit','Write','Edit'].includes(exec.name)&&!target)return errorResult(Object.assign(new Error('Background mutations are restricted to the frozen memory root'),{code:'MEMORY_TOOL_DENIED'}));
    if(!target&&!shell)return next();
    if(!['read','write','edit','pwsh','bash','Read','Write','Edit'].includes(exec.name))return next();
    // An around-dispatch wrapper replacing a tool body must not resurrect a
    // hidden/conditional tool. Defer to DSH's own unknown-tool result.
    if(!ctx.tools.executable(exec.name,exec.agent,exec.toolSet))return next();
    try {
      exec.signal.throwIfAborted();
      if(state.closed)throw new DOMException('Memory session closed','AbortError');
      const name=exec.name.toLowerCase(), nested=exec.parent!==undefined;
      const fileTool=target&&['read','write','edit'].includes(name),ptcFile=nested&&fileTool;
      const mutation=name==='write'||name==='edit'||shell?.kind==='remove';
      if(mutation&&!ptcFile&&ctx.get('sandboxPolicy')?.resolve({session:exec.agent.session})?.mode==='read-only') throw Object.assign(new Error('Memory writes respect the DSH read-only policy.'),{code:'MEMORY_READ_ONLY'});
      const bound=fileTool&&(nested||name==='read')?binding(ctx,exec.name,exec.agent,exec.toolSet):undefined;
      const stillBound=()=>!state.closed&&getState(exec.agent)===state&&(!bg?.ptc||bg.active())&&binding(ctx,exec.name,exec.agent,exec.toolSet)===bound;
      if(ptcFile&&(!bound||!resolveSafeMemoryFilePath({filePath:args.file_path,rootDir:state.storage.rootDir,workingDirectory:cwd})))throw new Error('Unconfirmed PTC file binding or memory path');
      let value;
      const options={readState,signal:exec.signal,sessionId:exec.agent.session.id};
      if(target&&name==='read'){
        // Keep the actual DSH reader's configured line/byte caps and policy; do not replace it with a 5MiB dump.
        const canonical=await state.storage.readTarget(target);
        if(pathKey(canonical)!==pathKey(target)){
          if(nested)throw new Error('PTC memory reads require a canonical note path');
          // Never hand an alias to the native reader. Re-authorize the validated
          // canonical destination with DSH's own executor and inherited tool set.
          const id=`memory-read-${randomUUID()}`;
          // The outer post-execute policy may still redact or reject this read.
          // Keep the nested observation private instead of promoting either path.
          background.set(id,{readState:new Map(),workingDirectory:cwd});
          try{
            const batch=await ctx.tools.execute({agent:exec.agent,signal:exec.signal,toolSet:exec.toolSet,calls:[{type:'tool-call',id,name:exec.name,arguments:JSON.stringify({...args,file_path:canonical})}]});
            const result=batch.results.find(r=>r.callId===id)?.result;
            if(!result)throw new Error('Native reader did not settle');
            // Do not grant alias mutation authority; alias reads are read-only.
            return result;
          }finally{background.delete(id);}
        }
        // An arbitrary foreground program can discard, transform or never return
        // this read. Do not attach it to the session (even temporarily).
        if(nested&&!stillBound())throw new Error('Unconfirmed PTC reader');
        if(nested&&!bg?.ptc)return next();
        const host=bound?files.begin(exec,target):undefined;
        if(nested&&!host)throw new Error('Unconfirmed PTC filesystem');
        const original=await next();
        if(original.isError)return original;
        const window=original.value;
        if(!window||!Array.isArray(window.lines)||typeof window.path!=='string')return original;
        if(pathKey(window.path)!==pathKey(target))return original;
        const raw=await state.storage.read(target,{signal:exec.signal});
        const record=stageObservation(raw,window,args);
        if(host?.seen&&!host.invalid&&stillBound()&&raw.path===target&&isDeepStrictEqual(bound.output.render(args,window),original.content))record.hostRead=host.seen;
        if(nested&&!record.hostRead)record.isPartialView=true;
        exec.signal.throwIfAborted();
        observations.set(exec.token,{state,record,readState,content:original.content,value:window});
        return original;
      } else if(target&&(name==='write'||name==='edit')) {
        if(nested){
          const result=await files.mutate(exec,next,{target,storage:state.storage,readState,key:pathKey(target),stillBound});
          bg?.recordMutation?.(result);
          if(!result.isError)onTool(exec,result.value,bg!==undefined);
          return result;
        }
        const result=name==='write'?await state.storage.write(target,args.content,options):await state.storage.edit(target,args.old_string,args.new_string,{...options,replaceAll:args.replace_all??false});
        value=name==='write'?{path:result.path,operation:result.operation,before:result.before,after:result.after}:{path:result.path,before:result.before,after:result.after};
      } else if(shell){
        let text='';
        if(shell.kind==='remove') {for(const p of shell.paths){exec.signal.throwIfAborted();await state.storage.remove(p,options);}text=`Removed ${shell.paths.length} memory file(s).`;}
        if(shell.kind==='read')text=(await state.storage.read(shell.paths[0],{signal:exec.signal})).content;
        if(shell.kind==='list')text=(await state.storage.list({signal:exec.signal})).map(x=>x.filename??x.name??x.filePath).join('\n');
        if(shell.kind==='exists'||shell.kind==='stat'){
          try{const result=await state.storage.read(shell.paths[0],{signal:exec.signal});text=shell.kind==='exists'?'True':JSON.stringify({path:result.path,size:result.sizeBytes,mtimeMs:result.mtimeMs});}
          catch(error){if(shell.kind==='exists'&&['ENOENT','FILE_NOT_FOUND'].includes(error.code))text='False';else throw error;}
        }
        value=shellValue(text,state.workspaceRoot,args);
      } else return next();
      exec.signal.throwIfAborted();
      onTool(exec,value,bg!==undefined);
      return {isError:false,value,content:[]};
    }catch(error){return errorResult(error);}
  });
  return {
    detach(){detachResult();detachExecute();files.dispose();ptcMemory.dispose();},
    surface(agent,wire,cwd){return memorySurface(ctx,agent,wire,cwd,getState(agent),binding);},
    async execute(agent,call,{abortSignal,readState,workingDirectory,ptc}){
      abortSignal?.throwIfAborted();
      const state=getState(agent);
      if(!state||state.closed)throw new DOMException('Memory session closed','AbortError');
      const cwd=workingDirectory??state.workspaceRoot;
      if(ptc){
        if(ptc.agent!==agent||ptc.state!==state||ptc.workingDirectory!==cwd)throw new Error('Stale PTC memory scope');
        return ptcMemory.execute(ptc,call.name,call.input,{abortSignal,readState});
      }
      const input=structuredClone(call.input??{});
      const reject=message=>({success:false,modelContent:`Error: ${message}`,error:{message,code:'MEMORY_TOOL_DENIED'}});
      if(input.run_in_background===true)return reject('Background memory cannot detach shell jobs');
      if(input.workdir!==undefined&&(typeof input.workdir!=='string'||pathKey(resolve(cwd,input.workdir))!==pathKey(cwd)))return reject('Background memory cannot change the frozen execution directory');
      if(typeof input.file_path==='string')input.file_path=resolve(cwd,input.file_path);
      if(['glob','grep','Glob','Grep'].includes(call.name))input.path=resolve(cwd,input.path??'.');
      if(call.name==='pwsh'||call.name==='bash')input.workdir=cwd;
      const callId=`memory-${randomUUID()}`;
      background.set(callId,{readState,workingDirectory:cwd});
      try{
        // Use the selected agent executor and its full approval/guard/result
        // pipeline. rc.5 accepts raw ToolCallBlock[] and settles results by id.
        const batch=await ctx.tools.execute({agent,signal:abortSignal,calls:[{
          type:'tool-call',id:callId,name:call.name,arguments:JSON.stringify(input),
        }]});
        abortSignal?.throwIfAborted();
        const result=batch.results.find(entry=>entry.callId===callId)?.result;
        if(!result)throw new Error('DSH tool executor did not settle the submitted memory call');
        return {success:!result.isError,modelContent:result.content,output:result.value,error:result.error,
          ...(batch.additionalContexts?.length?{hookAdditionalContexts:batch.additionalContexts.map(message=>message.content)}:{})};
      }finally{background.delete(callId);}
    },
  };
}
