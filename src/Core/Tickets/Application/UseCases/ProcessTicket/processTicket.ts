import { Console, Effect, Option, Result } from 'effect';

import { defaultCheckConfig, defaultCommitConfig } from '~/Core/Shared/Domain/EngineConfig';
import type { HarnessRuntimeError } from '~/Core/Shared/Domain/Exceptions/HarnessRuntimeError';
import type { SlashCommandNotFound } from '~/Core/Shared/Domain/Exceptions/SlashCommandNotFound';
import { HarnessSelector } from '~/Core/Shared/Ports/HarnessSelector';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { EngineHalted } from '~/Core/Tickets/Domain/Exceptions/EngineHalted';
import type { WorktreeCommandError } from '~/Core/Tickets/Domain/Exceptions/WorktreeCommandError';
import type { PromptFacts } from '~/Core/Tickets/Domain/Services/promptTemplate';
import { Ledger } from '~/Core/Tickets/Ports/Ledger';
import { StrategySelector } from '~/Core/Tickets/Ports/StrategySelector';
import { TicketSource } from '~/Core/Tickets/Ports/TicketSource';
import { type Worktree, WorktreeManager } from '~/Core/Tickets/Ports/WorktreeManager';

import { checkTicketWorktree } from './checkTicketWorktree';
import { commitTicketWorktree } from './commitTicketWorktree';
import { harnessInWorktree } from './harnessInWorktree';
import type { ProcessTicketCommand } from './command';
import { prepareTicketWorktree } from './prepareTicketWorktree';

// A failed ticket keeps its content. The Ledger records the Escalation with the
// retained Ticket Worktree, the Source hears escalated, and only then is the Claim
// released. A report that fails is logged, and the Claim stays: the exit that
// follows the halt reports escalated again, and a later Engine that meets the
// record finishes it. The Engine then halts. A Workspace that is not retained, as
// the Repository Root in place, gives the Escalation no path and is left as it is;
// its Escalation holds the session of the Agent that failed instead. A known
// session is printed with the command that resumes it, in the Workspace where it ran.
const escalate = (ticket: Ticket, worktree: Worktree, reason: string, session?: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const source = yield* TicketSource;
    const retained = worktree.retained !== false;
    const escalation = yield* ledger.escalate(
      ticket.id,
      retained ? { reason, worktree: worktree.path } : { reason, ...(session === undefined ? {} : { session }) }
    );
    const kept = retained
      ? `its Ticket Worktree is retained at ${worktree.path}`
      : `its work stays at ${worktree.path} as it is`;
    yield* Console.error(
      `${ticket.label} failed (${reason}) and is escalated after ${escalation.attempts} attempt(s); ${kept}`
    );
    if (session !== undefined) {
      yield* Console.error(`Inspect or resume its session in ${worktree.path} with: claude --resume ${session}`);
    }
    yield* source.report(ticket.id, 'escalated').pipe(
      Effect.andThen(ledger.release(ticket.id)),
      Effect.catchTag('TicketEventNotReported', (error) =>
        Console.error(`Failed to report the escalation of ticket ${ticket.id}, so its Claim stays in the Ledger`, error)
      )
    );
    return yield* new EngineHalted({ ticketId: ticket.id, reason });
  });

// A prompt whose slash command the session does not list was never sent, so the
// ticket is not escalated: the Engine halts with the name of the command, and the
// exit that follows releases the Claim, so the ticket runs again once the command
// exists. What an earlier step, fix, or commit prompt changed stays in the
// Workspace as it is.
const haltOnMissingCommand = (ticket: Ticket, worktree: Worktree, error: SlashCommandNotFound) =>
  Console.error(
    `${ticket.label} needs the /${error.command} command, which the session does not have; the ticket is not escalated, and its Claim is released. Any work of an earlier prompt stays at ${worktree.path}`
  ).pipe(Effect.andThen(Effect.fail(new EngineHalted({ ticketId: ticket.id, reason: error.message }))));

// A ticket is done exactly when its work has landed. The Source hears done before
// the merge, so what it changes in the Ticket Worktree lands with the work; a
// report that fails is a failure of Ticket Processing. A failed merge halts the
// Engine with no done in the Ledger. Once the merge succeeds, the Ledger records
// done, the Source finishes what it could not do before the merge, and only then
// is the Claim released. A failure after the merge does not undo the work: it is
// logged, and the Claim stays, so the exit that follows completes the ticket on the
// Source again, and a later Engine that meets the record finishes it. In place,
// the merge does nothing: the work and the done move are already on the current
// branch.
const landDone = (ticket: Ticket, worktree: Worktree) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const source = yield* TicketSource;
    const worktrees = yield* WorktreeManager;
    const afterMerge = yield* source
      .reportDone(ticket.id, worktree)
      .pipe(Effect.catchTag('TicketEventNotReported', () => escalate(ticket, worktree, 'done report failure')));
    // The Worktree Manager narrates the merge, since only it knows whether there
    // is one: in place there is none.
    yield* Effect.suspend(() => worktrees.mergeAndClose(worktree)).pipe(
      Effect.retry({ times: 1 }),
      Effect.catchTag('WorktreeCloseError', () =>
        Effect.fail(new EngineHalted({ ticketId: ticket.id, reason: 'worktree close failure' }))
      )
    );
    yield* ledger.recordDone(ticket.id);
    yield* Console.log(`${ticket.label} is done`);
    yield* afterMerge.pipe(
      Effect.andThen(ledger.release(ticket.id)),
      Effect.catchTag('TicketEventNotReported', (error) =>
        Console.error(
          `${ticket.label} could not be completed on the Source after the merge, so its Claim stays in the Ledger`,
          error
        )
      )
    );
  });

// Whether a step after the Strategy passed, and the session of the Agent that
// failed it, when the Harness told it.
type PostCondition = { readonly passed: boolean; readonly session?: string };

// A step after the Strategy that the Worktree Manager or the Harness cannot carry
// out fails as its post-condition does: the error is logged and the step does not
// pass. A slash command that the session does not list is no such failure.
const failingOn =
  (messages: { readonly worktree: string; readonly harness: string }) =>
  <R>(step: Effect.Effect<boolean, WorktreeCommandError | HarnessRuntimeError | SlashCommandNotFound, R>) =>
    step.pipe(
      Effect.map((passed): PostCondition => ({ passed })),
      Effect.catchTags({
        WorktreeCommandError: () => Console.error(messages.worktree).pipe(Effect.as<PostCondition>({ passed: false })),
        HarnessRuntimeError: ({ session }) =>
          Console.error(messages.harness).pipe(
            Effect.as<PostCondition>({ passed: false, ...(session === undefined ? {} : { session }) })
          ),
      })
    );

export const processTicket = ({
  ticket,
  runnerId,
  check = defaultCheckConfig,
  commit = defaultCommitConfig,
  live = false,
  runLog,
  skipVerify = false,
}: ProcessTicketCommand) =>
  Effect.gen(function* () {
    const harnessSelector = yield* HarnessSelector;
    const harness = yield* harnessSelector.select;
    yield* Effect.annotateCurrentSpan('harness', harness.name);
    const ledger = yield* Ledger;
    const strategies = yield* StrategySelector;
    yield* ledger.assignRunner(ticket.id, runnerId).pipe(Effect.withSpan('runner.claim'));
    const strategy = yield* strategies.select(ticket.kind);
    yield* Effect.annotateCurrentSpan('strategy', strategy.name);
    yield* Console.log(
      `${ticket.label} is processed by '${strategy.name}' strategy and '${harness.name}' harness using '${harness.model}'`
    );
    // A directory that is not the expected worktree stays so: it gets no second
    // try, no Agent runs in it, and the halt names what was found.
    const worktree = yield* prepareTicketWorktree({ ticket }).pipe(
      Effect.retry({ times: 1, while: (error) => error._tag === 'WorktreeCreationError' }),
      Effect.catchTags({
        WorktreeCreationError: () =>
          Effect.fail(new EngineHalted({ ticketId: ticket.id, reason: 'worktree creation failure' })),
        WorktreeNotExpected: (error) => Effect.fail(new EngineHalted({ ticketId: ticket.id, reason: error.message })),
      })
    );
    // Only the Worktree Manager knows the branch, so the preparation is logged once it returns.
    yield* Console.log(`${ticket.label} works in its Workspace on branch ${worktree.branch} at ${worktree.path}`);
    const worktreeHarness = harnessInWorktree(harness, worktree.path, live);
    const haltOnMissing = (error: SlashCommandNotFound) => haltOnMissingCommand(ticket, worktree, error);
    // What the prompts tell the session: the ticket's file, the commit HEAD names
    // before the session, which its review starts from, the Run Log, and whether to
    // verify. A Workspace whose HEAD cannot be read escalates before any Agent runs.
    const source = yield* TicketSource;
    const worktrees = yield* WorktreeManager;
    const baseCommit = yield* worktrees.head(worktree).pipe(
      Effect.catchTag('WorktreeCommandError', () =>
        Console.error(`${ticket.label} could not read the commit HEAD names in its Workspace`).pipe(
          Effect.andThen(escalate(ticket, worktree, 'base commit failure'))
        )
      )
    );
    const file = yield* source.locate(ticket.id, worktree);
    const facts: PromptFacts = {
      ...Option.match(file, { onNone: () => ({}), onSome: (found) => ({ file: found }) }),
      ...Option.match(baseCommit, { onNone: () => ({}), onSome: (commit) => ({ baseCommit: commit }) }),
      runLog,
      skipVerify,
    };
    const outcome = yield* strategy
      .run(ticket, worktreeHarness, facts)
      .pipe(Effect.withSpan('strategy.run', { attributes: { harness: harness.name, strategy: strategy.name } }));
    if (Result.isFailure(outcome)) {
      const failure = outcome.failure;
      return yield* failure._tag === 'SlashCommandNotFound'
        ? haltOnMissing(failure)
        : escalate(ticket, worktree, failure.message, failure.session);
    }
    // A check command that cannot run, or a fix the Harness cannot carry out, fails
    // the check as a failing command does.
    const checked = yield* checkTicketWorktree(ticket, worktree, worktreeHarness, check).pipe(
      failingOn({
        worktree: `${ticket.label} could not run its check command`,
        harness: `${ticket.label} could not send the fix prompt to the Harness`,
      }),
      Effect.catchTag('SlashCommandNotFound', haltOnMissing)
    );
    if (!checked.passed) {
      return yield* escalate(ticket, worktree, 'check failure', checked.session);
    }
    // The commit is a post-condition: a worktree still dirty after the commit
    // prompt, one whose state cannot be read, or a commit prompt the Harness fails
    // on fails Ticket Processing as a failed check does, with no fix attempt.
    const committed = yield* commitTicketWorktree(ticket, worktree, worktreeHarness, commit, facts).pipe(
      failingOn({
        worktree: `${ticket.label} could not read whether its worktree is clean`,
        harness: `${ticket.label} could not send the commit prompt to the Harness`,
      }),
      Effect.catchTag('SlashCommandNotFound', haltOnMissing)
    );
    if (!committed.passed) {
      return yield* escalate(ticket, worktree, 'commit failure', committed.session);
    }
    yield* landDone(ticket, worktree);
  }).pipe(
    Effect.withSpan('runner.run', {
      attributes: {
        'ticket.id': ticket.id,
        'ticket.kind': ticket.kind,
        'runner.id': runnerId,
      },
    })
  );
