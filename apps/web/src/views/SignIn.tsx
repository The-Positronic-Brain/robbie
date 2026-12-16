import { useState } from 'react';
import { useSession } from '@robbie-brain/ui';

/**
 * Development sign-in.
 *
 * §7.5 specifies Authorization Code + PKCE against an OIDC provider. That provider is not
 * wired up yet, so this screen takes a token minted by `pnpm dev:token` and says so plainly.
 * The alternative — inventing a browser-facing password endpoint — would mean building an
 * authentication surface we intend to delete, and would look permanent long after it stopped
 * being a stopgap.
 */
export function SignIn() {
  const { signIn, error } = useSession();
  const [token, setToken] = useState('');
  const [organizationId, setOrganizationId] = useState('');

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

        <h1 style={{ marginBottom: 'var(--s2)' }}>Sign in</h1>
        <p className="muted measure" style={{ marginBottom: 'var(--s5)' }}>
          Robbie does not have a login provider yet. Paste a development token and the organization
          you want to work in.
        </p>

        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (token.trim() && organizationId.trim()) void signIn({ token, organizationId });
          }}
        >
          <label className="field">
            <span className="field__label">Access token</span>
            <textarea
              className="textarea"
              style={{ minHeight: 76, fontFamily: 'var(--font-mono)', fontSize: 12 }}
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
              className="input"
              style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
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

          <button className="btn btn--primary" type="submit" style={{ justifyContent: 'center' }}>
            Sign in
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
              margin: 0,
              padding: 'var(--s3)',
              background: 'var(--surface-sunken)',
              borderRadius: 'var(--radius)',
              overflowX: 'auto',
              color: 'var(--ink-muted)',
            }}
          >
            pnpm dev:token alice
          </pre>
        </div>
      </div>
    </div>
  );
}
