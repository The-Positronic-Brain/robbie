import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';

/**
 * Spec §19.2 — audit is append-only. §24 — IDs are recorded, sensitive content is not.
 *
 * An audit entry answers "who did what, in which scope, under which command" without
 * reproducing the payload. Reconstructing content is the journal's job, and the journal is
 * subject to deletion (§19.5) in a way the audit trail deliberately is not.
 */
export const AuditEntry = Type.Object({
  id: Uuid,
  organization_id: Uuid,
  space_id: Type.Union([Uuid, Type.Null()]),
  actor_id: Type.Union([Uuid, Type.Null()]),
  actor_type: Type.Union([
    Type.Literal('user'),
    Type.Literal('service_principal'),
    Type.Literal('system'),
  ]),
  action: Type.String(),
  resource_type: Type.String(),
  resource_id: Type.Union([Uuid, Type.Null()]),
  command_id: Type.Union([Uuid, Type.Null()]),
  request_id: Type.Union([Uuid, Type.Null()]),
  trace_id: Type.Union([Type.String(), Type.Null()]),
  outcome: Type.Union([Type.Literal('allowed'), Type.Literal('denied'), Type.Literal('error')]),
  occurred_at: Timestamp,
  /** Non-sensitive structured detail only — never captured content. */
  detail: Type.Unknown(),
});
export type AuditEntry = Static<typeof AuditEntry>;
