import { NavLink, Route, Routes } from 'react-router-dom';
import {
  Audit,
  ErrorNote,
  Loading,
  Mission,
  Missions,
  Review,
  Search,
  SessionProvider,
  VoiceNotes,
  useReviewCount,
  useSession,
} from '@robbie-brain/ui';
import { desktopSessionAdapter } from './lib/desktop-session';
import { Connect } from './views/Connect';
import { BridgeView } from './views/Bridge';
import { FolderView } from './views/FolderView';

export function App() {
  return (
    <SessionProvider adapter={desktopSessionAdapter}>
      <Shell />
    </SessionProvider>
  );
}

function Shell() {
  const { status, me, error, signOut } = useSession();

  if (status === 'signed-out') return <Connect />;
  if (status === 'error') {
    return (
      <div className="signin">
        <div className="signin__card stack">
          <h1>Could not connect</h1>
          <ErrorNote error={new Error(error ?? 'Unknown error')} />
          <button className="btn" onClick={signOut}>
            Use a different server or token
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <Sidebar />
      <main className="main">
        {status === 'loading' || !me ? (
          <Loading rows={5} />
        ) : (
          <Routes>
            <Route path="/" element={<Missions />} />
            <Route path="/missions/:missionId" element={<Mission />} />
            <Route path="/review" element={<Review />} />
            <Route path="/voice" element={<VoiceNotes />} />
            <Route path="/search" element={<Search />} />
            <Route path="/audit" element={<Audit />} />
            <Route path="/bridge" element={<BridgeView />} />
            <Route path="/bridge/:folderId" element={<FolderView />} />
          </Routes>
        )}
      </main>
    </div>
  );
}

/**
 * The navigation is split in two, and the split is the point.
 *
 * Everything above "This computer" is the brain: state held by the server, reachable from any
 * client. Everything below it is this machine, and is reachable from nowhere else. A person
 * should never have to work out which side of that line a screen is on — on the desktop it is
 * the only distinction that changes what an action means.
 */
function Sidebar() {
  const { me, signOut } = useSession();
  const pending = useReviewCount();

  return (
    <nav className="sidebar" aria-label="Main">
      <div className="sidebar__brand">
        <img src="/logo.svg" alt="" />
        <div>
          <div className="sidebar__wordmark">Robbie</div>
          <div className="sidebar__tagline">Positronic Brain</div>
        </div>
      </div>

      <p className="zone">The brain</p>
      <div className="nav">
        <NavLink to="/" end className={link}>
          Missions
        </NavLink>
        <NavLink to="/review" className={link}>
          <span>Review</span>
          {pending ? <span className="nav__count">{pending}</span> : null}
        </NavLink>
        <NavLink to="/voice" className={link}>
          Voice notes
        </NavLink>
        <NavLink to="/search" className={link}>
          Search
        </NavLink>
        <NavLink to="/audit" className={link}>
          Audit
        </NavLink>
      </div>

      <p className="zone">This computer</p>
      <div className="nav">
        <NavLink to="/bridge" className={link}>
          Folders
        </NavLink>
      </div>

      {me && me.spaces.length > 0 ? (
        <div className="sidebar__scope">
          <p className="eyebrow" style={{ color: 'var(--on-navy-dim)' }}>
            Reading from
          </p>
          <ul className="sidebar__spaces">
            {me.spaces.map((space) => (
              <li key={space.id}>{space.name}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="sidebar__foot">
        <span>{me?.user.display_name}</span>
        <span className="mono">{me?.organizations[0]?.name ?? ''}</span>
        <button
          className="btn btn--small"
          onClick={signOut}
          style={{
            background: 'transparent',
            color: 'inherit',
            borderColor: 'var(--on-navy-edge)',
          }}
        >
          Disconnect
        </button>
      </div>
    </nav>
  );
}

const link = ({ isActive }: { isActive: boolean }) =>
  `nav__link${isActive ? ' nav__link--active' : ''}`;
