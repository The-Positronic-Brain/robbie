import { useCallback, useEffect, useState } from 'react';
import type { ReviewQueueClaim } from '@robbie-brain/sdk';
import { useClient } from '../session';
import { Claim } from '../components/Claim';
import { Empty, ErrorNote, Loading, Panel } from '../components/Bits';

/**
 * The review queue (Epic K03).
 *
 * This is the screen the product exists for. Two different things land here and the
 * difference matters, so they are separated rather than merged into one list:
 *
 *   Proposed      — an agent suggested it; nothing relies on it yet. Decide whether to accept.
 *   Held, in doubt — already accepted and acted upon, but a premise beneath it moved
 *                    (ADR 0012). Decide whether it still holds.
 *
 * The second is the more urgent of the two: work has already been done on those claims. So it
 * is listed first.
 */
export function Review() {
  const { client, spaceIds } = useClient();
  const [claims, setClaims] = useState<ReviewQueueClaim[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    if (spaceIds.length === 0) {
      setClaims([]);
      return;
    }
    client
      .reviewQueue(spaceIds)
      .then((response) => setClaims(response.items))
      .catch(setError);
  }, [client, spaceIds.join(',')]);

  useEffect(load, [load]);

  const inDoubt = claims?.filter((c) => c.needs_review_since) ?? [];
  const proposed = claims?.filter((c) => !c.needs_review_since) ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Your judgement</p>
          <h1>Review</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Agents propose; you decide. Nothing here is believed by the system until you accept it,
            and nothing stops being believed until you say so.
          </p>
        </div>
      </div>

      <ErrorNote error={error} />

      {claims === null ? (
        <Loading rows={5} />
      ) : claims.length === 0 ? (
        <Empty title="Nothing waiting on you">
          When an agent proposes a claim, or a correction casts doubt on something already accepted,
          it appears here.
        </Empty>
      ) : (
        <>
          {inDoubt.length > 0 ? (
            <Panel title="Held, but in doubt" count={inDoubt.length}>
              <p className="muted measure" style={{ marginBottom: 'var(--s4)' }}>
                These are still in use. A premise beneath each one changed, so they are worth
                re-reading before anything else relies on them further.
              </p>
              <div className="stack">
                {inDoubt.map((claim) => (
                  <Claim key={claim.id} claim={claim}>
                    <ReviewActions claim={claim} onDone={load} />
                  </Claim>
                ))}
              </div>
            </Panel>
          ) : null}

          {proposed.length > 0 ? (
            <Panel title="Proposed" count={proposed.length}>
              <p className="muted measure" style={{ marginBottom: 'var(--s4)' }}>
                Suggestions. Nothing relies on these yet.
              </p>
              <div className="stack">
                {proposed.map((claim) => (
                  <Claim key={claim.id} claim={claim}>
                    <ReviewActions claim={claim} onDone={load} />
                  </Claim>
                ))}
              </div>
            </Panel>
          ) : null}
        </>
      )}
    </>
  );
}

function ReviewActions({ claim, onDone }: { claim: ReviewQueueClaim; onDone: () => void }) {
  const { client } = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [flagged, setFlagged] = useState<number | null>(null);

  const hasEvidence = Number(claim.support_count) > 0;
  const alreadyHeld = Boolean(claim.needs_review_since);

  const run = (action: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    action
      .then(onDone)
      .catch(setError)
      .finally(() => setBusy(false));
  };

  if (flagged !== null) {
    return (
      <p className="review-note">
        {flagged === 0
          ? 'Withdrawn. Nothing else depended on it.'
          : `Withdrawn. ${flagged} claim(s) that depended on it are now marked for re-reading.`}
      </p>
    );
  }

  return (
    <div className="stack--tight stack">
      <div className="row row--wrap">
        {alreadyHeld ? (
          <button
            className="btn btn--small btn--primary"
            disabled={busy}
            // Clearing the flag is expressed as accepting the claim again: the reader has
            // re-examined it and it still holds.
            onClick={() => run(client.acceptClaim(claim.id, true))}
          >
            Still holds
          </button>
        ) : (
          <button
            className="btn btn--small btn--primary"
            disabled={busy}
            // §11.3 — a claim with no evidence can only be accepted as a personal assertion,
            // so the button says which one the reader is doing.
            onClick={() => run(client.acceptClaim(claim.id, !hasEvidence))}
          >
            {hasEvidence ? 'Accept' : 'Accept on my word'}
          </button>
        )}
        <button
          className="btn btn--small btn--danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            client
              .retractClaim(claim.id, 'Reviewed and rejected')
              .then((response) => setFlagged(response.flagged_dependents.length))
              .catch(setError)
              .finally(() => setBusy(false));
          }}
        >
          Withdraw
        </button>
      </div>

      {!hasEvidence && !alreadyHeld ? (
        <p className="muted" style={{ fontSize: 13 }}>
          No evidence is attached, so accepting this records it on your authority rather than on a
          source.
        </p>
      ) : null}

      <ErrorNote error={error} />
    </div>
  );
}
