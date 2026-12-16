import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { MissionListItem } from '@robbie-brain/sdk';
import { useClient } from '../session';
import { Empty, ErrorNote, Loading, MissionState, Panel } from '../components/Bits';

export function Missions() {
  const { client, spaceIds } = useClient();
  const [missions, setMissions] = useState<MissionListItem[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [creating, setCreating] = useState(false);

  const load = () => {
    if (spaceIds.length === 0) {
      setMissions([]);
      return;
    }
    client
      .listMissions(spaceIds)
      .then((response) => setMissions(response.items))
      .catch(setError);
  };

  useEffect(load, [client, spaceIds.join(',')]);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Workspace</p>
          <h1>Missions</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            A mission is a unit of continuity: an objective, what would count as finished, and
            everything believed, decided and left open along the way.
          </p>
        </div>
        <button className="btn btn--primary" onClick={() => setCreating((open) => !open)}>
          {creating ? 'Cancel' : 'New mission'}
        </button>
      </div>

      <ErrorNote error={error} />

      {creating ? (
        <NewMission
          spaceId={spaceIds[0] ?? ''}
          onCreated={() => {
            setCreating(false);
            load();
          }}
        />
      ) : null}

      {missions === null ? (
        <Loading rows={4} />
      ) : missions.length === 0 ? (
        <Empty title="No missions yet">
          Create one to start recording what you are trying to do, and what would count as finished.
        </Empty>
      ) : (
        <div className="stack--tight stack">
          {missions.map((mission) => {
            const needsReview = Number(mission.claims_needing_review);
            return (
              <Link
                key={mission.id}
                to={`/missions/${mission.id}`}
                className="panel"
                style={{ display: 'block' }}
              >
                <div className="spread">
                  <h2>{mission.title}</h2>
                  <div className="row">
                    {needsReview > 0 ? (
                      <span className="chip chip--attention">{needsReview} to re-read</span>
                    ) : null}
                    <MissionState state={mission.state} />
                  </div>
                </div>
                <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
                  {mission.objective}
                </p>
                <div className="apparatus">
                  <span>
                    {Number(mission.open_loop_count) === 0
                      ? 'nothing outstanding'
                      : `${mission.open_loop_count} open`}
                  </span>
                  <span>· updated {new Date(mission.updated_at).toLocaleDateString()}</span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}

function NewMission({ spaceId, onCreated }: { spaceId: string; onCreated: () => void }) {
  const { client } = useClient();
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [definitionOfDone, setDefinitionOfDone] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  return (
    <Panel title="New mission">
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError(null);
          client
            .createMission({
              space_id: spaceId,
              title,
              objective,
              ...(definitionOfDone ? { definition_of_done: definitionOfDone } : {}),
            })
            .then(onCreated)
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        <label className="field">
          <span className="field__label">Title</span>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span className="field__label">Objective</span>
          <textarea
            className="textarea"
            value={objective}
            onChange={(event) => setObjective(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span className="field__label">What would count as finished</span>
          <textarea
            className="textarea"
            value={definitionOfDone}
            onChange={(event) => setDefinitionOfDone(event.target.value)}
            placeholder="Without this, “finished” is an opinion and an outcome has nothing to be checked against."
          />
        </label>
        <ErrorNote error={error} />
        <div className="row">
          <button className="btn btn--primary" disabled={busy}>
            {busy ? 'Creating…' : 'Create mission'}
          </button>
        </div>
      </form>
    </Panel>
  );
}
