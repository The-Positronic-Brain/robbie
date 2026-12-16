import { RobbieError, type RobbieClient } from '@robbie-brain/sdk';
import { sha256Hex, type VoiceTransport } from '@robbie-brain/ui';
import { bridge } from './bridge';

/**
 * How recordings travel on the desktop (spec §17.4, §18).
 *
 * The default transport in `@robbie-brain/ui` sends bytes with the SDK, which works because the web
 * app holds its own token. This one exists because the desktop deliberately does not: the
 * credential lives in the Rust process, so both directions of a recording cross the IPC
 * boundary — chunks out, bytes back — and Rust attaches the credential each way.
 *
 * The cost is base64, because Tauri's IPC carries JSON. That is a third more bytes over a
 * channel inside one machine, which is a good trade for a token that never enters the WebView.
 */

/**
 * Chunk size.
 *
 * Under the server's 1 MiB ceiling with room for base64's 4/3 expansion and the JSON envelope
 * around it, so a chunk that fits here still fits when it arrives.
 */
const CHUNK_BYTES = 512 * 1024;

function encode(bytes: Uint8Array): string {
  // Chunked rather than one spread: `String.fromCharCode(...bytes)` on a half-megabyte array
  // overflows the argument limit and throws.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Chunk responses come back as a bridge reply, so the SDK's error shaping is applied here. */
function unwrap<T>(response: { status: number; body: string }): T {
  const parsed: unknown = response.body.length > 0 ? JSON.parse(response.body) : null;
  if (response.status >= 400) {
    throw new RobbieError(
      (parsed as { type: string; title: string; status: number } | null) ?? {
        type: 'about:blank',
        title: 'Upload failed',
        status: response.status,
      },
    );
  }
  return parsed as T;
}

export const desktopVoiceTransport: VoiceTransport = {
  async upload(client: RobbieClient, audio, intent, onProgress) {
    const bytes = new Uint8Array(await audio.blob.arrayBuffer());
    if (bytes.length === 0) throw new Error('Nothing was recorded.');

    // Opening the session is ordinary JSON, so it goes through the SDK and its bridge fetch
    // unchanged. Only the bytes need the separate path.
    const session = await client.createUpload({
      space_id: intent.spaceId,
      kind: 'audio',
      media_type: audio.mediaType,
      byte_size: bytes.length,
      content_hash: await sha256Hex(bytes),
      ...(intent.title ? { title: intent.title } : {}),
      ...(intent.missionId ? { mission_id: intent.missionId } : {}),
      ...(intent.diarize ? { diarize: true } : {}),
      ...(intent.language ? { language: intent.language } : {}),
      occurred_at: new Date(Date.now() - audio.durationMs).toISOString(),
    });

    const step = Math.min(CHUNK_BYTES, session.max_chunk_bytes);
    let offset = session.received_bytes;
    let latest = session;

    while (offset < bytes.length) {
      const end = Math.min(offset + step, bytes.length);
      latest = unwrap<typeof session>(
        await bridge.uploadChunk(session.upload_id, offset, encode(bytes.subarray(offset, end))),
      );
      offset = end;
      onProgress?.(offset / bytes.length);
    }

    if (!latest.evidence_id) {
      throw new Error('The upload finished but the server did not return a note.');
    }
    return { evidenceId: latest.evidence_id };
  },

  async source(_client, evidenceId) {
    const bytes = decode(await bridge.fetchAudio(evidenceId));
    return URL.createObjectURL(new Blob([bytes as unknown as BlobPart]));
  },

  releaseSource(url) {
    URL.revokeObjectURL(url);
  },
};
