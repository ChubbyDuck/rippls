import { describe, expect, it } from 'vitest';

import type { Classification } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { formatTicketId, type TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';

import { isEligible } from './eligibility';
import { deriveTicketStatus } from './ticketStatus';

const id = (value: number) => formatTicketId('folder', String(value));
const none: ReadonlySet<TicketId> = new Set();
const nothing = { done: none, claimed: none, stale: none, escalated: none };
const one: ReadonlySet<TicketId> = new Set([id(1)]);
// The facts of a classified Source, with the Classification of ticket 1, if any.
const classified = (classification?: Classification) => ({
  ...nothing,
  classifications: new Map<TicketId, Classification>(classification === undefined ? [] : [[id(1), classification]]),
});

const ticket = (fields: Record<string, unknown> = {}) =>
  Ticket.create({
    id: id(1),
    title: 'Ticket Status',
    kind: 'task',
    hitl: 'no',
    blockedBy: [],
    body: '',
    ...fields,
  });

describe('deriveTicketStatus', () => {
  it('is eligible for an Eligible ticket', () => {
    expect(deriveTicketStatus(ticket(), nothing)).toBe('eligible');
  });

  it('is blocked while a blocker is not done', () => {
    expect(deriveTicketStatus(ticket({ blockedBy: [id(9)] }), nothing)).toBe('blocked');
  });

  it('is not ready for a ticket whose HITL is yes', () => {
    expect(deriveTicketStatus(ticket({ hitl: 'yes' }), nothing)).toBe('not ready');
  });

  it('is claimed for a ticket with a Claim', () => {
    expect(deriveTicketStatus(ticket(), { ...nothing, claimed: one })).toBe('claimed');
  });

  it('is claimed for a ticket its Source sees as claimed with no record in the Ledger', () => {
    expect(deriveTicketStatus(ticket({ claimedInSource: true }), nothing)).toBe('claimed');
  });

  it('is eligible for a ticket its Source sees as claimed whose Claim on this host is stale', () => {
    expect(deriveTicketStatus(ticket({ claimedInSource: true }), { ...nothing, stale: one })).toBe('eligible');
  });

  it('is escalated for a ticket with an Escalation', () => {
    expect(deriveTicketStatus(ticket(), { ...nothing, escalated: one })).toBe('escalated');
  });

  it('is done for a ticket that its Source sees as done', () => {
    expect(deriveTicketStatus(ticket({ doneInSource: true }), nothing)).toBe('done');
  });

  it('is done for a ticket that the Ledger records as done while its Source still sees it open', () => {
    expect(deriveTicketStatus(ticket(), { ...nothing, done: one })).toBe('done');
  });

  describe('when several values apply, shows the first of done, escalated, claimed, not ready, blocked', () => {
    const notReadyAndBlocked = ticket({ hitl: 'yes', blockedBy: [id(9)] });
    const all = { done: none, claimed: one, stale: none, escalated: one };

    it('shows done over every other value', () => {
      expect(deriveTicketStatus(notReadyAndBlocked, { ...all, done: one })).toBe('done');
    });

    it('shows escalated over claimed, not ready, and blocked', () => {
      expect(deriveTicketStatus(notReadyAndBlocked, all)).toBe('escalated');
    });

    it('shows claimed over not ready and blocked', () => {
      expect(deriveTicketStatus(notReadyAndBlocked, { ...all, escalated: none })).toBe('claimed');
    });

    it('shows not ready over blocked', () => {
      expect(deriveTicketStatus(notReadyAndBlocked, nothing)).toBe('not ready');
    });
  });

  it('is eligible exactly when the eligibility rule holds', () => {
    const tickets = [
      ticket(),
      ticket({ doneInSource: true }),
      ticket({ hitl: 'yes' }),
      ticket({ blockedBy: [id(9)] }),
      ticket({ blockedBy: [id(2)] }),
    ];
    const factsList = [
      nothing,
      { ...nothing, done: new Set([id(2)]) },
      { ...nothing, done: one },
      { ...nothing, claimed: one },
      { ...nothing, escalated: one },
      classified(),
      classified('ready'),
      classified('hitl'),
      classified('blocked'),
      { ...classified('ready'), claimed: one },
    ];
    for (const candidate of tickets) {
      for (const facts of factsList) {
        expect(deriveTicketStatus(candidate, facts) === 'eligible').toBe(isEligible(candidate, facts));
      }
    }
  });

  describe('for a classified Source', () => {
    it('is unclassified for a ticket with no Classification that holds', () => {
      expect(deriveTicketStatus(ticket(), classified())).toBe('unclassified');
    });

    it('is not ready for a Classification of HITL, and blocked for a Classification of blocked', () => {
      expect(deriveTicketStatus(ticket(), classified('hitl'))).toBe('not ready');
      expect(deriveTicketStatus(ticket(), classified('blocked'))).toBe('blocked');
    });

    it('is eligible for a Classification of ready, whatever HITL and the blockers say', () => {
      expect(deriveTicketStatus(ticket({ hitl: 'yes', blockedBy: [id(9)] }), classified('ready'))).toBe('eligible');
    });

    it('shows claimed over unclassified', () => {
      expect(deriveTicketStatus(ticket(), { ...classified(), claimed: one })).toBe('claimed');
    });
  });
});
