import { useEffect, useState } from 'react';
import type { AuditEntry } from '@robbie-brain/sdk';
import { useClient } from '../session';
import { Empty, ErrorNote, Loading, Panel } from '../components/Bits';

/**
 * The audit trail (§2.4, §19.2).
 *
 * Append-only, and shown as a plain ordered record rather than a dashboard: its value is that
 * it is complete and unedited, and any summarising would undercut exactly that.
 */
export function Audit() {
  const { client } = useClient();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    client
      .audit(150)
      .then((response) => setEntries(response.items))
      .catch(setError);
  }, [client]);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Record</p>
          <h1>Audit</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Every action, in order, with who took it. Append-only: entries are never edited or
            removed, and identifiers are recorded rather than content.
          </p>
        </div>
      </div>

      <ErrorNote error={error} />

      {entries === null ? (
        <Loading rows={6} />
      ) : entries.length === 0 ? (
        <Empty title="Nothing recorded yet" />
      ) : (
        <Panel title="Recent activity" count={entries.length}>
          <div className="timeline">
            {entries.map((entry) => (
              <div key={entry.id} className="timeline__entry">
                <span className="mono muted">
                  {new Date(entry.occurred_at).toLocaleTimeString()}
                </span>
                <div>
                  <span className="mono">{entry.action}</span>{' '}
                  <span className="muted">by {entry.actor_type.replace('_', ' ')}</span>
                  <div className="apparatus" style={{ marginTop: 0 }}>
                    <span>{entry.resource_type}</span>
                    {entry.outcome !== 'allowed' ? (
                      <span className="chip chip--attention">{entry.outcome}</span>
                    ) : null}
                    <span>{new Date(entry.occurred_at).toLocaleDateString()}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </>
  );
}
