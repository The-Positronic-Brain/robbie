import { NavLink, Route, Routes } from 'react-router-dom';
import {
  Attention,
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
  useUnreadCount,
} from '@robbie-brain/ui';
import { webSessionAdapter } from './lib/web-session';
import { SignIn } from './views/SignIn';

export function App() {
  return (
    <SessionProvider adapter={webSessionAdapter}>
      <Shell />
    </SessionProvider>
  );
}

function Shell() {
  const { status, me, error, signOut } = useSession();

  if (status === 'signed-out') return <SignIn />;
  if (status === 'error') {
    return (
      <div className="signin">
        <div className="signin__card stack">
          <h1>Could not sign in</h1>
          <ErrorNote error={new Error(error ?? 'Unknown error')} />
          <button className="btn" onClick={signOut}>
            Try a different token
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
            <Route path="/inbox" element={<Attention />} />
            <Route path="/audit" element={<Audit />} />
          </Routes>
        )}
      </main>
    </div>
  );
}

function Sidebar() {
  const { me, signOut } = useSession();
  const pending = useReviewCount();
  const unread = useUnreadCount();

  return (
    <nav className="sidebar" aria-label="Main">
      <div className="sidebar__brand">
        <img src="/logo.svg" alt="" />
        <div>
          <div className="sidebar__wordmark">Robbie</div>
          <div className="sidebar__tagline">Positronic Brain</div>
        </div>
      </div>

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
        <NavLink to="/inbox" className={link}>
          <span>Inbox</span>
          {unread ? <span className="nav__count">{unread}</span> : null}
        </NavLink>
        <NavLink to="/audit" className={link}>
          Audit
        </NavLink>
      </div>

      {/* Which spaces this session can reach. Scope is explicit in the API (§3.6), so it is
          explicit here too: a reader should never have to guess what a search covered. */}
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
          Sign out
        </button>
      </div>
    </nav>
  );
}

const link = ({ isActive }: { isActive: boolean }) =>
  `nav__link${isActive ? ' nav__link--active' : ''}`;
