import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';

import { type EligibilityFacts, isDone, isEscalated, isUnattended, isUnblocked, isUnclaimed } from './eligibility';

/**
 * The values of a Ticket Status, in their order of precedence: when several apply
 * to one ticket, the first one is its Ticket Status. Unreadable is the Ticket
 * Status of a ticket its Source cannot read; no other value applies to it.
 */
export const ticketStatuses = [
  'unreadable',
  'done',
  'escalated',
  'claimed',
  'unclassified',
  'not ready',
  'blocked',
  'eligible',
] as const;

/**
 * A Ticket's Ticket Status: its position in its lifecycle, derived from the
 * ticket, the Ledger, and done.
 */
export type TicketStatus = (typeof ticketStatuses)[number];

// For a classified Source, the Classification stands in for HITL and the
// blockers: none that holds is unclassified, HITL is not ready, blocked is
// blocked, and ready is eligible.
const classifiedStatus = (ticket: Ticket, classifications: NonNullable<EligibilityFacts['classifications']>) => {
  switch (classifications.get(ticket.id)) {
    case undefined:
      return 'unclassified';
    case 'hitl':
      return 'not ready';
    case 'blocked':
      return 'blocked';
    case 'ready':
      return 'eligible';
  }
};

/**
 * The Ticket Status of a ticket its Source read, so never unreadable. When several
 * values apply, the first of done, escalated, claimed, unclassified, not ready,
 * blocked, and eligible is the one. Unclassified means a ticket of a classified
 * Source with no Classification that holds. Not ready means HITL yes, or a
 * Classification of HITL; blocked means not Unblocked, or a Classification of
 * blocked. A ticket is eligible exactly when it is Eligible.
 */
export const deriveTicketStatus = (
  ticket: Ticket,
  facts: EligibilityFacts
): Exclude<TicketStatus, 'unreadable'> => {
  if (isDone(ticket, facts.done)) {
    return 'done';
  }
  if (isEscalated(ticket, facts.escalated)) {
    return 'escalated';
  }
  if (!isUnclaimed(ticket, facts)) {
    return 'claimed';
  }
  if (facts.classifications !== undefined) {
    return classifiedStatus(ticket, facts.classifications);
  }
  if (!isUnattended(ticket)) {
    return 'not ready';
  }
  if (!isUnblocked(ticket, facts.done)) {
    return 'blocked';
  }
  return 'eligible';
};
