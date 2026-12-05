import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { writeFile, rmdir, mkdir, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createHarness, createUserMessage, createVolatile, updateVolatile, isAgentLoopRequest } from './runtime.mjs';

// Imports after runtime.mjs has anchored resolution to the installed ASAR.
const { default: TokenMeter } = await import('@deepseek-ai/dsh-token-meter');
const { default: BasicCompaction } = await import('@deepseek-ai/dsh-compaction-basic');
const { buildForkSeed } = await import('@deepseek-ai/dsh-session/fork');
const rich = 'This is harmless synthetic conversation history for a real summary. '.repeat(85);
const old = '- [OLD_INDEX](old.md)', fresh = '- [NEW_INDEX](new.md)';
const indexBodies = msgs => msgs.filter(msg => msg.source?.kind === 'zcode-memory-index').map(msg => msg.content[0].text);
function expectIndex(msgs, includes, excludes) {
  const bodies = indexBodies(msgs);
  assert.equal(bodies.length, includes ? 1 : 0, 'one active attachment, not old and new together');
  if (includes) assert.ok(bodies[0].includes(includes), bodies[0]);
  if (excludes) assert.ok(!bodies.some(body => body.includes(excludes)), bodies.join('\n'));
}
async function setup() {
  const h = await createHarness();
  try {
    await h.ctx.plugin(TokenMeter, {}).await();
    await h.ctx.plugin(BasicCompaction, { auto: false, maxTokens: 500 }).await();
    const { controller, unload } = await h.memory({ enabled: true, extractionEnabled: false });
    const first = await h.agent();
    const file = path.join(controller.inspect(first.id).rootDir, 'MEMORY.md');
    await writeFile(file, old);
    // Keep first alive. rc.5's Agent registry has no isOwnedBy API.
    const agent = await h.agent();
    h.model.respond = r => ({ text: r.purpose === 'compaction' ? 'Short summary.' : 'OK.' });
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'OLD_INDEX');
    return { h, agent, file, unload, compact: (signal = new AbortController().signal) => h.ctx.compaction.compactNow(agent, signal) };
  } catch (error) { await h.close(); throw error; }
}

test('rc.5 real condensation refreshes one index; ordinary replacements, failed and cancelled summaries do not', async () => {
  const { h, agent, file, compact } = await setup();
  try {
    await writeFile(file, fresh);
    const ordinary = createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ordinary replacement fixture' }] });
    const original = agent.session.append('user/message', ordinary, { surfaceOp: 'append' });
    agent.session.append('user/message', createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'replaced' }] }), {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
    });
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'OLD_INDEX', 'NEW_INDEX');
    h.model.respond = r => r.purpose === 'compaction' ? { error: 'fixture summary rejection' } : { text: 'OK.' };
    await assert.rejects(compact());
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'OLD_INDEX', 'NEW_INDEX');
    const entered = Promise.withResolvers();
    const abort = new AbortController();
    h.model.respond = async r => {
      if (r.purpose !== 'compaction') return { text: 'OK.' };
      entered.resolve(); await new Promise(resolve => r.signal.addEventListener('abort', resolve, { once: true }));
      return { text: 'late summary' };
    };
    const cancelled = compact(abort.signal);
    await entered.promise; abort.abort(); await assert.rejects(cancelled);
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'OLD_INDEX', 'NEW_INDEX');
    h.model.respond = r => ({ text: r.purpose === 'compaction' ? 'Short summary.' : 'OK.' });
    assert.ok(await compact(), 'an actual rc.5 compaction transaction committed');
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'NEW_INDEX', 'OLD_INDEX');
    await h.turn(agent, 'One more ordinary turn.');
    expectIndex(h.model.requests.at(-1).messages, 'NEW_INDEX', 'OLD_INDEX');
    const attempts = agent.session.log.filter(e => e.type === 'compaction/end');
    assert.equal(attempts.length, 3);
    assert.ok(attempts[0].data.error && attempts[1].data.error);
    assert.equal(attempts[2].data.error, undefined);
  } finally { await h.close(); }
});

test('rc.5 successful summary with unreadable index re-announces the last good index, but confirmed removal drops it', async () => {
  const { h, agent, file, compact } = await setup();
  try {
    await rename(file,path.join(path.dirname(file),'saved-index.md'));await mkdir(file);
    assert.ok(await compact());
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, 'OLD_INDEX');
    assert.equal(path.resolve(file), path.join(path.resolve(path.dirname(file)), 'MEMORY.md'));
    await rmdir(file);
    assert.ok(await compact());
    await h.turn(agent, rich);
    expectIndex(h.model.requests.at(-1).messages, null, 'OLD_INDEX');
  } finally { await h.close(); }
});

test('a real in-turn compact which retains the old index replaces that one node before the main request', async () => {
  const { h, agent, file } = await setup();
  try {
    await writeFile(file, fresh);
    const original = agent.session.log.find(e => e.type === 'user/message' && e.data.source.kind === 'user' && e.data.content[0].text === rich);
    assert.ok(original);
    let completed = false;
    let first = true;
    h.ctx.on('agent/pre-step', async (input, next) => {
      if (input.agent === agent && first) {
        first = false;
        const result = await h.ctx.compaction.compactRegion(original.seq, original.seq, agent, input.signal);
        assert.deepEqual(result.shadowedSeqs, [original.seq]);
        completed = true;
      }
      return next();
    });
    await h.turn(agent, 'Now inspect the retained index.');
    assert.ok(completed);
    expectIndex(h.model.requests.at(-1).messages, 'NEW_INDEX', 'OLD_INDEX');
  } finally { await h.close(); }
});

test('unmount after a successful compact cannot re-inject its staged result', async () => {
  const { h, agent, file, compact, unload } = await setup();
  try {
    await writeFile(file, fresh);
    assert.ok(await compact());
    await unload();
    await h.turn(agent, 'This request no longer owns a memory plugin.');
    expectIndex(h.model.requests.at(-1).messages, null, 'NEW_INDEX');
  } finally { await h.close(); }
});

test('rc.5 origin, not live siblings or legacy parentSession alone, controls isolation and inherited switch', async () => {
  const h = await createHarness();
  try {
    const explicitId = randomUUID();
    const { config, controller } = await h.memory({ enabled: true, extractionEnabled: false, customAgents: { reviewer: 'project', [explicitId]: 'user' } });
    const meta = { cwd: h.workspace };
    const parent = await h.agent();
    await h.turn(parent, rich);
    updateVolatile(config.enabled, createVolatile(false));
    const independent = await h.agent();
    assert.equal(controller.inspect(independent.id).enabled, false);
    const child = await h.agent({ meta: { ...meta, origin: 'subagent', parentSession: parent.id } });
    assert.equal(controller.inspect(child.id).enabled, false);
    const custom = await h.agent({ meta: { ...meta, origin: 'subagent', parentSession: child.id, agentPreset: 'reviewer' } });
    assert.equal(controller.inspect(custom.id).customScope, 'project');
    assert.equal(controller.inspect(custom.id).enabled, true, 'an unconfigured intermediate child does not disable the inherited feature');
    const byId = await h.agent({ sessionId: explicitId, meta: { ...meta, origin: 'subagent', parentSession: parent.id, agentPreset: 'reviewer' } });
    assert.equal(controller.inspect(byId.id).customScope, 'user');
    const prefix = parent.session.snapshotEvents();
    const fork = await h.agent({ meta: { ...meta, parentSession: parent.id, isSeeded: true }, seed: buildForkSeed(prefix, prefix.at(-1).seq), inheritedEventCount: prefix.length });
    assert.equal(controller.inspect(fork.id).enabled, true, 'a legacy ordinary fork has parentSession but no delegated origin');
    assert.equal(controller.inspect(fork.id).rootDir, controller.inspect(parent.id).rootDir);
    await h.turn(fork, 'Ordinary fork can access the workspace memory.');
    assert.ok(isAgentLoopRequest(h.model.requests.at(-1)));
  } finally { await h.close(); }
});
