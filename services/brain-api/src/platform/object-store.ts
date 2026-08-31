import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

/**
 * Content-addressed object storage (ADR 0009, spec §3.8, §21.3).
 *
 * Two kinds of file live under the root and they behave differently on purpose:
 *
 * `incoming/<session>` is mutable and append-only while an upload is in progress. It is keyed
 * by session rather than by content because the content is not known until the last byte
 * arrives — that is what makes resumability possible.
 *
 * `objects/<aa>/<bb>/<hash>` is immutable. The name is the SHA-256 of the bytes, so integrity
 * is free, deduplication is a lookup, and there is no such thing as an in-place edit: a
 * corrected file is a new object and a new evidence version (§1).
 *
 * The two-level fan-out exists because ext4 directories with a hundred thousand entries make
 * every lookup in them slower, and a personal installation accumulates captures for years.
 *
 * The S3 implementation of this interface is the VPS profile (§21.3). Nothing above this file
 * knows which one it is talking to.
 */
export interface ObjectStore {
  /** Append to an in-progress upload at an exact offset. Returns the new size. */
  appendChunk(sessionKey: string, offset: number, chunk: Buffer): Promise<number>;
  /** How many bytes an in-progress upload holds. Zero if it has not started. */
  receivedBytes(sessionKey: string): Promise<number>;
  /** Hash the assembled upload and move it to its content address. Returns the digest. */
  finalize(sessionKey: string): Promise<{ contentHash: string; byteSize: number }>;
  /** Discard an in-progress upload. */
  discard(sessionKey: string): Promise<void>;
  /** Read a stored object. */
  read(contentHash: string): Promise<Readable>;
  byteSize(contentHash: string): Promise<number | null>;
}

export class FilesystemObjectStore implements ObjectStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  async appendChunk(sessionKey: string, offset: number, chunk: Buffer): Promise<number> {
    const path = this.#incomingPath(sessionKey);
    await mkdir(dirname(path), { recursive: true });

    /**
     * Positional write, and deliberately NOT append mode.
     *
     * `O_APPEND` — the 'a' flags — moves every write to the end of the file and ignores the
     * position argument entirely. Under it a chunk re-sent after a lost response is written
     * twice, which is precisely the case §17.3 exists to handle. `r+` honours the offset, so a
     * retry overwrites itself and a chunk cannot land wherever the cursor happened to be.
     */
    const handle = await open(path, 'r+').catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      // First chunk of this session: 'wx' creates, and fails rather than truncating if two
      // requests race here.
      return open(path, 'wx').catch(() => open(path, 'r+'));
    });
    try {
      const before = (await handle.stat()).size;
      if (offset > before) {
        throw new RangeError(
          `Chunk starts at ${offset} but only ${before} bytes have been received. ` +
            'Resume from received_bytes.',
        );
      }
      await handle.write(chunk, 0, chunk.length, offset);
      const after = (await handle.stat()).size;
      return after;
    } finally {
      await handle.close();
    }
  }

  async receivedBytes(sessionKey: string): Promise<number> {
    try {
      return (await stat(this.#incomingPath(sessionKey))).size;
    } catch {
      return 0;
    }
  }

  async finalize(sessionKey: string): Promise<{ contentHash: string; byteSize: number }> {
    const source = this.#incomingPath(sessionKey);
    const info = await stat(source);

    const hash = createHash('sha256');
    for await (const chunk of createReadStream(source)) hash.update(chunk as Buffer);
    const contentHash = hash.digest('hex');

    const destination = this.#objectPath(contentHash);
    await mkdir(dirname(destination), { recursive: true });

    // rename is atomic within a filesystem, so a reader never sees a half-written object. If
    // the destination already exists the bytes are identical by definition — that is what a
    // content address means — so overwriting is a no-op with extra steps, and either outcome
    // leaves the same file in place.
    await rename(source, destination);
    return { contentHash, byteSize: info.size };
  }

  async discard(sessionKey: string): Promise<void> {
    await rm(this.#incomingPath(sessionKey), { force: true });
  }

  async read(contentHash: string): Promise<Readable> {
    return createReadStream(this.#objectPath(contentHash));
  }

  async byteSize(contentHash: string): Promise<number | null> {
    try {
      return (await stat(this.#objectPath(contentHash))).size;
    } catch {
      return null;
    }
  }

  #incomingPath(sessionKey: string): string {
    return join(this.#root, 'incoming', this.#safe(sessionKey));
  }

  #objectPath(contentHash: string): string {
    const hash = this.#safe(contentHash);
    return join(this.#root, 'objects', hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  /**
   * Both key spaces are server-generated — a session is a UUID, an object address is a digest
   * — so a traversal here would be a bug rather than an attack. It is still checked, because
   * "that value is always safe" is exactly the assumption that stops being true when someone
   * later adds a key derived from a filename.
   */
  #safe(key: string): string {
    if (!/^[a-zA-Z0-9._-]+$/.test(key) || key.includes('..') || key.includes(sep)) {
      throw new Error('Refusing a storage key that is not a plain identifier.');
    }
    return key;
  }
}
