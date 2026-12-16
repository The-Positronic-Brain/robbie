import { listen } from '@tauri-apps/api/event';
import { RobbieClient } from '@robbie-brain/sdk';
import type { ChangeNotification, SessionAdapter, SignInInput } from '@robbie-brain/ui';
import { bridge } from './bridge';
import { desktopVoiceTransport } from './desktop-voice';

/**
 * The desktop's session adapter.
 *
 * The token is never here. It is held by the Tauri process, which attaches it on the way out;
 * this file supplies `RobbieClient` with a `fetchImpl` that forwards method, path and body
 * across the IPC boundary and hands back the response. The SDK is otherwise untouched, so the
 * desktop and the web run the same client against the same contracts.
 *
 * The web app has no equivalent option — a browser tab must hold the credential it sends — so
 * this is the one place where the desktop is meaningfully safer than the browser, and it is
 * worth the indirection.
 */

/** `RobbieClient` builds absolute URLs; only the path and query survive the crossing. */
function pathOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

const bridgeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = typeof init?.body === 'string' ? init.body : null;

  const response = await bridge
    .request(init?.method ?? 'GET', pathOf(url), body)
    .catch((cause: unknown) => {
      // An IPC refusal is a real failure, not an HTTP status. Shaping it as one keeps the
      // SDK's error path — Problem Details in, RobbieError out — working unchanged.
      throw new Error(typeof cause === 'string' ? cause : 'The bridge refused that request.');
    });

  return new Response(response.body, {
    status: response.status,
    headers: { 'content-type': 'application/json' },
  });
};

function clientFor(baseUrl: string, organizationId: string): RobbieClient {
  return new RobbieClient({
    // Only the origin is used, to turn paths into absolute URLs. The request itself is made
    // by the Rust side against the server it holds credentials for.
    baseUrl,
    organizationId,
    fetchImpl: bridgeFetch,
  });
}

export const desktopSessionAdapter: SessionAdapter = {
  // Recordings do not go through the SDK here: the credential is in Rust, so the bytes are too.
  voice: desktopVoiceTransport,

  async restore() {
    const status = await bridge.sessionStatus();
    return status.connected && status.base_url && status.organization_id
      ? clientFor(status.base_url, status.organization_id)
      : null;
  },

  async signIn(input: SignInInput) {
    const serverUrl = (input.serverUrl ?? '').trim().replace(/\/+$/, '');
    if (!serverUrl) throw new Error('Enter the address of your Brain Server.');

    // Rust verifies the credentials against GET /v1/me before storing them, so a failure here
    // is a real rejection rather than a token written to disk that will fail later.
    const status = await bridge.signIn(serverUrl, input.token, input.organizationId);
    if (!status.connected || !status.base_url || !status.organization_id) {
      throw new Error('The Brain Server did not accept that token.');
    }
    return clientFor(status.base_url, status.organization_id);
  },

  async signOut() {
    await bridge.signOut();
  },

  subscribe(_client, spaceIds, onChange) {
    // The change stream authenticates through the query string (§17.2), which would mean
    // handing the token to the WebView. So Rust holds the socket and re-emits frames as Tauri
    // events; delivery stays best-effort either way.
    void bridge.realtimeStart([...spaceIds]);
    const stopping = listen<ChangeNotification & { type?: string }>('brain://change', (event) => {
      if (event.payload.type === 'change') onChange(event.payload);
    });

    return () => {
      void stopping.then((unlisten) => unlisten());
      void bridge.realtimeStop();
    };
  },
};
