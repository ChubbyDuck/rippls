import { delimiter } from 'node:path';
import {
  type Options,
  type Query,
  query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { Console, Effect, type FileSystem, Option, type Path, Stream } from 'effect';

import type { AgentEffort, ConfiguredHarness } from '~/Core/Shared/Domain/EngineConfig';
import { HarnessRuntimeError } from '~/Core/Shared/Domain/Exceptions/HarnessRuntimeError';
import { SlashCommandNotFound } from '~/Core/Shared/Domain/Exceptions/SlashCommandNotFound';
import type { Harness, ModelDemand, ModelTier } from '~/Core/Shared/Ports/Harness';

import { harnessLogOf, ignoreHarnessLogs } from './harnessLogs';
import { createStreamRenderer } from './renderAgentStream';

/** What config sets on the Claude Harness on the Agent SDK. */
export type AgentSdkSettings = Pick<ConfiguredHarness, 'model' | 'effort' | 'executable'>;

// A tier names a model by its alias, so Rippls names no model version that goes stale.
const aliases: Record<ModelTier, string> = { low: 'haiku', mid: 'sonnet', high: 'opus' };

/**
 * The model of a run: the alias of the demanded tier, else the configured model,
 * else none, so the CLI runs its own default. `fast` and `generation` do not
 * constrain it.
 */
export const modelOf = (demand: ModelDemand | undefined, configured: string | undefined): string | undefined =>
  demand?.tier === undefined ? configured : aliases[demand.tier];

const isClaudeCodeVariable = (key: string) => key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_');

/**
 * The environment of the Agent: the caller's, without the variables of a Claude
 * Code session, so a run started inside one starts a top-level session.
 */
export const agentEnvironmentOf = (env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !isClaudeCodeVariable(key)));

/** Why no `claude` executable can start: none is configured, and none is on PATH. */
export const noClaudeExecutable =
  'No `claude` executable is on PATH: install Claude Code, or set `executable` on the Claude Harness entry';

const isExecutableFile = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((info) => info.type === 'File' && (info.mode & 0o111) !== 0),
    Effect.orElseSucceed(() => false)
  );

/**
 * The `claude` executable the Agent SDK starts: the configured one, else the first
 * on PATH. The SDK always gets an explicit executable, so the package needs no
 * platform-specific binary.
 */
export const claudeExecutableOf = (
  configured: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  fs: FileSystem.FileSystem,
  path: Path.Path
): Effect.Effect<Option.Option<string>> =>
  configured === undefined
    ? Effect.findFirst(
        (env.PATH ?? '')
          .split(delimiter)
          .filter((dir) => dir !== '')
          .map((dir) => path.join(dir, 'claude')),
        (candidate) => isExecutableFile(fs, candidate)
      )
    : Effect.succeed(Option.some(configured));

/** What one run gives the options of the Agent SDK. */
export interface AgentSdkRun {
  readonly executable: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly model?: string;
  readonly effort?: AgentEffort;
}

/**
 * The options of a session: the full Claude Code agent, with its system prompt,
 * the user, project, and local setting sources, and auto permission mode, in the
 * Workspace.
 */
export const agentSdkOptionsOf = ({ executable, cwd, env, model, effort }: AgentSdkRun): Options => ({
  pathToClaudeCodeExecutable: executable,
  cwd,
  env: agentEnvironmentOf(env),
  systemPrompt: { type: 'preset', preset: 'claude_code' },
  settingSources: ['user', 'project', 'local'],
  permissionMode: 'auto',
  ...(model === undefined ? {} : { model }),
  ...(effort === undefined ? {} : { effort }),
});

/**
 * The completion signal of a final message: of the signals it contains, the one
 * it states last, so a closing verdict wins over one it quoted earlier.
 */
export const completionSignalOf = (finalMessage: string, signals: readonly string[] | undefined): string | undefined =>
  (signals ?? [])
    .map((signal) => ({ signal, at: finalMessage.lastIndexOf(signal) }))
    .filter(({ at }) => at !== -1)
    .reduce<{ readonly signal: string; readonly at: number } | undefined>(
      (latest, found) => (latest === undefined || found.at > latest.at ? found : latest),
      undefined
    )?.signal;

/**
 * The name of the slash command a prompt starts with, without its slash, or none.
 * A path such as `/src/index.ts` is no command.
 */
export const slashCommandOf = (prompt: string): string | undefined => /^\/([^\s/]+)(?=\s|$)/.exec(prompt)?.[1];

/** Whether a session that lists these commands has the named one, by its name or an alias. */
export const listsCommand = (commands: readonly SlashCommand[], name: string): boolean =>
  commands.some((command) => command.name === name || (command.aliases ?? []).includes(name));

const userMessageOf = (prompt: string): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text: prompt }] },
  parent_tool_use_id: null,
});

const sessionOf = (message: SDKMessage): string | undefined =>
  'session_id' in message && typeof message.session_id === 'string' ? message.session_id : undefined;

/**
 * Claude on the Agent SDK. Each run starts a session of the `claude` executable in
 * the Workspace and writes every message of it, one JSON line each, to the per-run
 * log file under its label, with what the CLI wrote to stderr. A live run also
 * prints each message in the terminal with the stream renderer of `claude-loop`. A session
 * that ends without a successful result fails with its identity, when it has one.
 * A prompt that starts with a slash command is sent only when the session lists
 * the command; otherwise the session gets no prompt, and the run fails with the
 * name of the command. An interrupted run stops its session and prints the
 * command that resumes it.
 */
export const agentSdkHarness = (
  settings: AgentSdkSettings,
  repositoryRoot: string,
  path: Path.Path,
  fs: FileSystem.FileSystem
): Harness => ({
  name: 'Claude',
  model: settings.model ?? 'default',
  run: (prompt, options) =>
    Effect.gen(function* () {
      const executable = yield* claudeExecutableOf(settings.executable, process.env, fs, path);
      if (Option.isNone(executable)) {
        yield* Console.error(noClaudeExecutable);
        return yield* new HarnessRuntimeError({});
      }
      yield* ignoreHarnessLogs(fs, path, repositoryRoot);
      const log = harnessLogOf(path, repositoryRoot, options.label);
      const append = (line: string) => fs.writeFileString(log, `${line}\n`, { flag: 'a' }).pipe(Effect.ignore);
      const model = modelOf(options.model, settings.model);
      const cwd = options.cwd ?? repositoryRoot;
      const renderer = options.live === true ? createStreamRenderer({ repoRoot: cwd }) : undefined;
      const stderr: string[] = [];
      let session: string | undefined;
      let result: SDKResultMessage | undefined;
      const failed = () => new HarnessRuntimeError(session === undefined ? {} : { session });
      const interrupted = Effect.suspend(() =>
        Console.error(
          session === undefined
            ? `${options.label} is interrupted before its session started`
            : `${options.label} is interrupted; resume its session in ${cwd} with: claude --resume ${session}`
        )
      );
      // The prompt goes in as a stream of one message, so that the session lists its
      // commands before the prompt is sent. A missing command ends the stream with
      // no message, and the session with no prompt. The SDK starts reading the
      // stream before `query` returns, so the stream waits for the Query first.
      const command = slashCommandOf(prompt);
      let missing: string | undefined;
      const queryStarted = Promise.withResolvers<Query>();
      async function* input(): AsyncGenerator<SDKUserMessage> {
        if (command !== undefined && !listsCommand(await (await queryStarted.promise).supportedCommands(), command)) {
          missing = command;
          return;
        }
        yield userMessageOf(prompt);
      }
      const run = query({
        prompt: input(),
        options: {
          ...agentSdkOptionsOf({
            executable: executable.value,
            cwd,
            env: process.env,
            ...(model === undefined ? {} : { model }),
            ...(settings.effort === undefined ? {} : { effort: settings.effort }),
          }),
          stderr: (data) => {
            stderr.push(data);
          },
        },
      });
      queryStarted.resolve(run);
      // A Ctrl-C in the terminal reaches the `claude` process too, which can end
      // before the interrupt reaches this run. As in `claude-loop`, a session that
      // ends after a SIGINT is interrupted, not failed, so it escalates nothing.
      let signalled = false;
      const onSignal = () => {
        signalled = true;
      };
      // A session sent no prompt ends without a result, so it fails with the name of
      // the command it did not have, however the `claude` process ended.
      const failedUnlessSignalled = (error: HarnessRuntimeError) =>
        Effect.suspend(() =>
          signalled
            ? Effect.interrupt
            : Effect.fail(missing === undefined ? error : new SlashCommandNotFound({ command: missing }))
        );
      process.on('SIGINT', onSignal);
      // The stream iterates the Query itself, not the messages it hands out, so that
      // ending the stream, an interrupt included, closes the Query and stops its
      // session before it waits for the next message.
      yield* Stream.fromAsyncIterable({ [Symbol.asyncIterator]: () => run }, failed).pipe(
        Stream.runForEach((message) =>
          Effect.sync(() => {
            session ??= sessionOf(message);
            if (message.type === 'result') {
              result = message;
            }
            renderer?.render(message);
          }).pipe(Effect.andThen(append(JSON.stringify(message))))
        ),
        Effect.catchTag('HarnessRuntimeError', failedUnlessSignalled),
        Effect.onInterrupt(() => interrupted),
        Effect.ensuring(
          Effect.sync(() => process.removeListener('SIGINT', onSignal)).pipe(
            Effect.andThen(Effect.suspend(() => (stderr.length === 0 ? Effect.void : append(stderr.join('')))))
          )
        )
      );
      if (result?.subtype !== 'success' || result.is_error) {
        return yield* failedUnlessSignalled(failed()).pipe(Effect.onInterrupt(() => interrupted));
      }
      return {
        completionSignal: completionSignalOf(result.result, options.completionSignal),
        session: result.session_id,
        finalMessage: result.result,
      };
    }),
});
