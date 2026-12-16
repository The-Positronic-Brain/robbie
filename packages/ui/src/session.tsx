import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { RobbieClient, MeResponse } from '@robbie-brain/sdk';
import { sdkVoiceTransport, type VoiceTransport } from './voice';

/**
 * Session state, shared by every interface built on this package.
 *
 * Where credentials live is *not* decided here. The web app keeps a token in sessionStorage
 * and talks to a same-origin proxy; the desktop app keeps the token in its Rust process and
 * never hands it to the WebView at all (spec §17.4). Those are genuinely different security
 * postures, so the storage and transport decision is a `SessionAdapter` supplied by the host
 * app, and only the state machine around it is shared.
 *
 * Authentication itself is still a development stopgap in both, and both say so on screen:
 * §7.5 specifies Authorization Code + PKCE against an OIDC provider that does not exist yet.
 */

export interface SignInInput {
  token: string;
  organizationId: string;
  /** Desktop only: the Brain Server to talk to. Web is always same-origin. */
  serverUrl?: string;
}

export interface ChangeNotification {
  eventType?: string;
}

export interface SessionAdapter {
  /** A client built from persisted credentials, or null when there are none. */
  restore(): Promise<RobbieClient | null>;
  signIn(input: SignInInput): Promise<RobbieClient>;
  signOut(): Promise<void>;
  /**
   * The change stream (§17.2). Optional, and best-effort where present: `GET /v1/changes`
   * with a cursor is authoritative, so a dropped frame costs a refresh, not correctness.
   */
  subscribe?(
    client: RobbieClient,
    spaceIds: readonly string[],
    onChange: (change: ChangeNotification) => void,
  ): () => void;
  /**
   * How recordings travel (§18). Optional, and for the same reason `restore` is an adapter
   * method: the web app holds a token and can send bytes itself, while the desktop's token
   * lives in its Rust process and never enters the WebView, so the bytes go through the
   * bridge instead. Omitted, the SDK transport is used.
   */
  voice?: VoiceTransport;
}

interface SessionValue {
  client: RobbieClient | null;
  me: MeResponse | null;
  /** Spaces the signed-in user can reach in the selected organization. */
  spaceIds: string[];
  status: 'signed-out' | 'loading' | 'ready' | 'error';
  error: string | null;
  signIn: (input: SignInInput) => Promise<void>;
  signOut: () => void;
  /** Subscribe to changes in the current scope. Returns a no-op when unsupported. */
  subscribe: (onChange: (change: ChangeNotification) => void) => () => void;
  voice: VoiceTransport;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({
  adapter,
  children,
}: {
  adapter: SessionAdapter;
  children: ReactNode;
}) {
  const [client, setClient] = useState<RobbieClient | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [status, setStatus] = useState<SessionValue['status']>('loading');
  const [error, setError] = useState<string | null>(null);

  // Restore once on mount. Until it settles the app shows the loading state rather than the
  // sign-in screen, so a stored session never flashes a login form on the way to the desk.
  useEffect(() => {
    let cancelled = false;
    adapter
      .restore()
      .then((restored) => {
        if (cancelled) return;
        setClient(restored);
        if (!restored) setStatus('signed-out');
      })
      .catch(() => {
        if (!cancelled) setStatus('signed-out');
      });
    return () => {
      cancelled = true;
    };
  }, [adapter]);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    setStatus('loading');
    client
      .me()
      .then((response) => {
        if (cancelled) return;
        setMe(response);
        setStatus('ready');
        setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : 'Could not reach the Brain Server.');
        setStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const signIn = useCallback(
    async (input: SignInInput) => {
      setStatus('loading');
      try {
        setClient(await adapter.signIn(input));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Could not sign in.');
        setStatus('error');
      }
    },
    [adapter],
  );

  const signOut = useCallback(() => {
    void adapter.signOut().catch(() => {
      /* nothing to clear */
    });
    setClient(null);
    setMe(null);
    setError(null);
    setStatus('signed-out');
  }, [adapter]);

  const spaceIds = useMemo(() => me?.spaces.map((space) => space.id) ?? [], [me]);
  const spaceKey = spaceIds.join(',');

  const subscribe = useCallback(
    (onChange: (change: ChangeNotification) => void) => {
      if (!client || !adapter.subscribe || spaceIds.length === 0) return () => {};
      return adapter.subscribe(client, spaceIds, onChange);
    },
    [client, adapter, spaceKey],
  );

  const voice = adapter.voice ?? sdkVoiceTransport;

  const value: SessionValue = useMemo(
    () => ({ client, me, spaceIds, status, error, signIn, signOut, subscribe, voice }),
    [client, me, spaceIds, status, error, signIn, signOut, subscribe, voice],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}

/** Narrowed accessor for views that only render once a session exists. */
export function useClient(): { client: RobbieClient; spaceIds: string[] } {
  const { client, spaceIds } = useSession();
  if (!client) throw new Error('No active session');
  return { client, spaceIds };
}

/** The transport recordings travel over — the host app's, or the SDK's by default. */
export function useVoiceTransport(): VoiceTransport {
  return useSession().voice;
}
