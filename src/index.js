// SPDX-License-Identifier: Apache-2.0
// DSH runtime Adapter for ZCode Memory. Does not modify DSH core or another application's storage.
import z from '@deepseek-ai/schemastery';
import { resolveDshHome,canonicalizeWatchPath } from '@deepseek-ai/dsh-home-paths';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import { createMemoryStorage,createMemoryCatalog,resolvePersistentAgentMemoryRoot } from './storage.js';
import { buildMemoryContent,buildPersistentAgentMemoryPrompt,buildProjectMemoryIndexAttachment } from './prompts.js';
import { createMemoryEngine } from './engine/index.js';
import { createDshMemoryModel,sourceMessages,foregroundPtcWrites,semanticToolName,adaptPromptTools } from './dsh/model.js';
import { createMemoryToolBridge,parseMemoryShell } from './dsh/tools.js';
import { installMemoryRoutes } from './dsh/routes.js';
import { noteMemoryActivity,memoryActivity } from './dsh/diagnostics.js';
import { installTurnPolicy } from './dsh/turn-policy.js';
import { resolveProjectMemoryBinding, resolveAgentMemoryBinding, resolveDiscoveredAgentMemoryBinding, guardAgentMemoryTools } from './dsh/identity.js';

export const name='zcode-memory';
export const inject=['agents','systemPrompt','tools','llm'];
export const Config=z.object({
  enabled:z.boolean().default(false).volatile(),
  use:z.boolean().default(true),
  extractionEnabled:z.boolean().default(true),
  proseMode:z.union(['zcode','enhanced-zh']).default('zcode'),
  agentDirectoryDiscovery:z.object({user:z.object({directory:z.string(),scopes:z.array(z.union(['user','project','local']))}),projects:z.dict(z.array(z.union(['user','project','local'])))}).default({}),
  agentProfileSources:z.object({userDirectory:z.string(),users:z.dict(z.object({file:z.string(),sha256:z.string()})),projects:z.dict(z.dict(z.object({file:z.string(),sha256:z.string()})))}).default({}),
  legacyBindingPolicy:z.union(['source','keep']).default('source'),
  projectMemoryBindings:z.dict(z.object({projectDirectory:z.string(), workspaceIdentity:z.string()})).default({}),
  agentMemoryProfiles:z.dict(z.string()).default({}),
  customAgents:z.dict(z.union(['user','project','local'])).default({}),
});
const controllers=new WeakMap();
export function getController(ctx){return controllers.get(ctx.root??ctx);}

export async function apply(ctx,config){
  // Cordis volatile fields are holders, not booleans. Existing sessions freeze this value at materialization.
  const isEnabled=()=> (typeof config.enabled?.get==='function'?config.enabled.get():config.enabled)===true;
  const homeAnchor=await canonicalizeWatchPath(resolveDshHome()),storageRoot=join(homeAnchor,'zcode-memory');
  const states=new Map();
  const allStates=new Set();
  const initializing=new Set();
  const deferred=new Set();
  let disposed=false;
  const report=error=>ctx.logger.warn('zcode-memory: %s',error?.message??String(error));
  const getState=agent=>{const state=agent?states.get(agent.session.id):undefined;return state?.agent===agent?state:undefined;};
  const turnPolicy=installTurnPolicy(ctx,{getState,createUserMessage,
    canWriteMemory:(agent,tools)=>bridge.surface(agent,tools,ctx.get('workingDirectory')?.get(agent.session)??getState(agent)?.workspaceRoot).tools.some(t=>['write','edit'].includes(t.name.toLowerCase()))
  });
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
    state.closed=true;state.lifecycle?.abort();state.refresh=null;state.engine?.shutdown();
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
  function indexMessage(state,index){
    return createUserMessage({source:{kind:'zcode-memory-index'},content:[{type:'text',text:buildProjectMemoryIndexAttachment({memoryRoot:state.storage.rootDir,content:index.content})}]});
  }
  function stageRefresh(state){
    // session/event is synchronous and forbids reentrant Session.append. Stage
    // only a read; late results cannot inject anything by themselves.
    state.refresh=state.storage.readIndex({signal:state.lifecycle.signal}).catch(error=>({indexError:error}));
  }
  async function admitRefresh(state,signal){
    while(state.refresh){
      const pending=state.refresh;
      const candidate=await pending;
      signal.throwIfAborted();
      if(disposed||state.closed||getState(state.agent)!==state)return;
      if(pending!==state.refresh)continue; // A newer completed summary owns the boundary.
      if(candidate.indexError)report(candidate.indexError);
      const index=candidate.indexError?state.index:candidate;
      const session=state.agent.session;
      const retained=state.indexSeq!==null&&session.surface.nodes.includes(state.indexSeq);
      // A summary may have removed the old attachment. Re-announce even the
      // last good value in that case; never pretend a failed read was a deletion.
      if((retained&&index.content!==state.index.content)||(!retained&&index.content)){
        const message=index.content?indexMessage(state,index):createUserMessage({source:{kind:'zcode-memory-index-cleared'},content:[]});
        const options=retained?{surfaceOp:{op:'replace',startSeq:state.indexSeq,endSeq:state.indexSeq},sourceEventSeqs:[state.indexSeq]}:{surfaceOp:'append'};
        const event=session.append('user/message',message,options);
        state.indexSeq=index.content?event.seq:null;
      }else if(!retained)state.indexSeq=null;
      state.pendingIndex=null;
      state.index=index;
      // Other facts were not restored from the compacted history. Require a
      // fresh Read for them; seed only the exact index observation announced.
      state.readState.clear();
      for(const [key,entry] of index.readState)state.readState.set(key,structuredClone(entry));
      state.refresh=null;
    }
  }
  async function materialize({agent,source,signal}){
    if(disposed)return;
    const existing=states.get(agent.session.id);
    if(existing?.agent===agent&&!existing.closed)return;
    if(existing)closeState(existing);
    const header=agent.session.header;
    // rc.5 stores delegated origin and direct creator in the immutable header.
    // Legacy ordinary forks can have parentSession but are *not* subagents.
    const parent=header.parentSession?states.get(header.parentSession):undefined;
    const isChild=header.origin==='subagent';
    // Inherit the feature switch, not the parent's role eligibility. An ordinary
    // child gets no root library but may itself create a custom-memory child.
    const wanted=source!=='resume'&&parent&&!parent.closed?parent.featureEnabled:isEnabled();
    const workspaceRoot=header.cwd;
    const eligible=wanted&&config.use!==false&&Boolean(workspaceRoot)&&localHost();
    const binding=eligible&&isChild
      ?await resolveDiscoveredAgentMemoryBinding({agent,config,signal}) :resolveAgentMemoryBinding({agent,config});
    if(disposed)return;signal?.throwIfAborted();
    const {key:agentKey,scope:customScope}=binding;
    const enabled=eligible&&(!isChild||Boolean(customScope));
    const lifecycle=new AbortController();
    const initSignal=signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;
    const state={agent,enabled,featureEnabled:wanted,closed:false,lifecycle,workspaceRoot,customScope,isChild,readState:new Map(),disposers:[],pendingIndex:null,indexSeq:null,refresh:null,extractionEnabled:config.extractionEnabled!==false};
    state.profileSource=binding.profileSource;
    state.diagnostics=[...binding.diagnostics];
    for(const diagnostic of state.diagnostics) report(new Error(diagnostic.message));
    states.set(agent.session.id,state);allStates.add(state);
    clearPriorIndex(agent);
    // A rejected directory declaration cannot remove restrictions from an existing
    // trusted agent binding simply by disabling its memory scope.
    if(eligible && (isChild||customScope) && (binding.deniedTools.length||binding.allowedTools!==undefined)){
      state.disposers.push(guardAgentMemoryTools(agent,binding.deniedTools,binding.allowedTools));
    }
    if(!enabled)return;
    // Canonicalize only the host-selected anchor; storage must see every component below it.
    const rootAnchor=customScope&&customScope!=='user'?await canonicalizeWatchPath(workspaceRoot):homeAnchor;
    const rootDir=customScope?resolvePersistentAgentMemoryRoot({agentName:agentKey,scope:customScope,storageRoot,workspaceRoot:rootAnchor}):undefined;
    if(state.closed||disposed)return;
    signal?.throwIfAborted();
    const project=customScope?{workspacePath:workspaceRoot,source:'agent-profile',diagnostics:[]}:await resolveProjectMemoryBinding({ctx,agent,config,storageRoot,signal:initSignal});
    if(state.closed||disposed)return;
    initSignal.throwIfAborted();
    state.bindingSource=project.source;
    state.diagnostics.push(...project.diagnostics);
    for(const diagnostic of project.diagnostics)report(new Error(diagnostic.message));
    const storage=createMemoryStorage({storageRoot,workspacePath:project.workspacePath,workspaceIdentity:project.workspaceIdentity,sessionId:agent.session.id,...(rootDir?{rootDir,rootAnchor}:{})});
    try{await storage.ensure({signal:initSignal});}catch(error){
      if(state.closed||disposed)return;
      initSignal.throwIfAborted();state.enabled=false;
      state.diagnostics.push({code:'MEMORY_ROOT_UNAVAILABLE',message:'The authorized memory directory is unavailable; this session has no active memory bank.'});
      report(error);return;
    }
    if(state.closed||disposed)return;
    initSignal.throwIfAborted();state.storage=storage;
    let index;
    try{index=await storage.loadIndexOnce({signal:initSignal});}catch(error){if(state.closed||disposed)return;throw error;}
    if(state.closed||disposed)return;
    signal?.throwIfAborted();
    if(index.indexError)report(index.indexError);
    state.index=index;
    state.readState=storage.createReadState(index.readState);
    const tools=ctx.tools.schemas(agent);
    const prompt=customScope?buildPersistentAgentMemoryPrompt({indexContent:index.raw,rootDir:storage.rootDir,scope:customScope}):buildMemoryContent(storage.rootDir,'default-index');
    state.disposers.push(agent.ctx.systemPrompt.section({name:'dsh-zcode-memory:rules',order:420,interpolate:false,text:adaptPromptTools(prompt,tools)}));
    if(!customScope&&index.content)state.pendingIndex=indexMessage(state,index);
    if(!customScope&&!isChild&&state.extractionEnabled){
      state.ptcWrites=foregroundPtcWrites(storage.rootDir,workspaceRoot);
      for(const event of agent.session.log)state.ptcWrites.observe(event);
    }
    state.engine=createMemoryEngine({storage,readState:state.readState,onError(error){
      report(error);
      if(!state.closed)noteMemoryActivity(agent.session,'failure');
    }});
    // Agent scope disposal and plugin disposal share the same idempotent shutdown.
    state.disposers.push(agent.ctx.effect(()=>()=>closeState(state),'zcode-memory lifecycle'));
  }
  ctx.on('agent/created',input=>{
    const pending=materialize(input).finally(()=>initializing.delete(pending));
    initializing.add(pending);return pending;
  });
  // Installing a plugin does not turn it on retroactively in already-running sessions.
  for(const agent of ctx.agents.list())states.set(agent.session.id,{agent,enabled:false,featureEnabled:false,closed:false,disposers:[]});
  ctx.on('agent/pre-step',async({agent,signal},next)=>{
    const decision=await next();
    const state=getState(agent);
    if(!state?.enabled||state.closed||decision.kind==='reject')return decision;
    signal.throwIfAborted();
    if(state.refresh){
      await admitRefresh(state,signal);
      if(state.closed||disposed)return decision;
      signal.throwIfAborted();
    }
    const additions=[];
    if(state.pendingIndex&&decision.messages.length&&!decision.messages.some(message=>message.id===state.pendingIndex.id))additions.push(state.pendingIndex);
    const update=state.engine.consumeMemoryUpdate();
    if(update)additions.push(createUserMessage({source:{kind:'zcode-memory-update'},content:[{type:'text',text:typeof update==='string'?update:update.content??update.text??JSON.stringify(update)}]}));
    return additions.length?{...decision,messages:[...decision.messages,...additions]}:decision;
  },{prepend:true});
  // rc.5 overflow recovery retries the same step, without another pre-step.
  ctx.on('agent/request-error',async({agent,signal},next)=>{
    const decision=await next();
    const state=getState(agent);
    if(decision?.kind==='retry'&&state?.refresh&&!state.closed)await admitRefresh(state,signal);
    return decision;
  },{prepend:true});
  ctx.on('session/event',(session,event)=>{
    const state=states.get(session.id);
    if(!state?.enabled||state.closed||!state.engine||state.agent.session!==session)return;
    state.ptcWrites?.observe(event);
    if(event.type==='user/message'&&state.pendingIndex?.id===event.data.id){state.indexSeq=event.seq;state.pendingIndex=null;}
    if(event.surfaceOp?.op==='replace'||event.type.startsWith('compaction/'))state.engine.resetRecall();
    if(event.type==='compaction/end'&&event.data.error===undefined&&!state.customScope&&!state.isChild)stageRefresh(state);
    if(event.type!=='turn/end'||event.data.reason?.kind!=='completed'||state.customScope||state.isChild||!state.extractionEnabled||turnPolicy.shouldSkip(state.agent,event.data.turn))return;
    const header=session.requestHeader();
    if(!header?.config?.provider||!header.config.model)return;
    const messages=session.deriveMessages();
    const workingDirectory=ctx.get('workingDirectory')?.get(session)??state.workspaceRoot;
    const surface=bridge.surface(state.agent,header.tools??[],workingDirectory);
    if(!surface.tools.length)return;
    const tools=surface.tools.map(tool=>({...tool,semanticName:semanticToolName(tool.name),inputSchema:tool.parameters}));
    const durableMessages=sourceMessages(messages,tools,{proseMode:config.proseMode,ptcWrites:state.ptcWrites?.messages});
    const boundaryMessageId=durableMessages.at(-1)?.id;
    if(!boundaryMessageId)return;
    const snapshot={
      strictPtc:Boolean(surface.ptc),
      boundaryMessageId,durableMessages,messages,tools,readState:new Map(state.readState),
      memoryRoot:state.storage.rootDir,workingDirectory,workspaceRoot:state.workspaceRoot,
      model:createDshMemoryModel({ctx,session,config:header.config,isClosed:()=>state.closed||disposed}),
      executeTool:async(call,options)=>{
        options.abortSignal?.throwIfAborted();
        noteMemoryActivity(session,'tool-call');
        const result=await bridge.execute(state.agent,call,{...options,workingDirectory,ptc:surface.ptc});
        if(!state.closed)noteMemoryActivity(session,'tool-result',result.success===false);
        return result;
      },
      prepareRequest:(prompt,snapshot)=>({messages:[...snapshot.messages,{role:'user',content:adaptPromptTools(prompt,snapshot.tools)+(surface.ptc?'\nFor this background memory task, call only the listed file tools directly. Supply ordinary JSON arguments and paths inside the memory directory. Do not generate program code, run_code, shell commands, or a tool outside that list.':'')}],tools:snapshot.tools}),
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
    runMemoryPrompt:turnPolicy.runMemoryPrompt,
    drainSession:turnPolicy.drainSession,
    async drain(){await Promise.allSettled([...initializing]);await Promise.all([...deferred]);await Promise.all([...allStates].map(s=>s.engine?.drain()));},
    inspect(sessionId){const s=states.get(sessionId);return s?{enabled:s.enabled,closed:s.closed,rootDir:s.storage?.rootDir,bindingSource:s.bindingSource,profileSource:s.profileSource,activity:memoryActivity(s.agent.session),diagnostics:s.diagnostics?.map(d=>({...d}))??[],customScope:s.customScope,cursor:s.engine?.getCursor(),pending:s.engine?.hasPendingWork()??false}:undefined;},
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
