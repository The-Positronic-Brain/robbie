import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Empty, ErrorNote, Loading, useSession } from '@robbie-brain/ui';
import {
  bridge,
  formatSize,
  type CaptureOutcome,
  type Changeset,
  type FileEntry,
  type Folder,
  type GitSummary,
} from '../lib/bridge';
import { FILE_STANDING_HELP, FILE_STANDING_LABEL, railClass } from '../lib/file-standing';

/**
 * One authorised folder: what is in it, what the brain already holds, and what would be sent.
 *
 * The order of operations here is the feature (§17.4): scanning computes digests and metadata
 * locally and sends nothing. Only when a person selects entries and presses the disclosure bar
 * does any content leave this machine — and even then it is read and sent by the Tauri
 * process, never routed through this interface.
 */
export function FolderView() {
  const { folderId = '' } = useParams();
  const { me } = useSession();

  const [folder, setFolder] = useState<Folder | null>(null);
  const [changeset, setChangeset] = useState<Changeset | null>(null);
  const [git, setGit] = useState<GitSummary | null>(null);
  const [server, setServer] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [outcomes, setOutcomes] = useState<CaptureOutcome[] | null>(null);
  const [preview, setPreview] = useState<{ path: string; text: string } | null>(null);
  const [scanning, setScanning] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  /**
   * `clearReport` is false for the rescan that follows a capture: that scan exists to show the
   * new standings, and clearing the report would erase what just happened before it could be
   * read.
   */
  const rescan = useCallback(
    (clearReport = true) => {
      setScanning(true);
      setError(null);
      bridge
        .scan(folderId)
        .then((result) => {
          setChangeset(result);
          // Selections are dropped on every scan. Carrying them across would let a person
          // capture a file whose contents changed between the list they read and the button
          // they pressed.
          setSelected(new Set());
          if (clearReport) setOutcomes(null);
        })
        .catch(setError)
        .finally(() => setScanning(false));
    },
    [folderId],
  );

  useEffect(() => {
    bridge
      .folders()
      .then((all) => {
        const found = all.find((entry) => entry.id === folderId) ?? null;
        setFolder(found);
        if (found?.grants.git)
          bridge
            .git(folderId)
            .then(setGit)
            .catch(() => setGit(null));
      })
      .catch(setError);
    bridge
      .sessionStatus()
      .then((status) => setServer(status.base_url))
      .catch(() => {});
    rescan();
  }, [folderId, rescan]);

  const capturable = useMemo(
    () =>
      (changeset?.entries ?? []).filter(
        (entry) => entry.blocked === null && entry.standing !== 'gone',
      ),
    [changeset],
  );

  const canCapture = Boolean(folder?.grants.capture && folder?.space_id);
  const spaceName = me?.spaces.find((space) => space.id === folder?.space_id)?.name;
  const selectedEntries = capturable.filter((entry) => selected.has(entry.path));
  const selectedBytes = selectedEntries.reduce((total, entry) => total + entry.size, 0);

  const capture = () => {
    setCapturing(true);
    setError(null);
    bridge
      .capture(folderId, [...selected])
      .then((results) => {
        setOutcomes(results);
        rescan(false);
      })
      .catch(setError)
      .finally(() => setCapturing(false));
  };

  if (!folder) return error ? <ErrorNote error={error} /> : <Loading rows={4} />;

  return (
    <>
      <div className="page-head">
        <div style={{ minWidth: 0 }}>
          <p className="eyebrow">
            <Link to="/bridge">Authorised folders</Link>
          </p>
          <h1>{folder.label}</h1>
          <div className="folder__path">{folder.path}</div>
        </div>
        <button className="btn" onClick={() => rescan()} disabled={scanning}>
          {scanning ? 'Scanning…' : 'Rescan'}
        </button>
      </div>

      {error ? <ErrorNote error={error} /> : null}

      {folder.grants.git && git ? <GitPanel summary={git} /> : null}

      {outcomes ? <Outcomes outcomes={outcomes} /> : null}

      {changeset === null ? (
        <Loading rows={5} />
      ) : changeset.entries.length === 0 ? (
        <Empty title="Nothing to show">
          This folder has no readable files, or everything in it is filtered out.
        </Empty>
      ) : (
        <>
          <Ledger
            entries={changeset.entries}
            selected={selected}
            selectable={canCapture}
            onToggle={(path) => {
              setSelected((current) => {
                const next = new Set(current);
                if (!next.delete(path)) next.add(path);
                return next;
              });
            }}
            onPreview={(path) => {
              bridge
                .preview(folderId, path)
                .then((text) => setPreview({ path, text }))
                .catch(setError);
            }}
            onOpen={(path) => void bridge.open(folderId, path).catch(setError)}
          />

          <ScanFooter changeset={changeset} />
        </>
      )}

      {preview ? (
        <section className="panel" style={{ marginTop: 'var(--s5)' }}>
          <div className="panel__head spread">
            <span className="mono">{preview.path}</span>
            <button className="btn btn--small" onClick={() => setPreview(null)}>
              Close
            </button>
          </div>
          <pre className="preview">{preview.text}</pre>
        </section>
      ) : null}

      {selected.size > 0 ? (
        <div className="disclose">
          <div>
            <div className="disclose__what">
              Send {selected.size} file{selected.size === 1 ? '' : 's'} ·{' '}
              {formatSize(selectedBytes)}
            </div>
            {/* Naming the destination at the moment of disclosure. "Capture 3 files" does not
                say where they go, and this is the last screen before they go there. */}
            <div className="disclose__where">
              to {spaceName ?? 'no space chosen'} on {server ?? 'the Brain Server'}
            </div>
          </div>
          <div className="row">
            <button className="btn btn--small" onClick={() => setSelected(new Set())}>
              Clear
            </button>
            <button className="btn btn--primary" onClick={capture} disabled={capturing}>
              {capturing ? 'Sending…' : 'Capture'}
            </button>
          </div>
        </div>
      ) : null}

      {!folder.grants.capture ? (
        <p className="muted" style={{ marginTop: 'var(--s5)' }}>
          This folder is authorised for reading only. Turn on Capture in{' '}
          <Link to="/bridge">Authorised folders</Link> to send files to the Brain Server.
        </p>
      ) : !folder.space_id ? (
        <p className="muted" style={{ marginTop: 'var(--s5)' }}>
          Choose a space for this folder in <Link to="/bridge">Authorised folders</Link> before
          capturing. There is no default space (§3.5).
        </p>
      ) : null}
    </>
  );
}

function Ledger({
  entries,
  selected,
  selectable,
  onToggle,
  onPreview,
  onOpen,
}: {
  entries: FileEntry[];
  selected: Set<string>;
  selectable: boolean;
  onToggle: (path: string) => void;
  onPreview: (path: string) => void;
  onOpen: (path: string) => void;
}) {
  return (
    <div className="ledger">
      <div className="ledger__head">
        <span aria-hidden="true" />
        <span>File</span>
        <span style={{ textAlign: 'right' }}>Size</span>
        <span>Digest</span>
        <span>Standing</span>
        <span aria-hidden="true" />
      </div>

      {entries.map((entry) => {
        const usable = selectable && entry.blocked === null && entry.standing !== 'gone';
        return (
          <div
            key={entry.path}
            className={`ledger__row ${railClass(entry.standing)}${
              entry.blocked ? ' ledger__row--blocked' : ''
            }${selected.has(entry.path) ? ' ledger__row--selected' : ''}`}
          >
            <input
              type="checkbox"
              checked={selected.has(entry.path)}
              disabled={!usable}
              onChange={() => onToggle(entry.path)}
              aria-label={`Select ${entry.path}`}
            />

            <div className="ledger__path">{entry.path}</div>

            <div className="ledger__meta">{entry.size > 0 ? formatSize(entry.size) : '—'}</div>

            {/* The digest the app computed locally, and the thing it will send as provenance.
                Twelve characters is enough to compare two rows by eye. */}
            <div className="digest" title={entry.sha256 || undefined}>
              {entry.sha256 ? entry.sha256.slice(0, 12) : '—'}
            </div>

            <div className="ledger__standing" title={FILE_STANDING_HELP[entry.standing]}>
              {FILE_STANDING_LABEL[entry.standing]}
            </div>

            <div className="ledger__actions">
              {entry.standing !== 'gone' ? (
                <>
                  <button className="btn btn--small" onClick={() => onPreview(entry.path)}>
                    Preview
                  </button>
                  <button className="btn btn--small" onClick={() => onOpen(entry.path)}>
                    Open
                  </button>
                </>
              ) : null}
            </div>

            {entry.blocked ? <div className="ledger__note">{entry.blocked}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function ScanFooter({ changeset }: { changeset: Changeset }) {
  const skipped = Object.entries(changeset.skipped);
  return (
    <p className="muted" style={{ marginTop: 'var(--s3)', fontSize: 12 }}>
      Scanned <span className="mono">{changeset.scanned_at}</span>. Digests computed on this
      computer; nothing has been sent.
      {skipped.length > 0
        ? ` Not offered: ${skipped.map(([reason, count]) => `${count} ${reason}`).join(', ')}.`
        : ''}
    </p>
  );
}

function Outcomes({ outcomes }: { outcomes: CaptureOutcome[] }) {
  const failed = outcomes.filter((outcome) => !outcome.ok);
  const replayed = outcomes.filter((outcome) => outcome.status === 'replayed');

  return (
    <section className="panel" style={{ marginBottom: 'var(--s5)' }}>
      <div className="panel__head">Last capture</div>
      <p style={{ margin: '0 0 var(--s3)' }}>
        {outcomes.length - failed.length} of {outcomes.length} sent.
        {/* §10.4: a replay is not a duplicate, and saying so stops a person capturing twice
            "to be sure". */}
        {replayed.length > 0
          ? ` ${replayed.length} had already been captured and were not duplicated.`
          : ''}
      </p>
      {failed.length > 0 ? (
        <ul className="stack--tight" style={{ margin: 0, paddingLeft: 'var(--s5)' }}>
          {failed.map((outcome, position) => (
            <li key={`${outcome.path}-${position}`} style={{ fontSize: 13 }}>
              <span className="mono">{outcome.path || 'a selected file'}</span> — {outcome.error}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function GitPanel({ summary }: { summary: GitSummary }) {
  if (!summary.repository) {
    return (
      <p className="muted" style={{ marginBottom: 'var(--s5)' }}>
        Git is authorised for this folder, but it is not a repository.
      </p>
    );
  }

  return (
    <section className="panel" style={{ marginBottom: 'var(--s5)' }}>
      <div className="panel__head">Repository</div>
      <div className="git" style={{ marginBottom: 'var(--s4)' }}>
        {summary.branch ? <span className="git__branch">{summary.branch}</span> : null}
        {summary.head ? <span className="git__sha">{summary.head}</span> : null}
        <span className="muted">
          {summary.status.length === 0
            ? 'working tree clean'
            : `${summary.status.length} uncommitted change${summary.status.length === 1 ? '' : 's'}`}
        </span>
      </div>

      {summary.log.length > 0 ? (
        <ul className="git__log">
          {summary.log.slice(0, 8).map((commit) => (
            <li key={commit.sha} className="git__commit">
              <span className="git__sha">{commit.sha.slice(0, 8)}</span>
              <span>{commit.subject}</span>
              <span className="muted" style={{ fontSize: 11 }}>
                {commit.author}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
