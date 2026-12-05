// SPDX-License-Identifier: Apache-2.0
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export const editorCopy = {
  zh:{editorChoose:'用本机应用打开…',editorApps:'选择编辑器或应用',editorEmpty:'没有为 Markdown 注册可用应用。',editorStarted:'已交给本机应用。修改后请刷新文件列表。',editorBusy:'处理中…',editorError:'无法打开原文件，请刷新后重试。',editorChanged:'文件已变更，请先刷新预览。',editorClosed:'连接已变化，请重新选择文件。',editorCancel:'取消',editorRefresh:'刷新预览'} ,
  en:{editorChoose:'Open in a local app…',editorApps:'Choose an editor or app',editorEmpty:'No application is registered for Markdown files.',editorStarted:'Handed to the local app. Refresh after editing.',editorBusy:'Working…',editorError:'Could not open the original file. Refresh and try again.',editorChanged:'The file changed. Refresh its preview first.',editorClosed:'The connection changed. Select the file again.',editorCancel:'Cancel',editorRefresh:'Refresh preview'},
};
const noSubscribe=()=>()=>{}, noGen=()=>null, fallback=k=>editorCopy.zh[k]??k;

/** No command/URL/paths come from the DOM. OS associations and one registered
 * target come from the currently connected Host; both native calls need a click. */
export function NoteEditorAction({editors,id,name,preview,onRefresh,t=fallback}) {
  const generation=useSyncExternalStore(editors?.subscribe??noSubscribe,editors?.generation??noGen,noGen);
  const life=useRef(null),pending=useRef(false);
  const [available,setAvailable]=useState(false), [busy,setBusy]=useState(false);
  const [items,setItems]=useState(null), [message,setMessage]=useState(null);
  useEffect(()=>{
    const ctrl=new AbortController();life.current=ctrl;pending.current=false;
    setAvailable(false);setBusy(false);setItems(null);setMessage(null);
    if(editors && generation!==null)void editors.available(ctrl.signal).then(ok=>{if(!ctrl.signal.aborted)setAvailable(ok===true);},()=>{});
    return ()=>ctrl.abort();
  },[editors,generation,id,name,preview]);
  async function action(event,item) {
    const signal=life.current?.signal;
    if(!available||generation===null||!signal||signal.aborted||pending.current)return;
    pending.current=true;setBusy(true);setMessage(null);
    try {
      if(item){await item.open(event.nativeEvent,signal);if(!signal.aborted){setItems(null);setMessage({key:'editorStarted'});}}
      else {const apps=await editors.choices({id,name,preview,event:event.nativeEvent,signal});if(!signal.aborted){setItems(apps);if(!apps.length)setMessage({key:'editorEmpty'});}}
    } catch(e){if(!signal.aborted){setItems(null);setMessage({key:e?.code==='FILE_CHANGED'?'editorChanged':e?.code==='EDITOR_SURFACE_CHANGED'?'editorClosed':'editorError',error:true});}}
    finally{if(!signal.aborted){pending.current=false;setBusy(false);}}
  }
  if(!available||generation===null)return null;
  return h('div',{className:'zmem-editor'},
    h('button',{className:'zmem-editor-button',type:'button',disabled:busy,'aria-expanded':!!items?.length,onClick:e=>{if(items?.length){setItems(null);setMessage(null);}else void action(e);}},t(busy?'editorBusy':'editorChoose')),
    items?.length?h('div',{className:'zmem-editor-apps',role:'group','aria-label':t('editorApps')},
      h('span',null,t('editorApps')+':'),...items.map(item=>h('button',{key:item.id,type:'button',className:'zmem-editor-button',disabled:busy,onClick:e=>void action(e,item)},item.name)),
      h('button',{type:'button',className:'zmem-link-btn',disabled:busy,onClick:()=>{setItems(null);setMessage(null);}},t('editorCancel'))):null,
    message?h('span',{role:message.error?'alert':'status',className:'zmem-inline-note'},t(message.key),message.key==='editorChanged' && onRefresh?h('button',{type:'button',className:'zmem-link-btn',onClick:()=>void onRefresh()},t('editorRefresh')):null):null);
}
