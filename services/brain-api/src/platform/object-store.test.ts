import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FilesystemObjectStore } from './object-store.js';

/**
 * The filesystem object store (ADR 0009, spec §17.3).
 *
 * These are the assertions that make a resumable upload resumable. Every one of them is about
 * a chunk arriving somewhere other than where a naive implementation would put it: at an
 * offset that has already been written, at an offset that does not exist yet, or in a second
 * request whose first attempt was never acknowledged.
 */

let root: string;
let store: FilesystemObjectStore;

const SESSION = '01930000-0000-7000-8000-0000000000a1';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'robbie-store-'));
  store = new FilesystemObjectStore(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('appending chunks', () => {
  it('assembles sequential chunks in order', async () => {
    expect(await store.appendChunk(SESSION, 0, Buffer.from('hello '))).toBe(6);
    expect(await store.appendChunk(SESSION, 6, Buffer.from('world'))).toBe(11);
    expect(await store.receivedBytes(SESSION)).toBe(11);
  });

  it('overwrites a re-sent chunk instead of appending it twice', async () => {
    // The case §17.3 exists for: the response to the first attempt was lost, so the client
    // sends the same bytes at the same offset again. Append mode would double them, and the
    // file would be corrupt in a way only playback reveals.
    await store.appendChunk(SESSION, 0, Buffer.from('hello '));
    await store.appendChunk(SESSION, 6, Buffer.from('world'));
    await store.appendChunk(SESSION, 6, Buffer.from('world'));

    expect(await store.receivedBytes(SESSION)).toBe(11);
    const path = join(root, 'incoming', SESSION);
    expect((await readFile(path)).toString()).toBe('hello world');
  });

  it('refuses a chunk that would leave a hole', async () => {
    await store.appendChunk(SESSION, 0, Buffer.from('hello'));
    // Writing at 100 would grow the file to 105 bytes, 95 of them zeros that `receivedBytes`
    // would then report as received.
    await expect(store.appendChunk(SESSION, 100, Buffer.from('x'))).rejects.toBeInstanceOf(
      RangeError,
    );
  });

  it('reports zero for a session that has not started', async () => {
    expect(await store.receivedBytes(SESSION)).toBe(0);
  });
});

describe('finalizing', () => {
  it('moves the upload to its content address and returns the digest', async () => {
    await store.appendChunk(SESSION, 0, Buffer.from('hello world'));
    const { contentHash, byteSize } = await store.finalize(SESSION);

    expect(contentHash).toBe(createHash('sha256').update('hello world').digest('hex'));
    expect(byteSize).toBe(11);

    // The two-level fan-out: an ext4 directory with a hundred thousand entries slows every
    // lookup in it, and a personal installation accumulates captures for years.
    const path = join(
      root,
      'objects',
      contentHash.slice(0, 2),
      contentHash.slice(2, 4),
      contentHash,
    );
    expect((await stat(path)).size).toBe(11);
    // The incoming file is gone: it was moved, not copied.
    expect(await store.receivedBytes(SESSION)).toBe(0);
  });

  it('reads back what it stored', async () => {
    await store.appendChunk(SESSION, 0, Buffer.from('hello world'));
    const { contentHash } = await store.finalize(SESSION);

    const chunks: Buffer[] = [];
    for await (const chunk of await store.read(contentHash)) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('hello world');
    expect(await store.byteSize(contentHash)).toBe(11);
  });

  it('storing identical bytes twice converges on one object', async () => {
    await store.appendChunk('a'.repeat(8), 0, Buffer.from('same'));
    const first = await store.finalize('a'.repeat(8));
    await store.appendChunk('b'.repeat(8), 0, Buffer.from('same'));
    const second = await store.finalize('b'.repeat(8));

    // The address is the checksum, so this is not a collision to resolve — it is the same
    // object arriving twice.
    expect(second.contentHash).toBe(first.contentHash);
    expect(await store.byteSize(first.contentHash)).toBe(4);
  });

  it('returns null for an object that is not stored', async () => {
    expect(await store.byteSize('0'.repeat(64))).toBeNull();
  });
});

describe('storage keys', () => {
  it('refuses a key that is not a plain identifier', async () => {
    // Both key spaces are server-generated, so this is a bug guard rather than a threat model.
    // It is here because "that value is always safe" stops being true the moment someone adds
    // a key derived from a filename.
    for (const key of ['../escape', 'a/b', '..', 'sub/../x']) {
      await expect(store.appendChunk(key, 0, Buffer.from('x'))).rejects.toThrow(/plain identifier/);
    }
  });

  it('discards an abandoned upload', async () => {
    await store.appendChunk(SESSION, 0, Buffer.from('half a note'));
    await store.discard(SESSION);
    expect(await store.receivedBytes(SESSION)).toBe(0);
  });
});
