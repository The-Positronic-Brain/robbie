import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';

/**
 * Attention (spec §5.1 — "triggers, notificaciones y presupuesto de interrupción").
 *
 * Two things that look like one. `interrupt` is the server's decision about whether this
 * notification was worth a person's attention *at the moment it was created*, taken against
 * their stated budget and recorded on the row. Every client reads it rather than deciding for
 * itself, so a phone and a laptop cannot disagree about whether to buzz.
 *
 * The inbox is separate and always complete: nothing is withheld from it, only from the
 * interruption. "You were not told about this" and "this did not happen" have to be
 * distinguishable.
 */

export const NotificationPriority = Type.Union([
  Type.Literal('low'),
  Type.Literal('normal'),
  Type.Literal('high'),
  Type.Literal('urgent'),
]);
export type NotificationPriority = Static<typeof NotificationPriority>;

export const NotificationSubjectType = Type.Union([
  Type.Literal('evidence'),
  Type.Literal('mission'),
  Type.Literal('claim'),
  Type.Literal('open_loop'),
]);
export type NotificationSubjectType = Static<typeof NotificationSubjectType>;

export const Notification = Type.Object({
  id: Uuid,
  space_id: Type.Union([Uuid, Type.Null()]),
  /**
   * A stable machine name for what happened, alongside the human title. Interfaces route on
   * this — an icon, a destination — and must never parse the title to do it.
   */
  kind: Type.String(),
  priority: NotificationPriority,
  title: Type.String(),
  body: Type.Union([Type.String(), Type.Null()]),
  /** What to open. No foreign key behind it: a notification outlives what it is about. */
  subject_type: Type.Union([NotificationSubjectType, Type.Null()]),
  subject_id: Type.Union([Uuid, Type.Null()]),
  /** Whether this earned an interruption when it arrived, and why not if it did not. */
  interrupt: Type.Boolean(),
  interrupt_reason: Type.Union([Type.String(), Type.Null()]),
  created_at: Timestamp,
  read_at: Type.Union([Timestamp, Type.Null()]),
});
export type Notification = Static<typeof Notification>;

export const NotificationList = Type.Object({
  items: Type.Array(Notification),
  /** Unread across the whole organization, not just this page — it is a badge, not a count. */
  unread_count: Type.Integer(),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type NotificationList = Static<typeof NotificationList>;

export const MarkNotificationsReadBody = Type.Object({
  /**
   * Omit to mark everything read.
   *
   * An explicit list is what a client sends after showing a specific notification; the
   * everything form is the "clear" button, and separating them means a slow client cannot
   * clear something it never displayed.
   */
  ids: Type.Optional(Type.Array(Uuid, { maxItems: 500 })),
});
export type MarkNotificationsReadBody = Static<typeof MarkNotificationsReadBody>;

export const MarkNotificationsReadResult = Type.Object({
  marked: Type.Integer(),
  unread_count: Type.Integer(),
});
export type MarkNotificationsReadResult = Static<typeof MarkNotificationsReadResult>;

/** 'HH:MM', the person's own wall clock. */
const WallClock = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' });

export const AttentionPreferences = Type.Object({
  /** Both or neither. A half-set window would be a silent, permanent quiet hour. */
  quiet_from: Type.Union([WallClock, Type.Null()]),
  quiet_to: Type.Union([WallClock, Type.Null()]),
  time_zone: Type.String({ maxLength: 64 }),
  /** 0 stops all interruption without stopping the inbox. */
  max_interruptions_per_hour: Type.Integer({ minimum: 0, maximum: 120 }),
  min_priority: NotificationPriority,
  urgent_overrides_quiet: Type.Boolean(),
});
export type AttentionPreferences = Static<typeof AttentionPreferences>;

export const UpdateAttentionPreferencesBody = Type.Partial(AttentionPreferences);
export type UpdateAttentionPreferencesBody = Static<typeof UpdateAttentionPreferencesBody>;
