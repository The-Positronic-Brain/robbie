import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { EmbedJobOutput } from './workers.js';
import { CommandEnvelope } from './journal.js';

/**
 * Guards the failure this module exists to prevent: TypeBox returns false for unregistered
 * formats, so a valid UUID would fail validation and the symptom appears far away — a compute
 * worker's correct result rejected as malformed.
 */

describe('format registration', () => {
  it('accepts a valid embed result', () => {
    expect(
      Value.Check(EmbedJobOutput, {
        embeddings: [{ segment_id: '01930000-0000-7000-8000-00000000000a', vector: [0.1, 0.2] }],
      }),
    ).toBe(true);
  });

  it('still rejects a malformed uuid', () => {
    expect(
      Value.Check(EmbedJobOutput, {
        embeddings: [{ segment_id: 'not-a-uuid', vector: [0.1] }],
      }),
    ).toBe(false);
  });

  it('rejects a result of the wrong shape', () => {
    expect(Value.Check(EmbedJobOutput, { embeddings: 'nope' })).toBe(false);
    expect(Value.Check(EmbedJobOutput, { wrong_key: [] })).toBe(false);
  });

  it('validates date-time on the command envelope', () => {
    const base = {
      client_command_id: '01930000-0000-7000-8000-00000000000a',
      device_id: '01930000-0000-7000-8000-00000000000b',
      space_id: '01930000-0000-7000-8000-00000000000c',
      command_type: 'capture.create',
      payload_hash: 'a'.repeat(64),
      payload: {},
    };
    expect(Value.Check(CommandEnvelope, { ...base, issued_at: '2026-08-27T12:00:00Z' })).toBe(true);
    expect(Value.Check(CommandEnvelope, { ...base, issued_at: 'yesterday' })).toBe(false);
  });
});
