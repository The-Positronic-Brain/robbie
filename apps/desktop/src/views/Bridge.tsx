import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { open } from '@tauri-apps/plugin-dialog';
import { Empty, ErrorNote, Loading, useSession } from '@robbie/ui';
import { bridge, type BridgeFacts, type Folder, type Grants } from '../lib/bridge';

/**
 * Authorised folders (spec §17.4).
 *
 * This is the desktop's centre of gravity: the list of places on this computer the Brain
 * Server can see, and exactly what it may do with each of them. Nothing outside this list is
 * reachable by any command in the app.
 *
 * A folder is authorised for reading only. Capture and Git are escalations a person turns on
 * afterwards, on purpose. That ordering is deliberate — a picker that granted everything at
 * once would make the grants decorative.
 */
export function BridgeView() {
  const { me } = useSession();
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [facts, setFacts] = useState<BridgeFacts | null>(null);
  const [error, setError] = useState<unknown>(null);

  const refresh = useCallback(() => {
    bridge.folders().then(setFolders).catch(setError);
  }, []);

  useEffect(() => {
    refresh();
    bridge
      .facts()
      .then(setFacts)
      .catch(() => {
        /* the reach note is explanatory; its absence is not an error state */
      });
  }, [refresh]);

  const authorise = async () => {
    setError(null);
    try {
      const picked = await open({ directory: true, multiple: false, title: 'Authorise a folder' });
      if (typeof picked !== 'string') return;

      const label = picked.split(/[/\\]/).filter(Boolean).pop() ?? picked;
      await bridge.addFolder(picked, label, { read: true, capture: false, git: false });
      refresh();
    } catch (cause) {
      setError(cause);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">This computer</p>
          <h1>Authorised folders</h1>
        </div>
        <button className="btn btn--primary" onClick={() => void authorise()}>
          Authorise a folder…
        </button>
      </div>

      {facts ? (
        <p className="reach measure" style={{ marginBottom: 'var(--s5)' }}>
          Robbie can reach these folders and nothing else on this computer. Inside them it skips{' '}
          <span className="mono">{facts.skipped_directories.join(', ')}</span>, and it captures text
          files up to {Math.round(facts.max_capture_bytes / 1000)} KB.
        </p>
      ) : null}

      {error ? <ErrorNote error={error} /> : null}

      {folders === null ? (
        <Loading rows={3} />
      ) : folders.length === 0 ? (
        <Empty title="No folders are authorised">
          Robbie cannot see any of this computer yet. Authorise a folder to let it read, and
          optionally capture, what is inside.
        </Empty>
      ) : (
        <div className="folders">
          {folders.map((folder) => (
            <FolderCard
              key={folder.id}
              folder={folder}
              spaces={me?.spaces ?? []}
              onChange={refresh}
              onError={setError}
            />
          ))}
        </div>
      )}
    </>
  );
}

function FolderCard({
  folder,
  spaces,
  onChange,
  onError,
}: {
  folder: Folder;
  spaces: { id: string; name: string }[];
  onChange: () => void;
  onError: (error: unknown) => void;
}) {
  const toggle = async (grant: keyof Grants) => {
    const grants: Grants = { ...folder.grants, [grant]: !folder.grants[grant] };
    // Capture without read is a grant that cannot be exercised — the Rust side refuses it —
    // so turning capture on turns read on with it, visibly.
    if (grants.capture) grants.read = true;
    if (!grants.read) grants.capture = false;
    try {
      await bridge.setGrants(folder.id, grants);
      onChange();
    } catch (cause) {
      onError(cause);
    }
  };

  return (
    <section className={`folder${folder.present ? '' : ' folder--absent'}`}>
      <div className="spread" style={{ alignItems: 'flex-start', gap: 'var(--s4)' }}>
        <div className="stack--tight" style={{ minWidth: 0 }}>
          <Link to={`/bridge/${folder.id}`} className="folder__name">
            {folder.label}
          </Link>
          <div className="folder__path">{folder.path}</div>
          {!folder.present ? (
            <p className="error" style={{ margin: 0 }}>
              This folder is no longer where it was authorised. Nothing can be read from it until it
              comes back.
            </p>
          ) : null}
        </div>

        <button
          className="btn btn--small btn--danger"
          onClick={() => {
            void bridge.forgetFolder(folder.id).then(onChange).catch(onError);
          }}
        >
          Withdraw
        </button>
      </div>

      <div className="grants" style={{ marginTop: 'var(--s4)' }}>
        <Grant on={folder.grants.read} label="Read" onClick={() => void toggle('read')} />
        <Grant on={folder.grants.capture} label="Capture" onClick={() => void toggle('capture')} />
        <Grant on={folder.grants.git} label="Git" onClick={() => void toggle('git')} />
      </div>

      {folder.grants.capture ? (
        <label
          className="field"
          style={{ marginTop: 'var(--s4)', maxWidth: 380 }}
          data-testid="folder-space"
        >
          <span className="field__label">Captures land in</span>
          <select
            className="select"
            value={folder.space_id ?? ''}
            onChange={(event) => {
              void bridge
                .setSpace(folder.id, event.target.value || null)
                .then(onChange)
                .catch(onError);
            }}
          >
            {/* §3.5: exactly one space, and no default. An unset value is a real state that
                blocks capture rather than a placeholder that silently picks the first. */}
            <option value="">Choose a space…</option>
            {spaces.map((space) => (
              <option key={space.id} value={space.id}>
                {space.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </section>
  );
}

function Grant({ on, label, onClick }: { on: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`grant${on ? '' : ' grant--off'}`}
      aria-pressed={on}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
