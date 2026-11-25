import { Console, Effect, Queue, Ref, Stream } from 'effect';

import type { Runner } from '~/Core/Shared/Domain/Entities/Runner';
import { defaultPollInterval, defaultWorkspace, type Workspace } from '~/Core/Shared/Domain/EngineConfig';
import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import type { EngineId } from '~/Core/Shared/Domain/Properties/EngineId';
import type { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { endSaga } from '~/Core/Tickets/Application/Services/endSaga';
import { ConcurrencyNotInPlace } from '~/Core/Tickets/Domain/Exceptions/ConcurrencyNotInPlace';
import { Ledger } from '~/Core/Tickets/Ports/Ledger';
import { RunLog } from '~/Core/Tickets/Ports/RunLog';
import { WorktreeManager } from '~/Core/Tickets/Ports/WorktreeManager';

import { processTicket } from '../ProcessTicket/processTicket';
import type { RunEngineCommand } from './command';
import { createEngine } from './createEngine';
import { ensureWorktreesWritable } from './ensureWorktreesWritable';
import { makeIdleClock } from './idleClock';
import { printRunLog } from './printRunLog';
import { reportHeld } from './reportHeld';
import { reportUnreadable } from './reportUnreadable';
import { requireCleanRoot } from './requireCleanRoot';
import { ticketStream } from './ticketStream';

// On exit the Engine ends the saga of the Claims it holds, and only of those. The
// end state it reports follows the Ledger: done, escalated, or released. It removes
// the record of a Claim only once that report succeeds. A record whose report
// failed stays: once the Engine has exited, it is a Stale Claim, which a later run
// finishes. The Claims of other Engines stay in place.
const endOwnClaim = (ticket: TicketId) =>
  endSaga(ticket).pipe(
    Effect.catchTags({
      TicketEventNotReported: (error) =>
        Console.error(`Failed to report the end of ticket ${ticket} after the run, so its Claim stays in the Ledger`, error),
      LedgerError: (error) => Console.error(`Failed to end the Claim on ticket ${ticket} after the run`, error),
    })
  );

const endOwnClaims = (engine: EngineId) =>
  Ledger.pipe(
    Effect.flatMap((ledger) => ledger.ticketsClaimedBy(engine)),
    Effect.flatMap((tickets) => Effect.forEach(tickets, endOwnClaim, { discard: true })),
    Effect.catchTag('LedgerError', (error) => Console.error('Failed to release the Claims of the Engine after the run', error))
  );

// The run once its Concurrency and Workspace are settled.
type SettledRun = RunEngineCommand & { readonly concurrency: number; readonly workspace: Workspace };

const runTickets = Effect.fnUntraced(function* ({
  project,
  limit,
  concurrency,
  workspace,
  watch = false,
  idleTimeout,
  pollInterval = defaultPollInterval,
  check,
  commit,
  skipVerify,
  classify = false,
}: SettledRun) {
  const root = yield* RepositoryRoot;
  const runLog = yield* RunLog;
  // In place needs no worktrees directory.
  if (workspace === 'worktree') {
    yield* ensureWorktreesWritable(root);
  }
  const engine = yield* createEngine;
  yield* reportUnreadable(project);
  const availableRunners = yield* Queue.unbounded<Runner>();
  yield* Queue.offerAll(
    availableRunners,
    Array.from({ length: concurrency }, () => engine.spawn())
  );
  // A Watch halts only after an idle timeout that is set. A Drain ends as soon as
  // the Engine is Idle, so no idle timeout applies to it.
  const clock = yield* makeIdleClock(watch ? idleTimeout : undefined);
  const endedIdle = yield* Ref.make(false);
  const onIdle = Console.log('The Engine is Idle, so the Drain ends').pipe(Effect.andThen(Ref.set(endedIdle, true)));
  // In place, the Repository Root must be clean before each ticket. With Ticket
  // Worktrees, every Agent commits in a worktree of its own, so the Repository Root
  // is left as it is.
  const worktrees = yield* WorktreeManager;
  const cleanRootCheck = workspace === 'in-place' ? requireCleanRoot(worktrees, root) : Effect.void;
  const tickets = ticketStream(engine.id, {
    project,
    clock,
    pollInterval,
    watch,
    onIdle,
    cleanRootCheck,
    classify,
  });
  const limitedTickets = limit === undefined ? tickets : tickets.pipe(Stream.take(limit));
  yield* Effect.annotateCurrentSpan({
    'engine.id': engine.id,
    'engine.concurrency': concurrency,
    'engine.limit': limit ?? -1,
    'engine.watch': watch,
  });
  // With Concurrency one, each Agent's session streams live in the terminal. Above
  // one, the sessions would interleave, so only their log files are written, and a
  // line per Runner marks when each ticket starts and when it ends.
  const live = concurrency === 1;
  yield* limitedTickets.pipe(
    Stream.mapEffect(
      (ticket) =>
        Effect.acquireUseRelease(
          Queue.take(availableRunners),
          (runner) =>
            Effect.gen(function* () {
              yield* Console.log(`${ticket.label} is taken into the runner ${runner.id}`);
              yield* processTicket({
                ticket,
                runnerId: runner.id,
                check,
                commit,
                live,
                runLog: runLog.path,
                ...(skipVerify === undefined ? {} : { skipVerify }),
              });
            }).pipe(
              // The end line comes on every exit, an interrupt included.
              Effect.ensuring(Console.log(`${ticket.label} leaves the runner ${runner.id}`)),
              Effect.ensuring(clock.onDone)
            ),
          (runner) => Queue.offer(availableRunners, runner).pipe(Effect.asVoid)
        ),
      { concurrency, unordered: true }
    ),
    Stream.runDrain,
    Effect.raceFirst(clock.awaitTimeout),
    Effect.catchTag('EngineIdleTimeout', (error) => Console.log(error.message)),
    Effect.ensuring(endOwnClaims(engine.id))
  );
  // Once its own Claims have ended, a Drain that ended Idle lists what it held back.
  if (yield* Ref.get(endedIdle)) {
    yield* reportHeld({ project, classify });
  }
});

export const runEngine = Effect.fn('engine.run')(function* (command: RunEngineCommand) {
  // In place, every Runner would share the Repository Root, so the run fails
  // before it touches anything.
  const { concurrency = 1, workspace = defaultWorkspace } = command;
  if (workspace === 'in-place' && concurrency > 1) {
    return yield* new ConcurrencyNotInPlace({ concurrency });
  }
  // The run starts with the folder of its Run Log, and prints the Run Log on every
  // exit, a failure or an interruption included.
  const runLog = yield* RunLog;
  yield* runLog.prepare;
  return yield* runTickets({ ...command, concurrency, workspace }).pipe(Effect.ensuring(printRunLog));
});
