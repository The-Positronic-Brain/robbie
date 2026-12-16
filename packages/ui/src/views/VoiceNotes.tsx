import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AudioEvidence, AudioEvidenceDetail, TranscriptSegment } from '@robbie-brain/sdk';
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
 *
 * Two things a transcript is for, and both are actions on a single line rather than on the
 * note as a whole:
 *
 *   - **Correcting it.** ASR mishears names and jargon, and a transcript nobody can fix is one
 *     nobody can cite. Corrections keep the model's own words beside them (§3.9).
 *   - **Citing it.** A line becomes support for a claim, which is how something said out loud
 *     reaches a mission's context pack — claims carry the citations the compiler renders, so a
 *     recording that is never cited is searchable but never part of what an agent is told.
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

const CLAIM_TYPES = [
  'fact',
  'preference',
  'constraint',
  'assumption',
  'definition',
  'procedure',
] as const;

interface MissionOption {
  id: string;
  title: string;
}

export function VoiceNotes({ missionId }: { missionId?: string } = {}) {
  const { client, spaceIds } = useClient();
  const { me, subscribe } = useSession();
  const [notes, setNotes] = useState<AudioEvidence[] | null>(null);
  const [missions, setMissions] = useState<MissionOption[]>([]);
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

  /**
   * The missions a line can be cited into, loaded once for the screen.
   *
   * Closed missions are excluded: citing into a mission that is done adds evidence to a
   * conclusion already drawn, which is a correction (§11.3) rather than a capture, and it
   * belongs on the mission's own screen where that is what the controls say.
   */
  useEffect(() => {
    if (spaceIds.length === 0) return;
    let cancelled = false;
    client
      .listMissions(spaceIds, ['draft', 'active', 'blocked', 'review'])
      .then((response) => {
        if (!cancelled) setMissions(response.items.map((m) => ({ id: m.id, title: m.title })));
      })
      // A failure here costs the citation control, not the screen. The transcript is still
      // readable and correctable without it.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, spaceIds.join(',')]);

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
  const days = useMemo(() => groupByDay(notes ?? []), [notes]);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Capture</p>
          <h1>Voice notes</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Say it now, read it later. A note is saved as soon as you stop; the words follow when a
            worker has transcribed them, and you can fix them or cite them once they land.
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
            {days.map(([label, items]) => (
              <section key={label} className="notes__day">
                {/* Grouped by when it was said, not when it arrived: a note recorded on a train
                    on Monday belongs under Monday even if it uploaded on Wednesday. */}
                <h3 className="notes__daymark">{label}</h3>
                <div className="stack stack--tight">
                  {items.map((note) => (
                    <Note
                      key={note.id}
                      note={note}
                      missions={missions}
                      open={openId === note.id}
                      onToggle={() => setOpenId(openId === note.id ? null : note.id)}
                      onChanged={refresh}
                    />
                  ))}
                </div>
              </section>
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

  const toggle = useCallback(() => {
    if (!recording) {
      recorder.start();
      return;
    }
    void recorder.stop().then((audio) => {
      if (audio) send(audio);
    });
  }, [recording, recorder, send]);

  return (
    <section className="recorder">
      <div className="recorder__main">
        <button
          type="button"
          className={`recorder__key ${recording ? 'recorder__key--live' : ''}`}
          aria-label={recording ? 'Stop recording' : 'Start recording'}
          aria-pressed={recording}
          disabled={busy || recorder.state === 'requesting'}
          onClick={toggle}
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
  missions,
  open,
  onToggle,
  onChanged,
}: {
  note: AudioEvidence;
  missions: MissionOption[];
  open: boolean;
  onToggle: () => void;
  onChanged: () => void;
}) {
  const { client } = useClient();
  const transport = useVoiceTransport();
  const [detail, setDetail] = useState<AudioEvidenceDetail | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [playheadMs, setPlayheadMs] = useState<number | null>(null);
  const audio = useRef<HTMLAudioElement>(null);

  const load = useCallback(() => {
    client.voiceNote(note.id).then(setDetail).catch(setError);
  }, [client, note.id]);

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

  const seek = useCallback((ms: number) => {
    const element = audio.current;
    if (!element) return;
    element.currentTime = ms / 1000;
    void element.play();
  }, []);

  const transcribing = note.ingest_state === 'parsed' || note.ingest_state === 'stored';

  return (
    <article className={`note ${open ? 'note--open' : ''}`}>
      <button type="button" className="note__head" onClick={onToggle} aria-expanded={open}>
        <span className="note__title">{note.title ?? 'Untitled note'}</span>
        <span className="mono muted">{formatDuration(note.duration_ms)}</span>
        <span className="muted note__when">{timeOfDay(note.occurred_at ?? note.created_at)}</span>
        <span className={`chip ${transcribing ? 'chip--attention' : 'chip--quiet'}`}>
          {STATE_LABEL[note.ingest_state] ?? note.ingest_state}
        </span>
        {note.speaker_count && note.speaker_count > 1 ? (
          <span className="chip chip--quiet">{note.speaker_count} voices</span>
        ) : null}
        {note.diarization_unavailable ? (
          <span
            className="chip chip--attention"
            title="This note was recorded as a conversation, but the compute worker has no diarizer configured. The words are all here; only the voices are missing."
          >
            No voices
          </span>
        ) : null}
        {note.transcript_edited_at ? (
          <span className="chip chip--quiet" title="Someone has corrected this transcript">
            Corrected
          </span>
        ) : null}
      </button>

      {open ? (
        <div className="note__body">
          {src ? (
            <audio
              ref={audio}
              className="note__player"
              src={src}
              controls
              preload="metadata"
              // Following the playhead is what makes a transcript usable while correcting it:
              // the line being read is the line being fixed, and finding it by eye in a
              // ten-minute note is the tedious part.
              onTimeUpdate={(event) => setPlayheadMs(event.currentTarget.currentTime * 1000)}
              onPause={() => setPlayheadMs(null)}
            />
          ) : (
            <p className="muted">Loading the recording…</p>
          )}

          <ErrorNote error={error} />
          {note.ingest_error ? <p className="error">{note.ingest_error}</p> : null}
          {note.diarization_unavailable ? (
            <p className="muted measure">
              Speaker labels were asked for and could not be produced — this installation has no
              diarizer configured (<code className="mono">ROBBIE_DIARIZATION_PROVIDER</code>). The
              transcript below is complete; only the voices are missing.
            </p>
          ) : null}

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
            <Transcript
              evidenceId={note.id}
              spaceId={note.space_id}
              lines={detail.transcript}
              missions={missions}
              playheadMs={playheadMs}
              onSeek={seek}
              onSaved={() => {
                load();
                onChanged();
              }}
            />
          )}
        </div>
      ) : null}
    </article>
  );
}

interface Draft {
  content: string;
  speaker: string;
}

/**
 * The transcript, in one of two modes.
 *
 * Reading and correcting are separate modes rather than always-editable text, because the two
 * want opposite things from the same pixels: reading wants continuous prose with the speaker
 * changes visible, and correcting wants one addressable field per line with its timing next to
 * it. An always-editable transcript is worse at both, and it makes an accidental keystroke
 * indistinguishable from a considered correction.
 */
function Transcript({
  evidenceId,
  spaceId,
  lines,
  missions,
  playheadMs,
  onSeek,
  onSaved,
}: {
  evidenceId: string;
  spaceId: string;
  lines: TranscriptSegment[];
  missions: MissionOption[];
  playheadMs: number | null;
  onSeek: (ms: number) => void;
  onSaved: () => void;
}) {
  const { client } = useClient();
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [citing, setCiting] = useState<string | null>(null);
  /**
   * The words the claim should start from.
   *
   * Captured on `mousedown` rather than read when the form opens, because clicking a button
   * collapses the document selection first — reading it a moment later finds nothing, and the
   * "I highlighted the part that matters" gesture would silently do nothing.
   */
  const [seed, setSeed] = useState('');

  const startEditing = useCallback(() => {
    setDrafts(
      Object.fromEntries(
        lines.map((line) => [line.id, { content: line.content, speaker: line.speaker ?? '' }]),
      ),
    );
    setCiting(null);
    setError(null);
    setEditing(true);
  }, [lines]);

  const patches = useMemo(() => {
    if (!editing) return [];
    return lines.flatMap((line) => {
      const draft = drafts[line.id];
      if (!draft) return [];
      const content = draft.content.trim();
      const speaker = draft.speaker.trim() === '' ? null : draft.speaker.trim();
      if (content === line.content && speaker === line.speaker) return [];
      return [{ id: line.id, content, speaker }];
    });
  }, [editing, drafts, lines]);

  const emptied = editing && lines.some((line) => (drafts[line.id]?.content ?? '').trim() === '');

  const save = useCallback(() => {
    if (patches.length === 0) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    client
      .correctTranscript(evidenceId, patches)
      .then(() => {
        setEditing(false);
        onSaved();
      })
      .catch(setError)
      .finally(() => setSaving(false));
  }, [client, evidenceId, patches, onSaved]);

  const current = playheadMs === null ? null : lineAt(lines, playheadMs);

  return (
    <div className="transcript__wrap">
      <div className="transcript__bar">
        <h4 className="transcript__heading">Transcript</h4>
        {editing ? (
          <span className="muted transcript__hint">
            {/* Said plainly, because the alternative assumption — that editing overwrites the
                recording — is the one that stops people from fixing anything. */}
            The recording does not change. What the model heard is kept.
          </span>
        ) : (
          <button type="button" className="btn btn--small" onClick={startEditing}>
            Correct the words
          </button>
        )}
      </div>

      <ol className={`transcript ${editing ? 'transcript--editing' : ''}`}>
        {lines.map((line) => (
          <li
            key={line.id}
            className={`transcript__line ${current === line.id ? 'transcript__line--now' : ''}`}
          >
            <button
              type="button"
              className="mono transcript__at"
              // Seeking is why start_ms is stored alongside the text: a transcript you
              // can only read is a worse artefact than one you can jump into.
              onClick={() => line.start_ms !== null && onSeek(line.start_ms)}
              disabled={line.start_ms === null}
              title="Play from here"
            >
              {formatDuration(line.start_ms)}
            </button>

            {editing ? (
              <EditableLine
                line={line}
                draft={drafts[line.id] ?? { content: line.content, speaker: line.speaker ?? '' }}
                onChange={(draft) => setDrafts((all) => ({ ...all, [line.id]: draft }))}
              />
            ) : (
              <>
                <span className="transcript__said">
                  {line.speaker ? (
                    <span
                      className={`transcript__who transcript__who--${voiceIndex(line.speaker)}`}
                    >
                      {line.speaker.replace('speaker_', 'Voice ')}
                    </span>
                  ) : null}
                  <span className="transcript__text">{line.content}</span>
                  {line.edited_at ? (
                    <span
                      className="transcript__mark"
                      title={`Corrected by a person. The model heard: "${line.original_content ?? ''}"`}
                    >
                      corrected
                    </span>
                  ) : null}
                </span>
                <button
                  type="button"
                  className="btn btn--small transcript__cite"
                  onMouseDown={() => setSeed(selectionWithin(line.content))}
                  onClick={() => {
                    // Keyboard activation never had a selection to lose, so the whole line is
                    // the honest starting point there.
                    setCiting(citing === line.id ? null : line.id);
                  }}
                  aria-expanded={citing === line.id}
                  title="Turn this line into a claim in a mission"
                >
                  Cite
                </button>
              </>
            )}

            {citing === line.id && !editing ? (
              <CiteForm
                spaceId={spaceId}
                evidenceId={evidenceId}
                line={line}
                seed={seed || line.content}
                missions={missions}
                onDone={() => setCiting(null)}
              />
            ) : null}
          </li>
        ))}
      </ol>

      {editing ? (
        <div className="transcript__actions">
          <span className="muted">
            {patches.length === 0
              ? 'Nothing changed yet.'
              : `${patches.length} line${patches.length === 1 ? '' : 's'} changed.`}
          </span>
          {emptied ? (
            <span className="error">
              A line cannot be emptied — correct the words instead, or leave it as it was.
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn--primary btn--small"
            onClick={save}
            disabled={saving || emptied}
          >
            {saving ? 'Saving…' : 'Save corrections'}
          </button>
          <button
            type="button"
            className="btn btn--small"
            onClick={() => {
              setEditing(false);
              setError(null);
            }}
            disabled={saving}
          >
            Cancel
          </button>
        </div>
      ) : null}

      <ErrorNote error={error} />
    </div>
  );
}

function EditableLine({
  line,
  draft,
  onChange,
}: {
  line: TranscriptSegment;
  draft: Draft;
  onChange: (draft: Draft) => void;
}) {
  return (
    <div className="transcript__edit">
      <textarea
        className="textarea transcript__field"
        value={draft.content}
        aria-label={`Transcript at ${formatDuration(line.start_ms)}`}
        rows={Math.max(1, Math.ceil(draft.content.length / 80))}
        onChange={(event) => onChange({ ...draft, content: event.target.value })}
      />
      <div className="transcript__editmeta">
        <input
          className="input input--tight"
          value={draft.speaker}
          placeholder="Voice (optional)"
          aria-label={`Speaker at ${formatDuration(line.start_ms)}`}
          onChange={(event) => onChange({ ...draft, speaker: event.target.value })}
        />
        {line.edited_at ? (
          <button
            type="button"
            className="btn btn--small"
            // Restoring is a correction like any other: it goes through the same command, and
            // the server recognises a line that matches the model's output and clears its mark.
            onClick={() =>
              onChange({
                content: line.original_content ?? draft.content,
                speaker: line.original_speaker ?? '',
              })
            }
            title={`The model heard: "${line.original_content ?? ''}"`}
          >
            Restore what the model heard
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Turning a spoken line into a claim (§3.4, §11.3, §13.3).
 *
 * The statement is pre-filled from the line and then edited, because a claim is a statement and
 * speech is not: "so yeah I think we should probably move to eighteen" is what was said, and
 * "we are moving to PostgreSQL 18" is what is meant. The line itself travels as the excerpt, so
 * provenance shows the words the person actually spoke next to the claim drawn from them.
 */
function CiteForm({
  spaceId,
  evidenceId,
  line,
  seed,
  missions,
  onDone,
}: {
  spaceId: string;
  evidenceId: string;
  line: TranscriptSegment;
  seed: string;
  missions: MissionOption[];
  onDone: () => void;
}) {
  const { client } = useClient();
  const [statement, setStatement] = useState(seed);
  const [missionId, setMissionId] = useState(missions[0]?.id ?? '');
  const [claimType, setClaimType] = useState<string>('fact');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [proposed, setProposed] = useState(false);

  const submit = useCallback(() => {
    setBusy(true);
    setError(null);
    client
      .proposeClaim({
        space_id: spaceId,
        statement: statement.trim(),
        claim_type: claimType,
        ...(missionId ? { mission_id: missionId } : {}),
        support: [{ evidence_id: evidenceId, segment_id: line.id, excerpt: line.content }],
      })
      .then(() => setProposed(true))
      .catch(setError)
      .finally(() => setBusy(false));
  }, [client, spaceId, statement, claimType, missionId, evidenceId, line]);

  if (proposed) {
    return (
      <div className="cite cite--done" role="status">
        <p>
          Proposed. Nothing believes it yet — <Link to="/review">accept it in review</Link> and it
          joins the mission&rsquo;s context pack, citing this line.
        </p>
        <button type="button" className="btn btn--small" onClick={onDone}>
          Done
        </button>
      </div>
    );
  }

  return (
    <div className="cite">
      <label className="field">
        <span className="field__label">Claim</span>
        <textarea
          className="textarea"
          value={statement}
          rows={2}
          onChange={(event) => setStatement(event.target.value)}
          placeholder="What this line establishes"
        />
      </label>

      <div className="row row--wrap">
        <label className="field">
          <span className="field__label">Mission</span>
          <select
            className="select"
            value={missionId}
            onChange={(event) => setMissionId(event.target.value)}
          >
            {/* Optional, and said so. A claim with no mission is still reviewable — it just
                does not reach any context pack, because packs are compiled per mission. */}
            <option value="">No mission (not in any context pack)</option>
            {missions.map((mission) => (
              <option key={mission.id} value={mission.id}>
                {mission.title}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Kind</span>
          <select
            className="select"
            value={claimType}
            onChange={(event) => setClaimType(event.target.value)}
          >
            {CLAIM_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="row">
        <button
          type="button"
          className="btn btn--primary btn--small"
          onClick={submit}
          disabled={busy || statement.trim().length === 0}
        >
          {busy ? 'Proposing…' : 'Propose claim'}
        </button>
        <button type="button" className="btn btn--small" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>

      <ErrorNote error={error} />
    </div>
  );
}

/**
 * The words to start the claim from.
 *
 * A selection inside the line wins over the whole line: someone who highlighted eight words of
 * a rambling sentence has already said which part is the point, and asking them to delete the
 * rest by hand ignores that. A selection made somewhere else on the page is not about this
 * line, so it is ignored.
 */
function selectionWithin(fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const selected = window.getSelection()?.toString().trim() ?? '';
  return selected.length > 0 && fallback.includes(selected) ? selected : fallback;
}

/** The line being spoken at a given moment, for following along during playback. */
function lineAt(lines: readonly TranscriptSegment[], ms: number): string | null {
  let candidate: string | null = null;
  for (const line of lines) {
    if (line.start_ms === null) continue;
    if (line.start_ms > ms) break;
    // `end_ms` is not required to be contiguous with the next `start_ms`, so a gap between
    // lines keeps the previous one highlighted rather than flickering to nothing.
    candidate = line.id;
  }
  return candidate;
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

/** Notes under the day they were spoken, newest day first, preserving the server's order. */
function groupByDay(notes: readonly AudioEvidence[]): [string, AudioEvidence[]][] {
  const days = new Map<string, AudioEvidence[]>();
  for (const note of notes) {
    const label = dayLabel(note.occurred_at ?? note.created_at);
    const bucket = days.get(label);
    if (bucket) bucket.push(note);
    else days.set(label, [note]);
  }
  return [...days.entries()];
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Undated';
  const midnight = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((midnight(new Date()) - midnight(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function timeOfDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}
