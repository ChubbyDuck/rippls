import { Console, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { EngineId } from '~/Core/Shared/Domain/Properties/EngineId';
import { RunnerId } from '~/Core/Shared/Domain/Properties/RunnerId';
import { Claim } from '~/Core/Tickets/Domain/Entities/Claim/entity';
import { type Classification, ClassificationRecord } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import { Escalation } from '~/Core/Tickets/Domain/Entities/Escalation/entity';
import { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';
import { formatTicketId, type TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { UnreadableTicket } from '~/Core/Tickets/Domain/Entities/UnreadableTicket/entity';
import { TicketNotFound } from '~/Core/Tickets/Domain/Exceptions/TicketNotFound';
import { matchesQuery, type TicketQuery } from '~/Core/Tickets/Domain/Queries/TicketQuery';
import { doneHashOf, textHashOf } from '~/Core/Tickets/Domain/Services/classificationHashes';
import { Classifier } from '~/Core/Tickets/Ports/Classifier';
import { TicketSource } from '~/Core/Tickets/Ports/TicketSource';
import { ClassifierUnavailable } from '~/Infrastructure/Tickets/Classifier/unavailable';
import { makeLedgerMemory } from '~/Infrastructure/Tickets/Ledger/memory';

import type { ShowStatusCommand } from './command';
import { showStatus, ticketStatuses } from './showStatus';

const id = (value: number) => formatTicketId('folder', String(value));
const billing = Schema.decodeSync(Project)('billing');
const web = Schema.decodeSync(Project)('web');
const engine = Schema.decodeSync(EngineId)('engine-1234');
const runner = Schema.decodeSync(RunnerId)('engine-1234:runner-a');

const ticket = (value: number, fields: Record<string, unknown> = {}) =>
  Ticket.create({
    id: id(value),
    title: `Ticket ${value}`,
    project: billing,
    kind: 'task',
    hitl: 'no',
    blockedBy: [],
    body: '',
    ...fields,
  });

// A fake Source that keeps tickets in memory, in the order given. A read for the
// tickets in scope returns every one of them, narrowed only by Project.
const fakeSource = (tickets: readonly Ticket[], unreadable: readonly UnreadableTicket[] = []) => {
  const read = (query: TicketQuery) => tickets.filter(matchesQuery(query));
  return Layer.succeed(TicketSource, {
    getOneBy: (query) =>
      Effect.suspend(() => {
        const [found] = read(query);
        return found === undefined ? Effect.fail(new TicketNotFound()) : Effect.succeed(found);
      }),
    getManyBy: (query) => Effect.sync(() => read(query)),
    getUnreadable: Effect.succeed(unreadable),
    report: () => Effect.void,
    locate: () => Effect.succeed(Option.none()),
    reportDone: () => Effect.succeed(Effect.void),
  });
};

// The Ledger runs process 1 on the host `memory`; a Claim of another process on
// that host is a Stale Claim.
const claimOf = (ticket: TicketId, process = 1) =>
  Claim.make({ ticket, engine, process, host: 'memory', runner });

const escalationOf = (ticket: TicketId) =>
  Escalation.make({ ticket, reason: 'strategy failure: step 2, verdict other than pass', attempts: 2, worktree: '/repo/.sandcastle/worktrees/ticket-5' });

const setup = (
  tickets: readonly Ticket[],
  {
    claims = [],
    escalations = [],
    done = [],
    unreadable = [],
    classifications = [],
    classifier = ClassifierUnavailable,
  }: {
    readonly claims?: readonly Claim[];
    readonly escalations?: readonly Escalation[];
    readonly done?: readonly TicketId[];
    readonly unreadable?: readonly UnreadableTicket[];
    readonly classifications?: readonly ClassificationRecord[];
    readonly classifier?: Layer.Layer<Classifier>;
  } = {}
) => {
  const ledger = makeLedgerMemory();
  for (const record of classifications) {
    ledger.classifications.set(record.ticket, record);
  }
  for (const ticket of done) {
    ledger.done.add(ticket);
  }
  for (const claim of claims) {
    ledger.claims.set(claim.ticket, claim);
  }
  for (const escalation of escalations) {
    ledger.escalated.set(escalation.ticket, escalation);
  }
  return Layer.mergeAll(fakeSource(tickets, unreadable), ledger.layer, classifier);
};

const statusesOf = (layer: ReturnType<typeof setup>, command: ShowStatusCommand = {}) =>
  Effect.runPromise(
    ticketStatuses(command).pipe(
      Effect.map((lines) =>
        lines.map((line) =>
          line.status === 'unreadable' ? ([line.unreadable.name, line.status] as const) : ([line.ticket.id, line.status] as const)
        )
      ),
      Effect.provide(layer)
    )
  );

const capturingConsole = (messages: string[]): Console.Console =>
  Object.assign(Object.create(console), {
    log: (...args: ReadonlyArray<unknown>) => {
      messages.push(args.map(String).join(' '));
    },
  });

const printed = async (layer: ReturnType<typeof setup>, command: ShowStatusCommand = {}) => {
  const messages: string[] = [];
  await Effect.runPromise(
    showStatus(command).pipe(Effect.provide(layer), Effect.provideService(Console.Console, capturingConsole(messages)))
  );
  return messages;
};

describe('ticketStatuses', () => {
  it('derives one Ticket Status for every ticket in scope, one ticket for each value', async () => {
    const layer = setup(
      [
        ticket(1, { doneInSource: true }),
        ticket(2),
        ticket(3),
        ticket(4, { hitl: 'yes' }),
        ticket(5, { blockedBy: [id(9)] }),
        ticket(6, { blockedBy: [id(1)] }),
      ],
      { claims: [claimOf(id(3))], escalations: [escalationOf(id(2))] }
    );

    expect(await statusesOf(layer)).toEqual([
      [id(1), 'done'],
      [id(2), 'escalated'],
      [id(3), 'claimed'],
      [id(4), 'not ready'],
      [id(5), 'blocked'],
      [id(6), 'eligible'],
    ]);
  });

  it('shows the first of done, escalated, claimed, not ready, and blocked when several apply', async () => {
    const several = { hitl: 'yes', blockedBy: [id(9)] };
    const layer = setup(
      [ticket(1, { ...several, doneInSource: true }), ticket(2, several), ticket(3, several), ticket(4, several)],
      {
        claims: [claimOf(id(1)), claimOf(id(2)), claimOf(id(3))],
        escalations: [escalationOf(id(1)), escalationOf(id(2))],
      }
    );

    expect(await statusesOf(layer)).toEqual([
      [id(1), 'done'],
      [id(2), 'escalated'],
      [id(3), 'claimed'],
      [id(4), 'not ready'],
    ]);
  });

  it('counts a ticket whose only Claim is a Stale Claim as unclaimed, and shows that Claim as stale', async () => {
    const stale = claimOf(id(1), 4242);
    const layer = setup([ticket(1), ticket(2, { hitl: 'yes' })], { claims: [stale, claimOf(id(2), 4243)] });

    const lines = await Effect.runPromise(ticketStatuses({}).pipe(Effect.provide(layer)));

    expect(
      lines.map((line) =>
        line.status === 'unreadable' ? [] : [line.ticket.id, line.status, line.claim, line.staleClaim]
      )
    ).toEqual([
      [id(1), 'eligible', undefined, stale],
      [id(2), 'not ready', undefined, claimOf(id(2), 4243)],
    ]);
  });

  it('lists only the tickets of the Project when a Project is given', async () => {
    const layer = setup([ticket(1), ticket(2, { project: web }), ticket(3)]);

    expect(await statusesOf(layer, { project: billing })).toEqual([
      [id(1), 'eligible'],
      [id(3), 'eligible'],
    ]);
  });

  it('resolves a blocker of another Project when a Project is given', async () => {
    const layer = setup([ticket(1, { project: web, doneInSource: true }), ticket(2, { blockedBy: [id(1)] })]);

    expect(await statusesOf(layer, { project: billing })).toEqual([[id(2), 'eligible']]);
  });

  it('shows done for a ticket that the Ledger records as done while its file is still open, and unblocks its dependent', async () => {
    const layer = setup([ticket(1), ticket(2, { blockedBy: [id(1)] })], { done: [id(1)] });

    expect(await statusesOf(layer)).toEqual([
      [id(1), 'done'],
      [id(2), 'eligible'],
    ]);
  });
});

// The unreadable tickets of a folder, one for each reason.
const unreadable = [
  UnreadableTicket.make({ name: 'README.md', reason: 'no numeric prefix' }),
  UnreadableTicket.make({
    name: '07-broken.md',
    id: id(7),
    reason: 'unparseable front matter',
    detail: 'it has no closing `---`',
  }),
  UnreadableTicket.make({ name: '08-unknown-kind.md', id: id(8), reason: 'invalid hint', detail: 'Expected a kind at ["kind"]' }),
];

describe('ticketStatuses, unreadable tickets and blockers', () => {
  it('lists every unreadable ticket under the Ticket Status unreadable, with its reason, after the tickets', async () => {
    const layer = setup([ticket(1)], { unreadable });

    const lines = await Effect.runPromise(ticketStatuses({}).pipe(Effect.provide(layer)));

    expect(lines.map((line) => (line.status === 'unreadable' ? [line.status, line.unreadable] : [line.status]))).toEqual([
      ['eligible'],
      ['unreadable', unreadable[0]],
      ['unreadable', unreadable[1]],
      ['unreadable', unreadable[2]],
    ]);
  });

  it('lists the unreadable tickets whatever the Project', async () => {
    const layer = setup([ticket(1)], { unreadable });

    expect(await statusesOf(layer, { project: web })).toEqual([
      ['README.md', 'unreadable'],
      ['07-broken.md', 'unreadable'],
      ['08-unknown-kind.md', 'unreadable'],
    ]);
  });

  it('shows which blockers of a blocked ticket are open and which are unresolved', async () => {
    const layer = setup(
      [
        ticket(1, { hitl: 'yes' }),
        ticket(2, { doneInSource: true }),
        ticket(3, { blockedBy: [id(1), id(2), id(9), formatTicketId('folder', 'A title')] }),
      ],
    );

    const lines = await Effect.runPromise(ticketStatuses({}).pipe(Effect.provide(layer)));

    expect(lines.flatMap((line) => (line.status === 'blocked' ? [[line.ticket.id, line.blockers]] : []))).toEqual([
      [id(3), { open: [id(1)], unresolved: [id(9), formatTicketId('folder', 'A title')] }],
    ]);
  });

  it('shows the unresolved blockers of a ticket that is not blocked, each blocker once', async () => {
    const layer = setup([ticket(1), ticket(2, { hitl: 'yes', blockedBy: [id(1), id(9), id(9)] })]);

    expect(await printed(layer)).toEqual([
      'folder:1  Ticket 1  eligible',
      'folder:2  Ticket 2  not ready  (HITL: yes)  (Blockers: unresolved folder:9)',
    ]);
  });

  it('does not count a blocker that the Source finds by its identity as done as outstanding', async () => {
    // Like the Linear Source, this Source leaves done tickets out of a read of many,
    // and finds them by identity.
    const done = ticket(1, { doneInSource: true });
    const open = ticket(2, { blockedBy: [id(1), id(9)] });
    const source = Effect.runSync(TicketSource.pipe(Effect.provide(fakeSource([done, open]))));
    const layer = Layer.mergeAll(
      Layer.succeed(TicketSource, { ...source, getManyBy: () => Effect.succeed([open]) }),
      makeLedgerMemory().layer,
      ClassifierUnavailable
    );

    const lines = await Effect.runPromise(ticketStatuses({}).pipe(Effect.provide(layer)));

    expect(lines.flatMap((line) => (line.status === 'blocked' ? [line.blockers] : []))).toEqual([
      { open: [], unresolved: [id(9)] },
    ]);
  });

  it('counts a blocker of another Project that the Source finds by its identity as open', async () => {
    const layer = setup([ticket(1, { project: web, hitl: 'yes' }), ticket(2, { blockedBy: [id(1)] })]);

    const lines = await Effect.runPromise(ticketStatuses({ project: billing }).pipe(Effect.provide(layer)));

    expect(lines.flatMap((line) => (line.status === 'blocked' ? [line.blockers] : []))).toEqual([
      { open: [id(1)], unresolved: [] },
    ]);
  });
});

describe('showStatus', () => {
  it('prints the identity, the Title, and the Ticket Status of every ticket', async () => {
    const layer = setup([ticket(1, { doneInSource: true }), ticket(2)]);

    expect(await printed(layer)).toEqual(['folder:1  Ticket 1  done', 'folder:2  Ticket 2  eligible']);
  });

  it('aligns the Title and Ticket Status columns across tickets', async () => {
    const layer = setup([ticket(1, { title: 'Short' }), ticket(12, { title: 'A longer title', blockedBy: [id(1)] })]);

    expect(await printed(layer)).toEqual([
      'folder:1   Short           eligible',
      'folder:12  A longer title  blocked  (Blockers: open folder:1)',
    ]);
  });

  it('prints the Engine, the Runner, the process, and the host of the Claim of a claimed ticket', async () => {
    const layer = setup([ticket(3)], { claims: [claimOf(id(3))] });

    expect(await printed(layer)).toEqual([
      'folder:3  Ticket 3  claimed  (Claim: Engine engine-1234, Runner engine-1234:runner-a, process 1, host memory)',
    ]);
  });

  it('prints the holder of a Stale Claim, marked stale, with the Ticket Status the ticket has without it', async () => {
    const layer = setup([ticket(3), ticket(4, { blockedBy: [id(9)] })], {
      claims: [claimOf(id(3), 4242), Claim.make({ ticket: id(4), engine, process: 4243, host: 'memory' })],
    });

    expect(await printed(layer)).toEqual([
      'folder:3  Ticket 3  eligible  (Stale Claim: Engine engine-1234, Runner engine-1234:runner-a, process 4242, host memory)',
      'folder:4  Ticket 4  blocked  (Stale Claim: Engine engine-1234, no Runner yet, process 4243, host memory)  (Blockers: unresolved folder:9)',
    ]);
  });

  it('prints a Stale Claim left on an escalated ticket with its Escalation', async () => {
    const layer = setup([ticket(5)], { claims: [claimOf(id(5), 4242)], escalations: [escalationOf(id(5))] });

    expect(await printed(layer)).toEqual([
      'folder:5  Ticket 5  escalated  (Stale Claim: Engine engine-1234, Runner engine-1234:runner-a, process 4242, host memory)  (Escalation: strategy failure: step 2, verdict other than pass, 2 attempts, Ticket Worktree /repo/.sandcastle/worktrees/ticket-5)',
    ]);
  });

  it('prints a Claim that has no Runner yet', async () => {
    const claim = Claim.make({ ticket: id(3), engine, process: 1, host: 'memory' });
    const layer = setup([ticket(3)], { claims: [claim] });

    expect(await printed(layer)).toEqual([
      'folder:3  Ticket 3  claimed  (Claim: Engine engine-1234, no Runner yet, process 1, host memory)',
    ]);
  });

  it('prints the reason, the attempt count, and the Ticket Worktree of an escalated ticket', async () => {
    const layer = setup([ticket(5)], { escalations: [escalationOf(id(5))] });

    expect(await printed(layer)).toEqual([
      'folder:5  Ticket 5  escalated  (Escalation: strategy failure: step 2, verdict other than pass, 2 attempts, Ticket Worktree /repo/.sandcastle/worktrees/ticket-5)',
    ]);
  });

  it('prints an escalated ticket of the in-place Workspace, which holds no Ticket Worktree, as in place', async () => {
    const inPlace = Escalation.make({ ticket: id(5), reason: 'check failure', attempts: 1 });
    const layer = setup([ticket(5)], { escalations: [inPlace] });

    expect(await printed(layer)).toEqual([
      'folder:5  Ticket 5  escalated  (Escalation: check failure, 1 attempt, in place)',
    ]);
  });

  it('prints the session of the Agent that failed, when the Escalation holds one', async () => {
    const withSession = Escalation.make({
      ticket: id(5),
      reason: 'strategy failure: step 1, Harness error',
      attempts: 1,
      session: 'session-5',
    });
    const layer = setup([ticket(5)], { escalations: [withSession] });

    expect(await printed(layer)).toEqual([
      'folder:5  Ticket 5  escalated  (Escalation: strategy failure: step 1, Harness error, 1 attempt, in place, session session-5)',
    ]);
  });

  it('prints each unreadable ticket with its reason, and a dash for a file with no identity', async () => {
    const layer = setup([ticket(1)], { unreadable });

    expect(await printed(layer)).toEqual([
      'folder:1  Ticket 1            eligible',
      '-         README.md           unreadable  (no numeric prefix)',
      'folder:7  07-broken.md        unreadable  (unparseable front matter: it has no closing `---`)',
      'folder:8  08-unknown-kind.md  unreadable  (invalid hint: Expected a kind at ["kind"])',
    ]);
  });

  it('prints a folder and a ticket file that cannot be read, with the reason', async () => {
    const layer = setup([ticket(1)], {
      unreadable: [
        UnreadableTicket.make({
          name: 'web/',
          reason: 'folder cannot be read',
          detail: 'PermissionDenied: FileSystem.readDirectory (/repo/tickets/web)',
        }),
        UnreadableTicket.make({
          name: '02-locked.md',
          id: id(2),
          reason: 'file cannot be read',
          detail: 'PermissionDenied: FileSystem.readFile (/repo/tickets/02-locked.md)',
        }),
      ],
    });

    expect(await printed(layer)).toEqual([
      'folder:1  Ticket 1      eligible',
      '-         web/          unreadable  (folder cannot be read: PermissionDenied: FileSystem.readDirectory (/repo/tickets/web))',
      'folder:2  02-locked.md  unreadable  (file cannot be read: PermissionDenied: FileSystem.readFile (/repo/tickets/02-locked.md))',
    ]);
  });

  it('prints the open and the unresolved blockers of a blocked ticket', async () => {
    const layer = setup([ticket(1, { hitl: 'yes' }), ticket(3, { blockedBy: [id(1), id(9)] }), ticket(4, { blockedBy: [id(1)] })]);

    expect(await printed(layer)).toEqual([
      'folder:1  Ticket 1  not ready  (HITL: yes)',
      'folder:3  Ticket 3  blocked  (Blockers: open folder:1; unresolved folder:9)',
      'folder:4  Ticket 4  blocked  (Blockers: open folder:1)',
    ]);
  });

  it('prints that no ticket is in scope', async () => {
    expect(await printed(setup([]))).toEqual(['No tickets are in scope']);
  });
});

// A classified Source. The fake Classifier counts its calls; status must never
// make one. A record holds against the ticket's text, the fingerprint, and, for a
// blocked one, the names of the done tickets.
const fingerprint = 'fake-classifier-1';

const countingClassifier = () => {
  const calls: number[] = [];
  const layer = Layer.succeed(Classifier, {
    fingerprint,
    classify: (open) =>
      Effect.sync(() => {
        calls.push(open.length);
        return open.map(({ name }) => ({ name, classification: 'ready' as const, reason: 'judged' }));
      }),
  });
  return { layer, calls };
};

const textTicket = (value: number, text: string, fields: Record<string, unknown> = {}) =>
  ticket(value, { name: `0${value}-ticket.md`, text, ...fields });

const recordOf = (
  of: Ticket,
  classification: Classification,
  reason: string,
  { doneNames = [], text = of.text }: { readonly doneNames?: readonly string[]; readonly text?: string } = {}
) =>
  ClassificationRecord.make({
    ticket: of.id,
    classification,
    reason,
    textHash: textHashOf(text),
    doneHash: classification === 'blocked' ? doneHashOf(doneNames) : undefined,
    fingerprint,
    classifiedAt: DateTime.makeUnsafe(0),
  });

describe('ticketStatuses for a classified Source', () => {
  const done = textTicket(1, 'the done one', { doneInSource: true });
  const hitl = textTicket(2, 'needs a decision');
  const blocked = textTicket(3, 'waits for 09');
  const fresh = textTicket(4, 'never classified');
  const edited = textTicket(5, 'edited since');
  // The rule-based reading would hold this one as not ready; ready stands in for it.
  const ready = textTicket(6, 'ready work', { hitl: 'yes', blockedBy: [id(9)] });
  const records = [
    recordOf(hitl, 'hitl', 'it asks the user to choose a database'),
    recordOf(blocked, 'blocked', '09 is not among the done tickets', { doneNames: ['01-ticket.md'] }),
    recordOf(edited, 'ready', 'nothing holds it', { text: 'before the edit' }),
    recordOf(ready, 'ready', 'nothing holds it'),
  ];

  it('shows not ready, blocked, and unclassified from the Classifications that hold, with their reasons', async () => {
    const classifier = countingClassifier();
    const layer = setup([done, hitl, blocked, fresh, edited, ready], {
      classifications: records,
      classifier: classifier.layer,
    });

    expect(await printed(layer, { classify: true })).toEqual([
      'folder:1  Ticket 1  done',
      'folder:2  Ticket 2  not ready  (Classification: HITL, it asks the user to choose a database)',
      'folder:3  Ticket 3  blocked  (Classification: blocked, 09 is not among the done tickets)',
      'folder:4  Ticket 4  unclassified  (Classification: none that holds)',
      'folder:5  Ticket 5  unclassified  (Classification: none that holds)',
      'folder:6  Ticket 6  eligible  (Blockers: unresolved folder:9)',
    ]);
  });

  it('never calls the Classifier, and leaves the records in the Ledger as they are', async () => {
    const classifier = countingClassifier();
    const ledger = makeLedgerMemory();
    for (const record of records) {
      ledger.classifications.set(record.ticket, record);
    }
    const layer = Layer.mergeAll(fakeSource([done, hitl, blocked, fresh, edited, ready]), ledger.layer, classifier.layer);

    await Effect.runPromise(ticketStatuses({ classify: true }).pipe(Effect.provide(layer)));

    expect(classifier.calls).toEqual([]);
    expect([...ledger.classifications.values()]).toEqual(records);
  });

  it('shows a blocked Classification as unclassified once the done tickets change', async () => {
    const layer = setup([done, textTicket(7, 'the done one too', { doneInSource: true }), blocked], {
      classifications: records,
    });

    expect(await statusesOf(layer, { classify: true })).toEqual([
      [id(1), 'done'],
      [id(7), 'done'],
      [id(3), 'unclassified'],
    ]);
  });

  it('shows a claimed ticket as claimed, before unclassified', async () => {
    const layer = setup([fresh], { claims: [claimOf(id(4))] });

    expect(await statusesOf(layer, { classify: true })).toEqual([[id(4), 'claimed']]);
  });

  it('keeps the rule-based reading, and ignores the records, for a Source that is not classified', async () => {
    const layer = setup([hitl, blocked, ready], { classifications: records });

    expect(await statusesOf(layer)).toEqual([
      [id(2), 'eligible'],
      [id(3), 'eligible'],
      [id(6), 'not ready'],
    ]);
  });
});
