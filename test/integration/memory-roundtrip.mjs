import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createHarness, isAgentLoopRequest } from './runtime.mjs';

const messageText = message => (message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
const observedToolText = request => request.messages.filter(m => m.role === 'tool' && !m.isError).map(messageText).join('\n');
const lastTurn = a => a.session.log.findLast(e => e.type === 'turn/end')?.data.reason.kind;

test('opt-in enhanced Chinese preference persists without a save command; a second live chat follows the disk index', async () => {
  const h = await createHarness();
  try {
    const { controller } = await h.memory({ enabled: true, proseMode: 'enhanced-zh' });
    const a = await h.agent();
    const root = controller.inspect(a.id).rootDir;
    const factPath = path.join(root, 'drawing.md');
    const fact = '---\nname: drawing\ndescription: 绘图用色偏好\nmetadata:\n  type: user\n---\n绘图首选：蓝色。\n';
    const index = '- [绘图用色偏好](drawing.md)\n'; // The pointer itself never contains the answer.
    let extractionCalls = 0;
    h.model.respond = request => {
      if (isAgentLoopRequest(request)) return { text: '好的。' }; // Foreground must not write the file.
      if (++extractionCalls > 1) return { text: '完成。' };
      assert.ok(request.messages.some(m => m.source?.kind === 'user' && messageText(m) === '我喜欢用蓝色画图。'));
      return { calls: [
        { id: 'write-drawing', name: 'write', arguments: { file_path: factPath, content: fact } },
        { id: 'write-index', name: 'write', arguments: { file_path: path.join(root, 'MEMORY.md'), content: index } },
      ] };
    };
    await h.turn(a, '我喜欢用蓝色画图。');
    await controller.drain();
    assert.equal(lastTurn(a), 'completed');
    assert.equal(extractionCalls, 2);
    assert.match(await readFile(factPath, 'utf8'), /绘图首选：蓝色。/);
    assert.equal(await readFile(path.join(root, 'MEMORY.md'), 'utf8'), index);
    assert.ok(controller.inspect(a.id).cursor);

    const b = await h.agent(); // a remains live; b must have neither a's transcript nor a hard-coded answer.
    let ownRequests = 0;
    h.model.respond = request => {
      if (!isAgentLoopRequest(request)) return { text: '不用再记。' };
      if (++ownRequests === 1) {
        const link = messageText(request.messages.find(m => m.source?.kind === 'zcode-memory-index')).match(/\[绘图用色偏好\]\(([^)]+)\)/u);
        assert.ok(link, 'must get the filename from the new session index');
        assert.ok(!request.messages.some(m => messageText(m).includes('蓝色')));
        return { calls: [{ id: 'read-drawing', name: 'read', arguments: { file_path: path.join(root, link[1]) } }] };
      }
      const color = observedToolText(request).match(/绘图首选：([^。]+)。/u)?.[1];
      assert.ok(color, 'the answer must come from the successful tool result');
      return { text: color };
    };
    await h.turn(b, '我画图喜欢用什么颜色？');
    await controller.drain();
    assert.equal(lastTurn(b), 'completed');
    assert.equal(messageText(b.session.log.findLast(e => e.type === 'assistant/message').data.message), '蓝色');
    h.model.respond = () => ({ text: '还在。' });
    await h.turn(a, '好');
    assert.equal(lastTurn(a), 'completed');
  } finally { await h.close(); }
});

test('background Read followed by Edit in the same batch keeps the untouched last line', async () => {
  const h = await createHarness();
  try {
    const { controller } = await h.memory({ enabled: true });
    const a = await h.agent();
    const target = path.join(controller.inspect(a.id).rootDir, 'existing.md');
    await writeFile(target, 'draw in red\nlast line stays');
    let calls = 0;
    h.model.respond = request => {
      if (isAgentLoopRequest(request)) return { text: 'OK' };
      if (++calls === 1) return { calls: [
        { id: 'observe-existing', name: 'read', arguments: { file_path: target } },
        { id: 'edit-existing', name: 'edit', arguments: { file_path: target, old_string: 'red', new_string: 'blue' } },
      ] };
      assert.deepEqual(request.messages.filter(m => m.role === 'tool').map(m => m.isError), [false, false]);
      return { text: 'done' };
    };
    await h.turn(a, 'My new preference is blue.');
    await controller.drain();
    assert.equal(calls, 2);
    assert.ok(controller.inspect(a.id).cursor);
    assert.equal(await readFile(target, 'utf8'), 'draw in blue\nlast line stays');
  } finally { await h.close(); }
});

test('real host read byte cap at a whole-line boundary cannot authorize overwriting unseen lines', async () => {
  const h = await createHarness({ fileToolConfig: { readMaxBytes: 16 } });
  try {
    const { controller } = await h.memory({ enabled: true, extractionEnabled: false });
    const a = await h.agent();
    const target = path.join(controller.inspect(a.id).rootDir, 'old-note.md');
    const original = 'short line\nsecond complete line\nKEEP_THIS_LAST_LINE';
    await writeFile(target, original);
    let turn = 0;
    h.model.respond = request => {
      if (++turn === 1) return { calls: [{ id: 'partial', name: 'read', arguments: { file_path: target } }] };
      if (turn === 2) {
        const shown = observedToolText(request);
        assert.match(shown, /short line/);
        assert.doesNotMatch(shown, /KEEP_THIS_LAST_LINE/);
        return { calls: [{ id: 'overwrite', name: 'write', arguments: { file_path: target, content: 'only the visible line' } }] };
      }
      assert.equal(request.messages.findLast(m => m.role === 'tool').isError, true);
      return { text: '保留旧笔记。' };
    };
    await h.turn(a, '看看旧笔记');
    assert.equal(lastTurn(a), 'completed');
    assert.equal(turn, 3);
    assert.equal(await readFile(target, 'utf8'), original);
  } finally { await h.close(); }
});
