import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { hostname } from 'node:os';
import { Config, Console, Effect, Layer, Option, Schema } from 'effect';
import { Argument, Command, Flag } from 'effect/unstable/cli';

import { init, initReport } from '~/config/init';
import { EngineFileConfigLive } from '~/config/layer';
import { locateQueue, queueLine, runLogsDir } from '~/config/queue';
import {
  checkConfig,
  commitConfig,
  EngineConfig,
  engineConfig,
  idleTimeoutConfig,
  isClassified,
  type LocatedTicketSource,
  pollIntervalConfig,
  resolveTicketSource,
  TicketSourceTag,
  type Workspace,
  workspaceConfig,
} from '~/Core/Shared/Domain/EngineConfig';
import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import { retryTicket } from '~/Core/Tickets/Application/UseCases/RetryTicket/retryTicket';
import { retrySourceOf } from '~/Core/Tickets/Application/UseCases/RetryTicket/retrySource';
import { RepositoryRootLive } from '~/Core/Tickets/Application/UseCases/RunEngine/repositoryRoot';
import { runEngine } from '~/Core/Tickets/Application/UseCases/RunEngine/runEngine';
import { showStatus } from '~/Core/Tickets/Application/UseCases/ShowStatus/showStatus';
import { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';
import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { ConcurrencyNotInPlace } from '~/Core/Tickets/Domain/Exceptions/ConcurrencyNotInPlace';
import { TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { QueueNotFound } from '~/Core/Tickets/Domain/Exceptions/QueueNotFound';
import { RepositoryRootDirty } from '~/Core/Tickets/Domain/Exceptions/RepositoryRootDirty';
import { RepositoryRootNotFound } from '~/Core/Tickets/Domain/Exceptions/RepositoryRootNotFound';
import { RunLogError } from '~/Core/Tickets/Domain/Exceptions/RunLogError';
import { TicketNotEscalated } from '~/Core/Tickets/Domain/Exceptions/TicketNotEscalated';
import { TicketNotOfSource } from '~/Core/Tickets/Domain/Exceptions/TicketNotOfSource';
import { ConfiguredHarnessesLive } from '~/Infrastructure/Shared/HarnessSelector/configured';
import { makeTracingLayer } from '~/Infrastructure/Shared/Tracing/otlp';
import { ClassifierAgentSdkLive } from '~/Infrastructure/Tickets/Classifier/agentSdk';
import { LedgerFolderLive } from '~/Infrastructure/Tickets/Ledger/folder';
import { RunLogFolderLive } from '~/Infrastructure/Tickets/RunLog/folder';
import { StrategySelectorLive } from '~/Infrastructure/Tickets/StrategySelector/configured';
import { liveTicketSource } from '~/Infrastructure/Tickets/TicketSource/fromSource';
import { WorktreeManagerInPlaceLive } from '~/Infrastructure/Tickets/WorktreeManager/inPlace';
import { WorktreeManagerLive } from '~/Infrastructure/Tickets/WorktreeManager/sandcastle';

const TracingLive = Layer.unwrap(
  engineConfig.pipe(Effect.map((config) => makeTracingLayer(Option.fromNullishOr(config.otlpTraceUrl))))
);

const AppLive = Layer.mergeAll(
  StrategySelectorLive,
  ConfiguredHarnessesLive,
  LedgerFolderLive({ process: process.pid, host: hostname() }),
  ClassifierAgentSdkLive,
  TracingLive
).pipe(Layer.provideMerge(EngineFileConfigLive), Layer.provideMerge(RepositoryRootLive));

const Concurrency = Schema.Int.check(Schema.isGreaterThan(0));

// The Source a command uses, with its queue: the configured one, or the nearest
// queue at or above the folder where Rippls started.
const locatedSourceFor = (source: Option.Option<TicketSourceTag>) =>
  Effect.gen(function* () {
    const config = yield* EngineConfig;
    const resolved = yield* resolveTicketSource(config.source, Option.getOrUndefined(source));
    return yield* locateQueue(resolved, process.cwd());
  });

// The Worktree Manager of the Workspace. In place, the clean check ignores the
// untracked files of a folder Source's queue.
const worktreeManagerFor = (workspace: Workspace, located: LocatedTicketSource) =>
  RepositoryRoot.pipe(
    Effect.map((root) =>
      workspace === 'worktree'
        ? WorktreeManagerLive(root)
        : WorktreeManagerInPlaceLive(root, located._tag === 'folder' ? located.ticketsDir : undefined)
    )
  );

// The Run Log of this run, in the Repository Root, at one path for every Workspace.
const runLogFor = (located: LocatedTicketSource) =>
  RepositoryRoot.pipe(
    Effect.flatMap((root) => runLogsDir(located, root)),
    Effect.map(RunLogFolderLive)
  );

const ticketSourceFor = (source: Option.Option<TicketSourceTag>) =>
  Effect.gen(function* () {
    const config = yield* EngineConfig;
    return liveTicketSource(yield* locatedSourceFor(source), config.defaultKind);
  });

const engine = Command.make(
  'rippls',
  {
    limit: Flag.integer('limit').pipe(Flag.optional),
    concurrency: Flag.integer('concurrency').pipe(Flag.withSchema(Concurrency), Flag.withDefault(1)),
    // A run is a Drain unless it is a Watch. Only a Watch has an idle timeout.
    watch: Flag.boolean('watch').pipe(Flag.withDefault(false)),
    // The prompts tell each session to skip verify and the end-to-end run.
    skipVerify: Flag.boolean('skip-verify').pipe(Flag.withDefault(false)),
    idleTimeout: Flag.string('idle-timeout').pipe(
      Flag.withSchema(Schema.DurationFromString),
      Flag.withFallbackConfig(idleTimeoutConfig),
      Flag.optional
    ),
    pollInterval: Flag.string('poll-interval').pipe(
      Flag.withSchema(Schema.DurationFromString),
      Flag.withFallbackConfig(pollIntervalConfig)
    ),
  }
).pipe(
  // The Project and Source flags scope the Engine and `rippls status`, and may
  // stand before or after the subcommand. `rippls retry` reports to the Source
  // its ticket identity names; a Source flag there must name the same one.
  Command.withSharedFlags({
    source: Flag.choice('source', TicketSourceTag.literals).pipe(Flag.optional),
    project: Flag.string('project').pipe(Flag.withSchema(Project), Flag.optional),
  }),
  Command.withHandler(({ source, project, limit, concurrency, watch, skipVerify, idleTimeout, pollInterval }) =>
    Effect.gen(function* () {
      const config = yield* EngineConfig;
      const located = yield* locatedSourceFor(source);
      yield* Console.log(queueLine(located));
      const ticketSource = liveTicketSource(located, config.defaultKind);
      const check = yield* checkConfig;
      const commit = yield* commitConfig;
      const workspace = yield* workspaceConfig;
      const worktreeManager = yield* worktreeManagerFor(workspace, located);
      const runLog = yield* runLogFor(located);
      return yield* runEngine({
        project: Option.getOrUndefined(project),
        limit: Option.getOrUndefined(limit),
        concurrency,
        workspace,
        watch,
        idleTimeout: Option.getOrUndefined(idleTimeout),
        pollInterval,
        check,
        commit,
        skipVerify,
        classify: isClassified(located),
      }).pipe(Effect.provide(Layer.mergeAll(ticketSource, worktreeManager, runLog)));
    })
  )
);

const status = Command.make('status', {}, () =>
  Effect.gen(function* () {
    const { source, project } = yield* engine;
    const config = yield* EngineConfig;
    const located = yield* locatedSourceFor(source);
    return yield* showStatus({ project: Option.getOrUndefined(project), classify: isClassified(located) }).pipe(
      Effect.provide(liveTicketSource(located, config.defaultKind))
    );
  })
).pipe(Command.withDescription('Print every ticket in scope with its Ticket Status'));

const retry = Command.make(
  'retry',
  {
    ticket: Argument.string('ticket').pipe(
      Argument.withSchema(TicketId),
      Argument.withDescription('The identity of the escalated ticket, such as folder:4')
    ),
  },
  ({ ticket }) =>
    Effect.gen(function* () {
      const { source } = yield* engine;
      const named = yield* retrySourceOf(ticket, Option.getOrUndefined(source));
      const ticketSource = yield* ticketSourceFor(Option.some(named));
      return yield* retryTicket({ ticket }).pipe(Effect.provide(ticketSource));
    })
).pipe(Command.withDescription('Return an escalated ticket to unattended processing'));

const initCommand = Command.make(
  'init',
  {
    folder: Argument.string('path').pipe(
      Argument.withDescription('The folder to set up, relative to the Repository Root; the current folder without one'),
      Argument.optional
    ),
  },
  ({ folder }) =>
    init({ start: process.cwd(), folder: Option.getOrUndefined(folder), env: process.env }).pipe(
      Effect.flatMap((outcome) => Effect.forEach(initReport(outcome), (line) => Console.log(line), { discard: true }))
    )
).pipe(Command.withDescription('Create the Queue of a folder, and the Repository config if it is missing'));

const command = engine.pipe(Command.withSubcommands([status, retry, initCommand]));

const version = '0.0.2';

// `rippls init` reads no config, so it runs apart from the services of a run, which
// load the config files: a config that cannot be read does not stop it. `rippls
// --help` still lists it, and a form with flags before `init` runs it with them.
const setUp = Command.make('rippls').pipe(Command.withSubcommands([initCommand]));

// `--help` and `--version` print and stop before the CLI parses the flags or runs a
// handler, so they need none of the services of a run: they work outside a Git
// repository too. The CLI handles them ahead of `--wizard`, the one other built-in
// flag that runs a handler. Tokens after `--` are operands, not flags.
const PRINT_FLAGS = new Set(['--help', '-h', '--version', '-v']);

export const printsOnly = (args: ReadonlyArray<string>) => {
  const end = args.indexOf('--');
  return args.slice(0, end === -1 ? undefined : end).some((arg) => PRINT_FLAGS.has(arg));
};

const runCommand = Command.run(command, { version });

// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- help and version read no service of a run
const printCommand = runCommand as Effect.Effect<
  void,
  Effect.Error<typeof runCommand>,
  Layer.Success<typeof NodeServices.layer>
>;

export const program =
  process.argv[2] === 'init'
    ? Command.run(setUp, { version }).pipe(Effect.provide(NodeServices.layer))
    : printsOnly(process.argv.slice(2))
      ? printCommand.pipe(Effect.provide(NodeServices.layer))
      : runCommand.pipe(Effect.provide(AppLive.pipe(Layer.provideMerge(NodeServices.layer))));

// Errors whose message is written for the person who ran the command.
const isExplained = (error: unknown): error is Error =>
  error instanceof RepositoryRootNotFound ||
  error instanceof TicketNotEscalated ||
  error instanceof TicketNotOfSource ||
  error instanceof QueueNotFound ||
  error instanceof ConcurrencyNotInPlace ||
  error instanceof RepositoryRootDirty ||
  error instanceof ClassifierError ||
  error instanceof RunLogError;

const describeError = (error: unknown) =>
  error instanceof Config.ConfigError ? error.cause.message : isExplained(error) ? error.message : error;

// The first Ctrl-C interrupts the program, as the runtime does: the running session
// stops, the Engine ends the Claims it holds with no Escalation, and the Run Log is
// printed. A second Ctrl-C exits at once, so a Claim the Engine still holds stays
// in the Ledger as a Stale Claim for the next run.
const forceExitOnSecondInterrupt = () => {
  let interrupted = false;
  const onInterrupt = () => {
    if (interrupted) {
      process.exit(130);
    }
    interrupted = true;
    process.stderr.write('\nInterrupted; stopping the run (Ctrl-C again to force the exit)\n');
  };
  process.on('SIGINT', onInterrupt);
  return Effect.sync(() => process.removeListener('SIGINT', onInterrupt));
};

export const run = () => {
  const stopForcingExit = forceExitOnSecondInterrupt();
  program.pipe(
    Effect.tapError((error) => Effect.logError(describeError(error))),
    Effect.ensuring(stopForcingExit),
    NodeRuntime.runMain({ disableErrorReporting: true })
  );
};

