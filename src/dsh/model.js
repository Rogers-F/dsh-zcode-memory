// DSH Adapter for the ZCode Memory model seam. Apache-2.0; new adaptation, 2026.
import { BlockAssembler, createMessage, createUserMessage, createSystemMessage, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { noteMemoryActivity } from './diagnostics.js';
import { resolveContainedMemoryFilePath } from '../storage.js';

const textBlocks = value => typeof value === 'string' ? [{ type: 'text', text: value }] : (value ?? []);
export function toDshMessage(message, route) {
  // Preserve already canonical immutable DSH messages, including media and replay state.
  if (message.id && message.source && !message.toolCalls) return message;
  const blocks = textBlocks(message.content);
  if (message.role === 'system') return createSystemMessage(blocks.filter(x=>x.type==='text').map(x=>x.text).join('\n'));
  if (message.role === 'assistant') return createAssistantMessage({
    source: route,
    content: [...blocks, ...(message.toolCalls ?? []).map(call => ({type:'tool-call',id:call.id,name:call.name,arguments:JSON.stringify(call.input ?? {})}))],
  });
  if (message.role === 'tool') return createToolResultMessage({callId:message.toolCallId,content:blocks,isError:message.isError===true});
  if (message.role === 'developer') return createMessage({role:'developer',content:blocks,source:{kind:'zcode-memory'}});
  return createUserMessage({content:blocks,source:{kind:'zcode-memory-extraction'}});
}

export function createDshMemoryModel({ctx,session,config,toolHistory=session.toolHistory?.(),isClosed=()=>false}) {
  const route = {provider:config.provider,model:config.model};
  return {
    properties:{supportsJsonSchemaOutput:false,inputFormat:['text','image']},
    async generateText(request) {
      const signal = request.abortSignal;
      signal?.throwIfAborted();
      if (isClosed()) throw new DOMException('Memory session closed','AbortError');
      if (request.responseJsonSchema) {
        throw new Error('DSH 0.2.2-rc.5 has no public native structured-output contract; dormant semantic selector cannot be enabled through this Adapter.');
      }
      const prepared = await ctx.llm.prepareCall(config, signal, (controls, info) => {
        const next={...controls};
        const effort=info.reasoning?.efforts?.[0];
        if(effort) next.reasoningEffort=effort.id;
        const requested=request.options?.maxOutputTokens??request.options?.maxTokens;
        if(requested)next.maxTokens=Math.min(requested,info.maxTokens??requested);
        return next;
      });
      signal?.throwIfAborted();
      if(isClosed()) throw new DOMException('Memory session closed','AbortError');
      const messages=request.messages.map(message=>toDshMessage(message,route));
      const tools=(request.tools??[]).map(tool=>{
        const {semanticName,inputSchema,normalizeInput,sideEffectScope,...wire}=tool;
        return {...wire,description:wire.description??'',parameters:wire.parameters??inputSchema??{type:'object'}};
      });
      noteMemoryActivity(session,'request');
      const accumulator=new BlockAssembler();
      for await (const chunk of prepared.stream({...prepared.config,messages,...(tools.length?{tools}:{}),...(toolHistory?{toolHistory}:{}),signal})) {
        signal?.throwIfAborted();
        if(isClosed()) throw new DOMException('Memory session closed','AbortError');
        accumulator.push(chunk);
      }
      signal?.throwIfAborted();
      if (accumulator.finish.kind==='error') throw Object.assign(new Error(accumulator.finish.failure?.message??'Memory model failed'),{code:accumulator.finish.failure?.code});
      if (accumulator.finish.kind==='aborted') throw new DOMException('Memory model aborted','AbortError');
      const blocks=accumulator.blocks();
      noteMemoryActivity(session,'response');
      return {
        assistantMessage:accumulator.message({...route,...(accumulator.replayState?{replayState:accumulator.replayState}:{})}),
        text:blocks.filter(x=>x.type==='text').map(x=>x.text).join(''),
        reasoning:blocks.filter(x=>x.type==='reasoning'),
        toolCalls:blocks.filter(x=>x.type==='tool-call').map(x=>({id:x.id,name:x.name,input:typeof x.arguments==='string'?JSON.parse(x.arguments):x.arguments})),
      };
    },
  };
}

// Preserve the original text in the model request. For Han prose, ICU supplies
// word boundaries where a whitespace-only gate would discard the entire turn.
const hanWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export function hasSegmentedProse(text) {
  if (!/\p{Script=Han}/u.test(text)) return false;
  let words = 0;
  for (const part of hanWordSegmenter.segment(text)) if (part.isWordLike && ++words >= 3) return true;
  return false;
}

// Correlate host dispatch starts with the *foreground message that owned the call*.
// Keep only message ids: no program parsing, note text, or duplicate model messages.
export function foregroundPtcWrites(rootDir,workspaceRoot){
  const messages=new Set(),started=new Set();let owner,cwd=workspaceRoot;
  return {messages,observe({type,data}){
    if(type==='working-directory/change'){cwd=data.cwd;return;}
    if(type==='assistant/message'){
      started.clear();const calls=data.message.content.filter(b=>b.type==='tool-call'&&b.name==='run_code');
      owner=calls.length?{turn:data.turn,step:data.step,id:data.message.id,calls:new Set(calls.map(b=>b.id))}:null;return;
    }
    if(!owner)return;
    if(type==='step/end'||type==='turn/end'){owner=null;started.clear();return;}
    if(type==='tool/call'&&data.turn===owner.turn&&data.step===owner.step&&data.name==='run_code'&&owner.calls.has(data.callId))started.add(data.callId);
    if(type==='tool/result')started.delete(data.message.callId);
    if(type==='tool/ptc-dispatch-start'&&data.rootCallId===data.parentCallId&&started.has(data.rootCallId)&&['write','edit'].includes(data.name)
      &&resolveContainedMemoryFilePath({rootDir,workspaceRoot,workingDirectory:cwd,filePath:data.arguments?.file_path}))messages.add(owner.id);
  }};
}

export function sourceMessages(messages, tools, { proseMode = 'zcode', ptcWrites } = {}) {
  const aliases = new Map(tools.map(t=>[t.name,t.semanticName??t.name]));
  // ZCode's durable conversation stores only user/assistant records; tool results
  // belong to assistant parts. Keep DSH's separate tool-role messages on the
  // provider replay path, but do not count them again in the extraction window.
  return messages.filter(m=>m.role==='user'||m.role==='assistant').map(message=>({
    id:message.id,
    role:message.role,
    ...(message.role==='assistant'&&ptcWrites?.has(message.id)?{attemptedPtcMemoryWrite:true}:{}),
    synthetic:message.role==='user'&&message.source?.kind!=='user',
    // 上游 v4.0.0 按 semantics.kind/uiVisibility 识别隐藏提醒记录；DSH 用 source.kind 表达同一件事。
    ...(typeof message.source?.kind==='string'?{sourceKind:message.source.kind}:{}),
    parts: textBlocks(message.content).flatMap(block=> {
      if(block.type==='text') return [{type:'text',text:block.text,...(proseMode === 'enhanced-zh' && message.role==='user' && message.source?.kind==='user' && hasSegmentedProse(block.text)?{hasSegmentedProse:true}:{})}];
      if(block.type==='tool-call') {
        let input;try{input=typeof block.arguments==='string'?JSON.parse(block.arguments):block.arguments;}catch{input={};}
        return [{type:'tool',tool:aliases.get(block.name)??block.name,state:{input}}];
      }
      return [];
    }),
  }));
}

export const semanticToolName = name => ({read:'Read',write:'Write',edit:'Edit',glob:'Glob',grep:'Grep',bash:'Bash',pwsh:'Bash',subagent:'Agent',spawn_teammate:'Agent'})[name]??name;
export function adaptPromptTools(text,tools) {
  const names=new Set(tools.map(t=>t.name));
  let result=text;
  for (const [upper,lower] of [['Read','read'],['Write','write'],['Edit','edit'],['Grep','grep'],['Glob','glob']]) if(names.has(lower)) result=result.replace(new RegExp(`\\b${upper}\\b`,'g'),lower);
  if(!names.has('bash')&&names.has('pwsh')) result += '\n\nDSH Windows Adapter: the actual shell tool is pwsh. Background memory work accepts only single literal-path Get-Content, Get-ChildItem, Get-Item, Test-Path, and Remove-Item -LiteralPath commands (no script, pipeline, redirect, recursion, or wildcards). Prefer read/write/edit tools. To forget a fact, remove its .md with Remove-Item -LiteralPath and update MEMORY.md with edit.';
  return result;
}
