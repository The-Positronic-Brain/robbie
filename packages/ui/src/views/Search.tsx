import { useState } from 'react';
import type { SearchResponse } from '@robbie-brain/sdk';
import { useClient } from '../session';
import { Empty, ErrorNote, Panel } from '../components/Bits';

export function Search() {
  const { client, spaceIds } = useClient();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Evidence</p>
          <h1>Search</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Searches only the spaces you can reach, and every result carries the passage it matched.
          </p>
        </div>
      </div>

      <form
        className="row"
        style={{ marginBottom: 'var(--s5)' }}
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError(null);
          client
            // Scope is explicit on every query (§3.6). There is no "everything" option in
            // this UI because there is none in the API.
            .search({ query, space_ids: spaceIds, limit: 20 })
            .then(setResults)
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        <input
          className="input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search captured evidence"
          aria-label="Search captured evidence"
          required
        />
        <button className="btn btn--primary" disabled={busy}>
          {busy ? 'Searching…' : 'Search'}
        </button>
      </form>

      <ErrorNote error={error} />

      {results === null ? null : results.hits.length === 0 ? (
        <Empty title="No matches">
          Nothing in your spaces matches that. Try fewer words, or capture the source first.
        </Empty>
      ) : (
        <Panel title="Results" count={results.hits.length}>
          <div className="stack">
            {results.hits.map((hit) => (
              <article key={hit.evidence_id} className="standing standing--believed">
                <h3>{hit.title ?? 'Untitled'}</h3>
                {hit.citations.slice(0, 2).map((citation) => (
                  <p
                    key={citation.segment_id}
                    className="measure"
                    style={{ marginTop: 'var(--s2)', color: 'var(--ink-muted)' }}
                    // The server renders <b> around matched terms via ts_headline. It is
                    // server-generated markup over the caller's own tenant data, not
                    // user-supplied HTML.
                    dangerouslySetInnerHTML={{ __html: citation.snippet }}
                  />
                ))}
                <div className="apparatus">
                  <span>matched by {hit.matched_by.join(' + ')}</span>
                  <span>· {hit.citations.length} passage(s)</span>
                </div>
              </article>
            ))}
          </div>
          <p className="apparatus" style={{ marginTop: 'var(--s4)' }}>
            {results.total_candidates} candidate passage(s) · {results.took_ms} ms
          </p>
        </Panel>
      )}
    </>
  );
}
