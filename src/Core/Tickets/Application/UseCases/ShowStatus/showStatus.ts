import { Console, Effect } from 'effect';

import { type OutstandingBlockers, outstandingBlockers } from '~/Core/Tickets/Application/Services/outstandingBlockers';
import { readClassifications } from '~/Core/Tickets/Application/Services/readClassifications';
import { readTicketScope } from '~/Core/Tickets/Application/Services/ticketScope';
import type { Claim } from '~/Core/Tickets/Domain/Entities/Claim/entity';
import type { Classification, ClassificationRecord } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import type { Escalation } from '~/Core/Tickets/Domain/Entities/Escalation/entity';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import type { UnreadableTicket } from '~/Core/Tickets/Domain/Entities/UnreadableTicket/entity';
import type { EligibilityFacts } from '~/Core/Tickets/Domain/Services/eligibility';
import { type TicketStatus, deriveTicketStatus } from '~/Core/Tickets/Domain/Services/ticketStatus';
import { TicketSource } from '~/Core/Tickets/Ports/TicketSource';

import type { ShowStatusCommand } from './command';

/**
 * One ticket in scope with its Ticket Status, and the Claim of a claimed ticket,
 * the Stale Claim of a ticket whose only Claim is stale, the Escalation of an
 * escalated one, the Classification of one that is not ready or blocked by its
 * Classification, the outstanding blockers of a blocked one, and the unresolved
 * blockers of any other.
 */
export type TicketStatusLine = {
  readonly ticket: Ticket;
  readonly status: Exclude<TicketStatus, 'unreadable'>;
  readonly classification?: ClassificationRecord;
  readonly claim?: Claim;
  readonly staleClaim?: Claim;
  readonly escalation?: Escalation;
  readonly blockers?: OutstandingBlockers;
};

/** A ticket that its Source cannot read, with the reason. */
export type UnreadableStatusLine = {
  readonly status: 'unreadable';
  readonly unreadable: UnreadableTicket;
};

export type StatusLine = TicketStatusLine | UnreadableStatusLine;

// A blocked ticket shows its open and its unresolved blockers; any other ticket
// shows only the unresolved ones, so that none goes unreported.
const blockersShown = (
  status: TicketStatusLine['status'],
  blockers: OutstandingBlockers | undefined
): OutstandingBlockers | undefined => {
  if (blockers === undefined || status === 'blocked') {
    return blockers;
  }
  return blockers.unresolved.length === 0 ? undefined : { open: [], unresolved: blockers.unresolved };
};

const factsWith = (
  facts: EligibilityFacts,
  records: ReadonlyMap<TicketId, ClassificationRecord> | undefined
): EligibilityFacts =>
  records === undefined
    ? facts
    : {
        ...facts,
        classifications: new Map<TicketId, Classification>(
          [...records].map(([ticket, record]) => [ticket, record.classification])
        ),
      };

/**
 * The Ticket Status of every ticket in scope, in the Source's processing order,
 * then every ticket the Source cannot read. For a classified Source, the
 * Classifications come from the Ledger, and the Classifier is never called.
 */
export const ticketStatuses = ({ project, classify = false }: ShowStatusCommand) =>
  Effect.gen(function* () {
    const source = yield* TicketSource;
    const scope = yield* readTicketScope(project);
    const { tickets, claims, stale, escalations } = scope;
    // The Classifications that hold for a classified Source, as the Ledger records
    // them. None for a Source that is not classified.
    const records = classify ? (yield* readClassifications(scope, project)).holding : undefined;
    const facts = factsWith(scope.facts, records);
    const outstanding = outstandingBlockers(scope);
    const unreadable = yield* source.getUnreadable;
    const read = tickets.map((ticket): TicketStatusLine => {
      const status = deriveTicketStatus(ticket, facts);
      const classification =
        status === 'not ready' || status === 'blocked' ? records?.get(ticket.id) : undefined;
      const claim = status === 'claimed' ? claims.get(ticket.id) : undefined;
      const staleClaim = stale.get(ticket.id);
      const escalation = status === 'escalated' ? escalations.get(ticket.id) : undefined;
      const blockers = blockersShown(status, outstanding.get(ticket.id));
      return {
        ticket,
        status,
        ...(classification === undefined ? {} : { classification }),
        ...(claim === undefined ? {} : { claim }),
        ...(staleClaim === undefined ? {} : { staleClaim }),
        ...(escalation === undefined ? {} : { escalation }),
        ...(blockers === undefined ? {} : { blockers }),
      };
    });
    const lines: readonly StatusLine[] = [
      ...read,
      ...unreadable.map((ticket): UnreadableStatusLine => ({ status: 'unreadable', unreadable: ticket })),
    ];
    return lines;
  });

const holderOf = ({ engine, runner, process, host }: Claim) =>
  `Engine ${engine}, ${runner === undefined ? 'no Runner yet' : `Runner ${runner}`}, process ${process}, host ${host}`;

const describeEscalation = ({ reason, attempts, worktree, session }: Escalation) =>
  `Escalation: ${reason}, ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` +
  (worktree === undefined ? ', in place' : `, Ticket Worktree ${worktree}`) +
  (session === undefined ? '' : `, session ${session}`);

const classificationNames: Record<Classification, string> = { ready: 'ready', hitl: 'HITL', blocked: 'blocked' };

const describeClassification = ({ classification, reason }: ClassificationRecord) =>
  `Classification: ${classificationNames[classification]}, ${reason}`;

const describeBlockers = ({ open, unresolved }: OutstandingBlockers) =>
  [
    ...(open.length === 0 ? [] : [`open ${open.join(', ')}`]),
    ...(unresolved.length === 0 ? [] : [`unresolved ${unresolved.join(', ')}`]),
  ].join('; ');

// The details of a line, each printed in parentheses.
const describe = (line: StatusLine): readonly string[] => {
  if (line.status === 'unreadable') {
    return [line.unreadable.explanation];
  }
  const { status, classification, claim, staleClaim, escalation, blockers } = line;
  return [
    ...(status === 'unclassified' ? ['Classification: none that holds'] : []),
    ...(classification === undefined ? [] : [describeClassification(classification)]),
    ...(status === 'not ready' && classification === undefined ? ['HITL: yes'] : []),
    ...(claim === undefined ? [] : [`Claim: ${holderOf(claim)}`]),
    ...(staleClaim === undefined ? [] : [`Stale Claim: ${holderOf(staleClaim)}`]),
    ...(escalation === undefined ? [] : [describeEscalation(escalation)]),
    ...(blockers === undefined ? [] : [`Blockers: ${describeBlockers(blockers)}`]),
  ];
};

// The identity and the name of a line: the identity and Title of a ticket, or the
// identity, when the Source can tell one, and the name of an unreadable ticket.
const identityOf = (line: StatusLine): string =>
  line.status === 'unreadable' ? (line.unreadable.id ?? '-') : line.ticket.id;

const nameOf = (line: StatusLine): string => (line.status === 'unreadable' ? line.unreadable.name : line.ticket.title);

const widest = (values: readonly string[]) => Math.max(0, ...values.map((value) => value.length));

// The printed lines: the identity, the Title, and the Ticket Status of each
// ticket, in aligned columns, then the holder of a Claim or a Stale Claim, the
// Escalation, the Classification and its reason, the HITL of a ticket that is not
// ready, the outstanding blockers, or the reason a ticket is unreadable.
export const formatStatusLines = (lines: readonly StatusLine[]): readonly string[] => {
  const idWidth = widest(lines.map(identityOf));
  const titleWidth = widest(lines.map(nameOf));
  return lines.map((line) => {
    const columns = [identityOf(line).padEnd(idWidth), nameOf(line).padEnd(titleWidth), line.status];
    return [...columns, ...describe(line).map((detail) => `(${detail})`)].join('  ').trimEnd();
  });
};

/** Prints one line for every ticket in scope, with its Ticket Status, then one for every unreadable ticket. */
export const showStatus = Effect.fn('status.show')(function* (command: ShowStatusCommand) {
  const lines = yield* ticketStatuses(command);
  if (lines.length === 0) {
    return yield* Console.log('No tickets are in scope');
  }
  yield* Effect.forEach(formatStatusLines(lines), (line) => Console.log(line), { discard: true });
});
