import { useCallback, useEffect, useState } from 'react';
import type { AttentionPreferences, Device, Notification } from '@robbie-brain/sdk';
import { useClient, useSession } from '../session';
import { Empty, ErrorNote, Loading, Panel } from '../components/Bits';

/**
 * Attention: what is waiting, when Robbie may interrupt, and which devices can reach it
 * (spec §5.1, §7.5).
 *
 * Three things on one page because they are one question asked from three sides — what gets
 * through to a person, under what rules, and from where. Splitting them across three screens
 * would mean nobody ever sees that a notification they missed was withheld on purpose.
 *
 * The inbox is always complete. The interruption budget decides only whether something *also*
 * reached them out loud, and when it withheld one, this page says so next to it: "you were not
 * told" and "it did not happen" have to be distinguishable.
 */
export function Attention() {
  const { client } = useClient();
  const { subscribe } = useSession();

  const [notifications, setNotifications] = useState<Notification[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [preferences, setPreferences] = useState<AttentionPreferences | null>(null);
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    client
      .notifications({ all: true })
      .then((response) => {
        setNotifications(response.items);
        setUnread(response.unread_count);
      })
      .catch(setError);
  }, [client]);

  useEffect(() => {
    load();
    client.attentionPreferences().then(setPreferences).catch(setError);
    client
      .devices()
      .then((response) => setDevices(response.items))
      .catch(setError);
  }, [client, load]);

  // Live, because a notification created while this page is open is exactly the case it exists
  // for. Best-effort like every other use of the stream: a dropped frame costs a refresh.
  useEffect(() => {
    return subscribe((change) => {
      if (change.eventType === 'notification.created') load();
    });
  }, [subscribe, load]);

  const savePreferences = (patch: Partial<AttentionPreferences>) => {
    if (!preferences) return;
    const next = { ...preferences, ...patch };
    setPreferences(next);
    client.updateAttentionPreferences(patch).then(setPreferences).catch(setError);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">Attention</p>
          <h1>Inbox</h1>
          <p className="muted measure" style={{ marginTop: 'var(--s2)' }}>
            Everything that happened is here. Whether it also reached you out loud is a separate
            decision, taken once when it arrived and written down next to it.
          </p>
        </div>
        {unread > 0 ? (
          <button
            className="btn btn--small"
            onClick={() => {
              client
                .markNotificationsRead()
                .then(() => load())
                .catch(setError);
            }}
          >
            Mark all read
          </button>
        ) : null}
      </div>

      <ErrorNote error={error} />

      {notifications === null ? (
        <Loading rows={4} />
      ) : notifications.length === 0 ? (
        <Empty title="Nothing waiting">
          When a transcript is ready, or a recording could not be transcribed, it appears here.
        </Empty>
      ) : (
        <Panel title="Recent" count={notifications.length}>
          <div className="timeline">
            {notifications.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                onRead={() => {
                  client
                    .markNotificationsRead([notification.id])
                    .then(() => load())
                    .catch(setError);
                }}
              />
            ))}
          </div>
        </Panel>
      )}

      {preferences ? <Budget preferences={preferences} onChange={savePreferences} /> : null}

      <Devices
        devices={devices}
        onEnroll={() => client.createDeviceEnrollment({ label: 'New device' })}
        onRevoke={(id) => {
          client
            .revokeDevice(id)
            .then(() => client.devices())
            .then((response) => setDevices(response.items))
            .catch(setError);
        }}
      />
    </>
  );
}

function NotificationRow({
  notification,
  onRead,
}: {
  notification: Notification;
  onRead: () => void;
}) {
  const unread = notification.read_at === null;
  return (
    // Reading one is what makes it read. The button stays for keyboard reach and for the
    // discoverability of saying so out loud, but a person who has plainly read the thing should
    // not then have to tell the system twice — and "Mark all read" is the wrong instrument,
    // because it also clears what they have *not* read.
    <div
      className="timeline__entry"
      onClick={unread ? onRead : undefined}
      style={unread ? { cursor: 'pointer' } : undefined}
    >
      <span className="mono muted">{new Date(notification.created_at).toLocaleTimeString()}</span>
      <div>
        <strong style={{ fontWeight: unread ? 600 : 400 }}>{notification.title}</strong>
        {notification.body ? (
          <div className="muted" style={{ marginTop: 2 }}>
            {notification.body}
          </div>
        ) : null}
        <div className="apparatus" style={{ marginTop: 4 }}>
          {notification.priority !== 'normal' ? (
            <span
              className={`chip ${
                notification.priority === 'low' ? 'chip--quiet' : 'chip--attention'
              }`}
            >
              {notification.priority}
            </span>
          ) : null}
          {/* Why this one did not reach them out loud. Someone who set quiet hours and then
              found something waiting deserves to see the system did what they asked, rather
              than concluding it is unreliable. */}
          {!notification.interrupt ? (
            <span className="muted">{withheldBecause(notification.interrupt_reason)}</span>
          ) : null}
          {unread ? (
            <button className="btn btn--small" onClick={onRead}>
              Mark read
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function withheldBecause(reason: string | null): string {
  switch (reason) {
    case 'quiet_hours':
      return 'held during your quiet hours';
    case 'budget_exhausted':
      return 'held — you had had enough for one hour';
    case 'below_threshold':
      return 'filed quietly';
    default:
      return 'filed quietly';
  }
}

/**
 * The interruption budget (§5.1).
 *
 * Whole hours rather than a time picker: a picker invites 22:47, which is a precision nobody
 * means and which then has to be explained when a notification arrives at 22:46.
 */
function Budget({
  preferences,
  onChange,
}: {
  preferences: AttentionPreferences;
  onChange: (patch: Partial<AttentionPreferences>) => void;
}) {
  const quiet = preferences.quiet_from !== null && preferences.quiet_to !== null;

  return (
    <Panel title="When Robbie may interrupt you">
      <div className="stack">
        <label className="row">
          <input
            type="checkbox"
            checked={quiet}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? {
                      quiet_from: '23:00',
                      quiet_to: '07:00',
                      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                    }
                  : { quiet_from: null, quiet_to: null },
              )
            }
          />
          <span>
            Quiet hours{' '}
            <span className="muted">
              {quiet
                ? `${preferences.quiet_from}–${preferences.quiet_to}, ${preferences.time_zone} time`
                : 'off'}
            </span>
          </span>
        </label>

        {quiet ? (
          <div className="row">
            <HourSelect
              label="From"
              value={preferences.quiet_from!}
              onChange={(value) => onChange({ quiet_from: value })}
            />
            <HourSelect
              label="Until"
              value={preferences.quiet_to!}
              onChange={(value) => onChange({ quiet_to: value })}
            />
            <label className="row">
              <input
                type="checkbox"
                checked={preferences.urgent_overrides_quiet}
                onChange={(event) => onChange({ urgent_overrides_quiet: event.target.checked })}
              />
              <span className="muted">Let urgent through anyway</span>
            </label>
          </div>
        ) : null}

        <div className="row">
          <span>At most</span>
          <select
            className="select select--inline"
            value={preferences.max_interruptions_per_hour}
            onChange={(event) =>
              onChange({ max_interruptions_per_hour: Number(event.target.value) })
            }
          >
            {[0, 1, 2, 4, 8, 12].map((limit) => (
              <option key={limit} value={limit}>
                {limit === 0 ? 'never interrupt' : `${limit} an hour`}
              </option>
            ))}
          </select>
          <span className="muted">
            Beyond this, notifications still arrive here — they just stop reaching you out loud.
          </span>
        </div>

        <div className="row">
          <span>Interrupt me about</span>
          <select
            className="select select--inline"
            value={preferences.min_priority}
            onChange={(event) =>
              onChange({
                min_priority: event.target.value as AttentionPreferences['min_priority'],
              })
            }
          >
            <option value="low">everything</option>
            <option value="normal">ordinary and up</option>
            <option value="high">only problems</option>
            <option value="urgent">only what is urgent</option>
          </select>
        </div>
      </div>
    </Panel>
  );
}

function HourSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="row">
      <span className="muted">{label}</span>
      <select
        className="select select--inline"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`).map(
          (hour) => (
            <option key={hour} value={hour}>
              {hour}
            </option>
          ),
        )}
      </select>
    </label>
  );
}

/**
 * Devices, and the pairing code that adds one (spec §7.5).
 *
 * This is the surface the phone's pairing screen depends on: a device key is established by a
 * person who is already signed in somewhere else, which is what stops a stolen phone from
 * minting its own replacements. The code is shown once — only its digest is stored — so it is
 * held in component state and never fetched back.
 */
function Devices({
  devices,
  onEnroll,
  onRevoke,
}: {
  devices: Device[] | null;
  onEnroll: () => Promise<{ code: string; expires_at: string }>;
  onRevoke: (deviceId: string) => void;
}) {
  const [code, setCode] = useState<{ code: string; expires_at: string } | null>(null);
  const [pending, setPending] = useState(false);

  return (
    <Panel
      title="Devices"
      action={
        <button
          className="btn btn--small"
          disabled={pending}
          onClick={() => {
            setPending(true);
            onEnroll()
              .then(setCode)
              .finally(() => setPending(false));
          }}
        >
          Pair a device
        </button>
      }
    >
      {code ? (
        <div className="stack--tight stack">
          <p className="muted">
            Type this into the app’s pairing screen. It works once, and expires at{' '}
            {new Date(code.expires_at).toLocaleTimeString()}.
          </p>
          <p className="mono" style={{ fontSize: '1.4rem', letterSpacing: '0.08em' }}>
            {code.code}
          </p>
        </div>
      ) : null}

      {devices === null ? (
        <Loading rows={2} />
      ) : devices.length === 0 ? (
        <Empty title="No devices yet">
          A phone pairs by generating a key of its own and sending only the public half. Its private
          key never leaves the device.
        </Empty>
      ) : (
        <div className="timeline">
          {devices.map((device) => (
            <div key={device.id} className="timeline__entry">
              <span className="mono muted">{device.platform}</span>
              <div>
                <strong>{device.name}</strong>
                {device.current ? <span className="chip chip--quiet">this browser</span> : null}
                <div className="apparatus" style={{ marginTop: 2 }}>
                  <span>
                    {device.revoked_at
                      ? 'revoked'
                      : device.last_seen_at
                        ? `last seen ${new Date(device.last_seen_at).toLocaleString()}`
                        : 'never used'}
                  </span>
                  {!device.revoked_at && !device.current ? (
                    <button className="btn btn--small" onClick={() => onRevoke(device.id)}>
                      Revoke
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
