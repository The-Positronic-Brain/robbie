import type { ReactNode } from 'react';

export function Panel({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <header className="panel__head">
        <h2>
          {title}
          {count !== undefined ? (
            <span className="mono muted" style={{ marginLeft: 8, fontWeight: 400 }}>
              {count}
            </span>
          ) : null}
        </h2>
        {action}
      </header>
      {children}
    </section>
  );
}

/** An empty state is an invitation to act, so it always says what to do next. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children ? (
        <p className="measure" style={{ margin: '0 auto' }}>
          {children}
        </p>
      ) : null}
    </div>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  // Problem Details carry an actionable `detail`; it is shown verbatim rather than replaced
  // with a generic apology.
  const message = error instanceof Error ? error.message : String(error);
  return (
    <p className="error" role="alert">
      {message}
    </p>
  );
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="stack--tight stack" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton" style={{ width: `${90 - i * 14}%` }} />
      ))}
    </div>
  );
}

export function MissionState({ state }: { state: string }) {
  const tone =
    state === 'active' ? 'chip--active' : state === 'blocked' ? 'chip--attention' : 'chip--quiet';
  return <span className={`chip ${tone}`}>{state}</span>;
}

/**
 * A revision, shown in mono because it is an identifier a person copies into an agent, not a
 * quantity they compare. §13.3 — passing it back as `known_revision` is what turns re-reading
 * a mission into resuming it.
 */
export function Revision({ value }: { value: number }) {
  return (
    <span
      className="chip chip--quiet"
      title="Pass this to an agent as known_revision to send only what changed"
    >
      rev {value}
    </span>
  );
}
