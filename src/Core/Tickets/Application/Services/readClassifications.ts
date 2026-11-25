import { Effect } from 'effect';

import type { Classification, ClassificationRecord } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';
import type { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { doneHashOf, textHashOf } from '~/Core/Tickets/Domain/Services/classificationHashes';
import { isDone } from '~/Core/Tickets/Domain/Services/eligibility';
import { Classifier } from '~/Core/Tickets/Ports/Classifier';
import { Ledger } from '~/Core/Tickets/Ports/Ledger';
import { TicketSource } from '~/Core/Tickets/Ports/TicketSource';

import type { TicketScope } from './ticketScope';

// Every ticket of the Source with the tickets that are done, as their Source sees
// them or as the Ledger records them. A scope not narrowed by Project holds them
// already; a narrowed one is read whole, so a done ticket of another Project, such
// as a blocker, is among the done ones.
const wholeSource = ({ tickets, facts }: TicketScope, project?: Project) =>
  Effect.gen(function* () {
    if (project === undefined) {
      return { tickets, done: facts.done };
    }
    const source = yield* TicketSource;
    const ledger = yield* Ledger;
    const every = yield* source.getManyBy({});
    const doneInLedger = yield* ledger.done(every.map((ticket) => ticket.id));
    return { tickets: every, done: new Set([...facts.done, ...doneInLedger]) };
  });

/** An open ticket in scope with no Classification that holds, with the hash of its text. */
export type UnclassifiedTicket = { readonly ticket: Ticket; readonly textHash: string };

/** The Classification of each ticket, out of its record. */
export const classificationsOf = (
  records: ReadonlyMap<TicketId, ClassificationRecord>
): ReadonlyMap<TicketId, Classification> =>
  new Map([...records].map(([ticket, record]) => [ticket, record.classification]));

/**
 * The Classifications of the open tickets in scope that the Ledger holds, for a
 * classified Source, and the open tickets with none that holds, in processing
 * order. A record holds against the ticket's text, the done tickets of the whole
 * Source, and the Classifier's fingerprint; the Classifier is never called. The
 * names of the done tickets, their hash, and the open tickets of the whole Source
 * come with them.
 */
export const readClassifications = (scope: TicketScope, project?: Project) =>
  Effect.gen(function* () {
    const { fingerprint } = yield* Classifier;
    const ledger = yield* Ledger;
    const whole = yield* wholeSource(scope, project);
    const open = scope.tickets.filter((ticket) => !isDone(ticket, whole.done));
    const doneNames = whole.tickets.filter((ticket) => isDone(ticket, whole.done)).map((ticket) => ticket.name);
    const doneHash = doneHashOf(doneNames);
    const recorded = yield* ledger.classifications(open.map((ticket) => ticket.id));
    const holding = new Map<TicketId, ClassificationRecord>();
    const unclassified: UnclassifiedTicket[] = [];
    for (const ticket of open) {
      const textHash = textHashOf(ticket.text);
      const record = recorded.get(ticket.id);
      if (record?.holds({ textHash, doneHash, fingerprint }) === true) {
        holding.set(ticket.id, record);
      } else {
        unclassified.push({ ticket, textHash });
      }
    }
    const openInSource = whole.tickets.filter((ticket) => !isDone(ticket, whole.done)).map((ticket) => ticket.id);
    return {
      holding: holding as ReadonlyMap<TicketId, ClassificationRecord>,
      unclassified: unclassified as readonly UnclassifiedTicket[],
      doneNames,
      doneHash,
      openInSource,
    };
  });
