/** SPDX-License-Identifier: Apache-2.0
 * 0.2.0 alignment regressions against ZCode v4.0.0 memory behavior.
 * Each test names the upstream fix it pins.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  createMemoryExtractionScheduler, evaluateMemoryExtraction,
  ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH, resolveProjectMemoryRetrievalBranch, PROJECT_MEMORY_RETRIEVAL_BRANCHES,
} from '../src/engine/index.js';
import { formatMemoryIndexContent, MEMORY_INDEX_FILE_NAME, MEMORY_INDEX_LINE_LIMIT } from '../src/storage.js';
import { memoryRoot, workspace, tools, deferred } from './engine-helpers.js';

const msg = (id, role, text, extra = {}) => ({ id, role, parts: [{ type: 'text', text }], ...extra });
const snapshotOf = (durableMessages) => ({ boundaryMessageId: durableMessages.at(-1)?.id, durableMessages, messages: [], tools, memoryRoot, workingDirectory: workspace, workspaceRoot: workspace });

test('v4.0.0 messageCount ignores hidden reminder records but still counts interrupt markers', () => {
  const reminder = msg('reminder', 'user', 'goal continuation', { sourceKind: 'runtime-context', synthetic: true });
  const instructions = msg('instructions', 'user', 'repo rules', { sourceKind: 'agent-instructions', synthetic: true });
  const human = msg('human', 'user', 'please remember the release rule');
  const interrupt = msg('interrupt', 'user', '[request interrupted by user]', { semantics: { source: 'interrupt-marker' } });
  const assistant = msg('assistant', 'assistant', 'noted');
  assert.deepEqual(evaluateMemoryExtraction(snapshotOf([reminder, instructions, human, interrupt, assistant]), undefined), { decision: 'run', messageCount: 3 });
  // 隐藏提醒不推进计数：只有人类消息和中断标记算数，3.16.1 会把这两个隐藏记录也算进去。
  assert.deepEqual(evaluateMemoryExtraction(snapshotOf([human, reminder, instructions]), 'human'), { decision: 'skip', reason: 'no-user-prose', messageCount: 0 });
});

test('DSH announcements do not inflate the extraction window; a literal reminder and a turn trigger still count', () => {
  const internal=['time-context','skill-catalog','zcode-memory-index','zcode-memory-index-cleared','zcode-memory-update']
    .map(kind=>msg(kind,'user','only model context',{sourceKind:kind,synthetic:true}));
  const actual=msg('human','user','<system-reminder> three real words',{sourceKind:'user'});
  const trigger=msg('continue','user','continue work now',{sourceKind:'goal-continuation',synthetic:true});
  assert.deepEqual(evaluateMemoryExtraction(snapshotOf([...internal,actual,trigger])),{decision:'run',messageCount:2});
});

test('v4.0.0 onDrained fires once per drain even when execute throws', async () => {
  const drained = deferred(); let calls = 0;
  const scheduler = createMemoryExtractionScheduler(async () => { calls++; throw new Error('provider blew up'); }, { onError: () => {}, onDrained: () => drained.resolve() });
  scheduler.schedule(snapshotOf([msg('human', 'user', 'remember this preference')]));
  await drained.promise; await scheduler.drain();
  assert.equal(calls, 1);
  assert.equal(scheduler.getCursor(), undefined);
});

test('v4.0.0 index warning reports how many lines were cut and previews the omitted line', () => {
  const lines = Array.from({ length: MEMORY_INDEX_LINE_LIMIT + 40 }, (_, n) => `- [fact ${n}](fact-${n}.md) — hook for fact ${n}`);
  const warning = formatMemoryIndexContent(lines.join('\n'));
  assert.match(warning, new RegExp(`40 of ${MEMORY_INDEX_LINE_LIMIT + 40} lines were cut off, starting at line ${MEMORY_INDEX_LINE_LIMIT + 1}`, 'u'));
  assert.match(warning, /\("- \[fact 200\]/u);
  // 3.16.1 只有「Only part of it was loaded」，看不出丢了什么。
  assert.doesNotMatch(warning, /Only part of it was loaded\. Keep/u);
});

test('v4.0.0 omitted-line preview never splits a UTF-16 surrogate pair', () => {
  const long = '😀'.repeat(120);
  const warning = formatMemoryIndexContent([...Array.from({ length: MEMORY_INDEX_LINE_LIMIT }, (_, n) => `line ${n}`), long].join('\n'));
  const preview = /starting at line \d+ \("([^"]*)"\)/u.exec(warning)?.[1] ?? '';
  assert.ok(preview.endsWith('…'));
  assert.equal(preview.length > 0, true);
  for (const char of preview) assert.notEqual(char.codePointAt(0) >= 0xd800 && char.codePointAt(0) <= 0xdfff, true, 'lone surrogate in preview');
});

test('v4.0.0 index file name and retrieval branch live in their own modules', () => {
  assert.equal(MEMORY_INDEX_FILE_NAME, 'MEMORY.md');
  assert.deepEqual([...PROJECT_MEMORY_RETRIEVAL_BRANCHES], ['default-index', 'semantic-recall']);
  assert.equal(resolveProjectMemoryRetrievalBranch(true), 'semantic-recall');
  assert.equal(resolveProjectMemoryRetrievalBranch(false), 'default-index');
  assert.equal(ACTIVE_PROJECT_MEMORY_RETRIEVAL_BRANCH, 'default-index');
});

test('v0.2.0 loop denies Edit before Read through the dispatch boundary, keeping tool_result order', async () => {
  const { createMemoryAgentRequest, runMemoryAgentLoop } = await import('../src/engine/index.js');
  const { model } = await import('./engine-helpers.js');
  const file = join(memoryRoot, 'fact.md');
  const request = createMemoryAgentRequest({ messages: [{ role: 'system', content: 'Main context' }], tools, toolSearchEnabled: false });
  let turn = 0; const seen = [];
  const result = await runMemoryAgentLoop({
    ...request, rootDir: memoryRoot, workingDirectory: workspace, workspaceRoot: workspace, maxTurns: 2,
    model: model(async () => ++turn === 1
      ? { text: '', toolCalls: [{ id: 'edit', name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' } }, { id: 'read', name: 'Read', input: { file_path: file } }] }
      : { text: 'done' }),
    executeTool: async call => { seen.push(call.id); return { success: true, output: 'ok' }; },
  });
  assert.equal(seen.includes('edit'), false);
  const toolResults = result.entries.filter(message => message.role === 'tool');
  assert.deepEqual(toolResults.map(message => message.toolCallId), ['edit', 'read']);
  assert.equal(toolResults[0].isError, true);
  assert.match(toolResults[0].content, /Read it first before editing/u);
});

test('PTC memory does not run a mixed unauthorized batch or retry an ambiguous write', async()=>{
  const {createMemoryAgentRequest,runMemoryAgentLoop}=await import('../src/engine/index.js');
  const {model}=await import('./engine-helpers.js');
  const write=id=>({id,name:'Write',input:{file_path:join(memoryRoot,'fact.md'),content:'fixture'}});
  for(const [calls,expected] of [
    [[write('a'),{id:'b',name:'run_code',input:{code:'untrusted'}}],[]],
    [[write('a'),write('a')],[]],
    [[write('a'),write('b')],['a']],
  ]){
    const seen=[];let requests=0;
    await assert.rejects(runMemoryAgentLoop({...createMemoryAgentRequest({messages:[],tools}),strictPtc:true,
      rootDir:memoryRoot,workingDirectory:workspace,workspaceRoot:workspace,maxTurns:3,
      model:model(async()=>{requests++;return {toolCalls:calls};}),executeTool:async c=>{seen.push(c.id);return {success:false};},
    }));
    assert.equal(requests,1);assert.deepEqual(seen,expected);
  }
});

test('Read then Edit in one model batch observes the settled read, preserves declaration order, and does not start a later read early',async()=>{
  const {executeToolBatch}=await import('../src/engine/agent-loop.js');
  const file=join(memoryRoot,'series.md'),gate=deferred(),started=deferred(),track=[];
  const input={rootDir:memoryRoot,workingDirectory:workspace,workspaceRoot:workspace,tools,readState:new Map(),
    async executeTool(call,opts){track.push(call.id);if(call.id==='r1'){started.resolve();await gate.promise;opts.readState.set(file,{path:file});}return {success:true,modelContent:call.id};},
  };
  const result=executeToolBatch(input,[{id:'r1',name:'Read',input:{file_path:file}},{id:'e2',name:'Edit',input:{file_path:file}},{id:'r3',name:'Read',input:{file_path:file}}]);
  await started.promise;assert.deepEqual(track,['r1']);gate.resolve();const replies=await result;
  assert.deepEqual(track,['r1','e2','r3']);assert.deepEqual(replies.map(r=>[r.toolCallId,r.success]),[['r1',true],['e2',true],['r3',true]]);
});
