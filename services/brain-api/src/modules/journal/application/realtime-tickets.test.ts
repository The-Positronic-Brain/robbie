import { describe, expect, it } from 'vitest';
import { RealtimeTickets } from './realtime-tickets.js';

/**
 * The ticket exists to keep the bearer token out of URLs. These pin the three properties that
 * make it worth less than the token it replaces: it works once, it expires, and it carries its
 * own scope so the socket cannot choose one.
 */
describe('§17.2 — realtime tickets', () => {
  const scope = { userId: 'u1', organizationId: 'org1', spaceIds: ['s1', 's2'] };

  it('redeems once and returns the scope it was minted with', () => {
    const tickets = new RealtimeTickets();
    const { ticket } = tickets.issue(scope);

    expect(tickets.redeem(ticket)).toEqual(scope);
  });

  it('refuses the second redemption of the same ticket', () => {
    const tickets = new RealtimeTickets();
    const { ticket } = tickets.issue(scope);

    expect(tickets.redeem(ticket)).not.toBeNull();
    // A replayed ticket is the case a stolen one becomes, so this is the property that makes
    // interception cost a race rather than a stream.
    expect(tickets.redeem(ticket)).toBeNull();
  });

  it('refuses a ticket that has expired', () => {
    let now = 1_000_000;
    const tickets = new RealtimeTickets(() => now);
    const { ticket, expiresIn } = tickets.issue(scope);

    now += expiresIn * 1_000 + 1;
    expect(tickets.redeem(ticket)).toBeNull();
  });

  it('refuses a ticket it never issued', () => {
    const tickets = new RealtimeTickets();
    tickets.issue(scope);

    expect(tickets.redeem('not-a-ticket')).toBeNull();
    expect(tickets.redeem('')).toBeNull();
  });

  it('keeps each ticket to its own scope', () => {
    const tickets = new RealtimeTickets();
    const alice = tickets.issue(scope);
    const bob = tickets.issue({ userId: 'u2', organizationId: 'org2', spaceIds: ['s9'] });

    expect(tickets.redeem(alice.ticket)?.organizationId).toBe('org1');
    expect(tickets.redeem(bob.ticket)?.spaceIds).toEqual(['s9']);
  });

  it('does not accumulate expired tickets', () => {
    let now = 1_000_000;
    const tickets = new RealtimeTickets(() => now);
    tickets.issue(scope);
    tickets.issue(scope);
    expect(tickets.size).toBe(2);

    now += 60_000;
    // Any use sweeps; an idle process that never redeems is not a leak either, because the
    // next issue clears what expired.
    tickets.issue(scope);
    expect(tickets.size).toBe(1);
  });
});
