// SPDX-License-Identifier: Apache-2.0
// One process-local IPC companion for the *new*, SDK-created Session. No
// generic lookup by caller-selected id, no resume, no remote listener, no
// side-door tool invocation. The SDK continues to own activation and shutdown.
import {randomUUID} from 'node:crypto';
export const name='zcode-memory-stdio-companion';
export const inject=['sdkSessionActivation','agents','agentDefaultModel','appReady'];
const send = frame => {if (process.connected && process.send) process.send(frame,()=>{});};
export function apply(ctx) {
  if (!process.connected || !process.send) throw new Error('Memory bench companion requires its private CLI parent process.');
  const id=`session-memory-bench-${randomUUID()}`, life=new AbortController();
  let agent, started=false;
  ctx.on('agent/created',e=>{ if (e.agent.id===id && e.source==='startup' && !e.agent.session.header.isSeeded && !e.agent.session.header.origin && !e.agent.session.header.parentSession) agent=e.agent; });
  ctx.on('agent/disposed',e=>{if(e.agent===agent){agent=undefined;life.abort();}});
  const onMessage=async msg=>{
    if (started || msg?.kind!=='run')return;
    started=true;
    try {
      if (!agent || agent.status!=='idle') throw new Error('SDK did not create the reserved fresh root.');
      // Fetch the activated package instance from the SDK profile's loader tree.
      // Importing the CLI's copy directly could pick a different WeakMap.
      const entry=ctx.loader.resolve('include:zcode-memory');
      const memory=entry?.moduleNamespace?.getController?.(ctx);
      if (!memory?.runMemoryPrompt) throw new Error('Install and enable @local/dsh-zcode-memory in the sdk profile; Desktop is a separate profile.');
      const owner=agent;
      const output=await memory.runMemoryPrompt(owner,msg.text,{mode:'bench',signal:life.signal});
      const last=owner.session.snapshotEvents().findLast(e=>e.type==='assistant/message' && e.data.turn===output.turn);
      const response=last?.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('')??'';
      send({kind:'result',sessionId:id,turn:output.turn,reason:output.reason,extraction:output.extraction,response});
    } catch(err){send({kind:'error',message:err instanceof Error?err.message:'Memory bench failed.'});}
  };
  process.on('message',onMessage);
  const release=ctx.appReady.onReady(()=>{
    const {provider,model,reasoningEffort}=ctx.agentDefaultModel.currentSelection();
    send({kind:'ready',sessionId:id,provider,model,...(reasoningEffort?{reasoningEffort}:{})});
  });
  ctx.effect(()=>()=>{release();process.off('message',onMessage);life.abort();});
}
