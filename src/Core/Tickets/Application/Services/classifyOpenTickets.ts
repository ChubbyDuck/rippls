import { Console, DateTime, Effect } from 'effect';

import {
  type Classification,
  ClassificationRecord,
} from '~/Core/Tickets/Domain/Entities/Classification/entity';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';
import type { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { Classifier, type ClassifierAnswer } from '~/Core/Tickets/Ports/Classifier';
import { Ledger } from '~/Core/Tickets/Ports/Ledger';

import { readClassifications } from './readClassifications';
import type { TicketScope } from './ticketScope';

// The Classifier's answer keyed by the name of each ticket sent, when it holds
// exactly one Classification per ticket sent. A missing, unknown, or repeated
// ticket is an error.
const answerByName = (sent: readonly Ticket[], answer: readonly ClassifierAnswer[]) => {
  const expected = new Set(sent.map((ticket) => ticket.name));
  const byName = new Map<string, ClassifierAnswer>();
  for (const each of answer) {
    if (!expected.has(each.name)) {
      return Effect.fail(new ClassifierError({ reason: `it classified a ticket that was not sent, ${each.name}` }));
    }
    if (byName.has(each.name)) {
      return Effect.fail(new ClassifierError({ reason: `it classified ${each.name} more than once` }));
    }
    byName.set(each.name, each);
  }
  const missing = [...expected].filter((name) => !byName.has(name));
  return missing.length === 0
    ? Effect.succeed(byName)
    : Effect.fail(new ClassifierError({ reason: `it gave no Classification for ${missing.join(', ')}` }));
};

/**
 * The Classification of each open ticket in scope, for a classified Source. The
 * Classifications that still hold come from the Ledger; only the open tickets
 * whose Classification no longer holds go to the Classifier, in processing order,
 * with the names of the done tickets of the whole Source, and their new
 * Classifications are recorded. The records of tickets of the Source that are no
 * longer open are then dropped. How many tickets were judged and how many came
 * from the Ledger is printed.
 */
export const classifyOpenTickets = (scope: TicketScope, project?: Project) =>
  Effect.gen(function* () {
    const classifier = yield* Classifier;
    const ledger = yield* Ledger;
    const { holding, unjudged: toJudge, doneNames, doneHash, openInSource } = yield* readClassifications(scope, project);
    const classifications = new Map<TicketId, Classification>(
      [...holding].map(([ticket, record]) => [ticket, record.classification])
    );
    const fromLedger = classifications.size;
    if (toJudge.length > 0) {
      const sent = toJudge.map(({ ticket }) => ticket);
      const answer = yield* classifier.classify(
        sent.map(({ name, text }) => ({ name, text })),
        doneNames
      );
      const byName = yield* answerByName(sent, answer);
      const classifiedAt = yield* DateTime.now;
      yield* Effect.forEach(
        toJudge,
        ({ ticket, textHash }) => {
          const { classification, reason } = byName.get(ticket.name)!;
          classifications.set(ticket.id, classification);
          return ledger.recordClassification(
            ClassificationRecord.make({
              ticket: ticket.id,
              classification,
              reason,
              textHash,
              doneHash: classification === 'blocked' ? doneHash : undefined,
              fingerprint: classifier.fingerprint,
              classifiedAt,
            })
          );
        },
        { discard: true }
      );
    }
    yield* ledger.pruneClassifications(openInSource);
    yield* Console.log(`Classifications: ${toJudge.length} judged, ${fromLedger} from the Ledger`);
    return classifications as ReadonlyMap<TicketId, Classification>;
  });
