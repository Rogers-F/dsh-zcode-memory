#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join,isAbsolute} from 'node:path';
import {createInterface} from 'node:readline';
const patch=fileURLToPath(new URL('./bench.patch.yml',import.meta.url));
export const help=`Usage: dsh-zcode-memory --prompt <text | -> [--memory-bench] [--json]
  Ordinary prompts use the unchanged DSH headless profile. Use '-' to read stdin.
  --memory-bench uses a NEW session in your DSH sdk profile: install the memory
  bundle there and enable its memory and extraction settings first. The CLI
  does not install plugins, enable memory, copy Desktop settings or grant tools.
  Bench prints the answer after the session's extraction settles. Settled can be
  a no-op, not proof of writing a file. --json gives a bench receipt (plain
  headless prompts keep native NDJSON). Ctrl-C cancels, with no automatic retry.
  Requires the dsh CLI on PATH, or DSH_NODE_EXECUTABLE + DSH_INSTALL_DIR.
`;
export function parseArgs(args){
  if(args.length===1 && ['--help','-h'].includes(args[0]))return {help:true};
  let prompt,bench=false,json=false;
  for(let i=0;i<args.length;i++){
    const x=args[i];
    if(x==='--prompt' && prompt===undefined){prompt=args[++i];if(prompt===undefined || /^--(?:json|prompt|help|memory-bench)$/.test(prompt))throw new Error('--prompt needs text; use --prompt - for stdin.');}
    else if(x==='--memory-bench'&&!bench)bench=true;
    else if(x==='--json'&&!json)json=true;
    else throw new Error('Unsupported or duplicate option; run dsh-zcode-memory --help.');
  }
  if(!prompt?.trim())throw new Error('--prompt <text | -> is required.');
  return {prompt,bench,json};
}
function runtime(){
  const {DSH_NODE_EXECUTABLE:node,DSH_INSTALL_DIR:dir}=process.env;
  const env={...process.env};for(const key of ['DSH_SESSION_ID','DSH_WEB_URL','DSH_PROFILE','DSH_PROFILE_DIR','DSH_SHELL'])delete env[key];
  if(node && dir && isAbsolute(node) && isAbsolute(dir))return {file:node,prefix:['--expose-internals',join(dir,'lib/bin.js')],env:{...env,ELECTRON_RUN_AS_NODE:'1'}};
  return {file:'dsh',prefix:[],env};
}
function lifecycle(child){
  let cancelled=0, grace;
  const forward=(signal,code)=>{cancelled=code;child.kill(signal);if(!grace){grace=setTimeout(()=>child.kill('SIGKILL'),5000);grace.unref();}};
  const onInt=()=>forward('SIGINT',130);
  const onTerm=()=>forward('SIGTERM',143);
  process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);
  const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve(cancelled || (code ?? (signal==='SIGINT'?130:1))));});
  return {exit,code:()=>cancelled,stop:()=>{clearTimeout(grace);process.off('SIGINT',onInt);process.off('SIGTERM',onTerm);}};
}
async function readPrompt(){const chunks=[];for await(const v of process.stdin)chunks.push(Buffer.from(v));return Buffer.concat(chunks).toString('utf8');}
export async function runCli(options){
  const task=options.prompt==='-'?await readPrompt():options.prompt;
  if(!task.trim())throw new Error('Empty prompt.');
  const {file,prefix,env}=runtime();
  if(!options.bench){
    // Passing the task through stdin avoids treating leading hyphens as launcher options.
    const child=spawn(file,[...prefix,'--profile','headless',...(options.json?['--json']:[]),'-'],{stdio:['pipe','inherit','inherit'],env,shell:false});
    const life=lifecycle(child);child.stdin.on('error',()=>{});
    try{child.stdin.end(task);return await life.exit;}finally{life.stop();}
  }
  const child=spawn(file,[...prefix,'--profile','sdk','--patch',patch],{stdio:['pipe','pipe','inherit','ipc'],env,shell:false});
  const life=lifecycle(child);const exited=life.exit.then(code=>{throw new Error(`SDK exited before the benchmark finished (exit ${code}).`);});exited.catch(()=>{});
  const ready=Promise.withResolvers(), result=Promise.withResolvers(), requests=new Map();let seq=0;
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});const aborts=Promise.withResolvers();aborts.promise.catch(()=>{});
  const abort=e=>aborts.reject(e instanceof Error?e:new Error(String(e)));
  const own=p=>Promise.race([p,exited,aborts.promise]);
  child.stdin.on('error',abort);
  child.on('message',frame=>{if(frame?.kind==='ready')ready.resolve(frame);else if(frame?.kind==='result')result.resolve(frame);else if(frame?.kind==='error')abort(new Error(frame.message));});
  lines.on('line',line=>{
    try{
      const f=JSON.parse(line);
      if(f.id===undefined)return; // Do not collect/expose Session notifications or tool payloads.
      if(f.method){child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:f.id,error:{code:-32601,message:'No external answerer in memory CLI.'}})+'\n');return;}
      const deferred=requests.get(f.id);if(!deferred)return;
      requests.delete(f.id);if(f.error)deferred.reject(new Error(f.error.message));else deferred.resolve(f.result);
    }catch{abort(new Error('Invalid SDK response.'));}
  });
  const rpc=(method,params)=>{const d=Promise.withResolvers(),id=++seq;requests.set(id,d);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');return own(d.promise);};
  // Dependency/stdio boot faults must not wait forever. No fixed deadline on extraction itself.
  const startup=setTimeout(()=>abort(new Error('SDK memory companion did not become ready. Check the sdk profile and DSH installation.')),30000);
  try{
    const r=await own(ready.promise);
    const welcome=await rpc('initialize',{provider:r.provider,model:r.model,...(r.reasoningEffort?{reasoningEffort:r.reasoningEffort}:{}),cwd:process.cwd()});
    if(welcome?.serverInfo?.name!=='deepseek-harness-sdk-runtime')throw new Error('Unexpected SDK runtime.');
    const activated=await rpc('session/working-directory/get',{sessionId:r.sessionId});
    if(!activated?.cwd)throw new Error('SDK failed to create the reserved session.');
    clearTimeout(startup);
    child.send({kind:'run',text:task},err=>{if(err)abort(err);});
    const {kind,sessionId,...receipt}=await own(result.promise);
    if(sessionId!==r.sessionId)throw new Error('Unexpected benchmark session.');
    await rpc('session/wait',{sessionId});
    await rpc('shutdown',{});child.stdin.end();const code=await life.exit;
    if(code!==0)return code;
    const success=receipt.reason==='completed' && receipt.extraction==='settled';
    if(options.json)process.stdout.write(JSON.stringify({sessionId,...receipt})+'\n');
    else {process.stdout.write(receipt.response+'\n');process.stderr.write(`dsh-zcode-memory: turn=${receipt.turn}, primary=${receipt.reason}, extraction=${receipt.extraction}\n`);}
    return success?0:1;
  } catch(error){if(life.code())return life.code();throw error;} finally {
    clearTimeout(startup);lines.close();
    if(child.exitCode===null && child.signalCode===null){child.kill('SIGTERM');const stop=setTimeout(()=>child.kill('SIGKILL'),5000);try{await life.exit.catch(()=>{});}finally{clearTimeout(stop);}}
    life.stop();
  }
}
if(import.meta.main){try{const parsed=parseArgs(process.argv.slice(2));if(parsed.help)process.stdout.write(help);else process.exitCode=await runCli(parsed);}catch(e){process.stderr.write(`dsh-zcode-memory: ${e.message}\n`);process.exitCode=1;}}
