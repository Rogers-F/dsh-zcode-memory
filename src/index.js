// SPDX-License-Identifier: Apache-2.0
// DSH runtime Adapter for ZCode Memory. Does not modify DSH core or another application's storage.
import z from '@deepseek-ai/schemastery';
import { resolveDshHome,canonicalizeWatchPath } from '@deepseek-ai/dsh-home-paths';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import { createMemoryStorage,createMemoryCatalog,resolvePersistentAgentMemoryRoot } from './storage.js';
import { buildMemoryContent,buildPersistentAgentMemoryPrompt,buildProjectMemoryIndexAttachment } from './prompts.js';
import { createMemoryEngine } from './engine/index.js';
import { createDshMemoryModel,sourceMessages,semanticToolName,adaptPromptTools,recordMemoryEvent } from './dsh/model.js';
import { createMemoryToolBridge,parseMemoryShell } from './dsh/tools.js';
import { installMemoryRoutes } from './dsh/routes.js';

export const name='zcode-memory';
export const inject=['agents','systemPrompt','tools','llm'];
export const Config=z.object({
  enabled:z.boolean().default(false).volatile(),
  use:z.boolean().default(true),
  extractionEnabled:z.boolean().default(true),
  customAgents:z.dict(z.union(['user','project','local'])).default({}),
});
const controllers=new WeakMap();
export function getController(ctx){return controllers.get(ctx.root??ctx);}

export async function apply(ctx,config){
  // Cordis volatile fields are holders, not booleans. Existing sessions freeze this value at materialization.
  const isEnabled=()=> (typeof config.enabled?.get==='function'?config.enabled.get():config.enabled)===true;
  const storageRoot=await canonicalizeWatchPath(join(resolveDshHome(),'zcode-memory'));
  const states=new Map();
  const allStates=new Set();
  const initializing=new Set();
  const deferred=new Set();
  let disposed=false;
  const report=error=>ctx.logger.warn('zcode-memory: %s',error?.message??String(error));
  const getState=agent=>{const state=agent?states.get(agent.session.id):undefined;return state?.agent===agent?state:undefined;};
  const localHost=()=>{
    const fs=ctx.get('fs');
    return !fs||typeof fs.processPathFromHostPath==='function'&&fs.processPathFromHostPath(storageRoot)!==undefined;
  };
  const catalog=createMemoryCatalog({storageRoot});
  const bridge=createMemoryToolBridge({ctx,getState,onTool(exec,value,isBackground){
    if(isBackground)return; // Foreground DSH loop already records the authoritative tool event.
  }});
  function closeState(state){
    if(!state||state.closed)return;
    state.closed=true;state.lifecycle?.abort();state.engine?.shutdown();
    for(const stop of state.disposers.splice(0))stop();
    // Retain an old generation only while cancelled work is settling, not for the profile's whole lifetime.
    void Promise.resolve(state.engine?.drain()).catch(report).finally(()=>{
      allStates.delete(state);
      if(states.get(state.agent.session.id)===state)states.delete(state.agent.session.id);
      state.readState?.clear();state.pendingIndex=null;
    });
  }
  function clearPriorIndex(agent){
    const entries=agent.session.snapshotEvents();
    const visible=new Set(agent.session.surface.nodes);
    for(const event of entries){
      if(event.type!=='user/message'||!visible.has(event.seq)||event.data.source?.kind!=='zcode-memory-index')continue;
      agent.session.append('user/message',createUserMessage({content:[],source:{kind:'zcode-memory-index-cleared'}}),{surfaceOp:{op:'replace',startSeq:event.seq,endSeq:event.seq},sourceEventSeqs:[event.seq]});
    }
  }
  async function materialize({agent,source,signal}){
    if(disposed)return;
    const existing=states.get(agent.session.id);
    if(existing?.agent===agent&&!existing.closed)return;
    if(existing)closeState(existing);
    const header=agent.session.header;
    const parent=header.parentSession?states.get(header.parentSession):undefined;
    const customScope=config.customAgents?.[header.agentPreset??agent.id];
    const isChild=header.origin==='subagent'||ctx.agents.list().some(other=>other!==agent&&ctx.agents.isOwnedBy(agent.id,other));
    const wanted=source!=='resume'&&parent?parent.enabled:isEnabled();
    const workspaceRoot=header.cwd;
    const enabled=wanted&&config.use!==false&&Boolean(workspaceRoot)&&localHost()&&(!isChild||Boolean(customScope));
    const lifecycle=new AbortController();
    const initSignal=signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;
    const state={agent,enabled,closed:false,lifecycle,workspaceRoot,customScope,isChild,readState:new Map(),disposers:[],pendingIndex:null,extractionEnabled:config.extractionEnabled!==false};
    states.set(agent.session.id,state);allStates.add(state);
    clearPriorIndex(agent);
    if(!enabled)return;
    const rootDir=customScope?await canonicalizeWatchPath(resolvePersistentAgentMemoryRoot({agentName:header.agentPreset??agent.id,scope:customScope,storageRoot,workspaceRoot})):undefined;
    if(state.closed||disposed)return;
    signal?.throwIfAborted();
    const storage=createMemoryStorage({storageRoot,workspacePath:workspaceRoot,sessionId:agent.session.id,...(rootDir?{rootDir}:{})});
    state.storage=storage;
    try{await storage.ensure({signal:initSignal});}catch(error){if(!state.closed)report(error);}
    if(state.closed||disposed)return;
    signal?.throwIfAborted();
    let index;
    try{index=await storage.loadIndexOnce({signal:initSignal});}catch(error){if(state.closed||disposed)return;throw error;}
    if(state.closed||disposed)return;
    signal?.throwIfAborted();
    if(index.indexError)report(index.indexError);
    state.readState=index.readState;
    const tools=ctx.tools.schemas(agent);
    const prompt=customScope?buildPersistentAgentMemoryPrompt({indexContent:index.raw,rootDir:storage.rootDir,scope:customScope}):buildMemoryContent(storage.rootDir,'default-index');
    state.disposers.push(agent.ctx.systemPrompt.section({name:'dsh-zcode-memory:rules',order:420,interpolate:false,text:adaptPromptTools(prompt,tools)}));
    if(!customScope&&index.content)state.pendingIndex=createUserMessage({
      source:{kind:'zcode-memory-index'},
      content:[{type:'text',text:buildProjectMemoryIndexAttachment({memoryRoot:storage.rootDir,content:index.content})}],
    });
    state.engine=createMemoryEngine({storage,readState:state.readState,onError(error){
      report(error);
      if(!state.closed)try{recordMemoryEvent(agent.session,'failure',{message:error?.message??String(error),code:error?.code??null});}catch{}
    }});
    // Agent scope disposal and plugin disposal share the same idempotent shutdown.
    state.disposers.push(agent.ctx.effect(()=>()=>closeState(state),'zcode-memory lifecycle'));
  }
  ctx.on('agent/created',input=>{
    const pending=materialize(input).finally(()=>initializing.delete(pending));
    initializing.add(pending);return pending;
  });
  // Installing a plugin does not turn it on retroactively in already-running sessions.
  for(const agent of ctx.agents.list())states.set(agent.session.id,{agent,enabled:false,closed:false,disposers:[]});
  ctx.on('agent/pre-step',async({agent,signal},next)=>{
    const decision=await next();
    const state=getState(agent);
    if(!state?.enabled||state.closed||decision.kind==='reject')return decision;
    signal.throwIfAborted();
    const additions=[];
    if(state.pendingIndex&&decision.messages.length&&!decision.messages.some(message=>message.id===state.pendingIndex.id))additions.push(state.pendingIndex);
    const update=state.engine.consumeMemoryUpdate();
    if(update)additions.push(createUserMessage({source:{kind:'zcode-memory-update'},content:[{type:'text',text:typeof update==='string'?update:update.content??update.text??JSON.stringify(update)}]}));
    return additions.length?{...decision,messages:[...decision.messages,...additions]}:decision;
  });
  ctx.on('session/event',(session,event)=>{
    const state=states.get(session.id);
    if(!state?.enabled||state.closed||!state.engine||state.agent.session!==session)return;
    if(event.type==='user/message'&&state.pendingIndex?.id===event.data.id)state.pendingIndex=null;
    if(event.surfaceOp?.op==='replace'||event.type.startsWith('compaction/'))state.engine.resetRecall();
    if(event.type!=='turn/end'||event.data.reason?.kind!=='completed'||state.customScope||state.isChild||!state.extractionEnabled)return;
    const header=session.requestHeader();
    if(!header?.config?.provider||!header.config.model)return;
    const messages=session.deriveMessages();
    const tools=(header.tools??[]).map(tool=>({...tool,semanticName:semanticToolName(tool.name),inputSchema:tool.parameters}));
    const durableMessages=sourceMessages(messages,tools);
    const boundaryMessageId=durableMessages.at(-1)?.id;
    if(!boundaryMessageId)return;
    const workingDirectory=ctx.get('workingDirectory')?.get(session)??state.workspaceRoot;
    const snapshot={
      boundaryMessageId,durableMessages,messages,tools,readState:new Map(state.readState),
      memoryRoot:state.storage.rootDir,workingDirectory,workspaceRoot:state.workspaceRoot,
      model:createDshMemoryModel({ctx,session,config:header.config,isClosed:()=>state.closed||disposed}),
      executeTool:async(call,options)=>{
        options.abortSignal?.throwIfAborted();
        recordMemoryEvent(session,'tool-call',{name:call.name,input:call.input});
        const result=await bridge.execute(state.agent,call,{...options,workingDirectory});
        if(!state.closed)recordMemoryEvent(session,'tool-result',{name:call.name,...result});
        return result;
      },
      prepareRequest:(prompt,snapshot)=>({messages:[...snapshot.messages,{role:'user',content:adaptPromptTools(prompt,snapshot.tools)}],tools:snapshot.tools}),
      isReadOnlyShell:(command,context)=>{const p=parseMemoryShell(command,context);return p!==undefined&&p.kind!=='remove';},
      isContainedShellRemoval:(command,context)=>parseMemoryShell(command,context)?.kind==='remove',
      collectShellRemovalPaths:(command,context)=>{const p=parseMemoryShell(command,context);return p?.kind==='remove'?p.paths:[];},
    };
    // Synchronous snapshot, asynchronous scheduling: avoids reentrant Session.append while publishing turn/end.
    const pending=Promise.resolve().then(()=>{if(!state.closed&&!disposed)state.engine.schedule(snapshot);}).catch(report).finally(()=>deferred.delete(pending));
    deferred.add(pending);
  });
  ctx.on('agent/disposed',({agent})=>closeState(getState(agent)));
  ctx.on('session/disposed',session=>{const state=states.get(session.id);if(state?.agent.session===session)closeState(state);});
  const controller={
    async drain(){await Promise.allSettled([...initializing]);await Promise.all([...deferred]);await Promise.all([...allStates].map(s=>s.engine?.drain()));},
    inspect(sessionId){const s=states.get(sessionId);return s?{enabled:s.enabled,closed:s.closed,rootDir:s.storage?.rootDir,customScope:s.customScope,cursor:s.engine?.getCursor(),pending:s.engine?.hasPendingWork()??false}:undefined;},
    getSettings:()=>({enabled:isEnabled(),local:localHost(),sessionScoped:true,branch:'default-index'}),
    async setEnabled(enabled){
      if(typeof enabled!=='boolean')throw Object.assign(new Error('enabled must be boolean'),{code:'INVALID_SETTINGS'});
      const settings=ctx.get('settings');
      if(!settings)throw Object.assign(new Error('Persistent DSH settings service is unavailable'),{code:'SETTINGS_UNAVAILABLE'});
      await settings.update('zcode-memory',{enabled});
      return controller.getSettings();
    },
    catalog,
    async close({timeoutMs=60000}={}){
      disposed=true;for(const state of allStates)closeState(state);
      let timer;
      try{await Promise.race([controller.drain(),new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);timer.unref?.();})]);}
      finally{if(timer)clearTimeout(timer);}
    },
  };
  controllers.set(ctx.root??ctx,controller);
  ctx.inject(['connection'],connectionCtx=>installMemoryRoutes(connectionCtx,controller));
  ctx.effect(()=>()=>controller.close(),'zcode-memory shutdown');
  // 修复启用失败：Cordis 将 apply 的返回值作为 effect 收集，不能返回普通 controller 对象。
  // 清理已由上方 ctx.effect 注册；控制器仅通过 getController(ctx) 读取，入口应返回 void。
}
