import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import type { MissionSnapshot, TimelineEntry } from '@robbie-brain/sdk';
import { useClient } from '../session';
import { Claim } from '../components/Claim';
import { Empty, ErrorNote, Loading, MissionState, Panel, Revision } from '../components/Bits';

const HISTORY_PREVIEW = 6;

/**
 * The mission workspace (Epic K02).
 *
 * Ordered by what a returning reader needs first, which is not the same as what the data
 * model considers primary: contradictions before beliefs, because someone who reads the
 * beliefs first has already started reasoning from a premise that is in dispute. Then what is
 * outstanding, then what is held, then what was decided.
 */
export function Mission() {
  const { missionId = '' } = useParams();
  const { client, spaceIds } = useClient();
  const [snapshot, setSnapshot] = useState<MissionSnapshot | null>(null);
  const [timeline, setTimeline] = useState<TimelineEntry[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  /** Claims flagged by the correction just performed, so their rails animate once. */
  const [justFlagged, setJustFlagged] = useState<Set<string>>(new Set());
  const [fullHistory, setFullHistory] = useState(false);

  const load = useCallback(() => {
    if (!missionId || spaceIds.length === 0) return;
    client.missionSnapshot(missionId, spaceIds).then(setSnapshot).catch(setError);
    client
      .missionTimeline(missionId, spaceIds)
      .then((response) => setTimeline(response.items))
      .catch(() => setTimeline([]));
  }, [client, missionId, spaceIds.join(',')]);

  useEffect(load, [load]);

  if (error) return <ErrorNote error={error} />;
  if (!snapshot) return <Loading rows={6} />;

  const { mission } = snapshot;
  const contradictedIds = new Set(
    snapshot.open_contradictions.flatMap((c) => [c.claim_a_id, c.claim_b_id]),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Mission</p>
          <h1>{mission.title}</h1>
          <p className="measure" style={{ marginTop: 'var(--s2)' }}>
            {mission.objective}
          </p>
        </div>
        <div className="row">
          <Revision value={snapshot.revision} />
          <MissionState state={mission.state} />
        </div>
      </div>

      {mission.definition_of_done ? (
        <Panel title="What would count as finished">
          <p className="measure">{mission.definition_of_done}</p>
        </Panel>
      ) : (
        <Panel title="What would count as finished">
          <Empty title="Not yet defined">
            Without this, “finished” is an opinion, and an outcome has nothing to be checked
            against.
          </Empty>
        </Panel>
      )}

      {/* First, because a contradiction invalidates reasoning done from either side of it. */}
      {snapshot.open_contradictions.length > 0 ? (
        <Panel title="Unresolved contradictions" count={snapshot.open_contradictions.length}>
          <p className="muted measure" style={{ marginBottom: 'var(--s4)' }}>
            These cannot both hold. Robbie records the conflict and leaves the judgement to you — it
            never quietly picks a side.
          </p>
          <div className="stack--tight stack">
            {snapshot.open_contradictions.map((contradiction) => (
              <Contradiction
                key={contradiction.id}
                contradiction={contradiction}
                onResolved={load}
              />
            ))}
          </div>
        </Panel>
      ) : null}

      {snapshot.open_loops.length > 0 ? (
        <Panel title="Open loops" count={snapshot.open_loops.length}>
          <div className="stack--tight stack">
            {snapshot.open_loops.map((loop) => (
              <OpenLoop key={loop.id} loop={loop} onAnswered={load} />
            ))}
          </div>
        </Panel>
      ) : null}

      <Panel title="What is held" count={snapshot.verified_claims.length}>
        {snapshot.verified_claims.length === 0 ? (
          <Empty title="Nothing accepted yet">
            Claims appear here once you accept them. Agents can propose; only a person accepts.
          </Empty>
        ) : (
          <div className="stack">
            {snapshot.verified_claims.map((claim) => {
              const needsReview = snapshot.claims_needing_review.find((c) => c.id === claim.id);
              // Cross-referenced so the rail agrees with the panel above it. Without this a
              // claim listed as contradicted still showed a plain "held" rail, which is the
              // one thing the rail must never do: say a claim has nothing outstanding when
              // the same page says it conflicts with another.
              const contradicted = contradictedIds.has(claim.id);
              return (
                <Claim
                  key={claim.id}
                  justFlagged={justFlagged.has(claim.id)}
                  claim={{
                    id: claim.id,
                    statement: claim.statement,
                    confidence: claim.confidence,
                    review_state: 'accepted',
                    needs_review_reason: needsReview?.reason ?? null,
                    contradicted,
                  }}
                >
                  <ClaimActions
                    claimId={claim.id}
                    statement={claim.statement}
                    onChanged={(flagged) => {
                      setJustFlagged(new Set(flagged));
                      load();
                    }}
                  />
                </Claim>
              );
            })}
          </div>
        )}
      </Panel>

      {snapshot.recent_decisions.length > 0 ? (
        <Panel title="Decisions" count={snapshot.recent_decisions.length}>
          <div className="stack">
            {snapshot.recent_decisions.map((decision) => (
              <article key={decision.id}>
                <h3>{decision.title}</h3>
                <p className="measure" style={{ marginTop: 'var(--s1)' }}>
                  {decision.statement}
                </p>
                <div className="apparatus">
                  <span>{new Date(decision.decided_at).toLocaleString()}</span>
                </div>
              </article>
            ))}
          </div>
        </Panel>
      ) : null}

      {snapshot.artifacts.length > 0 ? (
        <Panel title="Artifacts" count={snapshot.artifacts.length}>
          <div className="stack--tight stack">
            {snapshot.artifacts.map((artifact) => (
              <div key={artifact.id} className="spread">
                <span>{artifact.name}</span>
                <span className="chip chip--quiet">{artifact.artifact_type}</span>
              </div>
            ))}
          </div>
        </Panel>
      ) : null}

      {/* Last, and abbreviated by default: history is what a reader consults, not what they
          scan on arrival, and at full length it dominated everything above it. */}
      <Panel
        title="History"
        count={timeline?.length}
        action={
          timeline && timeline.length > HISTORY_PREVIEW ? (
            <button className="btn btn--small" onClick={() => setFullHistory((v) => !v)}>
              {fullHistory ? 'Show recent only' : `Show all ${timeline.length}`}
            </button>
          ) : null
        }
      >
        {timeline === null ? (
          <Loading />
        ) : timeline.length === 0 ? (
          <Empty title="Nothing recorded yet" />
        ) : (
          <div className="timeline">
            {timeline
              .slice()
              .reverse()
              .slice(0, fullHistory ? undefined : HISTORY_PREVIEW)
              .map((entry) => {
                // Corrections and retractions are what a reader scans this list for.
                const pivot =
                  entry.event_type.includes('corrected') || entry.event_type.includes('retracted');
                return (
                  <div
                    key={entry.sequence}
                    className={`timeline__entry${pivot ? ' timeline__entry--pivot' : ''}`}
                  >
                    <span className="mono muted">#{entry.sequence}</span>
                    <div>
                      <span className="mono">{entry.event_type}</span>
                      <div className="apparatus" style={{ marginTop: 0 }}>
                        <span>{new Date(entry.occurred_at).toLocaleString()}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </Panel>
    </>
  );
}

/**
 * Correcting a claim is the most consequential thing a person does in this product: it can
 * cast doubt across everything derived from it. So the form states the consequence before it
 * happens, and reports the actual blast radius afterwards.
 */
function ClaimActions({
  claimId,
  statement,
  onChanged,
}: {
  claimId: string;
  statement: string;
  onChanged: (flaggedIds: string[]) => void;
}) {
  const { client } = useClient();
  const [mode, setMode] = useState<'idle' | 'correct' | 'retract'>('idle');
  const [replacement, setReplacement] = useState(statement);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ count: number } | null>(null);

  if (result) {
    return (
      <p className="review-note">
        {result.count === 0
          ? 'Done. Nothing else depended on this claim.'
          : `Done. ${result.count} claim(s) that depended on this are now marked for re-reading — they are still held, but worth a second look.`}
      </p>
    );
  }

  if (mode === 'idle') {
    return (
      <div className="row">
        <button className="btn btn--small" onClick={() => setMode('correct')}>
          Correct
        </button>
        <button className="btn btn--small btn--danger" onClick={() => setMode('retract')}>
          Withdraw
        </button>
      </div>
    );
  }

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const action =
      mode === 'correct'
        ? client.correctClaim(claimId, replacement, reason)
        : client.retractClaim(claimId, reason);
    action
      .then((response) => {
        setResult({ count: response.flagged_dependents.length });
        onChanged(response.flagged_dependents.map((d) => d.claim_id));
      })
      .catch(setError)
      .finally(() => setBusy(false));
  };

  return (
    <form className="stack--tight stack" onSubmit={submit}>
      {mode === 'correct' ? (
        <label className="field">
          <span className="field__label">Corrected statement</span>
          <textarea
            className="textarea"
            value={replacement}
            onChange={(event) => setReplacement(event.target.value)}
            required
          />
        </label>
      ) : null}
      <label className="field">
        <span className="field__label">Why</span>
        <input
          className="input"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder={
            mode === 'correct' ? 'What changed, and how you know' : 'Why this no longer holds'
          }
          required
        />
      </label>
      <p className="muted" style={{ fontSize: 13 }}>
        {mode === 'correct'
          ? 'The original is kept and marked replaced. Anything derived from it will be flagged for re-reading, not withdrawn.'
          : 'The claim is kept for the record and stops being used. Anything derived from it will be flagged for re-reading.'}
      </p>
      <ErrorNote error={error} />
      <div className="row">
        <button className="btn btn--primary" disabled={busy}>
          {busy ? 'Working…' : mode === 'correct' ? 'Save correction' : 'Withdraw claim'}
        </button>
        <button type="button" className="btn" onClick={() => setMode('idle')}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Contradiction({
  contradiction,
  onResolved,
}: {
  contradiction: MissionSnapshot['open_contradictions'][number];
  onResolved: () => void;
}) {
  const { client } = useClient();
  const [resolution, setResolution] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const resolve = (survivingClaimId?: string) => {
    setBusy(true);
    setError(null);
    client
      .resolveContradiction(
        contradiction.id,
        resolution || 'Resolved in the workspace',
        survivingClaimId,
      )
      .then(onResolved)
      .catch(setError)
      .finally(() => setBusy(false));
  };

  return (
    <div className="contradiction">
      <div className="contradiction__side">
        <p className="eyebrow">Claim A</p>
        <p className="measure">{contradiction.claim_a_statement}</p>
        <button
          className="btn btn--small"
          style={{ marginTop: 'var(--s2)' }}
          disabled={busy}
          onClick={() => resolve(contradiction.claim_a_id)}
        >
          Keep this one
        </button>
      </div>
      <div className="contradiction__side">
        <p className="eyebrow">Claim B</p>
        <p className="measure">{contradiction.claim_b_statement}</p>
        <button
          className="btn btn--small"
          style={{ marginTop: 'var(--s2)' }}
          disabled={busy}
          onClick={() => resolve(contradiction.claim_b_id)}
        >
          Keep this one
        </button>
      </div>

      <div className="field" style={{ marginTop: 'var(--s4)' }}>
        <span className="field__label">How you settled it</span>
        <input
          className="input"
          value={resolution}
          onChange={(event) => setResolution(event.target.value)}
          placeholder="Recorded with the resolution"
        />
      </div>
      <p className="muted" style={{ fontSize: 13, marginTop: 'var(--s2)' }}>
        Keeping one does not withdraw the other — that is a separate step, with its own reason.
      </p>
      <ErrorNote error={error} />
    </div>
  );
}

function OpenLoop({
  loop,
  onAnswered,
}: {
  loop: MissionSnapshot['open_loops'][number];
  onAnswered: () => void;
}) {
  const { client } = useClient();
  const [answer, setAnswer] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  return (
    <div>
      <div className="spread">
        <p className="measure">{loop.question}</p>
        <div className="row">
          <span className="chip chip--quiet">{loop.loop_type}</span>
          <button className="btn btn--small" onClick={() => setOpen((value) => !value)}>
            {open ? 'Cancel' : 'Answer'}
          </button>
        </div>
      </div>
      {loop.blocked_on ? <p className="apparatus">waiting on {loop.blocked_on}</p> : null}
      {open ? (
        <form
          className="row"
          style={{ marginTop: 'var(--s2)' }}
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            client
              .answerOpenLoop(loop.id, answer)
              .then(onAnswered)
              .catch(setError)
              .finally(() => setBusy(false));
          }}
        >
          <input
            className="input"
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder="The answer"
            required
          />
          <button className="btn btn--primary" disabled={busy}>
            Save
          </button>
        </form>
      ) : null}
      <ErrorNote error={error} />
    </div>
  );
}
