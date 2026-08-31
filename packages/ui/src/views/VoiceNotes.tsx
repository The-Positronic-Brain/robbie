import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioEvidence, AudioEvidenceDetail } from '@robbie/sdk';
import { useClient, useSession, useVoiceTransport } from '../session';
import { Empty, ErrorNote, Loading, Panel } from '../components/Bits';
import { formatDuration, useRecorder, type RecordedAudio } from '../voice';

/**
 * Voice notes (spec §2.2, §2.3, §18).
 *
 * The shape of this screen follows one fact: a recording is durable and playable the moment it
 * finishes uploading, and its transcript arrives later — or never, on an installation with no
 * transcription provider configured (ADR 0018). So the note is the object here and the
 * transcript is something it acquires. Nothing waits for words to appear.
 */

const STATE_LABEL: Record<string, string> = {
  received: 'Receiving',
  stored: 'Saved — waiting to transcribe',
  parsed: 'Transcribing',
  segmented: 'Transcribed',
  indexed: 'Transcribed',
  available: 'Transcribed',
  failed: 'Transcription failed',
};

export function VoiceNotes({ missionId }: { missionId?: string } = {}) {
  const { client, spaceIds } = useClient();
  const { me, subscribe } = useSession();
  const [notes, setNotes] = useState<AudioEvidence[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const refresh = useCallback(() => {
    if (spaceIds.length === 0) return;
    client
      .listVoiceNotes(spaceIds, missionId)
      .then((response) => setNotes(response.items))
      .catch(setError);
  }, [client, spaceIds.join(','), missionId]);

  useEffect(refresh, [refresh]);

  // A transcript landing is a change like any other (§17.2). Best-effort: a dropped frame
  // costs a refresh, not correctness.
  useEffect(
    () =>
      subscribe((change) => {
        if (change.eventType?.startsWith('capture.')) refresh();
      }),
    [subscribe, refresh],
  );

  // A note being transcribed has no event to announce that it finished — the transcript is
  // applied by a compute worker completing a job, which is not a journalled command. So this
  // one screen polls, and only while something on it is actually in flight.
  const working = (notes ?? []).some((note) => note.ingest_state === 'parsed');
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(refresh, 4000);
    return () => clearInterval(timer);
  }, [working, refresh]);

  const spaceId = me?.spaces[0]?.id ?? spaceIds[0];

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Capture</p>
          <h1>Voice notes</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Say it now, read it later. A note is saved as soon as you stop; the words follow when a
            worker has transcribed them.
          </p>
        </div>
      </div>

      {spaceId ? (
        <Composer spaceId={spaceId} {...(missionId ? { missionId } : {})} onCaptured={refresh} />
      ) : null}

      <ErrorNote error={error} />

      {notes === null ? (
        <Loading />
      ) : notes.length === 0 ? (
        <Empty title="No voice notes yet">
          Record one above. It lands in your space as evidence, with the same provenance as anything
          you type.
        </Empty>
      ) : (
        <Panel title="Notes" count={notes.length}>
          <div className="stack">
            {notes.map((note) => (
              <Note
                key={note.id}
                note={note}
                open={openId === note.id}
                onToggle={() => setOpenId(openId === note.id ? null : note.id)}
              />
            ))}
          </div>
        </Panel>
      )}
    </>
  );
}

function Composer({
  spaceId,
  missionId,
  onCaptured,
}: {
  spaceId: string;
  missionId?: string;
  onCaptured: () => void;
}) {
  const { client } = useClient();
  const transport = useVoiceTransport();
  const recorder = useRecorder();
  const [title, setTitle] = useState('');
  const [diarize, setDiarize] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);

  const send = useCallback(
    (audio: RecordedAudio) => {
      setProgress(0);
      setError(null);
      transport
        .upload(
          client,
          audio,
          {
            spaceId,
            ...(title.trim() ? { title: title.trim() } : {}),
            ...(missionId ? { missionId } : {}),
            ...(diarize ? { diarize: true } : {}),
          },
          setProgress,
        )
        .then(() => {
          setTitle('');
          onCaptured();
        })
        .catch(setError)
        .finally(() => setProgress(null));
    },
    [client, transport, spaceId, title, missionId, diarize, onCaptured],
  );

  const recording = recorder.state === 'recording';
  const busy = progress !== null || recorder.state === 'stopping';

  return (
    <section className="recorder">
      <div className="recorder__main">
        <button
          type="button"
          className={`recorder__key ${recording ? 'recorder__key--live' : ''}`}
          aria-label={recording ? 'Stop recording' : 'Start recording'}
          aria-pressed={recording}
          disabled={busy || recorder.state === 'requesting'}
          onClick={() => {
            if (!recording) {
              recorder.start();
              return;
            }
            void recorder.stop().then((audio) => {
              if (audio) send(audio);
            });
          }}
        >
          <span className="recorder__dot" />
        </button>

        <div className="recorder__body">
          <div className="recorder__row">
            <span className="mono recorder__clock">{formatDuration(recorder.elapsedMs)}</span>
            {/*
              The level meter is not decoration. A note recorded against a muted or
              unplugged microphone is silent, and without this the person finds out when the
              transcript comes back empty.
            */}
            <span className="recorder__meter" aria-hidden="true">
              <span
                className="recorder__level"
                style={{ transform: `scaleX(${recording ? recorder.level : 0})` }}
              />
            </span>
            {recording ? (
              <button type="button" className="btn btn--small" onClick={recorder.cancel}>
                Discard
              </button>
            ) : null}
          </div>

          <div className="recorder__row">
            <input
              className="input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="What is this about? (optional)"
              aria-label="Note title"
              disabled={busy}
            />
            <label className="recorder__opt">
              <input
                type="checkbox"
                checked={diarize}
                onChange={(event) => setDiarize(event.target.checked)}
                disabled={busy || recording}
              />
              {/* Off by default: most notes are one voice, and asking costs real GPU time. */}
              <span title="Label who spoke. Slower, and only worth it for a conversation.">
                More than one person
              </span>
            </label>
          </div>
        </div>
      </div>

      {progress !== null ? (
        <p className="muted" role="status">
          Uploading… {Math.round(progress * 100)}%
        </p>
      ) : null}
      {recorder.error ? <p className="error">{recorder.error}</p> : null}
      <ErrorNote error={error} />
    </section>
  );
}

function Note({
  note,
  open,
  onToggle,
}: {
  note: AudioEvidence;
  open: boolean;
  onToggle: () => void;
}) {
  const { client } = useClient();
  const transport = useVoiceTransport();
  const [detail, setDetail] = useState<AudioEvidenceDetail | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const audio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    client
      .voiceNote(note.id)
      .then((response) => {
        if (!cancelled) setDetail(response);
      })
      .catch(setError);
    return () => {
      cancelled = true;
    };
  }, [open, client, note.id, note.ingest_state]);

  // The object URL is created on demand and revoked on the way out. Leaving them attached
  // holds the whole recording in memory for as long as the tab is open.
  useEffect(() => {
    if (!open) return;
    let released: string | null = null;
    let cancelled = false;
    transport
      .source(client, note.id)
      .then((url) => {
        if (cancelled) {
          transport.releaseSource(url);
          return;
        }
        released = url;
        setSrc(url);
      })
      .catch(setError);
    return () => {
      cancelled = true;
      setSrc(null);
      if (released) transport.releaseSource(released);
    };
  }, [open, client, transport, note.id]);

  const transcribing = note.ingest_state === 'parsed' || note.ingest_state === 'stored';

  return (
    <article className={`note ${open ? 'note--open' : ''}`}>
      <button type="button" className="note__head" onClick={onToggle} aria-expanded={open}>
        <span className="note__title">{note.title ?? 'Untitled note'}</span>
        <span className="mono muted">{formatDuration(note.duration_ms)}</span>
        <span className={`chip ${transcribing ? 'chip--attention' : 'chip--quiet'}`}>
          {STATE_LABEL[note.ingest_state] ?? note.ingest_state}
        </span>
        {note.speaker_count && note.speaker_count > 1 ? (
          <span className="chip chip--quiet">{note.speaker_count} voices</span>
        ) : null}
      </button>

      {open ? (
        <div className="note__body">
          {src ? (
            <audio ref={audio} className="note__player" src={src} controls preload="metadata" />
          ) : (
            <p className="muted">Loading the recording…</p>
          )}

          <ErrorNote error={error} />
          {note.ingest_error ? <p className="error">{note.ingest_error}</p> : null}

          {detail === null ? (
            <Loading rows={2} />
          ) : detail.transcript.length === 0 ? (
            <p className="muted measure">
              {transcribing
                ? 'Waiting for a worker to transcribe this. The recording is already saved.'
                : 'No transcript. Turn transcription on in the compute worker to get one — ' +
                  'the recording is unaffected either way.'}
            </p>
          ) : (
            <ol className="transcript">
              {detail.transcript.map((line) => (
                <li key={line.id} className="transcript__line">
                  <button
                    type="button"
                    className="mono transcript__at"
                    // Seeking is why start_ms is stored alongside the text: a transcript you
                    // can only read is a worse artefact than one you can jump into.
                    onClick={() => {
                      if (audio.current && line.start_ms !== null) {
                        audio.current.currentTime = line.start_ms / 1000;
                        void audio.current.play();
                      }
                    }}
                    disabled={line.start_ms === null}
                  >
                    {formatDuration(line.start_ms)}
                  </button>
                  {line.speaker ? (
                    <span
                      className={`transcript__who transcript__who--${voiceIndex(line.speaker)}`}
                    >
                      {line.speaker.replace('speaker_', 'Voice ')}
                    </span>
                  ) : null}
                  <span className="transcript__text">{line.content}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </article>
  );
}

/**
 * Which of a small set of tints a voice gets.
 *
 * Wrapped rather than unbounded, because the point is only to tell adjacent speakers apart at
 * a glance. Deliberately not a colour per identity: the labels are anonymous, and a stable
 * per-person colour would imply the system knows who is talking (ADR 0018).
 */
function voiceIndex(speaker: string): number {
  const parsed = Number.parseInt(speaker.replace(/\D/g, ''), 10);
  return Number.isFinite(parsed) ? ((parsed - 1) % 4) + 1 : 1;
}
