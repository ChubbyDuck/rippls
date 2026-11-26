import { Config, ConfigProvider, Context, DateTime, Duration, Effect, Option, Schema, SchemaGetter } from 'effect';

import { Hitl } from '../../Tickets/Domain/Entities/Ticket/properties/Hitl.ts';
import { Project } from '../../Tickets/Domain/Entities/Ticket/properties/Project.ts';
import { defaultTicketKind, TicketKind } from '../../Tickets/Domain/Entities/Ticket/properties/TicketKind.ts';
import { type ModelDemand, modelGenerations, modelTiers } from '../Ports/Harness.ts';

import { HarnessName } from './Properties/HarnessName.ts';

export const defaultPollInterval = Duration.seconds(10);

// How long a Watch stays Idle before it ends. It has no default: a Watch with none
// never ends for being Idle.
export const idleTimeoutConfig = Config.duration('idleTimeout');

export const pollIntervalConfig = Config.duration('pollInterval').pipe(Config.withDefault(defaultPollInterval));

export const defaultKindConfig = Config.schema(TicketKind, 'defaultKind').pipe(Config.withDefault(defaultTicketKind));

export const HarnessPriority = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand('HarnessPriority'));

export type HarnessPriority = typeof HarnessPriority.Type;

// How a Harness runs its Agents: through the Agent SDK, which only Claude has, or
// through Sandcastle (see ADR-0007).
export const HarnessVia = Schema.Literals(['agent-sdk', 'sandcastle']);

export type HarnessVia = typeof HarnessVia.Type;

// The reasoning effort of an Agent on the Agent SDK.
export const AgentEffort = Schema.Literals(['low', 'medium', 'high', 'xhigh', 'max']);

export type AgentEffort = typeof AgentEffort.Type;

// The keys that only a Harness on the Agent SDK reads.
const agentSdkKeys = ['model', 'effort', 'executable'] as const;

// Claude runs on the Agent SDK unless its entry says otherwise; every other Harness
// runs through Sandcastle.
export const viaOf = (harness: { readonly name: HarnessName; readonly via?: HarnessVia }): HarnessVia =>
  harness.via ?? (harness.name === 'Claude' ? 'agent-sdk' : 'sandcastle');

const runsOnTheAgentSdk = Schema.makeFilter(
  (harness: { readonly name: HarnessName; readonly via?: HarnessVia } & Partial<Record<(typeof agentSdkKeys)[number], unknown>>) => {
    if (harness.via === 'agent-sdk' && harness.name !== 'Claude') {
      return { path: ['via'], issue: `Only Claude runs on the Agent SDK; ${harness.name} runs through Sandcastle` };
    }
    return viaOf(harness) === 'agent-sdk'
      ? undefined
      : agentSdkKeys
          .filter((key) => harness[key] !== undefined)
          .map((key) => ({ path: [key], issue: `"${key}" applies only to Claude on the Agent SDK` }));
  }
);

// One Harness of a rotation. `model`, `effort`, and `executable` (the path of the
// `claude` executable, which is otherwise the one on PATH) apply only to Claude on
// the Agent SDK.
export const ConfiguredHarness = Schema.Struct({
  name: HarnessName,
  priority: Schema.optionalKey(HarnessPriority),
  via: Schema.optionalKey(HarnessVia),
  model: Schema.optionalKey(Schema.NonEmptyString),
  effort: Schema.optionalKey(AgentEffort),
  executable: Schema.optionalKey(Schema.NonEmptyString),
}).check(runsOnTheAgentSdk);

export type ConfiguredHarness = typeof ConfiguredHarness.Type;

const hasConsistentPriorities = Schema.makeFilter((harnesses: readonly ConfiguredHarness[]) => {
  const weighted = harnesses.filter((harness) => harness.priority !== undefined);
  if (weighted.length === 0) {
    return undefined;
  }
  if (weighted.length !== harnesses.length) {
    return 'Either every harness has a priority or none do';
  }
  const highest = Math.max(...weighted.map((harness) => Number(harness.priority)));
  return weighted.filter((harness) => Number(harness.priority) === highest).length === 1
    ? undefined
    : 'Strict leadership requires a unique highest weight';
});

const ConfiguredHarnesses = Schema.NonEmptyArray(ConfiguredHarness).check(hasConsistentPriorities);

const FrequencyName = Schema.Literals([
  'YEARLY',
  'MONTHLY',
  'WEEKLY',
  'DAILY',
  'HOURLY',
  'MINUTELY',
  'SECONDLY',
]);

const FrequencyCode = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }));

const WeekdayName = Schema.Literals(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

const IntOrInts = Schema.Union([Schema.Int, Schema.Array(Schema.Int)]);

const ByWeekday = Schema.Union([WeekdayName, Schema.Int, Schema.Array(Schema.Union([WeekdayName, Schema.Int]))]);

const ConfigDate = Schema.Union([Schema.Date, Schema.DateFromString]);

export const RecurrenceRule = Schema.Struct({
  freq: Schema.Union([FrequencyName, FrequencyCode]),
  dtstart: Schema.optionalKey(ConfigDate),
  interval: Schema.optionalKey(Schema.Int),
  wkst: Schema.optionalKey(Schema.Union([WeekdayName, Schema.Int])),
  count: Schema.optionalKey(Schema.Int),
  until: Schema.optionalKey(ConfigDate),
  tzid: Schema.optionalKey(Schema.String),
  bysetpos: Schema.optionalKey(IntOrInts),
  bymonth: Schema.optionalKey(IntOrInts),
  bymonthday: Schema.optionalKey(IntOrInts),
  byyearday: Schema.optionalKey(IntOrInts),
  byweekno: Schema.optionalKey(IntOrInts),
  byweekday: Schema.optionalKey(ByWeekday),
  byhour: Schema.optionalKey(IntOrInts),
  byminute: Schema.optionalKey(IntOrInts),
  bysecond: Schema.optionalKey(IntOrInts),
});

export type RecurrenceRule = typeof RecurrenceRule.Type;

const ClockTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):00$/));

const TimeWindowInput = Schema.Struct({
  freq: FrequencyName,
  from: ClockTime,
  to: ClockTime,
  tzid: Schema.optionalKey(Schema.String),
}).check(Schema.makeFilter((window: { readonly from: string; readonly to: string }) =>
  window.from === window.to ? 'from and to must differ' : undefined
));

const hoursInWindow = (fromHour: number, toHour: number): number[] => {
  const hours: number[] = [];
  for (let hour = fromHour; hour !== toHour; hour = (hour + 1) % 24) {
    hours.push(hour);
  }
  return hours.toSorted((left, right) => left - right);
};

const expandTimeWindow = (window: typeof TimeWindowInput.Type): RecurrenceRule => {
  const fromHour = Number.parseInt(window.from.slice(0, 2), 10);
  const toHour = Number.parseInt(window.to.slice(0, 2), 10);
  return {
    freq: window.freq,
    dtstart: DateTime.toDateUtc(DateTime.makeUnsafe(`2026-01-01T${window.from}:00.000Z`)),
    byhour: hoursInWindow(fromHour, toHour),
    tzid: window.tzid ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
};

const TimeWindowRule = TimeWindowInput.pipe(
  Schema.decodeTo(RecurrenceRule, {
    decode: SchemaGetter.transform(expandTimeWindow),
    encode: SchemaGetter.passthrough({ strict: false }),
  })
);

const ScheduledConfigValue = Schema.Struct({
  harnesses: ConfiguredHarnesses,
  rrule: RecurrenceRule,
});

const ScheduledFromWindow = Schema.Struct({
  harnesses: ConfiguredHarnesses,
  rule: TimeWindowRule,
}).pipe(
  Schema.decodeTo(ScheduledConfigValue, {
    decode: SchemaGetter.transform(({ harnesses, rule }) => ({ harnesses, rrule: rule })),
    encode: SchemaGetter.passthrough({ strict: false }),
  })
);

export const ScheduledConfig = Schema.Union([ScheduledFromWindow, ScheduledConfigValue]);

export type ScheduledConfig = typeof ScheduledConfig.Type;

const ScheduledConfigs = Schema.Array(ScheduledConfig);

export const TicketsDir = Schema.NonEmptyString.pipe(Schema.brand('TicketsDir'));

export type TicketsDir = typeof TicketsDir.Type;

export const TicketSourceTag = Schema.Literals(['folder', 'linear']);

export type TicketSourceTag = typeof TicketSourceTag.Type;

export const TicketSourceConfig = Schema.TaggedUnion({
  folder: {
    // The queue. Without it, the folder Source takes the nearest queue (see `locateQueue`).
    ticketsDir: Schema.optionalKey(TicketsDir),
    // The HITL of a folder ticket that states no HITL, no marker, and no Ticket
    // Kind, and no Marker. `yes` unless set; `no` suits a folder where every file is ready.
    defaultHitl: Schema.optionalKey(Hitl),
    // Whether the Classifier judges which tickets can run (see ADR-0006). On unless set.
    classify: Schema.optionalKey(Schema.Boolean),
  },
  linear: {
    teamId: Schema.NonEmptyString,
    apiKeyEnv: Schema.optionalKey(Schema.NonEmptyString),
    // Whether the Classifier judges which tickets can run (see ADR-0006). Off unless
    // set: Linear models readiness with workflow states and blockers with relations.
    classify: Schema.optionalKey(Schema.Boolean),
  },
});

export type TicketSourceConfig = typeof TicketSourceConfig.Type;

// Whether the Classifier judges which tickets of a Source can run: as configured,
// else on for the folder Source and off for Linear (see ADR-0006).
export const isClassified = (source: TicketSourceConfig): boolean => source.classify ?? source._tag === 'folder';

export type FolderSourceConfig = Extract<TicketSourceConfig, { readonly _tag: 'folder' }>;

export type LinearSourceConfig = Extract<TicketSourceConfig, { readonly _tag: 'linear' }>;

// A Source whose queue is known: a folder Source with its tickets folder, configured
// or found by the lookup, or a Linear Source.
export type LocatedFolderSource = FolderSourceConfig & { readonly ticketsDir: TicketsDir };

export type LocatedTicketSource = LocatedFolderSource | LinearSourceConfig;

// Where all Agents for one Ticket perform its work: `in-place`, in the Repository Root
// itself on its current branch, or `worktree`, in a Ticket Worktree (see ADR-0005).
// In place allows a Concurrency of one.
export const Workspace = Schema.Literals(['in-place', 'worktree']);

export type Workspace = typeof Workspace.Type;

export const defaultWorkspace: Workspace = 'in-place';

export const workspaceConfig: Config.Config<Workspace> = Config.schema(Workspace, 'workspace').pipe(
  Config.withDefault(defaultWorkspace)
);

// The repository's own check command, which the Engine runs in the Workspace
// after the Strategy succeeds and before the merge. Its exit code is the verdict.
// A Project may override the command; a ticket without a Project, or of a Project
// without an override, uses `command`. With no command the check is skipped.
const CheckCommand = Schema.NonEmptyString.check(Schema.isTrimmed());

// A count of further attempts, such as fix attempts or retries.
const AttemptCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const CheckFileConfig = Schema.Struct({
  command: Schema.optionalKey(CheckCommand),
  projects: Schema.optionalKey(Schema.Record(Project, CheckCommand)),
  timeLimit: Schema.optionalKey(Schema.DurationFromString),
  fixAttempts: Schema.optionalKey(AttemptCount),
  fixPrompt: Schema.optionalKey(Schema.NonEmptyString),
});

export interface CheckConfig {
  readonly command?: string;
  readonly projects: Readonly<Record<Project, string>>;
  readonly timeLimit: Duration.Duration;
  readonly fixAttempts: number;
  readonly fixPrompt: string;
}

const defaultCheckTimeLimit = Duration.minutes(10);

const defaultFixAttempts = 1;

export const defaultFixPrompt =
  "The repository's check command failed on the work in this worktree. " +
  'Read its output below, find the cause, and fix the work so that the command passes. ' +
  'Leave the fix in this worktree.';

export const defaultCheckConfig: CheckConfig = {
  projects: {},
  timeLimit: defaultCheckTimeLimit,
  fixAttempts: defaultFixAttempts,
  fixPrompt: defaultFixPrompt,
};

export const checkConfig: Config.Config<CheckConfig> = Config.schema(CheckFileConfig, 'check').pipe(
  Config.map((check) => ({ ...defaultCheckConfig, ...check })),
  Config.withDefault(defaultCheckConfig)
);

// The check command for a ticket: the override of its Project, or the default.
export const checkCommandOf = (check: CheckConfig, project: Project | undefined): string | undefined =>
  (project === undefined ? undefined : check.projects[project]) ?? check.command;

// The model demand of a Harness run, as config writes it.
const ModelDemandConfig = Schema.Struct({
  tier: Schema.optionalKey(Schema.Literals(modelTiers)),
  fast: Schema.optionalKey(Schema.Boolean),
  generation: Schema.optionalKey(Schema.Literals(modelGenerations)),
});

// The prompt the Engine sends when the Workspace is dirty after the check, so
// that the work is committed whichever skill did it. The prompt is a template over
// the ticket (see `renderPrompt`); a model demand that is set replaces the default
// one whole.
export const CommitFileConfig = Schema.Struct({
  prompt: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(ModelDemandConfig),
});

export interface CommitConfig {
  readonly prompt: string;
  readonly model: ModelDemand;
}

export const defaultCommitPrompt =
  'Commit all the work in this worktree: every change, and every new file that Git does not ignore. ' +
  'Write a conventional commit message that names ticket {{id}}.';

export const defaultCommitConfig: CommitConfig = {
  prompt: defaultCommitPrompt,
  model: { fast: true, tier: 'low' },
};

export const commitConfig: Config.Config<CommitConfig> = Config.schema(CommitFileConfig, 'commit').pipe(
  Config.map((commit) => ({ ...defaultCommitConfig, ...commit })),
  Config.withDefault(defaultCommitConfig)
);

// The model and the reasoning effort of the Classifier, which runs on the Agent SDK
// whatever Harness does the work (see ADR-0006).
export const ClassifierFileConfig = Schema.Struct({
  model: Schema.optionalKey(Schema.NonEmptyString),
  effort: Schema.optionalKey(AgentEffort),
});

export interface ClassifierConfig {
  readonly model: string;
  readonly effort: AgentEffort;
}

// A small, cheap Model: the Classifier reads a few short texts and classifies them.
export const defaultClassifierConfig: ClassifierConfig = { model: 'haiku', effort: 'low' };

export const classifierConfig: Config.Config<ClassifierConfig> = Config.schema(ClassifierFileConfig, 'classifier').pipe(
  Config.map((classifier) => ({ ...defaultClassifierConfig, ...classifier })),
  Config.withDefault(defaultClassifierConfig)
);

// One step of a Strategy: a prompt the Engine sends to the Harness. The prompt is a
// template over the ticket (see `renderPrompt`). A prompt for the selected Harness
// replaces it, since a slash command is the syntax of one Harness. A verdict step
// must end with the pass signal; anything else fails it. A failed step runs again
// up to `retries` times, and then fails the Strategy.
const StepPrompt = Schema.NonEmptyString;

// A record keyed by a fixed set of names, such as Harness names. An unknown key is a
// config error that names it and the valid names, so a typo never falls back silently.
const recordOfKnownNames = <const Names extends ReadonlyArray<string>, Value extends Schema.Constraint>(
  noun: string,
  names: Schema.Literals<Names>,
  value: Value
) => {
  const known: ReadonlyArray<string> = names.literals;
  const expected = known.map((name) => `"${name}"`).join(', ');
  return Schema.Record(Schema.String, value)
    .check(
      Schema.makeFilter((record: Readonly<Record<string, unknown>>) =>
        Object.keys(record)
          .filter((key) => !known.includes(key))
          .map((key) => ({ path: [key], issue: `Unknown ${noun} "${key}"; expected one of ${expected}` }))
      )
    )
    .pipe(
      Schema.decodeTo(Schema.Record(names, Schema.optionalKey(Schema.toType(value))), {
        decode: SchemaGetter.passthrough({ strict: false }),
        encode: SchemaGetter.passthrough({ strict: false }),
      })
    );
};

export const StrategyStep = Schema.Struct({
  prompt: StepPrompt,
  prompts: Schema.optionalKey(recordOfKnownNames('Harness', HarnessName, StepPrompt)),
  model: Schema.optionalKey(ModelDemandConfig),
  timeLimit: Schema.optionalKey(Schema.DurationFromString),
  retries: Schema.optionalKey(AttemptCount),
  verdict: Schema.optionalKey(Schema.Boolean),
});

export type StrategyStep = typeof StrategyStep.Type;

// The name of a Strategy: `default`, the Default Strategy, or a Ticket Kind, whose
// own Strategy wins over the default for that Kind.
export const StrategyName = Schema.Literals(['default', ...TicketKind.literals]);

export type StrategyName = typeof StrategyName.Type;

// A Strategy is the steps it runs, in order, under its name.
export const StrategiesFileConfig = recordOfKnownNames('Strategy', StrategyName, Schema.NonEmptyArray(StrategyStep));

export type StrategiesConfig = typeof StrategiesFileConfig.Type;

// The prompt of the Default Strategy: the order of the `loop` command's prompt, in one session.
// It is plain prose and names no skill, so it works in a repository with nothing
// installed. The Engine moves the ticket to done after the session, so the prompt
// never does.
export const defaultStrategyPrompt = `This session is one Ticket of an unattended Rippls run. Implement the single ticket below, whose file is TICKET_PATH.

Parameters:
- TICKET_PATH: {{ticketPath}}
- DONE_TICKET_PATH: {{donePath}}
- BASE_COMMIT: {{baseCommit}}
- RUN_LOG: {{runLog}}
- SKIP_VERIFY: {{skipVerify}}

Rules of the run:
- You are running unattended: there is no one to answer questions. Make reasonable decisions instead of asking, and record them in the commit message. A decision that only the owner can confirm also goes in the Run Log, as a Question.
- Work on this ticket only. If it cannot be done now (it needs a person during the work, or a ticket that blocks it is not yet done), change nothing, and fail with the reason.
- {{verify}}

Run Log: RUN_LOG is what the owner reads by hand after the run, so it holds only what needs the owner. Append under a \`## {{id}} — {{title}}\` heading (create the file and the heading if missing), one bullet per item:
- \`**Question:**\` a decision that only the owner can make, which the ticket, its spec, and the code do not settle. Give the options, and the one this session took.
- \`**Follow-up:**\` a defect or a gap this session found and left unfixed. Name the concrete failure (the inputs or the state, and what goes wrong), and why it is outside this ticket.
Record everything else in a commit message of this ticket, with its reason: a decision you made and kept, a departure from the ticket that you can justify, a review finding you judged not worth fixing. A ticket with no Question and no Follow-up adds nothing to the Run Log.
The Run Log is the one place for follow-up work, because the run takes every ticket that is ready.

Steps, in this order:
1. Implement the acceptance criteria in the ticket, and verify.
2. Commit the implementation with a conventional commit message. TICKET_PATH stays unticked and in place.
3. Review every commit since BASE_COMMIT, so the review covers every commit of this ticket, against the plan or spec that the ticket references.
4. Fix the findings of the review, and verify. A finding that stays unfixed goes in the commit message with its reason, and in the Run Log only as a Question or a Follow-up.
5. Run the end-to-end suite once, when the completion gate calls for it on this change. Fix every failure it finds, verify, rerun the failing tests until they pass, then run the whole suite once more. If a failure resists, commit your work, and fail with the reason.
6. Commit everything that is left with a conventional commit message. Git ignores RUN_LOG, so no commit carries it. The step is done when \`git status\` shows no changes.
7. Tick the acceptance criteria that are met in TICKET_PATH, and commit that change when Git tracks the file. Leave the file where it is: Rippls moves it to DONE_TICKET_PATH once the session passes. When TICKET_PATH is empty, the ticket has no file: there is nothing to tick, and the step is done.

The session passes only when every step is done and the tree is clean.

Ticket {{id}}: {{title}}

{{body}}`;

// The Strategies Rippls ships: the Default Strategy alone, one verdict step, which
// every Ticket Kind without a Strategy of its own runs.
export const defaultStrategies: StrategiesConfig = {
  default: [{ prompt: defaultStrategyPrompt, verdict: true }],
};

// A Strategy configured under a name replaces the shipped one of that name whole:
// `default` replaces the Default Strategy, and a Ticket Kind gets a Strategy of its own.
export const strategiesConfig: Config.Config<StrategiesConfig> = Config.schema(
  StrategiesFileConfig,
  'strategies'
).pipe(
  Config.map((strategies) => ({ ...defaultStrategies, ...strategies })),
  Config.withDefault(defaultStrategies)
);

export const EngineConfigSchema = Schema.Struct({
  harnesses: ConfiguredHarnesses,
  schedule: Schema.optionalKey(ScheduledConfigs),
  otlpTraceUrl: Schema.optionalKey(Schema.NonEmptyString),
  idleTimeout: Schema.optionalKey(Schema.DurationFromString),
  pollInterval: Schema.optionalKey(Schema.DurationFromString),
  defaultKind: Schema.optionalKey(TicketKind),
  workspace: Schema.optionalKey(Workspace),
  source: Schema.optionalKey(TicketSourceConfig),
  check: Schema.optionalKey(CheckFileConfig),
  commit: Schema.optionalKey(CommitFileConfig),
  classifier: Schema.optionalKey(ClassifierFileConfig),
  strategies: Schema.optionalKey(StrategiesFileConfig),
});

export type EngineConfigValue = typeof EngineConfigSchema.Type;

export type EngineFileConfig = typeof EngineConfigSchema.Encoded;

export const defaultEngineConfig: EngineConfigValue = {
  harnesses: [{ name: 'Claude' }],
  schedule: [],
  pollInterval: defaultPollInterval,
  defaultKind: defaultTicketKind,
};

export class EngineConfig extends Context.Service<EngineConfig, EngineConfigValue>()('rippls/Core/Shared/Domain/EngineConfig') {}

const asConfigInput = (value: unknown): unknown => {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(asConfigInput);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, asConfigInput(nested)]));
  }
  return value;
};

export const engineConfigProvider = (input: unknown) => ConfigProvider.fromUnknown(asConfigInput(input));

// A key of the config value, present only when its setting is set.
const keyWhenSet = <K extends string, V>(key: K, value: Option.Option<V>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (set) => ({ [key]: set }) as { readonly [P in K]: V },
  });

export const engineConfig: Config.Config<EngineConfigValue> = Config.all({
  harnesses: Config.schema(ConfiguredHarnesses, 'harnesses'),
  schedule: Config.schema(ScheduledConfigs, 'schedule').pipe(Config.withDefault([])),
  otlpTraceUrl: Config.nonEmptyString('otlpTraceUrl').pipe(Config.option),
  source: Config.schema(TicketSourceConfig, 'source').pipe(Config.option),
  idleTimeout: idleTimeoutConfig.pipe(Config.option),
  pollInterval: pollIntervalConfig,
  defaultKind: defaultKindConfig,
}).pipe(
  Config.map(({ otlpTraceUrl, source, idleTimeout, ...rest }) => ({
    ...rest,
    ...keyWhenSet('idleTimeout', idleTimeout),
    ...keyWhenSet('otlpTraceUrl', otlpTraceUrl),
    ...keyWhenSet('source', source),
  })),
  Config.withDefault(defaultEngineConfig)
);

export function resolveTicketSource(
  configured: TicketSourceConfig | undefined,
  override: 'folder'
): Effect.Effect<FolderSourceConfig, Config.ConfigError>;
export function resolveTicketSource(
  configured: TicketSourceConfig | undefined,
  override: 'linear'
): Effect.Effect<LinearSourceConfig, Config.ConfigError>;
export function resolveTicketSource(
  configured: TicketSourceConfig | undefined,
  override?: TicketSourceTag
): Effect.Effect<TicketSourceConfig, Config.ConfigError>;
export function resolveTicketSource(
  configured: TicketSourceConfig | undefined,
  override?: TicketSourceTag
): Effect.Effect<TicketSourceConfig, Config.ConfigError> {
  if ((override === undefined || configured?._tag === override) && configured !== undefined) {
    return Effect.succeed(configured);
  }
  return Config.schema(TicketSourceConfig, 'source').pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(override === undefined ? {} : { source: { _tag: override } })
    )
  );
}
