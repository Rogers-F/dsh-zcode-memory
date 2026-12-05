// SPDX-License-Identifier: Apache-2.0
// Trusted Host controls for one execution. Nothing in model/user text is a policy flag.
const fail = (code, message) => Object.assign(new Error(message), { code });

function waitFor(promise, signal) {
  signal?.throwIfAborted();
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const clear = () => signal.removeEventListener('abort', abort);
    const abort = () => { clear(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(x => { clear(); resolve(x); }, e => { clear(); reject(e); });
  });
}

/** Optional slash commands use the same Host method as a one-shot embedding. */
export function installTurnPolicy(ctx, { getState, createUserMessage, canWriteMemory = (_agent,tools) => tools.some(t=>['write','edit'].includes(t.name.toLowerCase())) }) {
  const tickets = new Map(); // Exact live Session object; cold resume never inherits transient execution flags.
  const unload = new AbortController();
  function ticketFor(agent) { return tickets.get(agent.session); }
  function pendingInput(agent) { return agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0; }
  function shouldSkip(agent, turn) {
    const ticket = ticketFor(agent);
    if (ticket && Number.isSafeInteger(turn) && ticket.turn === turn) {
      if(ticket.mode==='prompt')return true;
      // rc.5 PTC-only exposes run_code, not its underlying SDK bindings. Never
      // run arbitrary code or switch executors to obtain missing permissions.
      if(!canWriteMemory(agent,agent.session.requestHeader()?.tools??[])) {
        ticket.unsupportedTools=true;return true;
      }
      return false;
    }
    // The native one-shot runner composes this service; its argv has no memory-bench option.
    return ctx.get('headlessStartup') !== undefined;
  }
  function detach(ticket) {
    if (tickets.get(ticket.session) === ticket) tickets.delete(ticket.session);
  }
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const t = ticketFor(agent);
    if (t && t.messageId === message.id && t.turn === undefined) t.turn = turn;
  });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const t = ticketFor(agent);
    if (t && t.messageId === message.id && t.turn === undefined) {
      detach(t); t.resolve({ error: fail('MEMORY_PROMPT_DISCARDED', '提交的消息已取消或被替换，未绑定任何回合。') });
    }
  });
  ctx.on('session/event', (session, e) => {
    const t = tickets.get(session);
    if (!t) return;
    if (e.type === 'user/message' && t.messageId === e.data.id) t.admitted = true;
    if (e.type !== 'turn/end' || t.turn !== e.data.turn) return;
    const reason = e.data.reason.kind;
    const boundary = t.admitted && reason === 'completed' && t.mode === 'bench'
      ? session.deriveMessages().findLast(m => m.role === 'assistant' || m.role === 'user')?.id : undefined;
    // Keep the flag valid for every synchronous listener of this exact turn/end.
    t.ended = true;
    queueMicrotask(() => { detach(t); t.resolve({ reason, boundary }); });
  });
  ctx.on('agent/status', ({agent,status}) => {
    const t = ticketFor(agent);
    // A fatal driver error can end before turn/end commits. Do not mistake it
    // for a success or hang indefinitely. keepInbox still owns a parked input.
    if (t && status === 'idle' && !t.ended && !agent.inbox.nextTurn.some(m => m.id === t.messageId)) {
      detach(t); t.resolve({error:fail('MEMORY_TURN_UNSETTLED','宿主未提交本轮结束事件。')});
    }
  });
  ctx.on('agent/disposed', ({agent}) => {
    const t = ticketFor(agent);
    if (t) { detach(t); t.resolve({ error: fail('MEMORY_SESSION_CLOSED', '会话已关闭。') }); }
  });
  ctx.effect(() => () => {
    unload.abort(new DOMException('Memory plugin unloaded', 'AbortError'));
    for (const t of tickets.values()) t.resolve({error:unload.signal.reason});
    tickets.clear();
  }, 'zcode-memory execution controls');

  /** Drain only this live instance's already-scheduled extraction/recall/Dream, never other Sessions. */
  async function drainSession(agent, { signal } = {}) {
    const state = getState(agent);
    if (!state?.engine || state.closed) throw fail('MEMORY_UNAVAILABLE', '这个会话没有启用工作区记忆。');
    const combined = AbortSignal.any([unload.signal, state.lifecycle.signal, ...(signal ? [signal] : [])]);
    // The Host defers scheduler admission one microtask after the turn/end commit.
    await Promise.resolve(); combined.throwIfAborted();
    await waitFor(state.engine.drain(), combined);
    combined.throwIfAborted();
    return { cursor: state.engine.getCursor() ?? null };
  }
  /** Start one fresh, exact input. Idle-only, no queue/next-turn guessing, no permanent config mutation. */
  async function runMemoryPrompt(agent, text, { mode = 'prompt', signal } = {}) {
    if (!['prompt','bench'].includes(mode) || typeof text !== 'string' || !text.trim()) throw fail('INVALID_MEMORY_PROMPT','需要正文，mode 只能为 prompt 或 bench。');
    const state = getState(agent);
    if (!state?.enabled || state.closed || !state.engine) throw fail('MEMORY_UNAVAILABLE', '当前会话没有启用记忆，请先启用并开新聊天。');
    if (state.customScope || state.isChild) throw fail('MEMORY_INELIGIBLE', '此入口只用于有项目记忆的主会话。');
    if (mode === 'bench' && !state.extractionEnabled) throw fail('EXTRACTION_DISABLED','这个会话关闭了后台提取，不能进行记忆实验。');
    const lifecycle = AbortSignal.any([unload.signal, state.lifecycle.signal]);
    const caller = signal ? AbortSignal.any([signal, lifecycle]) : lifecycle;
    caller.throwIfAborted();
    if (agent.status !== 'idle' || pendingInput(agent) || ticketFor(agent)) throw fail('MEMORY_BUSY', '先等当前回合结束，清空待发送队列后再提交。');
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
    const { promise, resolve } = Promise.withResolvers();
    const t = { session: agent.session, messageId: message.id, mode, resolve, turn: undefined, admitted: false };
    // status is also 'idle' during maintenance. This public reservation rejects
    // that case rather than latching our prompt behind an unrelated operation.
    await agent.runMaintenance(() => {
      caller.throwIfAborted();
      if (pendingInput(agent) || ticketFor(agent)) throw fail('MEMORY_BUSY', '该会话已有待发送消息。');
      tickets.set(agent.session, t);
      try { agent.followup(message); } catch (error) { detach(t); throw error; }
    });
    // Abandoning the caller's *wait* must not remove an already-admitted skip flag.
    // Turn end, message discard, agent disposal or plugin unload owns retirement.
    const end = await waitFor(promise, caller);
    if (end.error) throw end.error;
    const result = { messageId: t.messageId, turn: t.turn, reason: end.reason, admitted: t.admitted };
    if (end.reason !== 'completed' || !t.admitted) return { ...result, extraction: 'not-scheduled' };
    if (mode === 'prompt') return { ...result, extraction: 'skipped' };
    if(t.unsupportedTools)return {...result,extraction:'unsupported-tool-surface'};
    const { cursor } = await drainSession(agent, { signal: caller });
    // A no-op/eligibility skip also advances the cursor; never call this proof of a file write.
    // Failure, cancellation and supersession cannot claim success for this boundary.
    return { ...result, extraction: end.boundary && cursor === end.boundary ? 'settled' : 'unconfirmed' };
  }
  ctx.inject(['commands'], c => {
    for (const [name, mode] of [['memory-skip','prompt'], ['memory-bench','bench']]) {
      c.commands.register({ name, recordInput: false, input: { hint: '<本次任务正文>' },
        description: mode === 'bench' ? '运行单轮记忆实验，并等待本会话提取排空' : '提交一个新回合，只跳过它结束时的自动提取',
        async handler({agent,rawInput,signal}) {
          try {
            const result = await runMemoryPrompt(agent, rawInput.trim(), { mode, signal });
            return { kind: result.reason === 'completed' && ['skipped','settled'].includes(result.extraction) ? 'success' : 'error',
              text: `回合 ${result.turn}：${result.reason}；后台提取 ${result.extraction}。${mode === 'bench' ? 'settled 表示已处理该回合，不保证一定产生文件。' : '只影响本次自动提取，不清除历史，也不禁止前台记忆工具。'}` };
          } catch (error) { return {kind:'error',text:error?.message ?? '记忆任务失败。'}; }
        },
      });
    }
    c.commands.register({ name:'memory-status', description:'查看本会话的记忆开关及已落盘的事实文件数', async handler({agent,rawInput,signal}) {
      if (rawInput.trim()) return {kind:'error',text:'用法：/memory-status'};
      const s = getState(agent);
      if (!s?.enabled || !s.engine || s.closed) return {kind:'success',text:'本会话记忆未启用。启用设置后请新建或冷恢复会话；普通子助手不持有主项目记忆。'};
      const extraction = !s.extractionEnabled || s.isChild || s.customScope ? '关闭（或不适用于子助手）' : ctx.get('headlessStartup') !== undefined ? '仅显式 bench；普通 one-shot 跳过' : '开启';
      const check=AbortSignal.any([unload.signal,s.lifecycle.signal,...(signal?[signal]:[])]);
      try {
        const files=await s.storage.list({recursive:false,signal:check}); check.throwIfAborted();
        const facts=files.filter(f=>f.kind==='item').length;
        const index=files.some(f=>f.kind==='index')?'有索引':'无索引';
        return {kind:'success',text:`本会话记忆已启用；当前库：${facts} 个事实文件（${index}）；自动提取：${extraction}；提取任务：${s.engine.hasPendingWork() ? '待处理' : '空闲'}。`};
      } catch {
        check.throwIfAborted();
        return {kind:'error',text:'本会话记忆已启用，但暂时无法读取当前库，文件数量未知。'};
      }
    }});
  });
  return { shouldSkip, runMemoryPrompt, drainSession };
}
