import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile, unlink, realpath } from 'node:fs/promises';
import { createMemoryStorage, MEMORY_FILE_MAX_BYTES } from '../../src/storage.js';

test('fresh index reads are independent candidates; only startup reads are cached', async t => {
  const base = await realpath(tmpdir());
  const rootDir = await mkdtemp(path.join(base, 'dsh-index-read-'));
  t.after(async () => {
    assert.equal(path.dirname(rootDir), base);
    assert.match(path.basename(rootDir), /^dsh-index-read-/);
    await rm(rootDir, { recursive: true, force: true });
  });
  const store = createMemoryStorage({ rootDir });
  const target = path.join(rootDir, 'MEMORY.md');
  const first = await store.loadIndexOnce();
  assert.equal(first.content, '');
  await writeFile(target, '- [Alpha](alpha.md)');
  const fresh = await store.readIndex();
  assert.equal(fresh.content, '- [Alpha](alpha.md)');
  assert.equal(fresh.readState.size, 1);
  assert.equal(await store.loadIndexOnce(), first);
  await writeFile(target, Buffer.alloc(MEMORY_FILE_MAX_BYTES + 1, 97));
  const failure = await store.readIndex();
  assert.equal(failure.indexError.code, 'FILE_TOO_LARGE');
  assert.equal(failure.readState.size, 0);
  assert.equal(fresh.readState.size, 1, 'unsuccessful candidates cannot revoke the last good snapshot');
  assert.equal(path.resolve(target), path.join(rootDir, 'MEMORY.md'));
  await unlink(target);
  const missing = await store.readIndex();
  assert.equal(missing.content, '');
  assert.equal(missing.indexError, undefined, 'confirmed deletion is not a permission or read failure');
  await assert.rejects(store.readIndex({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});
