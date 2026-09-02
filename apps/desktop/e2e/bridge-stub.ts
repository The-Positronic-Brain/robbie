/**
 * A stand-in for the Tauri IPC boundary.
 *
 * The Rust side has its own tests (`cargo test`) covering containment, grants, scanning and
 * URL handling. What those cannot cover is the interface: whether a changed file actually
 * reads as changed, whether a folder with no capture grant offers no way to capture, whether
 * the disclosure bar names where the bytes are going.
 *
 * So these tests run the real production bundle in a browser with the IPC boundary replaced.
 * Everything above `invoke` is the shipped code; everything below it is this file.
 */

export const ME = {
  user: { id: 'u1', display_name: 'Alice Meridian', email: 'alice@example.test' },
  organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }],
  spaces: [
    { id: 'space-1', name: 'Engineering', organization_id: 'org-1' },
    { id: 'space-2', name: 'Research', organization_id: 'org-1' },
  ],
  device_id: 'device-1',
};

/**
 * Two voice notes: one transcribed with two voices, one still waiting.
 *
 * Both states matter. A note is durable and playable the moment its upload finishes, and the
 * transcript follows — or never arrives, on an installation with no transcription provider
 * (ADR 0018). The interface must render the wait rather than hide the note.
 */
export const VOICE_NOTES = [
  {
    id: 'ev-voice-1',
    space_id: 'space-1',
    title: 'Plating hypothesis',
    media_type: 'audio/webm',
    byte_size: 48_000,
    ingest_state: 'segmented',
    ingest_error: null,
    duration_ms: 9000,
    language: 'en',
    speaker_count: 2,
    transcript_confidence: 0.91,
    transcript_edited_at: null,
    diarization_unavailable: false,
    created_at: '2026-08-27T18:04:00Z',
    occurred_at: '2026-08-27T18:03:51Z',
    sensitivity: 'internal',
  },
  {
    id: 'ev-voice-2',
    space_id: 'space-1',
    title: 'Quick reminder',
    media_type: 'audio/webm',
    byte_size: 6000,
    ingest_state: 'parsed',
    ingest_error: null,
    duration_ms: 2000,
    language: null,
    speaker_count: null,
    transcript_confidence: null,
    transcript_edited_at: null,
    diarization_unavailable: false,
    created_at: '2026-08-27T19:00:00Z',
    occurred_at: null,
    sensitivity: 'internal',
  },
];

export const VOICE_DETAIL = {
  ...VOICE_NOTES[0],
  transcript: [
    {
      id: 'seg-1',
      ordinal: 0,
      content: 'The anode edge is where the plating starts.',
      start_ms: 0,
      end_ms: 3200,
      speaker: 'speaker_1',
      original_content: null,
      original_speaker: null,
      edited_at: null,
    },
    {
      // Corrected by a person, so the interface has something to mark and something to offer
      // to restore. `original_content` is what the model produced (§3.9).
      id: 'seg-2',
      ordinal: 1,
      content: 'Agreed, and it tracks with the capacity drop.',
      start_ms: 3600,
      end_ms: 9000,
      speaker: 'speaker_2',
      original_content: 'Agreed, and it tracks with the capacity drip.',
      original_speaker: 'speaker_2',
      edited_at: '2026-08-27T18:20:00Z',
    },
  ],
};

export const FOLDERS = [
  {
    id: 'folder-notes',
    label: 'field-notes',
    path: '/home/alice/field-notes',
    grants: { read: true, capture: true, git: false },
    added_at: '2026-08-01T09:00:00Z',
    space_id: 'space-1',
    present: true,
  },
  {
    id: 'folder-archive',
    label: 'archive',
    path: '/home/alice/archive',
    grants: { read: true, capture: false, git: false },
    added_at: '2026-08-02T09:00:00Z',
    space_id: null,
    present: true,
  },
  {
    id: 'folder-repo',
    label: 'cell-model',
    path: '/home/alice/src/cell-model',
    grants: { read: true, capture: true, git: true },
    added_at: '2026-08-03T09:00:00Z',
    space_id: 'space-2',
    present: true,
  },
  {
    id: 'folder-external',
    label: 'external-drive',
    path: '/media/alice/external-drive',
    grants: { read: true, capture: true, git: false },
    added_at: '2026-07-14T09:00:00Z',
    space_id: 'space-2',
    present: false,
  },
];

/** One file in each of the four standings, so the rail vocabulary is exercised end to end. */
export const CHANGESET = {
  scanned_at: '2026-08-28T07:15:00Z',
  skipped: { 'too large': 2, 'not text': 1 },
  entries: [
    {
      path: 'interviews/2026-08-14-lundqvist.md',
      size: 18_400,
      modified: '2026-08-27T18:04:00Z',
      sha256: 'c81e728d9d4c2f636f067f89cc14862c9b5f2a01d7e4b8c30a1f6d5e2b9c7a83',
      text: true,
      standing: 'changed',
      evidence_id: 'ev-1',
      captured_at: '2026-08-20T10:00:00Z',
      blocked: null,
    },
    {
      path: 'inbox/thermal-runaway.md',
      size: 3_120,
      modified: '2026-08-28T06:40:00Z',
      sha256: 'eccbc87e4b5ce2fe28308fd9f2a7baf3a1d4e6c8b0927f3e5a6d1c4b8e2f7a90',
      text: true,
      standing: 'new',
      evidence_id: null,
      captured_at: null,
      blocked: null,
    },
    {
      path: 'reference/battery-chemistry.md',
      size: 41_900,
      modified: '2026-08-11T12:00:00Z',
      sha256: 'a87ff679a2f3e71d9181a67b7542122c4f2e8d6b1a9c3e5f7d0b2a4c6e8f0a12',
      text: true,
      standing: 'captured',
      evidence_id: 'ev-2',
      captured_at: '2026-08-11T12:30:00Z',
      blocked: null,
    },
    {
      path: 'inbox/scratch.md',
      size: 900,
      modified: null,
      sha256: '',
      text: false,
      standing: 'gone',
      evidence_id: 'ev-3',
      captured_at: '2026-08-05T08:00:00Z',
      blocked: 'No longer on disk. The evidence it produced is unaffected.',
    },
    {
      path: 'assets/spectrogram.png',
      size: 240_000,
      modified: '2026-08-19T15:00:00Z',
      sha256: 'd41d8cd98f00b204e9800998ecf8427e6a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d',
      text: false,
      standing: 'new',
      evidence_id: null,
      captured_at: null,
      blocked: 'Not a text file. Only text capture is implemented (§11.1).',
    },
  ],
};

const MISSIONS = {
  items: [
    {
      id: 'mission-1',
      space_id: 'space-1',
      title: 'Cell degradation review',
      objective: 'Establish why pack capacity falls off after 400 cycles.',
      state: 'active',
      priority: 1,
      due_at: null,
      updated_at: '2026-08-27T19:00:00Z',
      open_loop_count: '2',
      claims_needing_review: '1',
    },
  ],
};

const REVIEW_QUEUE = {
  items: [
    {
      id: 'claim-1',
      space_id: 'space-1',
      mission_id: 'mission-1',
      statement: 'Capacity fade above 400 cycles is dominated by lithium plating at the anode.',
      claim_type: 'causal',
      review_state: 'accepted',
      confidence: 0.72,
      source_type: 'model',
      model_id: 'local/qwen3-32b',
      needs_review_reason: 'A premise beneath this was corrected.',
      needs_review_since: '2026-08-27T18:10:00Z',
      created_at: '2026-08-20T10:05:00Z',
      support_count: '3',
    },
    {
      id: 'claim-2',
      space_id: 'space-1',
      mission_id: 'mission-1',
      statement: 'Charging above 0.8C at low temperature accelerates the effect.',
      claim_type: 'causal',
      review_state: 'proposed',
      confidence: 0.44,
      source_type: 'model',
      model_id: 'local/qwen3-32b',
      needs_review_reason: null,
      needs_review_since: null,
      created_at: '2026-08-27T18:12:00Z',
      support_count: '1',
    },
  ],
};

/**
 * Installed with `page.addInitScript`, so it is in place before the bundle boots. Serialised
 * into the page, which is why the fixtures above are inlined into the returned function
 * rather than referenced across the boundary.
 */
export function stubScript(fixtures: { folders: typeof FOLDERS; changeset: typeof CHANGESET }) {
  return `
    (() => {
      const folders = ${JSON.stringify(fixtures.folders)};
      const changeset = ${JSON.stringify(fixtures.changeset)};
      const calls = [];
      window.__BRIDGE_CALLS__ = calls;

      const routes = {
        '/v1/me': ${JSON.stringify(ME)},
        '/v1/missions': ${JSON.stringify(MISSIONS)},
        '/v1/claims/review-queue': ${JSON.stringify(REVIEW_QUEUE)},
        '/v1/audit': { items: [] },
        '/v1/evidence/audio': ${JSON.stringify({ items: VOICE_NOTES, next_cursor: null })},
        '/v1/evidence/ev-voice-1/audio': ${JSON.stringify(VOICE_DETAIL)},
      };

      const handlers = {
        session_status: () => ({
          connected: true,
          base_url: 'http://127.0.0.1:8080',
          organization_id: 'org-1',
        }),
        session_sign_out: () => ({ connected: false, base_url: null, organization_id: null }),
        bridge_facts: () => ({
          max_capture_bytes: 1000000,
          skipped_directories: ['.git', 'node_modules', 'target', 'dist', 'build', '.venv'],
          device_id: '01930000-0000-7000-8000-0000000000ad',
        }),
        brain_request: (args) => {
          // Writes first: the read table is matched by prefix, and a correction's path shares
          // its prefix with the note it corrects.
          if (args.method === 'PATCH' && args.path.endsWith('/transcript')) {
            const sent = JSON.parse(args.body);
            return {
              status: 200,
              body: JSON.stringify({
                evidence_id: 'ev-voice-1',
                command_id: '01930000-0000-7000-8000-00000000c0de',
                status: 'accepted',
                corrected: sent.segments.length,
                reverted: 0,
              }),
            };
          }
          if (args.method === 'POST' && args.path === '/v1/claims/proposals') {
            return {
              status: 201,
              body: JSON.stringify({
                claim_id: '01930000-0000-7000-8000-00000000c1a1',
                status: 'accepted',
                review_state: 'proposed',
                support_count: 1,
              }),
            };
          }
          const key = Object.keys(routes).find((route) => args.path.startsWith(route));
          return key
            ? { status: 200, body: JSON.stringify(routes[key]) }
            : { status: 404, body: JSON.stringify({ title: 'Not Found', status: 404 }) };
        },
        // A recording's bytes, base64. The desktop cannot hand an audio element a URL: its
        // credential is in the Rust process, and an audio src attribute cannot carry one. So
        // the bytes cross IPC and the interface builds an object URL on this side.
        brain_fetch_audio: () => 'AAAA',
        brain_upload_chunk: () => ({
          status: 200,
          body: JSON.stringify({
            upload_id: 'up-1',
            space_id: 'space-1',
            status: 'completed',
            byte_size: 4,
            received_bytes: 4,
            max_chunk_bytes: 1048576,
            expires_at: '2026-08-28T00:00:00Z',
            evidence_id: 'ev-voice-3',
          }),
        }),
        realtime_start: () => null,
        realtime_stop: () => null,
        vault_list: () => folders,
        vault_scan: () => changeset,
        vault_git: () => ({
          repository: true,
          branch: 'main',
          head: 'a1b2c3d',
          status: [{ code: 'M', path: 'interviews/2026-08-14-lundqvist.md' }],
          log: [
            {
              sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
              author: 'Alice Meridian',
              at: '2026-08-27T18:00:00Z',
              subject: 'Add plating notes from the Lundqvist interview',
            },
          ],
        }),
        vault_preview: () => 'Cycle 412. Capacity 81.3%.\\nPlating suspected at the anode edge.',
        vault_capture: (args) =>
          args.paths.map((path) => {
            const known = changeset.entries.find((entry) => entry.path === path);
            const replayed = known && known.standing === 'captured';
            return {
              path,
              ok: true,
              evidence_id: known?.evidence_id ?? 'ev-new',
              status: replayed ? 'replayed' : 'accepted',
              error: null,
            };
          }),
        vault_open: () => null,
        vault_set_grants: (args) => ({ ...folders[0], grants: args.grants }),
        vault_set_space: () => folders[0],
        vault_forget: () => null,
        vault_authorize: () => folders[0],
        'plugin:event|listen': () => 1,
        'plugin:event|unlisten': () => null,
      };

      window.__TAURI_INTERNALS__ = {
        transformCallback: (callback) => {
          const id = Math.floor(Math.random() * 1e9);
          window['_' + id] = callback;
          return id;
        },
        invoke: (command, args) => {
          calls.push({ command, args });
          const handler = handlers[command];
          if (!handler) return Promise.reject('No stub for ' + command);
          return Promise.resolve(handler(args ?? {}));
        },
      };
    })();
  `;
}
