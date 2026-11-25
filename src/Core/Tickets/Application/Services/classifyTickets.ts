import { Console, DateTime, Effect } from 'effect';

import {
  type Classification,
  ClassificationRecord,
} from '~/Core/Tickets/Domain/Entities/Classification/entity';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';
import type { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { doneHashOf, textHashOf } from '~/Core/Tickets/Domain/Services/classificationHashes';
import { isDone } from '~/Core/Tickets/Domain/Services/eligibility';
import { Classifier, type ClassifierAnswer } from '~/Core/Tickets/Ports/Classifier';
import { Ledger } from '~/Core/Tickets/Ports/Ledger';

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
 * with the names of the done tickets, and their new Classifications are recorded.
 * The records of tickets that are no longer open are then dropped, in a run not
 * narrowed by Project, since only that run reads every open ticket. How many
 * tickets were judged and how many came from the Ledger is printed.
 */
export const classifyOpenTickets = ({ tickets, facts }: TicketScope, project?: Project) =>
  Effect.gen(function* () {
    const classifier = yield* Classifier;
    const ledger = yield* Ledger;
    const open = tickets.filter((ticket) => !isDone(ticket, facts.done));
    const doneNames = tickets.filter((ticket) => isDone(ticket, facts.done)).map((ticket) => ticket.name);
    const doneHash = doneHashOf(doneNames);
    const recorded = yield* ledger.classifications(open.map((ticket) => ticket.id));
    const classifications = new Map<TicketId, Classification>();
    const toJudge: { readonly ticket: Ticket; readonly textHash: string }[] = [];
    for (const ticket of open) {
      const textHash = textHashOf(ticket.text);
      const record = recorded.get(ticket.id);
      if (record?.holds({ textHash, doneHash, fingerprint: classifier.fingerprint }) === true) {
        classifications.set(ticket.id, record.classification);
      } else {
        toJudge.push({ ticket, textHash });
      }
    }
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
    if (project === undefined) {
      yield* ledger.pruneClassifications(open.map((ticket) => ticket.id));
    }
    yield* Console.log(`Classifications: ${toJudge.length} judged, ${fromLedger} from the Ledger`);
    return classifications as ReadonlyMap<TicketId, Classification>;
  });
