import { Schema } from 'effect';

import { TicketId } from '../Ticket/properties/TicketId';

/** The Classifier's judgement of one Ticket: ready, HITL, or blocked. */
export const Classification = Schema.Literals(['ready', 'hitl', 'blocked']);

export type Classification = typeof Classification.Type;

/**
 * What a Classification record holds against: the hash of the ticket text, the
 * hash of the done set, and the Classifier's fingerprint.
 */
export type ClassificationBasis = {
  readonly textHash: string;
  readonly doneHash: string;
  readonly fingerprint: string;
};

/**
 * The Ledger's record of the Classification of one Ticket: the Classification and
 * its one-line reason, the hash of the ticket text, for a blocked one the hash of
 * the done set, the Classifier's fingerprint, and the time it was given. It holds
 * while the text hash and the fingerprint match, and a blocked one only while the
 * done-set hash matches too.
 */
export class ClassificationRecord extends Schema.Class<ClassificationRecord>('ClassificationRecord')({
  ticket: TicketId,
  classification: Classification,
  reason: Schema.String,
  textHash: Schema.NonEmptyString,
  doneHash: Schema.optional(Schema.NonEmptyString),
  fingerprint: Schema.NonEmptyString,
  classifiedAt: Schema.DateTimeUtcFromString,
}) {
  /** Whether the record still holds for the ticket as it is now. */
  holds(current: ClassificationBasis): boolean {
    return (
      this.textHash === current.textHash &&
      this.fingerprint === current.fingerprint &&
      (this.classification !== 'blocked' || this.doneHash === current.doneHash)
    );
  }
}
