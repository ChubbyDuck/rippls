import { Schema } from 'effect';

import { TicketId } from '../Ticket/properties/TicketId';

/**
 * The Ledger's record that a Ticket needs a human because its Ticket Processing
 * failed. It holds the reason, the attempt count, the path of the retained Ticket
 * Worktree, and the session of the Agent that failed, when the Harness told it. In
 * place there is no Ticket Worktree to retain, and it holds no path. An escalated
 * Ticket is not Eligible.
 */
export class Escalation extends Schema.Class<Escalation>('Escalation')({
  ticket: TicketId,
  reason: Schema.NonEmptyString,
  attempts: Schema.Int.check(Schema.isGreaterThan(0)),
  worktree: Schema.optional(Schema.NonEmptyString),
  session: Schema.optional(Schema.NonEmptyString),
}) {}

/** What a failure gives the Ledger to record an Escalation. */
export type EscalationCause = Pick<Escalation, 'reason' | 'worktree' | 'session'>;
