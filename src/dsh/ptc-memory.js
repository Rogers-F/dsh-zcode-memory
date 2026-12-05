// SPDX-License-Identifier: Apache-2.0
// A disposable *one file operation* transport. No model-supplied program,
// activation of conditional tools, capability replacement or direct native dispatch.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {isAbsolute} from 'node:path';
import {resolveSafeMemoryFilePath,stampMemoryOriginSessionId} from '../storage.js';
import {nativeFileBinding,originalService} from './ptc-bindings.js';

const fields={read:{file_path:'string',offset:'integer',limit:'integer'},write:{file_path:'string',content:'string'},edit:{file_path:'string',old_string:'string',new_string:'string',replace_all:'boolean'}};
const required={read:['file_path'],write:['file_path','content'],edit:['file_path','old_string','new_string']};
const fail=()=>Object.assign(new Error('PTC memory operation could not be safely confirmed. Inspect the note before any explicit retry.'),{code:'MEMORY_PTC_UNCONFIRMED'});
const limits=rt=>rt?.ctx?.fiber?.effectiveConfig;
const eligible=rt=>rt?.language==='typescript' && rt.programFormat==='function-body' && rt.retainsState===false && limits(rt)?.executionMode==='per-call' && Number.isSafeInteger(limits(rt).maxOutputBytes) && limits(rt).maxOutputBytes>=4;
function instance(ctx,agent) {
  return originalService(agent?.ctx?.get?.('ptcRuntime') ?? ctx.get('ptcRuntime'));
}
const noExtra=r=>!r.additionalContexts?.length&&!r.concludesTurn;
const onlyText=blocks=>Array.isArray(blocks)&&blocks.length===1&&blocks[0]?.type==='text'&&typeof blocks[0].text==='string';
const literal=x=>JSON.stringify(x).replace(/\u2028/gu,'\\u2028').replace(/\u2029/gu,'\\u2029');

export function fileArguments(name,input,{rootDir,workingDirectory,workspaceRoot}) {
  if(!Object.hasOwn(fields,name)||!input||Object.getPrototypeOf(input)!==Object.prototype)throw fail();
  const args={};
  for(const k of Reflect.ownKeys(input)){
    const d=Object.getOwnPropertyDescriptor(input,k);
    if(typeof k!=='string'||!Object.hasOwn(fields[name],k)||!d.enumerable||!Object.hasOwn(d,'value'))throw fail();
    const v=d.value,t=fields[name][k];
    if(t==='integer' ? !Number.isSafeInteger(v)||v<1 : typeof v!==t)throw fail();
    args[k]=v;
  }
  if(required[name].some(k=>!Object.hasOwn(args,k))||!args.file_path||name==='edit'&&!args.old_string)throw fail();
  const path=resolveSafeMemoryFilePath({filePath:args.file_path,rootDir,workingDirectory,workspaceRoot});
  if(!path||!isAbsolute(path))throw fail();
  args.file_path=path;return args;
}
function project(name,def){
  const params=def?.parameters;
  if(!params||params.type!=='object'||!params.properties||!Array.isArray(params.required)||params.required.some(k=>!required[name].includes(k)))return;
  const properties={};
  for(const [k,v] of Object.entries(fields[name])){
    const native=params.properties[k];
    if(!native||native.type!==v&&!(v==='integer'&&native.type==='number'))return;
    properties[k]={...native,type:v};
  }
  return {name, description:`${def.description} This background memory tool accepts only files within its memory directory.`,parameters:{type:'object',properties,required:[...required[name]],additionalProperties:false}};
}

/** Return a bounded registry projection; never substitute a step-time toolSet. */
export function memorySurface(ctx,agent,wire,workingDirectory,state,binding=nativeFileBinding){
  if(wire?.length!==1||wire[0]?.name!=='run_code')return {tools:wire??[]};
  const runtime=instance(ctx,agent);
  if(!eligible(runtime)||typeof ctx.tools.guard!=='function'||!state?.enabled||state.closed||!state.storage||!isAbsolute(workingDirectory??'')||!isAbsolute(state.workspaceRoot??'')||!isAbsolute(state.storage.rootDir))return {tools:[]};
  const definitions=new Map(),tools=[];
  for(const name of Object.keys(fields)){
    const def=binding(ctx,name,agent);const schema=project(name,def);if(!schema)continue;
    definitions.set(name,def);tools.push(schema);
  }
  return {tools,ptc:{agent,state,runtime,binding,definitions,fs:originalService(ctx.get('fs')),workingDirectory,rootDir:state.storage.rootDir,workspaceRoot:state.workspaceRoot}};
}

function plainReceipt(result,t){
  if(result.isError||!noExtra(result)||result.value?.result!==t.receipt||!Array.isArray(result.value.logs)||result.value.logs.length||result.value.sandbox?.denied)return false;
  const text=t.receipt+(result.value.sandbox?.enforcement==='partial'?'\nFile sandbox enforcement is partial on this host.':'');
  return onlyText(result.content)&&result.content[0].text===text;
}
/** Scoped opaque-token correlation. Host owns permission policy and invocation. */
export function createPtcMemory(ctx,getState){
  const pending=new Map(),tokens=new Map();
  const current=t=>!t.signal.aborted&&!t.ptc.state.closed&&getState(t.ptc.agent)===t.ptc.state&&instance(ctx,t.ptc.agent)===t.ptc.runtime&&eligible(t.ptc.runtime)&&originalService(ctx.get('fs'))===t.ptc.fs&&t.ptc.binding(ctx,t.name,t.ptc.agent)===t.ptc.definitions.get(t.name)&&t.ptc.state.storage.rootDir===t.ptc.rootDir&&(ctx.get('workingDirectory')?.get(t.ptc.agent.session)??t.ptc.workspaceRoot)===t.ptc.workingDirectory;
  const ticket=e=>pending.get(e.rootCallId)??pending.get(e.callId)??tokens.get(e.parent)??tokens.get(e.token);
  const matches=(e,t)=>current(t)&&!e.signal.aborted&&e.agent===t.ptc.agent&&e.rootCallId===t.id&&e.toolSet===undefined&&typeof e.token==='symbol';
  const reject=t=>{t.invalid=true;return 'Unconfirmed or unexpected background memory program operation.';};
  function guard(e){
    const t=ticket(e);if(!t)return;
    if(t.invalid||!matches(e,t))return reject(t);
    if(e.parent===undefined){
      if(e.name!=='run_code'||t.outer||e.callId!==t.id||!equal(e.arguments,t.program))return reject(t);
      t.outer=e.token;tokens.set(e.token,t);return;
    }
    if(e.parent!==t.outer||!t.entered||t.inner||e.callId===t.id||e.name!==t.name||!equal(e.arguments,t.args))return reject(t);
    t.inner=e.token;t.innerId=e.callId;tokens.set(e.token,t);
  }
  const release=ctx.tools.guard?.(guard);
  function nested(e){
    const t=ticket(e);if(!t)return;
    if(!matches(e,t)||t.invalid||e.token!==t.inner||e.parent!==t.outer||e.callId!==t.innerId||e.name!==t.name||!equal(e.arguments,t.args)||t.invoked)throw fail();
    t.invoked=true;return {readState:t.draft,workingDirectory:t.ptc.workingDirectory,ptc:true,active:()=>!t.invalid&&matches(e,t),recordMutation:r=>{t.bodyResult=r;}};
  }
  async function outer(e,next){
    const t=ticket(e);if(!t||e.parent!==undefined)return next();
    if(!matches(e,t)||t.invalid||!t.outer||t.outer!==e.token||e.name!=='run_code'||e.callId!==t.id||!equal(e.arguments,t.program)||t.entered)throw fail();
    t.entered=true;const raw=await next();
    if(!current(t)||t.invalid||!t.innerText||!plainReceipt(raw,t))throw fail();
    // Node OutputLedger accounts for the serialized result plus [] (two bytes).
    // The fixed program itself only returned the receipt; do not enlarge the
    // model-facing result past the actual provider's output budget here.
    if(2+Buffer.byteLength(JSON.stringify(t.innerText))>limits(t.ptc.runtime).maxOutputBytes)throw fail();
    // Only inner final CONTENT enters the outer output. Its canonical value
    // (including any private before/after) was discarded by the fixed program.
    // The host still normalizes this text AND applies outer post/final policy.
    return {isError:false,value:{...raw.value,result:t.innerText},content:[]};
  }
  function result(e,r){
    const t=ticket(e);if(!t)return;
    if(!matches(e,t)||t.invalid||r.isError||!noExtra(r)||!onlyText(r.content)){reject(t);return;}
    if(e.token===t.inner&&e.parent===t.outer&&e.callId===t.innerId&&t.invoked&&t.innerText===undefined){
      if(t.name!=='read'&&(!t.bodyResult||t.bodyResult.isError||!equal(t.bodyResult.value,r.value)||!equal(t.bodyResult.content,r.content))){reject(t);return;}
      t.innerText=r.content[0].text;return;
    }
    if(e.token===t.outer&&e.parent===undefined&&e.callId===t.id&&t.entered&&!t.outerResult){
      if(!t.innerText||r.value?.result!==t.innerText||!Array.isArray(r.value.logs)||r.value.logs.length||r.value.sandbox?.denied){reject(t);return;}
      const expected=t.innerText+(r.value.sandbox?.enforcement==='partial'?'\nFile sandbox enforcement is partial on this host.':'');
      if(r.content[0].text!==expected){reject(t);return;}
      t.outerResult=r;return;
    }
    reject(t);
  }
  const offResult=ctx.on('tools/result',result);
  async function execute(ptc,name,input,{readState,abortSignal}){
    abortSignal.throwIfAborted();
    if(!release||!ptc.definitions.has(name)||!(readState instanceof Map))throw fail();
    const args=fileArguments(name,input,ptc);
    if(name==='write')args.content=stampMemoryOriginSessionId({content:args.content,filePath:args.file_path,memoryRoot:ptc.rootDir,sessionId:ptc.agent.session.id});
    const key=process.platform==='win32'?args.file_path.toLowerCase():args.file_path, prior=readState.get(key);
    const id=`memory-ptc-${randomUUID()}`,receipt=`memory-complete-${randomUUID()}`;
    const code=`await tools.${name}(JSON.parse(${literal(JSON.stringify(args))})); return ${literal(receipt)};`;
    const t={id,name,args,ptc,signal:abortSignal,receipt,program:{code,description:`Run one authorized memory ${name} operation`},draft:new Map(prior?[[key,prior]]:[])};
    if(!current(t))throw fail();pending.set(id,t);
    try{
      const batch=await ctx.tools.execute({agent:ptc.agent,signal:abortSignal,calls:[{id,type:'tool-call',name:'run_code',arguments:JSON.stringify(t.program)}]});
      abortSignal.throwIfAborted();
      if(!current(t)||t.invalid||!t.outerResult||batch.results.length!==1||batch.results[0].callId!==id||!equal(batch.results[0].result,t.outerResult)||batch.additionalContexts?.length||batch.concluded)throw fail();
      const record=t.draft.get(key);
      if(name==='read'&&record&&!record.isPartialView&&record!==prior&&readState.get(key)===prior)readState.set(key,record);
      return {success:true,modelContent:t.outerResult.content};
    } finally {pending.delete(id);tokens.delete(t.outer);tokens.delete(t.inner);}
  }
  return {execute,nested,outer,isTracked:e=>Boolean(ticket(e)),dispose(){offResult();release?.();}};
}
