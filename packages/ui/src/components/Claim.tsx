import { STANDING_HELP, STANDING_LABEL, standingOf, type StandingInput } from '../standing';

/**
 * A claim, rendered as statement + apparatus.
 *
 * The wide column is what the claim says; the narrow line beneath is where it came from and
 * what is outstanding against it. Standing is carried by the rail rather than a badge, so it
 * is legible at a glance down a column of twenty claims without reading a single label.
 */
export function Claim({
  claim,
  justFlagged,
  children,
}: {
  claim: StandingInput & {
    id: string;
    statement: string;
    confidence?: number | null;
    source_type?: string;
    model_id?: string | null;
    support_count?: string;
  };
  /** Set briefly after a cascade flags this claim, to animate its rail. */
  justFlagged?: boolean;
  children?: React.ReactNode;
}) {
  const standing = standingOf(claim);

  return (
    <article
      className={`standing standing--${standing}${justFlagged ? ' standing--just-flagged' : ''}`}
    >
      <p className="statement measure">{claim.statement}</p>

      {claim.needs_review_reason ? (
        // Never hidden and never abbreviated: this sentence is the entire reason the claim is
        // in front of the reader.
        <p className="review-note">{claim.needs_review_reason}</p>
      ) : null}

      <div className="apparatus">
        <span title={STANDING_HELP[standing]}>{STANDING_LABEL[standing]}</span>
        {/*
          Who acted is never hidden or simplified (§0.5). Three cases, kept distinct because
          they carry different weight: a model proposing on its own authority, a person
          submitting something a model drafted, and a person asserting it themselves. A UI
          that collapsed the middle case into either neighbour would misattribute it.
        */}
        {claim.source_type === 'model' ? (
          <span>· proposed by {claim.model_id ?? 'a model'}</span>
        ) : claim.model_id ? (
          <span>· drafted by {claim.model_id}, submitted by a person</span>
        ) : claim.source_type === 'user' ? (
          <span>· asserted by a person</span>
        ) : null}
        {typeof claim.confidence === 'number' ? (
          <span>· confidence {claim.confidence.toFixed(2)}</span>
        ) : null}
        {claim.support_count !== undefined ? (
          <span>
            ·{' '}
            {Number(claim.support_count) === 0
              ? 'no evidence attached'
              : `${claim.support_count} piece(s) of evidence`}
          </span>
        ) : null}
        <span className="mono" style={{ color: 'var(--ink-faint)' }}>
          {claim.id.slice(0, 8)}
        </span>
      </div>

      {children ? <div style={{ marginTop: 'var(--s3)' }}>{children}</div> : null}
    </article>
  );
}
