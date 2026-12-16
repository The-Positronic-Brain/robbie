import { useCallback, useEffect, useRef, useState } from 'react';
import type { RobbieClient } from '@robbie-brain/sdk';

/**
 * Recording and uploading a voice note (spec §2.2, §2.3, §18).
 *
 * The recorder is shared because it is the same in every window: a microphone, a level, a
 * timer and a stop button. The *transport* is not shared, because where the credential lives
 * differs — the web app holds a token and can call the server directly, the desktop app keeps
 * its token in its Rust process and routes bytes through it (§17.4). So the host app supplies
 * a `VoiceTransport`, and the SDK-backed one below is the default for anything that can talk
 * to the server itself.
 */

export interface RecordedAudio {
  blob: Blob;
  mediaType: string;
  durationMs: number;
}

export interface UploadIntent {
  spaceId: string;
  title?: string;
  missionId?: string;
  /** Ask for speaker labels. Roughly doubles the work, so it is a choice (ADR 0018). */
  diarize?: boolean;
  language?: string;
}

export interface VoiceTransport {
  upload(
    client: RobbieClient,
    audio: RecordedAudio,
    intent: UploadIntent,
    onProgress?: (fraction: number) => void,
  ): Promise<{ evidenceId: string }>;
  /** An object URL an `<audio>` element can play. Release it with `releaseSource`. */
  source(client: RobbieClient, evidenceId: string): Promise<string>;
  releaseSource(url: string): void;
}

/**
 * Container preference, best first.
 *
 * Opus in WebM is what Chromium and Firefox produce and what Whisper handles happily. Safari
 * produces MP4/AAC and nothing else, so the list is a fallback chain rather than a preference:
 * a recorder that insists on WebM simply does not record on Safari.
 */
const CONTAINERS = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
] as const;

export function pickMediaType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return CONTAINERS.find((type) => MediaRecorder.isTypeSupported(type)) ?? null;
}

export type RecorderState = 'idle' | 'requesting' | 'recording' | 'stopping';

export interface Recorder {
  state: RecorderState;
  /** 0–1, smoothed. Its job is to prove the microphone is live before a note is lost to it. */
  level: number;
  elapsedMs: number;
  error: string | null;
  start(): void;
  stop(): Promise<RecordedAudio | null>;
  cancel(): void;
}

export function useRecorder(): Recorder {
  const [state, setState] = useState<RecorderState>('idle');
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stream = useRef<MediaStream | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const frame = useRef<number | null>(null);
  const startedAt = useRef(0);

  const teardown = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    // Stopping the tracks is what turns the browser's recording indicator off. Leaving them
    // live would keep the microphone open after the note was finished, which is both a
    // privacy problem and the kind of thing people notice and do not forgive.
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    void audioContext.current?.close();
    audioContext.current = null;
    recorder.current = null;
    setLevel(0);
  }, []);

  useEffect(() => teardown, [teardown]);

  const start = useCallback(() => {
    const mediaType = pickMediaType();
    if (!mediaType) {
      setError('This browser cannot record audio.');
      return;
    }

    setError(null);
    setState('requesting');
    setElapsed(0);
    chunks.current = [];

    navigator.mediaDevices
      .getUserMedia({
        // Echo cancellation and noise suppression are §6.4 criterion 1, and they are free
        // here: the browser applies them in the capture graph before anything is encoded.
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      .then((granted) => {
        stream.current = granted;

        const context = new AudioContext();
        audioContext.current = context;
        const analyser = context.createAnalyser();
        analyser.fftSize = 512;
        context.createMediaStreamSource(granted).connect(analyser);
        const samples = new Uint8Array(analyser.frequencyBinCount);

        const tick = () => {
          analyser.getByteTimeDomainData(samples);
          // RMS around the 128 midpoint of unsigned 8-bit PCM.
          let sum = 0;
          for (const sample of samples) {
            const centred = (sample - 128) / 128;
            sum += centred * centred;
          }
          const rms = Math.sqrt(sum / samples.length);
          setLevel((previous) => previous * 0.7 + Math.min(1, rms * 3) * 0.3);
          setElapsed(Date.now() - startedAt.current);
          frame.current = requestAnimationFrame(tick);
        };

        const media = new MediaRecorder(granted, { mimeType: mediaType });
        media.ondataavailable = (event) => {
          if (event.data.size > 0) chunks.current.push(event.data);
        };
        recorder.current = media;
        startedAt.current = Date.now();
        // A timeslice means the blob grows in pieces rather than arriving whole at the end,
        // so a tab that is closed mid-recording still has most of the note in memory.
        media.start(1000);
        setState('recording');
        frame.current = requestAnimationFrame(tick);
      })
      .catch((cause: unknown) => {
        setState('idle');
        setError(
          cause instanceof DOMException && cause.name === 'NotAllowedError'
            ? 'Microphone access was denied. Allow it in the browser, then try again.'
            : 'Could not open the microphone.',
        );
      });
  }, []);

  const stop = useCallback(async (): Promise<RecordedAudio | null> => {
    const media = recorder.current;
    if (!media || media.state === 'inactive') return null;
    setState('stopping');

    const durationMs = Date.now() - startedAt.current;
    const mediaType = media.mimeType || 'audio/webm';

    const finished = new Promise<Blob>((resolve) => {
      media.onstop = () => resolve(new Blob(chunks.current, { type: mediaType }));
    });
    media.stop();
    const blob = await finished;

    teardown();
    setState('idle');
    setElapsed(0);
    return blob.size > 0 ? { blob, mediaType, durationMs } : null;
  }, [teardown]);

  const cancel = useCallback(() => {
    const media = recorder.current;
    if (media && media.state !== 'inactive') {
      media.onstop = null;
      media.stop();
    }
    chunks.current = [];
    teardown();
    setState('idle');
    setElapsed(0);
  }, [teardown]);

  return { state, level, elapsedMs, error, start, stop, cancel };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * The default transport: chunked upload straight to the Brain Server (spec §17.2).
 *
 * It resumes rather than restarts. `received_bytes` from the session is where the next chunk
 * goes, so a retry of this function against the same session continues where the network left
 * off — the same property the mobile clients will need, exercised here first.
 */
export const sdkVoiceTransport: VoiceTransport = {
  async upload(client, audio, intent, onProgress) {
    const bytes = new Uint8Array(await audio.blob.arrayBuffer());
    if (bytes.length === 0) throw new Error('Nothing was recorded.');

    const session = await client.createUpload({
      space_id: intent.spaceId,
      kind: 'audio',
      media_type: audio.mediaType,
      byte_size: bytes.length,
      // Computed before sending, so a truncated upload is an error at completion rather than
      // a note that plays as silence.
      content_hash: await sha256Hex(bytes),
      ...(intent.title ? { title: intent.title } : {}),
      ...(intent.missionId ? { mission_id: intent.missionId } : {}),
      ...(intent.diarize ? { diarize: true } : {}),
      ...(intent.language ? { language: intent.language } : {}),
      // Already measured, to stop the on-screen clock. Sent so the note has a length before a
      // transcript gives it one — and on an installation with transcription off, at all.
      duration_ms: Math.round(audio.durationMs),
      occurred_at: new Date(Date.now() - audio.durationMs).toISOString(),
    });

    let offset = session.received_bytes;
    let latest = session;
    while (offset < bytes.length) {
      const end = Math.min(offset + latest.max_chunk_bytes, bytes.length);
      latest = await client.uploadChunk(session.upload_id, offset, bytes.subarray(offset, end));
      offset = end;
      onProgress?.(offset / bytes.length);
    }

    if (!latest.evidence_id) {
      throw new Error('The upload finished but the server did not return a note.');
    }
    return { evidenceId: latest.evidence_id };
  },

  async source(client, evidenceId) {
    const bytes = await client.voiceNoteContent(evidenceId);
    return URL.createObjectURL(new Blob([bytes as unknown as BlobPart]));
  },

  releaseSource(url) {
    URL.revokeObjectURL(url);
  },
};

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}
