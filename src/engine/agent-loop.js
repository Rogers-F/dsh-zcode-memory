/**
 * SPDX-License-Identifier: Apache-2.0
 * Derived from ZCode apps/zcode-cli/packages/core/src/memory/memory-agent-loop.ts (v4.0.0).
 * Modifications: entries/renderRequest/executeToolCalls seams normalized for DSH messages;
 * media projection stays a host-injected hook; abort fences kept on both sides of every await.
 * Real tools stay in every provider request; only the execution policy narrows their authority.
 */
import { evaluateMemoryAgentToolPolicy } from './tool-policy.js';
import { auxiliaryModelOptions, cloneValue, findReadState, semanticToolName, toolInput, throwIfAborted } from './common.js';
import { resolveSafeMemoryFilePath } from '../storage.js';

export const MEMORY_AGENT_MISSING_RESULT = 'Tool call returned no result';
/** Edit 前必须先 Read：上游 v4.0.0 把这层校验放进主执行器，DSH 的内存循环持有独立 readState，所以留在这里。 */
export const EDIT_REQUIRES_READ = 'File has not been read yet. Read it first before editing.';

/** Upstream v4.0.0 的 MemoryAgentRenderedRequest：一轮请求 = 消息 + 工具目录 + ToolSearch 开关。 */
export function createMemoryAgentRequest({ messages, tools, toolSearchEnabled = false }) {
  const base = { messages: cloneValue(messages ?? []), tools, toolSearchEnabled };
  return { base, entries: [], renderRequest: entries => ({ messages: [...base.messages, ...entries], tools: base.tools, toolSearchEnabled: base.toolSearchEnabled }) };
}

/**
 * Memory Agent（Extraction、Dream）的循环，对齐 ZCode v4.0.0 的 runMemoryAgentLoop：
 * 每轮由 renderRequest 从全部 entries 生成请求，策略放行的 call 批量执行，结果按 call 声明顺序
 * 回填到原位；被拒绝和缺失结果的 call 补错误结果，保证每个 tool_use 都有 tool_result。
 *
 * DSH 适配点：entries 是归一化消息而非 RuntimeMessageEntry；媒体投影走 projectMessages 钩子；
 * 宿主只提供单发 executeTool 时，连续只读调用可并发，写入和未知工具按声明顺序设置屏障。
 */
export async function runMemoryAgentLoop(input) {
  const entries = cloneValue(input.entries ?? []);
  const readState = cloneValue(input.readState ?? new Map());
  let turns = 0;

  for (; turns < input.maxTurns; turns++) {
    throwIfAborted(input.abortSignal);
    const rendered = input.renderRequest(entries);
    const projected = input.projectMessages ? await input.projectMessages(cloneValue(rendered.messages), input.model) : rendered.messages;
    throwIfAborted(input.abortSignal);
    // Memory agent 的 provider request 必须保留宿主的真实工具目录；执行权限只在 tool-use 边界收窄。
    const response = await input.model.generateText({
      abortSignal: input.abortSignal,
      messages: projected.messages ?? projected,
      options: auxiliaryModelOptions(input.model),
      tools: rendered.tools,
      toolSearchEnabled: rendered.toolSearchEnabled ?? false,
    });
    // An uncooperative provider may return after cancellation. Never execute those calls.
    throwIfAborted(input.abortSignal);
    const calls = response.toolCalls ?? [];
    // A native Adapter can preserve provider replay/signature data through a canonical assistant message.
    if (response.assistantMessage !== undefined && response.assistantMessage.role !== 'assistant') {
      throw new TypeError('assistantMessage must be a canonical assistant-role message');
    }
    entries.push(response.assistantMessage !== undefined ? cloneValue(response.assistantMessage) : assistantEntry(response));
    if (calls.length === 0) { turns++; break; }

    if(input.strictPtc && new Set(calls.map(c=>c.id)).size!==calls.length)throw new Error('Duplicate memory operation id; nothing dispatched.');
    const deniedReasons = new Map();
    const executable = [];
    for (const call of calls) {
      const decision = evaluateMemoryAgentToolPolicy({ ...input, tools: rendered.tools, toolCall: call });
      if (!decision.allowed) {
        if(input.strictPtc)throw new Error('Background memory operation was not admitted; not replaying.');
        deniedReasons.set(call.id, decision.reason); continue;
      }
      executable.push({ id: call.id, name: call.name, input: call.input });
    }
    throwIfAborted(input.abortSignal);
    const results = executable.length ? await executeCallBatch(input, executable, { abortSignal: input.abortSignal, readState, tools: rendered.tools }) : [];
    throwIfAborted(input.abortSignal);

    if(input.strictPtc && (results.length!==executable.length || results.some((r,i)=>(r?.toolCallId??r?.id)!==executable[i].id||isErrorForToolResult(r)))) {
      throw new Error('Background memory operation failed or was unconfirmed; not replaying.');
    }
    const batch = memoryToolBatchEntries(results);
    const executedById = new Map(batch.toolResults.map(entry => [entry.message.toolCallId, entry]));
    // tool result 按 call 的声明顺序；被拒绝的 call 不进入调度，原位写拒绝结果。
    for (const call of calls) {
      const deniedReason = deniedReasons.get(call.id);
      entries.push(deniedReason === undefined
        ? (executedById.get(call.id)?.message ?? toolResultEntry(call.id, call.name, MEMORY_AGENT_MISSING_RESULT, true))
        : toolResultEntry(call.id, call.name, deniedReason, true));
    }
    entries.push(...batch.attachments);
  }

  return { entries, turns, readState };
}

async function executeCallBatch(input, calls, options) {
  return executeToolBatch(input, calls, options);
}

/**
 * 策略放行后的批量执行边界：宿主给了 executeToolCalls 就用它，否则按 DSH 单发 executeTool 并发补身份。
 * Edit 前必须先 Read 的校验放在这里——上游 v4.0.0 由主执行器负责，DSH 的内存循环持有独立 readState，
 * 但校验仍必须发生在「已派发」之后，否则 Dream 的 touched 统计会漏掉被拒的写尝试。
 */
export async function executeToolBatch(input, calls, options = {}) {
  const abortSignal = options.abortSignal ?? input.abortSignal;
  const shared = { abortSignal, signal: options.signal ?? abortSignal, readState: options.readState ?? input.readState ?? new Map() };
  if (input.executeToolCalls) return input.executeToolCalls(calls, shared);
  const catalog = options.tools ?? input.tools ?? [];
  async function run(call) {
    throwIfAborted(abortSignal);
    if (semanticToolName(call, catalog) === 'Edit') {
      const args = toolInput(call, catalog);
      const path = resolveSafeMemoryFilePath({ filePath: args?.file_path, rootDir: input.rootDir, workingDirectory: input.workingDirectory, workspaceRoot: input.workspaceRoot });
      if (!findReadState(shared.readState, path)) {
        if(input.strictPtc)throw new Error(EDIT_REQUIRES_READ);
        return { isError: true, content: EDIT_REQUIRES_READ, toolCallId: call.id, toolName: call.name };
      }
    }
    const result = await input.executeTool({ id: call.id, name: call.name, input: call.input }, shared);
    if(input.strictPtc && (!result||isErrorForToolResult(result)))throw new Error('Background memory operation failed or was unconfirmed; not replaying.');
    if(result==null)return {isError:true,content:MEMORY_AGENT_MISSING_RESULT,toolCallId:call.id,toolName:call.name};
    return { ...result, toolCallId: result.toolCallId ?? result.id ?? call.id, toolName: result.toolName ?? call.name };
  }
  const results=[];
  let reads=[];
  async function settleReads() {
    if(!reads.length)return;
    // 即使其中一个读取失败，也等其余已派发的调用结束；不能带着后台工作跨过写屏障。
    const settled=await Promise.allSettled(reads.map(run));
    reads=[];
    for(const item of settled){
      if(item.status==='rejected')throw item.reason;
      results.push(item.value);
    }
  }
  for(const call of calls){
    if(['Read','Grep','Glob'].includes(semanticToolName(call,catalog)))reads.push(call);
    else {await settleReads();results.push(await run(call));}
  }
  await settleReads();
  return results;
}

/** Upstream v4.0.0 toolBatchModelEntries：结果 → tool 消息 + 批次附件。 */
export function memoryToolBatchEntries(results) {
  const toolResults = (results ?? []).map(result => ({
    message: toolResultEntry(result.toolCallId ?? result.id, result.toolName ?? result.name, modelContentForToolResult(result), isErrorForToolResult(result)),
  }));
  // DSH 的工具目录没有 formatBatchNotice 契约；宿主/adapter 可经 hookAdditionalContexts 提供附件。
  const attachments = (results ?? []).flatMap(result => (result?.hookAdditionalContexts ?? []).map(content => ({ role: 'user', content, synthetic: true, sourceKind: 'memory-tool-hook' })));
  return { toolResults, attachments };
}

/** Upstream v4.0.0 createRuntimeAssistantEntry：reasoning 块在前，正文块在后。 */
export function assistantEntry(response) {
  const content = response.reasoning?.length
    ? [...cloneValue(response.reasoning), ...(response.text ? [{ type: 'text', text: response.text }] : [])]
    : response.text ?? '';
  return { role: 'assistant', content, toolCalls: cloneValue(response.toolCalls ?? []) };
}

/** Upstream v4.0.0 createRuntimeToolResultEntry。 */
export function toolResultEntry(toolCallId, toolName, content, isError) {
  return { role: 'tool', content, isError, toolCallId, toolName };
}

export function modelContentForToolResult(result) {
  if (result?.modelContent !== undefined) return result.modelContent;
  if (result?.content !== undefined) return result.content;
  if (result?.success === false && result.error?.message) return result.error.message;
  if (typeof result?.output === 'string') return result.output;
  return result?.output === undefined ? '' : JSON.stringify(result.output) ?? '';
}
export function isErrorForToolResult(result) {
  if (result?.isError === true || result?.success === false) return true;
  const output = result?.output;
  if (output && typeof output === 'object') {
    if (typeof (output.isError ?? output.is_error) === 'boolean') return output.isError ?? output.is_error;
    if (output.interrupted === true) return true;
    if (output.status === 'failed' && output.exitCode !== 0 && !['Condition is false', 'Files differ', 'No matches found', 'Some directories were inaccessible'].includes(output.returnCodeInterpretation)) return true;
  }
  return false;
}
