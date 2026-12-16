import { useState } from 'react';
import { useSession } from '@robbie-brain/ui';

/**
 * Connecting this computer to a Brain Server.
 *
 * Unlike the web app, the desktop has to ask *which* server: it is not served by one, and
 * §21 expects a personal server that may be on this machine, on a home network, or on a VPS.
 *
 * Authentication is the same development stopgap as everywhere else and says so. §7.5
 * specifies Authorization Code + PKCE against an OIDC provider that is not wired up yet, and
 * inventing a password endpoint to fill the gap would mean building an authentication surface
 * we intend to delete.
 */
export function Connect() {
  const { signIn, error, status } = useSession();
  const [serverUrl, setServerUrl] = useState('http://127.0.0.1:8080');
  const [token, setToken] = useState('');
  const [organizationId, setOrganizationId] = useState('');

  const busy = status === 'loading';

  return (
    <div className="signin">
      <div className="signin__card">
        {/*
          Two lockups, one per scheme. The wordmark and the cognitive loop are drawn in
          Positronic Navy, and the dark card *is* navy — an <img> cannot be recoloured from
          CSS, so the swap happens here. <picture> resolves it before the request, so only one
          file is ever fetched.
        */}
        <picture>
          <source srcSet="/horizontal_logo_inverse.svg" media="(prefers-color-scheme: dark)" />
          <img className="signin__logo" src="/horizontal_logo.svg" alt="The Positronic Brain" />
        </picture>

        <h1 style={{ marginBottom: 'var(--s2)' }}>Connect this computer</h1>
        <p className="muted measure" style={{ marginBottom: 'var(--s5)' }}>
          Robbie does not have a login provider yet. Point this app at your Brain Server and paste a
          development token.
        </p>

        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (serverUrl.trim() && token.trim() && organizationId.trim()) {
              void signIn({ token, organizationId, serverUrl });
            }
          }}
        >
          <label className="field">
            <span className="field__label">Brain Server</span>
            <input
              className="input mono"
              style={{ fontSize: 12 }}
              value={serverUrl}
              onChange={(event) => setServerUrl(event.target.value)}
              placeholder="http://127.0.0.1:8080"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>

          <label className="field">
            <span className="field__label">Access token</span>
            <textarea
              className="textarea mono"
              style={{ minHeight: 76, fontSize: 12 }}
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="eyJhbGciOiJIUzI1NiJ9…"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>

          <label className="field">
            <span className="field__label">Organization</span>
            <input
              className="input mono"
              style={{ fontSize: 12 }}
              value={organizationId}
              onChange={(event) => setOrganizationId(event.target.value)}
              placeholder="01930000-0000-7000-8000-0000000000a0"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>

          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : null}

          <button
            className="btn btn--primary"
            type="submit"
            disabled={busy}
            style={{ justifyContent: 'center' }}
          >
            {busy ? 'Checking…' : 'Connect'}
          </button>
        </form>

        <div
          style={{
            marginTop: 'var(--s5)',
            paddingTop: 'var(--s4)',
            borderTop: '1px solid var(--line)',
          }}
        >
          <p className="eyebrow" style={{ marginBottom: 'var(--s2)' }}>
            Getting a token
          </p>
          <pre
            className="mono"
            style={{
              margin: '0 0 var(--s4)',
              padding: 'var(--s3)',
              background: 'var(--surface-sunken)',
              borderRadius: 'var(--radius)',
              overflowX: 'auto',
              color: 'var(--ink-muted)',
            }}
          >
            pnpm dev:token alice
          </pre>
          {/* Worth stating plainly: it is the one security property this app has that the
              browser cannot have, and a person deciding where to keep credentials should know
              it. */}
          <p className="muted" style={{ fontSize: 12 }}>
            The token is checked before it is stored, kept in this app&rsquo;s config directory with
            owner-only permissions, and never handed to the interface — requests are made by the app
            itself.
          </p>
        </div>
      </div>
    </div>
  );
}
