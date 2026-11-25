import { Context, type Effect } from 'effect';

import type { Classification } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import type { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';

/** An open ticket as the Classifier reads it: its name and its full text. */
export type ClassifierTicket = {
  readonly name: string;
  readonly text: string;
};

/** The Classification of one ticket, named as it was sent, with a one-line reason. */
export type ClassifierAnswer = {
  readonly name: string;
  readonly classification: Classification;
  readonly reason: string;
};

/**
 * Judges whether each open ticket of a classified Source can run. It reads the
 * open tickets, each with its name and full text, and the names of the done
 * tickets, and gives one Classification per open ticket. Any other answer is an
 * error, as is a missing, unknown, or repeated ticket. Its fingerprint changes
 * whenever its judgement may change, so a Classification it gave holds only while
 * the fingerprint is the same.
 */
export class Classifier extends Context.Service<
  Classifier,
  {
    readonly fingerprint: string;
    readonly classify: (
      open: readonly ClassifierTicket[],
      done: readonly string[]
    ) => Effect.Effect<readonly ClassifierAnswer[], ClassifierError>;
  }
>()('rippls/Core/Tickets/Ports/Classifier') {}
