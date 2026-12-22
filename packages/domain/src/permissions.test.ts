import { describe, expect, it } from 'vitest';
import { permissionLevel, spaceRoleSatisfies } from './permissions.js';

describe('permissionLevel', () => {
  it('accepts the qualified form from spec §8.3', () => {
    expect(permissionLevel('claims.read')).toBe(permissionLevel('read'));
  });

  it('fails closed on an unknown verb', () => {
    // A typo must never widen access, so anything unrecognised demands the highest level.
    expect(permissionLevel('frobnicate')).toBe(3);
    expect(permissionLevel('evidence.frobnicate')).toBe(3);
  });

  it('ranks read below write below delete', () => {
    expect(permissionLevel('read')).toBeLessThan(permissionLevel('write'));
    expect(permissionLevel('write')).toBeLessThan(permissionLevel('delete'));
  });
});

describe('spaceRoleSatisfies', () => {
  it('lets a reader read but not write', () => {
    expect(spaceRoleSatisfies('reader', 'read')).toBe(true);
    expect(spaceRoleSatisfies('reader', 'write')).toBe(false);
  });

  it('lets an editor write but not delete', () => {
    expect(spaceRoleSatisfies('editor', 'write')).toBe(true);
    expect(spaceRoleSatisfies('editor', 'delete')).toBe(false);
  });

  it('lets an owner do everything', () => {
    for (const permission of ['read', 'write', 'delete', 'admin']) {
      expect(spaceRoleSatisfies('owner', permission)).toBe(true);
    }
  });

  it('grants nothing for an unrecognised role', () => {
    expect(spaceRoleSatisfies('wat', 'read')).toBe(false);
  });
});

describe('organization roles', () => {
  // ADR 0026: administering an organization is not a way into its spaces. The names overlap with
  // space roles only at 'owner', so the rest must confer nothing if one is passed by mistake.
  it('grant nothing on a space', () => {
    for (const role of ['admin', 'member', 'guest']) {
      expect(spaceRoleSatisfies(role, 'read')).toBe(false);
    }
  });
});
